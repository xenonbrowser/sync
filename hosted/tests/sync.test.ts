import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import {
  appended,
  as,
  backend,
  compacted,
  device,
  expectBalanced,
  rp,
  signup,
  stored,
  trace as fixture,
} from "./backend";

const token = () => randomBytes(32).toString("base64url");
const envelope = (bytes = 48) => ({
  v: 2,
  keyVersion: 1,
  alg: "xchacha20poly1305",
  nonce: randomBytes(24).toString("base64url"),
  ciphertext: randomBytes(bytes).toString("base64url"),
});

async function setup() {
  const t = backend();
  const accountId = token();
  await t.run(async ({ db }) => {
    await db.insert("capacity", { accounts: 1 });
    await db.insert("accounts", { accountId, generation: 1, usedBytes: 0 });
  });
  async function enroll(deviceId: string) {
    const secret = token();
    const verifier = createHash("sha256").update(secret).digest("hex");
    expect(
      await t.mutation(internal.access.storeGrant, {
        accountId,
        deviceId,
        generation: 1,
        verifier,
        expiresAt: Date.now() + 86400000,
      }),
    ).toBe("accepted");
    return { accountId, deviceId, generation: 1, token: secret };
  }
  const [first, second] = [randomUUID(), randomUUID()].sort();
  const a = await enroll(first),
    b = await enroll(second);
  return { t, a, b };
}

test("negotiated live send has no offline queue", async () => {
  const { t, a, b } = await setup();
  const offer = await t.query(api.version.version, {});
  expect(offer.sendTab).toBe(true);
  const trace = fixture("live send has no offline queue");
  const frame = { id: randomUUID(), envelope: envelope() };
  let listener = await t.mutation(api.live.open, b);
  for (const { action, expect: expected } of trace.steps) {
    switch (action) {
      case "send":
        expect(await t.mutation(api.live.send, { ...a, target: b.deviceId, ...frame })).toBe(expected);
        break;
      case "receive": {
        const signal = await t.query(api.live.watch, { ...b, listener: listener! });
        const received = await t.mutation(api.live.take, { ...b, listener: listener! });
        if (received) expect(received).toEqual({ ...frame, fromDeviceId: a.deviceId });
        expect(signal?.tab).toBe(received?.id ?? null);
        expect(received ? ["tab"] : []).toEqual(expected);
        break;
      }
      case "disconnect":
        expect(await t.mutation(api.live.close, { ...b, listener: listener! })).toBe(expected);
        break;
      case "reconnect":
        listener = await t.mutation(api.live.open, b);
        expect(listener).toBeTruthy();
        expect((await t.query(api.sync.changes, { ...b, cursor: 0 }))?.operations).toEqual(expected);
        break;
      default:
        throw Error(action);
    }
  }
  const rows = await stored(t);
  expect(JSON.stringify(rows)).not.toContain(frame.envelope.ciphertext);
});

function operation(
  deviceSequence = 1,
  objectType = "bookmark",
  operationType = "create",
  objectId = randomUUID().replace(/^(.{14})./, "$17"),
) {
  return {
    operationId: randomUUID(),
    objectId,
    objectType,
    operationType,
    deviceSequence,
    lamportTimestamp: deviceSequence,
    encryptionVersion: 1,
    payload: envelope(),
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;
async function replicas() {
  const ctx = await setup();
  for (const device of [ctx.a, ctx.b])
    expect(await ctx.t.mutation(api.sync.select, { ...device, collections: ["bookmarks"] })).toBe(true);
  return ctx;
}

async function compact({ t, a, b }: Setup, cursor: number) {
  for (const device of [a, b]) expect(await t.mutation(api.sync.acknowledge, { ...device, cursor })).toBe(cursor);
  return compacted(t, a);
}

test.each(["ACCOUNT_BYTES"])("concurrent writers share the last %s reservation", async (key) => {
  const { t, a, b } = await replicas();
  const left = operation(),
    right = operation();
  vi.stubEnv("XENON_" + key, String(JSON.stringify(left.payload).length + 256));
  const results = await Promise.all(
    [a, b].map((device, i) => appended(t, { ...device, operations: [i ? right : left] })),
  );
  expect(results.flatMap((row) => row!.accepted)).toHaveLength(1);
  expect(results.flatMap((row) => row!.rejected)).toMatchObject([{ reason: "storage_quota_exceeded" }]);
  const winner = results[0]!.accepted.length ? { ...a, operations: [left] } : { ...b, operations: [right] };
  expect(await appended(t, winner)).toMatchObject({
    duplicate: [winner.operations[0].operationId],
    serverCursor: 1,
  });
  expect((await t.query(api.sync.usage, a))?.remaining).toBe(0);
});

test("compaction waits for acknowledgements and charges only surviving settings", async () => {
  const { t, a, b } = await setup();
  for (const d of [a, b]) await t.mutation(api.sync.select, { ...d, collections: ["settings", "rules"] });
  const first = operation(1, "settings", "set");
  const newer = operation(2, "settings", "set", first.objectId);
  const rules = { ...operation(3, "ruleset", "set"), revision: 1 };
  const operations = [first, newer, rules];
  expect((await appended(t, { ...a, operations }))?.accepted).toEqual(operations.map((op) => op.operationId));
  expect(await t.mutation(api.sync.acknowledge, { ...a, cursor: 4 })).toBeNull();
  expect(await t.mutation(api.sync.acknowledge, { ...a, cursor: 3 })).toBe(3);
  expect(await t.mutation(api.sync.acknowledge, { ...a, cursor: 1 })).toBe(3);
  expect(await compacted(t, a)).toBe(0);
  const size = JSON.stringify(first.payload).length;
  expect((await t.query(api.sync.usage, b))?.used).toBe(3 * size);
  expect(await compact({ t, a, b }, 3)).toBe(3);
  const page = await t.query(api.sync.readSnapshot, b);
  expect(
    page?.objects.flatMap((o) => o.layers.map((l) => l.payload)).sort((x, y) => x.nonce.localeCompare(y.nonce)),
  ).toEqual([newer.payload, rules.payload].sort((x, y) => x.nonce.localeCompare(y.nonce)));
  expect((await t.query(api.sync.usage, b))?.used).toBe(2 * size);
  await expectBalanced(t);
});

test("oversize, disallowed and plaintext records consume no sequence, quota or notification", async () => {
  const { t, a, b } = await replicas();
  const marker = "https://example.invalid/private-marker";
  const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
  const listener = (await t.mutation(api.live.open, b))!;
  const op = operation();
  const operations = [
    operation(1, "historyVisit", "visit"),
    operation(1, "historyVisit", "bulkImport"),
    { ...op, encryptionVersion: 0 },
    { ...op, payload: { ...op.payload, ciphertext: marker } },
    { ...op, payload: { ...op.payload, v: 3 } },
    { ...op, payload: envelope(18433) },
    { ...op, objectId: marker },
    { ...op, deviceSequence: Number.MAX_SAFE_INTEGER + 1 },
  ];
  const result = await appended(t, { ...a, operations });
  expect(result?.rejected).toHaveLength(operations.length);
  expect(await appended(t, { ...a, operations: Array(65).fill(op) })).toBeNull();
  const signal = await t.query(api.live.watch, { ...b, listener });
  expect(signal).toMatchObject({ head: 0, tab: null, requests: [] });
  expect((await t.query(api.sync.usage, b))?.used).toBe(0);
  const rows = await stored(t);
  expect(JSON.stringify([signal, rows, result, logs.map((spy) => spy.mock.calls)])).not.toContain(marker);
  expect(await appended(t, { ...a, operations: [op] })).toMatchObject({
    accepted: [op.operationId],
    serverCursor: 1,
  });
});

test.each(["tab", "window", "tabGroup"])(
  "only the originating device can change an opted-in %s",
  async (objectType) => {
    const { t, a, b } = await replicas();
    const op = operation(1, objectType);
    expect((await appended(t, { ...a, operations: [op] }))?.accepted).toEqual([]);
    await t.mutation(api.sync.select, { ...a, collections: ["tabs"] });
    expect((await appended(t, { ...a, operations: [op] }))?.accepted).toEqual([op.operationId]);
    expect(await t.query(api.sync.changes, { ...b, cursor: 0 })).toMatchObject({ operations: [], nextCursor: 1 });
    await t.mutation(api.sync.select, { ...b, collections: ["tabs"] });
    const edit = operation(1, objectType, "update", op.objectId);
    expect((await appended(t, { ...b, operations: [edit] }))?.rejected).toEqual([
      { operationId: edit.operationId, reason: "invalid_owner" },
    ]);
    expect((await t.query(api.sync.changes, { ...b, cursor: 0 }))?.operations).toEqual([
      { ...op, deviceId: a.deviceId, generation: 1, serverCursor: 1 },
    ]);
  },
);

test("simultaneous edits have stable tie ordering across page and snapshot boundaries", async () => {
  const { t, a, b } = await replicas();
  const base = operation();
  const batch = Array.from({ length: 64 }, (_, i) => (i === 0 ? base : operation(i + 1)));
  await appended(t, { ...a, operations: batch });
  const right = operation(65, "bookmark", "update", base.objectId);
  const left = operation(65, "bookmark", "update", base.objectId);
  const results = await Promise.all(
    (
      [
        [a, left],
        [b, right],
      ] as const
    ).map(([device, op]) => appended(t, { ...device, operations: [op] })),
  );
  expect(results.map((row) => row?.serverCursor).sort((x, y) => x! - y!)).toEqual([65, 66]);
  const page = await t.query(api.sync.changes, { ...a, cursor: 0 });
  expect(page?.operations.map((op) => op.serverCursor)).toEqual(batch.map((_, i) => i + 1));
  expect(page?.hasMore).toBe(true);
  expect(
    (await t.query(api.sync.changes, { ...a, cursor: page!.nextCursor }))?.operations.map((o) => o.serverCursor),
  ).toEqual([65, 66]);
  expect(await compact({ t, a, b }, 64)).toBe(64);
  const first = (await t.query(api.sync.readSnapshot, b))!;
  expect(first.objects).toHaveLength(32);
  expect(await compact({ t, a, b }, 66)).toBe(66);
  expect(
    await t.query(api.sync.readSnapshot, { ...b, afterId: first.nextId!, floor: first.snapshotCursor }),
  ).toBeNull();
  const next = (await t.query(api.sync.readSnapshot, b))!;
  const rest = (await t.query(api.sync.readSnapshot, { ...b, afterId: next.nextId!, floor: 66 }))!;
  const all = [...next.objects, ...rest.objects];
  expect(all).toHaveLength(64);
  expect(all.find((o) => o.objectId === base.objectId)?.layers.map((layer) => layer.operationId)).toEqual([
    base.operationId,
    left.operationId,
    right.operationId,
  ]);
});

test.each(["revoke", "rotate", "expire"])(
  "%s fences subsequent hints, replay, writes and buffered delivery",
  async (action) => {
    const { t, a, b } = await replicas();
    const listener = (await t.mutation(api.live.open, b))!;
    const watch = () => t.query(api.live.watch, { ...b, listener });
    const op = operation();
    const send = () => t.mutation(api.live.send, { ...a, target: b.deviceId, id: randomUUID(), envelope: envelope() });
    expect(await send()).toBe("delivered");
    expect((await watch())?.tab).toBeTruthy();
    // A revocation holds writes until the remaining device installs a fresh root.
    const rotate = (remaining: (typeof a)[]) =>
      t.mutation(api.vault.rotate, {
        ...a,
        wraps: remaining.map(({ deviceId }) => ({ deviceId, wrap: token() })),
        kit: { kitId: token(), verifier: createHash("sha256").update(token()).digest("hex"), wrap: token() },
      });
    if (action === "expire")
      await t.run(async ({ db }) => {
        const row = (await db
          .query("devices")
          .withIndex("by_account_device", (q) => q.eq("accountId", b.accountId).eq("deviceId", b.deviceId))
          .unique())!;
        await db.patch(row._id, { expiresAt: 0 });
        await db.patch(listener, { expiresAt: 0 });
      });
    else {
      if (action === "revoke") expect(await t.mutation(api.vault.revoke, { ...a, target: b.deviceId })).toBe(true);
      a.generation = (await rotate(action === "revoke" ? [a] : [a, b]))!;
      expect(a.generation).toBe(2);
    }
    expect((await appended(t, { ...a, operations: [op] }))?.accepted).toEqual([op.operationId]);
    expect(await watch()).toBeNull();
    // A rotated device stays a valid target, but its old listener is gone.
    expect(await send()).toBe(action === "rotate" ? "unavailable" : "denied");
    expect(await t.mutation(api.live.open, b)).toBeNull();
    expect(await t.mutation(api.live.take, { ...b, listener })).toBeNull();
    expect(await t.query(api.sync.changes, { ...b, cursor: 0 })).toBeNull();
    expect(await t.query(api.sync.readSnapshot, b)).toBeNull();
    expect(await appended(t, { ...b, operations: [op] })).toBeNull();
    expect(await t.mutation(api.sync.acknowledge, { ...b, cursor: 1 })).toBeNull();
  },
);

test("a different account cannot use a listener or read another account's changes", async () => {
  const { t, a, b } = await replicas();
  const foreign = { ...b, accountId: token(), token: token() };
  await t.run(async ({ db }) => {
    await db.insert("accounts", { accountId: foreign.accountId, generation: 1, usedBytes: 0 });
  });
  const { token: secret, ...identity } = foreign;
  await t.mutation(internal.access.storeGrant, {
    ...identity,
    verifier: createHash("sha256").update(secret).digest("hex"),
    expiresAt: Date.now() + 86400000,
  });
  await t.mutation(api.sync.select, { ...foreign, collections: ["bookmarks"] });
  const listener = (await t.mutation(api.live.open, b))!;
  await appended(t, { ...a, operations: [operation()] });
  expect((await t.query(api.live.watch, { ...b, listener }))?.head).toBe(1);
  expect(await t.query(api.live.watch, { ...foreign, listener })).toBeNull();
  expect(await t.query(api.sync.changes, { ...foreign, cursor: 0 })).toMatchObject({ operations: [], nextCursor: 0 });
  expect(await t.query(api.sync.changes, { ...foreign, accountId: a.accountId, cursor: 0 })).toBeNull();
});

test("replacing the listener discards a full slot and fences a delayed close", async () => {
  const { t, a, b } = await setup();
  const old = (await t.mutation(api.live.open, b))!;
  const send = () => t.mutation(api.live.send, { ...a, target: b.deviceId, id: randomUUID(), envelope: envelope() });
  expect(await send()).toBe("delivered");
  expect(await send()).toBe("unavailable");
  const listener = (await t.mutation(api.live.open, b))!;
  expect(await t.mutation(api.live.close, { ...b, listener: old })).toBeNull();
  expect(await t.mutation(api.live.take, { ...b, listener })).toBeNull();
  expect(await send()).toBe("delivered");
  expect(await t.mutation(api.live.take, { ...b, listener: old })).toBeNull();
  const results = await Promise.all([1, 2].map(() => t.mutation(api.live.take, { ...b, listener })));
  expect(results.filter(Boolean)).toHaveLength(1);
});

test("a sent tab counts as delivered only once its receiver collected it", async () => {
  const { t, a, b } = await setup();
  const listener = (await t.mutation(api.live.open, b))!;
  const send = async () => {
    const id = randomUUID();
    expect(await t.mutation(api.live.send, { ...a, target: b.deviceId, id, envelope: envelope() })).toBe("delivered");
    return { id, settle: (by = a) => t.mutation(api.live.settle, { ...by, target: b.deviceId, id }) };
  };
  const sender = (await t.mutation(api.live.open, a))!;
  const arrived = async () => (await t.query(api.live.watch, { ...a, listener: sender }))?.arrived;
  const first = await send();
  expect(await first.settle(b)).toBe("unavailable");
  expect(await arrived()).toEqual([]);
  expect(await t.mutation(api.live.take, { ...b, listener })).not.toBeNull();
  // The sender's own subscription says so. Asking says the same.
  expect(await arrived()).toEqual([first.id]);
  expect(await first.settle()).toBe("delivered");
  // The next one collected does not hide it: one update may stand for both.
  const next = await send();
  await t.mutation(api.live.take, { ...b, listener });
  expect(await arrived()).toEqual([first.id, next.id]);
  expect(await first.settle()).toBe("delivered");
  // One that a new connection replaced can no longer be collected.
  const second = await send();
  const reopened = (await t.mutation(api.live.open, b))!;
  expect(await second.settle()).toBe("unavailable");
  // Neither can one that nobody collected in time. Its receiver is gone, so the next one is refused at once.
  const third = await send();
  expect(await third.settle()).toBe("unavailable");
  expect(await t.mutation(api.live.take, { ...b, listener: reopened })).toBeNull();
  expect(await t.query(api.live.watch, { ...b, listener: reopened })).toBeNull();
  const late = { ...a, target: b.deviceId, id: randomUUID(), envelope: envelope() };
  expect(await t.mutation(api.live.send, late)).toBe("unavailable");
  expect(await arrived()).toEqual([first.id, next.id]);
});

test("renewing the listener cannot extend frame expiry or revive a dead connection", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { t, a, b } = await setup();
  const listener = (await t.mutation(api.live.open, b))!;
  const frame = envelope();
  expect(await t.mutation(api.live.send, { ...a, target: b.deviceId, id: randomUUID(), envelope: frame })).toBe(
    "delivered",
  );
  const devices = await t.run(({ db }) => db.query("devices").collect());
  const expiry = devices.find((row) => row.deviceId === b.deviceId)!.frame!.expiresAt;
  vi.setSystemTime(expiry - 10000);
  expect(await t.mutation(api.live.renew, { ...b, listener, cursor: 0 })).toEqual({ head: 0, floor: 0 });
  vi.setSystemTime(expiry);
  expect(await t.mutation(api.live.take, { ...b, listener })).toBeNull();
  await t.mutation(internal.accounts.sweep, {});
  expect(JSON.stringify(await stored(t))).not.toContain(frame.ciphertext);
  vi.setSystemTime(expiry + 31 * 60_000);
  expect(await t.mutation(api.live.renew, { ...b, listener, cursor: 0 })).toBeNull();
  expect(await t.mutation(api.live.send, { ...a, target: b.deviceId, id: randomUUID(), envelope: frame })).toBe(
    "unavailable",
  );
  await t.mutation(internal.accounts.sweep, {});
  expect(await t.run(({ db }) => db.get(listener))).toBeNull();
});

test("an over-quota operation can retry before a smaller batch suffix", async () => {
  const { t, a } = await replicas();
  const small = operation(2);
  const large = { ...operation(), payload: envelope(1024) };
  vi.stubEnv("XENON_ACCOUNT_BYTES", String(JSON.stringify(small.payload).length + 256));
  const args = { ...a, operations: [large, small] };
  const refused = await appended(t, args);
  expect(refused?.serverCursor).toBe(0);
  vi.stubEnv("XENON_ACCOUNT_BYTES", undefined);
  expect((await appended(t, args))?.accepted).toEqual([large.operationId, small.operationId]);
});

test("a concurrent ruleset change must rebase on the committed revision", async () => {
  const { t, a, b } = await setup();
  for (const d of [a, b]) await t.mutation(api.sync.select, { ...d, collections: ["rules"] });
  const first = operation(1, "ruleset", "set");
  expect((await appended(t, { ...a, operations: [first] }))?.accepted).toEqual([]);
  const create = { ...first, revision: 1 };
  expect((await appended(t, { ...a, operations: [create] }))?.accepted).toEqual([create.operationId]);
  const stale = { ...operation(1, "ruleset", "set", first.objectId), revision: 1 };
  expect((await appended(t, { ...b, operations: [stale] }))?.rejected).toMatchObject([{ reason: "revision_conflict" }]);
  const update = { ...stale, revision: 2, payload: envelope() };
  expect((await appended(t, { ...b, operations: [update] }))?.accepted).toEqual([update.operationId]);
});

test.each([
  ["ACCOUNT_BYTES", "tabs", "tab", "close"],
  ["GLOBAL_BYTES", "bookmarks", "bookmark", "delete"],
] as const)("cleanup can reclaim a compacted object at the %s ceiling", async (key, collection, type, verb) => {
  const { t, a, b } = await setup();
  await t.mutation(api.sync.select, { ...a, collections: [collection] });
  const create = { ...operation(1, type), payload: envelope(1024) };
  const cleanup = operation(2, type, verb, create.objectId);
  // Exactly the object and its cleanup reservation: no slack is left to lease.
  const ceiling = JSON.stringify(create.payload).length + 256;
  vi.stubEnv("XENON_" + key, String(ceiling));
  expect((await appended(t, { ...a, operations: [create] }))?.accepted).toEqual([create.operationId]);
  expect(await compact({ t, a, b }, 1)).toBe(1);
  const current = (await t.query(api.sync.usage, a))!;
  expect(current.remaining).toBe(0);
  const retry = { ...a, operations: [cleanup] };
  expect((await appended(t, retry))?.accepted).toEqual([cleanup.operationId]);
  expect((await appended(t, retry))?.duplicate).toEqual([cleanup.operationId]);
  const size = JSON.stringify(cleanup.payload).length;
  expect((await t.query(api.sync.usage, a))?.used).toBe(current.used + size);
  expect(current.used + size).toBeLessThanOrEqual(ceiling);
  expect(await compact({ t, a, b }, 2)).toBe(2);
  expect((await t.query(api.sync.readSnapshot, a))?.objects[0].deleted).toBe(true);
  expect(await t.query(api.sync.usage, a)).toMatchObject({ used: size, remaining: ceiling - size });
  const next = operation(3, type);
  expect((await appended(t, { ...a, operations: [next] }))?.accepted).toEqual([next.operationId]);
});

test("replay survives deselection while new writes remain disabled", async () => {
  const { t, a, b } = await replicas();
  const first = operation();
  const write = { ...a, operations: [first] };
  expect((await appended(t, write))?.accepted).toEqual([first.operationId]);
  await t.mutation(api.sync.select, { ...a, collections: ["tabs"] });
  expect((await appended(t, write))?.duplicate).toEqual([first.operationId]);
  expect(await compact({ t, a, b }, 1)).toBe(1);
  const next = operation(2);
  expect(await appended(t, { ...a, operations: [first, next] })).toMatchObject({
    duplicate: [first.operationId],
    rejected: [{ operationId: next.operationId, reason: "unsupported_collection" }],
    serverCursor: 1,
  });
});

test("a higher accepted sequence never acknowledges an ownership refusal", async () => {
  const { t, a, b } = await replicas();
  const refused = operation(1, "bookmark", "update");
  const accepted = operation(2);
  const args = { ...a, operations: [refused, accepted] };
  const result = await appended(t, args);
  expect(result?.rejected).toEqual([{ operationId: refused.operationId, reason: "invalid_owner" }]);
  expect(result?.accepted).toEqual([accepted.operationId]);
  expect(await compact({ t, a, b }, 1)).toBe(1);
  const replay = await appended(t, args);
  expect(replay?.duplicate).toEqual([accepted.operationId]);
  expect(replay?.rejected).toEqual([{ operationId: refused.operationId, reason: "sequence_retired" }]);
});

test("snapshot recovery keeps the only encrypted URL update after eight unrelated edits", async () => {
  const { t, a, b } = await replicas();
  const create = operation();
  const edits = Array.from({ length: 9 }, (_, i) => operation(i + 2, "bookmark", "update", create.objectId));
  const ops = [create, ...edits];
  expect((await appended(t, { ...a, operations: ops }))?.accepted).toHaveLength(ops.length);
  for (const cursor of [8, 10]) expect(await compact({ t, a, b }, cursor)).toBe(cursor);
  const snapshot = await t.query(api.sync.readSnapshot, b);
  expect(snapshot?.objects[0].layers.map((row) => row.payload)).toEqual(ops.map((op) => op.payload));
});

test("long opaque histories page without gaps and release their charge on replacement", async () => {
  vi.useFakeTimers();
  const { t, a, b } = await replicas();
  const first = operation();
  const ops = [first, ...Array.from({ length: 89 }, (_, i) => operation(i + 2, "bookmark", "update", first.objectId))];
  for (const batch of [ops.slice(0, 64), ops.slice(64)])
    expect((await appended(t, { ...a, operations: batch }))?.accepted).toHaveLength(batch.length);
  for (const cursor of [64, 90]) expect(await compact({ t, a, b }, cursor)).toBe(cursor);
  const page = (await t.query(api.sync.readSnapshot, b))!;
  const object = page.objects[0];
  expect(object.hasEarlier).toBe(true);
  const lookup = { ...b, objectId: first.objectId, floor: 90 };
  const before = (await t.query(api.sync.earlier, lookup))!;
  expect(before.layers).toHaveLength(64);
  const rest = (await t.query(api.sync.earlier, { ...lookup, after: before.next! }))!;
  expect(rest.next).toBeNull();
  const all = [...object.layers, ...before.layers, ...rest.layers].sort(
    (l, r) => l.lamportTimestamp - r.lamportTimestamp,
  );
  expect(all.map((op) => op.operationId)).toEqual(ops.map((op) => op.operationId));
  const replacement = operation(91, "bookmark", "restore", first.objectId);
  await appended(t, { ...a, operations: [replacement] });
  expect(await compact({ t, a, b }, 91)).toBe(91);
  expect(await t.query(api.sync.earlier, lookup)).toBeNull();
  expect((await t.query(api.sync.earlier, { ...lookup, floor: 91 }))?.layers).toEqual([]);
  await t.mutation(internal.sync.sweep, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect((await t.query(api.sync.usage, b))?.used).toBe(JSON.stringify(replacement.payload).length);
});

test.each(["delete first", "edit first"])(
  "a winning bookmark edit keeps the full base across compaction pages: %s",
  async (order) => {
    const { t, a, b } = await replicas();
    const base = operation();
    const filler = Array.from({ length: 6 }, (_, i) => operation(i + 2));
    const remove = { ...operation(8, "bookmark", "delete", base.objectId), lamportTimestamp: 100 };
    const edit = { ...operation(1, "bookmark", "update", base.objectId), lamportTimestamp: 100 };
    const writes = [
      { ...a, operations: [remove] },
      { ...b, operations: [edit] },
    ];
    if (order === "edit first") writes.reverse();
    await appended(t, { ...a, operations: [base, ...filler] });
    for (const request of writes) expect((await appended(t, request))?.accepted).toHaveLength(1);
    for (const cursor of [8, 9]) expect(await compact({ t, a, b }, cursor)).toBe(cursor);
    const first = (await t.query(api.sync.readSnapshot, b))!;
    const item = first.objects.find((row) => row.objectId === base.objectId)!;
    expect(item.deleted).toBe(false);
    expect(item.layers.map((op) => op.payload)).toEqual([base.payload, remove.payload, edit.payload]);
  },
);

test("a decisive bookmark delete fences higher ordered spilled moves before sweeping", async () => {
  const { t, a, b } = await replicas();
  const create = operation();
  const moves = Array.from({ length: 19 }, (_, i) => ({
    ...operation(i + 2, "bookmark", "move", create.objectId),
    lamportTimestamp: 100 + i,
  }));
  const ops = [create, ...moves];
  for (const batch of [ops.slice(0, 16), ops.slice(16)]) await appended(t, { ...a, operations: batch });
  for (const cursor of [8, 16, 20]) await compact({ t, a, b }, cursor);
  const lookup = { ...b, objectId: create.objectId };
  expect((await t.query(api.sync.earlier, { ...lookup, floor: 20 }))?.layers).toHaveLength(2);
  const remove = { ...operation(1, "bookmark", "delete", create.objectId), lamportTimestamp: 2 };
  await appended(t, { ...b, operations: [remove] });
  expect(await compact({ t, a, b }, 21)).toBe(21);
  expect((await t.query(api.sync.earlier, { ...lookup, floor: 21 }))?.layers).toEqual([]);
  const size = JSON.stringify(remove.payload).length;
  expect((await t.query(api.sync.usage, a))?.used).toBe(3 * size);
  await t.mutation(internal.sync.sweep, {});
  expect((await t.query(api.sync.usage, a))?.used).toBe(size);
});

test("a partial update cannot revive a retired base without an explicit restore", async () => {
  const { t, a, b } = await replicas();
  const create = operation();
  const remove = operation(2, "bookmark", "delete", create.objectId);
  await appended(t, { ...a, operations: [create, remove] });
  expect(await compact({ t, a, b }, 2)).toBe(2);
  const late = operation(3, "bookmark", "update", create.objectId);
  expect((await appended(t, { ...a, operations: [late] }))?.rejected).toEqual([
    { operationId: late.operationId, reason: "restore_required" },
  ]);
  const restore = operation(4, "bookmark", "restore", create.objectId);
  const edit = operation(5, "bookmark", "update", create.objectId);
  expect((await appended(t, { ...a, operations: [restore, edit] }))?.accepted).toEqual([
    restore.operationId,
    edit.operationId,
  ]);
});

test.each(["ACCOUNT_RECEIPTS", "GLOBAL_RECEIPTS"])("replacement cannot recycle the %s budget", async (key) => {
  const { t, a, b } = await setup();
  vi.stubEnv("XENON_" + key, "3");
  await t.mutation(api.sync.select, { ...a, collections: ["settings"] });
  const first = operation(1, "settings", "set");
  const second = operation(2, "settings", "set", first.objectId);
  const third = operation(3, "settings", "set", first.objectId);
  const remove = operation(4, "settings", "delete", first.objectId);
  const append = (...operations: ReturnType<typeof operation>[]) => appended(t, { ...a, operations });
  expect((await append(first, second))?.accepted).toHaveLength(2);
  expect(await compact({ t, a, b }, 2)).toBe(2);
  expect((await append(third))?.rejected).toEqual([
    { operationId: third.operationId, reason: "storage_quota_exceeded" },
  ]);
  expect((await append(first))?.duplicate).toEqual([first.operationId]);
  expect((await append(remove))?.accepted).toEqual([remove.operationId]);
  expect(await t.query(api.sync.usage, a)).toMatchObject({ receiptSlots: 3, remainingReceipts: 0 });
});

test("snapshot continuation never exposes a deselected object ID", async () => {
  const { t, a, b } = await replicas();
  const operations = Array.from({ length: 33 }, (_, i) => operation(i + 1));
  await appended(t, { ...a, operations });
  await compact({ t, a, b }, 33);
  await t.mutation(api.sync.select, { ...b, collections: [] });
  const first = (await t.query(api.sync.readSnapshot, b))!;
  expect(first.objects).toEqual([]);
  expect(first.nextId).toBeTruthy();
  expect(operations.map((op) => op.objectId)).not.toContain(first.nextId);
  expect(await t.query(api.sync.readSnapshot, { ...b, afterId: first.nextId!, floor: 33 })).toMatchObject({
    objects: [],
    nextId: null,
  });
});

test("a change wakes only the other browsers that take part in it, tabs wake none, and a renewal tells the rest", async () => {
  const { t, a, b } = await setup();
  const c = await device(t, a.accountId);
  await t.mutation(api.sync.select, { ...a, collections: ["bookmarks", "tabs"] });
  await t.mutation(api.sync.select, { ...b, collections: ["bookmarks", "tabs"] });
  await t.mutation(api.sync.select, { ...c, collections: ["bookmarks"] });
  const devices = [a, b, c];
  const listeners = await Promise.all(devices.map(async (d) => (await t.mutation(api.live.open, d))!));
  // Convex runs a subscription again, and bills it, when a row it read changed. It reads only these.
  const rows = () => t.run(({ db }) => Promise.all(listeners.map((id) => db.get(id))));
  const before = await rows();
  await appended(t, { ...a, operations: [operation(1, "tab")], cursor: 0 });
  expect(await rows()).toEqual(before);
  await appended(t, { ...a, operations: [operation(2), operation(3, "tab")], cursor: 1 });
  await t.mutation(api.sync.acknowledge, { ...b, cursor: 3 });
  const told = [before[0], { ...before[1], head: 3 }, { ...before[2], head: 3 }];
  expect(await rows()).toEqual(told);
  await t.mutation(api.sync.select, { ...c, collections: ["settings"] });
  await appended(t, { ...a, operations: [operation(4)], cursor: 3 });
  // Without a renewal one that takes no part would never pass the change, and hold up compaction for everyone.
  expect(await t.mutation(api.live.renew, { ...c, listener: listeners[2], cursor: 3 })).toEqual({ head: 4, floor: 0 });
  expect(await compacted(t, a)).toBe(3);
  expect(await t.mutation(api.live.renew, { ...b, listener: listeners[1], cursor: 3 })).toEqual({ head: 4, floor: 3 });
  // Collecting a sent tab wakes its sender, and not the browser that collected it.
  await t.mutation(api.live.send, { ...a, target: b.deviceId, id: randomUUID(), envelope: envelope() });
  const [, waiting] = await rows();
  await t.mutation(api.live.take, { ...b, listener: listeners[1] });
  expect((await rows())[1]).toEqual(waiting);
});

test("an upload or an acknowledgement keeps a connected browser's lease, and never revives an ended one", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { t, a } = await replicas();
  const listener = (await t.mutation(api.live.open, a))!;
  const renew = () => t.mutation(api.live.renew, { ...a, listener, cursor: 0 });
  const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
  later(30);
  await appended(t, { ...a, operations: [operation()], cursor: 0 });
  later(30);
  expect(await t.mutation(api.sync.acknowledge, { ...a, cursor: 1 })).toBe(1);
  later(30);
  expect(await renew()).toMatchObject({ head: 1 });
  later(32);
  expect(await t.mutation(api.sync.acknowledge, { ...a, cursor: 1 })).toBe(1);
  expect(await renew()).toBeNull();
});

test("looking at the portal keeps the browsers that answer and ends the ones that vanished", async () => {
  vi.useFakeTimers();
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
  const t = backend();
  const { accountId, token: session } = await signup(t);
  const [a, b] = [await device(t, accountId), await device(t, accountId)];
  const portal = await as(t, session);
  const online = async () =>
    (await portal.query(api.accounts.inventory, { accountId }))!.activity.map((row) => row.online);
  const listener = (await t.mutation(api.live.open, a))!;
  await t.mutation(api.live.open, b);
  vi.advanceTimersByTime(60_000);
  expect(await online()).toEqual([true, true]);
  // Only the account's own session may ask.
  await t.mutation(api.live.look, { accountId });
  const asked = async () => (await t.query(api.live.watch, { ...a, listener }))?.asked;
  expect(await asked()).toBe(0);
  await portal.mutation(api.live.look, { accountId });
  const first = await asked();
  expect(first).toBeGreaterThan(0);
  await t.mutation(api.live.renew, { ...a, listener, cursor: 0 });
  // A second page opened meanwhile asks nobody again.
  await portal.mutation(api.live.look, { accountId });
  expect(await asked()).toBe(first);
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(await online()).toEqual([true, false]);
  // Neither the end of its grant nearby nor a connection from before there were leases hides one that vanished.
  const seen = async () => (await portal.query(api.accounts.inventory, { accountId }))!.activity[1].seenAt;
  const before = await seen();
  for (const fields of [{ expiresAt: Date.now() + 5 * 60_000 }, { liveUntil: undefined }]) {
    vi.advanceTimersByTime(60_000);
    await t.mutation(api.live.open, b);
    await t.run(async ({ db }) => {
      const row = (await db.query("devices").collect()).find((row) => row.deviceId === b.deviceId)!;
      await db.patch(row._id, fields);
    });
    if ("expiresAt" in fields) await t.mutation(api.live.open, b);
    vi.advanceTimersByTime(60_000);
    await portal.mutation(api.live.look, { accountId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await online()).toEqual([false, false]);
    expect(await seen()).toBeGreaterThanOrEqual(before!);
  }
});
