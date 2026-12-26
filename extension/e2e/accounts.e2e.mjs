// End-to-end test of what surrounds syncing in a Xenon Account, with two browsers: signing up and in with every
// method, edits made without a connection, the portal's Vault, a browser that is removed, and deleting the account.
// Device B can be Firefox. hosted-backend.mjs starts the service and its providers, on Linux.
//
//   XENON_SYNC_E2E_BROWSER    Chromium-based browser for device A (required)
//   XENON_SYNC_E2E_BROWSER_B  browser for device B, whose portal Vault is under test (default: the same)
import { randomInt } from "crypto";
import { cpSync } from "fs";
import { join } from "path";
import { deviceIdentity, privateWindow } from "./chromium-device.mjs";
import { firefoxPrivateWindow } from "./firefox-device.mjs";
import {
  accountText,
  act,
  addToBar,
  answerUnlock,
  askToJoin,
  authenticator,
  browsersFrom,
  disconnect,
  DIST,
  handoff,
  has,
  launch,
  network,
  NEWS_HOST,
  opens,
  pendingRequest,
  play,
  PORTAL,
  reopen,
  requests,
  saveKit,
  seenByProviders,
  settings,
  shows,
  turnOn,
  visit,
  WORK,
} from "./hosted-harness.mjs";
import { OUTAGE } from "./providers.mjs";
import { check } from "./results.mjs";

const [BROWSER_A, BROWSER_B] = browsersFrom("XENON_SYNC_E2E_BROWSER", "XENON_SYNC_E2E_BROWSER_B");
const RUN = String(randomInt(1e8, 1e9));
const EMAIL = `keeper-${RUN}@example.test`;
const PASSKEY_EMAIL = `passkey-${RUN}@example.test`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Asks again until `look` finds something. */
async function until(look, timeout = 60_000) {
  for (const deadline = Date.now() + timeout; ; await sleep(500)) {
    const found = await look();
    if (found || Date.now() > deadline) return found;
  }
}

/** Runs in the portal page: keeps every message the extension and the page exchange. */
const recordBridge = `globalThis.bridgeLog = [];
  addEventListener("message", ({ data }) => data?.channel === "xenon-account-handoff" && bridgeLog.push(data));`;
/** The replies of the extension in this page so far, of these types. */
const replies = (dev, ...types) =>
  dev.portal.evaluate((wanted) => bridgeLog.filter(({ type }) => wanted.includes(type)), types);
/** What a script in the portal page gets for a message of its own. */
const askBridge = (page, message) =>
  page.evaluate(
    (sent) =>
      new Promise((resolve) => {
        const nonce = crypto.randomUUID();
        addEventListener("message", ({ data }) => {
          if (data?.nonce === nonce && data.type !== sent.type) resolve(data);
        });
        postMessage({ channel: "xenon-account-handoff", v: 1, nonce, ...sent }, location.origin);
        setTimeout(() => resolve(null), 5_000);
      }),
    message,
  );

/** Continues with a provider from the sign-in page, as `identity` or, without one, cancelling there. */
async function continueWith(dev, provider, identity) {
  await act(dev, `Continue with ${provider}`);
  const field = dev.portal.getByRole("textbox", { name: "Identity" });
  await field.waitFor();
  if (identity) await field.fill(identity);
  await act(dev, identity ? "Continue" : "Cancel");
}

const codesFor = async (address) => (await seenByProviders()).mails.filter(({ to }) => to === address);
/** Gets a code by email in the form `prefix` and enters it. */
async function enterCode(dev, prefix, address = EMAIL) {
  const before = (await codesFor(address)).length;
  await dev.portal.locator(`#${prefix}-email`).fill(address);
  await act(dev, "Send code");
  const { code } = await until(async () => (await codesFor(address))[before], 20_000);
  await dev.portal.locator(`#${prefix}-code`).fill(code);
  await act(dev, "Verify");
}

/** The email address as Security shows it: "Attached" or "None". */
async function emailState(dev) {
  await visit(dev, "Security");
  const row = dev.portal.getByRole("list", { name: "Email" }).first();
  return (await row.innerText()).replace("Email address", "").trim();
}

async function signOut(dev) {
  await act(dev, "Account");
  await dev.portal.getByRole("menuitem", { name: "Log out" }).click();
  await shows(dev.portal, "You signed out.");
}

const firstDevice = (dev) => dev.portal.getByRole("heading", { name: "Set up your first device" }).waitFor();

/** Opens the Vault with the extension's approval and returns its session. */
async function unlock(dev) {
  await visit(dev, "Vault");
  const asked = await answerUnlock(dev, "approve");
  const [{ sessionId }] = (await replies(dev, "vault.unlocked")).slice(-1);
  return { sessionId, asked };
}

/** What the bookmarks bar holds, whatever the order. */
const barOf = async (dev) => {
  const items = await dev.popup.evaluate((bar) => chrome.bookmarks.getChildren(bar), dev.bar);
  const titles = items.map(({ title }) => title);
  return titles.sort().join(" | ");
};
const bookmarkId = (dev, url) =>
  dev.popup.evaluate((wanted) => chrome.bookmarks.search({ url: wanted }).then(([found]) => found?.id), url);
/** Whether the folder or bookmark called `title` gets to both browsers. */
const titled = (devs, title) =>
  until(async () => {
    const found = await Promise.all(
      devs.map((dev) => dev.popup.evaluate((name) => chrome.bookmarks.search({ title: name }), title)),
    );
    return found.every((items) => items.length === 1);
  }, 30_000);

/** Whether `dev` lists the tab `url` of another device. */
async function listsTab(dev, url) {
  return until(async () => {
    await reopen(dev);
    await dev.popup.locator(".restore-item").first().waitFor({ timeout: 2_000 }).catch(() => {}); // prettier-ignore
    return (await dev.popup.locator(`[title="${url}"]`).count()) > 0;
  }, 30_000);
}

/** Every string in a value, however deep, that is long enough to be a key. */
const strings = (value) =>
  typeof value === "string"
    ? value.length >= 16
      ? [value]
      : []
    : value && typeof value === "object"
      ? Object.values(value).flatMap(strings)
      : [];

/** All a script in the page could read: what it stores, shows and was sent. In Chromium, its whole memory too. */
async function pageContents(dev) {
  const page = await dev.portal.evaluate(async () =>
    JSON.stringify([
      { ...localStorage },
      { ...sessionStorage },
      document.cookie,
      await indexedDB.databases(),
      await caches.keys(),
      document.documentElement.outerHTML,
      bridgeLog,
    ]),
  );
  if (dev.bidi) return page;
  const cdp = await dev.ctx.newCDPSession(dev.portal);
  const heap = [];
  cdp.on("HeapProfiler.addHeapSnapshotChunk", ({ chunk }) => heap.push(chunk));
  await cdp.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
  await cdp.detach();
  return page + heap.join("");
}

async function run() {
  // --- Every way to sign up ---
  const a = await launch({ exe: BROWSER_A });
  a.portal = await opens(a, () => a.popup.locator("#use-hosted").click());
  await continueWith(a, "GitHub");
  await shows(a.portal, "Sign-in was cancelled.");
  check("cancelling at a provider says so and signs nobody in", true);
  await continueWith(a, "GitHub", OUTAGE);
  await shows(a.portal, "Couldn't complete sign-in. Try again.");
  check("a provider that is down says so and leaves the other methods", true);
  for (const provider of ["Apple", "Google"]) {
    await act(a, "Create an account");
    await continueWith(a, provider, `${provider}-${RUN}`);
    await firstDevice(a);
    const email = await emailState(a);
    check(`sign up with ${provider} and no email address`, email.startsWith("None"), email);
    await signOut(a);
  }
  await authenticator(a);
  await act(a, "Create an account");
  await act(a, "Create with a passkey");
  await firstDevice(a);
  await enterCode(a, "attach", PASSKEY_EMAIL);
  await a.portal.locator("#attach-code").waitFor({ state: "detached" });
  let email = await emailState(a);
  check("sign up with a passkey and attach the email address it asks for", email.startsWith("Attached"), email);
  await signOut(a);
  await act(a, "Create an account");
  await continueWith(a, "GitHub", RUN);
  await firstDevice(a);
  await visit(a, "Security");
  await act(a, "Add an email address");
  await enterCode(a, "security-email");
  await shows(a.portal, "Email address saved.");
  email = await emailState(a);
  check("sign up with GitHub and attach an email address later", email.startsWith("Attached"), email);

  await visit(a, "Overview");
  a.window = await handoff(a, "Set up in Xenon");
  await a.window.locator("#deviceName").fill("Kitchen laptop");
  await a.window.getByRole("button", { name: "Set up" }).click();
  const kits = [await saveKit(a.window, join(WORK, "kit-1.txt"))];

  // --- The second browser signs in with the address and is approved ---
  // A copy has an ID of its own in Chromium, so the requests of the two extensions differ.
  const copy = join(WORK, "extension-b");
  cpSync(DIST, copy, { recursive: true });
  const b = await launch({ exe: BROWSER_B, extension: copy });
  const fromB = (from = 0) => requests.slice(from).filter(({ extension }) => b.popupUrl.startsWith(`${extension}/`));
  await b.ctx.addInitScript(recordBridge);
  check("the second browser's extension sends nothing before it opts in", fromB().length === 0);
  b.portal = await opens(b, () => b.popup.locator("#use-hosted").click());
  await act(b, "Sign in with an email code");
  await enterCode(b, "sign-in");
  await b.portal.getByRole("link", { name: "Devices" }).first().waitFor();
  check("sign in with an email code", true);
  const phrase = await askToJoin(b, "Hallway tablet");
  const request = await pendingRequest(a);
  await request.card.getByRole("button", { name: "Approve" }).click();
  await b.window.locator("#key-check").waitFor();
  const keyCheck = await b.window.locator("#key-check").textContent();
  check("both browsers show the same phrase and key check", request.phrase === phrase && request.keyCheck === keyCheck);
  await b.window.locator("#key-check-match").click();
  await shows(b.window, "Connected.");
  await b.window.close();

  // --- Edits in both directions ---
  const url = (name) => `https://${name}.example.test/`;
  await addToBar(a, { title: "Ferry times", url: url("ferry") });
  await addToBar(a, { title: "Lighthouse", url: url("lighthouse") });
  await settings(a);
  await turnOn(a, "Bookmarks", "Merge");
  await settings(b);
  await turnOn(b, "Bookmarks", "Merge");
  check("a bookmark of the first browser reaches the second", await has(b, url("ferry"), 1));
  await addToBar(b, { title: "Rowing club", url: url("rowing") });
  check("a bookmark of the second browser reaches the first", await has(a, url("rowing"), 1));

  // --- Edits on both sides without a connection ---
  network.set(true);
  const [ferryA, lighthouseA] = [await bookmarkId(a, url("ferry")), await bookmarkId(a, url("lighthouse"))];
  const [ferryB, rowingB] = [await bookmarkId(b, url("ferry")), await bookmarkId(b, url("rowing"))];
  const rename = (dev, id, title) =>
    dev.popup.evaluate(([item, name]) => chrome.bookmarks.update(item, { title: name }), [id, title]);
  const remove = (dev, id) => dev.popup.evaluate((item) => chrome.bookmarks.remove(item), id);
  await rename(a, ferryA, "Ferry times, winter");
  await addToBar(a, { title: "Slipway", url: url("slipway") });
  await remove(a, lighthouseA);
  await rename(b, ferryB, "Ferry times, summer");
  await addToBar(b, { title: "Pilot book", url: url("pilot") });
  await rename(b, rowingB, "Rowing club, boathouse");
  await sleep(3_000);
  check(
    "an edit made without a connection stays in its browser",
    (await has(b, url("slipway"), 0)) && (await has(a, url("pilot"), 0)) && (await has(b, url("lighthouse"), 1)),
  );
  network.set(false);
  // Two that were added to the same place at once may be in another order (docs/limitations.md).
  const [winter, summer] = ["winter", "summer"].map((season) =>
    [`Ferry times, ${season}`, "Pilot book", "Rowing club, boathouse", "Slipway"].join(" | "),
  );
  const agreed = await until(async () => {
    for (const dev of [a, b]) await dev.popup.evaluate(() => chrome.runtime.sendMessage({ type: "SYNC_NOW" }));
    const [inA, inB] = [await barOf(a), await barOf(b)];
    return inA === inB && [winter, summer].includes(inA);
  }, 90_000);
  check("once connected again, both browsers have every edit once", agreed, `${await barOf(a)} / ${await barOf(b)}`);

  // --- Tabs, and a private window ---
  for (const dev of [a, b]) {
    await settings(dev);
    await turnOn(dev, "Tabs", "Share tabs");
  }
  const site = (path) => `https://${NEWS_HOST}/${path}`;
  const hidden = b.bidi
    ? await firefoxPrivateWindow(b.bidi, b.popup, site("private"))
    : await privateWindow(b.ctx, b.popup, site("private"));
  check(
    "the second browser's extension does not see a private window",
    hidden.open && !hidden.allowed && !hidden.seen,
    JSON.stringify(hidden),
  );
  for (const [dev, path] of [[a, "harbour"], [b, "tides"]]) await (await dev.ctx.newPage()).goto(site(path)); // prettier-ignore
  check("a tab of the second browser is listed in the first", await listsTab(a, site("tides")));
  check("a tab of the first browser is listed in the second", await listsTab(b, site("harbour")));
  check("a private tab is not listed", (await a.popup.locator(`[title="${site("private")}"]`).count()) === 0);
  await hidden.close?.();

  // --- The Vault stays closed until the extension's own window says yes ---
  await visit(b, "Vault");
  await answerUnlock(b, "deny");
  const got = await replies(b, "vault.unlocked", "vault.snapshot", "vault.changed", "vault.pointList", "vault.iconSet");
  const guess = await askBridge(b.portal, { type: "vault.read", sessionId: crypto.randomUUID() });
  check(
    "a declined unlock gives the page no item",
    got.length === 0 && guess?.code === "locked" && (await b.portal.getByText("Rowing club").count()) === 0,
    JSON.stringify([got.map(({ type }) => type), guess]),
  );
  // The extension ignores the page for ten seconds after that.
  await sleep(10_500);
  let { sessionId, asked } = await unlock(b);
  check(
    "the unlock is approved in a window of the extension that names the portal",
    /^(chrome|moz)-extension:.*portal-approve\.html/.test(asked.url) && asked.text.includes(PORTAL),
    asked.url,
  );
  await b.portal.getByRole("button", { name: "All bookmarks" }).click();
  await shows(b.portal, "Rowing club, boathouse");

  // --- Viewing and editing there ---
  const { snapshot } = await askBridge(b.portal, { type: "vault.read", sessionId });
  const bar = snapshot.folders.find(({ builtIn, id }) => builtIn && snapshot.bookmarks.some((x) => x.parent === id));
  await b.portal.getByRole("button", { name: bar.title }).first().click();
  await act(b, "Add folder");
  await b.portal.locator("#hosted-item-title").fill("Tide tables");
  await act(b, "Save");
  check("a folder made at the portal gets to both browsers", await titled([a, b], "Tide tables"));
  await b.portal.getByRole("row", { name: "Tide tables" }).first().click();
  await act(b, "Rename folder");
  await b.portal.locator("#hosted-item-title").fill("Moon phases");
  await act(b, "Save");
  check("a folder renamed at the portal changes in both browsers", await titled([a, b], "Moon phases"));
  await b.portal.getByRole("button", { name: "All bookmarks" }).click();
  await b.portal.getByRole("row", { name: "Rowing club" }).first().click();
  await act(b, "Edit bookmark");
  await b.portal.locator("#hosted-item-title").fill("Rowing club, jetty");
  await act(b, "Save");
  check("a bookmark renamed at the portal changes in both browsers", await titled([a, b], "Rowing club, jetty"));
  await act(b, "Clear");
  check(
    "the Vault holds the names of both devices",
    snapshot.devices.map(({ name }) => name).sort().join() === "Hallway tablet,Kitchen laptop", // prettier-ignore
  );
  await visit(b, "Devices");
  await act(b, "Rename Hallway tablet");
  await b.portal.locator("#hosted-device-name").fill("Study tablet");
  await act(b, "Save");
  await b.portal.getByRole("button", { name: "Rename Study tablet" }).waitFor();
  await settings(a);
  check("a device renamed at the portal has its new name in the other browser", (await accountText(a)).includes("Study tablet")); // prettier-ignore

  // --- Addresses that are no web page ---
  await visit(b, "Vault");
  await act(b, "Add bookmark");
  await b.portal.locator("#hosted-item-title").fill("Trap");
  await b.portal.locator("#hosted-item-url").fill("javascript:alert(1)");
  await act(b, "Save");
  await shows(b.portal, "Enter a valid http:// or https:// URL.");
  await act(b, "Cancel");
  const create = (address) => ({
    type: "vault.mutate",
    sessionId,
    mutation: { op: "bookmark.create", title: "Trap", url: address, parentId: bar.id },
  });
  const refused = [];
  for (const address of ["javascript:alert(1)", "data:text/html,x", "file:///etc/hosts", "chrome://settings/"])
    refused.push((await askBridge(b.portal, create(address)))?.code);
  // The same message with a web page works, so the address is what was refused.
  const accepted = await askBridge(b.portal, create(url("chandlery")));
  check(
    "the portal and the extension refuse a bookmark that is no web page",
    refused.every((code) => code === "invalid") && accepted?.type === "vault.mutated" && (await titled([a, b], "Trap")),
    JSON.stringify([refused, accepted?.type]),
  );

  // --- What the page got to see ---
  const { accountKey, hostedKeys } = await deviceIdentity(b.popup);
  const keys = strings(JSON.parse(hostedKeys)).concat(accountKey);
  const codeOf = (kit) => /^Code: (.+)$/m.exec(kit)[1];
  const contents = await pageContents(b);
  check(
    "no key and no recovery code is in the open Vault's page",
    keys.length > 0 &&
      contents.includes("Moon phases") &&
      ![...keys, codeOf(kits[0])].some((key) => contents.includes(key)),
    `${keys.length} keys`,
  );

  // --- What locks it ---
  const answersLocked = async (id) =>
    (await askBridge(b.portal, { type: "vault.read", sessionId: id }))?.code === "locked";
  check("the open session answers its own tab", !(await answersLocked(sessionId)));
  const beside = await b.ctx.newPage();
  await beside.goto(PORTAL);
  const other = async () => (await askBridge(beside, { type: "vault.read", sessionId }))?.code;
  check("another tab of the portal can't use the session", (await other()) === "locked");
  await b.portal.goto(site("away"));
  await b.portal.goto(PORTAL);
  await b.portal.getByRole("link", { name: "Vault" }).first().waitFor();
  check("leaving the portal's origin locks the Vault", await answersLocked(sessionId));
  ({ sessionId } = await unlock(b));
  await signOut(b);
  check("signing out locks the Vault", await answersLocked(sessionId));
  await continueWith(b, "GitHub", RUN);
  await b.portal.getByRole("link", { name: "Vault" }).first().waitFor();
  check("GitHub signs in to the account it made", true);
  // Nobody can ask for a closed tab's session. What shows that the extension noticed is its window for that tab:
  // one call, `revokeTab`, closes it and ends the session, which bridge.test.ts checks.
  await visit(b, "Vault");
  const waiting = (await handoff(b, "Unlock with Xenon")).url();
  const windowOpen = () =>
    b.popup.evaluate((url) => chrome.tabs.query({}).then((tabs) => tabs.some((tab) => tab.url === url)), waiting);
  const wasOpen = await windowOpen();
  await b.portal.close();
  check(
    "closing the tab ends the approval it was waiting for",
    wasOpen && (await until(async () => !(await windowOpen()), 10_000)),
  );

  // --- A removed browser ---
  await settings(a);
  await a.settings.getByRole("button", { name: "Remove Study tablet" }).click();
  await a.settings.getByRole("button", { name: "Remove", exact: true }).click();
  await a.settings.locator("#kit").waitFor();
  kits.push(await saveKit(a.settings, join(WORK, "kit-2.txt")));
  await reopen(b);
  await shows(b.popup, "This browser no longer has access to the account.");
  await addToBar(a, { title: "Night watch", url: url("watch") });
  await sleep(3_000);
  check("a removed browser says so and gets nothing more", await has(b, url("watch"), 0));
  await disconnect(b);
  const quiet = requests.length;
  await addToBar(b, { title: "Dry dock", url: url("dock") });
  await reopen(b);
  await sleep(3_000);
  const late = fromB(quiet);
  check("a disconnected browser sends nothing", late.length === 0, late.map((r) => r.url).join(", "));

  // --- Deleting the account ---
  await signOut(a);
  await continueWith(a, "GitHub", RUN);
  await a.portal.getByRole("link", { name: "Devices" }).first().waitFor();
  await act(a, "Account");
  await a.portal.getByRole("menuitem", { name: "Account", exact: true }).click();
  await act(a, "Delete account");
  await act(a, "Delete");
  await shows(a.portal, "Your account is deleted. Its encrypted data is being erased.");
  await reopen(a);
  await shows(a.popup, "This browser no longer has access to the account.");
  check("deleting the account ends every session and device", true);
  check("a deletion leaves the browser's own bookmarks", await has(a, url("ferry"), 1));
  const mails = (await codesFor(EMAIL)).length;
  await act(a, "Sign in with an email code");
  await a.portal.locator("#sign-in-email").fill(EMAIL);
  await act(a, "Send code");
  await a.portal.locator("#sign-in-code").waitFor();
  await sleep(1_000);
  check("the deleted account's address gets no code", (await codesFor(EMAIL)).length === mails);

  // --- What the service got to see ---
  const codes = kits.map(codeOf);
  const secrets = [
    "Kitchen laptop,Hallway tablet,Study tablet,Tide tables,Moon phases,Ferry times,Rowing club".split(","),
    ["ferry", "rowing", "slipway", "pilot", "chandlery"].map((name) => new URL(url(name)).host),
    [NEWS_HOST, RUN, EMAIL, PASSKEY_EMAIL],
    ...codes.map((code) => [code, code.replace(/[ -]/g, "")]),
  ].flat();
  // The address itself goes to the service, which keeps a fingerprint of it, only where a code is asked for.
  const sent = requests.map(({ url: to, body }) => (to.includes("/accounts/email/begin") ? "" : to + body)).join("\n");
  const leaked = secrets.filter((secret) => sent.includes(secret));
  check(
    "no name, address, tab or kit in any request",
    leaked.length === 0,
    leaked.join(", ") || `${requests.length} requests`,
  );
}

await play("vault", run);
