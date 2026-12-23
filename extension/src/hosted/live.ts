// The hosted service's push channel (docs/protocol.md §18.5): a Convex
// subscription in place of a custom server's WebSocket. Like that socket it
// carries hints only, and api/websocket.ts owns connecting, backing off and
// reconnecting for both.
import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { getDevice, type DeviceRecord } from "../storage/db";
import { assertHostedCompatible, callFunction, hostedService } from "./service";
import { announceName, callAsDevice, proofOf } from "./vault";

/** What api/websocket.ts keeps of a connection, whichever service it is to. */
export interface LiveChannel {
  readonly readyState: number;
  close(): void;
}

export interface LiveHandlers {
  /** The service accepted this device; pull what was missed. */
  connected(): void;
  changesAvailable(): void;
  pairingRequestsChanged(): void;
  /** Called once, for any end but `close()`. */
  closed(): void;
}

/** The service drops a listener 30 seconds after it was last renewed, so one
 * failed or late renewal ends it here too. */
const RENEW_MS = 20_000;
const LEASE_MS = 30_000;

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

    client = new ConvexClient(hostedService!.deployment);
    const proof = proofOf(device);
    let head: number | undefined;
    let requests: string | undefined;
    client.onUpdate(
      makeFunctionReference<"query">("live:watch"),
      { ...proof, listener },
      (hint: { head: number } | null) => {
        if (!live()) return;
        if (!hint) return lost("the listener expired or the device was removed");
        if (state === WebSocket.CONNECTING) {
          state = WebSocket.OPEN;
          on.connected();
        }
        if (hint.head !== head) on.changesAvailable();
        head = hint.head;
      },
      lost,
    );
    client.onUpdate(
      makeFunctionReference<"query">("vault:pending"),
      proof,
      (pending: Array<{ requestId: string }> | null) => {
        const ids = (pending ?? []).map((r) => r.requestId).join();
        if (live() && ids !== (requests ?? "")) on.pairingRequestsChanged();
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
    renewal = setInterval(() => {
      const sentAt = Date.now();
      callFunction<boolean>("mutation", "live:renew", { ...proof, listener }).then(
        (renewed) => (renewed ? extend(sentAt) : lost("the listener was replaced")),
        lost,
      );
    }, RENEW_MS);
  })().catch(lost);

  return {
    get readyState() {
      return state;
    },
    close: stop,
  };
}
