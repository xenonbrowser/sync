// An in-memory stand-in for the browser an extension's worker runs in: what
// the worker calls and listens to, with the user's side of it.
import { createFakeBookmarks, createFakeEvent, createFakeStorageArea } from "./fake-bookmarks";

type Notification = chrome.notifications.NotificationCreateOptions;

const EXTENSION_ID = "xenon-sync-test";
const NO_GROUP = -1;

/** The built-in bookmark folders of the browsers the extension ships for. */
export const ROOTS = {
  chromium: { all: ["0", "1", "2", "3"], bar: "1", other: "2" },
  firefox: {
    all: ["root________", "toolbar_____", "unfiled_____", "mobile______"],
    bar: "toolbar_____",
    other: "unfiled_____",
  },
} as const;
export type BrowserKind = keyof typeof ROOTS;

export type FakeBrowser = ReturnType<typeof createFakeBrowser>;

export function createFakeBrowser(kind: BrowserKind = "chromium") {
  const bookmarks = createFakeBookmarks(ROOTS[kind].all);
  const tabs = new Map<number, chrome.tabs.Tab>();
  const windows = new Map<number, chrome.windows.Window>();
  const groups = new Map<number, chrome.tabGroups.TabGroup>();
  const notifications: Notification[] = [];
  const alarms = new Set<string>();
  const pages: Array<{ url: URL; windowId: number }> = [];
  let nextId = 1;

  const events = {
    tabCreated: createFakeEvent<[chrome.tabs.Tab]>(),
    tabUpdated: createFakeEvent<[number, Partial<chrome.tabs.Tab>, chrome.tabs.Tab]>(),
    tabRemoved: createFakeEvent<[number, { windowId: number; isWindowClosing: boolean }]>(),
    tabActivated: createFakeEvent<[{ tabId: number; windowId: number }]>(),
    windowCreated: createFakeEvent<[chrome.windows.Window]>(),
    windowRemoved: createFakeEvent<[number]>(),
    groupUpdated: createFakeEvent<[chrome.tabGroups.TabGroup]>(),
    groupRemoved: createFakeEvent<[chrome.tabGroups.TabGroup]>(),
    message: createFakeEvent<[unknown, chrome.runtime.MessageSender, (reply: unknown) => void]>(),
    alarm: createFakeEvent<[{ name: string }]>(),
    command: createFakeEvent<[string, chrome.tabs.Tab]>(),
    unused: createFakeEvent<[]>(),
  };

  const openWindow = (incognito = false): number => {
    const id = nextId++;
    windows.set(id, { id, focused: false, incognito, state: "normal", alwaysOnTop: false });
    events.windowCreated.emit(windows.get(id)!);
    return id;
  };
  const openTab = (url: string, title = url, windowId = [...windows.keys()][0]): number => {
    const id = nextId++;
    const { incognito } = windows.get(windowId)!;
    const index = [...tabs.values()].filter((t) => t.windowId === windowId).length;
    const state = { pinned: false, active: false, highlighted: false, groupId: NO_GROUP };
    const tab = { id, url, title, windowId, incognito, index, ...state } as chrome.tabs.Tab;
    tabs.set(id, tab);
    events.tabCreated.emit(tab);
    return id;
  };
  const updateTab = (id: number, changes: Partial<chrome.tabs.Tab>) => {
    const tab = { ...tabs.get(id)!, ...changes };
    tabs.set(id, tab);
    events.tabUpdated.emit(id, changes, tab);
    return tab;
  };
  const closeTab = (id: number) => {
    const { windowId } = tabs.get(id)!;
    tabs.delete(id);
    events.tabRemoved.emit(id, { windowId, isWindowClosing: false });
  };
  const groupTabs = (tabIds: number[], title: string, color: `${chrome.tabGroups.Color}` = "blue"): number => {
    const id = nextId++;
    const { windowId } = tabs.get(tabIds[0])!;
    groups.set(id, { id, title, color, windowId, collapsed: false, shared: false } as chrome.tabGroups.TabGroup);
    events.groupUpdated.emit(groups.get(id)!);
    for (const tabId of tabIds) updateTab(tabId, { groupId: id });
    return id;
  };
  openWindow();

  const badge = { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} };
  const chromeApi = {
    runtime: {
      id: EXTENSION_ID,
      getURL: (path: string) => `chrome-extension://${EXTENSION_ID}/${path.replace(/^\//, "")}`,
      getPlatformInfo: async () => ({ os: "linux" }),
      sendMessage: async () => {},
      onInstalled: events.unused,
      onStartup: events.unused,
      onSuspend: events.unused,
      onMessage: events.message,
    },
    alarms: {
      create: (name: string) => void alarms.add(name),
      get: async (name: string) => (alarms.has(name) ? { name } : undefined),
      onAlarm: events.alarm,
    },
    commands: { onCommand: events.command },
    action: badge,
    browserAction: badge,
    storage: { local: createFakeStorageArea(), session: createFakeStorageArea() },
    bookmarks: bookmarks.api,
    history: { onVisited: events.unused, search: async () => [], getVisits: async () => [] },
    contextMenus: { create: () => {}, removeAll: async () => {}, onClicked: events.unused },
    notifications: {
      create: async (...args: [string, Notification] | [Notification]) =>
        void notifications.push(args.at(-1) as Notification),
      clear: async () => {},
      onClicked: events.unused,
      onClosed: events.unused,
    },
    permissions: {
      contains: async () => true,
      remove: async () => true,
      onAdded: events.unused,
      onRemoved: events.unused,
    },
    windows: {
      WINDOW_ID_NONE: -1,
      getAll: async () => [...windows.values()],
      create: async ({ url }: { url?: string } = {}) => {
        const id = openWindow();
        if (url) pages.push({ url: new URL(url), windowId: id });
        return windows.get(id);
      },
      remove: async (id: number) => {
        windows.delete(id);
        events.windowRemoved.emit(id);
      },
      onCreated: events.windowCreated,
      onRemoved: events.windowRemoved,
    },
    tabs: {
      query: async () => [...tabs.values()],
      get: async (id: number) => {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
        return tabs.get(id)!;
      },
      create: async ({ url }: { url: string }) => tabs.get(openTab(url)),
      update: async (id: number, changes: Partial<chrome.tabs.Tab>) => updateTab(id, changes),
      group: async ({ tabIds }: { tabIds: number[] }) => groupTabs(tabIds, ""),
      onCreated: events.tabCreated,
      onUpdated: events.tabUpdated,
      onRemoved: events.tabRemoved,
      onActivated: events.tabActivated,
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: NO_GROUP,
      query: async () => [...groups.values()],
      update: async (id: number, changes: chrome.tabGroups.UpdateProperties) => {
        groups.set(id, { ...groups.get(id)!, ...changes } as chrome.tabGroups.TabGroup);
        events.groupUpdated.emit(groups.get(id)!);
        return groups.get(id)!;
      },
      onUpdated: events.groupUpdated,
      onRemoved: events.groupRemoved,
    },
  };

  const deliver = <T>(message: unknown, sender: Partial<chrome.runtime.MessageSender>): Promise<T> =>
    new Promise((resolve) => {
      events.message.emit(message, { id: EXTENSION_ID, ...sender }, resolve as (reply: unknown) => void);
    });

  /** Every bookmark under `folderId`, in order, as a path of titles. */
  const outline = (folderId: string, path = ""): string[] =>
    bookmarks.childIds(folderId).flatMap((id) => {
      const { title, url } = bookmarks.node(id);
      return url === undefined ? [`${path}${title}/`, ...outline(id, `${path}${title}/`)] : [`${path}${title} ${url}`];
    });

  return {
    chrome: chromeApi,
    bar: ROOTS[kind].bar as string,
    other: ROOTS[kind].other as string,
    outline,
    bookmarks,
    notifications,
    /** The windows the worker opened with a page of its own. */
    pages,
    tabs,
    openWindow,
    openTab,
    updateTab,
    closeTab,
    groupTabs,
    tabUrls: () => [...tabs.values()].map((tab) => tab.url),
    /** The user presses a shortcut of the extension with this tab in front. */
    pressShortcut: (command: string, tabId: number) => events.command.emit(command, tabs.get(tabId)!),
    /** What the popup sends the worker. */
    fromPopup: <T>(message: { type: string } & Record<string, unknown>) =>
      deliver<T>(message, { url: chromeApi.runtime.getURL("popup.html") }),
    /** What a page's content script or an extension page sends the worker. */
    deliver,
    /** The worker is gone: nothing listens until the next one starts. */
    unloadWorker: () => {
      for (const event of [...Object.values(events), ...Object.values(bookmarks.api)]) {
        if (typeof event === "object") event.clear();
      }
    },
    /** Resolves when the work it started has ended. */
    fireAlarm: async (name: string) => void (await Promise.all(events.alarm.emit({ name }))),
  };
}
