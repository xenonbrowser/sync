// Trusted extension approval window for what the account portal may only do
// once the person agreed: `vault.unlock`, large deletes and link checks. Uses `textContent` exclusively
// so folder names or query parameters can never inject markup.
import { PORTAL_ORIGIN } from "../hosted/service";
import { formatNumber, initI18n, t } from "../i18n";
import { requestLinkAccess } from "./links";

const params = new URLSearchParams(window.location.search);
const requestId = params.get("req") ?? "";
const APPROVE_DELAY_MS = 500;

const setText = (id: string, text: string) => {
  const node = document.getElementById(id);
  if (node) node.textContent = text;
};
const approveEl = document.getElementById("approve") as HTMLButtonElement | null;

setText("origin", params.get("origin") ?? PORTAL_ORIGIN);

const kind = params.get("kind");
const items = Math.max(1, Number.parseInt(params.get("items") ?? "", 10) || 1);

function describe(): void {
  setText("deny", t("common_cancel"));
  if (kind === "links.check") {
    setText("title", t("approve_linksTitle"));
    setText("description", t("approve_linksBody", { items: formatNumber(items) }));
    setText("approve", t("approve_links"));
    return;
  }
  if (kind !== "folder.delete" && kind !== "items.delete") {
    setText("title", t("approve_unlockTitle"));
    setText("description", t("approve_unlockBody"));
    setText("approve", t("approve_unlock"));
    return;
  }
  if (kind === "items.delete") {
    setText("title", t("approve_deleteItemsTitle", { items: formatNumber(items) }));
    setText("description", t("approve_deleteItemsBody"));
    setText("approve", t("approve_deleteItems"));
  } else {
    const folder = (params.get("folder") ?? "").trim();
    setText("title", t("approve_deleteTitle"));
    setText("description", t(folder ? "approve_deleteBody" : "approve_deleteBodyUnnamed", { folder, items }));
    setText("approve", t("approve_delete"));
  }
  if (approveEl) approveEl.dataset.xnButton = "danger";
}

let answered = false;

function respond(approved: boolean) {
  if (answered) return;
  answered = true;
  chrome.runtime.sendMessage({ type: "PORTAL_APPROVE", requestId, approved }, () => {
    window.close();
  });
}

// Approve only becomes clickable once the window says what it approves, and
// after a short delay, so a click the person was already making when the
// window opened cannot approve it.
if (approveEl) approveEl.disabled = true;
const shown = initI18n().then(describe);
const delayed = new Promise<void>((resolve) =>
  window.addEventListener("load", () => setTimeout(resolve, APPROVE_DELAY_MS)),
);
void Promise.all([shown, delayed]).then(() => {
  if (approveEl) approveEl.disabled = false;
});

approveEl?.addEventListener("click", () => {
  if (kind !== "links.check") return respond(true);
  // The browser asks too, and only for a call made in the click itself.
  requestLinkAccess().then(respond, () => respond(false));
});
document.getElementById("deny")?.addEventListener("click", () => respond(false));
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") respond(false);
});
