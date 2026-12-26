// Starts a Chromium-based browser with the built extension installed, for every end-to-end test.
//
//   XENON_SYNC_E2E_HEADED=1      opens windows, for a browser without a headless mode (Opera, Vivaldi)
//   XENON_SYNC_E2E_BROWSER_ARGS  more switches, separated by spaces
import { readFileSync, writeFileSync } from "fs";
import { basename, join } from "path";
import { chromium } from "playwright-core";

const extra = (process.env.XENON_SYNC_E2E_BROWSER_ARGS ?? "").split(" ").filter(Boolean);
/** Branded Google Chrome ignores --load-extension and takes an extension over its debugging pipe only. */
const isBranded = (exe) => /^google-chrome|^Google Chrome$/u.test(basename(exe));

/** Resolves once the content blocker Helium bundles has its filters. Until then it lets pages load, and reloads every
 * open one when it is ready, which drops whatever a test did there. */
async function blockerReady(browser) {
  const { targetInfos } = await browser.send("Target.getTargets");
  const blocker = targetInfos.find((target) => target.type === "background_page");
  if (!blocker) return;
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId: blocker.targetId, flatten: false });
  const answered = new Promise((resolve) => browser.once("Target.receivedMessageFromTarget", resolve));
  const ready = `new Promise((resolve) => (document.readyState === "complete" ? resolve() : addEventListener("load", resolve)))
    .then(() => globalThis.\u00b5Block?.isReadyPromise)`;
  const message = { id: 1, method: "Runtime.evaluate", params: { expression: ready, awaitPromise: true } };
  await browser.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify(message) });
  await answered;
  await browser.send("Target.detachFromTarget", { sessionId });
}

/** The browser and its version. Every one calls itself Chrome to pages, so the name is its file's. */
function nameOf(ctx, exe) {
  const file = basename(exe).toLowerCase();
  const name = ["Opera", "Brave", "Helium", "Vivaldi"].find((known) => file.includes(known.toLowerCase()));
  return { name: name ?? (isBranded(exe) ? "Chrome" : "Chromium"), version: ctx.browser().version() };
}

/** Resolves to the browser's context and version, and the extension's worker and ID. */
export async function launchChromium({ exe, profile, extension, args = [], ...options }) {
  const branded = isBranded(exe);
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath: exe,
    headless: false,
    ...options,
    ...(branded && { ignoreDefaultArgs: ["--disable-extensions"] }),
    args: [
      ...(process.env.XENON_SYNC_E2E_HEADED ? [] : ["--headless=new"]),
      "--lang=en-US",
      ...(branded
        ? ["--enable-unsafe-extension-debugging"]
        : [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]),
      "--no-first-run",
      "--no-default-browser-check",
      ...args,
      ...extra,
    ],
  });
  const browser = await ctx.browser().newBrowserCDPSession();
  if (branded) await browser.send("Extensions.loadUnpacked", { path: extension });
  // A browser may have extensions of its own.
  const ours = (worker) => worker.url().endsWith("/background.js");
  const sw =
    ctx.serviceWorkers().find(ours) ?? (await ctx.waitForEvent("serviceworker", { predicate: ours, timeout: 15_000 }));
  await blockerReady(browser);
  return { ctx, sw, id: new URL(sw.url()).host, version: nameOf(ctx, exe) };
}

/** What the extension at `popup` learns of a private window with `url` open in it. */
export async function privateWindow(ctx, popup, url) {
  const allowed = await popup.evaluate(() => chrome.extension.isAllowedIncognitoAccess());
  const browser = await ctx.browser().newBrowserCDPSession();
  const { browserContextId } = await browser.send("Target.createBrowserContext");
  const { targetId } = await browser.send("Target.createTarget", { url, browserContextId, newWindow: true });
  const { targetInfos } = await browser.send("Target.getTargets");
  const open = targetInfos.some((target) => target.targetId === targetId);
  const seen = await popup.evaluate(async (wanted) => {
    const [tabs, windows] = await Promise.all([chrome.tabs.query({}), chrome.windows.getAll()]);
    return (
      tabs.some((tab) => tab.incognito || (tab.url || tab.pendingUrl) === wanted) || windows.some((w) => w.incognito)
    );
  }, url);
  await browser.send("Target.disposeBrowserContext", { browserContextId });
  return { allowed, open, seen };
}

/** Runs in an extension page or worker: the bookmarks `query` finds, without those in a root folder that only this
 * browser has. Opera keeps deleted ones in such a folder, its Trash. */
export async function searchBookmarks(query) {
  const [{ id: top }] = await chrome.bookmarks.getTree();
  const synced = async ({ id, parentId }) => {
    if (parentId !== top) return synced((await chrome.bookmarks.get(parentId))[0]);
    return ["1", "2", "3"].includes(id) || id.endsWith("_____"); // Chromium's and Firefox's
  };
  const found = await chrome.bookmarks.search(query);
  const kept = await Promise.all(found.map(synced));
  return found.filter((_, i) => kept[i]);
}

/** Makes the unpacked extension in `dir` that version, as an update of it does. */
export function setVersion(dir, version) {
  const file = join(dir, "manifest.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), version }, null, 2));
}

/** The popup's first page. The server form is behind a disclosure in a package that also offers Xenon Accounts. */
export const SETUP = "#custom-server, #setup-form";

/** Enters the server's address in the popup's first page. */
export async function fillServer(popup, url) {
  await popup.waitForSelector(SETUP);
  await popup.evaluate(() => document.querySelector("#custom-server")?.setAttribute("open", ""));
  await popup.fill("#serverUrl", url);
}

/** Who this browser is to its account and what it signs in and decrypts with, read from an extension page. IndexedDB
 * holds the keys encrypted anew at each write, so this reads the opened record. */
export const deviceIdentity = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const session = chrome.storage.session;
        const look = async () => {
          const { deviceCache } = await session.get("deviceCache");
          if (!deviceCache) return;
          session.onChanged.removeListener(look);
          const { deviceId, accountKey, hostedKeys } = deviceCache;
          resolve({ deviceId, accountKey, hostedKeys });
        };
        session.onChanged.addListener(look);
        look().catch(reject);
      }),
  );
