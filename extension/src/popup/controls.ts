// The popup's buttons and status lines in the shared design system's markup
// (@xenonbrowser/design), one place for both of its views.

const icon = (paths: string, className = ""): string =>
  `<svg class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

export const ICONS = {
  account: icon('<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'),
  settings: icon(
    '<path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82A1.65 1.65 0 0 0 3 9.09H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 4.6a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>',
  ),
  history: icon('<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/><path d="M12 7v5l3 2"/>'),
  back: icon('<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>', "arrow"),
  chevron: icon('<path d="m9 6 6 6-6 6"/>', "arrow"),
  sync: icon(
    '<path d="M4 11a8 8 0 0 1 14-4l2 2"/><path d="M20 4v5h-5"/><path d="M20 13a8 8 0 0 1-14 4l-2-2"/><path d="M4 20v-5h5"/>',
  ),
  disconnect: icon('<path d="M10 4H5v16h5"/><path d="M10 12h10"/><path d="m16 8 4 4-4 4"/>', "arrow"),
  add: icon('<path d="M12 5v14"/><path d="M5 12h14"/>'),
  restore: icon('<path d="M4 9h10a6 6 0 0 1 0 12h-3"/><path d="m8 5-4 4 4 4"/>'),
  pin: icon('<path d="M8 3h8"/><path d="M9 3v7l-3 4h12l-3-4V3"/><path d="M12 14v7"/>'),
  unpin: icon('<path d="M8 3h8"/><path d="M9 3v7l-3 4h12l-3-4V3"/><path d="M12 14v7"/><path d="m4 4 16 16"/>'),
  rename: icon('<path d="M4 20h4L19 9l-4-4L4 16v4"/><path d="m13 7 4 4"/>'),
  download: icon('<path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>'),
  check: icon('<path d="m5 12 5 5L20 7"/>'),
  open: icon('<path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M18 14v6H4V6h6"/>'),
  remove: icon(
    '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="m6 7 1 13h10l1-13"/><path d="M10 11v5"/><path d="M14 11v5"/>',
  ),
} as const;

export function button(
  text: string,
  variant: "primary" | "secondary" | "ghost" | "danger" = "secondary",
): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.dataset.xnButton = variant;
  node.textContent = text;
  return node;
}

/** A button showing only an icon. `label` is its accessible name and tooltip,
 * which `align` keeps inside the popup. */
export function iconButton(
  name: keyof typeof ICONS,
  label: string,
  options: { tone?: "primary" | "ghost" | "danger"; align?: "start" | "end"; below?: boolean } = {},
): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.dataset.xnButton = "icon";
  node.dataset.xnSize = "sm";
  if (options.tone) node.dataset.xnTone = options.tone;
  node.setAttribute("aria-label", label);
  node.dataset.xnTooltip = label;
  node.dataset.xnTooltipAlign = options.align ?? "end";
  if (options.below) node.dataset.xnTooltipPlacement = "bottom";
  node.innerHTML = ICONS[name];
  return node;
}

/** Shows `text` in a status line, as an error or as plain progress. */
export function setStatus(node: HTMLElement, text: string, tone?: "error"): void {
  if (tone) node.dataset.xnTone = tone;
  else delete node.dataset.xnTone;
  node.textContent = text;
}

/** The markup of an empty status line. */
export const STATUS_LINE_HTML = '<div class="status-message" id="status" data-xn-status="inline" role="status"></div>';

export function statusLine(text = "", tone?: "error"): HTMLElement {
  const node = document.createElement("div");
  node.className = "status-message";
  node.dataset.xnStatus = "inline";
  node.setAttribute("role", "status");
  setStatus(node, text, tone);
  return node;
}
