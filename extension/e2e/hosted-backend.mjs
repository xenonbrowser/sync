// Runs hosted.e2e.mjs against a local Convex backend of its own, started for
// the run and removed afterwards. It never touches a configured deployment.
import { spawn, spawnSync } from "child_process";
import { existsSync, rmSync } from "fs";
import { join, resolve } from "path";

const HOSTED = resolve(import.meta.dirname, "../../hosted");
// The CLI would otherwise fetch the newest backend, so a run could change with no change here.
const BACKEND = "precompiled-2026-12-21-26984c6";
const SITE = "http://127.0.0.1:3211";
const env = { ...process.env, CONVEX_AGENT_MODE: "anonymous" };
const VARIABLES = {
  XENON_RP_ID: "account.xenonbrowser.com",
  XENON_REGISTRATION: "true",
  // convex.config.ts declares these. Empty leaves each provider off.
  AUTH_APPLE_CLIENT_ID: "",
  AUTH_APPLE_TEAM_ID: "",
  AUTH_APPLE_KEY_ID: "",
  AUTH_APPLE_PRIVATE_KEY: "",
  AUTH_GOOGLE_CLIENT_ID: "",
  AUTH_GOOGLE_CLIENT_SECRET: "",
  AUTH_GITHUB_CLIENT_ID: "",
  AUTH_GITHUB_CLIENT_SECRET: "",
};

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
  for (const path of written) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.on("exit", stop);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));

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

backend = spawn("pnpm", dev, { cwd: HOSTED, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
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

const test = spawn(process.execPath, [join(import.meta.dirname, "hosted.e2e.mjs")], { stdio: "inherit" });
test.on("exit", (code) => {
  if (code) console.error(`Backend log:\n${log}`);
  process.exit(code ?? 1);
});
