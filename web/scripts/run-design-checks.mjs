import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { launchPinnedBrowser, runDesignChecks, VIEWPORT_MATRIX } from "@xenonbrowser/design/check";
import designCheckConfig from "../design-check.config.mjs";
import { installHandoffReceiver } from "../design-check/handoff-receiver.ts";
import { VAULT } from "../design-check/vault-fixture.ts";
import { liveConnection } from "../design-check/live-service.mjs";
import { vercelResponse } from "../design-check/vercel.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(__dirname, "..");
const REPORT_ROOT = join(WEB_DIR, "dist-design-check");
const SCREENSHOT_DIR = join(REPORT_ROOT, "screenshots");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

const SYNTHETIC_USER = {
  id: "00000000-0000-4000-8000-000000000001",
  email: "alex.synthetic@example.test",
  recoveryCodeConfirmed: false,
};

const SYNTHETIC_DEVICES = [
  {
    id: "dev-1",
    name: "MacBook Pro — Work",
    browser: "Xenon",
    platform: "macOS",
    extensionVersion: "1.4.0",
    lastSeenAt: "2026-01-15T11:52:00.000Z",
    createdAt: "2025-11-02T09:00:00.000Z",
    revokedAt: null,
  },
  {
    id: "dev-2",
    name: "iPhone Duo — Travel",
    browser: "Xenon",
    platform: "iOS",
    extensionVersion: "1.4.0",
    lastSeenAt: "2026-01-15T10:15:00.000Z",
    createdAt: "2025-12-10T14:30:00.000Z",
    revokedAt: null,
  },
  {
    id: "dev-3",
    name: "Retired Linux Laptop",
    browser: "Firefox",
    platform: "Linux",
    extensionVersion: "1.2.1",
    lastSeenAt: "2025-10-01T08:00:00.000Z",
    createdAt: "2025-08-19T12:00:00.000Z",
    revokedAt: "2025-10-05T16:00:00.000Z",
  },
];

const SYNTHETIC_STATS = {
  bookmarks: 1428,
  historyVisits: 9632,
  tabs: 24,
  storageBytes: 42 * 1024 * 1024,
  storageLimitBytes: 100 * 1024 * 1024,
  restorePointBytes: 6 * 1024 * 1024,
  restorePointLimitBytes: 50 * 1024 * 1024,
};

const SYNTHETIC_SETTINGS = {
  syncBookmarks: true,
  syncHistory: true,
  syncTabs: true,
  syncTabGroups: true,
  syncExtensions: false,
  tabRestorePolicy: "ask",
  historyRetention: "90d",
  requireEncryption: true,
  restorePointsAutomatic: true,
};

const SYNTHETIC_SESSIONS = [
  {
    id: "sess-1",
    userAgent: "Xenon Browser 1.4 on macOS",
    ipAddress: "198.51.100.14",
    createdAt: "2026-01-15T08:00:00.000Z",
    current: true,
  },
  {
    id: "sess-2",
    userAgent: "Firefox 136 on Linux",
    ipAddress: "203.0.113.42",
    createdAt: "2026-01-10T19:20:00.000Z",
    current: false,
  },
];

const SYNTHETIC_RESTORE_POINTS = [
  {
    id: "rp-1",
    kind: "scheduled",
    createdAt: "2026-01-15T09:00:00.000Z",
    deviceId: "dev-1",
    deviceName: "MacBook Pro — Work",
    bookmarkCount: 1428,
    sizeBytes: 3.1 * 1024 * 1024,
    pinned: true,
    lastRestoredAt: null,
  },
  {
    id: "rp-2",
    kind: "manual",
    createdAt: "2026-01-12T18:30:00.000Z",
    deviceId: "dev-2",
    deviceName: "iPhone Duo — Travel",
    bookmarkCount: 1410,
    sizeBytes: 2.9 * 1024 * 1024,
    pinned: false,
    lastRestoredAt: "2026-01-14T11:00:00.000Z",
  },
];

const SYNTHETIC_BACKUPS = {
  enabled: true,
  cron: "0 3 * * *",
  nextRunAt: "2026-01-16T03:00:00.000Z",
  keepLast: 7,
  files: [
    {
      name: "xenon-sync-2026-01-15T030000Z.db.enc",
      kind: "scheduled",
      createdAt: "2026-01-15T03:00:00.000Z",
      sizeBytes: 18.4 * 1024 * 1024,
    },
  ],
  history: [
    {
      at: "2026-01-15T03:00:00.000Z",
      event: "completed",
      kind: "scheduled",
      bytes: 18.4 * 1024 * 1024,
    },
  ],
};

function loadProductionSecurityHeaders() {
  const conf = readFileSync(join(WEB_DIR, "security-headers.conf"), "utf8");
  const headers = {};
  for (const line of conf.split("\n")) {
    const match = line.match(/^\s*add_header\s+([A-Za-z0-9-]+)\s+"([^"]+)"\s+always;/);
    if (match) {
      headers[match[1].toLowerCase()] = match[2];
    }
  }
  if (!headers["content-security-policy"]) {
    throw new Error("Failed to parse Content-Security-Policy from web/security-headers.conf");
  }
  return headers;
}

const PRODUCTION_SECURITY_HEADERS = loadProductionSecurityHeaders();

function mimeType(filePath) {
  if (filePath.endsWith(`${sep}LICENSE`) || filePath.endsWith(`${sep}NOTICE.md`)) return "text/plain; charset=utf-8";
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

/** Serves the hosted portal's build as Vercel would under web/vercel.json. */
function vercelHandler(rootAbs) {
  const fileFor = (path) => {
    const candidate = resolve(rootAbs, `.${path}`);
    return candidate.startsWith(`${rootAbs}${sep}`) && existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : null;
  };
  return (rawPath, res) => {
    const { file, headers } = vercelResponse(rawPath, (path) => fileFor(path) !== null);
    const filePath = file && fileFor(file);
    if (!filePath) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", ...headers });
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": mimeType(filePath), ...headers });
    res.end(readFileSync(filePath));
  };
}

function startDashboardServer(distDir, basePath = "/", { vercel = false } = {}) {
  const rootAbs = resolve(distDir);
  const normalizedBase = basePath === "/" ? "/" : `${basePath.replace(/\/+$/, "")}/`;
  const vercelServe = vercel && vercelHandler(rootAbs);

  const server = createServer((req, res) => {
    const rawPath = decodeURIComponent((req.url ?? "/").split("?")[0]);
    if (vercelServe) {
      vercelServe(rawPath, res);
      return;
    }
    if (normalizedBase !== "/" && !rawPath.startsWith(normalizedBase)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", ...PRODUCTION_SECURITY_HEADERS });
      res.end("Not found");
      return;
    }

    const relPath = (normalizedBase === "/" ? rawPath : rawPath.slice(normalizedBase.length)).replace(/^\/+/, "");
    const candidate = relPath ? resolve(rootAbs, relPath) : join(rootAbs, "index.html");
    const insideRoot = candidate === rootAbs || candidate.startsWith(`${rootAbs}${sep}`);
    const existsAsFile = insideRoot && existsSync(candidate) && statSync(candidate).isFile();

    if (!existsAsFile && relPath && extname(relPath)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", ...PRODUCTION_SECURITY_HEADERS });
      res.end("Not found");
      return;
    }

    const filePath = existsAsFile ? candidate : join(rootAbs, "index.html");
    res.writeHead(200, {
      "content-type": mimeType(filePath),
      "cache-control": "no-store",
      ...PRODUCTION_SECURITY_HEADERS,
    });
    res.end(readFileSync(filePath));
  });

  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        rejectListen(new Error("Failed to bind local dashboard server"));
        return;
      }
      resolveListen({
        port: addr.port,
        origin: `http://127.0.0.1:${addr.port}`,
        baseUrl: `http://127.0.0.1:${addr.port}${normalizedBase}`,
        close: () =>
          new Promise((resolveClose, rejectClose) => {
            server.close((err) => (err ? rejectClose(err) : resolveClose(undefined)));
          }),
      });
    });
  });
}

async function attachOfflineAndSyntheticApi(context, serverPort, mode, blockedRequests) {
  await context.route("**/*", async (route) => {
    const reqUrl = route.request().url();
    if (reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) {
      await route.continue();
      return;
    }
    let parsed;
    try {
      parsed = new URL(reqUrl);
    } catch {
      blockedRequests.push(reqUrl);
      await route.abort("blockedbyclient");
      return;
    }
    const isLoopback =
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && Number(parsed.port) === serverPort;
    if (!isLoopback) {
      blockedRequests.push(reqUrl);
      await route.abort("blockedbyclient");
      return;
    }

    if (parsed.pathname.startsWith("/api/xenon/v1/")) {
      const apiPath = parsed.pathname.slice("/api/xenon/v1".length);
      const json = (status, body) =>
        route.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify(body),
        });

      if (apiPath === "/version") {
        await json(200, {
          protocolVersion: 1,
          registrationEnabled: true,
          restorePoints: true,
          backups: true,
        });
        return;
      }

      if (mode.signedIn) {
        if (apiPath === "/auth/me") {
          await json(200, {
            id: SYNTHETIC_USER.id,
            email: SYNTHETIC_USER.email,
            recoveryCodeConfirmed: mode.recoveryConfirmed ?? false,
          });
          return;
        }
        if (apiPath === "/devices") {
          if (mode.apiError) {
            await json(503, { error: "busy", message: "The server is busy. Try again in a moment." });
            return;
          }
          await json(200, SYNTHETIC_DEVICES);
          return;
        }
        if (apiPath === "/sync/stats") {
          if (mode.apiError) {
            await json(503, { error: "busy", message: "The server is busy. Try again in a moment." });
            return;
          }
          await json(200, SYNTHETIC_STATS);
          return;
        }
        if (apiPath === "/sync/settings") {
          if (route.request().method() === "PATCH") {
            const patch = JSON.parse(route.request().postData() ?? "{}");
            await json(200, { ...SYNTHETIC_SETTINGS, ...patch });
            return;
          }
          await json(200, SYNTHETIC_SETTINGS);
          return;
        }
        if (apiPath === "/auth/sessions") {
          await json(200, SYNTHETIC_SESSIONS);
          return;
        }
        if (apiPath === "/restore-points") {
          await json(200, { points: SYNTHETIC_RESTORE_POINTS });
          return;
        }
        if (apiPath === "/backups") {
          await json(200, SYNTHETIC_BACKUPS);
          return;
        }
      } else {
        if (apiPath === "/auth/me") {
          await json(401, { error: "unauthorized", message: "Not authenticated" });
          return;
        }
        if (apiPath === "/auth/prelogin") {
          await json(200, {
            kdfSalt: "AAAAAAAAAAAAAAAAAAAAAA==",
            kdfParams: { algorithm: "argon2id", memoryKiB: 19456, iterations: 2, parallelism: 1 },
          });
          return;
        }
        if (apiPath === "/auth/login") {
          await json(401, { error: "unauthorized", message: "Invalid credentials" });
          return;
        }
        if (apiPath === "/auth/register") {
          await json(201, {
            user: { id: SYNTHETIC_USER.id, email: SYNTHETIC_USER.email },
            csrfToken: "synthetic-csrf-token",
            wrappedAk: "synthetic",
            kdfSalt: "AAAAAAAAAAAAAAAAAAAAAA==",
            kdfParams: { algorithm: "argon2id", memoryKiB: 19456, iterations: 2, parallelism: 1 },
            accountKeyVersion: 1,
          });
          return;
        }
      }

      await json(404, { error: "not_found", message: "Not found" });
      return;
    }

    await route.continue();
  });
}

// The hosted portal's managed account service, answered at two fake HTTPS
// origins. The build pins both in its connect-src policy.
const HOSTED_ORIGIN = "https://accounts.design-check.test";
const HOSTED_DEPLOYMENT = "https://deployment.design-check.test";
const HOSTED_ACCOUNT = "A".repeat(43);
// Every build gets the app, and only the portal's may name it in Apple's association file.
const APPLE_APP = "ABC123TEST.test.example.browser";
const APPLE_ASSOCIATION = ".well-known/apple-app-site-association";

const HOSTED_STATES = {
  setup: { vault: "empty", kit: "none", enrolled: [], restorePoints: 0, email: true, passkeys: 1, providers: [] },
  ready: {
    vault: "ready",
    kit: "confirmed",
    enrolled: ["d1", "d2"],
    restorePoints: 4,
    email: true,
    passkeys: 2,
    providers: ["github"],
  },
  // More devices than Overview has places for.
  busy: {
    vault: "ready",
    kit: "unconfirmed",
    enrolled: ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8"],
    restorePoints: 4,
    email: false,
    passkeys: 1,
    providers: [],
  },
  lost: {
    vault: "ready",
    kit: "unconfirmed",
    enrolled: [],
    restorePoints: 4,
    email: false,
    passkeys: 1,
    providers: [],
  },
};

function hostedInventory(state) {
  const { passkeys, ...rest } = HOSTED_STATES[state];
  const now = Date.now();
  return {
    accountId: HOSTED_ACCOUNT,
    devices: rest.enrolled.length,
    deviceLimit: 10,
    // Every third device is away, and the first one sent the last change.
    activity: rest.enrolled.map((_, i) => ({
      online: i % 3 !== 2,
      sync: i % 3 === 2 ? "behind" : "current",
      sentAt: now - (i + 2) * 60_000,
      seenAt: i % 3 === 2 ? now - (i + 1) * 86_400_000 : null,
    })),
    lastPoint: rest.restorePoints ? { createdAt: now - 3 * 3_600_000, bookmarkCount: 1248 } : null,
    remainingBytes: 58 * 1024 * 1024,
    remainingPointBytes: 44 * 1024 * 1024,
    passkeys: Array.from({ length: passkeys }, (_, i) => ({ id: `pk-${i}`, createdAt: Date.UTC(2026, 0, 3 + i) })),
    ...rest,
  };
}

/** Fulfills the accounts service for `state` ("unavailable" drops every live
 * connection) and blocks every other request off the local build server. */
async function attachHostedApi(context, serverPort, state, blockedRequests) {
  let profile = { name: null, image: null };
  await context.routeWebSocket(`${HOSTED_DEPLOYMENT.replace("https", "wss")}/**`, (socket) => {
    if (state === "unavailable") return void socket.close();
    const live = liveConnection(
      (name, args) => {
        if (name === "accounts:inventory") return hostedInventory(state);
        if (name === "profile:mine") return profile;
        const { accountId: _, ...change } = args;
        profile = { ...profile, ...change };
        return "saved";
      },
      (message) => socket.send(message),
    );
    socket.onMessage((message) => live.receive(message));
  });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === HOSTED_ORIGIN && url.pathname.startsWith("/api/xenon/v1/accounts/")) {
      const cors = {
        "access-control-allow-origin": request.headers().origin ?? "*",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-allow-methods": "POST",
      };
      if (request.method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers: cors });
        return;
      }
      const reply = (status, body) =>
        route.fulfill({ status, headers: cors, contentType: "application/json", body: JSON.stringify(body) });
      const path = url.pathname.slice("/api/xenon/v1/accounts/".length);
      const session = {
        accountId: HOSTED_ACCOUNT,
        token: "T".repeat(43),
        expiresAt: Date.now() + 900_000,
        scope: "manage",
      };
      if (path === "methods") await reply(200, { email: true, providers: ["apple", "google", "github"] });
      else if (path === "email/begin") await reply(200, { challenge: "synthetic", expiresAt: Date.now() + 600_000 });
      else if (path === "email/finish") await reply(200, session);
      else if (path === "logout") await reply(200, {});
      else await reply(404, {});
      return;
    }
    const loopback = url.hostname === "127.0.0.1" && Number(url.port) === serverPort;
    if (loopback || url.protocol === "data:" || url.protocol === "blob:") {
      await route.continue();
      return;
    }
    blockedRequests.push(request.url());
    await route.abort("blockedbyclient");
  });
}

const LOCALES = {};
/** A translation from the shipped catalog, so locale scenarios use the labels users see. */
function translate(lang, key) {
  LOCALES[lang] ??= JSON.parse(readFileSync(join(WEB_DIR, "src", "i18n", "locales", `${lang}.json`), "utf8"));
  return key.split(".").reduce((node, part) => node?.[part], LOCALES[lang]) ?? key;
}

/** Signs in with an email code, then moves to `path` inside the app: a reload
 * would end the in-memory session. */
async function hostedSignIn(page, lang, path) {
  const t = (key) => translate(lang, key);
  await page.getByRole("button", { name: t("hosted.signIn.signInWithEmail") }).click();
  await page.fill("#sign-in-email", "alex.synthetic@example.test");
  await page.getByRole("button", { name: t("hosted.email.send") }).click();
  await page.fill("#sign-in-code", "123456");
  await page.getByRole("button", { name: t("hosted.email.verify") }).click();
  await page.getByRole("heading", { level: 1, name: t("hosted.nav.overview") }).waitFor({ timeout: 10_000 });
  if (path !== "/") {
    await page.evaluate((to) => {
      history.pushState(history.state, "", to);
      dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
    }, path);
    const titles = { "/privacy": "hosted.privacy.title", "/account": "layout.account" };
    const title = titles[path] ?? `hosted.nav.${path.slice(1)}`;
    await page.getByRole("heading", { level: 1, name: t(title) }).waitFor({ timeout: 10_000 });
  }
  await page.waitForLoadState("networkidle");
  // The account arrives over the live connection, which "networkidle" does not count.
  await page.locator('[data-slot="skeleton"]').first().waitFor({ state: "detached", timeout: 15_000 });
  await transitionsEnd(page);
}

/** Lets running transitions, such as the sidebar's active item, finish before the screenshot. */
const transitionsEnd = (page) =>
  page.evaluate(() =>
    // A cancelled transition rejects `finished`; it has stopped either way.
    Promise.allSettled(document.getAnimations().flatMap((a) => (a instanceof CSSTransition ? [a.finished] : []))),
  );

async function verifyPageRuntime(page, { expectedPathPrefix = "/", expectNotice = true, checkTouch = false } = {}) {
  const issues = await page.evaluate(
    async ({ prefix, verifyNotice, touch }) => {
      await document.fonts.ready;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      const errs = [];
      const overflow = document.documentElement.scrollWidth - window.innerWidth;
      if (overflow > 1) {
        errs.push(
          `Horizontal overflow of ${overflow}px (scrollWidth=${document.documentElement.scrollWidth}, innerWidth=${window.innerWidth})`,
        );
      }
      const pane = document.querySelector(".xn-content-pane");
      if (pane) {
        const paneOverflow = pane.scrollWidth - pane.clientWidth;
        if (paneOverflow > 1) {
          errs.push(
            `Content pane horizontal overflow of ${paneOverflow}px (scrollWidth=${pane.scrollWidth}, clientWidth=${pane.clientWidth})`,
          );
        }
      }

      let unboundedLoaded = false;
      for (const face of document.fonts) {
        if (face.family.replaceAll('"', "").toLowerCase() === "unbounded" && face.status === "loaded") {
          unboundedLoaded = true;
          break;
        }
      }
      if (!unboundedLoaded) {
        errs.push("Bundled Unbounded font did not load in document.fonts");
      }

      for (const img of document.querySelectorAll("img")) {
        const cs = getComputedStyle(img);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        if (!img.complete || img.naturalWidth === 0) {
          errs.push(`Broken image: ${img.getAttribute("src")}`);
        }
      }

      const TEXT = "input:not([type=checkbox], [type=radio], [type=file]), textarea";
      for (const field of document.querySelectorAll(TEXT)) {
        const purpose = field.getAttribute("autocomplete") ?? "";
        const claimed = ["username", "email", "current-password", "new-password", "one-time-code"].includes(purpose);
        if (!claimed && !(purpose === "off" && field.dataset["1pIgnore"])) {
          errs.push(`Password managers may fill a field that is no login: ${field.outerHTML.slice(0, 160)}`);
        }
      }

      if (touch) {
        for (const btn of document.querySelectorAll("button, [data-xn-button]")) {
          const rect = btn.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const beforeCs = getComputedStyle(btn, "::before");
          const hitW = Math.max(rect.width, Number.parseFloat(beforeCs.width) || 0);
          const hitH = Math.max(rect.height, Number.parseFloat(beforeCs.height) || 0);
          if (hitW < 43.5 || hitH < 43.5) {
            errs.push(
              `Touch target below 44px: ${btn.textContent?.trim() || btn.getAttribute("aria-label")} (${Math.round(hitW)}x${Math.round(hitH)}px)`,
            );
          }
        }
      }

      if (verifyNotice) {
        const footer = document.querySelector("footer[data-xn-footer]");
        if (!footer) {
          errs.push("Missing shared LegalFooter in Layout");
        } else {
          const text = footer.textContent ?? "";
          if (!text.includes("Copyright © 2026 Xenon Sync contributors.")) {
            errs.push("Footer missing copyright notice");
          }
          const licenseLink = footer.querySelector(`a[href="${prefix}LICENSE"]`);
          const noticesLink = footer.querySelector(`a[href="${prefix}NOTICE.md"]`);
          const sourceLink = footer.querySelector('a[href="https://github.com/xenonbrowser/sync"]');
          if (!licenseLink) errs.push(`Footer missing License link for ${prefix}LICENSE`);
          if (!noticesLink) errs.push(`Footer missing Notices link for ${prefix}NOTICE.md`);
          if (!sourceLink) errs.push("Footer missing Source code link");
          // Where one link ends and the next begins. A link can wrap onto a second line.
          const lines = [licenseLink, noticesLink, sourceLink].filter(Boolean).map((l) => [...l.getClientRects()]);
          lines.slice(1).forEach(([box], i) => {
            const before = lines[i].at(-1);
            const gap = Math.max(box.left - before.right, before.left - box.right);
            if (box.top === before.top && gap < 4) errs.push(`Footer links ${i + 1} and ${i + 2} are ${gap}px apart`);
          });
        }
      }

      return errs;
    },
    { prefix: expectedPathPrefix, verifyNotice: expectNotice, touch: checkTouch },
  );
  return issues;
}

async function verifyLicenseAndNoticeFetch(page, origin, prefix = "/") {
  const result = await page.evaluate(
    async ({ baseOrigin, pathPrefix }) => {
      const licRes = await fetch(`${baseOrigin}${pathPrefix}LICENSE`);
      const licText = await licRes.text();
      const noticeRes = await fetch(`${baseOrigin}${pathPrefix}NOTICE.md`);
      const noticeText = await noticeRes.text();
      return {
        licStatus: licRes.status,
        licHead: licText.slice(0, 200),
        noticeStatus: noticeRes.status,
        noticeHasUnbounded: noticeText.includes("Unbounded") && noticeText.includes("Xenon Sync"),
      };
    },
    { baseOrigin: origin, pathPrefix: prefix },
  );

  const errs = [];
  if (result.licStatus !== 200) errs.push(`${prefix}LICENSE returned HTTP ${result.licStatus}`);
  if (!result.licHead.includes("GNU GENERAL PUBLIC LICENSE") || !result.licHead.includes("Version 3, 29 June 2007")) {
    errs.push(`${prefix}LICENSE missing GPLv3 header`);
  }
  if (result.noticeStatus !== 200) errs.push(`${prefix}NOTICE.md returned HTTP ${result.noticeStatus}`);
  if (!result.noticeHasUnbounded) errs.push(`${prefix}NOTICE.md missing Xenon Sync or Unbounded attribution`);
  return errs;
}

async function run() {
  rmSync(SCREENSHOT_DIR, { recursive: true, force: true });
  mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const sharedBrowser = await launchPinnedBrowser({ cwd: WEB_DIR });
  const failures = [];

  try {
    // 1. Audit the web/ sources with @xenonbrowser/design/check
    const designReport = await runDesignChecks(designCheckConfig, {
      cwd: WEB_DIR,
      sharedBrowser: { browser: sharedBrowser.browser, info: sharedBrowser.info },
    });
    if (!designReport.ok) {
      failures.push(
        ...designReport.sourceAudit.findings.map((f) => `[source-audit] ${f.rule}: ${f.file ?? ""} ${f.message}`),
        ...(designReport.browserAudit?.findings ?? []).map(
          (f) => `[design-audit] ${f.rule} (${f.target}/${f.viewport}/${f.mode}): ${f.message}`,
        ),
      );
    }

    // 2. Always build current dashboard source into an isolated temp directory, then audit under production CSP at `/`
    const rootTmp = mkdtempSync(join(tmpdir(), "xenon-sync-root-"));
    try {
      execFileSync("pnpm", ["exec", "vite", "build", "--outDir", rootTmp], {
        cwd: WEB_DIR,
        env: { ...process.env, XENON_APPLE_APP_ID: APPLE_APP },
        stdio: "pipe",
      });
      if (existsSync(join(rootTmp, APPLE_ASSOCIATION)))
        failures.push("[dashboard-build] the self-hosted dashboard holds Apple's association file");

      const rootServer = await startDashboardServer(rootTmp, "/");
      try {
        const checkScenario = async ({
          name,
          path,
          signedIn,
          apiError = false,
          colorScheme = "light",
          lang = "en",
          viewportId = "desktop",
          reducedMotion = "no-preference",
          largeText = false,
          afterLoad,
          screenshot = true,
          server = rootServer,
          api = (ctx, blocked) => attachOfflineAndSyntheticApi(ctx, server.port, { signedIn, apiError }, blocked),
          initScript,
        }) => {
          const vp = VIEWPORT_MATRIX.find((v) => v.id === viewportId);
          const blocked = [];
          const ctx = await sharedBrowser.browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            deviceScaleFactor: vp.deviceScaleFactor,
            hasTouch: vp.hasTouch,
            isMobile: vp.isMobile,
            colorScheme,
            reducedMotion,
            locale: lang,
          });
          await ctx.addInitScript(
            ({ selectedLang, selectedTheme, isLarge }) => {
              try {
                localStorage.setItem("xenonsync.language", selectedLang);
                localStorage.setItem("xenonsync.theme", selectedTheme);
              } catch {
                // ignore
              }
              if (isLarge) {
                // Use CSSOM (allowed by strict `style-src 'self'` CSP) instead of injecting a <style> tag.
                const applyLarge = () => {
                  if (document.documentElement) {
                    document.documentElement.style.fontSize = "200%";
                  }
                };
                applyLarge();
                document.addEventListener("DOMContentLoaded", applyLarge, { once: true });
              }
            },
            { selectedLang: lang, selectedTheme: colorScheme, isLarge: largeText },
          );
          if (initScript) await ctx.addInitScript(...initScript);
          await api(ctx, blocked);
          const page = await ctx.newPage();
          const pageErrors = [];
          page.on("pageerror", (e) => {
            console.error(`[${name}] pageerror:`, e.message);
            pageErrors.push(e.message);
          });
          page.on("console", (msg) => {
            if (msg.type() === "error") console.error(`[${name}] console.error:`, msg.text());
          });

          await page.goto(`${server.origin}${path}`, { waitUntil: "networkidle" });
          await page.waitForSelector("footer[data-xn-footer]", { timeout: 10_000 });
          if (lang !== "en") {
            await page.waitForFunction((l) => document.documentElement.lang === l, lang, { timeout: 10_000 });
          }
          if (afterLoad) {
            await afterLoad(page);
          }

          const runtimeIssues = await verifyPageRuntime(page, {
            expectedPathPrefix: "/",
            expectNotice: true,
            checkTouch: vp.hasTouch,
          });
          const legalIssues = await verifyLicenseAndNoticeFetch(page, server.origin, "/");

          if (blocked.length > 0) {
            failures.push(`[${name}] Blocked external requests: ${blocked.join(", ")}`);
          }
          if (pageErrors.length > 0) {
            failures.push(`[${name}] Page errors: ${pageErrors.join("; ")}`);
          }
          for (const msg of [...runtimeIssues, ...legalIssues]) {
            failures.push(`[${name}] ${msg}`);
          }

          if (screenshot) {
            await page.screenshot({ path: join(SCREENSHOT_DIR, `${name}.png`), fullPage: true });
          }
          await ctx.close();
        };

        // Representative signed-out states (light, dark, error, RTL, long German, recover, reset)
        await checkScenario({ name: "login-desktop-light", path: "/login", signedIn: false, colorScheme: "light" });
        await checkScenario({ name: "login-desktop-dark", path: "/login", signedIn: false, colorScheme: "dark" });
        await checkScenario({
          name: "login-error-desktop-light",
          path: "/login",
          signedIn: false,
          afterLoad: async (page) => {
            await page.fill("#login-email", "alex.synthetic@example.test");
            await page.fill("#login-password", "wrong-synthetic-pass");
            await page.click('button[type="submit"]');
            await page.waitForSelector('[data-xn-tone="error"]', { timeout: 10_000 });
          },
        });
        await checkScenario({ name: "login-rtl-ar-desktop-light", path: "/login", signedIn: false, lang: "ar" });
        await checkScenario({ name: "login-long-de-desktop-light", path: "/login", signedIn: false, lang: "de" });
        await checkScenario({ name: "recover-desktop-dark", path: "/recover", signedIn: false, colorScheme: "dark" });
        await checkScenario({ name: "reset-desktop-light", path: "/reset", signedIn: false, screenshot: false });

        // Representative authenticated states (dashboard, devices, sync settings, security, error, RTL, German)
        await checkScenario({ name: "dashboard-desktop-light", path: "/", signedIn: true, colorScheme: "light" });
        await checkScenario({
          name: "dashboard-desktop-dark",
          path: "/",
          signedIn: true,
          colorScheme: "dark",
          afterLoad: async (page) => {
            const initialTheme = await page.evaluate(() => document.documentElement.dataset.xnTheme);
            if (initialTheme !== "dark") {
              failures.push(`[theme-toggle] Expected initial theme "dark", got "${initialTheme}"`);
            }
            const switchTheme = async (name) => {
              await page.getByRole("button", { name: "Account" }).click();
              await page.getByRole("menuitem", { name }).click();
            };
            await switchTheme("Switch to light theme");
            const switchedTheme = await page.evaluate(() => document.documentElement.dataset.xnTheme);
            if (switchedTheme !== "light") {
              failures.push(`[theme-toggle] Expected switched theme "light", got "${switchedTheme}"`);
            }
            await switchTheme("Switch to dark theme");
            const restoredTheme = await page.evaluate(() => {
              if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
              return document.documentElement.dataset.xnTheme;
            });
            await page.mouse.move(0, 0);
            if (restoredTheme !== "dark") {
              failures.push(`[theme-toggle] Expected restored theme "dark", got "${restoredTheme}"`);
            }
            const sidebarText = await page.locator("aside[data-sidebar='sidebar']").textContent();
            if (sidebarText?.includes(SYNTHETIC_USER.email)) {
              failures.push("[sidebar-privacy] Sidebar must not display the user's raw email address");
            }
          },
        });
        await checkScenario({
          name: "dashboard-account-menu-desktop-dark",
          path: "/",
          signedIn: true,
          colorScheme: "dark",
          afterLoad: async (page) => {
            await page.getByRole("button", { name: "Account" }).click();
            await page.waitForSelector('[role="menu"]', { timeout: 5_000 });
          },
        });
        await checkScenario({ name: "dashboard-error-desktop-light", path: "/", signedIn: true, apiError: true });
        await checkScenario({
          name: "dashboard-rtl-ar-desktop-dark",
          path: "/",
          signedIn: true,
          colorScheme: "dark",
          lang: "ar",
          afterLoad: async (page) => {
            // Verify RTL account menu opens inside the viewport (logical end = left in RTL).
            await page.getByRole("button", { name: "الحساب" }).click();
            await page.waitForSelector('[role="menu"]', { timeout: 5_000 });
            const menuCheck = await page.evaluate(() => {
              const menu = document.querySelector('[role="menu"]');
              if (!menu) return { ok: false, reason: "missing menu" };
              const rect = menu.getBoundingClientRect();
              return {
                ok: rect.left >= -1 && rect.right <= window.innerWidth + 1 && rect.width > 50,
                left: Math.round(rect.left),
                right: Math.round(rect.right),
                innerWidth: window.innerWidth,
              };
            });
            if (!menuCheck.ok) {
              failures.push(`[rtl-account-menu] RTL account menu overflowed viewport: ${JSON.stringify(menuCheck)}`);
            }
            await page.keyboard.press("Escape");
          },
        });
        await checkScenario({
          name: "dashboard-long-de-desktop-light",
          path: "/",
          signedIn: true,
          colorScheme: "light",
          lang: "de",
        });
        await checkScenario({ name: "devices-desktop-light", path: "/devices", signedIn: true, colorScheme: "light" });
        await checkScenario({ name: "devices-desktop-dark", path: "/devices", signedIn: true, colorScheme: "dark" });
        await checkScenario({
          name: "sync-settings-desktop-light",
          path: "/sync",
          signedIn: true,
          colorScheme: "light",
        });
        await checkScenario({
          name: "sync-settings-desktop-dark",
          path: "/sync",
          signedIn: true,
          colorScheme: "dark",
          afterLoad: async (page) => {
            // Trigger a real Sonner toast under production `style-src 'self'` CSP and assert external CSS positioning.
            await page.getByRole("switch", { name: "Extensions" }).click();
            await page.waitForSelector("[data-sonner-toast]", { timeout: 5_000 });
            const toastCheck = await page.evaluate(() => {
              const toaster = document.querySelector("[data-sonner-toaster]");
              const toastEl = document.querySelector("[data-sonner-toast]");
              if (!toaster || !toastEl) return { ok: false, reason: "missing toaster or toast" };
              const toasterCs = getComputedStyle(toaster);
              const rect = toastEl.getBoundingClientRect();
              return {
                ok: toasterCs.position === "fixed" && rect.width > 40 && rect.height > 20,
                position: toasterCs.position,
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              };
            });
            if (!toastCheck.ok) {
              failures.push(
                `[csp-sonner] Toast failed to render with external styles under production CSP: ${JSON.stringify(toastCheck)}`,
              );
            }
            await page.getByRole("combobox", { name: "History retention" }).click();
            await page.waitForSelector('[role="listbox"]', { timeout: 5_000 });
          },
        });
        await checkScenario({
          name: "restore-points-desktop-dark",
          path: "/restore-points",
          signedIn: true,
          colorScheme: "dark",
        });
        await checkScenario({ name: "backups-desktop-dark", path: "/backups", signedIn: true, colorScheme: "dark" });
        await checkScenario({
          name: "security-settings-desktop-light",
          path: "/security",
          signedIn: true,
          colorScheme: "light",
        });

        // Reduced motion + 200% large text + keyboard focus verification on Dashboard
        await checkScenario({
          name: "dashboard-reduced-motion-large-text",
          path: "/",
          signedIn: true,
          colorScheme: "light",
          reducedMotion: "reduce",
          largeText: true,
          afterLoad: async (page) => {
            const fast = await page.evaluate(() =>
              getComputedStyle(document.documentElement).getPropertyValue("--xn-duration-fast").trim(),
            );
            if (!/^0(?:m?s)?$/.test(fast)) {
              failures.push(`[reduced-motion] Expected --xn-duration-fast 0ms, got "${fast}"`);
            }
            await page.keyboard.press("Tab");
            const focusShadow = await page.evaluate(() => {
              const el = document.activeElement;
              return el ? getComputedStyle(el).boxShadow : "none";
            });
            if (!focusShadow || focusShadow === "none") {
              failures.push("[keyboard-focus] First Tab target lacks visible focus ring");
            }
          },
        });

        // Full phone + iPhone Duo viewport matrix on Dashboard (dark indigo default) and key Duo poses on Login
        for (const vp of VIEWPORT_MATRIX) {
          if (vp.id === "desktop") continue;
          await checkScenario({
            name: `dashboard-${vp.id}-dark`,
            path: "/",
            signedIn: true,
            colorScheme: "dark",
            viewportId: vp.id,
          });
        }
        for (const vpId of ["phone-portrait", "duo-cover-portrait", "duo-unfolded-portrait"]) {
          await checkScenario({
            name: `login-${vpId}-light`,
            path: "/login",
            signedIn: false,
            colorScheme: "light",
            viewportId: vpId,
          });
        }

        // Print isolation fixture: register synthetic account in default dark theme to show RecoveryCodeNotice, then emulate print media
        {
          const blocked = [];
          const ctx = await sharedBrowser.browser.newContext({
            viewport: { width: 1280, height: 900 },
            colorScheme: "dark",
          });
          await attachOfflineAndSyntheticApi(ctx, rootServer.port, { signedIn: false }, blocked);
          const page = await ctx.newPage();
          await page.goto(`${rootServer.origin}/login?mode=register`, { waitUntil: "networkidle" });
          await page.fill("#login-email", SYNTHETIC_USER.email);
          await page.fill("#login-password", "synthetic-passphrase-1234");
          await page.fill("#login-confirm-password", "synthetic-passphrase-1234");
          await page.check("#login-understood");
          await page.click('button[type="submit"]');
          await page.waitForSelector(".recovery-kit-print", { state: "attached", timeout: 15_000 });
          await page.screenshot({ path: join(SCREENSHOT_DIR, "recovery-kit-screen-desktop-dark.png"), fullPage: true });

          await page.emulateMedia({ media: "print" });
          const printCheck = await page.evaluate(() => {
            const kit = document.querySelector(".recovery-kit-print");
            const footer = document.querySelector("footer[data-xn-footer]");
            const header = document.querySelector("header[data-xn-header]");
            const codeBlock = document.querySelector("[data-xn-code-block]");
            if (!kit) return { ok: false, reason: "Missing .recovery-kit-print" };
            const kitCs = getComputedStyle(kit);
            const kitRect = kit.getBoundingClientRect();
            const footerVis = footer ? getComputedStyle(footer).visibility : "none";
            const headerVis = header ? getComputedStyle(header).visibility : "none";
            const codeVis = codeBlock ? getComputedStyle(codeBlock).visibility : "none";
            return {
              ok:
                kitCs.display !== "none" &&
                kitCs.visibility === "visible" &&
                kitRect.width > 100 &&
                kitRect.height > 100 &&
                footerVis === "hidden" &&
                headerVis === "hidden" &&
                codeVis === "hidden",
              kitDisplay: kitCs.display,
              kitVisibility: kitCs.visibility,
              footerVis,
              headerVis,
              codeVis,
            };
          });
          if (!printCheck.ok) {
            failures.push(`[print-isolation] Recovery kit print isolation failed: ${JSON.stringify(printCheck)}`);
          }
          await page.screenshot({ path: join(SCREENSHOT_DIR, "recovery-kit-print-isolation.png"), fullPage: true });
          await ctx.close();
        }

        // 3b. Hosted account portal (`vite build --mode hosted`), served under web/vercel.json
        // against a synthetic accounts service and a synthetic installed client.
        const hostedTmp = mkdtempSync(join(tmpdir(), "xenon-sync-hosted-"));
        try {
          execFileSync("pnpm", ["exec", "vite", "build", "--mode", "hosted", "--outDir", hostedTmp], {
            cwd: WEB_DIR,
            env: {
              ...process.env,
              VITE_XENON_ACCOUNTS_URL: HOSTED_ORIGIN,
              VITE_XENON_DEPLOYMENT_URL: HOSTED_DEPLOYMENT,
              XENON_APPLE_APP_ID: APPLE_APP,
            },
            stdio: "pipe",
          });
          const html = readFileSync(join(hostedTmp, "index.html"), "utf8");
          if (
            !html.includes(
              `<meta http-equiv="Content-Security-Policy" content="connect-src 'self' ${HOSTED_ORIGIN} ${HOSTED_DEPLOYMENT.replace("https", "wss")}" />`,
            )
          )
            failures.push("[hosted-build] index.html lacks the connect-src policy for the accounts service");
          if (!html.includes("<title>Xenon Account</title>") || html.includes('rel="manifest"'))
            failures.push("[hosted-build] index.html is not the Xenon Account page");
          const chunks = readdirSync(join(hostedTmp, "assets"));
          if (chunks.some((name) => name.startsWith("vendor-crypto")))
            failures.push(`[hosted-build] the portal bundles key code: ${chunks.join(", ")}`);

          const hostedServer = await startDashboardServer(hostedTmp, "/", { vercel: true });
          try {
            const association = await fetch(`http://127.0.0.1:${hostedServer.port}/${APPLE_ASSOCIATION}`);
            const served = [association.status, association.headers.get("content-type"), await association.text()];
            if (
              JSON.stringify(served) !==
              JSON.stringify([200, "application/json", `{"webcredentials":{"apps":["${APPLE_APP}"]}}`])
            )
              failures.push(`[hosted-build] wrong answer for Apple's association file: ${served.join(" ")}`);
            const portal = (name, { state = "ready", page = "/", lang = "en", afterSignIn, ...rest } = {}) =>
              checkScenario({
                name: `hosted-${name}`,
                path: "/sign-in",
                lang,
                server: hostedServer,
                api: (ctx, blocked) => attachHostedApi(ctx, hostedServer.port, state, blocked),
                afterLoad: async (p) => {
                  if (page === null) return;
                  await hostedSignIn(p, lang, page);
                  if (afterSignIn) await afterSignIn(p);
                },
                ...rest,
              });
            const t = (key, values = {}) =>
              Object.entries(values).reduce(
                (s, [name, value]) => s.replace(`{{${name}}}`, value),
                translate("en", key),
              );

            await portal("sign-in-desktop-light", { page: null });
            await portal("sign-in-desktop-dark", { page: null, colorScheme: "dark" });
            await portal("sign-in-rtl-ar-desktop-light", { page: null, lang: "ar" });
            for (const [name, options] of [
              ["desktop-dark", { colorScheme: "dark" }],
              ["rtl-ar-desktop-light", { lang: "ar" }],
              ["long-de-desktop-light", { lang: "de" }],
              ...VIEWPORT_MATRIX.map(({ id }) => [`${id}-light`, { viewportId: id }]),
            ])
              await portal(`return-to-app-${name}`, {
                page: null,
                path: "/oauth/app?convexAuthCode=synthetic",
                ...options,
              });
            await portal("setup-desktop-dark", { state: "setup", colorScheme: "dark" });
            // The browser keeps the old page until the first frame. An empty one is a flash.
            for (const lang of ["en", "ar"])
              await portal(`overview-${lang === "en" ? "" : "rtl-ar-"}desktop-light`, {
                lang,
                afterSignIn: async (p) => {
                  if (lang === "ar")
                    // To another language and back, so the browser must keep the one in use, not the last fetched.
                    for (const [from, to] of [
                      ["ar", "de"],
                      ["de", "ar"],
                    ]) {
                      await p.getByRole("button", { name: translate(from, "layout.account") }).click();
                      await p.getByRole("menuitem", { name: translate(from, "common.language") }).click();
                      await p.getByRole("menuitemradio", { name: { de: "Deutsch", ar: "العربية" }[to] }).click();
                      await p.locator(`html[lang="${to}"]`).waitFor({ timeout: 10_000 });
                    }
                  await p.addInitScript(() =>
                    requestAnimationFrame(() => (window.firstFrame = !!document.querySelector("#sync-state"))),
                  );
                  await p.reload();
                  await p.locator("#sync-state").waitFor({ timeout: 15_000 });
                  if (!(await p.evaluate(() => window.firstFrame)))
                    failures.push(`[hosted-reload] the first frame after a reload is empty (${lang})`);
                },
              });
            for (const { id } of VIEWPORT_MATRIX)
              await portal(`overview-full-${id}`, {
                state: "busy",
                colorScheme: id === "desktop" ? "light" : "dark",
                viewportId: id,
              });
            await portal("recovery-desktop-light", { state: "lost" });
            await portal("unavailable-desktop-light", {
              state: "unavailable",
              afterSignIn: async (p) => {
                await p.getByText(t("hosted.errors.offline")).waitFor({ timeout: 15_000 });
              },
            });
            for (const [viewportId, colorScheme] of [
              ["desktop", "light"],
              ["desktop", "dark"],
              ...VIEWPORT_MATRIX.filter(({ id }) => id !== "desktop").map(({ id }) => [id, "dark"]),
            ])
              await portal(`account-${viewportId}-${colorScheme}`, {
                page: "/account",
                colorScheme,
                viewportId,
                afterSignIn: async (p) => {
                  await p.getByRole("textbox", { name: t("hosted.account.name") }).fill("Weekend projects");
                  await p.keyboard.press("Enter");
                  await p.getByRole("button", { name: t("hosted.picture.change") }).click();
                  await p.getByRole("button", { name: t("hosted.picture.icon.cat"), exact: true }).click();
                  await p.getByRole("button", { name: t("hosted.picture.remove") }).waitFor({ timeout: 10_000 });
                },
              });
            await portal("devices-desktop-dark", {
              page: "/devices",
              colorScheme: "dark",
            });
            await portal("devices-no-client-desktop-light", {
              page: "/devices",
              afterSignIn: async (p) => {
                await p.getByRole("button", { name: t("hosted.handoff.pair") }).click();
                await p.getByText(t("hosted.handoff.unavailable")).waitFor({ timeout: 10_000 });
              },
            });
            await portal("security-desktop-light", { page: "/security" });
            await portal("security-desktop-dark", { page: "/security", colorScheme: "dark" });
            const unlocked = (page, then) => ({
              page,
              initScript: [
                installHandoffReceiver,
                { actions: ["setup", "pair", "recover", "restore", "vault"], answer: "opened", vault: VAULT },
              ],
              afterSignIn: async (p) => {
                await p.getByRole("button", { name: t("hosted.vaultBridge.unlock") }).click();
                await then(p);
                await transitionsEnd(p);
              },
            });
            const name = (key, options) => ({ name: t(`hosted.${key}`, options), exact: true });
            const bookmarks = unlocked("/vault", async (p) => {
              await p.getByRole("button", { name: /^Reading/ }).click();
              await p.getByText("Hacker News").click({ button: "right" });
              await p.getByRole("menu").waitFor({ timeout: 10_000 });
            });
            const choosing = unlocked("/vault", async (p) => {
              await p.getByRole("button", { name: t("hosted.vaultBridge.allBookmarks") }).click();
              await p.getByRole("checkbox", name("vaultBridge.select", { title: "Hacker News" })).click();
            });
            const cleanUp = unlocked("/vault", async (p) => {
              await p.getByRole("button", { name: t("hosted.cleanUp.links") }).click();
              await p.getByRole("button", name("cleanUp.check")).click();
              await p.getByText(t("hosted.cleanUp.unreachable")).waitFor({ timeout: 10_000 });
            });
            const duplicates = unlocked("/vault", async (p) => {
              await p.getByRole("button", { name: t("hosted.cleanUp.duplicates") }).click();
              await p.getByRole("radio").first().waitFor({ timeout: 10_000 });
            });
            const timeline = unlocked("/backups", async (p) => {
              await p.getByRole("link", { name: "Slow cooker chilli" }).waitFor({ timeout: 10_000 });
            });
            await portal("vault-desktop-dark", { ...bookmarks, colorScheme: "dark" });
            await portal("vault-choosing-desktop-light", choosing);
            await portal("duplicates-desktop-light", duplicates);
            await portal("clean-up-desktop-dark", { ...cleanUp, colorScheme: "dark" });
            await portal("backups-locked-desktop-light", { page: "/backups" });
            await portal("backups-desktop-light", timeline);
            await portal("privacy-desktop-light", { page: "/privacy" });
            await portal("privacy-desktop-dark", { page: "/privacy", colorScheme: "dark" });
            await portal("privacy-rtl-ar-desktop-dark", { page: "/privacy", lang: "ar", colorScheme: "dark" });
            await portal("privacy-long-de-desktop-light", { page: "/privacy", lang: "de" });
            await portal("overview-reduced-motion-large-text", { reducedMotion: "reduce", largeText: true });
            for (const vp of VIEWPORT_MATRIX) {
              if (vp.id === "desktop") continue;
              await portal(`sign-in-${vp.id}-light`, { page: null, viewportId: vp.id });
              await portal(`overview-${vp.id}-dark`, { state: "lost", colorScheme: "dark", viewportId: vp.id });
              await portal(`privacy-${vp.id}-light`, { page: "/privacy", viewportId: vp.id });
              await portal(`vault-choosing-${vp.id}-dark`, { ...choosing, colorScheme: "dark", viewportId: vp.id });
              await portal(`vault-library-${vp.id}-light`, {
                ...unlocked("/vault", async () => {}),
                viewportId: vp.id,
              });
              await portal(`duplicates-${vp.id}-dark`, { ...duplicates, colorScheme: "dark", viewportId: vp.id });
              await portal(`clean-up-${vp.id}-light`, { ...cleanUp, viewportId: vp.id });
              await portal(`backups-${vp.id}-dark`, { ...timeline, colorScheme: "dark", viewportId: vp.id });
            }
          } finally {
            await hostedServer.close();
          }
        } finally {
          rmSync(hostedTmp, { recursive: true, force: true });
        }
      } finally {
        await rootServer.close();
      }
    } finally {
      rmSync(rootTmp, { recursive: true, force: true });
    }

    // 3. Subpath build & verification (/sync/) with network disabled
    const subpathTmp = mkdtempSync(join(tmpdir(), "xenon-sync-subpath-"));
    try {
      execFileSync("pnpm", ["exec", "vite", "build", "--outDir", subpathTmp], {
        cwd: WEB_DIR,
        env: { ...process.env, VITE_BASE_PATH: "/sync/" },
        stdio: "pipe",
      });
      const subpathServer = await startDashboardServer(subpathTmp, "/sync/");
      try {
        for (const [label, path, signedIn] of [
          ["subpath-login", "/sync/login", false],
          ["subpath-dashboard", "/sync/", true],
        ]) {
          const blocked = [];
          const ctx = await sharedBrowser.browser.newContext({
            viewport: { width: 1280, height: 800 },
            colorScheme: "light",
          });
          await attachOfflineAndSyntheticApi(ctx, subpathServer.port, { signedIn }, blocked);
          const page = await ctx.newPage();
          const failedResponses = [];
          page.on("response", (res) => {
            if (res.status() >= 400 && !res.url().includes("/api/xenon/v1/")) {
              failedResponses.push(`${res.status()} ${res.url()}`);
            }
          });
          await page.goto(`${subpathServer.origin}${path}`, { waitUntil: "networkidle" });
          await page.waitForSelector("footer[data-xn-footer]", { timeout: 10_000 });
          const issues = await verifyPageRuntime(page, { expectedPathPrefix: "/sync/", expectNotice: true });
          const legalIssues = await verifyLicenseAndNoticeFetch(page, subpathServer.origin, "/sync/");
          const manifestIssues = await page.evaluate(async () => {
            const errs = [];
            const link = document.querySelector('link[rel="manifest"]');
            if (!link) return ["Missing <link rel=manifest>"];
            const manifestUrl = new URL(link.getAttribute("href") ?? "", window.location.href);
            if (!manifestUrl.pathname.startsWith("/sync/")) {
              errs.push(`Manifest URL escaped subpath: ${manifestUrl.pathname}`);
            }
            const res = await fetch(manifestUrl.href);
            if (res.status !== 200) return [...errs, `Manifest returned HTTP ${res.status}`];
            const manifest = await res.json();
            if (manifest.id !== undefined) {
              errs.push(`Manifest id should be omitted so PWA identity follows start_url (got ${manifest.id})`);
            }
            for (const field of ["start_url", "scope"]) {
              const resolved = new URL(manifest[field], manifestUrl);
              if (!resolved.pathname.startsWith("/sync/")) {
                errs.push(`Manifest ${field} escaped subpath: ${resolved.pathname}`);
              }
            }
            for (const icon of manifest.icons ?? []) {
              const iconUrl = new URL(icon.src, manifestUrl);
              if (!iconUrl.pathname.startsWith("/sync/")) {
                errs.push(`Manifest icon escaped subpath: ${iconUrl.pathname}`);
              } else {
                const iconRes = await fetch(iconUrl.href);
                const contentType = iconRes.headers.get("content-type") ?? "";
                if (iconRes.status !== 200) {
                  errs.push(`Manifest icon ${iconUrl.pathname} returned HTTP ${iconRes.status}`);
                } else if (!contentType.startsWith("image/")) {
                  errs.push(`Manifest icon ${iconUrl.pathname} returned non-image content-type "${contentType}"`);
                } else {
                  const blob = await iconRes.blob();
                  const bmp = await createImageBitmap(blob).catch(() => null);
                  if (!bmp || bmp.width <= 0 || bmp.height <= 0) {
                    errs.push(`Manifest icon ${iconUrl.pathname} failed to decode as an image`);
                  } else {
                    bmp.close();
                  }
                }
              }
            }
            return errs;
          });
          if (blocked.length > 0) failures.push(`[${label}] Blocked external requests: ${blocked.join(", ")}`);
          if (failedResponses.length > 0) failures.push(`[${label}] Failed responses: ${failedResponses.join(", ")}`);
          for (const msg of [...issues, ...legalIssues, ...manifestIssues]) failures.push(`[${label}] ${msg}`);
          await ctx.close();
        }
      } finally {
        await subpathServer.close();
      }
    } finally {
      rmSync(subpathTmp, { recursive: true, force: true });
    }

    const summary = {
      ok: failures.length === 0,
      designAuditOk: designReport.ok,
      browser: sharedBrowser.info,
      screenshotDir: SCREENSHOT_DIR,
      failures,
    };
    writeFileSync(join(REPORT_ROOT, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);

    if (failures.length > 0) {
      console.error(`Design checks failed (${failures.length}):`);
      for (const f of failures) console.error(`  - ${f}`);
      process.exitCode = 1;
      return;
    }

    console.log(`All Xenon Design checks passed (screenshots saved to ${SCREENSHOT_DIR})`);
  } finally {
    await sharedBrowser.close();
  }
}

await run();
