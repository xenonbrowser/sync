import { v, type ObjectType } from "convex/values";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { internal } from "./_generated/api";
import { internalMutation, type ActionCtx, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import { findAccount, signedIn } from "./access";
import { codeMessage } from "./message";
import { count } from "./metrics";
import { digest, random, relyingParty } from "./policy";
import { lookup } from "./schema";

// Encryption §10.1 and §10.4: the address exists only in the HTTP action that
// delivers the code. Mutations, rows, jobs and errors see keyed fingerprints
// and digests, never the address or the code.
export const emailChallengeMs = 600_000;
const maxAttempts = 5;
const liveChallenges = 3;
const id = /^[a-zA-Z0-9_-]{43}$/;

type Lookup = ObjectType<typeof lookup>;

// XENON_EMAIL_KEYS lists `version:secret` pairs, newest first. Each secret is
// at least 32 random bytes in unpadded base64url. Invalid configuration
// disables email rather than guessing.
function lookupKeys() {
  const value = process.env.XENON_EMAIL_KEYS;
  if (!value) return null;
  const keys: Array<{ keyVersion: number; bytes: Uint8Array<ArrayBuffer> }> = [];
  for (const entry of value.split(",")) {
    const [version, secret, extra] = entry.trim().split(":");
    const keyVersion = Number(version);
    const previous = keys.at(-1)?.keyVersion ?? Infinity;
    if (extra !== undefined || !Number.isSafeInteger(keyVersion) || keyVersion < 1 || String(keyVersion) !== version)
      return null;
    if (keyVersion >= previous || !secret || !/^[A-Za-z0-9_-]{43,}$/.test(secret) || secret.length % 4 === 1)
      return null;
    keys.push({ keyVersion, bytes: isoBase64URL.toBuffer(secret) });
  }
  return keys;
}

function sender() {
  const apiKey = process.env.XENON_RESEND_API_KEY;
  const from = process.env.XENON_EMAIL_FROM;
  return apiKey && from ? { apiKey, from } : null;
}

export function emailTransport() {
  const keys = lookupKeys();
  const mail = sender();
  return keys && mail ? { keys, mail } : null;
}

// Conservative normalization: NFC, surrounding whitespace and case. Dots,
// plus tags and provider aliases stay significant.
function normalize(input: unknown) {
  if (typeof input !== "string" || input.length > 320) return null;
  const address = input.trim().normalize("NFC");
  const parts = address.split("@");
  if (parts.length !== 2 || address.length > 254 || /[\s\p{C}<>()[\]\\,;:"]/u.test(address)) return null;
  const [local, domain] = parts;
  if (
    !local ||
    local.length > 64 ||
    !/^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}]{2,63}$/u.test(domain)
  )
    return null;
  return { deliver: address, lookup: address.toLowerCase() };
}

async function fingerprints(keys: NonNullable<ReturnType<typeof lookupKeys>>, address: string) {
  const data = new TextEncoder().encode("xenon-sync/email-lookup/v1\0" + address);
  return Promise.all(
    keys.map(async ({ keyVersion, bytes }) => {
      const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const fingerprint = isoBase64URL.fromBuffer(new Uint8Array(await crypto.subtle.sign("HMAC", key, data)));
      return { keyVersion, fingerprint };
    }),
  );
}

function code() {
  const n = new Uint32Array(1);
  do crypto.getRandomValues(n);
  while (n[0] >= 4_294_000_000);
  return String(n[0] % 1_000_000).padStart(6, "0");
}

// Resend answers 400 and 422 to a message it finds invalid, such as one to an address that cannot exist. Only
// "failed" speaks against the service.
export async function deliver(
  mail: NonNullable<ReturnType<typeof sender>>,
  to: string,
  secret: string,
  key: string,
): Promise<"sent" | "invalid" | "failed"> {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: "Bearer " + mail.apiKey, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ from: mail.from, to: [to], ...codeMessage(secret, relyingParty()!.id) }),
  }).catch(() => null);
  // The reply is the same either way, so the log is the only sign of a message that was not accepted.
  if (!response) console.error("Resend did not answer for an account code");
  else if (!response.ok) console.error("Resend refused an account code with status " + response.status);
  // Resend's answer is in the status. A body that breaks off must not turn into a denial, which only a known address gets.
  await response?.body?.cancel().catch(() => {});
  if (response?.ok) return "sent";
  return response?.status === 400 || response?.status === 422 ? "invalid" : "failed";
}

export function findEmail(db: DatabaseReader, accountId: string) {
  return db
    .query("emails")
    .withIndex("by_account", (q) => q.eq("accountId", accountId))
    .first();
}

async function owner(db: DatabaseReader, candidates: Lookup[]) {
  for (const { fingerprint } of candidates) {
    const row = await db
      .query("emails")
      .withIndex("by_fingerprint", (q) => q.eq("fingerprint", fingerprint))
      .unique();
    if (row && (await findAccount(db, row.accountId))) return row;
  }
  return null;
}

// Removes lookup and pending codes. Account deletion must call this in its transaction.
export async function forgetEmail(db: DatabaseWriter, accountId: string) {
  for (const table of ["emails", "emailChallenges"] as const) {
    const rows = await db
      .query(table)
      .withIndex("by_account", (q) => q.eq("accountId", accountId))
      .take(100);
    for (const row of rows) await db.delete(row._id);
  }
}

// Keep one fingerprint per configured key version, so a code issued before a
// rotation still finds the address and its owner.
async function link(db: DatabaseWriter, accountId: string, candidates: Lookup[]) {
  for (const entry of candidates) {
    const row = await db
      .query("emails")
      .withIndex("by_fingerprint", (q) => q.eq("fingerprint", entry.fingerprint))
      .unique();
    if (!row) await db.insert("emails", { accountId, ...entry });
  }
}

// Retire keys oldest first. Fingerprints under a version older than every
// configured key can no longer be matched and are purged. With email
// unavailable, nothing is retired.
export async function retireFingerprints(db: DatabaseWriter) {
  const transport = emailTransport();
  if (!transport) return;
  const oldest = transport.keys.at(-1)!.keyVersion;
  const rows = await db
    .query("emails")
    .withIndex("by_version", (q) => q.lt("keyVersion", oldest))
    .take(1000);
  for (const row of rows) await db.delete(row._id);
}

export const request = internalMutation({
  args: {
    digest: v.string(),
    verifier: v.string(),
    sessionId: v.optional(v.string()),
    accountId: v.optional(v.string()),
    lookup: v.array(v.object(lookup)),
  },
  returns: v.union(
    v.literal("denied"),
    v.literal("limited"),
    v.object({ expiresAt: v.number(), deliver: v.boolean() }),
  ),
  handler: async (ctx, { digest, verifier, sessionId, accountId: expectedAccountId, lookup: [current, ...older] }) => {
    const { db } = ctx;
    const now = Date.now();
    let accountId: string | undefined;
    if (sessionId !== undefined) {
      const fresh = await signedIn(ctx, sessionId, "fresh", expectedAccountId);
      if (!fresh) return "denied" as const;
      accountId = fresh.accountId;
    }
    // The same ceiling applies to known and unknown addresses, and an account
    // cannot fan codes out to many addresses.
    const live = await db
      .query("emailChallenges")
      .withIndex("by_fingerprint", (q) => q.eq("fingerprint", current.fingerprint).gt("expiresAt", now))
      .take(liveChallenges);
    const sending = accountId
      ? await db
          .query("emailChallenges")
          .withIndex("by_account", (q) => q.eq("accountId", accountId).gt("expiresAt", now))
          .take(liveChallenges)
      : [];
    if (live.length === liveChallenges || sending.length === liveChallenges) return "limited" as const;
    const expiresAt = now + emailChallengeMs;
    await db.insert("emailChallenges", {
      digest,
      verifier,
      purpose: accountId ? "add" : "login",
      ...(accountId && { accountId }),
      ...current,
      older,
      attempts: 0,
      expiresAt,
    });
    return { expiresAt, deliver: !!accountId || !!(await owner(db, [current, ...older])) };
  },
});

export const verify = internalMutation({
  args: {
    digest: v.string(),
    verifier: v.string(),
    sessionId: v.optional(v.string()),
    accountId: v.optional(v.string()),
  },
  returns: v.union(v.literal("denied"), v.literal("conflict"), v.object({ accountId: v.string() })),
  handler: async (ctx, { digest, verifier, sessionId, accountId }) => {
    const { db } = ctx;
    const row = await db
      .query("emailChallenges")
      .withIndex("by_digest", (q) => q.eq("digest", digest))
      .unique();
    if (!row) return "denied" as const;
    if (row.expiresAt <= Date.now()) {
      await db.delete(row._id);
      return "denied" as const;
    }
    // A spent code keeps its row until the sweep, so it still counts against
    // the address's live codes and the guess limit holds.
    if (row.attempts >= maxAttempts) return "denied" as const;
    if (row.verifier !== verifier || (sessionId === undefined) !== (row.purpose === "login")) {
      await db.patch(row._id, { attempts: row.attempts + 1 });
      return "denied" as const;
    }
    await db.delete(row._id);
    const { keyVersion, fingerprint } = row;
    // A code issued under a retired key can no longer see every owner.
    const oldest = lookupKeys()?.at(-1)?.keyVersion;
    if (oldest === undefined || keyVersion < oldest) return "denied" as const;
    const candidates = [{ keyVersion, fingerprint }, ...row.older];
    const found = await owner(db, candidates);
    if (row.purpose === "login") {
      if (!found) return "denied" as const;
      // Add fingerprints under newer keys for an address verified earlier.
      await link(db, found.accountId, candidates);
      return { accountId: found.accountId };
    }
    const fresh = await signedIn(ctx, sessionId!, "fresh", accountId);
    if (!fresh || fresh.accountId !== row.accountId) return "denied" as const;
    if (found && found.accountId !== row.accountId) return "conflict" as const;
    await forgetEmail(db, row.accountId);
    await link(db, row.accountId, candidates);
    await count(db, "email.linked");
    return { accountId: row.accountId };
  },
});

export const remove = internalMutation({
  args: { sessionId: v.string(), accountId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { sessionId, accountId }) => {
    const fresh = await signedIn(ctx, sessionId, "fresh", accountId);
    if (!fresh) return false;
    if (await findEmail(ctx.db, fresh.accountId)) await count(ctx.db, "email.removed");
    await forgetEmail(ctx.db, fresh.accountId);
    return true;
  },
});

const status = (error: string, code: number) => Response.json({ error }, { status: code });

// Returns null for a malformed request; the router answers it with 401.
export async function emailRoute(ctx: ActionCtx, path: string, body: Record<string, unknown>, sessionId?: string) {
  const transport = emailTransport();
  if (!transport) return status("unavailable", 503);
  const { keys, mail } = transport;
  const { accountId, email, challenge, code: entered, ...rest } = body;
  if (Object.keys(rest).length) return null;
  let scopedSession: string | undefined;
  let scopedAccount: string | undefined;
  if (accountId !== undefined) {
    if (!sessionId || typeof accountId !== "string" || !id.test(accountId)) return null;
    scopedSession = sessionId;
    scopedAccount = accountId;
  }
  if (path === "email/remove") {
    if (!scopedSession || !scopedAccount || email !== undefined || challenge !== undefined || entered !== undefined)
      return null;
    return (await ctx.runMutation(internal.email.remove, { sessionId: scopedSession, accountId: scopedAccount }))
      ? Response.json({})
      : null;
  }
  if (path === "email/begin") {
    const address = normalize(email);
    if (!address || challenge !== undefined || entered !== undefined) return null;
    const handle = random();
    const secret = code();
    const digested = await digest(handle);
    const result = await ctx.runMutation(internal.email.request, {
      digest: digested,
      verifier: await digest(handle + ":" + secret),
      sessionId: scopedSession,
      accountId: scopedAccount,
      lookup: await fingerprints(keys, address.lookup),
    });
    if (result === "denied") return null;
    if (result === "limited") return status("limited", 429);
    // An unknown or failed delivery keeps the same response. The issued code stays valid until expiry.
    if (result.deliver && (await deliver(mail, address.deliver, secret, digested)) === "failed")
      await ctx.runMutation(internal.health.codeFailed, {}).catch(() => null);
    return Response.json({ challenge: handle, expiresAt: result.expiresAt });
  }
  if (typeof challenge !== "string" || !id.test(challenge) || typeof entered !== "string" || !/^\d{6}$/.test(entered))
    return null;
  if (email !== undefined) return null;
  const result = await ctx.runMutation(internal.email.verify, {
    digest: await digest(challenge),
    verifier: await digest(challenge + ":" + entered),
    sessionId: scopedSession,
    accountId: scopedAccount,
  });
  if (result === "conflict") return status("conflict", 409);
  if (result === "denied") return null;
  if (scopedSession) return Response.json({});
  const opened = await ctx.runMutation(internal.auth.openEmailSession, { accountId: result.accountId });
  if (opened === "capacity") return status("capacity", 409);
  if (opened === "denied") return null;
  return Response.json(opened);
}
