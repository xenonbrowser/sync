// The life of a hosted device (docs/protocol.md "Hosted vault API"): set up
// the account's keys, join, recover, remove, rotate. Every key operation
// happens here; the service sees public keys, verifiers and sealed text.
import { ApiError, ReauthRequiredError } from "../api/http";
import {
  accountKeyCheckPhrase,
  decryptAccountKeyFromApproval,
  encryptAccountKeyForRequest,
  fromB64,
  generateAccountKey,
  generateAuthRequestKeyPair,
  toB64,
} from "../crypto";
import {
  addDevice,
  changeDevice,
  clearJoining,
  getDevice,
  getJoining,
  putJoining,
  type DeviceRecord,
} from "../storage/db";
import {
  createDeviceGrant,
  createKit,
  hostedKeys,
  identityKey,
  openKeyring,
  openKit,
  openLabel,
  openRekey,
  pairingContext,
  parseKit,
  parseRecoveryCode,
  recoveryKeys,
  sealKeyring,
  sealLabel,
  sealRekey,
  type HostedKeys,
  type Keyring,
  type PairingContext,
  type RecoveryKit,
  type SealedLabel,
} from "./crypto";
import {
  assertHostedCompatible,
  callAccount,
  callFunction,
  hostedService,
  isHosted,
  type FunctionKind,
} from "./service";

/** A management session from the portal handoff. Kept in memory only. */
export interface Session {
  accountId: string;
  token: string;
  expiresAt: number;
}

export interface VaultState {
  kit: { kitId: string; confirmed: boolean } | null;
  /** A device was removed: nothing new is accepted until the keys change. */
  rotate: boolean;
  devices: Array<{ deviceId: string; active: boolean; publicKey?: string; label?: SealedLabel }>;
}

/** Whether the account has keys yet, as `inventory` reports it. */
export type VaultStatus = "empty" | "ready" | "rotate" | "erasing";

/** Trades the secret of an authorized handoff for a session of this client's
 * own. An incompatible service never gets the secret. */
export async function redeemHandoff(secret: string): Promise<{ session: Session; vault: VaultStatus }> {
  await assertHostedCompatible();
  const { accountId, token, expiresAt } = await callAccount<Session>("handoff/finish", { secret });
  const { vault } = await callAccount<{ vault: VaultStatus }>("inventory", { accountId }, token);
  return { session: { accountId, token, expiresAt }, vault };
}

/** Frees the session's place at the service. It would end by itself. */
export async function endSession({ accountId, token }: Session): Promise<void> {
  await callAccount("logout", { accountId }, token).catch(() => {});
}

const NO_ACCESS = "this device no longer has access to the account";

const problem = (code: string, message: string) => new ApiError(message, 0, code);

async function hostedDevice(): Promise<DeviceRecord> {
  const device = await getDevice();
  if (!device || !isHosted(device)) throw new ReauthRequiredError("no hosted device");
  return device;
}

export const proofOf = (device: DeviceRecord) => ({
  accountId: device.userId,
  deviceId: device.deviceId,
  generation: device.accountKeyVersion,
  token: device.refreshToken,
});

/** `changeDevice`, for a caller that can't go on without the device. */
async function updateDevice(
  { deviceId }: DeviceRecord,
  change: (current: DeviceRecord) => DeviceRecord,
): Promise<DeviceRecord> {
  const updated = await changeDevice(deviceId, change);
  if (!updated) throw new ReauthRequiredError("the device was disconnected");
  return updated;
}

const withKeys = (device: DeviceRecord, changes: Partial<HostedKeys>): DeviceRecord => ({
  ...device,
  hostedKeys: JSON.stringify({ ...hostedKeys(device), ...changes }),
});

/** What a call sends besides the proof. Made anew when the keys changed, for
 * content that has to be sealed under the current ones. */
type DeviceArgs = object | ((device: DeviceRecord) => object | Promise<object>);

/** Calls `path` as this device. Null means the service refused the grant: the
 * keys may have changed, so the new ones are fetched once before giving up. */
export async function callAsDevice<T>(kind: FunctionKind, path: string, args: DeviceArgs = {}): Promise<T> {
  const send = async (as: DeviceRecord) =>
    callFunction<T | null>(kind, path, { ...proofOf(as), ...(typeof args === "function" ? await args(as) : args) });
  const device = await hostedDevice();
  if (device.accessLost) throw new ReauthRequiredError(NO_ACCESS);
  const reply = await send(device);
  if (reply !== null) return reply;
  const rekeyed = await adoptRekey(device);
  const retried = rekeyed ? await send(rekeyed) : null;
  if (retried === null) {
    await updateDevice(device, (current) => ({ ...current, accessLost: true }));
    throw new ReauthRequiredError(NO_ACCESS);
  }
  return retried;
}

/** How long one call waits for the account's shared rate limit to refill. */
const MAX_PACE_MS = 10_000;

/** `callAsDevice` for the writes that share one rate limit. A refused call
 * changed nothing, so it is repeated as it was once the wait is over. */
export async function callPaced<T>(kind: FunctionKind, path: string, args: DeviceArgs): Promise<T> {
  for (let waited = 0; ;) {
    const reply = await callAsDevice<T | { error: "rate_limited"; retryAfterMs: number }>(kind, path, args);
    if (typeof reply !== "object" || !reply || !("error" in reply)) return reply as T;
    const wait = Math.max(reply.retryAfterMs, 50);
    waited += wait;
    if (waited > MAX_PACE_MS) throw new ApiError(`${path} is rate limited`, 429, reply.error, Math.ceil(wait / 1000));
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** Lets the user try a refused device once more. */
export async function retryAccess(): Promise<void> {
  const device = await getDevice();
  if (device?.accessLost) await updateDevice(device, (current) => ({ ...current, accessLost: undefined }));
}

export const vaultState = () => callAsDevice<VaultState>("query", "vault:state");

// --- Enrollment --------------------------------------------------------------

type Grant = Awaited<ReturnType<typeof createDeviceGrant>>;
type Enrolled = { deviceId: string; generation: number };

/** What this browser stores once it is enrolled. */
const newDevice = (
  accountId: string,
  { deviceId, generation }: Enrolled,
  grant: Pick<Grant, "token" | "identity">,
  root: string,
  keys: Omit<HostedKeys, "identity">,
): DeviceRecord => ({
  id: "self",
  profile: "hosted",
  serverUrl: hostedService!.accounts,
  deviceId,
  userId: accountId,
  email: "",
  accessToken: "",
  accessTokenExpiresAt: "",
  refreshToken: grant.token,
  accountKey: root,
  accountKeyVersion: generation,
  hostedKeys: JSON.stringify({ identity: grant.identity, ...keys } satisfies HostedKeys),
});

/** Runs an enrolling request for `joining`, whose device ID the service picks.
 * The request can claim the vault or spend the recovery kit even if its reply
 * never arrives, so the device's keys are stored first. */
async function enroll(session: Session, joining: DeviceRecord, request: () => Promise<Enrolled>): Promise<Enrolled> {
  await putJoining(joining);
  let enrolled: Enrolled | undefined;
  try {
    enrolled = await request();
  } catch (err) {
    if (err instanceof ApiError && err.status < 500) await clearJoining();
    else enrolled = await findJoined(session, joining);
    if (!enrolled) throw err;
  }
  await adopt({ ...joining, deviceId: enrolled.deviceId, accountKeyVersion: enrolled.generation });
  return enrolled;
}

/** The account's device that `joining`'s secret opens. If there is none, the
 * request never counted and what it left is dropped. */
async function findJoined({ accountId, token }: Session, joining: DeviceRecord): Promise<Enrolled | undefined> {
  const { enrolled } = await callAccount<{ enrolled: string[] }>("inventory", { accountId }, token);
  for (const deviceId of enrolled.reverse()) {
    const proof = proofOf({ ...joining, deviceId });
    if (await callFunction("query", "vault:state", proof)) return { deviceId, generation: proof.generation };
  }
  await clearJoining();
  return undefined;
}

/** Finishes joining `session`'s account if this browser was cut off after the
 * service enrolled it. The kit made then was never shown: replace it. */
export async function resumeJoining(session: Session): Promise<boolean> {
  const joining = await getJoining();
  if (joining?.userId !== session.accountId) return false;
  const enrolled = await findJoined(session, joining);
  if (!enrolled) return false;
  await adopt({ ...joining, deviceId: enrolled.deviceId });
  return true;
}

/** Stores the enrolled device and tells the account's other devices its name.
 * If that fails, the next live connection tells them. */
async function adopt(device: DeviceRecord): Promise<void> {
  // Enrolling took requests; another window may have connected meanwhile.
  if (!(await addDevice({ ...device, id: "self" }))) {
    throw problem("already_connected", "this browser is already connected");
  }
  await announceName(device).catch((err) => console.warn("Xenon Sync: could not name this device", err));
}

const kitText = (accountId: string, generation: number, kit: { kitId: string; code: string }): RecoveryKit => ({
  service: hostedService!.accounts,
  accountId,
  generation,
  kitId: kit.kitId,
  code: kit.code,
});

/** Claims the account's empty vault with a new root. Returns the kit to save. */
export async function setUpVault(session: Session, name: string): Promise<RecoveryKit> {
  const { accountId } = session;
  const root = toB64(generateAccountKey());
  const grant = await createDeviceGrant();
  const kit = await createKit(accountId, root);
  // ponytail: a lost reply is reconciled at generation 1 only. After a reset
  // the generation is higher, and the user resets once more.
  const joining = { deviceId: "", generation: 1 };
  const enrolled = await enroll(
    session,
    newDevice(accountId, joining, grant, root, { earlier: [], kit: kit.wire, name }),
    () => callAccount("vault/initialize", { accountId, device: grant.wire, kit: kit.wire }, session.token),
  );
  return kitText(accountId, enrolled.generation, kit);
}

/** The kit in `text`, checked against the service and account in use. */
function readKit(text: string, accountId: string): RecoveryKit {
  const kit = parseKit(text);
  if (!kit) throw problem("kit_unreadable", "the recovery kit is incomplete");
  if (kit.service !== hostedService!.accounts || kit.accountId !== accountId) {
    throw problem("kit_other_account", "the recovery kit is for another account");
  }
  return kit;
}

const proofFrom = async (kit: RecoveryKit) => (await recoveryKeys(parseRecoveryCode(kit.code)!)).proof;

/** Joins with a saved kit instead of another device. The kit is spent: the
 * returned one replaces it. */
export async function recoverVault(session: Session, text: string, name: string): Promise<RecoveryKit> {
  const { accountId } = session;
  const used = readKit(text, accountId);
  const { generation } = used;
  const claim = { accountId, kitId: used.kitId, generation, proof: await proofFrom(used) };
  const held = await callAccount<{ wrap: string; keyring?: string }>("recovery/begin", claim, session.token).catch(
    (err) => {
      throw err instanceof ApiError && err.status === 401
        ? problem("kit_outdated", "the service refused the recovery kit")
        : err;
    },
  );
  const root = await openKit(used, held.wrap);
  const earlier = await openKeyring(held.keyring, accountId, generation, root);
  const grant = await createDeviceGrant();
  const kit = await createKit(accountId, root);
  await enroll(
    session,
    newDevice(accountId, { deviceId: "", generation }, grant, root, { earlier, kit: kit.wire, name }),
    () => callAccount("recovery/finish", { ...claim, device: grant.wire, kit: kit.wire }, session.token),
  );
  return kitText(accountId, generation, kit);
}

/** Proves that the saved copy opens this account: it is read back, its code
 * opens the wrap made with it, and what comes out is this device's key. */
export async function verifyKit(text: string): Promise<void> {
  const device = await hostedDevice();
  const kit = readKit(text, device.userId);
  const keys = hostedKeys(device);
  if (kit.generation !== device.accountKeyVersion || kit.kitId !== keys.kit?.kitId) {
    throw problem("kit_outdated", "a newer recovery kit replaced this one");
  }
  const root = await openKit(kit, keys.kit.wrap).catch(() => undefined);
  if (root !== device.accountKey) throw problem("kit_mismatch", "the recovery code does not open this account");
  const args = { kitId: kit.kitId, proof: await proofFrom(kit) };
  if (!(await callFunction("mutation", "vault:confirmKit", { ...proofOf(device), ...args }))) {
    throw problem("kit_outdated", "the service refused the recovery kit");
  }
  await updateDevice(device, (current) =>
    hostedKeys(current).kit?.kitId === kit.kitId ? withKeys(current, { kit: undefined }) : current,
  );
}

/** Replaces the account's kit, for one that was lost or never verified. */
export async function replaceKit(): Promise<RecoveryKit> {
  await vaultState();
  const device = await hostedDevice();
  const kit = await createKit(device.userId, device.accountKey);
  // Stored first: a lost reply then still leaves a kit this device can verify.
  await updateDevice(device, (current) => {
    if (current.accountKeyVersion !== device.accountKeyVersion) throw changedElsewhere();
    return withKeys(current, { kit: kit.wire });
  });
  if (!(await callFunction("mutation", "vault:replaceKit", { ...proofOf(device), kit: kit.wire }))) {
    throw problem("hosted_error", "the service refused the new recovery kit");
  }
  return kitText(device.userId, device.accountKeyVersion, kit);
}

// --- Pairing -----------------------------------------------------------------

/** A request this browser waits on. Its secrets live in memory-only session
 * storage: closing the window doesn't lose them. */
export interface PendingPairing extends PairingContext {
  publicKey: string;
  privateKeyJwk: JsonWebKey;
  expiresAt: number;
  grant: Pick<Grant, "token" | "identity">;
  /** The key it was given, until the user has checked the phrase. */
  received?: { root: string; earlier: Keyring };
}

export async function requestPairing(session: Session): Promise<PendingPairing> {
  const { accountId } = session;
  const keys = await generateAuthRequestKeyPair();
  const { wire, token, identity } = await createDeviceGrant();
  const body = { accountId, publicKey: keys.publicKey, device: wire };
  const begun = await callAccount<Omit<PendingPairing, "accountId">>("pairing/begin", body, session.token);
  const { requestId, deviceId, generation, expiresAt } = begun;
  return { accountId, requestId, deviceId, generation, expiresAt, ...keys, grant: { token, identity } };
}

const requesterProof = (p: PendingPairing) => ({
  accountId: p.accountId,
  generation: p.generation,
  token: p.grant.token,
});

/** Collects the answer. An approval is handed out once. */
export async function collectPairing(
  p: PendingPairing,
): Promise<"pending" | "denied" | "expired" | "quota" | NonNullable<PendingPairing["received"]>> {
  const reply = await callFunction<
    "pending" | "denied" | "expired" | "quota" | { approverKey: string; grant: string; keyring?: string }
  >("mutation", "vault:collect", { ...requesterProof(p), requestId: p.requestId });
  if (reply === "expired") {
    // A lost reply took the approval with it: enrolled, but without the key.
    await discardPairing(p);
    return reply;
  }
  if (typeof reply === "string") return reply;
  const root = await decryptAccountKeyFromApproval(p.privateKeyJwk, reply.approverKey, reply.grant, pairingContext(p));
  const earlier = await openKeyring(reply.keyring, p.accountId, p.generation, toB64(root));
  return { root: toB64(root), earlier };
}

/** Called once the user confirmed that the key check phrases match. */
export async function finishPairing(p: PendingPairing, name: string): Promise<void> {
  if (!p.received) throw new Error("the request was not approved");
  const { root, earlier } = p.received;
  await adopt(newDevice(p.accountId, p, p.grant, root, { earlier, name }));
}

/** Removes a device that was enrolled but never trusted with this key. */
export async function discardPairing(p: PendingPairing): Promise<void> {
  const proof = { ...requesterProof(p), deviceId: p.deviceId };
  await callFunction("mutation", "vault:revoke", { ...proof, target: p.deviceId });
}

export interface PairingRequest {
  requestId: string;
  deviceId: string;
  publicKey: string;
  expiresAt: number;
}

export const pendingPairings = () => callAsDevice<PairingRequest[]>("query", "vault:pending");

/** Hands this device's key to the requester whose phrase the user compared,
 * or turns it away. False if someone else answered first or it expired. */
export async function answerPairing(request: PairingRequest, approve: boolean): Promise<boolean> {
  const device = await hostedDevice();
  const { requestId, deviceId, publicKey } = request;
  if (!approve) return callFunction("mutation", "vault:deny", { ...proofOf(device), requestId });
  const aad = pairingContext({
    accountId: device.userId,
    generation: device.accountKeyVersion,
    requestId,
    deviceId,
  });
  const sealed = await encryptAccountKeyForRequest(device.accountKey, publicKey, aad);
  const answer = await callFunction("mutation", "vault:approve", {
    ...proofOf(device),
    requestId,
    publicKey,
    approverKey: sealed.approverPublicKey,
    grant: sealed.encryptedAccountKey,
  });
  return answer === "approved";
}

export const keyCheckPhrase = (root: string) => accountKeyCheckPhrase(fromB64(root));

// --- Devices and rotation ----------------------------------------------------

export interface HostedDevice {
  deviceId: string;
  /** Undefined for a device none of the account's devices vouched for. */
  name?: string;
  self: boolean;
}

/** The name of a listed device. The service writes that list, so a key in it
 * counts only if a label sealed under the account's key holds the same one. */
async function vouchedName(device: DeviceRecord, listed: VaultState["devices"][number]): Promise<string | undefined> {
  const label = await openLabel(device, listed.deviceId, listed.label);
  return label && label.key === listed.publicKey ? label.name : undefined;
}

const changedElsewhere = () => problem("rotation_conflict", "the account's keys were changed elsewhere");
const unverified = () => problem("device_unverified", "a device's key is not confirmed by the account's devices");

export async function listHostedDevices(state?: VaultState): Promise<HostedDevice[]> {
  const { devices } = state ?? (await vaultState());
  const device = await hostedDevice();
  return Promise.all(
    devices
      .filter((d) => d.active)
      .map(async (listed) => ({
        deviceId: listed.deviceId,
        name: await vouchedName(device, listed),
        self: listed.deviceId === device.deviceId,
      })),
  );
}

/** Seals a new name for `target`. Another device's rename in between makes the
 * revision stale, so it is read again once. */
export async function renameDevice(target: string, name: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const { devices } = await vaultState();
    const row = devices.find((d) => d.deviceId === target && d.active);
    if (!row) throw problem("device_gone", "that device was removed");
    const device = await hostedDevice();
    const { name: own, ...keys } = hostedKeys(device);
    const self = target === device.deviceId;
    if (!self && !(await vouchedName(device, row))) throw unverified();
    const key = self ? identityKey(keys.identity) : row.publicKey!;
    const label = await sealLabel(device, target, { name: name.trim(), key }, (row.label?.revision ?? 0) + 1);
    const result = await callFunction<string>("mutation", "vault:describe", { ...proofOf(device), target, ...label });
    if (result === "accepted") {
      if (self && own) await updateDevice(device, (current) => withKeys(current, { name: undefined }));
      return;
    }
    if (result !== "conflict" || attempt > 0) throw problem(result, `renaming the device failed: ${result}`);
  }
}

/** Tells the account this device's name if that failed when it joined. */
export async function announceName(device: DeviceRecord): Promise<void> {
  const { name } = hostedKeys(device);
  if (name) await renameDevice(device.deviceId, name);
}

/** Removes another device and changes the account's keys, so what is written
 * from now on is closed to it. Returns the kit for the new keys. */
export async function removeDevice(target: string): Promise<RecoveryKit> {
  await vaultState();
  await callFunction("mutation", "vault:revoke", { ...proofOf(await hostedDevice()), target });
  return rotateKeys(target);
}

/** Gives the account a new root: sealed to every remaining device, with the
 * earlier roots under it and a new kit. Refused while a device is listed that
 * nobody vouched for, or `removed` still is: the service could have added or
 * kept one to be given the root. */
export async function rotateKeys(removed?: string): Promise<RecoveryKit> {
  const { devices } = await vaultState();
  const device = await hostedDevice();
  const keys = hostedKeys(device);
  const accountId = device.userId;
  const generation = device.accountKeyVersion + 1;
  const root = toB64(generateAccountKey());
  const earlier: Keyring = [...keys.earlier, [device.accountKeyVersion, device.accountKey]];
  const kit = await createKit(accountId, root);
  const wraps = await Promise.all(
    devices
      .filter((d) => d.active)
      .map(async (listed) => {
        const { deviceId } = listed;
        const self = deviceId === device.deviceId;
        if (deviceId === removed || (!self && !(await vouchedName(device, listed)))) throw unverified();
        const key = self ? identityKey(keys.identity) : listed.publicKey!;
        return { deviceId, wrap: await sealRekey(root, key, { accountId, generation, deviceId }) };
      }),
  );
  const keyring = await sealKeyring(earlier, accountId, generation, root);
  if (!keyring) throw problem("key_limit", "the account can't hold any more earlier keys");
  const committed = await callFunction("mutation", "vault:rotate", {
    ...proofOf(device),
    wraps,
    kit: kit.wire,
    keyring,
  }).catch(() => undefined);
  if (committed !== generation) {
    // The reply was lost, or another device changed the keys first: go by
    // what the service holds now.
    const current = await adoptRekey(device);
    if (current?.accountKey !== root) throw changedElsewhere();
  }
  await updateDevice(device, (current) =>
    current.accountKeyVersion > generation
      ? current
      : { ...withKeys(current, { earlier, kit: kit.wire }), accountKey: root, accountKeyVersion: generation },
  );
  return kitText(accountId, generation, kit);
}

/** Picks up keys another device rotated to. The new root counts only if the
 * keyring sealed under it holds this device's current one: the service could
 * seal a root of its own to a public key, but it never held the old root. */
export async function adoptRekey(device: DeviceRecord): Promise<DeviceRecord | undefined> {
  const { accountId, deviceId, token } = proofOf(device);
  const held = await callFunction<{ generation: number; wrap: string; keyring?: string } | null>(
    "query",
    "vault:rekey",
    { accountId, deviceId, token },
  );
  if (!held || held.generation <= device.accountKeyVersion) return undefined;
  const { generation } = held;
  const keys = hostedKeys(device);
  const root = await openRekey(held.wrap, keys.identity, { accountId, generation, deviceId });
  const earlier = await openKeyring(held.keyring, accountId, generation, root);
  if (!earlier.some(([g, key]) => g === device.accountKeyVersion && key === device.accountKey)) {
    throw problem("untrusted_rotation", "the account's new key was not made by one of its devices");
  }
  // Another window may have stored them already, together with their kit.
  return updateDevice(device, (current) =>
    current.accountKeyVersion >= generation
      ? current
      : { ...withKeys(current, { earlier, kit: undefined }), accountKey: root, accountKeyVersion: generation },
  );
}
