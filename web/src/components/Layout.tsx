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

/** Shadcn NavUser account switcher in SidebarFooter: avatar icon + dropdown menu (never exposes email in sidebar). */
function NavUser() {
  const { security, useSignOut, AccountMenuItems } = useShell();
  const signOut = useSignOut();
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const theme = useTheme();
  const SecurityIcon = security.icon;
  const { open, isMobile, setOpenMobile } = useSidebar();
  const endSide = useLogicalSide("end");
  const collapsed = !open && !isMobile;
  const currentLang = isSupportedLanguage(i18n.resolvedLanguage) ? i18n.resolvedLanguage : "en";
  const currentLangName = LANGUAGES.find((l) => l.code === currentLang)?.name ?? currentLang;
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
                  aria-label={t("layout.account")}
                  className="data-[state=open]:bg-xn-accent-subtle data-[state=open]:text-xn-text"
                >
                  <Avatar>
                    <AvatarFallback>
                      <UserRound aria-hidden="true" className="h-4 w-4" />
                    </AvatarFallback>
                  </Avatar>
                  {!collapsed && (
                    <>
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-xn-text">
                        {t("layout.account")}
                      </span>
                      <ChevronsUpDown aria-hidden="true" className="ms-auto h-4 w-4 shrink-0 text-xn-text-muted" />
                    </>
                  )}
                </SidebarMenuButton>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            {collapsed && (
              <TooltipContent side={endSide} sideOffset={8}>
                {t("layout.account")}
              </TooltipContent>
            )}
          </Tooltip>
          <DropdownMenuContent side={isMobile ? "top" : endSide} align="end" sideOffset={8} className="min-w-56">
            <DropdownMenuGroup>
              <DropdownMenuItem
                onSelect={() => {
                  if (isMobile) setOpenMobile(false);
                  void navigate({ to: security.to as never });
                }}
              >
                <SecurityIcon aria-hidden="true" className="text-xn-accent" />
                <span>{t(security.key)}</span>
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

function NavGroupList({ label, items }: { label: string; items: NavItemDef<string>[] }) {
  const { t } = useTranslation();
  const { open, isMobile, setOpenMobile } = useSidebar();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const collapsed = !open && !isMobile;

  return (
    <SidebarGroup>
      <SidebarGroupLabel>{label}</SidebarGroupLabel>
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
      className="mt-auto border-t border-xn-border-subtle px-4 py-5 md:px-8"
    >
      <div
        data-xn-container={container ? "" : undefined}
        className="flex flex-col gap-2 text-xs text-xn-text-muted sm:flex-row sm:flex-wrap sm:items-baseline sm:justify-between"
      >
        <div className="flex flex-col gap-1">
          <p className="m-0 text-xn-text-secondary">{t("layout.copyright")}</p>
          <p className="m-0">{t("layout.gplStatement")}</p>
        </div>
        <nav aria-label={t("layout.legalNavigation")} className="flex flex-wrap items-center gap-x-4 gap-y-1">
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
              <NavGroupList key={group.label} label={t(group.label)} items={group.items} />
            ))}
          </nav>
        </SidebarContent>
        <SidebarFooter>
          <NavUser />
        </SidebarFooter>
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
            <ThemeToggleButton align="end" />
          </div>
        </header>

        <div className="xn-content-pane flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]">
          <main id="main-content" className="flex-1 px-4 py-5 md:px-8 md:py-7">
            {Notice && <Notice />}
            <div>{children ?? <Outlet />}</div>
          </main>
          <LegalFooter />
        </div>
      </SidebarInset>
    </>
  );
}

export default function Layout({ variant = "app", title, children }: LayoutProps) {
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
            <LanguageSelect placement="bottom" className="w-auto sm:w-40" />
            <ThemeToggleButton align="end" />
          </div>
        </header>
        <main id="main-content" data-xn-container="" className="flex flex-1 flex-col justify-center py-6 md:py-10">
          <div className="xn-auth-stage mx-auto w-full max-w-md">
            {title && <h1 className="xn-page-title mb-6 text-2xl sm:text-3xl">{title}</h1>}
            {children ?? <Outlet />}
          </div>
        </main>
        <LegalFooter container />
      </div>
    );
  }

  return (
    <SidebarProvider>
      <AppShell>{children}</AppShell>
    </SidebarProvider>
  );
}
