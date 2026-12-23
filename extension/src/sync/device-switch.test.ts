import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildOperationAad, encryptPayload, toB64 } from "../crypto";
import type { DeviceRecord } from "../storage/db";
import { createFakeStorageArea } from "../test-support/fake-bookmarks";
import type { DownloadResponse, UploadResponse } from "./types";

// Requests that are still pending when the user disconnects and connects to
// another account. The real engine on a real IndexedDB; only the network is
// scripted, so an answer can be held until the accounts were switched.

const AK = toB64(crypto.getRandomValues(new Uint8Array(32)));
const device = (deviceId: string) =>
  ({ id: "self", deviceId, accountKey: AK, accountKeyVersion: 1, refreshToken: "token" }) as DeviceRecord;

const upload = vi.fn<() => Promise<UploadResponse>>();
const download = vi.fn<() => Promise<DownloadResponse>>();
const payload = { title: "First account", url: "https://first.example", parent: "root", position: "a0" };

async function load() {
  vi.resetModules();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("chrome", { storage: { session: createFakeStorageArea(), local: createFakeStorageArea() } });
  vi.doMock("../api/client", async (importActual) => ({
    ...(await importActual<typeof import("../api/client")>()),
    uploadOperations: upload,
    downloadChanges: download,
  }));
  vi.doMock("../api/websocket", () => ({ isConnected: () => false }));
  const db = await import("../storage/db");
  await db.putDevice(device("first"));
  return { db, engine: await import("./engine") };
}

/** Holds the next answer until `settle` runs. */
function held<T>(request: ReturnType<typeof vi.fn<() => Promise<T>>>) {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  request.mockReturnValueOnce(new Promise<T>((...settle) => ([resolve, reject] = settle)));
  return { resolve, reject };
}

beforeEach(() => {
  upload.mockReset();
  download.mockReset();
});

describe("a request pending while another account is connected", () => {
  it("does not put the first account's operations back in the queue", async () => {
    const { db, engine } = await load();
    await engine.createLocalOperationsBatch([
      { objectType: "bookmark", objectId: "obj-1", operationType: "create", payload },
    ]);
    const answer = held(upload);
    const uploading = engine.uploadPending();
    await vi.waitFor(() => expect(upload).toHaveBeenCalled());

    await db.clearAllLocalData();
    await db.putDevice(device("second"));
    answer.reject(new Error("offline"));
    await uploading.catch(() => {});

    expect(await db.getPendingOperations()).toEqual([]);
  });

  it("applies no downloaded change and leaves the new account's cursor alone", async () => {
    const { db, engine } = await load();
    const applied = vi.fn(async () => {});
    engine.registerApplier("bookmark", applied);
    const envelope = await encryptPayload(payload, AK, 1, buildOperationAad("bookmark", "obj-1", "create"));
    const answer = held(download);
    const cycle = engine.runSyncCycle();
    await vi.waitFor(() => expect(download).toHaveBeenCalled());

    await db.clearAllLocalData();
    await db.putDevice(device("second"));
    answer.resolve({
      operations: [
        {
          operationId: "op-1",
          deviceId: "peer",
          objectType: "bookmark",
          objectId: "obj-1",
          operationType: "create",
          lamportTimestamp: 1,
          encryptionVersion: 1,
          payload: envelope,
        },
      ],
      nextCursor: 7,
      hasMore: false,
    } as unknown as DownloadResponse);
    await cycle;

    expect(applied).not.toHaveBeenCalled();
    expect((await db.getSyncState()).cursor).toBe(0);
  });

  it("still runs the cycle the new account asked for meanwhile", async () => {
    const { db, engine } = await load();
    const answer = held(download);
    const cycle = engine.runSyncCycle();
    await vi.waitFor(() => expect(download).toHaveBeenCalled());

    await db.clearAllLocalData();
    await db.putDevice(device("second"));
    await engine.runSyncCycle();
    download.mockResolvedValue({ operations: [], nextCursor: 4, hasMore: false } as unknown as DownloadResponse);
    answer.reject(new Error("offline"));
    await cycle;

    expect((await db.getSyncState()).cursor).toBe(4);
  });

  it("does not bring a disconnected device back with a read that was under way", async () => {
    const { db } = await load();
    const session = chrome.storage.session;
    await session.remove("deviceCache");
    db.invalidateDeviceMemory();
    let release!: () => void;
    const reading = new Promise<void>((resolve) => (release = resolve));
    const set = session.set.bind(session);
    const caching = vi.spyOn(session, "set").mockImplementationOnce(async (items: object) => {
      await reading;
      return set(items);
    });
    const read = db.getDevice();
    await vi.waitFor(() => expect(caching).toHaveBeenCalled());

    let wiped = false;
    const disconnected = db.clearAllLocalData().then(() => (wiped = true));
    // Either it waits for the read, or it is done before the read ends.
    await vi.waitFor(async () => {
      const { held, pending } = await navigator.locks.query();
      expect(wiped || (held!.length > 0 && pending!.length > 0)).toBe(true);
    });
    release();
    await Promise.all([read, disconnected]);

    db.invalidateDeviceMemory();
    expect(await db.getDevice()).toBeUndefined();
  });

  it("does not bring a disconnected device back with a write that was under way", async () => {
    const { db } = await load();

    await Promise.all([
      db.changeDevice("first", (current) => ({ ...current, accessToken: "renewed" })),
      db.clearAllLocalData(),
    ]);

    db.invalidateDeviceMemory();
    expect(await db.getDevice()).toBeUndefined();
  });
});
