// Fails unless both built packages (dist/ and dist-firefox/ in the current directory) offer Xenon Accounts at the
// service in VITE_XENON_ACCOUNTS_URL and VITE_XENON_DEPLOYMENT_URL, and name no address that is not listed here.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const KNOWN = [
  "https://account.xenonbrowser.com", // the account portal
  "https://github.com", // the source code link
  "https://sync.example.com", // the server field's placeholder
  "https://icon.invalid", // never requested: a site the browser has no icon for
  "https://separator.floccus.org", // the bookmark that stands for a separator
  "http://www.w3.org", // the SVG namespace
  "https://docs.convex.dev", // error messages of Convex's client
];

function fail(message) {
  console.error(message);
  process.exit(1);
}

const service = ["VITE_XENON_ACCOUNTS_URL", "VITE_XENON_DEPLOYMENT_URL"].map((name) => {
  const url = URL.parse(process.env[name] ?? "");
  if (url?.protocol !== "https:") fail(`${name} is not an HTTPS origin`);
  return url.origin;
});

for (const dir of ["dist", "dist-firefox"]) {
  const text = readdirSync(dir, { recursive: true })
    .filter((file) => /\.(?:js|html|json|css)$/u.test(file))
    .map((file) => readFileSync(join(dir, file), "utf8"))
    .join("\n");
  const found = new Set(text.match(/\b(?:https?|wss?):\/\/[a-z0-9][\w.-]*(?::\d+)?/giu));
  for (const origin of service) if (!found.has(origin)) fail(`${dir} lacks ${origin}`);
  for (const address of found)
    if (![...service, ...KNOWN].includes(address)) fail(`${dir} contains the unexpected address ${address}`);
}
