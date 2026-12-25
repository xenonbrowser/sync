import {
  assertSupportedEnvelopeVersion,
  buildOperationAad,
  decryptWithSdek,
  encryptWithSdek,
  getSdek,
  UnsupportedEnvelopeVersionError,
} from "../crypto";
import {
  clearFieldState,
  countPendingOperations,
  type DeviceRecord,
  enqueueOperationsBatch,
  getAppliedOperationIds,
  getDevice,
  getPendingOperations,
  getSyncState,
  markAppliedBatch,
  markUploadInFlightRecords,
  updateSyncState,
  removeFromQueue,
  replaceQueuedOperations,
  requeueInFlightRecords,
  reserveSequenceBatch,
  tickLamportClock,
  type PendingOperationRecord,
  type SyncStateRecord,
} from "../storage/db";
import { createSdekResolver } from "../hosted/crypto";
import { HOSTED_UPLOAD_BATCH } from "../hosted/replication";
import { isHosted } from "../hosted/service";
import { isSelected } from "../hosted/collections";
import { recordLocalFieldStatesBatch } from "./conflict";
import {
  ApiError,
  NetworkError,
  ReauthRequiredError,
  acknowledgeChanges,
  downloadChanges,
  fetchSnapshot,
  uploadOperations,
} from "../api/client";
import { isConnected as isWebSocketConnected } from "../api/websocket";
import { isBulkContainer } from "./bulk-container";
import type {
  DownloadResponse,
  HeldReason,
  BookmarkPayload,
  LocalOperation,
  ObjectType,
  OperationOut,
  OperationType,
  SnapshotObject,
  SnapshotResponse,
  UploadRejection,
} from "./types";
import { uuidv7 } from "../util/uuid";
import { yieldToEventLoop } from "../util/yield";
import { chunk } from "../util/chunk";

// --- Applier registry ---------------------------------------------------
// The bookmarks/history/tabs modules register appliers at load, keeping this
// engine free of chrome.* knowledge (docs/architecture.md).

export type ObjectApplier = (op: OperationOut, payload: unknown) => Promise<void>;

const appliers = new Map<ObjectType, ObjectApplier>();

export function registerApplier(objectType: ObjectType, applier: ObjectApplier): void {
  appliers.set(objectType, applier);
}

export type BatchObjectApplier = (items: Array<{ op: OperationOut; payload: unknown }>) => Promise<void>;

const batchAppliers = new Map<ObjectType, BatchObjectApplier>();

/** Optional fast path for types whose per-object IO is expensive. Items are
 * grouped by applier and keep their wire order within each. Types that depend
 * on each other must share one applier: deleting a folder takes its bookmarks
 * with it, so a restore of one has to come after that delete. Between appliers
 * the order doesn't matter. */
export function registerBatchApplier(objectType: ObjectType, applier: BatchObjectApplier): void {
  batchAppliers.set(objectType, applier);
}

/** Unknown object types are never applied, but must not fail the batch. */
async function dispatchToApplier(op: OperationOut, payload: unknown): Promise<void> {
  const applier = appliers.get(op.objectType);
  if (!applier) {
    console.warn("Xenon Sync: no applier registered for object type", op.objectType);
    return;
  }

  await applier(op, payload);
}

type DecryptedItem = { op: OperationOut; payload: unknown };

function pushToGroup<K>(groups: Map<K, DecryptedItem[]>, applier: K, item: DecryptedItem): DecryptedItem[] {
  let group = groups.get(applier);
  if (!group) {
    group = [];
    groups.set(applier, group);
  }
  group.push(item);
  return group;
}

// --- Status -------------------------------------------------------------

export type SyncStatus = "idle" | "syncing" | "error" | "needs_reauth";

let listeners: Array<(status: SyncStatus, detail?: string, code?: string) => void> = [];
export function onStatusChange(cb: (status: SyncStatus, detail?: string, code?: string) => void): () => void {
  listeners.push(cb);
  return () => {
    listeners = listeners.filter((l) => l !== cb);
  };
}
function emitStatus(status: SyncStatus, detail?: string, code?: string) {
  for (const cb of listeners) cb(status, detail, code);
}

/** A short code for the failures the popup words itself (in the user's
 * language); anything else reaches it only as the English message. */
export function syncErrorCode(err: unknown): string | undefined {
  if (err instanceof ApiError) return err.status === 429 ? "rate_limited" : err.code;
  // Other TypeErrors are bugs and keep their own message.
  if (err instanceof NetworkError) return "network";
  if (err instanceof UnreadableRecordError || err instanceof UploadHeldError) return err.code;
  return undefined;
}

// --- Local operations -----------------------------------------------------

export interface CreatedOperation {
  operation: LocalOperation;
  deviceId: string;
}

export interface PendingLocalOperation {
  objectType: ObjectType;
  objectId: string;
  operationType: OperationType;
  payload: unknown;
  visitHours?: Record<string, number>;
}

// The AEAD is pure TS on the single service-worker thread. Yielding every
// few items keeps popup messages and chrome.* events responsive during bulk
// encrypt/decrypt; it doesn't make the work finish sooner.
const CRYPTO_YIELD_CHUNK = 25;

/** Creates, encrypts and (by default) enqueues operations for changes the
 * caller has already applied to the browser (docs/protocol.md §15.1).
 * Sequence and Lamport values increase one per item in array order, but are
 * reserved in one transaction. */
export async function createLocalOperationsBatch(
  items: PendingLocalOperation[],
  options?: { enqueue?: boolean },
): Promise<CreatedOperation[]> {
  if (items.length === 0) return [];

  const device = await getDevice();
  if (!device) throw new Error("cannot create operation: no device registered");
  // Whatever captured it: a Xenon Account never holds history (docs/protocol.md §18.2).
  if (isHosted(device)) items = items.filter((item) => item.objectType !== "historyVisit");
  if (items.length === 0) return [];

  const { startDeviceSequence, startLamport } = await reserveSequenceBatch(items.length);
  const sdek = await getSdek(device.accountKey, device.accountKeyVersion);

  const operations: LocalOperation[] = [];
  for (let start = 0; start < items.length; start += CRYPTO_YIELD_CHUNK) {
    const end = Math.min(start + CRYPTO_YIELD_CHUNK, items.length);
    for (let i = start; i < end; i++) {
      const item = items[i];
      const wirePayload = encryptWithSdek(
        item.payload,
        sdek,
        device.accountKeyVersion,
        buildOperationAad(item.objectType, item.objectId, item.operationType),
      );
      operations.push({
        operationId: uuidv7(),
        deviceSequence: startDeviceSequence + i + 1,
        lamportTimestamp: startLamport + i + 1,
        objectType: item.objectType,
        objectId: item.objectId,
        operationType: item.operationType,
        encryptionVersion: 1,
        payload: wirePayload,
        visitHours: item.visitHours,
      });
    }
    if (end < items.length) await yieldToEventLoop();
  }

  if (options?.enqueue !== false) {
    await enqueueOperationsBatch(operations, device.deviceId);
  }
  return operations.map((operation) => ({ operation, deviceId: device.deviceId }));
}

// --- Upload ---------------------------------------------------------------

// Matches the server's MAX_OPERATIONS_PER_BATCH (server/src/sync/routes.rs).
const MAX_UPLOAD_BATCH = 500;

// Several batches per cycle so a backfill backlog catches up quickly;
// bounded so a batch that never resolves can't spin the worker forever.
const MAX_BATCHES_PER_CYCLE = 50;

// "object_not_found" is requeued because it's usually an ordering race (an
// update uploaded before its create landed). But if the create itself was
// permanently rejected, the dependents would requeue forever; this caps
// them. `attempts` only advances on an explicit per-operation rejection,
// never on a request-level failure, and at most once per uploadPending call,
// so an outage or rate limit can never cause local changes to be dropped.
export const MAX_UPLOAD_ATTEMPTS = 20;

/** Splits per-operation rejections into "requeue" (an ordering race) and
 * "drop" (any other reason; retrying as-is will never succeed). */
export function classifyRejections(rejected: UploadRejection[]): {
  toRequeue: string[];
  toRemove: string[];
} {
  const toRequeue: string[] = [];
  const toRemove: string[] = [];
  for (const rejection of rejected) {
    if (rejection.reason === "object_not_found") {
      toRequeue.push(rejection.operationId);
    } else {
      toRemove.push(rejection.operationId);
    }
  }
  return { toRequeue, toRemove };
}

function isBookmarkRestore(op: LocalOperation): boolean {
  return op.operationType === "restore" && (op.objectType === "bookmark" || op.objectType === "bookmarkFolder");
}

/** Re-sends rejected `restore` operations as `create` operations for the same
 * objectId and payload. `restore` is not an origination operation, so the
 * server rejects it for an object it has no record of (a restore point can
 * hold a bookmark the account never uploaded, e.g. one captured by a
 * `pre_import` point). The server never knew the object, so there is no
 * tombstone to clear and a create is the right operation. The replacement
 * gets a new operation id, device sequence and Lamport value, and its field
 * state is recorded under the new key. */
async function reissueRestoresAsCreate(records: PendingOperationRecord[]): Promise<void> {
  const device = await getDevice();
  if (!device) return;
  const resolveSdek = createSdekResolver(device);
  const sdek = await getSdek(device.accountKey, device.accountKeyVersion);

  const decoded: Array<{ record: PendingOperationRecord; payload: BookmarkPayload }> = [];
  const unreadable: string[] = [];
  for (const record of records) {
    const { operation } = record;
    try {
      const envelope = operation.payload as Parameters<typeof decryptWithSdek>[0];
      const payload = decryptWithSdek(
        envelope,
        await resolveSdek(envelope.keyVersion),
        buildOperationAad(operation.objectType, operation.objectId, "restore"),
      ) as BookmarkPayload;
      decoded.push({ record, payload });
    } catch (err) {
      console.error("Xenon Sync: dropping a restore that cannot be re-issued", operation.operationId, err);
      unreadable.push(operation.operationId);
    }
  }
  if (decoded.length === 0) {
    await removeFromQueue(unreadable);
    return;
  }

  const { startDeviceSequence, startLamport } = await reserveSequenceBatch(decoded.length);
  const replacements: LocalOperation[] = decoded.map(({ record, payload }, i) => ({
    operationId: uuidv7(),
    deviceSequence: startDeviceSequence + i + 1,
    lamportTimestamp: startLamport + i + 1,
    objectType: record.operation.objectType,
    objectId: record.operation.objectId,
    operationType: "create",
    encryptionVersion: 1,
    payload: encryptWithSdek(
      payload,
      sdek,
      device.accountKeyVersion,
      buildOperationAad(record.operation.objectType, record.operation.objectId, "create"),
    ),
  }));
  await replaceQueuedOperations(
    records.map((r) => r.operation.operationId),
    replacements,
    device.deviceId,
  );

  await recordLocalFieldStatesBatch(
    replacements.flatMap((operation, i) => {
      const payload = decoded[i].payload;
      const key = {
        lamportTimestamp: operation.lamportTimestamp,
        deviceId: device.deviceId,
        operationId: operation.operationId,
        operationType: "create" as const,
      };
      return [
        { objectId: operation.objectId, field: "liveness", key, value: "live" },
        { objectId: operation.objectId, field: "title", key, value: payload.title },
        { objectId: operation.objectId, field: "url", key, value: payload.url },
        {
          objectId: operation.objectId,
          field: "move",
          key,
          value: { parent: payload.parent, position: payload.position },
        },
      ];
    }),
  );
}

/** Gives queued operations new places in the device's sequence, behind what the
 * service took meanwhile. Their IDs and ordering keys stay, so every device
 * still arbitrates them as when they were made. */
async function moveToEndOfSequence(records: PendingOperationRecord[], deviceId: string): Promise<void> {
  const { startDeviceSequence } = await reserveSequenceBatch(records.length);
  const moved = records.map(({ operation }, i) => ({ ...operation, deviceSequence: startDeviceSequence + i + 1 }));
  await replaceQueuedOperations([], moved, deviceId);
}

/** The hosted service refuses new writes for a reason the user has to deal
 * with, such as a full account. Everything stays queued as it was. */
export class UploadHeldError extends Error {
  constructor(readonly code: HeldReason) {
    super(`uploads are held back: ${code}`);
  }
}

/** Returns true when the batch budget ran out with a full final batch, i.e.
 * more backlog may remain. */
export async function uploadPending(): Promise<boolean> {
  // Read before the queue, so its operations are only ever sent as the device
  // that made them.
  const device = await getDevice();
  const deviceId = device?.deviceId;
  const batchLimit = isHosted(device) ? HOSTED_UPLOAD_BATCH : MAX_UPLOAD_BATCH;
  // Ops requeued as object_not_found in this call are skipped by later
  // batches, so they neither block the head of the queue nor burn through
  // attempts before a download can land their dependency.
  const requeuedThisCycle = new Set<string>();
  let lastBatchFull = false;

  for (let batch = 0; batch < MAX_BATCHES_PER_CYCLE; batch++) {
    const pending = await getPendingOperations(batchLimit, requeuedThisCycle);
    if (pending.length === 0) return false;
    lastBatchFull = pending.length >= batchLimit;

    const stuck = pending.filter((p) => p.attempts >= MAX_UPLOAD_ATTEMPTS);
    if (stuck.length > 0) {
      console.error(
        "Xenon Sync: dropping operations stuck after max upload attempts",
        stuck.map((p) => p.operation.operationId),
      );
      await removeFromQueue(stuck.map((p) => p.operation.operationId));
    }
    const retryable = pending.filter(
      (p) => p.attempts < MAX_UPLOAD_ATTEMPTS && !requeuedThisCycle.has(p.operation.operationId),
    );

    if (retryable.length === 0) {
      // Without dropped stuck items there's no progress to continue from.
      if (stuck.length === 0 || pending.length < batchLimit) return false;
      continue;
    }

    await markUploadInFlightRecords(retryable);
    const retryableById = new Map(retryable.map((p) => [p.operation.operationId, p]));

    let progressed = stuck.length > 0;
    // Replacements for rejected restores are queued behind this batch, and
    // the same call should send them.
    let reissued = false;
    let heldBy: HeldReason | undefined;
    let own: DownloadResponse | undefined;
    try {
      const response = await uploadOperations(
        retryable.map((p) => p.operation),
        undefined,
        deviceId,
      );
      const resolved = [...response.accepted, ...response.duplicate];
      await removeFromQueue(resolved);
      progressed = progressed || resolved.length > 0;
      cycleMovedOps += resolved.length + response.rejected.length;
      // History visits alone don't count as activity.
      const significantIds = new Set(
        retryable.filter((p) => p.operation.objectType !== "historyVisit").map((p) => p.operation.operationId),
      );
      for (const id of resolved) if (significantIds.has(id)) cycleMovedSignificantOps++;
      for (const r of response.rejected) if (significantIds.has(r.operationId)) cycleMovedSignificantOps++;

      const { toRequeue, toRemove } = classifyRejections(response.rejected);
      for (const rejection of response.rejected) {
        if (rejection.reason !== "object_not_found") {
          console.error("Xenon Sync: dropping operation after rejection", rejection);
        }
      }

      // A restore of an object the server never saw can't succeed by
      // waiting: it is sent again as a create (reissueRestoresAsCreate).
      const unknownRestores = toRequeue
        .map((id) => retryableById.get(id))
        .filter((r): r is PendingOperationRecord => r !== undefined && isBookmarkRestore(r.operation));
      if (unknownRestores.length > 0) {
        await reissueRestoresAsCreate(unknownRestores);
        progressed = true;
        reissued = true;
      }
      const reissuedIds = new Set(unknownRestores.map((r) => r.operation.operationId));
      const waiting = toRequeue.filter((id) => !reissuedIds.has(id));
      if (waiting.length > 0) {
        // An explicit per-operation verdict, so it counts as an attempt.
        await requeueInFlightRecords(
          waiting.map((id) => retryableById.get(id)).filter((r) => r !== undefined),
          true,
        );
        for (const id of waiting) requeuedThisCycle.add(id);
        progressed = true;
      }
      if (toRemove.length > 0) {
        await removeFromQueue(toRemove);
        progressed = true;
      }
      const recordsOf = (ids: string[] = []) => ids.map((id) => retryableById.get(id)).filter((r) => r !== undefined);
      const passed = recordsOf(response.outOfSequence);
      if (passed.length > 0) {
        await moveToEndOfSequence(passed, deviceId!);
        progressed = true;
        reissued = true;
      }
      await requeueInFlightRecords(recordsOf(response.held));
      heldBy = response.heldBy;
      own = response.own;
      if (resolved.length > 0 && !own) uploadedUnfetched = true;
    } catch (err) {
      // The server never judged these individually: requeue without
      // counting an attempt.
      await requeueInFlightRecords(retryable);
      throw err;
    }

    if (own) await applyPage(own, await getSyncState(), await stillConnected(device!));
    if (heldBy) throw new UploadHeldError(heldBy);
    if (!progressed) return false;
    if (pending.length < batchLimit && !reissued) return false;
    await yieldToEventLoop();
  }
  return lastBatchFull;
}

// --- Download -------------------------------------------------------------

/** The device as it is now: a request may have picked up changed keys. Throws
 * if it was disconnected or replaced while the request was pending, so what
 * the old connection returned is dropped. */
async function stillConnected(device: DeviceRecord): Promise<DeviceRecord> {
  const current = await getDevice();
  if (current?.deviceId !== device.deviceId) throw new Error("the device was disconnected");
  return current;
}

const MAX_DOWNLOAD_PAGES_PER_CYCLE = 50;

// How many applied operations are recorded per applied_operations write. An
// operation must never be applied twice (docs/protocol.md §15.6), and a crash
// re-applies everything since the last write, which isn't idempotent for
// every applier. 50 bounds that window while avoiding one transaction per op.
const MARK_APPLIED_CHUNK = 50;

/** A bulk history import is the one operation whose payload is not a single
 * envelope: it is a plaintext container (visit count, layout versions) around
 * separately encrypted segments (docs/protocol.md §8.3.1). */
function isBulkImportOp(op: Pick<OperationOut, "objectType" | "operationType">): boolean {
  return op.objectType === "historyVisit" && op.operationType === "bulkImport";
}

/** Throws `UnsupportedEnvelopeVersionError` if the payload holds an envelope
 * in a format this client can't read. Only inspects the `v` tags, so it is
 * cheap enough to run over a whole snapshot before anything is applied. */
function assertEnvelopeVersionsSupported(op: Pick<OperationOut, "objectType" | "operationType" | "payload">): void {
  if (isBulkImportOp(op)) {
    if (isBulkContainer(op.payload)) {
      for (const segment of op.payload.segments) assertSupportedEnvelopeVersion(segment);
    }
    return;
  }
  assertSupportedEnvelopeVersion(op.payload);
}

/** A hosted record this device can't authenticate. The hosted service gives no
 * reason to have one, so it is never skipped (docs/encryption.md §10.3): the
 * cycle stops in front of it, like for an unsupported envelope. */
class UnreadableRecordError extends Error {
  readonly code = "unreadable_record";
}

/** Returns undefined for an operation that can't be decrypted, so it is
 * skipped instead of wedging the loop. For a hosted device it throws instead.
 *
 * SEC-13: an unencrypted operation (`encryptionVersion < 1`) is treated the
 * same way. This client never produces one, so a server sending one is
 * broken or malicious.
 *
 * The exception is an envelope in a format this client doesn't understand
 * (`UnsupportedEnvelopeVersionError`): that is data from a different client
 * version, not corruption, so it is thrown to stop the cycle. The caller must
 * then leave the operation unmarked and the cursor behind it, so it is
 * retried after the user updates the extension. */
async function decryptWithResolver(
  op: OperationOut,
  resolveSdek: (keyVersion: number) => Promise<Uint8Array>,
  hosted: boolean,
): Promise<{ payload: unknown } | undefined> {
  if (hosted) {
    // History is no hosted collection, encrypted or not.
    if (op.objectType === "historyVisit") throw new UnreadableRecordError("unsupported collection");
    const decrypted = await decryptWithResolver(op, resolveSdek, false);
    if (!decrypted) throw new UnreadableRecordError("a synced record could not be authenticated");
    return decrypted;
  }
  if (op.encryptionVersion < 1) {
    console.warn("Xenon Sync: rejecting unencrypted operation, skipping", op.operationId);
    return undefined;
  }
  assertEnvelopeVersionsSupported(op);
  if (isBulkImportOp(op)) {
    // Each segment is authenticated (with this op's objectId in its AAD)
    // when the history applier expands it, so the container is passed on
    // as-is. Anything else claiming to be a bulk import is rejected here,
    // rather than reaching the applier as an unauthenticated payload.
    if (isBulkContainer(op.payload)) return { payload: op.payload };
    console.warn("Xenon Sync: bulk history operation without a container, skipping", op.operationId);
    return undefined;
  }
  try {
    const envelope = op.payload as Parameters<typeof decryptWithSdek>[0];
    const sdek = await resolveSdek(envelope.keyVersion);
    const aad = buildOperationAad(op.objectType, op.objectId, op.operationType);
    return { payload: decryptWithSdek(envelope, sdek, aad) };
  } catch (err) {
    console.warn("Xenon Sync: could not decrypt operation, skipping", op.operationId, err);
    return undefined;
  }
}

/** Applies one page and moves the cursor past it. Returns whether it held
 * anything new. */
async function applyPage(response: DownloadResponse, state: SyncStateRecord, device: DeviceRecord): Promise<boolean> {
  let sinceYield = 0;
  const resolveSdek = createSdekResolver(device);

  cycleMovedOps += response.operations.length;
  for (const op of response.operations) {
    if (op.objectType !== "historyVisit") cycleMovedSignificantOps++;
  }

  // docs/protocol.md §4.2: receiving operations moves the clock past them,
  // before any is applied. Otherwise an edit made right after a remote
  // change shows up could carry an older timestamp than that change, lose
  // to it on every other device, and leave the devices disagreeing.
  const newestReceived = response.operations.reduce((max, op) => Math.max(max, op.lamportTimestamp), 0);
  if (newestReceived > 0) await tickLamportClock(newestReceived);

  const alreadyApplied = await getAppliedOperationIds(response.operations.map((op) => op.operationId));

  let appliedBuffer: string[] = [];
  const flushAppliedBuffer = async () => {
    if (appliedBuffer.length === 0) return;
    // The next connection must not find this one's operations marked.
    await stillConnected(device);
    await markAppliedBatch(appliedBuffer);
    appliedBuffer = [];
  };
  const markApplied = async (operationId: string) => {
    appliedBuffer.push(operationId);
    if (appliedBuffer.length >= MARK_APPLIED_CHUNK) await flushAppliedBuffer();
  };

  const batchBuffers = new Map<BatchObjectApplier, DecryptedItem[]>();
  const flushBatchBuffer = async (applier: BatchObjectApplier) => {
    const items = batchBuffers.get(applier);
    if (!items || items.length === 0) return;
    batchBuffers.set(applier, []);
    await stillConnected(device);
    await applier(items);
    for (const { op } of items) await markApplied(op.operationId);
  };
  const flushAllBatchBuffers = async () => {
    for (const applier of batchBuffers.keys()) {
      await flushBatchBuffer(applier);
    }
  };

  for (const op of response.operations) {
    if (alreadyApplied.has(op.operationId)) continue;

    // Own history echoes would be discarded by the applier anyway, so skip
    // the decrypt. Other types' echoes still go through LWW bookkeeping.
    if (op.objectType === "historyVisit" && op.deviceId === device.deviceId) {
      await markApplied(op.operationId);
      continue;
    }

    let decrypted;
    try {
      decrypted = await decryptWithResolver(op, resolveSdek, isHosted(device));
    } catch (err) {
      // Everything before this operation was applied; record that so the
      // retry (this page is re-downloaded, since its cursor is never
      // persisted) doesn't apply it twice. This operation and everything
      // after it stay unmarked.
      if (err instanceof UnsupportedEnvelopeVersionError || err instanceof UnreadableRecordError) {
        await flushAllBatchBuffers();
        await flushAppliedBuffer();
      }
      throw err;
    }
    if (++sinceYield >= CRYPTO_YIELD_CHUNK) {
      sinceYield = 0;
      await yieldToEventLoop();
      await stillConnected(device);
    }
    if (!decrypted) {
      await markApplied(op.operationId);
      continue;
    }

    const batchApplier = batchAppliers.get(op.objectType);
    if (batchApplier) {
      const buffer = pushToGroup(batchBuffers, batchApplier, { op, payload: decrypted.payload });
      // Same crash window as the per-op path, so flushed on the same cadence.
      if (buffer.length >= MARK_APPLIED_CHUNK) await flushBatchBuffer(batchApplier);
      continue;
    }

    await dispatchToApplier(op, decrypted.payload);
    await markApplied(op.operationId);
  }
  await flushAllBatchBuffers();
  await flushAppliedBuffer();

  // An empty page with an unchanged cursor carries nothing new, so idle
  // ticks don't write IndexedDB. A moved cursor is always persisted.
  if (response.operations.length === 0 && response.nextCursor === state.cursor) return false;
  // Not `{ ...state }`: applying a page can take a while, and operations
  // captured meanwhile have advanced the device sequence since `state`
  // was read. Only the cursor is ours to write.
  await updateSyncState({ cursor: response.nextCursor, lastSyncAt: new Date().toISOString() }, device.deviceId);
  return true;
}

/** Returns true when the page budget ran out with more still available. */
export async function downloadAndApply(): Promise<boolean> {
  let device = await getDevice();
  if (!device) return false;

  // One snapshot per call: a cursor still stale right after a snapshot
  // (compaction race) must not trigger a snapshot on every page.
  let snapshotTaken = false;

  for (let page = 0; page < MAX_DOWNLOAD_PAGES_PER_CYCLE; page++) {
    const state = await getSyncState();

    let response;
    try {
      response = state.cursorGeneration
        ? await downloadChanges(state.cursor, undefined, state.cursorGeneration)
        : await downloadChanges(state.cursor);
    } catch (err) {
      if (err instanceof ApiError && (err.code === "cursor_too_old" || err.code === "cursor_invalid")) {
        // Compaction moves the floor forward. Restoring an older backup
        // can move the ceiling back. Both require a fresh snapshot (§10.1).
        if (snapshotTaken) throw err;
        snapshotTaken = true;
        const snapshot = await fetchSnapshot();
        device = await stillConnected(device);
        await applySnapshot(snapshot, device);
        cycleMovedOps += snapshot.objects.length + snapshot.tombstones.length;
        for (const obj of snapshot.objects) {
          if (obj.objectType !== "historyVisit") cycleMovedSignificantOps++;
        }
        cycleMovedSignificantOps += snapshot.tombstones.length;
        await yieldToEventLoop();
        continue;
      }
      throw err;
    }

    device = await stillConnected(device);
    const moved = await applyPage(response, state, device);
    if (isHosted(device)) {
      if (moved && !response.hasMore) acknowledgeChanges(device);
      // The popup shows when the account last confirmed this browser is current.
      if (!moved) await updateSyncState({ lastSyncAt: new Date().toISOString() }, device.deviceId);
    }

    if (!response.hasMore) return false;
    await yieldToEventLoop();
  }
  return true;
}

// --- Snapshot resync ------------------------------------------------------

// A tombstone has no operationType, so it's synthesized as the type each
// applier treats as terminal (mirrors server/src/sync/vocabulary.rs).
const TERMINAL_OPERATION_TYPE: Partial<Record<ObjectType, OperationType>> = {
  bookmark: "delete",
  bookmarkFolder: "delete",
  tab: "close",
  window: "close",
  tabGroup: "delete",
  extensionStorageEntry: "delete",
};

// Never equal to a real device id. Using this device's own id would make
// the history applier discard the snapshot's visits as local echoes.
const SNAPSHOT_DEVICE_ID = "00000000-0000-0000-0000-000000000000";

// Bounds decrypted items held in memory and the size of each batch-applier call.
const SNAPSHOT_DISPATCH_CHUNK = 500;

// Tombstones touch distinct objects, so they can be applied concurrently.
const TOMBSTONE_APPLY_CONCURRENCY = 10;

/** `fields` with an ordering key is a snapshot object: it keeps the key of the
 * operation that produced it, so later operations are arbitrated against it
 * exactly as on the devices that applied that operation directly. History
 * visits (never arbitrated, see SNAPSHOT_DEVICE_ID), tombstones and objects
 * from snapshots without a stored key get `lamportTimestamp` and synthetic ids. */
function syntheticSnapshotOp(
  snapshot: SnapshotResponse,
  lamportTimestamp: number,
  fields: Pick<OperationOut, "objectType" | "objectId" | "operationType" | "encryptionVersion" | "payload"> &
    Partial<Pick<SnapshotObject, "lamportTimestamp" | "deviceId" | "operationId">>,
): OperationOut {
  const keepKey =
    !!fields.lamportTimestamp && !!fields.deviceId && !!fields.operationId && fields.objectType !== "historyVisit";
  return {
    operationId: keepKey ? fields.operationId! : uuidv7(),
    deviceId: keepKey ? fields.deviceId! : SNAPSHOT_DEVICE_ID,
    deviceSequence: 0,
    lamportTimestamp: keepKey ? fields.lamportTimestamp! : lamportTimestamp,
    objectType: fields.objectType,
    objectId: fields.objectId,
    operationType: fields.operationType,
    encryptionVersion: fields.encryptionVersion,
    payload: fields.payload,
    serverCursor: snapshot.snapshotCursor,
    createdAt: new Date().toISOString(),
  };
}

/** docs/protocol.md §11: rebuilds local state from a full snapshot after
 * `cursor_too_old` or `cursor_invalid`. Objects go through the normal appliers so behavior
 * matches incremental sync; field state is cleared first so each field lands
 * unconditionally. The synthetic operationIds are random, so they are not
 * recorded in applied_operations (they could never match a server op). */
let preSnapshotHooks: Array<() => Promise<void>> = [];

/** Runs before a snapshot resync clears local field state, while the local
 * tree is still what this device had. Failures are logged and never block the
 * resync. */
export function registerPreSnapshotHook(hook: () => Promise<void>): void {
  preSnapshotHooks.push(hook);
}

export function clearPreSnapshotHooksForTesting(): void {
  preSnapshotHooks = [];
}

export async function applySnapshot(snapshot: SnapshotResponse, device: DeviceRecord): Promise<void> {
  // Before anything is cleared or applied: a snapshot with an unreadable
  // envelope must leave local state exactly as it was, and the cursor behind
  // the snapshot, so the whole resync is retried after an update.
  for (const obj of snapshot.objects) {
    if (obj.encryptionVersion >= 1) assertEnvelopeVersionsSupported(obj);
  }

  const resolveSdek = createSdekResolver(device);
  if (isHosted(device)) {
    for (const obj of snapshot.objects) {
      await decryptWithResolver(syntheticSnapshotOp(snapshot, 0, obj), resolveSdek, true);
    }
  }

  for (const hook of preSnapshotHooks) {
    try {
      await hook();
    } catch (err) {
      console.warn("Xenon Sync: pre-snapshot hook failed", err);
    }
  }

  await clearFieldState();

  // §4.2, as in downloadAndApply: the clock moves past every object received.
  const newestReceived = snapshot.objects.reduce((max, obj) => Math.max(max, obj.lamportTimestamp ?? 0), 0);
  const lamportTimestamp = await tickLamportClock(newestReceived);

  let sinceYield = 0;
  const maybeYield = async () => {
    if (++sinceYield >= CRYPTO_YIELD_CHUNK) {
      sinceYield = 0;
      await yieldToEventLoop();
    }
  };

  for (let start = 0; start < snapshot.objects.length; start += SNAPSHOT_DISPATCH_CHUNK) {
    const objectsChunk = snapshot.objects.slice(start, start + SNAPSHOT_DISPATCH_CHUNK);
    const decryptedByApplier = new Map<BatchObjectApplier | undefined, DecryptedItem[]>();

    await stillConnected(device);
    for (const obj of objectsChunk) {
      const op = syntheticSnapshotOp(snapshot, lamportTimestamp, obj);
      const decrypted = await decryptWithResolver(op, resolveSdek, isHosted(device));
      await maybeYield();
      if (!decrypted) continue;
      pushToGroup(decryptedByApplier, batchAppliers.get(op.objectType), { op, payload: decrypted.payload });
    }

    for (const [batchApplier, items] of decryptedByApplier) {
      if (batchApplier) {
        await batchApplier(items);
        continue;
      }
      for (const { op, payload } of items) {
        await dispatchToApplier(op, payload);
      }
    }
  }

  for (const batch of chunk(snapshot.tombstones, TOMBSTONE_APPLY_CONCURRENCY)) {
    await Promise.all(
      batch.map(async (tombstone) => {
        // SEC-13: synthesized locally, never received from the server, so it
        // bypasses decryption; its payload is always empty.
        const op = syntheticSnapshotOp(snapshot, lamportTimestamp, {
          objectType: tombstone.objectType,
          objectId: tombstone.objectId,
          operationType: TERMINAL_OPERATION_TYPE[tombstone.objectType] ?? "delete",
          encryptionVersion: 0,
          payload: {},
        });
        await dispatchToApplier(op, op.payload);
      }),
    );
    for (let i = 0; i < batch.length; i++) await maybeYield();
  }

  await updateSyncState(
    {
      cursor: snapshot.snapshotCursor,
      cursorGeneration: snapshot.cursorGeneration,
      lastSyncAt: new Date().toISOString(),
    },
    device.deviceId,
  );
}

// --- Rate-limit cooldown --------------------------------------------------

// Used when a 429 has no usable Retry-After header.
const DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS = 30;

// Epoch ms before which runSyncCycle skips entirely. Mirrored into
// chrome.storage.session so the cooldown survives a worker restart.
let syncBlockedUntil = 0;
const SYNC_BLOCKED_UNTIL_STORAGE_KEY = "syncBlockedUntil";

let syncBlockedUntilHydration: Promise<void> | undefined;

function ensureSyncBlockedUntilHydrated(): Promise<void> {
  if (!syncBlockedUntilHydration) {
    syncBlockedUntilHydration = (async () => {
      const stored = await chrome.storage.session.get(SYNC_BLOCKED_UNTIL_STORAGE_KEY);
      const value = stored[SYNC_BLOCKED_UNTIL_STORAGE_KEY];
      if (typeof value === "number") syncBlockedUntil = value;
    })();
  }
  return syncBlockedUntilHydration;
}

function setSyncBlockedUntil(value: number): Promise<void> {
  syncBlockedUntil = value;
  return chrome.storage.session.set({ [SYNC_BLOCKED_UNTIL_STORAGE_KEY]: value }).catch(() => {});
}

// Retries once the cooldown lifts, so a WebSocket push that arrives during it
// isn't lost until the next alarm. Not persisted: if the worker dies first,
// the alarm covers it.
let cooldownRetryTimer: ReturnType<typeof setTimeout> | undefined;

// A pending setTimeout keeps the worker awake; longer cooldowns are left to
// the alarm.
const SHORT_COOLDOWN_HOLD_MS = 60_000;

function scheduleCooldownRetry(): void {
  if (cooldownRetryTimer !== undefined) return;
  // A non-positive remainder just fires next tick; runSyncCycle re-checks.
  const remaining = syncBlockedUntil - Date.now();
  if (remaining > SHORT_COOLDOWN_HOLD_MS) return;
  cooldownRetryTimer = setTimeout(() => {
    cooldownRetryTimer = undefined;
    void runSyncCycle();
  }, remaining);
}

/** Called on disconnect so another account never inherits this cooldown. */
export async function clearSyncBlockedState(): Promise<void> {
  if (cooldownRetryTimer !== undefined) {
    clearTimeout(cooldownRetryTimer);
    cooldownRetryTimer = undefined;
  }
  await setSyncBlockedUntil(0);
}

// --- Sync cycle -----------------------------------------------------------

// Operations moved during the current run (upload verdicts + downloads),
// feeding the interval of tab syncs.
let cycleMovedOps = 0;
// The subset that isn't history visits. Visit-only churn (e.g. an
// auto-refreshing dashboard) must not reset the backoff, or an idle device
// would keep syncing at the minimum interval indefinitely.
let cycleMovedSignificantOps = 0;

// Whether this run sent changes that it has not applied as the account's yet.
let uploadedUnfetched = false;

let syncInFlight = false;

// A trigger that arrives mid-cycle reruns the cycle once it finishes rather
// than being dropped, which matters most for WebSocket pushes.
let rerunRequested = false;

// Resolved whenever the sync slot (`syncInFlight`) is released.
let syncSlotWaiters: Array<() => void> = [];

const slotReleased = () => new Promise<void>((resolve) => syncSlotWaiters.push(resolve));

function releaseSyncSlot(): void {
  syncInFlight = false;
  const waiters = syncSlotWaiters;
  syncSlotWaiters = [];
  for (const resolve of waiters) resolve();
}

// Upload+download pairs chained per call when backlog remains. Bounded by
// count and wall-clock so a growing backlog can't pin the worker; progress
// is durable per batch, so the rest resumes on the next wake.
const MAX_CHAINED_CYCLES = 4;
const MAX_CHAINED_CYCLE_MS = 60_000;

export function shouldChainAnotherCycle(
  moreBacklog: boolean,
  chainedCycles: number,
  chainStartMs: number,
  nowMs: number,
): boolean {
  return moreBacklog && chainedCycles < MAX_CHAINED_CYCLES && nowMs - chainStartMs < MAX_CHAINED_CYCLE_MS;
}

// With an empty upload queue and a healthy push channel, a download poll
// gains nothing: peer changes arrive as `changes_available`. The skip only
// lasts DOWNLOAD_SKIP_WINDOW_MS after a poll that moved nothing, so even a
// silently broken channel delays peer changes by minutes, never forever.
// A hosted service answers every renewal of the channel with what the account
// holds (hosted/live.ts), which needs no poll besides.
const DOWNLOAD_SKIP_WINDOW_MS = 15 * 60_000;
let downloadSkipMs = DOWNLOAD_SKIP_WINDOW_MS;
let peerNotified = false;
let lastEmptyPollAt = 0;

/** Marks that a peer announced changes, so the next cycle always polls. */
export function notifyPeerChanges(): void {
  peerNotified = true;
}

/** Whether this browser has everything up to `head`, once a cycle that is
 * running has ended. A hosted service announces a browser's own upload to it
 * too, and that cycle has already fetched it. */
export async function isAppliedUpTo(head: number): Promise<boolean> {
  while (syncInFlight) await slotReleased();
  return (await getSyncState()).cursor >= head;
}

function shouldSkipDownload(): boolean {
  if (peerNotified) return false;
  if (!isWebSocketConnected()) return false;
  return lastEmptyPollAt > 0 && Date.now() - lastEmptyPollAt < downloadSkipMs;
}

export function resetDownloadSkipStateForTesting(): void {
  peerNotified = false;
  lastEmptyPollAt = 0;
}

export async function runSyncCycle(): Promise<void> {
  // Nothing may wait between the check below and taking the slot, or signals
  // arriving together would each start a cycle and apply the same page.
  await ensureSyncBlockedUntilHydrated();
  if (syncInFlight) {
    rerunRequested = true;
    return;
  }
  if (Date.now() < syncBlockedUntil) {
    scheduleCooldownRetry();
    return;
  }
  syncInFlight = true;
  try {
    let chainedCycles = 0;
    const chainStartMs = Date.now();
    do {
      rerunRequested = false;
      cycleMovedOps = 0;
      cycleMovedSignificantOps = 0;
      uploadedUnfetched = false;
      emitStatus("syncing");
      const device = await getDevice();
      downloadSkipMs = isHosted(device) ? Infinity : DOWNLOAD_SKIP_WINDOW_MS;
      const deviceId = device?.deviceId;
      try {
        // Held uploads don't keep the account's changes from this browser.
        let held: UploadHeldError | undefined;
        const moreUpload = await uploadPending().catch((err: unknown) => {
          if (!(err instanceof UploadHeldError)) throw err;
          held = err;
          return false;
        });
        // A hosted account shows a device as in sync once it confirmed its own changes too.
        const confirms = uploadedUnfetched && isHosted(device);
        let moreDownload = false;
        if (!moreUpload && !confirms && (await countPendingOperations()) === 0 && shouldSkipDownload()) {
          emitStatus("idle");
        } else {
          peerNotified = false;
          // One that fails or stops with more to come is tried again by the next cycle.
          const emptyPollAt = lastEmptyPollAt;
          lastEmptyPollAt = 0;
          moreDownload = await downloadAndApply();
          if (!moreDownload) lastEmptyPollAt = cycleMovedOps === 0 ? Date.now() : emptyPollAt;
          if (held) throw held;
          emitStatus("idle");
        }
        if (cycleMovedSignificantOps === 0) {
          emptyCycleStreak++;
        } else {
          emptyCycleStreak = 0;
        }
        if (moreUpload || moreDownload) {
          chainedCycles++;
          if (shouldChainAnotherCycle(true, chainedCycles, chainStartMs, Date.now())) {
            await yieldToEventLoop();
            rerunRequested = true;
          }
        }
      } catch (err) {
        if ((await getDevice())?.deviceId !== deviceId) {
          // About a connection that is gone. The new one may have asked for
          // its own cycle meanwhile, which then runs next.
          emitStatus("idle");
          continue;
        }
        if (err instanceof ReauthRequiredError) {
          // Not a fault: the server no longer accepts this device (revoked,
          // account deleted, session expired). The popup says so and offers
          // Disconnect; nothing here can fix it, so no error is logged.
          console.info("Xenon Sync: sync needs re-authorization", err.message);
          emitStatus("needs_reauth", err.message);
          emptyCycleStreak++;
          rerunRequested = false;
          break;
        }
        console.error("Xenon Sync: sync cycle failed", err);
        if (err instanceof ApiError && err.status === 429) {
          const cooldownSeconds = err.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS;
          void setSyncBlockedUntil(Date.now() + cooldownSeconds * 1000);
          scheduleCooldownRetry();
        }
        emitStatus("error", err instanceof Error ? err.message : String(err), syncErrorCode(err));
        // A failed cycle moved nothing, so it extends the backoff. Triggers
        // that arrived during it wait for the next alarm or push rather than
        // hot-looping against whatever just failed.
        emptyCycleStreak++;
        rerunRequested = false;
        break;
      }
    } while (rerunRequested);
  } finally {
    // The next one keeps its distance, whatever triggered this one.
    lastSyncAt = Date.now();
    releaseSyncSlot();
  }
}

/** Someone is about to look at what is open on their other devices. A Xenon
 * Account announces no tabs (docs/protocol.md §18.5), so they are fetched
 * now. Returns once that is over; a failure shows in the sync status. */
export async function fetchAccountTabs(): Promise<void> {
  const device = await getDevice();
  if (!isHosted(device) || !isSelected(device, "tab")) return;
  notifyPeerChanges();
  await runSyncCycle();
  // One that was already running does this in its next round.
  while (syncInFlight) await slotReleased();
}

/** Downloads and applies everything the account holds. Unlike runSyncCycle,
 * it waits for a cycle already running instead of returning, isn't bounded
 * by the chaining limits, and throws on failure. A newly connected device
 * runs it before its first bookmark import, so its bookmarks can be linked
 * to the account's instead of uploaded again. */
export async function downloadEverything(): Promise<void> {
  await ensureSyncBlockedUntilHydrated();
  while (syncInFlight) {
    await slotReleased();
  }
  if (Date.now() < syncBlockedUntil) {
    throw new Error("Xenon Sync: sync is rate limited, account download postponed");
  }
  syncInFlight = true;
  try {
    while (await downloadAndApply()) {
      await yieldToEventLoop();
    }
  } finally {
    releaseSyncSlot();
    // A trigger that arrived meanwhile still gets its cycle.
    if (rerunRequested) {
      rerunRequested = false;
      void runSyncCycle();
    }
  }
}

/** Runs `fn` while holding the sync slot, after waiting for a cycle already
 * running: no upload, download or remote apply happens meanwhile. A trigger
 * that arrived during it gets its cycle afterwards. `fn` may call
 * `uploadPending` and `downloadAndApply` itself. */
export async function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
  while (syncInFlight) {
    await slotReleased();
  }
  syncInFlight = true;
  try {
    return await fn();
  } finally {
    releaseSyncSlot();
    if (rerunRequested) {
      rerunRequested = false;
      void runSyncCycle();
    }
  }
}

// --- Prompt syncs -----------------------------------------------------------

// A change here, and one another device announces, syncs at once. Changes that
// keep coming run one cycle after another, this far apart.
const SYNC_GATHER_MS = 50;
const SYNC_SPACING_MS = 500;

// Tabs also change without anyone at the browser: a page that reloads itself
// would keep it syncing all day. They sync at once too, until this much is used
// up. From then on they get one cycle per interval, which grows while cycles
// keep moving nothing.
const TAB_SYNC_CREDIT_MS = 100_000;
const TAB_SYNC_MIN_INTERVAL_MS = 10_000;
const TAB_SYNC_MAX_INTERVAL_MS = 60_000;
let syncTimer: { id: ReturnType<typeof setTimeout>; at: number } | undefined;
let lastSyncAt = 0;
/** Tab syncs so far have used the credit up to this time. */
let tabSyncsPaidUntil = 0;
// Consecutive cycles with no significant movement. Every two double the
// interval, up to the max.
let emptyCycleStreak = 0;

function tabSyncIntervalMs(): number {
  const doublings = Math.floor(emptyCycleStreak / 2);
  return Math.min(TAB_SYNC_MIN_INTERVAL_MS * 2 ** doublings, TAB_SYNC_MAX_INTERVAL_MS);
}

export function resetLocalSyncStateForTesting(): void {
  clearTimeout(syncTimer?.id);
  syncTimer = undefined;
  lastSyncAt = 0;
  tabSyncsPaidUntil = 0;
  emptyCycleStreak = 0;
}

// Waits longer than this aren't armed, so the worker is never held awake for a
// minute; the queue is durable and the alarm picks it up.
const SHORT_LOCAL_SYNC_HOLD_MS = 30_000;

export function scheduleLocalSync(cause: "change" | "tabs" = "change"): void {
  const now = Date.now();
  const paid = Math.max(now, tabSyncsPaidUntil) + tabSyncIntervalMs();
  let at = Math.max(now + SYNC_GATHER_MS, lastSyncAt + SYNC_SPACING_MS);
  if (cause === "tabs") at = Math.max(at, paid - TAB_SYNC_CREDIT_MS);
  if (at - now > SHORT_LOCAL_SYNC_HOLD_MS || (syncTimer && syncTimer.at <= at)) return;
  clearTimeout(syncTimer?.id);
  const id = setTimeout(() => {
    syncTimer = undefined;
    lastSyncAt = Date.now();
    if (cause === "tabs") tabSyncsPaidUntil = paid;
    void runSyncCycle();
  }, at - now);
  syncTimer = { id, at };
}

export async function getPendingCount(): Promise<number> {
  return countPendingOperations();
}

export function getLocalSyncIntervalForTesting(): number {
  return tabSyncIntervalMs();
}
