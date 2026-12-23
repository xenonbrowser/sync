// The public status page (status.xenonbrowser.com): a static page and feed,
// built from synthetic checks and the incident updates in incidents.json
// (docs/deployment.md, "Status page"). Nothing here runs against the account
// service when someone reads the page: the build bakes the result in, so the
// page stays readable while that service is down.
//
// The build and the design checks run this file directly in Node, so it
// imports nothing.

export const COMPONENTS = [
  { id: "sign-in", title: "Sign-in", meta: "Passkeys, email codes and account sessions" },
  { id: "sync", title: "Synchronization", meta: "Encrypted changes and live updates between devices" },
  { id: "storage", title: "Storage", meta: "Encrypted restore points, export and deletion" },
  { id: "email", title: "Email delivery", meta: "Sign-in codes for accounts that use email" },
] as const;

export type ComponentId = (typeof COMPONENTS)[number]["id"];
export type ComponentStatus = "operational" | "degraded" | "outage" | "unknown";
export type Impact = "degraded" | "outage";
export type UpdateState = "investigating" | "identified" | "monitoring" | "resolved";
export type Overall = "healthy" | "partial" | "outage" | "unknown" | "recovered";

/** One synthetic check, as the build ran it. Only whether it answered is kept. */
export interface CheckResult {
  component: ComponentId;
  ok: boolean;
  at: string;
}

export interface IncidentUpdate {
  at: string;
  state: UpdateState;
  message: string;
}

export interface Incident {
  id: string;
  title: string;
  impact: Impact;
  components: ComponentId[];
  updates: IncidentUpdate[];
}

/** The public feed, served as status.json. Every field is listed here. */
export interface Feed {
  version: 1;
  generatedAt: string;
  components: { id: ComponentId; status: ComponentStatus; checkedAt: string | null }[];
  incidents: Incident[];
}

/** A check the operator configures in XENON_STATUS_CHECKS. Never published. */
export interface CheckConfig {
  component: ComponentId;
  url: string;
  method?: "GET" | "POST";
  body?: unknown;
}

/** The page says it is out of date when its feed is older than this. */
export const STALE_AFTER_MS = 15 * 60 * 1000;
/** Resolved incidents stay listed this long. */
export const HISTORY_MS = 14 * 24 * 60 * 60 * 1000;
/** After an incident resolves, the headline says so this long. */
export const RECOVERED_MS = 24 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 10_000;

const componentIds = new Set<string>(COMPONENTS.map((c) => c.id));
const impacts = new Set<string>(["degraded", "outage"]);
const states = new Set<string>(["investigating", "identified", "monitoring", "resolved"]);
const severity: Record<ComponentStatus, number> = { unknown: 0, operational: 1, degraded: 2, outage: 3 };

// What must never reach the public page: addresses, identifiers, network
// addresses, links and anything shaped like a key or token.
const forbidden: [RegExp, string][] = [
  [/[^\s@]+@[^\s@]+\.[^\s@]+/, "an email address"],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, "an identifier"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/, "a network address"],
  [/\b[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}\b/i, "a network address"],
  [/[a-z][a-z0-9+.-]*:\/\//i, "a link"],
  [/[A-Za-z0-9_-]{24,}/, "a key or token"],
];

function isoTime(value: unknown, where: string): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z$/.test(value) ||
    isNaN(Date.parse(value))
  )
    throw new Error(`${where}: expected a UTC time such as 2026-01-15T11:58:00Z`);
  return new Date(value).toISOString();
}

function publicText(value: unknown, max: number, where: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error(`${where}: expected text of 1 to ${max} characters`);
  for (const [pattern, what] of forbidden)
    if (pattern.test(value)) throw new Error(`${where}: must not contain ${what}`);
  return value.trim();
}

function exactKeys(value: unknown, keys: string[], where: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${where}: expected an object`);
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  if (extra.length) throw new Error(`${where}: unexpected ${extra.join(", ")}`);
  return value as Record<string, unknown>;
}

/** Checks incidents.json. The build stops rather than publish anything it refuses. */
export function parseIncidents(input: unknown): Incident[] {
  if (!Array.isArray(input)) throw new Error("incidents: expected a list");
  const seen = new Set<string>();
  return input.map((raw, i) => {
    const where = `incidents[${i}]`;
    const value = exactKeys(raw, ["id", "title", "impact", "components", "updates"], where);
    const id = value.id;
    if (typeof id !== "string" || !/^[a-z0-9-]{1,64}$/.test(id) || seen.has(id))
      throw new Error(`${where}.id: expected a unique slug of lowercase letters, digits and hyphens`);
    seen.add(id);
    if (typeof value.impact !== "string" || !impacts.has(value.impact))
      throw new Error(`${where}.impact: expected degraded or outage`);
    const components = value.components;
    if (!Array.isArray(components) || !components.length || components.some((c) => !componentIds.has(c)))
      throw new Error(`${where}.components: expected one or more of ${[...componentIds].join(", ")}`);
    if (!Array.isArray(value.updates) || !value.updates.length) throw new Error(`${where}.updates: expected a list`);
    const updates = value.updates.map((rawUpdate, j) => {
      const at = `${where}.updates[${j}]`;
      const update = exactKeys(rawUpdate, ["at", "state", "message"], at);
      if (typeof update.state !== "string" || !states.has(update.state))
        throw new Error(`${at}.state: expected ${[...states].join(", ")}`);
      return {
        at: isoTime(update.at, `${at}.at`),
        state: update.state as UpdateState,
        message: publicText(update.message, 500, `${at}.message`),
      };
    });
    updates.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return {
      id,
      title: publicText(value.title, 120, `${where}.title`),
      impact: value.impact as Impact,
      components: components as ComponentId[],
      updates,
    };
  });
}

/** Checks XENON_STATUS_CHECKS. Its URLs stay in the build; the feed never names them. */
export function parseChecks(input: unknown): CheckConfig[] {
  if (!Array.isArray(input)) throw new Error("XENON_STATUS_CHECKS: expected a JSON list");
  return input.map((raw, i) => {
    const where = `XENON_STATUS_CHECKS[${i}]`;
    const value = exactKeys(raw, ["component", "url", "method", "body"], where);
    if (typeof value.component !== "string" || !componentIds.has(value.component))
      throw new Error(`${where}.component: expected one of ${[...componentIds].join(", ")}`);
    if (typeof value.url !== "string" || !URL.canParse(value.url) || new URL(value.url).protocol !== "https:")
      throw new Error(`${where}.url: expected an https:// URL`);
    if (value.method !== undefined && value.method !== "GET" && value.method !== "POST")
      throw new Error(`${where}.method: expected GET or POST`);
    return value as unknown as CheckConfig;
  });
}

/** Runs each check once. A check passes on a 2xx answer within ten seconds;
 * an error, its message and the answer's body are dropped. */
export async function runChecks(checks: CheckConfig[], now: () => Date): Promise<CheckResult[]> {
  return Promise.all(
    checks.map(async ({ component, url, method = "GET", body }) => {
      const ok = await fetch(url, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      }).then(
        async (response) => {
          await response.body?.cancel();
          return response.ok;
        },
        () => false,
      );
      return { component, ok, at: now().toISOString() };
    }),
  );
}

const unresolved = (incident: Incident) => incident.updates[0].state !== "resolved";

/** The feed: each component from its checks, raised by any open incident. */
export function deriveFeed(checks: CheckResult[], incidents: Incident[], now: Date): Feed {
  const components = COMPONENTS.map(({ id }) => {
    const results = checks.filter((check) => check.component === id);
    const passed = results.filter((check) => check.ok).length;
    let status: ComponentStatus = !results.length
      ? "unknown"
      : passed === results.length
        ? "operational"
        : passed
          ? "degraded"
          : "outage";
    for (const incident of incidents)
      if (unresolved(incident) && incident.components.includes(id) && severity[incident.impact] > severity[status])
        status = incident.impact;
    const times = results.map((check) => check.at).sort();
    return { id, status, checkedAt: times.at(-1) ?? null };
  });
  const listed = incidents
    .filter((incident) => unresolved(incident) || now.getTime() - Date.parse(incident.updates[0].at) <= HISTORY_MS)
    .sort((a, b) => Date.parse(b.updates[0].at) - Date.parse(a.updates[0].at));
  return { version: 1, generatedAt: now.toISOString(), components, incidents: listed };
}

export function overall(feed: Feed, now: Date): Overall {
  const statuses = feed.components.map((c) => c.status);
  if (statuses.every((s) => s === "outage")) return "outage";
  if (statuses.some((s) => s === "outage" || s === "degraded")) return "partial";
  if (statuses.includes("unknown")) return "unknown";
  const recent = feed.incidents.some(
    (incident) => !unresolved(incident) && now.getTime() - Date.parse(incident.updates[0].at) <= RECOVERED_MS,
  );
  return recent ? "recovered" : "healthy";
}

export const isStale = (feed: Feed, now: Date) => now.getTime() - Date.parse(feed.generatedAt) > STALE_AFTER_MS;

// --- page ------------------------------------------------------------------

const HEADLINES: Record<Overall, string> = {
  healthy: "All systems operational",
  partial: "Some services are unavailable",
  outage: "Xenon Sync is unavailable",
  unknown: "Some services could not be checked",
  recovered: "Services have recovered",
};

const STALE_HEADLINE = "Status out of date";

const STATUS_LABEL: Record<ComponentStatus, { label: string; tone: string; icon: string }> = {
  operational: { label: "Operational", tone: "success", icon: "check" },
  degraded: { label: "Degraded", tone: "warning", icon: "alert" },
  outage: { label: "Outage", tone: "error", icon: "x" },
  unknown: { label: "Unknown", tone: "info", icon: "help" },
};

const OVERALL_ICON: Record<Overall, { tone: string; icon: string }> = {
  healthy: { tone: "success", icon: "check" },
  recovered: { tone: "success", icon: "check" },
  partial: { tone: "warning", icon: "alert" },
  outage: { tone: "error", icon: "x" },
  unknown: { tone: "info", icon: "help" },
};

const STATE_LABEL: Record<UpdateState, string> = {
  investigating: "Investigating",
  identified: "Identified",
  monitoring: "Monitoring",
  resolved: "Resolved",
};

// Lucide icon paths (ISC), drawn inline so the page loads nothing for them.
const ICONS: Record<string, string> = {
  check: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  alert:
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  x: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  refresh:
    '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
};

const icon = (name: string, className = "xn-status-icon") =>
  `<svg class="${className}" data-icon="${name}" aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;

const escape = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const timeFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const time = (iso: string) => `<time datetime="${iso}">${timeFormat.format(new Date(iso))} UTC</time>`;

const titleOf = (id: ComponentId) => COMPONENTS.find((c) => c.id === id)!.title;

function componentRow(component: Feed["components"][number]) {
  const { title, meta } = COMPONENTS.find((c) => c.id === component.id)!;
  const status = STATUS_LABEL[component.status];
  const checked = component.checkedAt ? `Checked ${time(component.checkedAt)}` : "Not checked automatically";
  return `<li data-xn-row class="xn-status-row" data-status="${component.status}">
              <div data-xn-row-main>
                <h3 data-xn-row-title class="xn-status-row-title">${title}</h3>
                <span data-xn-row-meta>${meta}</span>
                <span data-xn-row-meta>${checked}</span>
              </div>
              <span data-xn-badge data-xn-tone="${status.tone}" class="xn-status-badge">${icon(status.icon)}${status.label}</span>
            </li>`;
}

function incidentRow(incident: Incident) {
  const latest = incident.updates[0];
  const resolved = latest.state === "resolved";
  const badge = resolved
    ? `<span data-xn-badge data-xn-tone="success" class="xn-status-badge">${icon("check")}Resolved</span>`
    : `<span data-xn-badge data-xn-tone="${incident.impact === "outage" ? "error" : "warning"}" class="xn-status-badge">${icon(incident.impact === "outage" ? "x" : "alert")}${incident.impact === "outage" ? "Outage" : "Degraded"}</span>`;
  const updates = incident.updates
    .map(
      (update) => `<li class="xn-status-update">
                  <p class="xn-status-update-head"><strong>${STATE_LABEL[update.state]}</strong> · ${time(update.at)}</p>
                  <p class="xn-status-update-text">${escape(update.message)}</p>
                </li>`,
    )
    .join("\n                ");
  return `<li data-xn-row class="xn-status-incident" data-state="${latest.state}">
              <div data-xn-row-main>
                <h3 data-xn-row-title class="xn-status-row-title">${escape(incident.title)}</h3>
                <span data-xn-row-meta>Affects ${incident.components.map(titleOf).join(", ")}</span>
                <ol class="xn-status-updates" aria-label="Updates, newest first">
                ${updates}
                </ol>
              </div>
              ${badge}
            </li>`;
}

/** The whole page, for `feed` as read at `now`. status.js marks it out of
 * date in the reader's browser once the feed ages past STALE_AFTER_MS. */
export function renderPage(feed: Feed, now: Date): string {
  const state = overall(feed, now);
  const stale = isStale(feed, now);
  const head = OVERALL_ICON[state];
  const incidents = feed.incidents.length
    ? `<ul data-xn-list class="xn-status-list">
            ${feed.incidents.map(incidentRow).join("\n            ")}
          </ul>`
    : `<p class="xn-status-empty">No incidents in the past 14 days.</p>`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="description" content="Current status of the managed Xenon Sync service." />
    <title>Xenon Sync Status</title>
    <link rel="icon" type="image/svg+xml" href="./vendor/xenon-design/assets/sync-icon.svg" />
    <link rel="stylesheet" href="./vendor/xenon-design/styles/index.css" />
    <link rel="stylesheet" href="./status.css" />
    <script src="./status.js"></script>
  </head>
  <body data-xn-surface="marketing" data-xn-burst="subpage" class="xn-status-body" data-generated-at="${feed.generatedAt}" data-stale-after="${STALE_AFTER_MS}"${stale ? " data-stale" : ""}>
    <a data-xn-skip-link href="#status-main">Skip to main content</a>

    <div data-xn-container>
      <header data-xn-header class="xn-status-header">
        <a data-xn-brand href="./">
          <span aria-hidden="true" class="xn-status-brand-badge">
            <img src="./vendor/xenon-design/assets/sync-symbol.svg" alt="" width="24" height="24" />
          </span>
          <span data-xn-font="display">Xenon Sync Status</span>
        </a>
        <div data-xn-actions class="xn-status-actions">
          <button type="button" data-xn-button="icon" data-xn-tone="ghost" id="status-refresh" aria-label="Refresh" data-xn-tooltip="Refresh" data-xn-tooltip-placement="bottom">${icon("refresh")}</button>
          <button type="button" data-xn-button="icon" data-xn-tone="ghost" id="status-theme" aria-label="Switch to light theme" data-xn-tooltip="Switch to light theme" data-xn-tooltip-placement="bottom" data-xn-tooltip-align="end">${icon("sun", "xn-status-icon xn-status-icon-sun")}${icon("moon", "xn-status-icon xn-status-icon-moon")}</button>
        </div>
      </header>
    </div>

    <main id="status-main" class="xn-status-main">
      <div data-xn-container class="xn-status-content">
        <div class="xn-status-hero" data-overall="${state}">
          <h1 data-xn-heading="hero" class="xn-status-hero-title"><span data-xn-status="inline" data-xn-tone="${stale ? "info" : head.tone}" class="xn-status-hero-icon">${icon(stale ? "clock" : head.icon)}</span><span id="status-headline" data-stale-text="${STALE_HEADLINE}">${stale ? STALE_HEADLINE : HEADLINES[state]}</span></h1>
          <p class="xn-status-refreshed">${icon("clock")}<span>Last refreshed ${time(feed.generatedAt)}</span></p>
          <p data-xn-status="inline" data-xn-tone="warning" role="status" class="xn-status-stale" id="status-stale"${stale ? "" : " hidden"}>${icon("alert")}<span>This page has not refreshed for over ${STALE_AFTER_MS / 60000} minutes. The statuses below may be out of date.</span></p>
        </div>

        <section data-xn-section aria-labelledby="status-components-title" class="xn-status-section">
          <div data-xn-section-header>
            <h2 id="status-components-title" class="xn-status-heading">Services</h2>
          </div>
          <ul data-xn-list class="xn-status-list">
            ${feed.components.map(componentRow).join("\n            ")}
          </ul>
        </section>

        <section data-xn-section aria-labelledby="status-incidents-title" class="xn-status-section">
          <div data-xn-section-header>
            <h2 id="status-incidents-title" class="xn-status-heading">Incidents</h2>
          </div>
          ${incidents}
        </section>
      </div>

      <footer data-xn-footer class="xn-status-footer">
        <div data-xn-container>
          <div data-xn-footer-meta class="xn-status-footer-meta">
            <span>Copyright © 2026 Xenon Sync contributors. Licensed under GPLv3.</span>
            <nav aria-label="Legal notices" data-xn-actions>
              <a data-xn-link="muted" href="https://github.com/xenonbrowser/sync/blob/main/PRIVACY.md">Privacy</a>
              <a data-xn-link="muted" href="https://github.com/xenonbrowser/sync/blob/main/LICENSE">License</a>
              <a data-xn-link="muted" href="https://github.com/xenonbrowser/sync">Source</a>
              <a data-xn-link="muted" href="./vendor/xenon-design/NOTICE.md">Design notices</a>
            </nav>
          </div>
        </div>
      </footer>
    </main>
  </body>
</html>
`;
}
