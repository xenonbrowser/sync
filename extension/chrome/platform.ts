// Chrome (and other Chromium browsers) side of src/platform.ts.
import type { Platform } from "../src/platform";

interface Brands {
  userAgentData?: { brands: Array<{ brand: string }> };
}

export const platform: Platform = {
  // Chrome's own brand proves nothing: Helium and others claim it so that sites treat them alike.
  browserName: () =>
    (navigator as Brands).userAgentData?.brands.find(({ brand }) => brand === "Brave" || brand === "Opera")?.brand ??
    "Chromium",
  // Opera ends a group that has one tab, and a synced group gets its tabs one at a time.
  keepsTabGroups: () => platform.browserName() !== "Opera",
  // Chromium's root ids are the logical keys themselves. It has no
  // Bookmarks menu ("4"); see bookmarks/roots.ts for its stand-in.
  nativeRootIds: { "0": "0", "1": "1", "2": "2", "3": "3" },
  // Chromium has no separators.
  isSeparatorNode: () => false,
  syncedUrl: (node) => node.url,
  syncedTitle: (node) => node.title ?? "",
  createBookmark: (details) => chrome.bookmarks.create(details),
  isLocalSeparator: async () => false,
  toolbarAction: () => chrome.action,
  hostPermissionOrigins: (serverUrl) => {
    const url = new URL(serverUrl);
    const wsScheme = url.protocol === "https:" ? "wss:" : "ws:";
    return [`${url.origin}/*`, `${wsScheme}//${url.host}/*`];
  },
  canStoreHistoryUrl: () => true,
  siteIconUrl: (page) => chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(page)}&size=32`),
};
