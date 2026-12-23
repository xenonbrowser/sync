import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceRecord, SyncStateRecord } from "../storage/db";

// The one place that decides what may be captured. The capture modules' own
// tests prove they ask it.

let device: Partial<DeviceRecord> | undefined;
let syncState: Partial<SyncStateRecord>;
let whileStoring = () => {};
const fetchSettings = vi.fn<() => Promise<unknown>>();

vi.mock("../storage/db", () => ({
  getDevice: vi.fn(async () => device),
  getSyncState: vi.fn(async () => syncState),
  updateSyncState: vi.fn(async (patch: Partial<SyncStateRecord>, deviceId: string) => {
    if (deviceId === device?.deviceId) syncState = { ...syncState, ...patch };
    whileStoring();
  }),
}));
vi.mock("./client", () => ({ fetchSettings: () => fetchSettings() }));

const ALL_ON = { syncBookmarks: true, syncHistory: true, syncTabs: true, syncTabGroups: true };
const OFF = { bookmarks: false, history: false, tabs: false, tabGroups: false, fresh: false };

let readCaptureSettings: typeof import("./capture").readCaptureSettings;

beforeEach(async () => {
  vi.resetModules();
  device = { deviceId: "a" };
  syncState = {};
  whileStoring = () => {};
  fetchSettings.mockReset();
  ({ readCaptureSettings } = await import("./capture"));
});

describe("readCaptureSettings", () => {
  it("reads nothing and asks nobody before a device is connected", async () => {
    device = undefined;
    expect(await readCaptureSettings()).toEqual(OFF);
    expect(fetchSettings).not.toHaveBeenCalled();
  });

  it("keeps a type off when its setting is missing from the answer", async () => {
    fetchSettings.mockResolvedValue({ syncBookmarks: true });
    expect(await readCaptureSettings()).toEqual({ ...OFF, bookmarks: true, fresh: true });
  });

  it("keeps everything off when the settings were never fetched", async () => {
    fetchSettings.mockRejectedValue(new Error("offline"));
    expect(await readCaptureSettings()).toEqual(OFF);
  });

  it("keeps applying what this device last confirmed while the server is unreachable", async () => {
    fetchSettings.mockResolvedValueOnce(ALL_ON);
    await readCaptureSettings();
    fetchSettings.mockRejectedValue(new Error("offline"));
    expect(await readCaptureSettings()).toEqual({
      bookmarks: true,
      history: true,
      tabs: true,
      tabGroups: true,
      fresh: false,
    });

    device = { deviceId: "b" };
    expect(await readCaptureSettings()).toEqual(OFF);
  });

  it("ignores an answer that arrives after the device was replaced", async () => {
    fetchSettings.mockImplementation(async () => {
      device = { deviceId: "b" };
      return ALL_ON;
    });
    expect(await readCaptureSettings()).toEqual(OFF);
    expect(syncState.confirmedCapture).toBeUndefined();
  });

  it("allows nothing when the device is disconnected while its answer is stored", async () => {
    fetchSettings.mockResolvedValue(ALL_ON);
    whileStoring = () => {
      device = undefined;
    };
    expect(await readCaptureSettings()).toEqual(OFF);
  });

  it("never allows history on a hosted device, even when the answer does", async () => {
    device = { deviceId: "a", profile: "hosted" };
    fetchSettings.mockResolvedValue(ALL_ON);
    expect((await readCaptureSettings()).history).toBe(false);
    fetchSettings.mockRejectedValue(new Error("offline"));
    expect((await readCaptureSettings()).history).toBe(false);
  });
});
