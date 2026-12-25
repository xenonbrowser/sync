import { v, type Infer } from "convex/values";
import { components } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, query, type QueryCtx } from "./_generated/server";
import { available, accountBytes, caller, deviceLimit, findAccount, maxDevices, signedIn } from "./access";
import { signOut } from "./auth";
import { findEmail, retireFingerprints } from "./email";
import { expireListeners } from "./live";
import { count } from "./metrics";
import { maxPoints, pointBytes } from "./points";
import { limit } from "./policy";
import { oauthProvider } from "./schema";

// One bounded deployment-wide budget, independent of client-supplied forwarding headers.
export const admit = internalMutation({
  args: {},
  returns: v.boolean(),
  handler: async ({ db }) => {
    const max = limit("REQUESTS_PER_MINUTE", 120, 1000);
    const now = Date.now();
    const window = await db.query("windows").unique();
    const fresh = !window || window.expiresAt <= now;
    const used = fresh ? 0 : window.count;
    // Refusals stay read-only; the admission that fills a window counts it.
    if (used >= max) return false;
    const next = { count: used + 1, expiresAt: fresh ? now + 60_000 : window.expiresAt };
    if (!window) await db.insert("windows", next);
    else await db.replace(window._id, next);
    if (next.count === max) await count(db, "requests.limited_minutes");
    return true;
  },
});

const inventoryReply = v.object({
  accountId: v.string(),
  devices: v.number(),
  // Device IDs in enrollment order. Outside installed clients show only generic aliases.
  enrolled: v.array(v.string()),
  // What each of them is doing, in the same order: whether it is connected, whether it
  // syncs and has every change, when it last sent one and when it was last connected.
  activity: v.array(
    v.object({
      online: v.boolean(),
      sync: v.union(v.literal("off"), v.literal("behind"), v.literal("current")),
      sentAt: v.union(v.null(), v.number()),
      seenAt: v.union(v.null(), v.number()),
    }),
  ),
  vault: v.union(v.literal("empty"), v.literal("ready"), v.literal("rotate"), v.literal("erasing")),
  kit: v.union(v.literal("none"), v.literal("unconfirmed"), v.literal("confirmed")),
  deviceLimit: v.number(),
  remainingBytes: v.number(),
  restorePoints: v.number(),
  // The newest restore point: when it was saved and how many bookmarks it holds.
  lastPoint: v.union(v.null(), v.object({ createdAt: v.number(), bookmarkCount: v.number() })),
  remainingPointBytes: v.number(),
  email: v.boolean(),
  // Opaque IDs and enrollment times in enrollment order. No credential ID or key.
  passkeys: v.array(v.object({ id: v.string(), createdAt: v.number() })),
  // Linked social sign-in providers (provider names only).
  providers: v.array(oauthProvider),
});

async function inventoryOf(
  ctx: Pick<QueryCtx, "db" | "runQuery">,
  account: Doc<"accounts">,
): Promise<Infer<typeof inventoryReply>> {
  const { accountId, erasing, rotate, kit } = account;
  const devices = (
    await ctx.db
      .query("devices")
      .withIndex("by_account_device", (q) => q.eq("accountId", accountId))
      .take(maxDevices)
  ).sort((a, b) => a._creationTime - b._creationTime);
  // The sweep removes a listener soon after its device is gone.
  const listening = new Set(
    (
      await ctx.db
        .query("listeners")
        .withIndex("by_device", (q) => q.eq("accountId", accountId))
        .take(maxDevices)
    ).map((row) => row.enrollment),
  );
  const points = await ctx.db
    .query("files")
    .withIndex("by_created", (q) => q.eq("accountId", accountId).eq("published", true))
    .take(maxPoints());
  const newest = points.at(-1)?.point;
  const passkeys = (await ctx.runQuery(components.authPasskey.registration.listPasskeys, { userId: account._id }))
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((row) => ({ id: row.passkeyId, createdAt: Math.floor(row.createdAt) }));
  return {
    accountId,
    devices: devices.length,
    enrolled: devices.map((row) => row.deviceId),
    activity: devices.map((row) => ({
      online: listening.has(row._id),
      sync: !row.collections?.length ? "off" : (row.ack ?? 0) < (account.head ?? 0) ? "behind" : "current",
      sentAt: row.sentAt ?? null,
      seenAt: row.seenAt ?? null,
    })),
    vault: erasing ? "erasing" : rotate ? "rotate" : kit ? "ready" : "empty",
    kit: kit ? (kit.confirmed ? "confirmed" : "unconfirmed") : "none",
    deviceLimit: deviceLimit(),
    remainingBytes: available(account, accountBytes()),
    restorePoints: points.length,
    lastPoint: newest ? { createdAt: newest.createdAt, bookmarkCount: newest.bookmarkCount } : null,
    remainingPointBytes: Math.max(0, pointBytes() - (account.fileBytes ?? 0)),
    email: !!(await findEmail(ctx.db, accountId)),
    passkeys,
    providers: account.providers ?? [],
  };
}

// The portal's subscription. It answers null as soon as the session ends, so a sign-out elsewhere shows at once.
export const inventory = query({
  args: { accountId: v.string() },
  returns: v.union(v.null(), inventoryReply),
  handler: async (ctx, { accountId }) => {
    const account = await caller(ctx, accountId);
    return account ? inventoryOf(ctx, account) : null;
  },
});

export const manage = internalMutation({
  args: { sessionId: v.string(), accountId: v.string(), logout: v.boolean() },
  returns: v.union(v.null(), v.object({}), inventoryReply),
  handler: async (ctx, { sessionId, accountId, logout }) => {
    const account = await signedIn(ctx, sessionId, undefined, accountId);
    if (!account) return null;
    if (!logout) return inventoryOf(ctx, account);
    await signOut(ctx, sessionId);
    return {};
  },
});

export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async ({ db }) => {
    const now = Date.now();
    for (const table of ["sessionProofs", "passkeyCeremonies", "emailChallenges", "pairings"] as const) {
      const rows = await db
        .query(table)
        .withIndex("by_expiry", (q) => q.lte("expiresAt", now))
        .take(1000);
      for (const row of rows) {
        // A denied request was counted when denied; any other expired unused.
        if (table === "pairings" && !("denied" in row && row.denied)) await count(db, "pairing.expired");
        await db.delete(row._id);
      }
    }
    const window = await db.query("windows").unique();
    if (window && window.expiresAt <= now) await db.delete(window._id);
    await retireFingerprints(db);
    await expireListeners(db, now);
    // One per minute the scheduler runs: the service's own availability signal.
    await count(db, "service.heartbeat_minutes");
    // A fence outlives the last backup that could restore what it retired,
    // and an erased account's fence also outlives its erasure.
    const fences = await db
      .query("fences")
      .withIndex("by_expiry", (q) => q.lte("expiresAt", now))
      .take(1000);
    for (const row of fences) if (row.kind !== "account" || !(await findAccount(db, row.id))) await db.delete(row._id);
    return null;
  },
});
