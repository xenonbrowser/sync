import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
  type ECDH,
} from "node:crypto";
import { beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { appended, backend, expectBalanced, ok, post, rp, signup, stored, trace, type Backend } from "./backend";
import { declaredSteps, pairingTraces, record } from "./conformance";

// Synthetic installed clients. Every key, phrase, code and wrap below exists
// only in the test, standing in for client code the service never runs.
const secret = () => randomBytes(32).toString("base64url");
const verifierOf = (value: string) => createHash("sha256").update(value).digest("hex");
const derive = (input: Buffer, info: string, length = 32) =>
  Buffer.from(hkdfSync("sha256", input, Buffer.alloc(0), info, length));

function seal(key: Buffer, plaintext: Buffer, context: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 }).setAAD(Buffer.from(context));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ nonce: nonce.toString("base64url"), ciphertext: ciphertext.toString("base64url") });
}
function unseal(key: Buffer, sealed: string, context: string) {
  const { nonce, ciphertext } = JSON.parse(sealed) as { nonce: string; ciphertext: string };
  const bytes = Buffer.from(ciphertext, "base64url");
  const decipher = createDecipheriv("chacha20-poly1305", key, Buffer.from(nonce, "base64url"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(context)).setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]);
}

function p256() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { ecdh, publicKey: ecdh.getPublicKey().toString("base64url") };
}
const agree = (mine: ECDH, theirs: string) =>
  derive(mine.computeSecret(Buffer.from(theirs, "base64url")), "xenonsync-auth-request-v1");
// The phrase both screens show for a requester key, and the check phrase of a root.
const phrase = (publicKey: string) =>
  createHash("sha256").update("xenonsync-auth-request-v1").update(Buffer.from(publicKey, "base64url")).digest("hex");
const keyCheck = (root: Buffer) => derive(root, "xenonsync-key-check-v1", 10).toString("hex");

function installed() {
  const token = secret();
  const pairing = p256();
  const identity = p256();
  return { token, pairing, identity, wire: { publicKey: identity.publicKey, verifier: verifierOf(token) } };
}
type Installed = ReturnType<typeof installed>;

function recoveryKit(root: Buffer) {
  const code = randomBytes(20);
  const proof = derive(code, "xenonsync-recovery-auth-v1").toString("base64url");
  const kek = derive(code, "xenonsync-recovery-kek-v1");
  const kitId = secret();
  return { proof, kek, wire: { kitId, verifier: verifierOf(proof), wrap: seal(kek, root, kitId) } };
}
type Kit = ReturnType<typeof recoveryKit>;

const envelope = () => ({
  v: 2,
  keyVersion: 1,
  alg: "xchacha20poly1305",
  nonce: randomBytes(24).toString("base64url"),
  ciphertext: randomBytes(48).toString("base64url"),
});
const bookmark = (deviceSequence: number) => ({
  operationId: randomUUID(),
  objectId: randomUUID().replace(/^(.{14})./, "$17"),
  objectType: "bookmark",
  operationType: "create",
  deviceSequence,
  lamportTimestamp: deviceSequence,
  encryptionVersion: 1,
  payload: envelope(),
});

beforeEach(() => {
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
});

type Proof = { accountId: string; deviceId: string; generation: number; token: string };
// A device learns a new generation with only its identity and unchanged secret.
const identity = ({ accountId, deviceId, token }: Proof) => ({ accountId, deviceId, token });
type Member = Installed & { proof: Proof; root: Buffer };

// A signed-in account whose first installed client claimed the empty vault.
async function vault(t: Backend = backend()) {
  const owner = await signup(t);
  const { accountId, token: session } = owner;
  const root = randomBytes(32);
  const first = installed();
  let kit = recoveryKit(root);
  const claimed = await ok(post(t, "vault/initialize", { accountId, device: first.wire, kit: kit.wire }, session));
  const a: Member = {
    ...first,
    root,
    proof: { accountId, deviceId: claimed.deviceId, generation: 1, token: first.token },
  };
  const context = (generation: number, requestId: string, deviceId: string) =>
    JSON.stringify(["xenon-sync/pairing/v1", accountId, generation, requestId, deviceId]);

  async function request(client = installed()) {
    const begun = await ok(
      post(t, "pairing/begin", { accountId, publicKey: client.pairing.publicKey, device: client.wire }, session),
    );
    return { client, ...begun } as { client: Installed; requestId: string; deviceId: string; generation: number };
  }
  // The approver seals the root to the key whose phrase the user compared.
  function approve(by: Member, requestId: string, deviceId: string, publicKey: string) {
    const approver = p256();
    const grant = seal(agree(approver.ecdh, publicKey), by.root, context(by.proof.generation, requestId, deviceId));
    return t.mutation(api.vault.approve, { ...by.proof, requestId, publicKey, approverKey: approver.publicKey, grant });
  }
  function collect(pending: Awaited<ReturnType<typeof request>>, token = pending.client.token, as = accountId) {
    return t.mutation(api.vault.collect, {
      accountId: as,
      requestId: pending.requestId,
      generation: pending.generation,
      token,
    });
  }
  // Collect and adopt the root only after the key check phrases match.
  async function adopt(pending: Awaited<ReturnType<typeof request>>, approver = a) {
    const delivered = await collect(pending);
    if (typeof delivered === "string") throw Error(delivered);
    const { deviceId, requestId, generation, client } = pending;
    const received = unseal(
      agree(client.pairing.ecdh, delivered.approverKey),
      delivered.grant,
      context(generation, requestId, deviceId),
    );
    expect(keyCheck(received)).toBe(keyCheck(approver.root));
    const member: Member = {
      ...client,
      root: received,
      proof: { accountId, deviceId, generation, token: client.token },
    };
    return member;
  }
  async function join() {
    const pending = await request();
    expect(await approve(a, pending.requestId, pending.deviceId, pending.client.pairing.publicKey)).toBe("approved");
    return adopt(pending);
  }
  // The rotating client seals a fresh root to each remaining device's static key.
  async function rotate(by: Member, members: Member[]) {
    const next = randomBytes(32);
    const replacement = recoveryKit(next);
    const sender = p256();
    const wraps = members.map(({ proof, identity }) => ({
      deviceId: proof.deviceId,
      wrap: JSON.stringify([sender.publicKey, seal(agree(sender.ecdh, identity.publicKey), next, proof.deviceId)]),
    }));
    const generation = await t.mutation(api.vault.rotate, { ...by.proof, wraps, kit: replacement.wire });
    if (generation !== null) kit = replacement;
    if (generation !== null)
      for (const member of members) {
        const delivered = (await t.query(api.vault.rekey, identity(member.proof)))!;
        const [from, wrap] = JSON.parse(delivered.wrap) as [string, string];
        member.root = unseal(agree(member.identity.ecdh, from), wrap, member.proof.deviceId);
        member.proof.generation = delivered.generation;
      }
    return generation;
  }
  const inventory = () => ok(post(t, "inventory", { accountId }, session));
  return { t, owner, accountId, session, a, kit: () => kit, request, approve, collect, adopt, join, rotate, inventory };
}

test.each(["qr", "manual"])(
  "pairing over %s delivers the root once to the requester the user confirmed",
  async (path) => {
    const { t, a, request, approve, collect, adopt, inventory } = await vault();
    const pending = await request();
    const { requestId, deviceId, client } = pending;
    // A QR code carries the request ID and key; the manual fallback lists pending requests.
    const shown =
      path === "qr"
        ? { requestId, deviceId, publicKey: client.pairing.publicKey }
        : (await t.query(api.vault.pending, a.proof))!.find((row) => row.requestId === requestId)!;
    expect(phrase(shown.publicKey)).toBe(phrase(client.pairing.publicKey));
    expect(await collect(pending)).toBe("pending");
    expect(await approve(a, shown.requestId, shown.deviceId, shown.publicKey)).toBe("approved");
    expect(await t.query(api.vault.pending, a.proof)).toEqual([]);
    const b = await adopt(pending);
    expect(b.root.equals(a.root)).toBe(true);
    expect(await collect(pending)).toBe("expired");
    expect(await t.mutation(api.sync.select, { ...b.proof, collections: ["bookmarks"] })).toBe(true);
    // The portal sees enrollment, never key material.
    expect(await inventory()).toEqual({
      accountId: a.proof.accountId,
      devices: 2,
      enrolled: [a.proof.deviceId, deviceId],
      activity: [
        { online: false, sync: expect.any(String), sentAt: null, seenAt: null },
        { online: false, sync: "current", sentAt: null, seenAt: null },
      ],
      vault: "ready",
      kit: "unconfirmed",
      deviceLimit: 8,
      remainingBytes: expect.any(Number),
      restorePoints: 0,
      lastPoint: null,
      remainingPointBytes: expect.any(Number),
      email: false,
      passkeys: [{ id: expect.any(String), createdAt: expect.any(Number) }],
      providers: [],
    });
  },
);

test("the inventory follows what each device is doing", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  const { t, a, join, inventory } = await vault();
  const b = await join();
  const activity = async () => (await inventory()).activity as unknown[];
  expect(await activity()).toMatchObject([{ sync: "off" }, { sync: "off" }]);
  for (const { proof } of [a, b])
    expect(await t.mutation(api.sync.select, { ...proof, collections: ["bookmarks", "tabs"] })).toBe(true);

  const listener = (await t.mutation(api.live.open, b.proof))!;
  const change = bookmark(1);
  const start = Date.now();
  // The test service's clock runs a little by itself.
  const around = (time: number) => expect.closeTo(time, -3);
  // A device that had everything before its own change has everything after it.
  expect((await appended(t, { ...a.proof, operations: [change], cursor: 0 }))?.accepted).toEqual([change.operationId]);
  expect(await activity()).toEqual([
    { online: false, sync: "current", sentAt: around(start), seenAt: null },
    { online: true, sync: "behind", sentAt: null, seenAt: null },
  ]);

  await appended(t, { ...b.proof, operations: [bookmark(1)], cursor: 0 });
  expect(await activity()).toMatchObject([{ sync: "behind" }, { sync: "behind" }]);
  await t.mutation(api.live.renew, { ...b.proof, listener, cursor: 2 });
  expect(await activity()).toMatchObject([{ sync: "behind" }, { sync: "current" }]);
  // Nobody is told of a tab, so nobody is behind for not having it.
  await appended(t, { ...a.proof, operations: [{ ...bookmark(2), objectType: "tab" }], cursor: 2 });
  expect(await activity()).toMatchObject([{ sync: "current" }, { sync: "current" }]);

  // One closes its connection; one that just vanishes was last there when it renewed.
  vi.setSystemTime(start + 10_000);
  await t.mutation(api.live.close, { ...b.proof, listener });
  expect((await activity())[1]).toMatchObject({ online: false, seenAt: around(start + 10_000) });
  await t.mutation(api.live.open, b.proof);
  vi.setSystemTime(start + 10_000 + 32 * 60_000);
  await t.mutation(internal.accounts.sweep, {});
  expect((await activity())[1]).toMatchObject({ online: false, seenAt: around(start + 10_000) });
});

test("a request to join leaves every open browser when it expires, and a changed name reaches whoever lists it", async () => {
  vi.useFakeTimers();
  const { t, a, join, request } = await vault();
  const b = await join();
  const listener = (await t.mutation(api.live.open, a.proof))!;
  const watch = () => t.query(api.live.watch, { ...a.proof, listener });
  const { requestId } = await request();
  expect(await watch()).toMatchObject({ requests: [requestId], named: 0 });
  // Its row goes at that moment, because the passing of time wakes no subscription.
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(await t.run(({ db }) => db.query("pairings").collect())).toEqual([]);
  await t.mutation(api.vault.describe, { ...a.proof, target: a.proof.deviceId, sealed: "own", revision: 1 });
  expect((await watch())?.named).toBe(0);
  // Its own menu shows the other device, whoever renamed that.
  await t.mutation(api.vault.describe, { ...a.proof, target: b.proof.deviceId, sealed: "other", revision: 1 });
  expect((await watch())?.named).toBeGreaterThan(0);
});

test("an approver cannot approve a substituted requester key", async () => {
  const { t, a, request, approve, collect } = await vault();
  const listener = (await t.mutation(api.live.open, a.proof))!;
  const pending = await request();
  expect(await t.query(api.live.watch, { ...a.proof, listener })).toMatchObject({ requests: [pending.requestId] });
  const substitute = p256().publicKey;
  expect(phrase(substitute)).not.toBe(phrase(pending.client.pairing.publicKey));
  expect(await approve(a, pending.requestId, pending.deviceId, substitute)).toBe("denied");
  expect(await collect(pending)).toBe("pending");
  expect((await t.query(api.vault.pending, a.proof))?.map((row) => row.publicKey)).toEqual([
    pending.client.pairing.publicKey,
  ]);
});

test("a denied request cannot be approved or collected", async () => {
  const { t, a, request, approve, collect } = await vault();
  const pending = await request();
  expect(await t.mutation(api.vault.deny, { ...a.proof, requestId: pending.requestId })).toBe(true);
  expect(await t.query(api.vault.pending, a.proof)).toEqual([]);
  expect(await approve(a, pending.requestId, pending.deviceId, pending.client.pairing.publicKey)).toBe("expired");
  expect(await collect(pending)).toBe("denied");
});

test("collect hides whether a request exists from a caller without its token", async () => {
  const { t, a, request, approve, collect } = await vault();
  const foreign = await vault(t);
  const pending = await request();
  expect(await collect({ ...pending, requestId: randomUUID() })).toBe("expired");
  expect(await collect(pending, foreign.a.token, foreign.accountId)).toBe("expired");
  expect(await collect(pending, secret())).toBe("expired");
  expect(await collect(pending)).toBe("pending");

  expect(await t.mutation(api.vault.deny, { ...a.proof, requestId: pending.requestId })).toBe(true);
  expect(await collect(pending, secret())).toBe("expired");
  expect(await collect(pending)).toBe("denied");

  const approved = await request();
  expect(await approve(a, approved.requestId, approved.deviceId, approved.client.pairing.publicKey)).toBe("approved");
  vi.stubEnv("XENON_MAX_DEVICES", "1");
  expect(await collect(approved)).toBe("quota");
});

test.each(pairingTraces)("portable pairing: %s", async (name) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const fixture = await vault();
  const { t, a, request, approve, collect } = fixture;
  const b = await fixture.join();
  const foreign = await vault(t);
  let pending!: Awaited<ReturnType<typeof request>>;
  let online = true;
  const outcome = record("protocol", name);
  const declared = declaredSteps(name);
  try {
    for (const [i, step] of trace(name).steps.entries()) {
      let result: unknown;
      switch (step.action) {
        case "pair":
          pending = await request();
          result = await collect(pending);
          break;
        case "requests":
          result = online
            ? (await t.query(api.vault.pending, b.proof))!.map((row) =>
                row.requestId === pending.requestId ? "pair" : row,
              )
            : "ignored";
          break;
        case "approve":
          result = await approve(b, pending.requestId, pending.deviceId, pending.client.pairing.publicKey);
          if (step.loseReply) {
            online = false;
            result = "offline";
          }
          break;
        case "reconnect":
          online = true;
          result = (await t.query(api.sync.changes, { ...b.proof, cursor: 0 }))!.operations;
          break;
        case "expirePair":
          vi.setSystemTime(Date.now() + 300_001);
          result = (await t.query(api.vault.pending, b.proof))!.length ? "pending" : "expired";
          break;
        case "collect":
          result =
            step.as === "foreign"
              ? await collect(pending, foreign.a.token, foreign.accountId)
              : step.as === "b"
                ? await collect(pending, b.token)
                : await collect({ ...pending, generation: step.generation ?? a.proof.generation });
          if (typeof result === "object") result = "approved";
          break;
        case "rotate":
          result = await fixture.rotate(a, [a, b]);
          break;
        case "signals":
          result = await t.run(async ({ db }) => ((await db.query("operations").first()) ? ["change"] : []));
          break;
        default:
          throw Error(step.action);
      }
      const observed = outcome.step(i, result);
      if (!declared.has(i)) expect(observed, step.action).toEqual(step.expect);
    }
  } finally {
    outcome.write();
  }
});

test("account access alone cannot recover prior content or approve a reader", async () => {
  const { t, accountId, session, a, kit, request, collect } = await vault();
  const guess = recoveryKit(a.root);
  const { kitId } = kit().wire;
  expect(
    (await post(t, "recovery/begin", { accountId, kitId, generation: 1, proof: guess.proof }, session)).status,
  ).toBe(401);
  expect(
    (await post(t, "vault/initialize", { accountId, device: installed().wire, kit: guess.wire }, session)).status,
  ).toBe(409);
  const pending = await request();
  expect(await collect(pending)).toBe("pending");
  // A management token is no device secret.
  expect(
    await t.mutation(api.vault.approve, {
      ...a.proof,
      token: session,
      requestId: pending.requestId,
      publicKey: pending.client.pairing.publicKey,
      approverKey: p256().publicKey,
      grant: "{}",
    }),
  ).toBe("denied");
  const unapproved = { accountId, deviceId: pending.deviceId, generation: 1, token: pending.client.token };
  expect(await t.query(api.sync.changes, { ...unapproved, cursor: 0 })).toBeNull();
});

test("re-entering the saved kit confirms it", async () => {
  const { t, a, kit, inventory } = await vault();
  const { kitId } = kit().wire;
  expect(await t.mutation(api.vault.confirmKit, { ...a.proof, kitId, proof: recoveryKit(a.root).proof })).toBe(false);
  expect((await inventory()).kit).toBe("unconfirmed");
  expect(await t.mutation(api.vault.confirmKit, { ...a.proof, kitId, proof: kit().proof })).toBe(true);
  expect((await inventory()).kit).toBe("confirmed");
});

test("a verified kit recovers the root once and supersedes itself", async () => {
  const { t, accountId, session, a, kit: current } = await vault();
  const used: Kit = current();
  const { kitId } = used.wire;
  const opened = await ok(post(t, "recovery/begin", { accountId, kitId, generation: 1, proof: used.proof }, session));
  const root = unseal(used.kek, opened.wrap, kitId);
  expect(root.equals(a.root)).toBe(true);
  const client = installed();
  const next = recoveryKit(root);
  const finish = { accountId, kitId, generation: 1, proof: used.proof, device: client.wire };
  const recovered = await ok(post(t, "recovery/finish", { ...finish, kit: next.wire }, session));
  const proof = { accountId, deviceId: recovered.deviceId, generation: 1, token: client.token };
  expect(await t.mutation(api.sync.select, { ...proof, collections: ["bookmarks"] })).toBe(true);
  for (const path of ["recovery/begin", "recovery/finish"])
    expect(
      (
        await post(
          t,
          path,
          path === "recovery/begin"
            ? { accountId, kitId, generation: 1, proof: used.proof }
            : { ...finish, kit: recoveryKit(root).wire },
          session,
        )
      ).status,
    ).toBe(401);
  const reopened = await ok(
    post(t, "recovery/begin", { accountId, kitId: next.wire.kitId, generation: 1, proof: next.proof }, session),
  );
  expect(unseal(next.kek, reopened.wrap, next.wire.kitId).equals(root)).toBe(true);
});

test("revocation ends a device's access and holds new writes until a fresh root", async () => {
  const fixture = await vault();
  const { t, a, accountId, session, inventory } = fixture;
  const b = await fixture.join();
  const c = await fixture.join();
  const d = await fixture.join();
  const listener = (await t.mutation(api.live.open, b.proof))!;
  // An email-code session cannot remove a device.
  const emailSession = await t.mutation(internal.auth.openEmailSession, { accountId });
  if (typeof emailSession === "string") throw Error("Expected email session");
  expect((await post(t, "devices/revoke", { accountId, deviceId: c.proof.deviceId }, emailSession.token)).status).toBe(
    401,
  );
  expect(await ok(post(t, "devices/revoke", { accountId, deviceId: c.proof.deviceId }, session))).toEqual({});
  expect(await t.mutation(api.vault.revoke, { ...a.proof, target: b.proof.deviceId })).toBe(true);
  expect(await t.query(api.live.watch, { ...b.proof, listener })).toBeNull();
  expect((await inventory()).vault).toBe("rotate");
  const held = bookmark(1);
  expect(await t.mutation(api.sync.select, { ...a.proof, collections: ["bookmarks"] })).toBe(true);
  expect((await appended(t, { ...a.proof, operations: [held] }))?.rejected).toEqual([
    { operationId: held.operationId, reason: "rotation_required" },
  ]);
  // Labels and live tabs are content too.
  const relabel = () =>
    t.mutation(api.vault.describe, { ...a.proof, target: d.proof.deviceId, sealed: "{}", revision: 1 });
  const send = async () => {
    await t.mutation(api.live.open, d.proof);
    return t.mutation(api.live.send, { ...a.proof, target: d.proof.deviceId, id: randomUUID(), envelope: envelope() });
  };
  expect(await relabel()).toBe("rotation_required");
  expect(await send()).toBe("rotation_required");
  // The new root reaches only the remaining devices.
  expect(await fixture.rotate(a, [a, b, d])).toBeNull();
  const rotated = a.root;
  expect(await fixture.rotate(a, [a, d])).toBe(2);
  expect(await relabel()).toBe("accepted");
  expect(await send()).toBe("delivered");
  expect(a.root.equals(rotated)).toBe(false);
  expect(await t.query(api.vault.rekey, identity(b.proof))).toBeNull();
  expect((await appended(t, { ...a.proof, operations: [held] }))?.accepted).toEqual([held.operationId]);
  expect(await t.query(api.sync.changes, { ...b.proof, cursor: 0 })).toBeNull();
  expect(await t.query(api.sync.changes, { ...b.proof, generation: 2, cursor: 0 })).toBeNull();
});

test("rotation fences the old generation and moves every remaining device to its own wrap", async () => {
  const fixture = await vault();
  const { t, a, accountId, session, kit } = fixture;
  const b = await fixture.join();
  const stale = { ...b.proof };
  const old = kit();
  expect(await fixture.rotate(b, [a])).toBeNull();
  expect(await fixture.rotate(b, [a, b])).toBe(2);
  expect(a.root.equals(b.root)).toBe(true);
  expect(await t.query(api.vault.state, stale)).toBeNull();
  expect(await t.query(api.vault.state, b.proof)).toMatchObject({ rotate: false, kit: { confirmed: false } });
  const recovery = { accountId, kitId: old.wire.kitId, proof: old.proof };
  expect((await post(t, "recovery/begin", { ...recovery, generation: 1 }, session)).status).toBe(401);
  expect((await post(t, "recovery/begin", { ...recovery, generation: 2 }, session)).status).toBe(401);
});

test("sealed labels advance by revision; the portal sees only enrollment", async () => {
  const fixture = await vault();
  const { t, a, inventory } = fixture;
  const b = await fixture.join();
  const label = seal(randomBytes(32), Buffer.from("Kitchen laptop"), "label");
  const describe = (target: string, revision: number) =>
    t.mutation(api.vault.describe, { ...a.proof, target, sealed: label, revision });
  expect(await describe(b.proof.deviceId, 1)).toBe("accepted");
  expect(await describe(b.proof.deviceId, 1)).toBe("conflict");
  expect(await describe(randomUUID(), 1)).toBe("denied");
  const state = (await t.query(api.vault.state, b.proof))!;
  expect(state.devices.find((row) => row.deviceId === b.proof.deviceId)?.label).toEqual({ sealed: label, revision: 1 });
  expect(JSON.stringify(await inventory())).not.toContain(label);
});

test("a confirmed reset ends old grants and erases old records before the vault is claimed again", async () => {
  vi.useFakeTimers();
  const { t, a, accountId, session, inventory } = await vault();
  expect(await t.mutation(api.sync.select, { ...a.proof, collections: ["bookmarks"] })).toBe(true);
  for (let batch = 0; batch < 5; batch++) {
    const operations = Array.from({ length: 16 }, (_, i) => bookmark(batch * 16 + i + 1));
    expect((await appended(t, { ...a.proof, operations }))?.accepted).toHaveLength(16);
  }
  expect((await post(t, "reset/finish", { accountId, confirmation: secret() }, session)).status).toBe(401);
  const { confirmation } = await ok(post(t, "reset/begin", { accountId }, session));
  expect(await ok(post(t, "reset/finish", { accountId, confirmation }, session))).toEqual({});
  expect(await t.query(api.sync.changes, { ...a.proof, cursor: 0 })).toBeNull();
  expect((await inventory()).vault).toBe("erasing");
  const next = installed();
  const claim = { accountId, device: next.wire, kit: recoveryKit(randomBytes(32)).wire };
  expect((await post(t, "vault/initialize", claim, session)).status).toBe(409);
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const remaining = await t.run(async ({ db }) => ({
    operations: await db.query("operations").collect(),
    receipts: await db.query("receipts").collect(),
    objects: await db.query("objects").collect(),
    capacity: await db.query("capacity").unique(),
  }));
  expect(remaining).toMatchObject({
    operations: [],
    receipts: [],
    objects: [],
    capacity: { leasedBytes: 0, leasedReceipts: 0 },
  });
  await expectBalanced(t);
  const claimed = await ok(post(t, "vault/initialize", claim, session));
  expect(claimed.generation).toBe(2);
  const proof = { accountId, deviceId: claimed.deviceId, generation: 2, token: next.token };
  expect(await t.query(api.sync.changes, { ...proof, cursor: 0 })).toEqual({
    error: null,
    operations: [],
    nextCursor: 0,
    hasMore: false,
  });
  // A pass left over from this or an earlier reset leaves the new vault alone.
  expect(await t.mutation(api.sync.select, { ...proof, collections: ["bookmarks"] })).toBe(true);
  const kept = bookmark(1);
  expect((await appended(t, { ...proof, operations: [kept] }))?.accepted).toEqual([kept.operationId]);
  for (const generation of [1, 2]) await t.mutation(internal.vault.erase, { accountId, generation });
  expect((await t.query(api.sync.changes, { ...proof, cursor: 0 }))?.operations.map((op) => op.operationId)).toEqual([
    kept.operationId,
  ]);
});

test("reset needs a fresh passkey session", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { t, accountId, session } = await vault();
  vi.setSystemTime(Date.now() + 300_001);
  expect((await post(t, "reset/begin", { accountId }, session)).status).toBe(401);
});

test("no recovery material, pairing secret or root reaches storage or logs", async () => {
  const logs = (["log", "warn", "error", "info", "debug"] as const).map((name) => vi.spyOn(console, name));
  const fixture = await vault();
  const { t, a, accountId, session, kit } = fixture;
  const first = kit();
  const pending = await fixture.request();
  expect(await fixture.approve(a, pending.requestId, pending.deviceId, pending.client.pairing.publicKey)).toBe(
    "approved",
  );
  const b = await fixture.adopt(pending);
  expect(await t.mutation(api.vault.confirmKit, { ...a.proof, kitId: first.wire.kitId, proof: first.proof })).toBe(
    true,
  );
  expect(await fixture.rotate(a, [a, b])).toBe(2);
  const { confirmation } = await ok(post(t, "reset/begin", { accountId }, session));
  const secrets = [
    a.token,
    b.token,
    session,
    first.proof,
    kit().proof,
    a.root.toString("base64url"),
    b.root.toString("base64url"),
    a.root.toString("hex"),
    first.kek.toString("base64url"),
    pending.client.pairing.ecdh.getPrivateKey("base64url"),
    confirmation,
  ];
  const dump = JSON.stringify([await stored(t), logs.map((spy) => spy.mock.calls)]);
  for (const value of secrets) expect(dump).not.toContain(value);
  expect(dump).toContain(kit().wire.verifier);
});
