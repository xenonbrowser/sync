// End-to-end test of Xenon Accounts from the installed UI: the built extension
// (dist/), the built account portal (web/dist) and a local Convex backend, in
// throwaway Chromium profiles. No request leaves this machine. The steps are in
// CONTRIBUTING.md.
//
//   XENON_SYNC_E2E_BROWSER  Chromium-based browser to run (required)
import { once } from "events";
import { cpSync, readFileSync } from "fs";
import { join } from "path";
import { deviceIdentity, privateWindow, setVersion } from "./chromium-device.mjs";
import {
  accountText,
  act,
  addBookmark,
  answered,
  askToJoin,
  authenticator,
  browsersFrom,
  disconnect,
  DIST,
  fromExtension,
  handoff,
  has,
  holds,
  launch,
  NEWS_HOST,
  opens,
  pendingRequest,
  play,
  PORTAL,
  reopen,
  requests,
  restorePoints,
  saveKit,
  settings,
  shows,
  signIn,
  start,
  turnOn,
  visit,
  WORK,
} from "./hosted-harness.mjs";
import { check } from "./results.mjs";

const [BROWSER] = browsersFrom("XENON_SYNC_E2E_BROWSER");

async function run() {
  // --- Before opting in ---
  // Browser A starts on an older version of the package, from the same place.
  const installed = join(WORK, "extension");
  cpSync(DIST, installed, { recursive: true });
  const { version } = JSON.parse(readFileSync(join(DIST, "manifest.json"), "utf8"));
  setVersion(installed, "0.0.1");
  const a = await launch({ exe: BROWSER, extension: installed });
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
  const b = await launch({ exe: BROWSER });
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
  let approval = await handoff(b, "Unlock with Xenon");
  await approval.locator("#approve:enabled").click();
  await b.portal.getByRole("button", { name: "Lock vault" }).waitFor();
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
  approval = await handoff(b, "Unlock with Xenon");
  await approval.locator("#deny").click();
  await b.portal.getByText("Cancelled in Xenon.").waitFor();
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

  const c = await launch({ exe: BROWSER });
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
    "no kit, device name, bookmark or tab in any request",
    mine > 0 && leaked.length === 0,
    leaked.join(", ") || `${requests.length} requests, ${mine} of them from the extension`,
  );
}

await play("account", run);
