// In-memory state for the extension-backed Vault bridge. Decrypted items live
// strictly in React memory while the user's extension-approved session is open
// and are cleared immediately on lock, sign-out, or pagehide.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LocalizedError } from "@/i18n/localized-error";
import {
  detectClient,
  lockClientVault,
  mutateClientVault,
  readClientVault,
  unlockClientVault,
  type HostedVaultCapability,
  type HostedVaultMutation,
  type HostedVaultSnapshot,
  type VaultBridgeErrorCode,
  type VaultUnlockReason,
} from "./handoff";
import { useHostedSession } from "./session";

export type HostedVaultStatus = "idle" | "checking" | "unavailable" | "locked" | "unlocking" | "unlocked";

interface HostedVaultState {
  status: HostedVaultStatus;
  capabilities: HostedVaultCapability[];
  snapshot: HostedVaultSnapshot | null;
  deviceNames: Map<string, string>;
  busy: boolean;
  error: unknown;
  ensureChecked: () => Promise<void>;
  checkClient: () => Promise<void>;
  unlock: () => Promise<void>;
  refresh: () => Promise<void>;
  mutate: (mutation: HostedVaultMutation) => Promise<void>;
  lock: () => void;
}

const HostedVaultContext = createContext<HostedVaultState | null>(null);

const unlockError = (reason: VaultUnlockReason) => new LocalizedError(`hosted.vaultBridge.errors.${reason}`);
const bridgeError = (code: VaultBridgeErrorCode) => new LocalizedError(`hosted.vaultBridge.errors.${code}`);

function HostedVaultScope({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<HostedVaultStatus>("idle");
  const [capabilities, setCapabilities] = useState<HostedVaultCapability[]>([]);
  const [snapshot, setSnapshot] = useState<HostedVaultSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const sessionIdRef = useRef<string | null>(null);
  const checkedRef = useRef(false);

  const clearUnlocked = useCallback((nextStatus: "locked" | "unavailable" = "locked") => {
    const active = sessionIdRef.current;
    sessionIdRef.current = null;
    if (active) lockClientVault(active);
    setSnapshot(null);
    setCapabilities([]);
    setStatus(nextStatus);
  }, []);

  const ensureChecked = useCallback(async () => {
    if (checkedRef.current || sessionIdRef.current) return;
    checkedRef.current = true;
    const actions = await detectClient();
    if (sessionIdRef.current) return;
    setStatus(actions?.includes("vault") ? "locked" : "unavailable");
  }, []);

  const checkClient = useCallback(async () => {
    if (sessionIdRef.current) return;
    checkedRef.current = true;
    setError(null);
    setStatus("checking");
    const actions = await detectClient();
    if (sessionIdRef.current) return;
    setStatus(actions?.includes("vault") ? "locked" : "unavailable");
  }, []);

  // Lock on pagehide (clearing React state so bfcache cannot restore stale
  // decrypted items) and release the session ref on unmount.
  useEffect(() => {
    const onHide = () => {
      if (sessionIdRef.current) clearUnlocked("locked");
    };
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      const active = sessionIdRef.current;
      sessionIdRef.current = null;
      if (active) lockClientVault(active);
    };
  }, [clearUnlocked]);

  const unlock = useCallback(async () => {
    setError(null);
    setStatus("unlocking");
    const unlocked = await unlockClientVault();
    if (!unlocked.ok) {
      setStatus(unlocked.reason === "unavailable" ? "unavailable" : "locked");
      setError(unlockError(unlocked.reason));
      return;
    }
    sessionIdRef.current = unlocked.sessionId;
    setCapabilities(unlocked.capabilities);
    setBusy(true);
    const read = await readClientVault(unlocked.sessionId);
    setBusy(false);
    if (!read.ok) {
      clearUnlocked(read.code === "unavailable" ? "unavailable" : "locked");
      setError(bridgeError(read.code));
      return;
    }
    setSnapshot(read.snapshot);
    setStatus("unlocked");
  }, [clearUnlocked]);

  const refresh = useCallback(async () => {
    const active = sessionIdRef.current;
    if (!active) return;
    setError(null);
    setBusy(true);
    const read = await readClientVault(active);
    setBusy(false);
    if (!read.ok) {
      if (read.code === "locked" || read.code === "unavailable") {
        clearUnlocked(read.code === "unavailable" ? "unavailable" : "locked");
      }
      setError(bridgeError(read.code));
      return;
    }
    setSnapshot(read.snapshot);
  }, [clearUnlocked]);

  const mutate = useCallback(
    async (mutation: HostedVaultMutation) => {
      const active = sessionIdRef.current;
      if (!active) throw bridgeError("locked");
      setBusy(true);
      try {
        const result = await mutateClientVault(active, mutation);
        if (!result.ok) {
          if (result.code === "locked" || result.code === "unavailable") {
            clearUnlocked(result.code === "unavailable" ? "unavailable" : "locked");
          }
          throw bridgeError(result.code);
        }
        setSnapshot(result.snapshot);
      } finally {
        setBusy(false);
      }
    },
    [clearUnlocked],
  );

  const lock = useCallback(() => {
    setError(null);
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
      error,
      ensureChecked,
      checkClient,
      unlock,
      refresh,
      mutate,
      lock,
    }),
    [
      status,
      capabilities,
      snapshot,
      deviceNames,
      busy,
      error,
      ensureChecked,
      checkClient,
      unlock,
      refresh,
      mutate,
      lock,
    ],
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
