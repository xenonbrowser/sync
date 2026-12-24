// The hosted deployment workflows and their scripts, run against stand-ins for gh, curl, Convex, pnpm and Vercel:
// node --test conformance/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sha = "0123456789abcdef0123456789abcdef01234567";

// A directory whose bin/ comes first on PATH. `files` maps a path to its content; a script starts with #!.
function sandbox(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "xenon-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
    if (content.startsWith("#!")) chmodSync(join(dir, path), 0o755);
  }
  return dir;
}

function run(dir, script, args, env) {
  const result = spawnSync(script, args, {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: [join(dir, "bin"), process.env.PATH].join(delimiter), LOG: join(dir, "log"), ...env },
  });
  const log = existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trimEnd().split("\n") : [];
  return { status: result.status, output: result.stdout + result.stderr, log };
}

const github = (name) => join(root, ".github/scripts", name);

// --- The commit check ---

// Answers from the fixtures through the caller's own jq filter, as gh does.
const gh = `#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in
    */compare/*) file=compare ;;
    */ci.yml/runs) file=ci ;;
    */deploy-staging.yml/runs) file=runs ;;
    */actions/runs/*/jobs) file="jobs-$(basename "$(dirname "$arg")")" ;;
  esac
  [[ "\${previous:-}" != --jq ]] || filter="$arg"
  previous="$arg"
done
jq -r "$filter" "$file.json"
`;

function checkCommit(t, { args = [], env = {}, compare = "ahead", ci = ["push"], runs = [] } = {}) {
  const files = { "bin/gh": gh, "compare.json": JSON.stringify({ status: compare }) };
  files["ci.json"] = JSON.stringify({ workflow_runs: ci.map((event) => ({ event })) });
  files["runs.json"] = JSON.stringify({ workflow_runs: runs.map(({ id, title }) => ({ id, display_title: title })) });
  for (const { id, conclusion } of runs)
    files[`jobs-${id}.json`] = JSON.stringify({
      jobs: [
        { name: "Check commit", conclusion: "success" },
        { name: "Deploy Staging", conclusion },
      ],
    });
  return run(sandbox(t, files), github("check-deploy-commit.sh"), args, {
    SHA: sha,
    DEFAULT_BRANCH: "main",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: "owner/repo",
    ...env,
  });
}

test("only a full SHA of a commit on main, from a run on main, may deploy", (t) => {
  assert.equal(checkCommit(t, { ci: [] }).status, 0, "staging does not wait for CI");
  assert.equal(checkCommit(t, { compare: "identical" }).status, 0);
  for (const [input, error] of [
    [{ env: { SHA: sha.slice(0, 7) } }, /full 40-character commit SHA/],
    [{ env: { SHA: "main" } }, /full 40-character commit SHA/],
    [{ env: { GITHUB_REF: "refs/heads/topic" } }, /Run this workflow on main/],
    [{ compare: "diverged" }, /is not a commit on main/],
    [{ compare: "behind" }, /is not a commit on main/],
  ]) {
    const { status, output } = checkCommit(t, input);
    assert.equal(status, 1);
    assert.match(output, error);
  }
});

test("only a commit that CI passed on main and whose Deploy Staging job succeeded may be promoted", (t) => {
  const promote = (runs, ci) => checkCommit(t, { args: ["--promote"], runs, ci });
  const title = `Deploy Staging ${sha}`;
  const skipped = { id: 1, title, conclusion: "skipped" };
  const deployed = { id: 2, title, conclusion: "success" };
  const other = { id: 3, title: `Deploy Staging ${"f".repeat(40)}`, conclusion: "success" };

  assert.equal(promote([other, skipped, deployed], ["pull_request", "push"]).status, 0);
  for (const [runs, ci, error] of [
    [[], ["push"], /Staging has not deployed/],
    [[other], ["push"], /Staging has not deployed/],
    [[skipped], ["push"], /Staging has not deployed/],
    [[deployed], [], /CI has no successful run/],
    [[deployed], ["pull_request"], /CI has no successful run/],
  ]) {
    const { status, output } = promote(runs, ci);
    assert.equal(status, 1);
    assert.match(output, error);
  }
});

// --- Vercel's build ---

// Each stand-in logs its call and the deploy keys it could read, and fails when FAIL names the call.
const tool = (name, then = "") => `#!/usr/bin/env bash
call="$(basename "$PWD"): ${name} $*"
echo "$call\${CONVEX_DEPLOY_KEY:+ [key $CONVEX_DEPLOY_KEY]}\${CONVEX_LEDGER_DEPLOY_KEY:+ [ledger key]}" >> "$LOG"
[[ -z "\${FAIL:-}" || "$call" != $FAIL ]] || exit 1
${then}`;
// Convex runs `--cmd` in a shell before it pushes, with its address in the variable the caller names, and pushes nothing when the command fails.
const convex = tool(
  "convex",
  `while (( $# )); do
  if [[ "$1" == --cmd-url-env-var-name ]]; then export "$2=https://service.convex.test"; fi
  if [[ "$1" == --cmd ]]; then sh -c "$2" || exit 1; fi
  shift
done
echo "$(basename "$PWD"): pushed" >> "$LOG"
`,
);

const service = { CONVEX_DEPLOY_KEY: "prod:service|a" };
const both = { ...service, CONVEX_LEDGER_DEPLOY_KEY: "prod:ledger|b" };

function build(t, env) {
  const dir = sandbox(t, {
    "bin/pnpm": tool("pnpm", 'echo "portal connects to ${VITE_XENON_DEPLOYMENT_URL:-}" >> "$LOG"\n'),
    "hosted/node_modules/.bin/convex": convex,
    "hosted/node_modules/.bin/tsc": tool("tsc"),
    "hosted/ledger/convex.json": "{}",
  });
  const script = join(dir, "web/scripts/deploy-vercel.sh");
  cpSync(join(root, "web/scripts/deploy-vercel.sh"), script);
  const result = run(dir, script, [], env);
  // The script's own path is the sandbox's.
  return { ...result, log: result.log.map((line) => line.replaceAll(/'?\/\S*\/(web|deploy-vercel\.sh)'?/g, "$1")) };
}
const pushed = (log) => log.filter((line) => line.endsWith(": pushed"));

test("Vercel builds the portal, then deploys the ledger, then the account service, each with only its own key", (t) => {
  const { status, output, log } = build(t, both);
  assert.equal(status, 0, output);
  const options = "deploy --codegen disable --typecheck disable --check-build-environment disable";
  assert.deepEqual(log, [
    "hosted: tsc --noEmit",
    "hosted: tsc --noEmit -p ledger/convex/tsconfig.json",
    `hosted: convex ${options} --cmd-url-env-var-name VITE_XENON_DEPLOYMENT_URL --cmd bash deploy-vercel.sh before-service [key prod:service|a] [ledger key]`,
    "hosted: pnpm --dir web run build:hosted",
    "portal connects to https://service.convex.test",
    `ledger: convex ${options} [key prod:ledger|b]`,
    "ledger: pushed",
    "hosted: pushed",
  ]);
  assert.equal(
    JSON.parse(readFileSync(join(root, "web/vercel.json"), "utf8")).buildCommand,
    "bash scripts/deploy-vercel.sh",
  );
});

test("without a ledger key the ledger is left alone", (t) => {
  const { status, log } = build(t, service);
  assert.equal(status, 0);
  assert.deepEqual(pushed(log), ["hosted: pushed"]);
});

test("a failed step deploys nothing after it", (t) => {
  for (const step of ["hosted: tsc*", "hosted: tsc*ledger*", "hosted: pnpm*", "ledger: convex*"]) {
    const { status, log } = build(t, { ...both, FAIL: step });
    assert.notEqual(status, 0, step);
    assert.deepEqual(pushed(log), [], step);
  }
});

test("a missing account key, or a ledger key that reaches the account deployment, is refused before anything runs", (t) => {
  for (const [env, error] of [
    [{}, /CONVEX_DEPLOY_KEY/],
    [{ ...service, CONVEX_LEDGER_DEPLOY_KEY: "prod:service|b" }, /ledger's own deployment/],
    [{ ...service, CONVEX_LEDGER_DEPLOY_KEY: "project:team:sync|b" }, /ledger's own deployment/],
  ]) {
    const { status, output, log } = build(t, env);
    assert.notEqual(status, 0);
    assert.match(output, error);
    assert.deepEqual(log, []);
  }
});

test("Git deploys only main", () => {
  const { git } = JSON.parse(readFileSync(join(root, "web/vercel.json"), "utf8"));
  assert.deepEqual(git, { deploymentEnabled: { "**": false, main: true } });
});

// --- The promotion ---

const staged = (id, createdAt, slug = "staging") => ({ id, createdAt, customEnvironment: slug && { slug } });

function promote(
  t,
  { deployments = [staged("dpl_old", 1), staged("dpl_new", 2)], serving = ["dpl_old", "dpl_prod"], build = 0 } = {},
) {
  const vercel = `#!/usr/bin/env bash
echo "vercel $*" >> "$LOG"
case "$1 $*" in
  list*) cat list.json ;;
  promote*) echo '{"deployment":{"id":"dpl_prod"}}' ;;
  inspect*--wait*) exit ${build} ;;
  inspect*) jq -n --arg id "$(head -1 serving)" '{$id}'; [[ "$(wc -l < serving)" -le 1 ]] || sed -i.bak 1d serving ;;
esac
`;
  const files = {
    "bin/vercel": vercel,
    "bin/sleep": "#!/usr/bin/env bash\n",
    "list.json": JSON.stringify({ deployments }),
    serving: serving.map((id) => `${id}\n`).join(""),
  };
  return run(sandbox(t, files), github("promote-vercel.sh"), [], {
    SHA: sha,
    SITE_URL: "https://account.test",
    VERCEL_ORG_ID: "team",
    VERCEL_PROJECT_ID: "project",
    VERCEL_TOKEN: "token",
  });
}

test("a promotion rebuilds the commit's newest staging deployment and waits until production serves it", (t) => {
  const { status, output, log } = promote(t);
  assert.equal(status, 0, output);
  assert.deepEqual(log, [
    `vercel list --environment staging --status READY --meta githubCommitSha=${sha} --json`,
    "vercel promote dpl_new --yes --json",
    "vercel inspect dpl_prod --wait --timeout 20m",
    "vercel inspect https://account.test --json",
    "vercel inspect https://account.test --json",
  ]);
});

test("a promotion without a staging deployment, with a failed build or still serving another one fails", (t) => {
  const notStaging = promote(t, { deployments: [staged("dpl_a", 1, null), staged("dpl_b", 2, "preview")] });
  assert.equal(notStaging.status, 1);
  assert.match(notStaging.output, /no ready staging deployment/);
  assert.equal(notStaging.log.length, 1);

  assert.notEqual(promote(t, { build: 1 }).status, 0);

  const stuck = promote(t, { serving: ["dpl_old"] });
  assert.equal(stuck.status, 1);
  assert.match(stuck.output, /still serves dpl_old/);
});

// --- The smoke check ---

const curl = `#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in
    https://convex.test/api/query) echo "convex" >> "$LOG"; cat convex.json ;;
    https://account.test/) echo "portal [$(cat)]\${VERCEL_ACCOUNT_BYPASS_SECRET:+ [secret in environment]}" >> "$LOG"; cat account.html ;;
  esac
done
`;

function smoke(t, { env = {}, serves = {} } = {}) {
  const files = {
    "bin/curl": curl,
    "bin/sleep": "#!/usr/bin/env bash\n",
    "convex.json": JSON.stringify({ status: "success", value: { protocol: "xenon-sync", profile: "hosted" } }),
    "account.html": '<script src="/assets/index-new.js"></script>',
    ...serves,
  };
  return run(sandbox(t, files), github("smoke-hosted.sh"), [], {
    CONVEX_CLOUD_URL: "https://convex.test",
    SITE_URL: "https://account.test",
    ...env,
  });
}

test("the smoke check needs the hosted service and the portal's own page", (t) => {
  assert.deepEqual(smoke(t).log, ["convex", "portal []"]);
  for (const [serves, error] of [
    [{ "convex.json": '{"status":"error"}' }, /convex_answers/],
    [{ "account.html": "<title>Log in to Vercel</title>" }, /portal_answers/],
  ]) {
    const { status, output } = smoke(t, { serves });
    assert.equal(status, 1);
    assert.match(output, error);
  }
});

test("the protection bypass secret reaches only the portal request, through curl's stdin", (t) => {
  const { status, log } = smoke(t, { env: { VERCEL_ACCOUNT_BYPASS_SECRET: "acct_secret_123" } });
  assert.equal(status, 0);
  assert.deepEqual(log, ["convex", 'portal [header = "x-vercel-protection-bypass: acct_secret_123"]']);

  const bad = smoke(t, { env: { VERCEL_ACCOUNT_BYPASS_SECRET: 'bad"value' } });
  assert.equal(bad.status, 1);
  assert.match(bad.output, /unsupported characters/);
});

// --- The workflow files, as GitHub and Pipeline read them ---

const workflow = (name) =>
  readFileSync(join(root, ".github/workflows", name), "utf8")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.replace(/\s+# .*$/, ""))
    .join("\n");

// The lines nested under `key: `, or that line's own value.
function under(yaml, key) {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => line.trimStart().startsWith(`${key}:`));
  assert.notEqual(start, -1, `no ${key}`);
  const indent = lines[start].search(/\S/);
  const length = lines.slice(start + 1).findIndex((line) => line.trim() && line.search(/\S/) <= indent);
  const nested = lines.slice(start + 1, length === -1 ? undefined : start + 1 + length);
  return [lines[start].slice(lines[start].indexOf(":") + 1), ...nested.map((line) => line.trim())]
    .map((line) => line.trim())
    .filter(Boolean);
}

const requiredSha = ["inputs:", "sha:", "required: true", "type: string"];
const withoutDescription = (lines) => lines.filter((line) => !line.startsWith("description:"));

test("Deploy Staging records what Vercel deployed from main outside production, and deploys only when dispatched", () => {
  const yaml = workflow("deploy-staging.yml");
  assert.deepEqual(under(yaml, "run-name"), [
    "Deploy Staging ${{ inputs.sha || github.event.client_payload.git.sha }}",
  ]);
  assert.deepEqual(withoutDescription(under(yaml, "on")), [
    "repository_dispatch:",
    "types: [vercel.deployment.success]",
    "workflow_dispatch:",
    ...requiredSha,
  ]);

  const check = under(yaml, "check").join("\n");
  for (const condition of [
    "github.event.client_payload.project.id == vars.VERCEL_PROJECT_ID",
    "github.event.client_payload.git.ref == 'main'",
    "github.event.client_payload.environment != 'production'",
    "run: .github/scripts/check-deploy-commit.sh",
  ])
    assert.ok(check.includes(condition), condition);

  const deployJob = under(yaml, "deploy");
  for (const line of [
    "name: Deploy Staging",
    "needs: check",
    "concurrency: { group: deploy-staging, cancel-in-progress: false }",
    "environment: hosted-staging",
    'run: vercel deploy --yes --environment staging --meta "githubCommitSha=$SHA"',
    "run: .github/scripts/smoke-hosted.sh",
  ])
    assert.ok(deployJob.includes(line), line);
  const step = deployJob.slice(
    0,
    deployJob.findIndex((line) => line.startsWith("run: vercel deploy")),
  );
  assert.equal(
    step.findLast((line) => line.startsWith("- ")),
    "- if: github.event_name == 'workflow_dispatch'",
  );
});

test("Promote Production runs only for a given commit that CI passed and staging deployed", () => {
  const yaml = workflow("promote-production.yml");
  assert.deepEqual(under(yaml, "run-name"), ["Promote Production ${{ inputs.sha }}"]);
  assert.deepEqual(withoutDescription(under(yaml, "on")), ["workflow_dispatch:", ...requiredSha]);

  const check = under(yaml, "check");
  assert.ok(check.includes("run: .github/scripts/check-deploy-commit.sh --promote"));
  assert.ok(!check.some((line) => line.startsWith("environment:")), "the check must not hold production's secrets");

  const deployJob = under(yaml, "deploy");
  for (const line of [
    "needs: check",
    "concurrency: { group: promote-production, cancel-in-progress: false }",
    "environment: hosted-production",
    "run: .github/scripts/promote-vercel.sh",
    "run: .github/scripts/smoke-hosted.sh",
  ])
    assert.ok(deployJob.includes(line), line);
});

test("every deployment job is bounded, reads only, and pins its actions to a full commit", () => {
  for (const name of ["deploy-staging.yml", "promote-production.yml"]) {
    const yaml = workflow(name);
    const uses = [...yaml.matchAll(/uses: (\S+)/g)].map(([, action]) => action);
    assert.ok(uses.length > 0);
    for (const action of uses) assert.match(action, /@[0-9a-f]{40}$/, name);
    assert.equal(yaml.match(/timeout-minutes: \d+/g).length, yaml.match(/runs-on:/g).length, name);
    assert.deepEqual(under(yaml, "permissions"), ["contents: read"], name);
    assert.doesNotMatch(yaml, /: write/, name);
  }
});
