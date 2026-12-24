import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { beforeEach, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import * as authModule from "../convex/auth";
import { backend, ok, origin, passkey, post, rp, signup, type Backend } from "./backend";

beforeEach(() => {
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
});

const componentOf = {
  apple: "authApple",
  google: "authGoogle",
  github: "authGithub",
} as const;

type Provider = keyof typeof componentOf;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function encryptTicket(code: string, payload: unknown): string {
  const key = createHash("sha256").update(`convex-auth-ticket-payload:${code}`).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([iv, ct]).toString("base64url");
}

function providerPayload(provider: Provider, id: string) {
  if (provider === "github") {
    return {
      userInfoResponses: {
        user: { id: Number(id), login: "octocat", name: "Octo Cat", email: "octo@example.test" },
        emails: [{ email: "octo@example.test", primary: true, verified: true }],
      },
    };
  }
  return {
    claims: {
      sub: id,
      email: "user@example.test",
      email_verified: true,
      name: "Test User",
      picture: "https://example.test/avatar.png",
    },
  };
}

type ComponentDb = {
  insert: (table: string, doc: Record<string, unknown>) => Promise<unknown>;
  query: (table: string) => { collect: () => Promise<Array<Record<string, unknown>>> };
};

function runInComponent<T>(t: Backend, name: string, fn: (ctx: { db: ComponentDb }) => Promise<T>): Promise<T> {
  return (
    t as unknown as { runInComponent: (n: string, f: (ctx: { db: ComponentDb }) => Promise<T>) => Promise<T> }
  ).runInComponent(name, fn);
}

// Seeds a one-time OAuth ticket inside the real @convex-dev/auth provider
// component (exactly what its /oauth/<provider>/callback HTTP action writes).
async function issueTicket(t: Backend, provider: Provider, state: string, providerId: string) {
  const code = randomBytes(32).toString("base64url");
  const encryptedPayload = encryptTicket(code, providerPayload(provider, providerId));
  await runInComponent(t, componentOf[provider], async ({ db }) => {
    await db.insert("tickets", {
      stateHash: sha256Hex(state),
      ticketCodeHash: sha256Hex(code),
      expiresAt: Date.now() + 60_000,
      encryptedPayload,
    });
  });
  return code;
}

async function socialSignIn(t: Backend, provider: Provider, providerId: string) {
  const state = randomBytes(32).toString("base64url");
  const code = await issueTicket(t, provider, state, providerId);
  return post(t, "oauth/finish", { provider, code, state });
}

test.each(["apple", "google", "github"] as const)(
  "standalone %s sign-up creates a passkey-free account without storing PII and respects closed registration",
  async (provider) => {
    vi.stubEnv("XENON_REGISTRATION", undefined);
    const t = backend();
    expect((await socialSignIn(t, provider, "1001")).status).toBe(403);
    expect(await t.run(({ db }) => db.query("accounts").first())).toBeNull();

    vi.stubEnv("XENON_REGISTRATION", "true");
    const first = await ok(socialSignIn(t, provider, "1001"));
    expect(first).toEqual({
      accountId: expect.any(String),
      token: expect.any(String),
      expiresAt: expect.any(Number),
      renewAt: expect.any(Number),
      method: provider,
      scope: "manage",
    });

    const inv = await ok(post(t, "inventory", { accountId: first.accountId }, first.token));
    expect(inv).toMatchObject({
      accountId: first.accountId,
      passkeys: [],
      providers: [provider],
      email: false,
    });

    // No profile PII (email, name, login, avatar) reaches the accounts table or component table.
    const rawAccount = await t.run(({ db }) => db.query("accounts").unique());
    expect(JSON.stringify(rawAccount)).not.toMatch(/octocat|Octo|Test User|user@example|octo@example|avatar/);
    const rawProviderRows = await runInComponent(t, componentOf[provider], ({ db }) => db.query("accounts").collect());
    expect(rawProviderRows).toHaveLength(1);
    expect(JSON.stringify(rawProviderRows)).not.toMatch(/octocat|Octo|Test User|user@example|octo@example|avatar/);

    // Returning sign-in works even after registration closes.
    vi.stubEnv("XENON_REGISTRATION", "false");
    const again = await ok(socialSignIn(t, provider, "1001"));
    expect(again.accountId).toBe(first.accountId);
    expect(again.token).not.toBe(first.token);
  },
);

test("standalone social accounts use fresh proof for sensitive actions and refresh it via reauth", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const t = backend();
  const session = await ok(socialSignIn(t, "github", "4242"));
  const { accountId, token } = session;

  // Fresh social session can add a passkey or request account deletion.
  await ok(post(t, "delete/begin", { accountId }, token));

  // After 5 minutes, sensitive actions fail until re-authenticated.
  vi.setSystemTime(Date.now() + 300_001);
  expect((await post(t, "delete/begin", { accountId }, token)).status).toBe(401);

  // Another GitHub identity cannot re-authenticate this account.
  const wrongState = randomBytes(32).toString("base64url");
  const wrongCode = await issueTicket(t, "github", wrongState, "9999");
  expect(
    (
      await post(
        t,
        "oauth/finish",
        { provider: "github", code: wrongCode, state: wrongState, mode: "reauth", accountId },
        token,
      )
    ).status,
  ).toBe(401);

  // Re-authenticating with the owning GitHub identity restores fresh proof.
  const state = randomBytes(32).toString("base64url");
  const code = await issueTicket(t, "github", state, "4242");
  const refreshed = await ok(
    post(t, "oauth/finish", { provider: "github", code, state, mode: "reauth", accountId }, token),
  );
  expect(refreshed.accountId).toBe(accountId);
  await ok(post(t, "delete/begin", { accountId }, refreshed.token));
});

// The email/finish route opens its session through this mutation once the code checks out.
const emailSession = (t: Backend, accountId: string) => t.mutation(internal.auth.openEmailSession, { accountId });

// Eight email sessions, each expiring a second after the one before.
async function fillWithEmail(t: Backend, accountId: string) {
  const sessions: Array<{ token: string }> = [];
  for (let i = 0; i < 8; i++) {
    vi.setSystemTime(Date.now() + 1000);
    const opened = await emailSession(t, accountId);
    if (typeof opened === "string") throw Error(opened);
    sessions.push(opened);
  }
  return sessions;
}

test("at the session limit a strong sign-in replaces the email session closest to expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const t = backend();
  const { accountId, expiresAt } = await ok(socialSignIn(t, "github", "4242"));
  vi.setSystemTime(expiresAt);
  const emails = await fillWithEmail(t, accountId);
  const live = (n: number) => post(t, "inventory", { accountId }, emails[n].token);
  expect(await emailSession(t, accountId)).toBe("capacity");

  const state = randomBytes(32).toString("base64url");
  const code = await issueTicket(t, "github", state, "4242");
  const reauth = await ok(
    post(t, "oauth/finish", { provider: "github", code, state, mode: "reauth", accountId }, emails[7].token),
  );
  expect((await live(0)).status).toBe(401);
  await ok(live(1));
  // Seven email sessions and one strong one still refuse another email session.
  expect(await emailSession(t, accountId)).toBe("capacity");

  expect((await ok(socialSignIn(t, "github", "4242"))).method).toBe("github");
  expect((await live(1)).status).toBe(401);
  await ok(live(2));

  const start = await ok(post(t, "passkeys/begin", { accountId }, reauth.token));
  const respond = passkey();
  await ok(post(t, "finish", respond(start.challenge)));
  const login = await ok(post(t, "begin", { purpose: "login" }));
  expect((await ok(post(t, "finish", respond(login.challenge, start.user.id)))).method).toBe("passkey");
  expect((await live(2)).status).toBe(401);
  await ok(live(3));
});

test("eight strong sessions refuse another sign-in of any kind", async () => {
  const t = backend();
  const { accountId, respond, userHandle } = await signup(t);
  const login = async () =>
    post(t, "finish", respond((await ok(post(t, "begin", { purpose: "login" }))).challenge, userHandle));
  for (let i = 1; i < 8; i++) await ok(login());
  const refused = await login();
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "capacity" });
  expect(await emailSession(t, accountId)).toBe("capacity");
});

test("linking, conflict rejection, unlinking, and last-method protection across social and passkeys", async () => {
  const t = backend();
  const first = await ok(socialSignIn(t, "google", "g-1"));
  const other = await signup(t);

  // Cannot unlink the last strong sign-in method.
  const lastErr = await post(t, "oauth/remove", { accountId: first.accountId, provider: "google" }, first.token);
  expect(lastErr.status).toBe(409);
  expect(await lastErr.json()).toEqual({ error: "last" });

  // A second identity of an already-linked provider cannot be linked invisibly.
  const dupState = randomBytes(32).toString("base64url");
  const dupCode = await issueTicket(t, "google", dupState, "g-2");
  const dupResp = await post(
    t,
    "oauth/finish",
    { provider: "google", code: dupCode, state: dupState, mode: "link", accountId: first.accountId },
    first.token,
  );
  expect(dupResp.status).toBe(409);
  expect(await dupResp.json()).toEqual({ error: "conflict" });
  expect(await runInComponent(t, "authGoogle", ({ db }) => db.query("accounts").collect())).toHaveLength(1);
  vi.stubEnv("XENON_REGISTRATION", "false");
  expect((await socialSignIn(t, "google", "g-2")).status).toBe(403);
  vi.stubEnv("XENON_REGISTRATION", "true");

  // Link GitHub to the Google account.
  const linkState = randomBytes(32).toString("base64url");
  const linkCode = await issueTicket(t, "github", linkState, "777");
  expect(
    await ok(
      post(
        t,
        "oauth/finish",
        { provider: "github", code: linkCode, state: linkState, mode: "link", accountId: first.accountId },
        first.token,
      ),
    ),
  ).toEqual({});

  // Another account cannot hijack the already-linked GitHub identity.
  const hijackState = randomBytes(32).toString("base64url");
  const hijackCode = await issueTicket(t, "github", hijackState, "777");
  expect(
    (
      await post(
        t,
        "oauth/finish",
        { provider: "github", code: hijackCode, state: hijackState, mode: "link", accountId: other.accountId },
        other.token,
      )
    ).status,
  ).toBe(409);

  // Now unlinking Google succeeds because GitHub remains, and adding a passkey lets GitHub be removed too.
  expect(await ok(post(t, "oauth/remove", { accountId: first.accountId, provider: "google" }, first.token))).toEqual(
    {},
  );
  expect((await ok(post(t, "inventory", { accountId: first.accountId }, first.token))).providers).toEqual(["github"]);

  const start = await ok(post(t, "passkeys/begin", { accountId: first.accountId }, first.token));
  await ok(post(t, "finish", passkey()(start.challenge)));
  expect(await ok(post(t, "oauth/remove", { accountId: first.accountId, provider: "github" }, first.token))).toEqual(
    {},
  );
  expect((await ok(post(t, "inventory", { accountId: first.accountId }, first.token))).providers).toEqual([]);
});

test("disconnecting a provider ends every other session of the account and keeps the caller's", async () => {
  const t = backend();
  const owner = await ok(socialSignIn(t, "google", "g-1"));
  const { accountId } = owner;
  const state = randomBytes(32).toString("base64url");
  const code = await issueTicket(t, "github", state, "777");
  await ok(post(t, "oauth/finish", { provider: "github", code, state, mode: "link", accountId }, owner.token));
  const viaGithub = await ok(socialSignIn(t, "github", "777"));
  const email = await emailSession(t, accountId);
  if (typeof email === "string") throw Error(email);

  expect(await ok(post(t, "oauth/remove", { accountId, provider: "github" }, owner.token))).toEqual({});
  expect((await post(t, "inventory", { accountId }, viaGithub.token)).status).toBe(401);
  expect((await post(t, "delete/begin", { accountId }, viaGithub.token)).status).toBe(401);
  expect((await post(t, "inventory", { accountId }, email.token)).status).toBe(401);
  await ok(post(t, "delete/begin", { accountId }, owner.token));
});

test("deleting a social account removes its provider links from @convex-dev/auth components", async () => {
  const t = backend();
  const session = await ok(socialSignIn(t, "apple", "apple-sub-1"));
  const { confirmation } = await ok(post(t, "delete/begin", { accountId: session.accountId }, session.token));
  await ok(post(t, "delete/finish", { accountId: session.accountId, confirmation }, session.token));

  expect((await post(t, "inventory", { accountId: session.accountId }, session.token)).status).toBe(401);
  const rows = await runInComponent(t, "authApple", ({ db }) => db.query("accounts").collect());
  expect(rows).toEqual([]);
});

test("refresh is not an account route", async () => {
  const t = backend();
  const refresh = await post(t, "refresh", { refreshToken: "r".repeat(43) });
  const unknown = await post(t, "unknown", { refreshToken: "r".repeat(43) });
  // The router echoes the path in its 404 body.
  expect({ status: refresh.status, body: (await refresh.text()).replace("/refresh", "/unknown") }).toEqual({
    status: unknown.status,
    body: await unknown.text(),
  });
});

test("auth module exports no public Convex functions", () => {
  const publicExports = Object.entries(authModule).filter(([, value]) => {
    const fn = value as { isPublic?: unknown } | null;
    return fn !== null && typeof fn === "object" && fn.isPublic === true;
  });
  expect(publicExports).toEqual([]);
});

test("oauth/begin enforces origin, rejects disabled providers without writing rows, and starts enabled providers", async () => {
  const t = backend();
  expect(
    (await post(t, "oauth/begin", { provider: "github", redirectTo: "https://evil.example.test/sign-in" })).status,
  ).toBe(401);

  // Disabled provider returns 503 unavailable without inserting any authorizationRequests row.
  const disabled = await post(t, "oauth/begin", { provider: "github", redirectTo: `${origin}/sign-in` });
  expect(disabled.status).toBe(503);
  expect(await disabled.json()).toEqual({ error: "unavailable" });
  expect(await runInComponent(t, "authGithub", ({ db }) => db.query("authorizationRequests").collect())).toEqual([]);

  // With provider credentials configured, oauth/begin returns the authorization redirect.
  vi.stubEnv("AUTH_GITHUB_CLIENT_ID", "gh-client");
  vi.stubEnv("AUTH_GITHUB_CLIENT_SECRET", "gh-secret");
  vi.stubEnv("CLIENT_ID", "gh-client");
  const started = await ok(post(t, "oauth/begin", { provider: "github", redirectTo: `${origin}/sign-in` }));
  expect(started.redirect).toMatch(/^https:\/\/github\.com\/login\/oauth\/authorize\?/);
  expect(started.state).toEqual(expect.any(String));
});

test("methods lists only the sign-in methods this deployment has configured", async () => {
  const t = backend();
  const methods = (from = origin) =>
    t.fetch("/api/xenon/v1/accounts/methods", { method: "GET", headers: { Origin: from } });
  expect(await ok(methods())).toEqual({ email: false, providers: [] });
  expect((await methods("https://evil.example.test")).status).toBe(401);

  // The documented setup defines every AUTH_* variable, empty for an unused provider.
  vi.stubEnv("AUTH_APPLE_CLIENT_ID", "");
  vi.stubEnv("AUTH_GOOGLE_CLIENT_ID", "google-client");
  vi.stubEnv("AUTH_GOOGLE_CLIENT_SECRET", "");
  vi.stubEnv("AUTH_GITHUB_CLIENT_ID", "gh-client");
  vi.stubEnv("AUTH_GITHUB_CLIENT_SECRET", "gh-secret");
  vi.stubEnv("XENON_RESEND_API_KEY", "re_synthetic");
  vi.stubEnv("XENON_EMAIL_FROM", "Xenon <codes@example.test>");
  expect(await ok(methods())).toEqual({ email: false, providers: ["github"] });
  vi.stubEnv("XENON_EMAIL_KEYS", "1:" + "k".repeat(43));
  expect(await ok(methods())).toEqual({ email: true, providers: ["github"] });
});

test("oauth/begin requests only the scope that carries each provider's account ID", async () => {
  for (const provider of ["APPLE", "GOOGLE", "GITHUB"])
    for (const part of ["CLIENT_ID", "CLIENT_SECRET", "TEAM_ID", "KEY_ID", "PRIVATE_KEY"])
      vi.stubEnv(`AUTH_${provider}_${part}`, "configured");
  vi.stubEnv("CLIENT_ID", "client");
  const t = backend();
  const requested: Record<string, unknown> = {};
  for (const provider of ["apple", "google", "github"] as const) {
    const started = await ok(post(t, "oauth/begin", { provider, redirectTo: `${origin}/sign-in` }));
    const query = new URL(started.redirect).searchParams;
    requested[provider] = { scope: query.get("scope"), responseMode: query.get("response_mode") };
  }
  // Apple gets no scope parameter at all, and still posts its callback.
  expect(requested).toEqual({
    apple: { scope: null, responseMode: "form_post" },
    google: { scope: "openid", responseMode: null },
    github: { scope: "user:email", responseMode: null },
  });
});
