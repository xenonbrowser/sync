// What changed between two states of the bookmark tree: a restore point and the
// next one, or the browser now. For the account portal's timeline.
import { readLiveBookmarks } from "../bookmarks";
import { presentRoots, ROOT_OBJECT_IDS } from "../bookmarks/roots";
import { getEffectiveRules, isFolderExcluded, isUrlBlocked, type EffectiveRules } from "../rulesets";
import { isSyncableUrl } from "../util/url-scheme";
import type { PointNode } from "./format";
import { loadRestorePoint } from "./restore";
import { buildPointNodes } from "./snapshot";

/** The counts are always complete; only this many changes are listed. */
export const MAX_LISTED_CHANGES = 500;

export interface PointChange {
  id: string;
  change: "added" | "removed" | "edited" | "moved";
  kind: "bookmark" | "folder";
  title: string;
  url: string | null;
  /** Added or removed together with this folder. */
  inside: number;
  /** The folder it is in, or was in when it was removed, edited or moved. */
  folder: { id: string; path: string[]; restorable: boolean };
  /** Where a moved one went. */
  movedTo: string[] | null;
  /** What an edited one was called before. */
  was: { title: string; url: string | null } | null;
}

export interface PointChanges {
  counts: Record<PointChange["change"], number>;
  changes: PointChange[];
}

const ROOT_IDS: ReadonlySet<string> = new Set(Object.values(ROOT_OBJECT_IDS));

type Tree = Map<string, PointNode>;

function chainOf(tree: Tree, id: string): string[] {
  const chain = [id];
  for (let node = tree.get(id); node; node = tree.get(node.p)) chain.push(node.p);
  return chain;
}

/** What the page may see of a tree, as the Vault's snapshot would show it. */
function visible(nodes: readonly PointNode[], rules: EffectiveRules): Tree {
  const all: Tree = new Map(nodes.map((node) => [node.o, node]));
  const shown = nodes.filter((node) => {
    if (node.k === "b" && (!isSyncableUrl(node.u ?? "") || isUrlBlocked(node.u!, rules))) return false;
    return !isFolderExcluded(chainOf(all, node.o), rules);
  });
  return new Map(shown.map((node) => [node.o, node]));
}

/** `rootTitles` names the built-in folders, which a point doesn't hold. */
export function comparePoints(
  older: readonly PointNode[],
  newer: readonly PointNode[],
  rules: EffectiveRules,
  rootTitles: ReadonlyMap<string, string>,
): PointChanges {
  const before = visible(older, rules);
  const after = visible(newer, rules);
  const pathOf = (tree: Tree, folderId: string) =>
    chainOf(tree, folderId)
      .reverse()
      .map((id) => tree.get(id)?.t ?? rootTitles.get(id) ?? "");
  const describe = (node: PointNode, change: PointChange["change"], tree: Tree): PointChange => ({
    id: node.o,
    change,
    kind: node.k === "b" ? "bookmark" : "folder",
    title: node.t,
    url: node.u ?? null,
    inside: 0,
    folder: { id: node.p, path: pathOf(tree, node.p), restorable: ROOT_IDS.has(node.p) || before.has(node.p) },
    movedTo: null,
    was: null,
  });

  const counts = { added: 0, removed: 0, edited: 0, moved: 0 };
  const changes: PointChange[] = [];

  // A folder that came or went stands for everything that did so with it.
  const onlyIn = (tree: Tree, other: Tree, change: "added" | "removed") => {
    const topmost = new Map<string, PointChange>();
    for (const node of tree.values()) {
      if (other.has(node.o)) continue;
      counts[change]++;
      const top = topmost.get(node.p);
      const entry = top ?? describe(node, change, tree);
      if (top) top.inside++;
      else changes.push(entry);
      if (node.k === "f") topmost.set(node.o, entry);
    }
  };
  onlyIn(before, after, "removed");
  onlyIn(after, before, "added");

  for (const node of before.values()) {
    const now = after.get(node.o);
    if (!now) continue;
    if (now.t !== node.t || now.u !== node.u) {
      counts.edited++;
      changes.push({
        ...describe(node, "edited", before),
        title: now.t,
        url: now.u ?? null,
        was: { title: node.t, url: node.u ?? null },
      });
    }
    if (now.p !== node.p) {
      counts.moved++;
      changes.push({ ...describe(node, "moved", before), title: now.t, movedTo: pathOf(after, now.p) });
    }
  }
  return { counts, changes: changes.slice(0, MAX_LISTED_CHANGES) };
}

/** The built-in folders of this browser, or what stands in for them, by the
 * ID the account knows. */
export async function rootFolderTitles(): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  for (const [chromiumId, objectId] of await presentRoots()) {
    // Not every browser shows every one.
    const [node] = await chrome.bookmarks.get(chromiumId).catch(() => []);
    if (node?.title) titles.set(objectId, node.title);
  }
  return titles;
}

/** What changed after `pointId`, until `untilId` was made or until now. */
export async function changesSince(pointId: string, untilId: string | null): Promise<PointChanges> {
  const older = (await loadRestorePoint(pointId)).point.nodes;
  const newer = untilId
    ? (await loadRestorePoint(untilId)).point.nodes
    : buildPointNodes((await readLiveBookmarks()).nodes);
  const [rules, titles] = await Promise.all([getEffectiveRules(), rootFolderTitles()]);
  return comparePoints(older, newer, rules, titles);
}
