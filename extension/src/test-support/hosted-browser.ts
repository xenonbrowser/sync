import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { vi } from "vitest";
import vectors from "../../../web/src/vault/fixtures/protocol-v1.json";
import type { DeviceRecord } from "../storage/db";
import { createFakeStorageArea } from "./fake-bookmarks";

export const ACCOUNTS = "https://accounts.example";
export const DEPLOYMENT = "https://deployment.example";

/** One installed client: its own modules, database and session storage. The
 * browser globals are shared, so its code runs inside `use`. */
export async function hostedBrowser() {
  const globals = {
    indexedDB: new IDBFactory(),
    chrome: { storage: { session: createFakeStorageArea(), local: createFakeStorageArea() } },
  };
  const enter = () => {
    for (const [name, value] of Object.entries(globals)) vi.stubGlobal(name, value);
  };
  vi.stubEnv("VITE_XENON_ACCOUNTS_URL", ACCOUNTS);
  vi.stubEnv("VITE_XENON_DEPLOYMENT_URL", DEPLOYMENT);
  vi.resetModules();
  enter();
  const modules = {
    vault: await import("../hosted/vault"),
    db: await import("../storage/db"),
    client: await import("../api/client"),
    engine: await import("../sync/engine"),
    socket: await import("../api/websocket"),
  };
  return {
    ...modules,
    async use<T>(run: (browser: typeof modules) => Promise<T>): Promise<T> {
      enter();
      return run(modules);
    },
  };
}

export type HostedBrowser = Awaited<ReturnType<typeof hostedBrowser>>;

/** What the service publishes about itself (docs/protocol.md §13). */
export const HOSTED_OFFER = vectors.offers.hosted;

/** Answers this client's requests from `replies`, by path or function name,
 * and keeps what it was sent. A reply may be a value or made from the body. */
export function stubService(replies: Record<string, unknown>) {
  const calls: Array<{ name: string; body: Record<string, unknown>; token: string | null }> = [];
  const all: Record<string, unknown> = { "version:version": HOSTED_OFFER, ...replies };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const { origin, pathname } = new URL(url);
    const sent = JSON.parse(init.body as string);
    const account = origin === ACCOUNTS;
    const name: string = account ? pathname.split("/accounts/")[1] : sent.path;
    const body = account ? sent : sent.args;
    calls.push({ name, body, token: new Headers(init.headers).get("Authorization") });
    if (!(name in all)) throw new Error(`unexpected request ${name}`);
    const reply = all[name];
    const value = await (typeof reply === "function" ? reply(body) : reply);
    if (value instanceof Response) return value;
    return Response.json(account ? value : { status: "success", value });
  });
  return { calls, replies: all, names: () => calls.map((c) => c.name) };
}

/** A connected hosted device's record, with `root` as its generation 1 key. It
 * syncs everything there is. */
export const hostedDevice = (root: string, over: Partial<DeviceRecord> = {}): DeviceRecord => ({
  id: "self",
  profile: "hosted",
  serverUrl: ACCOUNTS,
  deviceId: "device-1",
  userId: "account-1",
  email: "",
  accessToken: "",
  accessTokenExpiresAt: "",
  refreshToken: "device-secret",
  accountKey: root,
  accountKeyVersion: 1,
  hostedKeys: JSON.stringify({ identity: {}, earlier: [] }),
  choices: { bookmarks: true, tabs: true, tabGroups: true, automaticPoints: true },
  ...over,
});
