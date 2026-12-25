import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id, TableNames } from "./_generated/dataModel";
import {
  internalMutation,
  mutation,
  query,
  type ActionCtx,
  type DatabaseReader,
  type DatabaseWriter,
  type MutationCtx,
} from "./_generated/server";
import {
  activeGrant,
  adjustUsage,
  announceDevices,
  release,
  authenticate,
  deviceCount,
  digest as hash,
  enroll,
  fence,
  findAccount,
  findDevice,
  grantMs,
  listenersOf,
  maxDevices,
  signedIn,
} from "./access";
import { eraseAccountAuth } from "./auth";
import { forgetEmail } from "./email";
import { count } from "./metrics";
import { retire } from "./points";
import { digest, random } from "./policy";
import { kit, labelled, proof } from "./schema";

// Encryption §10.1–10.2. Clients hold every key, phrase and recovery code.
// The service stores public keys, proof verifiers and opaque wraps, and
// enforces who may collect them, once, before expiry.
const pairingMs = 300_000;
const resetMs = 120_000;
const livePairings = 3;
const sealedLimit = 1024;
const keyringLimit = 12_288;
const id = /^[A-Za-z0-9_-]{43}$/;
// A raw uncompressed P-256 point (0x04 || x || y) in unpadded base64url.
const pointKey = /^B[A-Za-z0-9_-]{86}$/;
const hexDigest = /^[0-9a-f]{64}$/;

const device = v.object({ publicKey: v.string(), verifier: v.string() });
const kitArgs = v.object(kit);
type Kit = Infer<typeof kitArgs>;
const sealed = (value: string | undefined, max = sealedLimit) => !!value && value.length <= max;
const validDevice = (d: Infer<typeof device>) => pointKey.test(d.publicKey) && hexDigest.test(d.verifier);
// A replacement must carry a new kit ID, so the superseded kit cannot match it.
const validKit = (k: Kit, current?: Kit) =>
  id.test(k.kitId) && hexDigest.test(k.verifier) && sealed(k.wrap) && k.kitId !== current?.kitId;

function request(db: DatabaseReader, requestId: string) {
  return db
    .query("pairings")
    .withIndex("by_request", (q) => q.eq("requestId", requestId))
    .unique();
}

function accountRows(db: DatabaseReader, accountId: string) {
  return {
    devices: () =>
      db
        .query("devices")
        .withIndex("by_account_device", (q) => q.eq("accountId", accountId))
        .take(maxDevices),
    listeners: () => listenersOf(db, accountId),
    profiles: () =>
      db
        .query("profiles")
        .withIndex("by_account", (q) => q.eq("accountId", accountId))
        .take(1),
    pairings: () =>
      db
        .query("pairings")
        .withIndex("by_account", (q) => q.eq("accountId", accountId))
        .take(livePairings * 4),
  };
}

async function remove(db: DatabaseWriter, rows: Promise<Array<{ _id: Id<TableNames> }>>) {
  for (const row of await rows) await db.delete(row._id);
}

function undecided(row: Doc<"pairings"> | null, { accountId, generation }: { accountId: string; generation: number }) {
  return (
    !!row &&
    row.accountId === accountId &&
    row.generation === generation &&
    !row.approver &&
    !row.denied &&
    row.expiresAt > Date.now()
  );
}

// A new generation voids every request still open. A denied one was
// already counted as denied; the rest end unused.
async function voidPairings(db: DatabaseWriter, rows: ReturnType<typeof accountRows>) {
  for (const row of await rows.pairings()) {
    if (!row.denied) await count(db, "pairing.expired");
    await db.delete(row._id);
  }
}

// Removes a device with the links to and from it. Reading a bounded part keeps a device from making itself too
// large to remove: `live:take` skips what a removed sender leaves, and the rest expires.
async function deleteDevice(db: DatabaseWriter, { _id, accountId, deviceId }: Doc<"devices">) {
  await db.delete(_id);
  await remove(
    db,
    db
      .query("links")
      .withIndex("by_device", (q) => q.eq("accountId", accountId).eq("deviceId", deviceId))
      .take(100),
  );
  await remove(
    db,
    db
      .query("links")
      .withIndex("by_sender", (q) => q.eq("accountId", accountId).eq("fromDeviceId", deviceId))
      .take(100),
  );
}

// Removing a device ends its grant, live channel and uncollected approvals at
// once, and blocks new writes until a remaining client installs a fresh root.
export async function revokeDevice(db: DatabaseWriter, account: Doc<"accounts">, deviceId: string) {
  const { accountId } = account;
  const row = await findDevice(db, { accountId, deviceId });
  if (!row) return false;
  await deleteDevice(db, row);
  await fence(db, "device", deviceId);
  const listener = await db
    .query("listeners")
    .withIndex("by_device", (q) => q.eq("accountId", accountId).eq("deviceId", deviceId))
    .unique();
  if (listener) await db.delete(listener._id);
  await announceDevices(db, accountId);
  await db.patch(account._id, { rotate: true });
  await count(db, "devices.revoked");
  return true;
}

// Claim the empty vault by conditional creation. A concurrent loser joins instead.
export const initialize = internalMutation({
  args: { session: v.string(), accountId: v.string(), deviceId: v.string(), device, kit: kitArgs },
  returns: v.union(v.literal("denied"), v.literal("exists"), v.literal("erasing"), v.literal("quota"), v.number()),
  handler: async (ctx, args) => {
    const account = await signedIn(ctx, args.session, undefined, args.accountId);
    if (!account || !validDevice(args.device) || !validKit(args.kit)) return "denied" as const;
    if (account.erasing) return "erasing" as const;
    if (account.kit || (await deviceCount(ctx.db, account.accountId))) return "exists" as const;
    const result = await enroll(ctx.db, account, { deviceId: args.deviceId, ...args.device });
    if (result !== "accepted") return result;
    await ctx.db.patch(account._id, { kit: { ...args.kit, confirmed: false } });
    return account.generation;
  },
});

// Without `replace`, release the kit's wrap to a matching proof. With it,
// consume the proof: enroll the recovering device and replace the kit together.
export const recover = internalMutation({
  args: {
    session: v.string(),
    accountId: v.string(),
    kitId: v.string(),
    generation: v.number(),
    verifier: v.string(),
    replace: v.optional(v.object({ deviceId: v.string(), device, kit: kitArgs })),
  },
  returns: v.union(
    v.literal("denied"),
    v.literal("quota"),
    v.number(),
    v.object({ wrap: v.string(), keyring: v.optional(v.string()) }),
  ),
  handler: async (ctx, { session, accountId, kitId, generation, verifier: proven, replace }) => {
    const { db } = ctx;
    const account = await signedIn(ctx, session, undefined, accountId);
    const current = account?.kit;
    if (!current || current.kitId !== kitId || account.generation !== generation || current.verifier !== proven) {
      if (current) await count(db, "recovery.refused");
      return "denied" as const;
    }
    if (!replace) {
      await count(db, "recovery.released");
      return { wrap: current.wrap, ...(account.keyring && { keyring: account.keyring }) };
    }
    if (!validDevice(replace.device) || !validKit(replace.kit, current)) return "denied" as const;
    const result = await enroll(db, account, { deviceId: replace.deviceId, ...replace.device });
    if (result !== "accepted") return result;
    await db.patch(account._id, { kit: { ...replace.kit, confirmed: false } });
    await fence(db, "kit", account.accountId);
    await count(db, "recovery.completed");
    return generation;
  },
});

// A session may only ask. A trusted device approves and the requester collects.
export const pair = internalMutation({
  args: {
    session: v.string(),
    accountId: v.string(),
    requestId: v.string(),
    deviceId: v.string(),
    publicKey: v.string(),
    device,
  },
  returns: v.union(
    v.literal("denied"),
    v.literal("limited"),
    v.object({ generation: v.number(), expiresAt: v.number() }),
  ),
  handler: async (
    ctx,
    { session, accountId: expectedAccount, device: { publicKey: deviceKey, verifier }, ...args },
  ) => {
    const { db, scheduler } = ctx;
    const account = await signedIn(ctx, session, undefined, expectedAccount);
    if (
      !account?.kit ||
      account.erasing ||
      !pointKey.test(args.publicKey) ||
      !validDevice({ publicKey: deviceKey, verifier })
    )
      return "denied" as const;
    const { accountId, generation } = account;
    const now = Date.now();
    const live = await db
      .query("pairings")
      .withIndex("by_account", (q) => q.eq("accountId", accountId).gt("expiresAt", now))
      .take(livePairings);
    if (live.length === livePairings) {
      await count(db, "pairing.limited");
      return "limited" as const;
    }
    const expiresAt = now + pairingMs;
    await db.insert("pairings", { ...args, accountId, generation, deviceKey, verifier, expiresAt });
    // Browsers show the request until its row is gone: time alone wakes no subscription.
    await scheduler.runAt(expiresAt, internal.accounts.sweep, {});
    await count(db, "pairing.requested");
    return { generation, expiresAt };
  },
});

export const dismiss = internalMutation({
  args: { session: v.string(), accountId: v.string(), deviceId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { session, accountId, deviceId }) => {
    const account = await signedIn(ctx, session, "strong", accountId);
    return !!account && revokeDevice(ctx.db, account, deviceId);
  },
});

// Retire the namespace: every grant, listener, pairing, kit, keyring and
// profile ends here, and erasure of its records and files follows. Deletion
// also ends every @convex-dev/auth session and removes passkeys, OAuth links
// and email lookup at once.
export async function startOver(ctx: MutationCtx, account: Doc<"accounts">, deleting = false) {
  const { db, scheduler } = ctx;
  const { accountId } = account;
  const rows = accountRows(db, accountId);
  for (const table of [rows.devices, rows.listeners, rows.profiles]) await remove(db, table());
  await voidPairings(db, rows);
  if (deleting) {
    await eraseAccountAuth(ctx, account);
    await forgetEmail(db, accountId);
  }
  await fence(db, deleting ? "account" : "reset", accountId);
  if (!deleting) await count(db, "accounts.reset");
  const generation = account.generation + 1;
  await db.patch(account._id, {
    generation,
    kit: undefined,
    keyring: undefined,
    ...(deleting && { providers: undefined }),
    rotate: undefined,
    reset: undefined,
    erasing: true,
    ...(deleting && { deleting: true }),
  });
  await scheduler.runAfter(0, internal.vault.erase, { accountId, generation });
}

// Starting over or deleting the account takes fresh strong proof twice: once
// to issue a short-lived confirmation for that purpose and again to spend it.
// Old grants end in the same transaction; their encrypted data is erased
// before the empty vault can be claimed.
export const reset = internalMutation({
  args: { session: v.string(), accountId: v.string(), digest: v.string(), confirm: v.boolean(), deleting: v.boolean() },
  returns: v.union(v.null(), v.number()),
  handler: async (ctx, { session, accountId, digest: confirmation, confirm, deleting }) => {
    const account = await signedIn(ctx, session, "fresh", accountId);
    if (!account || account.deleting) return null;
    const now = Date.now();
    if (!confirm) {
      const expiresAt = now + resetMs;
      await ctx.db.patch(account._id, {
        reset: { digest: confirmation, expiresAt, ...(deleting && { purpose: "delete" as const }) },
      });
      return expiresAt;
    }
    const pending = account.reset;
    if (pending?.digest !== confirmation || pending.expiresAt <= now || (pending.purpose === "delete") !== deleting)
      return null;
    await startOver(ctx, account, deleting);
    return account.generation + 1;
  },
});

// Rows per erasure pass, each pass deleting from one table. A snapshot keeps
// up to 18 layers of up to 24 KiB ciphertext, about 450 KiB, so 64 of them
// would read past Convex's 16 MiB per transaction once a raised account quota
// holds that many; 16 stay near 7 MiB.
const batch = 64;
const snapshotBatch = 16;

// The resumable erasure path: delete the account's encrypted records and
// files in bounded passes, then release their usage and the account's whole lease. Retired bytes count
// against capacity until they are physically gone. Each pass is bound to the
// generation that started it, so a pass left over from an earlier reset
// never touches a later one or a vault claimed since. A deleted account's
// row goes with the last pass; its fence stays.
export const erase = internalMutation({
  args: { accountId: v.string(), generation: v.number() },
  returns: v.null(),
  handler: async ({ db, scheduler }, { accountId, generation }): Promise<null> => {
    const account = await findAccount(db, accountId);
    if (!account?.erasing || account.generation !== generation) return null;
    const files = await db
      .query("files")
      .withIndex("by_file", (q) => q.eq("accountId", accountId))
      .take(4);
    for (const file of files) await retire(db, file, Date.now());
    if (files.length === 4) {
      await scheduler.runAfter(0, internal.vault.erase, { accountId, generation });
      return null;
    }
    const scans = [
      () =>
        db
          .query("operations")
          .withIndex("by_cursor", (q) => q.eq("accountId", accountId))
          .take(batch),
      () =>
        db
          .query("receipts")
          .withIndex("by_operation", (q) => q.eq("accountId", accountId))
          .take(batch),
      () =>
        db
          .query("objects")
          .withIndex("by_object", (q) => q.eq("accountId", accountId))
          .take(batch),
      () =>
        db
          .query("snapshots")
          .withIndex("by_object", (q) => q.eq("accountId", accountId))
          .take(snapshotBatch),
      () =>
        db
          .query("earlierLayers")
          .withIndex("by_position", (q) => q.eq("accountId", accountId))
          .take(batch),
      () =>
        db
          .query("charges")
          .withIndex("by_account_resource", (q) => q.eq("accountId", accountId))
          .take(batch),
      () =>
        db
          .query("links")
          .withIndex("by_device", (q) => q.eq("accountId", accountId))
          .take(batch),
    ];
    for (const scan of scans) {
      const rows = await scan();
      for (const row of rows) await db.delete(row._id);
      if (rows.length) {
        await scheduler.runAfter(0, internal.vault.erase, { accountId, generation });
        return null;
      }
    }
    await adjustUsage(db, accountId, -account.usedBytes, -(account.reservedBytes ?? 0), -(account.receiptSlots ?? 0));
    // Bytes of its retired files awaiting removal stay leased until the
    // points sweep removes them.
    await release(db, accountId);
    await scheduler.runAfter(0, internal.points.sweep, {});
    if (!account.deleting) {
      await db.patch(account._id, { head: undefined, floor: undefined, fileBytes: undefined, erasing: undefined });
      return null;
    }
    await db.delete(account._id);
    const capacity = (await db.query("capacity").unique())!;
    await db.patch(capacity._id, { accounts: capacity.accounts - 1 });
    await count(db, "accounts.deleted");
    return null;
  },
});

const publicRequest = v.object({
  requestId: v.string(),
  deviceId: v.string(),
  publicKey: v.string(),
  expiresAt: v.number(),
});

export async function openRequests(db: DatabaseReader, args: { accountId: string; generation: number }) {
  const rows = await db
    .query("pairings")
    .withIndex("by_account", (q) => q.eq("accountId", args.accountId).gt("expiresAt", Date.now()))
    .take(livePairings);
  return rows.filter((row) => undecided(row, args));
}

// It never carries a grant or decision. `live:watch` says when to ask.
export const pending = query({
  args: proof,
  returns: v.union(v.null(), v.array(publicRequest)),
  handler: async ({ db }, args) => {
    if (!(await authenticate(db, args))) return null;
    const rows = await openRequests(db, args);
    return rows.map(({ requestId, deviceId, publicKey, expiresAt }) => ({ requestId, deviceId, publicKey, expiresAt }));
  },
});

// The approver echoes the requester key whose phrase the user compared, so a
// substituted key cannot be approved.
export const approve = mutation({
  args: { ...proof, requestId: v.string(), publicKey: v.string(), approverKey: v.string(), grant: v.string() },
  returns: v.union(v.literal("approved"), v.literal("expired"), v.literal("denied")),
  handler: async ({ db }, { requestId, publicKey, approverKey, grant, ...args }) => {
    const auth = await authenticate(db, args);
    if (!auth || !pointKey.test(approverKey) || !sealed(grant)) return "denied" as const;
    const row = await request(db, requestId);
    if (!undecided(row, args)) return "expired" as const;
    if (row!.publicKey !== publicKey) return "denied" as const;
    await db.patch(row!._id, { approver: auth.device._id, approverKey, grant });
    await count(db, "pairing.approved");
    return "approved" as const;
  },
});

export const deny = mutation({
  args: { ...proof, requestId: v.string() },
  returns: v.boolean(),
  handler: async ({ db }, { requestId, ...args }) => {
    const row = await request(db, requestId);
    if (!(await authenticate(db, args)) || !undecided(row, args)) return false;
    await db.patch(row!._id, { denied: true });
    await count(db, "pairing.denied");
    return true;
  },
});

// Only the holder of the request's device secret collects, once. Anyone else,
// the approver included, is refused without learning the request's state.
export const collect = mutation({
  args: { accountId: v.string(), requestId: v.string(), generation: v.number(), token: v.string() },
  returns: v.union(
    v.literal("denied"),
    v.literal("expired"),
    v.literal("pending"),
    v.literal("quota"),
    v.object({ deviceId: v.string(), approverKey: v.string(), grant: v.string(), keyring: v.optional(v.string()) }),
  ),
  handler: async ({ db }, { accountId, requestId, generation, token }) => {
    const account = await findAccount(db, accountId);
    if (!account || account.generation !== generation || !id.test(token)) return "denied" as const;
    const row = await request(db, requestId);
    // Without the request's token a caller cannot tell a live request from a missing one.
    if (!row || row.accountId !== accountId || row.verifier !== (await hash(token))) return "expired" as const;
    if (row.denied) return "denied" as const;
    const { approver, approverKey, grant } = row;
    const pending = !approver || !approverKey || !grant;
    // A changed generation, expiry or revoked approver voids the request.
    if (
      row.generation !== generation ||
      row.expiresAt <= Date.now() ||
      (!pending && !activeGrant(await db.get(approver), generation))
    ) {
      await db.delete(row._id);
      await count(db, "pairing.expired");
      return "expired" as const;
    }
    if (pending) return "pending" as const;
    const result = await enroll(db, account, {
      deviceId: row.deviceId,
      verifier: row.verifier,
      publicKey: row.deviceKey,
    });
    if (result !== "accepted") return result;
    await db.delete(row._id);
    await count(db, "pairing.collected");
    return { deviceId: row.deviceId, approverKey, grant, ...(account.keyring && { keyring: account.keyring }) };
  },
});

// What an installed client needs to manage the vault. Labels stay sealed.
export const state = query({
  args: proof,
  returns: v.union(
    v.null(),
    v.object({
      kit: v.union(v.null(), v.object({ kitId: v.string(), confirmed: v.boolean() })),
      rotate: v.boolean(),
      devices: v.array(
        v.object({
          deviceId: v.string(),
          active: v.boolean(),
          publicKey: v.optional(v.string()),
          label: v.optional(labelled),
        }),
      ),
    }),
  ),
  handler: async ({ db }, args) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const { kit: current, rotate } = auth.account;
    const devices = await accountRows(db, args.accountId).devices();
    return {
      kit: current ? { kitId: current.kitId, confirmed: current.confirmed } : null,
      rotate: !!rotate,
      devices: devices.map((row) => ({
        deviceId: row.deviceId,
        active: activeGrant(row, args.generation),
        ...(row.publicKey && { publicKey: row.publicKey }),
        ...(row.label && { label: row.label }),
      })),
    };
  },
});

// Re-entering the saved kit proves the user holds a copy that opens the vault.
export const confirmKit = mutation({
  args: { ...proof, kitId: v.string(), proof: v.string() },
  returns: v.boolean(),
  handler: async ({ db }, { kitId, proof: entered, ...args }) => {
    const auth = await authenticate(db, args);
    const current = auth?.account.kit;
    if (!current || current.kitId !== kitId || !id.test(entered) || current.verifier !== (await hash(entered)))
      return false;
    if (!current.confirmed) await count(db, "kits.confirmed");
    await db.patch(auth.account._id, { kit: { ...current, confirmed: true } });
    return true;
  },
});

export const replaceKit = mutation({
  args: { ...proof, kit: kitArgs },
  returns: v.boolean(),
  handler: async ({ db }, { kit: next, ...args }) => {
    const auth = await authenticate(db, args);
    if (!auth || !validKit(next, auth.account.kit)) return false;
    await db.patch(auth.account._id, { kit: { ...next, confirmed: false } });
    await fence(db, "kit", args.accountId);
    await count(db, "kits.replaced");
    return true;
  },
});

export const revoke = mutation({
  args: { ...proof, target: v.string() },
  returns: v.boolean(),
  handler: async ({ db }, { target, ...args }) => {
    const auth = await authenticate(db, args);
    return !!auth && revokeDevice(db, auth.account, target);
  },
});

// Install a fresh root: every remaining trusted device receives its own wrap,
// sealed to its static key, and the kit is replaced, all conditional on the
// old generation. Pending pairings and live channels end with it.
export const rotate = mutation({
  args: {
    ...proof,
    wraps: v.array(v.object({ deviceId: v.string(), wrap: v.string() })),
    kit: kitArgs,
    keyring: v.optional(v.string()),
  },
  returns: v.union(v.null(), v.number()),
  handler: async ({ db }, { wraps, kit: next, keyring, ...args }) => {
    const auth = await authenticate(db, args);
    if (
      !auth ||
      wraps.length > maxDevices ||
      !validKit(next, auth.account.kit) ||
      (keyring !== undefined && !sealed(keyring, keyringLimit))
    )
      return null;
    const rows = accountRows(db, args.accountId);
    const devices = await rows.devices();
    const remaining = devices.filter((row) => activeGrant(row, args.generation));
    const sealedFor = new Map(wraps.map(({ deviceId, wrap }) => [deviceId, wrap]));
    if (
      sealedFor.size !== wraps.length ||
      sealedFor.size !== remaining.length ||
      remaining.some((row) => !sealed(sealedFor.get(row.deviceId)))
    )
      return null;
    const generation = args.generation + 1;
    const expiresAt = Date.now() + grantMs;
    for (const row of devices) {
      const rekey = sealedFor.get(row.deviceId);
      if (rekey && remaining.includes(row))
        await db.patch(row._id, { generation, rekey, expiresAt, liveUntil: undefined });
      else await deleteDevice(db, row);
    }
    await voidPairings(db, rows);
    await remove(db, rows.listeners());
    await db.patch(auth.account._id, { generation, kit: { ...next, confirmed: false }, keyring, rotate: undefined });
    await fence(db, "kit", args.accountId);
    await count(db, "keys.rotated");
    return generation;
  },
});

// A device learns the new generation and its wrap with its unchanged secret.
export const rekey = query({
  args: { accountId: v.string(), deviceId: v.string(), token: v.string() },
  returns: v.union(v.null(), v.object({ generation: v.number(), wrap: v.string(), keyring: v.optional(v.string()) })),
  handler: async ({ db }, args) => {
    const account = await findAccount(db, args.accountId);
    const auth = account && (await authenticate(db, { ...args, generation: account.generation }));
    if (!auth?.device.rekey) return null;
    const { generation, keyring } = auth.account;
    return { generation, wrap: auth.device.rekey, ...(keyring && { keyring }) };
  },
});

// Set a device's sealed label.
export const describe = mutation({
  args: { ...proof, target: v.string(), sealed: v.string(), revision: v.number() },
  returns: v.union(v.literal("accepted"), v.literal("conflict"), v.literal("denied"), v.literal("rotation_required")),
  handler: async ({ db }, { target, sealed: text, revision, ...args }) => {
    const auth = await authenticate(db, args);
    if (!auth || !sealed(text)) return "denied" as const;
    if (auth.account.rotate) return "rotation_required" as const;
    const row = await findDevice(db, { accountId: args.accountId, deviceId: target });
    if (!row) return "denied" as const;
    if (revision !== (row.label?.revision ?? 0) + 1) return "conflict" as const;
    await db.patch(row._id, { label: { sealed: text, revision } });
    await announceDevices(db, args.accountId, target);
    return "accepted" as const;
  },
});

type Body = Record<string, unknown>;
type Refusal = "denied" | "exists" | "erasing" | "quota" | "limited";
const codes: Record<string, number> = { limited: 429, exists: 409, erasing: 409, quota: 409 };
function reply<T>(result: T, ok: (value: Exclude<T, Refusal>) => object) {
  if (result === "denied") return null;
  if (typeof result === "string" && codes[result]) return Response.json({ error: result }, { status: codes[result] });
  return Response.json(ok(result as Exclude<T, Refusal>));
}

// Management-session routes. Returns null for a malformed or refused request;
// the router answers it with 401. Convex validates each argument shape. Raw
// proofs and confirmations are hashed here and never reach a mutation
// argument, row or log.
export async function vaultRoute(ctx: ActionCtx, path: string, body: Body, session?: string) {
  const { accountId, ...rest } = body;
  if (!session || typeof accountId !== "string" || !id.test(accountId)) return null;
  const deviceId = crypto.randomUUID();
  switch (path) {
    case "vault/initialize": {
      const args = rest as { device: Infer<typeof device>; kit: Kit };
      const result = await ctx.runMutation(internal.vault.initialize, { ...args, session, accountId, deviceId });
      return reply(result, (generation) => ({ deviceId, generation }));
    }
    case "recovery/begin":
    case "recovery/finish": {
      const {
        proof: entered,
        kitId,
        generation,
        ...replacement
      } = rest as { kitId: string; generation: number } & Body;
      const finish = path === "recovery/finish";
      if (typeof entered !== "string" || !id.test(entered) || (!finish && Object.keys(replacement).length)) return null;
      const result = await ctx.runMutation(internal.vault.recover, {
        session,
        accountId,
        kitId,
        generation,
        verifier: await hash(entered),
        ...(finish && { replace: { ...(replacement as { device: Infer<typeof device>; kit: Kit }), deviceId } }),
      });
      return reply(result, (value) => (typeof value === "number" ? { deviceId, generation: value } : value));
    }
    case "pairing/begin": {
      const requestId = random();
      const args = rest as { publicKey: string; device: Infer<typeof device> };
      const result = await ctx.runMutation(internal.vault.pair, { ...args, session, accountId, requestId, deviceId });
      return reply(result, (value) => ({ requestId, deviceId, ...value }));
    }
    case "devices/revoke": {
      const result = await ctx.runMutation(internal.vault.dismiss, {
        ...(rest as { deviceId: string }),
        session,
        accountId,
      });
      return result ? Response.json({}) : null;
    }
    case "reset/begin":
    case "reset/finish":
    case "delete/begin":
    case "delete/finish": {
      const { confirmation, ...extra } = rest;
      const confirm = path.endsWith("/finish");
      if (
        Object.keys(extra).length ||
        (confirm ? typeof confirmation !== "string" || !id.test(confirmation) : confirmation !== undefined)
      )
        return null;
      const issued = confirm ? (confirmation as string) : random();
      const result = await ctx.runMutation(internal.vault.reset, {
        session,
        accountId,
        digest: await digest(issued),
        confirm,
        deleting: path.startsWith("delete/"),
      });
      if (result === null) return null;
      return Response.json(confirm ? {} : { confirmation: issued, expiresAt: result });
    }
  }
  return null;
}
