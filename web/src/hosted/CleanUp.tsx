import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Combine, Link2Off, Pencil, SearchCheck, Square, Trash2, WifiOff } from "lucide-react";
import { FolderIcon, VaultEmpty, VaultEntry } from "@/components/VaultViews";
import { IconActionButton } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { VirtualList } from "@/components/ui/virtual-list";
import { formatNumber } from "@/i18n/format";
import { cn } from "@/lib/utils";
import type { VaultBookmark, VaultFolder } from "@/vault/types";
import { bookmarkPath, pathText } from "@/vault/view";
import type { BookmarkEditor } from "./editor";
import type { HostedVaultSnapshot } from "./handoff";
import type { LinkCheck } from "./links";
import { SiteIcon } from "./SiteIcon";
import { FolderPath, Pane, PaneBody } from "./ui";

interface CleanUpProps {
  snapshot: HostedVaultSnapshot;
  editor: BookmarkEditor;
  onBack: () => void;
}

const useFolders = ({ folders }: HostedVaultSnapshot) =>
  useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);

/** Bookmarks saved more than once. */
export function Duplicates({ snapshot, duplicates, editor, onBack }: CleanUpProps & { duplicates: VaultBookmark[][] }) {
  const { t } = useTranslation();
  const folders = useFolders(snapshot);
  // The first copy stays unless another one is chosen.
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
  const keptOf = (group: VaultBookmark[]) => group.find(({ id }) => kept.has(id)) ?? group[0];
  const extras = (group: VaultBookmark[]) => group.filter((b) => b !== keptOf(group)).map(({ id }) => id);
  return (
    <Pane
      title={t("hosted.cleanUp.duplicates")}
      onBack={onBack}
      actions={
        duplicates.length > 1 && (
          <IconActionButton
            label={t("hosted.cleanUp.mergeAll", { n: formatNumber(duplicates.length) })}
            tone="danger"
            tooltipAlign="end"
            onClick={() => editor.remove(duplicates.flatMap(extras))}
          >
            <Trash2 aria-hidden="true" />
          </IconActionButton>
        )
      }
    >
      {duplicates.length === 0 ? (
        <VaultEmpty text={t("hosted.cleanUp.noDuplicates")} icon={<Combine aria-hidden="true" />} />
      ) : (
        <VirtualList
          items={duplicates}
          estimateSize={150}
          getItemKey={(group) => group[0].id}
          rowProps={() => ({ className: "border-xn-border!" })}
          className="min-h-0 flex-1 overscroll-contain rounded-none border-0 bg-transparent"
          renderItem={(group) => (
            <fieldset className="m-0 min-w-0 border-0 p-0">
              <legend className="sr-only">{t("hosted.cleanUp.keep", { title: group[0].title || group[0].url })}</legend>
              <div className="flex items-center gap-3 bg-xn-surface-subtle py-2.5 ps-4 pe-2 @xl:pe-4">
                <VaultEntry title={group[0].title} url={group[0].url} icon={<SiteIcon url={group[0].url} />} />
                <IconActionButton
                  label={t("hosted.cleanUp.merge", { title: keptOf(group).title || group[0].url })}
                  tone="danger"
                  size="icon-sm"
                  tooltipAlign="end"
                  onClick={() => editor.remove(extras(group))}
                >
                  <Trash2 aria-hidden="true" />
                </IconActionButton>
              </div>
              {group.map((b, i) => {
                const keeps = b === keptOf(group);
                return (
                  <label
                    key={b.id}
                    className={cn(
                      "flex min-h-10 cursor-pointer items-center gap-2.5 border-t border-xn-border-subtle px-4 text-sm hover:bg-xn-accent-subtle [@media(pointer:coarse)]:min-h-11",
                      keeps ? "text-xn-text" : "text-xn-text-muted",
                    )}
                  >
                    <input
                      type="radio"
                      name={`keep-${group[0].id}`}
                      className="m-0 h-4 w-4 shrink-0 cursor-pointer appearance-none rounded-full border border-xn-border-strong bg-xn-surface checked:border-[5px] checked:border-xn-success focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)]"
                      checked={keeps}
                      onChange={() =>
                        setKept(
                          (now) =>
                            new Set([...now, b.id].filter((id) => id === b.id || !group.some((g) => g.id === id))),
                        )
                      }
                    />
                    <FolderIcon className="size-4" />
                    <span className="flex min-w-0 flex-1">
                      <FolderPath path={bookmarkPath(b, folders)} />
                      {i > 0 && b.title !== group[0].title && b.title && (
                        <span className="min-w-0 truncate whitespace-pre text-xn-text-muted"> · {b.title}</span>
                      )}
                    </span>
                    {/* The radio button says the same to a screen reader. */}
                    <span
                      aria-hidden="true"
                      className={cn("flex shrink-0 items-center gap-1.5", keeps && "font-medium")}
                    >
                      {keeps ? <Check className="size-4 text-xn-success" /> : <Trash2 className="size-4" />}
                      {t(keeps ? "hosted.cleanUp.keeps" : "common.delete")}
                    </span>
                  </label>
                );
              })}
            </fieldset>
          )}
        />
      )}
    </Pane>
  );
}

/** Links that lead nowhere. */
export function DeadLinks({ snapshot, links, editor, onBack }: CleanUpProps & { links: LinkCheck }) {
  const { t } = useTranslation();
  const folders = useFolders(snapshot);
  const { progress } = links;
  const checked = progress && !progress.running;
  return (
    <Pane
      title={t("hosted.cleanUp.links")}
      onBack={onBack}
      actions={
        progress?.running ? (
          <IconActionButton label={t("hosted.cleanUp.stop")} tooltipAlign="end" onClick={links.stop}>
            <Square aria-hidden="true" />
          </IconActionButton>
        ) : (
          <IconActionButton
            label={t("hosted.cleanUp.check")}
            tone="primary"
            tooltipAlign="end"
            disabled={snapshot.bookmarks.length === 0}
            onClick={links.start}
          >
            <SearchCheck aria-hidden="true" />
          </IconActionButton>
        )
      }
    >
      <PaneBody>
        {/* The same line in every state, so nothing below it moves. */}
        <div className="flex min-h-6 items-center gap-3 text-sm text-xn-text-muted" aria-live="polite">
          {progress?.running ? (
            <>
              <Progress
                value={(100 * progress.done) / Math.max(1, progress.total)}
                aria-label={t("hosted.cleanUp.links")}
                className="flex-1"
              />
              <span className="tabular-nums">
                {formatNumber(progress.done)} / {formatNumber(progress.total)}
              </span>
            </>
          ) : checked && links.gone.length + links.unreachable.length === 0 ? (
            t("hosted.cleanUp.allWork", { n: formatNumber(progress.done) })
          ) : (
            t("hosted.cleanUp.checkMeta")
          )}
        </div>
        <DeadGroup
          title={t("hosted.cleanUp.gone")}
          icon={Link2Off}
          bookmarks={links.gone}
          folders={folders}
          editor={editor}
        />
        <DeadGroup
          title={t("hosted.cleanUp.unreachable")}
          icon={WifiOff}
          bookmarks={links.unreachable}
          folders={folders}
          editor={editor}
        />
      </PaneBody>
    </Pane>
  );
}

function DeadGroup({
  title,
  icon: Icon,
  bookmarks,
  folders,
  editor,
}: {
  title: string;
  icon: typeof Link2Off;
  bookmarks: VaultBookmark[];
  folders: Map<string, VaultFolder>;
  editor: BookmarkEditor;
}) {
  const { t } = useTranslation();
  if (bookmarks.length === 0) return null;
  return (
    <div>
      <div className="flex min-h-10 items-center gap-2 pe-2">
        <Icon aria-hidden="true" className="h-4 w-4 shrink-0 text-xn-text-muted" />
        <h3 className="m-0 min-w-0 flex-1 font-sans text-sm font-medium text-xn-text">
          {title} <span className="tabular-nums text-xn-text-muted">{formatNumber(bookmarks.length)}</span>
        </h3>
        {bookmarks.length > 1 && (
          <IconActionButton
            label={t("hosted.cleanUp.deleteAll", { n: formatNumber(bookmarks.length) })}
            tone="danger"
            size="icon-sm"
            tooltipAlign="end"
            onClick={() => editor.remove(bookmarks.map(({ id }) => id))}
          >
            <Trash2 aria-hidden="true" />
          </IconActionButton>
        )}
      </div>
      <VirtualList
        items={bookmarks}
        estimateSize={72}
        getItemKey={(b) => b.id}
        className="max-h-96"
        renderItem={(b) => (
          <div data-xn-row="interactive">
            <VaultEntry
              icon={<SiteIcon url={b.url} />}
              title={b.title}
              url={b.url}
              meta={pathText(bookmarkPath(b, folders), t("vault.untitled")) || undefined}
            />
            <div data-xn-row-actions="">
              <IconActionButton
                label={t("hosted.vaultBridge.editBookmark", { title: b.title || b.url })}
                size="icon-sm"
                onClick={() => editor.editBookmark(b)}
              >
                <Pencil aria-hidden="true" />
              </IconActionButton>
              <IconActionButton
                label={t("hosted.vaultBridge.deleteBookmark", { title: b.title || b.url })}
                tone="danger"
                size="icon-sm"
                tooltipAlign="end"
                onClick={() => editor.remove([b.id])}
              >
                <Trash2 aria-hidden="true" />
              </IconActionButton>
            </div>
          </div>
        )}
      />
    </div>
  );
}
