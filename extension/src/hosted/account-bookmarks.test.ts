import { describe, expect, it, vi } from "vitest";
import type { FakeBrowser } from "../test-support/fake-browser";
import { hostedAccount, type HostedClient } from "../test-support/hosted-service";

// Bookmarks of a Xenon Account between two whole workers and the real hosted
// functions: a Chromium browser and one of each kind the extension ships for.

/** What a browser had before Xenon Sync: nested, with real duplicates. */
function oldTree({ bookmarks, bar, other }: FakeBrowser) {
  const news = bookmarks.add(bar, "News");
  const daily = bookmarks.add(news, "Daily");
  bookmarks.add(daily, "Paper", "https://paper.example/");
  bookmarks.add(daily, "Paper", "https://paper.example/");
  bookmarks.add(news, "Paper", "https://paper.example/");
  bookmarks.add(other, "Recipes", "https://recipes.example/");
}

const OLD_TREE = [
  "News/",
  "News/Daily/",
  "News/Daily/Paper https://paper.example/",
  "News/Daily/Paper https://paper.example/",
  "News/Paper https://paper.example/",
];

const bar = ({ fake }: HostedClient) => fake.outline(fake.bar);
const folder = ({ fake }: HostedClient, title: string) => fake.bookmarks.find(fake.bar, title)!;
const pending = (browser: HostedClient) => browser.use(({ db }) => db.countPendingOperations());
const status = (browser: HostedClient) => browser.send<{ status: string; code?: string }>({ type: "GET_STATUS" });

describe.each(["chromium", "firefox"] as const)("a %s browser", (kind) => {
  /** A laptop with the old tree in the account, and a second browser that
   * joined but takes part in nothing yet. */
  async function joined(setUp?: (fake: FakeBrowser) => void) {
    const account = await hostedAccount();
    const laptop = await account.first("Laptop", "chromium", oldTree);
    await laptop.choose({ bookmarks: true });
    await account.converge(laptop);
    const desktop = await account.join(laptop, "Desktop", kind, setUp);
    return { account, laptop, desktop };
  }

  /** Both take part and hold the same tree. */
  async function synced() {
    const both = await joined();
    await both.desktop.choose({ bookmarks: true });
    await both.account.converge(both.laptop, both.desktop);
    return both;
  }

  // Convex bills every function call, in each connected browser.
  it("costs one call per change in each browser, and none for a periodic check that finds nothing", async () => {
    const { account, laptop, desktop } = await synced();
    const wake = async () => {
      for (const { user } of [laptop, desktop]) await user((fake) => fake.fireAlarm("xenonsync-periodic-sync"));
    };
    await wake();
    const calls = () => account.transfers.splice(0).map(({ from, name }) => `${from} ${name}`);
    calls();

    laptop.user((fake) => fake.bookmarks.add(fake.bar, "One", "https://one.example/"));
    await account.converge(laptop, desktop);
    expect(bar(desktop)).toContain("One https://one.example/");
    expect(calls()).toEqual(["Laptop sync:append", "Desktop sync:changes"]);

    await wake();
    expect(calls()).toEqual([]);
  });

  it("previews the first merge and changes nothing until it is confirmed", async () => {
    const { account, desktop } = await joined((fake) => {
      oldTree(fake);
      fake.bookmarks.remove(fake.bookmarks.find(fake.other, "Recipes")!);
      fake.bookmarks.add(fake.bar, "Mine", "https://mine.example/");
    });
    const before = account.transfers.length;

    expect(await desktop.send({ type: "PREVIEW_COLLECTIONS" })).toEqual({
      ok: true,
      bookmarks: { toBrowser: 1, toAccount: 1, shared: 5 },
      tabs: 0,
    });

    expect(bar(desktop)).toEqual([...OLD_TREE, "Mine https://mine.example/"]);
    expect(account.transfers.slice(before).filter(({ name }) => /append|select/.test(name))).toEqual([]);
  });

  it("merges a tree it already had without second copies or losses", async () => {
    const { account, laptop, desktop } = await joined((fake) => {
      oldTree(fake);
      fake.bookmarks.add(fake.bar, "Mine", "https://mine.example/");
    });

    await desktop.choose({ bookmarks: true });
    await account.converge(desktop, laptop);

    expect(bar(desktop)).toEqual([...OLD_TREE, "Mine https://mine.example/"]);
    expect(bar(laptop)).toEqual(bar(desktop));
    expect(laptop.fake.outline(laptop.fake.other)).toEqual(["Recipes https://recipes.example/"]);
    expect(desktop.fake.outline(desktop.fake.other)).toEqual(["Recipes https://recipes.example/"]);
  });

  it("does not take a bookmark made on both later for one", async () => {
    const { account, laptop, desktop } = await synced();
    for (const { user } of [laptop, desktop])
      user((fake) => fake.bookmarks.add(fake.bar, "Both", "https://both.example/"));

    await account.converge(laptop, desktop);

    expect(bar(laptop)).toEqual([...OLD_TREE, "Both https://both.example/", "Both https://both.example/"]);
    expect(bar(desktop)).toEqual(bar(laptop));
  });

  it.each(["sync:changes", "points:begin", "sync:append"])("finishes a first merge cut off at %s", async (cutOff) => {
    const { account, laptop, desktop } = await joined((fake) => {
      oldTree(fake);
      fake.bookmarks.add(fake.bar, "Mine", "https://mine.example/");
    });
    const reached = new Promise<void>((resolve) => {
      account.network.fault = ({ name, from }) => {
        if (from !== "Desktop" || name !== cutOff) return;
        resolve();
        return "kill";
      };
    });
    // The worker dies on the way, so there is no reply to wait for.
    void desktop.send({
      type: "SET_COLLECTIONS",
      choices: { bookmarks: true, tabs: false, tabGroups: false },
    });
    await reached;
    account.network.fault = undefined;

    const again = await desktop.restart();
    await again.choose({ bookmarks: true });
    await account.converge(again, laptop);

    expect(bar(again)).toEqual([...OLD_TREE, "Mine https://mine.example/"]);
    expect(bar(laptop)).toEqual(bar(again));
  });

  it("merges an account whose log was compacted, cut off while reading it", async () => {
    const { account, laptop, desktop } = await joined(oldTree);
    await laptop.user(async ({ bookmarks }) => bookmarks.api.removeTree(folder(laptop, "News")));
    await account.converge(laptop, desktop);
    // Nothing is folded before every browser has confirmed it, and this one does so first.
    desktop.user((fake) => fake.fireAlarm("xenonsync-periodic-sync"));
    await vi.waitFor(async () =>
      expect(await account.t.run(({ db }) => db.query("snapshots").collect())).not.toEqual([]),
    );
    let reads = 0;
    account.network.fault = ({ name, from }) =>
      from === "Desktop" && name === "sync:readSnapshot" && reads++ === 0 ? "kill" : undefined;
    void desktop.send({ type: "SET_COLLECTIONS", choices: { bookmarks: true, tabs: false, tabGroups: false } });
    await vi.waitFor(() => expect(reads).toBe(1));

    const again = await desktop.restart();
    await again.choose({ bookmarks: true });
    await account.converge(again, laptop);

    expect(reads).toBeGreaterThan(1);
    expect(bar(again)).toEqual(OLD_TREE);
    expect(bar(laptop)).toEqual(OLD_TREE);
  });

  it("applies a change once when the reply to its upload is lost", async () => {
    const { account, laptop, desktop } = await synced();
    let lost = 0;
    account.network.fault = ({ name }) => (name === "sync:append" && lost++ === 0 ? "lose-reply" : undefined);
    desktop.user(({ bookmarks, bar }) => bookmarks.add(bar, "Once", "https://once.example/"));

    await account.converge(desktop, laptop);
    await account.converge(desktop, laptop);

    expect(lost).toBeGreaterThan(1);
    expect(await pending(desktop)).toBe(0);
    expect(bar(laptop)).toEqual([...OLD_TREE, "Once https://once.example/"]);
    expect(bar(desktop)).toEqual(bar(laptop));
  });

  it("settles edits both made while apart, and a deleted folder stays deleted", async () => {
    const { account, laptop, desktop } = await synced();
    laptop.online(false);
    desktop.online(false);
    await laptop.user(async ({ bookmarks }) => {
      await bookmarks.api.update(folder(laptop, "News"), { title: "Press" });
      bookmarks.add(folder(laptop, "Press"), "Laptop's", "https://laptop.example/");
    });
    await desktop.user(async ({ bookmarks, bar }) => {
      const news = folder(desktop, "News");
      await bookmarks.api.move(bookmarks.find(news, "Paper")!, { parentId: bar, index: 0 });
      await bookmarks.api.removeTree(bookmarks.find(news, "Daily")!);
    });
    await account.converge(laptop, desktop);

    laptop.online(true);
    desktop.online(true);
    await account.converge(laptop, desktop);

    const settled = ["Paper https://paper.example/", "Press/", "Press/Laptop's https://laptop.example/"];
    expect(bar(laptop)).toEqual(settled);
    expect(bar(desktop)).toEqual(settled);
  });

  it("keeps the order inside a folder", async () => {
    const { account, laptop, desktop } = await synced();
    await desktop.user(async ({ bookmarks, bar }) => {
      const first = bookmarks.add(bar, "First", "https://first.example/", 0);
      bookmarks.add(bar, "Between", "https://between.example/", 1);
      await bookmarks.api.move(first, { index: 3 });
    });

    await account.converge(desktop, laptop);

    const order = ["Between", "News", "First"];
    expect(desktop.fake.bookmarks.titles(desktop.fake.bar)).toEqual(order);
    expect(laptop.fake.bookmarks.titles(laptop.fake.bar)).toEqual(order);
  });

  it("brings over several bookmarks moved to another folder at once, in order", async () => {
    const { account, laptop, desktop } = await synced();
    await desktop.user(async ({ bookmarks, bar }) => {
      const trips = bookmarks.add(bar, "Trips");
      for (const name of ["A", "B", "C", "D"]) bookmarks.add(trips, name, `https://${name}.example/`);
      for (const name of ["E", "F", "G"]) bookmarks.add(folder(desktop, "News"), name, `https://${name}.example/`);
    });
    await account.converge(desktop, laptop);

    await desktop.user(async ({ bookmarks }) => {
      const trips = folder(desktop, "Trips");
      const [first] = bookmarks.childIds(trips);
      for (const id of bookmarks.childIds(folder(desktop, "News")).slice(-3)) {
        await bookmarks.api.move(id, { parentId: trips, index: bookmarks.childIds(trips).indexOf(first) });
      }
    });
    await account.converge(desktop, laptop);

    const order = ["E", "F", "G", "A", "B", "C", "D"];
    for (const browser of [desktop, laptop]) {
      expect(browser.fake.bookmarks.titles(folder(browser, "Trips"))).toEqual(order);
    }
  });

  it("keeps the order of a long move that takes the browser a while", async () => {
    const { account, laptop, desktop } = await synced();
    const names = Array.from({ length: 120 }, (_, i) => `n${i}`);
    await desktop.user(async ({ bookmarks, bar }) => {
      const long = bookmarks.add(bar, "Long");
      for (const name of names) bookmarks.add(long, name, `https://${name}.example/`);
    });
    await account.converge(desktop, laptop);

    // The last half to the top, one by one. Each batch starts being staged while the moves after it still happen.
    await desktop.use(async ({ queue }) => {
      const { bookmarks } = desktop.fake;
      const long = folder(desktop, "Long");
      const [first, ...rest] = bookmarks.childIds(long);
      for (const [i, id] of rest.slice(59).entries()) {
        await bookmarks.api.move(id, { parentId: long, index: bookmarks.childIds(long).indexOf(first) });
        if (i % 20 === 19) queue.flushAllMicroBatchQueues();
      }
    });
    await account.converge(desktop, laptop);

    const order = [...names.slice(60), ...names.slice(0, 60)];
    for (const browser of [desktop, laptop]) {
      expect(browser.fake.bookmarks.titles(folder(browser, "Long"))).toEqual(order);
    }
  });

  it("catches up on bookmarks added and deleted while it was away", async () => {
    const { account, laptop, desktop } = await synced();
    desktop.online(false);
    const gone = laptop.user(({ bookmarks, bar }) => bookmarks.add(bar, "Gone", "https://gone.example/"));
    laptop.user(({ bookmarks, bar }) => bookmarks.add(bar, "Kept", "https://kept.example/"));
    await account.converge(laptop);
    await laptop.user(({ bookmarks }) => bookmarks.api.remove(gone));
    await account.converge(laptop);

    desktop.online(true);
    await account.converge(desktop);

    expect(desktop.fake.bookmarks.titles(desktop.fake.bar)).toEqual(["News", "Kept"]);
  });

  it("keeps a refused write, shows why, and sends it once there is room", async () => {
    const { account, laptop, desktop } = await synced();
    vi.stubEnv("XENON_ACCOUNT_BYTES", "1");
    desktop.user(({ bookmarks, bar }) => bookmarks.add(bar, "Kept", "https://kept.example/"));
    await account.converge(desktop);

    expect(await status(desktop)).toMatchObject({ status: "error", errorCode: "storage_quota_exceeded" });
    expect(bar(desktop)).toContain("Kept https://kept.example/");
    expect(await pending(desktop)).toBe(1);

    vi.stubEnv("XENON_ACCOUNT_BYTES", undefined);
    await account.converge(desktop, laptop);
    expect(await pending(desktop)).toBe(0);
    expect(bar(laptop)).toContain("Kept https://kept.example/");
  });

  it("catches up after it stopped taking part for a while", async () => {
    const { account, laptop, desktop } = await synced();
    await desktop.choose({ bookmarks: false });
    desktop.user(({ bookmarks, bar }) => bookmarks.add(bar, "Private", "https://private.example/"));
    laptop.user(({ bookmarks }) => bookmarks.remove(bookmarks.find(folder(laptop, "News"), "Daily")!));
    await account.converge(desktop, laptop);
    expect(bar(laptop)).toEqual(["News/", "News/Paper https://paper.example/"]);
    expect(bar(desktop)).toEqual([...OLD_TREE, "Private https://private.example/"]);

    await desktop.choose({ bookmarks: true });
    await account.converge(desktop, laptop);

    // It is a first merge again: what only this browser has is kept.
    expect(bar(desktop)).toEqual([...OLD_TREE, "Private https://private.example/"]);
    expect(bar(laptop)).toEqual(bar(desktop));
  });
});
