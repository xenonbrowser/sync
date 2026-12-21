// A synthetic client's key work, as docs/encryption.md specifies it: HKDF-SHA256
// with an empty salt, the account-key wrap (§2), record envelopes under
// SDEK_v(n) (§6) and the signed login-with-device approval (§9.2). Keys are random
// per run and never leave the test. The password and recovery code are
// skipped: the server only ever sees what HKDF derives from them.
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const require = createRequire(join(resolve(import.meta.dirname, ".."), "web", "package.json"));
const { xchacha20poly1305 } = await import(require.resolve("@noble/ciphers/chacha.js"));
const { ed25519 } = await import(require.resolve("@noble/curves/ed25519.js"));

const text = new TextEncoder();
export const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
export const unb64 = (value) => new Uint8Array(Buffer.from(value, "base64url"));
export const random = (length) => crypto.getRandomValues(new Uint8Array(length));

export async function hkdf(ikm, info, bits = 256) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: text.encode(info) };
  return new Uint8Array(await crypto.subtle.deriveBits(params, key, bits));
}

function sealed(key, plaintext, aad) {
  const nonce = random(24);
  return { nonce: b64(nonce), ciphertext: b64(xchacha20poly1305(key, nonce, aad).encrypt(plaintext)) };
}
const opened = (key, { nonce, ciphertext }, aad) =>
  xchacha20poly1305(key, unb64(nonce), aad).decrypt(unb64(ciphertext));

/** wrappedAK (§2): the account key under a KEK, no associated data. */
export const wrapKey = (kek, ak) => JSON.stringify({ v: 1, alg: "xchacha20poly1305", ...sealed(kek, ak) });
export const unwrapKey = (kek, wrapped) => opened(kek, JSON.parse(wrapped));

export const sdek = (ak, keyVersion = 1) => hkdf(ak, `xenonsync-sdek-v${keyVersion}`);

/** A record envelope (§6) bound to its object and operation type. */
export async function seal(ak, aad, value, keyVersion = 1) {
  const key = await sdek(ak, keyVersion);
  const body = sealed(key, text.encode(JSON.stringify(value)), text.encode(JSON.stringify(aad)));
  return { v: 2, keyVersion, alg: "xchacha20poly1305", ...body };
}
export async function open(ak, aad, envelope) {
  const { v, alg, keyVersion } = envelope;
  if (v !== 2 || alg !== "xchacha20poly1305" || !Number.isInteger(keyVersion) || keyVersion < 1)
    throw new Error(`unsupported record envelope v${v} ${alg} keyVersion ${keyVersion}`);
  const key = await sdek(ak, keyVersion);
  return JSON.parse(new TextDecoder().decode(opened(key, envelope, text.encode(JSON.stringify(aad)))));
}

// Login with device (§9.2): ECDH P-256, HKDF, the request ID as associated data.
const ECDH = { name: "ECDH", namedCurve: "P-256" };
const LABEL = "xenonsync-auth-request-v1";
async function requestKey(privateKey, peer) {
  const publicKey = await crypto.subtle.importKey("raw", unb64(peer), ECDH, false, []);
  return hkdf(
    new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256)),
    LABEL,
  );
}
export async function requestKeyPair() {
  const pair = await crypto.subtle.generateKey(ECDH, false, ["deriveBits"]);
  return { privateKey: pair.privateKey, publicKey: b64(await crypto.subtle.exportKey("raw", pair.publicKey)) };
}
// The approval key (§9.2): Ed25519 under the seed HKDF(AK, APPROVAL).
const APPROVAL = "xenonsync-approval-v1";
export const approvalPublicKey = async (ak) => b64(ed25519.getPublicKey(await hkdf(ak, APPROVAL)));
async function signApproval(ak, requestId, kind, requesterPublicKey) {
  const message = text.encode([APPROVAL, requestId, kind, requesterPublicKey].join("\n"));
  return b64(ed25519.sign(message, await hkdf(ak, APPROVAL)));
}

/** A new browser's approval: the account key sealed to the request, signed. */
export async function approveRequest(ak, requesterPublicKey, requestId) {
  const approvalSignature = await signApproval(ak, requestId, "device", requesterPublicKey);
  const approver = await requestKeyPair();
  const key = await requestKey(approver.privateKey, requesterPublicKey);
  const encryptedAccountKey = JSON.stringify({
    v: 1,
    alg: "xchacha20poly1305",
    ...sealed(key, ak, text.encode(requestId)),
  });
  return { encryptedAccountKey, approverPublicKey: approver.publicKey, approvalSignature };
}
export async function acceptApproval(privateKey, { encryptedAccountKey, approverPublicKey }, requestId) {
  return opened(
    await requestKey(privateKey, approverPublicKey),
    JSON.parse(encryptedAccountKey),
    text.encode(requestId),
  );
}
