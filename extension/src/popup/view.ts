// What every view of the popup's page is built from.
import { serverSupportsSendTab } from "../api/client";
import { ApiError, NetworkError } from "../api/http";
import { hasMessage, isSupportedLanguage, LANGUAGE_STORAGE_KEY, LANGUAGES, setUiLanguage, t } from "../i18n";
import { button, setStatus, STATUS_LINE_HTML } from "./controls";
import { platform } from "@platform";

export const app = document.getElementById("app")!;

// Firefox leaves a control that gets the keyboard focus cut off at the edge.
document.addEventListener("focusin", ({ target }) => {
  if (target instanceof Element && target.matches(":focus-visible")) target.scrollIntoView({ block: "nearest" });
});

/** The text for a failure: the translated message for a known server code or a
 * network failure (the same `statusErr_*` strings the sync status uses),
 * otherwise the error's own message. */
export function errorMessage(err: unknown): string {
  const code =
    err instanceof ApiError
      ? err.status === 429
        ? "rate_limited"
        : err.code
      : err instanceof NetworkError
        ? "network"
        : undefined;
  if (code && hasMessage(`statusErr_${code}`)) return t(`statusErr_${code}`);
  return err instanceof Error ? err.message : String(err);
}

/** `t`, escaped for use inside an innerHTML template. */
export function th(key: string, params?: Record<string, string | number>): string {
  return escapeAttr(t(key, params));
}

/** Like `th`, for a message with a {link} placeholder that becomes `linkHtml`
 * (already escaped markup). */
export function thWithLink(key: string, linkHtml: string): string {
  return th(key, { link: "{link}" }).replace("{link}", linkHtml);
}

export function showError(status: HTMLElement, message: string): void {
  setStatus(status, message, "error");
}

export function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A labelled form control. Both arguments are already escaped markup. */
export function fieldHtml(label: string, control: string): string {
  return `<label data-xn-field><span data-xn-label>${label}</span>${control}</label>`;
}

// Optional in the manifest: asked for only when tab group sync is turned on.
export const TAB_GROUPS_PERMISSION: chrome.permissions.Permissions = { permissions: ["tabGroups"] };
// Optional: lets the extension show a toast when a tab is sent or arrives.
const NOTIFICATIONS_PERMISSION: chrome.permissions.Permissions = { permissions: ["notifications"] };

/** A labelled on/off setting. `rowAttributes` go on the row. */
export function switchHtml(id: string, label: string, rowAttributes = ""): string {
  return `<label class="switch" data-xn-switch-row ${rowAttributes}><span>${label}</span><input type="checkbox" role="switch" id="${id}" data-xn-switch /></label>`;
}

/** The Tab Groups setting, which says so where groups cannot sync. */
export const tabGroupsSwitchHtml = (): string =>
  switchHtml("syncTabGroups", th("settings_tabGroups")) +
  (platform.keepsTabGroups() ? "" : `<div class="item-meta">${th("settings_tabGroupsUnsupported")}</div>`);

export const sendTabSettingsHtml = (): string => `
    <fieldset id="send-tab-settings" hidden>
      <legend>${th("settings_sendTabLegend")}</legend>
      ${switchHtml("sendTabNotifications", th("settings_sendTabNotifications"))}
      <div class="item-meta">${th("settings_sendTabHelp")}</div>
    </fieldset>`;

/** Not a server setting: the permission is per browser and applies at once,
 * so the toggle asks the browser itself rather than waiting for Save. */
export async function bindSendTabNotifications(status: HTMLElement): Promise<void> {
  const fieldset = document.getElementById("send-tab-settings");
  const toggle = document.getElementById("sendTabNotifications") as HTMLInputElement | null;
  if (!fieldset || !toggle) return;
  if (!(await serverSupportsSendTab().catch(() => false)) || !chrome.notifications) return;
  toggle.checked = await chrome.permissions.contains(NOTIFICATIONS_PERMISSION);
  fieldset.hidden = false;
  toggle.addEventListener("change", async () => {
    try {
      if (toggle.checked) {
        // Must be the first await: the request needs the click's user gesture.
        if (!(await chrome.permissions.request(NOTIFICATIONS_PERMISSION))) {
          toggle.checked = false;
          showError(status, t("settings_sendTabDenied"));
        }
      } else {
        await chrome.permissions.remove(NOTIFICATIONS_PERMISSION);
      }
    } catch (err) {
      toggle.checked = await chrome.permissions.contains(NOTIFICATIONS_PERMISSION).catch(() => false);
      showError(status, errorMessage(err));
    }
  });
}

// window.confirm() ignores the popup's fixed width and can clip its buttons
// out of reach, so the dialog is rendered inside the popup instead. As a modal
// <dialog>, it keeps the focus inside, closes on Escape and gives the focus back.
function showDialog(message: string, confirm: HTMLButtonElement, field?: HTMLInputElement): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.dataset.xnDialog = "";
    dialog.setAttribute("role", field ? "dialog" : "alertdialog");
    dialog.setAttribute("aria-labelledby", "modal-message");
    const form = document.createElement("form");
    form.method = "dialog";
    form.className = "stack";
    const text = document.createElement(field ? "span" : "p");
    text.id = "modal-message";
    text.textContent = message;
    let body: HTMLElement = text;
    if (field) {
      text.dataset.xnLabel = "";
      const label = document.createElement("label");
      label.dataset.xnField = "";
      label.append(text, field);
      body = document.createElement("div");
      body.append(label);
    }
    body.dataset.xnDialogBody = "";
    const actions = document.createElement("div");
    actions.dataset.xnDialogActions = "";
    const cancel = button(t("common_cancel"), "ghost");
    cancel.id = "modal-cancel";
    cancel.addEventListener("click", () => dialog.close());
    confirm.id = "modal-confirm";
    confirm.type = "submit";
    confirm.value = "confirm";
    actions.append(cancel, confirm);
    form.append(body, actions);
    dialog.append(form);
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(dialog.returnValue === "confirm");
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

export function showConfirmDialog(
  message: string,
  confirmLabel = t("common_disconnect"),
  tone: "danger" | "primary" = "danger",
): Promise<boolean> {
  return showDialog(message, button(confirmLabel, tone));
}

/** Asks for one line of text. Undefined if the user cancelled. */
export async function showTextDialog(
  label: string,
  value: string,
  confirmLabel: string,
  maxLength: number,
): Promise<string | undefined> {
  const field = document.createElement("input");
  field.dataset.xnInput = "";
  field.autocomplete = "off";
  field.required = true;
  field.maxLength = maxLength;
  field.pattern = ".*\\S.*";
  field.value = value;
  return (await showDialog(label, button(confirmLabel, "primary"), field)) ? field.value.trim() : undefined;
}

/** The language picker: "browser default" or one of the languages, each
 * named in itself. */
export async function languageFieldHtml(): Promise<string> {
  const stored = (await chrome.storage.local.get(LANGUAGE_STORAGE_KEY))[LANGUAGE_STORAGE_KEY];
  const selected = isSupportedLanguage(stored) ? stored : "";
  const options = [
    `<option value=""${selected === "" ? " selected" : ""}>${th("language_auto")}</option>`,
    ...LANGUAGES.map(
      (l) => `<option value="${l.code}"${selected === l.code ? " selected" : ""}>${escapeAttr(l.name)}</option>`,
    ),
  ];
  return fieldHtml(th("language_label"), `<select id="uiLanguage" data-xn-select>${options.join("")}</select>`);
}

/** `beforeChange` runs first, to save what the user typed: `rerender` draws
 * the view again in the new language. */
export function bindLanguageField(rerender: () => Promise<void>, beforeChange?: () => Promise<void>): void {
  document.getElementById("uiLanguage")?.addEventListener("change", async (e) => {
    const value = (e.currentTarget as HTMLSelectElement).value;
    await beforeChange?.();
    await setUiLanguage(isSupportedLanguage(value) ? value : null);
    await rerender();
  });
}

/** A titled part of a view. */
export function createSection(title = ""): { section: HTMLElement; label: HTMLElement } {
  const section = document.createElement("section");
  section.className = "stack";
  const label = document.createElement("h2");
  label.className = "section-label";
  label.textContent = title;
  section.append(label);
  return { section, label };
}

/** Shows the key-check phrase of a received approval and waits for the user
 * to confirm it matches the one on the approving browser. */
export async function renderKeyCheck(
  phrase: string,
  handlers: { onMatch: () => Promise<void>; onMismatch: () => Promise<void> },
): Promise<void> {
  app.innerHTML = `
    <h2 class="view-title">${th("keycheck_title")}</h2>
    <p class="view-subtitle">${th("keycheck_body")}</p>
    <div id="key-check" data-xn-code-block></div>
    ${STATUS_LINE_HTML}
    <button type="button" id="key-check-match" data-xn-button="primary">${th("keycheck_matches")}</button>
    <button type="button" id="key-check-mismatch" data-xn-button="secondary">${th("keycheck_mismatch")}</button>
  `;
  document.getElementById("key-check")!.textContent = phrase;
  const status = document.getElementById("status")!;
  const match = document.getElementById("key-check-match") as HTMLButtonElement;
  const mismatch = document.getElementById("key-check-mismatch") as HTMLButtonElement;
  const run = (handler: () => Promise<void>) => async () => {
    match.disabled = true;
    mismatch.disabled = true;
    try {
      await handler();
    } catch (err) {
      showError(status, errorMessage(err));
      match.disabled = false;
      mismatch.disabled = false;
    }
  };
  match.addEventListener("click", () => void run(handlers.onMatch)());
  mismatch.addEventListener("click", () => void run(handlers.onMismatch)());
}

const SOURCE_REPOSITORY_URL = "https://github.com/xenonbrowser/sync";

function aboutLinkHtml(url: string, label: string): string {
  return `<a href="${escapeAttr(url)}" target="_blank" rel="noreferrer" data-xn-link>${label}</a>`;
}

export function aboutHtml(): string {
  return `
    <fieldset id="about" class="stack">
      <legend>${th("about_title")}</legend>
      <p class="item-meta">${th("about_copyright")}</p>
      <p class="item-meta">${th("about_license")}</p>
      <div class="link-row">
        ${aboutLinkHtml(chrome.runtime.getURL("LICENSE"), th("about_licenseLink"))}
        ${aboutLinkHtml(chrome.runtime.getURL("NOTICE.md"), th("about_noticesLink"))}
        ${aboutLinkHtml(SOURCE_REPOSITORY_URL, th("about_sourceLink"))}
      </div>
    </fieldset>
  `;
}

export function bindAbout(): void {
  // Chromium downloads a file without an extension instead of showing it, so
  // the packaged LICENSE opens as the plain text it is.
  app.querySelector('a[href$="/LICENSE"]')!.addEventListener("click", async (e) => {
    e.preventDefault();
    const license = await (await fetch(chrome.runtime.getURL("LICENSE"))).arrayBuffer();
    window.open(URL.createObjectURL(new Blob([license], { type: "text/plain;charset=utf-8" })));
  });
}
