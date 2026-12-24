import { httpRouter } from "convex/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import {
  convertCOSEtoPKCS,
  decodeAttestationObject,
  decodeClientDataJSON,
  isoBase64URL,
  isoCBOR,
  parseAuthenticatorData,
} from "@simplewebauthn/server/helpers";
import { internal } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import { configuredProviders } from "./auth";
import { emailRoute, emailTransport } from "./email";
import { published } from "./health";
import { requestNames, tallyFrom } from "./metrics";
import { challengeMs, clientPaths, isOAuthProvider, relyingParty, routes, vaultPaths } from "./policy";
import { vaultRoute } from "./vault";

const http = httpRouter();
const base = "/api/xenon/v1/accounts/";
const id = /^[a-zA-Z0-9_-]{43}$/;
const denied = () => Response.json({ error: "denied" }, { status: 401 });

async function sha256Hex(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function readBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader || request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return null;
  const bytes = new Uint8Array(16384);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > bytes.length) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, size);
    size += value.length;
  }
  const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

type RelyingParty = NonNullable<ReturnType<typeof relyingParty>>;

// Strict ES256 P-256 point check with "none" attestation before calling the component.
async function validateRegistrationKey(registration: RegistrationResponseJSON): Promise<boolean> {
  if (registration.clientExtensionResults?.credProps?.rk === false) return false;
  const attestation = decodeAttestationObject(isoBase64URL.toBuffer(registration.response.attestationObject));
  if (attestation.get("fmt") !== "none") return false;
  const authData = parseAuthenticatorData(attestation.get("authData"));
  if (!authData.credentialPublicKey) return false;
  const key = isoCBOR.decodeFirst<Map<number, number | Uint8Array<ArrayBuffer>>>(
    Uint8Array.from(authData.credentialPublicKey),
  );
  const x = key.get(-2),
    y = key.get(-3);
  if (
    key.size !== 5 ||
    key.get(1) !== 2 ||
    key.get(3) !== -7 ||
    key.get(-1) !== 1 ||
    !(x instanceof Uint8Array) ||
    x.length !== 32 ||
    !(y instanceof Uint8Array) ||
    y.length !== 32
  ) {
    return false;
  }
  const encoded = isoCBOR.encode(key);
  await crypto.subtle.importKey("raw", convertCOSEtoPKCS(encoded), { name: "ECDSA", namedCurve: "P-256" }, false, [
    "verify",
  ]);
  return true;
}

async function beginPasskey(
  ctx: ActionCtx,
  purpose: "register" | "login" | "add",
  rp: RelyingParty,
  add?: { accountId: string; sessionId: string },
) {
  const result = await ctx.runMutation(internal.auth.beginPasskey, {
    purpose,
    rpId: rp.id,
    ...(add && { accountId: add.accountId, sessionId: add.sessionId }),
  });
  if (result === "denied") return denied();
  if (typeof result === "string") return Response.json({ error: result }, { status: result === "closed" ? 403 : 409 });
  if (purpose === "login") {
    return Response.json({
      challenge: result.challenge,
      timeout: challengeMs,
      rpId: rp.id,
      allowCredentials: [],
      userVerification: "required",
    });
  }
  return Response.json({
    challenge: result.challenge,
    rp: { name: "Xenon Sync", id: rp.id },
    user: { id: result.userHandle!, name: "Xenon Account", displayName: "Xenon Account" },
    pubKeyCredParams: [{ alg: -7, type: "public-key" }],
    timeout: challengeMs,
    attestation: "none",
    excludeCredentials: (result.excludeCredentials ?? []).map((cred) => ({
      id: cred.id,
      type: "public-key",
      ...(cred.transports && { transports: cred.transports }),
    })),
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    extensions: { credProps: true },
  });
}

async function finishPasskey(ctx: ActionCtx, body: Record<string, unknown>, rp: RelyingParty) {
  const rawId = body.id;
  if (
    typeof rawId !== "string" ||
    !rawId.length ||
    rawId.length > 1364 ||
    isoBase64URL.fromBuffer(isoBase64URL.toBuffer(rawId)) !== rawId
  )
    return denied();
  const responseObj = body.response as Record<string, unknown> | undefined;
  if (!responseObj || typeof responseObj.clientDataJSON !== "string") return denied();
  const { challenge, type } = decodeClientDataJSON(responseObj.clientDataJSON);
  if (typeof challenge !== "string" || !challenge.length) return denied();
  const challengeDigest = await sha256Hex(challenge);

  if (type === "webauthn.create") {
    const registration = body as unknown as RegistrationResponseJSON;
    if (!(await validateRegistrationKey(registration).catch(() => false))) return denied();
    const result = await ctx.runMutation(internal.auth.finishPasskeyCreate, {
      challengeDigest,
      rpId: rp.id,
      expectedOrigin: rp.origin,
      response: {
        id: registration.id,
        rawId: typeof registration.rawId === "string" ? registration.rawId : registration.id,
        type: "public-key",
        clientExtensionResults: {},
        response: {
          attestationObject: registration.response.attestationObject,
          clientDataJSON: registration.response.clientDataJSON,
          ...(Array.isArray(registration.response.transports) && { transports: registration.response.transports }),
        },
      },
    });
    if (result === "denied") return denied();
    if (result === "capacity" || result === "passkey_limit") return Response.json({ error: result }, { status: 409 });
    if (result === "added") return Response.json({});
    return Response.json(result);
  }

  if (type === "webauthn.get") {
    const assertion = body as unknown as AuthenticationResponseJSON;
    const result = await ctx.runMutation(internal.auth.finishPasskeyLogin, {
      challengeDigest,
      rpId: rp.id,
      expectedOrigin: rp.origin,
      response: {
        id: assertion.id,
        rawId: typeof assertion.rawId === "string" ? assertion.rawId : assertion.id,
        type: "public-key",
        clientExtensionResults: {},
        response: {
          authenticatorData: assertion.response.authenticatorData,
          clientDataJSON: assertion.response.clientDataJSON,
          signature: assertion.response.signature,
          ...(typeof assertion.response.userHandle === "string" && { userHandle: assertion.response.userHandle }),
        },
      },
    });
    if (result === "denied") return denied();
    if (result === "capacity") return Response.json({ error: result }, { status: 409 });
    return Response.json(result);
  }

  return denied();
}

async function oauthRoute(
  ctx: ActionCtx,
  path: string,
  body: Record<string, unknown>,
  rp: RelyingParty,
  sessionId?: string,
) {
  const { provider, redirectTo, reauth, code, state, mode, accountId, ...rest } = body;
  if (Object.keys(rest).length || !isOAuthProvider(provider)) return null;

  if (path === "oauth/begin") {
    if (
      typeof redirectTo !== "string" ||
      (reauth !== undefined && typeof reauth !== "boolean") ||
      code !== undefined ||
      state !== undefined ||
      mode !== undefined ||
      accountId !== undefined
    )
      return null;
    const result = await ctx.runMutation(internal.auth.beginOauth, {
      provider,
      redirectTo,
      rpOrigin: rp.origin,
      ...(reauth && { reauth: true }),
    });
    if (result === "denied") return null;
    if (result === "unavailable") return Response.json({ error: "unavailable" }, { status: 503 });
    return Response.json(result);
  }

  if (path === "oauth/finish") {
    if (
      typeof code !== "string" ||
      typeof state !== "string" ||
      !code.length ||
      !state.length ||
      redirectTo !== undefined ||
      reauth !== undefined ||
      (mode !== undefined && mode !== "signIn" && mode !== "link" && mode !== "reauth")
    )
      return null;
    if (mode === "link" || mode === "reauth") {
      if (!sessionId || typeof accountId !== "string" || !id.test(accountId)) return null;
    } else if (accountId !== undefined) {
      return null;
    }
    const result = await ctx.runMutation(internal.auth.finishOauth, {
      provider,
      code,
      state,
      ...(mode && { mode }),
      ...(sessionId && { sessionId }),
      ...(typeof accountId === "string" && { accountId }),
    });
    if (result === "denied") return null;
    if (result === "closed") return Response.json({ error: "closed" }, { status: 403 });
    if (result === "capacity" || result === "conflict") return Response.json({ error: result }, { status: 409 });
    if (result === "linked") return Response.json({});
    return Response.json(result);
  }

  if (path === "oauth/remove") {
    if (
      !sessionId ||
      typeof accountId !== "string" ||
      !id.test(accountId) ||
      redirectTo !== undefined ||
      reauth !== undefined ||
      code !== undefined ||
      state !== undefined ||
      mode !== undefined
    )
      return null;
    const result = await ctx.runMutation(internal.auth.removeOauth, { sessionId, accountId, provider });
    if (result === "last") return Response.json({ error: "last" }, { status: 409 });
    return result === "removed" ? Response.json({}) : null;
  }

  return null;
}

async function passkeyRoute(
  ctx: ActionCtx,
  path: string,
  body: Record<string, unknown>,
  sessionId: string | undefined,
  rp: RelyingParty,
) {
  const { accountId, passkeyId, ...rest } = body;
  if (!sessionId || typeof accountId !== "string" || !id.test(accountId) || Object.keys(rest).length) return null;
  if (path === "passkeys/begin")
    return passkeyId === undefined ? beginPasskey(ctx, "add", rp, { accountId, sessionId }) : null;
  if (typeof passkeyId !== "string" || passkeyId.length > 64) return null;
  const result = await ctx.runMutation(internal.auth.removePasskey, { sessionId, accountId, passkeyId });
  if (result === "last") return Response.json({ error: "last" }, { status: 409 });
  return result === "removed" ? Response.json({}) : null;
}

async function handoffRoute(
  ctx: ActionCtx,
  path: string,
  body: Record<string, unknown>,
  sessionId: string | undefined,
  rp: RelyingParty,
) {
  const { accountId, verifier, secret, ...rest } = body;
  if (Object.keys(rest).length) return null;
  if (path === "handoff/begin") {
    if (!sessionId || typeof accountId !== "string" || !id.test(accountId) || secret !== undefined) return null;
    if (typeof verifier !== "string" || !/^[0-9a-f]{64}$/.test(verifier)) return null;
    const begun = await ctx.runMutation(internal.auth.beginHandoff, { sessionId, accountId, verifier, rpId: rp.id });
    return begun === "authorized" ? Response.json({}) : null;
  }
  if (typeof secret !== "string" || !id.test(secret) || accountId !== undefined || verifier !== undefined) return null;
  const result = await ctx.runMutation(internal.auth.finishHandoff, { verifier: await sha256Hex(secret), rpId: rp.id });
  if (result === "capacity") return Response.json({ error: result }, { status: 409 });
  return result === "denied" ? null : Response.json(result);
}

// Admission counts each window it fills itself. Every admitted request
// counts once, by route, status class and handling time, never by caller.
async function handle(ctx: ActionCtx, request: Request, path: string, rp: RelyingParty) {
  if (!(await ctx.runMutation(internal.accounts.admit, {})))
    return Response.json({ error: "limited" }, { status: 429 });
  const started = Date.now();
  const response = await route(ctx, request, path, rp).catch(denied);
  await tallyFrom(ctx, requestNames(path, response.status, Date.now() - started));
  return response;
}

async function route(ctx: ActionCtx, request: Request, path: string, rp: RelyingParty) {
  const body = await readBody(request);
  if (!body) return denied();
  if (path === "finish") return finishPasskey(ctx, body, rp);
  // Convex verifies Authorization: Bearer <accessToken> against auth.config.ts
  // (convexAuthProvider()) and populates ctx.auth.getUserIdentity().
  const identity = await ctx.auth.getUserIdentity();
  const sessionId = identity?.subject;
  if (path.startsWith("email/")) return (await emailRoute(ctx, path, body, sessionId)) ?? denied();
  if (path.startsWith("handoff/")) return (await handoffRoute(ctx, path, body, sessionId, rp)) ?? denied();
  if (path.startsWith("oauth/")) return (await oauthRoute(ctx, path, body, rp, sessionId)) ?? denied();
  if (vaultPaths.includes(path)) return (await vaultRoute(ctx, path, body, sessionId)) ?? denied();
  if (path.startsWith("passkeys/")) return (await passkeyRoute(ctx, path, body, sessionId, rp)) ?? denied();
  if (Object.keys(body).length !== 1) return denied();
  if (path === "begin")
    return body.purpose === "register" || body.purpose === "login" ? beginPasskey(ctx, body.purpose, rp) : denied();
  if (!sessionId || typeof body.accountId !== "string" || !id.test(body.accountId)) return denied();
  if (path === "renew") {
    const renewed = await ctx.runMutation(internal.auth.renew, { sessionId, accountId: body.accountId });
    if (renewed === "capacity") return Response.json({ error: renewed }, { status: 409 });
    return renewed === "denied" ? denied() : Response.json(renewed);
  }
  const result = await ctx.runMutation(internal.accounts.manage, {
    sessionId,
    accountId: body.accountId,
    logout: path === "logout",
  });
  return result ? Response.json(result) : denied();
}

// Extension IDs differ by browser and, in Firefox, by installation, so any
// extension origin may ask. What answers is a credential, never the origin.
const extensionOrigin = /^(?:chrome|moz|safari-web)-extension:\/\/[a-z0-9-]+$/i;

function serve(
  path: string,
  method: "GET" | "POST" | "OPTIONS",
  respond: (ctx: ActionCtx, request: Request, rp: RelyingParty) => Response | Promise<Response>,
) {
  http.route({
    path: base + path,
    method,
    handler: httpAction(async (ctx, request) => {
      const rp = relyingParty();
      const incoming = request.headers.get("Origin");
      if (!rp) return denied();
      const allowed = incoming ?? rp.origin;
      if (allowed !== rp.origin && !(clientPaths.includes(path) && extensionOrigin.test(allowed))) return denied();
      const response = await respond(ctx, request, rp);
      response.headers.set("Access-Control-Allow-Origin", allowed);
      response.headers.set("Vary", "Origin");
      response.headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
      response.headers.set("Access-Control-Allow-Methods", "POST");
      response.headers.set("Cache-Control", "no-store");
      return response;
    }),
  });
}

for (const path of routes) {
  // Never expose parser or WebAuthn exceptions containing request data.
  serve(path, "POST", (ctx, request, rp) => handle(ctx, request, path, rp).catch(denied));
  serve(path, "OPTIONS", () => new Response(null, { status: 204 }));
}
// Reads the environment only: no caller data, row or count, so it is outside admission.
serve("methods", "GET", () => Response.json({ email: !!emailTransport(), providers: configuredProviders() }));
// For the public status page and anyone else: the latest self-checks, outside admission and any account.
http.route({
  path: "/health",
  method: "GET",
  handler: httpAction(async (ctx) =>
    Response.json(published(await ctx.runQuery(internal.health.results, {}), Date.now()), {
      headers: { "Cache-Control": "no-store" },
    }),
  ),
});
export default http;
