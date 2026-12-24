import { createContext, useContext, type ComponentType } from "react";
import type { NavGroup, NavItemDef } from "@/lib/navigation";
import type { MenuAction } from "./ContextMenu";

/** What differs between the self-hosted dashboard and the hosted account portal.
 * Layout renders the same shell, legal footer and brand for both. */
export interface ShellConfig {
  /** Product name in the brand mark and breadcrumb. */
  brand: string;
  /** Brand link target inside the app and on signed-out pages. */
  home: string;
  signIn: string;
  groups: NavGroup[];
  /** Where the account menu leads to the account's settings. */
  settings: NavItemDef<string>;
  /** Returns the sign-out action. Called as a hook. */
  useSignOut: () => () => void;
  /** The account's own picture, laid over an `Avatar`, and its name, in place of the plain word "Account". */
  Picture?: ComponentType;
  Name?: ComponentType;
  /** Extra account menu items, header actions and a notice above the page. */
  AccountMenuItems?: ComponentType;
  HeaderActions?: ComponentType;
  Notice?: ComponentType;
  /** What the right-click menu offers on every page. Called as a hook. */
  useMenuActions?: () => MenuAction[];
}

const ShellContext = createContext<ShellConfig | null>(null);

export const ShellProvider = ShellContext.Provider;

export function useShell(): ShellConfig {
  const shell = useContext(ShellContext);
  if (!shell) throw new Error("useShell must be used within a ShellProvider");
  return shell;
}
