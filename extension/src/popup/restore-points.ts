// The "Restore points" view of the popup: list, create, pin, delete, and the
// restore flow (scope, mode, preview, progress). Titles and device names are
// user data, so everything here is built with DOM APIs and textContent, never
// markup. The work happens in the service worker (restore-points/service.ts);
// this only asks and shows.
import type { RestorePointMeta } from "../api/client";
import type { RestorePreset } from "../portal/bridge";
import type { OutboxItem } from "../restore-points/outbox";
import type { RestoreProgress } from "../restore-points/state";
import { formatDateTime, formatNumber, hasMessage, t, tp } from "../i18n";
import { button, iconButton, setStatus, statusLine } from "./controls";

export interface ViewContext {
  /** Draws the view again from scratch. */
  rerender: () => Promise<void>;
  confirm: (message: string, confirmLabel: string) => Promise<boolean>;
  /** Why there are none, if not because of the server. */
  unavailable?: string;
  /** What the account portal asked to restore. The person still confirms it here. */
  preset?: RestorePreset;
}

interface ServiceError {
  code: string;
  message: string;
}
type Reply<T> = ({ ok: true } & T) | { ok: false; error: ServiceError };

function kindLabel(kind: string): string {
  const key = `rp_kind_${kind}`;
  const text = t(key);
  return text === key ? kind : text;
}

/** Words for the codes the worker reports. Anything else shows its message. */
export function describeError(error: ServiceError): string {
  switch (error.code) {
    case "bookmarks_not_ready":
      return t("rp_err_bookmarksNotReady");
    case "restore_point_limit":
      return t("rp_err_limit");
    case "restore_point_pin_limit":
      return t("rp_err_pinLimit");
    case "restore_in_progress":
      return t("rp_err_inProgress");
    case "unreadable":
      return t("rp_err_unreadable");
    case "update_needed":
      return t("rp_err_updateNeeded");
    case "offline":
      return t("rp_err_offline");
    case "reauth":
      return t("rp_err_reauth");
    case "sync_failed":
      return t("rp_err_syncFailed");
    case "pre_restore_failed":
      return t("rp_err_preRestoreFailed");
    case "unavailable":
      return t("rp_err_unavailable");
    case "no_answer":
      return t("rp_err_noAnswer");
    default:
      if (hasMessage(`statusErr_${error.code}`)) return t(`statusErr_${error.code}`);
      return error.message || t("rp_err_generic");
  }
}

async function ask<T extends object>(message: Record<string, unknown>): Promise<Reply<T>> {
  try {
    const reply = (await chrome.runtime.sendMessage(message)) as Reply<T> | { error?: string } | undefined;
    if (reply && "ok" in reply) return reply;
    return { ok: false, error: { code: "no_answer", message: "The extension did not answer." } };
  } catch (err) {
    return { ok: false, error: { code: "failed", message: err instanceof Error ? err.message : String(err) } };
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: { className?: string; text?: string; title?: string } = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.text !== undefined) node.textContent = options.text;
  if (options.title) node.title = options.title;
  return node;
}

/** A radio button with its label. The first choice of a group is selected. */
function radio(name: string, text: string, checked: boolean): { label: HTMLLabelElement; input: HTMLInputElement } {
  const label = el("label");
  label.dataset.xnCheck = "";
  const input = el("input");
  input.type = "radio";
  input.name = name;
  input.checked = checked;
  label.append(input, el("span", { text }));
  return { label, input };
}

/** One list row: its text on the left, its buttons on the right. */
function row(title: string, metas: string[], actions: HTMLElement[] = []): HTMLLIElement {
  const node = el("li");
  node.dataset.xnRow = "";
  const main = el("div");
  main.dataset.xnRowMain = "";
  const titleNode = el("div", { className: "item-title", text: title });
  titleNode.dataset.xnRowTitle = "";
  main.append(titleNode, ...metas.map((text) => el("div", { className: "item-meta", text })));
  node.append(main);
  if (actions.length > 0) {
    const group = el("div");
    group.dataset.xnRowActions = "";
    group.append(...actions);
    node.append(group);
  }
  return node;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${formatNumber(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const digits = bytes < 10 * 1024 ? 1 : 0;
    return `${formatNumber(bytes / 1024, { minimumFractionDigits: digits, maximumFractionDigits: digits })} KB`;
  }
  return `${formatNumber(bytes / (1024 * 1024), { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
}

const formatDate = formatDateTime;

export async function renderRestorePointsView(app: HTMLElement, ctx: ViewContext): Promise<void> {
  app.replaceChildren(el("div", { className: "item-meta", text: t("rp_loading") }));

  // A restore may be running (or have just finished) from an earlier open.
  const current = await ask<{ progress: RestoreProgress }>({ type: "GET_RESTORE_PROGRESS" });
  if (current.ok && current.progress.phase === "done" && ctx.preset?.point) {
    // The portal asks for the next one: the last one's result is old news.
    await ask({ type: "DISMISS_RESTORE_PROGRESS" });
  } else if (current.ok && current.progress.phase !== "idle") {
    renderProgress(app, ctx);
    return;
  }

  const listed = await ask<{
    available: boolean;
    automatic: boolean;
    points: RestorePointMeta[];
    pending: OutboxItem[];
  }>({
    type: "LIST_RESTORE_POINTS",
  });

  const root = el("div", { className: "stack" });
  root.append(
    el("h2", { className: "view-title", text: t("rp_title") }),
    el("p", { className: "view-subtitle", text: t("rp_subtitle") }),
  );
  app.replaceChildren(root);

  if (!listed.ok) {
    root.append(statusLine(describeError(listed.error), "error"));
    return;
  }
  if (!listed.available) {
    root.append(statusLine(ctx.unavailable ?? t("rp_unavailable")));
    return;
  }
  const asked = listed.points.find(({ id }) => id === ctx.preset?.point);
  if (asked) return renderRestoreFlow(app, ctx, asked, ctx.preset?.folder);

  const status = statusLine();
  const create = iconButton("add", t("rp_create"), { tone: "primary" });
  create.addEventListener("click", async () => {
    create.disabled = true;
    setStatus(status, t("rp_saving"));
    const reply = await ask<{ id: string; uploaded: boolean }>({ type: "CREATE_RESTORE_POINT" });
    if (!reply.ok) {
      setStatus(status, describeError(reply.error), "error");
      create.disabled = false;
      return;
    }
    await ctx.rerender();
  });
  const saved = el("div", { className: "account-row" });
  saved.append(el("h2", { className: "section-label", text: t("rp_saved") }), create);
  root.append(saved, status);

  if (!listed.automatic) root.append(el("div", { className: "item-meta", text: t("rp_autoOff") }));

  const list = el("ul", { className: "restore-points" });
  list.dataset.xnList = "";
  for (const item of listed.pending) {
    list.append(
      row(t("rp_uploading", { kind: kindLabel(item.kind) }), [
        `${formatDate(item.createdAt)} · ${tp("rp_bookmarks", item.bookmarkCount)}`,
      ]),
    );
  }
  for (const point of listed.points) list.append(renderPointRow(point, app, ctx, status));
  if (listed.points.length === 0 && listed.pending.length === 0) list.append(row(t("rp_empty"), []));
  root.append(list);
}

function renderPointRow(point: RestorePointMeta, app: HTMLElement, ctx: ViewContext, status: HTMLElement): HTMLElement {
  const restore = iconButton("restore", t("rp_restoreEllipsis"));
  const pin = iconButton(point.pinned ? "unpin" : "pin", point.pinned ? t("rp_unpin") : t("rp_pin"));
  const remove = iconButton("remove", t("rp_delete"), { tone: "danger" });

  restore.addEventListener("click", () => void renderRestoreFlow(app, ctx, point));
  pin.addEventListener("click", async () => {
    pin.disabled = true;
    const reply = await ask<{ point: RestorePointMeta }>({
      type: "SET_RESTORE_POINT_PINNED",
      pointId: point.id,
      pinned: !point.pinned,
    });
    if (!reply.ok) {
      setStatus(status, describeError(reply.error), "error");
      pin.disabled = false;
      return;
    }
    await ctx.rerender();
  });
  remove.addEventListener("click", async () => {
    const confirmed = await ctx.confirm(t("rp_deleteConfirm", { date: formatDate(point.createdAt) }), t("rp_delete"));
    if (!confirmed) return;
    remove.disabled = true;
    const reply = await ask<{ deleted: true }>({ type: "DELETE_RESTORE_POINT", pointId: point.id });
    if (!reply.ok) {
      setStatus(status, describeError(reply.error), "error");
      remove.disabled = false;
      return;
    }
    await ctx.rerender();
  });

  return row(
    formatDate(point.createdAt) + (point.pinned ? ` · ${t("rp_pinned")}` : ""),
    [
      [
        kindLabel(point.kind),
        point.deviceName ?? t("rp_removedDevice"),
        tp("rp_bookmarks", point.bookmarkCount),
        formatSize(point.sizeBytes),
      ].join(" · "),
      ...(point.lastRestoredAt ? [t("rp_lastRestored", { date: formatDate(point.lastRestoredAt) })] : []),
    ],
    [restore, pin, remove],
  );
}

// --- Restore flow -----------------------------------------------------------

interface FolderInfo {
  id: string;
  title: string;
  parent: string;
}

async function renderRestoreFlow(
  app: HTMLElement,
  ctx: ViewContext,
  point: RestorePointMeta,
  folderId?: string,
): Promise<void> {
  app.replaceChildren(el("div", { className: "item-meta", text: t("rp_opening") }));
  const tree = await ask<{ folders: FolderInfo[]; bookmarkCount: number }>({
    type: "GET_RESTORE_POINT_TREE",
    pointId: point.id,
  });

  const root = el("div", { className: "stack" });
  app.replaceChildren(root);
  root.append(
    el("h2", { className: "view-title", text: t("rp_restoreTitle") }),
    el("p", { className: "view-subtitle", text: t("rp_from", { date: formatDate(point.createdAt) }) }),
  );

  const back = button(t("rp_back"), "ghost");
  back.addEventListener("click", () => void ctx.rerender());

  if (!tree.ok) {
    root.append(statusLine(describeError(tree.error), "error"), back);
    return;
  }

  let scope = "all";
  let scopeTitle = "";
  let mode: "merge" | "exact" = "merge";

  // Scope
  const scopeBox = el("fieldset", { className: "choices" });
  scopeBox.append(el("legend", { text: t("rp_whatToRestore") }));
  const { label: wholeLabel, input: whole } = radio("scope", t("rp_allBookmarks"), true);
  const { label: folderLabel, input: folderRadio } = radio("scope", t("rp_oneFolder"), false);
  const picker = el("div");
  picker.hidden = true;
  const chosen = el("div", { className: "item-meta" });
  scopeBox.append(wholeLabel, folderLabel, picker, chosen);

  // Mode
  const modeBox = el("fieldset", { className: "choices" });
  modeBox.append(el("legend", { text: t("rp_how") }));
  const { label: mergeLabel, input: merge } = radio("mode", t("rp_modeMerge"), true);
  const { label: exactLabel, input: exact } = radio("mode", t("rp_modeExact"), false);
  modeBox.append(mergeLabel, exactLabel);

  const previewBox = statusLine();
  const previewButton = button(t("rp_preview"));
  const restoreButton = button(t("rp_restoreAction"), "primary");
  restoreButton.disabled = true;
  root.append(scopeBox, modeBox, previewButton, previewBox, restoreButton, back);

  const resetPreview = () => {
    restoreButton.disabled = true;
    setStatus(previewBox, "");
  };

  whole.addEventListener("change", () => {
    scope = "all";
    picker.hidden = true;
    chosen.textContent = "";
    resetPreview();
  });
  folderRadio.addEventListener("change", () => {
    picker.hidden = false;
    scope = "";
    chosen.textContent = t("rp_pickFolderBelow");
    resetPreview();
  });
  merge.addEventListener("change", () => {
    mode = "merge";
    resetPreview();
  });
  exact.addEventListener("change", () => {
    mode = "exact";
    resetPreview();
  });

  const pick = (folder: FolderInfo) => {
    scope = folder.id;
    scopeTitle = folder.title;
    chosen.textContent = t("rp_folder", { name: folder.title || t("rp_untitled") });
    resetPreview();
  };
  renderFolderPicker(picker, tree.folders, pick);

  previewButton.addEventListener("click", async () => {
    if (scope === "") {
      setStatus(previewBox, t("rp_pickFolderFirst"), "error");
      return;
    }
    previewButton.disabled = true;
    setStatus(previewBox, t("rp_working"));
    const reply = await ask<{
      counts: { restored: number; updated: number; moved: number; deleted: number; skipped: number };
      sample: { restored: string[]; updated: string[]; moved: string[]; deleted: string[] };
    }>({ type: "PREVIEW_RESTORE", pointId: point.id, mode, scope });
    previewButton.disabled = false;
    if (!reply.ok) {
      setStatus(previewBox, describeError(reply.error), "error");
      return;
    }
    previewBox.replaceChildren();
    const { counts, sample } = reply;
    const lines: Array<[string, number, string[]]> = [
      ["rp_previewRestored", counts.restored, sample.restored],
      ["rp_previewUpdated", counts.updated, sample.updated],
      ["rp_previewMoved", counts.moved, sample.moved],
      ["rp_previewDeleted", counts.deleted, sample.deleted],
    ];
    const total = lines.reduce((sum, [, n]) => sum + n, 0);
    if (total === 0) {
      previewBox.textContent = t("rp_nothingToDo");
      return;
    }
    for (const [labelKey, n, titles] of lines) {
      if (n === 0) continue;
      previewBox.append(el("strong", { text: tp(labelKey, n) }));
      if (titles.length > 0) {
        const shown = titles.map((title) => title || t("rp_untitled")).join(", ");
        const text =
          n > titles.length ? t("rp_sampleMore", { titles: shown, more: formatNumber(n - titles.length) }) : shown;
        previewBox.append(el("div", { className: "item-meta", text }));
      }
    }
    if (counts.skipped > 0) {
      previewBox.append(el("div", { className: "item-meta", text: tp("rp_skipped", counts.skipped) }));
    }
    restoreButton.disabled = false;
  });

  const asked = tree.folders.find(({ id }) => id === folderId);
  if (asked) {
    folderRadio.checked = true;
    pick(asked);
    // What it does to that folder is the first thing to know.
    previewButton.click();
  }

  restoreButton.addEventListener("click", async () => {
    const date = formatDate(point.createdAt);
    const name = scopeTitle || t("rp_untitled");
    const warning =
      mode === "exact"
        ? scope === "all"
          ? t("rp_confirmExactAll", { date })
          : t("rp_confirmExactFolder", { date, name })
        : scope === "all"
          ? t("rp_confirmMergeAll", { date })
          : t("rp_confirmMergeFolder", { date, name });
    if (!(await ctx.confirm(warning, t("rp_restoreAction")))) return;
    restoreButton.disabled = true;
    const reply = await ask<{ started: true }>({ type: "START_RESTORE", pointId: point.id, mode, scope });
    if (!reply.ok) {
      setStatus(previewBox, describeError(reply.error), "error");
      restoreButton.disabled = false;
      return;
    }
    renderProgress(app, ctx);
  });
}

/** Folders as a tree, children drawn only when their parent is opened. */
function renderFolderPicker(container: HTMLElement, folders: FolderInfo[], onPick: (folder: FolderInfo) => void): void {
  const byParent = new Map<string, FolderInfo[]>();
  const ids = new Set(folders.map((f) => f.id));
  for (const folder of folders) {
    // Folders directly under a built-in root have a parent that isn't listed.
    const key = ids.has(folder.parent) ? folder.parent : "";
    const siblings = byParent.get(key);
    if (siblings) siblings.push(folder);
    else byParent.set(key, [folder]);
  }

  let selected: HTMLElement | undefined;
  const draw = (parentKey: string, into: HTMLElement) => {
    const list = el("ul", { className: "folders" });
    list.dataset.xnList = "";
    for (const folder of byParent.get(parentKey) ?? []) {
      const title = folder.title || t("rp_untitled");
      const item = el("li");
      const line = el("div", { className: "folder" });
      const name = button(title, "ghost");
      name.classList.add("name");
      line.append(name);
      item.append(line);
      list.append(item);

      if (byParent.has(folder.id)) {
        const toggle = iconButton("chevron", t("rp_subfolders", { name: title }), { tone: "ghost", align: "start" });
        toggle.setAttribute("aria-expanded", "false");
        line.prepend(toggle);
        let opened: HTMLElement | undefined;
        toggle.addEventListener("click", () => {
          toggle.setAttribute("aria-expanded", String(!opened));
          if (opened) {
            opened.remove();
            opened = undefined;
            return;
          }
          opened = el("div");
          item.append(opened);
          draw(folder.id, opened);
        });
        // A built-in folder is only the way to the person's own ones.
        if (folder.parent === "") toggle.click();
      }
      name.addEventListener("click", () => {
        selected?.removeAttribute("aria-pressed");
        selected = name;
        name.setAttribute("aria-pressed", "true");
        onPick(folder);
      });
    }
    into.append(list);
  };
  if ((byParent.get("")?.length ?? 0) === 0) {
    container.append(el("div", { className: "item-meta", text: t("rp_noFolders") }));
    return;
  }
  draw("", container);
}

// --- Progress -----------------------------------------------------------------

const PROGRESS_POLL_MS = 700;

function renderProgress(app: HTMLElement, ctx: ViewContext): void {
  const root = el("div", { className: "stack" });
  app.replaceChildren(root);
  root.append(el("h2", { className: "view-title", text: t("rp_restoring") }));
  const message = el("p", { className: "view-subtitle" });
  message.id = "restore-progress";
  const bar = el("progress");
  bar.setAttribute("aria-labelledby", message.id);
  bar.max = 1;
  bar.value = 0;
  const result = statusLine();
  const done = button(t("rp_doneButton"), "primary");
  done.hidden = true;
  // A finished restore stays reported until dismissed here; without this the
  // view would show it again on every open, and Done would loop back to it.
  done.addEventListener("click", async () => {
    await ask({ type: "DISMISS_RESTORE_PROGRESS" });
    await ctx.rerender();
  });
  root.append(message, bar, result, done);

  let stopped = false;
  const tick = async () => {
    if (stopped || !app.contains(root)) return;
    const reply = await ask<{ progress: RestoreProgress }>({ type: "GET_RESTORE_PROGRESS" });
    if (stopped || !app.contains(root)) return;
    if (reply.ok) {
      const p = reply.progress;
      bar.max = Math.max(p.total, 1);
      bar.value = p.applied;
      if (p.phase === "preparing") message.textContent = t("rp_prepare");
      else if (p.phase === "applying") {
        message.textContent = t("rp_applying", { applied: formatNumber(p.applied), total: formatNumber(p.total) });
      } else if (p.phase === "finishing") message.textContent = t("rp_finishing");
      else if (p.phase === "done") {
        stopped = true;
        message.textContent = t("rp_done");
        bar.value = bar.max;
        const c = p.counts;
        result.textContent = c
          ? t("rp_doneCounts", {
              restored: formatNumber(c.restored),
              updated: formatNumber(c.updated),
              moved: formatNumber(c.moved),
              deleted: formatNumber(c.deleted),
            })
          : "";
        done.hidden = false;
        return;
      } else if (p.phase === "error") {
        stopped = true;
        message.textContent = t("rp_stopped");
        setStatus(result, p.error ? describeError(p.error) : t("rp_err_generic"), "error");
        done.hidden = false;
        return;
      } else if (p.phase === "idle") {
        stopped = true;
        void ctx.rerender();
        return;
      }
    }
    setTimeout(() => void tick(), PROGRESS_POLL_MS);
  };
  void tick();
}
