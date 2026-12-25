// Xenon Browser's sign-in (docs/protocol.md, "Sign-in in Xenon Browser"): every request goes out without an `Origin`
// header, and a provider's answer passes through the real callback of its @convex-dev/auth component.
import { createHash, generateKeyPairSync } from "node:crypto";
import type { HttpRouter } from "convex/server";
import apple from "@convex-dev/auth/components/apple/test";
import github from "@convex-dev/auth/components/github/test";
import google from "@convex-dev/auth/components/google/test";
import { beforeEach, expect, test, vi } from "vitest";
import examples from "../../web/src/vault/fixtures/native-sign-in-v1.json";
import { backend, device, encode, hexOf, native, ok, passkey, rp, secret, type Backend } from "./backend";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Fields = Record<string, Json>;
type Step =
  | { path: string; token?: string; credential?: { challenge: string }; body: Fields; status: number; reply: Json }
  | { open: string; as: string | null; returns: string }
  | { mail: string; code: string }
  | { wait: number };

const callbackUrl = `https://${examples.callback.host}${examples.callback.path}`;
const providers = ["apple", "google", "github"] as const;
type Provider = (typeof providers)[number];
const components = {
  apple: { name: "authApple", modules: apple.modules },
  google: { name: "authGoogle", modules: google.modules },
  github: { name: "authGithub", modules: github.modules },
};

const client = "synthetic-client";
let mails: Array<{ to: string; code: string }>;
/** Codes the fake providers issued: who approved, and what the exchange must prove. */
let grants: Map<string, { identity: string; challenge: string; redirectUri: string }>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
  vi.stubEnv("XENON_EMAIL_KEYS", "1:" + secret());
  vi.stubEnv("XENON_RESEND_API_KEY", "re_synthetic");
  vi.stubEnv("XENON_EMAIL_FROM", "Xenon Account <account@example.test>");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const settings = {
    CLIENT_ID: client,
    CLIENT_SECRET: "synthetic",
    TEAM_ID: "ABC123TEST",
    KEY_ID: "synthetic",
    PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  };
  for (const [name, value] of Object.entries(settings)) {
    // Each component reads its own setting without a prefix, which convex-test takes from the same environment.
    vi.stubEnv(name, value);
    for (const provider of providers) vi.stubEnv(`AUTH_${provider.toUpperCase()}_${name}`, value);
  }
  mails = [];
  grants = new Map();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => outside(String(url), init!));
});

/** Resend, and the providers' own servers. */
function outside(url: string, init: RequestInit): Response {
  if (url === "https://api.resend.com/emails") {
    const { to, text } = JSON.parse(String(init.body));
    mails.push({ to: to[0], code: /\b(\d{6})\b/.exec(text)![1] });
    return Response.json({});
  }
  if (url === "https://api.github.com/user") {
    const id = new Headers(init.headers).get("Authorization")!.replace("Bearer ", "");
    return Response.json({ id: Number(id), login: "synthetic" });
  }
  if (url === "https://api.github.com/user/emails") return Response.json([]);
  const issuer = {
    "https://appleid.apple.com/auth/token": "https://appleid.apple.com",
    "https://oauth2.googleapis.com/token": "https://accounts.google.com",
    "https://github.com/login/oauth/access_token": null,
  }[url];
  if (issuer === undefined) throw Error("Unexpected request to " + url);
  const sent = new URLSearchParams(String(init.body));
  const grant = grants.get(sent.get("code")!);
  grants.delete(sent.get("code")!);
  const proof = encode(createHash("sha256").update(sent.get("code_verifier")!).digest());
  if (!grant || proof !== grant.challenge || sent.get("redirect_uri") !== grant.redirectUri)
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  if (!issuer) return Response.json({ access_token: grant.identity });
  const claims = { iss: issuer, sub: grant.identity, aud: client, exp: Date.now() / 1000 + 600 };
  return Response.json({ id_token: `e30.${encode(Buffer.from(JSON.stringify(claims)))}.c2ln` });
}

/** The person approves as `identity`, or cancels, on the provider's page. Returns the address the app receives. */
async function authorize(t: Backend, provider: Provider, redirect: string, identity: string | null) {
  const asked = new URL(redirect).searchParams;
  const answer = new URLSearchParams({ state: asked.get("state")! });
  if (identity === null) answer.set("error", provider === "apple" ? "user_cancelled_authorize" : "access_denied");
  else {
    const code = secret();
    const redirectUri = asked.get("redirect_uri")!;
    grants.set(code, { identity, challenge: asked.get("code_challenge")!, redirectUri });
    answer.set("code", code);
  }
  const posted = asked.get("response_mode") === "form_post";
  const { name, modules } = components[provider];
  const load = modules[`../components/${provider}/http.ts`] as () => Promise<{ default: HttpRouter }>;
  const [handler] = (await load()).default.lookup("/callback", posted ? "POST" : "GET")!;
  const url = "https://xenon-test.convex.site/callback";
  const request = posted ? new Request(url, { method: "POST", body: answer }) : new Request(`${url}?${answer}`);
  type Run = (reference: unknown, args: unknown) => Promise<unknown>;
  const inside = t as unknown as {
    runInComponent(name: string, run: (ctx: { runMutation: Run }) => Promise<unknown>): Promise<unknown>;
  };
  const runMutation: Run = (reference, args) => inside.runInComponent(name, (ctx) => ctx.runMutation(reference, args));
  const { _handler } = handler as unknown as { _handler(ctx: object, request: Request): Promise<Response> };
  const response = await _handler({ runMutation }, request);
  expect(response.status).toBe(posted ? 303 : 302);
  return response.headers.get("Location")!;
}

/** Plays a case, learning what the service issues in place of each synthetic value. */
async function play(steps: Step[], provider: Provider) {
  const t = backend();
  const respond = passkey();
  const live = new Map<Json, Json>([["github", provider]]);
  const issued = new Set(examples.issued);
  const fill = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(fill);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, fill(entry)]));
    return live.get(value) ?? value;
  };
  // Remembers each value the service issued for the first time, so a later one must repeat it.
  const learn = (example: Json, actual: Json, key = "") => {
    if (example && actual && typeof example === "object" && typeof actual === "object")
      for (const [name, value] of Object.entries(example)) learn(value, (actual as Fields)[name] ?? null, name);
    else if (issued.has(key) && !live.has(example) && typeof example === typeof actual && example !== rp)
      live.set(example, actual);
  };

  for (const step of steps) {
    if ("wait" in step) vi.setSystemTime(Date.now() + step.wait);
    else if ("mail" in step) {
      expect(mails.at(-1)!.to).toBe(step.mail);
      learn({ code: step.code }, { code: mails.at(-1)!.code });
    } else if ("open" in step) {
      const returned = new URL(await authorize(t, provider, fill(step.open) as string, step.as));
      const example = new URL(step.returns);
      learn(
        { code: example.searchParams.get("convexAuthCode") },
        { code: returned.searchParams.get("convexAuthCode") },
      );
      for (const [name, value] of example.searchParams) example.searchParams.set(name, fill(value) as string);
      expect(returned.href).toBe(example.href);
    } else {
      if (step.credential) {
        const { userHandle } = step.body.response as { userHandle?: string };
        const challenge = fill(step.credential.challenge) as string;
        const signed = respond(challenge, userHandle && (fill(userHandle) as string)) as unknown as Fields;
        const { response, ...rest } = step.body;
        expect(Object.keys(signed)).toEqual(Object.keys({ ...rest, response }));
        expect(Object.keys(signed.response!).sort()).toEqual(Object.keys(response!).sort());
        step.body = signed;
      }
      const response = await native(t, step.path, fill(step.body), step.token && (fill(step.token) as string));
      const reply = (await response.json()) as Json;
      learn(step.reply, reply);
      expect({ status: response.status, reply }).toEqual({ status: step.status, reply: fill(step.reply) });
    }
  }
}

const cases = examples.cases.flatMap(({ name, registration, steps }) =>
  // Written for GitHub; Apple and Google differ only in the name.
  (name.startsWith("social") ? providers : (["github"] as const)).map(
    (provider) => [name.replace("social", provider), provider, registration, steps] as const,
  ),
);
test.each(cases)("%s", async (_, provider, registration, steps) => {
  if (!registration) vi.stubEnv("XENON_REGISTRATION", "false");
  await play(structuredClone(steps) as unknown as Step[], provider);
});

test.each(providers)("an app's %s session can do everything that needs a strong one", async (provider) => {
  const t = backend();
  const { redirect, state } = await ok(native(t, "oauth/begin", { provider, redirectTo: callbackUrl }));
  const code = new URL(await authorize(t, provider, redirect, "1001")).searchParams.get("convexAuthCode");
  const { accountId, token } = await ok(native(t, "oauth/finish", { provider, code, state }));
  const { deviceId } = await device(t, accountId);
  const call = (path: string, body: object = {}) => ok(native(t, path, { accountId, ...body }, token));

  const { challenge } = await call("passkeys/begin");
  expect(await ok(native(t, "finish", passkey()(challenge)))).toEqual({});
  const { passkeys } = await call("inventory");
  await call("passkeys/remove", { passkeyId: passkeys[0].id });
  await call("email/begin", { email: "alex@example.test" });
  await call("handoff/begin", { verifier: hexOf(secret()) });
  await call("devices/revoke", { deviceId });
  expect((await call("inventory")).devices).toBe(0);
  await call("renew");
  await call("reset/finish", { confirmation: (await call("reset/begin")).confirmation });
  await call("delete/finish", { confirmation: (await call("delete/begin")).confirmation });
  expect((await native(t, "inventory", { accountId }, token)).status).toBe(401);
});
