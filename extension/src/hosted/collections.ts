// What this browser takes part in with a Xenon Account (docs/protocol.md
// "Hosted collection scope"). The choice belongs to the browser and is kept
// with its device: the account's other devices choose for themselves.
import type { UserSettingsDto } from "../api/client";
import type { DeviceRecord } from "../storage/db";
import type { ObjectType } from "../sync/types";

export interface HostedChoices {
  bookmarks: boolean;
  tabs: boolean;
  /** Only with `tabs`. */
  tabGroups: boolean;
  automaticPoints: boolean;
}

/** Nothing leaves a browser that just joined. */
const NOTHING: HostedChoices = { bookmarks: false, tabs: false, tabGroups: false, automaticPoints: true };

export const hostedChoices = (device: DeviceRecord | undefined): HostedChoices => ({ ...NOTHING, ...device?.choices });

export type Collection = "bookmarks" | "tabs";

const COLLECTION_OF: Partial<Record<ObjectType, Collection>> = {
  bookmark: "bookmarks",
  bookmarkFolder: "bookmarks",
  tab: "tabs",
  window: "tabs",
  tabGroup: "tabs",
};

export const isTabType = (type: ObjectType) => COLLECTION_OF[type] === "tabs";

/** Whether `device` takes part in what `type` belongs to. Undefined for a type
 * of no hosted collection. */
export function isSelected(device: DeviceRecord | undefined, type: ObjectType): boolean | undefined {
  const collection = COLLECTION_OF[type];
  return collection && hostedChoices(device)[collection];
}

/** The service's names for the chosen collections. Tab groups are part of its
 * `tabs`; without them they are neither sent nor shown. */
export function selectedCollections(device: DeviceRecord | undefined): Collection[] {
  const { bookmarks, tabs } = hostedChoices(device);
  return [...(bookmarks ? ["bookmarks" as const] : []), ...(tabs ? ["tabs" as const] : [])];
}

/** The choices as the settings a custom server would send. Not a request, so
 * no answer can turn anything on. A tab of another device opens only when the
 * user asks for it. */
export function hostedSettings(device: DeviceRecord): UserSettingsDto {
  const { bookmarks, tabs, tabGroups, automaticPoints } = hostedChoices(device);
  return {
    syncBookmarks: bookmarks,
    syncHistory: false,
    syncTabs: tabs,
    syncTabGroups: tabs && tabGroups,
    syncExtensions: false,
    tabRestorePolicy: tabs ? "ask" : "disabled",
    historyRetention: "7d",
    requireEncryption: true,
    restorePointsAutomatic: automaticPoints,
  };
}
