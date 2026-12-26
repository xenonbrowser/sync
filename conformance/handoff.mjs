// The handoff report (docs/handoff.md): one revision's evidence that the desktop extensions, the managed service, a
// server of your own and the website work together, for the native app to build on (XEN-2). It fails on a result that
// is missing, failed or from another revision: the readiness report, every end-to-end run handoff.json names with
// the checks it must hold, the extension packages, and the website.
//
//   node conformance/handoff.mjs --revision <sha> --readiness <report> --packages <manifest> --runs <directory> \
//     [--report <file>]
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(import.meta.dirname, "..");
const nameOf = ({ suite, label, browsers }) => [suite, label, browsers.join(" + ")].filter(Boolean).join(", ");

/** Checks the evidence against the manifest. Returns the report; `errors` is empty when it passes. */
export function check({ manifest, revision, readiness, packages, runs, fixtures }) {
  const errors = [];
  if (manifest.schema !== 1) errors.push(`unknown handoff manifest schema ${manifest.schema}`);
  if (!/^[0-9a-f]{40}$/.test(revision ?? "")) errors.push(`revision ${revision} is not a full commit SHA`);

  if (!readiness) errors.push("missing: the readiness report");
  else {
    if (readiness.schema !== 1) errors.push(`unknown readiness report schema ${readiness.schema}`);
    if (readiness.revision !== revision)
      errors.push(`the readiness report checked ${readiness.revision}, not ${revision}`);
    if (readiness.result !== "passed")
      errors.push(...(readiness.errors?.length ? readiness.errors : ["it did not pass"]).map((e) => `readiness: ${e}`));
  }

  const found = runs.map((run) => ({ ...run, id: nameOf({ ...run, browsers: run.browsers.map(({ name }) => name) }) }));
  const required = manifest.runs.map((run) => ({ ...run, id: nameOf(run) }));
  for (const { id } of required) if (!found.some((run) => run.id === id)) errors.push(`missing: ${id}`);
  for (const run of found) {
    if (run.schema !== 1) errors.push(`${run.id}: unknown report schema ${run.schema}`);
    if (run.revision !== revision || !run.clean)
      errors.push(`${run.id}: ran ${run.revision}${run.clean ? "" : " with uncommitted changes"}, not ${revision}`);
    if (!run.checks.length) errors.push(`${run.id}: no check ran`);
    for (const { name, ok } of run.checks) if (!ok) errors.push(`${run.id}: failed: ${name}`);
  }
  const areas = Object.entries(manifest.areas).map(([area, suites]) => {
    let passed = true;
    for (const [suite, names] of Object.entries(suites))
      for (const { id } of required.filter((run) => run.suite === suite)) {
        const checks = found.filter((run) => run.id === id).flatMap((run) => run.checks);
        for (const name of names) {
          const results = checks.filter((result) => result.name === name);
          if (!results.length && checks.length) errors.push(`${id}: did not check: ${name}`);
          if (!results.length || results.some(({ ok }) => !ok)) passed = false;
        }
      }
    return { area, result: passed ? "passed" : "failed" };
  });

  const targets = Object.entries(packages?.targets ?? {});
  if (!targets.length) errors.push("missing: the extension packages");
  else if (packages.revision !== revision) errors.push(`the packages hold ${packages.revision}, not ${revision}`);
  for (const [id, { stores }] of targets)
    for (const [store, { url }] of Object.entries(stores))
      if (url) errors.push(`the ${id} package names a listing in ${store}, which no approval backs`);
  const browsers = (packages?.browsers ?? []).map(({ target, without = [], ...browser }) => ({
    ...browser,
    package: target,
    capabilities: { ...packages.targets[target].capabilities, ...Object.fromEntries(without.map((c) => [c, false])) },
  }));
  if (targets.length)
    for (const name of manifest.browsers)
      if (!browsers.some(({ browser, ownServer, xenonAccount }) => browser === name && ownServer && xenonAccount))
        errors.push(`${name} has no version tested with both a Xenon Account and a server of your own`);

  return {
    schema: 1,
    revision,
    result: errors.length ? "failed" : "passed",
    areas,
    runs: found.map(({ id, suite, label, browsers: versions, checks }) => ({
      id,
      suite,
      label,
      browsers: versions,
      passed: checks.filter(({ ok }) => ok).length,
      failed: checks.filter(({ ok }) => !ok).length,
    })),
    versions: readiness?.versions ?? null,
    configurations: readiness?.configurations ?? [],
    operatorGuides: readiness?.operatorGuides ?? [],
    packages: {
      version: packages?.version ?? null,
      targets: Object.fromEntries(
        targets.map(([id, { file, sha256, version, minimumVersion, stores }]) => [
          id,
          { file, sha256, version, minimumVersion, stores },
        ]),
      ),
    },
    browsers,
    fixtures,
    website: manifest.website,
    limits: manifest.limits,
    // Nothing here opens these: each has its own approval.
    liveGates: manifest.liveGates,
    errors,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: Object.fromEntries(
      ["revision", "readiness", "packages", "runs", "report"].map((name) => [name, { type: "string" }]),
    ),
  });
  if (!values.revision || !values.readiness || !values.packages || !values.runs) {
    console.error(
      "usage: node conformance/handoff.mjs --revision <sha> --readiness <report> --packages <manifest> --runs <dir> [--report <file>]",
    );
    process.exit(2);
  }
  // A file that is missing or cut short is a missing result, which the report names.
  const read = (file) => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  const manifest = read(join(root, "conformance/handoff.json"));
  let files = [];
  try {
    files = readdirSync(values.runs, { recursive: true }).filter((file) => file.endsWith(".json"));
  } catch {}
  const report = check({
    manifest,
    revision: values.revision,
    readiness: read(values.readiness),
    packages: read(values.packages),
    runs: files.map((file) => read(join(values.runs, file))).filter(Boolean),
    fixtures: manifest.fixtures.map((path) => {
      const bytes = readFileSync(join(root, path));
      return { path, schema: JSON.parse(bytes).schema, sha256: createHash("sha256").update(bytes).digest("hex") };
    }),
  });
  if (values.report) writeFileSync(values.report, JSON.stringify(report, null, 2) + "\n");
  for (const { area, result } of report.areas) console.log(`${result.padEnd(8)}${area}`);
  for (const error of report.errors) console.error(`::error::${error}`);
  console.log(
    report.errors.length ? `${report.errors.length} handoff failures` : `Ready to hand off: ${report.revision}`,
  );
  process.exit(report.errors.length ? 1 : 0);
}
