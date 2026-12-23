import { expect, it, vi } from "vitest";
import type { RestorePointList } from "../restore-points/service";
import { hostedAccount, type HostedClient } from "../test-support/hosted-service";

// Restore points of a Xenon Account, through the messages the popup sends.

const bar = ({ fake }: HostedClient) => fake.outline(fake.bar);
const points = async (browser: HostedClient) =>
  (await browser.send<{ ok: true } & RestorePointList>({ type: "LIST_RESTORE_POINTS" })).points;

async function withBackup() {
  const account = await hostedAccount();
  const laptop = await account.first("Laptop", "chromium", ({ bookmarks, bar }) => {
    const news = bookmarks.add(bar, "News");
    bookmarks.add(news, "Paper", "https://paper.example/");
  });
  await laptop.choose({ bookmarks: true });
  const desktop = await account.join(laptop, "Desktop", "firefox");
  await desktop.choose({ bookmarks: true });
  const { id } = await laptop.send<{ ok: boolean; id: string }>({ type: "CREATE_RESTORE_POINT" });
  await desktop.user(async ({ bookmarks, bar }) => {
    await bookmarks.api.removeTree(bookmarks.find(bar, "News")!);
    bookmarks.add(bar, "Later", "https://later.example/");
  });
  await account.converge(desktop, laptop);
  return { account, laptop, desktop, id };
}

const restored = (browser: HostedClient) =>
  vi.waitFor(async () => {
    const { progress } = await browser.send<{ ok: boolean; progress: { phase: string } }>({
      type: "GET_RESTORE_PROGRESS",
    });
    expect(progress.phase).toBe("done");
  }, 5_000);

it("previews another device's backup without changing anything", async () => {
  const { desktop, id } = await withBackup();
  expect(await points(desktop)).toMatchObject([{ id, kind: "manual", deviceName: "Laptop", bookmarkCount: 1 }]);

  const preview = await desktop.send({ type: "PREVIEW_RESTORE", pointId: id, mode: "exact", scope: "all" });

  expect(preview).toMatchObject({ ok: true, counts: { restored: 2, deleted: 1 } });
  expect(bar(desktop)).toEqual(["Later https://later.example/"]);
});

it("restores exactly on every device, with a point of the state before", async () => {
  const { account, laptop, desktop, id } = await withBackup();

  await desktop.send({ type: "START_RESTORE", pointId: id, mode: "exact", scope: "all" });
  await restored(desktop);
  await account.converge(desktop, laptop);

  const backup = ["News/", "News/Paper https://paper.example/"];
  expect(bar(desktop)).toEqual(backup);
  expect(bar(laptop)).toEqual(backup);
  const safety = (await points(desktop)).find(({ kind }) => kind === "pre_restore")!;

  await laptop.send({ type: "START_RESTORE", pointId: safety.id, mode: "exact", scope: "all" });
  await restored(laptop);
  await account.converge(laptop, desktop);
  expect(bar(desktop)).toEqual(["Later https://later.example/"]);
});

it("reads a backup made before the keys changed", async () => {
  const { account, laptop, desktop, id } = await withBackup();
  await laptop.use(({ vault }) => vault.rotateKeys());

  await desktop.send({ type: "START_RESTORE", pointId: id, mode: "merge", scope: "all" });
  await restored(desktop);
  await account.converge(desktop, laptop);

  expect(bar(laptop)).toContain("News/Paper https://paper.example/");
});

it("leaves the bookmarks alone and says why when the account has no room for the change", async () => {
  const { account, desktop, id } = await withBackup();
  vi.stubEnv("XENON_ACCOUNT_BYTES", "1");
  desktop.user(({ bookmarks, bar }) => bookmarks.add(bar, "Unsent", "https://unsent.example/"));
  await account.converge(desktop);
  const before = bar(desktop);

  await desktop.send({ type: "START_RESTORE", pointId: id, mode: "exact", scope: "all" });

  await vi.waitFor(async () => {
    const { progress } = await desktop.send<{ progress: object }>({ type: "GET_RESTORE_PROGRESS" });
    expect(progress).toMatchObject({ phase: "error", error: { code: "storage_quota_exceeded" } });
  }, 5_000);
  expect(bar(desktop)).toEqual(before);
});

it("sends a backup in parts, and only what is missing after an interruption", async () => {
  const { account, laptop } = await withBackup();
  vi.stubEnv("XENON_CHUNK_BYTES", "128");
  let chunks = 0;
  account.network.fault = ({ name }) => (name === "points:chunk" && ++chunks === 2 ? "lose-reply" : undefined);
  const made = await laptop.send<{ id: string; uploaded: boolean }>({ type: "CREATE_RESTORE_POINT" });
  expect(made.uploaded).toBe(false);
  account.network.fault = undefined;

  expect((await points(laptop)).map(({ id }) => id)).toContain(made.id);

  const sent = account.transfers.filter(({ name }) => name === "points:chunk").map(({ text }) => JSON.parse(text).args);
  const ofThis = sent.filter(({ id }) => id === made.id).map(({ index }) => index);
  expect(ofThis.length).toBeGreaterThan(2);
  expect(ofThis).toEqual(ofThis.map((_, i) => i));
});
