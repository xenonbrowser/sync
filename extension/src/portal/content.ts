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
    // A page script cannot fake user activation, so a window of the extension
    // only opens right after the person clicked something on the portal.
    if ((msg.type === "vault.unlock" || msg.type === "open") && !navigator.userActivation?.isActive) {
      const refusal =
        msg.type === "open" ? { type: "declined", action: msg.action } : { type: "vault.denied", reason: "declined" };
      window.postMessage({ channel: CHANNEL, v: VERSION, nonce, ...refusal }, ALLOWED_ORIGIN);
      return;
    }
    const payload = {
      type: msg.type,
      ...((msg.type === "open" || msg.type === "authorized") && { nonce }),
      ...(typeof msg.action === "string" && { action: msg.action }),
      ...(typeof msg.sessionId === "string" && { sessionId: msg.sessionId }),
      ...(msg.mutation !== undefined && { mutation: msg.mutation }),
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
