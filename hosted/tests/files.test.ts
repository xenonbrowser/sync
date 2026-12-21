import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { beforeEach, expect, test, vi } from "vitest";
import lifecycle from "../../server/tests/fixtures/file-lifecycle-v1.json";
import { api, internal } from "../convex/_generated/api";
import type { Doc } from "../convex/_generated/dataModel";
import { graceMs, stageMs } from "../convex/points";
import schema from "../convex/schema";
import {
  appended,
  backend,
  expectBalanced,
  blobCount,
  device,
  download,
  failStorage,
  hexOf,
  ok,
  post,
  rp,
  signup,
  upload,
  v7,
  type Backend,
  type Proof,
} from "./backend";
import { record } from "./conformance";

beforeEach(() => {
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
  vi.useFakeTimers();
});

type RunCtx = Parameters<Parameters<Backend["run"]>[0]>[0];
// Past every stage, cleanup and orphan deadline. A function's clock never
// runs behind the last commit, so keep a second's margin over any deadline.
const expire = () => vi.setSystemTime(Date.now() + stageMs + graceMs + 1000);
const sweep = (t: Backend) => t.mutation(internal.points.sweep, {});

// Two devices in one account and a device in a second account.
async function accounts(t: Backend) {
  const owner = await signup(t);
  const foreign = await signup(t);
  return {
    owner,
    a: await device(t, owner.accountId),
    b: await device(t, owner.accountId),
    foreign: await device(t, foreign.accountId),
  };
}

// docs/testing.md, File lifecycle fixture. Convex File Storage keeps bytes
// apart from the rows that reference them, so every trace applies.
type Step = { action: string; expect: unknown; as?: string; file?: string; on?: string; device?: string };
if (lifecycle.schema !== 1) throw Error("Unknown file lifecycle schema");

test.each(lifecycle.traces.map((trace) => [trace.name, trace] as const))("file lifecycle: %s", async (_, trace) => {
  vi.stubEnv("XENON_ACCOUNT_POINT_BYTES", String(trace.limit));
  const t = backend();
  const { owner, ...principals } = await accounts(t);
  const ids = Object.fromEntries(Object.keys(lifecycle.files).map((name) => [name, v7()]));
  const replies: unknown[] = [];
  const seen = new Set<string>();
  let heal: (() => void) | undefined;
  const as = (step: Step): Proof => principals[(step.as ?? "a") as keyof typeof principals];
  // The same logical file holds different bytes in each account.
  const bytes = (step: Step) =>
    Buffer.alloc(lifecycle.files[step.file as keyof typeof lifecycle.files], step.as === "foreign" ? "f" : "o");
  // The owner's stored copy, changed behind the service's back.
  const behind = <T>(step: Step, change: (ctx: RunCtx, chunk: Doc<"chunks">) => Promise<T>) =>
    t.run(async (ctx) => {
      const chunk = await ctx.db
        .query("chunks")
        .withIndex("by_file", (q) => q.eq("accountId", owner.accountId).eq("fileId", ids[step.file!]))
        .unique();
      return change(ctx, chunk!);
    });
  const kept = <T>(reply: T) => (replies.push(reply), reply);

  async function run(step: Step): Promise<unknown> {
    switch (step.action) {
      case "upload": {
        const result = kept(await upload(t, as(step), bytes(step), ids[step.file!]));
        return { upload_pending: "pending", null: "denied" }[String(result)] ?? result;
      }
      case "read": {
        const result = kept(await download(t, as(step), ids[step.file!]));
        if (Buffer.isBuffer(result)) return result.equals(bytes(step)) ? "file" : "other bytes";
        // Another account learns nothing, not even that the ID is unused.
        if (result === null || (result === "missing" && step.as === "foreign")) return "denied";
        return result;
      }
      case "remove":
        return kept(await t.mutation(api.points.remove, { ...as(step), id: ids[step.file!] })) ? "removed" : "denied";
      case "usage": {
        const listed = kept(await t.query(api.points.list, as(step)))!;
        return [listed.usedBytes, listed.reservedBytes];
      }
      case "stored":
        for (const row of await t.run(({ db }) => db.system.query("_storage").collect())) seen.add(row._id);
        return blobCount(t);
      case "revoke": {
        const target = principals[step.device as keyof typeof principals].deviceId;
        return (await t.mutation(api.vault.revoke, { ...principals.a, target })) && "revoked";
      }
      case "erase": {
        const { token, accountId } = owner;
        const { confirmation } = await ok(post(t, "delete/begin", { accountId }, token));
        await ok(post(t, "delete/finish", { accountId, confirmation }, token));
        await t.finishAllScheduledFunctions(vi.runAllTimers);
        return "erased";
      }
      case "fault":
        heal = failStorage(step.on === "stage" ? "store" : "remove");
        return "armed";
      case "heal":
        heal!();
        return "healed";
      case "expire":
        expire();
        return "expired";
      case "sweep":
        await sweep(t);
        return "swept";
      // Convex keeps no server process: the next call starts a fresh one.
      case "restart":
        return "restarted";
      case "damage":
        return behind(step, async ({ db, storage }, chunk) => {
          const bytes = new Uint8Array(await (await storage.get(chunk.storageId))!.arrayBuffer());
          bytes[bytes.length >> 1] ^= 1;
          await db.patch(chunk._id, { storageId: await storage.store(new Blob([bytes])) });
          await storage.delete(chunk.storageId);
          return "damaged";
        });
      case "lose":
        return behind(step, async ({ storage }, chunk) => (await storage.delete(chunk.storageId), "lost"));
      case "inspect": {
        for (const row of await t.run(({ db }) => db.system.query("_storage").collect())) seen.add(row._id);
        const text = JSON.stringify(replies);
        return [...seen].some((id) => text.includes(id)) || /https?:/.test(text) ? "exposed" : "opaque";
      }
    }
    throw Error("Unknown action " + step.action);
  }

  const outcome = record("files", trace.name);
  try {
    for (const [i, step] of (trace.steps as Step[]).entries())
      expect(outcome.step(i, await run(step)), `step ${i}: ${JSON.stringify(step)}`).toEqual(step.expect);
  } finally {
    outcome.write();
  }
});

// A three-chunk point and the client calls that move it.
async function staged(t: Backend, proof: Proof, size = 150) {
  vi.stubEnv("XENON_CHUNK_BYTES", "64");
  const bytes = randomBytes(size);
  const id = v7();
  const declaration = {
    ...proof,
    id,
    kind: "manual" as const,
    bookmarkCount: 3,
    encryptionVersion: 1,
    size,
    sha256: hexOf(bytes),
  };
  const part = (index: number) => bytes.subarray(index * 64, index * 64 + 64);
  return {
    id,
    bytes,
    begin: () => t.mutation(api.points.begin, { ...declaration, ...proof }),
    send: (index: number, data: Uint8Array = part(index)) =>
      t.action(api.points.chunk, { ...proof, id, index, bytes: Uint8Array.from(data).buffer }),
    publish: () => t.action(api.points.publish, { ...proof, id }),
    usage: async () => {
      const { usedBytes, reservedBytes } = (await t.query(api.points.list, proof))!;
      return [usedBytes, reservedBytes];
    },
  };
}

test("an interrupted upload resumes with only its missing chunks", async () => {
  const t = backend();
  const { a } = await accounts(t);
  const point = await staged(t, a);
  expect(await point.begin()).toEqual({ published: false, chunkBytes: 64, missing: [0, 1, 2] });
  expect(await point.send(0)).toBe("stored");
  expect(await point.send(2)).toBe("stored");
  expect(await point.publish()).toBe("incomplete");
  expect(await point.begin()).toEqual({ published: false, chunkBytes: 64, missing: [1] });
  expect(await point.send(1)).toBe("stored");
  expect(await point.publish()).toBe("published");
  expect(await download(t, a, point.id)).toEqual(point.bytes);
  expect(await point.begin()).toEqual({ published: true, chunkBytes: 64, missing: [] });
});

test("repeating a chunk stores nothing new and different bytes at its index conflict", async () => {
  const t = backend();
  const { a } = await accounts(t);
  const point = await staged(t, a);
  await point.begin();
  expect(await point.send(0)).toBe("stored");
  expect(await point.send(0)).toBe("stored");
  expect(await blobCount(t)).toBe(1);
  expect(await point.send(0, randomBytes(64))).toBe("conflict");
  expect(await point.send(1, randomBytes(63))).toBe("invalid");
  expect(await blobCount(t)).toBe(1);
});

test("chunks that do not add up to the declared digest never publish", async () => {
  const t = backend();
  const { a } = await accounts(t);
  const point = await staged(t, a);
  await point.begin();
  for (const index of [0, 1]) await point.send(index);
  expect(await point.send(2, randomBytes(22))).toBe("stored");
  expect(await point.usage()).toEqual([0, 150]);
  expect(await point.publish()).toBe("corrupt");
  expect((await t.query(api.points.list, a))?.points).toEqual([]);
  expect(await point.usage()).toEqual([0, 0]);
  expect(await upload(t, a, point.bytes, point.id)).toBe("published");
});

test("a chunk altered in storage before publishing is sent again", async () => {
  const t = backend();
  const { a } = await accounts(t);
  const point = await staged(t, a);
  await point.begin();
  for (const index of [0, 1, 2]) await point.send(index);
  await t.run(async ({ db, storage }) => {
    const chunk = (await db
      .query("chunks")
      .withIndex("by_file", (q) => q.eq("accountId", a.accountId).eq("fileId", point.id).eq("index", 1))
      .unique())!;
    await db.patch(chunk._id, { storageId: await storage.store(new Blob([randomBytes(64)])) });
  });
  expect(await point.publish()).toBe("incomplete");
  expect(await point.begin()).toMatchObject({ missing: [1] });
  expect(await point.send(1)).toBe("stored");
  expect(await point.publish()).toBe("published");
  expect(await download(t, a, point.id)).toEqual(point.bytes);
});

test("a stage that expires before publishing never publishes", async () => {
  const t = backend();
  const { a } = await accounts(t);
  const point = await staged(t, a);
  await point.begin();
  for (const index of [0, 1, 2]) await point.send(index);
  vi.setSystemTime(Date.now() + stageMs + 1000);
  expect(await point.publish()).toBe("expired");
  expect(await point.send(0)).toBe("expired");
  expect(await point.usage()).toEqual([0, 0]);
  expect(await download(t, a, point.id)).toBe("missing");
  expect(await point.begin()).toMatchObject({ published: false, missing: [0, 1, 2] });
});

test("a device revoked during its upload publishes nothing", async () => {
  const t = backend();
  const { a, b } = await accounts(t);
  const point = await staged(t, b);
  await point.begin();
  await point.send(0);
  expect(await t.mutation(api.vault.revoke, { ...a, target: b.deviceId })).toBe(true);
  expect(await point.send(1)).toBeNull();
  expect(await point.publish()).toBeNull();
  expect((await t.query(api.points.list, a))?.points).toEqual([]);
});

test("an upload open across a rotation starts over at the new generation", async () => {
  const t = backend();
  const { a, b } = await accounts(t);
  const point = await staged(t, a);
  await point.begin();
  expect(await point.send(0)).toBe("stored");
  const token = () => randomBytes(32).toString("base64url");
  a.generation = (await t.mutation(api.vault.rotate, {
    ...a,
    wraps: [a, b].map(({ deviceId }) => ({ deviceId, wrap: token() })),
    kit: { kitId: token(), verifier: hexOf(randomBytes(32)), wrap: token() },
  }))!;
  expect(await point.begin()).toMatchObject({ published: false, missing: [0, 1, 2] });
  for (const index of [0, 1, 2]) expect(await point.send(index)).toBe("stored");
  expect(await point.publish()).toBe("published");
});

test("a full budget evicts the oldest automatic points first and never a pinned one", async () => {
  vi.stubEnv("XENON_ACCOUNT_POINT_BYTES", "300");
  vi.stubEnv("XENON_PINNED_POINTS", "2");
  const t = backend();
  const { a } = await accounts(t);
  const listed = async () => (await t.query(api.points.list, a))!.points.map((p) => p.id);
  const [manual, scheduled, later] = [v7(), v7(), v7()];
  for (const [id, kind] of [
    [manual, "manual"],
    [scheduled, "scheduled"],
    [later, "manual"],
  ] as const) {
    expect(await upload(t, a, randomBytes(100), id, kind)).toBe("published");
    vi.advanceTimersByTime(1000);
  }
  const newest = v7();
  expect(await upload(t, a, randomBytes(100), newest)).toBe("published");
  expect(await listed()).toEqual([newest, later, manual]);
  for (const id of [manual, later])
    expect(await t.mutation(api.points.pin, { ...a, id, pinned: true })).toBe("accepted");
  expect(await t.mutation(api.points.pin, { ...a, id: newest, pinned: true })).toBe("restore_point_pin_limit");
  expect(await upload(t, a, randomBytes(150))).toBe("restore_point_limit");
  expect(await listed()).toEqual([newest, later, manual]);
  // Reading and removing still work at the limit.
  expect(await download(t, a, manual)).toBeInstanceOf(Buffer);
  expect(await t.mutation(api.points.remove, { ...a, id: newest })).toBe(true);
  expect(await upload(t, a, randomBytes(100))).toBe("published");
});

test("retired bytes count against global capacity until they are removed", async () => {
  vi.stubEnv("XENON_GLOBAL_BYTES", "250");
  const t = backend();
  const { a, foreign } = await accounts(t);
  const id = v7();
  expect(await upload(t, a, randomBytes(200), id)).toBe("published");
  expect(await t.mutation(api.points.remove, { ...a, id })).toBe(true);
  expect(await upload(t, foreign, randomBytes(100))).toBe("storage_quota_exceeded");
  expect(await upload(t, a, randomBytes(200))).toBe("storage_quota_exceeded");
  await expectBalanced(t);
  expire();
  await sweep(t);
  await expectBalanced(t);
  // Removal returns the bytes to the account's lease, under two slabs.
  expect(await upload(t, a, randomBytes(200))).toBe("published");
});

test("retention removes unpinned points past their age but never an account's newest", async () => {
  vi.stubEnv("XENON_POINT_RETENTION_DAYS", "1");
  const t = backend();
  const { a, foreign } = await accounts(t);
  const [old, pinned, newest, alone] = [v7(), v7(), v7(), v7()];
  for (const id of [old, pinned, newest]) {
    expect(await upload(t, a, randomBytes(40), id)).toBe("published");
    vi.advanceTimersByTime(1000);
  }
  expect(await upload(t, foreign, randomBytes(40), alone)).toBe("published");
  await t.mutation(api.points.pin, { ...a, id: pinned, pinned: true });
  vi.advanceTimersByTime(2 * 86_400_000);
  await sweep(t);
  expect((await t.query(api.points.list, a))?.points.map((p) => p.id)).toEqual([newest, pinned]);
  expect((await t.query(api.points.list, foreign))?.points.map((p) => p.id)).toEqual([alone]);
});

test("a scheduled point is made once per interval across devices, a manual point always", async () => {
  const t = backend();
  const { a, b } = await accounts(t);
  expect(await upload(t, a, randomBytes(40), v7(), "scheduled")).toBe("published");
  expect(await upload(t, b, randomBytes(40), v7(), "scheduled")).toBe("restore_point_recent");
  vi.advanceTimersByTime(20 * 3_600_000 + 1000);
  // An open scheduled upload holds the interval before it publishes.
  const open = { ...b, id: v7(), kind: "scheduled" as const, bookmarkCount: 1, encryptionVersion: 1, size: 40 };
  expect(await t.mutation(api.points.begin, { ...open, sha256: hexOf(randomBytes(40)) })).toMatchObject({
    published: false,
  });
  expect(await upload(t, a, randomBytes(40), v7(), "scheduled")).toBe("restore_point_recent");
  expect(await upload(t, b, randomBytes(40), v7(), "manual")).toBe("published");
  vi.advanceTimersByTime(20 * 3_600_000 + 1000);
  expect(await upload(t, b, randomBytes(40), v7(), "scheduled")).toBe("published");
});

type Node = { t: string; u: string; p: string };
type Tree = Map<string, Node>;

// A synthetic installed client. The root key exists only in the test; the
// service sees envelopes and an opaque point. ChaCha20-Poly1305 stands in for
// the client's XChaCha20 in the 24-byte nonce field.
function installed(t: Backend, proof: Proof, root: Buffer) {
  let sequence = 0,
    lamport = 0;
  const seal = (value: unknown, context: unknown[]) => {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("chacha20-poly1305", root, nonce, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(JSON.stringify(context)));
    const sealed = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]);
    return {
      nonce: Buffer.concat([nonce, Buffer.alloc(12)]).toString("base64url"),
      ciphertext: sealed.toString("base64url"),
    };
  };
  const open = ({ nonce, ciphertext }: { nonce: string; ciphertext: string }, context: unknown[]) => {
    const bytes = Buffer.from(ciphertext, "base64url");
    const decipher = createDecipheriv("chacha20-poly1305", root, Buffer.from(nonce, "base64url").subarray(0, 12), {
      authTagLength: 16,
    });
    decipher.setAAD(Buffer.from(JSON.stringify(context))).setAuthTag(bytes.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString());
  };
  async function tree(): Promise<Tree> {
    const entries = [];
    for (let cursor = 0, more = true; more;) {
      const page = (await t.query(api.sync.changes, { ...proof, cursor }))!;
      entries.push(...page.operations);
      ({ nextCursor: cursor, hasMore: more } = page);
    }
    const state: Tree = new Map();
    for (const op of entries.sort((x, y) => x.lamportTimestamp - y.lamportTimestamp)) {
      lamport = Math.max(lamport, op.lamportTimestamp);
      if (op.operationType === "delete") state.delete(op.objectId);
      else state.set(op.objectId, open(op.payload, ["bookmark", op.objectId]));
    }
    return state;
  }
  async function write(changes: Array<[string, string, Node?]>) {
    const operations = changes.map(([operationType, objectId, node]) => ({
      operationId: randomUUID(),
      objectId,
      objectType: "bookmark",
      operationType,
      deviceSequence: ++sequence,
      lamportTimestamp: ++lamport,
      encryptionVersion: 1,
      payload: { v: 2, keyVersion: 1, alg: "xchacha20poly1305", ...seal(node ?? {}, ["bookmark", objectId]) },
    }));
    const receipt = await appended(t, { ...proof, operations });
    expect(receipt?.accepted).toHaveLength(operations.length);
  }
  return {
    tree,
    write,
    async point(id: string) {
      const nodes = [...(await tree())].map(([o, node]) => ({ o, k: "b", ...node }));
      const plain = { v: 1, kind: "manual", nodes };
      const bytes = Buffer.from(JSON.stringify(seal(plain, ["bookmarkRestorePoint", id, "snapshot"])));
      expect(await upload(t, proof, bytes, id)).toBe("published");
    },
    // Protocol §16.4, exact mode over the whole tree.
    async plan(id: string) {
      const bytes = await download(t, proof, id);
      const point = open(JSON.parse(String(bytes)), ["bookmarkRestorePoint", id, "snapshot"]) as {
        nodes: Array<Node & { o: string }>;
      };
      const now = await tree();
      const changes: Array<[string, string, Node?]> = [];
      for (const { o, t: title, u, p } of point.nodes) {
        const node = { t: title, u, p };
        const current = now.get(o);
        if (!current) changes.push(["restore", o, node]);
        else if (JSON.stringify(current) !== JSON.stringify(node)) changes.push(["update", o, node]);
      }
      for (const o of now.keys()) if (!point.nodes.some((n) => n.o === o)) changes.push(["delete", o]);
      return changes;
    },
  };
}

test("a fresh client rolls the bookmarks back to a restore point the service cannot read", async () => {
  const t = backend();
  const { a } = await accounts(t);
  const root = randomBytes(32);
  await t.mutation(api.sync.select, { ...a, collections: ["bookmarks"] });
  const first = installed(t, a, root);
  const [docs, news, mail, later] = [v7(), v7(), v7(), v7()];
  const bar = "toolbar_____";
  await first.write([
    ["create", docs, { t: "Docs", u: "https://docs.example", p: bar }],
    ["create", news, { t: "News", u: "https://news.example", p: bar }],
    ["create", mail, { t: "Mail", u: "https://mail.example", p: bar }],
  ]);
  const id = v7();
  await first.point(id);
  const before = await first.tree();
  await first.write([
    ["update", docs, { t: "Renamed", u: "https://docs.example", p: bar }],
    ["delete", news],
    ["create", later, { t: "Later", u: "https://later.example", p: bar }],
  ]);
  // A client enrolled afterwards receives the root over pairing, never the service.
  const fresh = await device(t, a.accountId);
  await t.mutation(api.sync.select, { ...fresh, collections: ["bookmarks"] });
  const restorer = installed(t, fresh, root);
  const changes = await restorer.plan(id);
  expect(changes.map(([verb, objectId]) => [verb, objectId])).toEqual([
    ["update", docs],
    ["restore", news],
    ["delete", later],
  ]);
  await restorer.write(changes);
  expect(await t.mutation(api.points.applied, { ...fresh, id, mode: "exact" })).toBe(true);
  expect(await first.tree()).toEqual(before);
  expect(await restorer.plan(id)).toEqual([]);
  const rows = JSON.stringify(
    await t.run(async ({ db }) =>
      Promise.all(Object.keys(schema.tables).map((table) => db.query(table as keyof typeof schema.tables).collect())),
    ),
  );
  for (const secret of [root.toString("hex"), root.toString("base64url"), "Docs", "docs.example"])
    expect(rows).not.toContain(secret);
});
