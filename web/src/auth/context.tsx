import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import * as api from "../api/client";
import { getSessionGeneration, isCurrentSession, resetSessionQueries } from "../lib/query";
import { lockVault } from "../vault/keyring";

interface AuthState {
  user: api.UserPublic | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  /** Resolves to the new account's recovery code, to show once. */
  register: (email: string, password: string) => Promise<string>;
  /** One poll of a login-with-device request; signs in on approval. */
  pollDeviceLogin: (id: string, secret: string) => Promise<api.AuthRequestPoll>;
  logout: () => Promise<void>;
  deleteAccount: (password: string) => Promise<void>;
  /** The user typed the current recovery code back and the server accepted it. */
  markRecoveryCodeConfirmed: () => void;
  /** A new recovery code replaced the confirmed one; it is unconfirmed until typed back. */
  markRecoveryCodeUnconfirmed: () => void;
}

const AuthContext = createContext<AuthState | null>(null);

/** Fills in what login responses leave out (the recovery-code flag). A failure
 * keeps the signed-in user as is, and stale responses from a previous session are ignored. */
async function refreshUser(gen: number, setUser: (user: api.UserPublic) => void): Promise<void> {
  try {
    const fresh = await api.me();
    if (isCurrentSession(gen)) setUser(fresh);
  } catch {
    // The flag stays unknown and no banner shows.
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<api.UserPublic | null>(null);
  const [loading, setLoading] = useState(true);
  const userRef = useRef<api.UserPublic | null>(null);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    // There is no session-refresh endpoint that also returns a CSRF token
    // outside of login/register, so on a fresh page load we only know
    // "is there a valid session" via /auth/me; the CSRF token itself is
    // re-obtained by the double-submit cookie the browser already holds
    // (see api/client.ts — mutating requests still need the header to
    // match the cookie, so we read it back from document.cookie here).
    const gen = getSessionGeneration();
    api
      .me()
      .then((u) => {
        if (!isCurrentSession(gen)) return;
        setUser(u);
        api.setCsrfTokenFromCookies(document.cookie);
      })
      .catch(() => {
        if (isCurrentSession(gen)) setUser(null);
      })
      .finally(() => {
        if (isCurrentSession(gen)) setLoading(false);
      });
  }, []);

  // Retire cached account data immediately if the server rejects any authenticated
  // query with 401 (e.g., after the session was revoked or signed out in another tab).
  useEffect(() => {
    const unsubQueries = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "error") return;
      const err = event.action.error;
      if (userRef.current && err instanceof api.ApiError && err.status === 401) {
        resetSessionQueries(queryClient);
        lockVault();
        setUser(null);
      }
    });
    return () => {
      unsubQueries();
    };
  }, [queryClient]);

  const login = useCallback(
    async (email: string, password: string) => {
      const result = await api.login(email, password);
      resetSessionQueries(queryClient);
      const gen = getSessionGeneration();
      setUser(result.user);
      void refreshUser(gen, setUser);
    },
    [queryClient],
  );

  const register = useCallback(
    async (email: string, password: string) => {
      const result = await api.register(email, password);
      resetSessionQueries(queryClient);
      lockVault(); // never carry a previous account's key into this one
      setUser({ ...result.user, recoveryCodeConfirmed: false });
      return result.recoveryCode;
    },
    [queryClient],
  );

  const pollDeviceLogin = useCallback(
    async (id: string, secret: string) => {
      const result = await api.pollAuthRequest(id, secret);
      if (result.status === "approved") {
        // An approved device login brings no account key; drop any earlier one.
        resetSessionQueries(queryClient);
        const gen = getSessionGeneration();
        lockVault();
        setUser(result.user);
        void refreshUser(gen, setUser);
      }
      return result;
    },
    [queryClient],
  );

  const logout = useCallback(async () => {
    await api.logout();
    resetSessionQueries(queryClient);
    setUser(null);
  }, [queryClient]);

  const deleteAccount = useCallback(
    async (password: string) => {
      await api.deleteAccount(password);
      resetSessionQueries(queryClient);
      setUser(null);
    },
    [queryClient],
  );

  const markRecoveryCodeConfirmed = useCallback(() => {
    setUser((u) => (u ? { ...u, recoveryCodeConfirmed: true } : u));
  }, []);

  const markRecoveryCodeUnconfirmed = useCallback(() => {
    setUser((u) => (u ? { ...u, recoveryCodeConfirmed: false } : u));
  }, []);

  const value = useMemo(
    () => ({
      user,
      loading,
      login,
      register,
      pollDeviceLogin,
      logout,
      deleteAccount,
      markRecoveryCodeConfirmed,
      markRecoveryCodeUnconfirmed,
    }),
    [
      user,
      loading,
      login,
      register,
      pollDeviceLogin,
      logout,
      deleteAccount,
      markRecoveryCodeConfirmed,
      markRecoveryCodeUnconfirmed,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within an AuthProvider");
  return ctx;
}
