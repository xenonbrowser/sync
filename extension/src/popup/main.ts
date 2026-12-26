import {
  ApiError,
  assertCustomServerCompatible,
  registerDevice,
  prelogin,
  fetchSettings,
  listDevices,
  updateSettings,
  invalidateSettingsCache,
  revokeThisDevice,
  serverSupportsRestorePoints,
  serverSupportsSendTab,
  createAuthRequest,
  pollAuthRequest,
  listAuthRequests,
  respondAuthRequest,
  type PendingAuthRequest,
  type UpdateSettingsRequest,
  type UserSettingsDto,
} from "../api/client";
import {
  clearAllLocalData,
  getDevice,
  getPendingTabRestores,
  getPendingTabRestoresPage,
  putDevice,
  type DeviceRecord,
} from "../storage/db";
import type { PendingTabRestore } from "../storage/selectors";
import {
  ensureCryptoReady,
  deriveMasterKey,
  deriveAuthKey,
  deriveKek,
  unwrapAccountKey,
  fromB64,
  toB64,
  accountKeyCheckPhrase,
  authRequestFingerprint,
  decryptAccountKeyFromApproval,
  encryptAccountKeyForRequest,
  generateAuthRequestKeyPair,
  signApproval,
} from "../crypto";
import { retentionCutoffMs } from "../util/retention";
import { assertSecureServerUrl, InsecureServerUrlError } from "./serverUrl";
import {
  aboutHtml,
  app,
  bindAbout,
  bindLanguageField,
  bindSendTabNotifications,
  createSection,
  errorMessage,
  escapeAttr,
  fieldHtml,
  languageFieldHtml,
  renderKeyCheck,
  sendTabSettingsHtml,
  showConfirmDialog,
  showError,
  switchHtml,
  tabGroupsSwitchHtml,
  TAB_GROUPS_PERMISSION,
  th,
  thWithLink,
} from "./view";
import {
  accountPicture,
  accountProfile,
  bindHostedChoice,
  hostedChoiceHtml,
  hostedNotices,
  loadPairing,
  renderHandoff,
  renderHostedSettings,
  renderPairingWait,
  renderPortalWait,
  stopCollecting,
  type HostedContext,
} from "./hosted";
import { hostedChoices } from "../hosted/collections";
import { hostedOptIn, hostedService, isHosted, setHostedOptIn } from "../hosted/service";
import { answerPairing } from "../hosted/vault";
import type { HandoffScreen, RestorePreset } from "../portal/bridge";
import { openPopupWindow } from "../util/popup-window";
import { button, iconButton, setStatus, STATUS_LINE_HTML, statusLine } from "./controls";
import { renderRestorePointsView } from "./restore-points";
import { otherDevices } from "../send-tab/devices";
import { resultMessage } from "../send-tab/messages";
import type { SendTabResult } from "../send-tab/send";
import { isSyncableUrl } from "../util/url-scheme";
import { platform } from "@platform";
import { hasMessage, initI18n, t, timeAgo, tp } from "../i18n";

const hostPermissionOrigins = (serverUrl: string): string[] => platform.hostPermissionOrigins(serverUrl);

const headerActions = document.getElementById("header-actions")!;

// The popup is the extension's only UI; "settings" is reached from "status"
// through the header gear.
type ConnectedView = "status" | "settings" | "restorePoints" | "send";
/** What the portal asked the restore screen to start with. */
let restorePreset: RestorePreset | undefined;
let connectedView: ConnectedView = "status";

// Set in a window this page was opened in: by the account portal for one step
// (portal/bridge.ts), or by the settings button of a Xenon Account.
const params = new URLSearchParams(window.location.search);
let handoff = params.has("handoff")
  ? {
      action: params.get("handoff") as HandoffScreen,
      requestId: params.get("request") ?? "",
      preset: { point: params.get("point") ?? undefined, folder: params.get("folder") ?? undefined },
    }
  : undefined;
if (params.has("account")) connectedView = "settings";
// The tab the keyboard shortcut was pressed on (background/index.ts).
const sendTabId = params.get("send");
if (sendTabId) connectedView = "send";
const isOwnWindow = !!handoff || params.has("account") || !!sendTabId;

// Registration happens server-side before the slow key derivation finishes,
// so a double submit (or a click racing the pending-connect resume) would
// create two device rows for one browser.
let connectInFlight = false;

// Chrome destroys the popup whenever it loses focus, so in-progress form
// input is saved to chrome.storage.local as the user types and restored on
// the next open.
const SETUP_DRAFT_KEY = "setupDraft";
// Only the fields the user changed and hasn't saved: a draft of the whole
// form would bring back, and then save, values another device or the
// dashboard has changed since. Drafts under the old key held the whole form,
// so they are dropped.
const SETTINGS_DRAFT_KEY = "settingsDraftChanges";
const LEGACY_SETTINGS_DRAFT_KEY = "settingsDraft";
// SEC-12: the password goes to chrome.storage.session (memory-only, cleared
// when the browser exits), never to chrome.storage.local on disk.
const SETUP_PASSWORD_KEY = "setupDraftPassword";
// A waiting login-with-device request, private key included: also
// chrome.storage.session only, for the same reason.
const DEVICE_LOGIN_KEY = "pendingDeviceLogin";
const DEVICE_LOGIN_POLL_MS = 3000;
// Set when a saved retention change widens the window past what this device
// already imported; cleared when its "Sync older history" button is clicked.
const OLDER_HISTORY_OFFER_KEY = "olderHistoryOffer";

interface SetupDraft {
  serverUrl?: string;
  email?: string;
  deviceName?: string;
  // The permission dialog steals focus and Chrome destroys the popup,
  // killing the connect attempt. These flags let the next open resume it.
  pendingConnect?: boolean;
  pendingDeviceLogin?: boolean;
}

/** A "Log in with device" request this browser is waiting on
 * (docs/protocol.md §7.4). */
interface PendingDeviceLogin {
  serverUrl: string;
  email: string;
  deviceName: string;
  requestId: string;
  secret: string;
  expiresAt: string;
  publicKey: string;
  privateKeyJwk: JsonWebKey;
}

async function loadPendingDeviceLogin(): Promise<PendingDeviceLogin | undefined> {
  const result = await chrome.storage.session.get(DEVICE_LOGIN_KEY);
  return result[DEVICE_LOGIN_KEY] as PendingDeviceLogin | undefined;
}

async function clearPendingDeviceLogin(): Promise<void> {
  await chrome.storage.session.remove(DEVICE_LOGIN_KEY);
}

async function loadPasswordDraft(): Promise<string | undefined> {
  const result = await chrome.storage.session.get(SETUP_PASSWORD_KEY);
  return result[SETUP_PASSWORD_KEY] as string | undefined;
}

async function savePasswordDraft(password: string): Promise<void> {
  await chrome.storage.session.set({ [SETUP_PASSWORD_KEY]: password });
}

async function clearPasswordDraft(): Promise<void> {
  await chrome.storage.session.remove(SETUP_PASSWORD_KEY);
}

const SYNC_TOGGLE_IDS = ["syncBookmarks", "syncHistory", "syncTabs", "syncTabGroups"] as const;
// Absent on a server without restore points, so the row is hidden then.
const RESTORE_POINTS_TOGGLE_ID = "restorePointsAutomatic";
type SyncToggleId = (typeof SYNC_TOGGLE_IDS)[number];
const SETTINGS_SELECT_IDS = ["tabRestorePolicy", "historyRetention"] as const;

type SettingsForm = Pick<
  UserSettingsDto,
  SyncToggleId | "tabRestorePolicy" | "historyRetention" | "restorePointsAutomatic"
>;
type SettingsDraft = Partial<
  Record<SyncToggleId | "restorePointsAutomatic", boolean> & Record<"tabRestorePolicy" | "historyRetention", string>
>;

async function loadDraft<T>(key: string): Promise<T | undefined> {
  const result = await chrome.storage.local.get(key);
  return result[key] as T | undefined;
}

async function saveDraft<T>(key: string, draft: T): Promise<void> {
  await chrome.storage.local.set({ [key]: draft });
}

/** Offers the older-history import once per retention change, and only when
 * the new window reaches further back than this device has imported (or is
 * importing). Any other change withdraws a previous offer. */
async function updateOlderHistoryOffer(retention: string): Promise<void> {
  const device = await getDevice();
  const covered = [device?.historyBulkCutoffMs, device?.historyOlderCutoffMs].filter(
    (ms): ms is number => ms !== undefined,
  );
  if (covered.length > 0 && retentionCutoffMs(retention) < Math.min(...covered)) {
    await chrome.storage.local.set({ [OLDER_HISTORY_OFFER_KEY]: true });
  } else {
    await chrome.storage.local.remove(OLDER_HISTORY_OFFER_KEY);
  }
}

async function clearDraft(key: string): Promise<void> {
  await chrome.storage.local.remove(key);
}

// Trailing debounce so typing doesn't write to disk on every keystroke.
// Submit and save paths call saveDraft directly, so nothing is lost if the
// popup closes mid-debounce.
const DRAFT_DEBOUNCE_MS = 400;
const draftDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

function saveDraftDebounced<T>(key: string, draft: T): void {
  const existing = draftDebounceTimers.get(key);
  if (existing !== undefined) clearTimeout(existing);
  draftDebounceTimers.set(
    key,
    setTimeout(() => {
      draftDebounceTimers.delete(key);
      void saveDraft(key, draft);
    }, DRAFT_DEBOUNCE_MS),
  );
}

function inputById(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement;
}

function selectById(id: string): HTMLSelectElement {
  return document.getElementById(id) as HTMLSelectElement;
}

function statusDotClass(status: string): string {
  if (status === "syncing") return "syncing";
  if (status === "error" || status === "needs_reauth") return "error";
  return "synced";
}

function statusLabel(status: string): string {
  switch (status) {
    case "syncing":
      return t("status_syncing");
    case "error":
      return t("status_error");
    case "needs_reauth":
      return t("status_needsReauth");
    default:
      return t("status_synced");
  }
}

function defaultDeviceName(): string {
  const ua = navigator.userAgent;
  const system = /Windows/.test(ua) ? "Windows" : /Mac/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "Device";
  return `${system} - ${platform.browserName()}`;
}

// Rendering every pending tab would make each popup open janky for devices
// with hundreds of tabs; the rest load on "Show more".
const PENDING_RESTORE_PAGE_SIZE = 15;

/** The "ask" policy's list of remote tabs awaiting restore, with per-tab
 * "Restore" and "Restore all" (built with DOM APIs, not innerHTML, because
 * titles and URLs come from other devices and must never be parsed as
 * markup). Rows already shown are skipped when the rest arrive, so a
 * restore racing "Show more" can't duplicate one. */
function renderPendingTabRestores(
  initial: PendingTabRestore[],
  totalCount: number,
  loadRemaining: () => Promise<PendingTabRestore[]>,
  onRestore: (objectId: string) => Promise<void>,
  onRestoreAll: () => void,
  /** The names of the devices they are open on. Those stay open there, so what
   * opens here is a copy and the row stays. */
  copiesFrom?: ReadonlyMap<string, string>,
): HTMLElement | null {
  if (initial.length === 0 && totalCount === 0) return null;

  const { section, label } = createSection();
  const restoreAllButton = button("");
  let remainingCount = totalCount;
  const updateCount = () => {
    label.textContent = t("pending_header", { count: remainingCount });
    restoreAllButton.textContent = t("pending_restoreAll", { count: remainingCount });
  };
  updateCount();

  const list = document.createElement("ul");
  list.className = "item-list scroll";
  list.dataset.xnList = "";

  const showRestoreError = (err: unknown) => {
    let error = section.querySelector<HTMLElement>(".restore-error");
    if (!error) {
      error = statusLine();
      error.classList.add("restore-error");
      section.appendChild(error);
    }
    showError(error, t("pending_failed", { message: errorMessage(err) }));
  };

  const renderedObjectIds = new Set<string>();
  const appendItem = ({ objectId, originDeviceId, payload }: PendingTabRestore) => {
    if (renderedObjectIds.has(objectId)) return;
    renderedObjectIds.add(objectId);
    const item = document.createElement("li");
    item.className = "restore-item";
    item.dataset.xnRow = "";

    const info = document.createElement("div");
    info.className = "item-title";
    info.dataset.xnRowTitle = "";
    info.textContent = payload.title || payload.url;
    info.title = payload.url;

    const main = document.createElement("div");
    main.dataset.xnRowMain = "";
    main.append(info);
    const deviceName = copiesFrom?.get(originDeviceId);
    if (deviceName) {
      const meta = document.createElement("div");
      meta.className = "item-meta";
      meta.textContent = deviceName;
      main.append(meta);
    }

    const restoreButton = copiesFrom
      ? iconButton("open", t("pending_openCopy"))
      : iconButton("restore", t("pending_restore"));
    restoreButton.addEventListener("click", () => {
      void (async () => {
        restoreButton.disabled = true;
        section.querySelector(".restore-error")?.remove();
        try {
          await onRestore(objectId);
          if (copiesFrom) {
            restoreButton.disabled = false;
            return;
          }
          item.remove();
          remainingCount--;
          if (remainingCount === 0) {
            section.remove();
          } else {
            updateCount();
          }
        } catch (err) {
          // Keep the row so the user can retry.
          restoreButton.disabled = false;
          showRestoreError(err);
        }
      })();
    });

    item.append(main, restoreButton);
    list.appendChild(item);
  };

  for (const entry of initial) {
    appendItem(entry);
  }
  section.appendChild(list);

  if (totalCount > initial.length) {
    const hiddenAtRender = totalCount - initial.length;
    const showMoreButton = button(t("pending_showMore", { count: hiddenAtRender }), "ghost");
    showMoreButton.addEventListener("click", () => {
      showMoreButton.disabled = true;
      void (async () => {
        try {
          const full = await loadRemaining();
          for (const entry of full) appendItem(entry);
          showMoreButton.remove();
        } catch {
          showMoreButton.disabled = false;
        }
      })();
    });
    section.appendChild(showMoreButton);
  }

  if (!copiesFrom) {
    restoreAllButton.addEventListener("click", onRestoreAll);
    section.appendChild(restoreAllButton);
  }

  return section;
}

const hostedContext: HostedContext = {
  rerender: () => render(),
  joined: () => announceConnected(),
  disconnect: () => disconnect(),
  defaultName: defaultDeviceName(),
};

/** The step the portal opened this window for. It is shown once: reloading
 * the window shows the usual views. */
async function renderPortalStep(device: DeviceRecord | undefined): Promise<boolean> {
  if (!handoff) return false;
  const { action, requestId, preset } = handoff;
  handoff = undefined;
  restorePreset = action === "restore" ? preset : undefined;
  window.history.replaceState(null, "", window.location.pathname);
  if (!device && action !== "restore") {
    headerActions.replaceChildren();
    await renderHandoff(action, requestId, hostedContext);
    return true;
  }
  // Only the settings let a browser that was removed from the account leave it.
  connectedView =
    action === "setup" || device?.accessLost ? "settings" : action === "restore" ? "restorePoints" : "status";
  await chrome.runtime.sendMessage({ type: "HANDOFF_SCREEN", requestId }).catch(() => {});
  return false;
}

async function render(): Promise<void> {
  stopDeviceLoginPolling();
  stopCollecting();
  const device = await getDevice();
  if (await renderPortalStep(device)) return;
  if (!device) {
    headerActions.replaceChildren();
    const pairing = await loadPairing();
    if (pairing) return renderPairingWait(pairing, hostedContext);
    if (await hostedOptIn()) return renderPortalWait(hostedContext);
    const pendingLogin = await loadPendingDeviceLogin();
    if (pendingLogin) {
      await renderDeviceLoginWait(pendingLogin);
    } else {
      await renderSetup();
    }
    return;
  }
  if (connectedView === "settings") {
    if (isHosted(device)) {
      renderHeaderButtons(backButton());
      await renderHostedSettings(device, hostedContext);
    } else await renderSettings(device);
  } else if (connectedView === "send") {
    renderHeaderButtons();
    app.replaceChildren(renderSendTabSection());
  } else if (connectedView === "restorePoints") {
    renderHeaderButtons(backButton());
    const preset = restorePreset;
    restorePreset = undefined;
    await renderRestorePointsView(app, {
      preset,
      rerender: render,
      confirm: showConfirmDialog,
      ...(isHosted(device) && !hostedChoices(device).bookmarks && { unavailable: t("hosted_noRestore") }),
    });
  } else {
    await renderStatusView(device);
  }
}

interface ConnectInput {
  serverUrl: string;
  email: string;
  password: string;
  deviceName: string;
}

async function renderSetup(): Promise<void> {
  const draft = (await loadDraft<SetupDraft>(SETUP_DRAFT_KEY)) ?? {};
  const password = (await loadPasswordDraft()) ?? "";

  const languageField = await languageFieldHtml();
  app.innerHTML = `
    <h2 class="view-title">${th("setup_title")}</h2>
    ${hostedService ? `${hostedChoiceHtml()}<details id="custom-server"${draft.serverUrl ? " open" : ""}><summary>${th("setup_customServer")}</summary><div class="stack">` : ""}
    <p class="view-subtitle">${th("setup_subtitle")}</p>
    <form id="setup-form" class="stack">
      ${fieldHtml(
        th("setup_serverUrl"),
        `<input type="text" id="serverUrl" autocomplete="off" data-xn-input placeholder="https://sync.example.com" value="${escapeAttr(draft.serverUrl ?? "")}" required />`,
      )}
      ${fieldHtml(
        th("setup_email"),
        `<input type="email" id="email" autocomplete="username" data-xn-input value="${escapeAttr(draft.email ?? "")}" required />`,
      )}
      ${fieldHtml(
        th("setup_password"),
        `<input type="password" id="password" autocomplete="current-password" data-xn-input value="${escapeAttr(password)}" required />`,
      )}
      ${fieldHtml(
        th("setup_deviceName"),
        `<input type="text" id="deviceName" autocomplete="off" data-xn-input value="${escapeAttr(draft.deviceName ?? defaultDeviceName())}" required />`,
      )}
      <button type="submit" data-xn-button="primary">${th("setup_connect")}</button>
      <button type="button" id="device-login" data-xn-button="ghost">${th("setup_deviceLoginInstead")}</button>
    </form>
    ${STATUS_LINE_HTML}
    <p class="view-subtitle">
      ${thWithLink("setup_noAccount", `<a href="#" id="register-link">${th("setup_registerLink")}</a>`)}
    </p>
    <p class="view-subtitle">
      <a href="#" id="forgot-password-link">${th("setup_forgotLink")}</a>
    </p>
    ${hostedService ? "</div></details>" : ""}
    ${languageField}
  `;

  if (hostedService) bindHostedChoice(hostedContext);
  const form = document.getElementById("setup-form") as HTMLFormElement;
  const status = document.getElementById("status")!;

  // Both links open a dashboard page on the server typed into the form.
  const openDashboardPage = (path: string) => {
    const serverUrl = inputById("serverUrl").value.trim();
    setStatus(status, "");

    let origin: string;
    try {
      origin = new URL(serverUrl).origin;
    } catch {
      showError(status, t("setup_serverUrlFirst"));
      return;
    }

    void chrome.tabs.create({ url: `${origin}${path}` });
  };

  document.getElementById("register-link")?.addEventListener("click", (e) => {
    e.preventDefault();
    openDashboardPage("/login?mode=register");
  });
  document.getElementById("forgot-password-link")?.addEventListener("click", (e) => {
    e.preventDefault();
    openDashboardPage("/recover");
  });

  const persistDraft = () => {
    saveDraftDebounced<SetupDraft>(SETUP_DRAFT_KEY, {
      serverUrl: inputById("serverUrl").value,
      email: inputById("email").value,
      deviceName: inputById("deviceName").value,
    });
  };
  for (const id of ["serverUrl", "email", "deviceName"]) {
    document.getElementById(id)?.addEventListener("input", persistDraft);
  }
  document.getElementById("password")?.addEventListener("input", () => {
    void savePasswordDraft(inputById("password").value);
  });
  bindLanguageField(render, async () => {
    await saveDraft<SetupDraft>(SETUP_DRAFT_KEY, {
      serverUrl: inputById("serverUrl").value,
      email: inputById("email").value,
      deviceName: inputById("deviceName").value,
    });
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (connectInFlight) return;
    connectInFlight = true;
    const submitButton = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    submitButton?.setAttribute("disabled", "");

    try {
      const serverUrl = inputById("serverUrl").value.replace(/\/$/, "");
      const email = inputById("email").value;
      const password = inputById("password").value;
      const deviceName = inputById("deviceName").value;

      setStatus(status, "");
      let origins: string[];
      try {
        assertSecureServerUrl(serverUrl);
        origins = hostPermissionOrigins(serverUrl);
      } catch (err) {
        showError(status, err instanceof InsecureServerUrlError ? t("setup_insecureUrl") : t("setup_serverUrlInvalid"));
        return;
      }

      // Not awaited: chrome.permissions.request() must run inside the click's
      // user gesture, and any prior await consumes it. The writes still land
      // even if the permission prompt then destroys the popup.
      void saveDraft<SetupDraft>(SETUP_DRAFT_KEY, { serverUrl, email, deviceName, pendingConnect: true });
      void savePasswordDraft(password);

      const granted = await chrome.permissions.request({ origins });
      if (!granted) {
        await saveDraft<SetupDraft>(SETUP_DRAFT_KEY, { serverUrl, email, deviceName, pendingConnect: false });
        showError(status, t("setup_permissionDenied"));
        return;
      }

      await attemptConnect({ serverUrl, email, password, deviceName }, status);
    } finally {
      connectInFlight = false;
      submitButton?.removeAttribute("disabled");
    }
  });

  document.getElementById("device-login")?.addEventListener("click", async () => {
    if (connectInFlight) return;
    const serverUrl = inputById("serverUrl").value.replace(/\/$/, "");
    const email = inputById("email").value;
    const deviceName = inputById("deviceName").value;

    setStatus(status, "");
    if (!email.includes("@") || !deviceName.trim()) {
      showError(status, t("setup_emailAndName"));
      return;
    }
    let origins: string[];
    try {
      assertSecureServerUrl(serverUrl);
      origins = hostPermissionOrigins(serverUrl);
    } catch (err) {
      showError(status, err instanceof InsecureServerUrlError ? t("setup_insecureUrl") : t("setup_serverUrlInvalid"));
      return;
    }

    // Same gesture rule as Connect: no await before the permission request.
    void saveDraft<SetupDraft>(SETUP_DRAFT_KEY, { serverUrl, email, deviceName, pendingDeviceLogin: true });
    const granted = await chrome.permissions.request({ origins });
    if (!granted) {
      await saveDraft<SetupDraft>(SETUP_DRAFT_KEY, { serverUrl, email, deviceName, pendingDeviceLogin: false });
      showError(status, t("setup_permissionDenied"));
      return;
    }
    await startDeviceLogin({ serverUrl, email, deviceName }, status);
  });

  if (draft.pendingConnect && draft.serverUrl && draft.email && password) {
    await resumePendingConnect(draft, password, status);
  } else if (draft.pendingDeviceLogin && draft.serverUrl && draft.email && draft.deviceName) {
    await resumePendingDeviceLogin(draft, status);
  }
}

/** Starts a device login that the permission dialog interrupted by
 * destroying the popup, if the permission ended up granted. */
async function resumePendingDeviceLogin(draft: SetupDraft, status: HTMLElement): Promise<void> {
  await saveDraft<SetupDraft>(SETUP_DRAFT_KEY, { ...draft, pendingDeviceLogin: false });
  let origins: string[];
  try {
    assertSecureServerUrl(draft.serverUrl!);
    origins = hostPermissionOrigins(draft.serverUrl!);
  } catch {
    return;
  }
  if (!(await chrome.permissions.contains({ origins }))) {
    showError(status, t("setup_permissionLastDevice"));
    return;
  }
  await startDeviceLogin({ serverUrl: draft.serverUrl!, email: draft.email!, deviceName: draft.deviceName! }, status);
}

/** Creates the request and switches to the waiting view. Callers must have
 * the host permission already. */
async function startDeviceLogin(
  input: { serverUrl: string; email: string; deviceName: string },
  status: HTMLElement,
): Promise<void> {
  if (connectInFlight) return;
  connectInFlight = true;
  setStatus(status, t("setup_creatingRequest"));
  try {
    await assertCustomServerCompatible(input.serverUrl);
    const keyPair = await generateAuthRequestKeyPair();
    const created = await createAuthRequest(input.serverUrl, input.email, keyPair.publicKey, input.deviceName);
    const pending: PendingDeviceLogin = {
      ...input,
      requestId: created.id,
      secret: created.secret,
      expiresAt: created.expiresAt,
      publicKey: keyPair.publicKey,
      privateKeyJwk: keyPair.privateKeyJwk,
    };
    await chrome.storage.session.set({ [DEVICE_LOGIN_KEY]: pending });
    await saveDraft<SetupDraft>(SETUP_DRAFT_KEY, { ...input, pendingDeviceLogin: false });
  } catch (err) {
    showError(status, t("setup_failed", { message: errorMessage(err) }));
    return;
  } finally {
    connectInFlight = false;
  }
  await render();
}

let deviceLoginPollTimer: ReturnType<typeof setTimeout> | undefined;

function stopDeviceLoginPolling(): void {
  clearTimeout(deviceLoginPollTimer);
  deviceLoginPollTimer = undefined;
}

/** Back to the setup form, with `message` explaining why. */
async function abandonDeviceLogin(message?: string): Promise<void> {
  await clearPendingDeviceLogin();
  await render();
  if (message) {
    const status = document.getElementById("status");
    if (status) showError(status, message);
  }
}

/** Waits for another browser to approve, polling while the popup is open.
 * Reopening the popup resumes here, since the request lives in session
 * storage. */
async function renderDeviceLoginWait(pending: PendingDeviceLogin): Promise<void> {
  app.innerHTML = `
    <h2 class="view-title">${th("devicewait_title")}</h2>
    <p class="view-subtitle">${th("devicewait_body")}</p>
    <div id="fingerprint" data-xn-code-block></div>
    ${STATUS_LINE_HTML}
    <button type="button" id="cancel-device-login" data-xn-button="ghost">${th("common_cancel")}</button>
  `;
  document.getElementById("fingerprint")!.textContent = await authRequestFingerprint(pending.publicKey);
  const status = document.getElementById("status")!;
  setStatus(status, t("devicewait_waiting"));
  document.getElementById("cancel-device-login")?.addEventListener("click", () => {
    void abandonDeviceLogin();
  });

  const tick = async () => {
    deviceLoginPollTimer = undefined;
    try {
      const result = await pollAuthRequest(pending.serverUrl, pending.requestId, pending.secret, {
        browser: platform.browserName().toLowerCase(),
        extensionVersion: chrome.runtime.getManifest().version,
      });
      if (result.status === "approved") {
        const accountKey = await decryptAccountKeyFromApproval(
          pending.privateKeyJwk,
          result.approverPublicKey,
          result.encryptedAccountKey,
          pending.requestId,
        );
        // The server relays the approval and could have fabricated it. Only
        // the approving browser knows the real account key, so the user
        // checks the phrase derived from it before this browser adopts it.
        await renderKeyCheck(await accountKeyCheckPhrase(accountKey), {
          onMatch: async () => {
            await clearPendingDeviceLogin();
            // Connected some other way in the meantime: keep that connection.
            if (await getDevice()) {
              await render();
              return;
            }
            await finishConnect({ serverUrl: pending.serverUrl, email: pending.email }, result, toB64(accountKey));
          },
          onMismatch: () => abandonDeviceLogin(t("devicewait_keyMismatch")),
        });
        return;
      }
      if (result.status === "denied") {
        await abandonDeviceLogin(t("devicewait_denied"));
        return;
      }
      if (result.status === "expired") {
        await abandonDeviceLogin(t("devicewait_expired"));
        return;
      }
    } catch (err) {
      // The approval stays collectable until the request expires, so the
      // device cap and transient failures just show and keep waiting.
      showError(
        status,
        err instanceof ApiError && err.code === "device_limit_reached"
          ? t("devicewait_deviceLimit")
          : t("devicewait_stillWaiting", { message: errorMessage(err) }),
      );
    }
    if (Date.now() >= Date.parse(pending.expiresAt)) {
      await abandonDeviceLogin(t("devicewait_expired"));
      return;
    }
    deviceLoginPollTimer = setTimeout(() => void tick(), DEVICE_LOGIN_POLL_MS);
  };
  deviceLoginPollTimer = setTimeout(() => void tick(), DEVICE_LOGIN_POLL_MS);
}

/** Finishes a connect that the permission dialog interrupted by destroying
 * the popup, if the permission ended up granted. */
async function resumePendingConnect(draft: SetupDraft, password: string, status: HTMLElement): Promise<void> {
  const serverUrl = draft.serverUrl!;
  let origins: string[];
  try {
    assertSecureServerUrl(serverUrl);
    origins = hostPermissionOrigins(serverUrl);
  } catch (err) {
    await saveDraft<SetupDraft>(SETUP_DRAFT_KEY, { ...draft, pendingConnect: false });
    if (err instanceof InsecureServerUrlError) {
      showError(status, t("setup_insecureUrl"));
    }
    return;
  }

  const alreadyGranted = await chrome.permissions.contains({ origins });
  if (!alreadyGranted) {
    await saveDraft<SetupDraft>(SETUP_DRAFT_KEY, { ...draft, pendingConnect: false });
    showError(status, t("setup_permissionLastConnect"));
    return;
  }
  if (connectInFlight) return;
  connectInFlight = true;
  try {
    await attemptConnect(
      {
        serverUrl,
        email: draft.email!,
        password,
        deviceName: draft.deviceName ?? defaultDeviceName(),
      },
      status,
    );
  } finally {
    connectInFlight = false;
  }
}

/** Callers must request the host permission first: it needs an unbroken
 * user-gesture chain, which the awaits here would break. */
async function attemptConnect(input: ConnectInput, status: HTMLElement): Promise<void> {
  const { serverUrl, email, password, deviceName } = input;
  setStatus(status, t("setup_connecting"));

  try {
    await ensureCryptoReady();

    // SEC-01 / docs/encryption.md §2: the password never leaves the device.
    // It derives the authKey (sent in place of the password) and the KEK
    // (unwraps the account key, never sent).
    await assertCustomServerCompatible(serverUrl);
    status.textContent = t("setup_deriving");
    const { kdfSalt, kdfParams } = await prelogin(serverUrl, email);
    const masterKey = await deriveMasterKey(password, kdfSalt, kdfParams);
    const authKey = await deriveAuthKey(masterKey);
    const kek = await deriveKek(masterKey);

    status.textContent = t("setup_connecting");
    const result = await registerDevice({
      serverUrl,
      email,
      authKey,
      name: deviceName,
      browser: platform.browserName().toLowerCase(),
      extensionVersion: chrome.runtime.getManifest().version,
    });

    const accountKey = toB64(unwrapAccountKey(kek, result.wrappedAccountKey));
    await finishConnect({ serverUrl, email }, result, accountKey);
  } catch (err) {
    await saveDraft<SetupDraft>(SETUP_DRAFT_KEY, { serverUrl, email, deviceName, pendingConnect: false });
    showError(status, t("setup_failed", { message: errorMessage(err) }));
  }
}

/** Stores the new device's credentials and account key, shared by password
 * connect and login with device. */
async function finishConnect(
  account: { serverUrl: string; email: string },
  credentials: {
    deviceId: string;
    accessToken: string;
    accessTokenExpiresAt: string;
    refreshToken: string;
    accountKeyVersion: number;
  },
  accountKey: string,
): Promise<void> {
  const record: DeviceRecord = {
    id: "self",
    serverUrl: account.serverUrl,
    deviceId: credentials.deviceId,
    userId: "",
    email: account.email,
    accessToken: credentials.accessToken,
    accessTokenExpiresAt: credentials.accessTokenExpiresAt,
    refreshToken: credentials.refreshToken,
    accountKey,
    accountKeyVersion: credentials.accountKeyVersion,
  };
  await putDevice(record);
  await announceConnected();
  await render();
}

/** What follows a stored device, whichever service it is on. */
async function announceConnected(): Promise<void> {
  await setHostedOptIn(false);
  await clearDraft(SETUP_DRAFT_KEY);
  await clearPasswordDraft();

  // The worker's startup already ran without a device, so it has to be
  // told to start capture, the initial import and the WebSocket. Not
  // awaited: the worker replies only after the import, which can take
  // minutes.
  void chrome.runtime.sendMessage({ type: "REFRESH_CAPTURE_CONFIG" }).catch(() => {});

  connectedView = "status";
}

interface HeaderButton {
  id: string;
  title: string;
  icon: Parameters<typeof iconButton>[0];
  targetView: ConnectedView;
}

const backButton = (): HeaderButton => ({
  id: "back-to-status",
  title: t("header_back"),
  icon: "back",
  targetView: "status",
});

function renderHeaderButtons(...buttons: HeaderButton[]): void {
  const nodes = buttons.map(({ id, title, icon, targetView }) => {
    const node = iconButton(icon, title, { tone: "ghost", below: true });
    node.id = id;
    node.addEventListener("click", async () => {
      // Choosing a kit file or saving one would close the toolbar popup.
      if (targetView === "settings" && !isOwnWindow && isHosted(await getDevice())) {
        await openPopupWindow({ account: "1" });
        window.close();
        return;
      }
      connectedView = targetView;
      await render();
    });
    return node;
  });
  headerActions.replaceChildren(...nodes);
  void (async () => {
    const device = await getDevice();
    const picture = device && isHosted(device) ? await accountPicture(device) : undefined;
    // Another view may have taken the header over meanwhile.
    if (picture && nodes[0]?.isConnected) headerActions.prepend(picture);
  })();
}

async function renderStatusView(device: DeviceRecord): Promise<void> {
  const settingsButton: HeaderButton = {
    id: "open-settings",
    title: t("header_settings"),
    icon: "settings",
    targetView: "settings",
  };
  renderHeaderButtons(settingsButton);

  const [response, settings, authRequests, restorePointsSupported, sendTabSupported] = await Promise.all([
    chrome.runtime.sendMessage({ type: "GET_STATUS" }),
    fetchSettings().catch(() => undefined),
    listAuthRequests().catch((): PendingAuthRequest[] => []),
    serverSupportsRestorePoints().catch(() => false),
    serverSupportsSendTab().catch(() => false),
  ]);

  // The user may have opened another view meanwhile.
  if (connectedView !== "status") return;

  // Asking for requests may just have shown that a hosted device was removed.
  device = (await getDevice()) ?? device;
  if (device.accessLost) response.status = "needs_reauth";

  // Restore points need bookmark sync, a finished first import and a server
  // that has them; without those the button isn't shown at all.
  if (device.initialImportCompletedAt && settings?.syncBookmarks !== false && restorePointsSupported) {
    renderHeaderButtons(
      { id: "open-restore-points", title: t("header_restorePoints"), icon: "history", targetView: "restorePoints" },
      settingsButton,
    );
  }

  // Parts that load later go into this view, so they leave with it.
  const view = document.createElement("div");
  view.className = "stack";
  view.innerHTML = `
    <div class="status-card">
      <span class="dot ${statusDotClass(response.status)}"></span>
      <div class="status-text">
        <strong>${escapeAttr(statusLabel(response.status))}</strong>
        <span>${escapeAttr(t("statusview_lastSync", { time: timeAgo(response.lastSyncAt), pending: response.pendingCount ?? 0 }))}</span>
      </div>
    </div>
  `;
  app.replaceChildren(view);
  const statusCard = view.querySelector<HTMLElement>(".status-card")!;
  const syncNow = iconButton("sync", t("statusview_syncNow"), { tone: "primary", below: true });
  syncNow.id = "sync-now";
  statusCard.append(syncNow);

  // The detail is an error message that can echo server text, so it's set
  // as textContent, never markup.
  if ((response.status === "error" || response.status === "needs_reauth") && response.errorDetail) {
    const codeKey = `statusErr_${response.errorCode}`;
    view.append(statusLine(response.errorCode && hasMessage(codeKey) ? t(codeKey) : response.errorDetail, "error"));
  }

  // Read-only: rulesets are managed from the dashboard (docs/protocol.md §17).
  const rulesetInfo = response.rulesets as { names: Array<string | null>; unreadable: number } | undefined;
  if (rulesetInfo && (rulesetInfo.names.length > 0 || rulesetInfo.unreadable > 0)) {
    const names = rulesetInfo.names.map((name) => name ?? t("statusview_rulesetsDefault")).join(", ");
    // Ruleset names are the account owner's text: textContent, never markup.
    const line = statusLine(
      [
        rulesetInfo.names.length > 0 ? t("statusview_rulesets", { names }) : "",
        rulesetInfo.unreadable > 0 ? t("statusview_rulesetsUnreadable") : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
    line.id = "rulesets-line";
    view.append(line);
  }

  if (isHosted(device)) view.append(...(await hostedNotices(device)));

  if (authRequests.length > 0) view.append(await renderAuthRequests(device, authRequests));

  if ((await chrome.storage.local.get(OLDER_HISTORY_OFFER_KEY))[OLDER_HISTORY_OFFER_KEY]) {
    const olderHistory = button(t("statusview_olderHistory"));
    olderHistory.id = "sync-older-history";
    olderHistory.title = t("statusview_olderHistoryTitle");
    view.append(olderHistory);
    olderHistory.addEventListener("click", async () => {
      const message = statusLine();
      olderHistory.replaceWith(message);
      await chrome.storage.local.remove(OLDER_HISTORY_OFFER_KEY);
      try {
        const result = await chrome.runtime.sendMessage({ type: "IMPORT_OLDER_HISTORY" });
        if (!result?.ok) throw new Error(result?.error ?? t("statusview_importRequestFailed"));
        message.textContent = t("statusview_importStarted");
      } catch (err) {
        showError(message, t("statusview_importFailed", { message: errorMessage(err) }));
      }
    });
  }

  syncNow.addEventListener("click", async () => {
    syncNow.disabled = true;
    statusCard.querySelector(".dot")!.className = "dot syncing";
    statusCard.querySelector("strong")!.textContent = t("status_syncing");
    try {
      await chrome.runtime.sendMessage({ type: "SYNC_NOW" });
    } finally {
      await render();
    }
  });

  if (sendTabSupported) view.append(renderSendTabSection());

  if (settings?.tabRestorePolicy === "ask") {
    const {
      items: initial,
      total: totalCount,
      all,
      names,
    } = isHosted(device)
      ? await accountTabs(device)
      : { ...(await getPendingTabRestoresPage(PENDING_RESTORE_PAGE_SIZE)), all: undefined, names: undefined };
    const restoreSection = renderPendingTabRestores(
      initial,
      totalCount,
      async () => all ?? getPendingTabRestores(),
      async (objectId) => {
        const response = await chrome.runtime.sendMessage({ type: "RESTORE_TAB", objectId });
        // The worker reports failures in the response rather than rejecting.
        if (!response?.ok) {
          throw new Error(response?.error ?? t("statusview_restoreRequestFailed"));
        }
      },
      async () => {
        await chrome.runtime.sendMessage({ type: "RESTORE_ALL_TABS" });
        await render();
      },
      names,
    );
    if (restoreSection) view.append(restoreSection);
  }

  const footer = document.createElement("div");
  footer.className = "item-meta";
  footer.textContent = isHosted(device) ? t("hosted_title") : t("statusview_signedInAs", { email: device.email });
  view.append(footer);
  if (!isHosted(device)) return;
  const { name } = (await accountProfile(device)) ?? {};
  if (name) footer.textContent = `${t("hosted_title")} · ${name}`;
}

const TABS_WAIT_MS = 3_000;

/** What is open on a Xenon Account's other devices, one device after the
 * other. A removed device's tabs are nobody's any more. */
async function accountTabs(device: DeviceRecord) {
  const [devices] = await Promise.all([
    listDevices().catch(() => undefined),
    // Shows what is stored when this takes long or fails.
    Promise.race([
      chrome.runtime.sendMessage({ type: "FETCH_ACCOUNT_TABS" }).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, TABS_WAIT_MS)),
    ]),
  ]);
  const tabs = await getPendingTabRestores();
  const others = devices && otherDevices(devices, device.deviceId);
  const names = new Map(others?.map(({ id, name }) => [id, name]));
  const all = tabs
    .filter(({ originDeviceId }) => !others || names.has(originDeviceId))
    .sort((a, b) => a.originDeviceId.localeCompare(b.originDeviceId));
  return { items: all.slice(0, PENDING_RESTORE_PAGE_SIZE), total: all.length, all, names };
}

interface SendTarget {
  id: string;
  name: string;
  online?: boolean;
}

/** "Send this tab to" picker (docs/protocol.md §12.5): the other devices with
 * their live online state. Built with DOM APIs: device names are free text.
 * Asking the worker for the list also refreshes its context menu. */
function renderSendTabSection(): HTMLElement {
  const { section } = createSection(t("sendtab_label"));
  const list = document.createElement("div");
  list.textContent = t("common_loading");
  list.className = "item-meta";
  const message = statusLine();
  section.append(list, message);
  if (sendTabId) document.addEventListener("keydown", (event) => event.key === "Escape" && window.close());

  void (async () => {
    try {
      const tab = sendTabId
        ? await chrome.tabs.get(Number(sendTabId))
        : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
      if (sendTabId) {
        const page = document.createElement("p");
        page.className = "item-meta";
        page.textContent = tab.title ?? "";
        list.before(page);
      }
      const response = await chrome.runtime.sendMessage({ type: "LIST_SEND_TARGETS" });
      if (!response?.ok) throw new Error(response?.error ?? t("sendtab_listFailed"));
      const devices = response.devices as SendTarget[];
      list.textContent = "";
      list.className = "stack";
      if (devices.length === 0) {
        list.className = "item-meta";
        list.textContent = t("sendtab_noDevices");
        return;
      }
      const sendable = !!tab?.url && isSyncableUrl(tab.url);
      if (!sendable) {
        message.textContent = t("sendtab_badUrl");
      }
      for (const device of devices) {
        const send = button("");
        send.disabled = !sendable;
        const name = document.createElement("span");
        name.textContent = device.name;
        send.append(name);
        // Unknown on a Xenon Account until the tab is sent.
        if (device.online !== undefined) {
          const state = document.createElement("span");
          state.className = "item-meta";
          state.textContent = ` · ${device.online ? t("sendtab_online") : t("sendtab_offlineState")}`;
          send.append(state);
        }
        send.addEventListener("click", async () => {
          send.disabled = true;
          setStatus(message, "");
          try {
            const result = (await chrome.runtime.sendMessage({
              type: "SEND_TAB",
              deviceId: device.id,
              url: tab.url,
              title: tab.title,
            })) as SendTabResult | undefined;
            const text = result
              ? resultMessage(t, result, device.name)
              : t("sendtab_failed", { message: t("statusview_restoreRequestFailed") });
            setStatus(message, text, result?.ok ? undefined : "error");
            // Long enough to read. A failure stays.
            if (sendTabId && result?.ok) setTimeout(() => window.close(), 3_000);
          } catch (err) {
            showError(message, t("sendtab_failed", { message: errorMessage(err) }));
          } finally {
            send.disabled = false;
          }
        });
        list.appendChild(send);
      }
      if (sendTabId) list.querySelector("button")?.focus();
    } catch (err) {
      list.textContent = "";
      showError(message, t("sendtab_failed", { message: errorMessage(err) }));
    }
  })();
  return section;
}

/** Sign-in requests waiting for this account's approval (login with device,
 * docs/protocol.md §7.4). Built with DOM APIs, not innerHTML: the device
 * name and user agent come from whoever made the request. */
async function renderAuthRequests(device: DeviceRecord, requests: PendingAuthRequest[]): Promise<HTMLElement> {
  const { section } = createSection(tp("auth_requests", requests.length));

  for (const request of requests) {
    const card = document.createElement("div");
    card.className = "auth-request";
    const isReset = request.kind === "reset";
    card.dataset.xnStatus = "";
    card.dataset.xnTone = isReset ? "danger" : "warning";

    const title = document.createElement("strong");
    // The first of the two approvals carries no key; the second hands over
    // the account key.
    const completesReset = isReset && (request.approvals ?? 0) >= 1;
    title.textContent = isReset
      ? t("auth_passwordReset")
      : request.kind === "web"
        ? t("auth_webSignIn")
        : request.hosted
          ? t("hosted_newDevice")
          : t("auth_newBrowser", { name: request.deviceName ?? t("auth_unnamed") });
    if (isReset) card.classList.add("password-reset");

    const meta = document.createElement("div");
    meta.className = "item-meta";
    // The hosted service keeps no address of a requester.
    meta.textContent = request.hosted
      ? timeAgo(request.createdAt)
      : `${request.requestIp ?? t("auth_unknownIp")} · ${timeAgo(request.createdAt)}`;
    if (request.userAgent) meta.title = request.userAgent;

    const consequence = document.createElement("div");
    consequence.className = "item-meta consequence";
    consequence.textContent = isReset
      ? t(completesReset ? "auth_resetWarningCompletes" : "auth_resetWarningSecond", {
          approvals: request.approvals ?? 0,
        })
      : request.kind === "web"
        ? t("auth_webConsequence")
        : t("auth_deviceConsequence");

    const prompt = document.createElement("div");
    prompt.className = "item-meta";
    prompt.textContent = t("auth_approveOnlyIf");

    const fingerprint = document.createElement("div");
    fingerprint.dataset.xnCodeBlock = "";
    fingerprint.textContent = await authRequestFingerprint(request.publicKey);

    const keyCheckParts: HTMLElement[] = [];
    if (request.kind === "device" || completesReset) {
      const keyCheckLabel = document.createElement("div");
      keyCheckLabel.className = "item-meta";
      keyCheckLabel.textContent = isReset ? t("auth_keyCheckReset") : t("auth_keyCheckDevice");
      const keyCheck = document.createElement("div");
      keyCheck.dataset.xnCodeBlock = "";
      keyCheck.textContent = await accountKeyCheckPhrase(fromB64(device.accountKey));
      keyCheckParts.push(keyCheckLabel, keyCheck);
    }

    const actions = document.createElement("div");
    actions.className = "button-row";
    const approve = button(t("auth_approve"), "primary");
    const deny = button(t("auth_deny"));
    actions.append(approve, deny);

    const error = statusLine();

    const answer = async (approved: boolean) => {
      approve.disabled = true;
      deny.disabled = true;
      setStatus(error, "");
      try {
        if (request.hosted) {
          if (!(await answerPairing(request.hosted, approved))) throw new ApiError("already answered", 404);
        } else if (approved) {
          const approvalSignature = await signApproval(device.accountKey, request);
          const keys =
            request.kind === "device" || completesReset
              ? await encryptAccountKeyForRequest(device.accountKey, request.publicKey, request.id)
              : {};
          await respondAuthRequest(request.id, { approve: true, approvalSignature, ...keys });
        } else {
          await respondAuthRequest(request.id, { approve: false });
        }
        await render();
      } catch (err) {
        showError(
          error,
          err instanceof ApiError && err.status === 404
            ? t("auth_alreadyAnswered")
            : err instanceof ApiError && (err.status === 409 || err.status === 422) && isReset
              ? t("auth_resetChanged")
              : t("auth_failed", { message: errorMessage(err) }),
        );
        approve.disabled = false;
        deny.disabled = false;
      }
    };
    approve.addEventListener("click", () => void answer(true));
    deny.addEventListener("click", () => void answer(false));

    card.append(title, meta, consequence, prompt, fingerprint, ...keyCheckParts, actions, error);
    section.appendChild(card);
  }
  return section;
}

function changedSettings(loaded: SettingsForm, form: SettingsForm): UpdateSettingsRequest {
  return Object.fromEntries(
    (Object.keys(form) as Array<keyof SettingsForm>)
      .filter((key) => form[key] !== loaded[key])
      .map((key) => [key, form[key]]),
  );
}

function readSettingsForm(): SettingsForm {
  return {
    syncBookmarks: inputById("syncBookmarks").checked,
    syncHistory: inputById("syncHistory").checked,
    syncTabs: inputById("syncTabs").checked,
    syncTabGroups: inputById("syncTabGroups").checked,
    tabRestorePolicy: selectById("tabRestorePolicy").value as SettingsForm["tabRestorePolicy"],
    historyRetention: selectById("historyRetention").value as SettingsForm["historyRetention"],
    ...(document.getElementById("restore-points-row")?.hidden === false
      ? { restorePointsAutomatic: inputById(RESTORE_POINTS_TOGGLE_ID).checked }
      : {}),
  };
}

/** An unsaved draft (from a popup closed before "Save") wins over the
 * server's values, so the user's edits aren't lost. */
function fillSettingsForm(settings: UserSettingsDto, draft: SettingsDraft): void {
  for (const id of SYNC_TOGGLE_IDS) {
    inputById(id).checked = draft[id] ?? settings[id];
  }
  for (const id of SETTINGS_SELECT_IDS) {
    selectById(id).value = draft[id] ?? settings[id];
  }
  const row = document.getElementById("restore-points-row");
  if (row && settings.restorePointsAutomatic !== undefined) {
    row.hidden = false;
    inputById(RESTORE_POINTS_TOGGLE_ID).checked = draft.restorePointsAutomatic ?? settings.restorePointsAutomatic;
  }
}

/** Leaves the account and wipes what this browser kept of it. */
async function disconnect(): Promise<void> {
  // Before the local wipe, which deletes the tokens this call needs. The
  // outcome is deliberately ignored: offline or failed, this device still
  // disconnects locally (and can be revoked from the dashboard instead).
  await revokeThisDevice();
  await clearAllLocalData();
  await invalidateSettingsCache();
  await chrome.runtime.sendMessage({ type: "DEVICE_DISCONNECTED" }).catch(() => {});
  await setHostedOptIn(false);
  await clearDraft(SETTINGS_DRAFT_KEY);
  await clearDraft(LEGACY_SETTINGS_DRAFT_KEY);
  await chrome.storage.local.remove(OLDER_HISTORY_OFFER_KEY);
  connectedView = "status";
  await render();
}

async function renderSettings(device: DeviceRecord): Promise<void> {
  renderHeaderButtons(backButton());

  const languageField = await languageFieldHtml();
  app.innerHTML = `
    <div class="account-row">
      <span>${escapeAttr(device.email)}</span>
    </div>
    <fieldset>
      <legend>${th("settings_sync")}</legend>
      ${switchHtml("syncBookmarks", th("settings_bookmarks"))}
      ${switchHtml("syncHistory", th("settings_history"))}
      ${switchHtml("syncTabs", th("settings_tabs"))}
      ${tabGroupsSwitchHtml()}
    </fieldset>
    <fieldset>
      <legend>${th("settings_tabRestore")}</legend>
      <label data-xn-field>
        <span data-xn-label>${th("settings_restoreRemoteTabs")}</span>
        <select id="tabRestorePolicy" data-xn-select>
          <option value="disabled">${th("settings_policyDisabled")}</option>
          <option value="ask">${th("settings_policyAsk")}</option>
          <option value="automatic">${th("settings_policyAutomatic")}</option>
        </select>
      </label>
    </fieldset>
    <fieldset>
      <legend>${th("settings_historyLegend")}</legend>
      <label data-xn-field>
        <span data-xn-label>${th("settings_retention")}</span>
        <select id="historyRetention" data-xn-select>
          <option value="7d">${th("settings_d7")}</option>
          <option value="30d">${th("settings_d30")}</option>
          <option value="90d">${th("settings_d90")}</option>
          <option value="1y">${th("settings_y1")}</option>
          <option value="unlimited">${th("settings_unlimited")}</option>
        </select>
      </label>
    </fieldset>
    <fieldset>
      <legend>${th("settings_restorePointsLegend")}</legend>
      ${switchHtml("restorePointsAutomatic", th("settings_autoRestorePoints"), 'id="restore-points-row" hidden')}
      <div class="item-meta">${th("settings_restorePointsHelp")}</div>
    </fieldset>
    ${sendTabSettingsHtml()}
    <fieldset>
      <legend>${th("language_legend")}</legend>
      ${languageField}
    </fieldset>
    <fieldset>
      <legend>${th("settings_account")}</legend>
      <div class="account-row"><span>${th("settings_password")}</span>
        <a href="#" id="change-password-link" data-xn-link>${th("settings_changeOnWeb")}</a>
      </div>
    </fieldset>
    <button type="button" id="save-settings" data-xn-button="primary" disabled>${th("settings_save")}</button>
    ${STATUS_LINE_HTML}
    ${aboutHtml()}
  `;
  bindAbout();

  const disconnectButton = iconButton("disconnect", t("common_disconnect"), { tone: "danger", below: true });
  disconnectButton.id = "disconnect";
  app.querySelector(".account-row")!.append(disconnectButton);

  // Like Bitwarden's extension, password changes happen on the web
  // dashboard: it holds the account's KDF material and the change form.
  document.getElementById("change-password-link")?.addEventListener("click", (e) => {
    e.preventDefault();
    void chrome.tabs.create({ url: `${new URL(device.serverUrl).origin}/security` });
  });

  disconnectButton.addEventListener("click", async () => {
    const confirmed = await showConfirmDialog(t("settings_disconnectConfirm"));
    if (!confirmed) return;
    disconnectButton.disabled = true;
    setStatus(status, t("settings_disconnecting"));
    await disconnect();
  });

  const status = document.getElementById("status")!;
  const saveButton = document.getElementById("save-settings") as HTMLButtonElement;
  void bindSendTabNotifications(status);
  // What the form was filled from; Save sends only fields changed since. Save
  // stays disabled until then: the unfilled form reads as everything off.
  let loaded: SettingsForm | undefined;
  // Bound before the settings load, so the language can change at once; the
  // form is kept only once it holds the server's settings.
  bindLanguageField(render, async () => {
    if (loaded) await saveDraft<SettingsDraft>(SETTINGS_DRAFT_KEY, changedSettings(loaded, readSettingsForm()));
  });
  try {
    const settings = await fetchSettings({ fresh: true });
    void clearDraft(LEGACY_SETTINGS_DRAFT_KEY);
    const draft = (await loadDraft<SettingsDraft>(SETTINGS_DRAFT_KEY)) ?? {};
    fillSettingsForm(settings, draft);
    loaded = settings;
    saveButton.disabled = false;
    // The setting is account-wide (it can be turned on from the dashboard or
    // another browser), but each browser grants the permission itself.
    if (
      platform.keepsTabGroups() &&
      inputById("syncTabGroups").checked &&
      !(await chrome.permissions.contains(TAB_GROUPS_PERMISSION))
    ) {
      status.textContent = t("settings_tabGroupsNeedPermission");
    }
  } catch (err) {
    showError(status, t("settings_loadFailed", { message: errorMessage(err) }));
  }

  const persistSettingsDraft = () => {
    if (loaded) saveDraftDebounced<SettingsDraft>(SETTINGS_DRAFT_KEY, changedSettings(loaded, readSettingsForm()));
  };
  for (const id of [...SYNC_TOGGLE_IDS, ...SETTINGS_SELECT_IDS, RESTORE_POINTS_TOGGLE_ID]) {
    document.getElementById(id)?.addEventListener("change", persistSettingsDraft);
  }
  saveButton.addEventListener("click", async () => {
    if (!loaded) return;
    setStatus(status, t("settings_saving"));
    const form = readSettingsForm();
    // Settings are account-wide: sending only what changed here keeps a
    // change made meanwhile on another device or the dashboard.
    const patch: UpdateSettingsRequest = changedSettings(loaded, form);
    // Requested before any await: chrome.permissions.request() must run inside
    // the click's user gesture. Resolves at once when already granted.
    const tabGroupsGranted =
      form.syncTabGroups && platform.keepsTabGroups()
        ? chrome.permissions.request(TAB_GROUPS_PERMISSION)
        : Promise.resolve(true);
    try {
      if (!(await tabGroupsGranted)) {
        showError(status, t("settings_tabGroupsDenied"));
        return;
      }
      await updateSettings(patch);
      await clearDraft(SETTINGS_DRAFT_KEY);
      if (patch.historyRetention !== undefined) await updateOlderHistoryOffer(patch.historyRetention);
      await chrome.runtime.sendMessage({ type: "REFRESH_CAPTURE_CONFIG" });
      connectedView = "status";
      await render();
    } catch (err) {
      showError(status, t("settings_saveFailed", { message: errorMessage(err) }));
    }
  });
}

initI18n()
  .catch((e) => console.error("Xenon Sync: could not load the interface language", e))
  .then(() => render())
  .catch((e) => {
    app.innerHTML = `<p class="view-subtitle">${th("app_loadFailed", { message: String(e) })}</p>`;
  });
