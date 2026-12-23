// The portal's management session. It lives in memory only: no token,
// account ID or email address is written to storage, the URL or a log, and a
// reload or closed tab signs out. Only the service decides what the account
// holds; the inventory query is the single source for every page.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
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
import { createPasskey, getPasskey } from "./passkey";

// The service treats a strong session (passkey or social login) as fresh for
// five minutes; ask again a little early so a slow request does not straddle
// the boundary.
const FRESH_MS = 270_000;

export interface Session {
  accountId: string;
  token: string;
  expiresAt: number;
  method: AuthMethod;
  issuedAt: number;
}

/** Why the last session ended, for the sign-in page. */
export type Ended = "signedOut" | "expired" | "deleted";

interface HostedSessionState {
  client: AccountClient;
  session: Session | null;
  ended: Ended | null;
  /** True while redeeming a returning OAuth callback ticket. */
  oauthBusy: boolean;
  /** Error from an OAuth redirect return, cleared on the next action. */
  oauthError: unknown;
  clearOAuthError: () => void;
  /** Creates an account with a new passkey and signs in. With `withEmail`,
   * the portal asks for the address next. */
  register: (withEmail: boolean) => Promise<void>;
  /** Set after an email sign-up until an address is attached or the step is skipped. */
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
}

const HostedSessionContext = createContext<HostedSessionState | null>(null);

export const inventoryKey = (accountId: string | undefined) => ["hosted", "inventory", accountId] as const;

export function HostedSessionProvider({ children }: { children: ReactNode }) {
  const [client] = useState(createAccountClient);
  const queryClient = useQueryClient();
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
  const [session, setSession] = useState<Session | null>(null);
  const [ended, setEnded] = useState<Ended | null>(null);
  const [emailPending, setEmailPending] = useState(false);
  const [oauthBusy, setOauthBusy] = useState(() => initialOAuth.redeem !== null);
  const [oauthError, setOauthError] = useState<unknown>(() => initialOAuth.error);
  const current = useRef<Session | null>(null);
  const callbackHandled = useRef(false);

  const clearOAuthError = useCallback(() => setOauthError(null), []);

  const replace = useCallback(
    (next: Session | null, why: Ended | null = null) => {
      current.current = next;
      setSession(next);
      setEnded(why);
      if (!next) {
        setEmailPending(false);
        queryClient.removeQueries({ queryKey: ["hosted"] });
      }
    },
    [queryClient],
  );

  const open = useCallback(
    (reply: unknown, fallbackMethod: AuthMethod) => {
      const parsed = sessionSchema.parse(reply);
      const previous = current.current;
      const next: Session = {
        accountId: parsed.accountId,
        token: parsed.token,
        expiresAt: parsed.expiresAt,
        method: parsed.method ?? fallbackMethod,
        issuedAt: Date.now(),
      };
      setOauthError(null);
      replace(next);
      // A replacement session for the same account retires the old handle.
      if (previous && previous.token !== next.token)
        void client.post("logout", { accountId: previous.accountId }, previous.token).catch(() => undefined);
      return next;
    },
    [client, replace],
  );

  // Complete an in-flight OAuth redirect or popup delivery once on mount.
  useEffect(() => {
    if (callbackHandled.current) return;
    callbackHandled.current = true;
    if (initialOAuth.popup) {
      deliverPopupCallback(initialOAuth.popup.flow!, initialOAuth.popup.code, initialOAuth.popup.error);
      return;
    }
    const redeem = initialOAuth.redeem;
    if (!redeem) return;
    void client
      .post("oauth/finish", { provider: redeem.provider, code: redeem.code, state: redeem.state })
      .then((reply) => {
        open(reply, redeem.provider);
      })
      .catch((err: unknown) => {
        setOauthError(err);
      })
      .finally(() => {
        setOauthBusy(false);
      });
  }, [client, initialOAuth, open]);

  // A session ends on the server at expiresAt; end it here at the same moment.
  useEffect(() => {
    if (!session) return;
    const timer = setTimeout(() => replace(null, "expired"), Math.max(0, session.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [session, replace]);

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

  const register = useCallback(
    async (withEmail: boolean) => {
      setOauthError(null);
      const options = await client.post<Record<string, unknown>>("begin", { purpose: "register" });
      open(await client.post("finish", await createPasskey(options)), "passkey");
      setEmailPending(withEmail);
    },
    [client, open],
  );

  const skipEmail = useCallback(() => setEmailPending(false), []);

  const signInWithPasskey = useCallback(async () => {
    setOauthError(null);
    open(await passkeySession(), "passkey");
  }, [open, passkeySession]);

  const signInWithProvider = useCallback(
    async (provider: OAuthProvider) => {
      setOauthError(null);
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
      setOauthError(null);
      return challengeSchema.parse(await client.post("email/begin", { email })).challenge;
    },
    [client],
  );

  const signInWithEmailCode = useCallback(
    async (challenge: string, code: string) => {
      setOauthError(null);
      open(await client.post("email/finish", { challenge, code }), "email");
    },
    [client, open],
  );

  const fresh = useCallback(async () => {
    const now = current.current;
    if (!now) throw new AccountError("denied", 401);
    if (isStrongMethod(now.method) && Date.now() - now.issuedAt < FRESH_MS) return now;

    // Standalone social accounts (no passkeys yet) re-authenticate through
    // their linked provider in a popup so the in-memory session stays intact.
    const cached = queryClient.getQueryData<Inventory>(inventoryKey(now.accountId));
    if (cached && cached.passkeys.length === 0 && cached.providers.length > 0) {
      const provider = cached.providers[0];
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
  }, [client, open, passkeySession, queryClient, runOAuthPopup]);

  const refresh = useCallback(
    (accountId: string) => queryClient.invalidateQueries({ queryKey: inventoryKey(accountId) }),
    [queryClient],
  );

  const sensitive = useCallback(
    async <T,>(path: AccountPath, body: Record<string, unknown> = {}) => {
      const proof = await fresh();
      try {
        return await client.post<T>(path, { accountId: proof.accountId, ...body }, proof.token);
      } finally {
        void refresh(proof.accountId);
      }
    },
    [client, fresh, refresh],
  );

  const addPasskey = useCallback(async () => {
    const proof = await fresh();
    const options = await client.post<Record<string, unknown>>(
      "passkeys/begin",
      { accountId: proof.accountId },
      proof.token,
    );
    await client.post("finish", await createPasskey(options));
    void refresh(proof.accountId);
  }, [client, fresh, refresh]);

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
        void refresh(proof.accountId);
      } catch (err) {
        try {
          popup?.close();
        } catch {
          // ignore
        }
        throw err;
      }
    },
    [client, fresh, refresh, runOAuthPopup],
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
      ended,
      oauthBusy,
      oauthError,
      clearOAuthError,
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
    }),
    [
      client,
      session,
      ended,
      oauthBusy,
      oauthError,
      clearOAuthError,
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
    ],
  );

  return (
    <HostedSessionContext.Provider value={value}>
      <InventoryWatcher client={client} session={session} onDenied={() => replace(null, "expired")} />
      {children}
    </HostedSessionContext.Provider>
  );
}

export function useHostedSession(): HostedSessionState {
  const ctx = useContext(HostedSessionContext);
  if (!ctx) throw new Error("useHostedSession must be used within a HostedSessionProvider");
  return ctx;
}

const PASSKEY_ONLY: SignInMethods = { email: false, providers: [] };
const EVERY_METHOD: SignInMethods = { email: true, providers: [...OAUTH_PROVIDERS] };

/** Optional sign-in methods to offer. Until the service answers, only passkeys,
 * which always work. If it can't say, every method: the service still refuses
 * one it has not configured, and hiding one could lock out its only user. */
export function useSignInMethods(): SignInMethods {
  const { client } = useHostedSession();
  // Outside the "hosted" key, which every sign-out clears.
  const query = useQuery({ queryKey: ["sign-in-methods"], queryFn: client.methods, retry: false });
  return query.data ?? (query.isError ? EVERY_METHOD : PASSKEY_ONLY);
}

/** The signed-in account's inventory, refreshed every 30 seconds while visible. */
export function useInventory() {
  const { client, session } = useHostedSession();
  return useInventoryQuery(client, session);
}

function InventoryWatcher({
  client,
  session,
  onDenied,
}: {
  client: AccountClient;
  session: Session | null;
  onDenied: () => void;
}) {
  const query = useInventoryQuery(client, session);
  const denied = query.error instanceof AccountError && query.error.code === "denied";
  useEffect(() => {
    if (denied) onDenied();
  }, [denied, onDenied]);
  return null;
}

function useInventoryQuery(client: AccountClient, session: Session | null) {
  return useQuery({
    queryKey: inventoryKey(session?.accountId),
    enabled: !!session,
    queryFn: async () =>
      inventorySchema.parse(await client.post("inventory", { accountId: session!.accountId }, session!.token)),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    // The 30-second poll is the retry; a failed refresh shows as stale at once.
    retry: false,
  });
}
