import { randomUUID } from "node:crypto";
import { beforeEach, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { backend, hexOf, ok, origin, post, rp, secret, signup, type Backend } from "./backend";

beforeEach(() => {
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
});

const extension = "chrome-extension://" + "a".repeat(32);
type Session = { accountId: string; token: string };

const authorize = (t: Backend, { accountId, token }: Session, verifier: string) =>
  post(t, "handoff/begin", { accountId, verifier }, token);
const redeem = (t: Backend, value: string) =>
  post(t, "handoff/finish", { secret: value }, undefined, { Origin: extension });
async function handoff(t: Backend, session: Session) {
  const value = secret();
  await ok(authorize(t, session, hexOf(value)));
  return redeem(t, value);
}

test("the portal authorizes a client's secret by its hash, and the client redeems it once", async () => {
  const t = backend();
  const owner = await signup(t);
  const value = secret();
  expect(await ok(authorize(t, owner, hexOf(value)))).toEqual({});
  // The hash is all the page ever held. It opens nothing.
  expect((await redeem(t, hexOf(value))).status).toBe(401);
  expect((await redeem(t, secret())).status).toBe(401);

  const client = await ok(redeem(t, value));
  expect(client).toEqual({
    accountId: owner.accountId,
    token: expect.any(String),
    expiresAt: expect.any(Number),
    method: "handoff",
    scope: "manage",
  });
  expect(client.token).not.toBe(owner.token);
  expect((await redeem(t, value)).status).toBe(401);

  // Signing the client out leaves the portal signed in.
  await ok(post(t, "logout", { accountId: owner.accountId }, client.token, { Origin: extension }));
  await ok(post(t, "inventory", { accountId: owner.accountId }, owner.token));
});

test("a handed-off session claims the vault but never counts as strong or authorizes another client", async () => {
  const t = backend();
  const client = await ok(handoff(t, await signup(t)));
  const { accountId, token } = client;
  const device = { publicKey: "B" + "A".repeat(86), verifier: hexOf(secret()) };
  const kit = { kitId: secret(), verifier: hexOf(secret()), wrap: "sealed" };
  const { deviceId } = await ok(post(t, "vault/initialize", { accountId, device, kit }, token, { Origin: extension }));

  for (const [path, body] of [
    ["handoff/begin", { verifier: hexOf(secret()) }],
    ["passkeys/begin", {}],
    ["devices/revoke", { deviceId }],
    ["reset/begin", {}],
    ["delete/begin", {}],
  ] as const)
    expect([path, (await post(t, path, { accountId, ...body }, token)).status]).toEqual([path, 401]);
});

test("a grant ends after two minutes, with the session that gave it, and never replaces another", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const t = backend();
  const owner = await signup(t);
  const [late, orphan, held] = [secret(), secret(), secret()];

  await ok(authorize(t, owner, hexOf(late)));
  vi.setSystemTime(Date.now() + 120_001);
  expect((await redeem(t, late)).status).toBe(401);

  await ok(authorize(t, owner, hexOf(held)));
  const other = await signup(t);
  expect((await authorize(t, other, hexOf(held))).status).toBe(401);
  expect((await ok(redeem(t, held))).accountId).toBe(owner.accountId);

  await ok(authorize(t, owner, hexOf(orphan)));
  await ok(post(t, "logout", { accountId: owner.accountId }, owner.token));
  expect((await redeem(t, orphan)).status).toBe(401);
});

test("a grant needs a live session of the named account and a well-formed hash", async () => {
  const t = backend();
  const [owner, other] = [await signup(t), await signup(t)];
  const verifier = hexOf(secret());
  for (const refused of [
    authorize(t, { accountId: owner.accountId, token: other.token }, verifier),
    authorize(t, { accountId: owner.accountId, token: "invalid" }, verifier),
    authorize(t, owner, verifier.toUpperCase()),
    authorize(t, owner, verifier.slice(1)),
    post(t, "handoff/begin", { ...owner, verifier }, owner.token),
  ])
    expect((await refused).status).toBe(401);
  expect(await t.run(({ db }) => db.query("passkeyCeremonies").first())).toBeNull();
});

test("at the session limit a strong sign-in replaces a handed-off session, and a handoff replaces none", async () => {
  const t = backend();
  const owner = await signup(t);
  const clients: Session[] = [];
  for (let i = 1; i < 8; i++) clients.push(await ok(handoff(t, owner)));
  const refused = await handoff(t, owner);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "capacity" });
  expect(await t.mutation(internal.auth.openEmailSession, { accountId: owner.accountId })).toBe("capacity");

  const { challenge } = await ok(post(t, "begin", { purpose: "login" }));
  expect((await ok(post(t, "finish", owner.respond(challenge, owner.userHandle)))).method).toBe("passkey");
  const live = await Promise.all(clients.map((c) => post(t, "inventory", { accountId: c.accountId }, c.token)));
  expect(live.filter((reply) => reply.status === 200)).toHaveLength(6);
});

test("extension origins reach only the paths an installed client calls", async () => {
  const t = backend();
  const { accountId, token } = await signup(t);
  const call = (path: string, from: string, method = "OPTIONS") =>
    t.fetch("/api/xenon/v1/accounts/" + path, { method, headers: { Origin: from } });

  for (const from of [extension, "moz-extension://" + randomUUID(), "safari-web-extension://" + randomUUID()]) {
    for (const path of [
      "handoff/finish",
      "inventory",
      "logout",
      "vault/initialize",
      "recovery/begin",
      "recovery/finish",
      "pairing/begin",
    ]) {
      const preflight = await call(path, from);
      expect([path, preflight.status]).toEqual([path, 204]);
      expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(from);
      expect(preflight.headers.get("Vary")).toBe("Origin");
    }
    for (const path of ["begin", "finish", "email/begin", "oauth/begin", "handoff/begin", "devices/revoke"]) {
      const refused = await call(path, from);
      expect([path, refused.status]).toEqual([path, 401]);
      expect(refused.headers.has("Access-Control-Allow-Origin")).toBe(false);
    }
    expect((await call("methods", from, "GET")).status).toBe(401);
  }
  const reply = await post(t, "inventory", { accountId }, token, { Origin: extension });
  expect(reply.headers.get("Access-Control-Allow-Origin")).toBe(extension);
  for (const from of ["null", "https://elsewhere.example.test", "chrome-extension://a.example.test", "extension://a"])
    expect([from, (await call("inventory", from)).status]).toEqual([from, 401]);
  expect((await call("inventory", origin)).headers.get("Access-Control-Allow-Origin")).toBe(origin);
});
