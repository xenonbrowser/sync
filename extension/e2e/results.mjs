// What every end-to-end test prints and, for the handoff report (docs/handoff.md), writes down.
//
//   XENON_SYNC_E2E_REPORTS  a directory for one JSON file per run
//   XENON_SYNC_E2E_LABEL    what this run was against, such as the server's database
import { execFileSync } from "child_process";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";

const checks = [];

export function check(name, ok, detail = "") {
  checks.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
}

/** Prints the total and returns how many checks failed. `browsers` are the versions this ran in, device A first. */
export function finish(suite, browsers) {
  const failed = checks.filter(({ ok }) => !ok).length;
  console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
  const { XENON_SYNC_E2E_REPORTS: directory, XENON_SYNC_E2E_LABEL: label } = process.env;
  if (directory) {
    const git = (...args) => execFileSync("git", args, { cwd: import.meta.dirname, encoding: "utf8" }).trim();
    const revision = git("rev-parse", "HEAD");
    const clean = !git("status", "--porcelain", "--untracked-files=no");
    const report = { schema: 1, suite, ...(label && { label }), revision, clean, browsers, checks };
    const name = [suite, label, ...browsers.map(({ name }) => name)].filter(Boolean).join("-").toLowerCase();
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${name.replace(/[^a-z0-9]+/g, "-")}.json`), JSON.stringify(report, null, 2) + "\n");
  }
  return failed;
}
