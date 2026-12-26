import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { BROWSERS, TARGETS } from "./targets.ts";

const CAPABILITIES = {
  xenonAccount: "Xenon Account",
  ownServer: "Your own server",
  bookmarks: "Bookmarks",
  history: "History",
  tabs: "Open tabs",
  tabGroups: "Tab groups",
  sendTab: "Sending a tab",
  siteIcons: "Site icons in the account portal",
  privateWindows: "Private windows",
};
const answer = (yes: boolean) => (yes ? "yes" : "no");

it("documents the browsers and capabilities of the target table", () => {
  const rows = [
    ...BROWSERS.map(({ browser, version, system, target, ownServer, xenonAccount, without = [] }) => [
      browser,
      version,
      system,
      target,
      ...[ownServer, xenonAccount].map((ran) => (ran ? "passed" : "not run")),
      without.map((key) => `no ${CAPABILITIES[key].toLowerCase()}`).join(", ") || "all",
    ]),
    ...Object.entries(CAPABILITIES).map(([key, name]) => [
      name,
      ...Object.values(TARGETS).map(({ capabilities }) => answer(capabilities[key as keyof typeof CAPABILITIES])),
    ]),
  ].map((cells) => `| ${cells.join(" | ")} |`);
  const documented = readFileSync(new URL("../docs/browsers.md", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => /^\| \w/u.test(line) && !line.startsWith("| Browser |"));
  expect(documented).toEqual(rows);
});
