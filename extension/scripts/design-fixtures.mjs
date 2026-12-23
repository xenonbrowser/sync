// Synthetic page states for scripts/design-check.mjs: the `chrome` API the
// extension pages use, and the account service behind it. All data is made up.

export const ACCOUNT_SERVICE = "https://sync.example.test";
const API = `${ACCOUNT_SERVICE}/api/xenon/v1`;
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const bytes = (length, first) => Buffer.alloc(length, first).toString("base64");

/** Messages the popup may send just by being opened: they read, never sync. */
export const READ_MESSAGES = [
  "GET_STATUS",
  "LIST_SEND_TARGETS",
  "LIST_RESTORE_POINTS",
  "GET_RESTORE_PROGRESS",
  "GET_RESTORE_POINT_TREE",
  "PREVIEW_RESTORE",
];

const device = {
  id: "self",
  serverUrl: ACCOUNT_SERVICE,
  deviceId: "device-1",
  userId: "",
  email: "alex.synthetic@example.test",
  accessToken: "synthetic",
  accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
  refreshToken: "synthetic",
  accountKey: bytes(32, 7),
  accountKeyVersion: 1,
  initialImportCompletedAt: "2026-01-01T00:00:00.000Z",
};

const settings = {
  syncBookmarks: true,
  syncHistory: true,
  syncTabs: true,
  syncTabGroups: false,
  syncExtensions: false,
  tabRestorePolicy: "ask",
  historyRetention: "90d",
  requireEncryption: true,
  restorePointsAutomatic: true,
};

const point = (id, kind, extra = {}) => ({
  id,
  kind,
  bookmarkCount: 1428,
  encryptionVersion: 1,
  codec: null,
  sizeBytes: 3_250_585,
  pinned: false,
  createdAt: "2026-01-15T09:00:00.000Z",
  lastRestoredAt: null,
  deviceId: "device-1",
  deviceName: "MacBook Pro in the office",
  ...extra,
});

const replies = {
  GET_STATUS: {
    status: "idle",
    lastSyncAt: ago(3),
    pendingCount: 2,
    rulesets: { names: [null, "Work"], unreadable: 0 },
  },
  LIST_SEND_TARGETS: {
    ok: true,
    devices: [
      { id: "device-2", name: "iPhone Duo", online: true },
      { id: "device-3", name: "Linux workstation with a long name in the living room", online: false },
    ],
  },
  GET_RESTORE_PROGRESS: { ok: true, progress: { phase: "idle", applied: 0, total: 0 } },
  LIST_RESTORE_POINTS: {
    ok: true,
    available: true,
    automatic: false,
    pending: [{ id: "point-0", kind: "manual", bookmarkCount: 1431, createdAt: "2026-01-16T18:30:00.000Z" }],
    points: [
      point("point-1", "scheduled", { pinned: true, lastRestoredAt: "2026-01-16T10:00:00.000Z" }),
      point("point-2", "pre_restore", { deviceName: null }),
    ],
  },
  GET_RESTORE_POINT_TREE: {
    ok: true,
    bookmarkCount: 1428,
    folders: [
      { id: "folder-1", title: "Reading", parent: "1" },
      { id: "folder-2", title: "Articles saved for a long train journey", parent: "folder-1" },
      { id: "folder-3", title: "Recipes", parent: "1" },
    ],
  },
  PREVIEW_RESTORE: {
    ok: true,
    counts: { restored: 12, updated: 1, moved: 0, deleted: 0, skipped: 1 },
    sample: { restored: ["Xenon Browser", "Release notes"], updated: ["Weather"], moved: [], deleted: [] },
  },
};

const request = (id, kind, extra = {}) => ({
  id,
  kind,
  publicKey: bytes(65, 4),
  deviceName: null,
  requestIp: "198.51.100.14",
  userAgent: "Synthetic",
  createdAt: ago(1),
  expiresAt: "2099-01-01T00:00:00.000Z",
  ...extra,
});

const LONG_ERROR =
  "The upstream storage at eu-central-1.objects.example.test/buckets/0123456789abcdef0123456789abcdef answered 503 while reading the account, so nothing was changed. Try again later.";

const settingsView = async (page) => page.locator("#open-settings").click();

export const PAGES = {
  device,
  states: [
    { name: "connect", ready: "#setup-form" },
    {
      name: "connect-error",
      ready: "#status[data-xn-tone=error]",
      // The form works against any service the user names.
      service: "POST /auth/prelogin",
      prepare: async (page) => {
        await page.locator("#serverUrl").fill(ACCOUNT_SERVICE);
        await page.locator("#email").fill(device.email);
        await page.locator("#password").fill("synthetic-passphrase");
        await page.locator("#password").press("Enter");
        await page.locator("#status[data-xn-tone=error]").scrollIntoViewIfNeeded();
      },
    },
    {
      name: "approval-wait",
      ready: "#cancel-device-login",
      session: {
        pendingDeviceLogin: {
          serverUrl: ACCOUNT_SERVICE,
          email: device.email,
          deviceName: "Mac",
          requestId: "request-1",
          secret: "synthetic",
          expiresAt: "2099-01-01T00:00:00.000Z",
          publicKey: bytes(65, 4),
          privateKeyJwk: {},
        },
      },
    },
    { name: "status", device, ready: "#open-restore-points" },
    {
      name: "status-requests",
      device,
      ready: ".password-reset",
      local: { olderHistoryOffer: true },
      messages: { GET_STATUS: { status: "error", errorDetail: LONG_ERROR, pendingCount: 0 } },
      authRequests: [
        request("request-1", "device", { deviceName: "Firefox on the kitchen laptop" }),
        request("request-2", "reset", { approvals: 1 }),
      ],
    },
    {
      name: "status-tabs",
      device,
      ready: ".restore-item",
      // The list is the extension's own database, which the first visit creates.
      prepare: async (page) => {
        await page.locator("#open-restore-points").waitFor();
        await page.evaluate(seedRemoteTabs);
        await page.reload();
        await page.locator(".restore-item").last().scrollIntoViewIfNeeded();
      },
    },
    {
      name: "settings",
      device,
      ready: "#save-settings:enabled",
      prepare: settingsView,
      verify: async (page, problem) => {
        for (const name of ["Bookmarks", "History", "Tabs", "Tab Groups", "Automatic restore points", "Notifications"])
          if ((await page.getByRole("switch", { name, exact: true }).count()) !== 1) problem(`No switch named ${name}`);
      },
    },
    {
      name: "about",
      device,
      ready: "#about",
      prepare: async (page) => {
        await settingsView(page);
        await page.locator("#save-settings:enabled").waitFor();
        await page.locator("#about").scrollIntoViewIfNeeded();
      },
      verify: async (page, problem) => {
        const about = await page.locator("#about").innerText();
        for (const text of [
          "Copyright © 2026 Xenon Sync contributors.",
          "free software licensed under the GNU General Public License v3 and comes with no warranty",
        ])
          if (!about.includes(text)) problem(`About lacks "${text}"`);
        const read = (name) =>
          page
            .getByRole("link", { name, exact: true })
            .evaluate(async (link) => (await fetch(link.href)).text().then((text) => text.trimStart()));
        const license = await read("License");
        if (!/^GNU GENERAL PUBLIC LICENSE\s+Version 3, 29 June 2007/u.test(license))
          problem("License is not the GPLv3");
        const notices = await read("Notices");
        if (!notices.includes("MIT License") || !notices.includes("Unbounded")) problem("Notices lack an attribution");
        const source = await page.getByRole("link", { name: "Source code", exact: true }).getAttribute("href");
        if (source !== "https://github.com/xenonbrowser/sync") problem(`Source code links to ${source}`);
      },
    },
    {
      name: "settings-offline",
      device,
      offline: true,
      ready: "#status[data-xn-tone=error]",
      prepare: async (page) => {
        await settingsView(page);
        await page.locator("#status[data-xn-tone=error]").scrollIntoViewIfNeeded();
      },
    },
    {
      name: "disconnect",
      device,
      ready: "dialog[open]",
      prepare: async (page) => {
        await settingsView(page);
        await page.locator("#save-settings:enabled").waitFor();
        await page.locator("#disconnect").press("Enter");
      },
      verify: async (page, problem) => {
        await page.keyboard.press("Escape");
        await page.locator("dialog").waitFor({ state: "detached" });
        const focused = await page.evaluate(() => document.activeElement?.id);
        if (focused !== "disconnect") problem(`Closing the dialog left the focus on "${focused}"`);
      },
    },
    {
      name: "restore-points",
      device,
      ready: ".restore-points",
      prepare: async (page) => page.locator("#open-restore-points").click(),
    },
    {
      name: "restore",
      device,
      ready: ".status-message strong",
      prepare: async (page) => {
        await page.locator("#open-restore-points").click();
        await page.locator(".restore-points button").first().click();
        await page.locator("input[name=scope]").last().check();
        await page.locator(".folder [aria-expanded]").click();
        await page.locator(".folder .name").nth(1).click();
        await page.locator("[data-xn-button=secondary]").click();
      },
    },
    {
      name: "vault-unlock",
      path: "portal-approve.html?req=1",
      ready: "#approve:enabled",
      size: { width: 420, height: 252 },
    },
    {
      name: "vault-delete",
      path: `portal-approve.html?req=1&kind=folder.delete&items=214&folder=${encodeURIComponent("Articles saved for a long train journey through the mountains")}`,
      ready: "#approve:enabled",
      size: { width: 420, height: 252 },
    },
  ],
};

/** Runs in the page. */
async function seedRemoteTabs() {
  const database = await new Promise((resolve, reject) => {
    const open = indexedDB.open("xenonsync");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const write = database.transaction("remote_objects", "readwrite");
  for (let index = 0; index < 18; index++) {
    write.objectStore("remote_objects").put({
      objectId: `tab-${String(index).padStart(2, "0")}`,
      objectType: "tab",
      originDeviceId: "device-2",
      payload: {
        url: `https://example.test/${index}`,
        title: `Article ${index} with a title that is longer than the row`,
      },
      deleted: 0,
      updatedAt: "2026-01-15T09:00:00.000Z",
    });
  }
  await new Promise((resolve) => (write.oncomplete = resolve));
  database.close();
}

/** Answers the account service for `state` and refuses every request that is neither its nor the package's. */
export async function routeAccountService(context, state, origin, problem) {
  const requests = [];
  const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*, Authorization" };
  const bodies = {
    "GET /version": { restorePoints: true, sendTab: true, rulesets: true },
    "GET /sync/settings": settings,
    "GET /devices/auth-requests": state.authRequests ?? [],
    "POST /auth/requests/request-1/poll": { status: "pending" },
  };
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = request.url();
    if (url.startsWith(`${origin}/`)) return route.continue();
    if (!url.startsWith(API)) {
      problem(`Requested ${url}`);
      return route.abort();
    }
    if (state.offline) return route.abort();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const call = `${request.method()} ${url.slice(API.length)}`;
    requests.push(call);
    if (call === state.service)
      return route.fulfill({ status: 503, headers, json: { error: "unavailable", message: LONG_ERROR } });
    if (!(call in bodies)) {
      problem(`Called ${call}`);
      return route.abort();
    }
    return route.fulfill({ headers, json: bodies[call] });
  });
  return { requests };
}

/** What `installChrome` needs from a state: only data, since it crosses into the page. */
export const chromeOptions = (state, { language, largeText }) => ({
  language,
  largeText,
  local: state.local ?? {},
  session: { ...state.session, ...(state.device ? { deviceCache: state.device } : {}) },
  replies: { ...replies, ...state.messages },
});

/** Runs in the page before its scripts. */
export function installChrome({ language, largeText, local, session, replies: answers }) {
  if (largeText)
    addEventListener("DOMContentLoaded", () => document.documentElement.style.setProperty("font-size", "200%"));
  globalThis.sentMessages = [];
  const area = (values) => ({
    get: async (keys) =>
      Object.fromEntries([keys].flat().flatMap((key) => (key in values ? [[key, values[key]]] : []))),
    set: async (entries) => void Object.assign(values, structuredClone(entries)),
    remove: async (keys) => [keys].flat().forEach((key) => delete values[key]),
    onChanged: { addListener() {} },
  });
  const api = {
    runtime: {
      getURL: (path) => new URL(path, `${location.origin}/`).href,
      getManifest: () => ({ version: "1.0.0" }),
      sendMessage: async (message) => {
        globalThis.sentMessages.push(message.type);
        return structuredClone(answers[message.type]);
      },
    },
    storage: { local: area(local), session: area(session), onChanged: { addListener() {} } },
    permissions: { contains: async () => true, request: async () => true, remove: async () => true },
    notifications: {},
    i18n: { getUILanguage: () => language },
    tabs: {
      query: async () => [{ url: "https://example.test/", title: "Example" }],
      create: async () => ({}),
    },
  };
  for (const name of ["chrome", "browser"])
    Object.defineProperty(globalThis, name, { value: api, configurable: true, writable: true });
}
