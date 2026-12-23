import { expect, it, vi } from "vitest";
import { hostedAccount, type HostedClient } from "../test-support/hosted-service";

// What a removed device and a key change do to bookmarks on their way,
// between whole workers and the real hosted functions.

const bar = ({ fake }: HostedClient) => fake.outline(fake.bar);
const add = (browser: HostedClient, title: string) =>
  browser.user((fake) => fake.bookmarks.add(fake.bar, title, `https://${title.toLowerCase()}.example/`));
const pending = (browser: HostedClient) => browser.use(({ db }) => db.countPendingOperations());
const status = (browser: HostedClient) => browser.send({ type: "GET_STATUS" });
const idOf = (browser: HostedClient) => browser.use(async ({ db }) => (await db.getDevice())!.deviceId);

async function threeBrowsers() {
  const account = await hostedAccount();
  const laptop = await account.first("Laptop");
  const desktop = await account.join(laptop, "Desktop", "firefox");
  const lost = await account.join(laptop, "Lost");
  for (const browser of [laptop, desktop, lost]) await browser.choose({ bookmarks: true });
  add(laptop, "Before");
  await account.converge(laptop, desktop, lost);
  return { account, laptop, desktop, lost };
}

it("sends what was waiting under the new keys once another device changed them", async () => {
  const { account, laptop, desktop, lost } = await threeBrowsers();
  desktop.online(false);
  add(desktop, "Waiting");
  await account.converge(desktop);
  const removed = await idOf(lost);
  await laptop.use(({ vault }) => vault.removeDevice(removed));

  desktop.online(true);
  await account.converge(desktop, laptop);

  expect(await pending(desktop)).toBe(0);
  expect(bar(laptop)).toEqual(["Before https://before.example/", "Waiting https://waiting.example/"]);
  const uploads = account.transfers.filter(({ from, name }) => from === "Desktop" && name === "sync:append");
  expect(uploads.at(-1)!.text).toContain('"keyVersion":2');
});

it("holds changes back while a key change is unfinished, and loses none", async () => {
  const { account, laptop, desktop, lost } = await threeBrowsers();
  const removed = await idOf(lost);
  account.network.fault = ({ name }) => (name === "vault:rotate" ? "kill" : undefined);
  void laptop.use(({ vault }) => vault.removeDevice(removed));
  await vi.waitFor(() => expect(account.transfers.map(({ name }) => name)).toContain("vault:rotate"));
  account.network.fault = undefined;
  // The request was cut off before the service saw it.
  add(desktop, "Held");
  await account.converge(desktop);
  expect(await status(desktop)).toMatchObject({ status: "error", errorCode: "rotation_required", pendingCount: 1 });
  expect(bar(desktop)).toContain("Held https://held.example/");

  const again = await laptop.restart();
  await again.use(({ vault }) => vault.rotateKeys());
  await account.converge(desktop, again);
  expect(await status(desktop)).toMatchObject({ status: "idle", pendingCount: 0 });
  expect(bar(again)).toContain("Held https://held.example/");
});

it("tells a removed device so, keeps its bookmarks, and gives it nothing more", async () => {
  const { account, laptop, lost } = await threeBrowsers();
  const removed = await idOf(lost);
  await laptop.use(({ vault }) => vault.removeDevice(removed));
  add(laptop, "Secret");
  await account.converge(laptop);
  add(lost, "Mine");

  await account.converge(lost);

  expect(await status(lost)).toMatchObject({ status: "needs_reauth", pendingCount: 1 });
  expect((await lost.use(({ db }) => db.getDevice()))?.accessLost).toBe(true);
  expect(bar(lost)).toEqual(["Before https://before.example/", "Mine https://mine.example/"]);
  await account.converge(laptop);
  expect(bar(laptop)).not.toContain("Mine https://mine.example/");
});
