import { afterEach, describe, expect, it, vi } from "vitest";
import { generateAccountKey, generateAuthRequestKeyPair, toB64 } from "../crypto";
import {
  ACCOUNTS,
  HOSTED_OFFER,
  hostedBrowser,
  hostedDevice,
  stubService,
  type HostedBrowser,
} from "../test-support/hosted-browser";
import { createKit, formatKit, openRekey, randomSecret, sealKeyring, sealLabel, sealRekey } from "./crypto";

// The client's side of docs/protocol.md "Hosted vault API", on scripted
// answers: what it sends, what it refuses, and what it does with a lost reply.

const accountId = randomSecret();
const session = { accountId, token: "session-token", expiresAt: 0 };
const newRoot = () => toB64(generateAccountKey());

/** What a new account answers while its first device joins. */
const joining = {
  "vault/initialize": { deviceId: "device-1", generation: 1 },
  "vault:state": { kit: null, rotate: false, devices: [{ deviceId: "device-1", active: true }] },
  "vault:describe": "accepted",
};
const lostReply = () => {
  throw new TypeError("Failed to fetch");
};
const stored = (browser: HostedBrowser) => browser.use(({ db }) => db.getDevice());

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("joining an account", () => {
  it("sends neither the key, the kit nor the name when setting it up", async () => {
    const { calls } = stubService(joining);
    const browser = await hostedBrowser();

    const kit = await browser.use(({ vault }) => vault.setUpVault(session, "Kitchen laptop"));

    const device = (await stored(browser))!;
    expect(device).toMatchObject({ profile: "hosted", deviceId: "device-1", userId: accountId, accountKeyVersion: 1 });
    const { identity } = JSON.parse(device.hostedKeys!);
    const sent = JSON.stringify(calls);
    for (const secret of [device.accountKey, kit.code, "Kitchen laptop", identity.d])
      expect(sent).not.toContain(secret);
    // The device's own secret only ever goes with its proof, after enrolling.
    expect(JSON.stringify(calls[0])).not.toContain(device.refreshToken);
  });

  it("finds its device again when the reply to setting up is lost", async () => {
    const enrolled = vi.fn(({ deviceId }: { deviceId: string }) =>
      deviceId === "device-7" ? { ...joining["vault:state"], devices: [{ deviceId, active: true }] } : null,
    );
    stubService({
      ...joining,
      "vault/initialize": lostReply,
      inventory: { enrolled: ["device-7", "device-3"] },
      "vault:state": enrolled,
    });
    const browser = await hostedBrowser();

    await browser.use(({ vault }) => vault.setUpVault(session, "Laptop"));

    expect((await stored(browser))?.deviceId).toBe("device-7");
  });

  it("stores nothing when the service refuses", async () => {
    const { names } = stubService({ "vault/initialize": Response.json({ error: "vault_exists" }, { status: 409 }) });
    const browser = await hostedBrowser();

    await expect(browser.use(({ vault }) => vault.setUpVault(session, "Laptop"))).rejects.toMatchObject({
      code: "vault_exists",
    });

    expect(await stored(browser)).toBeUndefined();
    expect(names()).toEqual(["vault/initialize"]);
  });

  it("redeems no handoff secret at a service it does not understand", async () => {
    const { names } = stubService({ "version:version": { ...HOSTED_OFFER, transport: "websocket" } });
    const browser = await hostedBrowser();

    await expect(browser.use(({ vault }) => vault.redeemHandoff(randomSecret()))).rejects.toMatchObject({
      code: "incompatible_service",
    });

    expect(names()).toEqual(["version:version"]);
  });
});

describe("recovering with a kit", () => {
  const textOf = (kit: { kitId: string; code: string }, over = {}) =>
    formatKit({ service: ACCOUNTS, accountId, generation: 1, ...kit, ...over });

  it("gets the account's key back without any other device and replaces the kit", async () => {
    const root = newRoot();
    const kit = await createKit(accountId, root);
    const { calls } = stubService({
      ...joining,
      "recovery/begin": { wrap: kit.wire.wrap },
      "recovery/finish": { deviceId: "device-1", generation: 1 },
    });
    const browser = await hostedBrowser();

    const next = await browser.use(({ vault }) => vault.recoverVault(session, textOf(kit), "New laptop"));

    expect((await stored(browser))?.accountKey).toBe(root);
    expect(next.kitId).not.toBe(kit.kitId);
    const sent = JSON.stringify(calls);
    for (const secret of [root, kit.code, next.code]) expect(sent).not.toContain(secret);
  });

  it.each([
    ["another account", { accountId: randomSecret() }],
    ["another service", { service: "https://elsewhere.example" }],
  ])("sends nothing of a kit for %s", async (_name, over) => {
    const { names } = stubService({});
    const browser = await hostedBrowser();
    const text = textOf(await createKit(accountId, newRoot()), over);

    await expect(browser.use(({ vault }) => vault.recoverVault(session, text, "Laptop"))).rejects.toMatchObject({
      code: "kit_other_account",
    });

    expect(names()).toEqual([]);
  });
});

describe("a key another device changed", () => {
  /** This device at generation 1, and a service that offers it `keyring` under a new root. */
  async function rekeyed(keyringHolds: (current: string) => string) {
    const [current, next] = [newRoot(), newRoot()];
    const { publicKey, privateKeyJwk } = await generateAuthRequestKeyPair();
    const target = { accountId, generation: 2, deviceId: "device-1" };
    const service = stubService({
      "vault:state": ({ generation }: { generation: number }) => (generation === 2 ? joining["vault:state"] : null),
      "vault:rekey": {
        generation: 2,
        wrap: await sealRekey(next, publicKey, target),
        keyring: await sealKeyring([[1, keyringHolds(current)]], accountId, 2, next),
      },
    });
    const browser = await hostedBrowser();
    const hostedKeys = JSON.stringify({ identity: privateKeyJwk, earlier: [] });
    await browser.use(({ db }) => db.putDevice(hostedDevice(current, { userId: accountId, hostedKeys })));
    return { browser, current, next, ...service };
  }

  it("is taken over, and the refused request sent again", async () => {
    const { browser, current, next } = await rekeyed((root) => root);

    expect(await browser.use(({ vault }) => vault.vaultState())).toEqual(joining["vault:state"]);

    const device = await stored(browser);
    expect(device).toMatchObject({ accountKey: next, accountKeyVersion: 2 });
    expect(JSON.parse(device!.hostedKeys!).earlier).toEqual([[1, current]]);
  });

  it("is refused when whoever made it never had the current key", async () => {
    const { browser, current } = await rekeyed(() => newRoot());

    await expect(browser.use(({ vault }) => vault.vaultState())).rejects.toMatchObject({ code: "untrusted_rotation" });

    expect(await stored(browser)).toMatchObject({ accountKey: current, accountKeyVersion: 1 });
  });
});

describe("changing the keys", () => {
  /** This device, a second one it can vouch for, and what the service lists. */
  async function twoDevices() {
    const [own, peer, stranger] = await Promise.all([1, 2, 3].map(() => generateAuthRequestKeyPair()));
    const hostedKeys = JSON.stringify({ identity: own.privateKeyJwk, earlier: [] });
    const device = hostedDevice(newRoot(), { userId: accountId, hostedKeys });
    const listed = {
      deviceId: "device-2",
      active: true,
      publicKey: peer.publicKey,
      label: await sealLabel(device, "device-2", { name: "Tablet", key: peer.publicKey }, 1),
    };
    const list = (...others: object[]) => ({
      kit: null,
      rotate: true,
      devices: [{ deviceId: "device-1", active: true, publicKey: own.publicKey }, ...others],
    });
    const service = stubService({ "vault:state": list(listed), "vault:rotate": 2, "vault:revoke": true });
    const browser = await hostedBrowser();
    await browser.use(({ db }) => db.putDevice(device));
    return { browser, device, listed, list, peer, stranger, ...service };
  }

  it("seals the new key to the devices that are left", async () => {
    const { browser, calls, peer } = await twoDevices();

    await browser.use(({ vault }) => vault.rotateKeys());

    const { wraps } = calls.find((c) => c.name === "vault:rotate")!.body as {
      wraps: Array<{ deviceId: string; wrap: string }>;
    };
    const target = { accountId, generation: 2, deviceId: "device-2" };
    const { wrap } = wraps.find((w) => w.deviceId === "device-2")!;
    expect(await openRekey(wrap, peer.privateKeyJwk, target)).toBe((await stored(browser))!.accountKey);
  });

  it("gives no key to a device or an identity key only the service vouches for", async () => {
    const { browser, device, listed, list, stranger, replies, names } = await twoDevices();
    const { publicKey } = stranger;

    for (const state of [
      list(listed, { deviceId: "device-3", active: true, publicKey }),
      list({ ...listed, publicKey }),
    ]) {
      replies["vault:state"] = state;
      await expect(browser.use(({ vault }) => vault.rotateKeys())).rejects.toMatchObject({ code: "device_unverified" });
    }
    // Still listed after its removal.
    replies["vault:state"] = list(listed);
    await expect(browser.use(({ vault }) => vault.removeDevice("device-2"))).rejects.toMatchObject({
      code: "device_unverified",
    });

    expect(names()).not.toContain("vault:rotate");
    expect((await stored(browser))?.accountKey).toBe(device.accountKey);
  });
});

it("tells the account its name later when that failed while joining", async () => {
  const { calls, replies } = stubService({ ...joining, "vault:describe": lostReply });
  const browser = await hostedBrowser();
  await browser.use(({ vault }) => vault.setUpVault(session, "Laptop"));
  replies["vault:describe"] = "accepted";
  calls.length = 0;
  const announce = async () => browser.use(async ({ db, vault }) => vault.announceName((await db.getDevice())!));

  await announce();
  await announce();

  expect(calls.filter((c) => c.name === "vault:describe")).toHaveLength(1);
});

it("gives a pairing request the key only of the requester it was made for", async () => {
  const root = newRoot();
  const { calls } = stubService({
    ...joining,
    "pairing/begin": { requestId: "request-1", deviceId: "device-2", generation: 1, expiresAt: 0 },
    "vault:approve": "approved",
  });
  const requester = await hostedBrowser();
  const pending = await requester.use(({ vault }) => vault.requestPairing(session));
  const approver = await hostedBrowser();
  await approver.use(async ({ db, vault }) => {
    await db.putDevice(hostedDevice(root, { userId: accountId }));
    expect(await vault.answerPairing(pending, true)).toBe(true);
  });
  const { approverKey, grant } = calls.find((c) => c.name === "vault:approve")!.body;
  const { calls: collected } = stubService({ "vault:collect": { approverKey, grant } });

  const received = await requester.use(({ vault }) => vault.collectPairing(pending));
  expect(received).toEqual({ root, earlier: [] });
  // Nothing is stored before the user compared the phrase.
  expect(await stored(requester)).toBeUndefined();
  expect(JSON.stringify([...calls, ...collected])).not.toContain(root);

  await expect(
    requester.use(({ vault }) => vault.collectPairing({ ...pending, deviceId: "device-3" })),
  ).rejects.toThrow();
});

it("refuses a custom server's requests while connected to a Xenon Account", async () => {
  const { names } = stubService({});
  const browser = await hostedBrowser();
  await browser.use(async ({ db, client }) => {
    await db.putDevice(hostedDevice(newRoot()));
    await expect(client.uploadOperations([])).rejects.toMatchObject({ code: "unsupported" });
    expect(await client.fetchSettings()).toMatchObject({ syncHistory: false });
  });

  expect(names()).toEqual([]);
});

it("queues no history for a Xenon Account, whatever captured it", async () => {
  const browser = await hostedBrowser();
  await browser.use(async ({ db, engine }) => {
    await db.putDevice(hostedDevice(newRoot()));
    const visit = { url: "https://visited.example/", visitedAt: "2026-01-01T00:00:00.000Z" };
    await engine.createLocalOperationsBatch([
      { objectType: "historyVisit", objectId: "visit-1", operationType: "visit", payload: visit },
    ]);

    expect(await db.getPendingOperations()).toEqual([]);
  });
});
