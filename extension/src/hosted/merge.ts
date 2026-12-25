// Turning collections of a Xenon Account on and off (docs/protocol.md "Hosted
// collection scope"): what joining would do, before anything happens, and the
// switch itself.
import { ReauthRequiredError } from "../api/http";
import { previewMerge, type MergePreview } from "../bookmarks";
import { changeDevice, forgetCollection, getDevice, rereadAccount } from "../storage/db";
import { runExclusive, uploadPending, UploadHeldError } from "../sync/engine";
import type { OperationOut } from "../sync/types";
import { captureOpenTabs, withdrawOpenTabs } from "../tabs";
import { hostedChoices, type Collection, type HostedChoices } from "./collections";
import { createSdekResolver } from "./crypto";
import { openRow, readTable, UNREADABLE } from "./export";
import { selectCollections } from "./replication";
import { isHosted, isShareableUrl } from "./service";

/** The account's bookmark changes, whether or not this browser takes part in
 * them: the service passes over what is not selected everywhere else. */
async function accountBookmarks(): Promise<Array<{ op: OperationOut; payload: unknown }>> {
  const operations = await readTable("operations");
  const snapshots = await readTable("snapshots");
  const earlier = await readTable("earlierLayers");
  // Read last: the calls above may have picked up changed keys.
  const device = await getDevice();
  if (!device) throw new ReauthRequiredError("the device was disconnected");
  const resolveSdek = createSdekResolver(device);
  const rows = [...snapshots.flatMap((row) => row.layers), ...earlier.map((row) => row.entry), ...operations];
  const bookmarks = (rows as unknown as OperationOut[]).filter((op) => op.objectType.startsWith("bookmark"));
  return Promise.all(
    bookmarks.map(async (op) => {
      const { payload } = await openRow({ ...op }, resolveSdek);
      if (payload === UNREADABLE) throw new Error("the account holds bookmarks this browser can't read");
      return { op, payload };
    }),
  );
}

/** What turning bookmarks on would do. Cancelling needs nothing undone. */
export const previewBookmarks = async (): Promise<MergePreview> => previewMerge(await accountBookmarks());

/** How many open tabs the account's devices would see. */
export const countShareableTabs = async (): Promise<number> =>
  (await chrome.tabs.query({})).filter((tab) => !tab.incognito && isShareableUrl(tab.url ?? "")).length;

/** Makes `next` what this browser takes part in, once the service confirmed
 * it. The caller then starts capture again, which imports what is new. */
export function chooseCollections(next: Pick<HostedChoices, Collection | "tabGroups">): Promise<void> {
  return runExclusive(async () => {
    const device = await getDevice();
    if (!device || !isHosted(device)) throw new ReauthRequiredError("no hosted device");
    const current = hostedChoices(device);
    const choices = { ...current, ...next, tabGroups: next.tabs && next.tabGroups };
    const changed = (["bookmarks", "tabs"] as const).filter((name) => current[name] !== choices[name]);
    const added = changed.filter((name) => choices[name]);
    const dropped = changed.filter((name) => !choices[name]);

    const withdrawsTabs = current.tabs && (!choices.tabs || (current.tabGroups && !choices.tabGroups));
    if (withdrawsTabs) await withdrawOpenTabs(choices.tabs);
    try {
      // While the service still takes them. The end of what this browser
      // shared has to arrive: nothing here remembers it afterwards. Anything
      // else held back doesn't keep the user from choosing.
      try {
        while (await uploadPending());
      } catch (err) {
        if (withdrawsTabs || !(err instanceof UploadHeldError)) throw err;
      }
      if (changed.length > 0) await selectCollections({ ...device, choices });
    } catch (err) {
      if (withdrawsTabs) captureOpenTabs();
      throw err;
    }

    // Before the choice is stored: cut off here, the account is only read
    // again.
    for (const name of added) await forgetCollection(name);
    if (added.length > 0) await rereadAccount(device.deviceId);
    const stored = await changeDevice(device.deviceId, (now) => ({
      ...now,
      choices: { ...hostedChoices(now), ...choices, automaticPoints: hostedChoices(now).automaticPoints },
      ...(changed.includes("bookmarks") && {
        initialImportCompletedAt: undefined,
        accountBookmarksLinkedAt: undefined,
      }),
    }));
    if (!stored) throw new ReauthRequiredError("the device was disconnected");
    for (const name of dropped) await forgetCollection(name);
  });
}
