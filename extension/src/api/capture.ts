// What this device may capture. Every capture path asks here, so one rule
// decides for bookmarks, history, tabs and tab groups: only a setting the
// server confirmed as on, for this device, allows capture. A setting that is
// missing, still loading or could not be fetched keeps its type off.
import { getDevice, getSyncState, updateSyncState } from "../storage/db";
import { fetchSettings } from "./client";

export interface CaptureTypes {
  bookmarks: boolean;
  history: boolean;
  tabs: boolean;
  tabGroups: boolean;
}

export interface CaptureSettings extends CaptureTypes {
  /** Read from the server or its short cache just now, not remembered. */
  fresh: boolean;
}

const NOTHING: CaptureSettings = { bookmarks: false, history: false, tabs: false, tabGroups: false, fresh: false };

/** Never throws. While the server can't be reached, what it last confirmed
 * for this same device keeps applying, so work done offline still syncs. */
export async function readCaptureSettings(): Promise<CaptureSettings> {
  const device = await getDevice();
  if (!device) return NOTHING;

  let capture: CaptureSettings;
  try {
    const settings = await fetchSettings();
    const confirmed: CaptureTypes = {
      bookmarks: settings.syncBookmarks === true,
      // The hosted service has no history (docs/protocol.md §18.5), whatever
      // a response claims.
      history: device.profile !== "hosted" && settings.syncHistory === true,
      tabs: settings.syncTabs === true,
      tabGroups: settings.syncTabGroups === true,
    };
    // An answer that arrives after a disconnect or a switch to another account
    // belongs to neither.
    if ((await getDevice())?.deviceId !== device.deviceId) return NOTHING;
    await remember(device.deviceId, confirmed).catch((e) =>
      console.warn("Xenon Sync: could not store the capture settings", e),
    );
    capture = { ...confirmed, fresh: true };
  } catch {
    const known = (await getSyncState()).confirmedCapture;
    capture = known?.deviceId === device.deviceId ? { ...NOTHING, ...known.types } : NOTHING;
    if ((await getDevice())?.deviceId !== device.deviceId) return NOTHING;
  }
  return capture;
}

let remembered = "";

/** Written only when it changes: this runs for every captured burst. */
async function remember(deviceId: string, types: CaptureTypes): Promise<void> {
  const confirmedCapture = { deviceId, types };
  const key = JSON.stringify(confirmedCapture);
  if (key === remembered) return;
  await updateSyncState({ confirmedCapture });
  remembered = key;
}
