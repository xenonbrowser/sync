import { expect, it, vi } from "vitest";
import { createFakeStorageArea } from "../test-support/fake-bookmarks";
import { hostedAccount, type HostedClient } from "../test-support/hosted-service";

// Open tabs, tab groups and Send Tab between two whole workers of a Xenon
// Account and the real hosted functions.

/** What the popup lists of the account's other devices. */
const elsewhere = (browser: HostedClient) =>
  browser.use(async ({ db }) =>
    (await db.getPendingTabRestores())
      .map(({ originDeviceId, payload }) => ({ originDeviceId, url: payload.url }))
      .sort((a, b) => a.url.localeCompare(b.url)),
  );
const deviceId = (browser: HostedClient) => browser.use(async ({ db }) => (await db.getDevice())!.deviceId);

async function twoBrowsers(choices: { tabs: boolean; tabGroups?: boolean }) {
  const account = await hostedAccount();
  const laptop = await account.first("Laptop", "chromium", (fake) => {
    fake.groupTabs([fake.openTab("https://trip.example/", "Flights")], "Trip");
    fake.openTab("https://news.example/", "News");
  });
  const desktop = await account.join(laptop, "Desktop", "firefox");
  for (const browser of [laptop, desktop]) await browser.choose(choices);
  await account.converge(laptop, desktop);
  return { account, laptop, desktop };
}

it("shows a device's open tabs on the others under that device, and drops what it closes", async () => {
  const { account, laptop, desktop } = await twoBrowsers({ tabs: true });
  const originDeviceId = await deviceId(laptop);
  expect(await elsewhere(desktop)).toEqual([
    { originDeviceId, url: "https://news.example/" },
    { originDeviceId, url: "https://trip.example/" },
  ]);
  expect(await elsewhere(laptop)).toEqual([]);
  expect(desktop.fake.tabUrls()).toEqual([]);

  const [first] = laptop.fake.tabs.keys();
  laptop.user((fake) => fake.closeTab(first));
  await account.converge(laptop, desktop);

  expect(await elsewhere(desktop)).toEqual([{ originDeviceId, url: "https://news.example/" }]);
});

it("fetches the others' tabs when the popup opens, and hears of none before", async () => {
  const { account, laptop, desktop } = await twoBrowsers({ tabs: true });
  await vi.waitFor(async () =>
    expect(await account.t.run(async ({ db }) => (await db.query("listeners").collect()).length)).toBe(2),
  );
  account.transfers.length = 0;
  laptop.user((fake) => fake.openTab("https://later.example/", "Later"));
  await account.converge(laptop);
  const byDesktop = () => account.transfers.filter(({ from }) => from === "Desktop").map(({ name }) => name);
  expect(byDesktop()).toEqual([]);

  await desktop.send({ type: "FETCH_ACCOUNT_TABS" });

  expect((await elsewhere(desktop)).map(({ url }) => url)).toContain("https://later.example/");
  expect(byDesktop()).toEqual(["sync:changes"]);
});

it("opens a copy that neither browser takes for the original", async () => {
  const { account, laptop, desktop } = await twoBrowsers({ tabs: true });
  const listed = await desktop.use(({ db }) => db.getPendingTabRestores());
  const { objectId } = listed.find(({ payload }) => payload.url === "https://trip.example/")!;

  await desktop.send({ type: "RESTORE_TAB", objectId });
  await account.converge(desktop, laptop);

  expect(desktop.fake.tabUrls()).toEqual(["https://trip.example/"]);
  expect(await elsewhere(laptop)).toEqual([{ originDeviceId: await deviceId(desktop), url: "https://trip.example/" }]);
  const [original] = laptop.fake.tabs.keys();
  laptop.user((fake) => fake.closeTab(original));
  await account.converge(laptop, desktop);
  expect(desktop.fake.tabUrls()).toEqual(["https://trip.example/"]);
});

it("lists the tabs of the last session no more after the browser started again", async () => {
  const { account, laptop, desktop } = await twoBrowsers({ tabs: true });
  laptop.fake.tabs.clear();
  laptop.user((fake) => fake.openTab("https://today.example/"));

  const again = await laptop.restart();
  await vi.waitFor(async () => {
    await account.converge(again, desktop);
    expect((await elsewhere(desktop)).map(({ url }) => url)).toEqual(["https://today.example/"]);
  });
});

it("shares tab groups only when they are chosen, and takes them back", async () => {
  const { account, laptop, desktop } = await twoBrowsers({ tabs: true });
  const groups = () => desktop.use(({ db }) => db.getActiveRemoteObjectsByType("tabGroup"));
  expect(await groups()).toEqual([]);

  for (const browser of [laptop, desktop]) await browser.choose({ tabs: true, tabGroups: true });
  await vi.waitFor(async () => {
    await account.converge(laptop, desktop);
    expect((await groups()).map(({ payload }) => payload)).toMatchObject([{ title: "Trip" }]);
  });

  await laptop.choose({ tabs: true, tabGroups: false });
  await account.converge(laptop, desktop);
  expect(await groups()).toEqual([]);
  expect(await elsewhere(desktop)).toHaveLength(2);
});

it("takes its tabs back when it stops sharing them", async () => {
  const { account, laptop, desktop } = await twoBrowsers({ tabs: true });

  await laptop.choose({ tabs: false });
  await account.converge(desktop);

  expect(await elsewhere(desktop)).toEqual([]);
});

it("goes on sharing, and says why, while the account can't take its tabs back", async () => {
  const { account, laptop, desktop } = await twoBrowsers({ tabs: true });
  const keyChange = (rotate: boolean) =>
    account.t.run(async ({ db }) => {
      for (const row of await db.query("accounts").collect()) await db.patch(row._id, { rotate });
    });
  await keyChange(true);

  expect(await laptop.choose({ tabs: false })).toMatchObject({ ok: false, error: { code: "rotation_required" } });
  expect((await laptop.use(({ db }) => db.getDevice()))?.choices?.tabs).toBe(true);

  await keyChange(false);
  expect(await laptop.choose({ tabs: false })).toMatchObject({ ok: true });
  await account.converge(desktop);
  expect(await elsewhere(desktop)).toEqual([]);
});

it("ends a shared tab for the others while it shows a page it must not share", async () => {
  const { account, laptop, desktop } = await twoBrowsers({ tabs: true });
  const [trip] = laptop.fake.tabs.keys();
  const urls = async () => (await elsewhere(desktop)).map(({ url }) => url);

  laptop.user((fake) => fake.updateTab(trip, { url: "https://account.xenonbrowser.com/verify?token=synthetic" }));
  await account.converge(laptop, desktop);
  expect(await urls()).toEqual(["https://news.example/"]);

  laptop.user((fake) => fake.updateTab(trip, { url: "https://trip.example/seats" }));
  await account.converge(laptop, desktop);
  expect(await urls()).toEqual(["https://news.example/", "https://trip.example/seats"]);
});

/** The links that wait for a device of the account. */
const waiting = ({ t }: Awaited<ReturnType<typeof hostedAccount>>) =>
  t.run(async ({ db }) => (await db.query("links").collect()).length);

it("sends a tab to a connected device at once", async () => {
  const { account, laptop, desktop } = await twoBrowsers({ tabs: false });
  const target = await deviceId(desktop);
  // The listener opens on its own after joining.
  const listeners = () => account.t.run(async ({ db }) => (await db.query("listeners").collect()).length);
  await vi.waitFor(async () => expect(await listeners()).toBe(2));

  expect(
    await laptop.send({ type: "SEND_TAB", deviceId: target, url: "https://read.example/", title: "Read" }),
  ).toEqual({ ok: true, delivered: true });

  await vi.waitFor(() => expect(desktop.fake.tabUrls()).toEqual(["https://read.example/"]));
  await vi.waitFor(() => expect(desktop.fake.notifications).toMatchObject([{ message: "Read" }]));
  await vi.waitFor(async () => expect(await waiting(account)).toBe(0));
});

it("keeps a link for a device that is not connected, and opens it there once", async () => {
  const { account, laptop, desktop } = await twoBrowsers({ tabs: false });
  const target = await deviceId(desktop);
  desktop.online(false);
  // The service gives a listener up when its lease ends.
  await account.t.run(async ({ db }) => {
    for (const row of await db.query("devices").collect()) await db.patch(row._id, { liveUntil: 0 });
  });

  expect(await laptop.send({ type: "SEND_TAB", deviceId: target, url: "https://read.example/" })).toEqual({
    ok: true,
    delivered: false,
  });
  expect(await waiting(account)).toBe(1);
  // A browser that starts keeps nothing of its last session.
  desktop.fake.chrome.storage.session = createFakeStorageArea();
  const back = await desktop.restart();
  await vi.waitFor(() => expect(back.fake.tabUrls()).toEqual(["https://read.example/"]));
  await vi.waitFor(async () => expect(await waiting(account)).toBe(0));
});

it("asks which device gets the tab the shortcut was pressed on", async () => {
  const { laptop } = await twoBrowsers({ tabs: false });

  const tabId = laptop.fake.openTab("https://read.example/");

  laptop.user((fake) => fake.pressShortcut("send-tab", tabId));

  await vi.waitFor(() =>
    expect(laptop.fake.pages.map(({ url }) => url.searchParams.get("send"))).toEqual([String(tabId)]),
  );
});

it.each(["https://account.xenonbrowser.com/verify?token=synthetic", "chrome://settings/"])(
  "never sends %s",
  async (url) => {
    const { account, laptop, desktop } = await twoBrowsers({ tabs: false });

    const reply = await laptop.send<{ ok: boolean }>({ type: "SEND_TAB", deviceId: await deviceId(desktop), url });

    expect(reply.ok).toBe(false);
    expect(account.transfers.filter(({ name }) => name === "live:send")).toEqual([]);
  },
);

it("knows a change it is still uploading as its own when the service announces it", async () => {
  const { account, laptop } = await twoBrowsers({ tabs: true });
  const head = await laptop.use(async ({ db }) => (await db.getSyncState()).cursor + 1);
  // The announcement can arrive before the upload it is about has ended.
  let own: Promise<boolean> | undefined;
  account.network.fault = () => {
    own ??= laptop.use(({ engine }) => engine.isAppliedUpTo(head));
  };
  laptop.user((fake) => fake.openTab("https://later.example/", "Later"));

  await account.converge(laptop);

  expect(await own).toBe(true);
  expect(await laptop.use(async ({ db, engine }) => engine.isAppliedUpTo((await db.getSyncState()).cursor + 1))).toBe(
    false,
  );
});
