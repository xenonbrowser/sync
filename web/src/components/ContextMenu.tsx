import {
  createContext,
  Fragment,
  useContext,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, Link2 } from "lucide-react";
import { toast } from "sonner";
import { errorText } from "@/i18n/errors";
import { useShell } from "./shell";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

export interface MenuAction {
  label: string;
  icon: ComponentType<{ className?: string; "aria-hidden"?: "true" }>;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
}
/** Groups of actions, with a line between them. */
export type Menu = Array<Array<MenuAction | false | null | undefined>>;

/** Opens the site's menu at the pointer, or at the button that was pressed. */
type OpenMenu = (event: MouseEvent, menu: Menu) => void;

const ContextMenuContext = createContext<OpenMenu>(() => undefined);

/** For whatever knows its own actions. Everything else gets the ones its buttons have. */
export const useContextMenu = () => useContext(ContextMenuContext);

export async function copyText(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(done, { id: "copied" });
  } catch (err) {
    toast.error(errorText(err));
  }
}

/** Where the browser's own menu does more than this one could. */
const BROWSERS_OWN = "input, textarea, select, [contenteditable], [role=dialog], [role=alertdialog], [role=menu]";
/** Buttons and links that do something right away and say what in words. */
const ACTIONS = "button[aria-label]:not([role], [aria-haspopup=menu]), a[aria-label][href]";

/** The buttons of an element as actions, with their own icons. */
function actionsIn(element: Element | null | undefined, skip?: string): MenuAction[] {
  const found = [...(element?.querySelectorAll<HTMLElement>(ACTIONS) ?? [])];
  return found
    .filter((button) => button.querySelector("svg") && !(skip && button.closest(skip)))
    .map((button) => ({
      label: button.getAttribute("aria-label")!,
      icon: function ButtonIcon() {
        return (
          <span
            className="contents"
            ref={(slot) => slot?.replaceChildren(button.querySelector("svg")!.cloneNode(true))}
          />
        );
      },
      onSelect: () => button.click(),
      danger: button.dataset.variant === "icon-danger",
      disabled: button.matches(":disabled"),
    }));
}

/** Gives every page one right-click menu: the actions of what was clicked,
 * then the page's own, then the site's. */
export function ContextMenuProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { useMenuActions } = useShell();
  const siteActions = useMenuActions?.() ?? [];
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<{ key: number; x: number; y: number; menu: MenuAction[][] } | null>(null);
  const from = useRef<HTMLElement | null>(null);
  // Safari and Chrome on a Mac select the word under a right click, so only what was selected before it counts.
  const selected = useRef(false);

  const show = useMemo<OpenMenu>(
    () => (event, menu) => {
      event.preventDefault();
      const at = event.type === "click" ? event.currentTarget.getBoundingClientRect() : null;
      // The keyboard's menu key has no pointer; the browser then reports the focused element's corner.
      const x = at ? (document.dir === "rtl" ? at.right : at.left) : event.clientX;
      const y = at ? at.bottom : event.clientY;
      if (document.activeElement instanceof HTMLElement && !document.activeElement.closest("[role=menu]"))
        from.current = document.activeElement;
      setShown((last) => ({
        key: (last?.key ?? 0) + 1,
        x,
        y,
        menu: menu.map((group) => group.filter((action) => !!action)).filter((group) => group.length > 0),
      }));
      setOpen(true);
    },
    [],
  );

  function onContextMenu(event: MouseEvent) {
    const hadSelection = selected.current;
    selected.current = false;
    const target = event.target as Element;
    const byShift = event.shiftKey && event.button === 2;
    if (event.defaultPrevented || byShift || hadSelection || target.closest(BROWSERS_OWN)) return;
    getSelection()?.removeAllRanges();

    const link = target.closest<HTMLAnchorElement>("a[href]");
    const row = target.closest("[data-xn-row], li");
    const section = target.closest("section");
    const seen = new Set<string>();
    const fresh = (actions: MenuAction[]) =>
      actions.filter(({ label }) => !seen.has(label) && seen.add(label)).slice(0, 8);
    show(event, [
      link
        ? [
            {
              label: t("layout.openInNewTab"),
              icon: ExternalLink,
              onSelect: () => window.open(link.href, "_blank", "noopener"),
            },
            {
              label: t("layout.copyLink"),
              icon: Link2,
              onSelect: () => void copyText(link.href, t("layout.copied")),
            },
          ]
        : [],
      fresh(actionsIn(row)),
      fresh(actionsIn(section, "[data-xn-row], li")),
      fresh(actionsIn(target.closest("main")?.querySelector("h1")?.parentElement)),
      siteActions,
    ]);
  }

  return (
    <ContextMenuContext.Provider value={show}>
      <div
        className="contents"
        onMouseDownCapture={(event) => {
          const selection = getSelection();
          selected.current = !!selection?.toString() && selection.containsNode(event.target as Node, true);
        }}
        onContextMenu={onContextMenu}
      >
        {children}
      </div>
      <DropdownMenu key={shown?.key} open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden="true"
            tabIndex={-1}
            className="pointer-events-none fixed size-0"
            style={{ left: shown?.x, top: shown?.y }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          sideOffset={2}
          collisionPadding={8}
          aria-label={t("common.actions")}
          aria-labelledby={undefined}
          className="max-h-(--radix-dropdown-menu-content-available-height) max-w-80 overflow-y-auto"
          onContextMenu={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (document.activeElement === document.body) from.current?.focus({ preventScroll: true });
          }}
        >
          {shown?.menu.map((group, i) => (
            // oxlint-disable-next-line react/no-array-index-key -- the groups of one opened menu never change.
            <Fragment key={i}>
              {i > 0 && <DropdownMenuSeparator />}
              {group.map(({ label, icon: Icon, onSelect, danger, disabled }) => (
                <DropdownMenuItem
                  key={label}
                  disabled={disabled}
                  variant={danger ? "danger" : "default"}
                  onSelect={onSelect}
                >
                  <Icon aria-hidden="true" />
                  <span className="min-w-0 truncate">{label}</span>
                </DropdownMenuItem>
              ))}
            </Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </ContextMenuContext.Provider>
  );
}
