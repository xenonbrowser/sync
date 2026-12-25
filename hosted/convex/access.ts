import { type Infer, type ObjectType, v } from "convex/values";
import { components } from "./_generated/api";
import { internalMutation, type DatabaseReader, type DatabaseWriter, type QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { count } from "./metrics";
import { freshMs, isStrong, limit } from "./policy";
import { fence as fenceKind, grant, proof } from "./schema";

export const maxDevices = 100;
export const deviceLimit = () => limit("MAX_DEVICES", 8, maxDevices);
export const accountBytes = () => limit("ACCOUNT_BYTES", 10 * 1024 * 1024);
export const findAccount = (db: DatabaseReader, accountId: string) =>
  db
    .query("accounts")
    .withIndex("by_account", (q) => q.eq("accountId", accountId))
    .unique();

export async function deviceCount(db: DatabaseReader, accountId: string) {
  // An expired grant stops access but the enrollment still occupies a slot until removed.
  return (
    await db
      .query("devices")
      .withIndex("by_account_device", (q) => q.eq("accountId", accountId))
      .take(maxDevices)
  ).length;
}

// Every open browser renews all day. How long one that vanished still counts as connected
// matters to nobody until someone looks or sends it a tab, which find out by themselves (live.ts).
export const leaseMs = 31 * 60_000;
export const connected = (device: Doc<"devices">) => Math.min(device.liveUntil ?? 0, device.expiresAt) > Date.now();

// The newest change of an account that its browsers were told of (sync.ts append).
export const toldOf = (account: Doc<"accounts">) => account.told ?? account.head ?? 0;

// The connected browsers of an account (live.ts). Change only the rows of those that need to know.
export const listenersOf = (db: DatabaseReader, accountId: string) =>
  db
    .query("listeners")
    .withIndex("by_device", (q) => q.eq("accountId", accountId))
    .take(maxDevices);

// The account's devices changed, or the name of `renamed`, which every other device lists.
export async function announceDevices(db: DatabaseWriter, accountId: string, renamed?: string) {
  for (const row of await listenersOf(db, accountId))
    if (row.deviceId !== renamed) await db.patch(row._id, { named: Date.now() });
}

type Grant = ObjectType<typeof grant>;
export function findDevice(db: DatabaseReader, { accountId, deviceId }: Pick<Grant, "accountId" | "deviceId">) {
  return db
    .query("devices")
    .withIndex("by_account_device", (q) => q.eq("accountId", accountId).eq("deviceId", deviceId))
    .unique();
}

export const grantMs = 400 * 86_400_000;
type Enrollment = Pick<Grant, "deviceId" | "verifier"> & { publicKey?: string; expiresAt?: number };

// The one place a grant is created, at the account's current generation.
export async function enroll(db: DatabaseWriter, account: Doc<"accounts">, device: Enrollment) {
  const { accountId, generation } = account;
  if (await findDevice(db, { accountId, deviceId: device.deviceId })) return "denied" as const;
  if ((await deviceCount(db, accountId)) >= deviceLimit()) {
    await count(db, "devices.refused_quota");
    return "quota" as const;
  }
  await db.insert("devices", { expiresAt: Date.now() + grantMs, ...device, accountId, generation });
  await announceDevices(db, accountId);
  await count(db, "devices.enrolled");
  return "accepted" as const;
}

// Test and operator boundary for an independently approved enrollment. Account
// access alone creates a grant only for an empty vault (vault.ts initialize);
// every later reader needs a trusted device's approval or a recovery kit.
export const storeGrant = internalMutation({
  args: { ...grant, expiresAt: v.number() },
  returns: v.union(v.literal("accepted"), v.literal("denied"), v.literal("quota")),
  handler: async ({ db }, { accountId, generation, ...device }) => {
    const account = await findAccount(db, accountId);
    if (
      !account ||
      account.generation !== generation ||
      !Number.isSafeInteger(device.expiresAt) ||
      device.expiresAt <= Date.now()
    )
      return "denied" as const;
    return enroll(db, account, device);
  },
});

// A management session proves account access only. It never reads content or grants a reader.
// Verified live against @convex-dev/auth's session store + our sessionProofs freshness record.
// "strong" excludes sessions opened by an email code or a client handoff; "fresh" also needs strong proof within freshMs.
export async function signedIn(
  ctx: Pick<QueryCtx, "db" | "runQuery">,
  sessionId: string,
  need?: "strong" | "fresh",
  expectedAccountId?: string,
) {
  if (!sessionId) return null;
  const live = await ctx.runQuery(components.auth.public.getSession, { sessionId });
  if (!live) return null;
  const sessionProof = await ctx.db
    .query("sessionProofs")
    .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
    .unique();
  const now = Date.now();
  if (
    !sessionProof ||
    sessionProof.expiresAt <= now ||
    (expectedAccountId !== undefined && sessionProof.accountId !== expectedAccountId) ||
    (need && !isStrong(sessionProof.method)) ||
    (need === "fresh" && sessionProof.provedAt + freshMs <= now)
  )
    return null;
  const account = await findAccount(ctx.db, sessionProof.accountId);
  if (!account || account.deleting || account._id !== live.userId) return null;
  return account;
}

// The account of a portal session calling a public function with its own token.
export async function caller(ctx: Pick<QueryCtx, "db" | "runQuery" | "auth">, accountId: string) {
  const identity = await ctx.auth.getUserIdentity();
  return identity && signedIn(ctx, identity.subject, undefined, accountId);
}

export function activeGrant(device: Doc<"devices"> | null, generation: number): device is Doc<"devices"> {
  return !!device && device.generation === generation && device.expiresAt > Date.now();
}

// Run in the transaction that reads or changes the resource. A previous
// authorization result must never authorize a later transaction.
export async function authorizeDevice(db: DatabaseReader, proof: Grant) {
  const device = await findDevice(db, proof);
  if (!activeGrant(device, proof.generation) || device.verifier !== proof.verifier) return null;
  const account = await findAccount(db, proof.accountId);
  return account?.generation === proof.generation ? { account, device } : null;
}

export async function digest(value: string) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Public callers prove possession. The stored verifier is never a bearer credential.
export async function authenticate(db: DatabaseReader, { token, ...identity }: ObjectType<typeof proof>) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || identity.accountId.length > 64 || identity.deviceId.length > 64)
    return null;
  const verifier = await digest(token);
  return authorizeDevice(db, { ...identity, verifier });
}

export const globalBytes = () => limit("GLOBAL_BYTES", 1024 ** 3);
const accountReceipts = () => limit("ACCOUNT_RECEIPTS", 100_000);
export const globalReceipts = () => limit("GLOBAL_RECEIPTS", 10_000_000);

export function available(row: Doc<"accounts">, limit: number) {
  return Math.max(0, limit - row.usedBytes - (row.reservedBytes ?? 0));
}

// Global capacity is leased to accounts in slabs, so a write that fits its
// account's lease reads and writes no shared row (protocol §18.3, Hosted
// replication API). Near the global limit an account can be refused while
// others hold up to two slabs of slack each.
const pools = [
  { slack: "leaseBytes", leased: "leasedBytes", slab: 32 * 1024, limit: globalBytes },
  { slack: "leaseReceipts", leased: "leasedReceipts", slab: 256, limit: globalReceipts },
] as const;
type Lease = Pick<Doc<"accounts">, "leaseBytes" | "leaseReceipts">;

const capacityOf = async (db: DatabaseReader) => {
  const capacity = await db.query("capacity").unique();
  if (!capacity) throw Error("Missing usage");
  return capacity;
};
// What the shared pool has not leased, under each global limit.
export const unleased = (capacity: Doc<"capacity">) =>
  pools.map((p) => Math.max(0, p.limit() - (capacity[p.leased] ?? 0)));

// Spend `need` bytes and receipts of the account's lease, or return them
// when negative. A short lease takes whole slabs from the pool, or the
// exact shortfall once less than that is left; slack above two slabs goes
// back down to one. `force` takes the shortfall even past the global limit,
// for bytes that are already stored. Returns the account's new lease, or
// null when the pool cannot cover it. Patches only `capacity`.
async function lease(db: DatabaseWriter, account: Lease, need: readonly number[], force = false) {
  let capacity: Doc<"capacity"> | undefined;
  const next: Lease = {},
    pooled: Partial<Doc<"capacity">> = {};
  for (const [i, { slack, leased, slab, limit }] of pools.entries()) {
    const left = (account[slack] ?? 0) - need[i];
    let take = 0;
    if (left < 0) {
      capacity ??= await capacityOf(db);
      const pool = limit() - (capacity[leased] ?? 0),
        whole = Math.ceil(-left / slab) * slab;
      if (whole <= pool) take = whole;
      else if (-left <= pool || force) take = -left;
      else return null;
    } else if (left > 2 * slab) {
      capacity ??= await capacityOf(db);
      take = slab - left;
    }
    if (take) pooled[leased] = (capacity![leased] ?? 0) + take;
    next[slack] = left + take;
  }
  if (capacity) await db.patch(capacity._id, pooled);
  return next;
}

// Restore point bytes held against global capacity (points.ts): staged,
// published or awaiting removal. Once the account is gone, its last bytes
// are returned to capacity directly.
export async function shift(db: DatabaseWriter, accountId: string, bytes: number, force = false) {
  const account = await findAccount(db, accountId);
  if (!account) {
    const capacity = await capacityOf(db);
    await db.patch(capacity._id, { leasedBytes: (capacity.leasedBytes ?? 0) + bytes });
    return true;
  }
  const next = await lease(db, account, [bytes, 0], force);
  if (next) await db.patch(account._id, next);
  return !!next;
}

// Return the whole lease, once an erasure has spent nothing of it.
export async function release(db: DatabaseWriter, accountId: string) {
  const account = await findAccount(db, accountId);
  const capacity = await capacityOf(db);
  if (!account) throw Error("Missing usage");
  await db.patch(capacity._id, {
    leasedBytes: (capacity.leasedBytes ?? 0) - (account.leaseBytes ?? 0),
    leasedReceipts: (capacity.leasedReceipts ?? 0) - (account.leaseReceipts ?? 0),
  });
  await db.patch(account._id, { leaseBytes: 0, leaseReceipts: 0 });
}

// Pass `capacity` for what the shared pool adds; without it, the account cap alone.
export function receiptBudget(account: Doc<"accounts">, capacity?: Doc<"capacity">) {
  const receiptLimit = accountReceipts();
  const receiptSlots = account.receiptSlots ?? 0;
  const pooled = capacity ? (account.leaseReceipts ?? 0) + unleased(capacity)[1] : Infinity;
  const remainingReceipts = Math.max(0, Math.min(receiptLimit - receiptSlots, pooled));
  return { receiptLimit, receiptSlots, remainingReceipts };
}

export async function adjustUsage(db: DatabaseWriter, accountId: string, delta: number, reserve = 0, slots = 0) {
  const account = await findAccount(db, accountId);
  if (!account) throw Error("Missing usage");
  const usedBytes = account.usedBytes + delta,
    reservedBytes = (account.reservedBytes ?? 0) + reserve;
  if (!Number.isSafeInteger(usedBytes) || !Number.isSafeInteger(reservedBytes) || usedBytes < 0 || reservedBytes < 0)
    throw Error("Invalid usage");
  if (slots > 0 && slots > receiptBudget(account).remainingReceipts) return false;
  const required = delta + reserve;
  if (required > available(account, accountBytes())) return false;
  const next = await lease(db, account, [required, slots]);
  if (!next) return false;
  await db.patch(account._id, { usedBytes, reservedBytes, receiptSlots: (account.receiptSlots ?? 0) + slots, ...next });
  return true;
}

export const limited = v.object({ error: v.literal("rate_limited"), retryAfterMs: v.number() });

// One token bucket per account for the device calls that write, checked
// before anything else is: a refusal writes nothing, not even a metric.
export async function throttle(db: DatabaseWriter, account: Doc<"accounts">) {
  const burst = limit("DEVICE_BURST", 120, 100_000),
    rate = limit("DEVICE_REFILL_PER_SECOND", 2, 1000);
  const now = Date.now();
  const { tokens, at } = account.bucket ?? { tokens: burst, at: now };
  const level = Math.min(burst, tokens + ((now - at) * rate) / 1000);
  if (level < 1) return { error: "rate_limited" as const, retryAfterMs: Math.ceil(((1 - level) * 1000) / rate) };
  await db.patch(account._id, { bucket: { tokens: level - 1, at: now } });
  return null;
}

// The caller supplies the canonical resource identity and measured size, and
// commits the corresponding resource in this same Convex transaction.
export async function charge(db: DatabaseWriter, proof: Grant, resourceId: string, bytes: number) {
  const account = await authorizeDevice(db, proof);
  if (!account || !Number.isSafeInteger(bytes) || bytes <= 0) return "denied";
  const { accountId, deviceId } = proof;
  const receipt = await db
    .query("charges")
    .withIndex("by_account_resource", (q) => q.eq("accountId", accountId).eq("resourceId", resourceId))
    .unique();
  if (receipt) return receipt.bytes === bytes && receipt.deviceId === deviceId ? "duplicate" : "denied";
  if (!(await adjustUsage(db, accountId, bytes))) return "quota";
  await db.insert("charges", { accountId, deviceId, resourceId, bytes });
  return "accepted";
}

// Deletion records must outlive the oldest restorable operator backup.
const backupMs = () => limit("BACKUP_RETENTION_DAYS", 35, 3650) * 86_400_000;

// Record what a backup taken before now must not bring back
// (deployment.md, Incidents and restore). Only the namespace or device ID.
export async function fence(db: DatabaseWriter, kind: Infer<typeof fenceKind>, id: string) {
  const at = Date.now();
  const expiresAt = at + backupMs();
  const row = await db
    .query("fences")
    .withIndex("by_kind", (q) => q.eq("kind", kind).eq("id", id))
    .unique();
  if (row) await db.patch(row._id, { at, expiresAt });
  else await db.insert("fences", { kind, id, at, expiresAt });
}
