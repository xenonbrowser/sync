// The handoff report against the real manifest, with synthetic evidence: node --test conformance/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { check } from "./handoff.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const manifest = JSON.parse(read("handoff.json"));
const revision = "0123456789abcdef0123456789abcdef01234567";

// Evidence for one revision on which everything passed.
function complete() {
  const package_ = (store) => ({ sha256: "0", version: "1.0.0", stores: { [store]: { url: null } }, capabilities: {} });
  return {
    manifest,
    revision,
    readiness: { schema: 1, revision, result: "passed", errors: [] },
    packages: {
      version: "1.0.0",
      revision,
      targets: { chromium: package_("opera-addons"), firefox: package_("firefox-amo") },
      browsers: manifest.browsers.map((browser) => ({
        browser,
        target: browser === "Firefox" ? "firefox" : "chromium",
        ownServer: true,
        xenonAccount: true,
      })),
    },
    runs: manifest.runs.map(({ suite, label, browsers }) => ({
      schema: 1,
      suite,
      label,
      revision,
      clean: true,
      browsers: browsers.map((name) => ({ name, version: "1" })),
      checks: Object.values(manifest.areas)
        .flatMap((suites) => suites[suite] ?? [])
        .map((name) => ({ name, ok: true })),
    })),
    fixtures: [],
  };
}

test("evidence from one revision on which everything passed is handed off", () => {
  const report = check(complete());
  assert.deepEqual(report.errors, []);
  assert.equal(report.result, "passed");
});

for (const [what, change, error] of [
  ["a run that is missing", (e) => e.runs.splice(2, 1), "missing: vault, Chromium + Firefox"],
  [
    "a check that failed",
    (e) => (e.runs[1].checks[0].ok = false),
    "vault, Chromium + Chromium: failed: sign up with Apple and no email address",
  ],
  [
    "a check that one database's run left out",
    (e) => e.runs.find((run) => run.label === "sqlite").checks.shift(),
    "own-server, sqlite, Chromium + Chromium: did not check: dashboard: revoking a device stops it, and its popup says so",
  ],
  [
    "a run of uncommitted changes",
    (e) => (e.runs[3].clean = false),
    `service: ran ${revision} with uncommitted changes, not ${revision}`,
  ],
  [
    "a readiness report of another revision",
    (e) => (e.readiness.revision = "f".repeat(40)),
    `the readiness report checked ${"f".repeat(40)}, not ${revision}`,
  ],
  [
    "a readiness report that failed",
    (e) => Object.assign(e.readiness, { result: "failed", errors: ["conformance: hosted did not pass"] }),
    "readiness: conformance: hosted did not pass",
  ],
  ["packages that were not built", (e) => (e.packages = null), "missing: the extension packages"],
  [
    "a store link before an approval",
    (e) => (e.packages.targets.firefox.stores["firefox-amo"].url = "https://store.example/x"),
    "the firefox package names a listing in firefox-amo, which no approval backs",
  ],
  [
    "a browser never tested with a Xenon Account",
    (e) => (e.packages.browsers[1].xenonAccount = false),
    "Firefox has no version tested with both a Xenon Account and a server of your own",
  ],
])
  test(`${what} stops the handoff`, () => {
    const evidence = complete();
    change(evidence);
    const report = check(evidence);
    assert.deepEqual(report.errors, [error]);
    assert.equal(report.result, "failed");
  });

test("every check the manifest names is one its suite makes", () => {
  const sources = {
    account: "../extension/e2e/hosted.e2e.mjs",
    vault: "../extension/e2e/accounts.e2e.mjs",
    service: "../extension/e2e/hosted-backend.mjs",
    "own-server": "../extension/e2e/sync.e2e.mjs",
    rulesets: "../extension/e2e/rulesets.e2e.mjs",
    website: "website.mjs",
  };
  for (const suites of Object.values(manifest.areas))
    for (const [suite, names] of Object.entries(suites)) {
      const source = read(sources[suite]);
      // `sign up with ${provider}…` is a name for each provider.
      for (const name of names)
        assert.ok(
          source.includes(`"${name}"`) || source.includes(`\`${name.replace(/Apple|Google/, "${provider}")}\``),
          `${suite}: ${name}`,
        );
    }
});
