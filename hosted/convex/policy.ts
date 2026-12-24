import type { Infer } from "convex/values";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import type { authMethod, envelope } from "./schema";
import type { DatabaseReader } from "./_generated/server";

export const oauthProviders = ["apple", "google", "github"] as const;
export type OAuthProvider = (typeof oauthProviders)[number];

export const vaultPaths = [
  "vault/initialize",
  "recovery/begin",
  "recovery/finish",
  "pairing/begin",
  "devices/revoke",
  "reset/begin",
  "reset/finish",
  "delete/begin",
  "delete/finish",
];
// The only paths an installed client's own page or worker may call from its
// browser-extension origin. Everything else answers the portal alone.
export const clientPaths = [
  "handoff/finish",
  "inventory",
  "logout",
  "vault/initialize",
  "recovery/begin",
  "recovery/finish",
  "pairing/begin",
];
// Every account HTTP route, after the shared /api/xenon/v1/accounts/ prefix.
export const routes = [
  "begin",
  "finish",
  "inventory",
  "logout",
  "renew",
  "email/begin",
  "email/finish",
  "email/remove",
  "passkeys/begin",
  "passkeys/remove",
  "oauth/begin",
  "oauth/finish",
  "oauth/remove",
  "handoff/begin",
  "handoff/finish",
  ...vaultPaths,
];

export const challengeMs = 120_000;
// A strong session lasts an hour and can be renewed for up to renewableMs after its sign-in. A weak one ends sooner.
export const sessionMs = (method: Infer<typeof authMethod>) => (isStrong(method) ? 3_600_000 : 900_000);
export const renewableMs = 43_200_000;
// Convex signs no token for longer than an hour. sessionProofs ends a weak session before its token does.
export const accessTokenTtlSeconds = 3600;
export const sessionMaxLifetimeSeconds = 3601;
export const sessionLimit = 8;
// Of those, how many may go back to one sign-in: one in use, the one it replaced and one whose reply got lost.
export const renewedLimit = 3;
// Sensitive changes need a strong session (passkey or OAuth) proved within the last five minutes.
export const freshMs = 300_000;
// Passkeys per account. Deletion removes them in one transaction.
export const maxPasskeys = 10;

export const random = () => isoBase64URL.fromBuffer(crypto.getRandomValues(new Uint8Array(32)));
export const digest = async (text: string) =>
  isoBase64URL.fromBuffer(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));

// A passkey or social sign-in. An email code and a client handoff open weak sessions.
export const isStrong = (method: Infer<typeof authMethod>) => method !== "email" && method !== "handoff";

export function isOAuthProvider(value: unknown): value is OAuthProvider {
  return typeof value === "string" && (oauthProviders as readonly string[]).includes(value);
}

// Keep a cumulative public allowance separate from live account capacity.
// Neither a fresh rate window nor toggling signup renews this allowance.
export async function signupCapacity(db: DatabaseReader) {
  if (process.env.XENON_REGISTRATION !== "true") return "closed" as const;
  const current = await db.query("capacity").unique();
  const accounts = current?.accounts ?? 0;
  const publicSignups = current?.publicSignups ?? accounts;
  if (accounts >= limit("MAX_ACCOUNTS", 1000) || publicSignups >= limit("SIGNUP_ALLOWANCE", 100))
    return "capacity" as const;
  return { current, accounts: accounts + 1, publicSignups: publicSignups + 1 };
}

export function relyingParty() {
  const id = process.env.XENON_RP_ID;
  if (!id || id.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(id)) {
    return null;
  }
  return { id, origin: "https://" + id };
}

export function limit(name: string, fallback: number, maximum = Number.MAX_SAFE_INTEGER) {
  const value = process.env["XENON_" + name];
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > maximum || String(n) !== value) throw new Error("Invalid limit");
  return n;
}

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const encoded = /^[A-Za-z0-9_-]+$/;
export function validEnvelope(payload: Infer<typeof envelope>, maximum = 24 * 1024) {
  const { ciphertext, nonce, keyVersion, v, alg } = payload;
  if (
    v !== 2 ||
    alg !== "xchacha20poly1305" ||
    !positive(keyVersion) ||
    keyVersion > 0xffffffff ||
    nonce.length !== 32 ||
    !encoded.test(nonce) ||
    ciphertext.length < 22 ||
    ciphertext.length > maximum ||
    !encoded.test(ciphertext)
  )
    return false;
  // Unpadded base64url must have zero unused bits.
  switch (ciphertext.length % 4) {
    case 0:
      return true;
    case 2:
      return /[AQgw]$/.test(ciphertext);
    case 3:
      return /[AEIMQUYcgkosw048]$/.test(ciphertext);
    default:
      return false;
  }
}
