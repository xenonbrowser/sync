// Fails unless both built packages (dist/ and dist-firefox/) are what targets.ts and store/listing.json say: the
// identity, permissions and handoff origins of their target, names and descriptions every store of theirs accepts, only
// the expected files, and no address that is not listed here. Both must offer Xenon Accounts at the service in
// VITE_XENON_ACCOUNTS_URL and VITE_XENON_DEPLOYMENT_URL.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import listing from "../store/listing.json" with { type: "json" };
import { STORES, TARGETS } from "../targets.ts";

const KNOWN = [
  "https://account.xenonbrowser.com", // the account portal
  "https://github.com", // the source code link
  "https://sync.example.com", // the server field's placeholder
  "https://icon.invalid", // never requested: a site the browser has no icon for
  "https://separator.floccus.org", // the bookmark that stands for a separator
  "http://www.w3.org", // the SVG namespace
  "https://docs.convex.dev", // error messages of Convex's client
];

const REQUIRED = [
  "manifest.json",
  "popup.html",
  "portal-approve.html",
  "background.js",
  "portal-content.js",
  "LICENSE",
  "NOTICE.md",
  "THIRD_PARTY_LICENSES.txt",
  "Unbounded-LICENSE.txt",
  "icons/icon16.png",
  "icons/icon48.png",
  "icons/icon128.png",
  "_locales/en/messages.json",
];
const ALLOWED = [/^_locales\/\w+\/messages\.json$/u, /^assets\/[\w-]+\.(?:js|css|svg|woff2)$/u];
const POLICY = "script-src 'self'; object-src 'self'";

export const packageFiles = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();

const isHost = (permission) => permission.includes("://");
/** One to four numbers up to 65535, without leading zeros and not all zero: what every store takes. */
const isVersion = (version) =>
  /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){0,3}$/u.test(version) &&
  version.split(".").every((part) => Number(part) <= 65535) &&
  /[1-9]/u.test(version);

/** What is wrong with the package of `target` built into `dir` for the origins in `service`. */
export function packageProblems(target, dir, service) {
  const problems = [];
  const same = (what, found, wanted) => {
    const [a, b] = [found, wanted].map((value) => JSON.stringify(Array.isArray(value) ? value.toSorted() : value));
    if (a !== b) problems.push(`${what} is ${a}, not ${b}`);
  };

  const files = existsSync(dir) ? packageFiles(dir) : [];
  const missing = REQUIRED.filter((file) => !files.includes(file));
  if (missing.length) return [`lacks ${missing.join(", ")}`];
  for (const file of files)
    if (!REQUIRED.includes(file) && !ALLOWED.some((pattern) => pattern.test(file))) problems.push(`has ${file}`);

  const read = (file) => readFileSync(join(dir, file), "utf8");
  const text = files
    .filter((file) => /\.(?:js|html|json|css)$/u.test(file))
    .map(read)
    .join("\n");
  const found = new Set(text.match(/\b(?:https?|wss?):\/\/[a-z0-9][\w.-]*(?::\d+)?/giu));
  for (const origin of service) if (!found.has(origin)) problems.push(`lacks ${origin}`);
  for (const address of found)
    if (![...service, ...KNOWN].includes(address)) problems.push(`contains the unexpected address ${address}`);

  const manifest = JSON.parse(read("manifest.json"));
  if (!isVersion(manifest.version)) problems.push(`has the version ${manifest.version}, which stores refuse`);
  same("incognito", manifest.incognito, "not_allowed");
  same(
    "The content security policy",
    manifest.content_security_policy?.extension_pages ?? manifest.content_security_policy,
    POLICY,
  );
  // The store or the ID below decides identity and updates. The others open the package to web pages.
  for (const key of ["key", "update_url", "externally_connectable", "web_accessible_resources"])
    if (key in manifest) problems.push(`sets ${key}`);
  same("The add-on ID", manifest.browser_specific_settings?.gecko?.id, target.stores["firefox-amo"]);
  same(
    "The list of sites with a content script",
    manifest.content_scripts.flatMap((script) => script.matches),
    target.handoffOrigins.map((origin) => `${origin}/*`),
  );
  if (manifest.content_scripts.some((script) => script.css)) problems.push("styles web pages");

  // A new required permission turns the extension off in every browser that has it until its user agrees, so one can
  // only arrive together with the listing's reason for it.
  const absent = [!target.capabilities.siteIcons && "favicon", !target.capabilities.tabGroups && "tabGroups"];
  const justified = (group) => Object.keys(listing.permissions[group]).filter((name) => !absent.includes(name));
  same(
    "The required permissions",
    [...manifest.permissions, ...(manifest.host_permissions ?? [])],
    justified("required"),
  );
  same(
    "The optional permissions",
    [...manifest.optional_permissions, ...(manifest.optional_host_permissions ?? [])],
    justified("optional"),
  );
  if (manifest.optional_host_permissions && manifest.optional_permissions.some(isHost))
    problems.push("lists sites under optional_permissions, which Manifest V3 ignores");

  for (const file of files.filter((path) => path.startsWith("_locales/"))) {
    const messages = JSON.parse(read(file));
    for (const [field, limit] of [
      ["name", "name"],
      ["description", "summary"],
    ]) {
      const key = /^__MSG_(\w+)__$/u.exec(manifest[field])?.[1];
      const message = messages[key]?.message?.trim();
      if (!message) problems.push(`has no ${field} in ${file}`);
      for (const store of Object.keys(target.stores))
        if (message && [...message].length > STORES[store][limit])
          problems.push(`has a ${field} in ${file} that ${STORES[store].title} refuses: over ${STORES[store][limit]}`);
    }
  }
  return problems;
}

/** The managed service's two origins from the environment. */
export const serviceOrigins = () =>
  ["VITE_XENON_ACCOUNTS_URL", "VITE_XENON_DEPLOYMENT_URL"].map((name) => {
    const url = URL.parse(process.env[name] ?? "");
    if (url?.protocol !== "https:") throw new Error(`${name} is not an HTTPS origin`);
    return url.origin;
  });

/** Throws with every problem of both packages below `root`. */
export function checkPackages(root) {
  const service = serviceOrigins();
  const problems = Object.values(TARGETS).flatMap((target) =>
    packageProblems(target, join(root, target.outDir), service).map((problem) => `${target.outDir}: ${problem}`),
  );
  if (problems.length) throw new Error(problems.join("\n"));
}

if (import.meta.main) {
  try {
    checkPackages(resolve(import.meta.dirname, ".."));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
