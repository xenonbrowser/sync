import { randomBytes, randomUUID } from "node:crypto";
import { beforeEach, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import {
  appended,
  backend,
  device,
  expectBalanced,
  hexOf,
  rp,
  signup,
  stored,
  upload,
  v7,
  type Backend,
} from "./backend";

beforeEach(() => {
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
  vi.useFakeTimers();
});

const write = (deviceSequence: number, objectType = "bookmark", objectId = v7(), bytes = 48) => ({
  operationId: randomUUID(),
  objectId,
  objectType,
  operationType: objectType === "settings" ? "set" : "create",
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

async function member(t: Backend, collections: Array<"bookmarks" | "settings"> = ["bookmarks"]) {
  const proof = await device(t, (await signup(t)).accountId);
  expect(await t.mutation(api.sync.select, { ...proof, collections })).toBe(true);
  return proof;
}

const capacity = (t: Backend) => t.run(({ db }) => db.query("capacity").unique());

test("writes inside an account's lease touch no shared capacity or metrics row", async () => {
  const t = backend();
  const a = await member(t);
  // The first write leases a slab. Everything after it fits that slab.
  expect((await appended(t, { ...a, operations: [write(1)] }))?.accepted).toHaveLength(1);
  await t.run(async ({ db }) => db.delete((await db.query("capacity").unique())!._id));
  for (let sequence = 2; sequence <= 65; sequence++)
    await expect(appended(t, { ...a, operations: [write(sequence)] })).resolves.toMatchObject({ rejected: [] });
  expect(await t.mutation(api.sync.acknowledge, { ...a, cursor: 65 })).toBe(65);
  await expect(t.mutation(api.sync.compact, a)).resolves.toBe(64);
  await expect(upload(t, a, randomBytes(1000))).resolves.toBe("published");
  const rows = await t.run(({ db }) => db.query("metrics").collect());
  const accepted = rows.filter((row) => row.name === "operations.accepted.bookmarks");
  expect(accepted.reduce((sum, row) => sum + row.value, 0)).toBe(65);
  expect(accepted.length).toBeGreaterThan(1);
});

test("each account's device calls share one token bucket, and a refusal writes nothing", async () => {
  vi.stubEnv("XENON_DEVICE_BURST", "3");
  vi.stubEnv("XENON_DEVICE_REFILL_PER_SECOND", "1");
  const t = backend();
  const a = await member(t);
  const other = await device(t, a.accountId);
  const foreign = await member(t);
  const bytes = randomBytes(100);
  const point = {
    id: v7(),
    kind: "manual" as const,
    bookmarkCount: 1,
    encryptionVersion: 1,
    size: 100,
    sha256: hexOf(bytes),
  };
  expect(await t.mutation(api.points.begin, { ...a, ...point })).toMatchObject({ missing: [0] });
  for (const sequence of [1, 2]) expect(await appended(t, { ...a, operations: [write(sequence)] })).toBeTruthy();
  const refused = { error: "rate_limited", retryAfterMs: 1000 };
  const before = await stored(t);
  const chunk = { ...a, id: point.id, index: 0, bytes: Uint8Array.from(bytes).buffer };
  expect(await t.mutation(api.sync.append, { ...other, operations: [write(1)] })).toEqual(refused);
  expect(await t.mutation(api.sync.compact, other)).toEqual(refused);
  expect(await t.mutation(api.points.begin, { ...other, ...point, id: v7() })).toEqual(refused);
  expect(await t.action(api.points.chunk, chunk)).toEqual(refused);
  expect(await t.action(api.points.publish, { ...a, id: point.id })).toEqual(refused);
  expect(await stored(t)).toEqual(before);
  // Another account has its own bucket.
  expect((await appended(t, { ...foreign, operations: [write(1)] }))?.accepted).toHaveLength(1);
  // A function's clock runs a millisecond ahead of the last commit here.
  vi.advanceTimersByTime(refused.retryAfterMs + 1);
  expect(await t.action(api.points.chunk, chunk)).toBe("stored");
});

test.each([
  ["GLOBAL_BYTES", String(JSON.stringify(write(1).payload).length + 256)],
  ["GLOBAL_RECEIPTS", "2"],
])("two accounts compete for the last %s", async (key, last) => {
  vi.stubEnv("XENON_" + key, last);
  const t = backend();
  const proofs = [await member(t), await member(t)];
  const results = await Promise.all(proofs.map((proof) => appended(t, { ...proof, operations: [write(1)] })));
  expect(results.flatMap((row) => row!.accepted)).toHaveLength(1);
  expect(results.flatMap((row) => row!.rejected)).toMatchObject([{ reason: "storage_quota_exceeded" }]);
  const loser = proofs[results[0]!.accepted.length ? 1 : 0];
  const usage = (await t.query(api.sync.usage, loser))!;
  expect(key === "GLOBAL_BYTES" ? usage.remaining : usage.remainingReceipts).toBe(0);
  await expectBalanced(t);
});

test("a free that leaves more than two slabs of slack returns it down to one", async () => {
  const t = backend();
  const a = await member(t, ["settings"]);
  const objectId = v7();
  // Four full replacements of one setting, each about 24 KiB: compaction
  // keeps only the last.
  const operations = [1, 2, 3, 4].map((sequence) => write(sequence, "settings", objectId, 18_000));
  expect((await appended(t, { ...a, operations }))?.accepted).toHaveLength(4);
  const leased = (await capacity(t))!.leasedBytes!;
  await expectBalanced(t);
  expect(await t.mutation(api.sync.acknowledge, { ...a, cursor: 4 })).toBe(4);
  expect(await t.mutation(api.sync.compact, a)).toBe(4);
  const account = await t.run(({ db }) => db.query("accounts").unique());
  expect(account?.leaseBytes).toBe(32 * 1024);
  expect((await capacity(t))!.leasedBytes).toBeLessThan(leased);
  await expectBalanced(t);
});
