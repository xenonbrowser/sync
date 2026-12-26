// What the extension is packaged for: the one table that the build (vite.config.ts), the package checks
// (scripts/check-packages.mjs), the release manifest (scripts/package.mjs) and docs/browsers.md read.
// A minimum browser version and the permissions stay in each manifest.json, where the browser reads them.

/** What each store accepts, in characters and pixels. */
export const STORES = {
  "chrome-web-store": { title: "Chrome Web Store", name: 75, summary: 132, screenshot: { width: 1280, height: 800 } },
  "opera-addons": { title: "Opera Add-ons", name: 45, summary: 132, screenshot: { width: 800, height: 600 } },
  "firefox-amo": { title: "Firefox Add-ons", name: 45, summary: 250, screenshot: { width: 1280, height: 800 } },
} as const;

export type StoreId = keyof typeof STORES;

export interface Target {
  /** Build output below extension/. */
  outDir: string;
  manifest: string;
  platform: string;
  /** Put at the top of every script. */
  banner?: string;
  /** The stores this one package goes to, with the extension ID a copy from there has. Chrome and Opera give an item
   * its ID at the first upload, so null means there is no item yet, and a release submits nothing there. An ID never
   * changes once it is set. */
  stores: Partial<Record<StoreId, string | null>>;
  /** The only sites whose pages can talk to the extension, for the account handoff. */
  handoffOrigins: string[];
  capabilities: {
    xenonAccount: boolean;
    ownServer: boolean;
    bookmarks: boolean;
    /** With a server of your own only. */
    history: boolean;
    tabs: boolean;
    tabGroups: boolean;
    sendTab: boolean;
    /** Icons the browser already has, beside bookmarks in the account portal. */
    siteIcons: boolean;
    privateWindows: false;
  };
}

const everywhere = {
  xenonAccount: true,
  ownServer: true,
  bookmarks: true,
  history: true,
  tabs: true,
  tabGroups: true,
  sendTab: true,
  privateWindows: false,
} as const;

const handoffOrigins = ["https://account.xenonbrowser.com"];

export const TARGETS: Record<"chromium" | "firefox", Target> = {
  chromium: {
    outDir: "dist",
    manifest: "chrome/manifest.json",
    platform: "chrome/platform.ts",
    stores: { "chrome-web-store": null, "opera-addons": null },
    handoffOrigins,
    capabilities: { ...everywhere, siteIcons: true },
  },
  // Manifest V2 with a persistent background page, which Firefox never suspends, so the sync WebSocket and long
  // imports stay alive without keep-alive tricks. Desktop only: Firefox for Android has no bookmarks or history API.
  firefox: {
    outDir: "dist-firefox",
    manifest: "firefox/manifest.json",
    platform: "firefox/platform.ts",
    // Firefox's `chrome.*` is callback-only under Manifest V2 (calls return undefined); its `browser.*` is the same API
    // returning promises. Pointing `chrome` at `browser` at the top of every chunk, before any module body runs, lets
    // the shared code's promise-style `chrome.*` calls work.
    banner: 'if (typeof browser !== "undefined" && globalThis.chrome !== browser) globalThis.chrome = browser;',
    stores: { "firefox-amo": "sync@xenonbrowser.com" },
    handoffOrigins,
    capabilities: { ...everywhere, siteIcons: false },
  },
};

/** The browsers the packages were run in, and whether `pnpm run test:e2e` (your own server, over HTTPS) and
 * `pnpm run test:e2e:hosted` (Xenon Account) passed there. False means it was not run. A browser that is not here is
 * untested, whatever engine it has. docs/browsers.md shows the same table and says what neither test covers. */
export const BROWSERS: {
  browser: string;
  version: string;
  system: "macOS" | "Linux";
  target: keyof typeof TARGETS;
  ownServer: boolean;
  xenonAccount: boolean;
  /** What the package can do but this browser cannot. The extension's settings say so there. */
  without?: (keyof Target["capabilities"])[];
}[] = [
  {
    browser: "Chrome",
    version: "159.0.8154.112",
    system: "Linux",
    target: "chromium",
    ownServer: true,
    xenonAccount: true,
  },
  {
    browser: "Chromium",
    version: "156.0.8078.4",
    system: "macOS",
    target: "chromium",
    ownServer: true,
    xenonAccount: true,
  },
  {
    browser: "Brave",
    version: "159.1.101.68",
    system: "Linux",
    target: "chromium",
    ownServer: true,
    xenonAccount: true,
  },
  { browser: "Helium", version: "0.23.1.1", system: "macOS", target: "chromium", ownServer: true, xenonAccount: true },
  {
    browser: "Opera",
    version: "142.0.6098.63",
    system: "Linux",
    target: "chromium",
    ownServer: true,
    xenonAccount: true,
    without: ["tabGroups"],
  },
  {
    browser: "Vivaldi",
    version: "8.3.4191.64",
    system: "Linux",
    target: "chromium",
    ownServer: true,
    xenonAccount: false,
  },
  { browser: "Firefox", version: "162.0.2", system: "macOS", target: "firefox", ownServer: true, xenonAccount: false },
  { browser: "Firefox", version: "162.0.2", system: "Linux", target: "firefox", ownServer: true, xenonAccount: true },
];
