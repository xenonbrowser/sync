import { Archive, Eye, FolderLock, Laptop, LayoutDashboard, ShieldCheck } from "lucide-react";
import type { ShellConfig } from "@/components/shell";
import { useHostedSession } from "./session";

function useSignOut() {
  const { signOut } = useHostedSession();
  return () => void signOut();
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
        { to: "/security", key: "hosted.nav.security", icon: ShieldCheck },
        { to: "/backups", key: "hosted.nav.backups", icon: Archive },
        { to: "/privacy", key: "hosted.nav.privacy", icon: Eye },
      ],
    },
  ],
  security: { to: "/security", key: "hosted.nav.security", icon: ShieldCheck },
  useSignOut,
};
