import { useTranslation } from "react-i18next";
import {
  Archive,
  Eye,
  FolderLock,
  Laptop,
  LayoutDashboard,
  Lock,
  LockOpen,
  ShieldCheck,
  UserRound,
} from "lucide-react";
import type { MenuAction } from "@/components/ContextMenu";
import type { ShellConfig } from "@/components/shell";
import { AccountName, AccountPicture } from "./AccountProfile";
import { useHostedSession } from "./session";
import { useHostedVault } from "./vault";

function useSignOut() {
  const { signOut } = useHostedSession();
  return () => void signOut();
}

function useMenuActions(): MenuAction[] {
  const { t } = useTranslation();
  const { status, unlock, lock } = useHostedVault();
  if (status === "unlocked") return [{ label: t("layout.lockVault"), icon: Lock, onSelect: lock }];
  if (status === "locked")
    return [{ label: t("hosted.vaultBridge.unlock"), icon: LockOpen, onSelect: () => void unlock() }];
  return [];
}

/** The account portal's shell: one Account group, no vault, keys or command menu. */
export const hostedShell: ShellConfig = {
  brand: "Xenon Account",
  home: "/",
  signIn: "/sign-in",
  groups: [
    {
      label: "hosted.nav.group",
      items: [
        { to: "/", key: "hosted.nav.overview", exact: true, icon: LayoutDashboard },
        { to: "/vault", key: "hosted.nav.vault", icon: FolderLock },
        { to: "/devices", key: "hosted.nav.devices", icon: Laptop },
        { to: "/backups", key: "hosted.nav.backups", icon: Archive },
        { to: "/account", key: "layout.account", icon: UserRound },
        { to: "/security", key: "hosted.nav.security", icon: ShieldCheck },
        { to: "/privacy", key: "hosted.nav.privacy", icon: Eye },
      ],
    },
  ],
  settings: { to: "/account", key: "layout.account", icon: UserRound },
  useSignOut,
  Picture: AccountPicture,
  Name: AccountName,
  useMenuActions,
};
