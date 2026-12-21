// Shared pure Vault views used by both the self-hosted dashboard and the
// extension-backed hosted Account portal. Contains zero crypto imports so the
// hosted build never bundles key code.
import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AppWindow, Bookmark, ChevronRight, Folder, FolderOpen, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Empty as EmptyState, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { VirtualList } from "@/components/ui/virtual-list";
import { formatNumber } from "@/i18n/format";
import { cn } from "@/lib/utils";
import type { VaultBookmark, VaultData, VaultFolder } from "@/vault/types";
import { bookmarkPath, buildBookmarkTree, filterBookmarks, groupTabs, safeHref, type BookmarkNode } from "@/vault/view";

const PAGE_SIZE = 200;
const OPEN_TOP_LEVEL_FOLDERS = 3;

export function VaultEntry({ title, url, meta }: { title: string; url: string; meta?: string }) {
  const { t } = useTranslation();
  const href = safeHref(url);
  const label = title || url || t("vault.untitled");
  return (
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

interface TreeActionProps {
  renderBookmarkActions?: (bookmark: VaultBookmark) => ReactNode;
  renderFolderActions?: (folder: VaultFolder) => ReactNode;
}

function FolderNode({
  node,
  depth,
  position,
  renderBookmarkActions,
  renderFolderActions,
}: {
  node: Extract<BookmarkNode, { kind: "folder" }>;
  depth: number;
  position: number;
} & TreeActionProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(depth === 0 && position < OPEN_TOP_LEVEL_FOLDERS);
  const actions = renderFolderActions?.(node.folder);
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
              {open ? (
                <FolderOpen aria-hidden="true" className="h-4 w-4 shrink-0 text-xn-accent" />
              ) : (
                <Folder aria-hidden="true" className="h-4 w-4 shrink-0 text-xn-text-muted" />
              )}
              <span className="min-w-0 flex-1 truncate">{node.folder.title || t("vault.untitled")}</span>
              <Badge tone="neutral" className="tabular-nums">
                {formatNumber(node.children.length)}
              </Badge>
            </button>
          </CollapsibleTrigger>
          {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
        </div>
        <CollapsibleContent>
          {open && (
            <Tree
              nodes={node.children}
              depth={depth + 1}
              renderBookmarkActions={renderBookmarkActions}
              renderFolderActions={renderFolderActions}
            />
          )}
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function Tree({
  nodes,
  depth,
  renderBookmarkActions,
  renderFolderActions,
}: {
  nodes: BookmarkNode[];
  depth: number;
} & TreeActionProps) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  return (
    <>
      <ul data-xn-list="">
        {nodes.slice(0, limit).map((node, index) =>
          node.kind === "folder" ? (
            <FolderNode
              key={node.folder.id}
              node={node}
              depth={depth}
              position={index}
              renderBookmarkActions={renderBookmarkActions}
              renderFolderActions={renderFolderActions}
            />
          ) : (
            <li
              key={node.bookmark.id}
              data-xn-row="interactive"
              style={{ paddingInlineStart: `${0.75 + depth * 1.25 + 1.25}rem` }}
            >
              <VaultEntry title={node.bookmark.title} url={node.bookmark.url} />
              {renderBookmarkActions && <div data-xn-row-actions="">{renderBookmarkActions(node.bookmark)}</div>}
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
  renderBookmarkActions,
  renderFolderActions,
}: {
  data: Pick<VaultData, "bookmarks" | "folders">;
  terms: string[];
} & TreeActionProps) {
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
    return (
      <Tree
        nodes={tree}
        depth={0}
        renderBookmarkActions={renderBookmarkActions}
        renderFolderActions={renderFolderActions}
      />
    );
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
          <VaultEntry title={b.title} url={b.url} meta={bookmarkPath(b, folders).join(" / ") || undefined} />
          {renderBookmarkActions && <div data-xn-row-actions="">{renderBookmarkActions(b)}</div>}
        </div>
      )}
    />
  );
}

export function VaultTabsPanel({
  data,
  terms,
  deviceNames,
}: {
  data: Pick<VaultData, "tabs" | "windows" | "tabGroups">;
  terms: string[];
  deviceNames: Map<string, string>;
}) {
  const { t } = useTranslation();
  const devices = useMemo(() => groupTabs(data, terms), [data, terms]);

  if (data.tabs.length === 0) return <VaultEmpty text={t("vault.noTabs")} icon={<AppWindow aria-hidden="true" />} />;
  if (devices.length === 0) return <VaultEmpty text={t("vault.noResults")} icon={<Search aria-hidden="true" />} />;
  return (
    <div>
      {devices.map((device) => (
        <section key={device.deviceId} data-xn-section="">
          <h3 className="m-0 text-sm font-semibold text-xn-text">
            {deviceNames.get(device.deviceId) ?? t("vault.unknownDevice", { id: device.deviceId.slice(0, 8) })}
          </h3>
          {device.windows.map((win, n) => (
            <div key={win.windowId} className="flex flex-col gap-2">
              <h4 className="m-0 text-xs font-medium text-xn-text-muted">
                {t(win.window?.focused ? "vault.windowFocused" : "vault.window", { n: n + 1 })}
              </h4>
              {win.groups.map((group, g) => (
                <div key={group.group?.id ?? `none-${g}`}>
                  {group.group && (
                    <div className="mb-1 text-xs font-medium text-xn-text-secondary">
                      {group.group.title || t("vault.unnamedGroup")}
                    </div>
                  )}
                  <ul data-xn-list="">
                    {group.tabs.map((tab) => (
                      <li key={tab.id} data-xn-row="interactive">
                        <VaultEntry title={tab.title} url={tab.url} meta={tab.pinned ? t("vault.pinned") : undefined} />
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}
