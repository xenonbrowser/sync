// End-to-end test of Xenon Accounts from the installed UI: the built extension
// (dist/), the built account portal (web/dist) and a local Convex backend, in
// throwaway Chromium profiles. No request leaves this machine. The steps are in
// CONTRIBUTING.md.
//
//   XENON_SYNC_E2E_BROWSER      Chromium-based browser to run (required)
//   XENON_SYNC_E2E_CONVEX       the local backend (default http://127.0.0.1:3210)
//   XENON_SYNC_E2E_CONVEX_SITE  its HTTP actions (default http://127.0.0.1:3211)
import { execFileSync } from "child_process";
import { createHash, X509Certificate } from "crypto";
import { EventEmitter, once } from "events";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import http from "http";
import https from "https";
import net from "net";
import { tmpdir } from "os";
import { extname, join, resolve, sep } from "path";
import { deviceIdentity, launchChromium, privateWindow, searchBookmarks, setVersion } from "./chromium-device.mjs";

const BROWSER = process.env.XENON_SYNC_E2E_BROWSER;
const local = (raw) => {
  const url = new URL(raw);
  // It creates accounts, so it only ever talks to a local backend.
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error(`${raw} is not a local address`);
  return url;
};
const CONVEX = local(process.env.XENON_SYNC_E2E_CONVEX ?? "http://127.0.0.1:3210");
const CONVEX_SITE = local(process.env.XENON_SYNC_E2E_CONVEX_SITE ?? "http://127.0.0.1:3211");
const DIST = resolve(import.meta.dirname, "../dist");
const PORTAL_DIST = resolve(import.meta.dirname, "../../web/dist");
const PORTAL = "https://account.xenonbrowser.com";
// The two origins `pnpm run test:e2e:hosted` builds the extension and portal for.
const ACCOUNTS_HOST = "accounts.example.test";
const DEPLOYMENT_HOST = "deployment.example.test";
/** A site the user has open. */
const NEWS_HOST = "news.example.test";
const HOSTS = [new URL(PORTAL).host, ACCOUNTS_HOST, DEPLOYMENT_HOST, NEWS_HOST];

if (!BROWSER) {
  console.error("Set XENON_SYNC_E2E_BROWSER to a Chromium-based browser, e.g. /usr/bin/chromium.");
  process.exit(2);
}
for (const file of [join(DIST, "manifest.json"), join(PORTAL_DIST, "index.html")]) {
  if (!existsSync(file)) {
    console.error(`${file} is missing. Run this with \`pnpm run test:e2e:hosted\`, which builds it.`);
    process.exit(2);
  }
}

const WORK = mkdtempSync(join(tmpdir(), "xenonsync-hosted-e2e-"));
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
}

// --- One HTTPS server stands in for the portal and both service origins -----------

/** Every request to the service, the portal's own included. */
const requests = [];
const record = (req, body) =>
  requests.push({
    url: `${req.headers.host}${req.url}`,
    body,
    extension: (req.headers.origin ?? "").startsWith("chrome-extension:"),
  });
/** Emits the path of each function the backend has answered. */
const answered = new EventEmitter();
/** What the extension asked for since `from`. */
const fromExtension = (from = 0) =>
  requests
    .slice(from)
    .filter((request) => request.extension)
    .map(({ url, body }) => `${url} ${JSON.parse(body || "{}").path ?? ""}`);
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
      reply.pipe(res).on("finish", () => answered.emit(JSON.parse(body.toString() || "{}").path ?? "other"));
    },
  );
  forward.on("error", () => res.writeHead(502).end());
  forward.end(body);
}

/** The live connection: passed through as it is. */
function upgrade(req, socket, head) {
  const to = upstream(req.headers.host.split(":")[0]);
  if (!to) return socket.destroy();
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
    end.on("close", () => (socket.destroy(), forward.destroy()));
  }
}

execFileSync(
  "openssl",
  ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=xenon-e2e"].concat(
    ["-keyout", join(WORK, "key.pem"), "-out", join(WORK, "cert.pem")],
    ["-addext", `subjectAltName=${HOSTS.map((host) => `DNS:${host}`).join(",")}`],
  ),
  { stdio: "ignore" },
);
const cert = readFileSync(join(WORK, "cert.pem"));
const server = https.createServer(
  { cert, key: readFileSync(join(WORK, "key.pem")) },
  (req, res) => void serve(req, res),
);
server.on("upgrade", upgrade);
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const address = `127.0.0.1:${server.address().port}`;
const spki = createHash("sha256")
  .update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" }))
  .digest("base64");

// --- Browsers ----------------------------------------------------------------------

const browsers = [];

/** A new profile with the extension, and its popup open in a tab. */
async function launch(extension = DIST) {
  const dev = { extension, profile: mkdtempSync(join(WORK, "profile-")) };
  await start(dev);
  return dev;
}

/** Starts, or after `dev.ctx.close()` restarts, the browser on the device's profile. */
async function start(dev) {
  const { ctx, id } = await launchChromium({
    exe: BROWSER,
    profile: dev.profile,
    extension: dev.extension,
    viewport: { width: 1000, height: 800 },
    acceptDownloads: true,
    args: [
      // Chrome drops the extension's process to background priority while none of its
      // pages is in front, whatever --disable-renderer-backgrounding says. On a busy
      // computer its windows then take many seconds to open.
      "--disable-features=PMProcessPriorityPolicy",
      `--host-resolver-rules=${HOSTS.map((host) => `MAP ${host} ${address}`).join(",")},MAP * ~NOTFOUND`,
      `--ignore-certificate-errors-spki-list=${spki}`,
    ],
  });
  browsers.push(ctx);
  ctx.setDefaultTimeout(20_000);
  await ctx.addInitScript(`globalThis.searchBookmarks = ${searchBookmarks}`);
  Object.assign(dev, {
    ctx,
    id,
    popupUrl: `chrome-extension://${id}/popup.html`,
    portal: undefined,
    settings: undefined,
  });
  dev.popup = await ctx.newPage();
  await reopen(dev);
}

/** Runs `act` and returns the page it opens. */
async function opens(dev, act) {
  const [page] = await Promise.all([dev.ctx.waitForEvent("page"), act()]);
  await page.waitForLoadState();
  return page;
}

const reopen = (dev) => dev.popup.goto(dev.popupUrl);
const shows = (page, text) => page.getByText(text).first().waitFor();

async function authenticator(dev, credentials = []) {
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
async function signIn(dev, passkeys) {
  dev.portal = await opens(dev, () => dev.popup.locator("#use-hosted").click());
  await authenticator(dev, passkeys);
  await dev.portal.getByRole("button", { name: "Sign in with a passkey" }).click();
  await dev.portal.getByRole("link", { name: "Devices" }).first().waitFor();
}

async function visit(dev, name) {
  await dev.portal.getByRole("link", { name, exact: true }).first().click();
  await dev.portal.getByRole("heading", { name, exact: true, level: 1 }).waitFor();
}

const act = (dev, name) => dev.portal.getByRole("button", { name, exact: true }).first().click();

/** Presses a handoff button and returns the extension window it opens. */
const handoff = (dev, name) => opens(dev, () => act(dev, name));

async function answerUnlock(dev, answer) {
  const approval = await handoff(dev, "Unlock with Xenon");
  const button = approval.locator(answer === "approve" ? "#approve:enabled" : "#deny");
  // The extension can close the window before Playwright acknowledges the click.
  // Closing it without clicking also counts as a refusal, so observe the button itself.
  let clicked = false;
  await approval.exposeFunction("recordClick", () => {
    clicked = true;
  });
  await button.evaluate((el) => {
    el.addEventListener("click", (event) => event.isTrusted && window.recordClick(), { capture: true, once: true });
  });
  await Promise.all([
    approval.waitForEvent("close"),
    button.click().catch((error) => {
      if (!error.message.includes("Target page, context or browser has been closed")) throw error;
    }),
  ]);
  if (!clicked) throw new Error(`Unlock window closed without a click on ${answer}`);
  if (answer === "approve") {
    await dev.portal.getByRole("button", { name: "Lock vault" }).waitFor();
  } else {
    await dev.portal.getByText("Cancelled in Xenon.").waitFor();
    await dev.portal.getByText("Vault locked", { exact: true }).waitFor();
  }
}

/** Saves the kit shown in `page` and checks the saved copy. */
async function saveKit(page, file) {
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
async function settings(dev) {
  await dev.settings?.close();
  await reopen(dev);
  dev.settings = await opens(dev, () => dev.popup.getByRole("button", { name: "Settings" }).click());
  dev.popup = await dev.ctx.newPage();
  await dev.settings.locator("#disconnect").waitFor();
  await reopen(dev);
}

/** What the account's section says once it is loaded. */
async function accountText(dev) {
  await dev.settings.locator("#replace-kit").waitFor();
  return dev.settings.locator("#account").textContent();
}

async function disconnect(dev) {
  await settings(dev);
  await dev.settings.locator("#disconnect").click();
  await dev.settings.getByRole("button", { name: "Disconnect", exact: true }).last().click();
  await dev.settings.locator("#use-hosted").waitFor();
}

/** Turns a switch on in the settings and returns what it asks first. */
async function turnOn(dev, name, answer) {
  const toggle = dev.settings.getByRole("switch", { name, exact: true });
  await toggle.click();
  const dialog = dev.settings.locator("dialog");
  const text = await dialog.innerText();
  await dialog.getByRole("button", { name: answer, exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await dev.settings.locator("#syncBookmarks:enabled").waitFor();
  return { text, on: await toggle.isChecked() };
}

const addBookmark = (dev, bookmark) => dev.popup.evaluate((details) => chrome.bookmarks.create(details), bookmark);
/** Resolves once this browser has `count` bookmarks of `url`; false when that never happens. */
const has = (dev, url, count) =>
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

/** Resolves once the folder called `title` holds exactly `titles` in this order; false when that never happens. */
const holds = (dev, title, titles) =>
  dev.popup.evaluate(
    ([name, wanted]) =>
      new Promise((resolve) => {
        const look = async () => {
          const [found] = (await searchBookmarks({ title: name })).filter(({ url }) => !url);
          const inside = found ? await chrome.bookmarks.getChildren(found.id) : [];
          if (JSON.stringify(inside.map((item) => item.title)) === JSON.stringify(wanted)) resolve(true);
        };
        const { onCreated, onRemoved, onMoved } = chrome.bookmarks;
        for (const event of [onCreated, onRemoved, onMoved]) event.addListener(look);
        AbortSignal.timeout(30_000).addEventListener("abort", () => resolve(false));
        void look();
      }),
    [title, titles],
  );

async function restorePoints(dev) {
  await reopen(dev);
  await dev.popup.locator("#open-restore-points").click();
  await dev.popup.getByRole("button", { name: "Create restore point" }).waitFor();
}

/** Asks to join from the portal and returns the phrase to compare. */
async function askToJoin(dev, name) {
  await visit(dev, "Devices");
  dev.window = await handoff(dev, "Add a device in Xenon");
  await dev.window.locator("#deviceName").fill(name);
  await dev.window.getByRole("button", { name: "Ask for approval" }).click();
  await dev.window.locator("svg.qr, .qr").first().waitFor();
  return dev.window.locator("#fingerprint").textContent();
}

/** The request as the connected device shows it. */
async function pendingRequest(dev) {
  const card = dev.popup.locator(".auth-request").first();
  for (let i = 0; i < 10 && !(await card.isVisible()); i++) {
    await reopen(dev);
    await card.waitFor({ timeout: 2_000 }).catch(() => {});
  }
  const [phrase, keyCheck] = await card.locator("[data-xn-code-block]").allTextContents();
  return { card, phrase, keyCheck };
}

async function run() {
  // --- Before opting in ---
  // Browser A starts on an older version of the package, from the same place.
  const installed = join(WORK, "extension");
  cpSync(DIST, installed, { recursive: true });
  const { version } = JSON.parse(readFileSync(join(DIST, "manifest.json"), "utf8"));
  setVersion(installed, "0.0.1");
  const a = await launch(installed);
  await a.popup.locator("#use-hosted").waitFor();
  const portalFirst = await a.ctx.newPage();
  await portalFirst.goto(PORTAL);
  await portalFirst.getByRole("button", { name: "Sign in with a passkey" }).waitFor();
  await portalFirst.close();
  const early = fromExtension();
  check("no request from the extension before opting in", early.length === 0, early.join(", "));

  // --- Sign up with a passkey only, and set up ---
  a.portal = await opens(a, () => a.popup.locator("#use-hosted").click());
  await authenticator(a);
  await a.portal.getByRole("button", { name: "Create an account", exact: true }).click();
  await act(a, "Create with a passkey");
  await a.portal.getByRole("heading", { name: "Set up your first device" }).waitFor();
  a.window = await handoff(a, "Set up in Xenon");
  await a.window.locator("#deviceName").fill("Kitchen laptop");
  await a.window.getByRole("button", { name: "Set up" }).click();
  await a.window.locator("#kit").waitFor();
  const kits = [join(WORK, "kit-1.txt"), join(WORK, "kit-2.txt")];
  const kit = await saveKit(a.window, kits[0]);
  check("sign up with a passkey only, set up, and check the saved kit", true);
  await a.portal.getByRole("heading", { name: "Syncing is off" }).waitFor();
  check("the open portal shows the checked kit by itself", true);
  await a.portal.getByRole("button", { name: "Account", exact: true }).click();
  await a.portal.getByRole("menuitem", { name: "Account", exact: true }).click();
  await a.portal.getByRole("textbox", { name: "Name" }).fill("Weekend projects");
  await a.portal.getByRole("button", { name: "Save the name" }).click();
  await a.portal.getByRole("button", { name: "Account Weekend projects" }).waitFor();
  await a.portal.getByRole("button", { name: "Change the picture" }).click();
  await a.portal.getByRole("button", { name: "Rocket", exact: true }).click();
  await a.portal.getByRole("button", { name: "Remove the picture" }).waitFor();
  await reopen(a);
  await a.popup.locator("img.account-picture").waitFor();
  await a.popup.getByText("Weekend projects").waitFor();
  check("a name and picture chosen at the portal show in the extension", true);

  // --- A second profile: denied, cancelled, then approved ---
  const passkeys = await a.passkeys();
  const b = await launch();
  await signIn(b, passkeys);
  let phrase = await askToJoin(b, "Hallway tablet");
  let request = await pendingRequest(a);
  check("both browsers show the same phrase", request.phrase === phrase, `${phrase} / ${request.phrase}`);
  await request.card.getByRole("button", { name: "Deny" }).click();
  await shows(b.window, "The sign-in request was denied.");
  check("a denied request says so and leaves the browser out", true);
  await b.window.close();

  await askToJoin(b, "Hallway tablet");
  await b.window.locator("#cancel-pairing").click();
  await b.window.locator("#open-portal").waitFor();
  check("a cancelled request goes back to the first step", true);
  await b.window.close();

  phrase = await askToJoin(b, "Hallway tablet");
  for (;;) {
    request = await pendingRequest(a);
    if (request.phrase === phrase) break;
    // The cancelled request is still listed until it expires.
    await request.card.getByRole("button", { name: "Deny" }).click();
    await request.card.waitFor({ state: "detached" }).catch(() => {});
  }
  await request.card.getByRole("button", { name: "Approve" }).click();
  await b.window.locator("#key-check").waitFor();
  const keyCheck = await b.window.locator("#key-check").textContent();
  check("the key check matches", keyCheck === request.keyCheck, `${keyCheck} / ${request.keyCheck}`);
  await b.window.locator("#key-check-match").click();
  await shows(b.window, "Connected.");
  await b.window.close();
  await settings(a);
  check("each browser reads the other's name", (await accountText(a)).includes("Hallway tablet"));

  // --- Bookmarks that were there before ---
  const [shared, onlyA, onlyB] = ["shared", "kitchen", "study"].map((path) => `https://${path}.example.test/`);
  const folder = await addBookmark(a, { parentId: "1", title: "Tide tables" });
  await addBookmark(a, { parentId: folder.id, title: "Lighthouse", url: onlyA });
  await addBookmark(a, { parentId: "1", title: "Ferry times", url: shared });
  await addBookmark(b, { parentId: "1", title: "Ferry times", url: shared });
  await addBookmark(b, { parentId: "1", title: "Rowing club", url: onlyB });
  const sentAppends = () => fromExtension().filter((request) => request.endsWith("sync:append")).length;
  check("a browser that just joined sends none of its bookmarks", sentAppends() === 0);
  let asked = await turnOn(a, "Bookmarks", "Cancel");
  check("cancelling the merge leaves bookmarks off and sends nothing", !asked.on && sentAppends() === 0, asked.text);
  const uploaded = once(answered, "sync:append");
  asked = await turnOn(a, "Bookmarks", "Merge");
  check("the merge of a browser into an empty account starts", asked.on, asked.text);
  await uploaded;
  await settings(b);
  asked = await turnOn(b, "Bookmarks", "Merge");
  check("the merge names what is new on each side and what both have", asked.text.includes("In both: 1"), asked.text);
  check("both browsers end up with everything once", (await has(b, onlyA, 1)) && (await has(a, onlyB, 1)));
  check("a bookmark both had is not doubled", (await has(a, shared, 1)) && (await has(b, shared, 1)));

  // --- Tabs and Send Tab ---
  const news = await b.ctx.newPage();
  await news.goto(`https://${NEWS_HOST}/harbour`);
  for (const dev of [a, b]) {
    await settings(dev);
    asked = await turnOn(dev, "Tabs", "Share tabs");
    check("sharing tabs says how many are open", /Open now: \d+/.test(asked.text), asked.text);
  }
  const remote = a.popup.locator(".restore-item", { has: a.popup.locator(`[title="${news.url()}"]`) });
  for (let i = 0; i < 10 && !(await remote.isVisible()); i++) {
    await reopen(a);
    await remote.waitFor({ timeout: 2_000 }).catch(() => {});
  }
  const copy = await opens(a, () => remote.getByRole("button", { name: "Open a copy" }).click());
  check("another device's tab opens here as a copy", copy.url() === news.url(), copy.url());
  await copy.close();
  const { devices } = await a.popup.evaluate(() => chrome.runtime.sendMessage({ type: "LIST_SEND_TARGETS" }));
  const sentUrl = `https://${NEWS_HOST}/sent`;
  const [received, result] = await Promise.all([
    b.ctx.waitForEvent("page", { predicate: (page) => page.waitForURL(sentUrl).then(() => true) }).catch(() => {}),
    a.popup.evaluate((message) => chrome.runtime.sendMessage({ type: "SEND_TAB", ...message }), {
      deviceId: devices[0].id,
      url: sentUrl,
    }),
  ]);
  check("a sent tab opens in the other browser", !!received && result.delivered === true, JSON.stringify(result));
  await received?.close();
  // A browser drops a suggested shortcut it uses itself.
  const commands = await a.popup.evaluate(() => chrome.commands.getAll());
  check(
    "the browser accepts the shortcut that sends a tab",
    commands.some(({ name, shortcut }) => name === "send-tab" && shortcut),
    JSON.stringify(commands),
  );

  // --- A private window stays private ---
  const [openUrl, privateUrl] = ["open", "private"].map((path) => `https://${NEWS_HOST}/${path}`);
  const hidden = await privateWindow(a.ctx, a.popup, privateUrl);
  check(
    "the extension has no access to a private window and does not see it",
    hidden.open && !hidden.allowed && !hidden.seen,
    JSON.stringify(hidden),
  );
  // Opened after it, so once this one is listed the private one would be too.
  const plain = await a.ctx.newPage();
  await plain.goto(openUrl);
  const listed = b.popup.locator(".restore-item .item-title");
  for (let i = 0; i < 10 && !(await b.popup.locator(`[title="${openUrl}"]`).count()); i++) {
    await reopen(b);
    await b.popup
      .locator(`[title="${openUrl}"]`)
      .first()
      .waitFor({ timeout: 2_000 })
      .catch(() => {});
  }
  const urls = await listed.evaluateAll((items) => items.map((item) => item.title));
  check(
    "the other browser lists a normal tab and not the private one",
    urls.includes(openUrl) && !urls.includes(privateUrl),
    urls.join(", "),
  );
  await plain.close();

  // --- An update keeps this browser's place in the account ---
  const before = { id: a.id, ...(await deviceIdentity(a.popup)) };
  await a.ctx.close();
  setVersion(installed, version);
  await start(a);
  const after = { id: a.id, ...(await deviceIdentity(a.popup)) };
  const running = await a.popup.evaluate(() => chrome.runtime.getManifest().version);
  check(
    "an updated extension is the same device with the same keys",
    running === version && !!before.deviceId && !!before.hostedKeys && JSON.stringify(after) === JSON.stringify(before),
    `${before.deviceId} on 0.0.1, ${after.deviceId} on ${running}`,
  );
  const updated = "https://updated.example.test/";
  await addBookmark(b, { parentId: "1", title: "Pilot book", url: updated });
  check("it keeps syncing without signing in again", await has(a, updated, 1));
  await settings(a);
  await a.settings.locator("#replace-kit").waitFor();
  check(
    "the account lists no third device",
    (await a.settings.getByRole("button", { name: /^Remove / }).count()) === 1,
  );

  // --- Backup and restore ---
  await restorePoints(a);
  await a.popup.getByRole("button", { name: "Create restore point" }).click();
  const manual = (dev) => dev.popup.locator("ul.restore-points li", { hasText: "Manual" }).first();
  await manual(a).getByRole("button").first().waitFor();
  await b.popup.evaluate(
    (url) => chrome.bookmarks.search({ url }).then(([found]) => chrome.bookmarks.remove(found.id)),
    onlyA,
  );
  check("a deletion reaches the other browser", await has(a, onlyA, 0));
  await restorePoints(b);
  await manual(b).getByRole("button", { name: "Restore" }).click();
  await b.popup.getByRole("button", { name: "Preview" }).click();
  await b.popup.locator("button:enabled", { hasText: /^Restore$/ }).click();
  await b.popup.locator("#modal-confirm").click();
  await b.popup.getByText("Done.", { exact: true }).waitFor();
  check("the other browser's backup restores on both", (await has(b, onlyA, 1)) && (await has(a, onlyA, 1)));

  // --- The portal's Vault through the extension ---
  await visit(b, "Vault");
  await answerUnlock(b, "approve");
  check("the Vault opens only after approval in the extension", true);
  await b.portal.getByText("Rowing club").first().waitFor();
  const fromPortal = "https://portal.example.test/";
  await act(b, "Add bookmark");
  await b.portal.locator("#hosted-item-title").fill("Harbour master");
  await b.portal.locator("#hosted-item-url").fill(fromPortal);
  await act(b, "Save");
  await b.portal.getByText("Harbour master").first().waitFor();
  check(
    "a bookmark added at the portal reaches both browsers",
    (await has(b, fromPortal, 1)) && (await has(a, fromPortal, 1)),
  );
  const slipway = "https://slipway.example.test/";
  await b.portal.getByRole("button", { name: /^All bookmarks/ }).click();
  await addBookmark(a, { title: "Slipway", url: slipway });
  check("a bookmark added in one browser reaches the other", await has(b, slipway, 1));
  await b.portal.getByText("Slipway").first().waitFor();
  check("a bookmark added in the other browser appears in the open Vault", true);
  const left = async (urls) => {
    const found = [a, b].flatMap((dev, i) =>
      urls.map(async (url) => ((await has(dev, url, 0)) ? [] : [`${"AB"[i]} still has ${url}`])),
    );
    return (await Promise.all(found)).flat().join(", ");
  };
  const pick = async (first, ...more) => {
    await b.portal.getByRole("button", { name: /^All bookmarks/ }).click();
    // A click on a row ends the selection before it.
    await b.portal.getByRole("row", { name: first }).click();
    for (const title of more) await b.portal.getByRole("checkbox", { name: `Select ${title}` }).click();
  };
  await pick("Harbour master", "Slipway");
  await act(b, "Move to…");
  await b.portal.getByRole("combobox", { name: "Folder" }).click();
  await b.portal.getByRole("option", { name: /Tide tables$/ }).click();
  await act(b, "Move");
  await b.portal.getByText("Moved to Tide tables.").waitFor();
  check(
    "bookmarks moved together at the portal keep their order in both browsers",
    (await holds(b, folder.title, ["Lighthouse", "Harbour master", "Slipway"])) &&
      (await holds(a, folder.title, ["Lighthouse", "Harbour master", "Slipway"])),
  );

  // --- One folder of a restore point, from the timeline ---
  await restorePoints(a);
  await a.popup.getByRole("button", { name: "Create restore point" }).click();
  await a.popup.locator("ul.restore-points li", { hasText: "Manual" }).nth(1).getByRole("button").first().waitFor();
  await pick("Lighthouse", "Harbour master", "Ferry times");
  await act(b, "Delete");
  await act(b, "Remove");
  const kept = await left([onlyA, fromPortal, shared]);
  check("bookmarks deleted together at the portal go from both browsers", kept === "", kept);
  await visit(b, "Backups");
  await b.portal.getByText("3 deleted").waitFor();
  await b.portal.getByText("Ferry times").waitFor();
  const restore = await handoff(b, "Restore Tide tables in Xenon");
  await restore.locator("button:enabled", { hasText: /^Restore$/ }).click();
  await restore.locator("#modal-confirm").click();
  await restore.getByText("Done.", { exact: true }).waitFor();
  check(
    "one folder comes back in both browsers and the rest stays as it is",
    (await holds(b, folder.title, ["Lighthouse", "Harbour master", "Slipway"])) &&
      (await holds(a, folder.title, ["Lighthouse", "Harbour master", "Slipway"])) &&
      (await left([shared])) === "",
  );
  await visit(b, "Overview");
  await b.portal.getByRole("heading", { name: "Everything is in sync" }).waitFor();
  const orbit = b.portal.getByRole("list", { name: "Devices", exact: true });
  await orbit.getByText("Online").nth(1).waitFor();
  check("Overview shows both browsers online, named and in sync", await orbit.getByText("Hallway tablet").isVisible());
  await visit(b, "Devices");
  await act(b, "Rename Hallway tablet");
  await b.portal.locator("#hosted-device-name").fill("Study tablet");
  await act(b, "Save");
  await b.portal.getByRole("button", { name: "Rename Study tablet" }).waitFor();
  await settings(a);
  check("a rename at the portal reaches the other browser", (await accountText(a)).includes("Study tablet"));
  await b.portal.reload();
  await visit(b, "Devices");
  await b.portal.getByText("Device 1").waitFor();
  check("leaving the page locks the Vault", (await b.portal.getByText("Study tablet").count()) === 0);
  await visit(b, "Vault");
  await answerUnlock(b, "deny");
  check("a refused unlock leaves the Vault locked", true);

  // --- Export ---
  const [exported] = await Promise.all([
    a.settings.waitForEvent("download"),
    a.settings.locator("#export-account").click(),
  ]);
  const exportFile = join(WORK, "export.json");
  await exported.saveAs(exportFile);
  const content = readFileSync(exportFile, "utf8");
  check("the export names the devices", content.includes("Kitchen laptop") && content.includes("Study tablet"));
  check("the export holds the bookmarks", content.includes("Rowing club") && content.includes(onlyA));

  // --- Removal takes access away and changes the keys ---
  await a.settings.getByRole("button", { name: "Remove Study tablet" }).click();
  await a.settings.getByRole("button", { name: "Remove", exact: true }).click();
  await a.settings.locator("#kit").waitFor();
  const kit2 = await saveKit(a.settings, kits[1]);
  check("removing a browser changes the keys and the kit", kit2 !== kit);
  await reopen(b);
  await shows(b.popup, "This browser no longer has access to the account.");
  check("the removed browser says it lost access", true);

  // --- Every browser gone: the kit brings the account back ---
  await disconnect(b);
  await disconnect(a);
  const quiet = requests.length;
  await reopen(a);
  await a.popup.locator("#use-hosted").waitFor();
  const late = fromExtension(quiet);
  check("nothing is sent after disconnecting", late.length === 0, late.join(", "));

  const c = await launch();
  await signIn(c, passkeys);
  await visit(c, "Overview");
  c.window = await handoff(c, "Recover in Xenon");
  await c.window.locator("#kit-file").setInputFiles(kits[0]);
  await c.window.locator("#deviceName").fill("Attic desktop");
  await c.window.getByRole("button", { name: "Recover", exact: true }).click();
  await c.window.locator('#status[data-xn-tone="error"]').waitFor();
  check("the replaced kit no longer works", !(await c.window.locator("#kit").isVisible()));
  await c.window.locator("#kit-file").setInputFiles(kits[1]);
  await c.window.getByRole("button", { name: "Recover", exact: true }).click();
  await c.window.locator("#kit").waitFor();
  const kit3 = await saveKit(c.window, join(WORK, "kit-3.txt"));
  check("the current kit recovers the account on a new browser", kit3 !== kit2);

  // --- What the service got to see ---
  const codes = [kit, kit2, kit3].map((text) => /^Code: (.+)$/m.exec(text)[1]);
  const secrets = [
    "Kitchen laptop,Hallway tablet,Study tablet,Attic desktop".split(","),
    "Tide tables,Lighthouse,Ferry times,Rowing club,Harbour master,Harbour news,Slipway,Pilot book".split(","),
    [shared, onlyA, onlyB, fromPortal, updated, news.url()].map((url) => new URL(url).host),
    codes,
    codes.map((code) => code.replace(/[ -]/g, "")),
  ].flat();
  const sent = requests.map(({ url, body }) => url + body).join("\n");
  const leaked = secrets.filter((secret) => sent.includes(secret));
  const mine = fromExtension().length;
  check(
    `no kit, device name, bookmark or tab in ${requests.length} requests, ${mine} of them from the extension`,
    mine > 0 && leaked.length === 0,
    leaked.join(", "),
  );
}

try {
  await run();
} catch (err) {
  check("the run finished", false, String(err.stack ?? err));
  for (const [i, ctx] of browsers.entries()) {
    for (const [n, page] of ctx.pages().entries()) {
      const shot = join(tmpdir(), `xenonsync-hosted-e2e-${i}-${n}.png`);
      await page.screenshot({ path: shot }).catch(() => {});
      console.log(`      ${page.url()} → ${shot}`);
    }
  }
} finally {
  for (const ctx of browsers) await ctx.close().catch(() => {});
  server.close();
  server.closeAllConnections();
  rmSync(WORK, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
