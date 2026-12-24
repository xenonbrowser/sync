import type { ReactNode } from "react";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ChevronsUpDown, Globe, LogOut, Moon, Sun, UserRound } from "lucide-react";
import { appAssetUrl, DESIGN_PACKAGE, SOURCE_REPOSITORY_URL } from "@/design";
import { setLanguage } from "@/i18n";
import { isSupportedLanguage, LANGUAGES } from "@/i18n/languages";
import { useLogicalSide } from "@/lib/direction";
import type { NavItemDef } from "@/lib/navigation";
import { cn } from "@/lib/utils";
import { toggleTheme, useTheme } from "@/theme";
import { ContextMenuProvider } from "./ContextMenu";
import LanguageSelect from "./LanguageSelect";
import { useShell } from "./shell";
import { Avatar, AvatarFallback } from "./ui/avatar";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "./ui/breadcrumb";
import { IconActionButton } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Separator } from "./ui/separator";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from "./ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

export interface LayoutProps {
  /** "app" renders the authenticated inset sidebar shell; "auth" renders the signed-out shell. */
  variant?: "app" | "auth";
  /** Heading rendered at the top of the signed-out auth layout. */
  title?: string;
  children?: ReactNode;
}

function BrandSymbol({ size = "md" }: { size?: "sm" | "md" }) {
  const px = size === "sm" ? 18 : 24;
  return (
    <span aria-hidden="true" className={cn("xn-brand-badge", size === "sm" && "xn-brand-badge-sm")}>
      <img src={DESIGN_PACKAGE.symbolUrl} alt="" width={px} height={px} />
    </span>
  );
}

function BrandMark({ to, collapsed = false }: { to: string; collapsed?: boolean }) {
  const { brand } = useShell();
  return (
    <Link
      to={to as never}
      data-xn-brand=""
      aria-label={brand}
      className={cn("shrink-0", collapsed && "justify-center px-0")}
    >
      <BrandSymbol />
      {!collapsed && (
        <span data-xn-font="display" className="whitespace-nowrap">
          {brand}
        </span>
      )}
    </Link>
  );
}

function ThemeToggleButton({ align = "end" }: { align?: "start" | "center" | "end" }) {
  const { t } = useTranslation();
  const theme = useTheme();
  const label = theme === "dark" ? t("layout.switchToLight") : t("layout.switchToDark");

  return (
    <IconActionButton label={label} tone="ghost" tooltipAlign={align} onClick={toggleTheme}>
      {theme === "dark" ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
    </IconActionButton>
  );
}

/** Shadcn NavUser account menu: the account's picture and its settings (never exposes email). It sits in the sidebar's
 * footer, or in the header where the sidebar is hidden, so the picture and name always show which account is signed in. */
function NavUser() {
  const { settings, useSignOut, AccountMenuItems, Picture, Name } = useShell();
  const signOut = useSignOut();
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const theme = useTheme();
  const SettingsIcon = settings.icon;
  const { open, isMobile } = useSidebar();
  const endSide = useLogicalSide("end");
  const collapsed = !open || isMobile;
  const currentLang = isSupportedLanguage(i18n.resolvedLanguage) ? i18n.resolvedLanguage : "en";
  const currentLangName = LANGUAGES.find((l) => l.code === currentLang)?.name ?? currentLang;
  const name = Name ? <Name /> : t("layout.account");
  const themeLabel = theme === "dark" ? t("layout.switchToLight") : t("layout.switchToDark");

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <SidebarMenuButton
                  type="button"
                  size="lg"
                  className={cn(
                    "data-[state=open]:bg-xn-accent-subtle data-[state=open]:text-xn-text",
                    isMobile && "size-11 justify-center p-0",
                  )}
                >
                  <Avatar>
                    {Picture && <Picture />}
                    <AvatarFallback>
                      <UserRound aria-hidden="true" className="h-4 w-4" />
                    </AvatarFallback>
                  </Avatar>
                  <span
                    className={
                      collapsed ? "sr-only" : "min-w-0 flex-1 truncate text-start text-sm font-medium text-xn-text"
                    }
                  >
                    {name}
                  </span>
                  {!collapsed && (
                    <ChevronsUpDown aria-hidden="true" className="ms-auto h-4 w-4 shrink-0 text-xn-text-muted" />
                  )}
                </SidebarMenuButton>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            {collapsed && (
              <TooltipContent side={isMobile ? "bottom" : endSide} sideOffset={8}>
                {name}
              </TooltipContent>
            )}
          </Tooltip>
          <DropdownMenuContent side={isMobile ? "bottom" : endSide} align="end" sideOffset={8} className="min-w-56">
            <DropdownMenuGroup>
              <DropdownMenuItem onSelect={() => void navigate({ to: settings.to as never })}>
                <SettingsIcon aria-hidden="true" className="text-xn-accent" />
                <span>{t(settings.key)}</span>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => toggleTheme()}>
                {theme === "dark" ? (
                  <Sun aria-hidden="true" className="text-xn-accent" />
                ) : (
                  <Moon aria-hidden="true" className="text-xn-accent" />
                )}
                <span>{themeLabel}</span>
              </DropdownMenuItem>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <Globe aria-hidden="true" className="text-xn-accent" />
                  <span className="min-w-0 flex-1 truncate">{t("common.language")}</span>
                  <span className="text-xs text-xn-text-muted">{currentLangName}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuRadioGroup
                    value={currentLang}
                    onValueChange={(next) => {
                      if (isSupportedLanguage(next)) void setLanguage(next);
                    }}
                  >
                    {LANGUAGES.map((lang) => (
                      <DropdownMenuRadioItem key={lang.code} value={lang.code}>
                        {lang.name}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              {AccountMenuItems && <AccountMenuItems />}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="danger" onSelect={signOut}>
              <LogOut aria-hidden="true" />
              <span>{t("layout.logOut")}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function NavGroupList({ label, items }: { label?: string; items: NavItemDef<string>[] }) {
  const { t } = useTranslation();
  const { open, isMobile, setOpenMobile } = useSidebar();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const collapsed = !open && !isMobile;

  return (
    <SidebarGroup>
      {label && <SidebarGroupLabel>{label}</SidebarGroupLabel>}
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map((item) => {
            const NavIcon = item.icon;
            const itemLabel = t(item.key);
            const active = item.exact ? pathname === item.to : pathname.startsWith(item.to);
            return (
              <SidebarMenuItem key={item.to}>
                <SidebarMenuButton asChild isActive={active} tooltip={itemLabel}>
                  <Link
                    to={item.to as never}
                    preload="intent"
                    onClick={() => {
                      if (isMobile) setOpenMobile(false);
                    }}
                  >
                    <NavIcon
                      aria-hidden="true"
                      className={cn(
                        "h-4 w-4 shrink-0 transition-colors duration-150 motion-reduce:transition-none",
                        active ? "text-xn-accent" : "opacity-75 group-hover:text-xn-accent group-hover:opacity-100",
                      )}
                    />
                    <span className={collapsed ? "sr-only" : "min-w-0 flex-1 hyphens-auto leading-snug"}>
                      {itemLabel}
                    </span>
                  </Link>
                </SidebarMenuButton>
              </SidebarMenuItem>
            );
          })}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

/** Shared GPLv3 §5(d) legal notices footer rendered once in Layout for every page. */
export function LegalFooter({ container = false }: { container?: boolean }) {
  const { t } = useTranslation();

  return (
    <footer
      data-xn-footer=""
      data-design-package={DESIGN_PACKAGE.name}
      data-design-notice={DESIGN_PACKAGE.designNoticeUrl}
      data-font-license={DESIGN_PACKAGE.unboundedLicenseUrl}
      className={cn("m-0 shrink-0 border-t border-xn-border-subtle py-1.5", !container && "px-4 md:px-6")}
    >
      <div
        data-xn-container={container ? "" : undefined}
        className="items-baseline justify-between gap-x-4 text-[0.6875rem] text-xn-text-muted sm:flex sm:flex-wrap sm:text-xs"
      >
        {/* One run of text where the links don't fit beside it. */}
        <p className="m-0 inline">
          {t("layout.copyright")} {t("layout.gplStatement")}
        </p>{" "}
        <nav aria-label={t("layout.legalNavigation")} className="inline space-x-3 rtl:space-x-reverse">
          <a data-xn-link="muted" href={appAssetUrl("LICENSE")}>
            {t("layout.licenseLink")}
          </a>
          <a data-xn-link="muted" href={appAssetUrl("NOTICE.md")}>
            {t("layout.noticesLink")}
          </a>
          <a data-xn-link="muted" href={SOURCE_REPOSITORY_URL} target="_blank" rel="noopener noreferrer">
            {t("layout.sourceCodeLink")}
          </a>
        </nav>
      </div>
    </footer>
  );
}

function AppShell({ children }: { children?: ReactNode }) {
  const { brand, home, groups, HeaderActions, Notice } = useShell();
  const { t } = useTranslation();
  const { open, isMobile } = useSidebar();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const collapsed = !open && !isMobile;

  const allItems = groups.flatMap((group) => group.items);
  const activeNav =
    allItems.find((item) => (item.exact ? pathname === item.to : pathname.startsWith(item.to))) ?? allItems[0];

  return (
    <>
      <a data-xn-skip-link="" href="#main-content">
        {t("layout.skipToContent")}
      </a>
      <Sidebar
        navigationLabel={t("layout.navigation")}
        navigationDescription={t("layout.navigationDescription")}
        closeLabel={t("common.close")}
      >
        <SidebarHeader>
          <BrandMark to={home} collapsed={collapsed} />
        </SidebarHeader>
        <SidebarContent>
          <nav aria-label={t("layout.navigation")} className="flex flex-col gap-4">
            {groups.map((group) => (
              <NavGroupList
                key={group.label}
                // One group needs no name.
                label={groups.length > 1 ? t(group.label) : undefined}
                items={group.items}
              />
            ))}
          </nav>
        </SidebarContent>
        {!isMobile && (
          <SidebarFooter>
            <NavUser />
          </SidebarFooter>
        )}
        <SidebarRail label={t("layout.toggleSidebar")} />
      </Sidebar>

      <SidebarInset>
        <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-xn-border-subtle px-4 md:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <SidebarTrigger label={t("layout.toggleSidebar")} />
            <Separator orientation="vertical" className="h-4" />
            <Breadcrumb className="hidden md:block">
              <BreadcrumbList>
                <BreadcrumbItem>
                  <BreadcrumbLink asChild>
                    <Link to={home as never}>{brand}</Link>
                  </BreadcrumbLink>
                </BreadcrumbItem>
                <BreadcrumbSeparator />
                <BreadcrumbItem>
                  <BreadcrumbPage>{t(activeNav.key)}</BreadcrumbPage>
                </BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
            <Link to={home as never} className="inline-flex items-center gap-2 no-underline md:hidden">
              <BrandSymbol size="sm" />
              <span data-xn-font="display" className="text-sm font-medium text-xn-text">
                {brand}
              </span>
            </Link>
          </div>
          <div className="flex items-center gap-1">
            {HeaderActions && <HeaderActions />}
            {isMobile && <NavUser />}
          </div>
        </header>

        <div className="xn-content-pane flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]">
          {/* A page marked data-fill gets the pane's height and scrolls its own parts. */}
          <main
            id="main-content"
            className="flex flex-1 flex-col px-4 py-5 has-data-fill:min-h-0 has-data-fill:p-0 md:px-8 md:py-7 md:has-data-fill:p-0"
          >
            {Notice && <Notice />}
            <div className="min-h-0 flex-1">{children ?? <Outlet />}</div>
          </main>
        </div>
        <LegalFooter />
      </SidebarInset>
    </>
  );
}

export default function Layout(props: LayoutProps) {
  return (
    <ContextMenuProvider>
      <Shell {...props} />
    </ContextMenuProvider>
  );
}

function Shell({ variant = "app", title, children }: LayoutProps) {
  const { t } = useTranslation();
  const { signIn } = useShell();

  if (variant === "auth") {
    return (
      <div data-xn-surface="marketing" data-xn-burst="subpage" className="flex min-h-dvh flex-col">
        <a data-xn-skip-link="" href="#main-content">
          {t("layout.skipToContent")}
        </a>
        <header
          data-xn-header=""
          data-xn-container=""
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2"
        >
          <BrandMark to={signIn} />
          <div data-xn-actions="" className="ms-auto">
            <LanguageSelect placement="bottom" className="w-auto max-sm:[&>span>span:last-child]:sr-only" />
            <ThemeToggleButton align="end" />
          </div>
        </header>
        <main id="main-content" data-xn-container="" className="flex-1 pt-[clamp(0.5rem,9dvh,7rem)] pb-10">
          <div className="xn-auth-stage mx-auto w-full max-w-md">
            {title && <h1 className="xn-page-title mb-6 text-center text-2xl sm:text-3xl">{title}</h1>}
            {children ?? <Outlet />}
          </div>
        </main>
        <div className="sticky bottom-0 z-10 bg-xn-surface-glass backdrop-blur-md">
          <LegalFooter container />
        </div>
      </div>
    );
  }

  return (
    <SidebarProvider>
      <AppShell>{children}</AppShell>
    </SidebarProvider>
  );
}
