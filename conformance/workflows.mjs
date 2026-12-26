// Runs a workflow's scripts in a directory with stand-ins for their tools, and reads workflow files, for deploy.test.mjs
// and stores.test.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// A directory whose bin/ comes first on PATH. `files` maps a path to its content; a script starts with #!.
export function sandbox(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "xenon-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
    if (content.startsWith("#!")) chmodSync(join(dir, path), 0o755);
  }
  return dir;
}

export function run(dir, script, args, env) {
  const result = spawnSync(script, args, {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: [join(dir, "bin"), process.env.PATH].join(delimiter), LOG: join(dir, "log"), ...env },
  });
  const log = existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trimEnd().split("\n") : [];
  return { status: result.status, output: result.stdout + result.stderr, log };
}

export const workflow = (name) =>
  readFileSync(join(root, ".github/workflows", name), "utf8")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.replace(/\s+# .*$/, ""))
    .join("\n");

// The lines nested under `key: `, or that line's own value.
export function under(yaml, key) {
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
