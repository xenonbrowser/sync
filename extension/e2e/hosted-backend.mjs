// Runs the Xenon Account tests against a local Convex backend of its own, started
// for the run and removed afterwards. It never touches a configured deployment.
//
//   node e2e/hosted-backend.mjs [hosted.e2e.mjs] [accounts.e2e.mjs]
//
// On Linux the service also reaches its sign-in, mail and analytics providers, all
// of them providers.mjs. Elsewhere the backend trusts only certificates the system
// does, so accounts.e2e.mjs, which signs in with them, runs on Linux only.
import { spawn, spawnSync } from "child_process";
import { once } from "events";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { check, finish } from "./results.mjs";
import { providerVariables, startProviders } from "./providers.mjs";

const HOSTED = resolve(import.meta.dirname, "../../hosted");
// The CLI would otherwise fetch the newest backend, so a run could change with no change here.
const BACKEND = "precompiled-2026-12-21-26984c6";
const SITE = "http://127.0.0.1:3211";
const env = { ...process.env, CONVEX_AGENT_MODE: "anonymous" };
const linux = process.platform === "linux";
const tests =
  process.argv.length > 2 ? process.argv.slice(2) : ["hosted.e2e.mjs", ...(linux ? ["accounts.e2e.mjs"] : [])];
if (!linux && tests.includes("accounts.e2e.mjs")) {
  console.error("accounts.e2e.mjs runs on Linux only. CONTRIBUTING.md has the container for it.");
  process.exit(2);
}

// What the CLI writes beside the functions. One that exists belongs to someone's own deployment.
const written = [".env.local", ".convex", ".gitignore"].map((name) => join(HOSTED, name));
for (const path of written) {
  if (existsSync(path)) {
    console.error(`${path} exists. This run makes its own deployment there: move it away first.`);
    process.exit(2);
  }
}
if (
  await fetch(SITE).then(
    () => true,
    () => false,
  )
) {
  console.error(`Something already listens on ${SITE}. Stop it first.`);
  process.exit(2);
}

const cli = ["exec", "convex"];
const dev = [...cli, "dev", "--local-backend-version", BACKEND];
const work = mkdtempSync(join(tmpdir(), "xenonsync-providers-"));
let backend;
let log = "";

function stop() {
  // The CLI starts the backend as a child, so the whole group goes.
  if (backend?.pid && backend.exitCode === null) {
    try {
      process.kill(-backend.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const path of [...written, work]) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.on("exit", stop);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));

const providers = await startProviders(work, "https://accounts.example.test");
const VARIABLES = {
  XENON_RP_ID: "account.xenonbrowser.com",
  XENON_REGISTRATION: "true",
  ...providerVariables(),
};
// Creates the deployment, then fails because the variables are not set yet.
const created = spawnSync("pnpm", [...dev, "--once"], { cwd: HOSTED, env, encoding: "utf8" });
const set = spawnSync("pnpm", [...cli, "env", "set"], {
  cwd: HOSTED,
  env,
  encoding: "utf8",
  input: Object.entries(VARIABLES)
    .map(([name, value]) => `${name}=${value}\n`)
    .join(""),
});
if (set.status !== 0) {
  console.error(created.stdout, created.stderr, set.stdout, set.stderr);
  process.exit(1);
}

// The backend uses this proxy for every request of the service. The CLI, which gets the backend itself, does not.
const outside = { ALL_PROXY: providers.proxy, NO_PROXY: "127.0.0.1", SSL_CERT_FILE: providers.certFile };
backend = spawn("pnpm", dev, {
  cwd: HOSTED,
  env: { ...env, ...outside },
  detached: true,
  stdio: ["ignore", "pipe", "pipe"],
});
const ready = new Promise((done) => {
  for (const stream of [backend.stdout, backend.stderr])
    stream.on("data", (chunk) => {
      log += chunk;
      if (log.includes("Convex functions ready")) done(true);
    });
  backend.on("exit", () => done(false));
  AbortSignal.timeout(60_000).addEventListener("abort", () => done(false));
});
if (!(await ready)) {
  console.error(`The local backend did not start:\n${log}`);
  process.exit(1);
}

// Each test has accounts of its own, so they share the backend.
const { address, spki, proxy } = providers;
const { XENON_SYNC_E2E_BROWSER, XENON_SYNC_E2E_BROWSER_B = XENON_SYNC_E2E_BROWSER } = process.env;
const testEnv = {
  ...process.env,
  XENON_SYNC_E2E_BROWSER_B,
  XENON_SYNC_E2E_PROVIDERS: JSON.stringify({ address, spki, proxy }),
};
let failed = 0;
for (const name of tests) {
  console.log(`\n${name}`);
  const test = spawn(process.execPath, [join(import.meta.dirname, name)], { stdio: "inherit", env: testEnv });
  const [code] = await once(test, "exit");
  failed ||= code ?? 1;
}
if (linux) {
  // What the service counted for its analytics, and whom it talked to. docs/analytics.md has the rules.
  const convex = (...args) => spawnSync("pnpm", [...cli, ...args], { cwd: HOSTED, env, encoding: "utf8" });
  const report = convex("run", "metrics:report");
  const rows = JSON.parse(convex("data", "metrics", "--limit", "8000", "--format", "jsonArray").stdout || "[]");
  const totalOnly = ({ _id, _creationTime, day, name, shard, value, ...rest }) =>
    Object.keys(rest).length === 0 &&
    day % 86_400_000 === 0 &&
    /^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(name) &&
    [shard, value].every(Number.isSafeInteger);
  const { hosts, reports } = providers.seen;
  // The local backend itself reports to its makers, which no deployment's functions do.
  const refused = providers.seen.refused.filter((host) => !/\.(convex\.dev|sentry\.io)$/.test(host));
  check(
    "the service counts daily totals and nothing about a person",
    rows.length > 0 && rows.every(totalOnly),
    JSON.stringify(rows.find((row) => !totalOnly(row)) ?? `${rows.length} totals`),
  );
  check(
    "analytics get nothing while there are too few accounts",
    report.status === 0 && reports.length === 0,
    report.status === 0 ? "" : report.stderr,
  );
  check(
    "the service talks to its providers only",
    refused.length === 0,
    [...new Set(refused.length ? refused : hosts)].join(", "),
  );
  failed = finish("service", []) || failed;
}
if (failed) console.error(`Backend log:\n${log}`);
process.exit(failed ? 1 : 0);
