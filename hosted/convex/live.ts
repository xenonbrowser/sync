import { v, type ObjectType } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, mutation, query, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { activeGrant, authenticate, caller, connected, digest, findDevice, leaseMs, listenersOf } from "./access";
import { uuid, validEnvelope } from "./policy";
import { envelope, frame, proof } from "./schema";
import { confirm } from "./sync";
import { openRequests } from "./vault";

const binding = { ...proof, listener: v.id("listeners") };
// How long a sent link waits for its device, and how many may wait for one. The next is refused, so none is lost silently.
const linkMs = 7 * 86_400_000;
const maxLinks = 50;
// How long a connected browser has to answer `look`.
const answerMs = 5_000;

function channel(db: DatabaseReader, accountId: string, deviceId: string) {
  return db
    .query("listeners")
    .withIndex("by_device", (q) => q.eq("accountId", accountId).eq("deviceId", deviceId))
    .unique();
}

/** The last of the links that arrived. Several can before anyone asks about the first. */
const recent = (ids: string[] = [], id: string) => [...ids, id].slice(-8);

async function current(db: DatabaseReader, { listener, ...credentials }: ObjectType<typeof binding>) {
  const auth = await authenticate(db, credentials);
  const row = auth && (await db.get(listener));
  return row && row.enrollment === auth.device._id && connected(auth.device) ? { ...auth, row } : null;
}

type Address = { accountId: string; deviceId: string };

const inbox = (db: DatabaseReader, { accountId, deviceId }: Address) =>
  db.query("links").withIndex("by_device", (q) => q.eq("accountId", accountId).eq("deviceId", deviceId));

const link = (db: DatabaseReader, { accountId, deviceId }: Address, id: string) =>
  db
    .query("links")
    .withIndex("by_device", (q) => q.eq("accountId", accountId).eq("deviceId", deviceId).eq("id", id))
    .unique();

/** Ends a connection, keeping when its device was last there. */
async function hangUp(db: DatabaseWriter, device: Doc<"devices">, seenAt?: number) {
  await db.patch(device._id, { seenAt, liveUntil: undefined });
  const row = await channel(db, device.accountId, device.deviceId);
  if (row) await db.delete(row._id);
}

// It was there when it last renewed, one lease before the end. A connection from before a deployment that
// added the lease has none.
const lost = (db: DatabaseWriter, device: Doc<"devices">) =>
  hangUp(db, device, device.liveUntil ? device.liveUntil - leaseMs : device.seenAt);

export const open = mutation({
  args: proof,
  returns: v.union(v.id("listeners"), v.null()),
  handler: async ({ db }, args) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const { accountId, deviceId, generation, verifier, expiresAt } = auth.device;
    const old = await channel(db, accountId, deviceId);
    if (old) await db.delete(old._id);
    await db.patch(auth.device._id, { liveUntil: Date.now() + leaseMs, frame: undefined, taken: undefined });
    // Its subscription starts by saying that something waits.
    const tab = (await inbox(db, auth.device).first())?.id;
    const head = auth.account.head ?? 0;
    const grant = { accountId, deviceId, generation, verifier, expiresAt, enrollment: auth.device._id };
    return db.insert("listeners", { ...grant, head, tab });
  },
});

// Returns the account's newest change, for a browser that was not told of it, and up to where the
// log is folded, so that it does not ask for what another one did. `confirm` extends the lease.
export const renew = mutation({
  args: { ...binding, cursor: v.number() },
  returns: v.union(v.object({ head: v.number(), floor: v.number() }), v.null()),
  handler: async ({ db }, { cursor, ...args }) => {
    const auth = await current(db, args);
    if (!auth) return null;
    await confirm(db, auth, cursor);
    return { head: auth.account.head ?? 0, floor: auth.account.floor ?? 0 };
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

// Subscribe only to hints. The fresh transaction taking links rechecks both grants.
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
    const requests = (await openRequests(db, args)).map((request) => request.requestId);
    const { head = 0, tab = null, arrived = [], named = 0, asked = 0 } = row;
    return { head, tab, arrived, requests, named, asked };
  },
});

export const send = mutation({
  args: { ...proof, target: v.string(), id: v.string(), envelope },
  returns: v.union(
    v.literal("denied"),
    v.literal("waiting"),
    v.literal("delivered"),
    v.literal("full"),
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
    const now = Date.now();
    if (!(await link(db, receiver, id))) {
      const waiting = (await inbox(db, receiver).collect()).filter((row) => row.expiresAt > now);
      if (waiting.length >= maxLinks) return "full" as const;
      const { accountId, deviceId: fromDeviceId } = args;
      await db.insert("links", { accountId, deviceId: target, id, fromDeviceId, envelope, expiresAt: now + linkMs });
    }
    const row = connected(receiver) && (await channel(db, args.accountId, target));
    if (!row) return "waiting" as const;
    await db.patch(row._id, { tab: id });
    return "delivered" as const;
  },
});

// Everything that waits for this browser, oldest first, again until it acknowledges each: what it took may
// have been lost with its worker, or be kept for later.
export const take = mutation({
  args: binding,
  returns: v.union(v.array(frame), v.null()),
  handler: async ({ db }, args) => {
    const auth = await current(db, args);
    if (!auth) return null;
    const { accountId, generation } = auth.device;
    const links = [];
    const rows = await inbox(db, auth.device).collect();
    for (const row of rows.sort((a, b) => a._creationTime - b._creationTime)) {
      const { id, fromDeviceId, envelope } = row;
      if (row.expiresAt <= Date.now()) continue;
      if (!activeGrant(await findDevice(db, { accountId, deviceId: fromDeviceId }), generation)) continue;
      links.push({ id, fromDeviceId, envelope });
      if (row.taken) continue;
      await db.patch(row._id, { taken: true });
      const from = await channel(db, accountId, fromDeviceId);
      if (from) await db.patch(from._id, { arrived: recent(from.arrived, id) });
    }
    return links;
  },
});

// This device opened or dismissed a link sent to it. The same answer for one that is already gone.
export const acknowledge = mutation({
  args: { ...proof, id: v.string() },
  returns: v.union(v.literal("acknowledged"), v.null()),
  handler: async ({ db }, { id, ...args }) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const row = await link(db, auth.device, id);
    if (row) await db.delete(row._id);
    return "acknowledged" as const;
  },
});

// Whether the receiver collected a link, for a sender that has not heard so. A browser that vanished keeps
// its listener until the lease ends, so telling it does not prove the link arrived. Its receiver then counts
// as gone, and the link waits. Should it only have been slow, it finds its listener gone and opens another.
export const settle = mutation({
  args: { ...proof, target: v.string(), id: v.string() },
  returns: v.union(v.literal("delivered"), v.literal("waiting"), v.literal("denied")),
  handler: async ({ db }, { target, id, ...args }) => {
    const auth = await authenticate(db, args);
    const receiver = auth && (await findDevice(db, { accountId: args.accountId, deviceId: target }));
    if (!receiver) return "denied" as const;
    const row = await link(db, receiver, id);
    // It acknowledged one that is gone.
    if (!row || row.taken) return "delivered" as const;
    if (row.fromDeviceId === args.deviceId) await lost(db, receiver);
    return "waiting" as const;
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
      if (device && (device.liveUntil ?? 0) < asked + leaseMs) await lost(db, device);
    }
    return null;
  },
});

/** Part of the account sweep: ends connections that expired. Returns whether there may be more. */
export async function expireListeners(db: DatabaseWriter, now: number) {
  const expired = await db
    .query("devices")
    .withIndex("by_lease", (q) => q.gt("liveUntil", undefined).lte("liveUntil", now))
    .take(500);
  for (const device of expired) await lost(db, device);
  return expired.length === 500;
}
