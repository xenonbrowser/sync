import type { CSSProperties, ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Laptop, UserRound } from "lucide-react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { formatNumber, timeAgo } from "@/i18n/format";
import { cn } from "@/lib/utils";
import { AccountName, AccountPicture } from "./AccountProfile";
import type { Inventory } from "./api";
import { OrbitScene, type OrbitLink } from "./OrbitScene";

/** More places would touch each other on a phone. */
const PLACES = 6;
/** Percent of the stage: the middle, and how far out the devices are. */
const CENTER = { x: 50, y: 45 };
const REACH = { x: 38, y: 34 };
/** Four devices sit on the diagonals: a taller orbit still puts them at the full height. */
const TALLER = { 4: Math.SQRT2 } as Record<number, number>;

/** Evenly around the account, with none straight above or below it, where its label would reach the middle. */
function place(index: number, of: number) {
  const angle = (of === 1 ? 0 : Math.PI) + (of % 4 === 0 ? Math.PI / of : 0) + (index * 2 * Math.PI) / of;
  return {
    x: CENTER.x + REACH.x * Math.cos(angle),
    y: CENTER.y + REACH.y * (TALLER[of] ?? 1) * Math.sin(angle),
  };
}

type Point = ReturnType<typeof place>;

/** Every device, in order. When there is no room for all, the ones online and then the last seen, and how many are left. */
function choose({ enrolled, activity }: Inventory) {
  const all = enrolled.map((id, index) => ({ id, index, ...activity[index] }));
  if (all.length <= PLACES) return { shown: all, left: 0 };
  const last = ({ online, seenAt, sentAt }: (typeof all)[number]) =>
    online ? Infinity : Math.max(seenAt ?? 0, sentAt ?? 0);
  const kept = new Set([...all].sort((a, b) => (last(a) < last(b) ? 1 : -1)).slice(0, PLACES - 1));
  return { shown: all.filter((device) => kept.has(device)), left: all.length - kept.size };
}
const at = ({ x, y }: Point): CSSProperties => ({ left: `${x}%`, top: `${y}%` });

/**
 * The account with its devices around it. A light goes from the device that
 * sends a change to the account, then to each other one once it confirmed having it.
 */
export function Orbit({
  inventory,
  names,
  syncing,
  add,
}: {
  inventory: Inventory;
  names: Map<string, string>;
  /** Whether a device that is behind has been for long enough to say so. */
  syncing: boolean;
  /** Takes one more place, if there is room. */
  add?: ReactNode;
}) {
  const { t } = useTranslation();
  const { shown, left } = choose(inventory);
  const extra =
    left > 0 ? (
      <Link
        to={"/devices" as never}
        aria-label={t("hosted.overview.moreDevices", { n: formatNumber(left) })}
        className="flex size-12 items-center justify-center rounded-full border border-xn-border bg-xn-surface-raised text-sm font-semibold text-xn-text tabular-nums no-underline outline-none hover:border-xn-accent focus-visible:shadow-[var(--xn-focus-ring)]"
      >
        +{formatNumber(left)}
      </Link>
    ) : (
      shown.length < PLACES && add
    );
  const places = shown.length + (extra ? 1 : 0);
  const devices = shown.map((device, at) => ({ ...device, point: place(at, places) }));
  const links: OrbitLink[] = devices.map(({ id, point, online }) => ({ id, point, online }));
  if (extra) links.push({ id: "extra", point: place(places - 1, places), online: false });

  return (
    <div className="relative mt-6 h-80">
      <OrbitScene
        center={CENTER}
        reach={{ x: REACH.x, y: REACH.y * (TALLER[places] ?? 1) }}
        links={links}
        inventory={inventory}
      />
      <Link
        to={"/account" as never}
        className="absolute flex w-32 -translate-x-1/2 -translate-y-9 flex-col items-center gap-1 rounded-xn-lg no-underline outline-none focus-visible:shadow-[var(--xn-focus-ring)] sm:-translate-y-11"
        style={at(CENTER)}
      >
        <Avatar className="size-18 rounded-full! border-xn-border-strong bg-xn-surface-raised shadow-[var(--xn-shadow-glow)] sm:size-22">
          <AccountPicture />
          <AvatarFallback className="rounded-full!">
            <UserRound aria-hidden="true" className="size-9" />
          </AvatarFallback>
        </Avatar>
        <span className="max-w-full truncate text-sm font-semibold text-xn-text">
          <AccountName />
        </span>
      </Link>
      <ul aria-label={t("hosted.nav.devices")} className="m-0 list-none p-0">
        {devices.map(({ id, index, point, online, sync, seenAt }) => (
          <li
            key={id}
            data-orbit={id}
            className="absolute flex w-24 -translate-x-1/2 -translate-y-6 flex-col items-center text-center sm:w-36"
            style={at(point)}
          >
            <Link
              to={"/devices" as never}
              className="flex max-w-full flex-col items-center rounded-xn-lg no-underline outline-none focus-visible:shadow-[var(--xn-focus-ring)]"
            >
              <span
                className={cn(
                  "relative flex size-12 items-center justify-center rounded-full border bg-xn-surface-raised",
                  online
                    ? "border-xn-accent text-xn-accent shadow-[var(--xn-shadow-glow)]"
                    : "border-xn-border text-xn-text-muted",
                )}
              >
                <Laptop aria-hidden="true" className="size-5" />
                {online && <span aria-hidden="true" className="xn-status-dot absolute end-0.5 bottom-0.5" />}
              </span>
              <span className="mt-1.5 max-w-full truncate text-sm font-medium text-xn-text">
                {names.get(id) ?? t("hosted.devices.alias", { number: formatNumber(index + 1) })}
              </span>
            </Link>
            <span className="max-w-full truncate text-xs text-xn-text-secondary">
              {sync === "off"
                ? t("hosted.overview.syncOff")
                : online
                  ? t(syncing && sync === "behind" ? "hosted.overview.syncing" : "hosted.overview.online")
                  : seenAt
                    ? timeAgo(new Date(seenAt).toISOString())
                    : t("hosted.overview.offline")}
            </span>
          </li>
        ))}
      </ul>
      {extra && (
        <div className="absolute -translate-1/2" style={at(place(places - 1, places))}>
          {extra}
        </div>
      )}
    </div>
  );
}
