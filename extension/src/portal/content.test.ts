import { afterEach, describe, expect, it, vi } from "vitest";

const ORIGIN = "https://account.xenonbrowser.com";
const CHANNEL = "xenon-account-handoff";

async function loadContentScript(isActive: boolean) {
  const listeners = new Map<string, (event: unknown) => void>();
  const page = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    postMessage: vi.fn(),
  };
  const sendMessage = vi.fn((_message: unknown, reply?: (value: unknown) => void) =>
    reply?.({ type: "vault.unlocked", sessionId: "s-1" }),
  );
  vi.stubGlobal("window", page);
  vi.stubGlobal("navigator", { userActivation: { isActive } });
  let push: (message: unknown) => void = () => {};
  const onMessage = { addListener: (listener: typeof push) => (push = listener) };
  vi.stubGlobal("chrome", { runtime: { sendMessage, onMessage } });
  vi.resetModules();
  // content.ts is a classic script with no exports, so TypeScript cannot type its import.
  const contentScript = "./content";
  await import(contentScript);
  const post = (data: Record<string, unknown>) =>
    listeners.get("message")?.({ source: page, origin: ORIGIN, data: { channel: CHANNEL, v: 1, ...data } });
  return { page, sendMessage, post, push: (payload: object) => push({ type: "PORTAL_BRIDGE", payload }) };
}

describe("portal content script", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("marks what was sent without a click, and says nothing itself", async () => {
    const { page, sendMessage, post } = await loadContentScript(false);
    sendMessage.mockImplementation(() => {});

    post({ nonce: "n-1", type: "vault.unlock" });
    post({ nonce: "n-3", type: "open", action: "setup" });
    post({ nonce: "n-6", type: "vault.icons", ids: ["bm-1"] });

    expect(sendMessage.mock.calls.map(([message]) => message)).toEqual([
      { type: "PORTAL_BRIDGE", payload: { type: "vault.unlock", unprompted: true } },
      { type: "PORTAL_BRIDGE", payload: { type: "open", unprompted: true, action: "setup", nonce: "n-3" } },
      { type: "PORTAL_BRIDGE", payload: { type: "vault.icons", unprompted: true, ids: ["bm-1"] } },
    ]);
    // Only the background knows whether the user wants this page to know.
    expect(page.postMessage).not.toHaveBeenCalled();
  });

  it("relays vault.unlock that follows a click", async () => {
    const { page, sendMessage, post } = await loadContentScript(true);

    post({ nonce: "n-2", type: "vault.unlock" });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0]).toEqual({ type: "PORTAL_BRIDGE", payload: { type: "vault.unlock" } });
    expect(page.postMessage).toHaveBeenCalledWith(
      { channel: CHANNEL, v: 1, nonce: "n-2", type: "vault.unlocked", sessionId: "s-1" },
      ORIGIN,
    );
  });

  it("hands the page what the extension sends by itself, only for the session this page opened", async () => {
    const { page, post, push } = await loadContentScript(true);
    const changed = { type: "vault.changed", sessionId: "s-1", snapshot: {} };

    push(changed);
    expect(page.postMessage).not.toHaveBeenCalled();
    post({ nonce: "n-1", type: "vault.unlock" });
    page.postMessage.mockClear();
    push({ ...changed, sessionId: "s-2" });
    push(changed);

    expect(page.postMessage).toHaveBeenCalledTimes(1);
    expect(page.postMessage).toHaveBeenCalledWith(
      { channel: CHANNEL, v: 1, nonce: expect.any(String), ...changed },
      ORIGIN,
    );
  });

  it("passes the nonce of an open that follows a click on", async () => {
    const clicked = await loadContentScript(true);
    clicked.post({ nonce: "n-4", type: "open", action: "setup" });
    expect(clicked.sendMessage.mock.calls[0][0]).toEqual({
      type: "PORTAL_BRIDGE",
      payload: { type: "open", action: "setup", nonce: "n-4" },
    });
  });

  it("relays authorized with its nonce, which needs no click of its own", async () => {
    const { sendMessage, post } = await loadContentScript(false);

    post({ nonce: "n-5", type: "authorized", action: "setup" });

    expect(sendMessage.mock.calls[0][0]).toEqual({
      type: "PORTAL_BRIDGE",
      payload: { type: "authorized", unprompted: true, action: "setup", nonce: "n-5" },
    });
  });
});
