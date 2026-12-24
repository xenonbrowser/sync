import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";
import { installHandoffReceiver } from "../../design-check/handoff-receiver";
import type { Inventory } from "./api";
import HostedApp from "./App";
import { oauthBrowser, popupRedirectTo, signInRedirectTo } from "./oauth";

// The portal runs against a fake account service at the HTTP boundary: every
// request goes through the real client, so URLs, headers and bodies are what a
// browser would send. WebAuthn is the browser's, stubbed at navigator.

const ORIGIN = "https://accounts.example.test";
const BASE = `${ORIGIN}/api/xenon/v1/accounts/`;
const ACCOUNT = "a".repeat(43);
const TOKEN = "t".repeat(43);
const NEXT_TOKEN = "n".repeat(43);

type Reply = { status?: number; body?: unknown } | Error;
type Handler = (body: Record<string, unknown>) => Reply;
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
const inventory = (over: Partial<Inventory> = {}): Inventory => ({
  accountId: ACCOUNT,
  devices: 2,
  enrolled: ["device-1", "device-2"],
  vault: "ready",
  kit: "confirmed",
  deviceLimit: 10,
  remainingBytes: 100_000_000,
  restorePoints: 3,
  remainingPointBytes: 50_000_000,
  email: false,
  passkeys: [{ id: "passkey-1", createdAt: Date.UTC(2026, 0, 1) }],
  providers: [],
  ...over,
});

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
    inventory: () => ({ body: inventory() }),
    logout: () => ({ body: {} }),
  };
  vi.stubEnv("VITE_XENON_ACCOUNTS_URL", ORIGIN);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      const path = url.startsWith(BASE) ? url.slice(BASE.length) : url;
      calls.push({ url, path, body, authorization: new Headers(init.headers).get("Authorization") });
      const reply = routes[path]?.(body) ?? { status: 404 };
      if (reply instanceof Error) throw reply;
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

async function confirm(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: label }));
}

describe("Xenon Account portal", () => {
  it("creates an account without email and sends the keys work to an installed app", async () => {
    routes.inventory = () => ({ body: inventory({ devices: 0, enrolled: [], vault: "empty", kit: "none" }) });
    const user = userEvent.setup();
    renderPortal();

    await user.click(await screen.findByRole("button", { name: "Create an account" }));
    await user.click(await screen.findByRole("button", { name: "Create an account without email" }));

    await screen.findByRole("heading", { name: "Overview" });
    expect(await screen.findByText("Not set up")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set up in Xenon" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Add your email" })).not.toBeInTheDocument();
    expect(callsTo("begin")[0].body).toEqual({ purpose: "register" });
    expect(callsTo("finish")[0].body).toEqual({ id: "credential" });
  });

  it("creates an account with email and attaches the address with the new passkey session", async () => {
    let attached = false;
    routes.inventory = () => ({ body: inventory({ email: attached }) });
    routes["email/finish"] = () => {
      attached = true;
      return { body: {} };
    };
    const user = userEvent.setup();
    renderPortal();

    await user.click(await screen.findByRole("button", { name: "Create an account" }));
    await user.click(await screen.findByRole("button", { name: "Create an account with email" }));
    await screen.findByRole("heading", { name: "Add your email" });
    await user.type(screen.getByLabelText("Email address"), "alex@example.test");
    await user.click(screen.getByRole("button", { name: "Send code" }));
    await user.type(await screen.findByLabelText("Six-digit code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => expect(screen.queryByRole("heading", { name: "Add your email" })).not.toBeInTheDocument());
    expect(await screen.findByText("Attached")).toBeInTheDocument();
    expect(callsTo("email/begin")[0]).toMatchObject({
      body: { accountId: ACCOUNT, email: "alex@example.test" },
      authorization: `Bearer ${TOKEN}`,
    });
    expect(callsTo("email/finish")[0].body).toEqual({ accountId: ACCOUNT, challenge: "challenge", code: "123456" });
  });

  it("signs a returning user in with an email code without claiming that a registered device synced", async () => {
    const user = userEvent.setup();
    renderPortal();

    await user.click(await screen.findByRole("button", { name: "Sign in with an email code" }));
    await user.type(screen.getByLabelText("Email address"), "alex@example.test");
    await user.click(screen.getByRole("button", { name: "Send code" }));
    // Copied from the email together with the space around it.
    const field = await screen.findByLabelText("Six-digit code");
    await user.click(field);
    await user.paste(" 123456 ");
    // A full code refuses another digit instead of pushing its last one out.
    await user.type(field, "9", { initialSelectionStart: 1, initialSelectionEnd: 1 });
    await user.click(screen.getByRole("button", { name: "Verify" }));

    await screen.findByRole("heading", { name: "Overview" });
    expect(await screen.findByText("2 of 10")).toBeInTheDocument();
    expect(screen.getByText("Unknown here")).toBeInTheDocument();
    expect(callsTo("email/finish")[0].body).toEqual({ challenge: "challenge", code: "123456" });
  });

  it("offers only the sign-in methods the service has configured", async () => {
    routes.methods = () => ({ body: { email: false, providers: ["google"] } });
    routes.inventory = () => ({ body: inventory({ providers: ["github"] }) });
    const user = userEvent.setup();
    renderPortal();

    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Continue with (Apple|GitHub)/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in with an email code" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create an account" }));
    expect(screen.getByRole("button", { name: "Create an account without email" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create an account with email" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await signInWithPasskey(user);
    await openPage(user, "Security");
    expect(await screen.findByRole("button", { name: "Connect Google" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect Apple" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add an email address" })).not.toBeInTheDocument();
    // A linked provider the service no longer offers can still be removed.
    expect(screen.getByRole("button", { name: "Disconnect GitHub" })).toBeInTheDocument();
  });

  it("offers every method when the service can't say which are configured", async () => {
    routes.methods = () => ({ status: 503 });
    renderPortal();

    for (const name of ["Continue with Apple", "Continue with Google", "Continue with GitHub"])
      expect(await screen.findByRole("button", { name })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in with an email code" })).toBeInTheDocument();
  });

  it("warns that only the recovery kit is left when no device holds the keys", async () => {
    routes.inventory = () => ({ body: inventory({ devices: 0, enrolled: [] }) });
    renderPortal();
    await signInWithPasskey();

    expect(await screen.findByText(/No device holds your keys/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Recover in Xenon" })).toBeInTheDocument();
  });

  it("hands pairing to an installed client without sending it account data", async () => {
    const receiver = installHandoffReceiver({ actions: ["setup", "pair", "recover", "restore"], answer: "opened" });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Devices");

      await user.click(await screen.findByRole("button", { name: "Add a device in Xenon" }));

      expect(await screen.findByText(/Xenon is open\. Finish there\./)).toBeInTheDocument();
      expect(receiver.received.map((message) => message.type)).toEqual(["hello", "open"]);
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
      await openPage(user, "Devices");
      await user.click(await screen.findByRole("button", { name: "Add a device in Xenon" }));

      expect(await screen.findByText(/Xenon is open\. Finish there\./)).toBeInTheDocument();
      expect(callsTo("handoff/begin")).toEqual([
        expect.objectContaining({ body: { accountId: ACCOUNT, verifier }, authorization: `Bearer ${TOKEN}` }),
      ]);
      await waitFor(() => expect(receiver.received).toHaveLength(3));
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
      await openPage(user, "Devices");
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
    await act(() => vi.advanceTimersByTimeAsync(800));

    expect(screen.getByText(/No Xenon app answered on this device/)).toBeInTheDocument();
  });

  it("says the installed client didn't start when it declines the handoff", async () => {
    const receiver = installHandoffReceiver({ actions: ["setup", "pair", "recover", "restore"], answer: "declined" });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Devices");

      await user.click(await screen.findByRole("button", { name: "Add a device in Xenon" }));

      expect(await screen.findByText(/Xenon didn't start this\./)).toBeInTheDocument();
      expect(screen.queryByText(/Xenon is open/)).not.toBeInTheDocument();
    } finally {
      receiver.stop();
    }
  });

  it("never asks an installed client to open an action it does not offer", async () => {
    const receiver = installHandoffReceiver({ actions: ["setup"], answer: "opened" });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Devices");

      await user.click(await screen.findByRole("button", { name: "Add a device in Xenon" }));

      expect(await screen.findByText(/No Xenon app answered on this device/)).toBeInTheDocument();
      expect(receiver.received.map((message) => message.type)).toEqual(["hello"]);
    } finally {
      receiver.stop();
    }
  });

  it("says a browser without passkeys can't sign in, and asks the service for no session", async () => {
    vi.stubGlobal("PublicKeyCredential", undefined);
    renderPortal();

    await userEvent.setup().click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("This browser can't use passkeys here.");
    expect(callsTo("finish")).toEqual([]);
  });

  it("says a cancelled passkey prompt was cancelled, and asks the service for no session", async () => {
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: { get: () => Promise.reject(new DOMException("The operation was aborted.", "NotAllowedError")) },
    });
    renderPortal();

    await userEvent.setup().click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The passkey request was cancelled or timed out.");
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
      await act(() => vi.advanceTimersByTimeAsync(800));

      expect(screen.getByText(/No Xenon app answered on this device/)).toBeInTheDocument();
    } finally {
      window.removeEventListener("message", forge);
    }
  });

  it("says the service is unavailable when the inventory can't be fetched", async () => {
    routes.inventory = () => new TypeError("Failed to fetch");
    renderPortal();
    await signInWithPasskey();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The account service didn't answer: Couldn't reach the account service.",
    );
    expect(screen.queryByText("Unknown here")).not.toBeInTheDocument();
  });

  it("keeps the last confirmed inventory and marks it stale when a refresh fails", async () => {
    renderPortal();
    const user = await signInWithPasskey();
    await screen.findByText("2 of 10");

    routes.inventory = () => ({ status: 503, body: { error: "unavailable" } });
    await user.click(screen.getByRole("button", { name: "Refresh" }));

    expect(await screen.findByText(/Couldn't refresh \(The account service isn't available/)).toBeInTheDocument();
    expect(screen.getByText("2 of 10")).toBeInTheDocument();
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
    routes.inventory = () => ({ body: revoked ? inventory({ devices: 1, enrolled: ["device-2"] }) : inventory() });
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
    await openPage(user, "Privacy");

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

  it("returns to sign-in when the service stops accepting the session", async () => {
    routes.inventory = () => ({ status: 401, body: { error: "denied" } });
    const user = userEvent.setup();
    renderPortal();
    await user.click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    expect(await screen.findByText("Your session ended. Sign in again to continue.")).toBeInTheDocument();
  });

  it("keeps the session secret out of storage, the address bar, request URLs and the console", async () => {
    const logged = (["log", "info", "debug", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    renderPortal();
    const user = await signInWithPasskey();
    for (const page of ["Devices", "Security", "Backups", "Privacy"]) await openPage(user, page);

    const stored = [localStorage, sessionStorage].flatMap((store) =>
      Array.from({ length: store.length }, (_, i) => store.getItem(store.key(i)!)),
    );
    expect(stored.join("\n")).not.toContain(TOKEN);
    expect(window.location.href).not.toContain(TOKEN);
    expect(calls.every((call) => call.url.startsWith(BASE) && !call.url.includes(TOKEN))).toBe(true);
    expect(calls.every((call) => !JSON.stringify(call.body).includes(TOKEN))).toBe(true);
    expect(callsTo("inventory").length).toBeGreaterThan(0);
    for (const spy of logged) expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
  });

  it("starts and completes a GitHub OAuth sign-in without leaking tickets or JWT tokens", async () => {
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
    const stored = [localStorage, sessionStorage].flatMap((store) =>
      Array.from({ length: store.length }, (_, i) => store.getItem(store.key(i)!)),
    );
    expect(stored.join("\n")).not.toContain(jwtToken);
    expect(stored.join("\n")).not.toContain("ticket-123");
    expect(stored.join("\n")).not.toContain("st-1");
  });

  it("manages a standalone social account on Security, enforces the last-method guard, and links/disconnects a provider", async () => {
    let providers: Array<"apple" | "google" | "github"> = ["apple"];
    routes.inventory = () => ({ body: inventory({ passkeys: [], providers }) });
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

      expect(await screen.findByRole("link", { name: "Xenon" })).toHaveAttribute("href", "https://xenonbrowser.com/");

      // Add a bookmark through the extension bridge.
      await user.click(screen.getByRole("button", { name: "Add bookmark" }));
      await user.type(screen.getByLabelText("Name"), "Docs");
      await user.type(screen.getByLabelText("URL"), "https://docs.xenonbrowser.com");
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByRole("link", { name: "Docs" })).toBeInTheDocument();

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
      await user.click(screen.getByRole("button", { name: "Lock" }));
      expect(await screen.findByRole("button", { name: "Unlock with Xenon" })).toBeInTheDocument();
      expect(receiver.received.some((msg) => msg.type === "vault.lock")).toBe(true);

      // Re-unlock, then dispatch pagehide (bfcache): rendered Vault state must clear.
      await user.click(screen.getByRole("button", { name: "Unlock with Xenon" }));
      expect(await screen.findByRole("link", { name: "Xenon" })).toBeInTheDocument();
      window.dispatchEvent(new Event("pagehide"));
      expect(await screen.findByRole("button", { name: "Unlock with Xenon" })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Xenon" })).not.toBeInTheDocument();
    } finally {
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
      await screen.findByRole("button", { name: "Lock" });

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

      expect(await screen.findByRole("alert")).toHaveTextContent("Vault unlock was cancelled.");
      expect(receiver.received.some((msg) => msg.type === "vault.read")).toBe(false);
    } finally {
      receiver.stop();
    }
  });
});
