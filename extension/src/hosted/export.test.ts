import { afterEach, expect, it, vi } from "vitest";
import extension from "../../../web/src/vault/fixtures/extension-vectors.json";
import { hostedBrowser, hostedDevice, stubService } from "../test-support/hosted-browser";
import { sealLabel, verifierOf } from "./crypto";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("exports what the service holds in readable form, marks what it can't open and leaves every key out", async () => {
  const device = hostedDevice(extension.akB64);
  const { plaintext, envelope, ...head } = extension.bookmark;
  const record = { ...head, payload: envelope };
  const point = JSON.stringify({ not: "a restore point" });
  const tables: Record<string, unknown[]> = {
    operations: [record, { ...record, objectId: "someone-elses" }],
    snapshots: [{ objectId: record.objectId, layers: [record] }],
    earlierLayers: [{ objectId: record.objectId, entry: record }],
  };
  stubService({
    "vault:state": {
      kit: { kitId: "kit-1", confirmed: true },
      rotate: false,
      devices: [
        {
          deviceId: "device-1",
          active: true,
          publicKey: "key-1",
          label: await sealLabel(device, "device-1", { name: "Laptop", key: "key-1" }, 1),
        },
      ],
    },
    "points:list": { points: [{ id: "point-1", codec: null }] },
    "points:read": { bytes: btoa(point), chunks: 1, sha256: await verifierOf(point) },
    // Two pages of each table.
    "archive:read": ({ table, cursor }: { table: string; cursor: string | null }) => {
      const [first, ...rest] = tables[table];
      return cursor === null ? { rows: [first], cursor: "next", done: false } : { rows: rest, cursor: "", done: true };
    },
  });
  const browser = await hostedBrowser();

  const { exportAccount } = await import("./export");

  const exported = await browser.use(async ({ db }) => {
    await db.putDevice(device);
    return exportAccount();
  });

  expect(exported).toMatchObject({
    recoveryKit: { confirmed: true },
    devices: [{ name: "Laptop" }],
    restorePoints: [{ id: "point-1", content: { unreadable: true } }],
    operations: [{ payload: plaintext }, { payload: { unreadable: true } }],
    snapshots: [{ layers: [{ payload: plaintext }] }],
    earlierLayers: [{ entry: { payload: plaintext } }],
  });
  const text = JSON.stringify(exported);
  for (const secret of [device.accountKey, device.refreshToken, "kit-1"]) expect(text).not.toContain(secret);
});
