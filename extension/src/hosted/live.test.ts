import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { buildOperationAad, encryptPayload, generateAccountKey, toB64 } from "../crypto";
import { hostedBrowser, hostedDevice, stubService } from "../test-support/hosted-browser";
import type { Hint } from "./live";

// The hosted push channel together with the engine it wakes: the real
// websocket.ts, live.ts, engine and database. Only the service's answers and
// Convex's client library are scripted.

/** One subscription client the extension opened. */
interface Channel {
  watch: (hint: (Partial<Hint> & { head: number }) | null) => void;
  connection: (connected: boolean) => void;
  closed: boolean;
}
const channels: Channel[] = [];

vi.mock("convex/browser", () => ({
  ConvexClient: class {
    channel: Channel = { watch: () => {}, connection: () => {}, closed: false };
    constructor() {
      channels.push(this.channel);
    }
    onUpdate(query: FunctionReference<"query">, _args: unknown, update: (value: unknown) => void) {
      expect(getFunctionName(query)).toBe("live:watch");
      this.channel.watch = (hint) =>
        update(hint && { tab: null, arrived: [], requests: [], named: 0, asked: 0, ...hint });
    }
    subscribeToConnectionState(update: (state: { isWebSocketConnected: boolean }) => void) {
      this.channel.connection = (isWebSocketConnected) => update({ isWebSocketConnected });
    }
    async close() {
      this.channel.closed = true;
    }
  },
}));

const root = toB64(generateAccountKey());

async function change(cursor: number, objectType: "bookmark" | "tab") {
  const objectId = `${objectType}-${cursor}`;
  return {
    operationId: `op-${cursor}`,
    deviceId: "peer",
    deviceSequence: cursor,
    lamportTimestamp: cursor,
    objectType,
    objectId,
    operationType: "create",
    encryptionVersion: 1,
    payload: await encryptPayload({ title: "" }, root, 1, buildOperationAad(objectType, objectId, "create")),
    serverCursor: cursor,
  };
}

/** A connected browser whose worker pulls on every signal, as background/index.ts wires it. */
async function connectedBrowser() {
  const log: Array<Awaited<ReturnType<typeof change>>> = [];
  let listeners = 0;
  const service = stubService({
    "live:open": () => `listener-${++listeners}`,
    "live:renew": () => ({ head: log.length, floor: 0 }),
    "live:close": "offline",
    "sync:changes": ({ cursor }: { cursor: number }) => ({
      error: null,
      operations: log.slice(cursor),
      nextCursor: log.length,
      hasMore: false,
    }),
    "sync:acknowledge": ({ cursor }: { cursor: number }) => cursor,
  });
  const browser = await hostedBrowser();
  const applied: string[] = [];
  const signals = vi.fn();
  await browser.use(async ({ db, engine, socket }) => {
    await db.putDevice(hostedDevice(root));
    engine.registerApplier("bookmark", async (op) => void applied.push(op.objectId));
    socket.onChangesAvailable(() => {
      signals();
      engine.notifyPeerChanges();
      void engine.runSyncCycle();
    });
  });
  return {
    ...service,
    browser,
    applied,
    signals,
    append: async (type: "bookmark" | "tab" = "bookmark") => void log.push(await change(log.length + 1, type)),
    cursor: async () => (await browser.db.getSyncState()).cursor,
    /** Opens the channel and waits until it is subscribed. */
    connect: async () => {
      const opened = channels.length;
      await browser.socket.ensureConnected();
      await vi.waitFor(() => expect(channels).toHaveLength(opened + 1));
      return channels[opened];
    },
  };
}

beforeEach(() => {
  channels.length = 0;
  // Leases and reconnects only happen when a test moves the clock. Storage keeps running.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("applies each change once across lost, repeated and reordered signals", async () => {
  const { append, applied, connect, cursor, calls } = await connectedBrowser();
  const acknowledged = () => calls.filter((c) => c.name === "sync:acknowledge").map((c) => c.body.cursor);
  await append();
  const channel = await connect();
  channel.watch({ head: 1 });
  await vi.waitFor(async () => expect(await cursor()).toBe(1));

  // The signal for 2 is lost. The one for 3 comes twice, then 2 after all.
  await append();
  await append();
  for (const head of [3, 3, 2]) channel.watch({ head });
  await vi.waitFor(async () => expect(await cursor()).toBe(3));

  expect(applied).toEqual(["bookmark-1", "bookmark-2", "bookmark-3"]);
  // One acknowledgement for a burst, once it is over.
  expect(acknowledged()).toEqual([]);
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(acknowledged()).toEqual([3]));
});

it("gets a new listener after a dropped connection and pulls what was missed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const { append, applied, connect, cursor, names, browser } = await connectedBrowser();
  const first = await connect();
  first.connection(true);
  first.watch({ head: 0 });
  expect(browser.socket.isConnected()).toBe(true);

  first.connection(false);
  expect(browser.socket.isConnected()).toBe(false);
  expect(first.closed).toBe(true);
  await append();
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(channels).toHaveLength(2));
  channels[1].watch({ head: 1 });
  await vi.waitFor(async () => expect(await cursor()).toBe(1));

  expect(applied).toEqual(["bookmark-1"]);
  expect(names().filter((name) => name === "live:open")).toHaveLength(2);
});

it("ends a channel whose renewal is not answered before its lease runs out", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const { browser, connect, replies, names } = await connectedBrowser();
  const channel = await connect();
  channel.watch({ head: 0 });
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  await vi.waitFor(() => expect(names()).toContain("live:renew"));
  replies["live:renew"] = () => new Promise(() => {});
  await vi.advanceTimersByTimeAsync(31 * 60_000 - 1_000);
  expect(channel.closed).toBe(false);

  await vi.advanceTimersByTimeAsync(2_000);

  expect(channel.closed).toBe(true);
  expect(browser.socket.isConnected()).toBe(false);
});

it("lets an acknowledgement stand for a renewal, and sends none for tabs alone", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const { append, browser, connect, cursor, names } = await connectedBrowser();
  const count = (name: string) => names().filter((called) => called === name).length;
  const channel = await connect();
  channel.watch({ head: 0 });
  await vi.advanceTimersByTimeAsync(20 * 60_000);
  await append();
  channel.watch({ head: 1 });
  await vi.waitFor(async () => expect(await cursor()).toBe(1));
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(count("sync:acknowledge")).toBe(1));

  await vi.advanceTimersByTimeAsync(29 * 60_000);
  expect(count("live:renew")).toBe(0);
  await append("tab");
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(async () => expect(await cursor()).toBe(2));
  await vi.advanceTimersByTimeAsync(60_000);

  expect(count("live:renew")).toBe(1);
  expect(count("sync:acknowledge")).toBe(1);
  expect(browser.socket.isConnected()).toBe(true);
});

it("renews when someone looks at the account's devices, and pulls what no signal said", async () => {
  const { append, applied, browser, connect, names } = await connectedBrowser();
  const devicesChanged = vi.fn();
  browser.socket.onDevicesChanged(devicesChanged);
  const renewals = () => names().filter((name) => name === "live:renew").length;
  const channel = await connect();
  // Someone looked between the connection and its first answer.
  channel.watch({ head: 0, asked: 1 });
  await vi.waitFor(() => expect(renewals()).toBe(1));
  await append();

  channel.watch({ head: 0, named: 1, asked: 2 });
  await vi.waitFor(() => expect(applied).toEqual(["bookmark-1"]));

  expect(renewals()).toBe(2);
  // On connecting, and for the changed name.
  expect(devicesChanged).toHaveBeenCalledTimes(2);
});

it("ignores every callback of a channel once it is disconnected or replaced", async () => {
  const { browser, connect, signals } = await connectedBrowser();
  const requests = vi.fn();
  browser.socket.onAuthRequest(requests);
  const first = await connect();
  first.watch({ head: 1 });
  expect(signals).toHaveBeenCalledTimes(1);

  await browser.socket.disconnect();
  const stale = () => {
    first.watch({ head: 2, requests: ["request-1"] });
    first.connection(true);
    first.connection(false);
    first.watch(null);
  };
  stale();
  const second = await connect();
  second.watch({ head: 7 });
  stale();

  expect(signals).toHaveBeenCalledTimes(2);
  // Once for each channel's first answer, and none of them had a request.
  expect(requests.mock.calls).toEqual([[0], [0]]);
  expect(second.closed).toBe(false);
  expect(browser.socket.isConnected()).toBe(true);
});

it("stops asking once the service refuses a removed device", async () => {
  const { browser, connect, replies, calls, names } = await connectedBrowser();
  const channel = await connect();
  channel.watch({ head: 0 });

  // The device was removed: no listener, and no new key for it.
  Object.assign(replies, { "live:open": null, "sync:changes": null, "vault:rekey": null });
  channel.watch(null);
  await vi.waitFor(async () => expect((await browser.db.getDevice())?.accessLost).toBe(true));
  calls.length = 0;
  await browser.socket.ensureConnected();
  await vi.runAllTimersAsync();
  await browser.engine.runSyncCycle();

  expect(names()).toEqual([]);
  expect(channels).toHaveLength(1);
});

it("sends no credential to a service that is not the one it understands", async () => {
  const { browser, replies, names } = await connectedBrowser();
  replies["version:version"] = { ...(replies["version:version"] as object), history: true };

  await browser.socket.ensureConnected();
  await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
  // The alarm's cycle doesn't wait for the channel.
  await browser.engine.runSyncCycle();

  expect(new Set(names())).toEqual(new Set(["version:version"]));
  expect(channels).toEqual([]);
});
