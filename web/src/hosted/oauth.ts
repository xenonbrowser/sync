// Browser helpers for @convex-dev/auth OAuth redirects and popups.
// This module stores only the ephemeral PKCE state of an in-flight top-level
// sign-in, in sessionStorage, and removes it as soon as the callback returns.
import { routerBasename } from "@/design";
import { LocalizedError } from "@/i18n/localized-error";
import { OAUTH_PROVIDERS, type OAuthProvider } from "./api";

export const OAUTH_CODE_PARAM = "convexAuthCode";
export const OAUTH_ERROR_PARAM = "convexAuthError";
const OAUTH_FLOW_PARAM = "flow";
/** Where a provider returns a sign-in that Xenon Browser started (docs/protocol.md, "Sign-in in Xenon Browser"). The
 * system hands this address to the app, so the portal sees it only when that failed. */
export const APP_CALLBACK_PATH = "/oauth/app";
const PENDING_KEY = "xenon.oauth.pending";
const CHANNEL_NAME = "xenon-oauth";
const POPUP_TIMEOUT_MS = 5 * 60_000;

export interface OAuthCallbackParams {
  code: string | null;
  error: string | null;
  flow: string | null;
}

interface PendingSignIn {
  provider: OAuthProvider;
  state: string;
}

interface PopupMessage {
  channel: typeof CHANNEL_NAME;
  flow: string;
  code: string | null;
  error: string | null;
}

export const oauthBrowser = {
  navigate(url: string) {
    window.location.assign(url);
  },
  openPopup(url = "") {
    return window.open(url, "xenon-oauth", "popup,width=520,height=680");
  },
};

export function oauthErrorKey(error: string | null): string {
  return error === "access_denied" ? "hosted.errors.oauthCancelled" : "hosted.errors.oauthFailed";
}

export function randomFlowNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Reads `@convex-dev/auth` callback query params and strips them from the URL
 * immediately so a one-time ticket never lingers in browser history. Only
 * `/sign-in` is the portal's own callback: a ticket on any other page is not
 * the portal's to use. */
export function takeCallbackParams(): OAuthCallbackParams | null {
  const url = new URL(window.location.href);
  const code = url.searchParams.get(OAUTH_CODE_PARAM);
  const error = url.searchParams.get(OAUTH_ERROR_PARAM);
  const flow = url.searchParams.get(OAUTH_FLOW_PARAM);
  if (code === null && error === null) return null;
  url.searchParams.delete(OAUTH_CODE_PARAM);
  url.searchParams.delete(OAUTH_ERROR_PARAM);
  url.searchParams.delete(OAUTH_FLOW_PARAM);
  const clean = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(null, "", clean);
  return url.pathname === signInCallbackUrl().pathname ? { code, error, flow } : null;
}

export function savePendingSignIn(provider: OAuthProvider, state: string): void {
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ provider, state }));
  } catch {
    // Ignore storage unavailability; callback will reject as denied.
  }
}

export function takePendingSignIn(): PendingSignIn | null {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(PENDING_KEY);
    sessionStorage.removeItem(PENDING_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { provider?: unknown; state?: unknown };
    if (
      typeof parsed.provider === "string" &&
      (OAUTH_PROVIDERS as readonly string[]).includes(parsed.provider) &&
      typeof parsed.state === "string" &&
      parsed.state.length > 0
    ) {
      return { provider: parsed.provider as OAuthProvider, state: parsed.state };
    }
  } catch {
    // Malformed entry already removed.
  }
  return null;
}

/** Delivers an OAuth callback result from a popup back to the signed-in tab.
 * Uses BroadcastChannel as primary because cross-origin IdPs (Google, Apple)
 * may set Cross-Origin-Opener-Policy and sever window.opener. */
export function deliverPopupCallback(flow: string, code: string | null, error: string | null): void {
  const message: PopupMessage = { channel: CHANNEL_NAME, flow, code, error };
  if (typeof BroadcastChannel !== "undefined") {
    try {
      const channel = new BroadcastChannel(CHANNEL_NAME);
      channel.postMessage(message);
      channel.close();
    } catch {
      // Fall through to postMessage.
    }
  }
  try {
    if (window.opener && window.opener !== window) {
      (window.opener as Window).postMessage(message, window.location.origin);
    }
  } catch {
    // Cross-origin opener or already closed.
  }
  try {
    window.close();
  } catch {
    // Browser blocked close; user can close the tab.
  }
}

function signInCallbackUrl(): URL {
  const base = routerBasename() ?? "";
  return new URL(`${base}/sign-in`, window.location.origin);
}

export function popupRedirectTo(flow: string): string {
  const url = signInCallbackUrl();
  url.searchParams.set(OAUTH_FLOW_PARAM, flow);
  return url.toString();
}

export function signInRedirectTo(): string {
  return signInCallbackUrl().toString();
}

/** Waits for the popup opened for `flow` to return its one-time ticket code. */
export function awaitPopupCode(popup: Window, flow: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let channel: BroadcastChannel | null = null;
    let closedSince: number | null = null;

    const cleanup = () => {
      window.removeEventListener("message", onWindowMessage);
      clearInterval(poll);
      clearTimeout(timeout);
      try {
        channel?.close();
      } catch {
        // ignore
      }
    };

    const finish = (err: Error | null, code?: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(code!);
    };

    const handle = (data: unknown) => {
      if (!data || typeof data !== "object") return;
      const msg = data as Partial<PopupMessage>;
      if (msg.channel !== CHANNEL_NAME || msg.flow !== flow) return;
      if (typeof msg.code === "string" && msg.code.length > 0) finish(null, msg.code);
      else finish(new LocalizedError(oauthErrorKey(typeof msg.error === "string" ? msg.error : null)));
    };

    const onWindowMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      handle(event.data);
    };

    window.addEventListener("message", onWindowMessage);
    if (typeof BroadcastChannel !== "undefined") {
      try {
        channel = new BroadcastChannel(CHANNEL_NAME);
        channel.onmessage = (event) => handle(event.data);
      } catch {
        channel = null;
      }
    }

    const poll = setInterval(() => {
      try {
        if (popup.closed) {
          closedSince ??= Date.now();
          // Brief grace window so a message posted right before window.close() wins.
          if (Date.now() - closedSince >= 500) {
            finish(new LocalizedError("hosted.errors.oauthCancelled"));
          }
        }
      } catch {
        // Cross-origin access error ignored.
      }
    }, 250);

    const timeout = setTimeout(() => {
      finish(new LocalizedError("hosted.errors.oauthCancelled"));
    }, POPUP_TIMEOUT_MS);
  });
}
