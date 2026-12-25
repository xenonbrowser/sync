import { v, type Infer, type ObjectType } from "convex/values";
import { internalMutation, mutation, query, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
  digest,
  available,
  activeGrant,
  maxDevices,
  accountBytes,
  adjustUsage,
  receiptBudget,
  authenticate,
  connected,
  leaseMs,
  limited,
  listenersOf,
  throttle,
  toldOf,
  unleased,
} from "./access";
import { count, type Rejection } from "./metrics";
import { positive, uuid, validEnvelope } from "./policy";
import { ordering, collection, operation, proof, record, snapshot } from "./schema";

// Convex bills by the call, so each one moves as much as stays well within a
// transaction's 16 MiB. An operation is 24 KiB at most, a snapshot object 450 KiB.
const pageSize = 64;
const batchSize = 64;
const foldSize = 64;
const objectPage = 32;
const passBytes = 4 * 1024 * 1024;
const cleanupBytes = 256;
const bookmark = ["create", "update", "move", "delete", "restore"];
const vocabulary = new Map<string, string[]>([
  ["bookmark", bookmark],
  ["bookmarkFolder", bookmark],
  ["tab", ["create", "update", "close", "activate", "move"]],
  ["window", ["create", "update", "close"]],
  ["tabGroup", ["create", "update", "delete"]],
  ["settings", ["set", "delete"]],
  ["ruleset", ["set", "delete"]],
]);

function group(type: string) {
  if (type === "bookmark" || type === "bookmarkFolder") return "bookmarks";
  if (type === "settings") return "settings";
  if (type === "ruleset") return "rules";
  return "tabs";
}
function selected(device: Doc<"devices">, type: string) {
  return (device.collections ?? []).includes(group(type));
}

export const select = mutation({
  args: { ...proof, collections: v.array(collection) },
  returns: v.boolean(),
  handler: async ({ db }, { collections, ...args }) => {
    if (collections.length > 4 || new Set(collections).size !== collections.length) return false;
    const auth = await authenticate(db, args);
    if (!auth) return false;
    await db.patch(auth.device._id, { collections });
    return true;
  },
});

type Entry = Infer<typeof record>;
const bytes = (entry: ObjectType<typeof operation>) => JSON.stringify(entry.payload).length;
type Order = ObjectType<typeof ordering>;
const terminal = (entry: Order) => entry.operationType === "delete" || entry.operationType === "close";
const full = (entry: Entry) => ["create", "restore", "set"].includes(entry.operationType);

function invalid(op: ObjectType<typeof operation>): Rejection | null {
  if (!vocabulary.get(op.objectType)?.includes(op.operationType)) return "unsupported_collection";
  if (
    !uuid.test(op.operationId) ||
    !uuid.test(op.objectId) ||
    op.objectId[14] !== "7" ||
    !positive(op.deviceSequence) ||
    !positive(op.lamportTimestamp)
  )
    return "invalid_operation";
  if (op.objectType === "ruleset" ? !positive(op.revision ?? 0) : op.revision !== undefined) return "invalid_revision";
  if (op.encryptionVersion !== 1 || !validEnvelope(op.payload)) return "invalid_envelope";
  return null;
}

function ownerFor(db: DatabaseReader, accountId: string, objectId: string) {
  return db
    .query("objects")
    .withIndex("by_object", (q) => q.eq("accountId", accountId).eq("objectId", objectId))
    .unique();
}

export const append = mutation({
  // With the `cursor` this device applied, the batch acknowledges it, and itself when nothing came between.
  args: { ...proof, operations: v.array(v.object(operation)), cursor: v.optional(v.number()) },
  returns: v.union(
    v.null(),
    v.object({
      accepted: v.array(v.string()),
      duplicate: v.array(v.string()),
      rejected: v.array(v.object({ operationId: v.string(), reason: v.string() })),
      serverCursor: v.number(),
    }),
    limited,
  ),
  handler: async ({ db }, { operations, cursor, ...args }) => {
    if (!operations.length || operations.length > batchSize) return null;
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const refused = await throttle(db, auth.account);
    if (refused) return refused;
    const { account, device } = auth;
    const { accountId, deviceId, generation } = args;
    const accepted: string[] = [],
      duplicate: string[] = [],
      rejected: { operationId: string; reason: string }[] = [];
    let head = account.head ?? 0;
    let sequence = device.sequence ?? 0;
    // Never advance the replay ceiling past a retryable refusal. After a
    // revocation, new writes wait for a fresh root (encryption §10.2).
    let blocked: Rejection | null = account.rotate ? "rotation_required" : null;
    // Counted once per batch, in its transaction: an aborted batch counts nothing.
    const tally = new Map<string, number>();
    const add = (name: string, by = 1) => tally.set(name, (tally.get(name) ?? 0) + by);
    for (const op of operations) {
      const { operationId, objectId, objectType, operationType, deviceSequence } = op;
      const reject = (reason: Rejection) => {
        add("operations.rejected." + reason);
        rejected.push({ operationId: uuid.test(operationId) ? operationId : "", reason });
      };
      const error = invalid(op);
      if (error) {
        reject(error);
        continue;
      }
      // Only a committed receipt proves acceptance. A sequence ceiling
      // prevents replay but can include gaps and refused operations.
      const identity = await digest(operationId);
      const { payload } = op;
      const fingerprint = await digest(
        JSON.stringify([
          deviceId,
          deviceSequence,
          op.lamportTimestamp,
          objectType,
          objectId,
          operationType,
          op.revision ?? null,
          payload.keyVersion,
          payload.nonce,
          payload.ciphertext,
        ]),
      );
      const found = await db
        .query("receipts")
        .withIndex("by_operation", (q) => q.eq("accountId", accountId).eq("identity", identity))
        .unique();
      if (found) {
        if (found.fingerprint === fingerprint) {
          duplicate.push(operationId);
          add("operations.duplicate");
        } else reject("operation_conflict");
        continue;
      }
      if (!selected(device, objectType)) {
        reject("unsupported_collection");
        continue;
      }
      if (deviceSequence <= (device.sequence ?? 0)) {
        reject("sequence_retired");
        continue;
      }
      if (blocked) {
        reject(blocked);
        continue;
      }
      if (deviceSequence <= sequence) {
        reject("sequence_out_of_order");
        continue;
      }
      const owner = await ownerFor(db, accountId, objectId);
      if (
        owner
          ? owner.objectType !== objectType ||
            operationType === "create" ||
            (group(objectType) === "tabs" && owner.owner !== deviceId)
          : operationType !== "create" && operationType !== "set"
      ) {
        reject("invalid_owner");
        continue;
      }
      if (op.revision !== undefined && op.revision !== (owner?.winner.revision ?? 0) + 1) {
        blocked = "batch_blocked";
        reject("revision_conflict");
        continue;
      }
      if (!positive(head + 1)) {
        reject("cursor_exhausted");
        continue;
      }
      // Only a winning terminal write spends the reservation. A stale
      // delete, a second close or a move must never claim it again.
      const candidate = {
        operationId,
        deviceId,
        operationType,
        lamportTimestamp: op.lamportTimestamp,
        revision: op.revision,
      };
      const prior = owner?.winner;
      const winner = prior && !supersedes(candidate, prior, objectType) ? prior : candidate;
      if (owner?.retired && operationType !== "delete" && (operationType !== "restore" || winner !== candidate)) {
        reject("restore_required");
        continue;
      }
      // Reserve a receipt as well as bytes for each live object's cleanup.
      const liveDelta = (terminal(winner) ? 0 : 1) - (prior && !terminal(prior) ? 1 : 0);
      if (!(await adjustUsage(db, accountId, bytes(op), liveDelta * cleanupBytes, 1 + liveDelta))) {
        blocked = "batch_blocked";
        reject("storage_quota_exceeded");
        continue;
      }
      const state = { winner, lastCursor: head + 1, retired: !!owner?.retired && terminal(winner) };
      if (!owner) await db.insert("objects", { accountId, objectId, objectType, owner: deviceId, ...state });
      else await db.patch(owner._id, state);
      await db.insert("receipts", { accountId, identity, fingerprint });
      sequence = deviceSequence;
      await db.insert("operations", { accountId, entry: { ...op, deviceId, generation, serverCursor: ++head } });
      accepted.push(operationId);
      add("operations.accepted." + group(objectType));
      add("operations.upload_mib", bytes(op));
    }
    if (accepted.length) {
      // Wake the others that take part in what changed. This browser has it, and one that does not take
      // part learns the new head when it renews. So does everyone about tabs, which change with every
      // page someone visits and matter to the others only once their list is open: then they ask.
      const changed = operations
        .filter((op) => accepted.includes(op.operationId) && group(op.objectType) !== "tabs")
        .map((op) => op.objectType);
      await db.patch(account._id, { head, told: changed.length ? head : toldOf(account) });
      await db.patch(device._id, { sequence, sentAt: Date.now() });
      for (const row of changed.length ? await listenersOf(db, accountId) : []) {
        const peer = row.deviceId === deviceId ? null : await db.get(row.enrollment);
        if (peer && changed.some((type) => selected(peer, type))) await db.patch(row._id, { head });
      }
    }
    if (cursor !== undefined) {
      const contiguous = cursor === (account.head ?? 0);
      await confirm(db, { account: { ...account, head }, device }, contiguous ? head : cursor);
    }
    for (const [name, by] of tally) await count(db, name, by);
    return { accepted, duplicate, rejected, serverCursor: head };
  },
});

function after(db: DatabaseReader, accountId: string, cursor: number) {
  return db
    .query("operations")
    .withIndex("by_cursor", (q) => q.eq("accountId", accountId).gt("entry.serverCursor", cursor));
}
const cursorArgs = { ...proof, cursor: v.number() };
const validCursor = (n: number) => Number.isSafeInteger(n) && n >= 0;

export const changes = query({
  args: cursorArgs,
  returns: v.union(
    v.null(),
    v.object({
      error: v.union(v.literal("cursor_too_old"), v.literal("cursor_invalid"), v.null()),
      operations: v.array(record),
      nextCursor: v.number(),
      hasMore: v.boolean(),
    }),
  ),
  handler: async ({ db }, { cursor, ...args }) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const head = auth.account.head ?? 0;
    const error =
      !validCursor(cursor) || cursor > head
        ? ("cursor_invalid" as const)
        : cursor < (auth.account.floor ?? 0)
          ? ("cursor_too_old" as const)
          : null;
    if (error) return { error, operations: [], nextCursor: cursor, hasMore: false };
    const rows = await after(db, args.accountId, cursor).take(pageSize);
    const nextCursor = rows.at(-1)?.entry.serverCursor ?? cursor;
    const operations = rows.map((r) => r.entry).filter((entry) => selected(auth.device, entry.objectType));
    return { error, operations, nextCursor, hasMore: nextCursor < head };
  },
});

// Advances only to a cursor the device may claim, and never back. A connected browser
// that says how far it is needs no renewal for now either (live.ts).
export async function confirm(
  db: DatabaseWriter,
  { account, device }: { account: Doc<"accounts">; device: Doc<"devices"> },
  cursor: number,
) {
  const valid = validCursor(cursor) && cursor <= (account.head ?? 0) && cursor >= (account.floor ?? 0);
  const ack = Math.max(device.ack ?? 0, valid ? cursor : 0);
  await db.patch(device._id, { ack, ...(connected(device) && { liveUntil: Date.now() + leaseMs }) });
  return valid ? ack : null;
}

export const acknowledge = mutation({
  args: cursorArgs,
  returns: v.union(v.null(), v.number()),
  handler: async ({ db }, { cursor, ...args }) => {
    const auth = await authenticate(db, args);
    return auth && confirm(db, auth, cursor);
  },
});

export const usage = query({
  args: proof,
  returns: v.union(
    v.null(),
    v.object({
      limit: v.number(),
      used: v.number(),
      reserved: v.number(),
      remaining: v.number(),
      receiptLimit: v.number(),
      receiptSlots: v.number(),
      remainingReceipts: v.number(),
      batchSize: v.number(),
      pageSize: v.number(),
    }),
  ),
  handler: async ({ db }, args) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const capacity = await db.query("capacity").unique();
    const limit = accountBytes(),
      used = auth.account.usedBytes;
    if (!capacity) return null;
    // The account's headroom, or what its lease and the shared pool still cover.
    const remaining = Math.min(available(auth.account, limit), (auth.account.leaseBytes ?? 0) + unleased(capacity)[0]);
    return {
      ...receiptBudget(auth.account, capacity),
      limit,
      used,
      reserved: auth.account.reservedBytes ?? 0,
      remaining,
      batchSize,
      pageSize,
    };
  },
});

// Ascending protocol §8.1 order. Move changes position only. Neither arrival
// order nor cursor can override the last content edit or terminal marker.
function position(op: Order) {
  return String(op.lamportTimestamp).padStart(16, "0") + ":" + op.deviceId + ":" + op.operationId;
}
function compare(a: Order, b: Order) {
  if (a.revision !== undefined && b.revision !== undefined) return a.revision - b.revision;
  const left = position(a),
    right = position(b);
  return left === right ? 0 : left < right ? -1 : 1;
}

function contentOrder(op: Order) {
  return op.operationType !== "move" && op.operationType !== "activate";
}

function supersedes(next: Order, previous: Order, type: string) {
  if (!contentOrder(next)) return false;
  if (group(type) === "tabs" && terminal(next) !== terminal(previous)) return terminal(next);
  return compare(next, previous) > 0;
}

// A decisive deletion fences every prior spill, including moves whose
// Lamport keys sort after it. A restore can start a fresh chain immediately.
function layerKey(epoch: number, op?: Order) {
  return String(epoch).padStart(16, "0") + "/" + (op ? position(op) : "");
}

function fold(previous: Entry[], entry: Entry, caughtUp: boolean) {
  const all = [...previous, entry].sort(compare).reverse();
  const end = all.find(terminal);
  const content = all.find((op) => !terminal(op) && contentOrder(op));
  const deleted = !!end && (!content || supersedes(end, content, entry.objectType));
  // Keep the competing state on a Lamport tie. A decisive deletion
  // retires the old ciphertext, while the tombstone itself remains.
  const retire =
    deleted &&
    caughtUp &&
    (group(entry.objectType) === "tabs" ||
      !content ||
      end.lamportTimestamp > content.lamportTimestamp ||
      end.revision !== undefined);
  const start = all.findIndex(full);
  // An opaque partial update can still own a field after any number of
  // later edits. Keep the content winner inline and page out older
  // partials instead of guessing which fields the newer ones replace.
  const layers = all.filter((op, i) => (terminal(op) ? op === end : !retire && (start < 0 || i <= start))).reverse();
  const spill = layers.length > 18 ? layers.find((op) => !full(op) && !terminal(op) && op !== content) : undefined;
  return { layers, deleted, spill, retire, base: all[start] };
}

function snapshotFor(db: DatabaseReader, accountId: string, objectId: string) {
  return db
    .query("snapshots")
    .withIndex("by_object", (q) => q.eq("accountId", accountId).eq("objectId", objectId))
    .unique();
}

// Up to where the log is folded, and whether another call would fold more of it.
const compacted = v.object({ floor: v.number(), more: v.boolean() });

export const compact = mutation({
  args: proof,
  returns: v.union(v.null(), compacted, limited),
  handler: async ({ db, scheduler }, args): Promise<null | Infer<typeof compacted | typeof limited>> => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const refused = await throttle(db, auth.account);
    if (refused) return refused;
    const { accountId, generation } = args;
    const devices = await db
      .query("devices")
      .withIndex("by_account_device", (q) => q.eq("accountId", accountId))
      .take(maxDevices);
    const active = devices.filter((d) => activeGrant(d, generation));
    const through = Math.min(...active.map((d) => d.ack ?? 0));
    let floor = auth.account.floor ?? 0;
    let freed = 0;
    let folded = 0;
    let handled = 0;
    let superseded = false;
    let more = false;
    for await (const row of after(db, accountId, floor)) {
      const { entry } = row;
      if (entry.serverCursor > through) break;
      const { objectId, objectType } = entry;
      const old = await snapshotFor(db, accountId, objectId);
      const previous = old?.layers ?? [];
      // Later accepted edits may depend on the base even when they fall
      // beyond this page or the current acknowledgement boundary.
      const owner = await ownerFor(db, accountId, objectId);
      if (!owner) throw Error("Missing object ledger");
      const { layers, deleted, spill, retire, base } = fold(previous, entry, owner.lastCursor === entry.serverCursor);
      if (retire && group(objectType) === "bookmarks") await db.patch(owner._id, { retired: true });
      const prior = old?.cutoff ?? "";
      const layerEpoch = retire ? entry.serverCursor : (old?.layerEpoch ?? 0);
      const boundary = layerKey(layerEpoch, retire ? undefined : base);
      const cutoff = boundary > prior ? boundary : prior;
      for (const op of [...previous, entry]) if (!layers.includes(op)) freed += bytes(op);
      if (spill) {
        const key = layerKey(layerEpoch, spill);
        if (key > cutoff) await db.insert("earlierLayers", { accountId, objectId, position: key, entry: spill });
        else freed += bytes(spill);
      }
      const state = {
        layers: layers.filter((op) => op !== spill),
        deleted,
        layerEpoch,
        cutoff,
        hasEarlier: !!old?.hasEarlier || !!spill,
        sweeping: !!old?.sweeping || (!!old?.hasEarlier && cutoff > prior),
      };
      superseded ||= state.sweeping;
      if (old) await db.patch(old._id, state);
      else
        await db.insert("snapshots", { accountId, objectId, objectType, pageKey: await digest(owner._id), ...state });
      await db.delete(row._id);
      floor = entry.serverCursor;
      for (const op of [...previous, entry]) handled += bytes(op);
      more = (++folded === foldSize || handled > passBytes) && floor < through;
      if (more) break;
    }
    if (superseded) await scheduler.runAfter(0, internal.sync.sweep, {});
    if (freed) await adjustUsage(db, accountId, -freed);
    if (floor !== (auth.account.floor ?? 0)) await db.patch(auth.account._id, { floor });
    return { floor, more };
  },
});

export const readSnapshot = query({
  args: { ...proof, afterId: v.optional(v.string()), floor: v.optional(v.number()) },
  returns: v.union(
    v.null(),
    v.object({
      snapshotCursor: v.number(),
      objects: v.array(v.object(snapshot)),
      nextId: v.union(v.null(), v.string()),
    }),
  ),
  handler: async ({ db }, { afterId, floor, ...args }) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const snapshotCursor = auth.account.floor ?? 0;
    if (
      (afterId !== undefined && (!/^[a-f0-9]{64}$/.test(afterId) || floor === undefined)) ||
      (floor !== undefined && floor !== snapshotCursor)
    )
      return null;
    const rows: Doc<"snapshots">[] = [];
    let read = 0;
    let nextId: string | null = null;
    for await (const row of db
      .query("snapshots")
      .withIndex("by_page", (q) => q.eq("accountId", args.accountId).gt("pageKey", afterId ?? ""))) {
      rows.push(row);
      for (const op of row.layers) read += bytes(op);
      if (rows.length === objectPage || read > passBytes) {
        nextId = row.pageKey;
        break;
      }
    }
    const objects = rows
      .filter((row) => selected(auth.device, row.objectType))
      .map(({ objectId, objectType, deleted, layers, hasEarlier }) => ({
        objectId,
        objectType,
        deleted,
        layers,
        hasEarlier,
      }));
    return { snapshotCursor, objects, nextId };
  },
});

export const earlier = query({
  args: { ...proof, objectId: v.string(), floor: v.number(), after: v.optional(v.string()) },
  returns: v.union(v.null(), v.object({ layers: v.array(record), next: v.union(v.string(), v.null()) })),
  handler: async ({ db }, { objectId, floor, after, ...args }) => {
    const auth = await authenticate(db, args);
    if (!auth || !uuid.test(objectId) || floor !== (auth.account.floor ?? 0) || (after?.length ?? 0) > 160) return null;
    const object = await snapshotFor(db, args.accountId, objectId);
    if (!object || !selected(auth.device, object.objectType)) return null;
    const start = after && after > object.cutoff ? after : object.cutoff;
    const rows = await db
      .query("earlierLayers")
      .withIndex("by_position", (q) => q.eq("accountId", args.accountId).eq("objectId", objectId).gt("position", start))
      .take(pageSize);
    return {
      layers: rows.map((row) => row.entry),
      next: rows.length === pageSize ? rows[pageSize - 1].position : null,
    };
  },
});

// Full replacements fence obsolete layers immediately. Credit the
// physical bytes only as the bounded sweep removes them.
export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async ({ db, scheduler }): Promise<null> => {
    const backlog = () => db.query("snapshots").withIndex("by_sweep", (q) => q.eq("sweeping", true));
    const objects = await backlog().take(4);
    for (const object of objects) {
      const { accountId, objectId, cutoff } = object;
      const rows = await db
        .query("earlierLayers")
        .withIndex("by_position", (q) => q.eq("accountId", accountId).eq("objectId", objectId))
        .take(pageSize);
      let freed = 0;
      for (const row of rows) {
        if (row.position > cutoff) break;
        freed += bytes(row.entry);
        await db.delete(row._id);
      }
      if (freed) await adjustUsage(db, accountId, -freed);
      const remaining = rows.some((row) => row.position > cutoff);
      if (remaining || rows.length < pageSize) await db.patch(object._id, { sweeping: false, hasEarlier: remaining });
    }
    if (await backlog().first()) await scheduler.runAfter(0, internal.sync.sweep, {});
    return null;
  },
});
