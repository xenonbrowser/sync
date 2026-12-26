// What every end-to-end test prints and, for the handoff report (docs/handoff.md), writes down.
//
//   XENON_SYNC_E2E_REPORTS  a directory for one JSON file per run
//   XENON_SYNC_E2E_LABEL    what this run was against, such as the server's database
import { execFileSync } from "child_process";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";

const { XENON_SYNC_E2E_REPORTS: directory, XENON_SYNC_E2E_LABEL: label } = process.env;
const checks = [];

/** The commit a checkout is at, and whether its files are the commit's. */
export function sourceOf(checkout) {
  const git = (...args) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  // The Convex CLI writes this one while a local backend runs. It ignores the CLI's other files.
  const changes = git("status", "--porcelain", "--", ":/", ":(top,exclude)hosted/.gitignore");
  return { revision: git("rev-parse", "HEAD"), clean: !changes };
}
// Read before the run too: edits undone while it ran were still what it ran.
const before = directory && sourceOf(import.meta.dirname);

export function check(name, ok, detail = "") {
  checks.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
}

/** Prints the total and returns how many checks failed. `browsers` are the versions this ran in, device A first. */
export function finish(suite, browsers) {
  const failed = checks.filter(({ ok }) => !ok).length;
  console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
  if (directory) {
    const { revision, clean: cleanAfter } = sourceOf(import.meta.dirname);
    const clean = before.clean && cleanAfter && before.revision === revision;
    const report = { schema: 1, suite, ...(label && { label }), revision, clean, browsers, checks };
    const name = [suite, label, ...browsers.map(({ name }) => name)].filter(Boolean).join("-").toLowerCase();
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${name.replace(/[^a-z0-9]+/g, "-")}.json`), JSON.stringify(report, null, 2) + "\n");
  }
  return failed;
}
