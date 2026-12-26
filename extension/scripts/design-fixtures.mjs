// Synthetic page states for scripts/design-check.mjs: the `chrome` API the
// extension pages use, and the account service behind it. All data is made up.

export const ACCOUNT_SERVICE = "https://sync.example.test";
const API = `${ACCOUNT_SERVICE}/api/xenon/v1`;
/** Where the checked packages look for the hosted service (package.json's design:check). */
const ACCOUNTS_API = "https://accounts.example.test/api/xenon/v1/accounts/";
const DEPLOYMENT_API = "https://deployment.example.test/api/";
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const bytes = (length, first) => Buffer.alloc(length, first).toString("base64");

/** Messages the popup may send just by being opened: they read or fetch, and change nothing. */
export const READ_MESSAGES = [
  "FETCH_ACCOUNT_TABS",
  "GET_STATUS",
  "LIST_SEND_TARGETS",
  "LIST_RESTORE_POINTS",
  "GET_RESTORE_PROGRESS",
  "GET_RESTORE_POINT_TREE",
  "PREVIEW_RESTORE",
  "PREVIEW_COLLECTIONS",
  "HANDOFF_SCREEN",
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

/** The same browser connected to a Xenon Account. */
const hostedDevice = {
  ...device,
  profile: "hosted",
  serverUrl: "https://accounts.example.test",
  userId: "A".repeat(43),
  email: "",
  hostedKeys: JSON.stringify({ identity: {}, earlier: [], kit: { kitId: "K".repeat(43), wrap: "" } }),
};

const pairingKey = "BNCIN9wu-XUwKcVuEEepIXHMjX9_xEENO6L57HQgC6Rk3jn5TN4uRBDe6hzQi0VRvNsrv-EFNVbHaQGfjW-uYMU";

/** A device name and `pairingKey` sealed with hostedDevice's key, by extension/src/hosted/crypto.ts. */
const label = (nonce, ciphertext) => ({
  sealed: JSON.stringify({ v: 2, keyVersion: 1, alg: "xchacha20poly1305", nonce, ciphertext }),
  revision: 1,
});
const vaultState = {
  kit: { kitId: "K".repeat(43), confirmed: true },
  rotate: false,
  devices: [
    {
      deviceId: "device-1",
      active: true,
      publicKey: pairingKey,
      // "MacBook Pro in the office"
      label: label(
        "3wNNXwHVHk00B_L0HQ17AVFvn7C9sayf",
        "N9VCuvHxUKKioTumGMfhw8-fesRGLZ20Dqzzygf6NzzzKn8Uons4g__810xWBzWVCH-dpusPBO2Rn5TSq-74X9vVTLLGAAxhZiZfarDI0rmyKgH8EzAwat1YTgz-a_tEtKFpvZ6yjfi4U-aOHYs03Qf1cah18PcseXM1nsszkNgIIUxIeRtdGaBNPorggo_0Llv4IA",
      ),
    },
    {
      deviceId: "device-2",
      active: true,
      publicKey: pairingKey,
      // "Linux workstation with a long name in the living room"
      label: label(
        "6_VuUtnV-pb935ep2NqT82LqVMzc8Kb_",
        "tTUqEi7H8DGSrugjaT9bbLEsn3YtSh1bNp6FNbAsHnq0YgAItJK8xe-nSjuBhZS5L0dzwpqVweGe421yirBf50vGAmCObxFVHjTUKvMK-AqPUP9gbQnQ-S1PtWgNIZvZaEFPwj5LexTmnuKypKG8EkbEBFylDo8zAzsoUZSu2P0VICyJUwKeftJLnDLfMwQr30Wp2AckU3-fi5L7igMoz8FGj71IYAa-3faw1zJDuQo",
      ),
    },
    // One whose name this browser can't read.
    { deviceId: "device-3", active: true },
  ],
};

/** What the hosted service answers, by path or function name. */
const hostedReplies = {
  "version:version": {
    apiVersion: "v1",
    protocolVersion: 1,
    minimumSupportedProtocolVersion: 1,
    protocol: "xenon-sync",
    capabilitiesVersion: 1,
    profile: "hosted",
    transport: "subscription",
    envelopeVersion: 2,
    history: false,
  },
  "handoff/finish": { accountId: hostedDevice.userId, token: "synthetic", expiresAt: 4_070_908_800_000 },
  inventory: { vault: "empty" },
  logout: {},
  "vault/initialize": { deviceId: "device-1", generation: 1 },
  "vault:state": vaultState,
  "vault:describe": "accepted",
  "vault:pending": [],
  "vault:collect": "pending",
  "profile:forDevice": {
    name: "Weekend projects",
    image:
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDACgcHiMeGSgjISMtKygwPGRBPDc3PHtYXUlkkYCZlo+AjIqgtObDoKrarYqMyP/L2u71////m8H////6/+b9//j/2wBDASstLTw1PHZBQXb4pYyl+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAL/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAQT/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCQFpf/2Q==",
  },
};

/** The same browser with bookmarks and tabs turned on. */
const syncingDevice = {
  ...hostedDevice,
  choices: { bookmarks: true, tabs: true, tabGroups: false, automaticPoints: true },
};

/** A hosted device has no rulesets and nothing of its own to upload, and does not know which devices are online. */
const hostedStatus = {
  GET_STATUS: { status: "idle", lastSyncAt: ago(3), pendingCount: 0 },
  LIST_SEND_TARGETS: {
    ok: true,
    devices: [{ id: "device-2", name: "Linux workstation with a long name in the living room" }],
  },
};

const pendingPairing = {
  accountId: hostedDevice.userId,
  requestId: "R".repeat(43),
  deviceId: "0198f1f2-7b9c-4d2d-ae45-2a7b2b4c8d10",
  generation: 1,
  expiresAt: 4_070_908_800_000,
  publicKey: pairingKey,
  privateKeyJwk: {},
  grant: { token: "synthetic", identity: {} },
  name: "Mac",
};
/** The window the account portal opens for `action`. */
const handoff = (action) => `popup.html?handoff=${action}&request=request-1`;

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
  HANDOFF_SCREEN: true,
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
  PREVIEW_COLLECTIONS: { ok: true, bookmarks: { toBrowser: 212, toAccount: 1428, shared: 37 }, tabs: 18 },
  SET_COLLECTIONS: { ok: true, started: true },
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
      { id: "1", title: "Bookmarks bar", parent: "" },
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
const customServer = async (page) => page.locator("#custom-server > summary").click();
/** The list is the extension's own database, which the first visit creates. */
const remoteTabs = async (page) => {
  await page.evaluate(seedRemoteTabs);
  await page.reload();
  await page.locator(".restore-item").last().scrollIntoViewIfNeeded();
};
const bottom = (selector) => async (page) => page.locator(selector).scrollIntoViewIfNeeded();

export const PAGES = {
  device,
  states: [
    {
      name: "connect",
      ready: "#use-hosted",
      verify: async (page, problem) => {
        if (await page.locator("#setup-form").isVisible()) problem("The server form is open before it was asked for");
      },
    },
    { name: "connect-server", ready: "#setup-form", prepare: customServer },
    {
      name: "connect-error",
      ready: "#status[data-xn-tone=error]",
      // The form works against any service the user names.
      service: "GET /version",
      prepare: async (page) => {
        await customServer(page);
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
      prepare: remoteTabs,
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
    // The window the shortcut opens.
    {
      name: "send",
      path: "popup.html?send=1",
      device,
      // Return sends to the first device.
      ready: "button:focus:has(.item-meta)",
    },
    {
      name: "send-waiting",
      path: "popup.html?send=1",
      device,
      messages: { SEND_TAB: { ok: true, delivered: false } },
      sends: ["SEND_TAB"],
      ready: "[role=status]:not(:empty)",
      prepare: async (page) => page.getByRole("button", { name: /^Linux workstation/u }).click(),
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
        await page.locator(".folder [aria-expanded]").nth(1).click();
        await page.locator(".folder .name").nth(2).click();
        await page.locator("[data-xn-button=secondary]").click();
      },
    },
    {
      name: "restore-folder",
      path: `${handoff("restore")}&point=point-1&folder=folder-3`,
      device,
      ready: ".status-message strong",
    },
    { name: "account-wait", session: { hostedOptIn: true }, ready: "#open-portal" },
    { name: "account-setup", path: handoff("setup"), ready: "#join-form" },
    {
      name: "account-pair",
      path: handoff("pair"),
      ready: "#join-other",
      hosted: { inventory: { vault: "ready" } },
    },
    {
      name: "account-recover",
      path: handoff("recover"),
      ready: "#kit-text",
      hosted: { inventory: { vault: "ready" } },
    },
    {
      name: "account-expired",
      path: handoff("setup"),
      ready: "#status[data-xn-tone=error]",
      messages: { HANDOFF_SCREEN: false },
    },
    {
      name: "account-approval",
      ready: ".qr",
      session: { pendingHostedPairing: pendingPairing },
    },
    {
      name: "account-denied",
      ready: "#status[data-xn-tone=error]",
      session: { hostedOptIn: true, pendingHostedPairing: pendingPairing },
      hosted: { "vault:collect": "denied" },
    },
    {
      name: "account-key-check",
      ready: "#key-check-match",
      session: { pendingHostedPairing: { ...pendingPairing, received: { root: device.accountKey, earlier: [] } } },
    },
    {
      name: "account-kit",
      path: handoff("setup"),
      ready: "#kit",
      sends: ["REFRESH_CAPTURE_CONFIG"],
      prepare: async (page) => {
        // The check opens a state twice, and the first time connected it.
        await page.locator("#deviceName, #account").first().waitFor();
        await page.evaluate(forgetDevice);
        await page.goto(new URL(handoff("setup"), page.url()).href);
        await page.locator("#deviceName").press("Enter");
        await page.locator("#kit").waitFor();
      },
      verify: async (page, problem) => {
        const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#kit-download").click()]);
        if (download.suggestedFilename() !== "xenon-account-recovery-kit.txt") problem("The kit has no file name");
        await page.locator("#kit-saved").click();
        await page.locator("#kit-form").waitFor();
      },
    },
    {
      name: "account-status",
      device: syncingDevice,
      messages: hostedStatus,
      ready: ".auth-request",
      hosted: {
        "vault:pending": [
          {
            requestId: pendingPairing.requestId,
            deviceId: pendingPairing.deviceId,
            publicKey: pairingKey,
            expiresAt: pendingPairing.expiresAt,
          },
        ],
      },
    },
    {
      name: "account-status-new",
      device: hostedDevice,
      messages: hostedStatus,
      ready: "[data-xn-status]",
    },
    {
      name: "account-tabs",
      device: syncingDevice,
      messages: hostedStatus,
      ready: ".restore-item",
      prepare: remoteTabs,
      verify: async (page, problem) => {
        const copies = await page.getByRole("button", { name: "Open a copy" }).count();
        if (copies !== (await page.locator(".restore-item").count())) problem("A tab can't be opened as a copy");
        if (await page.getByText("Restore all").count()) problem("The other devices' tabs can all be restored at once");
      },
    },
    {
      name: "account-settings",
      device: syncingDevice,
      path: "popup.html?account=1",
      ready: "#export-account",
      verify: async (page, problem) => {
        for (const name of ["Bookmarks", "Tabs", "Tab Groups", "Automatic restore points", "Notifications"])
          if ((await page.getByRole("switch", { name, exact: true }).count()) !== 1) problem(`No switch named ${name}`);
      },
    },
    {
      name: "account-merge",
      device: hostedDevice,
      path: "popup.html?account=1",
      ready: "dialog[open]",
      prepare: async (page) => page.locator("#syncBookmarks").press("Space"),
      verify: async (page, problem) => {
        await page.keyboard.press("Escape");
        await page.locator("dialog").waitFor({ state: "detached" });
        if (await page.locator("#syncBookmarks").isChecked()) problem("Cancelling the merge left bookmarks on");
        if ((await page.evaluate(() => globalThis.sentMessages)).includes("SET_COLLECTIONS"))
          problem("Cancelling the merge started it");
      },
    },
    {
      name: "account-settings-end",
      device: syncingDevice,
      path: "popup.html?account=1",
      ready: "#export-account",
      prepare: bottom("#about"),
    },
    {
      name: "account-kit-check",
      device: hostedDevice,
      path: "popup.html?account=1",
      ready: "#kit-form",
      hosted: { "vault:state": { ...vaultState, kit: { ...vaultState.kit, confirmed: false } } },
      prepare: async (page) => page.locator("#check-kit").click(),
    },
    {
      name: "account-rotate",
      device: hostedDevice,
      path: "popup.html?account=1",
      ready: "#rotate-keys",
      hosted: { "vault:state": { ...vaultState, rotate: true } },
    },
    {
      name: "account-rename",
      device: hostedDevice,
      path: "popup.html?account=1",
      ready: "dialog[open] input",
      prepare: async (page) => page.locator("#account [data-xn-row] button").first().press("Enter"),
    },
    {
      name: "account-lost",
      device: hostedDevice,
      messages: hostedStatus,
      // The service refuses it, and nothing in the browser has noticed yet.
      hosted: { "vault:state": null, "vault:pending": null, "vault:rekey": null },
      ready: ".stack:has(.dot.error) [data-xn-tone=error]",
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
    {
      name: "vault-delete-items",
      path: "portal-approve.html?req=1&kind=items.delete&items=214",
      ready: "#approve:enabled",
      size: { width: 420, height: 252 },
    },
    {
      name: "vault-check-links",
      path: "portal-approve.html?req=1&kind=links.check&items=1428",
      ready: "#approve:enabled",
      size: { width: 420, height: 252 },
    },
  ],
};

/** `state` as a store listing shows it: only devices with a name. */
export const forListing = (state) => ({
  ...state,
  hosted: { ...state.hosted, "vault:state": { ...vaultState, devices: vaultState.devices.filter((d) => d.label) } },
});

/** Runs in the page: plain names in place of those that test the layout. */
export function shortenNames() {
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (texts.nextNode())
    texts.currentNode.data = texts.currentNode.data
      .replace("Linux workstation with a long name in the living room", "Linux desktop")
      .replace(" with a title that is longer than the row", "")
      .replace(" in the office", "");
}

/** Runs in the page. */
async function forgetDevice() {
  const database = await new Promise((resolve, reject) => {
    const open = indexedDB.open("xenonsync");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const write = database.transaction("device", "readwrite");
  write.objectStore("device").clear();
  await new Promise((resolve) => (write.oncomplete = resolve));
  database.close();
}

/** Runs in the page. */
async function seedRemoteTabs() {
  // Opening it before the popup did would create an empty one.
  while (!(await indexedDB.databases()).some(({ name }) => name === "xenonsync"))
    await new Promise(requestAnimationFrame);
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
    if (url.startsWith(ACCOUNTS_API) || url.startsWith(DEPLOYMENT_API)) {
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      const account = url.startsWith(ACCOUNTS_API);
      const name = account ? url.slice(ACCOUNTS_API.length) : request.postDataJSON().path;
      const answers = { ...hostedReplies, ...state.hosted };
      if (!(name in answers)) problem(`Called ${name}`);
      const value = answers[name] ?? null;
      return route.fulfill({ headers, json: account ? value : { status: "success", value } });
    }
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
      get: async (id) => ({
        id,
        url: "https://example.test/journal",
        title: "A long read about night trains through the mountains, with every timetable since 1952",
      }),
      create: async () => ({}),
    },
  };
  for (const name of ["chrome", "browser"])
    Object.defineProperty(globalThis, name, { value: api, configurable: true, writable: true });
}
