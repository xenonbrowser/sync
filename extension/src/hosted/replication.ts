// Reading the account's encrypted changes from the hosted service
// (docs/protocol.md "Hosted replication API"), in the shapes the sync engine
// already takes from a custom server.
import { ApiError } from "../api/http";
import { getDevice, type DeviceRecord } from "../storage/db";
import type { DownloadResponse, OperationOut, SnapshotObject, SnapshotResponse } from "../sync/types";
import { callFunction } from "./service";
import { callAsDevice, proofOf, vaultState } from "./vault";

interface HostedPage {
  error: "cursor_too_old" | "cursor_invalid" | null;
  operations: OperationOut[];
  nextCursor: number;
  hasMore: boolean;
}

export async function hostedChanges(cursor: number): Promise<DownloadResponse> {
  const { error, ...page } = await callAsDevice<HostedPage>("query", "sync:changes", { cursor });
  if (error) throw new ApiError(`download failed: ${error}`, 409, error);
  return page as DownloadResponse;
}

/** Tells the service how far this device has durably applied the log. Only a
 * hint for compaction: a lost one is made up for by the next. */
export async function acknowledge(device: DeviceRecord, cursor: number): Promise<void> {
  await callFunction("mutation", "sync:acknowledge", { ...proofOf(device), cursor }).catch((err) =>
    console.warn("Xenon Sync: could not acknowledge the changes", err),
  );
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
  return { snapshotCursor: floor, objects: layers as SnapshotObject[], tombstones: [] };
}
