import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { buildOperationAad, encryptPayload, toB64 } from "../crypto";
import type { DeviceRecord } from "../storage/db";
import type { DownloadResponse, LocalOperation, OperationOut, OperationType } from "../sync/types";
import { createFakeBookmarks, createFakeStorageArea } from "../test-support/fake-bookmarks";
import { ROOT_OBJECT_IDS } from "./roots";

// The account's log replayed by the real engine and bookmark code, on a real
// IndexedDB and an in-memory tree. Only the network is scripted: the log comes
// in the pages a test asks for.

const AK = toB64(crypto.getRandomValues(new Uint8Array(32)));
const FOLDER = "obj-folder";
const urlOf = (title: string) => `https://${title}.example/`;

/** A folder deleted with its two bookmarks and restored under the same
 * objectIds, then one of them deleted and restored. "early" is a bookmark whose
 * operation precedes the folder's, "gone" one that stays deleted. */
const LOG: Array<[OperationType, title: string]> = [
  ["create", "early"],
  ["create", "folder"],
  ["create", "one"],
  ["create", "two"],
  ["create", "gone"],
  ["delete", "gone"],
  ["delete", "folder"],
  ["restore", "folder"],
  ["restore", "one"],
  ["restore", "two"],
  ["delete", "one"],
  ["restore", "one"],
];

const log = await Promise.all(
  LOG.map(async ([operationType, title], i) => {
    const objectType = title === "folder" ? "bookmarkFolder" : "bookmark";
    const objectId = `obj-${title}`;
    const payload = {
      title,
      url: title === "folder" ? null : urlOf(title),
      parent: title === "one" || title === "two" ? FOLDER : ROOT_OBJECT_IDS["1"],
      position: { early: "a0", folder: "a1", one: "a2", two: "a3", gone: "a4" }[title],
    };
    return {
      operationId: `op-${i}`,
      deviceId: "peer",
      deviceSequence: i + 1,
      lamportTimestamp: i + 1,
      objectType,
      objectId,
      operationType,
      encryptionVersion: 1,
      payload: await encryptPayload(
        operationType === "delete" ? {} : payload,
        AK,
        1,
        buildOperationAad(objectType, objectId, operationType),
      ),
      serverCursor: i + 1,
      createdAt: "2026-01-01T00:00:00Z",
    } satisfies OperationOut;
  }),
);

/** A browser connected to the account. `pages` are the cursors its downloads
 * end at. */
async function connect(pages: number[], state: Partial<DeviceRecord> = {}) {
  vi.resetModules();
  vi.stubGlobal("indexedDB", new IDBFactory());
  const fake = createFakeBookmarks();
  vi.stubGlobal("chrome", {
    bookmarks: fake.api,
    storage: { session: createFakeStorageArea(), local: createFakeStorageArea() },
  });
  const download = vi.fn(async (from: number) => {
    const end = pages.find((page) => page > from) ?? log.length;
    return { operations: log.slice(from, end), nextCursor: end, hasMore: end < log.length } as DownloadResponse;
  });
  const uploaded: LocalOperation[] = [];
  vi.doMock("../api/client", async (importActual) => ({
    ...(await importActual<typeof import("../api/client")>()),
    fetchSettings: async () => ({ syncBookmarks: true }),
    downloadChanges: download,
    uploadOperations: async (operations: LocalOperation[]) => {
      uploaded.push(...operations);
      return { accepted: operations.map((op) => op.operationId), duplicate: [], rejected: [] };
    },
  }));
  const db = await import("../storage/db");
  await db.putDevice({
    id: "self",
    deviceId: "me",
    accountKey: AK,
    accountKeyVersion: 1,
    refreshToken: "token",
    ...state,
  } as DeviceRecord);
  const tree = (parentId = "1"): unknown[] =>
    fake.childIds(parentId).map((id) => {
      const { title, url } = fake.node(id);
      return url ? title : { [title]: tree(id) };
    });
  return { fake, download, uploaded, tree, engine: await import("../sync/engine"), bookmarks: await import("./index") };
}

const LIVE = ["early", { folder: ["one", "two"] }];

describe("a folder deleted and restored in the account", () => {
  const everyOperation = log.map((_, i) => i + 1);
  const splits = [...everyOperation.map((end) => [end]), everyOperation];

  it.each(splits.map((pages) => ({ pages })))(
    "is back with its bookmarks on a connected browser, in pages ending at $pages",
    async ({ pages }) => {
      const { engine, uploaded, tree } = await connect(pages, { initialImportCompletedAt: "2026-01-01T00:00:00Z" });

      await engine.runSyncCycle();

      expect(tree()).toEqual(LIVE);
      expect(uploaded).toEqual([]);
    },
  );

  it.each(everyOperation)(
    "stays as it is on a browser that connects again, when a sync took %i operations before the import",
    async (taken) => {
      const { fake, engine, bookmarks, download, uploaded, tree } = await connect([taken]);
      fake.add("1", "early", urlOf("early"));
      const folder = fake.add("1", "folder");
      const kept = [folder, fake.add(folder, "one", urlOf("one")), fake.add(folder, "two", urlOf("two"))];

      // It ends after its first page, as when the connection drops.
      vi.spyOn(console, "error").mockImplementation(() => {});
      const page = await download(0);
      download.mockResolvedValueOnce(page).mockRejectedValueOnce(new Error("offline"));
      await engine.runSyncCycle();
      download.mockReset().mockImplementation(async (from) => ({
        operations: log.slice(from),
        nextCursor: log.length,
        hasMore: false,
      }));
      await bookmarks.importAccountBookmarks(engine.downloadEverything);
      await bookmarks.backfillExisting();
      await engine.runSyncCycle();

      expect(tree()).toEqual(LIVE);
      expect(kept.every(fake.has)).toBe(true);
      expect(uploaded).toEqual([]);
    },
  );
});
