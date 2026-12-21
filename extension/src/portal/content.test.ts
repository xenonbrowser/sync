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
  vi.stubGlobal("chrome", { runtime: { sendMessage } });
  vi.resetModules();
  // content.ts is a classic script with no exports, so TypeScript cannot type its import.
  const contentScript = "./content";
  await import(contentScript);
  const post = (data: Record<string, unknown>) =>
    listeners.get("message")?.({ source: page, origin: ORIGIN, data: { channel: CHANNEL, v: 1, ...data } });
  return { page, sendMessage, post };
}

describe("portal content script", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("answers vault.unlock without a click as declined and never contacts the background", async () => {
    const { page, sendMessage, post } = await loadContentScript(false);

    post({ nonce: "n-1", type: "vault.unlock" });

    expect(sendMessage).not.toHaveBeenCalled();
    expect(page.postMessage).toHaveBeenCalledWith(
      { channel: CHANNEL, v: 1, nonce: "n-1", type: "vault.denied", reason: "declined" },
      ORIGIN,
    );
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
});
