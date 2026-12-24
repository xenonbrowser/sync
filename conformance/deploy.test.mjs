// The hosted deployment workflows and their scripts, run against stand-ins for gh, curl, Convex and Vercel:
// node --test conformance/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = (name) => join(root, ".github/scripts", name);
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

function run(dir, name, args, env) {
  const result = spawnSync(script(name), args, {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: [join(dir, "bin"), process.env.PATH].join(delimiter), LOG: join(dir, "log"), ...env },
  });
  const log = existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trimEnd().split("\n") : [];
  return { status: result.status, output: result.stdout + result.stderr, log };
}

// --- The commit check ---

// Answers from the fixtures through the caller's own jq filter, as gh does.
const gh = `#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in
    */compare/*) file=compare ;;
    */deploy-staging.yml/runs) file=runs ;;
    */actions/runs/*/jobs) file="jobs-$(basename "$(dirname "$arg")")" ;;
  esac
  [[ "\${previous:-}" != --jq ]] || filter="$arg"
  previous="$arg"
done
jq -r "$filter" "$file.json"
`;

function checkCommit(t, { args = [], env = {}, compare = "ahead", runs = [] } = {}) {
  const files = { "bin/gh": gh, "compare.json": JSON.stringify({ status: compare }) };
  files["runs.json"] = JSON.stringify({ workflow_runs: runs.map(({ id, title }) => ({ id, display_title: title })) });
  for (const { id, conclusion } of runs)
    files[`jobs-${id}.json`] = JSON.stringify({
      jobs: [
        { name: "Check commit", conclusion: "success" },
        { name: "Deploy Staging", conclusion },
      ],
    });
  return run(sandbox(t, files), "check-deploy-commit.sh", args, {
    SHA: sha,
    DEFAULT_BRANCH: "main",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: "owner/repo",
    ...env,
  });
}

test("only a full SHA of a commit on main, from a run on main, may deploy", (t) => {
  assert.equal(checkCommit(t).status, 0);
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

test("only a commit whose Deploy Staging job succeeded may be promoted", (t) => {
  const promote = (runs) => checkCommit(t, { args: ["--staged"], runs });
  const title = `Deploy Staging ${sha}`;
  const skipped = { id: 1, title, conclusion: "skipped" };
  const deployed = { id: 2, title, conclusion: "success" };
  const other = { id: 3, title: `Deploy Staging ${"f".repeat(40)}`, conclusion: "success" };

  assert.equal(promote([other, skipped, deployed]).status, 0);
  for (const runs of [[], [other], [skipped]]) {
    const { status, output } = promote(runs);
    assert.equal(status, 1);
    assert.match(output, /Staging has not deployed/);
  }
});

// --- The deployment ---

// Each stand-in logs its call and the credentials it could read.
const record = `#!/usr/bin/env bash
record() {
  echo "$*\${CONVEX_DEPLOY_KEY:+ [convex $CONVEX_DEPLOY_KEY]}\${CONVEX_LEDGER_DEPLOY_KEY:+ [ledger]}\${VERCEL_TOKEN:+ [vercel]}\${VERCEL_ACCOUNT_BYPASS_SECRET:+ [account-bypass-env]}\${VERCEL_STATUS_BYPASS_SECRET:+ [status-bypass-env]}" >> "$LOG"
}
`;
const tool = (name) => `${record}record "$(basename "$PWD"): ${name} $1"\n`;
const pnpm = `${record}
if [[ "$1" != dlx ]]; then record "$*"; exit; fi
record "vercel $3 $VERCEL_PROJECT_ID"
case "$3" in
  pull)
    mkdir .vercel
    [[ "$VERCEL_PROJECT_ID" == account ]] && root=web || root=web/status
    echo "{\\"settings\\":{\\"rootDirectory\\":\\"$root\\"}}" > .vercel/project.json ;;
  build)
    mkdir -p .vercel/output/static
    echo '<script src="/assets/index-new.js"></script>' > .vercel/output/static/index.html
    echo '{"generatedAt":"2026-01-01T00:10:00.000Z"}' > .vercel/output/static/status.json ;;
esac
`;
const curl = `${record}
bypass=""
previous=""
for arg in "$@"; do
  if [[ "$previous" == --config && "$arg" == - ]]; then
    bypass="$(cat)"
  fi
  previous="$arg"
done
suffix="\${bypass:+ [cfg \${bypass}]}"
for arg in "$@"; do
  case "$arg" in
    https://convex.test/api/query) record "smoke convex$suffix"; cat convex.json ;;
    https://account.test/) record "smoke account$suffix"; cat account.html ;;
    https://status.test/status.json) record "smoke status$suffix"; cat status.json ;;
  esac
done
`;
const live = {
  "convex.json": JSON.stringify({ status: "success", value: { protocol: "xenon-sync", profile: "hosted" } }),
  "account.html": '<script src="/assets/index-new.js"></script>',
  "status.json": JSON.stringify({ generatedAt: "2026-01-01T00:10:00.000Z" }),
};
const settings = {
  CONVEX_DEPLOY_KEY: "prod:service|a",
  VERCEL_TOKEN: "token",
  VERCEL_ORG_ID: "team",
  VERCEL_ACCOUNT_PROJECT_ID: "account",
  VERCEL_STATUS_PROJECT_ID: "status",
  CONVEX_CLOUD_URL: "https://convex.test",
  ACCOUNT_PORTAL_URL: "https://account.test",
  STATUS_PAGE_URL: "https://status.test/",
};

function deploy(t, target, { env = {}, serves = {} } = {}) {
  const files = {
    "bin/pnpm": pnpm,
    "bin/curl": curl,
    "bin/sleep": "#!/usr/bin/env bash\n",
    "hosted/node_modules/.bin/convex": tool("convex"),
    "hosted/node_modules/.bin/tsc": tool("tsc"),
    "hosted/ledger/convex.json": "{}",
  };
  return run(sandbox(t, { ...files, ...live, ...serves }), "deploy-hosted.sh", [target], { ...settings, ...env });
}

const statusDeploy = [
  "vercel pull status [vercel]",
  "vercel build status",
  "vercel deploy status [vercel]",
  "smoke status",
];

test("a deployment updates Convex, then the portal, then the status page, each with only its own credential", (t) => {
  const { status, output, log } = deploy(t, "all", { env: { CONVEX_LEDGER_DEPLOY_KEY: "prod:ledger|b" } });
  assert.equal(status, 0, output);
  assert.deepEqual(log, [
    "--dir hosted run typecheck",
    "hosted: convex deploy [convex prod:service|a]",
    "hosted: tsc --noEmit",
    "ledger: convex deploy [convex prod:ledger|b]",
    "smoke convex",
    "vercel pull account [vercel]",
    "vercel build account",
    "vercel deploy account [vercel]",
    "smoke account",
    ...statusDeploy,
  ]);
});

test("without a ledger key the ledger is left alone", (t) => {
  const { status, log } = deploy(t, "all", { env: { CONVEX_LEDGER_DEPLOY_KEY: "" } });
  assert.equal(status, 0);
  assert.deepEqual(
    log.filter((line) => line.includes("convex deploy")),
    ["hosted: convex deploy [convex prod:service|a]"],
  );
});

test("a ledger key that reaches the account deployment is refused before anything deploys", (t) => {
  for (const key of ["prod:service|b", "project:team:sync|b"]) {
    const { status, output, log } = deploy(t, "all", { env: { CONVEX_LEDGER_DEPLOY_KEY: key } });
    assert.equal(status, 1);
    assert.match(output, /ledger's own deployment/);
    assert.deepEqual(log, []);
  }
});

test("Vercel is not touched while Convex does not answer", (t) => {
  const { status, log } = deploy(t, "all", { serves: { "convex.json": '{"status":"error"}' } });
  assert.equal(status, 1);
  assert.ok(log.includes("smoke convex"));
  assert.deepEqual(
    log.filter((line) => line.startsWith("vercel")),
    [],
  );
});

test("a site that still serves an earlier build fails the deployment", (t) => {
  for (const [serves, error] of [
    [{ "account.html": '<script src="/assets/index-old.js"></script>' }, /portal_serves_build/],
    [{ "status.json": '{"generatedAt":"2026-01-01T00:00:00.000Z"}' }, /status_serves_build/],
  ]) {
    const { status, output } = deploy(t, "all", { serves });
    assert.equal(status, 1);
    assert.match(output, error);
  }
});

test("a project ID of the other site is refused before its deployment", (t) => {
  const { status, output, log } = deploy(t, "status", { env: { VERCEL_STATUS_PROJECT_ID: "account" } });
  assert.equal(status, 1);
  assert.match(output, /another Root Directory/);
  assert.deepEqual(log, ["vercel pull account [vercel]"]);
});

test("a status refresh deploys the status page alone, without Convex or portal settings", (t) => {
  const unset = ["CONVEX_DEPLOY_KEY", "CONVEX_CLOUD_URL", "VERCEL_ACCOUNT_PROJECT_ID", "ACCOUNT_PORTAL_URL"];
  const env = Object.fromEntries(unset.map((name) => [name, undefined]));
  const { status, output, log } = deploy(t, "status", { env });
  assert.equal(status, 0, output);
  assert.deepEqual(log, statusDeploy);
});

test("Vercel protection bypass secrets reach only their own smoke check via curl stdin config", (t) => {
  const { status, output, log } = deploy(t, "all", {
    env: {
      VERCEL_ACCOUNT_BYPASS_SECRET: "acct_secret_123",
      VERCEL_STATUS_BYPASS_SECRET: "stat_secret_456",
    },
  });
  assert.equal(status, 0, output);
  assert.deepEqual(log, [
    "--dir hosted run typecheck",
    "hosted: convex deploy [convex prod:service|a]",
    "smoke convex",
    "vercel pull account [vercel]",
    "vercel build account",
    "vercel deploy account [vercel]",
    'smoke account [cfg header = "x-vercel-protection-bypass: acct_secret_123"]',
    "vercel pull status [vercel]",
    "vercel build status",
    "vercel deploy status [vercel]",
    'smoke status [cfg header = "x-vercel-protection-bypass: stat_secret_456"]',
  ]);

  const bad = deploy(t, "status", { env: { VERCEL_STATUS_BYPASS_SECRET: 'bad"value' } });
  assert.equal(bad.status, 1);
  assert.match(bad.output, /unsupported characters/);
});

// --- The workflow files, as GitHub and the GitHub Scheduler read them ---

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

test("Deploy Staging runs after CI on main or for a given commit, and skips without credentials", () => {
  const yaml = workflow("deploy-staging.yml");
  assert.deepEqual(under(yaml, "run-name"), ["Deploy Staging ${{ inputs.sha || github.event.workflow_run.head_sha }}"]);
  assert.deepEqual(withoutDescription(under(yaml, "on")), [
    "workflow_run:",
    'workflows: ["CI"]',
    "types: [completed]",
    "branches: [main]",
    "workflow_dispatch:",
    ...requiredSha,
  ]);

  const check = under(yaml, "check").join("\n");
  for (const condition of [
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.event != 'pull_request'",
    "github.event.workflow_run.head_branch == 'main'",
    "run: .github/scripts/check-deploy-commit.sh",
    "CONFIGURED: ${{ secrets.CONVEX_DEPLOY_KEY != '' && secrets.VERCEL_TOKEN != '' }}",
  ])
    assert.ok(check.includes(condition), condition);

  const deployJob = under(yaml, "deploy");
  for (const line of [
    "name: Deploy Staging",
    "needs: check",
    "if: needs.check.outputs.configured == 'true'",
    "concurrency: { group: deploy-staging, cancel-in-progress: false }",
    "environment: hosted-staging",
    "ref: ${{ inputs.sha || github.event.workflow_run.head_sha }}",
    "VERCEL_ACCOUNT_BYPASS_SECRET: ${{ secrets.VERCEL_ACCOUNT_BYPASS_SECRET }}",
    "VERCEL_STATUS_BYPASS_SECRET: ${{ secrets.VERCEL_STATUS_BYPASS_SECRET }}",
    "run: .github/scripts/deploy-hosted.sh all",
  ])
    assert.ok(deployJob.includes(line), line);
});

test("Promote Production runs only for a given commit that staging deployed", () => {
  const yaml = workflow("promote-production.yml");
  assert.deepEqual(under(yaml, "run-name"), ["Promote Production ${{ inputs.sha }}"]);
  assert.deepEqual(withoutDescription(under(yaml, "on")), ["workflow_dispatch:", ...requiredSha]);

  const check = under(yaml, "check");
  assert.ok(check.includes("run: .github/scripts/check-deploy-commit.sh --staged"));
  assert.ok(!check.some((line) => line.startsWith("environment:")), "the check must not hold production's secrets");

  const deployJob = under(yaml, "deploy");
  for (const line of [
    "needs: check",
    "concurrency: { group: promote-production, cancel-in-progress: false }",
    "environment: hosted-production",
    "ref: ${{ inputs.sha }}",
    "VERCEL_ACCOUNT_BYPASS_SECRET: ${{ secrets.VERCEL_ACCOUNT_BYPASS_SECRET }}",
    "VERCEL_STATUS_BYPASS_SECRET: ${{ secrets.VERCEL_STATUS_BYPASS_SECRET }}",
    "run: .github/scripts/deploy-hosted.sh all",
  ])
    assert.ok(deployJob.includes(line), line);
});

test("Status refresh is dispatched, deploys main's status page and replaces a refresh under way", () => {
  const yaml = workflow("status-refresh.yml");
  assert.deepEqual(withoutDescription(under(yaml, "on")), [
    "workflow_dispatch:",
    "inputs:",
    "environment:",
    "type: choice",
    "options: [production, staging]",
    "default: production",
  ]);
  assert.deepEqual(under(yaml, "concurrency"), ["{ group: status-refresh, cancel-in-progress: true }"]);
  const refresh = under(yaml, "refresh");
  for (const line of [
    "name: ${{ inputs.environment == 'staging' && 'hosted-staging' || 'hosted-production' }}",
    "ref: main",
    "VERCEL_STATUS_BYPASS_SECRET: ${{ secrets.VERCEL_STATUS_BYPASS_SECRET }}",
    "run: .github/scripts/deploy-hosted.sh status",
  ])
    assert.ok(refresh.includes(line), line);
  assert.ok(!refresh.some((line) => line.includes("VERCEL_ACCOUNT_BYPASS_SECRET")));
});

test("every deployment job is bounded, reads only, and pins its actions to a full commit", () => {
  for (const name of ["deploy-staging.yml", "promote-production.yml", "status-refresh.yml"]) {
    const yaml = workflow(name);
    const uses = [...yaml.matchAll(/uses: (\S+)/g)].map(([, action]) => action);
    assert.ok(uses.length > 0);
    for (const action of uses) assert.match(action, /@[0-9a-f]{40}$/, name);
    assert.equal(yaml.match(/timeout-minutes: \d+/g).length, yaml.match(/runs-on:/g).length, name);
    assert.deepEqual(under(yaml, "permissions"), ["contents: read"], name);
    assert.doesNotMatch(yaml, /: write/, name);
  }
});
