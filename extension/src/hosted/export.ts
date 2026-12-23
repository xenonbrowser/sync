// The installed client's half of a user export (docs/protocol.md "Hosted file
// API"): everything the service stores for the account, decrypted here. It
// holds no verifier, wrap, grant or key.
import { ReauthRequiredError } from "../api/http";
import { buildOperationAad, buildRulesetAad, decryptWithSdek, type EncryptionEnvelope } from "../crypto";
import { decodePoint } from "../restore-points/format";
import { getDevice, type DeviceRecord } from "../storage/db";
import { createSdekResolver } from "./crypto";
import { listedPoints, readPoint } from "./points";
import { hostedService } from "./service";
import { callAsDevice, listHostedDevices, vaultState } from "./vault";

type Resolver = ReturnType<typeof createSdekResolver>;
type Row = Record<string, unknown>;

/** What stands in for content this device can't open. */
export const UNREADABLE = { unreadable: true };

export async function openRow(row: Row, resolveSdek: Resolver): Promise<Row> {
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

/** Every row of one of the account's stored tables. */
export async function readTable(table: string): Promise<Row[]> {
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

export async function exportAccount(): Promise<object> {
  const started = (await getDevice())?.deviceId;
  /** The device as it is now. Another window may have left the account or
   * joined another one, whose data has no place in this file. */
  const stillConnected = async (): Promise<DeviceRecord> => {
    const device = await getDevice();
    if (!device || device.deviceId !== started) throw new ReauthRequiredError("the device was disconnected");
    return device;
  };
  const state = await vaultState();
  const devices = await listHostedDevices(state);
  const { points } = await listedPoints();
  const tables = { operations: await readTable("operations"), snapshots: await readTable("snapshots") };
  const earlierLayers = await readTable("earlierLayers");
  const texts: Array<string | undefined> = [];
  for (const { id } of points) texts.push(await readPoint(id));
  // Read last: the calls above may have picked up changed keys.
  const device = await stillConnected();
  const resolveSdek = createSdekResolver(device);
  const open = (rows: Row[]) => Promise.all(rows.map((row) => openRow(row, resolveSdek)));

  const openPoint = async ({ id, codec }: (typeof points)[number], text: string | undefined): Promise<unknown> => {
    if (text === undefined) return UNREADABLE;
    try {
      return await decodePoint(JSON.parse(text), codec, id, resolveSdek);
    } catch {
      return UNREADABLE;
    }
  };
  const exported = {
    exportedAt: new Date().toISOString(),
    service: hostedService!.accounts,
    accountId: device.userId,
    recoveryKit: state.kit && { confirmed: state.kit.confirmed },
    devices,
    restorePoints: await Promise.all(points.map(async (p, i) => ({ ...p, content: await openPoint(p, texts[i]) }))),
    operations: await open(tables.operations),
    snapshots: await Promise.all(
      tables.snapshots.map(async (row) => ({ ...row, layers: await open(row.layers as Row[]) })),
    ),
    earlierLayers: await Promise.all(
      earlierLayers.map(async (row) => ({ ...row, entry: await openRow(row.entry as Row, resolveSdek) })),
    ),
  };
  await stillConnected();
  return exported;
}
