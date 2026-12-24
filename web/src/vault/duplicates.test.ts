import { expect, it } from "vitest";
import { duplicateGroups } from "./duplicates";

const bookmarks = (...urls: string[]) =>
  urls.map((url, i) => ({ id: String(i), title: url, url, parent: null, position: String(i) }));
const ids = (...urls: string[]) => duplicateGroups(bookmarks(...urls)).map((group) => group.map(({ id }) => id));

it("finds the same page behind http, www and a slash at the end", () => {
  expect(
    ids(
      "https://a.example/x",
      "https://b.example/",
      "http://www.a.example/x/",
      "http://b.example",
      "https://c.example/",
    ),
  ).toEqual([
    ["0", "2"],
    ["1", "3"],
  ]);
});

it.each([
  ["another query", ["https://a.example/?id=1", "https://a.example/?id=2"]],
  ["another part of a page", ["https://a.example/#one", "https://a.example/#two"]],
  ["another port", ["https://a.example/", "https://a.example:8443/"]],
  ["a Firefox separator", ["https://separator.floccus.org/", "https://separator.floccus.org/"]],
  ["no web page", ["javascript:1", "javascript:1"]],
])("keeps %s apart", (_what, urls) => {
  expect(ids(...urls)).toEqual([]);
});
