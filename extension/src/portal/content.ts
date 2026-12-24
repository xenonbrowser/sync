// Content script injected strictly on https://account.xenonbrowser.com/*.
// Relays allowlisted `xenon-account-handoff` v1 messages between the portal
// page and the extension background worker. Self-contained with zero imports so
// MV3 content scripts execute as a standalone classic script.

(() => {
  const CHANNEL = "xenon-account-handoff";
  const VERSION = 1;
  const ALLOWED_ORIGIN = "https://account.xenonbrowser.com";
  const ALLOWED_TYPES = new Set([
    "hello",
    "open",
    "authorized",
    "vault.unlock",
    "vault.read",
    "vault.mutate",
    "vault.check",
    "vault.icons",
    "vault.points",
    "vault.compare",
    "vault.lock",
  ]);

  if (window.location.origin !== ALLOWED_ORIGIN) return;

  let activeSessionId: string | null = null;

  window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window || event.origin !== ALLOWED_ORIGIN) return;
    const msg = event.data as Record<string, unknown> | null;
    if (
      !msg ||
      msg.channel !== CHANNEL ||
      msg.v !== VERSION ||
      typeof msg.nonce !== "string" ||
      typeof msg.type !== "string" ||
      !ALLOWED_TYPES.has(msg.type)
    ) {
      return;
    }

    const nonce = msg.nonce;
    // A page script cannot fake user activation, so only what follows a click or
    // a key on the portal opens a window of the extension or keeps the Vault
    // unlocked. The background decides: only it knows whether to answer at all.
    const unprompted = !navigator.userActivation?.isActive;
    const payload = {
      type: msg.type,
      ...(unprompted && { unprompted }),
      ...((msg.type === "open" || msg.type === "authorized") && { nonce }),
      ...(typeof msg.action === "string" && { action: msg.action }),
      ...(typeof msg.sessionId === "string" && { sessionId: msg.sessionId }),
      ...(msg.mutation !== undefined && { mutation: msg.mutation }),
      ...(Array.isArray(msg.ids) && { ids: msg.ids }),
      ...(typeof msg.point === "string" && { point: msg.point }),
      ...(typeof msg.folder === "string" && { folder: msg.folder }),
      ...(typeof msg.until === "string" && { until: msg.until }),
    };

    chrome.runtime.sendMessage({ type: "PORTAL_BRIDGE", payload }, (reply: Record<string, unknown> | undefined) => {
      if (chrome.runtime.lastError || !reply || typeof reply !== "object") return;
      if (reply.type === "vault.unlocked" && typeof reply.sessionId === "string") {
        activeSessionId = reply.sessionId;
      } else if (reply.type === "vault.locked" || (reply.type === "vault.error" && reply.code === "locked")) {
        activeSessionId = null;
      }
      window.postMessage({ channel: CHANNEL, v: VERSION, nonce, ...reply }, ALLOWED_ORIGIN);
    });
  });

  // Only the extension itself can send here. It has something new for an unlocked Vault.
  chrome.runtime.onMessage.addListener((message: { type?: unknown; payload?: Record<string, unknown> }) => {
    const { type, payload } = message ?? {};
    if (type !== "PORTAL_BRIDGE" || !activeSessionId || payload?.sessionId !== activeSessionId) return;
    window.postMessage({ channel: CHANNEL, v: VERSION, nonce: crypto.randomUUID(), ...payload }, ALLOWED_ORIGIN);
  });

  window.addEventListener("pagehide", () => {
    if (!activeSessionId) return;
    const sessionId = activeSessionId;
    activeSessionId = null;
    try {
      chrome.runtime.sendMessage({ type: "PORTAL_BRIDGE", payload: { type: "vault.lock", sessionId } });
    } catch {
      // Ignore teardown errors.
    }
  });
})();
