// Exchanging the account's encrypted changes with the hosted service
// (docs/protocol.md "Hosted replication API"), in the shapes the sync engine
// already takes from a custom server.
import { ApiError, ReauthRequiredError } from "../api/http";
import { buildOperationAad, type EncryptionEnvelope } from "../crypto";
import { getDevice, getSyncState, type DeviceRecord } from "../storage/db";
import type {
  DownloadResponse,
  HeldReason,
  LocalOperation,
  OperationOut,
  SnapshotObject,
  SnapshotResponse,
  UploadResponse,
} from "../sync/types";
import { isSelected, isTabType, selectedCollections } from "./collections";
import { underCurrentKey } from "./crypto";
import { callFunction, isHosted } from "./service";
import { callAsDevice, callPaced, proofOf, vaultState } from "./vault";

/** The most operations one `sync:append` takes. */
export const HOSTED_UPLOAD_BATCH = 64;

/** Refusals that end with the cause and hold back everything after them. */
const HOLDING: readonly string[] = [
  "rotation_required",
  "storage_quota_exceeded",
  "cursor_exhausted",
  "revision_conflict",
] satisfies HeldReason[];

/** Refusals of a sequence number an accepted write has passed meanwhile. */
const PASSED = ["sequence_retired", "sequence_out_of_order"];

/** What the service gets of a queued operation. */
async function wireOperation(op: LocalOperation, device: DeviceRecord) {
  const { operationId, deviceSequence, lamportTimestamp, objectType, objectId, operationType } = op;
  const aad = buildOperationAad(objectType, objectId, operationType);
  const payload = await underCurrentKey(device, op.payload as EncryptionEnvelope, aad);
  const head = { operationId, deviceSequence, lamportTimestamp, objectType, objectId, operationType };
  return { ...head, encryptionVersion: op.encryptionVersion, payload };
}

/** Uploads up to `HOSTED_UPLOAD_BATCH` operations made by `deviceId`. */
export async function appendOperations(operations: LocalOperation[], deviceId?: string): Promise<UploadResponse> {
  const { cursor } = await getSyncState();
  const sentAt = Date.now();
  let sent: Array<Awaited<ReturnType<typeof wireOperation>> & { deviceId: string }> = [];
  const { accepted, duplicate, rejected, serverCursor } = await callPaced<UploadResponse>(
    "mutation",
    "sync:append",
    async (device: DeviceRecord) => {
      if (deviceId !== undefined && device.deviceId !== deviceId) {
        throw new ReauthRequiredError("the device was disconnected");
      }
      const wired = await Promise.all(operations.map((op) => wireOperation(op, device)));
      sent = wired.map((op) => ({ ...op, deviceId: device.deviceId }));
      return { operations: wired, cursor };
    },
  );
  const byId = new Map(operations.map((op) => [op.operationId, op]));
  const verdict: UploadResponse = { accepted, duplicate, rejected: [], serverCursor };
  // Nothing came between what this browser had and its own changes, so there is nothing to fetch.
  const contiguous = serverCursor === cursor + accepted.length;
  if (sent.length > 0) heardCursor(sent[0].deviceId, contiguous ? serverCursor : cursor, sentAt);
  if (accepted.length > 0 && contiguous) {
    const own = accepted.map((id, i) => ({
      ...sent.find((op) => op.operationId === id)!,
      serverCursor: cursor + 1 + i,
    }));
    verdict.own = { operations: own as unknown as OperationOut[], nextCursor: serverCursor, hasMore: false };
  }
  const held: string[] = [];
  const outOfSequence: string[] = [];
  let reselect = false;
  for (const { operationId, reason } of rejected) {
    const op = byId.get(operationId);
    if (reason === "batch_blocked") {
      held.push(operationId);
    } else if (HOLDING.includes(reason)) {
      held.push(operationId);
      verdict.heldBy = reason as HeldReason;
    } else if (PASSED.includes(reason)) {
      outOfSequence.push(operationId);
    } else if (reason === "operation_conflict") {
      // An ID is only ever used for one change, so the service has it already:
      // the reply was lost and the change was sealed again since.
      duplicate.push(operationId);
    } else if (reason === "unsupported_collection" && op && isSelected(await getDevice(), op.objectType)) {
      // The service missed this device's choice. Later writes were taken.
      reselect = true;
      outOfSequence.push(operationId);
    } else {
      // The engine sends the restore of an object the account never had as a
      // create, on this answer of a custom server.
      const unknown = reason === "invalid_owner" && op?.operationType === "restore";
      verdict.rejected.push({ operationId, reason: unknown ? "object_not_found" : reason });
    }
  }
  if (reselect) await selectCollections((await getDevice())!);
  return { ...verdict, held, outOfSequence };
}

/** Tells the service which collections `device` takes part in. */
export async function selectCollections(device: DeviceRecord): Promise<void> {
  const args = { collections: selectedCollections(device) };
  if (await callFunction("mutation", "sync:select", { ...proofOf(device), ...args })) return;
  // Refused: the keys changed, which this picks up, or access was lost.
  await vaultState();
  if (!(await callAsDevice<boolean>("mutation", "sync:select", args))) {
    throw new ApiError("the service refused the selection", 0, "hosted_error");
  }
}

/** Without what this browser doesn't take part in. The service leaves it out
 * too, but may still go by an earlier choice whose change got lost. */
async function chosen(operations: OperationOut[]): Promise<OperationOut[]> {
  const device = await getDevice();
  return operations.filter((op) => isSelected(device, op.objectType) !== false);
}

interface HostedPage {
  error: "cursor_too_old" | "cursor_invalid" | null;
  operations: OperationOut[];
  nextCursor: number;
  hasMore: boolean;
}

export async function hostedChanges(cursor: number): Promise<DownloadResponse> {
  const { error, ...page } = await callAsDevice<HostedPage>("query", "sync:changes", { cursor });
  if (error) throw new ApiError(`download failed: ${error}`, 409, error);
  // An empty page can stand for changes this browser takes no part in.
  const onlyTabs = page.operations.length > 0 && page.operations.every((op) => isTabType(op.objectType));
  unconfirmed ||= page.nextCursor > cursor && !onlyTabs;
  return { ...page, operations: await chosen(page.operations) };
}

/** How long after a page the service is told, so that a burst takes one call, and how far apart those are. */
const ACK_GATHER_MS = 10_000;
const ACK_SPACING_MS = 60_000;

/** How far the service knows this device to be. */
let heard = { deviceId: "", cursor: 0 };
let acknowledgedAt = -Infinity;
let acknowledging: ReturnType<typeof setTimeout> | undefined;
/** Whether a page since then held more than tabs. The service counts nobody as
 * behind for those, so they can wait for the next upload or renewal. */
let unconfirmed = false;
let whenHeard: ((sentAt: number) => void) | undefined;

/** Calls `extend` for whatever tells the service how far this browser is: each
 * extends the lease of its connection (live.ts), from when it was sent. */
export function onHeard(extend: (sentAt: number) => void): void {
  whenHeard = extend;
}

/** The service took a call from `sentAt` that said `deviceId` has everything up to `cursor`. */
export function heardCursor(deviceId: string, cursor: number, sentAt: number): void {
  whenHeard?.(sentAt);
  heard = { deviceId, cursor: heard.deviceId === deviceId ? Math.max(heard.cursor, cursor) : cursor };
}

/** Tells the service soon how far this device has durably applied the log,
 * for compaction and for how the portal shows it, unless something else does
 * so first. If the worker stops before, the next renewal has it. */
export function acknowledge(): void {
  if (!unconfirmed) return;
  const wait = Math.max(ACK_GATHER_MS, acknowledgedAt + ACK_SPACING_MS - Date.now());
  acknowledging ??= setTimeout(() => {
    acknowledging = undefined;
    void acknowledgeNow().catch((err) => console.warn("Xenon Sync: could not acknowledge the changes", err));
  }, wait);
}

async function acknowledgeNow(): Promise<void> {
  const [device, { cursor }] = await Promise.all([getDevice(), getSyncState()]);
  if (!device || !isHosted(device) || (heard.deviceId === device.deviceId && heard.cursor >= cursor)) return;
  const sentAt = (acknowledgedAt = Date.now());
  unconfirmed = false;
  if ((await callFunction("mutation", "sync:acknowledge", { ...proofOf(device), cursor })) !== null)
    heardCursor(device.deviceId, cursor, sentAt);
}

const UPKEEP_KEY = "hostedUpkeep";

/** When the log was last looked after, and up to where it was folded then or at the last renewal. */
export async function readUpkeep(): Promise<{ at: number; floor?: number } | undefined> {
  return (await chrome.storage.session.get(UPKEEP_KEY))[UPKEEP_KEY] as { at: number; floor?: number } | undefined;
}

export async function noteUpkeep(change: { at?: number; floor?: number }): Promise<void> {
  await chrome.storage.session.set({ [UPKEEP_KEY]: { at: 0, ...(await readUpkeep()), ...change } });
}

const MAX_COMPACT_CALLS = 60;

/** Has the service fold what every device applied into its snapshot, which
 * frees space. It does a page per call. Stops at the shared rate limit: this
 * is upkeep, and waits for the next time. Returns up to where it is folded. */
export async function compactLog(): Promise<number | undefined> {
  // The service folds nothing this browser has not confirmed.
  await acknowledgeNow();
  let floor: number | undefined;
  for (let calls = 0; calls < MAX_COMPACT_CALLS; calls++) {
    const reply = await callAsDevice<{ floor: number; more: boolean } | { error: string }>("mutation", "sync:compact");
    if ("error" in reply) break;
    floor = reply.floor;
    if (!reply.more) break;
  }
  return floor;
}

interface SnapshotPage {
  snapshotCursor: number;
  objects: Array<{ objectId: string; hasEarlier: boolean; layers: OperationOut[] }>;
  nextId: string | null;
}

const MAX_SNAPSHOT_RESTARTS = 3;

/** Every page of one consistent snapshot. Its objects are the operations that
 * still count, deletions included, so there are no separate tombstones. */
export async function hostedSnapshot(): Promise<SnapshotResponse> {
  for (let attempt = 0; attempt < MAX_SNAPSHOT_RESTARTS; attempt++) {
    // Null below means the log was compacted meanwhile, or access was lost.
    // This tells the two apart, and picks up changed keys.
    await vaultState();
    const snapshot = await readSnapshot();
    if (snapshot) return snapshot;
  }
  throw new ApiError("the snapshot kept changing while it was read", 409, "snapshot_changed");
}

async function readSnapshot(): Promise<SnapshotResponse | undefined> {
  const device = await getDevice();
  if (!device) return undefined;
  const proof = proofOf(device);
  const layers: OperationOut[] = [];
  let floor: number | undefined;
  let afterId: string | null | undefined;
  do {
    const page: SnapshotPage | null = await callFunction("query", "sync:readSnapshot", {
      ...proof,
      ...(afterId && { afterId, floor }),
    });
    if (!page || (floor !== undefined && page.snapshotCursor !== floor)) return undefined;
    floor = page.snapshotCursor;
    for (const object of page.objects) {
      if (object.hasEarlier) {
        let after: string | null | undefined;
        do {
          const earlier: { layers: OperationOut[]; next: string | null } | null = await callFunction(
            "query",
            "sync:earlier",
            { ...proof, objectId: object.objectId, floor, ...(after && { after }) },
          );
          if (!earlier) return undefined;
          layers.push(...earlier.layers);
          after = earlier.next;
        } while (after);
      }
      layers.push(...object.layers);
    }
    afterId = page.nextId;
  } while (afterId);
  return { snapshotCursor: floor, objects: (await chosen(layers)) as SnapshotObject[], tombstones: [] };
}
