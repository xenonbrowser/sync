// The portal's management session. It lives in memory and in this tab's
// sessionStorage, so a refresh stays signed in; closing the tab, signing out
// or `expiresAt` ends it. No token, account ID or email address is written to
// localStorage, a cookie, the URL or a log. Only the service decides what the
// account holds; what it reports over the live connection is the single source
// for every page. The tab keeps the last report beside the session, so a
// refresh starts from it instead of an empty page.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { LocalizedError } from "@/i18n/localized-error";
import {
  AccountError,
  challengeSchema,
  confirmationSchema,
  createAccountClient,
  inventorySchema,
  isStrongMethod,
  OAUTH_PROVIDERS,
  oauthBeginSchema,
  sessionSchema,
  type AccountClient,
  type AccountPath,
  type AuthMethod,
  type Inventory,
  type OAuthProvider,
  type SignInMethods,
} from "./api";
import {
  awaitPopupCode,
  deliverPopupCallback,
  oauthBrowser,
  oauthErrorKey,
  popupRedirectTo,
  randomFlowNonce,
  savePendingSignIn,
  signInRedirectTo,
  takeCallbackParams,
  takePendingSignIn,
} from "./oauth";
import { connect, openLiveAccount, type AccountProfile, type LiveAccount } from "./live";
import { serviceOrigin } from "./origin";
import { createPasskey, getPasskey } from "./passkey";
import { pictureFromUrl, pictureUrl } from "./picture";

// The service treats a strong session (passkey or social login) as fresh for
// five minutes; ask again a little early so a slow request does not straddle
// the boundary.
const FRESH_MS = 270_000;

const storedSchema = sessionSchema.required({ method: true }).omit({ scope: true }).extend({ issuedAt: z.number() });
export type Session = z.infer<typeof storedSchema>;

const SESSION_KEY = "xenon.session";
const ACCOUNT_KEY = "xenon.account";

function storeSession(session: Session | null): void {
  try {
    if (session) sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else {
      sessionStorage.removeItem(SESSION_KEY);
      sessionStorage.removeItem(ACCOUNT_KEY);
    }
  } catch {
    // Storage is unavailable: the session lasts until the next refresh.
  }
}

function storedSession(): Session | null {
  try {
    return storedSchema.parse(JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null"));
  } catch {
    return null;
  }
}

/** What the service last reported about the signed-in account. It outlives a
 * renewed session, so nothing blinks when the connection is made anew. */
export interface AccountState {
  inventory: Inventory | null;
  /** When the service was last known to agree with `inventory`. */
  at: number;
  /** Why `inventory` is missing or may be out of date. */
  error: AccountError | null;
  profile: AccountProfile;
}
const NOTHING_YET: AccountState = { inventory: null, at: 0, error: null, profile: { name: null, image: null } };

const storedAccountSchema = z.object({
  inventory: inventorySchema,
  at: z.number(),
  profile: z.object({ name: z.string().nullable(), image: z.string().transform(pictureFromUrl).nullable() }),
});

function storeAccount(inventory: Inventory, { at, profile: { name, image } }: AccountState): void {
  const kept: z.input<typeof storedAccountSchema> = {
    inventory,
    at,
    profile: { name, image: image && pictureUrl(image) },
  };
  try {
    sessionStorage.setItem(ACCOUNT_KEY, JSON.stringify(kept));
  } catch {
    // Storage is unavailable: a refresh waits for the service.
  }
}

function storedAccount(accountId: string): AccountState {
  try {
    const kept = storedAccountSchema.parse(JSON.parse(sessionStorage.getItem(ACCOUNT_KEY) ?? "null"));
    if (kept.inventory.accountId === accountId) return { ...kept, error: null };
  } catch {
    // Nothing kept, or by another version of the portal.
  }
  return NOTHING_YET;
}

/** Why the last session ended, for the sign-in page. */
export type Ended = "signedOut" | "expired" | "deleted";

interface HostedSessionState {
  client: AccountClient;
  session: Session | null;
  /** Whether there is an account to show, or a reason why not. */
  known: boolean;
  ended: Ended | null;
  /** True while redeeming a returning OAuth callback ticket. */
  oauthBusy: boolean;
  /** Error from an OAuth redirect return, cleared on the next action. */
  oauthError: unknown;
  /** Creates an account with a new passkey and signs in. */
  register: () => Promise<void>;
  /** Set after a passkey sign-up until an address is attached or the step is skipped. */
  emailPending: boolean;
  skipEmail: () => void;
  signInWithPasskey: () => Promise<void>;
  /** Starts a top-level redirect for Apple, Google or GitHub sign-in or sign-up. */
  signInWithProvider: (provider: OAuthProvider) => Promise<void>;
  /** Sends a sign-in code. Resolves the same way for known and unknown addresses. */
  requestEmailCode: (email: string) => Promise<string>;
  signInWithEmailCode: (challenge: string, code: string) => Promise<void>;
  /** Runs `path` with a strong session from the last five minutes, re-authenticating if needed. */
  sensitive: <T = unknown>(path: AccountPath, body?: Record<string, unknown>) => Promise<T>;
  /** Adds another passkey to this account. */
  addPasskey: () => Promise<void>;
  /** Connects Apple, Google or GitHub to the signed-in account in a popup. */
  linkProvider: (provider: OAuthProvider) => Promise<void>;
  /** Disconnects a linked social provider (refused if it is the sole strong method). */
  unlinkProvider: (provider: OAuthProvider) => Promise<void>;
  /** Lets the installed client holding the secret behind `verifier` open its own session. */
  authorizeClient: (verifier: string) => Promise<void>;
  /** Attaching or changing an email: send a code to the address, then prove it. */
  requestAttachCode: (email: string) => Promise<string>;
  attachEmail: (challenge: string, code: string) => Promise<void>;
  /** A two-step erasure: reset keeps the account, delete removes it. */
  erase: (kind: "reset" | "delete") => Promise<void>;
  signOut: () => Promise<void>;
  account: AccountState;
  /** Changes the account's name or picture in every browser; null removes it. */
  setProfile: (change: Partial<AccountProfile>) => Promise<void>;
}

const HostedSessionContext = createContext<HostedSessionState | null>(null);

export function HostedSessionProvider({ children }: { children: ReactNode }) {
  const [client] = useState(createAccountClient);
  const [initialOAuth] = useState(() => {
    const callback = takeCallbackParams();
    if (!callback) return { error: null as unknown, redeem: null, popup: null };
    if (callback.flow) return { error: null as unknown, redeem: null, popup: callback };
    const pending = takePendingSignIn();
    if (callback.error) {
      return { error: new LocalizedError(oauthErrorKey(callback.error)) as unknown, redeem: null, popup: null };
    }
    if (!callback.code || !pending) {
      return { error: new AccountError("denied", 401) as unknown, redeem: null, popup: null };
    }
    return {
      error: null as unknown,
      redeem: { provider: pending.provider, code: callback.code, state: pending.state },
      popup: null,
    };
  });
  // A provider's popup starts with a copy of this tab's storage: it only
  // delivers its ticket, and a returning redirect opens its own session.
  const [session, setSession] = useState(() => (initialOAuth.popup || initialOAuth.redeem ? null : storedSession()));
  const [ended, setEnded] = useState<Ended | null>(null);
  const [emailPending, setEmailPending] = useState(false);
  const [oauthBusy, setOauthBusy] = useState(() => initialOAuth.redeem !== null);
  const [oauthError, setOauthError] = useState<unknown>(() => initialOAuth.error);
  const [account, setLive] = useState(() => (session ? storedAccount(session.accountId) : NOTHING_YET));
  const current = useRef(session);
  const shown = useRef<Inventory | null>(null);
  const connection = useRef<LiveAccount | null>(null);
  useEffect(() => {
    shown.current = account.inventory;
  }, [account.inventory]);
  useEffect(() => {
    if (account.inventory) storeAccount(account.inventory, account);
  }, [account]);
  const callbackHandled = useRef(false);

  const replace = useCallback((next: Session | null, why: Ended | null = null) => {
    current.current = next;
    storeSession(next);
    setSession(next);
    // The sign-in page keeps its messages, and so its size, until it gives way.
    if (!next) {
      setEnded(why);
      setOauthError(null);
      setEmailPending(false);
      setLive(NOTHING_YET);
    }
  }, []);

  const open = useCallback(
    (reply: unknown, fallbackMethod: AuthMethod) => {
      const parsed = sessionSchema.parse(reply);
      const previous = current.current;
      const next: Session = {
        accountId: parsed.accountId,
        token: parsed.token,
        expiresAt: parsed.expiresAt,
        renewAt: parsed.renewAt,
        method: parsed.method ?? fallbackMethod,
        issuedAt: Date.now(),
      };
      replace(next);
      // A replacement session for the same account retires the old handle.
      if (previous && previous.token !== next.token)
        void client.post("logout", { accountId: previous.accountId }, previous.token).catch(() => undefined);
      return next;
    },
    [client, replace],
  );

  // A sign-in is done once its account can be shown: the sign-in page stays,
  // busy, until the service answered or can't be reached.
  const known = !!account.inventory || !!account.error;
  const arrived = useRef<() => void>(undefined);
  useEffect(() => {
    if (known || !session) arrived.current?.();
  }, [known, session]);
  const signIn = useCallback(
    (reply: unknown, method: AuthMethod) => {
      open(reply, method);
      return new Promise<void>((resolve) => (arrived.current = resolve));
    },
    [open],
  );

  // Complete an in-flight OAuth redirect or popup delivery once on mount.
  useEffect(() => {
    if (callbackHandled.current) return;
    callbackHandled.current = true;
    if (initialOAuth.popup) {
      storeSession(null);
      deliverPopupCallback(initialOAuth.popup.flow!, initialOAuth.popup.code, initialOAuth.popup.error);
      return;
    }
    const redeem = initialOAuth.redeem;
    if (!redeem) return;
    void client
      .post("oauth/finish", { provider: redeem.provider, code: redeem.code, state: redeem.state })
      .then((reply) => signIn(reply, redeem.provider))
      .catch((err: unknown) => {
        setOauthError(err);
      })
      .finally(() => {
        setOauthBusy(false);
      });
  }, [client, initialOAuth, signIn]);

  // A session ends on the server at expiresAt; end it here at the same moment.
  useEffect(() => {
    if (!session) return;
    const timer = setTimeout(() => replace(null, "expired"), Math.max(0, session.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [session, replace]);

  const renew = useCallback(async () => {
    const now = current.current;
    if (!now?.renewAt || Date.now() < now.renewAt) return;
    const reply = sessionSchema.parse(await client.post("renew", { accountId: now.accountId }, now.token));
    if (current.current !== now) return;
    const { token, expiresAt, renewAt } = reply;
    replace({ ...now, token, expiresAt, renewAt });
  }, [client, replace]);

  // Someone using the portal stays signed in: past `renewAt` a visible page
  // replaces its session. It keeps `issuedAt`, because renewing proves nothing
  // new. A failed attempt is repeated at the next check.
  useEffect(() => {
    if (!session?.renewAt) return;
    const check = () => {
      if (document.visibilityState === "visible") void renew().catch(() => undefined);
    };
    check();
    const timer = setInterval(check, 30_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [session, renew]);

  // One connection per session token: a replaced session's last answers belong to nobody.
  // The next session's is made while the sign-in page shows.
  const spare = useRef<ReturnType<typeof connect>>(undefined);
  const { accountId, token } = session ?? {};
  useEffect(() => {
    const deployment = serviceOrigin(import.meta.env.VITE_XENON_DEPLOYMENT_URL);
    if (!accountId || !token) {
      if (deployment && !initialOAuth.popup) spare.current ??= connect(deployment);
      return;
    }
    const connected = spare.current ?? connect(deployment);
    spare.current = undefined;
    const live = openLiveAccount(
      connected,
      { accountId, token },
      {
        inventory: (inventory) => setLive((last) => ({ ...last, inventory, at: Date.now() })),
        profile: (profile) => setLive((last) => ({ ...last, profile })),
        denied: () => replace(null, "expired"),
        trouble: (error) => setLive((last) => ({ ...last, error, at: last.error ? last.at : Date.now() })),
      },
    );
    connection.current = live;
    return () => live.close();
  }, [accountId, token, initialOAuth, replace]);

  const setProfile = useCallback(async (change: Partial<AccountProfile>) => {
    if (!connection.current) throw new AccountError("denied", 401);
    await connection.current.setProfile(change);
  }, []);

  const passkeySession = useCallback(async () => {
    const options = await client.post<Record<string, unknown>>("begin", { purpose: "login" });
    return client.post("finish", await getPasskey(options));
  }, [client]);

  const runOAuthPopup = useCallback(
    async (provider: OAuthProvider, reauth: boolean, existingPopup?: Window | null) => {
      const popup = existingPopup ?? oauthBrowser.openPopup();
      if (!popup) throw new LocalizedError("hosted.errors.popupBlocked");
      const flow = randomFlowNonce();
      let started: { redirect: string; state: string };
      try {
        started = oauthBeginSchema.parse(
          await client.post("oauth/begin", {
            provider,
            redirectTo: popupRedirectTo(flow),
            ...(reauth && { reauth: true }),
          }),
        );
      } catch (err) {
        try {
          popup.close();
        } catch {
          // ignore
        }
        throw err;
      }
      const codePromise = awaitPopupCode(popup, flow);
      popup.location.href = started.redirect;
      const code = await codePromise;
      return { code, state: started.state };
    },
    [client],
  );

  const register = useCallback(async () => {
    const options = await client.post<Record<string, unknown>>("begin", { purpose: "register" });
    const done = signIn(await client.post("finish", await createPasskey(options)), "passkey");
    setEmailPending(true);
    await done;
  }, [client, signIn]);

  const skipEmail = useCallback(() => setEmailPending(false), []);

  const signInWithPasskey = useCallback(async () => {
    await signIn(await passkeySession(), "passkey");
  }, [passkeySession, signIn]);

  const signInWithProvider = useCallback(
    async (provider: OAuthProvider) => {
      const started = oauthBeginSchema.parse(
        await client.post("oauth/begin", { provider, redirectTo: signInRedirectTo() }),
      );
      savePendingSignIn(provider, started.state);
      oauthBrowser.navigate(started.redirect);
    },
    [client],
  );

  const requestEmailCode = useCallback(
    async (email: string) => {
      return challengeSchema.parse(await client.post("email/begin", { email })).challenge;
    },
    [client],
  );

  const signInWithEmailCode = useCallback(
    async (challenge: string, code: string) => {
      await signIn(await client.post("email/finish", { challenge, code }), "email");
    },
    [client, signIn],
  );

  const fresh = useCallback(async () => {
    const now = current.current;
    if (!now) throw new AccountError("denied", 401);
    if (isStrongMethod(now.method) && Date.now() - now.issuedAt < FRESH_MS) return now;

    // Standalone social accounts (no passkeys yet) re-authenticate through
    // their linked provider in a popup so the in-memory session stays intact.
    const known = shown.current;
    if (known && known.passkeys.length === 0 && known.providers.length > 0) {
      const provider = known.providers[0];
      const { code, state } = await runOAuthPopup(provider, true);
      const reply = await client.post(
        "oauth/finish",
        { provider, code, state, mode: "reauth", accountId: now.accountId },
        now.token,
      );
      return open(reply, provider);
    }

    const reply = sessionSchema.parse(await passkeySession());
    if (reply.accountId !== now.accountId) {
      // A passkey of another account answered: keep the current session.
      void client.post("logout", { accountId: reply.accountId }, reply.token).catch(() => undefined);
      throw new LocalizedError("hosted.errors.otherAccount");
    }
    return open(reply, "passkey");
  }, [client, open, passkeySession, runOAuthPopup]);

  const sensitive = useCallback(
    async <T,>(path: AccountPath, body: Record<string, unknown> = {}) => {
      const proof = await fresh();
      return client.post<T>(path, { accountId: proof.accountId, ...body }, proof.token);
    },
    [client, fresh],
  );

  const addPasskey = useCallback(async () => {
    const proof = await fresh();
    const options = await client.post<Record<string, unknown>>(
      "passkeys/begin",
      { accountId: proof.accountId },
      proof.token,
    );
    await client.post("finish", await createPasskey(options));
  }, [client, fresh]);

  const linkProvider = useCallback(
    async (provider: OAuthProvider) => {
      const now = current.current;
      const alreadyFresh = !!now && isStrongMethod(now.method) && Date.now() - now.issuedAt < FRESH_MS;
      // Open the popup synchronously within the click gesture when the session
      // is already fresh so Safari and Chrome popup blockers allow it.
      const popup = alreadyFresh ? oauthBrowser.openPopup() : null;
      if (alreadyFresh && !popup) throw new LocalizedError("hosted.errors.popupBlocked");
      try {
        const proof = await fresh();
        const { code, state } = await runOAuthPopup(provider, false, popup);
        await client.post(
          "oauth/finish",
          { provider, code, state, mode: "link", accountId: proof.accountId },
          proof.token,
        );
      } catch (err) {
        try {
          popup?.close();
        } catch {
          // ignore
        }
        throw err;
      }
    },
    [client, fresh, runOAuthPopup],
  );

  const unlinkProvider = useCallback(
    async (provider: OAuthProvider) => {
      await sensitive("oauth/remove", { provider });
    },
    [sensitive],
  );

  const authorizeClient = useCallback(
    async (verifier: string) => {
      const now = current.current;
      if (!now) throw new AccountError("denied", 401);
      await client.post("handoff/begin", { accountId: now.accountId, verifier }, now.token);
    },
    [client],
  );

  const requestAttachCode = useCallback(
    async (email: string) => challengeSchema.parse(await sensitive("email/begin", { email })).challenge,
    [sensitive],
  );

  const attachEmail = useCallback(
    async (challenge: string, code: string) => {
      await sensitive("email/finish", { challenge, code });
      setEmailPending(false);
    },
    [sensitive],
  );

  const erase = useCallback(
    async (kind: "reset" | "delete") => {
      const { confirmation } = confirmationSchema.parse(await sensitive(`${kind}/begin`));
      await sensitive(`${kind}/finish`, { confirmation });
      if (kind === "delete") replace(null, "deleted");
    },
    [replace, sensitive],
  );

  const signOut = useCallback(async () => {
    const now = current.current;
    replace(null, "signedOut");
    if (now) await client.post("logout", { accountId: now.accountId }, now.token).catch(() => undefined);
  }, [client, replace]);

  const value = useMemo(
    () => ({
      client,
      session,
      known,
      ended,
      oauthBusy,
      oauthError,
      register,
      emailPending,
      skipEmail,
      signInWithPasskey,
      signInWithProvider,
      requestEmailCode,
      signInWithEmailCode,
      sensitive,
      addPasskey,
      linkProvider,
      unlinkProvider,
      authorizeClient,
      requestAttachCode,
      attachEmail,
      erase,
      signOut,
      account,
      setProfile,
    }),
    [
      client,
      session,
      known,
      ended,
      oauthBusy,
      oauthError,
      register,
      emailPending,
      skipEmail,
      signInWithPasskey,
      signInWithProvider,
      requestEmailCode,
      signInWithEmailCode,
      sensitive,
      addPasskey,
      linkProvider,
      unlinkProvider,
      authorizeClient,
      requestAttachCode,
      attachEmail,
      erase,
      signOut,
      account,
      setProfile,
    ],
  );

  return <HostedSessionContext.Provider value={value}>{children}</HostedSessionContext.Provider>;
}

export function useHostedSession(): HostedSessionState {
  const ctx = useContext(HostedSessionContext);
  if (!ctx) throw new Error("useHostedSession must be used within a HostedSessionProvider");
  return ctx;
}

const EVERY_METHOD: SignInMethods = { email: true, providers: [...OAUTH_PROVIDERS] };

/** Optional sign-in methods to offer. Every method until the service answers, so
 * the sign-in page does not grow under the pointer, and also if it can't say:
 * the service still refuses one it has not configured, and hiding one could
 * lock out its only user. */
export function useSignInMethods(): SignInMethods {
  const { client } = useHostedSession();
  const query = useQuery({ queryKey: ["sign-in-methods"], queryFn: client.methods, retry: false });
  return query.data ?? EVERY_METHOD;
}
