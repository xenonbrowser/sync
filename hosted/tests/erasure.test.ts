import { createECDH, randomBytes, randomUUID } from "node:crypto";
import type { FunctionReturnType } from "convex/server";
import { beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { graceMs, stageMs } from "../convex/points";
import schema from "../convex/schema";
import {
  appended,
  backend,
  compacted,
  blobCount,
  device,
  download,
  expectBalanced,
  failStorage,
  hexOf,
  ok,
  post,
  rp,
  secret,
  signup,
  upload,
  v7,
  type Backend,
  type Proof,
} from "./backend";

beforeEach(() => {
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
  vi.useFakeTimers();
});

type Owner = Awaited<ReturnType<typeof signup>>;
const expire = () => vi.setSystemTime(Date.now() + stageMs + graceMs + 1000);
const sweep = (t: Backend) => t.mutation(internal.points.sweep, {});
const tables = Object.keys(schema.tables) as Array<keyof typeof schema.tables>;

// The first installed client claims the vault with its kit.
async function claim(t: Backend, { accountId, token: session }: Owner): Promise<Proof> {
  const key = createECDH("prime256v1");
  key.generateKeys();
  const token = secret();
  const kit = { kitId: secret(), verifier: hexOf(secret()), wrap: "sealed" };
  const device = { publicKey: key.getPublicKey().toString("base64url"), verifier: hexOf(token) };
  const claimed = await ok(post(t, "vault/initialize", { accountId, device, kit }, session));
  return { accountId, deviceId: claimed.deviceId, generation: claimed.generation, token };
}

async function remove({ accountId, token }: Owner, t: Backend) {
  const { confirmation } = await ok(post(t, "delete/begin", { accountId }, token));
  return post(t, "delete/finish", { accountId, confirmation }, token);
}

const signIn = async (t: Backend, { accountId, respond }: Owner) =>
  post(t, "finish", respond((await ok(post(t, "begin", { purpose: "login" }))).challenge, accountId));

const bookmark = (deviceSequence: number, bytes = 48) => ({
  operationId: randomUUID(),
  objectId: v7(),
  objectType: "bookmark",
  operationType: "create",
  deviceSequence,
  lamportTimestamp: deviceSequence,
  encryptionVersion: 1,
  payload: {
    v: 2,
    keyVersion: 1,
    alg: "xchacha20poly1305",
    nonce: randomBytes(24).toString("base64url"),
    ciphertext: randomBytes(bytes).toString("base64url"),
  },
});

async function append(t: Backend, proof: Proof, count: number) {
  await t.mutation(api.sync.select, { ...proof, collections: ["bookmarks"] });
  const operations = Array.from({ length: count }, (_, i) => bookmark(i + 1));
  expect((await appended(t, { ...proof, operations }))?.accepted).toHaveLength(count);
  return operations;
}

test("an export holds only the requester's records and encrypted files", async () => {
  const t = backend();
  const [owner, other] = [await signup(t), await signup(t)];
  const [a, foreign] = [await device(t, owner.accountId), await device(t, other.accountId)];
  const early = await append(t, a, 3);
  await t.mutation(api.sync.acknowledge, { ...a, cursor: 3 });
  expect(await compacted(t, a)).toBe(3);
  await appended(t, { ...a, operations: [bookmark(4)] });
  await append(t, foreign, 2);
  const [mine, theirs] = [v7(), v7()];
  await upload(t, a, randomBytes(40), mine);
  await upload(t, foreign, randomBytes(40), theirs);
  async function exported(proof: Proof, table: "operations" | "snapshots" | "earlierLayers") {
    const rows = [];
    for (let cursor: string | null = null, done = false; !done;) {
      const page: FunctionReturnType<typeof api.archive.read> = await t.query(api.archive.read, {
        ...proof,
        table,
        cursor,
      });
      if (!page) return null;
      rows.push(...page.rows);
      ({ cursor, done } = page);
    }
    return rows.map((row) => ("entry" in row ? row.entry : row).objectId);
  }
  expect(await exported(a, "snapshots")).toEqual(expect.arrayContaining(early.map((op) => op.objectId)));
  expect(await exported(a, "snapshots")).toHaveLength(3);
  expect(await exported(a, "operations")).toHaveLength(1);
  expect(await exported(a, "earlierLayers")).toEqual([]);
  expect((await t.query(api.points.list, a))?.points.map((p) => p.id)).toEqual([mine]);
  expect(await download(t, a, theirs)).toBe("missing");
  expect(await exported({ ...foreign, accountId: a.accountId }, "operations")).toBeNull();
});

test("deleting an account ends its sessions, devices and sign-in at once and purges its keys", async () => {
  const t = backend();
  const owner = await signup(t);
  const second = (await ok(signIn(t, owner))) as Owner;
  const first = await claim(t, owner);
  expect(await upload(t, first, randomBytes(40))).toBe("published");
  const { accountId, token } = owner;
  const { confirmation } = await ok(post(t, "delete/begin", { accountId }, token));
  // A confirmation is bound to its purpose.
  expect((await post(t, "reset/finish", { accountId, confirmation }, token)).status).toBe(401);
  expect(await ok(post(t, "delete/finish", { accountId, confirmation }, token))).toEqual({});
  // Before any erasure pass runs.
  for (const session of [token, second.token])
    expect((await post(t, "inventory", { accountId }, session)).status).toBe(401);
  expect((await signIn(t, owner)).status).toBe(401);
  expect(await t.query(api.points.list, first)).toBeNull();
  expect(await t.query(api.vault.state, first)).toBeNull();
  const left = await t.run(async ({ db }) => ({
    account: await db.query("accounts").unique(),
    rows: await Promise.all((["sessionProofs", "devices"] as const).map((table) => db.query(table).collect())),
  }));
  expect(left.rows.flat()).toEqual([]);
  expect(left.account).toMatchObject({ deleting: true, erasing: true });
  expect(left.account?.kit).toBeUndefined();
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(
    await t.run(async ({ db }) => ({
      accounts: await db.query("accounts").collect(),
      files: await db.query("files").collect(),
      capacity: await db.query("capacity").unique(),
      fences: await db.query("fences").collect(),
    })),
  ).toMatchObject({ accounts: [], files: [], capacity: { accounts: 0 }, fences: [{ kind: "account", id: accountId }] });
});

test("erasure removes records, files and orphaned bytes through failures and repeated passes", async () => {
  vi.stubEnv("XENON_CHUNK_BYTES", "64");
  const t = backend();
  const [owner, other] = [await signup(t), await signup(t)];
  const [a, foreign] = [await device(t, owner.accountId), await device(t, other.accountId)];
  await append(t, a, 5);
  const { payload: envelope } = bookmark(1);
  for (const [from, target] of [
    [a, await device(t, owner.accountId)],
    [foreign, await device(t, other.accountId)],
  ])
    await t.mutation(api.live.send, { ...from, target: target.deviceId, id: v7(), envelope });
  for (let i = 0; i < 5; i++) expect(await upload(t, a, randomBytes(100))).toBe("published");
  const heal = failStorage("store");
  expect(await upload(t, a, randomBytes(100))).toBe("interrupted");
  heal();
  const kept = v7();
  expect(await upload(t, foreign, randomBytes(100), kept)).toBe("published");
  const stored = await blobCount(t);
  expect(await ok(remove(owner, t))).toEqual({});
  const outage = failStorage("remove");
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expire();
  await sweep(t);
  expect(await blobCount(t)).toBe(stored);
  expect(await t.run(({ db }) => db.query("cleanup").first())).toMatchObject({ attempts: 2 });
  // Once by the erasure itself, once by the regular sweep. A pass repeated after completion changes nothing.
  await t.mutation(internal.vault.erase, { accountId: owner.accountId, generation: 2 });
  outage();
  await sweep(t);
  expect(await blobCount(t)).toBe(2);
  expect(await download(t, foreign, kept)).toBeInstanceOf(Buffer);
  const left = await t.run(async ({ db }) => ({
    capacity: await db.query("capacity").unique(),
    rows: await Promise.all(
      (["operations", "receipts", "objects", "files", "chunks", "cleanup", "links"] as const).map((table) =>
        db
          .query(table)
          .filter((q) => q.neq(q.field("accountId"), other.accountId))
          .collect(),
      ),
    ),
  }));
  expect(left.rows.flat()).toEqual([]);
  expect(left.capacity).toMatchObject({ leasedReceipts: 0 });
  await expectBalanced(t);
});

test("erasure stays within one transaction's read limit when a raised quota holds many full snapshots", async () => {
  vi.stubEnv("XENON_ACCOUNT_BYTES", String(64 * 1024 * 1024));
  vi.stubEnv("XENON_DEVICE_BURST", "1000");
  const t = backend();
  const owner = await signup(t);
  const a = await device(t, owner.accountId);
  await t.mutation(api.sync.select, { ...a, collections: ["bookmarks"] });
  // A create and 18 updates per object at the largest accepted ciphertext
  // (24 KiB) leave 18 layers inline: about 450 KiB a snapshot, 21 MiB in all.
  const operations = Array.from({ length: 48 }, v7).flatMap((objectId, object) =>
    Array.from({ length: 19 }, (_, i) => ({
      ...bookmark(object * 19 + i + 1, 18 * 1024),
      objectId,
      operationType: i ? "update" : "create",
    })),
  );
  for (let i = 0; i < operations.length; i += 16) {
    const batch = operations.slice(i, i + 16);
    expect((await appended(t, { ...a, operations: batch }))?.accepted).toHaveLength(batch.length);
  }
  await t.mutation(api.sync.acknowledge, { ...a, cursor: operations.length });
  while ((await compacted(t, a)) !== operations.length);
  expect(
    await t.run(async ({ db }) => ({
      objects: (await db.query("objects").collect()).length,
      layers: (await db.query("snapshots").first())?.layers.length,
    })),
  ).toEqual({ objects: 48, layers: 18 });
  expect(await ok(remove(owner, t))).toEqual({});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(
    await t.run(async ({ db }) => ({
      account: await db.query("accounts").first(),
      snapshot: await db.query("snapshots").first(),
    })),
  ).toEqual({ account: null, snapshot: null });
});

type Copy = { rows: Record<string, Array<Record<string, unknown>>>; blobs: Array<[string, ArrayBuffer]> };

// A synthetic operator backup: every table and stored file, as an export holds them.
const snapshot = (t: Backend) =>
  t.run(async ({ db, storage }): Promise<Copy> => {
    const rows: Copy["rows"] = {};
    for (const table of tables) rows[table] = await db.query(table).collect();
    const blobs: Copy["blobs"] = [];
    for (const { _id } of await db.system.query("_storage").collect())
      blobs.push([_id, await (await storage.get(_id))!.arrayBuffer()]);
    return { rows, blobs };
  });

// Import into a fresh, isolated deployment. Document IDs change, so
// references are rewritten as each referenced row lands.
async function restore(copy: Copy) {
  const t = backend();
  await t.run(async ({ db, storage }) => {
    const ids = new Map<unknown, string>();
    const remap = (value: unknown): unknown =>
      ids.has(value)
        ? ids.get(value)
        : Array.isArray(value)
          ? value.map(remap)
          : value && typeof value === "object" && !(value instanceof ArrayBuffer)
            ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, remap(v)]))
            : value;
    for (const [id, bytes] of copy.blobs) ids.set(id, await storage.store(new Blob([bytes])));
    const later = ["listeners", "pairings", "chunks", "cleanup"];
    for (const table of [...tables.filter((name) => !later.includes(name)), ...later] as typeof tables)
      for (const { _id, _creationTime: _, ...row } of copy.rows[table])
        ids.set(_id, await db.insert(table, remap(row) as never));
  });
  return t;
}

test("a restored backup cannot bring back an erased account, a removed device or a retired kit", async () => {
  const live = backend();
  const [gone, kept] = [await signup(live), await signup(live)];
  const lost = await claim(live, gone);
  const [y1, y2] = [await claim(live, kept), await device(live, kept.accountId)];
  const point = randomBytes(40);
  const [ours, theirs] = [v7(), v7()];
  for (const [proof, id] of [
    [lost, theirs],
    [y1, ours],
  ] as const)
    expect(await upload(live, proof, point, id)).toBe("published");
  const copy = await snapshot(live);
  const since = Date.now();
  vi.advanceTimersByTime(1000);
  expect(await ok(remove(gone, live))).toEqual({});
  expect(await live.mutation(api.vault.revoke, { ...y1, target: y2.deviceId })).toBe(true);
  const kit = { kitId: secret(), verifier: hexOf(secret()), wrap: "sealed" };
  expect(await live.mutation(api.vault.replaceKit, { ...y1, kit })).toBe(true);
  const { cursor: _, done, ...record } = await live.query(internal.recovery.ledger, { since, cursor: null });
  expect(done).toBe(true);

  const restored = await restore(copy);
  // Unreconciled, the copy would serve all three again.
  expect(await restored.query(api.points.list, lost)).not.toBeNull();
  expect(await restored.query(api.points.list, y2)).not.toBeNull();
  expect((await restored.query(api.vault.state, y1))?.kit).not.toBeNull();
  while (!(await restored.mutation(internal.recovery.reconcile, record)));
  await restored.finishAllScheduledFunctions(vi.runAllTimers);
  expect((await signIn(restored, gone)).status).toBe(401);
  expect(await restored.query(api.points.list, lost)).toBeNull();
  expect(await restored.query(api.points.list, y2)).toBeNull();
  expect((await restored.query(api.vault.state, y1))?.kit).toBeNull();
  // Sessions issued before the backup are gone; the survivor's data is not.
  expect((await post(restored, "inventory", { accountId: kept.accountId }, kept.token)).status).toBe(401);
  expect(await download(restored, y1, ours)).toEqual(point);
  expire();
  await sweep(restored);
  expect(await blobCount(restored)).toBe(1);
  expect(await restored.run(({ db }) => db.query("accounts").collect())).toMatchObject([{ accountId: kept.accountId }]);
});

test("reconcile converges past 256 accounts and revokes active sessions", async () => {
  const t = backend();
  const active = await signup(t);
  await t.run(async ({ db }) => {
    for (let i = 0; i < 259; i++) {
      await db.insert("accounts", { accountId: secret(), generation: 1, usedBytes: 0 });
    }
  });
  const empty = { erasedAccounts: [], revokedDevices: [], retiredKits: [], resetAccounts: [] };
  let passes = 0;
  let done = false;
  while (!done && passes < 5) {
    done = await t.mutation(internal.recovery.reconcile, empty);
    passes++;
  }
  expect(done).toBe(true);
  expect(passes).toBeLessThanOrEqual(2);
  expect((await post(t, "inventory", { accountId: active.accountId }, active.token)).status).toBe(401);
});
