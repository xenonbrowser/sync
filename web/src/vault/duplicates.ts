import type { VaultBookmark } from "./types";

/** What two addresses of the same page have in common: https or not, `www.`,
 * and a slash at the end don't count. Null for what isn't a page. */
export function pageKey(url: string): string | null {
  try {
    const { protocol, host, hostname, pathname, search, hash } = new URL(url);
    // Firefox's separators sync as bookmarks of this address.
    if ((protocol !== "http:" && protocol !== "https:") || hostname === "separator.floccus.org") return null;
    return host.replace(/^www\./, "") + pathname.replace(/\/+$/, "") + search + hash;
  } catch {
    return null;
  }
}

/** Bookmarks of the same page, two or more at a time, in the order given. */
export function duplicateGroups(bookmarks: readonly VaultBookmark[]): VaultBookmark[][] {
  const byPage = new Map<string, VaultBookmark[]>();
  for (const bookmark of bookmarks) {
    const key = pageKey(bookmark.url);
    if (key === null) continue;
    const group = byPage.get(key);
    if (group) group.push(bookmark);
    else byPage.set(key, [bookmark]);
  }
  return [...byPage.values()].filter((group) => group.length > 1);
}
