// The shared protocol traces (docs/testing.md) through the public Convex
// functions, one step at a time. Device b is the listening client the traces
// describe; a writes and sends. Pairing traces run in vault.test.ts.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import vectors from "../../web/src/vault/fixtures/protocol-v1.json";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { appended, backend, compacted, device, download, hexOf, rp, signup, v7, type Proof } from "./backend";
import { declaredSteps, declaredTraces, pairingTraces, record } from "./conformance";

// Wire bytes per fixture byte, as in the Rust runner. The fixture's charges
// are smaller than an envelope, and the service charges each payload's size.
// Every trace writes one bookmark, and the service also reserves 256 bytes
// while it is live, for its later delete.
const UNIT = 8;
const cleanupBytes = 256;
type Alias = keyof typeof vectors.operations;
type Step = (typeof vectors.traces)[number]["steps"][number] & {
  op?: Alias;
  as?: string;
  abort?: boolean;
  generation?: number;
  listener?: number;
  bytes?: number;
};
type Trace = { name: string; limit: number; initiallyConnected?: boolean; steps: Step[] };

const traces = vectors.traces.filter(
  (trace) =>
    (!("profile" in trace) || trace.profile === "hosted") &&
    !declaredTraces.has(trace.name) &&
    !pairingTraces.includes(trace.name),
);

async function adapter(trace: Trace) {
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
  vi.stubEnv("XENON_ACCOUNT_BYTES", String(trace.limit * UNIT + cleanupBytes));
  const t = backend();
  const owner = await signup(t);
  const [a, b] = (await Promise.all([device(t, owner.accountId), device(t, owner.accountId)])).sort((x, y) =>
    x.deviceId.localeCompare(y.deviceId),
  );
  const foreign = await device(t, (await signup(t)).accountId);
  for (const proof of [a, b, foreign])
    expect(await t.mutation(api.sync.select, { ...proof, collections: ["bookmarks"] })).toBe(true);

  const objectId = v7();
  const ops = new Map<Alias, ReturnType<typeof operation>>();
  function operation(alias: Alias) {
    const spec = vectors.operations[alias];
    const base = { v: 2, keyVersion: 10, alg: "xchacha20poly1305", nonce: randomBytes(24).toString("base64url") };
    const empty = JSON.stringify({ ...base, ciphertext: "" }).length;
    const payload = { ...base, ciphertext: alias[0].toUpperCase().repeat(spec.bytes * UNIT - empty) };
    return {
      operationId: randomUUID(),
      objectId,
      objectType: "bookmark",
      operationType: spec.kind,
      deviceSequence: spec.sequence,
      lamportTimestamp: spec.lamport,
      encryptionVersion: 1,
      payload,
    };
  }
  const opOf = (alias: Alias) => (ops.has(alias) || ops.set(alias, operation(alias)), ops.get(alias)!);
  const aliasOf = (id: string) => [...ops].find(([, op]) => op.operationId === id)![0];

  let listener: Id<"listeners"> | null = null;
  let number = 0,
    online = false,
    applied = 0,
    fetched = 0,
    seen = 0,
    head = 0,
    pulls = 0;
  const file = { id: v7(), bytes: randomBytes(vectors.file.bytes) };
  const received: string[] = [];
  let begun: { missing: number[]; chunkBytes: number } | null = null;

  async function connect(proof: Proof = b) {
    listener = await t.mutation(api.live.open, proof);
    if (!listener) return false;
    number += 1;
    online = true;
    return true;
  }

  async function pull(generation = b.generation) {
    const page = await t.query(api.sync.changes, { ...b, generation, cursor: applied });
    if (!page) return "denied";
    if (page.error) return page.error;
    pulls += 1;
    fetched = page.nextCursor;
    return page.operations.map((op) => aliasOf(op.operationId));
  }

  // Ends the account's old root, as the remaining devices do after a change of membership.
  async function rotate(remaining: Proof[]) {
    const secret = () => randomBytes(32).toString("base64url");
    const generation = await t.mutation(api.vault.rotate, {
      ...a,
      wraps: remaining.map(({ deviceId }) => ({ deviceId, wrap: secret() })),
      kit: { kitId: secret(), verifier: createHash("sha256").update(secret()).digest("hex"), wrap: secret() },
    });
    for (const proof of remaining) proof.generation = generation!;
    return generation;
  }

  // Every device acknowledges the head behind the client's back.
  async function compact() {
    for (const proof of [a, b]) await t.mutation(api.sync.acknowledge, { ...proof, cursor: head });
    return compacted(t, a);
  }

  if (trace.initiallyConnected !== false) expect(await connect()).toBe(true);

  return async function run(step: Step): Promise<unknown> {
    const stale = step.listener !== undefined && step.listener !== number;
    switch (step.action) {
      case "append": {
        const spec = vectors.operations[step.op!];
        const writer = step.as === "foreign" ? foreign : spec.device === "b" ? b : a;
        const proof = {
          ...writer,
          accountId: owner.accountId,
          generation: step.generation ?? writer.generation,
          token: step.as === "session" ? owner.token : writer.token,
        };
        const args = { ...proof, operations: [opOf(step.op!)] };
        if (step.abort) {
          const abort = Error("abort before commit");
          return t
            .run(async (ctx) => {
              await ctx.runMutation(api.sync.append, args);
              throw abort;
            })
            .catch((error) => {
              if (error !== abort) throw error;
              return "aborted";
            });
        }
        const result = await appended(t, args);
        if (!result) return "denied";
        head = result.serverCursor;
        if (result.accepted.length) return "accepted";
        if (result.duplicate.length) return "duplicate";
        const reason = result.rejected[0]?.reason;
        return reason === "storage_quota_exceeded" ? "quota" : reason;
      }
      case "signals": {
        const watched = listener && (await t.query(api.live.watch, { ...b, listener }));
        if (!watched || watched.head === seen) return [];
        seen = watched.head;
        return [seen];
      }
      case "pull":
      case "hint":
        if (step.generation !== undefined) return pull(step.generation);
        return !online || stale ? "ignored" : pull();
      case "apply": {
        if (stale) return "ignored";
        const acknowledged = await t.mutation(api.sync.acknowledge, { ...b, cursor: fetched });
        applied = fetched;
        return acknowledged;
      }
      case "disconnect":
        online = false;
        return listener && t.mutation(api.live.close, { ...b, listener });
      case "reconnect":
        // Only b can resume b's subscription.
        if (step.as === "a") return (await t.mutation(api.live.open, { ...b, token: a.token })) ?? "denied";
        if (step.generation !== undefined) b.generation = step.generation;
        if (!(await connect())) return "denied";
        fetched = applied;
        return pull();
      case "restart":
        if (!online) return "ignored";
        expect(await connect()).toBe(true);
        fetched = applied;
        return pull();
      case "compact":
        return compact();
      case "snapshot": {
        if (!(await t.query(api.sync.readSnapshot, b))?.snapshotCursor) await compact();
        const page = (await t.query(api.sync.readSnapshot, b))!;
        const [item] = page.objects;
        applied = fetched = page.snapshotCursor;
        return [page.snapshotCursor, item.deleted ? "deleted" : aliasOf(item.layers.at(-1)!.operationId)];
      }
      case "usage": {
        const usage = (await t.query(api.sync.usage, b))!;
        const live = await t.run(async ({ db }) =>
          (await db.query("objects").collect()).some((o) => !o.retired && o.winner.operationType !== "delete"),
        );
        return [usage.used / UNIT, (usage.reserved - (live ? cleanupBytes : 0)) / UNIT];
      }
      case "pullCount":
        return pulls;
      case "send":
        return t.mutation(api.live.send, {
          ...a,
          target: b.deviceId,
          id: randomUUID(),
          envelope: {
            v: 2,
            keyVersion: 1,
            alg: "xchacha20poly1305",
            nonce: "A".repeat(32),
            ciphertext: "A".repeat(24),
          },
        });
      case "receive": {
        if (!listener || stale || !(await t.query(api.live.watch, { ...b, listener }))) return "ignored";
        const links = (await t.mutation(api.live.take, { ...b, listener })) ?? [];
        received.push(...links.map(({ id }) => id));
        return links.map(() => "tab");
      }
      case "acknowledge":
        for (const id of received) await t.mutation(api.live.acknowledge, { ...(step.as === "a" ? a : b), id });
        return "acknowledged";
      case "revoke":
        expect(await t.mutation(api.vault.revoke, { ...a, target: b.deviceId })).toBe(true);
        // Encryption §10.2: writes wait for the remaining devices' new root.
        await rotate([a]);
        online = false;
        return "revoked";
      case "rotate":
        return rotate([a, b]);
      case "reserve": {
        const result = await t.mutation(api.points.begin, {
          ...a,
          id: file.id,
          kind: "manual",
          bookmarkCount: 1,
          encryptionVersion: 1,
          size: step.bytes!,
          sha256: hexOf(file.bytes),
        });
        if (result === null || typeof result === "string" || "error" in result || result.published) return result;
        begun = result;
        return "reserved";
      }
      case "write": {
        for (const index of begun!.missing) {
          const part = file.bytes.subarray(index * begun!.chunkBytes, (index + 1) * begun!.chunkBytes);
          const id = file.id;
          const stored = await t.action(api.points.chunk, { ...a, id, index, bytes: Uint8Array.from(part).buffer });
          if (stored !== "stored") return stored;
        }
        return "staged";
      }
      case "publish":
        return t.action(api.points.publish, { ...a, id: file.id });
      case "readFile": {
        const proof = step.as === "foreign" ? foreign : step.as === "b" ? b : a;
        const result = await download(t, proof, file.id);
        if (Buffer.isBuffer(result)) return result.equals(file.bytes) ? "file" : "other bytes";
        // Another account learns nothing, not even that the ID is unused.
        return result === null || (result === "missing" && step.as === "foreign") ? "denied" : result;
      }
    }
    throw Error("Unknown action " + step.action);
  };
}

test.each(traces.map((trace) => [trace.name, trace as Trace] as const))("conformance: %s", async (name, trace) => {
  const run = await adapter(trace);
  const declared = declaredSteps(name);
  const outcome = record("protocol", name);
  try {
    for (const [i, step] of trace.steps.entries()) {
      const observed = outcome.step(i, await run(step));
      if (!declared.has(i)) expect(observed, `step ${i}: ${JSON.stringify(step)}`).toEqual(step.expect);
    }
  } finally {
    outcome.write();
  }
});
