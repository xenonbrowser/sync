// The hosted service's push channel (docs/protocol.md §18.5): a Convex
// subscription in place of a custom server's WebSocket. Like that socket it
// carries hints only, and api/websocket.ts owns connecting, backing off and
// reconnecting for both.
import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { ApiError } from "../api/http";
import type { TabSendFrame } from "../api/websocket";
import { buildTabSendAad, type EncryptionEnvelope } from "../crypto";
import { getDevice, getSyncState, updateSyncState, type DeviceRecord } from "../storage/db";
import { assertHostedCompatible, callFunction, hostedService } from "./service";
import { underCurrentKey } from "./crypto";
import { heardCursor, noteUpkeep, onHeard } from "./replication";
import { announceName, callAsDevice, proofOf } from "./vault";

/** What api/websocket.ts keeps of a connection, whichever service it is to. */
export interface LiveChannel {
  readonly readyState: number;
  close(): void;
}

interface LiveHandlers {
  /** The service accepted this device; pull what was missed. */
  connected(): void;
  /** Without `head` just after connecting, when what was held back goes out too. */
  changesAvailable(head?: number): void;
  /** How many requests to join the account now wait for an answer. */
  pairingRequestsChanged(waiting: number): void;
  tabSent(frame: TabSendFrame): void;
  /** The account's devices or their names changed, or may have while not connected. */
  devicesChanged(): void;
  /** Called once, for any end but `close()`. */
  closed(): void;
}

/** The service drops a listener 31 minutes after it last heard from it, so one
 * failed or late renewal ends it here too. Convex bills every renewal, and each
 * open browser makes them all day, so an upload or an acknowledgement stands
 * for one. Whoever needs to know sooner whether this browser is there asks it
 * (`asked`, `sendHostedTab`). */
const RENEW_MS = 30 * 60_000;
const LEASE_MS = 31 * 60_000;

/** What `live:watch` answers. */
export interface Hint {
  head: number;
  tab: string | null;
  arrived: string[];
  requests: string[];
  named: number;
  asked: number;
}

/** The tabs this browser sent and still waits for, by frame ID. */
const awaited = new Map<string, () => void>();

/** Opens a listener of its own. Every callback belongs to this channel: after
 * `close()` or the end of its lease none of them runs, however late the
 * service answers. */
export function openLiveChannel(opened: DeviceRecord, on: LiveHandlers): LiveChannel {
  let state: number = WebSocket.CONNECTING;
  let client: ConvexClient | undefined;
  let listener: string | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let lease: ReturnType<typeof setTimeout> | undefined;
  let device = opened;
  let heardAt = 0;

  const stop = () => {
    state = WebSocket.CLOSED;
    clearTimeout(renewal);
    clearTimeout(lease);
    void client?.close().catch(() => {});
    if (listener) void callFunction("mutation", "live:close", { ...proofOf(device), listener }).catch(() => {});
  };
  const live = () => state !== WebSocket.CLOSED;
  const lost = (reason: unknown) => {
    if (!live()) return;
    console.info("Xenon Sync: the hosted connection ended", reason);
    stop();
    on.closed();
  };

  /** The lease runs from when the service took the request, not from its reply. */
  let renew: () => Promise<void>;
  const extend = (sentAt: number) => {
    clearTimeout(renewal);
    clearTimeout(lease);
    if (!live()) return;
    heardAt = Math.max(heardAt, sentAt);
    renewal = setTimeout(() => void renew().catch(lost), heardAt + RENEW_MS - Date.now());
    lease = setTimeout(() => lost("the listener was not renewed in time"), heardAt + LEASE_MS - Date.now());
  };

  void (async () => {
    // A service that changed since the last connection gets no credentials.
    await assertHostedCompatible();
    if (!live()) return;
    const openedAt = Date.now();
    listener = await callAsDevice<string>("mutation", "live:open");
    // The keys may have been changed and fetched on the way.
    const current = await getDevice();
    if (current?.deviceId !== opened.deviceId) return lost("the device was disconnected");
    device = current;
    if (!live()) return stop();
    announceName(device).catch((err) => console.warn("Xenon Sync: could not name this device", err));

    /** Everything that waits for this device, again until it is acknowledged. */
    const take = () =>
      callFunction<TabSendFrame[] | null>("mutation", "live:take", { ...proofOf(device), listener }).then(
        (frames) => {
          if (live()) for (const frame of frames ?? []) on.tabSent(frame);
        },
        (err) => console.warn("Xenon Sync: could not collect the sent tabs", err),
      );

    client = new ConvexClient(hostedService!.deployment);
    const proof = proofOf(device);
    let last: Hint | undefined;
    renew = async () => {
      const sentAt = Date.now();
      // Also tells the service what this browser has applied (replication.ts).
      const { cursor } = await getSyncState();
      const reply = await callFunction<{ head: number; floor: number } | null>("mutation", "live:renew", {
        ...proof,
        listener,
        cursor,
      });
      if (!reply) return lost("the listener was replaced");
      if (!live()) return;
      heardCursor(proof.deviceId, cursor, sentAt);
      await noteUpkeep({ floor: reply.floor });
      // Tabs, a lost hint, or changes to what this browser takes no part in, which it still has to pass.
      if (reply.head > cursor) on.changesAvailable(reply.head);
      else await updateSyncState({ lastSyncAt: new Date().toISOString() }, proof.deviceId);
    };
    client.onUpdate(
      makeFunctionReference<"query">("live:watch"),
      { ...proof, listener },
      (hint: Hint | null) => {
        if (!live()) return;
        if (!hint) return lost("the listener expired or the device was removed");
        if (state === WebSocket.CONNECTING) {
          state = WebSocket.OPEN;
          on.connected();
        }
        if (hint.head !== last?.head) on.changesAvailable(last && hint.head);
        if (hint.tab && hint.tab !== last?.tab) void take();
        for (const id of hint.arrived) awaited.get(id)?.();
        if (hint.requests.join() !== last?.requests.join()) on.pairingRequestsChanged(hint.requests.length);
        if (hint.named !== last?.named) on.devicesChanged();
        // Someone looks at the account's devices, perhaps since before this first answer. A new listener has 0.
        if (hint.asked && hint.asked !== last?.asked) void renew().catch(lost);
        last = hint;
      },
      lost,
    );
    // The client library reconnects by itself, but the lease may have ended
    // meanwhile. A lost transport always gets a new listener.
    let connected = false;
    client.subscribeToConnectionState(({ isWebSocketConnected }) => {
      if (connected && !isWebSocketConnected) lost("the connection dropped");
      connected = isWebSocketConnected;
    });

    onHeard(extend);
    extend(openedAt);
  })().catch(lost);

  return {
    get readyState() {
      return state;
    },
    close: stop,
  };
}

/** How long a sent tab may take. A connected browser collects it at once, and
 * the service then says so. After this it waits for the next connection. */
const ARRIVE_MS = 2_000;

/** Sends a tab to another device, at once while that one is connected. It is
 * not repeated: after a lost reply it may have arrived. */
export async function sendHostedTab(
  target: string,
  { id, envelope }: { id: string; envelope: unknown },
): Promise<{ delivered: boolean }> {
  // Listens first: the tab may arrive before the service's answer to sending it does.
  let arrive = () => {};
  const arrived = new Promise<true>((resolve) => (arrive = () => resolve(true)));
  awaited.set(id, arrive);
  try {
    const outcome = await callAsDevice<string>("mutation", "live:send", async (device: DeviceRecord) => ({
      target,
      id,
      envelope: await underCurrentKey(
        device,
        envelope as EncryptionEnvelope,
        buildTabSendAad(id, device.deviceId, target),
      ),
    }));
    const removed = () => new ApiError("that device was removed", 404, "not_found");
    if (outcome === "denied") throw removed();
    if (outcome === "full") throw new ApiError("that device's inbox is full", 409, "inbox_full");
    if (outcome === "rotation_required") throw new ApiError("the account's keys must change first", 409, outcome);
    if (outcome !== "delivered") return { delivered: false };
    // A browser that was closed or went to sleep still counts as connected until its lease ends.
    const late = new Promise<false>((resolve) => setTimeout(() => resolve(false), ARRIVE_MS));
    if (await Promise.race([arrived, late])) return { delivered: true };
    const settled = await callAsDevice<string>("mutation", "live:settle", { target, id });
    if (settled === "denied") throw removed();
    return { delivered: settled === "delivered" };
  } finally {
    awaited.delete(id);
  }
}
