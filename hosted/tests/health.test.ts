import { beforeEach, expect, test, vi } from "vitest";
import type { FunctionArgs } from "convex/server";
import { api, components, internal } from "../convex/_generated/api";
import { graceMs } from "../convex/points";
import { as, backend, blobCount, failStorage, ok, post, rp, signup, stored, type Backend } from "./backend";

const minute = 60_000;
const hour = 60 * minute;
const allUp = { "sign-in": "up", sync: "up", storage: "up", email: "up" };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_HEALTH_KEY", "h".repeat(43));
  vi.stubEnv("XENON_REGISTRATION", "true");
  vi.stubEnv("XENON_EMAIL_KEYS", "1:" + "k".repeat(43));
  vi.stubEnv("XENON_RESEND_API_KEY", "re_synthetic");
  vi.stubEnv("XENON_EMAIL_FROM", "Xenon Account <account@example.test>");
});

// The status page's side, and the two services the checks reach over the network: Convex's own API, which verifies the
// bearer token of every call, and Resend.
function network() {
  const net = {
    mail: [] as string[],
    resend: 200 as number | "silent" | "lost",
    keys: "accepted" as "accepted" | "refused",
    // What the last run left, for the next one. A token lasts an hour, so the page keeps it for less.
    until: 0,
    state: {} as Partial<NonNullable<Awaited<ReturnType<typeof tick>>>>,
  };
  const keys = new Map<string | null, unknown>();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(String(url)).toBe("https://api.resend.com/emails");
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
  });
  return net;
}
type Net = ReturnType<typeof network>;

const key = "h".repeat(43);
const tick = (t: Backend, args: Partial<FunctionArgs<typeof api.health.tick>> = {}) =>
  t.mutation(api.health.tick, { key, ...args });

async function call(t: Backend, net: Net, down?: "storage") {
  if (Date.now() > net.until) net.state = {};
  net.until = Date.now() + 30 * minute;
  const { token, left: before } = net.state;
  const client = token ? await as(t, token) : t;
  if (token) expect(client).not.toBe(t);
  // Convex answers 401 to a token it does not accept, whatever the call. The page then says so.
  const refused = !!token && net.keys === "refused";
  net.state = (await tick(refused ? t : client, { before, down: refused ? "sign-in" : down }))!;
  await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(1));
}
/** Runs the checks, and once more for the parts that need what an earlier run left. */
async function run(t: Backend, net: Net) {
  const alone = !net.state.token || Date.now() > net.until;
  await call(t, net);
  if (alone) await call(t, net);
}
const health = async (t: Backend) => ok(t.fetch("/health"));

test("anyone can read the four states, but only the status page starts a check, and a part never checked is down", async () => {
  const t = backend();
  const net = network();
  const down = { "sign-in": "down", sync: "down", storage: "down", email: "down" };
  const unknown = await t.fetch("/health");
  expect(unknown.headers.get("Cache-Control")).toBe("no-store");
  expect(await unknown.json()).toEqual(down);
  const before = await stored(t);
  expect(await tick(t, { key: "x".repeat(43) })).toBeNull();
  vi.stubEnv("XENON_HEALTH_KEY", "");
  expect(await tick(t, { key: "" })).toBeNull();
  expect(await stored(t)).toEqual(before);
  vi.stubEnv("XENON_HEALTH_KEY", key);
  // A first run only leaves what the next one looks for.
  await call(t, net);
  expect(await health(t)).toEqual({ ...down, email: "up" });
  await call(t, net);
  expect(await health(t)).toEqual(allUp);
  expect(net.state.health).toContainEqual({ component: "sync", state: "up", until: expect.any(Number) });
});

const outage = (kind: Parameters<typeof failStorage>[0]) => () => failStorage(kind);
test.each<[string, keyof typeof allUp, (net: Net) => () => void]>([
  ["the sign-in keys are not accepted", "sign-in", (net) => ((net.keys = "refused"), () => (net.keys = "accepted"))],
  ["changes cannot be written", "sync", outage("append")],
  ["changes cannot be removed", "sync", outage("erase")],
  ["files cannot be stored", "storage", outage("keep")],
  ["files cannot be read", "storage", outage("find")],
  ["files cannot be deleted", "storage", outage("remove")],
  ["Resend refuses mail", "email", (net) => ((net.resend = 500), () => (net.resend = 200))],
  ["Resend does not answer", "email", (net) => ((net.resend = "silent"), () => (net.resend = 200))],
])("when %s, only %s is down until it works again, and no cause leaks", async (_, component, fail) => {
  const t = backend();
  const net = network();
  const logs = (["log", "warn", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
  await run(t, net);
  const heal = fail(net);
  vi.advanceTimersByTime(hour);
  await run(t, net);
  const body = await health(t);
  expect(body).toEqual({ ...allUp, [component]: "down" });
  const logged = JSON.stringify(logs.map((spy) => spy.mock.calls));
  if (net.keys === "accepted") expect(logged).toContain(`The ${component} health check could not`);
  for (const secret of ["provider text", "resend.dev", "re_synthetic", "storage unavailable", "eyJ", key])
    expect(logged).not.toContain(secret);
  heal();
  vi.advanceTimersByTime(6 * minute);
  // The first one after a failure can still miss what that run could not leave.
  await run(t, net);
  await run(t, net);
  expect(await health(t)).toEqual(allUp);
});

test("a record or file that is not what the run before left counts as lost", async () => {
  const t = backend();
  const net = network();
  vi.spyOn(console, "error").mockImplementation(() => {});
  await run(t, net);
  net.state.left = { ...net.state.left!, content: "other" };
  await run(t, net);
  expect(await health(t)).toEqual({ ...allUp, sync: "down", storage: "down" });
  await run(t, net);
  expect(await health(t)).toEqual(allUp);
});

test("a run that breaks as a whole over File Storage is repeated without it, and one whose answer got lost changes nothing", async () => {
  const t = backend();
  const net = network();
  await run(t, net);
  await call(t, net, "storage");
  expect(await health(t)).toEqual({ ...allUp, storage: "down" });
  await run(t, net);
  await run(t, net);
  expect(await health(t)).toEqual(allUp);
  // The page never got this one, so it no longer knows what is there.
  await tick(t, { before: net.state.left });
  net.state = {};
  await call(t, net);
  expect(await health(t)).toEqual(allUp);
});

test("a result older than three of its intervals is down", async () => {
  const t = backend();
  await run(t, network());
  // Results are a few milliseconds apart, so look a second to either side of each deadline.
  const start = Date.now();
  const at = (time: number) => (vi.setSystemTime(start + time), health(t));
  expect(await at(3 * minute - 1000)).toEqual(allUp);
  const stopped = { "sign-in": "down", sync: "down", storage: "down" };
  expect(await at(3 * minute + 1000)).toEqual({ ...allUp, ...stopped });
  expect(await at(3 * hour - 1000)).toMatchObject({ email: "up" });
  expect(await at(3 * hour + 1000)).toMatchObject({ email: "down" });
});

test("repeated and interrupted checks leave one record and one file, and no session, count or used allowance", async () => {
  const t = backend();
  const net = network();
  vi.spyOn(console, "error").mockImplementation(() => {});
  await signup(t);
  const before = await stored(t);
  for (const kind of ["append", "erase", "keep", "find", "remove"] as const) {
    const heal = failStorage(kind);
    net.keys = "refused";
    await run(t, net);
    heal();
  }
  net.keys = "accepted";
  await run(t, net);
  await run(t, net);
  // Besides what the next run looks for, only the results and the minutes with a run stay.
  await t.run(async ({ db }) => {
    const probes = (await db.query("operations").collect()).filter((row) => row.accountId === "health");
    expect(probes).toHaveLength(1);
    await db.delete(probes[0]._id);
    for (const row of await db.query("health").collect()) await db.delete(row._id);
    for (const row of await db.query("metrics").collect())
      if (row.name === "service.heartbeat_minutes") await db.delete(row._id);
  });
  const jobs = (rows: Awaited<ReturnType<typeof stored>>) => rows.slice(1);
  expect(jobs(await stored(t))).toEqual(jobs(before));
  expect(await t.run((ctx) => ctx.runQuery(components.auth.public.listSessions, { userId: "health" }))).toEqual([]);
  // Bytes a failed check could not delete go with every other orphan.
  vi.setSystemTime(Date.now() + graceMs + 1000);
  await t.mutation(internal.points.sweep, {});
  expect(await blobCount(t)).toBe(0);
});

test("a check message goes out once an hour, and every six minutes while email is down", async () => {
  const t = backend();
  const net = network();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const runs = async (count: number, every: number) => {
    const sent = net.mail.length;
    for (let i = 0; i < count; i++, vi.advanceTimersByTime(every * minute)) await call(t, net);
    return net.mail.slice(sent);
  };
  expect(await runs(12, 5)).toEqual(["delivered@resend.dev"]);
  net.resend = 500;
  // Each run tries twice before email counts as down.
  expect(await runs(12, 1)).toHaveLength(4);
  net.resend = 200;
  expect(await runs(12, 5)).toHaveLength(1);
  const minutes = await t.run(async ({ db }) =>
    (await db.query("metrics").collect()).filter((row) => row.name === "service.heartbeat_minutes"),
  );
  expect(minutes.reduce((sum, row) => sum + row.value, 0)).toBe(36);
});

test("a missing service address takes down sign-in and email, which need it, and no other check", async () => {
  const t = backend();
  const net = network();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("XENON_RP_ID", "");
  await run(t, net);
  expect(await health(t)).toEqual({ ...allUp, "sign-in": "down", email: "down" });
});

test("codes that keep failing bring one check forward, not one at every run", async () => {
  const t = backend();
  const net = network();
  await run(t, net);
  for (let i = 0; i < 10; i++, vi.advanceTimersByTime(5 * minute)) {
    for (let code = 0; code < 2; code++) await t.mutation(internal.health.codeFailed, {});
    await call(t, net);
  }
  expect(net.mail).toHaveLength(2);
  expect((await health(t)).email).toBe("degraded");
});

test("a check message whose answer is lost once leaves email up", async () => {
  const t = backend();
  const net = network();
  vi.spyOn(console, "error").mockImplementation(() => {});
  net.resend = "lost";
  await run(t, net);
  expect(net.mail).toHaveLength(2);
  expect((await health(t)).email).toBe("up");
});

test.each([
  ["that Resend refuses", "degraded", 429],
  ["that Resend does not answer", "degraded", "silent"],
  ["to addresses that cannot exist", "up", 422],
] as const)("two account codes in an hour %s leave email %s", async (_, state, answer) => {
  const t = backend();
  const net = network();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const session = await signup(t);
  await run(t, net);
  net.resend = answer;
  for (const user of ["alice", "bob"])
    await ok(post(t, "email/begin", { accountId: session.accountId, email: user + "@example.test" }, session.token));
  net.resend = 200;
  await run(t, net);
  expect((await health(t)).email).toBe(state);
  vi.advanceTimersByTime(hour);
  await run(t, net);
  expect((await health(t)).email).toBe("up");
});
