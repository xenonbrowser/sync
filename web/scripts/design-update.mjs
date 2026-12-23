// `pnpm --dir web run design:update`: the one updater for the workspace's
// @xenonbrowser/design pin (CONTRIBUTING.md, "Design updates"). Every workspace
// package that uses the design package names `catalog:`, so one pin in
// pnpm-workspace.yaml serves the dashboard, the account portal, the status page
// and both extension packages. It selects the newest stable design release with the
// package's shared update-proposal check and reports it. With --write it pins
// that release's full source commit, regenerates pnpm-lock.yaml with
// `pnpm install`, checks the pin, the lockfile and every consumer's installed
// files against the release with the same shared check, and prints the pull
// request body. A failed check puts both files back.
//
//   node scripts/design-update.mjs [--write] [--releases <file>]
//
// --releases reads the release list ({ "releases": [{ tag, version, commit,
// draft?, prerelease?, manifest?, files? }] }) from a file instead of GitHub,
// for a reviewed or offline run. Exit 0: current or written, 1: an update is
// available, 2: error.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { selectNextDesignRelease, validateUpdateProposal } from "@xenonbrowser/design/check/update-proposal";
import { readDesignPin } from "./build-design-static.mjs";

const NAME = "@xenonbrowser/design";
const REPO = "xenonbrowser/design";
const WORKSPACE = "pnpm-workspace.yaml";
const LOCKFILE = "pnpm-lock.yaml";

class Stop extends Error {}
const issues = (result) => result.issues.map((issue) => `  ${issue.code}: ${issue.message}`).join("\n");
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** The pnpm workspace root at or above the working directory. */
function workspaceRoot(dir = process.cwd()) {
  while (!existsSync(join(dir, WORKSPACE))) {
    if (dirname(dir) === dir) throw new Stop(`No ${WORKSPACE} at or above ${process.cwd()}.`);
    dir = dirname(dir);
  }
  return dir;
}

async function github(path) {
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
  });
  if (!response.ok) throw new Stop(`GET ${path}: ${response.status}`);
  return response.json();
}

/** Every design release on GitHub with its tag's commit and, from its manifest asset, its file checksums. */
async function fetchReleases() {
  const releases = (await github(`repos/${REPO}/releases?per_page=100`)).filter((release) => !release.draft);
  return {
    releases: await Promise.all(
      releases.map(async (release) => {
        const version = release.tag_name.replace(/^v/u, "");
        const { sha: commit } = await github(`repos/${REPO}/commits/${encodeURIComponent(release.tag_name)}`);
        const record = { tag: release.tag_name, version, commit, prerelease: release.prerelease };
        const asset = release.assets.find((file) => file.name === `xenonbrowser-design-${version}.manifest.json`);
        if (!asset) return record;
        const response = await fetch(asset.browser_download_url);
        if (!response.ok) throw new Stop(`GET ${asset.browser_download_url}: ${response.status}`);
        const { files, ...manifest } = await response.json();
        return { ...record, manifest, files };
      }),
    ),
  };
}

/** The workspace packages that depend on the design package, each with its package.json. */
function consumers(root) {
  const block = readFileSync(join(root, WORKSPACE), "utf8").match(/^packages:\n((?:\s+-.*\n)+)/mu)?.[1] ?? "";
  return [...block.matchAll(/^\s+-\s+"?([^"\n]+?)"?\s*$/gmu)]
    .map(([, dir]) => ({ dir, pkg: JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) }))
    .filter(({ pkg }) => pkg.dependencies?.[NAME] ?? pkg.devDependencies?.[NAME]);
}

function body({ current, next, consumerDirs }) {
  const before = current.files ?? {};
  const after = next.files ?? {};
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((file) => file !== "package.json" && before[file] !== after[file])
    .sort()
    .map((file) => `- \`${file}\`${!before[file] ? " (added)" : !after[file] ? " (removed)" : ""}`);
  const link = (release) => `[${release.tag}](https://github.com/${REPO}/releases/tag/${release.tag})`;
  return `Updates the workspace's ${NAME} pin from ${current.tag} to ${next.tag} for ${consumerDirs.join(", ")}.

| | Release | Source commit |
| --- | --- | --- |
| From | ${link(current)} | \`${current.commit}\` |
| To | ${link(next)} | \`${next.commit}\` |

Design changes: https://github.com/${REPO}/compare/${current.commit}...${next.commit}

\`pnpm --dir web run design:update --write\` pinned the release commit in ${WORKSPACE}, regenerated ${LOCKFILE} and
checked both, and every consumer's installed files, against the release with the design package's shared
update-proposal check.

## Package files that change

${changed.length ? changed.join("\n") : "None. The release ships the same files."}

## Checks

- CI runs the web, hosted, extension and js suites. \`pnpm --dir web run design:check\` covers the dashboard, the
  account portal and the status page offline at every viewport. \`pnpm --dir extension run design:check\` covers the
  Chromium and Firefox extension packages offline.
- Build the single-container image (\`docker buildx bake\`) and run \`standalone/check.sh <screenshot directory>\`: the
  dashboard's styles, fonts and images load with every other host unreachable, and the served design bundle matches
  the pin.
- Attach the dashboard, account portal, status page and extension screenshots from these runs here before merging.

## Hold or roll back

To hold this update, leave this pull request open or close it. To roll it back after merging, revert its merge commit:
the previous pin and lockfile come back, and other design consumers are unaffected.
`;
}

async function main(args) {
  const write = args.includes("--write");
  const releaseMetadata = args.includes("--releases")
    ? JSON.parse(readFileSync(args[args.indexOf("--releases") + 1], "utf8"))
    : await fetchReleases();
  const root = workspaceRoot();
  const original = Object.fromEntries(
    [WORKSPACE, LOCKFILE].map((file) => [file, readFileSync(join(root, file), "utf8")]),
  );

  let pin;
  try {
    pin = readDesignPin(root);
  } catch (error) {
    throw new Stop(error.message);
  }
  const matches = releaseMetadata.releases.filter((release) => release.commit === pin.commit && !release.draft);
  if (matches.length !== 1) {
    throw new Stop(
      matches.length
        ? `The pinned commit ${pin.commit} belongs to several releases (${matches.map((release) => release.tag).join(", ")}). Fix the design releases first.`
        : `The pinned commit ${pin.commit} is no published ${REPO} release: its tag moved or was deleted. Pin a release's commit by hand, then rerun.`,
    );
  }
  const current = matches[0];

  const choice = selectNextDesignRelease({
    current: { version: current.version, commit: pin.commit },
    releaseMetadata,
  });
  if (!choice.ok) throw new Stop(`${choice.reason}:\n${issues(choice)}`);
  if (choice.action === "noop") {
    console.log(`current  ${NAME} ${current.tag} (${pin.commit})`);
    return 0;
  }
  const next = choice.selected;
  if (!write) {
    console.log(`update   ${NAME} ${current.tag} -> ${next.tag} (${next.commit}). Run with --write to propose it.`);
    return 1;
  }
  if (!next.files)
    throw new Stop(`${next.tag} has no release manifest with file checksums, so its install cannot be checked.`);

  const specifier = `github:${REPO}#${next.commit}`;
  const install = () => spawnSync("pnpm", ["install"], { cwd: root, stdio: ["ignore", 2, 2] }).status === 0;
  writeFileSync(join(root, WORKSPACE), original[WORKSPACE].replace(pin.specifier, specifier));
  const consumerDirs = [];
  try {
    if (!install()) throw new Stop("pnpm install failed.");
    // A Git pin's package.json carries the design repository's committed version, not the tag's, so the installed
    // files match the release's checksums apart from package.json.
    const { "package.json": _, ...expectedPackageFiles } = next.files;
    const lockfile = readFileSync(join(root, LOCKFILE), "utf8");
    const packages = consumers(root);
    if (!packages.length) throw new Stop(`No workspace package depends on ${NAME}.`);
    for (const { dir, pkg } of packages) {
      const declared = pkg.dependencies?.[NAME] ?? pkg.devDependencies?.[NAME];
      if (declared !== "catalog:")
        throw new Stop(`${dir}/package.json must name ${NAME} as "catalog:", found "${declared}".`);
    }
    // pnpm resolves `catalog:` to the workspace pin, so the shared check compares that pin across consumers.
    const consumerPackageJson = packages.map(({ pkg }) => ({
      ...pkg,
      dependencies: { ...pkg.dependencies, [NAME]: specifier },
    }));
    for (const { dir } of packages) {
      const installed = join(root, dir, "node_modules", NAME);
      const files = Object.fromEntries(
        Object.keys(expectedPackageFiles)
          .filter((file) => existsSync(join(installed, file)))
          .map((file) => [file, sha256(join(installed, file))]),
      );
      const result = validateUpdateProposal({
        mode: "release",
        proposed: { version: next.version, tag: next.tag, commit: next.commit, specifier },
        current: { version: current.version, commit: pin.commit },
        releaseMetadata,
        consumerPackageJson,
        lockfile,
        buildAssetManifest: { packageName: NAME, files },
        expectedPackageFiles,
      });
      if (!result.ok)
        throw new Stop(
          `The proposed ${next.tag} pin failed the shared update-proposal check in ${dir}:\n${issues(result)}`,
        );
      consumerDirs.push(dir);
    }
  } catch (error) {
    for (const [file, text] of Object.entries(original)) writeFileSync(join(root, file), text);
    install();
    throw error;
  }
  console.log(body({ current, next, consumerDirs }));
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(error instanceof Stop ? error.message : error.stack);
    process.exitCode = 2;
  },
);
