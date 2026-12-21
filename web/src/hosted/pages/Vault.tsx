import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderLock, FolderPlus, Lock, LockOpen, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import ConfirmDialog from "@/components/ConfirmDialog";
import { PageHeader } from "@/components/PageHeader";
import { Alert } from "@/components/ui/alert";
import { Button, IconActionButton } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { FilterPopover } from "@/components/ui/filter-popover";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectContent, SelectItem, SelectRoot, SelectTrigger, SelectValue } from "@/components/ui/select";
import { LoadingSkeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { VaultBookmarksPanel, VaultTabsPanel } from "@/components/VaultViews";
import { errorText } from "@/i18n/errors";
import { formatNumber } from "@/i18n/format";
import type { VaultBookmark, VaultFolder } from "@/vault/types";
import { safeHref, searchTerms } from "@/vault/view";
import { useHostedVault } from "../vault";

type HostedVaultTab = "bookmarks" | "tabs";

type BookmarkFormState = { kind: "create"; parentId: string | null } | { kind: "edit"; bookmark: VaultBookmark };

type FolderFormState = { kind: "create"; parentId: string | null } | { kind: "rename"; folder: VaultFolder };

type DeleteTarget = { kind: "bookmark"; bookmark: VaultBookmark } | { kind: "folder"; folder: VaultFolder };

const ROOT_VALUE = "__root__";

/** Extension-backed Vault view. Keys and encryption stay inside the installed
 * Xenon client; this page only renders and edits approved items over the
 * ephemeral tab bridge. */
export default function HostedVault() {
  const { t } = useTranslation();
  const {
    status,
    capabilities,
    snapshot,
    deviceNames,
    busy,
    error,
    ensureChecked,
    checkClient,
    unlock,
    refresh,
    mutate,
    lock,
  } = useHostedVault();

  useEffect(() => {
    if (status === "idle") void ensureChecked();
  }, [status, ensureChecked]);
  const [tab, setTab] = useState<HostedVaultTab>("bookmarks");
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const terms = useMemo(() => searchTerms(deferred), [deferred]);

  const [bookmarkForm, setBookmarkForm] = useState<BookmarkFormState | null>(null);
  const [bmTitle, setBmTitle] = useState("");
  const [bmUrl, setBmUrl] = useState("");
  const [bmParent, setBmParent] = useState<string>(ROOT_VALUE);
  const [bmError, setBmError] = useState<string | null>(null);

  const [folderForm, setFolderForm] = useState<FolderFormState | null>(null);
  const [folderTitle, setFolderTitle] = useState("");
  const [folderParent, setFolderParent] = useState<string>(ROOT_VALUE);

  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);

  const canEdit = capabilities.includes("edit");

  function openCreateBookmark(parentId: string | null = null) {
    setBmTitle("");
    setBmUrl("");
    setBmParent(parentId ?? ROOT_VALUE);
    setBmError(null);
    setBookmarkForm({ kind: "create", parentId });
  }

  function openEditBookmark(bookmark: VaultBookmark) {
    setBmTitle(bookmark.title);
    setBmUrl(bookmark.url);
    setBmParent(bookmark.parent ?? ROOT_VALUE);
    setBmError(null);
    setBookmarkForm({ kind: "edit", bookmark });
  }

  function openCreateFolder(parentId: string | null = null) {
    setFolderTitle("");
    setFolderParent(parentId ?? ROOT_VALUE);
    setFolderForm({ kind: "create", parentId });
  }

  function openRenameFolder(folder: VaultFolder) {
    setFolderTitle(folder.title);
    setFolderParent(folder.parent ?? ROOT_VALUE);
    setFolderForm({ kind: "rename", folder });
  }

  async function saveBookmark(e: React.FormEvent) {
    e.preventDefault();
    if (!bookmarkForm) return;
    const trimmedUrl = bmUrl.trim();
    if (!safeHref(trimmedUrl)) {
      setBmError(t("hosted.vaultBridge.invalidUrl"));
      return;
    }
    setBmError(null);
    try {
      if (bookmarkForm.kind === "create") {
        await mutate({
          op: "bookmark.create",
          title: bmTitle.trim() || trimmedUrl,
          url: trimmedUrl,
          parentId: bmParent === ROOT_VALUE ? null : bmParent,
        });
        toast.success(t("hosted.vaultBridge.bookmarkCreated"));
      } else {
        await mutate({
          op: "bookmark.update",
          id: bookmarkForm.bookmark.id,
          title: bmTitle.trim() || trimmedUrl,
          url: trimmedUrl,
        });
        toast.success(t("hosted.vaultBridge.bookmarkUpdated"));
      }
      setBookmarkForm(null);
    } catch (err) {
      setBmError(errorText(err));
    }
  }

  async function saveFolder(e: React.FormEvent) {
    e.preventDefault();
    if (!folderForm) return;
    const name = folderTitle.trim();
    if (!name) return;
    try {
      if (folderForm.kind === "create") {
        await mutate({
          op: "folder.create",
          title: name,
          parentId: folderParent === ROOT_VALUE ? null : folderParent,
        });
        toast.success(t("hosted.vaultBridge.folderCreated"));
      } else {
        await mutate({
          op: "folder.rename",
          id: folderForm.folder.id,
          title: name,
        });
        toast.success(t("hosted.vaultBridge.folderRenamed"));
      }
      setFolderForm(null);
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    try {
      if (deleteTarget.kind === "bookmark") {
        await mutate({ op: "bookmark.delete", id: deleteTarget.bookmark.id });
        toast.success(t("hosted.vaultBridge.bookmarkDeleted"));
      } else {
        await mutate({ op: "folder.delete", id: deleteTarget.folder.id });
        toast.success(t("hosted.vaultBridge.folderDeleted"));
      }
      setDeleteTarget(null);
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  const headerActions =
    status === "unlocked" ? (
      <>
        {canEdit && (
          <>
            <IconActionButton
              label={t("hosted.vaultBridge.addBookmark")}
              disabled={busy}
              onClick={() => openCreateBookmark(null)}
            >
              <Plus aria-hidden="true" />
            </IconActionButton>
            <IconActionButton
              label={t("hosted.vaultBridge.addFolder")}
              disabled={busy}
              onClick={() => openCreateFolder(null)}
            >
              <FolderPlus aria-hidden="true" />
            </IconActionButton>
          </>
        )}
        <IconActionButton
          label={t("vault.refresh")}
          tone="ghost"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void refresh()}
        >
          <RefreshCw aria-hidden="true" className={busy ? "animate-spin" : undefined} />
        </IconActionButton>
        <IconActionButton label={t("vault.lock")} tooltipAlign="end" onClick={lock}>
          <Lock aria-hidden="true" />
        </IconActionButton>
      </>
    ) : status === "unavailable" ? (
      <IconActionButton
        label={t("hosted.state.refresh")}
        tone="ghost"
        tooltipAlign="end"
        onClick={() => void checkClient()}
      >
        <RefreshCw aria-hidden="true" />
      </IconActionButton>
    ) : undefined;

  return (
    <div>
      <section data-xn-section="" className="max-w-3xl">
        <PageHeader title={t("hosted.nav.vault")} actions={headerActions} />
      </section>

      {!!error && (
        <Alert role="alert" tone="error" className="mb-4 max-w-3xl">
          {errorText(error)}
        </Alert>
      )}

      {status === "idle" || status === "checking" ? (
        <LoadingSkeleton label={t("common.loading")} rows={3} className="max-w-3xl" />
      ) : status === "unavailable" ? (
        <Empty className="max-w-3xl">
          <EmptyMedia>
            <FolderLock aria-hidden="true" />
          </EmptyMedia>
          <EmptyDescription>{t("hosted.vaultBridge.unavailable")}</EmptyDescription>
        </Empty>
      ) : status === "locked" || status === "unlocking" || !snapshot ? (
        <Empty className="max-w-3xl">
          <EmptyMedia>
            <FolderLock aria-hidden="true" />
          </EmptyMedia>
          <Button
            variant="primary"
            disabled={status === "unlocking"}
            aria-busy={status === "unlocking" || undefined}
            onClick={() => void unlock()}
          >
            <LockOpen className="h-4 w-4" aria-hidden="true" />
            <span>{t("hosted.vaultBridge.unlock")}</span>
          </Button>
        </Empty>
      ) : (
        <div className="flex max-w-3xl flex-col gap-4">
          <FilterPopover
            config={{
              search: query,
              searchPlaceholder: t("vault.searchPlaceholder"),
              onSearchChange: setQuery,
              onClearAll: () => setQuery(""),
            }}
          />
          <Tabs value={tab} onValueChange={(v) => setTab(v as HostedVaultTab)}>
            <TabsList>
              <TabsTrigger value="bookmarks">
                <span>{t("vault.tabBookmarks")}</span>
                <span className="text-xs tabular-nums text-xn-text-muted">
                  {formatNumber(snapshot.bookmarks.length)}
                </span>
              </TabsTrigger>
              <TabsTrigger value="tabs">
                <span>{t("vault.tabTabs")}</span>
                <span className="text-xs tabular-nums text-xn-text-muted">{formatNumber(snapshot.tabs.length)}</span>
              </TabsTrigger>
            </TabsList>
            <TabsContent value="bookmarks">
              <div className="xn-glass-panel px-2">
                <VaultBookmarksPanel
                  data={snapshot}
                  terms={terms}
                  renderBookmarkActions={
                    canEdit
                      ? (bookmark) => (
                          <>
                            <IconActionButton
                              label={t("hosted.vaultBridge.editBookmark", { title: bookmark.title || bookmark.url })}
                              size="icon-sm"
                              onClick={() => openEditBookmark(bookmark)}
                            >
                              <Pencil aria-hidden="true" />
                            </IconActionButton>
                            <IconActionButton
                              label={t("hosted.vaultBridge.deleteBookmark", { title: bookmark.title || bookmark.url })}
                              tone="danger"
                              size="icon-sm"
                              tooltipAlign="end"
                              onClick={() => setDeleteTarget({ kind: "bookmark", bookmark })}
                            >
                              <Trash2 aria-hidden="true" />
                            </IconActionButton>
                          </>
                        )
                      : undefined
                  }
                  renderFolderActions={
                    canEdit
                      ? (folder) => (
                          <>
                            <IconActionButton
                              label={t("hosted.vaultBridge.addBookmarkIn", { folder: folder.title })}
                              size="icon-sm"
                              onClick={() => openCreateBookmark(folder.id)}
                            >
                              <Plus aria-hidden="true" />
                            </IconActionButton>
                            <IconActionButton
                              label={t("hosted.vaultBridge.renameFolder", { folder: folder.title })}
                              size="icon-sm"
                              onClick={() => openRenameFolder(folder)}
                            >
                              <Pencil aria-hidden="true" />
                            </IconActionButton>
                            <IconActionButton
                              label={t("hosted.vaultBridge.deleteFolder", { folder: folder.title })}
                              tone="danger"
                              size="icon-sm"
                              tooltipAlign="end"
                              onClick={() => setDeleteTarget({ kind: "folder", folder })}
                            >
                              <Trash2 aria-hidden="true" />
                            </IconActionButton>
                          </>
                        )
                      : undefined
                  }
                />
              </div>
            </TabsContent>
            <TabsContent value="tabs">
              <div className="xn-glass-panel px-4 py-2">
                <VaultTabsPanel data={snapshot} terms={terms} deviceNames={deviceNames} />
              </div>
            </TabsContent>
          </Tabs>
        </div>
      )}

      <Dialog open={!!bookmarkForm} onOpenChange={(open) => !open && setBookmarkForm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {bookmarkForm?.kind === "edit"
                ? t("hosted.vaultBridge.editBookmarkTitle")
                : t("hosted.vaultBridge.addBookmark")}
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={(e) => void saveBookmark(e)} data-xn-form="">
            <div data-xn-field="">
              <Label htmlFor="hosted-bm-title">{t("hosted.vaultBridge.titleLabel")}</Label>
              <Input id="hosted-bm-title" value={bmTitle} onChange={(e) => setBmTitle(e.target.value)} />
            </div>
            <div data-xn-field="">
              <Label htmlFor="hosted-bm-url">{t("hosted.vaultBridge.urlLabel")}</Label>
              <Input
                id="hosted-bm-url"
                type="url"
                required
                placeholder="https://example.com"
                value={bmUrl}
                onChange={(e) => setBmUrl(e.target.value)}
              />
            </div>
            {bookmarkForm?.kind === "create" && snapshot && snapshot.folders.length > 0 && (
              <div data-xn-field="">
                <Label htmlFor="hosted-bm-folder">{t("hosted.vaultBridge.folderLabel")}</Label>
                <SelectRoot value={bmParent} onValueChange={setBmParent}>
                  <SelectTrigger id="hosted-bm-folder">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ROOT_VALUE}>{t("hosted.vaultBridge.topLevel")}</SelectItem>
                    {snapshot.folders.map((folder) => (
                      <SelectItem key={folder.id} value={folder.id}>
                        {folder.title || t("vault.untitled")}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </SelectRoot>
              </div>
            )}
            {bmError && (
              <Alert role="alert" tone="error">
                {bmError}
              </Alert>
            )}
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => setBookmarkForm(null)}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" variant="primary" disabled={busy} aria-busy={busy || undefined}>
                {t("common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!folderForm} onOpenChange={(open) => !open && setFolderForm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {folderForm?.kind === "rename"
                ? t("hosted.vaultBridge.renameFolderTitle")
                : t("hosted.vaultBridge.addFolder")}
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={(e) => void saveFolder(e)} data-xn-form="">
            <div data-xn-field="">
              <Label htmlFor="hosted-folder-title">{t("hosted.vaultBridge.titleLabel")}</Label>
              <Input
                id="hosted-folder-title"
                required
                value={folderTitle}
                onChange={(e) => setFolderTitle(e.target.value)}
              />
            </div>
            {folderForm?.kind === "create" && snapshot && snapshot.folders.length > 0 && (
              <div data-xn-field="">
                <Label htmlFor="hosted-folder-parent">{t("hosted.vaultBridge.folderLabel")}</Label>
                <SelectRoot value={folderParent} onValueChange={setFolderParent}>
                  <SelectTrigger id="hosted-folder-parent">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ROOT_VALUE}>{t("hosted.vaultBridge.topLevel")}</SelectItem>
                    {snapshot.folders.map((folder) => (
                      <SelectItem key={folder.id} value={folder.id}>
                        {folder.title || t("vault.untitled")}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </SelectRoot>
              </div>
            )}
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => setFolderForm(null)}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" variant="primary" disabled={busy} aria-busy={busy || undefined}>
                {t("common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!deleteTarget}
        title={
          deleteTarget?.kind === "folder"
            ? t("hosted.vaultBridge.deleteFolderTitle", { folder: deleteTarget.folder.title })
            : t("hosted.vaultBridge.deleteBookmarkTitle", {
                title: deleteTarget?.bookmark.title || deleteTarget?.bookmark.url || "",
              })
        }
        message={
          deleteTarget?.kind === "folder"
            ? t("hosted.vaultBridge.deleteFolderMessage")
            : t("hosted.vaultBridge.deleteBookmarkMessage")
        }
        confirmLabel={t("hosted.security.removeConfirm")}
        busy={busy}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
