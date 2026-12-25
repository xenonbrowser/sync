// Whole extension workers against the real hosted functions (hosted/convex),
// which run in this process on an in-memory database. Only the browser, the
// network between the two and Convex's client library are stand-ins.
//
// `hostedBrowser` runs single modules against scripted answers. Here every
// worker runs with its listeners and timers, several at once, so each one has
// its browser as its own context and not as shared globals.
import "fake-indexeddb/auto";
import { AsyncLocalStorage } from "node:async_hooks";
import { IDBFactory } from "fake-indexeddb";
import { makeFunctionReference, type FunctionReference } from "convex/server";
import { convexToJson, jsonToConvex, type JSONValue, type Value } from "convex/values";
import { afterEach, expect, vi } from "vitest";
import type { HostedChoices } from "../hosted/collections";
import type { FunctionKind } from "../hosted/service";
import type { PendingPairing, Session } from "../hosted/vault";
import { createFakeBrowser, type BrowserKind, type FakeBrowser } from "./fake-browser";
import { ACCOUNTS, DEPLOYMENT } from "./hosted-browser";

type Call = (fn: FunctionReference<FunctionKind>, args: Record<string, Value>) => Promise<Value>;
type Database = Record<"mutation" | "query" | "action", Call> & {
  run<T>(work: (ctx: { db: Rows }) => Promise<T>): Promise<T>;
};
/** As much of the service's database as a test changes behind its back. */
interface Rows {
  query(table: string): { collect(): Promise<Array<{ _id: string }>> };
  patch(id: string, fields: object): Promise<void>;
}
// Not imported by name: the extension is type-checked without Node's types.
const [load] = Object.values(
  import.meta.glob<{
    rp: string;
    backend(): Database;
    signup(t: Database): Promise<Session>;
    post(t: Database, path: string, body: unknown, token?: string): Promise<Response>;
  }>("../../../hosted/tests/backend.ts"),
);
const { rp, backend, signup, post } = await load();

interface Worker {
  id: string;
  fake: FakeBrowser;
  indexedDB: IDBFactory;
  name: string;
  online: boolean;
  dead: boolean;
}
const context = new AsyncLocalStorage<Worker>();
const current = () => {
  const worker = context.getStore();
  if (!worker) throw new Error("extension code ran outside its browser");
  return worker;
};
for (const [name, get] of [
  ["chrome", () => current().fake.chrome],
  ["indexedDB", () => current().indexedDB],
] as const) {
  Object.defineProperty(globalThis, name, { configurable: true, get });
}
// Node has one set of locks and resumes a waiter inside whoever released the
// lock. A browser shares none with another, and a closed worker keeps none.
const request = navigator.locks.request.bind(navigator.locks) as (
  name: string,
  work: () => Promise<unknown>,
) => Promise<unknown>;
Object.defineProperty(navigator.locks, "request", {
  value: (name: string, work: () => Promise<unknown>) => {
    const worker = current();
    return request(`${worker.id} ${name}`, () => context.run(worker, work));
  },
});

const never = new Promise<never>(() => {});

/** Bytes as a reply in Convex's `json` format holds them. */
const plainBytes = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(plainBytes);
  if (!value || typeof value !== "object") return value;
  if ("$bytes" in value) return value.$bytes;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainBytes(v)]));
};

/** What the network does with one request: nothing, or what this returns. */
type Fault = (request: { name: string; from: string; args: Record<string, unknown> }) => "lose-reply" | "kill" | void;

/** Another account's worth of the hosted service, and browsers that use it. */
export async function hostedAccount() {
  const t = backend();
  for (const [setting, value] of [
    ["RP_ID", rp],
    ["REGISTRATION", "true"],
  ]) {
    vi.stubEnv(`XENON_${setting}`, value);
  }
  const session = await signup(t);
  const transfers: Array<{ from: string; name: string; text: string }> = [];
  const workers = new Set<Worker>();
  const network: { fault?: Fault } = {};

  interface Subscription {
    worker: Worker;
    query: FunctionReference<"query">;
    args: Record<string, Value>;
    update: (value: unknown) => void;
    last?: string;
  }
  const subscriptions = new Set<Subscription>();
  const deliver = async (sub: Subscription) => {
    const value = convexToJson(await t.query(sub.query, sub.args));
    const text = JSON.stringify(value);
    if (text === sub.last || !subscriptions.has(sub) || !sub.worker.online || sub.worker.dead) return;
    sub.last = text;
    context.run(sub.worker, () => sub.update(value));
  };
  /** Live updates on their way. A browser asks for no changes before it was
   * told of some, so nothing may count on them until these have arrived. */
  const arriving = new Set<Promise<void>>();
  const refresh = (sub: Subscription) => {
    const delivery = deliver(sub).finally(() => arriving.delete(delivery));
    arriving.add(delivery);
  };
  const connections = new Map<Worker, Set<(state: { isWebSocketConnected: boolean }) => void>>();
  vi.doMock("convex/browser", () => ({
    ConvexClient: class {
      worker = current();
      own = new Set<Subscription>();
      onUpdate(query: FunctionReference<"query">, args: Record<string, Value>, update: (value: unknown) => void) {
        const sub = { worker: this.worker, query, args, update };
        this.own.add(sub);
        subscriptions.add(sub);
        refresh(sub);
      }
      subscribeToConnectionState(update: (state: { isWebSocketConnected: boolean }) => void) {
        connections.set(this.worker, (connections.get(this.worker) ?? new Set()).add(update));
        update({ isWebSocketConnected: true });
      }
      async close() {
        for (const sub of this.own) subscriptions.delete(sub);
      }
    },
  }));

  // A browser runs none of a closed worker's timers. Here one could still take
  // an operation from the queue the restarted worker shares, and never send it.
  const startTimer = setTimeout;
  vi.stubGlobal("setTimeout", (run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const worker = context.getStore();
    return startTimer(() => worker?.dead || run(...args), ms);
  });

  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const worker = current();
    if (worker.dead) return never;
    if (!worker.online) throw new TypeError("Failed to fetch");
    const { origin, pathname } = new URL(url);
    const text = init.body as string;
    const sent = JSON.parse(text);
    const account = origin === ACCOUNTS;
    const name: string = account ? pathname.split("/accounts/")[1] : sent.path;
    transfers.push({ from: worker.name, name, text });
    const fault = network.fault?.({ name, from: worker.name, args: account ? sent : sent.args });
    if (fault === "kill") {
      worker.dead = true;
      return never;
    }
    const kind = pathname.split("/").pop() as FunctionKind;
    const token = new Headers(init.headers).get("Authorization")?.replace("Bearer ", "");
    const reply = account
      ? await post(t, name, sent, token)
      : Response.json({
          status: "success",
          value: plainBytes(
            convexToJson(
              await t[kind](
                makeFunctionReference<FunctionKind>(name),
                jsonToConvex(sent.args as JSONValue) as Record<string, Value>,
              ),
            ),
          ),
        });
    if (kind !== "query") for (const sub of subscriptions) refresh(sub);
    if (fault === "lose-reply") throw new TypeError("Failed to fetch");
    return worker.dead ? never : reply;
  });

  /** Starts a worker in `fake`'s browser, as the browser would. */
  async function start(name: string, kind: BrowserKind, fake: FakeBrowser, indexedDB: IDBFactory) {
    const worker: Worker = { id: crypto.randomUUID(), fake, indexedDB, name, online: true, dead: false };
    workers.add(worker);
    fake.unloadWorker();
    vi.stubEnv("VITE_XENON_ACCOUNTS_URL", ACCOUNTS);
    vi.stubEnv("VITE_XENON_DEPLOYMENT_URL", DEPLOYMENT);
    vi.doMock("@platform", () =>
      kind === "firefox" ? import("../../firefox/platform") : import("../../chrome/platform"),
    );
    vi.resetModules();
    const modules = await context.run(worker, async () => {
      const loaded = {
        vault: await import("../hosted/vault"),
        db: await import("../storage/db"),
        engine: await import("../sync/engine"),
        queue: await import("../sync/micro-batch"),
        restore: await import("../restore-points/restore"),
      };
      await import("../background/index");
      return loaded;
    });
    const use = <T>(run: (own: typeof modules) => Promise<T>): Promise<T> => context.run(worker, () => run(modules));
    const inside =
      <A extends unknown[], R>(fn: (...args: A) => R) =>
      (...args: A): R =>
        context.run(worker, () => fn(...args));
    const send = inside(fake.fromPopup);

    return {
      name,
      fake,
      ...modules,
      use,
      send: <T = { ok: boolean }>(message: { type: string } & Record<string, unknown>) => send(message) as Promise<T>,
      /** The user's own actions in this browser. */
      user: <T>(act: (browser: FakeBrowser) => T): T => context.run(worker, () => act(fake)),
      online: inside((online: boolean) => {
        worker.online = online;
        for (const update of connections.get(worker) ?? []) update({ isWebSocketConnected: online });
        connections.delete(worker);
        if (online) for (const sub of subscriptions) refresh(sub);
      }),
      /** What happens after joining, and what a user picks there. */
      async choose(choices: Partial<Pick<HostedChoices, "bookmarks" | "tabs" | "tabGroups">>) {
        const all = { bookmarks: false, tabs: false, tabGroups: false, ...choices };
        const reply = await send({ type: "SET_COLLECTIONS", choices: all });
        if (all.bookmarks)
          await use(async ({ db }) =>
            vi.waitFor(async () => {
              expect((await db.getDevice())?.initialImportCompletedAt).toBeTruthy();
            }, 5_000),
          );
        return reply;
      },
      /** The browser closes the worker and starts it again. */
      async restart() {
        worker.dead = true;
        return start(name, kind, fake, indexedDB);
      },
    };
  }
  type Browser = Awaited<ReturnType<typeof start>>;

  async function open(name: string, kind: BrowserKind = "chromium", setUp?: (fake: FakeBrowser) => void) {
    const fake = createFakeBrowser(kind);
    setUp?.(fake);
    return start(name, kind, fake, new IDBFactory());
  }

  /** The account's first browser. */
  async function first(name: string, kind?: BrowserKind, setUp?: (fake: FakeBrowser) => void): Promise<Browser> {
    const browser = await open(name, kind, setUp);
    await browser.use(({ vault }) => vault.setUpVault(session, name));
    await browser.send({ type: "REFRESH_CAPTURE_CONFIG" });
    return browser;
  }

  /** Another one, let in by `member`. */
  async function join(member: Browser, name: string, kind?: BrowserKind, setUp?: (fake: FakeBrowser) => void) {
    const browser = await open(name, kind, setUp);
    const pairing: PendingPairing = await browser.use(({ vault }) => vault.requestPairing(session));
    await member.use(async ({ vault }) => {
      const request = (await vault.pendingPairings()).find((r) => r.requestId === pairing.requestId)!;
      expect(await vault.answerPairing(request, true)).toBe(true);
    });
    await browser.use(async ({ vault }) => {
      const received = await vault.collectPairing(pairing);
      if (typeof received === "string") throw new Error(`pairing ended: ${received}`);
      await vault.finishPairing({ ...pairing, received }, name);
    });
    await browser.send({ type: "REFRESH_CAPTURE_CONFIG" });
    return browser;
  }

  /** Every browser captures what its user did and exchanges it with the
   * account, until all have seen all of it. */
  async function converge(...browsers: Browser[]) {
    for (let round = 0; round < 2; round++) {
      for (const { use } of browsers) {
        await use(async ({ queue, engine }) => {
          await queue.flushAllMicroBatchQueuesAndWait();
          await engine.runSyncCycle();
          // Nothing announces tabs: they come when someone looks.
          await engine.fetchAccountTabs();
          // A cycle the worker started itself may have been running instead.
          await engine.runExclusive(async () => {});
        });
        await Promise.all(arriving);
      }
    }
  }

  stops.push(() => workers.forEach((worker) => (worker.dead = true)));
  return { t, session, transfers, network, first, join, converge };
}

export type HostedAccount = Awaited<ReturnType<typeof hostedAccount>>;
export type HostedClient = Awaited<ReturnType<HostedAccount["first"]>>;

const stops: Array<() => void> = [];
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.doUnmock("convex/browser");
  vi.doUnmock("@platform");
});
