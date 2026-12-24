// The Vault as a place to work in: folders at the start side, what is in one
// at the end side. A narrow page shows one of them at a time.
import {
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import {
  AppWindow,
  ArrowDown,
  ArrowDownAZ,
  ArrowUp,
  ArrowUpDown,
  Bookmark,
  BookmarkPlus,
  ChevronRight,
  Combine,
  CornerUpLeft,
  Ellipsis,
  ExternalLink,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Library,
  Link2,
  Link2Off,
  ListChecks,
  Lock,
  Pencil,
  Search,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import { copyText, useContextMenu, type Menu } from "@/components/ContextMenu";
import { Button, IconActionButton } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FilterPopover, type FilterConfig } from "@/components/ui/filter-popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { VirtualList } from "@/components/ui/virtual-list";
import { FolderIcon, VaultEmpty, VaultTabsPanel } from "@/components/VaultViews";
import { formatNumber } from "@/i18n/format";
import { cn } from "@/lib/utils";
import { duplicateGroups } from "@/vault/duplicates";
import type { VaultFolder } from "@/vault/types";
import {
  bookmarkPath,
  buildBookmarkTree,
  compareText,
  flattenTree,
  foldersFirst,
  itemOf,
  matchesTerms,
  nodeId,
  safeHref,
  searchTerms,
  type BookmarkNode,
} from "@/vault/view";
import { DeadLinks, Duplicates } from "./CleanUp";
import { useBookmarkEditor, type BookmarkEditor } from "./editor";
import type { HostedVaultSnapshot } from "./handoff";
import { useLinkCheck } from "./links";
import { isPage, SiteIcon, siteOf } from "./SiteIcon";
import { FolderPath, Pane, PaneBody } from "./ui";
import { useHostedVault } from "./vault";

type FolderNode = Extract<BookmarkNode, { kind: "folder" }>;
type Place = "before" | "into" | "after";

const FOLDER = "folder-";
const FOCUS = "outline-none focus-visible:shadow-[var(--xn-focus-ring)]";
const DROP_INTO = "bg-xn-accent-subtle shadow-[inset_0_0_0_2px_var(--xn-color-accent)]";
const DROP_LINE: Partial<Record<Place, string>> = {
  before: "shadow-[inset_0_2px_0_var(--xn-color-accent)]",
  after: "shadow-[inset_0_-2px_0_var(--xn-color-accent)]",
};

const isFolder = (node: BookmarkNode): node is FolderNode => node.kind === "folder";
const urlOf = (node: BookmarkNode) => (isFolder(node) ? "" : node.bookmark.url);

/** Dragging items from one part of the manager to another. */
interface Dragging {
  ids: ReadonlySet<string> | null;
  over: { id: string; place: Place } | null;
  start: (event: DragEvent, nodes: BookmarkNode[]) => void;
  end: () => void;
  /** Handlers of what takes the items. `placeAt` returns null where it doesn't. */
  target: (
    id: string,
    placeAt: (event: DragEvent) => Place | null,
    drop: (ids: string[], place: Place) => void,
  ) => {
    onDragOver: (event: DragEvent) => void;
    onDragLeave: () => void;
    onDrop: (event: DragEvent) => void;
  };
  /** The same for a folder that takes them inside. */
  into: (folderId: string) => ReturnType<Dragging["target"]>;
}

function useDragging(editor: BookmarkEditor): Dragging {
  const { t } = useTranslation();
  const [ids, setIds] = useState<ReadonlySet<string> | null>(null);
  const [over, setOver] = useState<Dragging["over"]>(null);
  const end = () => {
    setIds(null);
    setOver(null);
  };
  // A row that scrolled out of the list can't say that its drag ended.
  useEffect(() => {
    if (!ids) return;
    window.addEventListener("pointerdown", end);
    return () => window.removeEventListener("pointerdown", end);
  }, [ids]);
  const target: Dragging["target"] = (id, placeAt, drop) => ({
    onDragOver: (event) => {
      const place = ids && placeAt(event);
      if (!place) return setOver(null);
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (over?.id !== id || over.place !== place) setOver({ id, place });
    },
    onDragLeave: () => setOver((now) => (now?.id === id ? null : now)),
    onDrop: (event) => {
      const place = ids && placeAt(event);
      if (!place) return;
      event.preventDefault();
      drop([...ids], place);
      end();
    },
  });
  return {
    ids,
    over,
    start: (event, nodes) => {
      setIds(new Set(nodes.map(nodeId)));
      event.dataTransfer.effectAllowed = "copyMove";
      const urls = nodes.map(urlOf).filter(Boolean);
      event.dataTransfer.setData("text/plain", urls.join("\n"));
      event.dataTransfer.setData("text/uri-list", urls.join("\r\n"));
      if (nodes.length > 1) {
        const label = document.createElement("div");
        label.className =
          "fixed -top-20 rounded-xn-md border border-xn-accent bg-xn-surface-raised px-3 py-2 text-sm font-medium text-xn-text";
        label.textContent = t("hosted.vaultBridge.selected", { n: formatNumber(nodes.length) });
        document.body.append(label);
        event.dataTransfer.setDragImage(label, 0, 0);
        setTimeout(() => label.remove());
      }
    },
    end,
    target,
    into: (folderId) =>
      target(
        folderId,
        // A folder can't go into itself.
        () => (ids && !editor.withInside(ids).has(folderId) ? "into" : null),
        (moved) => editor.moveTo(moved, folderId, null),
      ),
  };
}

/** The view is in the address after its "#", which the browser never sends anywhere. */
function useView() {
  const [view = "", ...rest] = useRouterState({ select: (s) => s.location.hash }).split("&");
  const options = new URLSearchParams(rest.join("&"));
  const navigate = useNavigate();
  const go = (next: string, set: URLSearchParams) =>
    void navigate({
      to: "/vault" as never,
      hash: set.size > 0 ? `${next}&${set}` : next,
      hashScrollIntoView: false,
    });
  return {
    view,
    /** What the address says about the list. Never a search or a site: the browser keeps addresses in its history. */
    option: (name: Option) => options.get(name) ?? "",
    /** Another view keeps the sorting, not the filters. */
    show: (next: string) => go(next, new URLSearchParams(options.has("sort") ? { sort: options.get("sort")! } : {})),
    setOptions: (values: Partial<Record<Option, string>>) => {
      const set = new URLSearchParams(options);
      for (const [name, value] of Object.entries(values)) {
        if (value) set.set(name, value);
        else set.delete(name);
      }
      go(view, set);
    },
  };
}
type Option = "sort" | "type" | "device";
type View = ReturnType<typeof useView>;
/** An item to select in its folder, and when that was asked for. */
type Revealed = { item: string; at: number };

export function BookmarkManager({ snapshot }: { snapshot: HostedVaultSnapshot }) {
  const { t } = useTranslation();
  const { capabilities, deviceNames, lock } = useHostedVault();
  const editor = useBookmarkEditor(snapshot);
  const links = useLinkCheck(snapshot.bookmarks);
  const dragging = useDragging(editor);
  const address = useView();
  const { view } = address;
  const [revealed, setRevealed] = useState<Revealed | null>(null);
  const tree = useMemo(
    () => buildBookmarkTree(snapshot.folders, snapshot.bookmarks),
    [snapshot.folders, snapshot.bookmarks],
  );
  const nodes = useMemo(() => flattenTree(tree), [tree]);
  const duplicates = useMemo(
    () => duplicateGroups(nodes.flatMap((node) => (isFolder(node) ? [] : [node.bookmark]))),
    [nodes],
  );

  const show = (next: string) => {
    setRevealed(null);
    address.show(next);
  };
  const folders = nodes.filter(isFolder);
  // A folder that is gone gives its place to the first one.
  const shown =
    view === "tabs" || view === "duplicates" || view === "links" || view === "all"
      ? view
      : (folders.find(({ folder }) => FOLDER + folder.id === view) ?? folders[0] ?? "all");
  const onBack = () => show("");

  const nav = (id: string, icon: LucideIcon, label: string, count?: number) => (
    <NavItem icon={icon} label={label} count={count} current={shown === id} onClick={() => show(id)} />
  );

  return (
    <div data-fill="" className="@container h-full">
      <div className="flex h-full">
        <section
          aria-labelledby="vault-title"
          className={cn(
            "min-h-0 flex-col border-xn-border bg-xn-surface-subtle @xl:flex @xl:w-60 @xl:flex-none @xl:border-e @4xl:w-72",
            view === "" ? "flex w-full" : "hidden",
          )}
        >
          <div className="flex min-h-14 shrink-0 items-center gap-1 border-b border-xn-border-subtle ps-4 pe-2">
            <h1 id="vault-title" className="xn-page-title m-0 flex-1 text-xl">
              {t("hosted.nav.vault")}
            </h1>
            <IconActionButton label={t("layout.lockVault")} tone="ghost" onClick={lock}>
              <Lock aria-hidden="true" />
            </IconActionButton>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
            {nav("all", Library, t("hosted.vaultBridge.allBookmarks"), snapshot.bookmarks.length)}
            <FolderTree
              nodes={tree.filter(isFolder)}
              label={t("hosted.vaultBridge.folders")}
              shown={typeof shown === "string" ? null : shown.folder.id}
              onShow={(id) => show(FOLDER + id)}
              dragging={dragging}
              editor={editor}
            />
            <hr className="mx-2 my-2 border-0 border-t border-xn-border-subtle" />
            {capabilities.includes("tabs") && nav("tabs", AppWindow, t("vault.tabTabs"), snapshot.tabs.length)}
            {nav("duplicates", Combine, t("hosted.cleanUp.duplicates"), duplicates.length)}
            {nav(
              "links",
              Link2Off,
              t("hosted.cleanUp.links"),
              links.progress ? links.gone.length + links.unreachable.length : undefined,
            )}
          </div>
        </section>
        <div className={cn("min-h-0 min-w-0 flex-1 bg-xn-surface/60 @xl:flex", view === "" ? "hidden" : "flex")}>
          {shown === "tabs" ? (
            <TabsPane snapshot={snapshot} address={address} deviceNames={deviceNames} onBack={onBack} />
          ) : shown === "duplicates" ? (
            <Duplicates snapshot={snapshot} duplicates={duplicates} editor={editor} onBack={onBack} />
          ) : shown === "links" ? (
            <DeadLinks snapshot={snapshot} links={links} editor={editor} onBack={onBack} />
          ) : (
            <Contents
              // Another folder starts without a selection or a search, and so does an item shown in this one.
              key={`${typeof shown === "string" ? shown : shown.folder.id} ${revealed?.at}`}
              folder={typeof shown === "string" ? null : shown}
              address={address}
              nodes={nodes}
              revealed={revealed?.item ?? null}
              editor={editor}
              dragging={dragging}
              onBack={onBack}
              onShow={(folderId, item) => {
                setRevealed(item ? { item, at: Date.now() } : null);
                address.show(FOLDER + folderId);
              }}
            />
          )}
        </div>
      </div>
      {editor.dialogs}
    </div>
  );
}

function NavItem({
  icon: Icon,
  label,
  count,
  current,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  count?: number;
  current: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={current || undefined}
      onClick={onClick}
      className={cn(
        "flex h-9 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-xn-sm border-0 bg-transparent px-2 text-start text-sm text-xn-text-secondary hover:bg-xn-accent-subtle hover:text-xn-text [@media(pointer:coarse)]:h-11",
        FOCUS,
        current && "font-medium text-xn-text @xl:bg-xn-accent-subtle",
      )}
    >
      <Icon aria-hidden="true" className={cn("size-4 shrink-0", current ? "text-xn-accent" : "text-xn-text-muted")} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count !== undefined && <span className="text-xs text-xn-text-muted tabular-nums">{formatNumber(count)}</span>}
    </button>
  );
}

const bookmarksIn = (node: BookmarkNode): number =>
  isFolder(node) ? node.children.reduce((sum, child) => sum + bookmarksIn(child), 0) : 1;

/** What can be done with a folder from wherever it is shown. */
function useFolderActions(editor: BookmarkEditor) {
  const { t } = useTranslation();
  const { capabilities } = useHostedVault();
  const canEdit = capabilities.includes("edit");
  const sortable = ({ children }: FolderNode) => canEdit && children.length > 1;
  return {
    canEdit,
    add: ({ folder }: FolderNode): Menu[number] => [
      canEdit && {
        label: t("hosted.vaultBridge.addBookmark"),
        icon: BookmarkPlus,
        onSelect: () => editor.createBookmark(folder.id),
      },
      canEdit && {
        label: t("hosted.vaultBridge.addFolder"),
        icon: FolderPlus,
        onSelect: () => editor.createFolder(folder.id),
      },
    ],
    change: (node: FolderNode): Menu[number] => [
      canEdit &&
        !node.folder.builtIn && {
          label: t("hosted.vaultBridge.renameFolderTitle"),
          icon: Pencil,
          onSelect: () => editor.renameFolder(node.folder),
        },
      canEdit &&
        !node.folder.builtIn && {
          label: t("hosted.vaultBridge.moveTo"),
          icon: FolderInput,
          onSelect: () => editor.move([node.folder.id]),
        },
      sortable(node) && {
        label: t("hosted.vaultBridge.sortByName"),
        icon: ArrowDownAZ,
        onSelect: () => editor.sort(node),
      },
    ],
    remove: ({ folder }: FolderNode): Menu[number] => [
      canEdit &&
        !folder.builtIn && {
          label: t("common.delete"),
          icon: Trash2,
          danger: true,
          onSelect: () => editor.remove([folder.id]),
        },
    ],
  };
}

function FolderTree({
  nodes,
  label,
  depth = 0,
  ...shared
}: {
  nodes: FolderNode[];
  label: string;
  depth?: number;
  shown: string | null;
  onShow: (id: string) => void;
  dragging: Dragging;
  editor: BookmarkEditor;
}) {
  return (
    <ul aria-label={label} className="m-0 list-none p-0">
      {nodes.map((node) => (
        <TreeFolder key={node.folder.id} node={node} depth={depth} {...shared} />
      ))}
    </ul>
  );
}

function TreeFolder({
  node,
  depth,
  ...shared
}: {
  node: FolderNode;
  depth: number;
  shown: string | null;
  onShow: (id: string) => void;
  dragging: Dragging;
  editor: BookmarkEditor;
}) {
  const { t } = useTranslation();
  const { shown, onShow, dragging, editor } = shared;
  const openMenu = useContextMenu();
  const actions = useFolderActions(editor);
  const { folder } = node;
  const inside = node.children.filter(isFolder);
  // Folders are open until the person closes them; the one shown is never out of sight.
  const holdsShown = useMemo(
    () => flattenTree(node.children).some((child) => isFolder(child) && child.folder.id === shown),
    [node, shown],
  );
  const [closed, setClosed] = useState(depth > 1);
  const open = holdsShown || !closed;
  const title = folder.title || t("vault.untitled");
  const current = shown === folder.id;
  return (
    <li>
      <div
        className={cn(
          "flex items-center rounded-xn-sm hover:bg-xn-accent-subtle",
          current && "@xl:bg-xn-accent-subtle",
          dragging.over?.id === folder.id && dragging.over.place === "into" && DROP_INTO,
        )}
        style={{ paddingInlineStart: `${depth}rem` }}
        {...dragging.into(folder.id)}
        draggable={actions.canEdit && !folder.builtIn}
        onDragStart={(event) => dragging.start(event, [node])}
        onDragEnd={dragging.end}
        onContextMenu={(event) =>
          openMenu(event, [
            [{ label: t("hosted.vaultBridge.open"), icon: FolderOpen, onSelect: () => onShow(folder.id) }],
            actions.add(node),
            actions.change(node),
            actions.remove(node),
          ])
        }
      >
        {inside.length > 0 ? (
          <button
            type="button"
            aria-expanded={open}
            aria-label={t("hosted.vaultBridge.toggleFolder", { title })}
            onClick={() => setClosed(open)}
            className={cn(
              "flex h-9 w-6 shrink-0 cursor-pointer items-center justify-center rounded-xn-sm border-0 bg-transparent p-0 text-xn-text-muted hover:text-xn-text [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11",
              FOCUS,
            )}
          >
            <ChevronRight
              aria-hidden="true"
              className={cn(
                "size-3.5 transition-transform motion-reduce:transition-none",
                open ? "rotate-90" : "rtl:rotate-180",
              )}
            />
          </button>
        ) : (
          <span className="w-6 shrink-0 [@media(pointer:coarse)]:w-11" />
        )}
        <button
          type="button"
          aria-current={current || undefined}
          onClick={() => onShow(folder.id)}
          className={cn(
            "flex h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-xn-sm border-0 bg-transparent ps-0.5 pe-2 text-start text-sm text-xn-text-secondary hover:text-xn-text [@media(pointer:coarse)]:h-11",
            FOCUS,
            current && "font-medium text-xn-text",
          )}
        >
          <FolderIcon open={current} className="size-4" />
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <span className="text-xs text-xn-text-muted tabular-nums">{formatNumber(bookmarksIn(node))}</span>
        </button>
      </div>
      {open && inside.length > 0 && <FolderTree nodes={inside} label={title} depth={depth + 1} {...shared} />}
    </li>
  );
}

function TabsPane({
  snapshot,
  address,
  deviceNames,
  onBack,
}: {
  snapshot: HostedVaultSnapshot;
  address: View;
  deviceNames: Map<string, string>;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const terms = useMemo(() => searchTerms(deferred), [deferred]);
  const devices = [...new Set(snapshot.tabs.map(({ deviceId }) => deviceId))];
  const device = devices.find((id) => id === address.option("device")) ?? "";
  const filters: FilterConfig = {
    search: query,
    searchPlaceholder: t("vault.searchPlaceholder"),
    onSearchChange: setQuery,
    facets: [
      {
        id: "device",
        label: t("restore.device"),
        value: device,
        options: devices.map((id) => ({
          value: id,
          label: deviceNames.get(id) ?? t("vault.unknownDevice", { id: id.slice(0, 8) }),
        })),
        onChange: (next) => address.setOptions({ device: next }),
      },
    ],
    onClearAll: () => {
      setQuery("");
      address.setOptions({ device: "" });
    },
  };
  return (
    <Pane
      title={t("vault.tabTabs")}
      onBack={onBack}
      filters={filters}
      actions={<FilterPopover tone="ghost" chips={false} config={filters} />}
    >
      <PaneBody>
        <VaultTabsPanel
          data={device ? { ...snapshot, tabs: snapshot.tabs.filter((tab) => tab.deviceId === device) } : snapshot}
          terms={terms}
          deviceNames={deviceNames}
          renderIcon={(tab) => <SiteIcon url={tab.url} />}
        />
      </PaneBody>
    </Pane>
  );
}

/** A click that is for a button of the row, not for the row. */
const onButton = ({ target }: MouseEvent) => (target as Element).closest("button") !== null;

const Cell = ({ className, children }: { className: string; children: ReactNode }) => (
  // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a virtual list's rows can't be table rows.
  <span role="gridcell" className={className}>
    {children}
  </span>
);

/** How the rows are sorted, with "-" before what goes from Z to A. */
const SORTS = ["name", "-name", "site", "-site"] as const;

function Contents({
  folder,
  address,
  nodes,
  revealed,
  editor,
  dragging,
  onBack,
  onShow,
}: {
  /** Null for the bookmarks of all folders. */
  folder: FolderNode | null;
  address: View;
  /** Everything there is, from top to bottom. */
  nodes: BookmarkNode[];
  revealed: string | null;
  editor: BookmarkEditor;
  dragging: Dragging;
  onBack: () => void;
  onShow: (folderId: string, item?: string) => void;
}) {
  const { t } = useTranslation();
  const openMenu = useContextMenu();
  const actions = useFolderActions(editor);
  const { canEdit } = actions;
  const gridId = useId();
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const [site, setSite] = useState("");
  const sort = SORTS.find((known) => known === address.option("sort")) ?? "";
  const type = (["folders", "bookmarks"] as const).find((known) => known === address.option("type")) ?? "";
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set(revealed ? [revealed] : []));
  const [active, setActive] = useState<string | null>(revealed);
  const anchor = useRef<string | null>(revealed);
  const typed = useRef({ text: "", at: 0 });

  const folderById = useMemo(
    () => new Map<string, VaultFolder>(nodes.filter(isFolder).map((node) => [node.folder.id, node.folder])),
    [nodes],
  );
  const nameOf = (node: BookmarkNode) => itemOf(node).title || urlOf(node) || t("vault.untitled");
  const terms = useMemo(() => searchTerms(deferred), [deferred]);
  const found = useMemo(
    () =>
      // A search looks in every folder.
      terms.length > 0
        ? nodes.filter((node) => matchesTerms(terms, itemOf(node).title, urlOf(node)))
        : (folder?.children ?? nodes.filter((node) => !isFolder(node))),
    [nodes, folder, terms],
  );
  const rows = useMemo(() => {
    const kept = found.filter(
      (node) =>
        (!type || isFolder(node) === (type === "folders")) &&
        (!site || (!isFolder(node) && siteOf(node.bookmark.url) === site)),
    );
    const key = (node: BookmarkNode) => (sort.endsWith("site") ? siteOf(urlOf(node)) : itemOf(node).title);
    const way = sort.startsWith("-") ? -1 : 1;
    return kept.sort((a, b) => foldersFirst(a, b) || (sort ? way * compareText(key(a), key(b)) : 0));
  }, [found, type, site, sort]);
  const sites = useMemo(
    () =>
      [...new Set([...(site ? [site] : []), ...found.map(urlOf).filter(isPage).map(siteOf)])]
        .sort(compareText)
        .map((value) => ({ value, label: value })),
    [found, site],
  );
  const filters: FilterConfig = {
    search: query,
    searchPlaceholder: t("vault.searchPlaceholder"),
    onSearchChange: setQuery,
    facets: [
      // All bookmarks has no folders among them until a search finds some.
      (folder !== null || terms.length > 0) && {
        id: "type",
        label: t("hosted.vaultBridge.type"),
        value: type,
        options: [
          { value: "folders", label: t("hosted.vaultBridge.folders") },
          { value: "bookmarks", label: t("vault.tabBookmarks") },
        ],
        onChange: (next: string) => address.setOptions({ type: next }),
      },
      {
        id: "site",
        label: t("hosted.vaultBridge.site"),
        value: site,
        options: sites,
        onChange: setSite,
      },
    ].filter((facet) => facet !== false),
    onClearAll: () => {
      setQuery("");
      setSite("");
      address.setOptions({ type: "" });
    },
  };
  const filtered = terms.length > 0 || type !== "" || site !== "";

  const order = rows.map(nodeId);
  const chosen = rows.filter((node) => selected.has(nodeId(node)));
  const ids = chosen.map(nodeId);
  const one = chosen.length === 1 ? chosen[0] : null;
  const activeIndex = active === null ? -1 : order.indexOf(active);
  /** Whether the rows are in the folder's own order, folders first, which can then be changed. */
  const arranged = canEdit && folder !== null && !sort && !filtered;
  /** What items go before in the folder to be beside this one. Between folders there can be bookmarks not seen there. */
  const beside = (node: BookmarkNode, place: "before" | "after", moved: string[]) => {
    if (place === "before") return nodeId(node);
    const inFolder = folder!.children.map(nodeId);
    return inFolder.slice(inFolder.indexOf(nodeId(node)) + 1).find((id) => !moved.includes(id)) ?? null;
  };
  /** Rows from several folders say which one they are in. */
  const mixed = folder === null || terms.length > 0;
  const whereIs = (node: BookmarkNode) => <FolderPath path={bookmarkPath(itemOf(node), folderById)} />;

  function select(id: string, how: "only" | "toggle" | "range") {
    const from = anchor.current === null ? -1 : order.indexOf(anchor.current);
    setActive(id);
    if (how === "range" && from >= 0) {
      const to = order.indexOf(id);
      setSelected(new Set(order.slice(Math.min(from, to), Math.max(from, to) + 1)));
      return;
    }
    anchor.current = id;
    if (how === "only") return setSelected(new Set([id]));
    setSelected((now) => {
      const next = new Set(now);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function open(node: BookmarkNode) {
    if (isFolder(node)) return onShow(node.folder.id);
    const href = safeHref(node.bookmark.url);
    if (href) window.open(href, "_blank", "noopener");
  }

  const clear = () => setSelected(new Set());
  const selectAll = () => setSelected(new Set(order));
  const edit = (node: BookmarkNode) =>
    isFolder(node) ? editor.renameFolder(node.folder) : editor.editBookmark(node.bookmark);
  const copy = (which: BookmarkNode[]) => {
    const urls = which.map(urlOf).filter(Boolean);
    if (urls.length > 0) void copyText(urls.join("\n"), t("layout.copied"));
  };

  const editable = (which: BookmarkNode[]) =>
    canEdit && which.length > 0 && !which.some((node) => isFolder(node) && node.folder.builtIn);

  /** Moves these one place up or down among the folder's items. Null where they can't go. */
  function shift(which: BookmarkNode[], by: -1 | 1): (() => void) | null {
    if (!arranged || !editable(which)) return null;
    const these = which.map(nodeId);
    const next = rows[by < 0 ? order.indexOf(these[0]) - 1 : order.indexOf(these.at(-1)!) + 1];
    if (!next || which.some((node) => isFolder(node) !== isFolder(next))) return null;
    return () => editor.moveTo(these, folder.folder.id, beside(next, by < 0 ? "before" : "after", these));
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.target !== event.currentTarget) return;
    const mod = event.metaKey || event.ctrlKey;
    const go = (to: number) => {
      const id = order[Math.max(0, Math.min(order.length - 1, to))];
      if (id) select(id, event.shiftKey ? "range" : "only");
    };
    const { key } = event;
    if (event.altKey && (key === "ArrowUp" || key === "ArrowDown")) shift(chosen, key === "ArrowUp" ? -1 : 1)?.();
    else if (key === "ArrowDown") go(activeIndex + 1);
    else if (key === "ArrowUp") go(activeIndex < 0 ? order.length - 1 : activeIndex - 1);
    else if (key === "Home") go(0);
    else if (key === "End") go(order.length - 1);
    else if (key === "Enter" && activeIndex >= 0) open(rows[activeIndex]);
    else if (key === " " && active) select(active, "toggle");
    else if (key === "F2" && one && editable(chosen)) edit(one);
    else if ((key === "Delete" || key === "Backspace") && editable(chosen)) editor.remove(ids, clear);
    else if (key === "Escape" && ids.length > 0) clear();
    else if (mod && key.toLowerCase() === "a") selectAll();
    else if (mod && key.toLowerCase() === "c" && ids.length > 0) copy(chosen);
    else if (!mod && !event.altKey && key.length === 1 && key !== " ") {
      // Typing goes to the next name that starts with it.
      const { text, at } = typed.current;
      typed.current = {
        text: (event.timeStamp - at < 700 ? text : "") + key.toLocaleLowerCase(),
        at: event.timeStamp,
      };
      const start = typed.current.text.length > 1 ? Math.max(0, activeIndex) : activeIndex + 1;
      const match = [...rows.slice(start), ...rows.slice(0, start)].find((node) =>
        nameOf(node).toLocaleLowerCase().startsWith(typed.current.text),
      );
      if (match) select(nodeId(match), "only");
    } else return;
    event.preventDefault();
  }

  /** What can be done with these rows, or with the folder when there are none. */
  function menuFor(which: BookmarkNode[]): Menu {
    const [first] = which;
    const only = which.length === 1 ? first : null;
    const these = which.map(nodeId);
    const all: Menu[number] = [
      rows.length > 0 && { label: t("hosted.vaultBridge.selectAll"), icon: ListChecks, onSelect: selectAll },
    ];
    if (which.length === 0) return folder ? [actions.add(folder), all, actions.change(folder)] : [all];
    const parent = only && itemOf(only).parent;
    const openIt: Menu[number] = [
      only && {
        label: t(isFolder(only) ? "hosted.vaultBridge.open" : "layout.openInNewTab"),
        icon: isFolder(only) ? FolderOpen : ExternalLink,
        disabled: !isFolder(only) && !safeHref(only.bookmark.url),
        onSelect: () => open(only),
      },
      mixed &&
        only &&
        parent !== null && {
          label: t("hosted.vaultBridge.showInFolder"),
          icon: CornerUpLeft,
          onSelect: () => onShow(parent, nodeId(only)),
        },
      which.some(urlOf) && {
        label: t(only ? "layout.copyLink" : "hosted.vaultBridge.copyLinks"),
        icon: Link2,
        onSelect: () => copy(which),
      },
    ];
    const movable = editable(which);
    // The way to order things without a mouse to drag them or a keyboard.
    const places: Menu[number] =
      arranged && movable
        ? ([-1, 1] as const).map((by) => {
            const go = shift(which, by);
            return {
              label: t(by < 0 ? "hosted.vaultBridge.moveUp" : "hosted.vaultBridge.moveDown"),
              icon: by < 0 ? ArrowUp : ArrowDown,
              disabled: !go,
              onSelect: () => go?.(),
            };
          })
        : [];
    if (only && isFolder(only)) return [openIt, actions.add(only), actions.change(only), places, actions.remove(only)];
    return [
      openIt,
      [
        movable &&
          only && { label: t("hosted.vaultBridge.editBookmarkTitle"), icon: Pencil, onSelect: () => edit(only) },
        movable && { label: t("hosted.vaultBridge.moveTo"), icon: FolderInput, onSelect: () => editor.move(these) },
      ],
      places,
      [
        movable && {
          label: t("common.delete"),
          icon: Trash2,
          danger: true,
          onSelect: () => editor.remove(these, clear),
        },
      ],
    ];
  }

  /** A menu is for the selection, or for the row it was opened on when that isn't in it. */
  function openRowMenu(event: MouseEvent, node: BookmarkNode) {
    const inSelection = selected.has(nodeId(node));
    if (!inSelection) select(nodeId(node), "only");
    event.stopPropagation();
    openMenu(event, menuFor(inSelection ? chosen : [node]));
  }

  const placeOn = (node: BookmarkNode) => (event: DragEvent) => {
    const id = nodeId(node);
    if (!dragging.ids || dragging.ids.has(id)) return null;
    const box = event.currentTarget.getBoundingClientRect();
    const at = (event.clientY - box.top) / box.height;
    const takes = isFolder(node) && !editor.withInside(dragging.ids).has(id);
    const orders =
      arranged &&
      // Folders stay above the bookmarks.
      !nodes.some((other) => dragging.ids?.has(nodeId(other)) && isFolder(other) !== isFolder(node)) &&
      // The folder shown can't go beside its own items.
      !editor.withInside(dragging.ids).has(folder.folder.id);
    if (takes && (!orders || (at > 0.25 && at < 0.75))) return "into";
    if (!orders) return null;
    return at < 0.5 ? "before" : "after";
  };
  const dropOn = (node: BookmarkNode) => (moved: string[], place: Place) => {
    if (place === "into") return editor.moveTo(moved, nodeId(node), null);
    editor.moveTo(moved, folder!.folder.id, beside(node, place, moved));
  };

  const sortButton = (by: "name" | "site", label: string) => {
    const on = sort.endsWith(by);
    return (
      <button
        type="button"
        aria-pressed={on}
        onClick={() => address.setOptions({ sort: !on ? by : sort === by ? `-${by}` : "" })}
        className={cn(
          "flex h-9 cursor-pointer items-center gap-1 rounded-xn-sm border-0 bg-transparent px-1 text-xs font-medium text-xn-text-muted hover:text-xn-text [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:min-w-11",
          FOCUS,
          on && "text-xn-text",
        )}
      >
        {label}
        {on &&
          (sort.startsWith("-") ? (
            <ArrowUp aria-hidden="true" className="size-3.5" />
          ) : (
            <ArrowDown aria-hidden="true" className="size-3.5" />
          ))}
      </button>
    );
  };

  const path: FolderNode[] = [];
  for (let at = folder; at; at = nodes.find((n): n is FolderNode => nodeId(n) === at!.folder.parent) ?? null)
    path.unshift(at);

  const title: ReactNode =
    ids.length > 0 ? (
      <div className="flex items-center gap-1">
        <IconActionButton label={t("common.clear")} tone="ghost" size="icon-sm" onClick={clear}>
          <X aria-hidden="true" />
        </IconActionButton>
        <span className="truncate text-sm font-medium text-xn-text tabular-nums" aria-live="polite">
          {t("hosted.vaultBridge.selected", { n: formatNumber(ids.length) })}
        </span>
      </div>
    ) : folder === null ? (
      t("hosted.vaultBridge.allBookmarks")
    ) : (
      <h2 className="m-0 flex min-w-0 items-center font-sans text-base">
        {path.map((step, i) => {
          const last = i === path.length - 1;
          const name = step.folder.title || t("vault.untitled");
          return (
            <span
              key={step.folder.id}
              className={cn("items-center", last ? "flex min-w-0" : "hidden min-w-0 shrink-[3] @xl:flex")}
            >
              {last ? (
                <span className="truncate px-1.5 font-semibold text-xn-text">{name}</span>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => onShow(step.folder.id)}
                    className={cn(
                      "h-8 min-w-0 cursor-pointer truncate rounded-xn-sm border-0 bg-transparent px-1.5 text-sm font-normal text-xn-text-secondary hover:bg-xn-accent-subtle hover:text-xn-text",
                      FOCUS,
                      dragging.over?.id === step.folder.id && DROP_INTO,
                    )}
                    {...dragging.into(step.folder.id)}
                  >
                    {name}
                  </button>
                  <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-xn-text-muted rtl:rotate-180" />
                </>
              )}
            </span>
          );
        })}
      </h2>
    );

  const toolbar =
    ids.length > 0 ? (
      <>
        {one && editable(chosen) && (
          <IconActionButton
            label={t(isFolder(one) ? "hosted.vaultBridge.renameFolderTitle" : "hosted.vaultBridge.editBookmarkTitle")}
            tone="ghost"
            onClick={() => edit(one)}
          >
            <Pencil aria-hidden="true" />
          </IconActionButton>
        )}
        {chosen.some(urlOf) && (
          <IconActionButton
            label={t(one ? "layout.copyLink" : "hosted.vaultBridge.copyLinks")}
            tone="ghost"
            onClick={() => copy(chosen)}
          >
            <Link2 aria-hidden="true" />
          </IconActionButton>
        )}
        {editable(chosen) && (
          <>
            <IconActionButton
              label={t("hosted.vaultBridge.moveTo")}
              tone="ghost"
              tooltipAlign="end"
              onClick={() => editor.move(ids)}
            >
              <FolderInput aria-hidden="true" />
            </IconActionButton>
            <IconActionButton
              label={t("common.delete")}
              tone="danger"
              tooltipAlign="end"
              onClick={() => editor.remove(ids, clear)}
            >
              <Trash2 aria-hidden="true" />
            </IconActionButton>
          </>
        )}
      </>
    ) : (
      <>
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <Button variant="icon-ghost" size="icon" aria-label={t("hosted.vaultBridge.sort")}>
                  <ArrowUpDown aria-hidden="true" className={cn(sort && "text-xn-accent")} />
                </Button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent>{t("hosted.vaultBridge.sort")}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end">
            <DropdownMenuRadioGroup value={sort} onValueChange={(next) => address.setOptions({ sort: next })}>
              <DropdownMenuRadioItem value="">{t("hosted.vaultBridge.ownOrder")}</DropdownMenuRadioItem>
              {SORTS.map((value) => (
                <DropdownMenuRadioItem key={value} value={value}>
                  {t(value.startsWith("-") ? "hosted.vaultBridge.descending" : "hosted.vaultBridge.ascending", {
                    by: t(value.endsWith("site") ? "hosted.vaultBridge.site" : "hosted.vaultBridge.titleLabel"),
                  })}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <FilterPopover tone="ghost" chips={false} config={filters} />
        {canEdit && (
          <IconActionButton
            label={t("hosted.vaultBridge.addBookmark")}
            tone="ghost"
            // A folder's menu has it too, for a page without room.
            className={cn(folder && "hidden @xl:inline-flex")}
            tooltipAlign="end"
            onClick={() => editor.createBookmark(folder?.folder.id)}
          >
            <BookmarkPlus aria-hidden="true" />
          </IconActionButton>
        )}
        {folder && canEdit && (
          <IconActionButton
            label={t("hosted.vaultBridge.addFolder")}
            tone="ghost"
            className="hidden @xl:inline-flex"
            tooltipAlign="end"
            onClick={() => editor.createFolder(folder.folder.id)}
          >
            <FolderPlus aria-hidden="true" />
          </IconActionButton>
        )}
        {folder && canEdit && (
          <IconActionButton
            label={t("hosted.vaultBridge.folderMenu")}
            tone="ghost"
            tooltipAlign="end"
            aria-haspopup="menu"
            onClick={(event) => openMenu(event, [...menuFor([]), actions.remove(folder)])}
          >
            <Ellipsis aria-hidden="true" />
          </IconActionButton>
        )}
      </>
    );

  const all = rows.length > 0 && ids.length === rows.length;
  return (
    <Pane title={title} onBack={ids.length > 0 ? undefined : onBack} actions={toolbar} filters={filters}>
      {rows.length === 0 ? (
        <div
          className="flex flex-1 flex-col justify-center"
          {...(folder && dragging.into(folder.folder.id))}
          onContextMenu={(event) => openMenu(event, menuFor([]))}
        >
          {filtered ? (
            <VaultEmpty text={t("vault.noResults")} icon={<Search aria-hidden="true" />} />
          ) : (
            <VaultEmpty
              text={t(folder ? "hosted.vaultBridge.emptyFolder" : "vault.noBookmarks")}
              icon={folder ? <FolderOpen aria-hidden="true" /> : <Bookmark aria-hidden="true" />}
            />
          )}
        </div>
      ) : (
        <>
          <div className="flex shrink-0 items-center gap-3 border-b border-xn-border bg-xn-surface-subtle px-4">
            <Checkbox
              aria-label={t("hosted.vaultBridge.selectAll")}
              checked={all ? true : ids.length > 0 ? "indeterminate" : false}
              onCheckedChange={() => (all ? clear() : selectAll())}
            />
            <div className="flex-1 ps-6">{sortButton("name", t("hosted.vaultBridge.titleLabel"))}</div>
            <div className="hidden w-48 @3xl:block">
              {mixed ? (
                <span className="px-1 text-xs font-medium text-xn-text-muted">
                  {t("hosted.vaultBridge.folderLabel")}
                </span>
              ) : (
                sortButton("site", t("hosted.vaultBridge.site"))
              )}
            </div>
            <span className="w-18 [@media(pointer:coarse)]:w-11" />
          </div>
          <VirtualList
            items={rows}
            estimateSize={44}
            getItemKey={nodeId}
            className="min-h-0 flex-1 overscroll-contain rounded-none border-0 bg-transparent outline-none focus-visible:rounded-none focus-visible:shadow-none"
            activeIndex={activeIndex}
            boxProps={{
              id: gridId,
              role: "grid",
              tabIndex: 0,
              "aria-label": folder?.folder.title || t("hosted.vaultBridge.allBookmarks"),
              "aria-multiselectable": true,
              "aria-rowcount": rows.length,
              "aria-activedescendant": activeIndex >= 0 ? `${gridId}-${activeIndex}` : undefined,
              onKeyDown,
              onClick: (event) => event.target === event.currentTarget && clear(),
              onContextMenu: (event) => {
                // The keyboard's menu key is for the row it is on.
                const row = event.button !== 2 && document.getElementById(`${gridId}-${activeIndex}`);
                if (row && event.target === event.currentTarget) {
                  const { left, bottom } = row.getBoundingClientRect();
                  event.clientX = left + 48;
                  event.clientY = bottom;
                }
                openMenu(event, menuFor(row ? chosen : []));
              },
            }}
            rowProps={(node, index) => {
              const id = nodeId(node);
              const picked = selected.has(id);
              const over = dragging.over?.id === id ? dragging.over.place : null;
              return {
                id: `${gridId}-${index}`,
                role: "row",
                "aria-rowindex": index + 1,
                "aria-selected": picked,
                draggable: canEdit && !(isFolder(node) && node.folder.builtIn),
                className: cn(
                  "group select-none border-t-0! hover:bg-xn-surface-raised",
                  index % 2 === 1 && !picked && "bg-xn-surface-subtle/60",
                  picked &&
                    "bg-xn-accent-subtle shadow-[inset_3px_0_0_var(--xn-color-accent)] hover:bg-xn-accent-subtle rtl:shadow-[inset_-3px_0_0_var(--xn-color-accent)]",
                  active === id && "in-focus-visible:shadow-[inset_0_0_0_2px_var(--xn-color-accent)]",
                  dragging.ids?.has(id) && "opacity-50",
                  over && (over === "into" ? DROP_INTO : DROP_LINE[over]),
                ),
                ...dragging.target(id, placeOn(node), dropOn(node)),
                onDragStart: (event) => {
                  if (!picked) select(id, "only");
                  dragging.start(event, picked ? chosen : [node]);
                },
                onDragEnd: dragging.end,
                onClick: (event) => {
                  if (onButton(event)) return;
                  const { pointerType } = event.nativeEvent as PointerEvent;
                  if (event.shiftKey) select(id, "range");
                  else if (event.metaKey || event.ctrlKey) select(id, "toggle");
                  else if (pointerType !== "touch") select(id, "only");
                  else if (ids.length > 0) select(id, "toggle");
                  else open(node);
                },
                onDoubleClick: (event) =>
                  (event.nativeEvent as PointerEvent).pointerType !== "touch" &&
                  !event.shiftKey &&
                  !onButton(event) &&
                  open(node),
                onContextMenu: (event) => openRowMenu(event, node),
              };
            }}
            renderItem={(node) => {
              const id = nodeId(node);
              const name = nameOf(node);
              const site = isFolder(node) ? null : siteOf(node.bookmark.url);
              const second = mixed ? whereIs(node) : site;
              return (
                <div role="presentation" className="flex min-h-11 items-center gap-3 px-4">
                  <Cell className="flex items-center">
                    <Checkbox
                      tabIndex={-1}
                      aria-label={t("hosted.vaultBridge.select", { title: name })}
                      checked={selected.has(id)}
                      onClick={(event) => {
                        event.preventDefault();
                        select(id, event.shiftKey ? "range" : "toggle");
                      }}
                    />
                  </Cell>
                  <Cell className="flex min-w-0 flex-1 items-center gap-2 py-1">
                    {isFolder(node) ? <FolderIcon className="size-5" /> : <SiteIcon url={node.bookmark.url} />}
                    <span className="min-w-0">
                      <span
                        className="block truncate text-sm font-medium text-xn-text"
                        title={isFolder(node) ? undefined : `${name}\n${node.bookmark.url}`}
                      >
                        {name}
                      </span>
                      <span className="block truncate text-xs text-xn-text-muted @3xl:hidden">{second}</span>
                    </span>
                  </Cell>
                  <Cell className="hidden w-48 truncate px-1 text-sm text-xn-text-muted @3xl:block">{second}</Cell>
                  <Cell className="flex w-18 shrink-0 justify-end gap-1 opacity-0 group-hover:opacity-100 group-aria-selected:opacity-100 focus-within:opacity-100 [@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:opacity-100">
                    <IconActionButton
                      label={t("hosted.vaultBridge.openItem", { title: name })}
                      tone="ghost"
                      size="icon-sm"
                      tabIndex={-1}
                      className="[@media(pointer:coarse)]:hidden"
                      onClick={() => open(node)}
                    >
                      {isFolder(node) ? <FolderOpen aria-hidden="true" /> : <ExternalLink aria-hidden="true" />}
                    </IconActionButton>
                    <IconActionButton
                      label={t("hosted.vaultBridge.more", { title: name })}
                      tone="ghost"
                      size="icon-sm"
                      tooltipAlign="end"
                      tabIndex={-1}
                      aria-haspopup="menu"
                      onClick={(event) => openRowMenu(event, node)}
                    >
                      <Ellipsis aria-hidden="true" />
                    </IconActionButton>
                  </Cell>
                </div>
              );
            }}
          />
        </>
      )}
    </Pane>
  );
}
