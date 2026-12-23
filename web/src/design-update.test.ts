/// <reference types="node" />
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "design-update.mjs");
const [A, B, C] = ["a", "b", "c"].map((digit) => digit.repeat(40));
const CONSUMERS = ["extension", "web"];
const TOKENS = CONSUMERS.map((dir) => `${dir}/node_modules/@xenonbrowser/design/src/styles/tokens.css`);
const tokens = (commit: string) => `:root { --xn-commit: "${commit}"; }\n`;
const workspace = (commit: string) => `packages:
  - extension
  - web
  - hosted
catalog:
  "@xenonbrowser/design": "github:xenonbrowser/design#${commit}"
`;
const lockfile = (commit: string) => `lockfileVersion: '9.0'

catalogs:
  default:
    '@xenonbrowser/design':
      specifier: github:xenonbrowser/design#${commit}
      version: https://codeload.github.com/xenonbrowser/design/tar.gz/${commit}

importers:
${["extension", "web"]
  .map(
    (dir) => `
  ${dir}:
    dependencies:
      '@xenonbrowser/design':
        specifier: 'catalog:'
        version: https://codeload.github.com/xenonbrowser/design/tar.gz/${commit}
`,
  )
  .join("")}
packages:

  '@xenonbrowser/design@https://codeload.github.com/xenonbrowser/design/tar.gz/${commit}':
    resolution: {gitHosted: true, integrity: sha512-${commit}, tarball: https://codeload.github.com/xenonbrowser/design/tar.gz/${commit}}
    version: 0.1.0
`;
// Stands in for `pnpm install` at the process boundary: resolves the workspace catalog pin into the lockfile and
// every consumer's installed tokens.css, as pnpm would. XENON_FAKE_PNPM=stale leaves the lockfile behind, as a failed
// resolution would, and XENON_FAKE_PNPM=<consumer> leaves that one consumer's files behind.
const fakePnpm = `#!/usr/bin/env node
const fs = require("node:fs");
const commit = fs.readFileSync("pnpm-workspace.yaml", "utf8").match(/design#([0-9a-f]{40})/)[1];
if (process.env.XENON_FAKE_PNPM !== "stale") fs.writeFileSync("pnpm-lock.yaml", (${lockfile})(commit));
for (const file of ${JSON.stringify(TOKENS)}) {
  if (!file.startsWith(process.env.XENON_FAKE_PNPM + "/")) fs.writeFileSync(file, (${tokens})(commit));
}
`;

type Release = { tag: string; version: string; commit: string; [key: string]: unknown };
const release = (version: string, commit: string, extra = {}): Release => ({
  tag: `v${version}`,
  version,
  commit,
  ...extra,
});
const released = (version: string, commit: string, extra = {}) =>
  release(version, commit, {
    files: { "src/styles/tokens.css": createHash("sha256").update(tokens(commit)).digest("hex") },
    ...extra,
  });

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A workspace pinned to A (v1.0.0) whose extension and web packages name the catalog pin, with the fake pnpm first on
 * PATH. */
function checkout(releases: Release[], webDesign = "catalog:") {
  const root = mkdtempSync(join(tmpdir(), "xenon-design-update-"));
  roots.push(root);
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  write("pnpm-workspace.yaml", workspace(A));
  write("pnpm-lock.yaml", lockfile(A));
  write("web/package.json", JSON.stringify({ name: "web", dependencies: { "@xenonbrowser/design": webDesign } }));
  write("hosted/package.json", JSON.stringify({ name: "hosted" }));
  write(
    "extension/package.json",
    JSON.stringify({ name: "extension", dependencies: { "@xenonbrowser/design": "catalog:" } }),
  );
  for (const file of TOKENS) write(file, tokens(A));
  write("bin/pnpm", fakePnpm);
  chmodSync(join(root, "bin/pnpm"), 0o755);
  write("releases.json", JSON.stringify({ releases }));
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const run = (args: string[] = [], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [SCRIPT, "--releases", "../releases.json", ...args], {
      cwd: join(root, "web"),
      encoding: "utf8",
      env: { ...process.env, ...env, PATH: `${join(root, "bin")}:${process.env.PATH}` },
    });
  const state = () => [read("pnpm-workspace.yaml"), read("pnpm-lock.yaml"), ...TOKENS.map(read)];
  return { read, run, state };
}
const pinned = (commit: string) => [workspace(commit), lockfile(commit), ...CONSUMERS.map(() => tokens(commit))];
const unchanged = pinned(A);

describe("design:update", () => {
  it("turns a newer stable release into one reproducible proposal, then finds nothing more to propose", () => {
    const repo = checkout([released("1.0.0", A), released("1.1.0", B)]);
    const check = repo.run();
    expect(check.status, check.stderr).toBe(1);
    expect(check.stdout).toMatch(/v1\.0\.0 -> v1\.1\.0/u);
    expect(repo.state()).toEqual(unchanged);

    const proposal = repo.run(["--write"]);
    expect(proposal.status, proposal.stderr).toBe(0);
    expect(repo.state()).toEqual(pinned(B));
    expect(proposal.stdout).toContain("pin from v1.0.0 to v1.1.0 for extension, web.");
    expect(proposal.stdout).toContain(
      `| To | [v1.1.0](https://github.com/xenonbrowser/design/releases/tag/v1.1.0) | \`${B}\` |`,
    );
    expect(proposal.stdout).toMatch(/^- `src\/styles\/tokens\.css`$/mu);

    const again = checkout([released("1.0.0", A), released("1.1.0", B)]);
    expect(again.run(["--write"]).status).toBe(0);
    expect(again.state()).toEqual(repo.state());

    const rerun = repo.run(["--write"]);
    expect(rerun.status, rerun.stderr).toBe(0);
    expect(rerun.stdout).toMatch(/^current {2}@xenonbrowser\/design v1\.1\.0 /u);
  });

  it.each([
    ["the pinned release is the newest", [released("1.0.0", A)]],
    [
      "the only newer releases are prereleases",
      [released("1.0.0", A), released("1.1.0-beta.1", B), released("1.2.0", C, { prerelease: true })],
    ],
    ["the only newer release is a draft", [released("1.0.0", A), release("1.1.0", B, { draft: true })]],
  ])("proposes nothing when %s", (_, releases) => {
    const repo = checkout(releases);
    const result = repo.run(["--write"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^current {2}@xenonbrowser\/design v1\.0\.0 /u);
    expect(repo.state()).toEqual(unchanged);
  });

  it.each([
    [
      "a tag is listed twice",
      [released("1.0.0", A), released("1.1.0", B), released("1.1.0", B)],
      /duplicate-release-mapping/u,
    ],
    [
      "one tag maps to two commits",
      [released("1.0.0", A), released("1.1.0", B), released("1.1.0", C)],
      /conflicting-release-mapping/u,
    ],
    [
      "the pinned release's tag moved",
      [released("1.0.0", C), released("1.1.0", B)],
      new RegExp(`pinned commit ${A} is no published xenonbrowser/design release: its tag moved`, "u"),
    ],
    [
      "a manifest names another commit",
      [
        released("1.0.0", A),
        released("1.1.0", B, { manifest: { name: "@xenonbrowser/design", version: "1.1.0", commit: C } }),
      ],
      /release-commit-mismatch/u,
    ],
  ])("stops with the reason when %s", (_, releases, error) => {
    const repo = checkout(releases);
    const result = repo.run(["--write"]);
    expect(result.status, result.stdout).toBe(2);
    expect(result.stderr).toMatch(error);
    expect(repo.state()).toEqual(unchanged);
  });

  it("puts the pin and lockfile back when the lockfile does not resolve the new pin", () => {
    const repo = checkout([released("1.0.0", A), released("1.1.0", B)]);
    const result = repo.run(["--write"], { XENON_FAKE_PNPM: "stale" });
    expect(result.status, result.stdout).toBe(2);
    expect(result.stderr).toMatch(/failed the shared update-proposal check in extension:\n {2}lockfile-mismatch/u);
    expect(repo.state()).toEqual(unchanged);
  });

  it.each(CONSUMERS)("puts every consumer back when only %s's installed files miss the release", (dir) => {
    const repo = checkout([released("1.0.0", A), released("1.1.0", B)]);
    const result = repo.run(["--write"], { XENON_FAKE_PNPM: dir });
    expect(result.status, result.stdout).toBe(2);
    expect(result.stderr).toContain(`failed the shared update-proposal check in ${dir}:`);
    expect(repo.state()).toEqual(unchanged);
  });

  it("refuses a consumer that pins the design package outside the workspace catalog", () => {
    const repo = checkout([released("1.0.0", A), released("1.1.0", B)], "0.2.0");
    const result = repo.run(["--write"]);
    expect(result.status, result.stdout).toBe(2);
    expect(result.stderr).toContain('web/package.json must name @xenonbrowser/design as "catalog:", found "0.2.0".');
    expect(repo.state()).toEqual(unchanged);
  });
});
