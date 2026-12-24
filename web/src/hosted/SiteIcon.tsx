import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { pageKey } from "@/vault/duplicates";
import type { VaultBookmark } from "@/vault/types";
import { readClientIcons } from "./handoff";
import { useHostedVault } from "./vault";

export const isPage = (url: string): boolean => pageKey(url) !== null;

/** The site a bookmark is on, without its "www.", or the whole address of what isn't a page. */
export const siteOf = (url: string): string => (!isPage(url) ? url : new URL(url).host.replace(/^www\./, ""));

const ICONS_PER_REQUEST = 100;
/** Rows come into view several at a time. */
const GATHER_MS = 30;

interface Icons {
  known: ReadonlyMap<string, string | null>;
  want: (url: string) => void;
}
const IconsContext = createContext<Icons | null>(null);

/** Asks the installed app for the icons of the sites in view, once per bookmarked address. */
export function SiteIcons({ bookmarks, children }: { bookmarks: VaultBookmark[]; children: ReactNode }) {
  const { capabilities, request } = useHostedVault();
  const offered = capabilities.includes("icons");
  const [known, setKnown] = useState<ReadonlyMap<string, string | null>>(new Map());
  const asked = useRef(new Set<string>());
  const waiting = useRef<string[]>([]);
  const idByUrl = useMemo(() => new Map(bookmarks.map(({ id, url }) => [url, id])), [bookmarks]);

  const want = useCallback(
    (url: string) => {
      if (!offered || asked.current.has(url) || !idByUrl.has(url)) return;
      asked.current.add(url);
      if (waiting.current.push(url) > 1) return;
      setTimeout(() => {
        const urls = waiting.current;
        waiting.current = [];
        for (let i = 0; i < urls.length; i += ICONS_PER_REQUEST) {
          const part = new Map(urls.slice(i, i + ICONS_PER_REQUEST).map((u) => [idByUrl.get(u)!, u]));
          // Without an icon the row has its letter.
          void request((sessionId) => readClientIcons(sessionId, [...part.keys()]))
            .then(({ icons }) =>
              setKnown((now) => new Map([...now, ...icons.map(({ id, icon }) => [part.get(id)!, icon] as const)])),
            )
            .catch(() => undefined);
        }
      }, GATHER_MS);
    },
    [offered, request, idByUrl],
  );
  const icons = useMemo(() => ({ known, want }), [known, want]);
  return <IconsContext.Provider value={icons}>{children}</IconsContext.Provider>;
}

/** Every site keeps its own color, so that it can be found again at a glance. */
const colorOf = (site: string) =>
  `oklch(0.5 0.13 ${[...site].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 360, 7)})`;

/** A site's own icon as the browser has it, or its first letter. */
export function SiteIcon({ url }: { url: string }) {
  const icons = useContext(IconsContext);
  const icon = icons?.known.get(url);
  const want = icons?.want;
  useEffect(() => want?.(url), [want, url]);
  if (icon) return <img src={icon} alt="" draggable={false} className="size-5 shrink-0" />;
  const site = siteOf(url);
  return (
    <span
      aria-hidden="true"
      style={{ backgroundColor: colorOf(site) }}
      className="flex size-5 shrink-0 items-center justify-center rounded-xn-xs text-[0.6875rem] font-bold text-white uppercase"
    >
      {[...site][0]}
    </span>
  );
}
