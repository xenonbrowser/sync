import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowRight,
  ChevronDown,
  Clock,
  FolderInput,
  Hand,
  Minus,
  Pencil,
  Pin,
  Plus,
  Radio,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { FolderIcon } from "@/components/VaultViews";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { LoadingSkeleton, Skeleton } from "@/components/ui/skeleton";
import { errorText } from "@/i18n/errors";
import { formatMoment, formatNumber, timeAgo } from "@/i18n/format";
import { cn } from "@/lib/utils";
import { pathText, safeHref } from "@/vault/view";
import type { Inventory } from "./api";
import {
  compareClientPoints,
  readClientPoints,
  type HostedVaultSnapshot,
  type PointChange,
  type PointChanges,
  type VaultPoint,
} from "./handoff";
import { SiteIcon } from "./SiteIcon";
import { FolderPath, HandoffButton } from "./ui";
import { useHostedVault } from "./vault";

/** Each point is a download for the app, so older ones wait to be asked for. */
const AT_ONCE = 10;
/** Bookmarks change in bursts; the newest entry follows once they settle. */
const SETTLE_MS = 1_000;

type Change = PointChange["change"];
const CHANGE_LOOK: Record<Change, { icon: LucideIcon; color: string }> = {
  added: { icon: Plus, color: "text-xn-success" },
  removed: { icon: Minus, color: "text-xn-danger" },
  edited: { icon: Pencil, color: "text-xn-accent" },
  moved: { icon: FolderInput, color: "text-xn-warning" },
};
/** Why the point was made: by the clock, by the person, or to be safe before something big. */
const KIND_ICON: Partial<Record<string, LucideIcon>> = { scheduled: Clock, manual: Hand };
const CHANGES = Object.keys(CHANGE_LOOK) as Change[];

/** The restore points, newest first, with what changed after each. The
 * installed app opens and compares them: this page only shows the result. */
export function Timeline({ inventory, snapshot }: { inventory: Inventory; snapshot: HostedVaultSnapshot }) {
  const { t } = useTranslation();
  const { request, deviceNames } = useHostedVault();
  const [points, setPoints] = useState<VaultPoint[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [changes, setChanges] = useState<ReadonlyMap<string, PointChanges | "failed">>(new Map());
  const [limit, setLimit] = useState(AT_ONCE);

  // The service says at once when a point was made or deleted.
  const newest = inventory.lastPoint?.createdAt;
  useEffect(() => {
    let current = true;
    request(readClientPoints)
      .then((reply) => {
        if (!current) return;
        setPoints(reply.points);
        setFailed(null);
      })
      .catch((err: unknown) => current && setFailed(errorText(err)));
    return () => void (current = false);
  }, [request, inventory.restorePoints, newest]);

  // What changed after a point, up to the next one or up to now.
  const spans = useMemo(
    () =>
      (points ?? []).map((point, i) => ({
        point,
        until: points![i - 1]?.id,
        key: `${point.id}:${points![i - 1]?.id}`,
      })),
    [points],
  );
  const missing = spans.slice(0, limit).find(({ key }) => !changes.has(key));
  useEffect(() => {
    if (!missing) return;
    let current = true;
    const { point, until, key } = missing;
    request((sessionId) => compareClientPoints(sessionId, point.id, until))
      .catch(() => "failed" as const)
      .then((result) => current && setChanges((known) => new Map(known).set(key, result)));
    return () => void (current = false);
  }, [missing, request]);

  // The newest one goes on while the bookmarks do.
  const latest = spans[0];
  const { bookmarks, folders } = snapshot;
  useEffect(() => {
    if (!latest) return;
    let current = true;
    const timer = setTimeout(() => {
      request((sessionId) => compareClientPoints(sessionId, latest.point.id))
        .then((result) => current && setChanges((known) => new Map(known).set(latest.key, result)))
        .catch(() => undefined);
    }, SETTLE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [latest, request, bookmarks, folders]);

  if (failed) {
    return (
      <Alert role="alert" tone="error">
        {failed}
      </Alert>
    );
  }
  if (!points) return <LoadingSkeleton label={t("common.loading")} rows={3} />;
  if (points.length === 0) return <p className="m-0 text-sm text-xn-text-muted">{t("hosted.timeline.empty")}</p>;

  const aliasOf = (deviceId: string | null) => {
    const at = deviceId ? inventory.enrolled.indexOf(deviceId) : -1;
    if (at === -1) return t("hosted.timeline.removedDevice");
    return deviceNames.get(deviceId!) ?? t("hosted.devices.alias", { number: at + 1 });
  };
  return (
    <div className="@container">
      <ol aria-label={t("hosted.backups.points")} className="relative m-0 list-none p-0 ps-11">
        <span aria-hidden="true" className="absolute inset-y-4 start-4 w-px bg-xn-border-strong" />
        <li className="relative flex min-h-8 items-center">
          <Mark icon={Radio} live />
          <span className="text-base font-semibold text-xn-text">{t("hosted.timeline.now")}</span>
        </li>
        {spans.slice(0, limit).map(({ point, key }, i) => (
          <li key={point.id}>
            <Changes point={point} result={changes.get(key)} newest={i === 0} />
            <div className="relative flex min-h-12 items-center gap-3">
              <Mark icon={KIND_ICON[point.kind] ?? ShieldCheck} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-base font-semibold text-xn-text">
                  <time dateTime={point.createdAt}>{formatMoment(point.createdAt)}</time>
                  {point.pinned && <Pin aria-label={t("restore.pinned")} className="size-4 text-xn-accent" />}
                </div>
                <div className="text-sm text-xn-text-muted">
                  {[
                    t(`restore.kind.${point.kind}`, { defaultValue: point.kind }),
                    timeAgo(point.createdAt),
                    aliasOf(point.deviceId),
                    t("hosted.timeline.bookmarks", { n: formatNumber(point.bookmarkCount) }),
                  ].join(" · ")}
                </div>
              </div>
              <HandoffButton
                action="restore"
                size="icon-sm"
                label={t("hosted.timeline.restore", { date: formatMoment(point.createdAt) })}
                preset={{ point: point.id }}
              />
            </div>
          </li>
        ))}
      </ol>
      {points.length > limit && (
        <div className="pt-3 text-center">
          <Button variant="secondary" onClick={() => setLimit(limit + AT_ONCE)}>
            {t("vault.showMore")} ({formatNumber(points.length - limit)})
          </Button>
        </div>
      )}
    </div>
  );
}

const Mark = ({ icon: Icon, live = false }: { icon: LucideIcon; live?: boolean }) => (
  <span
    aria-hidden="true"
    className={cn(
      "absolute top-1/2 -start-11 flex size-8 -translate-y-1/2 items-center justify-center rounded-full! border",
      live
        ? "border-xn-accent bg-xn-accent text-xn-accent-text shadow-[var(--xn-shadow-glow)]"
        : "border-xn-border-strong bg-xn-surface-raised text-xn-text-secondary",
    )}
  >
    <Icon className="size-4" />
  </span>
);

function Changes({
  point,
  result,
  newest,
}: {
  point: VaultPoint;
  result: PointChanges | "failed" | undefined;
  newest: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(newest);
  if (!result) {
    return (
      <div className="flex min-h-14 items-center">
        <Skeleton className="h-4 w-32" />
      </div>
    );
  }
  if (result === "failed") return <Quiet>{t("hosted.timeline.unreadable")}</Quiet>;
  const { counts, changes } = result;
  const total = CHANGES.reduce((sum, change) => sum + counts[change], 0);
  if (total === 0) return <Quiet>{t("hosted.timeline.same")}</Quiet>;
  const listed = changes.reduce((sum, { inside }) => sum + 1 + inside, 0);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="xn-glass-panel my-3 overflow-hidden">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex min-h-12 w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-4 py-2.5 text-start text-sm text-xn-text hover:bg-xn-accent-subtle focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-xn-accent"
        >
          <span className="flex flex-1 flex-wrap items-center gap-x-3 gap-y-2">
            <span className="font-medium">{t("hosted.timeline.since", { date: formatMoment(point.createdAt) })}</span>
            <span className="flex flex-wrap gap-x-4 gap-y-1">
              {CHANGES.filter((change) => counts[change] > 0).map((change) => (
                <ChangeLabel key={change} change={change}>
                  {t(`hosted.timeline.counts.${change}`, { n: formatNumber(counts[change]) })}
                </ChangeLabel>
              ))}
            </span>
          </span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "size-4 shrink-0 text-xn-text-muted transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-180",
            )}
          />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="max-h-[32rem] overflow-y-auto border-t border-xn-border">
          {byFolder(changes).map((group) => (
            <FolderChanges key={group[0].folder.id} point={point} changes={group} />
          ))}
          {total > listed && (
            <p className="m-0 px-4 py-3 text-sm text-xn-text-muted">
              {t("hosted.timeline.more", { n: formatNumber(total - listed) })}
            </p>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

const Quiet = ({ children }: { children: string }) => (
  <p className="m-0 flex min-h-14 items-center text-sm text-xn-text-muted">{children}</p>
);

function ChangeLabel({ change, className, children }: { change: Change; className?: string; children: ReactNode }) {
  const { icon: Icon, color } = CHANGE_LOOK[change];
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-sm text-xn-text-secondary tabular-nums", className)}>
      <Icon aria-hidden="true" className={cn("size-4 shrink-0", color)} />
      {children}
    </span>
  );
}

function byFolder(changes: PointChange[]): PointChange[][] {
  const groups = new Map<string, PointChange[]>();
  for (const change of changes) {
    const group = groups.get(change.folder.id);
    if (group) group.push(change);
    else groups.set(change.folder.id, [change]);
  }
  return [...groups.values()];
}

/** What changed in one folder, which the app can bring back alone. */
function FolderChanges({ point, changes }: { point: VaultPoint; changes: PointChange[] }) {
  const { t } = useTranslation();
  const { folder } = changes[0];
  // Restoring brings back what is gone. It has nothing to do for what is only new.
  const restorable = folder.restorable && changes.some(({ change }) => change !== "added");
  return (
    <section className="border-t border-xn-border first:border-t-0">
      <div className="flex min-h-11 items-center gap-2 bg-xn-surface-subtle px-4">
        <FolderIcon className="size-4" />
        <h3 className="m-0 min-w-0 flex-1 font-sans text-sm font-semibold text-xn-text">
          <FolderPath path={folder.path} />
        </h3>
        {restorable && (
          <HandoffButton
            action="restore"
            size="icon-sm"
            label={t("hosted.timeline.restoreFolder", { folder: folder.path.at(-1) || t("vault.untitled") })}
            preset={{ point: point.id, folder: folder.id }}
          />
        )}
      </div>
      <ul className="m-0 list-none p-0">
        {changes.map((c) => {
          const gone = c.change === "removed";
          const title = c.title || c.url || t("vault.untitled");
          const href = c.url && safeHref(c.url);
          const name = cn("truncate text-sm font-medium", gone ? "text-xn-text-muted line-through" : "text-xn-text");
          return (
            <li
              key={`${c.id}-${c.change}`}
              className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-xn-border-subtle px-4 py-2.5 @md:flex-nowrap"
            >
              <ChangeLabel change={c.change} className="@md:w-24 @md:shrink-0">
                {t(`hosted.timeline.change.${c.change}`)}
              </ChangeLabel>
              <span className="flex min-w-0 basis-full items-center gap-3 @md:flex-1 @md:basis-0">
                {c.url ? <SiteIcon url={c.url} /> : <FolderIcon className="size-5" />}
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    {c.was && c.was.title !== c.title && (
                      <>
                        <s className="truncate text-sm text-xn-text-muted">{c.was.title || t("vault.untitled")}</s>
                        <ArrowRight
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-xn-text-muted rtl:rotate-180"
                        />
                      </>
                    )}
                    {href ? (
                      <a href={href} target="_blank" rel="noopener noreferrer" className={cn(name, "hover:underline")}>
                        {title}
                      </a>
                    ) : (
                      <span className={name}>{title}</span>
                    )}
                    {c.inside > 0 && (
                      <span className="shrink-0 text-xs text-xn-text-muted">
                        {t("hosted.timeline.inside", { n: formatNumber(c.inside) })}
                      </span>
                    )}
                  </span>
                  {c.movedTo ? (
                    <span className="flex min-w-0 items-center gap-1.5 text-xs text-xn-text-secondary">
                      <FolderIcon className="size-3.5" />
                      <span className="truncate">
                        {t("hosted.timeline.movedTo", { folder: pathText(c.movedTo, t("vault.untitled")) })}
                      </span>
                    </span>
                  ) : (
                    c.url && (
                      <span className="block truncate text-xs text-xn-text-muted">
                        {c.was?.url && c.was.url !== c.url && <s className="me-1.5">{c.was.url}</s>}
                        {c.url}
                      </span>
                    )
                  )}
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
