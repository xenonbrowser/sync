// The portal's live connection: the service sends every change of the account
// by itself (docs/protocol.md §18.2), so no page polls or asks to be refreshed.
import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { AccountError, inventorySchema, type Inventory } from "./api";

/** What people call the account. The service can read it. */
export interface AccountProfile {
  name: string | null;
  /** A JPEG. */
  image: ArrayBuffer | null;
}

interface LiveHandlers {
  inventory(inventory: Inventory): void;
  profile(profile: AccountProfile): void;
  /** The session ended, here or from another browser. */
  denied(): void;
  /** Why what is shown may be out of date, or null once it no longer is. */
  trouble(error: AccountError | null): void;
}

export interface LiveAccount {
  /** Changes what is given; null removes it. */
  setProfile(change: Partial<AccountProfile>): Promise<void>;
  close(): void;
}

// A dropped connection is usually back at once. Only one that fails again is worth telling.
const FAILED_ATTEMPTS = 2;

// A browser that vanished says nothing. The service asks them all when told that someone looks.
const LOOK_MS = 5 * 60_000;

/** Connects before anyone signed in, so the account is one question away once someone does. */
export function connect(deployment: string | null): ConvexClient {
  if (!deployment) throw new AccountError("unavailable", 0);
  return new ConvexClient(deployment, { logger: false });
}

export function openLiveAccount(
  client: ConvexClient,
  { accountId, token }: { accountId: string; token: string },
  on: LiveHandlers,
): LiveAccount {
  let closed = false;
  let offline = false;
  let end = () => undefined as void;
  const ended = new Promise<never>((_, reject) => (end = () => reject(new AccountError("offline", 0))));
  ended.catch(() => undefined);
  client.setAuth(async () => token);
  const failed = () => !closed && on.trouble(new AccountError("unavailable", 0));
  client.onUpdate(
    makeFunctionReference<"query">("accounts:inventory"),
    { accountId },
    (reply: unknown) => {
      if (closed) return;
      if (reply === null) return on.denied();
      const inventory = inventorySchema.safeParse(reply);
      if (!inventory.success) return failed();
      if (!offline) on.trouble(null);
      on.inventory(inventory.data);
    },
    failed,
  );
  client.onUpdate(
    makeFunctionReference<"query">("profile:mine"),
    { accountId },
    (profile: AccountProfile | null) => {
      if (!closed && profile) on.profile(profile);
    },
    // The account shows its plain icon instead.
    () => undefined,
  );
  client.subscribeToConnectionState(({ isWebSocketConnected, connectionRetries }) => {
    const down = !isWebSocketConnected && (offline || connectionRetries >= FAILED_ATTEMPTS);
    if (closed || down === offline) return;
    offline = down;
    on.trouble(down ? new AccountError("offline", 0) : null);
  });
  const look = () => {
    if (offline || document.visibilityState !== "visible") return;
    void client.mutation(makeFunctionReference<"mutation">("live:look"), { accountId }).catch(() => undefined);
  };
  look();
  const looking = setInterval(look, LOOK_MS);
  document.addEventListener("visibilitychange", look);
  return {
    setProfile: async (change) => {
      // The client would keep the change and send it whenever the connection returns.
      if (closed || offline) throw new AccountError("offline", 0);
      const sent = client.mutation(makeFunctionReference<"mutation">("profile:set"), { accountId, ...change });
      const reply: unknown = await Promise.race([sent, ended]);
      if (reply === "saved") return;
      if (reply === "denied") throw new AccountError("denied", 401);
      throw new AccountError(reply === "invalid" ? "unavailable" : "limited", 0);
    },
    close: () => {
      closed = true;
      clearInterval(looking);
      document.removeEventListener("visibilitychange", look);
      end();
      void client.close().catch(() => undefined);
    },
  };
}
