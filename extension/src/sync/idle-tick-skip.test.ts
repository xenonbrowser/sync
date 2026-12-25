import { beforeEach, describe, expect, it, vi } from "vitest";

// Regression test for the P2-6b idle-tick optimization: every runSyncCycle
// feeds lastSyncAt, so a local burst right after an alarm/WS/manual
// cycle respects the min-interval instead of firing a duplicate cycle.

vi.stubGlobal("chrome", {
  storage: {
    session: {
      get: vi.fn(async () => ({})),
      set: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    },
  },
});

const getPendingOperationsMock = vi.fn(async () => [] as never[]);
const countPendingOperationsMock = vi.fn(async () => 0);
const downloadChangesMock = vi.fn(
  async (..._args: unknown[]): Promise<{ operations: never[]; nextCursor: number; hasMore: boolean }> => ({
    operations: [],
    nextCursor: 1,
    hasMore: false,
  }),
);

vi.mock("../storage/db", () => ({
  getPendingOperations: (...a: unknown[]) => getPendingOperationsMock(...(a as [])),
  countPendingOperations: (...a: unknown[]) => countPendingOperationsMock(...(a as [])),
  getAppliedOperationIds: vi.fn(async () => new Set()),
  getDevice: vi.fn(async () => ({
    deviceId: "d1",
    accountKey: "cmVr",
    accountKeyVersion: 1,
    serverUrl: "https://x",
  })),
  getSyncState: vi.fn(async () => ({ id: "self", cursor: 1, lamportClock: 0, deviceSequence: 0 })),
  updateSyncState: vi.fn(async () => {}),
  markUploadInFlightRecords: vi.fn(async () => {}),
  requeueInFlightRecords: vi.fn(async () => {}),
  removeFromQueue: vi.fn(async () => {}),
  markAppliedBatch: vi.fn(async () => {}),
  clearFieldState: vi.fn(async () => {}),
  tickLamportClock: vi.fn(async () => 1),
  reserveSequenceBatch: vi.fn(async () => ({ startDeviceSequence: 0, startLamport: 0 })),
  enqueueOperation: vi.fn(async () => {}),
  enqueueOperationsBatch: vi.fn(async () => {}),
  nextDeviceSequence: vi.fn(async () => 1),
}));

vi.mock("../api/client", () => ({
  ApiError: class extends Error {},
  ReauthRequiredError: class extends Error {},
  NetworkError: class extends Error {},
  uploadOperations: vi.fn(async () => ({ accepted: [], duplicate: [], rejected: [] })),
  downloadChanges: (...a: unknown[]) => downloadChangesMock(...(a as [])),
  fetchSnapshot: vi.fn(),
}));

vi.mock("../api/websocket", () => ({
  isConnected: () => true,
}));

const engine = await import("./engine");

describe("idle tick skip optimizations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    engine.resetDownloadSkipStateForTesting();
    engine.resetLocalSyncStateForTesting();
  });

  it("keeps a local change its distance from an alarm cycle that just ran", async () => {
    vi.useFakeTimers();
    try {
      await engine.runSyncCycle();
      downloadChangesMock.mockClear();
      engine.scheduleLocalSync();
      await vi.advanceTimersByTimeAsync(300);
      expect(downloadChangesMock.mock.calls.length).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks again after a download that failed or was cut short, however recent the last empty one", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await engine.runSyncCycle();
    await engine.runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(1);

    downloadChangesMock.mockRejectedValueOnce(new Error("offline"));
    engine.notifyPeerChanges();
    await engine.runSyncCycle();
    await engine.runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(3);

    // One cycle's share of pages, all with more to come. The cycle it asks for gets the rest.
    downloadChangesMock.mockClear();
    for (let page = 0; page < 50; page++)
      downloadChangesMock.mockResolvedValueOnce({ operations: [], nextCursor: 1, hasMore: true });
    engine.notifyPeerChanges();
    await engine.runSyncCycle();
    expect(downloadChangesMock).toHaveBeenCalledTimes(51);
  });
});
