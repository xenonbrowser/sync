// The hosted service's push channel (docs/protocol.md §18.5): a Convex
// subscription in place of a custom server's WebSocket. Like that socket it
// carries hints only, and api/websocket.ts owns connecting, backing off and
// reconnecting for both.
import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { ApiError } from "../api/http";
import type { TabSendFrame } from "../api/websocket";
import { buildTabSendAad, type EncryptionEnvelope } from "../crypto";
import { getDevice, getSyncState, type DeviceRecord } from "../storage/db";
import { assertHostedCompatible, callFunction, hostedService } from "./service";
import { underCurrentKey } from "./crypto";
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
  /** Called once, for any end but `close()`. */
  closed(): void;
}

/** The service drops a listener 5 minutes after it was last renewed, so one
 * failed or late renewal ends it here too. Convex bills every renewal, and each
 * open browser makes them all day. */
export const RENEW_MS = 4 * 60_000;
const LEASE_MS = 5 * 60_000;

/** Opens a listener of its own. Every callback belongs to this channel: after
 * `close()` or the end of its lease none of them runs, however late the
 * service answers. */
export function openLiveChannel(opened: DeviceRecord, on: LiveHandlers): LiveChannel {
  let state: number = WebSocket.CONNECTING;
  let client: ConvexClient | undefined;
  let listener: string | undefined;
  let renewal: ReturnType<typeof setInterval> | undefined;
  let lease: ReturnType<typeof setTimeout> | undefined;
  let device = opened;

  const stop = () => {
    state = WebSocket.CLOSED;
    clearInterval(renewal);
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
  const extend = (sentAt: number) => {
    clearTimeout(lease);
    if (live()) lease = setTimeout(() => lost("the listener was not renewed in time"), sentAt + LEASE_MS - Date.now());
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

    /** A sent tab is handed out once, and only to this listener. */
    const take = () =>
      callFunction<TabSendFrame | null>("mutation", "live:take", { ...proofOf(device), listener }).then(
        (frame) => {
          if (live() && frame) on.tabSent(frame);
        },
        (err) => console.warn("Xenon Sync: could not collect a sent tab", err),
      );

    client = new ConvexClient(hostedService!.deployment);
    const proof = proofOf(device);
    let head: number | undefined;
    let requests: string | undefined;
    let sentTab: string | null = null;
    client.onUpdate(
      makeFunctionReference<"query">("live:watch"),
      { ...proof, listener },
      (hint: { head: number; tab: string | null; requests: string[] } | null) => {
        if (!live()) return;
        if (!hint) return lost("the listener expired or the device was removed");
        if (state === WebSocket.CONNECTING) {
          state = WebSocket.OPEN;
          on.connected();
        }
        if (hint.head !== head) on.changesAvailable(head === undefined ? undefined : hint.head);
        head = hint.head;
        if (hint.tab && hint.tab !== sentTab) void take();
        sentTab = hint.tab;
        const ids = hint.requests.join();
        if (ids !== requests) on.pairingRequestsChanged(hint.requests.length);
        requests = ids;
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

    extend(openedAt);
    const renew = async () => {
      const sentAt = Date.now();
      // Also tells the service what this browser has applied (replication.ts).
      const { cursor } = await getSyncState();
      const renewed = await callFunction<boolean>("mutation", "live:renew", { ...proof, listener, cursor });
      if (renewed) extend(sentAt);
      else lost("the listener was replaced");
    };
    renewal = setInterval(() => void renew().catch(lost), RENEW_MS);
  })().catch(lost);

  return {
    get readyState() {
      return state;
    },
    close: stop,
  };
}

/** How long after sending a tab to ask whether it arrived. A connected browser
 * collects it at once. After the last time it can no longer arrive. */
const SETTLE_MS = [500, 3_500];

/** Pushes a tab to another device while that one is connected. It is not
 * repeated: after a lost reply it may have arrived. */
export async function sendHostedTab(
  target: string,
  { id, envelope }: { id: string; envelope: unknown },
): Promise<{ delivered: boolean }> {
  const outcome = await callAsDevice<string>("mutation", "live:send", async (device: DeviceRecord) => ({
    target,
    id,
    envelope: await underCurrentKey(
      device,
      envelope as EncryptionEnvelope,
      buildTabSendAad(id, device.deviceId, target),
    ),
  }));
  if (outcome === "denied") throw new ApiError("that device was removed", 404, "not_found");
  if (outcome === "rotation_required") throw new ApiError("the account's keys must change first", 409, outcome);
  if (outcome !== "delivered") return { delivered: false };
  // A browser that was closed or went to sleep still counts as connected until its lease ends.
  for (const [i, ms] of SETTLE_MS.entries()) {
    await new Promise((resolve) => setTimeout(resolve, ms));
    const last = i === SETTLE_MS.length - 1;
    const arrived = await callAsDevice<string>("mutation", "live:settle", { target, id, last });
    if (arrived !== "waiting") return { delivered: arrived === "delivered" };
  }
  return { delivered: false };
}
