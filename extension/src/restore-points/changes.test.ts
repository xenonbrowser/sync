import { expect, it, vi } from "vitest";
import { combineRulesets, NO_RULES } from "../rulesets/effective";
import type { PointNode } from "./format";

vi.mock("../bookmarks", () => ({ readLiveBookmarks: vi.fn() }));
vi.mock("./restore", () => ({ loadRestorePoint: vi.fn() }));

import { comparePoints, MAX_LISTED_CHANGES } from "./changes";

const BAR = "00000000-0000-7000-8000-000000000001";
const ROOTS = new Map([[BAR, "Bookmarks bar"]]);
const folder = (o: string, p = BAR, t = o): PointNode => ({ o, k: "f", t, p, x: "a" });
const page = (o: string, p = BAR, t = o, u = `https://${o}.example/`): PointNode => ({ o, k: "b", t, u, p, x: "a" });
const compare = (older: PointNode[], newer: PointNode[], rules = NO_RULES) => comparePoints(older, newer, rules, ROOTS);

it("lists a deleted folder once, with how much went with it", () => {
  const older = [folder("trips"), folder("rome", "trips"), page("hotel", "rome"), page("map", "trips"), page("news")];

  const { counts, changes } = compare(older, [page("news")]);

  expect(counts).toEqual({ added: 0, removed: 4, edited: 0, moved: 0 });
  expect(changes).toEqual([
    {
      id: "trips",
      change: "removed",
      kind: "folder",
      title: "trips",
      url: null,
      inside: 3,
      folder: { id: BAR, path: ["Bookmarks bar"], restorable: true },
      movedTo: null,
      was: null,
    },
  ]);
});

it("tells an edit from a move, and ignores a new place in the same folder", () => {
  const older = [folder("a"), folder("b"), page("x", "a"), page("y", "a"), page("z", "a")];
  const newer = [folder("a"), folder("b"), page("x", "a", "X!"), page("y", "b"), { ...page("z", "a"), x: "b" }];

  const { counts, changes } = compare(older, newer);

  expect(counts).toEqual({ added: 0, removed: 0, edited: 1, moved: 1 });
  expect(changes).toMatchObject([
    { change: "edited", title: "X!", was: { title: "x", url: "https://x.example/" } },
    { change: "moved", title: "y", folder: { path: ["Bookmarks bar", "a"] }, movedTo: ["Bookmarks bar", "b"] },
  ]);
});

it("can't restore a folder the backup doesn't have", () => {
  const { changes } = compare([folder("kept")], [folder("kept"), folder("new"), page("in-kept", "kept")]);

  expect(changes.map(({ title, folder }) => [title, folder.restorable])).toEqual([
    ["new", true],
    ["in-kept", true],
  ]);
  const [inNew] = compare([], [folder("new")].concat(page("p", "elsewhere"))).changes.slice(1);
  expect(inNew.folder.restorable).toBe(false);
});

it("leaves out what the rules keep from this browser", () => {
  const rules = combineRulesets([
    {
      v: 1,
      name: "Private",
      isDefault: false,
      rules: [
        { id: "r1", kind: "blockDomain", domain: "blocked.example" },
        { id: "r2", kind: "excludeFolder", folderId: "private" },
      ],
    },
  ]);

  const older = [
    page("blocked"),
    folder("private"),
    page("secret", "private"),
    page("old", BAR, "old", "javascript:1"),
  ];

  expect(compare(older, [], rules)).toEqual({ counts: { added: 0, removed: 0, edited: 0, moved: 0 }, changes: [] });
});

it("counts every change but lists only so many", () => {
  const many = Array.from({ length: MAX_LISTED_CHANGES + 20 }, (_, i) => page(`p${i}`));

  const { counts, changes } = compare(many, []);

  expect(counts.removed).toBe(many.length);
  expect(changes).toHaveLength(MAX_LISTED_CHANGES);
});
