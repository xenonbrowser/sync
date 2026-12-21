import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import * as metrics from "../convex/metrics";
import { appended, backend, device, ok, post, rp, signup, type Backend, type Proof } from "./backend";

const host = "https://eu.i.posthog.com";
const key = "phc_" + "A1b2C3d4".repeat(5);
const dayMs = 86_400_000;
const day = Date.UTC(2026, 11, 10);
const marker = "synthetic-private-marker";
const headers = { "User-Agent": marker, "X-Forwarded-For": "192.0.2.99", Referer: "https://docs.example/" + marker };

beforeEach(() => {
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
  vi.stubEnv("XENON_POSTHOG_KEY", key);
  vi.stubEnv("XENON_POSTHOG_HOST", host);
  vi.useFakeTimers();
  vi.setSystemTime(day + 12 * 3_600_000);
});

const bookmark = (deviceSequence: number, operationId = randomUUID()) => ({
  operationId,
  objectId: randomUUID().replace(/^(.{14})./, "$17"),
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
    ciphertext: randomBytes(48).toString("base64url"),
  },
});

async function totals(t: Backend) {
  const rows = await t.run(({ db }) => db.query("metrics").collect());
  const sums: Record<string, number> = {};
  for (const { name, value } of rows) sums[name] = (sums[name] ?? 0) + value;
  return sums;
}

// `size` accounts, each with one device that writes one bookmark and
// retries it, and one inventory request carrying identifying headers.
async function deployment(t: Backend, size: number) {
  const people: Array<{ token: string; proof: Proof }> = [];
  for (let i = 0; i < size; i++) {
    const { accountId, token } = await signup(t);
    const proof = await device(t, accountId);
    await t.mutation(api.sync.select, { ...proof, collections: ["bookmarks"] });
    const op = bookmark(1);
    for (let attempt = 0; attempt < 2; attempt++) await appended(t, { ...proof, operations: [op] });
    await ok(post(t, "inventory", { accountId }, token, headers));
    people.push({ token, proof });
  }
  return people;
}

// Fake PostHog capture. Each call follows the next scripted outcome: "down"
// fails before receipt, "lost" stores the batch and then loses the reply.
// Like PostHog, it keeps one event per UUID.
function posthog(...script: Array<"down" | "lost">) {
  const bodies: string[] = [];
  const events = new Map<string, { properties: Record<string, unknown> }>();
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(String(url)).toBe(host + "/batch/");
    const outcome = script.shift();
    if (outcome === "down") throw Error("provider unavailable");
    bodies.push(String(init!.body));
    for (const event of JSON.parse(String(init!.body)).batch) events.set(event.uuid, event);
    if (outcome === "lost") throw Error("reply lost");
    return new Response("{}", { status: 200 });
  });
  return { bodies, events, fetch };
}

// The hourly export, run once the day has closed.
async function report(t: Backend, at = day + dayMs + 2 * 3_600_000) {
  vi.setSystemTime(at);
  await t.action(internal.metrics.report, {});
}

test("a retried operation counts once and a refused one apart from it", async () => {
  const t = backend();
  const [{ proof }] = await deployment(t, 1);
  const conflicting = bookmark(2, randomUUID());
  await appended(t, { ...proof, operations: [conflicting] });
  const reply = await appended(t, {
    ...proof,
    operations: [{ ...conflicting, payload: bookmark(2).payload }],
  });
  expect(reply?.rejected).toEqual([{ operationId: conflicting.operationId, reason: "operation_conflict" }]);
  expect(await totals(t)).toMatchObject({
    "operations.accepted.bookmarks": 2,
    "operations.duplicate": 1,
    "operations.rejected.operation_conflict": 1,
  });
});

test("a failed sign-in counts apart from completed ones", async () => {
  const t = backend();
  const { accountId, respond } = await signup(t);
  const { challenge } = await ok(post(t, "begin", { purpose: "login" }));
  expect((await post(t, "finish", respond(challenge, accountId, "https://evil.example.test"))).status).toBe(401);
  expect(await totals(t)).toMatchObject({
    "accounts.created": 1,
    "sessions.passkey": 1,
    "requests.finish.ok": 1,
    "requests.finish.denied": 1,
  });
});

test("the daily report carries the expected totals and nothing that identifies anyone", async () => {
  const t = backend();
  const people = await deployment(t, 10);
  // One rare action, and a stored row outside the dictionary.
  const [{ proof }] = people;
  const unreadable = { ...bookmark(2), payload: { ...bookmark(2).payload, v: 1 } };
  expect((await appended(t, { ...proof, operations: [unreadable] }))?.rejected).toHaveLength(1);
  await t.run(({ db }) =>
    db.insert("metrics", { day, name: "accounts.created." + proof.accountId, shard: 0, value: 50 }),
  );
  const provider = posthog();
  await report(t);
  expect(provider.bodies).toHaveLength(1);
  const body = JSON.parse(provider.bodies[0]);
  expect(body).toEqual({
    api_key: key,
    batch: [
      {
        event: "xenon_sync_daily_totals",
        distinct_id: "xenon-sync-service",
        uuid: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/),
        timestamp: "2026-12-10T00:00:00.000Z",
        properties: {
          $process_person_profile: false,
          $geoip_disable: true,
          period: "day",
          "accounts.created": 10,
          "sessions.passkey": 10,
          "devices.enrolled": 10,
          "operations.accepted.bookmarks": 10,
          "operations.duplicate": 10,
          "requests.begin.ok": 10,
          "requests.finish.ok": 10,
          "requests.inventory.ok": 10,
          "requests.latency.lt_100ms": 30,
          "accounts.total": 10,
          "accounts.without_email": 10,
          "accounts.devices.1": 10,
          "storage.receipt_slots": 20,
        },
      },
    ],
  });
  const sent = provider.bodies[0];
  for (const { token, proof } of people)
    for (const secret of [token, proof.token, proof.accountId, proof.deviceId]) expect(sent).not.toContain(secret);
  for (const forbidden of [marker, "192.0.2.99", "docs.example", "$ip", "$set"]) expect(sent).not.toContain(forbidden);
  // The day is gone once reported, and a later pass sends nothing more.
  expect(await t.run(({ db }) => db.query("metrics").collect())).toEqual([]);
  await report(t, day + dayMs + 3 * 3_600_000);
  expect(provider.fetch).toHaveBeenCalledTimes(1);
});

test("an unreachable provider never interrupts Sync and keeps the day for the next pass", async () => {
  const t = backend();
  const [{ proof }] = await deployment(t, 10);
  const provider = posthog("down", "down");
  await report(t);
  // Sign-up and replication carry on during the outage.
  await signup(t);
  const reply = await appended(t, { ...proof, operations: [bookmark(2)] });
  expect(reply?.accepted).toHaveLength(1);
  await report(t, day + dayMs + 3 * 3_600_000);
  expect(provider.fetch).toHaveBeenCalledTimes(2);
  expect(provider.events.size).toBe(0);
  expect((await t.run(({ db }) => db.query("reports").collect())).map((row) => row.day)).toEqual([day]);
});

test("a failed count never fails the request it describes", async () => {
  const t = backend();
  const { accountId, token } = await signup(t);
  vi.spyOn(metrics.tally as unknown as { _handler(): unknown }, "_handler").mockRejectedValue(Error("unavailable"));
  expect(await ok(post(t, "inventory", { accountId }, token))).toMatchObject({ accountId });
});

test("a report resent after a lost reply counts once", async () => {
  const t = backend();
  await deployment(t, 10);
  const provider = posthog("down", "lost");
  for (const hour of [2, 3, 4, 5]) await report(t, day + dayMs + hour * 3_600_000);
  expect(provider.fetch).toHaveBeenCalledTimes(3);
  expect(provider.bodies).toHaveLength(2);
  expect(provider.bodies[1]).toBe(provider.bodies[0]);
  expect([...provider.events.values()].map((event) => event.properties["operations.accepted.bookmarks"])).toEqual([10]);
});

// An open request and a denied one for the account, as pairing leaves them.
async function pairings(t: Backend, accountId: string, expiresAt: number) {
  const request = {
    accountId,
    generation: 1,
    publicKey: "B",
    deviceKey: "B",
    verifier: "0",
    expiresAt,
  };
  await t.run(async ({ db }) => {
    await db.insert("pairings", { ...request, requestId: "unused", deviceId: randomUUID() });
    await db.insert("pairings", { ...request, requestId: "denied", deviceId: randomUUID(), denied: true });
  });
}

test("a pairing request that expires unused counts once, a denied one never as expired", async () => {
  const t = backend();
  const { accountId } = await signup(t);
  await pairings(t, accountId, Date.now() + 1);
  vi.setSystemTime(Date.now() + 60_000);
  for (let pass = 0; pass < 2; pass++) await t.mutation(internal.accounts.sweep, {});
  expect(await t.run(({ db }) => db.query("pairings").collect())).toEqual([]);
  expect((await totals(t))["pairing.expired"]).toBe(1);
});

test("a reset voids open pairing requests as expired", async () => {
  const t = backend();
  const { accountId, token } = await signup(t);
  await pairings(t, accountId, Date.now() + 300_000);
  const { confirmation } = await ok(post(t, "reset/begin", { accountId }, token));
  expect(await ok(post(t, "reset/finish", { accountId, confirmation }, token))).toEqual({});
  expect(await t.run(({ db }) => db.query("pairings").collect())).toEqual([]);
  expect((await totals(t))["pairing.expired"]).toBe(1);
});

test("an upload stage found expired by the next upload counts as expired", async () => {
  const t = backend();
  const [{ proof }] = await deployment(t, 1);
  const bytes = randomBytes(100);
  const begin = (id: string) =>
    t.mutation(api.points.begin, {
      ...proof,
      id,
      kind: "manual",
      bookmarkCount: 1,
      encryptionVersion: 1,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  const v7 = () => randomUUID().replace(/^(.{14})./, "$17");
  expect(await begin(v7())).toMatchObject({ published: false });
  vi.setSystemTime(Date.now() + 3_600_001);
  expect(await begin(v7())).toMatchObject({ published: false });
  expect((await totals(t))["points.stage_expired"]).toBe(1);
});

test("the admission that fills a rate window counts it once", async () => {
  vi.stubEnv("XENON_REQUESTS_PER_MINUTE", "1");
  const t = backend();
  expect((await post(t, "begin", { purpose: "login" })).status).toBe(200);
  expect((await totals(t))["requests.limited_minutes"]).toBe(1);
  expect((await post(t, "begin", { purpose: "login" })).status).toBe(429);
  expect((await totals(t))["requests.limited_minutes"]).toBe(1);
});

test("a value close to a related total cannot be read from the report", async () => {
  const t = backend();
  const [{ proof }] = await deployment(t, 11);
  await device(t, proof.accountId);
  const provider = posthog();
  await report(t);
  const { properties } = JSON.parse(provider.bodies[0]).batch[0];
  // 11 accounts, 10 with one device and 1 with two.
  expect(properties).toMatchObject({ "accounts.total": 10, "accounts.devices.1": 10, "devices.enrolled": 10 });
  expect(properties).not.toHaveProperty("accounts.devices.2");
});

test("a sealed day is not sent once the deployment falls below the threshold", async () => {
  const t = backend();
  const [{ proof }] = await deployment(t, 10);
  const provider = posthog("down");
  await report(t);
  await t.run(async ({ db }) => {
    const row = (await db.query("accounts").collect()).find((a) => a.accountId === proof.accountId)!;
    await db.patch(row._id, { deleting: true, erasing: true });
  });
  await report(t, day + dayMs + 3 * 3_600_000);
  expect(provider.fetch).toHaveBeenCalledTimes(1);
  expect((await t.run(({ db }) => db.query("reports").collect())).map((row) => row.day)).toEqual([day]);
});

test("the population check fails closed when erasures outnumber one scan", async () => {
  const t = backend();
  await t.run(async ({ db }) => {
    await db.insert("capacity", { accounts: metrics.erasureScan + metrics.minimum });
    for (let i = 0; i < metrics.erasureScan; i++)
      await db.insert("accounts", { accountId: String(i), generation: 2, usedBytes: 0, erasing: true, deleting: true });
  });
  expect(await t.query(internal.metrics.population, {})).toBe(0);
});

test("a day sealed long after it closed reports its counters without gauges", async () => {
  const t = backend();
  await deployment(t, 10);
  const provider = posthog();
  await report(t, day + 3 * dayMs);
  const { properties } = JSON.parse(provider.bodies[0]).batch[0];
  expect(properties).toMatchObject({ "accounts.created": 10, "operations.accepted.bookmarks": 10 });
  for (const gauge of ["accounts.total", "accounts.without_email", "accounts.devices.1", "storage.receipt_slots"])
    expect(properties).not.toHaveProperty(gauge);
});

test("a deployment with fewer accounts than the threshold reports nothing", async () => {
  const t = backend();
  await deployment(t, metrics.minimum - 1);
  const provider = posthog();
  await report(t);
  expect(provider.fetch).not.toHaveBeenCalled();
  expect(await t.run(({ db }) => db.query("metrics").collect())).toEqual([]);
});

test("the export refuses a report with any field outside the schema", async () => {
  const valid = (await metrics.build(day, [
    { name: "accounts.total", value: 10 },
    { name: "accounts.created", value: 12 },
  ]))!;
  expect(() => metrics.validate(valid)).not.toThrow();
  const broken = [
    { ...valid, distinct_id: randomUUID() },
    { ...valid, $ip: "192.0.2.99" },
    { ...valid, timestamp: new Date(day + 1234).toISOString() },
    { ...valid, properties: { ...valid.properties, $process_person_profile: true } },
    { ...valid, properties: { ...valid.properties, $geoip_disable: false } },
    { ...valid, properties: { ...valid.properties, "accounts.created": metrics.minimum - 1 } },
    { ...valid, properties: { ...valid.properties, "accounts.created": 10.5 } },
    { ...valid, properties: { ...valid.properties, "accounts.created": 15 } },
    { ...valid, properties: { ...valid.properties, "accounts.created": "12" } },
    { ...valid, properties: { ...valid.properties, $current_url: "https://docs.example/" } },
    { ...valid, properties: { ...valid.properties, "operations.rejected.raw_error": 40 } },
  ];
  for (const report of broken) expect(() => metrics.validate(report)).toThrow("Invalid analytics report");
});

// Enough accounts to report and one counter above the threshold, stored
// directly: the destination check precedes every read.
async function seeded() {
  const t = backend();
  await t.run(async ({ db }) => {
    await db.insert("capacity", { accounts: metrics.minimum });
    for (let i = 0; i < metrics.minimum; i++)
      await db.insert("accounts", { accountId: randomUUID(), generation: 1, usedBytes: 0 });
    await db.insert("metrics", { day, name: "accounts.created", shard: 0, value: metrics.minimum });
  });
  return t;
}

test("an incomplete or insecure destination disables export", async () => {
  for (const [name, value] of [
    ["XENON_POSTHOG_HOST", host],
    ["XENON_POSTHOG_HOST", "http://eu.i.posthog.com"],
    ["XENON_POSTHOG_HOST", host + "/capture"],
    ["XENON_POSTHOG_HOST", "https://user:secret@eu.i.posthog.com"],
    ["XENON_POSTHOG_KEY", "phx_personal_key_000000000000"],
    ["XENON_POSTHOG_KEY", undefined],
  ] as const) {
    vi.stubEnv("XENON_POSTHOG_HOST", host);
    vi.stubEnv("XENON_POSTHOG_KEY", key);
    vi.stubEnv(name, value);
    const provider = posthog();
    await report(await seeded());
    // The first entry is the valid control.
    expect(provider.fetch).toHaveBeenCalledTimes(value === host ? 1 : 0);
    vi.restoreAllMocks();
  }
});

test("unexported counts expire after the retention window", async () => {
  vi.stubEnv("XENON_POSTHOG_KEY", undefined);
  const t = backend();
  await signup(t);
  await report(t, day + 14 * dayMs);
  expect(Object.keys(await totals(t)).length).toBeGreaterThan(0);
  await report(t, day + 15 * dayMs);
  expect(await totals(t)).toEqual({});
});

test("the data dictionary documents every metric", () => {
  const doc = readFileSync(new URL("../../docs/analytics.md", import.meta.url), "utf8");
  for (const name of metrics.dictionary.keys()) {
    const request = /^requests\.(\w+)\.(ok|denied|refused|limited|unavailable|failed)$/.exec(name);
    if (request) expect(doc).toContain("`" + request[1] + "`");
    else expect(doc).toContain("`" + name + "`");
  }
});
