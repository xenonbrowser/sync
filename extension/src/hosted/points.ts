// Restore points on the hosted service (docs/protocol.md "Hosted file API"):
// the same points a custom server holds, sent and read in checked chunks.
import { ApiError } from "../api/http";
import type { RestorePointDownload, RestorePointMeta, RestorePointUpload } from "../api/client";
import { fromB64, type EncryptionEnvelope } from "../crypto";
import { pointAad } from "../restore-points/format";
import type { DeviceRecord } from "../storage/db";
import { underCurrentKey, verifierOf } from "./crypto";
import { callAsDevice, callPaced, listHostedDevices } from "./vault";

/** Bytes as Convex's JSON takes them: standard base64 in a wrapper. */
const toWire = (bytes: Uint8Array): object => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { $bytes: btoa(binary) };
};
/** Bytes as a reply holds them: bare in the format this client asks for. */
const fromWire = (bytes: string): Uint8Array =>
  fromB64(bytes.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));

interface Chunk {
  bytes: string;
  chunks: number;
  sha256: string;
}

/** A restore point's text. Undefined if it was deleted meanwhile or is damaged. */
export async function readPoint(id: string): Promise<string | undefined> {
  let text = "";
  const decoder = new TextDecoder();
  for (let index = 0, chunks = 1; index < chunks; index++) {
    const chunk = await callAsDevice<Chunk | string>("action", "points:read", { id, index });
    if (typeof chunk === "string") return undefined;
    chunks = chunk.chunks;
    text += decoder.decode(fromWire(chunk.bytes), { stream: index + 1 < chunks });
    if (index + 1 === chunks && (await verifierOf(text)) !== chunk.sha256) return undefined;
  }
  return text;
}

type ListedPoint = Omit<
  RestorePointMeta,
  "codec" | "createdAt" | "lastRestoredAt" | "deviceId" | "deviceName" | "encryptionVersion"
> & {
  deviceId: string;
  encryptionVersion: number;
  codec?: "deflate-raw";
  createdAt: number;
  lastRestoredAt?: number;
};

/** What the service lists for the account, as it is. */
export const listedPoints = () => callAsDevice<{ points: ListedPoint[] }>("query", "points:list");

export async function hostedPoints(): Promise<RestorePointMeta[]> {
  const { points } = await listedPoints();
  const names = new Map((await listHostedDevices()).map((d) => [d.deviceId, d.name]));
  return points.map(({ codec, createdAt, lastRestoredAt, ...point }) => ({
    ...point,
    codec: codec ?? null,
    createdAt: new Date(createdAt).toISOString(),
    lastRestoredAt: lastRestoredAt === undefined ? null : new Date(lastRestoredAt).toISOString(),
    deviceName: names.get(point.deviceId) ?? null,
  }));
}

async function hostedPoint(id: string): Promise<RestorePointMeta> {
  const point = (await hostedPoints()).find((p) => p.id === id);
  if (!point) throw new ApiError("this restore point no longer exists", 404, "not_found");
  return point;
}

export async function downloadHostedPoint(id: string): Promise<RestorePointDownload> {
  const point = await hostedPoint(id);
  const text = await readPoint(id);
  if (text === undefined) throw new ApiError("this restore point is missing or damaged", 404, "not_found");
  return { ...point, envelope: JSON.parse(text) };
}

/** What an upload can run into and start over from: the service keeps the
 * chunks it has. A stage opened before the keys changed counts as expired. */
const RESUMABLE = ["interrupted", "expired", "incomplete", "corrupt"];
const MAX_UPLOAD_PASSES = 3;

/** Uploads a point. Repeating it with the same ID sends only what is missing. */
export async function uploadHostedPoint(point: RestorePointUpload): Promise<RestorePointMeta> {
  const { id, kind, bookmarkCount, codec } = point;
  let envelope = point.envelope as EncryptionEnvelope;
  let bytes = new Uint8Array();
  const stage = async (device: DeviceRecord) => {
    envelope = await underCurrentKey(device, envelope, pointAad(id));
    const text = JSON.stringify(envelope);
    bytes = new TextEncoder().encode(text);
    const head = { id, kind, bookmarkCount, encryptionVersion: 1, ...(codec && { codec }) };
    return { ...head, size: bytes.length, sha256: await verifierOf(text) };
  };
  const pass = async (): Promise<string> => {
    const begun = await callPaced<string | { published: boolean; chunkBytes: number; missing: number[] }>(
      "mutation",
      "points:begin",
      stage,
    );
    if (typeof begun === "string") return begun;
    if (begun.published) return "published";
    for (const index of begun.missing) {
      const part = bytes.subarray(index * begun.chunkBytes, (index + 1) * begun.chunkBytes);
      const stored = await callPaced<string>("action", "points:chunk", { id, index, bytes: toWire(part) });
      if (stored !== "stored") return stored;
    }
    return callPaced<string>("action", "points:publish", { id });
  };

  let outcome = await pass();
  for (let done = 1; RESUMABLE.includes(outcome) && done < MAX_UPLOAD_PASSES; done++) outcome = await pass();
  // Only this device makes this ID, so a conflict can be the point itself,
  // kept by an earlier try whose reply was lost before the keys changed.
  if (outcome === "published" || outcome === "conflict") {
    const kept = (await hostedPoints()).find((p) => p.id === id);
    if (kept) return kept;
  }
  if (outcome === "invalid") throw new ApiError("the restore point was refused", 400, "validation_error");
  throw new ApiError(`the restore point was not kept: ${outcome}`, 409, outcome);
}

export async function pinHostedPoint(id: string, pinned: boolean): Promise<RestorePointMeta> {
  const outcome = await callAsDevice<string>("mutation", "points:pin", { id, pinned });
  if (outcome !== "accepted") {
    throw new ApiError(`pinning failed: ${outcome}`, outcome === "missing" ? 404 : 409, outcome);
  }
  return hostedPoint(id);
}

export async function deleteHostedPoint(id: string): Promise<void> {
  await callAsDevice("mutation", "points:remove", { id });
}
