import { expect, it, vi } from "vitest";
import type { BridgeSnapshot, PortalMutation } from "../portal/bridge";
import { hostedAccount, type HostedClient } from "../test-support/hosted-service";

// The account portal's Vault and Devices pages on a hosted profile: a page
// script's requests as the content script relays them, through the worker's
// router, to another browser of the account.

const PORTAL = "https://account.xenonbrowser.com";
type Reply = { type: string; code?: string; sessionId?: string; snapshot?: BridgeSnapshot };

/** The portal open in a tab of `browser`, unlocked by the user. */
async function openVault(browser: HostedClient) {
  const ask = (payload: object) =>
    browser.user((fake) =>
      fake.deliver<Reply>(
        { type: "PORTAL_BRIDGE", payload },
        { origin: PORTAL, url: `${PORTAL}/vault`, tab: { id: 900 } as chrome.tabs.Tab },
      ),
    );
  const unlocking = ask({ type: "vault.unlock" });
  await vi.waitFor(() => expect(browser.fake.pages).toHaveLength(1));
  const [{ url, windowId }] = browser.fake.pages;
  await browser.user((fake) =>
    fake.deliver(
      { type: "PORTAL_APPROVE", requestId: url.searchParams.get("req"), approved: true },
      { url: url.href, tab: { windowId } as chrome.tabs.Tab },
    ),
  );
  const { sessionId } = await unlocking;
  return {
    read: async () => (await ask({ type: "vault.read", sessionId })).snapshot!,
    mutate: (mutation: PortalMutation) => ask({ type: "vault.mutate", sessionId, mutation }),
  };
}

async function sharedAccount() {
  const account = await hostedAccount();
  const laptop = await account.first("Laptop", "chromium", (fake) => {
    const news = fake.bookmarks.add(fake.bar, "News");
    fake.bookmarks.add(news, "Paper", "https://paper.example/");
    fake.groupTabs([fake.openTab("https://trip.example/", "Flights")], "Trip");
    fake.openTab("https://hidden.example/", "Hidden", fake.openWindow(true));
  });
  const desktop = await account.join(laptop, "Desktop", "firefox", (fake) => {
    fake.openTab("https://desk.example/", "Desk");
  });
  for (const browser of [laptop, desktop]) await browser.choose({ bookmarks: true, tabs: true, tabGroups: true });
  await account.converge(laptop, desktop);
  return { account, laptop, desktop };
}

it("shows the portal the account's bookmarks, tabs, groups and device names", async () => {
  const { desktop } = await sharedAccount();
  const vault = await openVault(desktop);

  const { bookmarks, folders, tabs, tabGroups, devices } = await vault.read();

  expect(bookmarks.map(({ title, url }) => [title, url])).toEqual([["Paper", "https://paper.example/"]]);
  expect(folders.map(({ title }) => title)).toContain("News");
  const nameOf = new Map(devices.map(({ id, name }) => [id, name]));
  expect(tabs.map(({ url, deviceId }) => [url, nameOf.get(deviceId)])).toEqual([
    ["https://desk.example/", "Desktop"],
    ["https://trip.example/", "Laptop"],
  ]);
  expect(tabGroups.map(({ title, deviceId }) => [title, nameOf.get(deviceId)])).toEqual([["Trip", "Laptop"]]);
});

it("brings the portal's edits to the account's other devices", async () => {
  const { account, laptop, desktop } = await sharedAccount();
  const vault = await openVault(desktop);
  const { bookmarks, folders } = await vault.read();
  const news = folders.find(({ title }) => title === "News")!.id;

  for (const mutation of [
    { op: "folder.rename", id: news, title: "Press" },
    { op: "bookmark.update", id: bookmarks[0].id, title: "Journal", url: "https://journal.example/" },
    { op: "folder.create", parentId: news, title: "Archive" },
    { op: "bookmark.create", parentId: news, title: "Radio", url: "https://radio.example/" },
  ] satisfies PortalMutation[]) {
    expect(await vault.mutate(mutation)).toMatchObject({ type: "vault.mutated" });
  }
  await account.converge(desktop, laptop);
  expect(laptop.fake.outline(laptop.fake.bar)).toEqual([
    "Press/",
    "Press/Journal https://journal.example/",
    "Press/Archive/",
    "Press/Radio https://radio.example/",
  ]);

  await vault.mutate({ op: "bookmark.delete", id: bookmarks[0].id });
  await account.converge(desktop, laptop);
  expect(laptop.fake.outline(laptop.fake.bar)).not.toContain("Press/Journal https://journal.example/");
});

it("renames a device for every device, encrypted", async () => {
  const { account, laptop, desktop } = await sharedAccount();
  const vault = await openVault(desktop);
  const { devices } = await vault.read();
  const { id } = devices.find(({ name }) => name === "Laptop")!;

  expect(await vault.mutate({ op: "device.rename", deviceId: id, name: "Workshop" })).toMatchObject({
    type: "vault.mutated",
  });

  expect((await laptop.use((own) => own.vault.listHostedDevices())).map(({ name }) => name).sort()).toEqual([
    "Desktop",
    "Workshop",
  ]);
  expect(account.transfers.filter(({ text }) => text.includes("Workshop"))).toEqual([]);
});

it.each([
  { op: "bookmark.create", parentId: null, title: "Bad", url: "javascript:alert(1)" },
  { op: "bookmark.create", parentId: null, title: "Bad", url: "data:text/html,bad" },
  { op: "folder.delete", id: "toolbar_____" },
  { op: "folder.rename", id: "unfiled_____", title: "Mine" },
] satisfies PortalMutation[])("refuses $op of something it must not touch", async (mutation) => {
  const { desktop } = await sharedAccount();
  const vault = await openVault(desktop);
  await vault.read();
  const before = desktop.fake.outline("root________");

  expect(await vault.mutate(mutation)).toEqual({ type: "vault.error", code: "invalid" });
  expect(desktop.fake.outline("root________")).toEqual(before);
});

it("sends nothing readable and nothing private to the service", async () => {
  const { account, laptop, desktop } = await sharedAccount();
  laptop.user((fake) => {
    fake.openTab("https://user:password@login.example/", "Signed in");
    fake.openTab(`${PORTAL}/verify?token=synthetic`, "Link");
    fake.openTab("chrome://settings/", "Settings");
    fake.openTab("https://draft.example/", "Draft");
  });
  await laptop.send({ type: "CREATE_RESTORE_POINT" });
  const target = await desktop.use(async ({ db }) => (await db.getDevice())!.deviceId);
  await laptop.send({ type: "SEND_TAB", deviceId: target, url: "https://sent.example/", title: "Sent" });
  await account.converge(laptop, desktop);

  // What the other browser could read, and so what was sent at all.
  const read = await desktop.use(({ db }) => db.getActiveRemoteObjectsByType("tab"));
  expect(read.map(({ payload }) => (payload as { url: string }).url)).toEqual(
    expect.arrayContaining(["https://trip.example/", "https://draft.example/"]),
  );
  expect(JSON.stringify(read)).not.toMatch(/hidden|login\.example|verify|settings/);

  const sent = account.transfers.map(({ text }) => text).join("\n");
  const names = "News|Paper|Trip|Flights|Hidden|Desk|Laptop|Draft|Sent|Signed in|\\.example/";
  expect(sent.match(new RegExp(names, "g"))).toBeNull();
  const secrets = await laptop.use(async ({ db }) => (await db.getDevice())!.accountKey);
  expect(sent).not.toContain(secrets);
  const kinds = new Set([...sent.matchAll(/"objectType":"(\w+)"/g)].map(([, kind]) => kind));
  expect([...kinds].sort()).toEqual(["bookmark", "bookmarkFolder", "tab", "tabGroup", "window"]);
});
