// Trusted extension approval window for `xenon-account-handoff` `vault.unlock`
// and non-empty `folder.delete` confirmations. Uses `textContent` exclusively
// so folder names or query parameters can never inject markup.
import { PORTAL_ORIGIN } from "../hosted/service";
import { initI18n, t } from "../i18n";

const params = new URLSearchParams(window.location.search);
const requestId = params.get("req") ?? "";
const APPROVE_DELAY_MS = 500;

const setText = (id: string, text: string) => {
  const node = document.getElementById(id);
  if (node) node.textContent = text;
};
const approveEl = document.getElementById("approve") as HTMLButtonElement | null;

setText("origin", params.get("origin") ?? PORTAL_ORIGIN);

function describe(): void {
  setText("deny", t("common_cancel"));
  if (params.get("kind") !== "folder.delete") {
    setText("title", t("approve_unlockTitle"));
    setText("description", t("approve_unlockBody"));
    setText("approve", t("approve_unlock"));
    return;
  }
  const folder = (params.get("folder") ?? "").trim();
  const items = Math.max(1, Number.parseInt(params.get("items") ?? "", 10) || 1);
  setText("title", t("approve_deleteTitle"));
  setText("description", t(folder ? "approve_deleteBody" : "approve_deleteBodyUnnamed", { folder, items }));
  setText("approve", t("approve_delete"));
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

approveEl?.addEventListener("click", () => respond(true));
document.getElementById("deny")?.addEventListener("click", () => respond(false));
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") respond(false);
});
