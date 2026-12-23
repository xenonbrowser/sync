// Pure query logic over IndexedDB records, kept separate from db.ts so it
// can be unit tested without an IndexedDB implementation.
import type { FieldStateRecord, RemoteObjectRecord } from "./db";
import type { TabPayload } from "../sync/types";

export interface PendingTabRestore {
  objectId: string;
  originDeviceId: string;
  payload: TabPayload;
}

/** Whether a record is a live remote tab not yet materialized locally, and
 * not one that came from `self`. Remote tabs await the user's "Restore" under
 * the "ask" policy. */
export function isPendingTabRestore(
  record: RemoteObjectRecord,
  materializedObjectIds: ReadonlySet<string>,
  self?: string,
): boolean {
  return (
    record.objectType === "tab" &&
    !record.deleted &&
    !!record.payload &&
    !materializedObjectIds.has(record.objectId) &&
    record.originDeviceId !== self
  );
}

/** objectIds whose "liveness" has read "deleted" since before `cutoffMs`.
 * Records without `recordedAt` have unknown age and are never selected:
 * purging too early could resurrect deleted objects (see gcFieldStates). */
export function selectFieldStateGcCandidates(records: FieldStateRecord[], cutoffMs: number): string[] {
  const objectIds = new Set<string>();
  for (const r of records) {
    if (r.field === "liveness" && r.value === "deleted" && r.recordedAt !== undefined && r.recordedAt < cutoffMs) {
      objectIds.add(r.objectId);
    }
  }
  return [...objectIds];
}

/** Deferred-materialization rows created before `cutoffMs`. Rows with an
 * unparseable `createdAt` are kept rather than purged on a guess. */
export function selectStaleDeferredMaterializations(
  records: Array<{ objectId: string; createdAt: string }>,
  cutoffMs: number,
): string[] {
  const objectIds = new Set<string>();
  for (const r of records) {
    const created = new Date(r.createdAt).getTime();
    if (Number.isFinite(created) && created < cutoffMs) objectIds.add(r.objectId);
  }
  return [...objectIds];
}
