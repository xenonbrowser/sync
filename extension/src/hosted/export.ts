// The installed client's half of a user export (docs/protocol.md "Hosted file
// API"): everything the service stores for the account, decrypted here. It
// holds no verifier, wrap, grant or key.
import { ApiError } from "../api/http";
import { buildOperationAad, buildRulesetAad, decryptWithSdek, fromB64, type EncryptionEnvelope } from "../crypto";
import { decodePoint } from "../restore-points/format";
import { getDevice, type DeviceRecord } from "../storage/db";
import { createSdekResolver } from "../sync/engine";
import { verifierOf } from "./crypto";
import { callFunction, hostedService } from "./service";
import { callAsDevice, listHostedDevices, proofOf, vaultState } from "./vault";

type Resolver = ReturnType<typeof createSdekResolver>;
type Row = Record<string, unknown>;

/** What stands in for content this device can't open. */
const UNREADABLE = { unreadable: true };

async function openRow(row: Row, resolveSdek: Resolver): Promise<Row> {
  const envelope = row.payload as EncryptionEnvelope;
  const aad =
    typeof row.revision === "number"
      ? buildRulesetAad(row.objectId as string, row.revision)
      : buildOperationAad(row.objectType as string, row.objectId as string, row.operationType as string);
  try {
    return { ...row, payload: decryptWithSdek(envelope, await resolveSdek(envelope.keyVersion), aad) };
  } catch {
    return { ...row, payload: UNREADABLE };
  }
}

async function readTable(table: string): Promise<Row[]> {
  const rows: Row[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page: { rows: Row[]; cursor: string; done: boolean } = await callAsDevice("query", "archive:read", {
      table,
      cursor,
    });
    rows.push(...page.rows);
    if (page.done) return rows;
    cursor = page.cursor;
  }
}

interface Chunk {
  /** Base64, bare or in Convex's own wrapper. */
  bytes: string | { $bytes: string };
  chunks: number;
  sha256: string;
}

async function readPoint(device: DeviceRecord, id: string): Promise<string> {
  let text = "";
  const decoder = new TextDecoder();
  for (let index = 0, chunks = 1; index < chunks; index++) {
    const chunk = await callFunction<Chunk | string | null>("action", "points:read", { ...proofOf(device), id, index });
    if (!chunk || typeof chunk === "string") throw new ApiError("a restore point is gone", 404, "point_unavailable");
    chunks = chunk.chunks;
    text += decoder.decode(fromB64(typeof chunk.bytes === "string" ? chunk.bytes : chunk.bytes.$bytes), {
      stream: index + 1 < chunks,
    });
    if (index + 1 === chunks && (await verifierOf(text)) !== chunk.sha256) {
      throw new ApiError("a restore point is damaged", 502, "point_unavailable");
    }
  }
  return text;
}

export async function exportAccount(): Promise<object> {
  const state = await vaultState();
  const devices = await listHostedDevices(state);
  const { points } = await callAsDevice<{ points: Row[] }>("query", "points:list");
  const tables = { operations: await readTable("operations"), snapshots: await readTable("snapshots") };
  const earlierLayers = await readTable("earlierLayers");
  // Read last: the calls above may have picked up changed keys.
  const device = (await getDevice())!;
  const resolveSdek = createSdekResolver(device);
  const open = (rows: Row[]) => Promise.all(rows.map((row) => openRow(row, resolveSdek)));

  const restorePoints: Row[] = [];
  for (const point of points) {
    const id = point.id as string;
    const content = await readPoint(device, id)
      .then((text) => decodePoint(JSON.parse(text), point.codec as "deflate-raw" | undefined, id, resolveSdek))
      .catch((err) => {
        if (err instanceof TypeError) throw err;
        return UNREADABLE;
      });
    restorePoints.push({ ...point, content });
  }
  return {
    exportedAt: new Date().toISOString(),
    service: hostedService!.accounts,
    accountId: device.userId,
    recoveryKit: state.kit && { confirmed: state.kit.confirmed },
    devices,
    restorePoints,
    operations: await open(tables.operations),
    snapshots: await Promise.all(
      tables.snapshots.map(async (row) => ({ ...row, layers: await open(row.layers as Row[]) })),
    ),
    earlierLayers: await Promise.all(
      earlierLayers.map(async (row) => ({ ...row, entry: await openRow(row.entry as Row, resolveSdek) })),
    ),
  };
}
