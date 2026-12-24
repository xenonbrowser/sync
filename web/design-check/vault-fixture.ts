import type { ReceiverOptions } from "./handoff-receiver";

// A Vault with something of everything the portal shows: nested folders, a long
// title, duplicates, dead links and restore points with every kind of change.

const folder = (id: string, title: string, parent: string | null, position: string, builtIn = false) => ({
  id,
  title,
  parent,
  position,
  builtIn,
});
const bookmark = (id: string, title: string, url: string, parent: string) => ({
  id,
  title,
  url,
  parent,
  position: id,
});
const tab = (id: string, deviceId: string, title: string, url: string, index: number) => ({
  id,
  deviceId,
  windowId: `w-${deviceId}`,
  groupId: null,
  title,
  url,
  pinned: index === 0,
  index,
  active: index === 1,
});
const LONG = "Weeknight ramen with a very long title that has to wrap somewhere sensible";
const LONG_URL = "https://example.com/recipes/weeknight-ramen-with-a-long-address";

const RECIPES = { id: "recipes", path: ["Bookmarks bar", "Recipes"], restorable: true };
const LISBON = { id: "lisbon", path: ["Bookmarks bar", "Travel", "Lisbon"], restorable: true };
const change = (
  id: string,
  kind: "added" | "removed" | "edited" | "moved",
  title: string,
  url: string | null,
  where: typeof RECIPES,
  more: object = {},
) => ({
  id,
  change: kind,
  kind: url ? "bookmark" : "folder",
  title,
  url,
  inside: 0,
  folder: where,
  movedTo: null,
  was: null,
  ...more,
});
const point = (id: string, kind: string, createdAt: string, deviceId: string | null, more: object) => ({
  id: id.repeat(36),
  kind,
  createdAt,
  deviceId,
  bookmarkCount: 214,
  pinned: false,
  ...more,
});

const png = (data: string) => `data:image/png;base64,${data}`;

export const VAULT = {
  // By site. The others show their first letter.
  icons: {
    "xenonbrowser.com": png(
      "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgAgMAAAAOFJJnAAAADFBMVEUAAAA6XOb///8AAAAcqmLPAAAAAXRSTlMAQObYZgAAAIFJREFUeNpNzb0NgjEQg+Enp9CHjVIwAKMyAEX2oSA9kUJxHz9ubPlOfjlUnK543cIVTqLkpUfN0OLzHC29/hoqjeDMhaD3UghGq5tg1rYIVumTYDMIjJ07xzT6sVzoidgjEW3Nmoi5CpXxkIgn90Qw/wZjpq9fs9Jn7Awj3ODlqzdTUiFrIthKewAAAABJRU5ErkJggg==",
    ),
    "developer.mozilla.org": png(
      "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgAgMAAAAOFJJnAAAADFBMVEUAAAAcHCT///8AAACfXtWpAAAAAXRSTlMAQObYZgAAAHhJREFUeNptzLENwzAQQ9Gng9wrRfZRkQE8agZI4ZHUW4BSSI6bsOEHyTuWkm3H+Q47bCLNpkaeUOIaR5me74RCJqQXjypIVAJ1bZS0QJ7Qc1lJ0giGeszkuK7aWNA/C0a7/vgL6VnBuKs2vd9Jn95iTDjCG04/fQFHzhclmkdpkwAAAABJRU5ErkJggg==",
    ),
    "news.ycombinator.com": png(
      "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgAgMAAAAOFJJnAAAADFBMVEUAAADwbh7///8AAAChOsunAAAAAXRSTlMAQObYZgAAAHNJREFUeNqVzbENwjAYROHPP6Z3tmAMj5BRM4LHYAz3sWQKB5DouOae9E46riT3HecRdriLtEyNvKDEexxldQ4ymWBjI6hVrYKGJuglTQI5IxipDIJJX6rVtmBdoM8LxvCj/ofb+eDJ+Kqxusdc0MIBp09eBxwZmTPSFm8AAAAASUVORK5CYII=",
    ),
  },
  state: {
    folders: [
      folder("bar", "Bookmarks bar", null, "0", true),
      folder("reading", "Reading", "bar", "0"),
      folder("recipes", "Recipes", "bar", "1"),
      folder("travel", "Travel", "bar", "2"),
      folder("lisbon", "Lisbon", "travel", "0"),
      folder("other", "Other bookmarks", null, "1", true),
    ],
    bookmarks: [
      bookmark("b1", "Xenon Browser", "https://xenonbrowser.com/", "reading"),
      bookmark("b2", "MDN Web Docs", "https://developer.mozilla.org/", "reading"),
      bookmark("b3", "Hacker News", "https://news.ycombinator.com/", "reading"),
      bookmark("b4", "Sourdough basics", "https://example.com/sourdough", "recipes"),
      bookmark("b5", LONG, LONG_URL, "recipes"),
      bookmark("b6", "Tram 28", "https://example.com/tram-28", "lisbon"),
      bookmark("b7", "Xenon", "https://xenonbrowser.com/", "other"),
      bookmark("b8", "Sourdough", "https://example.com/sourdough", "other"),
    ],
    tabs: [
      tab("t1", "d1", "Inbox", "https://example.com/mail", 0),
      tab("t2", "d1", "Xenon Browser", "https://xenonbrowser.com/", 1),
      tab("t3", "d2", "Weather", "https://example.com/weather", 0),
      tab("t4", "d2", "Train times", "https://example.com/trains", 1),
    ],
    windows: [
      { id: "w-d1", deviceId: "d1", focused: true, incognito: false },
      { id: "w-d2", deviceId: "d2", focused: false, incognito: false },
    ],
    tabGroups: [],
    devices: [
      { id: "d1", name: "MacBook Pro" },
      { id: "d2", name: "Studio PC" },
      { id: "d3", name: "Travel laptop" },
    ],
  },
  links: { "https://example.com/tram-28": "gone", [LONG_URL]: "gone", "https://news.ycombinator.com/": "unreachable" },
  points: [
    point("a", "scheduled", "2026-07-14T08:00:00Z", "d1", {
      changed: {
        counts: { added: 1, removed: 2, edited: 1, moved: 1 },
        changes: [
          change("c1", "removed", "Slow cooker chilli", "https://example.com/chilli", RECIPES),
          change("c2", "removed", "Baking", null, RECIPES, { inside: 14 }),
          change("c3", "edited", "Sourdough basics", "https://example.com/sourdough", RECIPES, {
            was: { title: "Bread", url: "https://example.com/sourdough" },
          }),
          change("c4", "added", "Tram 28", "https://example.com/tram-28", LISBON),
          change("c5", "moved", LONG, LONG_URL, LISBON, { movedTo: ["Bookmarks bar", "Recipes"] }),
        ],
      },
    }),
    point("b", "manual", "2026-07-12T19:30:00Z", "d2", { pinned: true }),
    point("c", "mass_delete", "2026-07-10T11:12:00Z", null, {
      changed: { counts: { added: 0, removed: 38, edited: 0, moved: 0 }, changes: [] },
    }),
  ],
} satisfies ReceiverOptions["vault"];
