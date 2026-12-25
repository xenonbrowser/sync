import type { DownloadResponse, LocalOperation, SnapshotResponse, UploadResponse } from "../sync/types";
import { isHosted } from "../hosted/service";
import { hostedChoices, hostedSettings } from "../hosted/collections";
import { sendHostedTab } from "../hosted/live";
import {
  deleteHostedPoint,
  downloadHostedPoint,
  hostedPoints,
  pinHostedPoint,
  uploadHostedPoint,
} from "../hosted/points";
import { acknowledge, appendOperations, hostedChanges, hostedSnapshot } from "../hosted/replication";
import { callAsDevice, listHostedDevices, pendingPairings, type PairingRequest } from "../hosted/vault";
import { changeDevice, getDevice, type DeviceRecord } from "../storage/db";
import { addSessionStorageChangeListener } from "../util/session-storage";
import { singleFlight } from "../util/single-flight";
import { assertCompatible } from "./negotiate";
import { ApiError, ReauthRequiredError, SYNC_FETCH_TIMEOUT_MS, buildApiError, fetchWithTimeout } from "./http";

export { ApiError, NetworkError, ReauthRequiredError, SYNC_FETCH_TIMEOUT_MS } from "./http";

export const SYNC_API_PATH = "/api/xenon/v1";

/** The connected device if its account is on a custom server. Everything in
 * this file that has no hosted counterpart goes through here, so a hosted
 * device never sends its secrets to a custom server's paths. */
async function customDevice(): Promise<DeviceRecord | undefined> {
  const device = await getDevice();
  if (isHosted(device)) throw new ApiError("not available with a Xenon Account", 404, "unsupported");
  return device;
}

/** docs/protocol.md §13, §18.1: asked before any credential is sent. */
export async function assertCustomServerCompatible(serverUrl: string): Promise<void> {
  const res = await fetchWithTimeout(`${serverUrl}${SYNC_API_PATH}/version`, { redirect: "error" });
  if (!res.ok) throw await buildApiError(res, `version check failed (${res.status})`);
  assertCompatible("custom", await res.json().catch(() => undefined));
}

/** docs/protocol.md §13: lets the server refuse writes (426) from clients
 * too old to sync safely. */
const PROTOCOL_VERSION = 1;

// The server rotates refresh tokens on every use (docs/security.md §1.2), so
// concurrent 401s must share one refresh: a second request presenting the
// just-rotated token would be rejected and wrongly force re-authentication.
const refreshAccessTokenOnce = singleFlight(async (serverUrl: string): Promise<string> => {
  const device = await customDevice();
  if (!device) throw new ReauthRequiredError("no device registered");

  const res = await fetchWithTimeout(`${serverUrl}${SYNC_API_PATH}/devices/credentials/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: device.refreshToken }),
  });

  if (!res.ok) {
    if (res.status === 429 || res.status >= 500) {
      throw await buildApiError(res, `refresh failed with status ${res.status}`);
    }
    throw new ReauthRequiredError(`refresh failed with status ${res.status}`);
  }

  const body = await res.json();

  // SEC-15: the device may have been disconnected or replaced while the
  // request was in flight; writing over it would resurrect wiped credentials.
  const updated = await changeDevice(device.deviceId, (current) => ({
    ...current,
    accessToken: body.accessToken as string,
    refreshToken: body.refreshToken as string,
    accessTokenExpiresAt: body.accessTokenExpiresAt as string,
  }));
  if (!updated) throw new ReauthRequiredError("device disconnected during refresh");
  return updated.accessToken;
});

export async function refreshAccessToken(serverUrl: string): Promise<string> {
  return refreshAccessTokenOnce(serverUrl);
}

/** Sends a device-authenticated request, refreshing the access token once on
 * a 401. */
async function authedFetch(
  path: string,
  init: RequestInit = {},
  timeoutMs: number = SYNC_FETCH_TIMEOUT_MS,
  /** The device the request was prepared for; refused for any other. */
  deviceId?: string,
): Promise<Response> {
  const device = await customDevice();
  if (!device || (deviceId !== undefined && device.deviceId !== deviceId)) {
    throw new ReauthRequiredError("no device registered");
  }

  const send = (token: string) =>
    fetchWithTimeout(
      `${device.serverUrl}${SYNC_API_PATH}${path}`,
      {
        ...init,
        headers: {
          ...init.headers,
          Authorization: `Bearer ${token}`,
          "X-Protocol-Version": String(PROTOCOL_VERSION),
        },
      },
      timeoutMs,
    );

  let res = await send(device.accessToken);
  if (res.status === 401) {
    // A concurrent request may already have refreshed while ours was in
    // flight; reuse its token rather than rotating again.
    const currentDevice = await getDevice();
    const newToken =
      currentDevice && currentDevice.accessToken !== device.accessToken
        ? currentDevice.accessToken
        : await refreshAccessToken(device.serverUrl);
    res = await send(newToken);
  }
  return res;
}

/** Disconnect must never feel stuck behind an unreachable server, so the
 * whole revoke (including a token refresh, if the access token expired) gets
 * this long before the device is disconnected locally regardless. */
export const SELF_REVOKE_TIMEOUT_MS = 5_000;

async function revokeSelf(timeoutMs: number): Promise<boolean> {
  const device = await getDevice();
  if (device && isHosted(device)) return callAsDevice("mutation", "vault:revoke", { target: device.deviceId });
  return (await authedFetch("/devices/self/revoke", { method: "POST" }, timeoutMs)).ok;
}

/** Revokes this device on the server (`POST /devices/self/revoke`) so its
 * credentials stop working and it stops holding back compaction and counting
 * toward the device cap, instead of lingering until revoked from the
 * dashboard. Best-effort by design: it never throws, and a `false` result
 * (offline, timeout, server error, credentials already invalid) only means
 * the caller disconnects locally anyway and the device remains listed on the
 * dashboard for manual revocation. Must run before the local device record
 * is wiped, since it needs the stored tokens. */
export async function revokeThisDevice(timeoutMs: number = SELF_REVOKE_TIMEOUT_MS): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const attempt = revokeSelf(timeoutMs);
  // If the timeout wins, a later rejection must not surface as unhandled.
  attempt.catch(() => {});

  try {
    const outcome = await Promise.race([attempt, timedOut]);
    if (outcome === "timeout") {
      console.warn("Xenon Sync: timed out revoking this device on the server; disconnecting locally anyway");
      return false;
    }
    if (!outcome) {
      console.warn(`Xenon Sync: server refused to revoke this device; disconnecting locally anyway`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn("Xenon Sync: could not revoke this device on the server; disconnecting locally anyway", err);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface PreloginResult {
  kdfSalt: string;
  kdfParams: { m: number; t: number; p: number };
}

/** SEC-01 / docs/encryption.md §2: returns the KDF material for deriving
 * `authKey` locally. The response never reveals whether the account exists. */
export async function prelogin(serverUrl: string, email: string): Promise<PreloginResult> {
  const res = await fetchWithTimeout(`${serverUrl}${SYNC_API_PATH}/auth/prelogin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });

  if (!res.ok) {
    throw await buildApiError(res, `prelogin failed (${res.status})`);
  }

  return res.json();
}

export interface RegisterDeviceParams {
  serverUrl: string;
  email: string;
  // Derived locally from the password (crypto::deriveAuthKey); the password
  // itself is never sent (SEC-01).
  authKey: string;
  name: string;
  browser?: string;
  browserVersion?: string;
  platform?: string;
  extensionVersion?: string;
}

export interface RegisterDeviceResult {
  deviceId: string;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: string;
  protocolVersion: number;
  minimumSupportedProtocolVersion: number;
  // Unwrapped locally with the KEK derived from the password
  // (docs/encryption.md §2); identical for every device on the account.
  wrappedAccountKey: string;
  accountKeyVersion: number;
}

export async function registerDevice(params: RegisterDeviceParams): Promise<RegisterDeviceResult> {
  const res = await fetchWithTimeout(`${params.serverUrl}${SYNC_API_PATH}/devices/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: params.email,
      authKey: params.authKey,
      name: params.name,
      browser: params.browser,
      browserVersion: params.browserVersion,
      platform: params.platform,
      extensionVersion: params.extensionVersion,
    }),
  });

  if (!res.ok) {
    throw await buildApiError(res, `registration failed (${res.status})`);
  }

  return res.json();
}

// --- Login with device (docs/protocol.md §7.4) ---

export interface AuthRequestCreated {
  id: string;
  secret: string;
  expiresAt: string;
}

/** Asks to connect this browser without the password; a connected
 * extension on the account approves. `publicKey` is this request's one-time
 * key (crypto::generateAuthRequestKeyPair). */
export async function createAuthRequest(
  serverUrl: string,
  email: string,
  publicKey: string,
  deviceName: string,
): Promise<AuthRequestCreated> {
  const res = await fetchWithTimeout(`${serverUrl}${SYNC_API_PATH}/auth/requests`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, kind: "device", publicKey, deviceName }),
  });
  if (!res.ok) {
    throw await buildApiError(res, `request failed (${res.status})`);
  }
  return res.json();
}

/** What an approved new-browser request hands back, once: the device's
 * credentials, plus the account key encrypted to this request's public key
 * (crypto::decryptAccountKeyFromApproval). */
export interface DeviceApproval {
  status: "approved";
  deviceId: string;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: string;
  encryptedAccountKey: string;
  approverPublicKey: string;
  accountKeyVersion: number;
}

export type AuthRequestPoll = { status: "pending" | "denied" | "expired" } | DeviceApproval;

export async function pollAuthRequest(
  serverUrl: string,
  id: string,
  secret: string,
  details: { browser?: string; extensionVersion?: string },
): Promise<AuthRequestPoll> {
  const res = await fetchWithTimeout(`${serverUrl}${SYNC_API_PATH}/auth/requests/${encodeURIComponent(id)}/poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret, ...details }),
  });
  if (!res.ok) {
    throw await buildApiError(res, `request check failed (${res.status})`);
  }
  return res.json();
}

/** A sign-in request waiting for this account's approval. */
export interface PendingAuthRequest {
  id: string;
  kind: "web" | "device" | "reset";
  publicKey: string;
  deviceName: string | null;
  requestIp: string | null;
  userAgent: string | null;
  createdAt: string;
  expiresAt: string;
  /** Devices that already approved this request. A password reset needs two
   * different ones; older servers omit it. */
  approvals?: number;
  /** Set for a request on the hosted service (hosted/vault.ts answers it). */
  hosted?: PairingRequest;
}

const HOSTED_PAIRING_MS = 5 * 60_000;

export async function listAuthRequests(): Promise<PendingAuthRequest[]> {
  if (isHosted(await getDevice())) {
    return (await pendingPairings()).map(({ requestId, deviceId, publicKey, expiresAt }) => ({
      id: requestId,
      kind: "device",
      publicKey,
      deviceName: null,
      requestIp: null,
      userAgent: null,
      createdAt: new Date(expiresAt - HOSTED_PAIRING_MS).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      hosted: { requestId, deviceId, publicKey, expiresAt },
    }));
  }
  const res = await authedFetch("/devices/auth-requests");
  if (!res.ok) {
    throw await buildApiError(res, `listing sign-in requests failed (${res.status})`);
  }
  return res.json();
}

/** Every approval carries `approvalSignature` (crypto::signApproval); a
 * denial carries nothing. Approving a new browser also carries the account
 * key encrypted to its request (crypto::encryptAccountKeyForRequest); a
 * dashboard approval does not. A password reset (docs/encryption.md §9.4)
 * needs two devices: only the second approval carries the key. */
export async function respondAuthRequest(
  id: string,
  answer: {
    approve: boolean;
    approvalSignature?: string;
    encryptedAccountKey?: string;
    approverPublicKey?: string;
  },
): Promise<void> {
  const res = await authedFetch(`/devices/auth-requests/${encodeURIComponent(id)}/respond`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(answer),
  });
  if (!res.ok) {
    throw await buildApiError(res, `answering the sign-in request failed (${res.status})`);
  }
}

/** `timeoutMs` is raised only for the bulk history import, whose single op
 * can be large enough to outlast the standard timeout. */
export async function uploadOperations(
  operations: LocalOperation[],
  timeoutMs?: number,
  deviceId?: string,
): Promise<UploadResponse> {
  if (isHosted(await getDevice())) return appendOperations(operations, deviceId);
  const res = await authedFetch(
    "/sync/operations",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operations }),
    },
    timeoutMs ?? SYNC_FETCH_TIMEOUT_MS,
    deviceId,
  );
  if (!res.ok) {
    throw await buildApiError(res, `upload failed (${res.status})`);
  }
  return res.json();
}

export async function downloadChanges(cursor: number, limit = 500, generation?: string): Promise<DownloadResponse> {
  if (isHosted(await getDevice())) return hostedChanges(cursor);
  const query = new URLSearchParams({ cursor: String(cursor), limit: String(limit) });
  if (generation) query.set("cursorGeneration", generation);
  const res = await authedFetch(`/sync/changes?${query}`);
  if (!res.ok) {
    throw await buildApiError(res, `download failed (${res.status})`);
  }
  return res.json();
}

/** Called once a page is durably applied. A custom server learns the cursor
 * from the next download instead. */
export function acknowledgeChanges(device: DeviceRecord): void {
  if (isHosted(device)) acknowledge();
}

export async function fetchSnapshot(): Promise<SnapshotResponse> {
  if (isHosted(await getDevice())) return hostedSnapshot();
  const res = await authedFetch("/sync/snapshot");
  if (!res.ok) {
    throw await buildApiError(res, `snapshot failed (${res.status})`);
  }
  return res.json();
}

export interface UserSettingsDto {
  syncBookmarks: boolean;
  syncHistory: boolean;
  syncTabs: boolean;
  syncTabGroups: boolean;
  syncExtensions: boolean;
  tabRestorePolicy: "disabled" | "ask" | "automatic";
  historyRetention: "7d" | "30d" | "90d" | "1y" | "unlimited";
  requireEncryption: boolean;
  /** Missing on a server without restore points; read as on. */
  restorePointsAutomatic?: boolean;
}

type TabRestorePolicy = UserSettingsDto["tabRestorePolicy"];

interface TtlCacheEntry<T> {
  value: T;
  deviceId?: string;
  expiresAt: number;
}

// Settings are read for nearly every remote tab op and every badge update,
// on an endpoint with no rate limit of its own, so they're cached briefly.
// The cache lives in chrome.storage.session, which survives MV3 worker
// restarts without touching disk, and is mirrored in memory so repeat reads
// skip the storage IPC. `loaded` distinguishes "no entry" from "not read
// yet", so an empty cache doesn't cost an IPC on every call.
function createTtlSessionCache<T>(storageKey: string, ttlMs: number) {
  let memory: TtlCacheEntry<T> | undefined;
  let loaded = false;

  async function read(): Promise<TtlCacheEntry<T> | undefined> {
    if (loaded) return memory;
    const stored = await chrome.storage.session.get(storageKey);
    memory = stored[storageKey] as TtlCacheEntry<T> | undefined;
    loaded = true;
    return memory;
  }

  async function write(entry: TtlCacheEntry<T> | undefined): Promise<void> {
    memory = entry;
    loaded = true;
    if (entry) {
      await chrome.storage.session.set({ [storageKey]: entry });
    } else {
      await chrome.storage.session.remove(storageKey);
    }
  }

  return {
    storageKey,
    /** Only what was stored for this device: a write can land after the
     * browser was connected to another account. */
    async readFresh(deviceId: string | undefined): Promise<TtlCacheEntry<T> | undefined> {
      const entry = await read();
      return entry && entry.deviceId === deviceId && Date.now() < entry.expiresAt ? entry : undefined;
    },
    store(value: T, deviceId: string | undefined): Promise<void> {
      return write({ value, deviceId, expiresAt: Date.now() + ttlMs });
    },
    clear(): Promise<void> {
      return write(undefined);
    },
    /** Drops only the memory mirror, so the next read picks up what another
     * context (popup or worker) wrote to the session. */
    invalidateMemory(): void {
      memory = undefined;
      loaded = false;
    },
  };
}

const SETTINGS_CACHE_TTL_MS = 60_000;
// The badge and tab appliers only need the restore policy, which changes
// only through explicit user action, so it gets a much longer TTL than the
// other settings. `updateSettings` writes through, and disconnect clears it.
const POLICY_CACHE_TTL_MS = 30 * 60_000;

const settingsCache = createTtlSessionCache<UserSettingsDto>("settingsCache", SETTINGS_CACHE_TTL_MS);
const policyCache = createTtlSessionCache<TabRestorePolicy>("tabRestorePolicyCache", POLICY_CACHE_TTL_MS);

export function invalidateSettingsMemory(): void {
  settingsCache.invalidateMemory();
}

export function invalidatePolicyMemory(): void {
  policyCache.invalidateMemory();
}

addSessionStorageChangeListener((changes) => {
  if (settingsCache.storageKey in changes) invalidateSettingsMemory();
  if (policyCache.storageKey in changes) invalidatePolicyMemory();
});

/** Called on disconnect so a reconnect (maybe to another account) never sees
 * the previous account's cached settings. */
export async function invalidateSettingsCache(): Promise<void> {
  await settingsCache.clear();
  await policyCache.clear();
}

// Single-flight so callers that all find the cache expired at once send one
// request, not a burst that could trip the route's rate limit.
const loadSettings = singleFlight(async (): Promise<{ deviceId?: string; settings: UserSettingsDto }> => {
  const deviceId = (await getDevice())?.deviceId;
  const res = await authedFetch("/sync/settings");
  if (!res.ok) {
    throw await buildApiError(res, `failed to fetch settings (${res.status})`);
  }
  const settings: UserSettingsDto = await res.json();
  await settingsCache.store(settings, deviceId);
  return { deviceId, settings };
});

/** `fresh` skips the cache, for the popup's settings form: it must show what
 * the server holds now, not what another device changed up to a minute ago. */
export async function fetchSettings(options?: { fresh?: boolean }): Promise<UserSettingsDto> {
  const device = await getDevice();
  if (device && isHosted(device)) return hostedSettings(device);
  if (!options?.fresh) {
    const cached = await settingsCache.readFresh(device?.deviceId);
    if (cached) return cached.value;
  }
  const { deviceId, settings } = await loadSettings();
  // It joined a request the previous connection had started.
  if (deviceId !== device?.deviceId) return fetchSettings(options);
  // An answer for a connection that ended meanwhile is no one's settings now.
  if ((await getDevice())?.deviceId !== deviceId) throw new ReauthRequiredError("the device was disconnected");
  return settings;
}

export async function fetchTabRestorePolicy(): Promise<TabRestorePolicy> {
  const device = await getDevice();
  if (device && isHosted(device)) return hostedSettings(device).tabRestorePolicy;
  const cached = await policyCache.readFresh(device?.deviceId);
  if (cached) return cached.value;
  const { tabRestorePolicy } = await fetchSettings();
  await policyCache.store(tabRestorePolicy, device?.deviceId);
  return tabRestorePolicy;
}

export type UpdateSettingsRequest = Partial<
  Pick<
    UserSettingsDto,
    | "syncBookmarks"
    | "syncHistory"
    | "syncTabs"
    | "syncTabGroups"
    | "syncExtensions"
    | "tabRestorePolicy"
    | "historyRetention"
    | "restorePointsAutomatic"
  >
>;

/** Bearer-token requests need no CSRF protection (docs/security.md §2). */
export async function updateSettings(patch: UpdateSettingsRequest): Promise<UserSettingsDto> {
  const device = await getDevice();
  const deviceId = device?.deviceId;
  if (device && isHosted(device)) {
    // What this browser takes part in changes through hosted/merge.ts only.
    const automaticPoints = patch.restorePointsAutomatic;
    if (automaticPoints === undefined) throw new ApiError("not a setting of a Xenon Account", 404, "unsupported");
    const updated = await changeDevice(device.deviceId, (current) => ({
      ...current,
      choices: { ...hostedChoices(current), automaticPoints },
    }));
    if (!updated) throw new ReauthRequiredError("the device was disconnected");
    return hostedSettings(updated);
  }
  const res = await authedFetch("/sync/settings", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    throw await buildApiError(res, `failed to update settings (${res.status})`);
  }
  const settings: UserSettingsDto = await res.json();
  await settingsCache.store(settings, deviceId);
  await policyCache.store(settings.tabRestorePolicy, deviceId);
  return settings;
}

// --- Restore points (docs/protocol.md §16) ---

export type RestorePointKind = "manual" | "scheduled" | "pre_restore" | "pre_import" | "pre_resync" | "mass_delete";

export interface RestorePointMeta {
  id: string;
  kind: RestorePointKind;
  bookmarkCount: number;
  encryptionVersion: number;
  codec: "deflate-raw" | null;
  sizeBytes: number;
  pinned: boolean;
  createdAt: string;
  lastRestoredAt: string | null;
  deviceId: string | null;
  deviceName: string | null;
}

export interface RestorePointDownload extends RestorePointMeta {
  envelope: unknown;
}

export interface RestorePointUpload {
  id: string;
  kind: RestorePointKind;
  bookmarkCount: number;
  encryptionVersion: number;
  codec?: "deflate-raw";
  envelope: unknown;
}

/** A big point is one request, so it gets more than the standard timeout. */
export const RESTORE_POINT_TRANSFER_TIMEOUT_MS = 120_000;

let restorePointsSupportCache: { serverUrl: string; supported: boolean; at: number } | undefined;
const RESTORE_POINTS_SUPPORT_TTL_MS = 10 * 60_000;

/** Whether the server reports restore points in `/version`; an older server
 * omits the field. Cached for a few minutes; a failed lookup reads as
 * unsupported without being cached. */
export async function serverSupportsRestorePoints(): Promise<boolean> {
  const device = await getDevice();
  if (!device) return false;
  if (isHosted(device)) return true;
  const cached = restorePointsSupportCache;
  if (cached && cached.serverUrl === device.serverUrl && Date.now() - cached.at < RESTORE_POINTS_SUPPORT_TTL_MS) {
    return cached.supported;
  }
  try {
    const res = await fetchWithTimeout(`${device.serverUrl}${SYNC_API_PATH}/version`);
    if (!res.ok) return false;
    const body = (await res.json()) as { restorePoints?: unknown };
    const supported = body.restorePoints === true;
    restorePointsSupportCache = { serverUrl: device.serverUrl, supported, at: Date.now() };
    return supported;
  } catch {
    return false;
  }
}

export function resetRestorePointsSupportCache(): void {
  restorePointsSupportCache = undefined;
}

export async function listRestorePoints(): Promise<RestorePointMeta[]> {
  if (isHosted(await getDevice())) return hostedPoints();
  const res = await authedFetch("/restore-points");
  if (!res.ok) {
    throw await buildApiError(res, `listing restore points failed (${res.status})`);
  }
  return ((await res.json()) as { points: RestorePointMeta[] }).points;
}

export async function uploadRestorePoint(point: RestorePointUpload): Promise<RestorePointMeta> {
  if (isHosted(await getDevice())) return uploadHostedPoint(point);
  const res = await authedFetch(
    "/restore-points",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(point),
    },
    RESTORE_POINT_TRANSFER_TIMEOUT_MS,
  );
  if (!res.ok) {
    throw await buildApiError(res, `restore point upload failed (${res.status})`);
  }
  return res.json();
}

export async function downloadRestorePoint(id: string): Promise<RestorePointDownload> {
  if (isHosted(await getDevice())) return downloadHostedPoint(id);
  const res = await authedFetch(`/restore-points/${encodeURIComponent(id)}`, {}, RESTORE_POINT_TRANSFER_TIMEOUT_MS);
  if (!res.ok) {
    throw await buildApiError(res, `restore point download failed (${res.status})`);
  }
  return res.json();
}

export async function setRestorePointPinned(id: string, pinned: boolean): Promise<RestorePointMeta> {
  if (isHosted(await getDevice())) return pinHostedPoint(id, pinned);
  const res = await authedFetch(`/restore-points/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pinned }),
  });
  if (!res.ok) {
    throw await buildApiError(res, `updating the restore point failed (${res.status})`);
  }
  return res.json();
}

export async function deleteRestorePoint(id: string): Promise<void> {
  if (isHosted(await getDevice())) return deleteHostedPoint(id);
  const res = await authedFetch(`/restore-points/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) {
    throw await buildApiError(res, `deleting the restore point failed (${res.status})`);
  }
}

export async function reportRestoreApplied(id: string, mode: "merge" | "exact", partial: boolean): Promise<void> {
  if (isHosted(await getDevice())) {
    await callAsDevice("mutation", "points:applied", { id, mode });
    return;
  }
  const res = await authedFetch(`/restore-points/${encodeURIComponent(id)}/applied`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode, partial }),
  });
  if (!res.ok) {
    throw await buildApiError(res, `reporting the restore failed (${res.status})`);
  }
}

// --- Send tab (docs/protocol.md §12.5) ---------------------------------------

/** A row of `GET /devices`. `online` is missing on a server that predates
 * send-tab, and on the hosted service, which tells only the sender of a tab. */
export interface DeviceListEntry {
  id: string;
  name: string;
  browser?: string | null;
  platform?: string | null;
  lastSeenAt?: string | null;
  revokedAt?: string | null;
  online?: boolean;
}

export async function listDevices(): Promise<DeviceListEntry[]> {
  if (isHosted(await getDevice())) {
    // A device nobody vouched for has no name, and gets nothing sent.
    return (await listHostedDevices()).flatMap(({ deviceId, name }) => (name ? [{ id: deviceId, name }] : []));
  }
  const res = await authedFetch("/devices");
  if (!res.ok) {
    throw await buildApiError(res, `listing devices failed (${res.status})`);
  }
  return res.json();
}

/** `delivered` means the server put it on the target's open socket, not that
 * the target opened it. Otherwise it waits there for the target to connect. */
export async function sendTabToServer(
  targetDeviceId: string,
  body: { id: string; envelope: unknown },
): Promise<{ delivered: boolean }> {
  if (isHosted(await getDevice())) return sendHostedTab(targetDeviceId, body);
  const res = await authedFetch(`/devices/${encodeURIComponent(targetDeviceId)}/send-tab`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw await buildApiError(res, `sending the tab failed (${res.status})`);
  }
  const result = (await res.json()) as { delivered?: unknown };
  return { delivered: result.delivered === true };
}

/** Takes a link this device opened or dismissed out of its inbox. The server
 * answers the same for one that is already gone. */
export async function acknowledgeSentTab(id: string): Promise<void> {
  if (isHosted(await getDevice())) {
    await callAsDevice("mutation", "live:acknowledge", { id });
    return;
  }
  const res = await authedFetch(`/devices/self/sent-links/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw await buildApiError(res, `acknowledging a sent tab failed (${res.status})`);
}

let sendTabSupportCache: { serverUrl: string; supported: boolean; at: number } | undefined;
const SEND_TAB_SUPPORT_TTL_MS = 10 * 60_000;

/** Whether the server reports `sendTab` in `/version`; an older server omits
 * it. Cached for a few minutes; a failed lookup reads as unsupported without
 * being cached. */
export async function serverSupportsSendTab(): Promise<boolean> {
  const device = await getDevice();
  if (!device) return false;
  if (isHosted(device)) return true;
  const cached = sendTabSupportCache;
  if (cached && cached.serverUrl === device.serverUrl && Date.now() - cached.at < SEND_TAB_SUPPORT_TTL_MS) {
    return cached.supported;
  }
  try {
    const res = await fetchWithTimeout(`${device.serverUrl}${SYNC_API_PATH}/version`);
    if (!res.ok) return false;
    const body = (await res.json()) as { sendTab?: unknown };
    const supported = body.sendTab === true;
    sendTabSupportCache = { serverUrl: device.serverUrl, supported, at: Date.now() };
    return supported;
  } catch {
    return false;
  }
}

export function resetSendTabSupportCache(): void {
  sendTabSupportCache = undefined;
}

// --- Rulesets (docs/protocol.md §17) ---

export interface OwnRulesetDto {
  id: string;
  revision: number;
  isDefault: boolean;
  /** `null` for a Default nobody has edited: no rules. */
  envelope: unknown | null;
}

let rulesetsSupportCache: { serverUrl: string; supported: boolean; at: number } | undefined;
const RULESETS_SUPPORT_TTL_MS = 10 * 60_000;

/** Whether the server reports `rulesets` in `/version`; an older server omits
 * it. Unlike the other feature checks this throws when the server can't be
 * asked (offline, a server error): a device that took "unknown" for "no
 * rulesets" would import everything unfiltered. Cached for a few minutes. */
export async function serverSupportsRulesets(): Promise<boolean> {
  const device = await getDevice();
  if (!device || isHosted(device)) return false;
  const cached = rulesetsSupportCache;
  if (cached && cached.serverUrl === device.serverUrl && Date.now() - cached.at < RULESETS_SUPPORT_TTL_MS) {
    return cached.supported;
  }
  const res = await fetchWithTimeout(`${device.serverUrl}${SYNC_API_PATH}/version`);
  if (!res.ok) throw await buildApiError(res, `version check failed (${res.status})`);
  const body = (await res.json()) as { rulesets?: unknown };
  const supported = body.rulesets === true;
  rulesetsSupportCache = { serverUrl: device.serverUrl, supported, at: Date.now() };
  return supported;
}

export function resetRulesetsSupportCache(): void {
  rulesetsSupportCache = undefined;
}

/** The rulesets this device is assigned to. Possibly none. */
export async function fetchOwnRulesets(): Promise<OwnRulesetDto[]> {
  const res = await authedFetch("/rulesets/self");
  if (!res.ok) {
    throw await buildApiError(res, `fetching rulesets failed (${res.status})`);
  }
  const body = (await res.json()) as { rulesets?: unknown };
  return Array.isArray(body.rulesets) ? (body.rulesets as OwnRulesetDto[]) : [];
}
