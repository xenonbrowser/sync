import { afterEach, expect, it, vi } from "vitest";
import extension from "../../../web/src/vault/fixtures/extension-vectors.json";
import vectors from "../../../web/src/vault/fixtures/protocol-v1.json";
import { deriveAuthKey, deriveKek, deriveMasterKey, fromB64, toB64, unwrapAccountKey } from "../crypto";
import { parseRecoveryCode, recoveryKeys } from "../hosted/crypto";
import { hostedBrowser, hostedDevice, stubService } from "../test-support/hosted-browser";

// The portable records of docs/testing.md "Portable Sync vectors", downloaded
// by the real engine as each profile. Their authors are other clients.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const cases = vectors.records.flatMap((record) =>
  (record.profile ? [record.profile] : ["custom", "hosted"]).map((profile) => ({ ...record, profile })),
);

function operation(record: (typeof cases)[number]) {
  const visit = record.source === "visit";
  const source = visit ? extension.visit : extension.bookmark;
  const envelope = { ...(record.source === "rotated" ? vectors.rotated.envelope : source.envelope) };
  if (record.v !== undefined) envelope.v = record.v;
  if (record.flipFirstBit) {
    const bytes = fromB64(envelope.ciphertext);
    bytes[0] ^= 1;
    envelope.ciphertext = toB64(bytes);
  }
  return {
    operationId: "op-1",
    deviceId: "peer",
    deviceSequence: 1,
    lamportTimestamp: 1,
    objectType: visit ? "historyVisit" : "bookmark",
    objectId: source.objectId,
    operationType: record.operationType ?? (visit ? "visit" : extension.bookmark.operationType),
    encryptionVersion: 1,
    payload: envelope,
    serverCursor: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

it.each(cases)("$name ($profile)", async (record) => {
  const page = { operations: [operation(record)], nextCursor: 1, hasMore: false };
  const hosted = record.profile === "hosted";
  if (hosted) stubService({ "sync:changes": { error: null, ...page }, "sync:acknowledge": null });
  else vi.stubGlobal("fetch", async () => Response.json(page));
  const applied = vi.fn();
  const codes: unknown[] = [];
  const browser = await hostedBrowser();

  await browser.use(async ({ db, engine }) => {
    const root = record.key === "rotated" ? vectors.rotated.akB64 : extension.akB64;
    await db.putDevice(
      hostedDevice(root, {
        accountKeyVersion: record.key === "rotated" ? 2 : 1,
        accessToken: "token",
        accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
        ...(!hosted && { profile: undefined, hostedKeys: undefined }),
      }),
    );
    for (const type of ["bookmark", "historyVisit"] as const) {
      engine.registerApplier(type, async (_op, payload) => void applied(payload));
    }
    engine.onStatusChange((status, detail, code) => status === "error" && codes.push(code ?? detail));
    await engine.runSyncCycle();
  });
  const cursor = (await browser.use(({ db }) => db.getSyncState())).cursor;

  const plaintext = record.source === "visit" ? extension.visit.plaintext : extension.bookmark.plaintext;
  if (record.expect === "plaintext") {
    expect(applied.mock.calls).toEqual([[plaintext]]);
    expect({ codes, cursor }).toEqual({ codes: [], cursor: 1 });
    return;
  }
  expect(applied).not.toHaveBeenCalled();
  if (record.expect === "unreadable" && !hosted) {
    // A custom account can hold a record nobody can open: it is passed over.
    expect({ codes, cursor }).toEqual({ codes: [], cursor: 1 });
  } else {
    const code = record.expect === "upgrade_required" ? expect.stringContaining("Update") : "unreadable_record";
    expect({ codes, cursor }).toEqual({ codes: [code], cursor: 0 });
  }
});

it("unlocks a custom account by its password and by its recovery code", async () => {
  const { password, recoveryCode, registration } = vectors.customAccount;
  const master = await deriveMasterKey(password, registration.kdfSalt, registration.kdfParams);
  const recovery = await recoveryKeys(parseRecoveryCode(recoveryCode)!);

  expect(await deriveAuthKey(master)).toBe(registration.authKey);
  expect(recovery.proof).toBe(registration.recoveryAuthKey);
  expect(toB64(unwrapAccountKey(await deriveKek(master), registration.wrappedAk))).toBe(extension.akB64);
  expect(toB64(unwrapAccountKey(recovery.kek, registration.recoveryWrappedAk))).toBe(extension.akB64);
});
