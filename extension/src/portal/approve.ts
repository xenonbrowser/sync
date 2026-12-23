// Trusted extension approval window for `xenon-account-handoff` `vault.unlock`
// and non-empty `folder.delete` confirmations. Uses `textContent` exclusively
// so folder names or query parameters can never inject markup.
const params = new URLSearchParams(window.location.search);
const requestId = params.get("req") ?? "";
const portalOrigin = params.get("origin") ?? "https://account.xenonbrowser.com";
const kind = params.get("kind") ?? "vault.unlock";

const titleEl = document.getElementById("title");
const descEl = document.getElementById("description");
const originEl = document.getElementById("origin");
const approveEl = document.getElementById("approve") as HTMLButtonElement | null;
const APPROVE_DELAY_MS = 500;

if (originEl) originEl.textContent = portalOrigin;

if (kind === "folder.delete") {
  const folderName = (params.get("folder") ?? "").trim();
  const rawItems = Number.parseInt(params.get("items") ?? "1", 10);
  const items = Number.isFinite(rawItems) && rawItems > 0 ? rawItems : 1;
  const noun = items === 1 ? "item" : "items";
  if (titleEl) titleEl.textContent = "Delete folder and its contents?";
  if (descEl) {
    descEl.textContent = folderName
      ? `Allow Xenon Account to permanently delete "${folderName}" and its ${items} ${noun}? This deletion syncs to your connected devices.`
      : `Allow Xenon Account to permanently delete this folder and its ${items} ${noun}? This deletion syncs to your connected devices.`;
  }
  if (approveEl) {
    approveEl.textContent = "Delete folder";
    approveEl.dataset.xnButton = "danger";
  }
}

export {};

let answered = false;

function respond(approved: boolean) {
  if (answered) return;
  answered = true;
  chrome.runtime.sendMessage({ type: "PORTAL_APPROVE", requestId, approved }, () => {
    window.close();
  });
}

// Approve only becomes clickable after a short delay, so a click the person was
// already making when the window opened cannot approve it.
if (approveEl) approveEl.disabled = true;
window.addEventListener("load", () => {
  setTimeout(() => {
    if (approveEl) approveEl.disabled = false;
  }, APPROVE_DELAY_MS);
});

approveEl?.addEventListener("click", () => respond(true));
document.getElementById("deny")?.addEventListener("click", () => respond(false));
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") respond(false);
});
