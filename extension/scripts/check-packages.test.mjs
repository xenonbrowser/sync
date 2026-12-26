import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { TARGETS } from "../targets.ts";
import { packageProblems } from "./check-packages.mjs";

const EXTENSION = resolve(import.meta.dirname, "..");
const SERVICE = ["https://accounts.example.test", "https://deployment.example.test"];
const BUILT = `connect("${SERVICE[0]}", \`${SERVICE[1]}\`); open("https://account.xenonbrowser.com/")`;

let dir;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A package with the committed manifest, texts and icons of `target`, after `change` had its way with them. */
function problems(target, change = () => {}) {
  dir = mkdtempSync(join(tmpdir(), "xenon-package-"));
  const write = (file, text) => writeFileSync(join(dir, file), text);
  mkdirSync(join(dir, "assets"));
  for (const part of ["_locales", "icons"]) cpSync(join(EXTENSION, part), join(dir, part), { recursive: true });
  for (const file of ["popup.html", "portal-approve.html", "background.js", "portal-content.js"]) write(file, "");
  for (const file of ["LICENSE", "NOTICE.md", "THIRD_PARTY_LICENSES.txt", "Unbounded-LICENSE.txt"]) write(file, "text");
  write("assets/service.js", BUILT);
  const json = (file, edit) => {
    const value = JSON.parse(readFileSync(file, "utf8"));
    edit(value);
    return JSON.stringify(value);
  };
  write("manifest.json", readFileSync(join(EXTENSION, TARGETS[target].manifest), "utf8"));
  change({
    write,
    manifest: (edit) => write("manifest.json", json(join(dir, "manifest.json"), edit)),
    messages: (locale, edit) => {
      const file = `_locales/${locale}/messages.json`;
      write(file, json(join(dir, file), edit));
    },
  });
  return packageProblems(TARGETS[target], dir, SERVICE);
}

it("accepts both committed manifests with their texts", () => {
  expect({ chromium: problems("chromium"), firefox: problems("firefox") }).toEqual({ chromium: [], firefox: [] });
});

it.each([
  [
    "a package without the accounts origin",
    "firefox",
    ({ write }) => write("assets/service.js", BUILT.replace(SERVICE[0], "")),
    `lacks ${SERVICE[0]}`,
  ],
  [
    "a package that names another service",
    "chromium",
    ({ write }) => write("assets/other.js", 'connect("https://other-1.convex.site")'),
    "contains the unexpected address https://other-1.convex.site",
  ],
  [
    "a file that no package needs",
    "chromium",
    ({ write }) => write("assets/popup.js.map", "{}"),
    "has assets/popup.js.map",
  ],
  [
    "a new required permission the listing does not explain",
    "firefox",
    ({ manifest }) => manifest((value) => value.permissions.push("cookies")),
    /^The required permissions is .*"cookies"/u,
  ],
  [
    "access to every site without asking",
    "chromium",
    ({ manifest }) => manifest((value) => (value.host_permissions = ["*://*/*"])),
    /^The required permissions is \["\*:\/\/\*\/\*"/u,
  ],
  [
    "a Firefox add-on with another ID, which would not update installed copies",
    "firefox",
    ({ manifest }) => manifest((value) => (value.browser_specific_settings.gecko.id = "other@example.test")),
    'The add-on ID is "other@example.test", not "sync@xenonbrowser.com"',
  ],
  [
    "updates from outside the store",
    "chromium",
    ({ manifest }) => manifest((value) => (value.update_url = "https://github.com/updates.xml")),
    "sets update_url",
  ],
  [
    "a handoff with another site",
    "chromium",
    ({ manifest }) => manifest((value) => value.content_scripts[0].matches.push("https://github.com/*")),
    /^The list of sites with a content script is /u,
  ],
  [
    "private windows",
    "chromium",
    ({ manifest }) => manifest((value) => (value.incognito = "spanning")),
    'incognito is "spanning", not "not_allowed"',
  ],
  [
    "a version stores refuse",
    "chromium",
    ({ manifest }) => manifest((value) => (value.version = "1.3.0-beta.1")),
    "has the version 1.3.0-beta.1, which stores refuse",
  ],
  [
    "a translated summary over a store's limit",
    "chromium",
    ({ messages }) => messages("de", (value) => (value.extDescription.message = "x".repeat(133))),
    "has a description in _locales/de/messages.json that Chrome Web Store refuses: over 132",
  ],
  [
    "a language without a name",
    "firefox",
    ({ messages }) => messages("ar", (value) => delete value.extName),
    "has no name in _locales/ar/messages.json",
  ],
])("refuses %s", (_name, target, change, problem) => {
  expect(problems(target, change)).toContainEqual(problem instanceof RegExp ? expect.stringMatching(problem) : problem);
});
