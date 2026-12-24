// In-memory state for the extension-backed Vault bridge. Decrypted items live
// strictly in React memory while the user's extension-approved session is open
// and are cleared immediately on lock, sign-out, or pagehide.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { errorText } from "@/i18n/errors";
import { LocalizedError } from "@/i18n/localized-error";
import {
  detectClient,
  lockClientVault,
  mutateClientVault,
  readClientVault,
  unlockClientVault,
  watchClientVault,
  type BridgeResult,
  type HostedVaultCapability,
  type HostedVaultMutation,
  type HostedVaultSnapshot,
  type VaultBridgeErrorCode,
  type VaultUnlockReason,
} from "./handoff";
import { useHostedSession } from "./session";
import { InstallGuideLink } from "./ui";

/** `unavailable`: no client answered. `unconfigured`: one did, but it has no Vault yet. */
export type HostedVaultStatus = "idle" | "unavailable" | "unconfigured" | "locked" | "unlocking" | "unlocked";

/** Also finds out that the time is up when the computer slept through it. */
const CHECK_MS = 5_000;

interface HostedVaultState {
  status: HostedVaultStatus;
  capabilities: HostedVaultCapability[];
  snapshot: HostedVaultSnapshot | null;
  deviceNames: Map<string, string>;
  busy: boolean;
  checkClient: () => Promise<void>;
  /** What it opened, or null after saying why it did not. */
  unlock: () => Promise<{ capabilities: HostedVaultCapability[]; snapshot: HostedVaultSnapshot } | null>;
  /** Asks the client something in the open session. Rejects with words for it. */
  request: <T>(ask: (sessionId: string) => Promise<BridgeResult<T>>) => Promise<T>;
  mutate: (mutation: HostedVaultMutation) => Promise<void>;
  lock: () => void;
}

const HostedVaultContext = createContext<HostedVaultState | null>(null);

const unlockError = (reason: VaultUnlockReason) => new LocalizedError(`hosted.vaultBridge.errors.${reason}`);
const bridgeError = (code: VaultBridgeErrorCode) => new LocalizedError(`hosted.vaultBridge.errors.${code}`);

/** `last` again when nothing in it differs, so what shows it can stay as it is. */
const unlessSame = <T,>(last: T, next: T): T => (JSON.stringify(last) === JSON.stringify(next) ? last : next);

function HostedVaultScope({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<HostedVaultStatus>("idle");
  const [capabilities, setCapabilities] = useState<HostedVaultCapability[]>([]);
  const [snapshot, setSnapshot] = useState<HostedVaultSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const sessionIdRef = useRef<string | null>(null);
  const stopWatching = useRef<() => void>(undefined);
  // When the client closes the open session: `idleMs` after the last thing the
  // person did, and at `endsAt` in any case. Nothing says so when it happens.
  const session = useRef({ idleMs: 0, usedAt: 0, endsAt: 0 });

  const show = useCallback(
    (next: HostedVaultSnapshot) =>
      setSnapshot((last) => {
        if (!last) return next;
        // A reply can arrive after a newer snapshot the client sent by itself.
        if (last.loadedAt > next.loadedAt) return last;
        return {
          ...next,
          bookmarks: unlessSame(last.bookmarks, next.bookmarks),
          folders: unlessSame(last.folders, next.folders),
        };
      }),
    [],
  );

  const clearUnlocked = useCallback((nextStatus: "locked" | "unavailable" = "locked") => {
    const active = sessionIdRef.current;
    sessionIdRef.current = null;
    stopWatching.current?.();
    if (active) lockClientVault(active);
    setSnapshot(null);
    setCapabilities([]);
    setStatus(nextStatus);
  }, []);

  // Quiet: the page keeps what it shows until the answer differs.
  const checkClient = useCallback(async () => {
    if (sessionIdRef.current) return;
    const actions = await detectClient();
    const found = actions?.includes("vault") ? "locked" : actions ? "unconfigured" : "unavailable";
    setStatus((now) => (now === "unlocking" || now === "unlocked" ? now : found));
  }, []);

  // Lock on pagehide (clearing React state so bfcache cannot restore stale
  // decrypted items) and release the session ref on unmount.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const onHide = () => {
      if (sessionIdRef.current) clearUnlocked("locked");
    };
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      mounted.current = false;
      const active = sessionIdRef.current;
      sessionIdRef.current = null;
      stopWatching.current?.();
      if (active) lockClientVault(active);
    };
  }, [clearUnlocked]);

  const unlock = useCallback(async () => {
    setStatus("unlocking");
    const unlocked = await unlockClientVault();
    if (!unlocked.ok) {
      const { reason } = unlocked;
      setStatus(reason === "unavailable" || reason === "unconfigured" ? reason : "locked");
      toast.error(errorText(unlockError(unlocked.reason)), {
        description: reason === "unavailable" && <InstallGuideLink />,
      });
      return null;
    }
    // Signed out while the client asked.
    if (!mounted.current) {
      lockClientVault(unlocked.sessionId);
      return null;
    }
    sessionIdRef.current = unlocked.sessionId;
    const usedAt = Date.now();
    session.current = { idleMs: unlocked.expiresAt - usedAt, usedAt, endsAt: unlocked.endsAt };
    stopWatching.current = watchClientVault(unlocked.sessionId, show);
    setCapabilities(unlocked.capabilities);
    setBusy(true);
    const read = await readClientVault(unlocked.sessionId);
    setBusy(false);
    if (sessionIdRef.current !== unlocked.sessionId) return null;
    if (!read.ok) {
      clearUnlocked(read.code === "unavailable" ? "unavailable" : "locked");
      toast.error(errorText(bridgeError(read.code)));
      return null;
    }
    show(read.value);
    setStatus("unlocked");
    return { capabilities: unlocked.capabilities, snapshot: read.value };
  }, [clearUnlocked, show]);

  const request = useCallback(
    async <T,>(ask: (sessionId: string) => Promise<BridgeResult<T>>): Promise<T> => {
      const active = sessionIdRef.current;
      if (!active) throw bridgeError("locked");
      // The client goes by the same: what the page asks by itself is no use of it.
      if (navigator.userActivation?.isActive) session.current.usedAt = Date.now();
      const result = await ask(active);
      // Locked meanwhile: nothing decrypted comes back into the page.
      if (sessionIdRef.current !== active) throw bridgeError("locked");
      if (result.ok) return result.value;
      if (result.code === "locked" || result.code === "unavailable") {
        clearUnlocked(result.code);
      }
      throw bridgeError(result.code);
    },
    [clearUnlocked],
  );

  useEffect(() => {
    if (status !== "unlocked") return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const { idleMs, usedAt, endsAt } = session.current;
      const left = Math.min(usedAt + idleMs, endsAt) - Date.now();
      if (left > 0) {
        timer = setTimeout(check, Math.min(left, CHECK_MS));
        return;
      }
      clearUnlocked("locked");
      toast.error(errorText(bridgeError("locked")));
    };
    check();
    // Whoever reads or searches asks the client for nothing. It hears of them now and then.
    const used = () => {
      const { idleMs, usedAt } = session.current;
      if (!navigator.userActivation?.isActive || Date.now() - usedAt < idleMs / 10) return;
      void request(readClientVault).then(show, () => undefined);
    };
    window.addEventListener("click", used, true);
    window.addEventListener("keydown", used, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("click", used, true);
      window.removeEventListener("keydown", used, true);
    };
  }, [status, clearUnlocked, request, show]);

  const mutate = useCallback(
    async (mutation: HostedVaultMutation) => {
      setBusy(true);
      try {
        show(await request((sessionId) => mutateClientVault(sessionId, mutation)));
      } finally {
        setBusy(false);
      }
    },
    [request, show],
  );

  const lock = useCallback(() => {
    clearUnlocked("locked");
  }, [clearUnlocked]);

  const deviceNames = useMemo(
    // A device without a name the client can read comes with an empty one.
    () => new Map((snapshot?.devices ?? []).filter((d) => d.name).map((device) => [device.id, device.name])),
    [snapshot],
  );

  const value = useMemo(
    () => ({
      status,
      capabilities,
      snapshot,
      deviceNames,
      busy,
      checkClient,
      unlock,
      request,
      mutate,
      lock,
    }),
    [status, capabilities, snapshot, deviceNames, busy, checkClient, unlock, request, mutate, lock],
  );

  return <HostedVaultContext.Provider value={value}>{children}</HostedVaultContext.Provider>;
}

export function HostedVaultProvider({ children }: { children: ReactNode }) {
  const { session } = useHostedSession();
  // Remounting on sign-out or account switch clears all decrypted memory
  // state and revokes any active extension bridge session via effect cleanup.
  return <HostedVaultScope key={session?.accountId ?? "signed-out"}>{children}</HostedVaultScope>;
}

export function useHostedVault(): HostedVaultState {
  const ctx = useContext(HostedVaultContext);
  if (!ctx) throw new Error("useHostedVault must be used within a HostedVaultProvider");
  return ctx;
}

/** The Vault for a page that offers to unlock it. It looks for the installed app
 * on arrival, once a device joins or leaves, and when whoever just installed or
 * opened the app comes back to the page. */
export function useVaultClient(): HostedVaultState {
  const vault = useHostedVault();
  const { status, checkClient } = vault;
  const devices = useHostedSession().account.inventory?.devices;
  useEffect(() => void checkClient(), [checkClient, devices]);
  useEffect(() => {
    if (status !== "unavailable" && status !== "unconfigured") return;
    const check = () => void checkClient();
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [status, checkClient]);
  return vault;
}
