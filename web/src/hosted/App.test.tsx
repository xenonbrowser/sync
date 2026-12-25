import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";
import {
  installHandoffReceiver,
  type ReceiverOptions,
  type SyntheticVaultState,
} from "../../design-check/handoff-receiver";
import type { Inventory } from "./api";
import type { AccountProfile } from "./live";
import HostedApp from "./App";
import { oauthBrowser, popupRedirectTo, signInRedirectTo } from "./oauth";
import { pictureFromIcon, pictureUrl, withIcon } from "./picture";

// The portal runs against a fake account service at the HTTP boundary: every
// request goes through the real client, so URLs, headers and bodies are what a
// browser would send. WebAuthn is the browser's, stubbed at navigator. What the
// service sends by itself comes from the fake subscription client below.

const ORIGIN = "https://accounts.example.test";
const DEPLOYMENT = "https://deployment.example.test";
const BASE = `${ORIGIN}/api/xenon/v1/accounts/`;
const ACCOUNT = "a".repeat(43);
const TOKEN = "t".repeat(43);
const NEXT_TOKEN = "n".repeat(43);

type Reply = { status?: number; body?: unknown } | Error;
type Handler = (body: Record<string, unknown>) => Reply | Promise<Reply>;
interface Call {
  url: string;
  path: string;
  body: Record<string, unknown>;
  authorization: string | null;
}

const session = (token = TOKEN, method?: "passkey" | "apple" | "google" | "github" | "email") => ({
  accountId: ACCOUNT,
  token,
  expiresAt: Date.now() + 15 * 60_000,
  ...(method && { method }),
  scope: "manage",
});
type Activity = Inventory["activity"][number];
const device = (over: Partial<Activity> = {}): Activity => ({
  online: true,
  sync: "current",
  sentAt: null,
  seenAt: null,
  ...over,
});
const inventory = (over: Partial<Inventory> = {}): Inventory => ({
  accountId: ACCOUNT,
  devices: 2,
  enrolled: ["device-1", "device-2"],
  activity: (over.enrolled ?? ["device-1", "device-2"]).map(() => device()),
  vault: "ready",
  kit: "confirmed",
  deviceLimit: 10,
  remainingBytes: 100_000_000,
  restorePoints: 3,
  lastPoint: null,
  remainingPointBytes: 50_000_000,
  email: false,
  passkeys: [{ id: "passkey-1", createdAt: Date.UTC(2026, 0, 1) }],
  providers: [],
  ...over,
});

const jpeg = (mark: number) => new Uint8Array([0xff, 0xd8, 0xff, mark]).buffer;

/** The service's live side. Undefined is a query it has not answered. */
let live: { inventory: () => Inventory | null | undefined; profile: AccountProfile; connected: boolean };

const { FakeConvexClient } = vi.hoisted(() => {
  type State = { isWebSocketConnected: boolean; connectionRetries: number };
  class FakeConvexClient {
    static all: FakeConvexClient[] = [];
    static answer: (name: string, args: object) => unknown;
    static connected: () => boolean;
    token?: string;
    open = true;
    private queries: Array<() => void> = [];
    private states: Array<(state: State) => void> = [];
    constructor(readonly url: string) {
      FakeConvexClient.all.push(this);
    }
    setAuth(fetchToken: () => Promise<string>) {
      void fetchToken().then((token) => (this.token = token));
    }
    onUpdate(query: string, args: object, callback: (value: unknown) => void) {
      this.queries.push(() => {
        const value = FakeConvexClient.answer(query, args);
        if (value !== undefined) callback(value);
      });
      setTimeout(() => this.send());
    }
    subscribeToConnectionState(callback: (state: State) => void) {
      this.states.push(callback);
    }
    async mutation(name: string, args: object) {
      const reply = FakeConvexClient.answer(name, args);
      this.send();
      return reply;
    }
    async close() {
      this.open = false;
    }
    send() {
      if (!this.open) return;
      const isWebSocketConnected = FakeConvexClient.connected();
      for (const state of this.states) state({ isWebSocketConnected, connectionRetries: isWebSocketConnected ? 0 : 2 });
      if (isWebSocketConnected) for (const query of this.queries) query();
    }
  }
  return { FakeConvexClient };
});
vi.mock("convex/browser", () => ({ ConvexClient: FakeConvexClient }));
vi.mock("convex/server", () => ({ makeFunctionReference: (name: string) => name }));
vi.mock("./picture", { spy: true });

/** The service sends whatever changed, to every open page. */
const push = () => act(async () => FakeConvexClient.all.forEach((client) => client.send()));

let routes: Record<string, Handler>;
let calls: Call[];
const callsTo = (path: string) => calls.filter((call) => call.path === path);

class FakeCredential {
  toJSON() {
    return { id: "credential" };
  }
}

beforeEach(() => {
  calls = [];
  routes = {
    methods: () => ({ body: { email: true, providers: ["apple", "google", "github"] } }),
    begin: () => ({ body: { challenge: "options" } }),
    finish: () => ({ body: session() }),
    "email/begin": () => ({ body: { challenge: "challenge", expiresAt: Date.now() + 600_000 } }),
    "email/finish": () => ({ body: session() }),
    logout: () => ({ body: {} }),
  };
  live = { inventory: () => inventory(), profile: { name: null, image: null }, connected: true };
  FakeConvexClient.all = [];
  FakeConvexClient.connected = () => live.connected;
  FakeConvexClient.answer = (name, args) => {
    expect(args).toMatchObject({ accountId: ACCOUNT });
    if (name === "accounts:inventory") return live.inventory();
    if (name === "profile:set") {
      const { accountId: _, ...change } = args as { accountId: string };
      live.profile = { ...live.profile, ...change };
      return "saved";
    }
    return live.profile;
  };
  vi.stubEnv("VITE_XENON_DEPLOYMENT_URL", DEPLOYMENT);
  vi.stubEnv("VITE_XENON_ACCOUNTS_URL", ORIGIN);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      const path = url.startsWith(BASE) ? url.slice(BASE.length) : url;
      calls.push({ url, path, body, authorization: new Headers(init.headers).get("Authorization") });
      const reply = (await routes[path]?.(body)) ?? { status: 404 };
      if (reply instanceof Error) throw reply;
      setTimeout(() => FakeConvexClient.all.forEach((client) => client.send()));
      return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 });
    }),
  );
  vi.stubGlobal(
    "PublicKeyCredential",
    Object.assign(FakeCredential, {
      parseCreationOptionsFromJSON: (options: unknown) => options,
      parseRequestOptionsFromJSON: (options: unknown) => options,
    }),
  );
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: { create: async () => new FakeCredential(), get: async () => new FakeCredential() },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

function renderPortal(path = "/sign-in") {
  window.history.replaceState(null, "", path);
  return render(<HostedApp />);
}

async function signInWithPasskey(user = userEvent.setup()) {
  await user.click(await screen.findByRole("button", { name: "Sign in with a passkey" }));
  await screen.findByRole("heading", { name: "Overview" });
  return user;
}

async function openPage(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getAllByRole("link", { name })[0]);
  await screen.findByRole("heading", { name: name === "Privacy" ? "What Xenon knows about me" : name });
}

/** Picks an option of the select called `label`. */
async function choose(user: ReturnType<typeof userEvent.setup>, label: string, option: string) {
  await user.click(screen.getByRole("combobox", { name: label }));
  await user.click(await screen.findByRole("option", { name: option }));
}

/** Opens Devices. Overview has asked the installed client what it can do; what `receiver` gets from here on is this page's. */
async function openDevices(
  user: ReturnType<typeof userEvent.setup>,
  receiver: ReturnType<typeof installHandoffReceiver>,
) {
  await waitFor(() => expect(receiver.received.splice(0)).toHaveLength(1));
  await openPage(user, "Devices");
}

async function confirm(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: label }));
}

describe("Xenon Account portal", () => {
  it("creates an account with a passkey and sends the keys work to an installed app", async () => {
    routes.methods = () => ({ body: { email: false, providers: [] } });
    live.inventory = () => inventory({ devices: 0, enrolled: [], vault: "empty", kit: "none" });
    const user = userEvent.setup();
    renderPortal();

    await user.click(await screen.findByRole("button", { name: "Create an account" }));
    await user.click(await screen.findByRole("button", { name: "Create with a passkey" }));

    await screen.findByRole("heading", { name: "Overview" });
    expect(await screen.findByText("Set up your first device")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set up in Xenon" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Add your email" })).not.toBeInTheDocument();
    expect(screen.getByText("You have only one way to sign in")).toBeInTheDocument();
    expect(callsTo("begin")[0].body).toEqual({ purpose: "register" });
    expect(callsTo("finish")[0].body).toEqual({ id: "credential" });
  });

  it("never offers an email code to create an account, and attaches an address with the new passkey session", async () => {
    let attached = false;
    live.inventory = () => inventory({ email: attached });
    routes["email/finish"] = () => {
      attached = true;
      return { body: {} };
    };
    const user = userEvent.setup();
    renderPortal();

    await user.click(await screen.findByRole("button", { name: "Create an account" }));
    expect(screen.queryByRole("button", { name: "Sign in with an email code" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create with a passkey" }));
    await screen.findByRole("heading", { name: "Add your email" });
    await user.type(screen.getByLabelText("Email address"), "alex@example.test");
    await user.click(screen.getByRole("button", { name: "Send code" }));
    await user.type(await screen.findByLabelText("Six-digit code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => expect(screen.queryByRole("heading", { name: "Add your email" })).not.toBeInTheDocument());
    expect(callsTo("email/begin")[0]).toMatchObject({
      body: { accountId: ACCOUNT, email: "alex@example.test" },
      authorization: `Bearer ${TOKEN}`,
    });
    expect(callsTo("email/finish")[0].body).toEqual({ accountId: ACCOUNT, challenge: "challenge", code: "123456" });
  });

  it("signs a returning user in with an email code", async () => {
    const user = userEvent.setup();
    renderPortal();

    await user.click(await screen.findByRole("button", { name: "Sign in with an email code" }));
    await user.type(screen.getByLabelText("Email address"), "alex@example.test");
    await user.click(screen.getByRole("button", { name: "Send code" }));
    // Copied from the email together with the space around it.
    const field = await screen.findByLabelText("Six-digit code");
    // A phone can fill the code without an event React sees, and a copied one brings the space around it.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, " 123456 ");
    await user.click(screen.getByRole("button", { name: "Verify" }));

    await screen.findByRole("heading", { name: "Overview" });
    expect(await screen.findByText("Everything is in sync")).toBeInTheDocument();
    expect(callsTo("email/finish")[0].body).toEqual({ challenge: "challenge", code: "123456" });
  });

  it("offers only the sign-in methods the service has configured", async () => {
    routes.methods = () => ({ body: { email: false, providers: ["google"] } });
    live.inventory = () => inventory({ providers: ["github"] });
    const user = userEvent.setup();
    renderPortal();

    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Continue with (Apple|GitHub)/ })).not.toBeInTheDocument(),
    );
    expect(screen.queryByRole("button", { name: "Sign in with an email code" })).not.toBeInTheDocument();

    await signInWithPasskey(user);
    await openPage(user, "Security");
    expect(await screen.findByRole("button", { name: "Connect Google" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect Apple" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add an email address" })).not.toBeInTheDocument();
    // A linked provider the service no longer offers can still be removed.
    expect(screen.getByRole("button", { name: "Disconnect GitHub" })).toBeInTheDocument();
  });

  it.each<[string, Handler]>([
    ["has not said yet", () => new Promise(() => undefined)],
    ["can't say", () => ({ status: 503 })],
  ])("offers every method when the service %s which are configured", async (_, methods) => {
    routes.methods = methods;
    renderPortal();

    for (const name of ["Continue with Apple", "Continue with Google", "Continue with GitHub"])
      expect(await screen.findByRole("button", { name })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in with an email code" })).toBeInTheDocument();
  });

  it("warns that only the recovery kit is left when no device holds the keys", async () => {
    live.inventory = () => inventory({ devices: 0, enrolled: [] });
    renderPortal();
    await signInWithPasskey();

    expect(await screen.findByText(/No device holds your keys/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Recover in Xenon" })).toBeInTheDocument();
  });

  it("says how syncing stands, and calls a device behind only once it stays so", async () => {
    renderPortal();
    await signInWithPasskey();
    await screen.findByRole("heading", { name: "Everything is in sync" });
    const show = async (...activity: Activity[]) => {
      live.inventory = () => inventory({ activity });
      await push();
    };

    const seenAt = new Date().setUTCDate(new Date().getUTCDate() - 3);
    await show(device(), device({ online: false, sync: "behind", seenAt }));
    expect(screen.getByRole("heading", { name: "Every online device is in sync" })).toBeInTheDocument();
    expect(screen.getByText("3 days ago")).toBeInTheDocument();
    await show(device(), device(), device({ sync: "off" }));
    expect(screen.getByRole("heading", { name: "Not every device is syncing" })).toBeInTheDocument();
    await show(device({ sync: "off" }), device({ sync: "off" }));
    expect(screen.getByRole("heading", { name: "Syncing is off" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Turn on syncing in Xenon" })).toBeInTheDocument();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await show(device(), device({ sync: "behind", sentAt: Date.now() }));
    expect(screen.getByRole("heading", { name: "Everything is in sync" })).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByRole("heading", { name: "Syncing" })).toBeInTheDocument();
    await show(device(), device());
    expect(screen.getByRole("heading", { name: "Everything is in sync" })).toBeInTheDocument();
  });

  it("names the devices and searches the bookmarks once this browser unlocked them", async () => {
    const bookmark = (id: string, title: string) => ({
      id,
      title,
      url: `https://${id}.example.test`,
      parent: null,
      position: id,
    });
    const receiver = installHandoffReceiver({
      actions: ["vault"],
      answer: "opened",
      vault: {
        unlock: "approved",
        state: {
          folders: [],
          bookmarks: [bookmark("tide", "Tide tables"), bookmark("ferry", "Ferry times")],
          tabs: [],
          windows: [],
          tabGroups: [],
          devices: [{ id: "device-1", name: "Kitchen laptop" }],
        },
      },
    });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      expect(await screen.findByText("Device 1")).toBeInTheDocument();
      await user.click(await screen.findByRole("button", { name: "Unlock with Xenon" }));

      expect(await screen.findByText("Kitchen laptop")).toBeInTheDocument();
      expect(screen.getByText("Device 2")).toBeInTheDocument();
      await user.type(screen.getByRole("searchbox", { name: "Search bookmarks" }), "ferry");
      expect(await screen.findByRole("link", { name: "Ferry times" })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Tide tables" })).not.toBeInTheDocument();
    } finally {
      receiver.stop();
    }
  });

  it("keeps every online device in view when there are too many to draw", async () => {
    const enrolled = Array.from({ length: 8 }, (_, i) => `device-${i + 1}`);
    const activity = enrolled.map((_, i) => device({ online: i === 7, seenAt: i === 7 ? null : i + 1 }));
    live.inventory = () => inventory({ devices: 8, enrolled, activity });
    renderPortal();
    await signInWithPasskey();

    const drawn = within(await screen.findByRole("list", { name: "Devices" }));
    expect(drawn.getAllByText(/^Device/).map((name) => name.textContent)).toEqual([
      "Device 4",
      "Device 5",
      "Device 6",
      "Device 7",
      "Device 8",
    ]);
    expect(screen.getByRole("link", { name: "3 more in Devices" })).toHaveAttribute("href", "/devices");
  });

  it("lists only what could lose the account", async () => {
    live.inventory = () => inventory({ kit: "unconfirmed" });
    renderPortal();
    await signInWithPasskey();
    expect(await screen.findByText("Your recovery kit isn't confirmed")).toBeInTheDocument();
    expect(screen.getByText("You have only one way to sign in")).toBeInTheDocument();

    live.inventory = () => inventory({ email: true });
    await push();
    expect(screen.queryByRole("list", { name: "Needs your attention" })).not.toBeInTheDocument();
  });

  it("hands pairing to an installed client without sending it account data", async () => {
    const receiver = installHandoffReceiver({ actions: ["setup", "pair", "recover", "restore"], answer: "opened" });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openDevices(user, receiver);

      await user.click(await screen.findByRole("button", { name: "Add a device in Xenon" }));

      await waitFor(() => expect(receiver.received.map((message) => message.type)).toEqual(["hello", "open"]));
      expect(Object.keys(receiver.received[1]).sort()).toEqual(["action", "channel", "nonce", "type", "v"]);
      expect(receiver.received[1].action).toBe("pair");
      expect(screen.getByText("Enrolled: 2 of 10")).toBeInTheDocument();
    } finally {
      receiver.stop();
    }
  });

  it("authorizes the installed client's own session by the hash it sent, then tells it", async () => {
    const verifier = "ab".repeat(32);
    const receiver = installHandoffReceiver({ actions: ["pair"], answer: "opened", verifier });
    routes["handoff/begin"] = () => {
      expect(receiver.received.map((message) => message.type)).toEqual(["hello", "open"]);
      return { body: {} };
    };
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openDevices(user, receiver);
      await user.click(await screen.findByRole("button", { name: "Add a device in Xenon" }));

      await waitFor(() => expect(receiver.received).toHaveLength(3));
      expect(callsTo("handoff/begin")).toEqual([
        expect.objectContaining({ body: { accountId: ACCOUNT, verifier }, authorization: `Bearer ${TOKEN}` }),
      ]);
      const [, open, authorized] = receiver.received;
      expect(authorized).toEqual({
        channel: "xenon-account-handoff",
        v: 1,
        type: "authorized",
        action: "pair",
        nonce: open.nonce,
      });
    } finally {
      receiver.stop();
    }
  });

  it("reports a refused client session and never tells the client it was authorized", async () => {
    const receiver = installHandoffReceiver({ actions: ["pair"], answer: "opened", verifier: "ab".repeat(32) });
    routes["handoff/begin"] = () => ({ status: 429, body: { error: "limited" } });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openDevices(user, receiver);
      await user.click(await screen.findByRole("button", { name: "Add a device in Xenon" }));

      expect(await screen.findByText("Too many requests. Wait a minute and try again.")).toBeInTheDocument();
      expect(screen.queryByText(/Xenon is open/)).not.toBeInTheDocument();
      expect(receiver.received.map((message) => message.type)).toEqual(["hello", "open"]);
    } finally {
      receiver.stop();
    }
  });

  it("says no app answered when no compatible client is installed", async () => {
    renderPortal();
    const user = await signInWithPasskey();
    await openPage(user, "Devices");
    const pair = await screen.findByRole("button", { name: "Add a device in Xenon" });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(pair);
    await act(() => vi.advanceTimersByTimeAsync(3100));

    // A notice over the page: inside it, the message would push the content down.
    expect(screen.getByText(/No Xenon app answered on this device/).closest("[data-sonner-toast]")).not.toBeNull();
  });

  it("says the installed client didn't start when it declines the handoff", async () => {
    const receiver = installHandoffReceiver({ actions: ["setup", "pair", "recover", "restore"], answer: "declined" });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openDevices(user, receiver);

      await user.click(await screen.findByRole("button", { name: "Add a device in Xenon" }));

      expect(await screen.findByText(/Xenon didn't start this\./)).toBeInTheDocument();
      expect(screen.queryByText(/Xenon is open/)).not.toBeInTheDocument();
    } finally {
      receiver.stop();
    }
  });

  it("keeps waiting for a client that answered, and never calls it missing", async () => {
    const receiver = installHandoffReceiver({ actions: ["pair"], answer: "none" });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openDevices(user, receiver);
      const pair = await screen.findByRole("button", { name: "Add a device in Xenon" });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fireEvent.click(pair);
      await vi.waitFor(() => expect(receiver.received.map((message) => message.type)).toEqual(["hello", "open"]));
      await act(() => vi.advanceTimersByTimeAsync(29_000));
      expect(pair).toBeDisabled();
      await act(() => vi.advanceTimersByTimeAsync(2_000));

      expect(screen.getByText("Xenon didn't start this.")).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "How to install Xenon Sync" })).not.toBeInTheDocument();
    } finally {
      receiver.stop();
    }
  });

  it("never asks an installed client to open an action it does not offer", async () => {
    const receiver = installHandoffReceiver({ actions: ["setup"], answer: "opened" });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openDevices(user, receiver);

      await user.click(await screen.findByRole("button", { name: "Add a device in Xenon" }));

      expect(await screen.findByText(/can't do this right now/)).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "How to install Xenon Sync" })).not.toBeInTheDocument();
      expect(receiver.received.map((message) => message.type)).toEqual(["hello"]);
      await openPage(user, "Vault");
      expect(await screen.findByText("Set up Xenon Sync in the extension first.")).toBeInTheDocument();
    } finally {
      receiver.stop();
    }
  });

  it("says a browser without passkeys can't sign in, and asks the service for no session", async () => {
    vi.stubGlobal("PublicKeyCredential", undefined);
    renderPortal();

    await userEvent.setup().click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    expect(await screen.findByText("This browser can't use passkeys here.")).toBeInTheDocument();
    expect(callsTo("finish")).toEqual([]);
  });

  it("says a cancelled passkey prompt was cancelled, and asks the service for no session", async () => {
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: { get: () => Promise.reject(new DOMException("The operation was aborted.", "NotAllowedError")) },
    });
    renderPortal();

    await userEvent.setup().click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    expect(await screen.findByText("The passkey request was cancelled or timed out.")).toBeInTheDocument();
    expect(callsTo("finish")).toEqual([]);
  });

  it("ignores handoff replies from another origin", async () => {
    const forge = (event: MessageEvent) => {
      const message = event.data as { channel?: string; type?: string; nonce?: string };
      if (event.origin === "https://evil.example" || message?.channel !== "xenon-account-handoff") return;
      if (message.type !== "hello") return;
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://evil.example",
          source: window,
          data: { channel: "xenon-account-handoff", v: 1, type: "ready", nonce: message.nonce, actions: ["pair"] },
        }),
      );
    };
    window.addEventListener("message", forge);
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Devices");
      const pair = await screen.findByRole("button", { name: "Add a device in Xenon" });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fireEvent.click(pair);
      await act(() => vi.advanceTimersByTimeAsync(3100));

      expect(screen.getByText(/No Xenon app answered on this device/)).toBeInTheDocument();
    } finally {
      window.removeEventListener("message", forge);
    }
  });

  it("says the service is unavailable when the inventory can't be fetched", async () => {
    live.connected = false;
    renderPortal();
    await signInWithPasskey();

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't reach the account service.");
  });

  it("keeps the last confirmed inventory and says so while the service is out of reach", async () => {
    renderPortal();
    await signInWithPasskey();
    await screen.findByText("Everything is in sync");

    live.connected = false;
    await push();
    expect(await screen.findByText(/Couldn't refresh \(Couldn't reach the account service/)).toBeInTheDocument();
    expect(screen.getByText("Everything is in sync")).toBeInTheDocument();

    live.connected = true;
    live.inventory = () => inventory({ devices: 1, enrolled: ["device-1"] });
    await push();
    expect(await screen.findByText("One device is syncing")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument());
  });

  it("reports a refused device removal and keeps the device listed", async () => {
    routes["devices/revoke"] = () => ({ status: 409, body: { error: "conflict" } });
    renderPortal();
    const user = await signInWithPasskey();
    await openPage(user, "Devices");

    await user.click(await screen.findByRole("button", { name: "Remove Device 1" }));
    await confirm(user, "Remove");

    expect(await screen.findByText(/That doesn't match the account's current state/)).toBeInTheDocument();
    expect(screen.getByText("Enrolled: 2 of 10")).toBeInTheDocument();
  });

  it("removes a device and shows the count the service reports afterwards", async () => {
    let revoked = false;
    live.inventory = () => (revoked ? inventory({ devices: 1, enrolled: ["device-2"] }) : inventory());
    routes["devices/revoke"] = () => {
      revoked = true;
      return { body: {} };
    };
    renderPortal();
    const user = await signInWithPasskey();
    await openPage(user, "Devices");

    await user.click(await screen.findByRole("button", { name: "Remove Device 1" }));
    await confirm(user, "Remove");

    expect(await screen.findByText("Device 1 removed.")).toBeInTheDocument();
    expect(await screen.findByText("Enrolled: 1 of 10")).toBeInTheDocument();
    expect(callsTo("devices/revoke")[0]).toMatchObject({
      body: { accountId: ACCOUNT, deviceId: "device-1" },
      authorization: `Bearer ${TOKEN}`,
    });
  });

  it("asks for the passkey before a sensitive change from an email-code session", async () => {
    routes["devices/revoke"] = () => ({ body: {} });
    const user = userEvent.setup();
    renderPortal();
    await user.click(await screen.findByRole("button", { name: "Sign in with an email code" }));
    await user.type(screen.getByLabelText("Email address"), "alex@example.test");
    await user.click(screen.getByRole("button", { name: "Send code" }));
    await user.type(await screen.findByLabelText("Six-digit code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify" }));
    await screen.findByRole("heading", { name: "Overview" });
    routes.finish = () => ({ body: session(NEXT_TOKEN) });
    await openPage(user, "Devices");

    await user.click(await screen.findByRole("button", { name: "Remove Device 1" }));
    await confirm(user, "Remove");

    expect(await screen.findByText("Device 1 removed.")).toBeInTheDocument();
    expect(callsTo("begin")[0].body).toEqual({ purpose: "login" });
    expect(callsTo("devices/revoke")[0].authorization).toBe(`Bearer ${NEXT_TOKEN}`);
    expect(callsTo("logout")[0].authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("deletes the account after confirmation and says so on the sign-in page", async () => {
    routes["delete/begin"] = () => ({ body: { confirmation: "confirmation", expiresAt: Date.now() + 120_000 } });
    routes["delete/finish"] = () => ({ body: {} });
    renderPortal();
    const user = await signInWithPasskey();
    await openPage(user, "Account");

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    await confirm(user, "Delete");

    expect(await screen.findByText(/Your account is deleted/)).toBeInTheDocument();
    expect(callsTo("delete/finish")[0].body).toEqual({ accountId: ACCOUNT, confirmation: "confirmation" });
  });

  it("signs out on the service and returns to sign-in", async () => {
    renderPortal();
    const user = await signInWithPasskey();

    await user.click(screen.getByRole("button", { name: "Account" }));
    await user.click(await screen.findByRole("menuitem", { name: "Log out" }));

    expect(await screen.findByText("You signed out.")).toBeInTheDocument();
    await waitFor(() => expect(callsTo("logout")).toHaveLength(1));
    expect(callsTo("logout")[0]).toMatchObject({ body: { accountId: ACCOUNT }, authorization: `Bearer ${TOKEN}` });
  });

  it("stays signed in on the same page over a refresh, until sign-out", async () => {
    const first = renderPortal();
    const user = await signInWithPasskey();
    first.unmount();

    const second = renderPortal("/devices");
    expect(await screen.findByRole("heading", { name: "Devices" })).toBeInTheDocument();
    expect(callsTo("finish")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Account" }));
    await user.click(await screen.findByRole("menuitem", { name: "Log out" }));
    await screen.findByText("You signed out.");
    second.unmount();

    renderPortal("/devices");
    expect(await screen.findByRole("button", { name: "Sign in with a passkey" })).toBeInTheDocument();
  });

  it("shows the account at once: sign-in waits for it, and a refresh starts from what was last known", async () => {
    const answer = live.inventory;
    live.inventory = () => undefined;
    const first = renderPortal();
    const signIn = await screen.findByRole("button", { name: "Sign in with a passkey" });
    await userEvent.click(signIn);
    await waitFor(() => expect(FakeConvexClient.all.at(-1)?.token).toBe(TOKEN));
    await push();
    expect(signIn).toBeInTheDocument();
    expect(signIn).toBeDisabled();

    live.inventory = answer;
    live.profile = { name: "Work", image: jpeg(1) };
    await push();
    expect(screen.getByText("Everything is in sync")).toBeInTheDocument();
    first.unmount();

    live.inventory = () => undefined;
    const second = renderPortal("/");
    expect(await screen.findByText("Everything is in sync")).toBeInTheDocument();
    expect(screen.getAllByText("Work").length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole("button", { name: /^Account/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Log out" }));
    await screen.findByText("You signed out.");
    second.unmount();
    expect({ ...sessionStorage }).toEqual({});
  });

  it("ends a session that expired while the page was closed", async () => {
    routes.finish = () => ({ body: { ...session(), expiresAt: Date.now() + 60_000 } });
    const first = renderPortal();
    await signInWithPasskey();
    first.unmount();

    vi.useFakeTimers({ now: Date.now() + 61_000 });
    renderPortal("/devices");
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("Your session ended. Sign in again to continue.")).toBeInTheDocument();
  });

  it("renews a session that is due while the page is in use, and tries again after a failure", async () => {
    const replies: Reply[] = [
      { status: 503 },
      { body: { ...session("renewed-token"), renewAt: Date.now() + 30 * 60_000 } },
    ];
    routes.finish = () => ({ body: { ...session(), renewAt: Date.now() } });
    routes.renew = () => replies.shift()!;
    renderPortal();
    await signInWithPasskey();
    await waitFor(() => expect(callsTo("renew")).toHaveLength(1));

    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() =>
      expect(FakeConvexClient.all.filter((c) => c.open).map((c) => c.token)).toEqual(["renewed-token"]),
    );
    expect(screen.getByText("Everything is in sync")).toBeInTheDocument();
    expect(callsTo("renew").map((call) => call.authorization)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    // The service lets the old session run out; signing it out would end the new one too.
    expect(callsTo("logout")).toEqual([]);
  });

  it("names the account, keeps its picture apart, and follows a change from another browser", async () => {
    live.profile = { name: null, image: jpeg(1) };
    renderPortal();
    const user = await signInWithPasskey();
    await user.click(screen.getByRole("button", { name: "Account" }));
    await user.click(await screen.findByRole("menuitem", { name: "Account" }));
    await user.type(await screen.findByRole("textbox", { name: "Name" }), " Work {Enter}");

    expect(await screen.findByRole("button", { name: "Account Work" })).toBeInTheDocument();
    expect(live.profile.name).toBe("Work");
    expect(new Uint8Array(live.profile.image!)).toEqual(new Uint8Array(jpeg(1)));
    await user.click(screen.getByRole("button", { name: "Change the picture" }));
    await user.click(await screen.findByRole("button", { name: "Remove the picture" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove the picture" })).not.toBeInTheDocument());
    expect(live.profile).toEqual({ name: "Work", image: null });

    await user.keyboard("{Escape}");

    live.profile = { name: "Home", image: null };
    await push();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Home");
    await user.clear(screen.getByRole("textbox", { name: "Name" }));
    await user.click(screen.getByRole("button", { name: "Save the name" }));
    expect(await screen.findByRole("button", { name: "Account" })).toBeInTheDocument();
    expect(live.profile.name).toBeNull();
  });

  it("keeps the picture chosen last when an earlier one is drawn later", async () => {
    const drawn: Array<(image: ArrayBuffer) => void> = [];
    vi.mocked(pictureFromIcon).mockImplementation(() => new Promise((resolve) => drawn.push(resolve)));
    renderPortal();
    const user = await signInWithPasskey();
    await openPage(user, "Account");
    const picture = await screen.findByRole("button", { name: "Change the picture" });
    await user.click(picture);
    await user.click(await screen.findByRole("button", { name: "Rocket" }));
    await user.click(screen.getByRole("radio", { name: "Teal" }));
    expect(drawn).toHaveLength(2);

    drawn[1]!(jpeg(2));
    await waitFor(() => expect(picture.querySelector("img")).toBeInTheDocument());
    await act(async () => drawn[0]!(jpeg(1)));
    expect(picture.querySelector("img")).toHaveAttribute("src", pictureUrl(jpeg(2)));
  });

  it("gives the icon chosen on an earlier visit another color", async () => {
    const draw = vi.mocked(pictureFromIcon).mockResolvedValue(jpeg(2));
    live.profile.image = withIcon(jpeg(1), {
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M1 2"/></svg>',
      color: "teal",
    });
    renderPortal();
    const user = await signInWithPasskey();
    await openPage(user, "Account");
    await user.click(await screen.findByRole("button", { name: "Change the picture" }));
    expect(await screen.findByRole("radio", { name: "Teal" })).toBeChecked();
    await user.click(screen.getByRole("radio", { name: "Red" }));

    await waitFor(() => expect(live.profile.image).toEqual(jpeg(2)));
    expect(draw.mock.calls[0][0].outerHTML).toContain("M1 2");
    expect(draw.mock.calls[0][2]).toBe("red");
  });

  it("finds every Lucide icon by name", async () => {
    renderPortal();
    const user = await signInWithPasskey();
    await openPage(user, "Account");
    await user.click(await screen.findByRole("button", { name: "Change the picture" }));
    await user.type(await screen.findByRole("searchbox", { name: "Search" }), "clock alarm");

    expect(await screen.findByRole("button", { name: "Alarm clock check" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cat" })).not.toBeInTheDocument();
  });

  it("does not use or keep the session a provider's popup inherits", async () => {
    const first = renderPortal();
    await signInWithPasskey();
    first.unmount();
    const before = FakeConvexClient.all.length;
    vi.spyOn(window, "close").mockImplementation(() => undefined);

    renderPortal("/sign-in?convexAuthCode=ticket&flow=flow-1");
    await screen.findByRole("button", { name: "Sign in with a passkey" });
    expect(FakeConvexClient.all).toHaveLength(before);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(TOKEN);
  });

  it("returns to sign-in when the service stops accepting the session", async () => {
    renderPortal();
    await signInWithPasskey();
    live.inventory = () => null;
    await push();

    expect(await screen.findByText("Your session ended. Sign in again to continue.")).toBeInTheDocument();
  });

  it("keeps the session secret out of localStorage, the address bar, request URLs and the console", async () => {
    const logged = (["log", "info", "debug", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    renderPortal();
    const user = await signInWithPasskey();
    for (const page of ["Devices", "Security", "Backups", "Privacy"]) await openPage(user, page);

    expect(JSON.stringify({ ...localStorage })).not.toContain(TOKEN);
    expect(window.location.href).not.toContain(TOKEN);
    expect(calls.every((call) => call.url.startsWith(BASE) && !call.url.includes(TOKEN))).toBe(true);
    expect(calls.every((call) => !JSON.stringify(call.body).includes(TOKEN))).toBe(true);
    expect(FakeConvexClient.all.map(({ url, token }) => ({ url, token }))).toEqual([{ url: DEPLOYMENT, token: TOKEN }]);
    for (const spy of logged) expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
  });

  it("starts and completes a GitHub OAuth sign-in without keeping its ticket or state", async () => {
    const jwtToken = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJzZXNzLTEifQ.sig-value";
    const navigated: string[] = [];
    vi.spyOn(oauthBrowser, "navigate").mockImplementation((url) => navigated.push(url));
    routes["oauth/begin"] = () => ({
      body: { redirect: "https://github.com/login/oauth/authorize?s=1", state: "st-1" },
    });
    routes["oauth/finish"] = () => ({ body: session(jwtToken, "github") });

    const user = userEvent.setup();
    const first = renderPortal();
    await user.click(await screen.findByRole("button", { name: "Continue with GitHub" }));

    expect(callsTo("oauth/begin")[0].body).toEqual({
      provider: "github",
      redirectTo: `${window.location.origin}/sign-in`,
    });
    expect(navigated).toEqual(["https://github.com/login/oauth/authorize?s=1"]);
    first.unmount();

    // Returning from Convex Auth callback with a one-time ticket
    renderPortal("/sign-in?convexAuthCode=ticket-123");
    await screen.findByRole("heading", { name: "Overview" });

    expect(callsTo("oauth/finish")[0].body).toEqual({
      provider: "github",
      code: "ticket-123",
      state: "st-1",
    });
    expect(window.location.search).toBe("");
    const stored = JSON.stringify([{ ...localStorage }, { ...sessionStorage }]);
    expect(stored).not.toContain("ticket-123");
    expect(stored).not.toContain("st-1");
  });

  it.each(["?convexAuthCode=app-ticket", "?convexAuthCode=app-ticket&flow=flow-1", "?convexAuthError=access_denied"])(
    "sends an app's sign-in that ended in the browser back to the app without using it (%s)",
    async (query) => {
      const pending = JSON.stringify({ provider: "github", state: "st-1" });
      sessionStorage.setItem("xenon.oauth.pending", pending);
      const sent = vi.spyOn(BroadcastChannel.prototype, "postMessage");
      const closed = vi.spyOn(window, "close").mockImplementation(() => undefined);

      renderPortal(`/oauth/app${query}`);
      await screen.findByRole("heading", { name: "Go back to Xenon Browser" });

      expect(window.location.pathname + window.location.search).toBe("/oauth/app");
      expect(document.body.textContent).not.toContain("app-ticket");
      expect(callsTo("oauth/finish")).toEqual([]);
      expect(sent).not.toHaveBeenCalled();
      expect(closed).not.toHaveBeenCalled();
      // The portal's own sign-in in this tab is still waiting, and nothing else was stored.
      expect({ ...sessionStorage }).toEqual({ "xenon.oauth.pending": pending });
    },
  );

  it("manages a standalone social account on Security, enforces the last-method guard, and links/disconnects a provider", async () => {
    let providers: Array<"apple" | "google" | "github"> = ["apple"];
    live.inventory = () => inventory({ passkeys: [], providers });
    routes["oauth/finish"] = (body) => {
      if (body.mode === "link") {
        providers = ["apple", "github"];
        return { body: {} };
      }
      return { body: session(TOKEN, "apple") };
    };
    let pendingFlow: string | null = null;
    routes["oauth/begin"] = (body) => {
      pendingFlow = new URL(String(body.redirectTo)).searchParams.get("flow");
      return { body: { redirect: "https://github.com/login/oauth/authorize?link=1", state: "link-state" } };
    };
    routes["oauth/remove"] = () => {
      providers = ["apple"];
      return { body: {} };
    };
    const fakePopup = {
      closed: false,
      close: vi.fn(),
      location: {
        set href(_url: string) {
          const flow = pendingFlow;
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent("message", {
                origin: window.location.origin,
                data: { channel: "xenon-oauth", flow, code: "link-ticket", error: null },
              }),
            );
          });
        },
      },
    } as unknown as Window;
    vi.spyOn(oauthBrowser, "openPopup").mockReturnValue(fakePopup);

    sessionStorage.setItem("xenon.oauth.pending", JSON.stringify({ provider: "apple", state: "apple-state" }));
    renderPortal("/sign-in?convexAuthCode=apple-ticket");
    await screen.findByRole("heading", { name: "Overview" });

    const user = userEvent.setup();
    await openPage(user, "Security");

    expect(await screen.findByText("No passkeys")).toBeInTheDocument();
    expect(screen.getByText("Signed in with Apple")).toBeInTheDocument();
    expect(screen.getByText("Only sign-in method")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Disconnect Apple" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Connect GitHub" }));
    expect(await screen.findByText("GitHub connected.")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Disconnect Apple" })).toBeInTheDocument();
    expect(callsTo("oauth/finish")[1]).toMatchObject({
      body: { provider: "github", code: "link-ticket", state: "link-state", mode: "link", accountId: ACCOUNT },
      authorization: `Bearer ${TOKEN}`,
    });

    await user.click(screen.getByRole("button", { name: "Disconnect GitHub" }));
    await confirm(user, "Remove");
    expect(await screen.findByText("GitHub disconnected.")).toBeInTheDocument();
    expect(callsTo("oauth/remove")[0]).toMatchObject({
      body: { accountId: ACCOUNT, provider: "github" },
      authorization: `Bearer ${TOKEN}`,
    });
  });

  it("reports a cancelled OAuth callback without redeeming a ticket", async () => {
    sessionStorage.setItem("xenon.oauth.pending", JSON.stringify({ provider: "google", state: "g-state" }));
    renderPortal("/sign-in?convexAuthError=access_denied");

    expect(await screen.findByRole("alert")).toHaveTextContent("Sign-in was cancelled.");
    expect(window.location.search).toBe("");
    expect(callsTo("oauth/finish")).toEqual([]);
  });

  it("unlocks Vault through an installed extension, edits bookmarks and device names, and locks cleanly", async () => {
    const receiver = installHandoffReceiver({
      actions: ["setup", "pair", "recover", "restore", "vault"],
      answer: "opened",
      vault: {
        unlock: "approved",
        state: {
          folders: [{ id: "f-1", title: "Work", parent: null, position: "000000" }],
          bookmarks: [
            { id: "bm-1", title: "Xenon", url: "https://xenonbrowser.com", parent: "f-1", position: "000000" },
          ],
          tabs: [
            {
              id: "t-1",
              deviceId: "device-1",
              windowId: "w-1",
              groupId: null,
              url: "https://xenonbrowser.com/sync",
              title: "Xenon Sync",
              pinned: false,
              index: 0,
              active: true,
            },
          ],
          windows: [{ id: "w-1", deviceId: "device-1", focused: true, incognito: false }],
          tabGroups: [],
          devices: [{ id: "device-1", name: "MacBook Pro" }],
        },
      },
    });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Vault");

      // Never auto-unlocks: bookmark stays hidden until user explicitly unlocks.
      expect(screen.queryByText("Xenon")).not.toBeInTheDocument();
      await user.click(await screen.findByRole("button", { name: "Unlock with Xenon" }));

      expect(await screen.findByRole("checkbox", { name: "Select Xenon" })).toBeInTheDocument();

      // Another browser's change arrives by itself.
      receiver.change(({ bookmarks }) => (bookmarks[0].title = "Xenon Browser"));
      expect(await screen.findByRole("checkbox", { name: "Select Xenon Browser" })).toBeInTheDocument();
      receiver.change(({ bookmarks }) => (bookmarks[0].title = "Xenon"));
      expect(await screen.findByRole("checkbox", { name: "Select Xenon" })).toBeInTheDocument();

      // Add a bookmark through the extension bridge.
      await user.click(screen.getByRole("button", { name: "Add bookmark" }));
      await user.type(screen.getByLabelText("Name"), "Docs");
      await user.type(screen.getByLabelText("URL"), "https://docs.xenonbrowser.com");
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByRole("checkbox", { name: "Select Docs" })).toBeInTheDocument();

      // Devices page reflects decrypted device name and supports rename.
      await openPage(user, "Devices");
      expect(await screen.findByText("MacBook Pro")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Rename MacBook Pro" }));
      const nameInput = screen.getByLabelText("Name");
      await user.clear(nameInput);
      await user.type(nameInput, "Work Laptop");
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText("Work Laptop")).toBeInTheDocument();

      // Locking clears decrypted data and sends vault.lock to the extension.
      await openPage(user, "Vault");
      await user.click(screen.getByRole("button", { name: "Lock vault" }));
      expect(await screen.findByRole("button", { name: "Unlock with Xenon" })).toBeInTheDocument();
      expect(receiver.received.some((msg) => msg.type === "vault.lock")).toBe(true);

      // Re-unlock, then dispatch pagehide (bfcache): rendered Vault state must clear.
      await user.click(screen.getByRole("button", { name: "Unlock with Xenon" }));
      expect(await screen.findByRole("checkbox", { name: "Select Xenon" })).toBeInTheDocument();
      window.dispatchEvent(new Event("pagehide"));
      expect(await screen.findByRole("button", { name: "Unlock with Xenon" })).toBeInTheDocument();
      expect(screen.queryByText("Xenon")).not.toBeInTheDocument();
    } finally {
      receiver.stop();
    }
  });

  it("unlocks the Vault to rename a device, starting from its real name", async () => {
    const receiver = installHandoffReceiver({
      actions: ["vault"],
      answer: "opened",
      vault: {
        unlock: "approved",
        state: {
          folders: [],
          bookmarks: [],
          tabs: [],
          windows: [],
          tabGroups: [],
          devices: [{ id: "device-2", name: "Kitchen laptop" }],
        },
      },
    });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Devices");
      await user.click(await screen.findByRole("button", { name: "Rename Device 2" }));

      expect(await screen.findByLabelText("Name")).toHaveValue("Kitchen laptop");
    } finally {
      receiver.stop();
    }
  });

  it("locks the page once nobody used it, and shows nothing an edit answers after that", async () => {
    const receiver = installHandoffReceiver({
      actions: ["vault"],
      answer: "opened",
      vault: {
        idleMs: 60_000,
        state: {
          folders: [],
          bookmarks: [],
          tabs: [],
          windows: [],
          tabGroups: [],
          devices: [{ id: "device-2", name: "Kitchen laptop" }],
        },
      },
    });
    const activation = { isActive: true };
    Object.defineProperty(navigator, "userActivation", { configurable: true, value: activation });
    const reads = () => receiver.received.filter(({ type }) => type === "vault.read").length;
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Devices");
      await user.click(await screen.findByRole("button", { name: "Rename Device 2" }));
      await user.type(await screen.findByLabelText("Name"), " 2");
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        window.dispatchEvent(new Event("pagehide"));
      });
      await waitFor(() => expect(receiver.received.at(-1)?.type).toBe("vault.lock"));
      // Messages arrive in order, so the edit's answer is in once this one is.
      await act(
        () =>
          new Promise<void>((resolve) => {
            window.addEventListener("message", ({ data }) => data === "after the answer" && resolve());
            window.postMessage("after the answer", window.location.origin);
          }),
      );
      expect(screen.getByText("Device 2")).toBeInTheDocument();

      await user.keyboard("{Escape}");

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      fireEvent.click(screen.getByRole("button", { name: "Rename Device 2" }));
      await vi.waitFor(() => expect(screen.getByText("Kitchen laptop 2")).toBeInTheDocument());
      // Reading counts as using it, once in a while.
      for (let i = 0; i < 3; i++) {
        await act(() => vi.advanceTimersByTimeAsync(40_000));
        const before = reads();
        fireEvent.click(document.body);
        fireEvent.click(document.body);
        await vi.waitFor(() => expect(reads()).toBe(before + 1));
      }
      expect(screen.getByText("Kitchen laptop 2")).toBeInTheDocument();
      activation.isActive = false;
      fireEvent.click(document.body);
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(screen.queryByText("Kitchen laptop 2")).not.toBeInTheDocument();
      // Once for the edit above, and once for this.
      expect(screen.getAllByText("Vault session locked. Unlock again to continue.")).toHaveLength(2);
    } finally {
      Reflect.deleteProperty(navigator, "userActivation");
      receiver.stop();
    }
  });

  it("hides device renaming when the unlocked bridge does not advertise devices capability", async () => {
    const receiver = installHandoffReceiver({
      actions: ["vault"],
      answer: "opened",
      vault: {
        unlock: "approved",
        capabilities: ["bookmarks", "tabs", "edit"],
        state: {
          folders: [{ id: "f-1", title: "Work", parent: null, position: "000000" }],
          bookmarks: [],
          tabs: [],
          windows: [],
          tabGroups: [],
          devices: [],
        },
      },
    });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Vault");
      await user.click(await screen.findByRole("button", { name: "Unlock with Xenon" }));
      await screen.findByRole("button", { name: "Lock vault" });

      await openPage(user, "Devices");
      expect(await screen.findByText("Device 1")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Rename/ })).not.toBeInTheDocument();
    } finally {
      receiver.stop();
    }
  });

  it("preserves a configured base path in OAuth sign-in and popup callback URLs", () => {
    vi.stubEnv("BASE_URL", "/sync/");
    try {
      expect(signInRedirectTo()).toBe(`${window.location.origin}/sync/sign-in`);
      expect(popupRedirectTo("flow-1")).toBe(`${window.location.origin}/sync/sign-in?flow=flow-1`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps Vault locked when the extension declines approval", async () => {
    const receiver = installHandoffReceiver({
      actions: ["vault"],
      answer: "declined",
      vault: { unlock: "declined" },
    });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Vault");
      await user.click(await screen.findByRole("button", { name: "Unlock with Xenon" }));

      expect(await screen.findByText("Cancelled in Xenon.")).toBeInTheDocument();
      expect(receiver.received.some((msg) => msg.type === "vault.read")).toBe(false);
    } finally {
      receiver.stop();
    }
  });

  /** Runs `body` on the page called `name`, unlocked, with a client that holds `vault`. */
  async function withVault(
    name: "Vault" | "Backups",
    vault: Partial<SyntheticVaultState> & Pick<NonNullable<ReceiverOptions["vault"]>, "links" | "points">,
    body: (
      user: ReturnType<typeof userEvent.setup>,
      sent: (type: string) => Record<string, unknown>[],
    ) => Promise<void>,
  ) {
    const { links, points, ...state } = vault;
    const empty = { folders: [], bookmarks: [], tabs: [], windows: [], tabGroups: [], devices: [] };
    const receiver = installHandoffReceiver({
      actions: ["restore", "vault"],
      answer: "opened",
      vault: { state: { ...empty, ...state }, links, points },
    });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, name);
      await user.click(await screen.findByRole("button", { name: "Unlock with Xenon" }));
      await body(user, (type) => receiver.received.filter((message) => message.type === type));
    } finally {
      receiver.stop();
    }
  }
  const FOLDERS = [
    { id: "bar", title: "Bookmarks bar", parent: null, position: "0", builtIn: true },
    { id: "work", title: "Work", parent: "bar", position: "0" },
  ];
  const saved = (id: string, parent: string, position: string, url = `https://${id.toLowerCase()}.example/`) => ({
    id,
    title: id,
    url,
    parent,
    position,
  });
  const THREE = [saved("Alpha", "bar", "1"), saved("Beta", "bar", "2"), saved("Gamma", "bar", "3")];
  const row = (name: string) => screen.getByRole("checkbox", { name: `Select ${name}` }).closest("li")!;
  const rowNames = () =>
    screen.getAllByRole("checkbox", { name: /^Select [A-Z]/ }).map((box) => box.getAttribute("aria-label")!.slice(7));

  it("selects like a file manager and moves the selection together to the top of a folder", async () => {
    const bookmarks = [...THREE, saved("Old", "work", "0")];
    await withVault("Vault", { folders: FOLDERS, bookmarks }, async (user, sent) => {
      await user.click(await screen.findByText("Gamma"));
      await user.keyboard("{Shift>}{ArrowUp}{ArrowUp}{/Shift}");
      expect(screen.getByText("3 selected")).toBeInTheDocument();
      await user.keyboard("{Meta>}");
      await user.click(screen.getByText("Beta"));
      await user.keyboard("{/Meta}");
      await user.click(screen.getByRole("button", { name: "Move to…" }));
      await choose(user, "Folder", "Bookmarks bar / Work");
      await choose(user, "Place", "At the top");
      await user.click(screen.getByRole("button", { name: "Move" }));
      expect(await screen.findByText("Moved to Work.")).toBeInTheDocument();
      // In the order they have in the list, whatever order they were chosen in.
      expect(sent("vault.mutate").map(({ mutation }) => mutation)).toEqual([
        { op: "items.move", ids: ["Alpha", "Gamma"], parentId: "work", beforeId: "Old" },
      ]);
    });
  });

  it("reorders with the keyboard and puts a move back", async () => {
    await withVault("Vault", { folders: FOLDERS.slice(0, 1), bookmarks: THREE }, async (user) => {
      await user.click(await screen.findByText("Alpha"));
      await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
      await waitFor(() => expect(rowNames()).toEqual(["Beta", "Alpha", "Gamma"]));
      await user.click(await screen.findByRole("button", { name: "Undo" }));
      await waitFor(() => expect(rowNames()).toEqual(["Alpha", "Beta", "Gamma"]));
    });
  });

  it("moves a row up or down from its menu, where nothing can be dragged", async () => {
    await withVault("Vault", { folders: FOLDERS, bookmarks: THREE }, async (user, sent) => {
      const choose = async (name: string, action: string) => {
        await user.click(await screen.findByRole("button", { name: `More for ${name}` }));
        await user.click(await screen.findByRole("menuitem", { name: action }));
      };
      await choose("Beta", "Move up");
      await waitFor(() => expect(rowNames()).toEqual(["Work", "Beta", "Alpha", "Gamma"]));
      await choose("Beta", "Move down");
      await waitFor(() => expect(rowNames()).toEqual(["Work", "Alpha", "Beta", "Gamma"]));
      expect(sent("vault.mutate")).toHaveLength(2);
      await user.click(await screen.findByRole("button", { name: "More for Alpha" }));
      // Folders stay above the bookmarks.
      expect(await screen.findByRole("menuitem", { name: "Move up" })).toHaveAttribute("aria-disabled", "true");
    });
  });

  it("shows folders first and moves one past the bookmarks between them", async () => {
    const folders = [...FOLDERS, { id: "rest", title: "Rest", parent: "bar", position: "2" }];
    await withVault("Vault", { folders, bookmarks: [saved("Alpha", "bar", "1")] }, async (user) => {
      await user.click(await within(await screen.findByRole("grid")).findByText("Work"));
      expect(rowNames()).toEqual(["Work", "Rest", "Alpha"]);
      await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
      await waitFor(() => expect(rowNames()).toEqual(["Rest", "Work", "Alpha"]));
    });
  });

  it("keeps the sorting for the next folder, and the site that is filtered out of the address", async () => {
    const bookmarks = [...THREE, saved("Old", "work", "0"), saved("New", "work", "1")];
    await withVault("Vault", { folders: FOLDERS, bookmarks }, async (user) => {
      await user.click(await screen.findByRole("button", { name: "Sort" }));
      await user.click(await screen.findByRole("menuitemradio", { name: "Name Z–A" }));
      await waitFor(() => expect(rowNames()).toEqual(["Work", "Gamma", "Beta", "Alpha"]));
      await user.click(screen.getByRole("button", { name: "Filter" }));
      await choose(user, "Site", "beta.example");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(rowNames()).toEqual(["Beta"]));
      expect(window.location.href).not.toContain("beta");
      await user.click(screen.getByRole("button", { name: /^Remove .*beta\.example/ }));
      await waitFor(() => expect(rowNames()).toHaveLength(4));
      await user.click(screen.getByRole("button", { name: /^All bookmarks/ }));
      await waitFor(() => expect(rowNames()).toEqual(["Old", "New", "Gamma", "Beta", "Alpha"]));
    });
  });

  it("takes what is dragged onto a folder, but never a folder into itself", async () => {
    await withVault("Vault", { folders: FOLDERS, bookmarks: THREE }, async (user, sent) => {
      await user.click(await screen.findByText("Beta"));
      const tree = screen.getByRole("list", { name: "Bookmarks bar" });
      const work = within(tree).getByRole("button", { name: /^Work/ });
      const dataTransfer = { setData: vi.fn(), setDragImage: vi.fn() };
      const drop = (from: Element) => {
        fireEvent.dragStart(from, { dataTransfer });
        fireEvent.dragOver(work, { dataTransfer });
        fireEvent.drop(work, { dataTransfer });
        fireEvent.dragEnd(from, { dataTransfer });
      };
      drop(row("Work"));
      drop(row("Beta"));
      await waitFor(() =>
        expect(sent("vault.mutate").map(({ mutation }) => mutation)).toEqual([
          { op: "items.move", ids: ["Beta"], parentId: "work", beforeId: null },
        ]),
      );
    });
  });

  it("searches every folder and shows a result in its own", async () => {
    const bookmarks = [...THREE, saved("Old", "work", "0"), saved("New", "work", "1")];
    await withVault("Vault", { folders: FOLDERS, bookmarks }, async (user) => {
      // From another folder first, then from the same one.
      for (let i = 0; i < 2; i++) {
        await user.click(await screen.findByRole("button", { name: "Filter" }));
        await user.type(screen.getByRole("searchbox"), "old");
        await user.keyboard("{Escape}");
        await waitFor(() => expect(rowNames()).toEqual(["Old"]));
        fireEvent.contextMenu(row("Old"), { button: 2 });
        await user.click(await screen.findByRole("menuitem", { name: "Show in folder" }));
        await waitFor(() => expect(rowNames()).toEqual(["Old", "New"]));
        expect(screen.getByRole("grid", { name: "Work" })).toBeInTheDocument();
        expect(row("Old")).toHaveAttribute("aria-selected", "true");
        await user.click(screen.getByRole("button", { name: "Clear" }));
      }
      expect(window.location.search).toBe("");
    });
  });

  it("offers a row's and its page's actions on a right click, and leaves text fields to the browser", async () => {
    renderPortal();
    const user = await signInWithPasskey();
    await openPage(user, "Devices");
    const device = await screen.findByText("Device 1");
    // With Shift the browser's own menu opens. fireEvent says whether nobody prevented that.
    expect(fireEvent.contextMenu(device, { button: 2, shiftKey: true })).toBe(true);
    expect(fireEvent.contextMenu(device, { button: 2 })).toBe(false);
    const menu = await screen.findByRole("menu", { name: "Actions" });
    expect(within(menu).getByRole("menuitem", { name: "Add a device in Xenon" })).toBeInTheDocument();
    // The account menu has the only one.
    expect(within(menu).queryByRole("menuitem", { name: /^Switch to/ })).not.toBeInTheDocument();
    await user.click(within(menu).getByRole("menuitem", { name: "Remove Device 1" }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    await user.keyboard("{Escape}");

    await openPage(user, "Account");
    expect(fireEvent.contextMenu(screen.getByRole("textbox", { name: "Name" }), { button: 2 })).toBe(true);
  });

  it("asks before it deletes a few bookmarks, and leaves that to the app for a folder with bookmarks in it", async () => {
    const bookmarks = [saved("Alpha", "bar", "1"), saved("Beta", "work", "0")];
    await withVault("Vault", { folders: FOLDERS, bookmarks }, async (user, sent) => {
      await user.click(await screen.findByRole("button", { name: "More for Alpha" }));
      await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
      expect(await screen.findByText("Delete Alpha?")).toBeInTheDocument();
      expect(sent("vault.mutate")).toEqual([]);
      await user.click(screen.getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(rowNames()).toEqual(["Work"]));

      await user.click(await screen.findByRole("button", { name: "More for Work" }));
      await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
      await waitFor(() => expect(sent("vault.mutate").at(-1)?.mutation).toEqual({ op: "items.delete", ids: ["work"] }));
      expect(screen.queryByText("Delete Work?")).not.toBeInTheDocument();
    });
  });

  it("keeps the chosen copy of a page saved more than once", async () => {
    const bookmarks = [
      saved("Alpha", "bar", "1", "https://same.example/"),
      saved("Beta", "work", "0", "https://same.example/"),
      saved("Gamma", "bar", "2"),
    ];
    await withVault("Vault", { folders: FOLDERS, bookmarks }, async (user, sent) => {
      await user.click(await screen.findByRole("button", { name: /^Saved more than once/ }));
      await user.click(await screen.findByRole("radio", { name: "Bookmarks bar · Alpha" }));
      await user.click(screen.getByRole("button", { name: "Delete the other copies of Alpha" }));
      await user.click(await screen.findByRole("button", { name: "Remove" }));
      expect(await screen.findByText("Every page is saved once.")).toBeInTheDocument();
      expect(sent("vault.mutate").map(({ mutation }) => mutation)).toEqual([{ op: "items.delete", ids: ["Beta"] }]);
    });
  });

  it("lists the links that lead nowhere and ends the app's access to the sites", async () => {
    const links = { [THREE[0].url]: "gone", [THREE[1].url]: "unreachable" } as const;
    await withVault("Vault", { folders: FOLDERS, bookmarks: THREE, links }, async (user, sent) => {
      await user.click(await screen.findByRole("button", { name: "Dead links" }));
      await user.click(await screen.findByRole("button", { name: "Check all links" }));
      expect(await screen.findByRole("heading", { name: /Not found when signed out/ })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: /No answer/ })).toBeInTheDocument();
      expect(screen.getAllByRole("link", { name: /^(Alpha|Beta|Gamma)$/ }).map((a) => a.textContent)).toEqual([
        "Alpha",
        "Beta",
      ]);
      await waitFor(() => expect(sent("vault.check").at(-1)?.ids).toEqual([]));
      // The addresses stay between this page and the app.
      expect(calls.some(({ url }) => url.includes(".example/"))).toBe(false);
    });
  });

  it("shows what changed since a restore point and hands one folder of it to the app", async () => {
    const point = {
      id: "p".repeat(36),
      kind: "scheduled",
      createdAt: "2026-05-01T08:00:00Z",
      deviceId: "device-1",
      bookmarkCount: 12,
      pinned: false,
    };
    const changed = {
      counts: { added: 0, removed: 1, edited: 0, moved: 0 },
      changes: [
        {
          id: "lost",
          change: "removed",
          kind: "bookmark",
          title: "Lost page",
          url: "https://lost.example/",
          inside: 0,
          folder: { id: "work", path: ["Bookmarks bar", "Work"], restorable: true },
          movedTo: null,
          was: null,
        },
      ],
    };
    await withVault("Backups", { folders: FOLDERS, points: [{ ...point, changed }] }, async (user, sent) => {
      // The newest changes are open.
      expect(await screen.findByRole("link", { name: "Lost page" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Restore Work in Xenon" }));
      await waitFor(() => expect(sent("open")).toMatchObject([{ action: "restore", point: point.id, folder: "work" }]));
    });
  });
});
