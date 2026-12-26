// What the tests of Xenon Accounts share: one HTTPS server that stands in for the portal and the service, the browsers
// with the built extension, and the steps a person takes in them. No request leaves this machine.
//
//   XENON_SYNC_E2E_CONVEX       the local backend (default http://127.0.0.1:3210)
//   XENON_SYNC_E2E_CONVEX_SITE  its HTTP actions (default http://127.0.0.1:3211)
//   XENON_SYNC_E2E_PROVIDERS    where providers.mjs runs, set by hosted-backend.mjs
import { EventEmitter } from "events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import http from "http";
import https from "https";
import net from "net";
import { tmpdir } from "os";
import { extname, join, resolve, sep } from "path";
import { launchChromium, searchBookmarks } from "./chromium-device.mjs";
import { FIREFOX_EXTENSION_ORIGIN, isFirefox, launchFirefox, prepareFirefoxExtension } from "./firefox-device.mjs";
import { certificate, connectProxy, listen, SIGN_IN_HOSTS } from "./providers.mjs";
import { check, finish } from "./results.mjs";

const local = (raw) => {
  const url = new URL(raw);
  // It creates accounts, so it only ever talks to a local backend.
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error(`${raw} is not a local address`);
  return url;
};
const CONVEX = local(process.env.XENON_SYNC_E2E_CONVEX ?? "http://127.0.0.1:3210");
const CONVEX_SITE = local(process.env.XENON_SYNC_E2E_CONVEX_SITE ?? "http://127.0.0.1:3211");
export const DIST = resolve(import.meta.dirname, "../dist");
const DIST_FIREFOX = resolve(import.meta.dirname, "../dist-firefox");
const PORTAL_DIST = resolve(import.meta.dirname, "../../web/dist");
export const PORTAL = "https://account.xenonbrowser.com";
// The two origins `pnpm run test:e2e:hosted` builds the extension and portal for.
export const ACCOUNTS_HOST = "accounts.example.test";
const DEPLOYMENT_HOST = "deployment.example.test";
/** A site the user has open. */
export const NEWS_HOST = "news.example.test";
const HOSTS = [new URL(PORTAL).host, ACCOUNTS_HOST, DEPLOYMENT_HOST, NEWS_HOST];
const providers = process.env.XENON_SYNC_E2E_PROVIDERS && JSON.parse(process.env.XENON_SYNC_E2E_PROVIDERS);

/** Stops the run when a browser or a build is missing. `variables` name the browsers. */
export function browsersFrom(...variables) {
  const missing = variables.find((name) => !process.env[name]);
  if (missing) {
    console.error(`Set ${missing} to a browser, e.g. /usr/bin/chromium.`);
    process.exit(2);
  }
  const files = [join(DIST, "manifest.json"), join(PORTAL_DIST, "index.html")];
  if (variables.some((name) => isFirefox(process.env[name]))) files.push(join(DIST_FIREFOX, "manifest.json"));
  for (const file of files) {
    if (!existsSync(file)) {
      console.error(`${file} is missing. Run this with \`pnpm run test:e2e:hosted\`, which builds it.`);
      process.exit(2);
    }
  }
  return variables.map((name) => process.env[name]);
}

export const WORK = mkdtempSync(join(tmpdir(), "xenonsync-hosted-e2e-"));

// --- One HTTPS server stands in for the portal and both service origins -----------

/** Every request to the service, the portal's own included. */
export const requests = [];
const record = (req, body) =>
  requests.push({
    url: `${req.headers.host}${req.url}`,
    body,
    extension: /^(chrome|moz)-extension:.*/.exec(req.headers.origin ?? "")?.[0],
  });
/** The function a request to the backend calls. Apple's answer is a form. */
const functionIn = (body) => (body.startsWith("{") && JSON.parse(body).path) || "";
/** Emits the path of each function the backend has answered. */
export const answered = new EventEmitter();
/** What the extension asked for since `from`. */
export const fromExtension = (from = 0) =>
  requests
    .slice(from)
    .filter((request) => request.extension)
    .map(({ url, body }) => `${url} ${functionIn(body)}`);
/** While `down`, neither the portal nor the service answers, as for a browser with no connection. */
export const network = {
  down: false,
  set(down) {
    network.down = down;
    if (down) server.closeAllConnections();
    if (down) for (const socket of live) socket.destroy();
  },
};
const live = new Set();
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
const { headers: portalHeaders } = JSON.parse(readFileSync(resolve(PORTAL_DIST, "../vercel.json"), "utf8"));

function servePortal(req, res) {
  const { pathname } = new URL(req.url, PORTAL);
  const asset = resolve(PORTAL_DIST, `.${pathname}`);
  const file =
    asset.startsWith(PORTAL_DIST + sep) && extname(asset) && existsSync(asset)
      ? asset
      : join(PORTAL_DIST, "index.html");
  for (const { key, value } of portalHeaders[0].headers) res.setHeader(key, value);
  res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
  res.end(readFileSync(file));
}

const upstream = (host) => ({ [ACCOUNTS_HOST]: CONVEX_SITE, [DEPLOYMENT_HOST]: CONVEX })[host];

async function serve(req, res) {
  if (network.down) return req.socket.destroy();
  const host = req.headers.host.split(":")[0];
  if (host === new URL(PORTAL).host) return servePortal(req, res);
  if (host === NEWS_HOST) return res.setHeader("Content-Type", "text/html").end("<title>Harbour news</title>");
  const to = upstream(host);
  if (!to) return res.writeHead(404).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  record(req, body.toString());
  const forward = http.request(
    { host: to.hostname, port: to.port, path: req.url, method: req.method, headers: req.headers },
    (reply) => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res).on("finish", () => answered.emit(functionIn(body.toString())));
    },
  );
  forward.on("error", () => res.writeHead(502).end());
  forward.end(body);
}

/** The live connection: passed through as it is. */
function upgrade(req, socket, head) {
  const to = upstream(req.headers.host.split(":")[0]);
  if (!to || network.down) return socket.destroy();
  live.add(socket);
  record(req, "");
  const forward = net.connect(Number(to.port), to.hostname, () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    forward.write(`${lines.join("\r\n")}\r\n\r\n`);
    forward.write(head);
    socket.pipe(forward).pipe(socket);
  });
  for (const end of [socket, forward]) {
    end.on("error", () => {});
    end.on("close", () => (live.delete(socket), socket.destroy(), forward.destroy()));
  }
}

const { spki, options } = certificate(WORK, "service", HOSTS);
const server = https.createServer(options, (req, res) => void serve(req, res));
server.on("upgrade", upgrade);
const address = await listen(server);
const routes = Object.fromEntries([
  ...HOSTS.map((host) => [host, address]),
  ...(providers ? SIGN_IN_HOSTS.map((host) => [host, providers.address]) : []),
]);
/** What the providers saw: the codes they mailed, the reports they got and the hosts the service asked for. */
export const seenByProviders = () => fetch(providers.proxy).then((reply) => reply.json());

// --- Browsers ----------------------------------------------------------------------

const browsers = [];
const stops = [];
const versions = [];

/** A new profile with the extension, and its popup open in a tab. */
export async function launch({ exe, extension = DIST }) {
  const dev = {
    exe,
    extension,
    bar: isFirefox(exe) ? "toolbar_____" : "1",
    profile: mkdtempSync(join(WORK, "profile-")),
  };
  await start(dev);
  versions.push(dev.version);
  return dev;
}

const chromiumOn = (dev) =>
  launchChromium({
    exe: dev.exe,
    profile: dev.profile,
    extension: dev.extension,
    viewport: { width: 1000, height: 800 },
    acceptDownloads: true,
    args: [
      // Chrome drops the extension's process to background priority while none of its
      // pages is in front, whatever --disable-renderer-backgrounding says. On a busy
      // computer its windows then take many seconds to open.
      "--disable-features=PMProcessPriorityPolicy",
      `--host-resolver-rules=${Object.entries(routes)
        .map(([host, to]) => `MAP ${host} ${to}`)
        .join(",")},MAP * ~NOTFOUND`,
      `--ignore-certificate-errors-spki-list=${[spki, providers?.spki].filter(Boolean).join(",")}`,
    ],
  });

let proxy;
/** Firefox reaches the same hosts, and no others, through a proxy: it has no resolver rules. */
async function firefoxOn(dev) {
  const extDir = join(WORK, "extension-firefox");
  const log = join(WORK, "firefox.log");
  stops.push(await prepareFirefoxExtension(DIST_FIREFOX, extDir, log, "firefox"));
  if (!proxy) {
    proxy = http.createServer();
    connectProxy(proxy, (host) => routes[host]);
    stops.push(() => (proxy.close(), proxy.closeAllConnections()));
  }
  const [host, port] = (proxy.listening ? `127.0.0.1:${proxy.address().port}` : await listen(proxy)).split(":");
  const prefs = { "network.proxy.type": 1, "network.proxy.ssl": host, "network.proxy.ssl_port": Number(port) };
  const device = await launchFirefox({ label: "firefox", exe: dev.exe, work: WORK, extDir, log, prefs });
  return device;
}

/** Starts, or after `dev.ctx.close()` restarts, the browser on the device's profile. */
export async function start(dev) {
  const { ctx, bidi, id, version } = await (isFirefox(dev.exe) ? firefoxOn(dev) : chromiumOn(dev));
  browsers.push(ctx);
  ctx.setDefaultTimeout(20_000);
  await ctx.addInitScript(`globalThis.searchBookmarks = ${searchBookmarks}`);
  Object.assign(dev, {
    ctx,
    bidi,
    id,
    version,
    popupUrl: `${isFirefox(dev.exe) ? FIREFOX_EXTENSION_ORIGIN : `chrome-extension://${id}`}/popup.html`,
    portal: undefined,
    settings: undefined,
  });
  dev.popup = await ctx.newPage();
  await reopen(dev);
}

/** Runs `act` and returns the page it opens. */
export async function opens(dev, act) {
  const [page] = await Promise.all([dev.ctx.waitForEvent("page"), act()]);
  await page.waitForLoadState();
  return page;
}

export const reopen = (dev) => dev.popup.goto(dev.popupUrl);
export const shows = (page, text) => page.getByText(text).first().waitFor();

export async function authenticator(dev, credentials = []) {
  const cdp = await dev.ctx.newCDPSession(dev.portal);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  for (const credential of credentials) await cdp.send("WebAuthn.addCredential", { authenticatorId, credential });
  dev.passkeys = async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials;
}

/** Opts in from the popup and signs in at the portal it opens. */
export async function signIn(dev, passkeys) {
  dev.portal = await opens(dev, () => dev.popup.locator("#use-hosted").click());
  await authenticator(dev, passkeys);
  await dev.portal.getByRole("button", { name: "Sign in with a passkey" }).click();
  await dev.portal.getByRole("link", { name: "Devices" }).first().waitFor();
}

export async function visit(dev, name) {
  await dev.portal.getByRole("link", { name, exact: true }).first().click();
  await dev.portal.getByRole("heading", { name, exact: true, level: 1 }).waitFor();
}

export const act = (dev, name) => dev.portal.getByRole("button", { name, exact: true }).first().click();

/** Presses a handoff button and returns the extension window it opens. */
export const handoff = (dev, name) => opens(dev, () => act(dev, name));

/** Unlocks the open Vault, or refuses to, in the extension's window, and returns what the window showed. */
export async function answerUnlock(dev, answer) {
  const approval = await handoff(dev, "Unlock with Xenon");
  const asked = { url: approval.url(), text: await approval.locator("body").innerText() };
  const css = answer === "approve" ? "#approve:enabled" : "#deny";
  await approval.locator(css).waitFor();
  // The extension can close the window before the click is acknowledged. Closing it without a click
  // also counts as a refusal, so the button itself notes the click where the popup can read it.
  await approval.evaluate((button) => {
    const note = (event) => event.isTrusted && localStorage.setItem("e2eAnswer", button);
    document.querySelector(button).addEventListener("click", note, { capture: true, once: true });
  }, css);
  await approval
    .locator(css)
    .click()
    .catch((error) => {
      if (!/has been closed|no such frame/.test(error.message)) throw error;
    });
  if (answer === "approve") {
    await dev.portal.getByRole("button", { name: "Lock vault" }).waitFor();
  } else {
    await shows(dev.portal, "Cancelled in Xenon.");
    await shows(dev.portal, "Vault locked");
  }
  const noted = await dev.popup.evaluate(() => {
    const button = localStorage.getItem("e2eAnswer");
    localStorage.removeItem("e2eAnswer");
    return button;
  });
  if (noted !== css) throw new Error(`the unlock window closed without a click on ${answer}`);
  return asked;
}

/** Saves the kit shown in `page` and checks the saved copy. */
export async function saveKit(page, file) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#kit-download").click()]);
  await download.saveAs(file);
  const shown = await page.locator("#kit").textContent();
  await page.locator("#kit-saved").click();
  await page.locator("#kit-file").setInputFiles(file);
  await page.getByRole("button", { name: "Check", exact: true }).click();
  // A copy that doesn't match keeps the form.
  await page.locator("#kit-form").waitFor({ state: "detached" });
  return shown;
}

/** Opens the settings from the popup, which closes for the window they get. */
export async function settings(dev) {
  await dev.settings?.close();
  await reopen(dev);
  dev.settings = await opens(dev, () => dev.popup.getByRole("button", { name: "Settings" }).click());
  dev.popup = await dev.ctx.newPage();
  await dev.settings.locator("#disconnect").waitFor();
  await reopen(dev);
}

/** What the account's section says once it is loaded. */
export async function accountText(dev) {
  await dev.settings.locator("#replace-kit").waitFor();
  return dev.settings.locator("#account").textContent();
}

export async function disconnect(dev) {
  await settings(dev);
  await dev.settings.locator("#disconnect").click();
  await dev.settings.getByRole("button", { name: "Disconnect", exact: true }).last().click();
  await dev.settings.locator("#use-hosted").waitFor();
}

/** Turns a switch on in the settings and returns what it asks first. */
export async function turnOn(dev, name, answer) {
  const toggle = dev.settings.getByRole("switch", { name, exact: true });
  await toggle.click();
  const dialog = dev.settings.locator("dialog");
  const text = await dialog.innerText();
  await dialog.getByRole("button", { name: answer, exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await dev.settings.locator("#syncBookmarks:enabled").waitFor();
  return { text, on: await toggle.isChecked() };
}

export const addBookmark = (dev, bookmark) =>
  dev.popup.evaluate((details) => chrome.bookmarks.create(details), bookmark);
/** Resolves once this browser has `count` bookmarks of `url`; false when that never happens. */
export const has = (dev, url, count) =>
  dev.popup.evaluate(
    ([query, wanted]) =>
      new Promise((resolve) => {
        const look = async () => {
          const found = await searchBookmarks({ url: query });
          if (found.length === wanted) resolve(true);
        };
        const { onCreated, onRemoved, onChanged, onMoved } = chrome.bookmarks;
        for (const event of [onCreated, onRemoved, onChanged, onMoved]) event.addListener(look);
        AbortSignal.timeout(30_000).addEventListener("abort", () => resolve(false));
        void look();
      }),
    [url, count],
  );

/** Resolves once the folder called `title` holds exactly `titles` in this order; false, after printing what it holds, when that never happens. */
export async function holds(dev, title, titles) {
  const found = await dev.popup.evaluate(
    ([name, wanted]) =>
      new Promise((resolve) => {
        let last;
        const look = async () => {
          const [folder] = (await searchBookmarks({ title: name })).filter(({ url }) => !url);
          const inside = folder ? await chrome.bookmarks.getChildren(folder.id) : [];
          last = inside.map((item) => item.title);
          if (JSON.stringify(last) === JSON.stringify(wanted)) resolve(last);
        };
        const { onCreated, onRemoved, onMoved } = chrome.bookmarks;
        for (const event of [onCreated, onRemoved, onMoved]) event.addListener(look);
        AbortSignal.timeout(30_000).addEventListener("abort", () => resolve(last));
        void look();
      }),
    [title, titles],
  );
  const same = JSON.stringify(found) === JSON.stringify(titles);
  if (!same) console.log(`${title} holds ${JSON.stringify(found)}`);
  return same;
}

export async function restorePoints(dev) {
  await reopen(dev);
  await dev.popup.locator("#open-restore-points").click();
  await dev.popup.getByRole("button", { name: "Create restore point" }).waitFor();
}

/** Asks to join from the portal and returns the phrase to compare. */
export async function askToJoin(dev, name) {
  await visit(dev, "Devices");
  dev.window = await handoff(dev, "Add a device in Xenon");
  await dev.window.locator("#deviceName").fill(name);
  await dev.window.getByRole("button", { name: "Ask for approval" }).click();
  await dev.window.locator("svg.qr, .qr").first().waitFor();
  return dev.window.locator("#fingerprint").textContent();
}

/** The request as the connected device shows it. */
export async function pendingRequest(dev) {
  const card = dev.popup.locator(".auth-request").first();
  for (let i = 0; i < 10 && !(await card.isVisible()); i++) {
    await reopen(dev);
    await card.waitFor({ timeout: 2_000 }).catch(() => {});
  }
  const [phrase, keyCheck] = await card.locator("[data-xn-code-block]").allTextContents();
  return { card, phrase, keyCheck };
}

/** Adds a bookmark to the bookmarks bar, which has another ID in Firefox. */
export const addToBar = (dev, bookmark) => addBookmark(dev, { parentId: dev.bar, ...bookmark });

/** Runs a test, stops everything it started and ends the process. A failed run keeps a picture of every page. */
export async function play(suite, run) {
  try {
    await run();
    check("the run finished", true);
  } catch (err) {
    check("the run finished", false, String(err.stack ?? err));
    for (const [i, ctx] of browsers.entries()) {
      for (const [n, page] of ctx.pages().entries()) {
        const shot = join(tmpdir(), `xenonsync-hosted-e2e-${process.pid}-${i}-${n}.png`);
        await page.screenshot({ path: shot }).catch(() => {});
        console.log(`      ${page.url()} → ${shot}`);
      }
    }
  } finally {
    for (const ctx of browsers) await ctx.close().catch(() => {});
    for (const stop of stops) stop();
    server.close();
    server.closeAllConnections();
    rmSync(WORK, { recursive: true, force: true });
  }
  // The first two devices are the pair under test.
  process.exit(finish(suite, versions.slice(0, 2)) ? 1 : 0);
}
