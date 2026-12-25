// The gate against the real manifest and fixtures, with synthetic outcomes:
// node --test conformance/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { check, loadFixtures } from "./gate.mjs";

const manifest = JSON.parse(readFileSync(new URL("profiles.json", import.meta.url), "utf8"));
const fixtures = loadFixtures(manifest);

// What every configuration reports when it conforms, from the gate's own view of what it must run.
function conforming() {
  const report = check({ manifest, fixtures, outcomes: [] });
  const outcomes = [];
  for (const config of report.configurations)
    for (const [suite, results] of Object.entries(config.suites))
      for (const [name, result] of Object.entries(results)) {
        if (result === "declared") continue;
        const trace = fixtures[suite].traces.find((t) => t.name === name);
        const observed = Object.fromEntries(trace.steps.map((step, i) => [i, step.expect]));
        outcomes.push({ schema: 1, configuration: config.id, suite, trace: name, observed });
      }
  return outcomes;
}

const errors = (outcomes, input = {}) => check({ manifest, fixtures, outcomes, ...input }).errors;
const find = (outcomes, configuration, suite, trace) =>
  outcomes.find((o) => o.configuration === configuration && o.suite === suite && o.trace === trace);

test("seven conforming configurations pass", () => {
  const outcomes = conforming();
  assert.deepEqual(new Set(outcomes.map((o) => o.configuration)).size, 7);
  assert.deepEqual(errors(outcomes), []);
});

test("a missing configuration, trace or step fails", () => {
  const outcomes = conforming();
  const withoutSqlite = outcomes.filter((o) => o.configuration !== "sqlite-s3");
  assert.ok(errors(withoutSqlite).includes("missing configuration: sqlite-s3 reported nothing"));

  const trace = "a sent link waits for its device until it is acknowledged";
  const withoutTrace = outcomes.filter((o) => !(o.configuration === "hosted" && o.trace === trace));
  assert.deepEqual(errors(withoutTrace), [`missing: hosted protocol "${trace}"`]);

  delete find(outcomes, "postgres-s3", "files", "opaque bytes round trip").observed[2];
  assert.deepEqual(errors(outcomes), [`postgres-s3 files "opaque bytes round trip": step 2 (read) not run`]);
});

test("a deliberately failing fixture fails the gate", () => {
  const broken = structuredClone(fixtures);
  const trace = broken.protocol.traces.find(
    (t) => t.name === "later arrival loses a Lamport tie to the offline delete",
  );
  trace.steps[3].expect = [3, "edit"];
  const failures = errors(conforming(), { fixtures: broken });
  // Every configuration still observes the delete winning.
  assert.equal(failures.length, 7);
  assert.match(failures[0], /step 3 \(snapshot\) observed \[3,"deleted"\], expected \[3,"edit"\]/);
});

test("a mismatched or extra result fails", () => {
  const outcomes = conforming();
  find(outcomes, "sqlite-database", "protocol", "rollback and lost append response").observed[7] = "accepted";
  outcomes.push({
    schema: 1,
    configuration: "postgres-database",
    suite: "protocol",
    trace: "interrupted file and publication retry",
    observed: {},
  });
  outcomes.push({ schema: 1, configuration: "hosted", suite: "protocol", trace: "no such trace", observed: {} });
  assert.deepEqual(errors(outcomes), [
    'unexpected outcome: hosted protocol "no such trace"',
    'postgres-database protocol "interrupted file and publication retry" ran but is declared as a difference',
    'sqlite-database protocol "rollback and lost append response": step 7 (append) observed "accepted", expected "quota"',
  ]);
});

test("configurations of one profile agree on a declared step", () => {
  const outcomes = conforming();
  const trace = "offline delete survives tie, move and stale replay";
  for (const o of outcomes.filter((o) => o.trace === trace)) o.observed[5] = [180, 0];
  assert.deepEqual(errors(outcomes), []);
  find(outcomes, "sqlite-filesystem", "protocol", trace).observed[5] = [181, 0];
  assert.deepEqual(errors(outcomes), [
    `sqlite-filesystem protocol "${trace}": step 5 (usage) [181,0] differs from postgres-database`,
  ]);
});
