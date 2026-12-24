import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { errorText } from "@/i18n/errors";
import type { VaultBookmark } from "@/vault/types";
import { pageKey } from "@/vault/duplicates";
import { checkClientLinks, type CheckedLink } from "./handoff";
import { useHostedVault } from "./vault";

/** Small enough that one slow site holds up few others. */
const LINKS_PER_REQUEST = 8;
const REQUESTS_AT_ONCE = 4;

export interface LinkCheck {
  /** Null until a check ran. */
  progress: { done: number; total: number; running: boolean } | null;
  gone: VaultBookmark[];
  unreachable: VaultBookmark[];
  start: () => void;
  stop: () => void;
}

/** Has the installed app ask every site whether the bookmarked page is still
 * there. Its results last as long as this page. */
export function useLinkCheck(bookmarks: VaultBookmark[]): LinkCheck {
  const { request } = useHostedVault();
  const [progress, setProgress] = useState<LinkCheck["progress"]>(null);
  // By address, so an edited bookmark is no longer a dead one.
  const [found, setFound] = useState<Map<string, CheckedLink["state"]>>(new Map());
  const run = useRef(0);
  const running = useRef(false);

  const stop = useCallback(() => {
    run.current++;
    running.current = false;
    setProgress((now) => now && { ...now, running: false });
    // The app gives back its access to every site.
    void request((sessionId) => checkClientLinks(sessionId, [])).catch(() => undefined);
  }, [request]);

  const start = useCallback(async () => {
    const mine = ++run.current;
    const urls = new Map(bookmarks.filter(({ url }) => pageKey(url)).map(({ id, url }) => [id, url]));
    const waiting = [...urls.keys()];
    running.current = true;
    setFound(new Map());
    setProgress({ done: 0, total: waiting.length, running: true });

    const next = async () => {
      const ids = waiting.splice(0, LINKS_PER_REQUEST);
      const { links } = await request((sessionId) => checkClientLinks(sessionId, ids));
      if (run.current !== mine) return;
      setFound((known) => new Map([...known, ...links.map(({ id, state }) => [urls.get(id)!, state] as const)]));
      setProgress((now) => now && { ...now, done: now.done + ids.length });
    };
    try {
      // The first one waits for the person to agree in the app's window.
      if (waiting.length > 0) await next();
      await Promise.all(
        Array.from({ length: REQUESTS_AT_ONCE }, async () => {
          while (waiting.length > 0 && run.current === mine) await next();
        }),
      );
      if (run.current === mine) stop();
    } catch (err) {
      if (run.current !== mine) return;
      stop();
      setProgress((now) => (now?.done ? now : null));
      toast.error(errorText(err));
    }
  }, [bookmarks, request, stop]);

  // Leaving the page ends it; a locked Vault has ended it already.
  useEffect(() => () => void (running.current && stop()), [stop]);

  const inState = (state: CheckedLink["state"]) => bookmarks.filter(({ url }) => found.get(url) === state);
  return { progress, gone: inState("gone"), unreachable: inState("unreachable"), start: () => void start(), stop };
}
