import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const ACCOUNTS = "https://accounts.example.test";
const DEPLOYMENT = "https://deployment.example.test";
const BUILT = `connect("${ACCOUNTS}", \`${DEPLOYMENT}\`); open("https://account.xenonbrowser.com/")`;

let dir;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the check over two packages with one script each. */
function check({ chromium = BUILT, firefox = BUILT, accounts = ACCOUNTS }) {
  dir = mkdtempSync(join(tmpdir(), "xenon-origins-"));
  for (const [name, script] of Object.entries({ dist: chromium, "dist-firefox": firefox })) {
    mkdirSync(join(dir, name, "assets"), { recursive: true });
    writeFileSync(join(dir, name, "assets", "service.js"), script);
  }
  const { status, stderr } = spawnSync(process.execPath, [join(import.meta.dirname, "check-origins.mjs")], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, VITE_XENON_ACCOUNTS_URL: accounts, VITE_XENON_DEPLOYMENT_URL: DEPLOYMENT },
  });
  return { status, errors: stderr.trim() };
}

it.each([
  ["accepts two packages built for the service", {}, 0, ""],
  [
    "refuses a Firefox package without the accounts origin",
    { firefox: BUILT.replace(ACCOUNTS, "") },
    1,
    `dist-firefox lacks ${ACCOUNTS}`,
  ],
  [
    "refuses a Chromium package without the deployment origin",
    { chromium: BUILT.replace(DEPLOYMENT, "") },
    1,
    `dist lacks ${DEPLOYMENT}`,
  ],
  [
    "refuses a package that also names another service",
    { chromium: `${BUILT}; connect("https://other-1.convex.site")` },
    1,
    "dist contains the unexpected address https://other-1.convex.site",
  ],
  [
    "refuses packages built with no origin set",
    { chromium: "", firefox: "", accounts: "" },
    1,
    "VITE_XENON_ACCOUNTS_URL is not an HTTPS origin",
  ],
])("%s", (_name, packages, status, errors) => {
  expect(check(packages)).toEqual({ status, errors });
});
