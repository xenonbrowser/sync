import { v, type ObjectType } from "convex/values";
import { mutation, query, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { activeGrant, authenticate, findDevice } from "./access";
import { uuid, validEnvelope } from "./policy";
import { proof, envelope, frame } from "./schema";
import { confirm } from "./sync";
import { openRequests } from "./vault";

const binding = { ...proof, listener: v.id("listeners") };
// Every renewal is two function calls, for as long as a browser is open: its own
// and the new answer to its watch.
const lease = 5 * 60_000;
const frameLease = 30_000;
const cleared = { frame: undefined, sender: undefined, frameExpiry: undefined };

function channel(db: DatabaseReader, accountId: string, deviceId: string) {
  return db
    .query("listeners")
    .withIndex("by_device", (q) => q.eq("accountId", accountId).eq("deviceId", deviceId))
    .unique();
}

function active(row: Doc<"listeners"> | null, device: Doc<"devices">) {
  return row && row.enrollment === device._id && row.generation === device.generation && row.expiresAt > Date.now();
}

async function current(db: DatabaseReader, { listener, ...credentials }: ObjectType<typeof binding>) {
  const auth = await authenticate(db, credentials);
  if (!auth) return null;
  const row = await channel(db, credentials.accountId, credentials.deviceId);
  return row && row._id === listener && active(row, auth.device) ? { ...auth, row } : null;
}

async function pending(db: DatabaseReader, row: Doc<"listeners">) {
  if (!row.frame || !row.sender || !row.frameExpiry || row.frameExpiry <= Date.now()) return null;
  const sender = await db.get(row.sender);
  return activeGrant(sender, row.generation) ? row.frame : null;
}

/** Ends a connection, keeping when its device was last there. */
async function hangUp(db: DatabaseWriter, row: Doc<"listeners">, seenAt: number) {
  if (await db.get(row.enrollment)) await db.patch(row.enrollment, { seenAt });
  await db.delete(row._id);
}

export const open = mutation({
  args: proof,
  returns: v.union(v.id("listeners"), v.null()),
  handler: async ({ db }, args) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const { accountId, deviceId, generation } = args;
    const old = await channel(db, accountId, deviceId);
    if (old) await db.delete(old._id);
    return db.insert("listeners", {
      accountId,
      deviceId,
      generation,
      enrollment: auth.device._id,
      expiresAt: Math.min(Date.now() + lease, auth.device.expiresAt),
    });
  },
});

export const renew = mutation({
  args: { ...binding, cursor: v.optional(v.number()) },
  returns: v.boolean(),
  handler: async ({ db }, { cursor, ...args }) => {
    const auth = await current(db, args);
    if (!auth) return false;
    if (cursor !== undefined) await confirm(db, auth, cursor);
    await db.patch(auth.row._id, { expiresAt: Math.min(Date.now() + lease, auth.device.expiresAt) });
    return true;
  },
});

export const close = mutation({
  args: binding,
  returns: v.union(v.literal("offline"), v.null()),
  handler: async ({ db }, args) => {
    const auth = await current(db, args);
    if (!auth) return null;
    await hangUp(db, auth.row, Date.now());
    return "offline" as const;
  },
});

// Subscribe only to hints. The fresh transaction taking a tab rechecks both grants.
// One query for all of them: each change to what it reads counts as a function call.
export const watch = query({
  args: binding,
  returns: v.union(
    v.null(),
    v.object({ head: v.number(), tab: v.union(v.string(), v.null()), requests: v.array(v.string()) }),
  ),
  handler: async ({ db }, args) => {
    const auth = await current(db, args);
    if (!auth) return null;
    const requests = (await openRequests(db, args)).map((row) => row.requestId);
    return { head: auth.account.head ?? 0, tab: (await pending(db, auth.row))?.id ?? null, requests };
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
    const row = await channel(db, args.accountId, target);
    if (!row || !active(row, receiver) || (await pending(db, row))) return "unavailable" as const;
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
    await db.patch(auth.row._id, { ...cleared, taken: result?.id });
    return result;
  },
});

// Whether the receiver collected the frame. A browser that vanished keeps its
// listener until the lease ends, so accepting a frame does not prove it arrives.
// With `last`, one still waiting is withdrawn and can no longer be collected.
export const settle = mutation({
  args: { ...proof, target: v.string(), id: v.string(), last: v.boolean() },
  returns: v.union(v.literal("delivered"), v.literal("waiting"), v.literal("unavailable")),
  handler: async ({ db }, { target, id, last, ...args }) => {
    const auth = await authenticate(db, args);
    const row = auth && (await channel(db, args.accountId, target));
    if (row?.taken === id) return "delivered" as const;
    if (row?.frame?.id !== id || row.sender !== auth?.device._id) return "unavailable" as const;
    if (!last) return "waiting" as const;
    await db.patch(row._id, cleared);
    return "unavailable" as const;
  },
});

/** Part of the account sweep: ends listeners and discards frames that expired. */
export async function expireListeners(db: DatabaseWriter, now: number) {
  const expired = await db
    .query("listeners")
    .withIndex("by_expiry", (q) => q.lte("expiresAt", now))
    .take(500);
  // It was there when it last renewed, one lease before the end.
  for (const row of expired) await hangUp(db, row, row.expiresAt - lease);
  const frames = await db
    .query("listeners")
    .withIndex("by_frame", (q) => q.gt("frameExpiry", undefined).lte("frameExpiry", now))
    .take(100);
  for (const row of frames) await db.patch(row._id, cleared);
}
