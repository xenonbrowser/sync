// Requests and their failures, shared by both services: a custom Xenon server
// (client.ts) and the hosted one (../hosted/service.ts).

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    // From a 429's `Retry-After` header; undefined when missing or invalid so
    // the caller picks its own fallback instead of this layer guessing.
    public retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

// The server always sends whole seconds, but the value came over the
// network, so it is validated rather than trusted.
function parseRetryAfterSeconds(res: Response): number | undefined {
  const header = res.headers.get("Retry-After");
  if (header === null) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

export async function buildApiError(res: Response, fallbackMessage: string): Promise<ApiError> {
  const body = await res.json().catch(() => ({}));
  return new ApiError(body.message ?? fallbackMessage, res.status, body.error, parseRetryAfterSeconds(res));
}

/** The access token was rejected and refreshing failed too; the device needs
 * re-authentication (docs/protocol.md §15.6). */
export class ReauthRequiredError extends Error {}

/** Without a timeout a hung socket would pin the sync engine's in-flight
 * flag forever, so every later trigger would stall behind it. */
export const SYNC_FETCH_TIMEOUT_MS = 30_000;

function combinedSignal(ms: number, outer?: AbortSignal | null): { signal: AbortSignal; cleanup: () => void } {
  const timeout = (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout;
  if (typeof timeout === "function") {
    const t = timeout.call(AbortSignal, ms);
    if (!outer) return { signal: t, cleanup: () => {} };
    const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
    if (typeof anyFn === "function") return { signal: anyFn.call(AbortSignal, [outer, t]), cleanup: () => {} };
  }
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort((outer as AbortSignal).reason);
  if (outer) {
    if (outer.aborted) controller.abort(outer.reason);
    else outer.addEventListener("abort", onOuterAbort, { once: true });
  }
  // Manual fallback for runtimes without AbortSignal.timeout. The timer must
  // always be cleared, or a finished request would keep the service worker
  // awake for the full timeout.
  const timer = setTimeout(() => controller.abort(new DOMException("Timeout", "TimeoutError")), ms);
  const cleanup = () => {
    clearTimeout(timer);
    if (outer) outer.removeEventListener("abort", onOuterAbort);
  };
  controller.signal.addEventListener("abort", cleanup, { once: true });
  return { signal: controller.signal, cleanup };
}

/** `fetch` that gives up after `ms`. */
export function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  ms: number = SYNC_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const { signal, cleanup } = combinedSignal(ms, init.signal ?? null);
  return fetch(input, { ...init, signal })
    .catch((err: unknown) => {
      // fetch() rejects with a TypeError when the request never got an answer.
      throw err instanceof TypeError ? new NetworkError(err.message) : err;
    })
    .finally(cleanup);
}

/** The request never reached the server (offline, DNS, refused). Still a
 * TypeError, so existing `instanceof TypeError` checks keep working. */
export class NetworkError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}
