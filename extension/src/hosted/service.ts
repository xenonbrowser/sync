// The hosted Xenon Account service (docs/protocol.md §18): where it is, and
// one request to it. Nothing here runs before the user chose it.
import { ApiError, buildApiError, fetchWithTimeout } from "../api/http";
import { assertCompatible } from "../api/negotiate";
import { assertSecureServerUrl } from "../popup/serverUrl";
import type { DeviceRecord } from "../storage/db";
import { isSyncableUrl } from "../util/url-scheme";

function originOf(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    assertSecureServerUrl(raw);
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

const accounts = originOf(import.meta.env.VITE_XENON_ACCOUNTS_URL);
const deployment = originOf(import.meta.env.VITE_XENON_DEPLOYMENT_URL);

/** The two origins of the hosted service this package was built for.
 * Undefined in a package built without one: hosted accounts aren't offered. */
export const hostedService = accounts && deployment ? { accounts, deployment } : undefined;

export const PORTAL_ORIGIN = "https://account.xenonbrowser.com";

/** Whether a page may be part of an account's open tabs, or be sent to another
 * of its devices. An address that signs someone in is a secret even under the
 * account's own keys, and only web pages open elsewhere at all. */
export function isShareableUrl(text: string): boolean {
  if (!isSyncableUrl(text)) return false;
  const { origin, username, password } = new URL(text);
  return !username && !password && origin !== PORTAL_ORIGIN && origin !== hostedService?.accounts;
}

function service(): NonNullable<typeof hostedService> {
  if (!hostedService) throw new ApiError("this build has no hosted service", 0, "unsupported");
  return hostedService;
}

const post = (url: string, body: unknown, token?: string) =>
  fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
    // A redirect would hand the secrets in the body to another origin.
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
  });

let compatible: Promise<void> | undefined;

/** Asks the service what it is, and fails closed unless it still is the one
 * this client understands. Every other request waits for the last answer, so
 * nothing secret goes out before one that fits. */
export function assertHostedCompatible(): Promise<void> {
  const check = ask("query", "version:version", {}).then((offer) => assertCompatible("hosted", offer));
  compatible = check;
  check.catch(() => {
    if (compatible === check) compatible = undefined;
  });
  return check;
}

/** An account path, such as `vault/initialize`. */
export async function callAccount<T>(path: string, body: unknown, token?: string): Promise<T> {
  await (compatible ?? assertHostedCompatible());
  const res = await post(`${service().accounts}/api/xenon/v1/accounts/${path}`, body, token);
  if (!res.ok) throw await buildApiError(res, `${path} failed (${res.status})`);
  return res.json();
}

/** A public function, such as `vault:state`. Arguments hold secrets, so a
 * failure names only the function. */
export async function callFunction<T>(kind: FunctionKind, path: string, args: object): Promise<T> {
  await (compatible ?? assertHostedCompatible());
  return ask(kind, path, args);
}

export type FunctionKind = "query" | "mutation" | "action";

async function ask<T>(kind: FunctionKind, path: string, args: object): Promise<T> {
  const res = await post(`${service().deployment}/api/${kind}`, { path, args, format: "json" });
  const reply = (await res.json().catch(() => undefined)) as { status?: unknown; value?: unknown } | undefined;
  if (!res.ok || reply?.status !== "success") {
    throw new ApiError(`${path} failed (${res.status})`, res.ok ? 502 : res.status, "hosted_error");
  }
  return reply.value as T;
}

export const isHosted = (device: Pick<DeviceRecord, "profile"> | undefined): boolean => device?.profile === "hosted";

const OPT_IN_KEY = "hostedOptIn";

/** Whether the user asked this browser to join a Xenon Account and hasn't
 * finished or cancelled. Forgotten when the browser closes. */
export async function hostedOptIn(): Promise<boolean> {
  return hostedService !== undefined && (await chrome.storage.session.get(OPT_IN_KEY))[OPT_IN_KEY] === true;
}

export async function setHostedOptIn(on: boolean): Promise<void> {
  if (on) await chrome.storage.session.set({ [OPT_IN_KEY]: true });
  else await chrome.storage.session.remove(OPT_IN_KEY);
}
