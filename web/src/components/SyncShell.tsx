import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Lock, LockOpen, Search, ShieldCheck } from "lucide-react";
import { useAuth } from "@/auth/context";
import { CommandPalette } from "@/components/CommandPalette";
import { useLockVaultAction, useSafeLogout } from "@/hooks/use-session-actions";
import { recoveryNavItems, syncNavItems } from "@/lib/navigation";
import { useUnlocked } from "@/vault/store";
import type { ShellConfig } from "./shell";
import { Alert } from "./ui/alert";
import { IconActionButton } from "./ui/button";
import { DropdownMenuItem } from "./ui/dropdown-menu";
import { Kbd } from "./ui/kbd";

function LockVaultItem() {
  const { t } = useTranslation();
  const unlocked = useUnlocked();
  const handleLockVault = useLockVaultAction();
  if (!unlocked) return null;
  return (
    <DropdownMenuItem onSelect={handleLockVault}>
      <Lock aria-hidden="true" className="text-xn-accent" />
      <span>{t("layout.lockVault")}</span>
    </DropdownMenuItem>
  );
}

function SyncHeaderActions() {
  const { t } = useTranslation();
  const unlocked = useUnlocked();
  const handleLockVault = useLockVaultAction();
  const [commandOpen, setCommandOpen] = useState(false);
  return (
    <>
      {unlocked && (
        <IconActionButton
          label={t("layout.lockVault")}
          tone="subtle"
          tooltipAlign="end"
          className="border-xn-accent/40 text-xn-accent"
          onClick={handleLockVault}
        >
          <LockOpen aria-hidden="true" />
        </IconActionButton>
      )}
      <IconActionButton
        label={t("layout.commandMenu")}
        tone="ghost"
        tooltipAlign="end"
        tooltipExtra={<Kbd>⌘K</Kbd>}
        onClick={() => setCommandOpen(true)}
      >
        <Search aria-hidden="true" />
      </IconActionButton>
      <CommandPalette open={commandOpen} onOpenChange={setCommandOpen} />
    </>
  );
}

function RecoveryNotice() {
  const { user } = useAuth();
  const { t } = useTranslation();
  if (user?.recoveryCodeConfirmed !== false) return null;
  return (
    <Alert tone="warning" className="mb-6">
      {t("layout.recoveryBanner")}{" "}
      <Link to="/security" data-xn-link="">
        {t("layout.recoveryBannerLink")}
      </Link>
    </Alert>
  );
}

function useSignOut() {
  const safeLogout = useSafeLogout();
  return () => void safeLogout();
}

/** The self-hosted dashboard's shell: Sync and Recovery groups, vault lock and command menu. */
export const syncShell: ShellConfig = {
  brand: "Xenon Sync",
  home: "/",
  signIn: "/login",
  groups: [
    { label: "layout.groupSync", items: syncNavItems },
    { label: "layout.groupRecovery", items: recoveryNavItems },
  ],
  settings: { to: "/security", key: "nav.security", icon: ShieldCheck },
  useSignOut,
  AccountMenuItems: LockVaultItem,
  HeaderActions: SyncHeaderActions,
  Notice: RecoveryNotice,
};
