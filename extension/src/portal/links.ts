// The portal's link check, run by the extension so that no address leaves this
// browser for Xenon: each site is asked directly, without cookies or a
// referrer. The permission to reach every site is held only while a check runs.
import { isSyncableUrl } from "../util/url-scheme";

const LINK_TIMEOUT_MS = 8_000;
const LINK_PERMISSION: chrome.permissions.Permissions = { origins: ["*://*/*"] };

/** `gone`: the site says the page doesn't exist. `unreachable`: no answer.
 * `skipped`: never asked, because the address isn't one for the public web. */
export type LinkState = "ok" | "gone" | "unreachable" | "skipped";

/** Has to be called inside a click in one of the extension's own pages. */
export const requestLinkAccess = (): Promise<boolean> => chrome.permissions.request(LINK_PERMISSION);
export const dropLinkAccess = async (): Promise<unknown> =>
  chrome.permissions?.remove(LINK_PERMISSION).catch(() => undefined);

/** A request to a router or another device at home could change something
 * there, and `user:password@` must never be sent. */
function isPublicLink(text: string): boolean {
  if (!isSyncableUrl(text)) return false;
  const { hostname, username, password } = new URL(text);
  if (username || password || hostname.startsWith("[") || !hostname.includes(".")) return false;
  if (/\.(local|localhost|internal|lan|home|arpa|test|onion)\.?$/.test(hostname)) return false;
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(hostname);
  if (!ip) return true;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b < 128) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168)
  );
}

async function ask(url: string, method: "HEAD" | "GET"): Promise<number | undefined> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), LINK_TIMEOUT_MS);
  try {
    const { status } = await fetch(url, {
      method,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal: stop.signal,
    });
    return status;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    // The status is all this needs: the page itself is not downloaded.
    stop.abort();
  }
}

export async function checkLink(url: string): Promise<LinkState> {
  if (!isPublicLink(url)) return "skipped";
  // Some sites answer HEAD wrongly or not at all, so only a GET counts against a link.
  const head = await ask(url, "HEAD");
  if (head !== undefined && head < 400) return "ok";
  const status = await ask(url, "GET");
  if (status === undefined) return head === undefined ? "unreachable" : "ok";
  return status === 404 || status === 410 ? "gone" : "ok";
}
