// The popup's Xenon Account views (docs/protocol.md §18.2): joining through
// the account portal, the recovery kit, and this account's devices. The portal
// signs the user in; every key is made, compared and kept here.
import { ApiError } from "../api/http";
import { authRequestFingerprint } from "../crypto";
import { MAX_DEVICE_NAME, formatKit, randomSecret, verifierOf, type RecoveryKit } from "../hosted/crypto";
import { updateSettings } from "../api/client";
import type { MergePreview } from "../bookmarks";
import { hostedChoices, type HostedChoices } from "../hosted/collections";
import { exportAccount } from "../hosted/export";
import { PORTAL_ORIGIN, setHostedOptIn } from "../hosted/service";
import {
  callAsDevice,
  collectPairing,
  discardPairing,
  endSession,
  finishPairing,
  keyCheckPhrase,
  listHostedDevices,
  recoverVault,
  redeemHandoff,
  removeDevice,
  renameDevice,
  replaceKit,
  requestPairing,
  resumeJoining,
  retryAccess,
  rotateKeys,
  setUpVault,
  vaultState,
  verifyKit,
  type HostedDevice,
  type PendingPairing,
  type Session,
  type VaultState,
  type VaultStatus,
} from "../hosted/vault";
import { getDevice, type DeviceRecord } from "../storage/db";
import { t } from "../i18n";
import { platform } from "@platform";
import { button, ICONS, iconButton, setStatus, STATUS_LINE_HTML, statusLine } from "./controls";
import { qrSvg } from "./qr";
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
  showTextDialog,
  switchHtml,
  tabGroupsSwitchHtml,
  TAB_GROUPS_PERMISSION,
  th,
} from "./view";

/** What the page around these views does for them. */
export interface HostedContext {
  /** Draws the page again from what is stored. */
  rerender: () => Promise<void>;
  /** This browser just joined an account: starts its worker. */
  joined: () => Promise<void>;
  disconnect: () => Promise<void>;
  defaultName: string;
}

const PAIRING_KEY = "pendingHostedPairing";
// Each question is billed, and an approval can take its 15 minutes: ask less often the longer it takes.
const COLLECT_MS = 3_000;
const MAX_COLLECT_MS = 15_000;

interface WaitingPairing extends PendingPairing {
  name: string;
}

export async function loadPairing(): Promise<WaitingPairing | undefined> {
  return (await chrome.storage.session.get(PAIRING_KEY))[PAIRING_KEY] as WaitingPairing | undefined;
}
const savePairing = (p: WaitingPairing) => chrome.storage.session.set({ [PAIRING_KEY]: p });
const clearPairing = () => chrome.storage.session.remove(PAIRING_KEY);

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const openPortal = () => void chrome.tabs.create({ url: `${PORTAL_ORIGIN}/` });

function describe(err: unknown): string {
  // The session is the only thing here the service answers 401 about.
  if (err instanceof ApiError && err.status === 401) return t("hosted_sessionEnded");
  return errorMessage(err);
}

/** Runs `work` with every button of the view disabled, and shows what failed. */
async function guard(status: HTMLElement, progress: string, work: () => Promise<void>): Promise<void> {
  const buttons = [...app.querySelectorAll("button")].filter((node) => !node.disabled);
  for (const node of buttons) node.disabled = true;
  setStatus(status, progress);
  try {
    await work();
  } catch (err) {
    showError(status, describe(err));
  } finally {
    for (const node of buttons) node.disabled = false;
  }
}

// --- Before joining ------------------------------------------------------------

/** The first choice of the setup view. `bindHostedChoice` makes it work. */
export function hostedChoiceHtml(): string {
  return `
    <p class="view-subtitle">${th("hosted_choiceBody", { site: new URL(PORTAL_ORIGIN).host })}</p>
    <button type="button" id="use-hosted" data-xn-button="primary">${th("hosted_choose")}</button>
  `;
}

export function bindHostedChoice(ctx: HostedContext): void {
  byId("use-hosted").addEventListener("click", async () => {
    // From here on this browser answers the portal's page.
    await setHostedOptIn(true);
    openPortal();
    await ctx.rerender();
  });
}

/** Shown until the portal opens the next step in a window of its own. */
export function renderPortalWait(ctx: HostedContext): void {
  app.innerHTML = `
    <h2 class="view-title">${th("hosted_waitTitle")}</h2>
    <p class="view-subtitle">${th("hosted_waitBody")}</p>
    <button type="button" id="open-portal" data-xn-button="primary">${th("hosted_openPortal")}</button>
    <button type="button" id="cancel-hosted" data-xn-button="ghost">${th("common_cancel")}</button>
    ${STATUS_LINE_HTML}
  `;
  byId("open-portal").addEventListener("click", openPortal);
  byId("cancel-hosted").addEventListener("click", async () => {
    await setHostedOptIn(false);
    await ctx.rerender();
  });
}

type JoinAction = "setup" | "pair" | "recover";

/** The window the portal asked for: gets its own session, then the form. */
export async function renderHandoff(action: JoinAction, requestId: string, ctx: HostedContext): Promise<void> {
  app.innerHTML = `<h2 class="view-title">${th("hosted_title")}</h2>${STATUS_LINE_HTML}`;
  const status = byId("status");
  setStatus(status, t("hosted_authorizing"));
  const secret = randomSecret();
  const failed = (message: string) => {
    showError(status, message);
    const open = button(t("hosted_openPortal"), "primary");
    open.addEventListener("click", openPortal);
    app.append(open);
  };
  try {
    const authorized = await chrome.runtime.sendMessage({
      type: "HANDOFF_SCREEN",
      requestId,
      verifier: await verifierOf(secret),
    });
    if (authorized !== true) return failed(t("hosted_notAuthorized"));
    const { session, vault } = await redeemHandoff(secret);
    if (vault === "erasing") {
      await endSession(session);
      return failed(t("hosted_erasing"));
    }
    if (!(await finishInterrupted(session, ctx))) renderJoin(startWith(action, vault), session, ctx);
  } catch (err) {
    failed(describe(err));
  }
}

/** Goes on where an earlier attempt to join was cut off after the service had
 * already enrolled this browser. */
async function finishInterrupted(session: Session, ctx: HostedContext): Promise<boolean> {
  if (!(await resumeJoining(session))) return false;
  await endSession(session);
  await ctx.joined();
  renderKit(await replaceKit(), ctx);
  return true;
}

/** An account without keys can only be set up, and one with keys never again. */
function startWith(action: JoinAction, vault: VaultStatus): JoinAction {
  if (vault === "empty") return "setup";
  return action === "setup" ? "pair" : action;
}

function renderJoin(action: JoinAction, session: Session, ctx: HostedContext, name = ctx.defaultName): void {
  app.innerHTML = `
    <h2 class="view-title">${th(`hosted_${action}Title`)}</h2>
    <p class="view-subtitle">${th(`hosted_${action}Body`)}</p>
    <form id="join-form" class="stack">
      ${action === "recover" ? kitFieldHtml() : ""}
      ${fieldHtml(
        th("setup_deviceName"),
        `<input type="text" id="deviceName" autocomplete="off" data-xn-input maxlength="${MAX_DEVICE_NAME}" value="${escapeAttr(name)}" required />`,
      )}
      <button type="submit" data-xn-button="primary">${th(`hosted_${action}Submit`)}</button>
      ${action === "setup" ? "" : `<button type="button" id="join-other" data-xn-button="ghost">${th(action === "pair" ? "hosted_useKit" : "hosted_useDevice")}</button>`}
    </form>
    ${STATUS_LINE_HTML}
  `;
  const status = byId("status");
  const typedName = () => byId<HTMLInputElement>("deviceName").value.trim() || ctx.defaultName;
  if (action === "recover") bindKitField(status);
  document
    .getElementById("join-other")
    ?.addEventListener("click", () => renderJoin(action === "pair" ? "recover" : "pair", session, ctx, typedName()));

  byId("join-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void guard(status, t("setup_connecting"), async () => {
      if (await finishInterrupted(session, ctx)) return;
      const deviceName = typedName();
      if (action === "pair") {
        await savePairing({ ...(await requestPairing(session)), name: deviceName });
        await endSession(session);
        await ctx.rerender();
        return;
      }
      const kit =
        action === "setup"
          ? await setUpVault(session, deviceName)
          : await recoverVault(session, typedKit(), deviceName);
      await endSession(session);
      await ctx.joined();
      renderKit(kit, ctx);
    });
  });
}

/** The page and a second window of it may both wait on one request, whose
 * answer is handed out once: only one at a time looks or changes it. */
const pairingLock = <T>(work: (p: WaitingPairing | undefined) => Promise<T>): Promise<T> =>
  navigator.locks.request("xenon-pairing", async () => work(await loadPairing()));

let collectTimer: ReturnType<typeof setTimeout> | undefined;

export function stopCollecting(): void {
  clearTimeout(collectTimer);
  collectTimer = undefined;
}

async function abandonPairing(ctx: HostedContext, message?: string): Promise<void> {
  stopCollecting();
  await pairingLock(async (p) => {
    // Enrolled, but with a key the user didn't confirm: takes the device out again.
    if (p?.received) await discardPairing(p);
    await clearPairing();
  });
  await ctx.rerender();
  const status = document.getElementById("status");
  if (message && status) showError(status, message);
}

/** Asks for the answer. An approval is stored before anything else happens. */
const collect = (requestId: string) =>
  pairingLock(async (p) => {
    if (p?.requestId !== requestId || p.received) return p;
    const answer = await collectPairing(p);
    if (typeof answer === "string") return answer;
    const received = { ...p, received: answer };
    await savePairing(received);
    return received;
  });

/** Waits for another device's answer, checking while the page is open. */
export async function renderPairingWait(p: WaitingPairing, ctx: HostedContext): Promise<void> {
  if (p.received) {
    await renderKeyCheck(await keyCheckPhrase(p.received.root), {
      onMatch: async () => {
        await pairingLock(async (current) => {
          // Another window may have turned it down.
          if (current?.requestId !== p.requestId) return;
          await finishPairing(current, current.name);
          await clearPairing();
        });
        if (!(await getDevice())) return ctx.rerender();
        await ctx.joined();
        await ctx.rerender();
      },
      onMismatch: () => abandonPairing(ctx, t("devicewait_keyMismatch")),
    });
    return;
  }

  app.innerHTML = `
    <h2 class="view-title">${th("devicewait_title")}</h2>
    <p class="view-subtitle">${th("hosted_pairWaitBody")}</p>
    <div id="fingerprint" data-xn-code-block></div>
    ${STATUS_LINE_HTML}
    <button type="button" id="cancel-pairing" data-xn-button="ghost">${th("common_cancel")}</button>
  `;
  const fingerprint = byId("fingerprint");
  fingerprint.textContent = await authRequestFingerprint(p.publicKey);
  fingerprint.before(qrSvg(`xenon-pair:1:${p.requestId}:${p.deviceId}:${p.publicKey}`, t("hosted_qrLabel")));
  const status = byId("status");
  setStatus(status, t("devicewait_waiting"));
  byId("cancel-pairing").addEventListener("click", () => void abandonPairing(ctx));

  let wait = COLLECT_MS;
  const tick = async () => {
    try {
      const answer = await collect(p.requestId);
      if (!status.isConnected) return;
      if (typeof answer !== "string") return await ctx.rerender();
      if (answer === "denied") return await abandonPairing(ctx, t("devicewait_denied"));
      if (answer === "expired") return await abandonPairing(ctx, t("devicewait_expired"));
      setStatus(status, answer === "quota" ? t("devicewait_deviceLimit") : t("devicewait_waiting"));
    } catch (err) {
      showError(status, t("devicewait_stillWaiting", { message: errorMessage(err) }));
    }
    wait = Math.min(wait * 1.2, MAX_COLLECT_MS);
    collectTimer = setTimeout(() => void tick(), wait);
  };
  stopCollecting();
  collectTimer = setTimeout(() => void tick(), wait);
}

// --- Recovery kit ----------------------------------------------------------------

function kitFieldHtml(): string {
  return `
    ${fieldHtml(th("hosted_kitField"), `<textarea id="kit-text" data-xn-textarea rows="6" spellcheck="false" autocomplete="off" required></textarea>`)}
    ${fieldHtml(th("hosted_kitFile"), `<input type="file" id="kit-file" accept=".txt,text/plain" />`)}
  `;
}

const typedKit = () => byId<HTMLTextAreaElement>("kit-text").value;

function bindKitField(status: HTMLElement): void {
  byId<HTMLInputElement>("kit-file").addEventListener("change", async (event) => {
    const file = (event.currentTarget as HTMLInputElement).files?.[0];
    if (!file) return;
    // A kit is a few lines. Anything larger is some other file.
    if (file.size > 10_000) return showError(status, t("statusErr_kit_unreadable"));
    byId<HTMLTextAreaElement>("kit-text").value = await file.text();
    setStatus(status, "");
  });
}

function download(name: string, content: string, type: string): void {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([content], { type }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

/** Shows a new kit once. It exists nowhere else, so it is checked next. */
function renderKit(kit: RecoveryKit, ctx: HostedContext): void {
  const text = formatKit(kit);
  app.innerHTML = `
    <div class="account-row">
      <h2 class="view-title">${th("hosted_kitTitle")}</h2>
    </div>
    <p class="view-subtitle">${th("hosted_kitBody")}</p>
    <pre id="kit" class="kit" data-xn-code-block></pre>
    <button type="button" id="kit-saved" data-xn-button="primary">${th("hosted_kitSaved")}</button>
  `;
  byId("kit").textContent = text;
  const save = iconButton("download", t("hosted_kitDownload"), { tone: "primary", below: true });
  save.id = "kit-download";
  save.addEventListener("click", () => download("xenon-account-recovery-kit.txt", text, "text/plain"));
  app.querySelector(".account-row")!.append(save);
  byId("kit-saved").addEventListener("click", () => renderKitCheck(ctx));
}

/** Reads the saved copy back: only then does the kit count as saved. */
function renderKitCheck(ctx: HostedContext): void {
  app.innerHTML = `
    <h2 class="view-title">${th("hosted_checkTitle")}</h2>
    <p class="view-subtitle">${th("hosted_checkBody")}</p>
    <form id="kit-form" class="stack">
      ${kitFieldHtml()}
      <button type="submit" data-xn-button="primary">${th("hosted_checkSubmit")}</button>
      <button type="button" id="kit-later" data-xn-button="ghost">${th("hosted_checkLater")}</button>
    </form>
    ${STATUS_LINE_HTML}
  `;
  const status = byId("status");
  bindKitField(status);
  byId("kit-later").addEventListener("click", () => void ctx.rerender());
  byId("kit-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void guard(status, t("hosted_checking"), async () => {
      await verifyKit(typedKit());
      await ctx.rerender();
    });
  });
}

interface AccountProfile {
  name: string | null;
  /** A JPEG. Convex sends bytes as base64 text. */
  image: string | null;
}
const PROFILE_MS = 60_000;
let profile: { deviceId: string; at: number; data: Promise<AccountProfile | undefined> } | undefined;

/** The name and picture chosen for the account in the portal. They only help
 * to recognize it, so a failure stays quiet. */
export async function accountProfile({ deviceId }: DeviceRecord): Promise<AccountProfile | undefined> {
  if (profile?.deviceId !== deviceId || Date.now() - profile.at > PROFILE_MS) {
    const data = callAsDevice<AccountProfile>("query", "profile:forDevice").catch(() => undefined);
    profile = { deviceId, at: Date.now(), data };
  }
  return profile.data;
}

export async function accountPicture(device: DeviceRecord): Promise<HTMLElement> {
  const { name, image } = (await accountProfile(device)) ?? {};
  const label = name ?? t("hosted_title");
  if (!image) {
    const node = document.createElement("span");
    node.className = "account-picture";
    node.role = "img";
    node.ariaLabel = label;
    node.innerHTML = ICONS.account;
    return node;
  }
  const node = document.createElement("img");
  node.className = "account-picture";
  node.src = `data:image/jpeg;base64,${image}`;
  node.alt = label;
  return node;
}

// --- Connected -------------------------------------------------------------------

/** What the status view says about a hosted device, most urgent first. */
export async function hostedNotices(device: DeviceRecord): Promise<HTMLElement[]> {
  if (device.accessLost) return [statusLine(t("hosted_accessLost"), "error")];
  const state = await vaultState().catch(() => undefined);
  const { bookmarks, tabs } = hostedChoices(device);
  const notices = bookmarks || tabs ? [] : [statusLine(t("hosted_noCollections"))];
  if (state?.rotate) notices.unshift(statusLine(t("hosted_rotateNeeded"), "error"));
  else if (state && !state.kit?.confirmed) notices.unshift(statusLine(t("hosted_kitNeeded"), "error"));
  return notices;
}

function row(title: string, meta: string | undefined, actions: HTMLElement[]): HTMLLIElement {
  const node = document.createElement("li");
  node.dataset.xnRow = "";
  const main = document.createElement("div");
  main.dataset.xnRowMain = "";
  const heading = document.createElement("div");
  heading.dataset.xnRowTitle = "";
  heading.textContent = title;
  main.append(heading);
  if (meta) {
    const line = document.createElement("div");
    line.className = "item-meta";
    line.textContent = meta;
    main.append(line);
  }
  const group = document.createElement("div");
  group.dataset.xnRowActions = "";
  group.append(...actions);
  node.append(main, group);
  return node;
}

function list(...rows: HTMLElement[]): HTMLElement {
  const node = document.createElement("ul");
  node.dataset.xnList = "";
  node.append(...rows);
  return node;
}

/** Devices, recovery kit, export and the ways out of the account. */
export async function renderHostedSettings(device: DeviceRecord, ctx: HostedContext): Promise<void> {
  app.innerHTML = `
    <div class="account-row"><h2 class="view-title">${th("hosted_title")}</h2></div>
    ${STATUS_LINE_HTML}
    ${collectionsHtml()}
    <div id="account" class="stack"></div>
    ${sendTabSettingsHtml()}
    <fieldset>
      <legend>${th("language_legend")}</legend>
      ${await languageFieldHtml()}
    </fieldset>
    ${aboutHtml()}
  `;
  bindAbout();
  bindLanguageField(ctx.rerender);
  const status = byId("status");
  bindCollections(device, status);
  void bindSendTabNotifications(status);

  let state: VaultState | undefined;
  let devices: HostedDevice[] = [];
  const disconnect = iconButton("disconnect", t("common_disconnect"), { tone: "danger", below: true });
  disconnect.id = "disconnect";
  app.querySelector(".account-row")!.append(disconnect);
  disconnect.addEventListener("click", async () => {
    // Unknown while offline, so the warning then covers the worst case.
    const wayBack = devices.length > 1 || state?.kit?.confirmed;
    if (!(await showConfirmDialog(t(wayBack ? "hosted_disconnectConfirm" : "hosted_disconnectLast")))) return;
    await guard(status, t("settings_disconnecting"), ctx.disconnect);
  });

  const account = byId("account");
  setStatus(status, t("common_loading"));
  try {
    if (device.accessLost) await retryAccess();
    state = await vaultState();
    devices = await listHostedDevices(state);
  } catch (err) {
    const lost = (await getDevice())?.accessLost;
    showError(status, lost ? t("hosted_accessLost") : t("settings_loadFailed", { message: errorMessage(err) }));
    return;
  }
  setStatus(status, "");
  account.replaceChildren(
    ...(state.rotate ? [rotateSection(status, ctx)] : []),
    deviceSection(devices, status, ctx),
    kitSection(state, device, status, ctx),
    dataSection(status),
  );
}

const collectionsHtml = (): string => `
    <fieldset id="collections">
      <legend>${th("settings_sync")}</legend>
      ${switchHtml("syncBookmarks", th("settings_bookmarks"))}
      ${switchHtml("syncTabs", th("settings_tabs"))}
      ${tabGroupsSwitchHtml()}
      ${switchHtml("restorePointsAutomatic", th("settings_autoRestorePoints"))}
      <div class="item-meta">${th("hosted_syncHelp")}</div>
    </fieldset>`;

/** The worker's answer, or its refusal as the error the views know. */
async function ask<T>(message: Record<string, unknown>): Promise<T> {
  const reply = await chrome.runtime.sendMessage(message);
  if (reply?.ok) return reply as T;
  throw new ApiError(reply?.error?.message ?? t("rp_err_noAnswer"), 0, reply?.error?.code);
}

/** The switches of what this browser takes part in. Each applies at once,
 * after the user saw what it would do; until then nothing changes. */
function bindCollections(device: DeviceRecord, status: HTMLElement): void {
  let choices = hostedChoices(device);
  const inputs = {
    bookmarks: byId("syncBookmarks") as HTMLInputElement,
    tabs: byId("syncTabs") as HTMLInputElement,
    tabGroups: byId("syncTabGroups") as HTMLInputElement,
    automaticPoints: byId("restorePointsAutomatic") as HTMLInputElement,
  };
  const show = () => {
    for (const name of Object.keys(inputs) as Array<keyof HostedChoices>) {
      inputs[name].checked = choices[name];
      inputs[name].disabled = Boolean(device.accessLost);
    }
    inputs.tabGroups.disabled ||= !choices.tabs || !platform.keepsTabGroups();
    inputs.automaticPoints.disabled ||= !choices.bookmarks;
  };
  show();

  const confirmed = async (name: keyof HostedChoices): Promise<boolean> => {
    if (name !== "bookmarks" && name !== "tabs") return true;
    setStatus(status, t("hosted_previewing"));
    const { bookmarks, tabs } = await ask<{ bookmarks: MergePreview; tabs: number }>({ type: "PREVIEW_COLLECTIONS" });
    setStatus(status, "");
    return name === "bookmarks"
      ? showConfirmDialog(t("hosted_mergeConfirm", { ...bookmarks }), t("hosted_mergeSubmit"), "primary")
      : showConfirmDialog(t("hosted_tabsConfirm", { count: tabs }), t("hosted_tabsSubmit"), "primary");
  };

  for (const [name, input] of Object.entries(inputs) as Array<[keyof HostedChoices, HTMLInputElement]>) {
    input.addEventListener("change", async () => {
      const on = input.checked;
      // Before any await: the request needs the click's user gesture.
      const granted = on && name === "tabGroups" ? chrome.permissions.request(TAB_GROUPS_PERMISSION) : true;
      for (const other of Object.values(inputs)) other.disabled = true;
      try {
        if (!(await granted)) throw new Error(t("settings_tabGroupsDenied"));
        if (on && !(await confirmed(name))) return;
        setStatus(status, t("settings_saving"));
        const next = { ...choices, [name]: on };
        if (name === "automaticPoints") await updateSettings({ restorePointsAutomatic: on });
        else await ask({ type: "SET_COLLECTIONS", choices: next });
        choices = { ...next, tabGroups: next.tabs && next.tabGroups };
        setStatus(status, "");
      } catch (err) {
        showError(status, errorMessage(err));
      } finally {
        show();
      }
    });
  }
}

function rotateSection(status: HTMLElement, ctx: HostedContext): HTMLElement {
  const { section } = createSection(t("hosted_rotateTitle"));
  const why = document.createElement("p");
  why.className = "item-meta";
  why.textContent = t("hosted_rotateBody");
  const rotate = button(t("hosted_rotateSubmit"), "primary");
  rotate.id = "rotate-keys";
  rotate.addEventListener(
    "click",
    () => void guard(status, t("hosted_rotating"), async () => renderKit(await rotateKeys(), ctx)),
  );
  section.append(why, rotate);
  return section;
}

function deviceSection(devices: HostedDevice[], status: HTMLElement, ctx: HostedContext): HTMLElement {
  const { section } = createSection(t("hosted_devices"));
  section.append(
    list(
      ...devices.map(({ deviceId, name, self }) => {
        const shown = name ?? t("auth_unnamed");
        const rename = iconButton("rename", t("hosted_rename", { name: shown }));
        rename.addEventListener("click", async () => {
          const typed = await showTextDialog(t("setup_deviceName"), name ?? "", t("settings_save"), MAX_DEVICE_NAME);
          if (!typed) return;
          await guard(status, t("settings_saving"), async () => {
            await renameDevice(deviceId, typed);
            await ctx.rerender();
          });
        });
        const remove = iconButton("remove", t("hosted_remove", { name: shown }), { tone: "danger" });
        remove.addEventListener("click", async () => {
          if (!(await showConfirmDialog(t("hosted_removeConfirm", { name: shown }), t("hosted_removeSubmit")))) return;
          await guard(status, t("hosted_rotating"), async () => renderKit(await removeDevice(deviceId), ctx));
        });
        if (!self && !name) return row(shown, t("hosted_unverified"), [remove]);
        return row(shown, self ? t("hosted_thisBrowser") : undefined, self ? [rename] : [rename, remove]);
      }),
    ),
  );
  return section;
}

function kitSection(state: VaultState, device: DeviceRecord, status: HTMLElement, ctx: HostedContext): HTMLElement {
  const { section } = createSection(t("hosted_kit"));
  const replace = iconButton("sync", t("hosted_kitReplace"));
  replace.id = "replace-kit";
  replace.addEventListener("click", async () => {
    if (state.kit && !(await showConfirmDialog(t("hosted_kitReplaceConfirm"), t("hosted_kitReplaceSubmit")))) return;
    await guard(status, t("settings_saving"), async () => renderKit(await replaceKit(), ctx));
  });
  const check = iconButton("check", t("hosted_checkTitle"));
  check.id = "check-kit";
  check.addEventListener("click", () => renderKitCheck(ctx));
  // Only the device that made a kit can check its copy.
  const made = JSON.parse(device.hostedKeys ?? "{}").kit?.kitId === state.kit?.kitId;
  const unchecked = state.kit && !state.kit.confirmed;
  section.append(
    list(
      row(
        t(state.kit?.confirmed ? "hosted_kitConfirmed" : unchecked ? "hosted_kitUnchecked" : "hosted_kitNone"),
        t("hosted_kitMeta"),
        unchecked && made ? [check, replace] : [replace],
      ),
    ),
  );
  return section;
}

function dataSection(status: HTMLElement): HTMLElement {
  const { section } = createSection(t("hosted_data"));
  const save = iconButton("download", t("hosted_export"));
  save.id = "export-account";
  save.addEventListener(
    "click",
    () =>
      void guard(status, t("hosted_exporting"), async () => {
        download("xenon-account.json", JSON.stringify(await exportAccount(), null, 2), "application/json");
        setStatus(status, "");
      }),
  );
  const portal = iconButton("open", t("hosted_openPortal"));
  portal.id = "delete-account";
  portal.addEventListener("click", openPortal);
  section.append(
    list(
      row(t("hosted_export"), t("hosted_exportMeta"), [save]),
      row(t("hosted_delete"), t("hosted_deleteMeta"), [portal]),
    ),
  );
  return section;
}
