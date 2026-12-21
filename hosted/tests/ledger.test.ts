import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { internal as archive } from "../ledger/convex/_generated/api";
import schema from "../ledger/convex/schema";
import { fence } from "../convex/access";
import { backend, secret } from "./backend";

const receiver = () => convexTest(schema, import.meta.glob("../ledger/convex/**/*.ts", { exhaustive: true }));

async function twoPages(kind: "account" | "kit") {
  vi.useFakeTimers({ toFake: ["Date"] });
  const source = backend();
  const through = Date.now();
  const since = through - 1000;
  vi.stubEnv("XENON_LEDGER_KEY", secret());
  vi.stubEnv("XENON_LEDGER_ORIGIN", "https://independent-test.convex.site");
  await source.run(async ({ db }) => {
    for (let i = 0; i < 101; i++)
      await db.insert("fences", { id: String(i), kind, at: since + i, expiresAt: through + 1000 });
  });
  return { source, through, since };
}

test("only a complete copy advances recovery coverage, and retrying cannot revive expired entries", async () => {
  const { source, through, since } = await twoPages("account");
  const target = receiver();
  const read = () => target.query(archive.ledger.read, { since, cursor: null });
  const requests: RequestInit[] = [];
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(url).toBe("https://independent-test.convex.site/fences");
    requests.push(init!);
    return new Response(null, { status: requests.length === 2 ? 503 : 204 });
  });
  await expect(source.action(internal.recovery.copyFences, {})).rejects.toThrow("Ledger delivery failed");
  const accept = (index: number) => target.fetch("/fences", requests[index]);
  expect((await accept(0)).status).toBe(204);
  expect((await read()).through).toBeNull();
  expect(await source.action(internal.recovery.copyFences, {})).toBe(101);
  send.mockRestore();
  for (const index of [2, 3]) expect((await accept(index)).status).toBe(204);
  const original = await source.query(internal.recovery.ledger, { since, cursor: null });
  const copy = await read();
  expect(copy.through).toBe(through);
  expect(copy.erasedAccounts.sort()).toEqual(original.erasedAccounts.sort());
  vi.setSystemTime(through + 1000);
  expect((await read()).erasedAccounts).toEqual([]);
  await target.mutation(archive.ledger.purge, {});
  expect((await accept(0)).status).toBe(204);
  expect(await target.run(({ db }) => db.query("fences").first())).toBeNull();
});

test("an independent ledger rejects writes from the other environment and keeps the newest fence", async () => {
  const target = receiver();
  const key = secret();
  const at = Date.now();
  const post = (permit: string | null, time: number) =>
    target.fetch("/fences", {
      method: "POST",
      headers: { ...(permit !== null && { Authorization: "Bearer " + permit }), "Content-Type": "application/json" },
      body: JSON.stringify({
        rows: [{ kind: "device", id: "device", at: time, expiresAt: at + 60000 }],
        through: time,
      }),
    });
  expect((await post(key, at)).status).toBe(403);
  vi.stubEnv("XENON_LEDGER_KEY", key);
  for (const wrong of [secret(), key.slice(1), key + "x", null]) expect((await post(wrong, at)).status).toBe(403);
  expect((await post(key, at)).status).toBe(204);
  expect((await post(key, at - 1)).status).toBe(204);
  expect(await target.query(archive.ledger.read, { since: at, cursor: null })).toMatchObject({
    through: at,
    revokedDevices: ["device"],
    done: true,
  });
});

test("retiring a kit again between pages cannot move its original fence out of the copy", async () => {
  const { source, through } = await twoPages("kit");
  const received = new Set<string>();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const batch = JSON.parse(String(init!.body));
    for (const row of batch.rows) received.add(row.id);
    if (batch.through === null) {
      vi.setSystemTime(through + 1);
      await source.run(async ({ db }) => {
        const unseen = (await db.query("fences").take(101)).find((row) => !received.has(row.id))!;
        await fence(db, "kit", unseen.id);
      });
    }
    return new Response(null, { status: 204 });
  });
  await source.action(internal.recovery.copyFences, {});
  expect(received.size).toBe(101);
});
