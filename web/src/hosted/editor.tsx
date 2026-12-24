// Every change this site can make to the bookmarks, with the dialogs it needs.
import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import ConfirmDialog from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectContent, SelectItem, SelectRoot, SelectTrigger, SelectValue } from "@/components/ui/select";
import { errorText } from "@/i18n/errors";
import { formatNumber } from "@/i18n/format";
import type { VaultBookmark, VaultFolder } from "@/vault/types";
import {
  bookmarkPath,
  buildBookmarkTree,
  compareText,
  flattenTree,
  foldersFirst,
  itemOf,
  nodeId,
  safeHref,
  type BookmarkNode,
} from "@/vault/view";
import type { HostedVaultMutation, HostedVaultSnapshot } from "./handoff";
import { useHostedVault } from "./vault";

/** From here on the client asks in its own window, so this page doesn't
 * (docs/protocol.md, "Hosted portal handoff"). */
const CLIENT_ASKS_ABOVE = 10;
const ROOT_VALUE = "__root__";

type Form =
  | { kind: "createBookmark" }
  | { kind: "editBookmark"; id: string }
  | { kind: "createFolder" }
  | { kind: "renameFolder"; id: string }
  | { kind: "move"; ids: string[] };

const TITLE: Record<Form["kind"], string> = {
  createBookmark: "hosted.vaultBridge.addBookmark",
  editBookmark: "hosted.vaultBridge.editBookmarkTitle",
  createFolder: "hosted.vaultBridge.addFolder",
  renameFolder: "hosted.vaultBridge.renameFolderTitle",
  move: "hosted.vaultBridge.moveTitle",
};

export interface BookmarkEditor {
  createBookmark: (parentId?: string | null) => void;
  editBookmark: (bookmark: VaultBookmark) => void;
  createFolder: (parentId?: string | null) => void;
  renameFolder: (folder: VaultFolder) => void;
  /** Asks where to. */
  move: (ids: string[]) => void;
  moveTo: (ids: string[], parentId: string, beforeId: string | null) => void;
  /** Puts what is in a folder in the order of its names, folders first. */
  sort: (folder: Extract<BookmarkNode, { kind: "folder" }>) => void;
  /** Asks first, here or in the client. */
  remove: (ids: string[], onDone?: () => void) => void;
  /** The chosen items with everything inside them. */
  withInside: (ids: Iterable<string>) => Set<string>;
  dialogs: ReactNode;
}

export function useBookmarkEditor({ bookmarks, folders }: HostedVaultSnapshot): BookmarkEditor {
  const { t } = useTranslation();
  const { mutate, busy } = useHostedVault();
  const [form, setForm] = useState<Form | null>(null);
  const [title, setTitle] = useState("");
  const [url, setUrl] = useState("");
  const [folder, setFolder] = useState(ROOT_VALUE);
  const [place, setPlace] = useState<"first" | "last">("last");
  const [removing, setRemoving] = useState<{ ids: string[]; onDone?: () => void } | null>(null);

  const nodes = useMemo(() => flattenTree(buildBookmarkTree(folders, bookmarks)), [folders, bookmarks]);
  const nodeById = useMemo(() => new Map(nodes.map((node) => [nodeId(node), node])), [nodes]);
  const folderById = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);

  const withInside = (ids: Iterable<string>) => {
    const out = new Set(ids);
    for (const node of nodes) {
      const { parent } = itemOf(node);
      if (parent !== null && out.has(parent)) out.add(nodeId(node));
    }
    return out;
  };
  /** In their order. */
  const childrenOf = (id: string) => nodes.filter((node) => itemOf(node).parent === id).map(nodeId);
  const nameOf = (id: string) => {
    const node = nodeById.get(id);
    if (!node) return "";
    return (
      (node.kind === "folder" ? node.folder.title : node.bookmark.title || node.bookmark.url) || t("vault.untitled")
    );
  };

  async function apply(mutation: HostedVaultMutation, done?: string) {
    try {
      await mutate(mutation);
      if (done) toast.success(done);
      return true;
    } catch (err) {
      toast.error(errorText(err));
      return false;
    }
  }

  function open(next: Form, values: { title?: string; url?: string; folder?: string | null } = {}) {
    setTitle(values.title ?? "");
    setUrl(values.url ?? "");
    setFolder(values.folder ?? ROOT_VALUE);
    setPlace("last");
    setForm(next);
  }

  async function removeNow(ids: string[], onDone?: () => void) {
    const done = ids.length === 1 ? "hosted.vaultBridge.deletedOne" : "hosted.vaultBridge.deleted";
    if (await apply({ op: "items.delete", ids }, t(done, { n: formatNumber(ids.length) }))) onDone?.();
    setRemoving(null);
  }

  const parentId = folder === ROOT_VALUE ? null : folder;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!form) return;
    const name = title.trim();
    const address = url.trim();
    let mutation: HostedVaultMutation;
    let done: string;
    switch (form.kind) {
      case "createBookmark":
      case "editBookmark":
        if (!safeHref(address)) return void toast.error(t("hosted.vaultBridge.invalidUrl"));
        if (form.kind === "createBookmark") {
          mutation = { op: "bookmark.create", title: name || address, url: address, parentId };
          done = t("hosted.vaultBridge.bookmarkCreated");
        } else {
          mutation = { op: "bookmark.update", id: form.id, title: name || address, url: address };
          done = t("hosted.vaultBridge.bookmarkUpdated");
        }
        break;
      case "createFolder":
      case "renameFolder":
        if (!name) return;
        if (form.kind === "createFolder") {
          mutation = { op: "folder.create", title: name, parentId };
          done = t("hosted.vaultBridge.folderCreated");
        } else {
          mutation = { op: "folder.rename", id: form.id, title: name };
          done = t("hosted.vaultBridge.folderRenamed");
        }
        break;
      case "move": {
        if (!parentId) return;
        const { ids } = form;
        const first = childrenOf(parentId).find((id) => !ids.includes(id)) ?? null;
        mutation = { op: "items.move", ids, parentId, beforeId: place === "first" ? first : null };
        done = "";
        break;
      }
    }
    if (mutation.op === "items.move") {
      if (await moveNow(mutation.ids, mutation.parentId, mutation.beforeId)) setForm(null);
    } else if (await apply(mutation, done)) setForm(null);
  }

  /** Moves the items and offers to put them back. */
  async function moveNow(
    ids: string[],
    to: string,
    beforeId: string | null,
    done = t("hosted.vaultBridge.moved", { folder: nameOf(to) }),
  ) {
    // Neighbours go back together, before the one that followed them.
    const runs: Array<{ ids: string[]; parentId: string; beforeId: string | null }> = [];
    const moving = new Set(ids);
    for (const id of nodes.map(nodeId).filter((candidate) => moving.has(candidate))) {
      const from = itemOf(nodeById.get(id)!).parent;
      if (from === null) continue;
      const siblings = childrenOf(from);
      const next = siblings[siblings.indexOf(id) + 1] ?? null;
      const run = runs.at(-1);
      if (run?.beforeId === id && run.parentId === from) {
        run.ids.push(id);
        run.beforeId = next;
      } else runs.push({ ids: [id], parentId: from, beforeId: next });
    }
    if (!(await apply({ op: "items.move", ids, parentId: to, beforeId }))) return false;
    toast.success(done, {
      id: "moved",
      action: {
        label: t("hosted.vaultBridge.undo"),
        // From the end, so that what each one goes before is back already.
        onClick: async () => {
          for (const run of runs.reverse()) if (!(await apply({ op: "items.move", ...run }))) return;
        },
      },
    });
    return true;
  }

  // A folder can't go into itself.
  const refused = form?.kind === "move" ? withInside(form.ids) : new Set<string>();
  const choosesFolder = form?.kind === "createBookmark" || form?.kind === "createFolder" || form?.kind === "move";
  const hasTitle = form !== null && form.kind !== "move";
  const hasUrl = form?.kind === "createBookmark" || form?.kind === "editBookmark";

  const dialogs = (
    <>
      <Dialog open={!!form} onOpenChange={(next) => !next && setForm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {form &&
                t(form.kind === "move" && form.ids.length === 1 ? "hosted.vaultBridge.moveTo" : TITLE[form.kind], {
                  n: form.kind === "move" ? formatNumber(form.ids.length) : undefined,
                })}
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={(e) => void submit(e)} data-xn-form="">
            {hasTitle && (
              <div data-xn-field="">
                <Label htmlFor="hosted-item-title">{t("hosted.vaultBridge.titleLabel")}</Label>
                <Input
                  id="hosted-item-title"
                  required={!hasUrl}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </div>
            )}
            {hasUrl && (
              <div data-xn-field="">
                <Label htmlFor="hosted-item-url">{t("hosted.vaultBridge.urlLabel")}</Label>
                <Input
                  id="hosted-item-url"
                  type="url"
                  required
                  placeholder="https://example.com"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
              </div>
            )}
            {choosesFolder && folders.length > 0 && (
              <div data-xn-field="">
                <Label htmlFor="hosted-item-folder">{t("hosted.vaultBridge.folderLabel")}</Label>
                <SelectRoot value={folder} onValueChange={setFolder}>
                  <SelectTrigger id="hosted-item-folder">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {form?.kind !== "move" && (
                      <SelectItem value={ROOT_VALUE}>{t("hosted.vaultBridge.topLevel")}</SelectItem>
                    )}
                    {nodes.map((node) =>
                      node.kind === "folder" && !refused.has(node.folder.id) ? (
                        <SelectItem key={node.folder.id} value={node.folder.id}>
                          {[...bookmarkPath(node.folder, folderById), node.folder.title || t("vault.untitled")].join(
                            " / ",
                          )}
                        </SelectItem>
                      ) : null,
                    )}
                  </SelectContent>
                </SelectRoot>
              </div>
            )}
            {form?.kind === "move" && (
              <div data-xn-field="">
                <Label htmlFor="hosted-item-place">{t("hosted.vaultBridge.placeLabel")}</Label>
                <SelectRoot value={place} onValueChange={(next) => setPlace(next as "first" | "last")}>
                  <SelectTrigger id="hosted-item-place">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="last">{t("hosted.vaultBridge.placeLast")}</SelectItem>
                    <SelectItem value="first">{t("hosted.vaultBridge.placeFirst")}</SelectItem>
                  </SelectContent>
                </SelectRoot>
              </div>
            )}
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => setForm(null)}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" variant="primary" disabled={busy} aria-busy={busy || undefined}>
                {form?.kind === "move" ? t("hosted.vaultBridge.moveConfirm") : t("common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!removing}
        title={
          removing?.ids.length === 1
            ? t("hosted.vaultBridge.deleteOneTitle", { title: nameOf(removing.ids[0]) })
            : t("hosted.vaultBridge.deleteTitle", { n: formatNumber(removing?.ids.length ?? 0) })
        }
        message={t("hosted.vaultBridge.deleteMessage")}
        confirmLabel={t("hosted.security.removeConfirm")}
        busy={busy}
        onConfirm={() => removing && void removeNow(removing.ids, removing.onDone)}
        onCancel={() => setRemoving(null)}
      />
    </>
  );

  return {
    createBookmark: (parent = null) => open({ kind: "createBookmark" }, { folder: parent }),
    editBookmark: (b) => open({ kind: "editBookmark", id: b.id }, { title: b.title, url: b.url }),
    createFolder: (parent = null) => open({ kind: "createFolder" }, { folder: parent }),
    renameFolder: (f) => open({ kind: "renameFolder", id: f.id }, { title: f.title }),
    move: (ids) => {
      const inside = withInside(ids);
      // Where the first one is now, so that it can be put first or last there too.
      const node = nodeById.get(ids[0]);
      const from = node && itemOf(node).parent;
      open({ kind: "move", ids }, { folder: from && !inside.has(from) ? from : (folders[0]?.id ?? null) });
    },
    moveTo: (ids, to, beforeId) => void moveNow(ids, to, beforeId),
    sort: ({ folder: { id }, children }) => {
      const sorted = [...children].sort((a, b) => foldersFirst(a, b) || compareText(itemOf(a).title, itemOf(b).title));
      void moveNow(sorted.map(nodeId), id, null, t("hosted.vaultBridge.sorted"));
    },
    remove: (ids, onDone) => {
      const clientAsks = ids.length > CLIENT_ASKS_ABOVE || withInside(ids).size > ids.length;
      if (clientAsks) void removeNow(ids, onDone);
      else setRemoving({ ids, onDone });
    },
    withInside,
    dialogs,
  };
}
