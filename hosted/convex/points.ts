import { v, type Infer, type ObjectType } from "convex/values";
import type { StorageWriter } from "convex/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from "./_generated/server";
import { authenticate, findAccount, limited, shift, throttle } from "./access";
import { count as measure, tallyFrom } from "./metrics";
import { limit, positive, uuid } from "./policy";
import { point, pointKind, proof } from "./schema";

// Protocol §16 and §18.4. An installed client encrypts a restore point and
// uploads it in fixed-size chunks. Only rows here know where the chunks live;
// no reply carries a storage ID or URL, and every read is checked again.
const hourMs = 3_600_000;
// An unpublished upload holds its reservation this long. Removed bytes wait
// as long again, so a read already holding a chunk can finish.
export const stageMs = hourMs;
export const graceMs = hourMs;
const scheduledMs = 20 * hourMs;
const liveStages = 2;
const maxChunks = 64;
const batch = 16;
// The sweep runs every 6 hours, and this many cost it no more calls than one. Each
// reads up to two index ranges, of the 4,096 a transaction may.
const scanSize = 960;
const chunkBytes = () => limit("CHUNK_BYTES", 1024 * 1024, 4 * 1024 * 1024);
export const pointBytes = () => limit("ACCOUNT_POINT_BYTES", 10 * 1024 * 1024);
export const maxPoints = () => limit("ACCOUNT_POINTS", 50, 1000);
const maxPinned = () => limit("PINNED_POINTS", 5, 100);
const retentionMs = () => limit("POINT_RETENTION_DAYS", 90, 3650) * 24 * hourMs;

const hex = /^[0-9a-f]{64}$/;
const pointId = (id: string) => uuid.test(id) && id[14] === "7";
async function hexOf(bytes: ArrayBuffer) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
}
// File Storage records SHA-256 in padded standard base64.
const base64 = (digest: string) => btoa(String.fromCharCode(...digest.match(/../g)!.map((b) => parseInt(b, 16))));

type File = Pick<Doc<"files">, "size" | "chunkBytes">;
const count = (file: File) => Math.ceil(file.size / file.chunkBytes);
const sizeAt = (file: File, index: number) => Math.min(file.chunkBytes, file.size - index * file.chunkBytes);

function findFile(db: DatabaseReader, accountId: string, fileId: string) {
  return db
    .query("files")
    .withIndex("by_file", (q) => q.eq("accountId", accountId).eq("fileId", fileId))
    .unique();
}
function chunksOf(db: DatabaseReader, { accountId, fileId }: Pick<Doc<"files">, "accountId" | "fileId">) {
  return db
    .query("chunks")
    .withIndex("by_file", (q) => q.eq("accountId", accountId).eq("fileId", fileId))
    .take(maxChunks);
}
function filesOf(db: DatabaseReader, accountId: string, published: boolean) {
  return db.query("files").withIndex("by_created", (q) => q.eq("accountId", accountId).eq("published", published));
}
// An expired stage holds nothing, even before the sweep retires it.
async function stages(db: DatabaseReader, accountId: string) {
  return (await filesOf(db, accountId, false).take(maxPoints())).filter((f) => f.expiresAt > Date.now());
}
const total = (files: Array<{ size: number }>) => files.reduce((sum, f) => sum + f.size, 0);

// Hide a file at once and queue its bytes for removal at `dueAt`. Queued
// bytes still count toward global capacity until they are gone. A file's
// global bytes are its declared size from reservation to retirement.
export async function retire(db: DatabaseWriter, file: Doc<"files">, dueAt: number) {
  const { accountId } = file;
  let staged = 0;
  for (const chunk of await chunksOf(db, file)) {
    staged += chunk.size;
    await db.delete(chunk._id);
    await db.insert("cleanup", { accountId, storageId: chunk.storageId, bytes: chunk.size, dueAt, attempts: 0 });
  }
  await db.delete(file._id);
  if (!file.published) return void (await shift(db, accountId, staged - file.size));
  const account = await findAccount(db, accountId);
  if (account) await db.patch(account._id, { fileBytes: (account.fileBytes ?? 0) - file.size });
}

async function missing(db: DatabaseReader, file: Doc<"files">) {
  if (file.published) return [];
  const present = new Set((await chunksOf(db, file)).map((c) => c.index));
  return Array.from({ length: count(file) }, (_, i) => i).filter((i) => !present.has(i));
}

const started = v.object({ published: v.boolean(), chunkBytes: v.number(), missing: v.array(v.number()) });

// Reserve the declared size and open a stage, or report what an earlier
// attempt with the same ID already holds. Never evicts a stored point.
const beginArgs = {
  ...proof,
  id: v.string(),
  kind: pointKind,
  bookmarkCount: v.number(),
  encryptionVersion: v.number(),
  codec: v.optional(v.literal("deflate-raw")),
  size: v.number(),
  sha256: v.string(),
};

async function stageUpload(
  db: DatabaseWriter,
  { id, kind, bookmarkCount, encryptionVersion, codec, size, sha256, ...args }: ObjectType<typeof beginArgs>,
) {
  const auth = await authenticate(db, args);
  if (!auth) return null;
  const refused = await throttle(db, auth.account);
  if (refused) return refused;
  const { accountId, deviceId, generation } = args;
  const budget = pointBytes(),
    bytes = chunkBytes();
  if (
    !pointId(id) ||
    !hex.test(sha256) ||
    encryptionVersion !== 1 ||
    !Number.isSafeInteger(bookmarkCount) ||
    bookmarkCount < 0 ||
    bookmarkCount > 1_000_000 ||
    !positive(size) ||
    size > Math.min(budget, bytes * maxChunks)
  )
    return "invalid";
  if (auth.account.rotate) return "rotation_required";
  const now = Date.now();
  // An expired stage, or one opened before a rotation, can never publish.
  for (const stale of await filesOf(db, accountId, false).take(batch)) {
    if (stale.expiresAt > now && stale.generation === generation) continue;
    await retire(db, stale, Math.min(stale.expiresAt, now));
    if (stale.expiresAt <= now) await measure(db, "points.stage_expired");
  }
  const existing = await findFile(db, accountId, id);
  if (existing && (existing.published || existing.expiresAt > now)) {
    const same =
      existing.size === size &&
      existing.sha256 === sha256 &&
      existing.point.kind === kind &&
      (existing.published || existing.deviceId === deviceId);
    if (!same) return "conflict";
    return { published: existing.published, chunkBytes: existing.chunkBytes, missing: await missing(db, existing) };
  }
  const points = await filesOf(db, accountId, true).take(maxPoints());
  const pending = await stages(db, accountId);
  // An open scheduled upload counts, so two devices cannot both start one.
  if (
    kind === "scheduled" &&
    [...points, ...pending].some((p) => p.point.kind === "scheduled" && p.point.createdAt > now - scheduledMs)
  )
    return "restore_point_recent";
  const unpinned = points.filter((p) => !p.point.pinned);
  const kept = (auth.account.fileBytes ?? 0) - total(unpinned);
  if (kept + size > budget || points.length - unpinned.length >= maxPoints()) return "restore_point_limit";
  if (pending.length >= liveStages || kept + total(pending) + size > budget) return "upload_pending";
  if (!(await shift(db, accountId, size))) return "storage_quota_exceeded";
  const file = {
    accountId,
    fileId: id,
    deviceId,
    generation,
    size,
    sha256,
    chunkBytes: bytes,
    expiresAt: now + stageMs,
    published: false,
    point: { kind, bookmarkCount, encryptionVersion, ...(codec && { codec }), pinned: false, createdAt: now },
  };
  await db.insert("files", file);
  return { published: false, chunkBytes: bytes, missing: Array.from({ length: count(file) }, (_, i) => i) };
}

export const begin = mutation({
  args: beginArgs,
  returns: v.union(
    v.null(),
    v.literal("invalid"),
    v.literal("conflict"),
    v.literal("rotation_required"),
    v.literal("restore_point_recent"),
    v.literal("restore_point_limit"),
    v.literal("upload_pending"),
    v.literal("storage_quota_exceeded"),
    started,
    limited,
  ),
  handler: async ({ db }, args) => {
    const result = await stageUpload(db, args);
    // Only the quota refusals are dictionary names; the rest are not counted.
    if (typeof result === "string") await measure(db, "points.refused." + result);
    return result;
  },
});

const target = { ...proof, id: v.string(), index: v.number() };

// The uploading device's live stage at this generation.
async function stageFor(db: DatabaseReader, { id, index, ...args }: ObjectType<typeof target>) {
  if (!(await authenticate(db, args))) return null;
  const file = await findFile(db, args.accountId, id);
  if (
    !file ||
    file.published ||
    file.deviceId !== args.deviceId ||
    file.generation !== args.generation ||
    file.expiresAt <= Date.now()
  )
    return "expired" as const;
  if (!Number.isSafeInteger(index) || index < 0 || index >= count(file)) return "invalid" as const;
  return file;
}

function chunkAt(db: DatabaseReader, file: Doc<"files">, index: number) {
  return db
    .query("chunks")
    .withIndex("by_file", (q) => q.eq("accountId", file.accountId).eq("fileId", file.fileId).eq("index", index))
    .unique();
}

// The account's rate limit for a device call made through an action.
async function spend(db: DatabaseWriter, args: ObjectType<typeof proof>) {
  const auth = await authenticate(db, args);
  return auth && throttle(db, auth.account);
}

// Authorize before spending a transfer. `record` checks everything again.
export const admit = internalMutation({
  args: target,
  returns: v.union(v.null(), v.literal("expired"), v.literal("invalid"), v.number(), limited),
  handler: async ({ db }, args) => {
    const { id: _id, index: _index, ...grant } = args;
    const refused = await spend(db, grant);
    if (refused) return refused;
    const file = await stageFor(db, args);
    return file === null || typeof file === "string" ? file : sizeAt(file, args.index);
  },
});

export const record = internalMutation({
  args: { ...target, storageId: v.id("_storage"), sha256: v.string() },
  returns: v.union(
    v.null(),
    v.literal("stored"),
    v.literal("duplicate"),
    v.literal("conflict"),
    v.literal("expired"),
    v.literal("invalid"),
  ),
  handler: async ({ db }, { storageId, sha256, ...args }) => {
    const file = await stageFor(db, args);
    if (file === null || typeof file === "string") return file;
    const stored = await db.system.get("_storage", storageId);
    if (!stored || stored.size !== sizeAt(file, args.index) || stored.sha256 !== base64(sha256)) return "invalid";
    const present = await chunkAt(db, file, args.index);
    if (present) return present.sha256 === sha256 ? "duplicate" : "conflict";
    const { accountId, fileId } = file;
    await db.insert("chunks", { accountId, fileId, index: args.index, storageId, size: stored.size, sha256 });
    await measure(db, "transfer.upload_mib", stored.size);
    return "stored";
  },
});

async function discard(storage: StorageWriter, id: Id<"_storage">) {
  // If this fails too, the orphan scan reclaims the bytes.
  await storage.delete(id).catch(() => {});
}

type Limited = Infer<typeof limited>;
type ChunkResult = "stored" | "conflict" | "expired" | "invalid" | "interrupted" | Limited | null;

// Repeating a chunk is safe. Different bytes at the same index conflict.
export const chunk = action({
  args: { ...target, bytes: v.bytes() },
  returns: v.union(
    v.null(),
    v.literal("stored"),
    v.literal("conflict"),
    v.literal("expired"),
    v.literal("invalid"),
    v.literal("interrupted"),
    limited,
  ),
  handler: async (ctx, { bytes, ...args }): Promise<ChunkResult> => {
    const size = await ctx.runMutation(internal.points.admit, args);
    if (typeof size !== "number") return size;
    if (bytes.byteLength !== size) return "invalid";
    let storageId: Id<"_storage">;
    try {
      storageId = await ctx.storage.store(new Blob([bytes]));
    } catch {
      await tallyFrom(ctx, [{ name: "storage.write_failed" }]);
      return "interrupted";
    }
    const result = await ctx.runMutation(internal.points.record, { ...args, storageId, sha256: await hexOf(bytes) });
    if (result === "stored") return result;
    await discard(ctx.storage, storageId);
    return result === "duplicate" ? "stored" : result;
  },
});

const stage = { ...proof, id: v.string() };

export const manifest = internalMutation({
  args: stage,
  returns: v.union(
    v.null(),
    v.literal("published"),
    v.literal("expired"),
    v.literal("incomplete"),
    v.object({ sha256: v.string(), chunks: v.array(v.object({ storageId: v.id("_storage"), sha256: v.string() })) }),
    limited,
  ),
  handler: async ({ db }, args) => {
    const { id: _id, ...grant } = args;
    const refused = await spend(db, grant);
    if (refused) return refused;
    if (!(await authenticate(db, args))) return null;
    if ((await findFile(db, args.accountId, args.id))?.published) return "published";
    const file = await stageFor(db, { ...args, index: 0 });
    if (file === null || typeof file === "string") return file && "expired";
    const chunks = await chunksOf(db, file);
    if (chunks.length !== count(file)) return "incomplete";
    return { sha256: file.sha256, chunks: chunks.map(({ storageId, sha256 }) => ({ storageId, sha256 })) };
  },
});

// A chunk that was lost or altered in storage is sent again.
export const drop = internalMutation({
  args: { ...stage, storageId: v.id("_storage") },
  returns: v.null(),
  handler: async ({ db }, { storageId, ...args }) => {
    const file = await stageFor(db, { ...args, index: 0 });
    const row = await db
      .query("chunks")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .unique();
    if (file === null || typeof file === "string" || row?.fileId !== file.fileId || row.accountId !== file.accountId)
      return null;
    await db.delete(row._id);
    await db.insert("cleanup", {
      accountId: file.accountId,
      storageId,
      bytes: row.size,
      dueAt: Date.now(),
      attempts: 0,
    });
    // The stage still holds its whole size, so these stored bytes come on top.
    await shift(db, file.accountId, row.size, true);
    await measure(db, "points.failed");
    return null;
  },
});

// Chunks that do not add up to the declared digest: start over.
export const abandon = internalMutation({
  args: stage,
  returns: v.null(),
  handler: async ({ db }, args) => {
    const file = await stageFor(db, { ...args, index: 0 });
    if (file !== null && typeof file !== "string") {
      await retire(db, file, Date.now());
      await measure(db, "points.failed");
    }
    return null;
  },
});

// Publish atomically: recheck the grant and generation, evict the oldest
// unpinned points (automatic kinds first) to fit, convert the reservation.
export const commit = internalMutation({
  args: { ...stage, chunks: v.array(v.id("_storage")) },
  returns: v.union(
    v.null(),
    v.literal("published"),
    v.literal("expired"),
    v.literal("incomplete"),
    v.literal("restore_point_limit"),
  ),
  handler: async ({ db }, { chunks, ...args }) => {
    if (!(await authenticate(db, args))) return null;
    if ((await findFile(db, args.accountId, args.id))?.published) return "published";
    const file = await stageFor(db, { ...args, index: 0 });
    if (file === null || typeof file === "string") return file && "expired";
    const rows = await chunksOf(db, file);
    if (rows.length !== chunks.length || rows.some((row, i) => row.index !== i || row.storageId !== chunks[i]))
      return "incomplete";
    const now = Date.now();
    const points = await filesOf(db, args.accountId, true).take(maxPoints());
    const victims = points
      .filter((p) => !p.point.pinned)
      .sort(
        (a, b) =>
          Number(a.point.kind === "manual") - Number(b.point.kind === "manual") ||
          a.point.createdAt - b.point.createdAt,
      );
    let used = total(points),
      held = points.length;
    const evicted: Doc<"files">[] = [];
    while ((used + file.size > pointBytes() || held >= maxPoints()) && victims.length) {
      const victim = victims.shift()!;
      evicted.push(victim);
      used -= victim.size;
      held--;
    }
    if (used + file.size > pointBytes() || held >= maxPoints()) {
      await retire(db, file, now);
      await measure(db, "points.refused.restore_point_limit");
      return "restore_point_limit";
    }
    for (const victim of evicted) await retire(db, victim, now + graceMs);
    await measure(db, "points.evicted", evicted.length);
    await measure(db, "points.published." + file.point.kind);
    const account = (await findAccount(db, args.accountId))!;
    await db.patch(account._id, { fileBytes: (account.fileBytes ?? 0) + file.size });
    await db.patch(file._id, { published: true });
    return "published";
  },
});

type PublishResult = "published" | "expired" | "incomplete" | "corrupt" | "restore_point_limit" | Limited | null;

export const publish = action({
  args: stage,
  returns: v.union(
    v.null(),
    v.literal("published"),
    v.literal("expired"),
    v.literal("incomplete"),
    v.literal("corrupt"),
    v.literal("restore_point_limit"),
    limited,
  ),
  handler: async (ctx, args): Promise<PublishResult> => {
    const manifest = await ctx.runMutation(internal.points.manifest, args);
    if (manifest === null || typeof manifest === "string" || "error" in manifest) return manifest;
    const parts: ArrayBuffer[] = [];
    for (const { storageId, sha256 } of manifest.chunks) {
      const bytes = await (await ctx.storage.get(storageId))?.arrayBuffer();
      if (!bytes || (await hexOf(bytes)) !== sha256) {
        await ctx.runMutation(internal.points.drop, { ...args, storageId });
        return "incomplete";
      }
      parts.push(bytes);
    }
    if ((await hexOf(await new Blob(parts).arrayBuffer())) !== manifest.sha256) {
      await ctx.runMutation(internal.points.abandon, args);
      return "corrupt";
    }
    return ctx.runMutation(internal.points.commit, { ...args, chunks: manifest.chunks.map((c) => c.storageId) });
  },
});

const metadata = v.object({ id: v.string(), deviceId: v.string(), sizeBytes: v.number(), ...point.fields });

// Newest first, with the account's restore point usage. No storage locations.
export const list = query({
  args: proof,
  returns: v.union(
    v.null(),
    v.object({
      points: v.array(metadata),
      usedBytes: v.number(),
      reservedBytes: v.number(),
      limitBytes: v.number(),
    }),
  ),
  handler: async ({ db }, args) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const points = await filesOf(db, args.accountId, true).order("desc").take(maxPoints());
    return {
      points: points.map((f) => ({ id: f.fileId, deviceId: f.deviceId, sizeBytes: f.size, ...f.point })),
      usedBytes: auth.account.fileBytes ?? 0,
      reservedBytes: total(await stages(db, args.accountId)),
      limitBytes: pointBytes(),
    };
  },
});

export const locate = internalQuery({
  args: target,
  returns: v.union(
    v.null(),
    v.literal("missing"),
    v.literal("unavailable"),
    v.object({
      storageId: v.id("_storage"),
      sha256: v.string(),
      bytes: v.number(),
      chunks: v.number(),
      size: v.number(),
      digest: v.string(),
    }),
  ),
  handler: async ({ db }, { id, index, ...args }) => {
    if (!(await authenticate(db, args))) return null;
    const file = await findFile(db, args.accountId, id);
    if (!file?.published || !Number.isSafeInteger(index) || index < 0 || index >= count(file)) return "missing";
    const row = await chunkAt(db, file, index);
    if (!row) return "unavailable";
    const { storageId, sha256, size: bytes } = row;
    return { storageId, sha256, bytes, chunks: count(file), size: file.size, digest: file.sha256 };
  },
});

type ReadResult =
  | null
  | "missing"
  | "unavailable"
  | { bytes: ArrayBuffer; chunks: number; size: number; sha256: string };

// One chunk per request, each checked against its recorded length and
// digest. Bytes that are gone or altered are never served, even in part.
export const read = action({
  args: target,
  returns: v.union(
    v.null(),
    v.literal("missing"),
    v.literal("unavailable"),
    v.object({ bytes: v.bytes(), chunks: v.number(), size: v.number(), sha256: v.string() }),
  ),
  handler: async (ctx, args): Promise<ReadResult> => {
    const found = await ctx.runQuery(internal.points.locate, args);
    if (found === null || typeof found === "string") return found;
    const bytes = await (await ctx.storage.get(found.storageId))?.arrayBuffer();
    if (!bytes || bytes.byteLength !== found.bytes || (await hexOf(bytes)) !== found.sha256) {
      await tallyFrom(ctx, [{ name: "storage.read_failed" }]);
      return "unavailable";
    }
    await tallyFrom(ctx, [{ name: "transfer.download_mib", by: bytes.byteLength }]);
    return { bytes, chunks: found.chunks, size: found.size, sha256: found.digest };
  },
});

async function published(db: DatabaseReader, { id, ...args }: ObjectType<typeof stage>) {
  const auth = await authenticate(db, args);
  if (!auth) return null;
  const file = await findFile(db, args.accountId, id);
  return file?.published ? file : ("missing" as const);
}

export const pin = mutation({
  args: { ...stage, pinned: v.boolean() },
  returns: v.union(v.null(), v.literal("accepted"), v.literal("missing"), v.literal("restore_point_pin_limit")),
  handler: async ({ db }, { pinned, ...args }) => {
    const file = await published(db, args);
    if (file === null || typeof file === "string") return file;
    if (pinned && !file.point.pinned) {
      const points = await filesOf(db, args.accountId, true).take(maxPoints());
      if (points.filter((p) => p.point.pinned).length >= maxPinned()) return "restore_point_pin_limit";
    }
    await db.patch(file._id, { point: { ...file.point, pinned } });
    return "accepted";
  },
});

// Removing hides the point and releases its bytes from the account at once.
export const remove = mutation({
  args: stage,
  returns: v.boolean(),
  handler: async ({ db }, { id, ...args }) => {
    if (!(await authenticate(db, args))) return false;
    const file = await findFile(db, args.accountId, id);
    if (file) {
      await retire(db, file, Date.now() + graceMs);
      await measure(db, "points.removed");
    }
    return true;
  },
});

// Restore state only. The rollback itself is ordinary operations (§16.4).
export const applied = mutation({
  args: { ...stage, mode: v.union(v.literal("merge"), v.literal("exact")) },
  returns: v.boolean(),
  handler: async ({ db }, { mode: _mode, ...args }) => {
    const file = await published(db, args);
    if (file === null || typeof file === "string") return false;
    await db.patch(file._id, { point: { ...file.point, lastRestoredAt: Date.now() } });
    await measure(db, "points.restored");
    return true;
  },
});

async function advance(db: DatabaseWriter, name: Doc<"scans">["name"], after: number) {
  const row = await db
    .query("scans")
    .withIndex("by_name", (q) => q.eq("name", name))
    .unique();
  if (row) await db.patch(row._id, { after });
  else await db.insert("scans", { name, after });
}
const progress = async (db: DatabaseReader, name: Doc<"scans">["name"]) =>
  (
    await db
      .query("scans")
      .withIndex("by_name", (q) => q.eq("name", name))
      .unique()
  )?.after ?? 0;

// Unpinned points past retention, never an account's newest.
async function prune(db: DatabaseWriter, now: number) {
  const after = await progress(db, "retention");
  const rows = await db
    .query("files")
    .withIndex("by_age", (q) =>
      q
        .eq("published", true)
        .eq("point.pinned", false)
        .gt("point.createdAt", after)
        .lt("point.createdAt", now - retentionMs()),
    )
    .take(batch);
  for (const file of rows) {
    const newest = await filesOf(db, file.accountId, true).order("desc").first();
    if (newest?._id === file._id) continue;
    await retire(db, file, now + graceMs);
    await measure(db, "points.expired");
  }
  await advance(db, "retention", rows.length === batch ? rows.at(-1)!.point.createdAt : 0);
  return rows.length === batch;
}

// Bytes no row references, from a transfer that stored but never recorded.
// ponytail: cycles through all of storage a page per pass; index stored
// bytes by upload if the store grows past what a cycle of its passes can cover.
async function orphans(db: DatabaseWriter, storage: StorageWriter, now: number) {
  const after = await progress(db, "orphans");
  const rows = await db.system
    .query("_storage")
    .withIndex("by_creation_time", (q) => q.gt("_creationTime", after).lt("_creationTime", now - graceMs))
    .take(scanSize);
  for (const { _id } of rows) {
    const used =
      (await db
        .query("chunks")
        .withIndex("by_storage", (q) => q.eq("storageId", _id))
        .first()) ??
      (await db
        .query("cleanup")
        .withIndex("by_storage", (q) => q.eq("storageId", _id))
        .first());
    if (!used) await discard(storage, _id);
  }
  await advance(db, "orphans", rows.length === scanSize ? rows.at(-1)!._creationTime : 0);
}

export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async ({ db, storage, scheduler }): Promise<null> => {
    const now = Date.now();
    const expired = await db
      .query("files")
      .withIndex("by_stage", (q) => q.eq("published", false).lte("expiresAt", now))
      .take(batch);
    for (const file of expired) await retire(db, file, file.expiresAt);
    await measure(db, "points.stage_expired", expired.length);
    let more = expired.length === batch;
    more = (await prune(db, now)) || more;
    // Removal is retried on every pass until the bytes are gone.
    const due = await db
      .query("cleanup")
      .withIndex("by_due", (q) => q.lte("dueAt", now))
      .take(batch);
    let failed = false;
    for (const row of due) {
      try {
        if (await db.system.get("_storage", row.storageId)) await storage.delete(row.storageId);
      } catch {
        failed = true;
        await db.patch(row._id, { attempts: row.attempts + 1 });
        await measure(db, "storage.cleanup_failed");
        continue;
      }
      await db.delete(row._id);
      // Back to the account's lease, or to capacity once the account is gone.
      await shift(db, row.accountId, -row.bytes);
    }
    more ||= due.length === batch && !failed;
    await orphans(db, storage, now);
    if (more) await scheduler.runAfter(0, internal.points.sweep, {});
    return null;
  },
});
