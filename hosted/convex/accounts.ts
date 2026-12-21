import { v } from "convex/values";
import { components } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { available, accountBytes, deviceLimit, findAccount, maxDevices, signedIn } from "./access";
import { findEmail, retireFingerprints } from "./email";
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

export const manage = internalMutation({
  args: { sessionId: v.string(), accountId: v.string(), logout: v.boolean() },
  returns: v.union(
    v.null(),
    v.object({}),
    v.object({
      accountId: v.string(),
      devices: v.number(),
      // Device IDs in enrollment order. Outside installed clients show only generic aliases.
      enrolled: v.array(v.string()),
      vault: v.union(v.literal("empty"), v.literal("ready"), v.literal("rotate"), v.literal("erasing")),
      kit: v.union(v.literal("none"), v.literal("unconfirmed"), v.literal("confirmed")),
      deviceLimit: v.number(),
      remainingBytes: v.number(),
      restorePoints: v.number(),
      remainingPointBytes: v.number(),
      email: v.boolean(),
      // Opaque IDs and enrollment times in enrollment order. No credential ID or key.
      passkeys: v.array(v.object({ id: v.string(), createdAt: v.number() })),
      // Linked social sign-in providers (provider names only).
      providers: v.array(oauthProvider),
    }),
  ),
  handler: async (ctx, { sessionId, accountId, logout }) => {
    const account = await signedIn(ctx, sessionId, undefined, accountId);
    if (!account) return null;
    if (logout) {
      await ctx.runMutation(components.auth.public.revokeSessions, { sessionIds: [sessionId] });
      const proof = await ctx.db
        .query("sessionProofs")
        .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
        .unique();
      if (proof) await ctx.db.delete(proof._id);
      return {};
    }
    const enrolled = (
      await ctx.db
        .query("devices")
        .withIndex("by_account_device", (q) => q.eq("accountId", accountId))
        .take(maxDevices)
    )
      .sort((a, b) => a._creationTime - b._creationTime)
      .map((row) => row.deviceId);
    const { erasing, rotate, kit } = account;
    const passkeys = (await ctx.runQuery(components.authPasskey.registration.listPasskeys, { userId: account._id }))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((row) => ({ id: row.passkeyId, createdAt: Math.floor(row.createdAt) }));
    return {
      accountId,
      devices: enrolled.length,
      enrolled,
      vault: erasing ? "erasing" : rotate ? "rotate" : kit ? "ready" : "empty",
      kit: kit ? (kit.confirmed ? "confirmed" : "unconfirmed") : "none",
      deviceLimit: deviceLimit(),
      remainingBytes: available(account, accountBytes()),
      restorePoints: (
        await ctx.db
          .query("files")
          .withIndex("by_created", (q) => q.eq("accountId", accountId).eq("published", true))
          .take(maxPoints())
      ).length,
      remainingPointBytes: Math.max(0, pointBytes() - (account.fileBytes ?? 0)),
      email: !!(await findEmail(ctx.db, accountId)),
      passkeys,
      providers: account.providers ?? [],
    };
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
