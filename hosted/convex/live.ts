import { v, type ObjectType } from "convex/values";
import { internalMutation, mutation, query, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { activeGrant, authenticate, findDevice } from "./access";
import { uuid, validEnvelope } from "./policy";
import { proof, envelope, frame } from "./schema";

const binding = { ...proof, listener: v.id("listeners") };
const lease = 30_000;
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
  args: binding,
  returns: v.boolean(),
  handler: async ({ db }, args) => {
    const auth = await current(db, args);
    if (!auth) return false;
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
export const watch = query({
  args: binding,
  returns: v.union(v.null(), v.object({ head: v.number(), tab: v.union(v.string(), v.null()) })),
  handler: async ({ db }, args) => {
    const auth = await current(db, args);
    if (!auth) return null;
    return { head: auth.account.head ?? 0, tab: (await pending(db, auth.row))?.id ?? null };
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
      frameExpiry: Math.min(Date.now() + lease, auth.device.expiresAt, receiver.expiresAt),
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
    await db.patch(auth.row._id, cleared);
    return result;
  },
});

export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async ({ db }) => {
    const now = Date.now();
    const expired = await db
      .query("listeners")
      .withIndex("by_expiry", (q) => q.lte("expiresAt", now))
      .take(100);
    // It was there when it last renewed, one lease before the end.
    for (const row of expired) await hangUp(db, row, row.expiresAt - lease);
    const frames = await db
      .query("listeners")
      .withIndex("by_frame", (q) => q.gt("frameExpiry", undefined).lte("frameExpiry", now))
      .take(100);
    for (const row of frames) await db.patch(row._id, cleared);
    return null;
  },
});
