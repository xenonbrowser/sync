import { v, type ObjectType } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, mutation, query, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { activeGrant, authenticate, caller, digest, findDevice, listenersOf } from "./access";
import { uuid, validEnvelope } from "./policy";
import { proof, envelope, frame } from "./schema";
import { confirm } from "./sync";
import { openRequests } from "./vault";

const binding = { ...proof, listener: v.id("listeners") };
// Every open browser renews all day. How long one that vanished still counts as connected
// matters to nobody until someone looks (`look`) or sends it a tab, which find out by themselves.
const lease = 11 * 60_000;
const frameLease = 30_000;
// How long a connected browser has to answer `look`.
const answerMs = 5_000;
const cleared = { frame: undefined, sender: undefined, frameExpiry: undefined };

function channel(db: DatabaseReader, accountId: string, deviceId: string) {
  return db
    .query("listeners")
    .withIndex("by_device", (q) => q.eq("accountId", accountId).eq("deviceId", deviceId))
    .unique();
}

export const connected = (device: Doc<"devices">) => Math.min(device.liveUntil ?? 0, device.expiresAt) > Date.now();

/** The last of the frames that arrived. Several can before anyone asks about the first. */
const recent = (ids: string | string[] = [], id?: string) => [ids, id ?? []].flat().slice(-8);

async function current(db: DatabaseReader, { listener, ...credentials }: ObjectType<typeof binding>) {
  const auth = await authenticate(db, credentials);
  const row = auth && (await db.get(listener));
  return row && row.enrollment === auth.device._id && connected(auth.device) ? { ...auth, row } : null;
}

async function pending(db: DatabaseReader, row: Doc<"listeners">) {
  if (!row.frame || !row.sender || !row.frameExpiry || row.frameExpiry <= Date.now()) return null;
  const sender = await db.get(row.sender);
  return activeGrant(sender, row.generation) ? row.frame : null;
}

const extend = (db: DatabaseWriter, device: Doc<"devices">) => db.patch(device._id, { liveUntil: Date.now() + lease });

/** Ends a connection, keeping when its device was last there. */
async function hangUp(db: DatabaseWriter, device: Doc<"devices">, seenAt?: number) {
  await db.patch(device._id, { seenAt, liveUntil: undefined });
  const row = await channel(db, device.accountId, device.deviceId);
  if (row) await db.delete(row._id);
}

// It was there when it last renewed, one lease before the end. A connection from before a deployment that
// added the lease has none.
const lost = (db: DatabaseWriter, device: Doc<"devices">) =>
  hangUp(db, device, device.liveUntil ? device.liveUntil - lease : device.seenAt);

export const open = mutation({
  args: proof,
  returns: v.union(v.id("listeners"), v.null()),
  handler: async ({ db }, args) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const { accountId, deviceId, generation, verifier, expiresAt } = auth.device;
    const old = await channel(db, accountId, deviceId);
    if (old) await db.delete(old._id);
    await extend(db, auth.device);
    const head = auth.account.head ?? 0;
    const grant = { accountId, deviceId, generation, verifier, expiresAt, enrollment: auth.device._id };
    return db.insert("listeners", { ...grant, head });
  },
});

// Returns the account's newest change, for a browser that was not told of it.
export const renew = mutation({
  args: { ...binding, cursor: v.number() },
  returns: v.union(v.number(), v.null()),
  handler: async ({ db }, { cursor, ...args }) => {
    const auth = await current(db, args);
    if (!auth) return null;
    await confirm(db, auth, cursor);
    await extend(db, auth.device);
    return auth.account.head ?? 0;
  },
});

export const close = mutation({
  args: binding,
  returns: v.union(v.literal("offline"), v.null()),
  handler: async ({ db }, args) => {
    const auth = await current(db, args);
    if (!auth) return null;
    await hangUp(db, auth.device, Date.now());
    return "offline" as const;
  },
});

// Subscribe only to hints. The fresh transaction taking a tab rechecks both grants.
// Each change to what this reads is a function call, so it reads the browser's own row and no other:
// whatever ends a grant (vault.ts) deletes that row in the same transaction.
export const watch = query({
  args: binding,
  returns: v.union(
    v.null(),
    v.object({
      head: v.number(),
      tab: v.union(v.string(), v.null()),
      arrived: v.array(v.string()),
      requests: v.array(v.string()),
      named: v.number(),
      asked: v.number(),
    }),
  ),
  handler: async ({ db }, { listener, token, ...args }) => {
    const row = await db.get(listener);
    if (
      !row ||
      row.accountId !== args.accountId ||
      row.deviceId !== args.deviceId ||
      row.generation !== args.generation ||
      row.expiresAt <= Date.now() ||
      row.verifier !== (await digest(token))
    )
      return null;
    const tab = row.frame && row.frameExpiry! > Date.now() ? row.frame.id : null;
    const requests = (await openRequests(db, args)).map((request) => request.requestId);
    const { head = 0, arrived = [], named = 0, asked = 0 } = row;
    return { head, tab, arrived, requests, named, asked };
  },
});

export const send = mutation({
  args: { ...proof, target: v.string(), id: v.string(), envelope },
  returns: v.union(
    v.literal("denied"),
    v.literal("unavailable"),
    v.literal("delivered"),
    v.literal("rotation_required"),
  ),
  handler: async ({ db }, { target, id, envelope, ...args }) => {
    const auth = await authenticate(db, args);
    if (!auth || target === args.deviceId || !uuid.test(target) || !uuid.test(id) || !validEnvelope(envelope, 8192))
      return "denied" as const;
    const receiver = await findDevice(db, { accountId: args.accountId, deviceId: target });
    if (!activeGrant(receiver, args.generation)) return "denied" as const;
    // Encryption §10.2: no new content under a root a removed device still holds.
    if (auth.account.rotate) return "rotation_required" as const;
    const row = connected(receiver) && (await channel(db, args.accountId, target));
    if (!row || (await pending(db, row))) return "unavailable" as const;
    await db.patch(row._id, {
      frame: { id, fromDeviceId: args.deviceId, envelope },
      sender: auth.device._id,
      frameExpiry: Math.min(Date.now() + frameLease, auth.device.expiresAt, receiver.expiresAt),
    });
    return "delivered" as const;
  },
});

export const take = mutation({
  args: binding,
  returns: v.union(frame, v.null()),
  handler: async ({ db }, args) => {
    const auth = await current(db, args);
    if (!auth || !auth.row.frame) return null;
    const result = await pending(db, auth.row);
    await db.patch(auth.row._id, { ...cleared, taken: recent(auth.row.taken, result?.id) });
    const from = result && (await channel(db, args.accountId, result.fromDeviceId));
    if (from) await db.patch(from._id, { arrived: recent(from.arrived, result.id) });
    return result;
  },
});

// Whether the receiver collected the frame, for a sender that has not heard so. A browser that
// vanished keeps its listener until the lease ends, so accepting a frame does not prove it arrives.
// One still waiting is withdrawn and can no longer be collected.
export const settle = mutation({
  args: { ...proof, target: v.string(), id: v.string() },
  returns: v.union(v.literal("delivered"), v.literal("unavailable")),
  handler: async ({ db }, { target, id, ...args }) => {
    const auth = await authenticate(db, args);
    const row = auth && (await channel(db, args.accountId, target));
    if (recent(row?.taken).includes(id)) return "delivered" as const;
    if (row?.frame?.id === id && row.sender === auth?.device._id) await db.patch(row._id, cleared);
    return "unavailable" as const;
  },
});

// The portal shows who is connected and who has every change. Someone looks at it, so ask the
// browsers now: each renews, which also tells how far it is, and one that doesn't is gone.
export const look = mutation({
  args: { accountId: v.string() },
  returns: v.null(),
  handler: async (ctx, { accountId }) => {
    if (!(await caller(ctx, accountId))) return null;
    const rows = await listenersOf(ctx.db, accountId);
    const asked = Date.now();
    if (!rows.length || rows.some((row) => (row.asked ?? 0) > asked - 30_000)) return null;
    for (const row of rows) await ctx.db.patch(row._id, { asked });
    await ctx.scheduler.runAfter(answerMs, internal.live.missed, { accountId, asked });
    return null;
  },
});

export const missed = internalMutation({
  args: { accountId: v.string(), asked: v.number() },
  returns: v.null(),
  handler: async ({ db }, { accountId, asked }) => {
    for (const row of await listenersOf(db, accountId)) {
      const device = row.asked === asked ? await db.get(row.enrollment) : null;
      // A live browser that was slow finds its listener gone and opens another.
      if (device && (device.liveUntil ?? 0) < asked + lease) await lost(db, device);
    }
    return null;
  },
});

/** Part of the account sweep: ends connections and discards frames that expired. Returns whether there may be more. */
export async function expireListeners(db: DatabaseWriter, now: number) {
  const expired = await db
    .query("devices")
    .withIndex("by_lease", (q) => q.gt("liveUntil", undefined).lte("liveUntil", now))
    .take(500);
  for (const device of expired) await lost(db, device);
  const frames = await db
    .query("listeners")
    .withIndex("by_frame", (q) => q.gt("frameExpiry", undefined).lte("frameExpiry", now))
    .take(100);
  for (const row of frames) await db.patch(row._id, cleared);
  return expired.length === 500 || frames.length === 100;
}
