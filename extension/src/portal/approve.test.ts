import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeElement {
  textContent: string;
  dataset: Record<string, string>;
  disabled: boolean;
  listeners: Map<string, () => void>;
  addEventListener: (type: string, listener: () => void) => void;
}

function fakeElement(): FakeElement {
  const listeners = new Map<string, () => void>();
  return { textContent: "", dataset: {}, disabled: false, listeners, addEventListener: (t, l) => listeners.set(t, l) };
}

async function loadApprovePage(kind: string) {
  const elements = new Map(["title", "description", "origin", "approve", "deny"].map((id) => [id, fakeElement()]));
  const windowListeners = new Map<string, (event: unknown) => void>();
  const sendMessage = vi.fn();
  vi.stubGlobal("document", { getElementById: (id: string) => elements.get(id) ?? null });
  vi.stubGlobal("window", {
    location: { search: `?req=r-1&kind=${kind}&folder=Projects&items=3` },
    addEventListener: (type: string, listener: (event: unknown) => void) => windowListeners.set(type, listener),
    close: vi.fn(),
  });
  const request = vi.fn(async () => true);
  vi.stubGlobal("chrome", { runtime: { sendMessage }, permissions: { request } });
  vi.resetModules();
  vi.doMock("../i18n", () => ({ initI18n: async () => {}, t: (key: string) => key, formatNumber: String }));
  await import("./approve");
  windowListeners.get("load")?.({});
  return {
    title: elements.get("title") as FakeElement,
    approve: elements.get("approve") as FakeElement,
    deny: elements.get("deny") as FakeElement,
    keydown: (key: string) => windowListeners.get("keydown")?.({ key }),
    sendMessage,
    request,
  };
}

const declined = { type: "PORTAL_APPROVE", requestId: "r-1", approved: false };

describe("portal approval window", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ["vault.unlock", "approve_unlockTitle"],
    ["folder.delete", "approve_deleteTitle"],
    ["items.delete", "approve_deleteItemsTitle"],
    ["links.check", "approve_linksTitle"],
  ])("says what %s approves and keeps Approve disabled for 500 ms after load", async (kind, title) => {
    const { approve, title: shown } = await loadApprovePage(kind);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown.textContent).toBe(title);

    expect(approve.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(499);
    expect(approve.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(approve.disabled).toBe(false);
  });

  it.each([true, false])("approves a link check only with the browser's own permission (%s)", async (granted) => {
    const { approve, request, sendMessage } = await loadApprovePage("links.check");
    request.mockResolvedValue(granted);

    approve.listeners.get("click")?.();
    // Asked in the click itself, or the browser refuses.
    expect(request).toHaveBeenCalledWith({ origins: ["*://*/*"] });
    await vi.advanceTimersByTimeAsync(0);

    expect(sendMessage).toHaveBeenCalledWith({ ...declined, approved: granted }, expect.any(Function));
  });

  it("answers Cancel at once", async () => {
    const { deny, sendMessage } = await loadApprovePage("vault.unlock");

    deny.listeners.get("click")?.();

    expect(sendMessage).toHaveBeenCalledWith(declined, expect.any(Function));
  });

  it("answers Escape at once", async () => {
    const { keydown, sendMessage } = await loadApprovePage("folder.delete");

    keydown("Escape");

    expect(sendMessage).toHaveBeenCalledWith(declined, expect.any(Function));
  });
});
