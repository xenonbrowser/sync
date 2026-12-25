import { beforeEach, expect, test, vi } from "vitest";
import { api, components, internal } from "../convex/_generated/api";
import { graceMs } from "../convex/points";
import { as, backend, blobCount, failStorage, ok, post, rp, signup, stored, type Backend } from "./backend";

const minute = 60_000;
const hour = 60 * minute;
const allUp = { "sign-in": "up", sync: "up", storage: "up", email: "up" };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
  vi.stubEnv("XENON_EMAIL_KEYS", "1:" + "k".repeat(43));
  vi.stubEnv("XENON_RESEND_API_KEY", "re_synthetic");
  vi.stubEnv("XENON_EMAIL_FROM", "Xenon Account <account@example.test>");
});

// The two services the checks reach over the network: Convex's own API, which
// verifies the bearer token of every call, and Resend.
function network(t: Backend) {
  const net = {
    mail: [] as string[],
    resend: 200 as number | "silent" | "lost",
    convex: "ok" as "ok" | "wrong keys" | "lost",
  };
  const keys = new Map<string | null, unknown>();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url) === "https://api.resend.com/emails") {
      const to = JSON.parse(String(init!.body)).to[0];
      net.mail.push(to);
      // Resend answers 409 to a key it has seen with another message.
      const key = new Headers(init!.headers).get("Idempotency-Key");
      if (keys.has(key) && keys.get(key) !== init!.body) return Response.json({}, { status: 409 });
      keys.set(key, init!.body);
      if (net.resend === "lost") {
        net.resend = 200;
        throw Error("synthetic lost answer");
      }
      if (net.resend === "silent") throw Error("synthetic provider text about " + to);
      return Response.json({ message: "synthetic provider text about " + to }, { status: net.resend });
    }
    expect(String(url)).toBe("https://xenon-test.convex.cloud/api/mutation");
    const token = new Headers(init!.headers).get("Authorization")!.slice("Bearer ".length);
    const client = await as(t, token);
    if (net.convex === "wrong keys" || client === t)
      return Response.json({ code: "InvalidAuthHeader", message: "synthetic provider text" }, { status: 401 });
    const { path, args } = JSON.parse(String(init!.body));
    expect(path).toBe("health:confirm");
    const value = await client.mutation(api.health.confirm, args);
    if (net.convex === "lost") throw Error("synthetic lost answer");
    return Response.json({ status: "success", value });
  });
  return net;
}

const run = (t: Backend) => t.action(internal.health.run, {});
const health = async (t: Backend) => ok(t.fetch("/health"));

test("anyone can read the four states, which starts no check, and a part never checked is down", async () => {
  const t = backend();
  const net = network(t);
  const unknown = await t.fetch("/health");
  expect(unknown.headers.get("Cache-Control")).toBe("no-store");
  expect(await unknown.json()).toEqual({ "sign-in": "down", sync: "down", storage: "down", email: "down" });
  expect(await t.run(({ db }) => db.query("health").collect())).toEqual([]);
  expect(net.mail).toEqual([]);
  await run(t);
  expect(await health(t)).toEqual(allUp);
});

type Net = ReturnType<typeof network>;
const outage = (kind: Parameters<typeof failStorage>[0]) => () => failStorage(kind);
test.each<[string, keyof typeof allUp, (net: Net) => () => void]>([
  ["the sign-in keys are not accepted", "sign-in", (net) => ((net.convex = "wrong keys"), () => (net.convex = "ok"))],
  ["changes cannot be written", "sync", outage("append")],
  ["changes cannot be removed", "sync", outage("erase")],
  ["files cannot be stored", "storage", outage("store")],
  ["files cannot be read", "storage", outage("read")],
  ["files cannot be deleted", "storage", outage("remove")],
  ["Resend refuses mail", "email", (net) => ((net.resend = 500), () => (net.resend = 200))],
  ["Resend does not answer", "email", (net) => ((net.resend = "silent"), () => (net.resend = 200))],
])("when %s, only %s is down until it works again, and no cause leaks", async (_, component, fail) => {
  const t = backend();
  const net = network(t);
  const logs = (["log", "warn", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
  const heal = fail(net);
  await run(t);
  const body = await health(t);
  expect(body).toEqual({ ...allUp, [component]: "down" });
  const logged = JSON.stringify(logs.map((spy) => spy.mock.calls));
  expect(logged).toContain(`The ${component} health check could not`);
  for (const secret of ["provider text", "resend.dev", "re_synthetic", "storage unavailable", "eyJ"])
    expect(logged).not.toContain(secret);
  heal();
  vi.advanceTimersByTime(6 * minute);
  await run(t);
  expect(await health(t)).toEqual(allUp);
});

test("a result older than three of its intervals is down", async () => {
  const t = backend();
  network(t);
  await run(t);
  // Results are a few milliseconds apart, so look a second to either side of each deadline.
  const start = Date.now();
  const at = (time: number) => (vi.setSystemTime(start + time), health(t));
  expect(await at(6 * minute - 1000)).toEqual(allUp);
  expect(await at(6 * minute + 1000)).toEqual({ ...allUp, "sign-in": "down", sync: "down" });
  expect(await at(18 * minute - 1000)).toMatchObject({ storage: "up" });
  expect(await at(18 * minute + 1000)).toMatchObject({ storage: "down" });
  expect(await at(3 * hour - 1000)).toMatchObject({ email: "up" });
  expect(await at(3 * hour + 1000)).toMatchObject({ email: "down" });
});

test("repeated and interrupted checks leave no record, file, session, count or used allowance behind", async () => {
  const t = backend();
  const net = network(t);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await signup(t);
  const before = await stored(t);
  for (const kind of ["append", "erase", "store", "read", "remove"] as const) {
    const heal = failStorage(kind);
    net.convex = "wrong keys";
    await run(t);
    heal();
  }
  net.convex = "ok";
  await run(t);
  await run(t);
  // The results and the minutes the scheduler ran are the only rows to stay.
  await t.run(async ({ db }) => {
    for (const row of await db.query("health").collect()) await db.delete(row._id);
    for (const row of await db.query("metrics").collect())
      if (row.name === "service.heartbeat_minutes") await db.delete(row._id);
  });
  expect(await stored(t)).toEqual(before);
  expect(await t.run((ctx) => ctx.runQuery(components.auth.public.listSessions, { userId: "health" }))).toEqual([]);
  // Bytes a failed check could not delete go with every other orphan.
  vi.setSystemTime(Date.now() + graceMs + 1000);
  await t.mutation(internal.points.sweep, {});
  expect(await blobCount(t)).toBe(0);
});

test("a check message goes out once an hour, and every six minutes while email is down", async () => {
  const t = backend();
  const net = network(t);
  vi.spyOn(console, "error").mockImplementation(() => {});
  // The cron runs every two minutes.
  const runs = async (count: number) => {
    const sent = net.mail.length;
    for (let i = 0; i < count; i++, vi.advanceTimersByTime(2 * minute)) await run(t);
    return net.mail.slice(sent);
  };
  expect(await runs(30)).toEqual(["delivered@resend.dev"]);
  net.resend = 500;
  // Each run tries twice before email counts as down.
  expect(await runs(6)).toHaveLength(4);
  net.resend = 200;
  expect(await runs(30)).toHaveLength(1);
});

test("a missing service address takes down sign-in and email, which need it, and no other check", async () => {
  const t = backend();
  network(t);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("XENON_RP_ID", "");
  await run(t);
  expect(await health(t)).toEqual({ ...allUp, "sign-in": "down", email: "down" });
});

test("a run whose confirmation was stored but never answered counts once, as passed", async () => {
  const t = backend();
  const net = network(t);
  vi.spyOn(console, "error").mockImplementation(() => {});
  net.convex = "lost";
  await run(t);
  expect(await health(t)).toEqual(allUp);
  const minutes = await t.run(async ({ db }) =>
    (await db.query("metrics").collect()).filter((row) => row.name === "service.heartbeat_minutes"),
  );
  expect(minutes.reduce((sum, row) => sum + row.value, 0)).toBe(2);
});

test("codes that keep failing bring one check forward, not one at every run", async () => {
  const t = backend();
  const net = network(t);
  await run(t);
  for (let i = 0; i < 30; i++, vi.advanceTimersByTime(2 * minute)) {
    for (let code = 0; code < 2; code++) await t.mutation(internal.health.codeFailed, {});
    await run(t);
  }
  expect(net.mail).toHaveLength(2);
  expect((await health(t)).email).toBe("degraded");
});

test("a check message whose answer is lost once leaves email up", async () => {
  const t = backend();
  const net = network(t);
  vi.spyOn(console, "error").mockImplementation(() => {});
  net.resend = "lost";
  await run(t);
  expect(net.mail).toHaveLength(2);
  expect((await health(t)).email).toBe("up");
});

test.each([
  ["that Resend refuses", "degraded", 429],
  ["that Resend does not answer", "degraded", "silent"],
  ["to addresses that cannot exist", "up", 422],
] as const)("two account codes in an hour %s leave email %s", async (_, state, answer) => {
  const t = backend();
  const net = network(t);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const session = await signup(t);
  await run(t);
  net.resend = answer;
  for (const user of ["alice", "bob"])
    await ok(post(t, "email/begin", { accountId: session.accountId, email: user + "@example.test" }, session.token));
  net.resend = 200;
  await run(t);
  expect((await health(t)).email).toBe(state);
  vi.advanceTimersByTime(hour);
  await run(t);
  expect((await health(t)).email).toBe("up");
});
