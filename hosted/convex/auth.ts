import { ConvexError, v, type GenericId, type Infer } from "convex/values";
import { createFunctionHandle } from "convex/server";
import { components, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, type DatabaseReader, type MutationCtx } from "./_generated/server";
import { signedIn } from "./access";
import { count } from "./metrics";
import {
  accessTokenTtlSeconds,
  challengeMs,
  isStrong,
  maxPasskeys,
  oauthProviders,
  random,
  relyingParty,
  renewableMs,
  renewedLimit,
  sessionLimit,
  sessionMaxLifetimeSeconds,
  sessionMs,
  signupCapacity,
  type OAuthProvider,
} from "./policy";
import { authMethod, oauthProvider } from "./schema";

const authTtl = {
  accessTokenTtlSeconds,
  refreshInactivityTimeoutSeconds: sessionMaxLifetimeSeconds,
  sessionMaxLifetimeSeconds,
};

const PASSKEY_LOGIN_PURPOSE = "xenon:login";

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  const padded = value
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Base64Url(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return base64UrlEncode(bytes);
}

// Mirrors @convex-dev/auth's ticket payload decryption (AES-256-GCM under
// SHA-256("convex-auth-ticket-payload:" + ticketCode)).
async function decryptTicketPayload(ticketCode: string, encrypted: string): Promise<string> {
  const keyBytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`convex-auth-ticket-payload:${ticketCode}`),
  );
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
  const combined = base64UrlDecode(encrypted);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: combined.slice(0, 12) },
    key,
    combined.slice(12),
  );
  return new TextDecoder().decode(plaintext);
}

function decodeJwtSubject(accessToken: string): string {
  const parts = accessToken.split(".");
  if (parts.length !== 3) throw new Error("Malformed access token");
  const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1]))) as { sub?: unknown };
  if (typeof payload.sub !== "string" || !payload.sub) throw new Error("Access token missing subject");
  return payload.sub;
}

const providerConfig = {
  apple: {
    component: components.authApple,
    componentPath: "authApple",
    authorizationEndpoint: "https://appleid.apple.com/auth/authorize",
    // Apple: no scope. Sign-in reads only the ID token's `sub`.
    scopes: [] as const,
    callbackMethod: "POST" as const,
    requiredEnv: ["AUTH_APPLE_CLIENT_ID", "AUTH_APPLE_TEAM_ID", "AUTH_APPLE_KEY_ID", "AUTH_APPLE_PRIVATE_KEY"] as const,
    extractId: (payload: { claims?: { sub?: unknown } }) =>
      typeof payload.claims?.sub === "string" && payload.claims.sub ? payload.claims.sub : null,
  },
  google: {
    component: components.authGoogle,
    componentPath: "authGoogle",
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    scopes: ["openid"] as const,
    callbackMethod: "GET" as const,
    requiredEnv: ["AUTH_GOOGLE_CLIENT_ID", "AUTH_GOOGLE_CLIENT_SECRET"] as const,
    extractId: (payload: { claims?: { sub?: unknown } }) =>
      typeof payload.claims?.sub === "string" && payload.claims.sub ? payload.claims.sub : null,
  },
  github: {
    component: components.authGithub,
    componentPath: "authGithub",
    authorizationEndpoint: "https://github.com/login/oauth/authorize",
    // @convex-dev/auth fetches /user/emails, which needs user:email; /user is public.
    scopes: ["user:email"] as const,
    callbackMethod: "GET" as const,
    requiredEnv: ["AUTH_GITHUB_CLIENT_ID", "AUTH_GITHUB_CLIENT_SECRET"] as const,
    extractId: (payload: { userInfoResponses?: { user?: { id?: unknown } } }) => {
      const raw = payload.userInfoResponses?.user?.id;
      return typeof raw === "string" || typeof raw === "number" ? String(raw) : null;
    },
  },
} as const;

const configured = (provider: OAuthProvider) =>
  providerConfig[provider].requiredEnv.every((key) => process.env[key]?.trim());
export const configuredProviders = () => oauthProviders.filter(configured);

// Shared user-creation callback for all @convex-dev/auth sign-in methods.
// Enforces XENON_REGISTRATION, MAX_ACCOUNTS, and SIGNUP_ALLOWANCE atomically.
export const createAuthAccount = internalMutation({
  args: {
    method: v.object({
      name: v.string(),
      profile: v.any(),
    }),
  },
  returns: v.id("accounts"),
  handler: async ({ db }, { method }) => {
    const admission = await signupCapacity(db);
    if (admission === "closed") throw new ConvexError({ code: "closed" });
    if (admission === "capacity") throw new ConvexError({ code: "capacity" });
    const { current, ...counts } = admission;
    if (current) await db.patch(current._id, counts);
    else await db.insert("capacity", counts);
    const providers = (oauthProviders as readonly string[]).includes(method.name)
      ? [method.name as OAuthProvider]
      : undefined;
    const id = await db.insert("accounts", {
      accountId: random(),
      generation: 1,
      usedBytes: 0,
      ...(providers && { providers }),
    });
    await count(db, "accounts.created");
    return id;
  },
});

const proofOf = (db: DatabaseReader, sessionId: string) =>
  db
    .query("sessionProofs")
    .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
    .unique();

// The account's live sessions, the one closest to expiry first.
const liveProofs = (db: DatabaseReader, accountId: string) =>
  db.query("sessionProofs").withIndex("by_account", (q) => q.eq("accountId", accountId).gt("expiresAt", Date.now()));

// Ends one session: its @convex-dev/auth session and its proof row.
async function endSession(ctx: MutationCtx, proof: Doc<"sessionProofs">) {
  await ctx.runMutation(components.auth.public.revokeSessions, { sessionIds: [proof.sessionId] });
  await ctx.db.delete(proof._id);
}

// The live sessions that go back to the same sign-in as this one, itself included.
async function sameSignIn(db: DatabaseReader, own: Doc<"sessionProofs">) {
  const root = (proof: Doc<"sessionProofs">) => proof.root ?? proof.sessionId;
  return (await liveProofs(db, own.accountId).collect()).filter((proof) => root(proof) === root(own));
}

// Signs out: ends the session with every one renewed from the same sign-in.
export async function signOut(ctx: MutationCtx, sessionId: string) {
  const own = await proofOf(ctx.db, sessionId);
  if (own) for (const proof of await sameSignIn(ctx.db, own)) await endSession(ctx, proof);
}

const ceremonyOf = (db: DatabaseReader, digest: string) =>
  db
    .query("passkeyCeremonies")
    .withIndex("by_digest", (q) => q.eq("digest", digest))
    .unique();

const sessionReply = v.object({
  accountId: v.string(),
  token: v.string(),
  expiresAt: v.number(),
  // When a strong session can be renewed. Absent once it cannot.
  renewAt: v.optional(v.number()),
  method: authMethod,
  scope: v.literal("manage"),
});
type AuthMethod = Infer<typeof authMethod>;
type SessionReply = Infer<typeof sessionReply>;
type TokenBundle = { accessToken: string; refreshTokenExpiresAt: number; userId: string };

async function recordSessionProof(
  ctx: MutationCtx,
  account: Doc<"accounts">,
  tokens: { accessToken: string; refreshTokenExpiresAt: number },
  method: AuthMethod,
  renewed?: Doc<"sessionProofs">,
) {
  const issuedAt = Math.floor(Date.now() / 1000) * 1000;
  // A renewal proves nothing new: it keeps the time of the sign-in.
  const provedAt = renewed?.provedAt ?? issuedAt;
  const last = provedAt + renewableMs;
  const expiresAt = Math.min(tokens.refreshTokenExpiresAt, issuedAt + sessionMs(method), last);
  await ctx.db.insert("sessionProofs", {
    accountId: account.accountId,
    sessionId: decodeJwtSubject(tokens.accessToken),
    method,
    provedAt,
    ...(renewed && { root: renewed.root ?? renewed.sessionId }),
    expiresAt,
  });
  if (!renewed) await count(ctx.db, `sessions.${method}`);
  return {
    accountId: account.accountId,
    token: tokens.accessToken,
    expiresAt,
    ...(isStrong(method) && expiresAt < last && { renewAt: issuedAt + sessionMs(method) / 2 }),
    method,
    scope: "manage" as const,
  };
}

async function openExistingSession(
  ctx: MutationCtx,
  account: Doc<"accounts">,
  method: AuthMethod,
  componentPath: string,
) {
  const live = await liveProofs(ctx.db, account.accountId).take(sessionLimit);
  if (live.length >= sessionLimit) {
    // A strong sign-in displaces a weak session, so a mailbox alone cannot lock the owner out.
    const displaced = isStrong(method) && live.find((proof) => !isStrong(proof.method));
    if (!displaced) return "capacity" as const;
    await endSession(ctx, displaced);
  }
  const tokens = await ctx.runMutation(components.auth.public._internal_dangerous_signIn, {
    claims: { method, profile: {} },
    componentPath,
    userId: account._id,
    ...authTtl,
  });
  return recordSessionProof(ctx, account, tokens, method);
}

// Replaces a strong session before it expires, up to renewableMs after its sign-in. The old one stays for as long as a
// ceremony or handoff it began, so a lost reply can be retried and a request already on its way still counts.
export const renew = internalMutation({
  args: { sessionId: v.string(), accountId: v.string() },
  returns: v.union(v.literal("denied"), v.literal("capacity"), sessionReply),
  handler: async (ctx, { sessionId, accountId }): Promise<"denied" | "capacity" | SessionReply> => {
    const account = await signedIn(ctx, sessionId, "strong", accountId);
    const proof = await proofOf(ctx.db, sessionId);
    if (!account || !proof || proof.method === "email" || proof.method === "handoff") return "denied";
    // One over the limit while the old session runs out.
    if ((await liveProofs(ctx.db, accountId).take(sessionLimit + 1)).length > sessionLimit) return "capacity";
    // One sign-in must not take the places of the others.
    if ((await sameSignIn(ctx.db, proof)).length >= renewedLimit) return "capacity";
    const tokens = await ctx.runMutation(components.auth.public._internal_dangerous_signIn, {
      claims: { method: proof.method, profile: {} },
      componentPath: proof.method === "passkey" ? "authPasskey" : providerConfig[proof.method].componentPath,
      userId: account._id,
      ...authTtl,
    });
    await ctx.db.patch(proof._id, { expiresAt: Math.min(proof.expiresAt, Date.now() + challengeMs) });
    return recordSessionProof(ctx, account, tokens, proof.method, proof);
  },
});

// --- Passkey flows backed by @convex-dev/auth's passkey & core components ---

export const beginPasskey = internalMutation({
  args: {
    purpose: v.union(v.literal("register"), v.literal("login"), v.literal("add")),
    rpId: v.string(),
    sessionId: v.optional(v.string()),
    accountId: v.optional(v.string()),
  },
  returns: v.union(
    v.literal("closed"),
    v.literal("capacity"),
    v.literal("denied"),
    v.literal("passkey_limit"),
    v.object({
      challenge: v.string(),
      userHandle: v.optional(v.string()),
      excludeCredentials: v.optional(
        v.array(v.object({ id: v.string(), transports: v.optional(v.array(v.string())) })),
      ),
    }),
  ),
  handler: async (ctx, { purpose, rpId, sessionId, accountId }) => {
    const now = Date.now();
    if (purpose === "register") {
      const admission = await signupCapacity(ctx.db);
      if (typeof admission === "string") return admission;
      const started = await ctx.runMutation(components.authPasskey.registration.startRegistrationForNewUser, {});
      const challenge = base64UrlEncode(new Uint8Array(started.challenge));
      const userHandle = base64UrlEncode(new Uint8Array(started.userHandle));
      await ctx.db.insert("passkeyCeremonies", {
        digest: await sha256Hex(challenge),
        purpose,
        rpId,
        expiresAt: now + challengeMs,
      });
      return { challenge, userHandle };
    }
    if (purpose === "add") {
      if (!sessionId || !accountId) return "denied" as const;
      const account = await signedIn(ctx, sessionId, "fresh", accountId);
      if (!account) return "denied" as const;
      const existing = await ctx.runQuery(components.authPasskey.registration.listPasskeys, { userId: account._id });
      if (existing.length >= maxPasskeys) return "passkey_limit" as const;
      const started = await ctx.runMutation(components.authPasskey.registration.startRegistrationForExistingUser, {
        verifiedUserId: account._id,
      });
      const challenge = base64UrlEncode(new Uint8Array(started.challenge));
      const userHandle = base64UrlEncode(new Uint8Array(started.userHandle));
      await ctx.db.insert("passkeyCeremonies", {
        digest: await sha256Hex(challenge),
        purpose,
        rpId,
        accountId: account.accountId,
        sessionId,
        expiresAt: now + challengeMs,
      });
      return {
        challenge,
        userHandle,
        excludeCredentials: started.excludeCredentials.map((cred) => ({
          id: base64UrlEncode(new Uint8Array(cred.id)),
          ...(cred.transports && { transports: cred.transports }),
        })),
      };
    }
    const started = await ctx.runMutation(components.authPasskey.authentication.startAuthentication, {
      purpose: PASSKEY_LOGIN_PURPOSE,
    });
    const challenge = base64UrlEncode(new Uint8Array(started.challenge));
    await ctx.db.insert("passkeyCeremonies", {
      digest: await sha256Hex(challenge),
      purpose,
      rpId,
      expiresAt: now + challengeMs,
    });
    return { challenge };
  },
});

const passkeyRegistrationResponse = v.object({
  id: v.string(),
  rawId: v.string(),
  type: v.literal("public-key"),
  clientExtensionResults: v.object({}),
  response: v.object({
    attestationObject: v.string(),
    clientDataJSON: v.string(),
    transports: v.optional(v.array(v.string())),
  }),
});

const passkeyAuthenticationResponse = v.object({
  id: v.string(),
  rawId: v.string(),
  type: v.literal("public-key"),
  clientExtensionResults: v.object({}),
  response: v.object({
    authenticatorData: v.string(),
    clientDataJSON: v.string(),
    signature: v.string(),
    userHandle: v.optional(v.string()),
  }),
});

export const finishPasskeyCreate = internalMutation({
  args: {
    challengeDigest: v.string(),
    rpId: v.string(),
    expectedOrigin: v.string(),
    response: passkeyRegistrationResponse,
  },
  returns: v.union(
    v.literal("denied"),
    v.literal("capacity"),
    v.literal("passkey_limit"),
    v.literal("added"),
    sessionReply,
  ),
  handler: async (
    ctx,
    { challengeDigest, rpId, expectedOrigin, response },
  ): Promise<"denied" | "capacity" | "passkey_limit" | "added" | SessionReply> => {
    const ceremony = await ceremonyOf(ctx.db, challengeDigest);
    if (!ceremony || ceremony.purpose === "handoff") return "denied" as const;
    await ctx.db.delete(ceremony._id);
    if (ceremony.expiresAt <= Date.now() || ceremony.rpId !== rpId || rpId !== relyingParty()?.id)
      return "denied" as const;

    if (ceremony.purpose === "add") {
      if (!ceremony.sessionId || !ceremony.accountId) return "denied" as const;
      const account = await signedIn(ctx, ceremony.sessionId, "fresh", ceremony.accountId);
      if (!account) return "denied" as const;
      const existing = await ctx.runQuery(components.authPasskey.registration.listPasskeys, { userId: account._id });
      if (existing.length >= maxPasskeys) return "passkey_limit" as const;
      const finished = await ctx.runMutation(
        components.authPasskey.registration._internal_dangerous_finishRegistrationForExistingUser,
        { expectedRpId: rpId, expectedOrigin, response, verifiedUserId: account._id },
      );
      return finished.success ? ("added" as const) : ("denied" as const);
    }

    if (ceremony.purpose !== "register") return "denied" as const;
    const checked = await ctx.runQuery(components.authPasskey.registration.checkRegistrationForNewUser, {
      expectedRpId: rpId,
      expectedOrigin,
      response,
    });
    if (!checked.success) return "denied" as const;

    const admission = await signupCapacity(ctx.db);
    if (admission === "closed") return "denied" as const;
    if (admission === "capacity") return "capacity" as const;

    const tokens: TokenBundle = await ctx.runMutation(components.auth.public._internal_dangerous_signUp, {
      claims: { method: "passkey", profile: {} },
      componentPath: "authPasskey",
      createUserHandle: await createFunctionHandle(internal.auth.createAuthAccount),
      ...authTtl,
    });
    const finished = await ctx.runMutation(
      components.authPasskey.registration._internal_dangerous_finishRegistrationForNewUser,
      { expectedRpId: rpId, expectedOrigin, response, newUserId: tokens.userId },
    );
    if (!finished.success) throw new ConvexError({ code: "denied" });
    const account = (await ctx.db.get(tokens.userId as GenericId<"accounts">))!;
    return recordSessionProof(ctx, account, tokens, "passkey");
  },
});

export const finishPasskeyLogin = internalMutation({
  args: {
    challengeDigest: v.string(),
    rpId: v.string(),
    expectedOrigin: v.string(),
    response: passkeyAuthenticationResponse,
  },
  returns: v.union(v.literal("denied"), v.literal("capacity"), sessionReply),
  handler: async (
    ctx,
    { challengeDigest, rpId, expectedOrigin, response },
  ): Promise<"denied" | "capacity" | SessionReply> => {
    const ceremony = await ceremonyOf(ctx.db, challengeDigest);
    if (!ceremony || ceremony.purpose === "handoff") return "denied" as const;
    await ctx.db.delete(ceremony._id);
    if (
      ceremony.purpose !== "login" ||
      ceremony.expiresAt <= Date.now() ||
      ceremony.rpId !== rpId ||
      rpId !== relyingParty()?.id
    )
      return "denied" as const;

    const verified = await ctx.runMutation(components.authPasskey.authentication.finishAuthentication, {
      purpose: PASSKEY_LOGIN_PURPOSE,
      expectedRpId: rpId,
      expectedOrigin,
      response,
    });
    if (!verified.success) return "denied" as const;
    const accountIdDoc = ctx.db.normalizeId("accounts", verified.userId);
    const account = accountIdDoc ? await ctx.db.get(accountIdDoc) : null;
    if (!account || account.deleting) return "denied" as const;
    return openExistingSession(ctx, account, "passkey", "authPasskey");
  },
});

// Every step of a passkey sign-in that needs no account, for the self-check (health.ts): a challenge that is stored and
// used up, a lookup of its passkey, and a session with its signed access token. It never commits. It throws the token.
export const rehearse = internalMutation({
  args: { rpId: v.string() },
  returns: v.null(),
  handler: async (ctx, { rpId }): Promise<null> => {
    const begun = await ctx.runMutation(internal.auth.beginPasskey, { purpose: "login", rpId });
    if (typeof begun === "string") throw Error("No challenge");
    const challengeDigest = await sha256Hex(begun.challenge);
    if (!(await ceremonyOf(ctx.db, challengeDigest))) throw Error("The challenge was not stored");
    const unknown = { authenticatorData: "", clientDataJSON: "", signature: "" };
    await ctx.runMutation(internal.auth.finishPasskeyLogin, {
      challengeDigest,
      rpId,
      expectedOrigin: "https://" + rpId,
      response: { id: "AA", rawId: "AA", type: "public-key", clientExtensionResults: {}, response: unknown },
    });
    if (await ceremonyOf(ctx.db, challengeDigest)) throw Error("The challenge was not used up");
    const { accessToken } = await ctx.runMutation(components.auth.public._internal_dangerous_signIn, {
      claims: { method: "passkey", profile: {} },
      componentPath: "authPasskey",
      userId: "health",
      ...authTtl,
    });
    throw new ConvexError(accessToken);
  },
});

export const removePasskey = internalMutation({
  args: { sessionId: v.string(), accountId: v.string(), passkeyId: v.string() },
  returns: v.union(v.literal("denied"), v.literal("last"), v.literal("removed")),
  handler: async (ctx, { sessionId, accountId, passkeyId }) => {
    const account = await signedIn(ctx, sessionId, "fresh", accountId);
    if (!account) return "denied" as const;
    const passkeys = await ctx.runQuery(components.authPasskey.registration.listPasskeys, { userId: account._id });
    if (!passkeys.some((p) => p.passkeyId === passkeyId)) return "denied" as const;
    const strongCount = passkeys.length + (account.providers?.length ?? 0);
    if (strongCount <= 1) return "last" as const;
    const removed = await ctx.runMutation(components.authPasskey.registration.deletePasskey, {
      userId: account._id,
      passkeyId,
    });
    if (!removed.success) return "denied" as const;
    // A proof records the method, not which passkey, so no other session can be shown not to use it.
    await revokeAccountSessions(ctx, account, sessionId);
    return "removed" as const;
  },
});

// --- Social OAuth flows (Apple, Google, GitHub) via @convex-dev/auth components ---

export const beginOauth = internalMutation({
  args: {
    provider: oauthProvider,
    redirectTo: v.string(),
    rpOrigin: v.string(),
    reauth: v.optional(v.boolean()),
  },
  returns: v.union(
    v.literal("denied"),
    v.literal("unavailable"),
    v.object({ redirect: v.string(), state: v.string() }),
  ),
  handler: async (ctx, { provider, redirectTo, rpOrigin, reauth }) => {
    let parsed: URL;
    try {
      parsed = new URL(redirectTo);
    } catch {
      return "denied" as const;
    }
    if (parsed.origin !== rpOrigin) return "denied" as const;

    const cfg = providerConfig[provider];
    // Fail before calling the component so disabled providers never insert
    // permanent authorizationRequests rows.
    if (!configured(provider)) return "unavailable" as const;

    const state = random();
    const codeVerifier = random();
    const created = await ctx.runMutation(cfg.component.provider._internal_dangerous_createAuthorizationRequest, {
      stateHash: await sha256Hex(state),
      redirectTo,
      codeVerifier,
    });
    if (!created.clientId) return "unavailable" as const;

    const url = new URL(cfg.authorizationEndpoint);
    if (reauth && provider === "google") url.searchParams.set("prompt", "login");
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", created.clientId);
    url.searchParams.set("redirect_uri", created.callbackUrl);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", await sha256Base64Url(codeVerifier));
    url.searchParams.set("code_challenge_method", "S256");
    if (cfg.scopes.length) url.searchParams.set("scope", cfg.scopes.join(" "));
    if (cfg.callbackMethod === "POST") url.searchParams.set("response_mode", "form_post");
    return { redirect: url.toString(), state };
  },
});

export const finishOauth = internalMutation({
  args: {
    provider: oauthProvider,
    code: v.string(),
    state: v.string(),
    mode: v.optional(v.union(v.literal("signIn"), v.literal("link"), v.literal("reauth"))),
    sessionId: v.optional(v.string()),
    accountId: v.optional(v.string()),
  },
  returns: v.union(
    v.literal("denied"),
    v.literal("closed"),
    v.literal("capacity"),
    v.literal("conflict"),
    v.literal("linked"),
    sessionReply,
  ),
  handler: async (
    ctx,
    { provider, code, state, mode = "signIn", sessionId, accountId },
  ): Promise<"denied" | "closed" | "capacity" | "conflict" | "linked" | SessionReply> => {
    const cfg = providerConfig[provider];
    const ticket = await ctx.runMutation(cfg.component.provider.claimTicket, {
      ticketCodeHash: await sha256Hex(code),
      stateHash: await sha256Hex(state),
    });
    if (!ticket) return "denied" as const;

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(await decryptTicketPayload(code, ticket.encryptedPayload)) as Record<string, unknown>;
    } catch {
      return "denied" as const;
    }
    const providerAccountId = cfg.extractId(payload);
    if (!providerAccountId) return "denied" as const;

    const existingUserId = await ctx.runQuery(cfg.component.provider.getUserIdByAccount, { providerAccountId });

    if (mode === "link") {
      if (!sessionId || !accountId) return "denied" as const;
      const account = await signedIn(ctx, sessionId, "fresh", accountId);
      if (!account) return "denied" as const;
      if (existingUserId && existingUserId !== account._id) return "conflict" as const;
      const providers = account.providers ?? [];
      // Strictly one identity per provider per account.
      if (!existingUserId && providers.includes(provider)) return "conflict" as const;
      if (!existingUserId) {
        await ctx.runMutation(cfg.component.provider._internal_dangerous_createAccount, {
          providerAccountId,
          userId: account._id,
        });
      }
      if (!providers.includes(provider)) {
        await ctx.db.patch(account._id, { providers: [...providers, provider] });
        await count(ctx.db, "oauth.linked");
      }
      return "linked" as const;
    }

    if (mode === "reauth") {
      if (!sessionId || !accountId) return "denied" as const;
      const account = await signedIn(ctx, sessionId, undefined, accountId);
      if (!account || existingUserId !== account._id) return "denied" as const;
      return openExistingSession(ctx, account, provider, cfg.componentPath);
    }

    if (existingUserId !== null) {
      const idDoc = ctx.db.normalizeId("accounts", existingUserId);
      const account = idDoc ? await ctx.db.get(idDoc) : null;
      if (!account || account.deleting) return "denied" as const;
      const providers = account.providers ?? [];
      if (!providers.includes(provider)) {
        await ctx.db.patch(account._id, { providers: [...providers, provider] });
      }
      return openExistingSession(ctx, account, provider, cfg.componentPath);
    }

    const admission = await signupCapacity(ctx.db);
    if (admission === "closed") return "closed" as const;
    if (admission === "capacity") return "capacity" as const;

    const tokens: TokenBundle = await ctx.runMutation(components.auth.public._internal_dangerous_signUp, {
      claims: { method: provider, profile: { id: providerAccountId } },
      componentPath: cfg.componentPath,
      createUserHandle: await createFunctionHandle(internal.auth.createAuthAccount),
      ...authTtl,
    });
    await ctx.runMutation(cfg.component.provider._internal_dangerous_createAccount, {
      providerAccountId,
      userId: tokens.userId,
    });
    const account = (await ctx.db.get(tokens.userId as GenericId<"accounts">))!;
    return recordSessionProof(ctx, account, tokens, provider);
  },
});

export const removeOauth = internalMutation({
  args: { sessionId: v.string(), accountId: v.string(), provider: oauthProvider },
  returns: v.union(v.literal("denied"), v.literal("last"), v.literal("removed")),
  handler: async (ctx, { sessionId, accountId, provider }) => {
    const account = await signedIn(ctx, sessionId, "fresh", accountId);
    if (!account) return "denied" as const;
    const providers = account.providers ?? [];
    if (!providers.includes(provider)) return "denied" as const;
    const passkeys = await ctx.runQuery(components.authPasskey.registration.listPasskeys, { userId: account._id });
    if (passkeys.length + providers.length <= 1) return "last" as const;
    await ctx.runMutation(providerConfig[provider].component.provider.deleteUser, { userId: account._id });
    const next = providers.filter((p) => p !== provider);
    await ctx.db.patch(account._id, { providers: next.length ? next : undefined });
    await revokeAccountSessions(ctx, account, sessionId);
    await count(ctx.db, "oauth.removed");
    return "removed" as const;
  },
});

// --- Fingerprint-only email code session opening on @convex-dev/auth ---

export const openEmailSession = internalMutation({
  args: { accountId: v.string() },
  returns: v.union(v.literal("denied"), v.literal("capacity"), sessionReply),
  handler: async (ctx, { accountId }) => {
    const account = await ctx.db
      .query("accounts")
      .withIndex("by_account", (q) => q.eq("accountId", accountId))
      .unique();
    if (!account || account.deleting) return "denied" as const;
    return openExistingSession(ctx, account, "email", "email");
  },
});

// --- An installed client's own session, authorized by the signed-in portal ---

// The client keeps a random secret and shows the page only its hash. Any live
// session but another client's can authorize that hash.
export const beginHandoff = internalMutation({
  args: { sessionId: v.string(), accountId: v.string(), verifier: v.string(), rpId: v.string() },
  returns: v.union(v.literal("denied"), v.literal("authorized")),
  handler: async (ctx, { sessionId, accountId, verifier, rpId }) => {
    const account = await signedIn(ctx, sessionId, undefined, accountId);
    const proof = await proofOf(ctx.db, sessionId);
    if (!account || proof?.method === "handoff" || (await ceremonyOf(ctx.db, verifier))) return "denied" as const;
    await ctx.db.insert("passkeyCeremonies", {
      digest: verifier,
      purpose: "handoff",
      rpId,
      accountId,
      sessionId,
      expiresAt: Date.now() + challengeMs,
    });
    return "authorized" as const;
  },
});

export const finishHandoff = internalMutation({
  args: { verifier: v.string(), rpId: v.string() },
  returns: v.union(v.literal("denied"), v.literal("capacity"), sessionReply),
  handler: async (ctx, { verifier, rpId }): Promise<"denied" | "capacity" | SessionReply> => {
    const grant = await ceremonyOf(ctx.db, verifier);
    if (grant?.purpose !== "handoff") return "denied" as const;
    await ctx.db.delete(grant._id);
    if (grant.expiresAt <= Date.now() || grant.rpId !== rpId || !grant.sessionId) return "denied" as const;
    const account = await signedIn(ctx, grant.sessionId, undefined, grant.accountId);
    return account ? openExistingSession(ctx, account, "handoff", "handoff") : ("denied" as const);
  },
});

// --- Logout, deletion, and backup-restore revocation ---

// Ends every session of the account except `keep`, the caller's own when it changes a sign-in method.
export async function revokeAccountSessions(ctx: MutationCtx, account: Doc<"accounts">, keep?: string) {
  const live = (await ctx.runQuery(components.auth.public.listSessions, { userId: account._id })).filter(
    (s) => s.sessionId !== keep,
  );
  if (live.length > 0) {
    await ctx.runMutation(components.auth.public.revokeSessions, {
      sessionIds: live.map((s) => s.sessionId),
    });
  }
  const proofs = await ctx.db
    .query("sessionProofs")
    .withIndex("by_account", (q) => q.eq("accountId", account.accountId))
    .take(100);
  for (const row of proofs) if (row.sessionId !== keep) await ctx.db.delete(row._id);
}

// Called inside startOver(..., deleting = true) to erase every credential and
// session across all mounted @convex-dev/auth components atomically.
export async function eraseAccountAuth(ctx: MutationCtx, account: Doc<"accounts">) {
  await revokeAccountSessions(ctx, account);
  await ctx.runMutation(components.authPasskey.registration.deleteUser, { userId: account._id });
  for (const provider of oauthProviders) {
    await ctx.runMutation(providerConfig[provider].component.provider.deleteUser, { userId: account._id });
  }
  const ceremonies = await ctx.db
    .query("passkeyCeremonies")
    .withIndex("by_account", (q) => q.eq("accountId", account.accountId))
    .take(100);
  for (const row of ceremonies) await ctx.db.delete(row._id);
}
