// Shared pure Vault views used by both the self-hosted dashboard and the
// extension-backed hosted Account portal. Contains zero crypto imports so the
// hosted build never bundles key code.
import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AppWindow, Bookmark, ChevronRight, Folder, FolderOpen, Laptop, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Empty as EmptyState, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { VirtualList } from "@/components/ui/virtual-list";
import { formatNumber } from "@/i18n/format";
import { cn } from "@/lib/utils";
import type { VaultBookmark, VaultData, VaultFolder, VaultTab } from "@/vault/types";
import {
  pathText,
  bookmarkPath,
  buildBookmarkTree,
  filterBookmarks,
  groupTabs,
  safeHref,
  type BookmarkNode,
} from "@/vault/view";

const PAGE_SIZE = 200;
const OPEN_TOP_LEVEL_FOLDERS = 3;

export function VaultEntry({
  title,
  url,
  meta,
  icon,
}: {
  title: string;
  url: string;
  meta?: string;
  /** Of its site, before the text. */
  icon?: ReactNode;
}) {
  const { t } = useTranslation();
  const href = safeHref(url);
  const label = title || url || t("vault.untitled");
  const text = (
    <div data-xn-row-main="">
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          data-xn-link=""
          data-xn-row-title=""
          className="truncate"
        >
          {label}
        </a>
      ) : (
        <span data-xn-row-title="" className="truncate">
          {label}
        </span>
      )}
      <div data-xn-row-meta="ltr" className="truncate">
        {url}
      </div>
      {meta && (
        <div data-xn-row-meta="" className="truncate">
          {meta}
        </div>
      )}
    </div>
  );
  if (!icon) return text;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      {icon}
      {text}
    </div>
  );
}

/** Folders look like folders wherever they are. */
export function FolderIcon({ open = false, className }: { open?: boolean; className?: string }) {
  const Icon = open ? FolderOpen : Folder;
  return <Icon aria-hidden="true" className={cn("shrink-0 fill-xn-warning/25 text-xn-warning", className)} />;
}

export function VaultEmpty({ text, icon }: { text: string; icon?: ReactNode }) {
  return (
    <EmptyState>
      {icon && <EmptyMedia>{icon}</EmptyMedia>}
      <EmptyDescription>{text}</EmptyDescription>
    </EmptyState>
  );
}

function ShowMore({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
  const { t } = useTranslation();
  if (shown >= total) return null;
  return (
    <div className="border-t border-xn-border-subtle py-3 text-center">
      <Button variant="secondary" onClick={onMore}>
        {t("vault.showMore")} ({formatNumber(total - shown)})
      </Button>
    </div>
  );
}

function FolderNode({
  node,
  depth,
  position,
}: {
  node: Extract<BookmarkNode, { kind: "folder" }>;
  depth: number;
  position: number;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(depth === 0 && position < OPEN_TOP_LEVEL_FOLDERS);
  return (
    <li className="border-t border-xn-border-subtle first:border-t-0">
      <Collapsible open={open} onOpenChange={setOpen}>
        <div
          className="flex min-h-10 items-center gap-1 pe-2 transition-colors hover:bg-xn-surface-glass [@media(pointer:coarse)]:min-h-11"
          style={{ paddingInlineStart: `${0.75 + depth * 1.25}rem` }}
        >
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2 py-2 text-start text-sm font-medium text-xn-text focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)] [@media(pointer:coarse)]:min-h-11"
            >
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  "h-4 w-4 shrink-0 text-xn-text-muted transition-transform duration-150 motion-reduce:transition-none rtl:rotate-180",
                  open && "rotate-90 rtl:rotate-90",
                )}
              />
              <FolderIcon open={open} className="size-4" />
              <span className="min-w-0 flex-1 truncate">{node.folder.title || t("vault.untitled")}</span>
              <Badge tone="neutral" className="tabular-nums">
                {formatNumber(node.children.length)}
              </Badge>
            </button>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent>{open && <Tree nodes={node.children} depth={depth + 1} />}</CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function Tree({ nodes, depth }: { nodes: BookmarkNode[]; depth: number }) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  return (
    <>
      <ul data-xn-list="">
        {nodes.slice(0, limit).map((node, index) =>
          node.kind === "folder" ? (
            <FolderNode key={node.folder.id} node={node} depth={depth} position={index} />
          ) : (
            <li
              key={node.bookmark.id}
              data-xn-row="interactive"
              style={{ paddingInlineStart: `${0.75 + depth * 1.25 + 1.25}rem` }}
            >
              <VaultEntry title={node.bookmark.title} url={node.bookmark.url} />
            </li>
          ),
        )}
      </ul>
      <ShowMore shown={limit} total={nodes.length} onMore={() => setLimit(limit + PAGE_SIZE)} />
    </>
  );
}

export function VaultBookmarksPanel({
  data,
  terms,
}: {
  data: Pick<VaultData, "bookmarks" | "folders">;
  terms: string[];
}) {
  const { t } = useTranslation();
  const tree = useMemo(() => buildBookmarkTree(data.folders, data.bookmarks), [data.folders, data.bookmarks]);
  const folders = useMemo(() => new Map<string, VaultFolder>(data.folders.map((f) => [f.id, f])), [data.folders]);
  const matches = useMemo<VaultBookmark[]>(
    () => (terms.length === 0 ? [] : filterBookmarks(data.bookmarks, terms)),
    [data.bookmarks, terms],
  );

  if (data.bookmarks.length === 0 && data.folders.length === 0)
    return <VaultEmpty text={t("vault.noBookmarks")} icon={<Bookmark aria-hidden="true" />} />;
  if (terms.length === 0) {
    return <Tree nodes={tree} depth={0} />;
  }
  if (matches.length === 0) return <VaultEmpty text={t("vault.noResults")} icon={<Search aria-hidden="true" />} />;
  return (
    <VirtualList
      items={matches}
      estimateSize={72}
      getItemKey={(b) => b.id}
      className="max-h-[36rem]"
      renderItem={(b) => (
        <div data-xn-row="interactive">
          <VaultEntry
            title={b.title}
            url={b.url}
            meta={pathText(bookmarkPath(b, folders), t("vault.untitled")) || undefined}
          />
        </div>
      )}
    />
  );
}

export function VaultTabsPanel({
  data,
  terms,
  deviceNames,
  renderIcon,
}: {
  data: Pick<VaultData, "tabs" | "windows" | "tabGroups">;
  terms: string[];
  deviceNames: Map<string, string>;
  renderIcon?: (tab: VaultTab) => ReactNode;
}) {
  const { t } = useTranslation();
  const devices = useMemo(() => groupTabs(data, terms), [data, terms]);

  if (data.tabs.length === 0) return <VaultEmpty text={t("vault.noTabs")} icon={<AppWindow aria-hidden="true" />} />;
  if (devices.length === 0) return <VaultEmpty text={t("vault.noResults")} icon={<Search aria-hidden="true" />} />;
  return (
    <div>
      {devices.map((device) => (
        <section key={device.deviceId} className="mb-8 flex flex-col gap-3">
          <h3 className="m-0 flex items-center gap-2 font-sans text-base font-semibold text-xn-text">
            <Laptop aria-hidden="true" className="size-4 text-xn-accent" />
            {deviceNames.get(device.deviceId) ?? t("vault.unknownDevice", { id: device.deviceId.slice(0, 8) })}
          </h3>
          <div className="xn-glass-panel overflow-hidden">
            {device.windows.map((win, n) => (
              <div key={win.windowId} className="border-t border-xn-border first:border-t-0">
                <h4 className="m-0 bg-xn-surface-subtle px-4 py-2 font-sans text-xs font-medium text-xn-text-muted">
                  {t(win.window?.focused ? "vault.windowFocused" : "vault.window", { n: n + 1 })}
                </h4>
                {win.groups.map((group, g) => (
                  <div key={group.group?.id ?? `none-${g}`} className="border-t border-xn-border-subtle">
                    {group.group && (
                      <div className="px-4 pt-3 text-xs font-medium text-xn-text-secondary">
                        {group.group.title || t("vault.unnamedGroup")}
                      </div>
                    )}
                    <ul data-xn-list="">
                      {group.tabs.map((tab) => (
                        <li key={tab.id} data-xn-row="interactive">
                          <VaultEntry
                            title={tab.title}
                            url={tab.url}
                            meta={tab.pinned ? t("vault.pinned") : undefined}
                            icon={renderIcon?.(tab)}
                          />
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
