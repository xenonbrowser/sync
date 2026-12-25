import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A change syncs at once. Only tabs, which also change with nobody at the
// browser, are held back once they keep coming.

vi.stubGlobal("chrome", {
  storage: {
    session: {
      get: vi.fn(async () => ({})),
      set: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    },
  },
});

const downloadChangesMock = vi.fn(
  async (
    ..._args: unknown[]
  ): Promise<{ operations: Array<Record<string, unknown>>; nextCursor: number; hasMore: boolean }> => ({
    operations: [],
    nextCursor: 0,
    hasMore: false,
  }),
);

let profile: "hosted" | undefined;
vi.mock("../storage/db", () => ({
  getPendingOperations: vi.fn(async () => []),
  getAppliedOperationIds: vi.fn(async () => new Set()),
  getDevice: vi.fn(async () => ({
    id: "self",
    profile,
    serverUrl: "https://example.test",
    deviceId: "device-1",
    userId: "user-1",
    email: "u@e.test",
    accessToken: "t",
    accessTokenExpiresAt: new Date(Date.now() + 3600000).toISOString(),
    refreshToken: "r",
    accountKey: "a".repeat(44),
    accountKeyVersion: 1,
  })),
  getSyncState: vi.fn(async () => ({ id: "self", cursor: 0, lamportClock: 0, deviceSequence: 0 })),
  updateSyncState: vi.fn(async () => {}),
  markUploadInFlightRecords: vi.fn(async () => {}),
  requeueInFlightRecords: vi.fn(async () => {}),
  removeFromQueue: vi.fn(async () => {}),
  markAppliedBatch: vi.fn(async () => {}),
  clearFieldState: vi.fn(async () => {}),
  countPendingOperations: vi.fn(async () => 0),
  enqueueOperation: vi.fn(async () => {}),
  enqueueOperationsBatch: vi.fn(async () => {}),
  nextDeviceSequence: vi.fn(async () => 1),
  reserveSequenceBatch: vi.fn(async () => ({ startDeviceSequence: 0, startLamport: 0 })),
  tickLamportClock: vi.fn(async () => 1),
}));

vi.mock("../api/client", () => ({
  ApiError: class ApiError extends Error {
    constructor(
      message: string,
      public status: number,
      public code?: string,
      public retryAfterSeconds?: number,
    ) {
      super(message);
    }
  },
  uploadOperations: vi.fn(async () => ({ accepted: [], duplicate: [], rejected: [], serverCursor: 0 })),
  downloadChanges: (...a: unknown[]) => downloadChangesMock(...a),
  fetchSnapshot: vi.fn(),
}));

vi.mock("../crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../crypto")>();
  return {
    // Pure envelope-version guard the engine runs before decrypting: kept real.
    assertSupportedEnvelopeVersion: actual.assertSupportedEnvelopeVersion,
    UnsupportedEnvelopeVersionError: actual.UnsupportedEnvelopeVersionError,
    buildOperationAad: vi.fn(() => new Uint8Array(0)),
    decryptPayload: vi.fn(),
    decryptWithSdek: vi.fn(),
    encryptPayload: vi.fn(async (p: unknown) => p),
    encryptWithSdek: vi.fn((p: unknown) => p),
    getSdek: vi.fn(async () => new Uint8Array(32)),
  };
});

// Controllable push-channel state for the idle-download-skip tests below.
// Defaults to disconnected so every pre-existing test in this file keeps
// exercising the always-poll path.
let wsConnected = false;
vi.mock("../api/websocket", () => ({
  isConnected: () => wsConnected,
}));

const {
  scheduleLocalSync,
  resetLocalSyncStateForTesting,
  runSyncCycle,
  getLocalSyncIntervalForTesting,
  notifyPeerChanges,
  resetDownloadSkipStateForTesting,
} = await import("./engine");

const cycles = () => downloadChangesMock.mock.calls.length;

/** One nudge a second, for `seconds`, and what is still due after the last. */
async function nudgeEverySecond(seconds: number, cause?: "tabs") {
  for (let i = 0; i < seconds; i++) {
    scheduleLocalSync(cause);
    await vi.advanceTimersByTimeAsync(1000);
  }
}

describe("scheduleLocalSync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetLocalSyncStateForTesting();
    resetDownloadSkipStateForTesting();
    wsConnected = false;
    profile = undefined;
    downloadChangesMock.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it("syncs a change at once, and the next one right after that cycle", async () => {
    scheduleLocalSync();
    await vi.advanceTimersByTimeAsync(100);
    expect(cycles()).toBe(1);
    scheduleLocalSync();
    scheduleLocalSync();
    await vi.advanceTimersByTimeAsync(600);
    expect(cycles()).toBe(2);
  });

  it("holds back tabs that keep changing, but not a change made meanwhile", async () => {
    await nudgeEverySecond(5, "tabs");
    expect(cycles()).toBe(5);
    await nudgeEverySecond(600, "tabs");
    const before = cycles();
    // One per interval at most, once the first burst is used up.
    expect(before).toBeLessThan(80);
    scheduleLocalSync("tabs");
    scheduleLocalSync();
    await vi.advanceTimersByTimeAsync(600);
    expect(cycles()).toBe(before + 1);
  });

  it("sends a Xenon Account's tabs less often, since each of its syncs is billed", async () => {
    profile = "hosted";
    await runSyncCycle();
    expect(getLocalSyncIntervalForTesting()).toBe(30_000);
  });

  it("backs off the tab interval after sustained empty cycles, recovers on activity", async () => {
    // Empty cycles must stretch the interval (10s -> 20s -> 40s -> 60s cap);
    // any moved op resets it.
    expect(getLocalSyncIntervalForTesting()).toBe(10_000);
    await runSyncCycle(); // empty #1
    expect(getLocalSyncIntervalForTesting()).toBe(10_000);
    await runSyncCycle(); // empty #2
    expect(getLocalSyncIntervalForTesting()).toBe(20_000);
    await runSyncCycle(); // empty #3
    await runSyncCycle(); // empty #4
    expect(getLocalSyncIntervalForTesting()).toBe(40_000);
    for (let i = 0; i < 4; i++) await runSyncCycle(); // empty #5-8
    expect(getLocalSyncIntervalForTesting()).toBe(60_000);

    // One cycle delivering a single peer op resets the streak immediately.
    downloadChangesMock.mockResolvedValueOnce({
      operations: [
        {
          operationId: "op-peer-1",
          deviceId: "device-2",
          deviceSequence: 1,
          lamportTimestamp: 1,
          objectType: "bookmark",
          objectId: "obj-1",
          operationType: "create",
          encryptionVersion: 1,
          payload: {},
          serverCursor: 1,
          createdAt: new Date().toISOString(),
        },
      ],
      nextCursor: 1,
      hasMore: false,
    });
    await runSyncCycle();
    expect(getLocalSyncIntervalForTesting()).toBe(10_000);
  });

  it("treats historyVisit-only movement as empty: sustained visit churn backs off", async () => {
    // Perf audit P0-2: an auto-refreshing dashboard produces a non-empty
    // visit burst every few seconds. Those cycles moved data, so the old
    // `cycleMovedOps === 0` check reset the streak every time and pinned the
    // throttle at its 10s floor (~6 cycles/min indefinitely). Visit-only
    // movement must back off like empty cycles; a bookmark op still resets.
    const visitOp = (id: string) => ({
      operationId: id,
      deviceId: "device-2",
      deviceSequence: 1,
      lamportTimestamp: 1,
      objectType: "historyVisit",
      objectId: `visit-${id}`,
      operationType: "visit",
      // Real remote ops are always encryptionVersion 1 (SEC-13) — decrypt
      // is mocked to a no-op below, so the payload content doesn't matter,
      // only that it's accepted rather than rejected as unencrypted.
      encryptionVersion: 1,
      payload: {},
      serverCursor: 1,
      createdAt: new Date().toISOString(),
    });
    for (let i = 0; i < 8; i++) {
      downloadChangesMock.mockResolvedValueOnce({ operations: [visitOp(`v${i}`)], nextCursor: 1, hasMore: false });
      // eslint-disable-next-line no-await-in-loop
      await runSyncCycle();
    }
    expect(getLocalSyncIntervalForTesting()).toBe(60_000);

    downloadChangesMock.mockResolvedValueOnce({
      operations: [
        {
          operationId: "op-bookmark-1",
          deviceId: "device-2",
          deviceSequence: 1,
          lamportTimestamp: 1,
          objectType: "bookmark",
          objectId: "obj-1",
          operationType: "create",
          // See the visitOp comment above (SEC-13).
          encryptionVersion: 1,
          payload: {},
          serverCursor: 1,
          createdAt: new Date().toISOString(),
        },
      ],
      nextCursor: 1,
      hasMore: false,
    });
    await runSyncCycle();
    expect(getLocalSyncIntervalForTesting()).toBe(10_000);
  });

  it("arms no timer for a wait over 30 s, which would keep the worker awake", async () => {
    for (let i = 0; i < 8; i++) await runSyncCycle();
    await nudgeEverySecond(25, "tabs");
    const before = cycles();
    scheduleLocalSync("tabs");
    await vi.advanceTimersByTimeAsync(61_000);
    expect(cycles()).toBe(before);
  });
});

describe("idle download skip (perf: empty poll with healthy push channel)", () => {
  beforeEach(() => {
    resetLocalSyncStateForTesting();
    resetDownloadSkipStateForTesting();
    wsConnected = false;
    downloadChangesMock.mockClear();
  });

  it("polls the first cycle, then skips the download while WS is healthy and idle", async () => {
    wsConnected = true;
    await runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(1);

    await runSyncCycle();
    await runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(1); // both skipped: zero HTTPS
  });

  it("a push notification forces the next cycle to poll", async () => {
    wsConnected = true;
    await runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(1);
    await runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(1);

    notifyPeerChanges();
    await runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(2);
    // Flag consumed by that poll: the following idle cycle skips again.
    await runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(2);
  });

  it("a dropped WebSocket disables the skip immediately", async () => {
    wsConnected = true;
    await runSyncCycle();
    await runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(1);

    wsConnected = false;
    await runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(2);
  });

  it("never skips while the upload queue is non-empty", async () => {
    const db = await import("../storage/db");
    wsConnected = true;
    await runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(1);

    vi.mocked(db.countPendingOperations).mockResolvedValueOnce(4);
    await runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(2);
  });
});
