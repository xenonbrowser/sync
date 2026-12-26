// Whether xenonbrowser.com says what this revision does (docs/handoff.md). It builds a checkout of
// xenonbrowser/browser before and after launch and compares its download list, its table of what syncs, its privacy
// facts and its links with the packages and guides here, then runs the website's own tests. No page is published.
//
//   node conformance/website.mjs <checkout, with its packages installed>
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { check, finish, sourceOf } from "../extension/e2e/results.mjs";
import { BROWSERS, STORES, TARGETS } from "../extension/targets.ts";

const root = resolve(import.meta.dirname, "..");
const website = resolve(process.argv[2] ?? "");
if (!process.argv[2] || !existsSync(join(website, "site/build.mjs"))) {
  console.error("usage: node conformance/website.mjs <xenonbrowser/browser checkout>");
  process.exit(2);
}
const { build } = await import(pathToFileURL(join(website, "site/build.mjs")));
const { website: recorded } = JSON.parse(readFileSync(join(root, "conformance/handoff.json"), "utf8"));
const { clients } = JSON.parse(readFileSync(join(website, "site/src/sync-clients.json"), "utf8"));

/** The website's name for each store, and what it calls what a browser can sync. */
const STORE_OF = { chrome: "chrome-web-store", firefox: "firefox-amo", opera: "opera-addons" };
const NAMES = {
  bookmarks: "Bookmarks",
  tabs: "Open tabs",
  tabGroups: "Tab groups",
  sendTab: "Tabs you send",
  history: "Browsing history",
};
const LAUNCH = { XENON_SYNC_LAUNCH: "1", XENON_SYNC_DESKTOP: "1", XENON_SYNC_PHONE: "1" };

const work = mkdtempSync(join(tmpdir(), "xenonsync-website-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
/** Every page of the site built with `env`, by file name. */
function pages(name, env, syncClients) {
  const out = join(work, name);
  build(out, { env, syncClients });
  const files = readdirSync(out, { recursive: true }).filter((file) => file.endsWith(".html"));
  return Object.fromEntries(files.map((file) => [file, readFileSync(join(out, file), "utf8")]));
}
const listed = (html) => [...html.matchAll(/<h4>([^<]+)<\/h4>/gu)].map(([, name]) => name);
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

const { revision, clean } = sourceOf(website);
check(
  "the website is the recorded commit",
  revision === recorded.commit && clean,
  `${revision}${clean ? "" : " with changes"}`,
);

// The download list and its links.
const desktop = clients.filter(({ kind }) => kind === "desktop");
check(
  "the website lists every store a package goes to and no other",
  same(
    desktop.map(({ id }) => STORE_OF[id]),
    Object.keys(STORES),
  ),
  desktop.map(({ id }) => id).join(", "),
);
check(
  "every app and extension is pending, with no address and no claim",
  clients.length > 0 &&
    clients.every(
      ({ status, url, syncs, setup }) => status === "pending" && url === null && !syncs.length && !setup.length,
    ),
);
const before = pages("before", {});
const stores = /chromewebstore\.google|addons\.mozilla|addons\.opera|apps\.apple\.com[^"]*sync/u;
check(
  "before launch the website has no Sync page and links to no account, status or store page",
  !before["sync.html"] &&
    !Object.values(before).some(
      (html) => /(?:account|status)\.xenonbrowser\.com|href="\/sync/u.test(html) || stores.test(html),
    ),
);
const launched = pages("launched", LAUNCH);
const live = clients.filter(({ status }) => status === "verified");
const withoutLive = (html) => live.reduce((rest, { url }) => rest.replaceAll(url, ""), html);
check(
  "after launch a pending app or extension still has no link",
  same(
    listed(launched["sync.html"]),
    live.map(({ name }) => name),
  ) && !Object.values(launched).some((html) => stores.test(withoutLive(html))),
);
// What a store approval will change, with the packages' own capabilities.
const approved = clients.map((client) => {
  const target = Object.values(TARGETS).find(({ stores: to }) => STORE_OF[client.id] in to);
  if (!target) return client;
  const without = BROWSERS.find(({ browser }) => browser === client.name)?.without ?? [];
  const syncs = Object.keys(NAMES).filter((name) => target.capabilities[name] && !without.includes(name));
  return { ...client, status: "verified", url: `https://store.example/${client.id}`, syncs };
});
const verified = (env) => pages("approved", env, approved)["sync.html"];
check(
  "an approved extension is listed with its store link only once desktop downloads are switched on",
  same(
    listed(verified(LAUNCH)),
    desktop.map(({ name }) => name),
  ) && listed(verified({ ...LAUNCH, XENON_SYNC_DESKTOP: "0" })).length === 0,
);

// What it says about the service.
const rows = Object.fromEntries(
  [...launched["sync.html"].matchAll(/<tr><th scope="row">([^<]+)<\/th>(.*?)<\/tr>/gu)].map(([, name, cells]) => [
    name,
    [...cells.matchAll(/aria-label="(Yes|No)"/gu)].map(([, value]) => value === "Yes"),
  ]),
);
const claims = Object.entries(NAMES).map(([capability, name]) => {
  const everyPackage = Object.values(TARGETS).every(({ capabilities }) => capabilities[capability]);
  // History needs a server of your own (docs/limitations.md).
  return [name, [everyPackage && capability !== "history", everyPackage]];
});
check(
  "the website and the packages agree on what syncs",
  JSON.stringify(rows) === JSON.stringify({ ...rows, ...Object.fromEntries(claims) }) &&
    same(Object.keys(rows), [...Object.values(NAMES), "Restore points"]),
  Object.keys(rows).join(", "),
);
const policy = readFileSync(join(root, "PRIVACY.md"), "utf8");
const involved = launched["privacy.html"].split("Who else is involved")[1].split("</table>")[0];
const companies = [...involved.matchAll(/<th scope="row">([^<]+)<\/th>/gu)].flatMap(([, who]) =>
  who.split(/,| or /u).map((name) => name.trim()),
);
const unnamed = companies.filter((name) => !name.startsWith("Sites") && !policy.includes(name));
check(
  "the website and the privacy policy name the same companies",
  companies.length > 1 && unnamed.length === 0,
  unnamed.join(", ") || companies.join(", "),
);

// Its links into the guides of this revision, headings included, as GitHub names them.
const slug = (heading) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s/gu, "-");
const guides = new Set(
  Object.values(launched).flatMap((html) =>
    [...html.matchAll(/https:\/\/github\.com\/xenonbrowser\/sync\/blob\/main\/([^"\s]+)/gu)].map(([, path]) => path),
  ),
);
const dead = [...guides].filter((link) => {
  const [path, anchor] = link.split("#");
  if (!existsSync(join(root, path))) return true;
  const headings = [...readFileSync(join(root, path), "utf8").matchAll(/^#+ (.+)$/gmu)].map(([, text]) => slug(text));
  return anchor && !headings.includes(anchor);
});
check(
  "every link from the website to a guide leads to it",
  guides.size > 0 && dead.length === 0,
  dead.join(", ") || `${guides.size} links`,
);

// The website's own tests: no page loads anything from another site, withheld links, reflow and its design updates.
for (const [name, file] of [
  ["the website's own tests pass", "site/build.test.mjs"],
  ["the website's design update and rollback fixture passes", "scripts/design-update.test.mjs"],
]) {
  const { status, stdout } = spawnSync(process.execPath, ["--test", file], { cwd: website, encoding: "utf8" });
  if (status !== 0) console.error(stdout);
  check(name, status === 0, /^ℹ pass (\d+)/mu.exec(stdout)?.[1]);
}
process.exit(finish("website", []) ? 1 : 0);
