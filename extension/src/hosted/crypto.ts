// Key custody of a hosted device (docs/encryption.md §10): what the service
// stores is made here and opened here. The primitives are ../crypto's.
import { randomBytes } from "@noble/hashes/utils.js";
import {
  CROCKFORD_ALPHABET,
  decryptAccountKeyFromApproval,
  decryptBytesWithSdek,
  decryptWithSdek,
  encryptAccountKeyForRequest,
  encryptBytesWithSdek,
  encryptWithSdek,
  fromB64,
  generateAuthRequestKeyPair,
  getSdek,
  hkdfSha256,
  toB64,
  toCrockford,
  unwrapAccountKey,
  wrapAccountKey,
  type EncryptionEnvelope,
} from "../crypto";
import type { DeviceRecord } from "../storage/db";
import { isHosted } from "./service";

const utf8 = (text: string) => new TextEncoder().encode(text);
const context = (...parts: Array<string | number>) => JSON.stringify(parts);

/** 32 random bytes as the service writes every secret and ID: 43 characters. */
export const randomSecret = (): string => toB64(randomBytes(32));

/** What the service keeps of a secret: SHA-256 of its text, lowercase hex. */
export async function verifierOf(secret: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(secret)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The roots of earlier generations, newest last. */
export type Keyring = Array<[generation: number, root: string]>;

/** The part of a hosted device's keys no custom device has. `DeviceRecord`
 * holds it as one encrypted JSON string. */
export interface HostedKeys {
  /** The device's static P-256 key: a rotation seals the new root to it. */
  identity: JsonWebKey;
  earlier: Keyring;
  /** The wrap of a kit made here, until the saved copy is verified. */
  kit?: { kitId: string; wrap: string };
  /** This device's name, until the account has its label. */
  name?: string;
}

/** The public half of a device's identity key, as the service lists it. */
export function identityKey({ x, y }: JsonWebKey): string {
  return toB64(new Uint8Array([4, ...fromB64(x!), ...fromB64(y!)]));
}

export function hostedKeys(device: DeviceRecord): HostedKeys {
  if (!device.hostedKeys) throw new Error("not a hosted device");
  return JSON.parse(device.hostedKeys) as HostedKeys;
}

/** A new device's secret and identity key, and what the service gets of them. */
export async function createDeviceGrant() {
  const token = randomSecret();
  const identity = await generateAuthRequestKeyPair();
  return {
    token,
    identity: identity.privateKeyJwk,
    wire: { publicKey: identity.publicKey, verifier: await verifierOf(token) },
  };
}

/** The key that opens `keyVersion`: each hosted generation has its own root,
 * a custom account one key for all versions. Undefined if this device was
 * never given it. */
export function rootFor(device: DeviceRecord, keyVersion: number): string | undefined {
  if (!isHosted(device) || keyVersion === device.accountKeyVersion) return device.accountKey;
  return hostedKeys(device).earlier.find(([generation]) => generation === keyVersion)?.[1];
}

/** Derives each key version's SDEK once per batch instead of per operation. */
export function createSdekResolver(device: DeviceRecord): (keyVersion: number) => Promise<Uint8Array> {
  const sdekByVersion = new Map<number, Uint8Array>();
  return async (keyVersion: number): Promise<Uint8Array> => {
    let sdek = sdekByVersion.get(keyVersion);
    if (!sdek) {
      const root = rootFor(device, keyVersion);
      if (!root) throw new Error(`no key for generation ${keyVersion}`);
      sdek = await getSdek(root, keyVersion);
      sdekByVersion.set(keyVersion, sdek);
    }
    return sdek;
  };
}

/** `envelope` as the account takes it now: one sealed before the keys changed
 * is sealed again, so a device removed since can't open it. */
export async function underCurrentKey(
  device: DeviceRecord,
  envelope: EncryptionEnvelope,
  aad: Uint8Array,
): Promise<EncryptionEnvelope> {
  const generation = device.accountKeyVersion;
  if (envelope.keyVersion === generation) return envelope;
  const root = rootFor(device, envelope.keyVersion);
  if (!root) throw new Error(`no key for generation ${envelope.keyVersion}`);
  const content = decryptBytesWithSdek(envelope, await getSdek(root, envelope.keyVersion), aad);
  return encryptBytesWithSdek(content, await getSdek(device.accountKey, generation), generation, aad);
}

// --- Recovery kit (docs/encryption.md §9.1, §10.1) ---------------------------

const CODE_BYTES = 20;
const CODE_CHARS = (CODE_BYTES * 8) / 5;

/** The bytes of a typed code. Reads I and L as 1 and O as 0, and ignores case,
 * spaces and dashes; undefined for anything else. Mirrors `parseRecoveryCode`
 * in web/src/crypto. */
export function parseRecoveryCode(input: string): Uint8Array | undefined {
  const text = input.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
  if (text.length !== CODE_CHARS) return undefined;
  const bytes = new Uint8Array(CODE_BYTES);
  let [bits, value, index] = [0, 0, 0];
  for (const char of text) {
    const digit = CROCKFORD_ALPHABET.indexOf(char);
    if (digit < 0) return undefined;
    value = ((value << 5) | digit) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bytes[index++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  return bytes;
}

export async function recoveryKeys(code: Uint8Array): Promise<{ proof: string; kek: Uint8Array }> {
  return {
    proof: toB64(await hkdfSha256(code, "xenonsync-recovery-auth-v1")),
    kek: await hkdfSha256(code, "xenonsync-recovery-kek-v1"),
  };
}

export interface RecoveryKit {
  service: string;
  accountId: string;
  generation: number;
  kitId: string;
  code: string;
}

const kitContext = (accountId: string, kitId: string) => context("xenon-sync/recovery-kit/v1", accountId, kitId);

/** A new code for `root`, and what the service gets of it. */
export async function createKit(accountId: string, root: string) {
  const code = randomBytes(CODE_BYTES);
  const { proof, kek } = await recoveryKeys(code);
  const kitId = randomSecret();
  const wrap = wrapAccountKey(kek, fromB64(root), kitContext(accountId, kitId));
  return { kitId, code: toCrockford(code), wire: { kitId, verifier: await verifierOf(proof), wrap } };
}

/** The root a kit opens. Throws if the code or the kit is another one. */
export async function openKit(kit: Pick<RecoveryKit, "accountId" | "kitId" | "code">, wrap: string): Promise<string> {
  const code = parseRecoveryCode(kit.code);
  if (!code) throw new Error("malformed recovery code");
  return toB64(unwrapAccountKey((await recoveryKeys(code)).kek, wrap, kitContext(kit.accountId, kit.kitId)));
}

/** The saved text of a kit. The names are fixed, so a kit saved in one
 * language can be read in another. */
export function formatKit(kit: RecoveryKit): string {
  return [
    "Xenon Account recovery kit",
    `Service: ${kit.service}`,
    `Account: ${kit.accountId}`,
    `Generation: ${kit.generation}`,
    `Kit: ${kit.kitId}`,
    `Code: ${kit.code}`,
    "",
  ].join("\n");
}

/** Reads a saved kit back; undefined unless every field is there. */
export function parseKit(text: string): RecoveryKit | undefined {
  const field = (name: string, value: string) => new RegExp(`^\\s*${name}:\\s*(${value})\\s*$`, "im").exec(text)?.[1];
  const service = field("Service", "\\S+");
  const accountId = field("Account", "[\\w-]{43}");
  const generation = field("Generation", "[1-9]\\d{0,8}");
  const kitId = field("Kit", "[\\w-]{43}");
  const code = field("Code", "[\\w -]+");
  if (!service || !accountId || !generation || !kitId || !code || !parseRecoveryCode(code)) return undefined;
  return { service, accountId, generation: Number(generation), kitId, code };
}

// --- Pairing and rotation ----------------------------------------------------

export interface PairingContext {
  accountId: string;
  generation: number;
  requestId: string;
  deviceId: string;
}

/** The associated data of a pairing grant. */
export const pairingContext = (p: PairingContext): string =>
  context("xenon-sync/pairing/v1", p.accountId, p.generation, p.requestId, p.deviceId);

const rekeyContext = (accountId: string, generation: number, deviceId: string) =>
  context("xenon-sync/rekey/v1", accountId, generation, deviceId);

/** Seals a new root to one device's identity key. */
export async function sealRekey(
  root: string,
  publicKey: string,
  target: { accountId: string; generation: number; deviceId: string },
): Promise<string> {
  const { approverPublicKey, encryptedAccountKey } = await encryptAccountKeyForRequest(
    root,
    publicKey,
    rekeyContext(target.accountId, target.generation, target.deviceId),
  );
  return JSON.stringify([approverPublicKey, encryptedAccountKey]);
}

export async function openRekey(
  wrap: string,
  identity: JsonWebKey,
  target: { accountId: string; generation: number; deviceId: string },
): Promise<string> {
  const [publicKey, sealed] = JSON.parse(wrap) as [string, string];
  const aad = rekeyContext(target.accountId, target.generation, target.deviceId);
  return toB64(await decryptAccountKeyFromApproval(identity, publicKey, sealed, aad));
}

const KEYRING_LIMIT = 12_288;
const keyringAad = (accountId: string, generation: number) => utf8(context("keyring", accountId, generation));

/** Seals the earlier roots under the new one. Undefined past the service's
 * limit: leaving a root out would make what it protects unreadable.
 * ponytail: that ends key changes after about 130. Re-encrypt old records and
 * retire their roots before it matters. */
export async function sealKeyring(
  earlier: Keyring,
  accountId: string,
  generation: number,
  root: string,
): Promise<string | undefined> {
  const sdek = await getSdek(root, generation);
  const sealed = JSON.stringify(encryptWithSdek(earlier, sdek, generation, keyringAad(accountId, generation)));
  return sealed.length <= KEYRING_LIMIT ? sealed : undefined;
}

export async function openKeyring(
  sealed: string | undefined,
  accountId: string,
  generation: number,
  root: string,
): Promise<Keyring> {
  if (sealed === undefined) return [];
  const envelope = JSON.parse(sealed) as EncryptionEnvelope;
  const aad = keyringAad(accountId, generation);
  const plain = decryptBytesWithSdek(envelope, await getSdek(root, generation), aad);
  return JSON.parse(new TextDecoder().decode(plain)) as Keyring;
}

// --- Device labels -----------------------------------------------------------

/** Keeps the sealed label well under the service's 1,024 characters. */
export const MAX_DEVICE_NAME = 64;

/** A device's name together with its identity key. The label is sealed under
 * the account's key, so a listed device whose key it doesn't hold was not put
 * there by one of the account's devices. */
export interface DeviceLabel {
  name: string;
  key: string;
}

export interface SealedLabel {
  sealed: string;
  revision: number;
}

const labelAad = (deviceId: string, generation: number, revision: number) =>
  utf8(context("deviceLabel", deviceId, generation, revision));

export async function sealLabel(
  device: DeviceRecord,
  target: string,
  { name, key }: DeviceLabel,
  revision: number,
): Promise<SealedLabel> {
  const generation = device.accountKeyVersion;
  const sdek = await getSdek(device.accountKey, generation);
  const aad = labelAad(target, generation, revision);
  const envelope = encryptWithSdek({ name: name.slice(0, MAX_DEVICE_NAME), key }, sdek, generation, aad);
  return { sealed: JSON.stringify(envelope), revision };
}

/** A device's label, or undefined for one this device can't read. */
export async function openLabel(
  device: DeviceRecord,
  target: string,
  label: SealedLabel | undefined,
): Promise<DeviceLabel | undefined> {
  if (!label) return undefined;
  try {
    const envelope = JSON.parse(label.sealed) as EncryptionEnvelope;
    const root = rootFor(device, envelope.keyVersion);
    if (!root) return undefined;
    const sdek = await getSdek(root, envelope.keyVersion);
    const aad = labelAad(target, envelope.keyVersion, label.revision);
    const { name, key } = decryptWithSdek(envelope, sdek, aad) as { name?: unknown; key?: unknown };
    if (typeof name !== "string" || !name.trim() || typeof key !== "string") return undefined;
    return { name: name.slice(0, MAX_DEVICE_NAME), key };
  } catch {
    return undefined;
  }
}
