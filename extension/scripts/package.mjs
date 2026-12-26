// `pnpm run package [version]`: builds, checks and packs both extension packages from the checked-out commit into
// dist-packages/, for the origins in VITE_XENON_ACCOUNTS_URL and VITE_XENON_DEPLOYMENT_URL. The version defaults to
// the one in VERSION. The same commit, version and origins give the same bytes on every computer. Writes:
//
//   xenon-sync-extension-chromium-<version>.zip  for Chrome Web Store and Opera Add-ons
//   xenon-sync-extension-firefox-<version>.zip   for addons.mozilla.org, unsigned
//   xenon-sync-extension-source-<version>.zip    what store reviewers rebuild; checked here to give both packages
//   xenon-sync-extension-<version>.json          targets, digests, store states, browser coverage and listing
//                                                (docs/releasing.md)
//   SHA256SUMS                                    of the ZIP files
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import listing from "../store/listing.json" with { type: "json" };
import { BROWSERS, TARGETS } from "../targets.ts";
import { checkPackages, packageFiles, serviceOrigins } from "./check-packages.mjs";

const EXTENSION = resolve(import.meta.dirname, "..");
const ROOT = resolve(EXTENSION, "..");
const OUT = join(EXTENSION, "dist-packages");
const temp = mkdtempSync(join(tmpdir(), "xenon-package-"));

const version = process.argv[2] ?? readFileSync(join(ROOT, "VERSION"), "utf8").trim();
const [accounts, deployment] = serviceOrigins();
const run = (command, args, options) =>
  execFileSync(command, args, { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"], ...options });
// Objects go to a throwaway store, so packing leaves nothing in the repository.
const gitEnv = {
  ...process.env,
  GIT_DIR: read("git", ["rev-parse", "--absolute-git-dir"]),
  GIT_OBJECT_DIRECTORY: join(temp, "objects"),
  GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(ROOT, read("git", ["rev-parse", "--git-path", "objects"])),
  // ZIP entries hold local time.
  TZ: "UTC",
};

function read(command, args, options) {
  return execFileSync(command, args, { cwd: ROOT, encoding: "utf8", ...options }).trim();
}

const revision = read("git", ["rev-parse", "HEAD"]);
const committed = read("git", ["log", "-1", "--format=%cI"]);

/** Packs what `add` puts on top of `base` in `dir`. Git gives the entries a fixed order, mode and time, and storing
 * them uncompressed keeps the bytes independent of the zlib they are packed with. */
function pack(name, dir, add, base = "--empty") {
  const env = { ...gitEnv, GIT_WORK_TREE: dir, GIT_INDEX_FILE: join(temp, `${name}.index`) };
  run("git", ["read-tree", base], { cwd: dir, env });
  run("git", ["add", ...add], { cwd: dir, env });
  const tree = read("git", ["write-tree"], { cwd: dir, env });
  const file = `xenon-sync-extension-${name}-${version}.zip`;
  run("git", ["archive", "--format=zip", "-0", `--mtime=${committed}`, "-o", join(OUT, file), tree], { env });
  return { file, ...digest(file) };
}

function digest(file) {
  const bytes = readFileSync(join(OUT, file));
  return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
}

const contents = (dir) =>
  packageFiles(dir).map(
    (file) =>
      `${file} ${createHash("sha256")
        .update(readFileSync(join(dir, file)))
        .digest("hex")}`,
  );

function build(root) {
  for (const script of ["build", "build:firefox"]) run("pnpm", ["--dir", "extension", "run", script], { cwd: root });
}

/** Rebuilds from the source archive alone, with the packages this computer already downloaded. */
function checkSource(file) {
  const root = join(temp, "source");
  run("unzip", ["-q", join(OUT, file), "-d", root]);
  run("pnpm", ["install", "--frozen-lockfile", "--offline"], { cwd: root });
  build(root);
  for (const { outDir } of Object.values(TARGETS)) {
    const [ours, theirs] = [EXTENSION, join(root, "extension")].map((dir) => contents(join(dir, outDir)));
    const different = [...new Set([...ours, ...theirs])].filter(
      (line) => !ours.includes(line) || !theirs.includes(line),
    );
    if (different.length) throw new Error(`The source archive builds another ${outDir}:\n${different.join("\n")}`);
  }
}

const manifests = Object.values(TARGETS).map(({ manifest }) => join(EXTENSION, manifest));
const originals = manifests.map((file) => readFileSync(file, "utf8"));

try {
  const changed = read("git", ["status", "--porcelain"]);
  if (changed) throw new Error(`A package holds one commit. Commit or remove these first:\n${changed}`);
  // A prerelease has its release's version: a manifest takes numbers only.
  for (const [i, file] of manifests.entries())
    writeFileSync(file, originals[i].replace(/("version": ")[^"]+/u, `$1${version.split("-")[0]}`));

  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT);
  mkdirSync(gitEnv.GIT_OBJECT_DIRECTORY);
  build(ROOT);
  checkPackages(EXTENSION);

  const targets = Object.entries(TARGETS).map(([id, { outDir, stores, handoffOrigins, capabilities }]) => {
    const dir = join(EXTENSION, outDir);
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    const minimumVersion =
      manifest.minimum_chrome_version ?? manifest.browser_specific_settings.gecko.strict_min_version;
    const packed = pack(id, dir, ["--all", "--force", "."]);
    // No store has it yet. .github/workflows/extension-stores.yml writes down what each one says later.
    const states = Object.fromEntries(
      Object.entries(stores).map(([store, item]) => [store, { id: item, state: "built", url: null }]),
    );
    return [id, { ...packed, version: manifest.version, stores: states, minimumVersion, handoffOrigins, capabilities }];
  });
  // The commit with the manifests' version, so a rebuild gives the same files.
  const source = pack("source", ROOT, ["--update"], "HEAD");
  checkSource(source.file);

  const values = {
    version,
    accounts,
    deployment,
    node: readFileSync(join(ROOT, ".node-version"), "utf8").trim(),
    pnpm: JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).packageManager.split("@")[1],
  };
  const summaries = readdirSync(join(EXTENSION, "_locales")).map((locale) => {
    const messages = JSON.parse(readFileSync(join(EXTENSION, "_locales", locale, "messages.json"), "utf8"));
    return [locale, { name: messages.extName.message, summary: messages.extDescription.message }];
  });
  const manifest = {
    schema: 1,
    version,
    revision,
    targets: Object.fromEntries(targets),
    source,
    browsers: BROWSERS,
    listing: {
      ...listing,
      locales: Object.fromEntries(summaries),
      reviewerNotes: listing.reviewerNotes.join(" ").replace(/\{(\w+)\}/gu, (_, name) => values[name]),
    },
  };
  writeFileSync(join(OUT, `xenon-sync-extension-${version}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  // Not of the JSON file, which changes as the stores review the packages.
  const sums = readdirSync(OUT)
    .filter((file) => file.endsWith(".zip"))
    .sort()
    .map((file) => `${digest(file).sha256}  ${file}\n`);
  writeFileSync(join(OUT, "SHA256SUMS"), sums.join(""));
  console.log(`Packed ${revision} into ${OUT}\n${sums.join("")}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  for (const [i, file] of manifests.entries()) writeFileSync(file, originals[i]);
  rmSync(temp, { recursive: true, force: true });
}
