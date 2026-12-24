import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { beforeEach, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import * as accounts from "../convex/accounts";
import { colors } from "../convex/message";
import { digest } from "../convex/policy";
import { backend, handlers, ok, post, rp, signup, stored, type Backend } from "./backend";

type Session = { accountId: string; token: string };
const key = () => randomBytes(32).toString("base64url");
const alice = "alice@example.test";
const bob = "bob@example.test";

beforeEach(() => {
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
  vi.stubEnv("XENON_EMAIL_KEYS", "1:" + key());
  vi.stubEnv("XENON_RESEND_API_KEY", "re_synthetic");
  vi.stubEnv("XENON_EMAIL_FROM", "Xenon Account <account@example.test>");
});

// Fake Resend transport. It records the message before an optional failure,
// which models delivery with an unknown outcome. No real mail is sent.
function mailbox() {
  const sent: Array<{ to: string; code: string; message: Record<string, unknown> }> = [];
  const box = { sent, failure: undefined as undefined | "throw" | "status" | "body" };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(String(url)).toBe("https://api.resend.com/emails");
    const message = JSON.parse(String(init!.body));
    sent.push({ to: message.to[0], code: /\b(\d{6})\b/.exec(message.text)![1], message });
    if (box.failure === "throw") throw Error("synthetic timeout for " + message.to[0]);
    const cancel = () => {
      throw Error("synthetic broken answer for " + message.to[0]);
    };
    const body = box.failure === "body" ? new ReadableStream({ cancel }) : JSON.stringify({ error: message.to[0] });
    return new Response(body, { status: box.failure ? 500 : 200 });
  });
  return box;
}
type Box = ReturnType<typeof mailbox>;
const last = (box: Box) => box.sent.at(-1)!.code;

function begin(t: Backend, address: string, session?: Session) {
  return post(
    t,
    "email/begin",
    session ? { accountId: session.accountId, email: address } : { email: address },
    session?.token,
  );
}

function finish(t: Backend, challenge: string, code: string, session?: Session) {
  const body = { challenge, code, ...(session && { accountId: session.accountId }) };
  return post(t, "email/finish", body, session?.token);
}

async function attach(t: Backend, box: Box, session: Session, address = alice) {
  const { challenge } = await ok(begin(t, address, session));
  return finish(t, challenge, last(box), session);
}

async function emailLogin(t: Backend, box: Box, address = alice) {
  const { challenge } = await ok(begin(t, address));
  return finish(t, challenge, last(box));
}

async function passkeyLogin(t: Backend, account: Awaited<ReturnType<typeof signup>>) {
  const options = await ok(post(t, "begin", { purpose: "login" }));
  return ok(post(t, "finish", account.respond(options.challenge, account.accountId))) as Promise<Session>;
}

const rows = (t: Backend) => t.run(({ db }) => db.query("emails").collect());

test("a code arrives as text, HTML and a machine-readable header, with nothing to follow, load or track", async () => {
  const t = backend();
  const box = mailbox();
  await ok(attach(t, box, await signup(t)));
  const { code, message } = box.sent[0];
  expect(message).toEqual({
    from: "Xenon Account <account@example.test>",
    to: [alice],
    subject: "Your Xenon Account code",
    headers: { "One-Time-Code": `code=${code}; origin=${rp}`, "X-Entity-Ref-ID": expect.any(String) },
    text: expect.stringContaining(`code is ${code}.`),
    html: expect.stringContaining(`>${code}</p>`),
    attachments: [
      {
        filename: "logo.png",
        content_type: "image/png",
        content_id: "logo",
        content: expect.stringMatching(/^iVBORw0KGgo/),
      },
    ],
  });
  expect(message.text).not.toMatch(/https?:/);
  expect(message.html).not.toMatch(/\/\/|href|url\(|<script/i);
  // Gmail drops the whole style attribute of a line that holds a color or property it does not know.
  expect(message.html).not.toMatch(/style="[^"]*(rgb|user-select)/);
  expect(String(message.html).match(/src="[^"]*"/g)).toEqual(['src="cid:logo"']);
  await ok(begin(t, alice));
  const refs = box.sent.map((mail) => (mail.message.headers as Record<string, string>)["X-Entity-Ref-ID"]);
  expect(new Set(refs).size).toBe(2);
});

test("the message's colors are the design package's", () => {
  const css = readFileSync(createRequire(import.meta.url).resolve("@xenonbrowser/design/styles/tokens.css"), "utf8");
  for (const [theme, tokens] of Object.entries({ "app-light": colors.light, "app-dark-auto": colors.dark })) {
    const block = css.split(`theme-block:${theme}:start`)[1].split(`theme-block:${theme}:end`)[0];
    const { tint, ...copied } = tokens;
    for (const [name, value] of Object.entries(copied)) expect(block).toContain(`--xn-color-${name}: ${value};`);
    // The tint is the translucent accent as it looks on the surface.
    const [, rgb, alpha] = /--xn-color-accent-subtle: rgb\(([\d ]+) \/ ([\d.]+)\);/.exec(block)!;
    const surface = tokens.surface.match(/\w\w/g)!.map((hex) => parseInt(hex, 16));
    const mixed = rgb.split(" ").map((c, i) => Math.round(+c * +alpha + surface[i] * (1 - +alpha)));
    expect(tint).toBe("#" + mixed.map((c) => c.toString(16).padStart(2, "0")).join(""));
  }
});

test("an address verified at signup signs in to the same account on another device", async () => {
  const t = backend();
  const box = mailbox();
  const owner = await signup(t);
  expect(await ok(attach(t, box, owner))).toEqual({});
  expect(box.sent).toMatchObject([{ to: alice }]);
  const other = await ok(emailLogin(t, box, "  Alice@Example.TEST "));
  expect(other).toEqual({
    accountId: owner.accountId,
    token: expect.any(String),
    expiresAt: expect.any(Number),
    method: "email",
    scope: "manage",
  });
  expect(await ok(post(t, "inventory", { accountId: owner.accountId }, other.token))).toMatchObject({ email: true });
});

test("email-free and email signups keep the same account capabilities", async () => {
  const t = backend();
  const box = mailbox();
  const [plain, verified] = [await signup(t), await signup(t)];
  await ok(attach(t, box, verified));
  const inventory = async (account: Session) => {
    const session = await passkeyLogin(t, account as Awaited<ReturnType<typeof signup>>);
    const { accountId, email, passkeys, ...rest } = await ok(
      post(t, "inventory", { accountId: account.accountId }, session.token),
    );
    expect(accountId).toBe(account.accountId);
    expect(passkeys).toHaveLength(1);
    return { email, rest };
  };
  const [a, b] = [await inventory(plain), await inventory(verified)];
  expect([a.email, b.email]).toEqual([false, true]);
  expect(a.rest).toEqual(b.rest);
  expect(await ok(attach(t, box, plain, bob))).toEqual({});
});

test("known and unknown addresses get the same responses and only the owner receives a code", async () => {
  const t = backend();
  const box = mailbox();
  await ok(attach(t, box, await signup(t)));
  box.sent.length = 0;
  const replies = [];
  for (const address of [alice, "alice+tag@example.test", "a.lice@example.test", "nobody@example.test"]) {
    const response = await begin(t, address);
    replies.push({ status: response.status, keys: Object.keys(await response.clone().json()).sort() });
    const { challenge } = await response.json();
    const refusal = await finish(t, challenge, "000000");
    replies.push({ status: refusal.status, body: await refusal.json() });
  }
  expect(new Set(replies.map((r) => JSON.stringify(r))).size).toBe(2);
  expect(replies[0]).toEqual({ status: 200, keys: ["challenge", "expiresAt"] });
  expect(box.sent.map((m) => m.to)).toEqual([alice]);
});

test("a spent code counts against its address until expiry, so an address gets at most fifteen wrong guesses", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const t = backend();
  const box = mailbox();
  await ok(attach(t, box, await signup(t)));
  const challenges = () => t.run(({ db }) => db.query("emailChallenges").collect());
  const guess = async (response: Response, count: number) => {
    const { challenge, expiresAt } = await ok(Promise.resolve(response));
    const code = last(box);
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, "0");
    for (let i = 0; i < count; i++) expect((await finish(t, challenge, wrong)).status).toBe(401);
    return { challenge, code, expiresAt: expiresAt as number };
  };
  let wrongGuesses = 0;
  let expiresAt = 0;
  for (let cycle = 0; cycle < 10; cycle++) {
    const response = await begin(t, alice);
    if (response.status === 429) break;
    const spent = await guess(response, 5);
    wrongGuesses += 5;
    expiresAt = spent.expiresAt;
    expect((await finish(t, spent.challenge, spent.code)).status).toBe(401);
  }
  expect(wrongGuesses).toBe(15);
  expect(await challenges()).toHaveLength(3);
  vi.setSystemTime(expiresAt);
  await t.mutation(internal.accounts.sweep, {});
  expect(await challenges()).toEqual([]);
  const within = await guess(await begin(t, alice), 4);
  expect((await ok(finish(t, within.challenge, within.code))).method).toBe("email");
  expect(await challenges()).toEqual([]);
});

test("an address has at most three live codes whether or not it is known", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const t = backend();
  const box = mailbox();
  await ok(attach(t, box, await signup(t)));
  let expiresAt = 0;
  for (const address of [alice, "nobody@example.test"]) {
    for (let i = 0; i < 3; i++) expiresAt = (await ok(begin(t, address))).expiresAt;
    expect((await begin(t, address)).status).toBe(429);
  }
  vi.setSystemTime(expiresAt);
  await ok(begin(t, alice));
});

test("an account attaching addresses has at most three live codes", async () => {
  const t = backend();
  const box = mailbox();
  const owner = await signup(t);
  for (const name of ["one", "two", "three"]) await ok(begin(t, name + "@example.test", owner));
  expect((await begin(t, "four@example.test", owner)).status).toBe(429);
  expect(box.sent).toHaveLength(3);
});

test("a code works once and expires after ten minutes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const t = backend();
  const box = mailbox();
  await ok(attach(t, box, await signup(t)));
  const used = await ok(begin(t, alice));
  const code = last(box);
  await ok(finish(t, used.challenge, code));
  expect((await finish(t, used.challenge, code)).status).toBe(401);
  const late = await ok(begin(t, alice));
  vi.setSystemTime(late.expiresAt);
  expect((await finish(t, late.challenge, last(box))).status).toBe(401);
});

test.each(["throw", "status", "body"] as const)(
  "ambiguous delivery (%s) is logged and keeps the response and both delivered codes usable",
  async (failure) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = backend();
    const box = mailbox();
    const owner = await signup(t);
    await ok(attach(t, box, owner));
    box.failure = failure;
    const first = await ok(begin(t, alice));
    const firstCode = last(box);
    const retry = await ok(begin(t, alice));
    expect(log.mock.calls).toEqual(Array(2).fill([expect.stringContaining("account code")]));
    expect(Object.keys(retry).sort()).toEqual(["challenge", "expiresAt"]);
    expect((await ok(finish(t, retry.challenge, last(box)))).accountId).toBe(owner.accountId);
    expect((await ok(finish(t, first.challenge, firstCode))).accountId).toBe(owner.accountId);
  },
);

test("an email session can neither change nor remove the address", async () => {
  const t = backend();
  const box = mailbox();
  await ok(attach(t, box, await signup(t)));
  const session = (await ok(emailLogin(t, box))) as Session;
  expect((await begin(t, bob, session)).status).toBe(401);
  expect((await post(t, "email/remove", { accountId: session.accountId }, session.token)).status).toBe(401);
  expect(box.sent.map((m) => m.to)).toEqual([alice, alice]);
  expect(await rows(t)).toHaveLength(1);
});

test("a passkey session older than five minutes cannot change the address", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const t = backend();
  const box = mailbox();
  const owner = await signup(t);
  const { challenge } = await ok(begin(t, alice, owner));
  vi.setSystemTime(Date.now() + 300_000);
  expect((await finish(t, challenge, last(box), owner)).status).toBe(401);
  expect((await begin(t, alice, owner)).status).toBe(401);
  expect(await ok(attach(t, box, await passkeyLogin(t, owner)))).toEqual({});
});

test("changing the address replaces the previous lookup", async () => {
  const t = backend();
  const box = mailbox();
  const owner = await signup(t);
  await ok(attach(t, box, owner));
  await ok(attach(t, box, owner, bob));
  expect(await rows(t)).toHaveLength(1);
  const sent = box.sent.length;
  const { challenge } = await ok(begin(t, alice));
  expect(box.sent).toHaveLength(sent);
  expect((await finish(t, challenge, "000000")).status).toBe(401);
  expect((await ok(emailLogin(t, box, bob))).accountId).toBe(owner.accountId);
});

test("an address linked to one account cannot be verified for another", async () => {
  const t = backend();
  const box = mailbox();
  const first = await signup(t);
  await ok(attach(t, box, first));
  const second = await signup(t);
  const conflict = await attach(t, box, second);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ error: "conflict" });
  expect((await ok(emailLogin(t, box))).accountId).toBe(first.accountId);
});

test("removing the address keeps passkey sign-in and ends email lookup", async () => {
  const t = backend();
  const box = mailbox();
  const owner = await signup(t);
  await ok(attach(t, box, owner));
  expect(await ok(post(t, "email/remove", { accountId: owner.accountId }, owner.token))).toEqual({});
  expect(await rows(t)).toEqual([]);
  const session = await passkeyLogin(t, owner);
  expect(await ok(post(t, "inventory", { accountId: owner.accountId }, session.token))).toMatchObject({ email: false });
  const sent = box.sent.length;
  await ok(begin(t, alice));
  expect(box.sent).toHaveLength(sent);
});

test("deleting an account removes its lookup and invalidates its pending codes", async () => {
  const t = backend();
  const box = mailbox();
  const owner = await signup(t);
  await ok(attach(t, box, owner));
  const pending = await ok(begin(t, bob, owner));
  const login = await ok(begin(t, alice));
  const codes = box.sent.slice(-2).map((m) => m.code);
  const { accountId, token } = owner;
  const { confirmation } = await ok(post(t, "delete/begin", { accountId }, token));
  await ok(post(t, "delete/finish", { accountId, confirmation }, token));
  expect(await rows(t)).toEqual([]);
  expect((await finish(t, pending.challenge, codes[0], owner)).status).toBe(401);
  expect((await finish(t, login.challenge, codes[1])).status).toBe(401);
});

// The route checks the code and opens the session in two transactions, so a
// deletion can commit between them.
test("a code checked while its account is deleted opens no session and leaves no lookup", async () => {
  vi.useFakeTimers();
  const t = backend();
  const box = mailbox();
  const owner = await signup(t);
  await ok(attach(t, box, owner));
  // A newer lookup key makes the check add a fingerprint for the account.
  vi.stubEnv("XENON_EMAIL_KEYS", "2:" + key() + "," + process.env.XENON_EMAIL_KEYS);
  const { challenge } = await ok(begin(t, alice));
  const checked = await t.mutation(internal.email.verify, {
    digest: await digest(challenge),
    verifier: await digest(challenge + ":" + last(box)),
  });
  expect(checked).toEqual({ accountId: owner.accountId });
  expect(await rows(t)).toHaveLength(2);
  const { accountId, token } = owner;
  const { confirmation } = await ok(post(t, "delete/begin", { accountId }, token));
  await ok(post(t, "delete/finish", { accountId, confirmation }, token));
  const open = () => t.mutation(internal.auth.openEmailSession, { accountId });
  expect(await open()).toBe("denied");
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(await open()).toBe("denied");
  expect(await rows(t)).toEqual([]);
  expect(await t.run(({ db }) => db.query("sessionProofs").collect())).toEqual([]);
});

test("rotation re-keys at email sign-in and retiring the old key purges what remains", async () => {
  const t = backend();
  const box = mailbox();
  const old = process.env.XENON_EMAIL_KEYS!;
  const [first, second] = [await signup(t), await signup(t)];
  await ok(attach(t, box, first));
  await ok(attach(t, box, second, bob));
  const next = "2:" + key();
  vi.stubEnv("XENON_EMAIL_KEYS", next + "," + old);
  await ok(emailLogin(t, box));
  expect((await rows(t)).map((r) => [r.accountId === first.accountId, r.keyVersion]).sort()).toEqual([
    [false, 1],
    [true, 1],
    [true, 2],
  ]);
  vi.stubEnv("XENON_EMAIL_KEYS", next);
  await t.mutation(internal.accounts.sweep, {});
  expect(await rows(t)).toEqual([expect.objectContaining({ accountId: first.accountId, keyVersion: 2 })]);
  expect((await ok(emailLogin(t, box))).accountId).toBe(first.accountId);
  const sent = box.sent.length;
  await ok(begin(t, bob));
  expect(box.sent).toHaveLength(sent);
});

test("codes issued before a rotation still find the re-keyed address", async () => {
  const t = backend();
  const box = mailbox();
  const owner = await signup(t);
  await ok(attach(t, box, owner));
  const rival = await signup(t);
  const login = await ok(begin(t, alice));
  const loginCode = last(box);
  const claim = await ok(begin(t, alice, rival));
  const claimCode = last(box);
  vi.stubEnv("XENON_EMAIL_KEYS", "2:" + key() + "," + process.env.XENON_EMAIL_KEYS);
  await ok(emailLogin(t, box));
  expect((await ok(finish(t, login.challenge, loginCode))).accountId).toBe(owner.accountId);
  expect((await finish(t, claim.challenge, claimCode, rival)).status).toBe(409);
});

test("disabling mail keeps fingerprints while a lookup key is retired", async () => {
  const t = backend();
  const box = mailbox();
  const owner = await signup(t);
  await ok(attach(t, box, owner));
  const old = process.env.XENON_EMAIL_KEYS!;
  const next = "2:" + key();
  vi.stubEnv("XENON_RESEND_API_KEY", undefined);
  vi.stubEnv("XENON_EMAIL_KEYS", next);
  await t.mutation(internal.accounts.sweep, {});
  expect(await rows(t)).toHaveLength(1);
  vi.stubEnv("XENON_RESEND_API_KEY", "re_synthetic");
  vi.stubEnv("XENON_EMAIL_KEYS", next + "," + old);
  expect((await ok(emailLogin(t, box))).accountId).toBe(owner.accountId);
});

test.each([
  ["XENON_EMAIL_KEYS", undefined],
  ["XENON_EMAIL_KEYS", "1:short"],
  ["XENON_EMAIL_KEYS", "1:" + key() + ",2:" + key()],
  ["XENON_RESEND_API_KEY", undefined],
  ["XENON_EMAIL_FROM", undefined],
])("email is unavailable when %s is %s and keeps lookups and passkeys", async (name, value) => {
  const t = backend();
  const box = mailbox();
  const owner = await signup(t);
  await ok(attach(t, box, owner));
  vi.stubEnv(name, value);
  const refusal = await begin(t, alice);
  expect(refusal.status).toBe(503);
  expect(await refusal.json()).toEqual({ error: "unavailable" });
  await t.mutation(internal.accounts.sweep, {});
  expect(await rows(t)).toHaveLength(1);
  expect((await passkeyLogin(t, owner)).accountId).toBe(owner.accountId);
  expect(box.sent).toHaveLength(1);
});

test("addresses and codes stay out of mutation inputs, state, jobs, errors and logs", async () => {
  const t = backend();
  const box = mailbox();
  const logs = (["log", "warn", "error", "info", "debug"] as const).map((name) => vi.spyOn(console, name));
  const calls = [...handlers(accounts), ...handlers(await import("../convex/email"))];
  const owner = await signup(t);
  const carol = "carolprivatemarker@mailhost-marker.invalid";
  const replies = [await attach(t, box, owner, " CarolPrivateMarker@Mailhost-Marker.INVALID ")];
  box.failure = "throw";
  const { challenge } = await ok(begin(t, carol));
  replies.push(await finish(t, challenge, "000000"), await begin(t, "daveprivatemarker@mailhost-marker.invalid"));
  replies.push(await post(t, "email/begin", { email: "not an address", extra: "carolprivatemarker" }));
  replies.push(await finish(t, challenge, last(box)));
  const args = calls.flatMap((spy) => spy.mock.calls.map(([, input]) => input));
  expect(args.length).toBeGreaterThan(0);
  const texts = await Promise.all(replies.map((r) => r.text()));
  const retained = JSON.stringify([args, await stored(t), texts, logs.map((spy) => spy.mock.calls)]).toLowerCase();
  for (const marker of ["carolprivatemarker", "daveprivatemarker", "mailhost-marker"])
    expect(retained).not.toContain(marker);
  // A code would appear as a standalone six-digit token, never inside a longer number or base64url value.
  for (const { code } of box.sent) expect(retained).not.toMatch(new RegExp(`(?<![\\w-])${code}(?![\\w-])`));
});
