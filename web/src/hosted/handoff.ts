// Portal side of the installed-client handoff and extension-backed Vault
// bridge, version 1 (docs/protocol.md, "Hosted portal handoff"). Messages stay
// inside this window and carry no account ID, session token, encryption key, or
// recovery kit: the installed client prompts for consent in its own UI and
// keeps all cryptographic operations inside its own process.
import { z } from "zod";
import type { VaultBookmark, VaultFolder, VaultTab, VaultTabGroup, VaultWindow } from "@/vault/types";

export const HANDOFF_CHANNEL = "xenon-account-handoff";
export const HANDOFF_VERSION = 1;

export const HANDOFF_ACTIONS = ["setup", "pair", "recover", "restore", "vault"] as const;
export type HandoffAction = (typeof HANDOFF_ACTIONS)[number];
/** `notOffered`: a client answered, but it can't do this now. */
export type HandoffResult = "opened" | "declined" | "notOffered" | "unavailable";

export const VAULT_CAPABILITIES = ["bookmarks", "tabs", "devices", "edit", "points", "icons"] as const;
export type HostedVaultCapability = (typeof VAULT_CAPABILITIES)[number];

export type VaultUnlockReason = "unavailable" | "declined" | "unconfigured" | "timeout";
export type VaultBridgeErrorCode = "locked" | "invalid" | "unsupported" | "failed" | "unavailable" | "declined";

export interface HostedVaultDevice {
  id: string;
  name: string;
}

export interface HostedVaultSnapshot {
  bookmarks: VaultBookmark[];
  folders: VaultFolder[];
  tabs: VaultTab[];
  windows: VaultWindow[];
  tabGroups: VaultTabGroup[];
  devices: HostedVaultDevice[];
  loadedAt: number;
}

export type HostedVaultMutation =
  | { op: "bookmark.create"; title: string; url: string; parentId: string | null }
  | { op: "bookmark.update"; id: string; title: string; url: string }
  | { op: "folder.create"; title: string; parentId: string | null }
  | { op: "folder.rename"; id: string; title: string }
  /** Bookmarks and folders, put before the sibling `beforeId` or last. */
  | { op: "items.move"; ids: string[]; parentId: string; beforeId: string | null }
  | { op: "items.delete"; ids: string[] }
  | { op: "device.rename"; deviceId: string; name: string };

const snapshotSchema = z.object({
  bookmarks: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      url: z.string(),
      parent: z.string().nullable(),
      position: z.string(),
    }),
  ),
  folders: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      parent: z.string().nullable(),
      position: z.string(),
      builtIn: z.boolean().default(false),
    }),
  ),
  tabs: z.array(
    z.object({
      id: z.string(),
      deviceId: z.string(),
      windowId: z.string(),
      groupId: z.string().nullable(),
      url: z.string(),
      title: z.string(),
      pinned: z.boolean(),
      index: z.number(),
      active: z.boolean(),
    }),
  ),
  windows: z.array(
    z.object({
      id: z.string(),
      deviceId: z.string(),
      focused: z.boolean(),
      incognito: z.boolean(),
    }),
  ),
  tabGroups: z.array(
    z.object({
      id: z.string(),
      deviceId: z.string(),
      title: z.string(),
      color: z.string(),
      collapsed: z.boolean(),
    }),
  ),
  devices: z.array(z.object({ id: z.string(), name: z.string() })),
  loadedAt: z.number(),
});

const linksSchema = z.object({
  links: z.array(z.object({ id: z.string(), state: z.enum(["ok", "gone", "unreachable", "skipped"]) })),
});
export type CheckedLink = z.infer<typeof linksSchema>["links"][number];

const iconsSchema = z.object({
  icons: z.array(z.object({ id: z.string(), icon: z.string().startsWith("data:image/png;base64,").nullable() })),
});

const pointsSchema = z.object({
  points: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      createdAt: z.string(),
      deviceId: z.string().nullable(),
      bookmarkCount: z.number(),
      pinned: z.boolean(),
    }),
  ),
});
export type VaultPoint = z.infer<typeof pointsSchema>["points"][number];

const pointChangesSchema = z.object({
  counts: z.object({ added: z.number(), removed: z.number(), edited: z.number(), moved: z.number() }),
  changes: z.array(
    z.object({
      id: z.string(),
      change: z.enum(["added", "removed", "edited", "moved"]),
      kind: z.enum(["bookmark", "folder"]),
      title: z.string(),
      url: z.string().nullable(),
      inside: z.number(),
      folder: z.object({ id: z.string(), path: z.array(z.string()), restorable: z.boolean() }),
      movedTo: z.array(z.string()).nullable(),
      was: z.object({ title: z.string(), url: z.string().nullable() }).nullable(),
    }),
  ),
});
export type PointChanges = z.infer<typeof pointChangesSchema>;
export type PointChange = PointChanges["changes"][number];

type ReplyType =
  | "ready"
  | "opened"
  | "declined"
  | "vault.unlocked"
  | "vault.denied"
  | "vault.snapshot"
  | "vault.changed"
  | "vault.mutated"
  | "vault.checked"
  | "vault.iconSet"
  | "vault.pointList"
  | "vault.compared"
  | "vault.locked"
  | "vault.error";

interface BridgeReply {
  channel: typeof HANDOFF_CHANNEL;
  v: number;
  type: ReplyType;
  nonce: string;
  [key: string]: unknown;
}

// Only this origin can answer: the page itself, or an installed client's
// script running in it. A framed or opening page of another origin cannot.
function isMessage(event: MessageEvent, types: readonly ReplyType[]): event is MessageEvent<BridgeReply> {
  const data = event.data as Partial<BridgeReply> | null;
  return (
    event.origin === window.location.origin &&
    !!data &&
    data.channel === HANDOFF_CHANNEL &&
    data.v === HANDOFF_VERSION &&
    typeof data.type === "string" &&
    (types as readonly string[]).includes(data.type)
  );
}

const post = (message: Record<string, unknown>) =>
  window.postMessage({ channel: HANDOFF_CHANNEL, v: HANDOFF_VERSION, ...message }, window.location.origin);

function exchange(
  message: Record<string, unknown>,
  types: readonly ReplyType[],
  timeoutMs: number,
): Promise<BridgeReply | null> {
  const nonce = crypto.randomUUID();
  return new Promise((resolve) => {
    const done = (reply: BridgeReply | null) => {
      window.removeEventListener("message", listen);
      clearTimeout(timer);
      resolve(reply);
    };
    const listen = (event: MessageEvent) => {
      if (isMessage(event, types) && event.data.nonce === nonce) done(event.data);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    window.addEventListener("message", listen);
    post({ nonce, ...message });
  });
}

/** The actions an installed client on this device offers, or null when none
 * answers. A browser may have to start the extension first, which takes longer
 * on a busy computer. The wait must leave time to send `open` while the click
 * still counts as user activation, about five seconds. */
export async function detectClient(timeoutMs = 3000): Promise<HandoffAction[] | null> {
  const reply = await exchange({ type: "hello" }, ["ready"], timeoutMs);
  if (!reply || !Array.isArray(reply.actions)) return null;
  return HANDOFF_ACTIONS.filter((action) => (reply.actions as unknown[]).includes(action));
}

export interface RestorePreset {
  point?: string;
  folder?: string;
}

const VERIFIER = /^[0-9a-f]{64}$/;

/** Asks the installed client to open `action`. "opened" only means its own
 * screen is showing: the portal learns the outcome from the service. A client
 * that needs its own session answers with the hash of a secret it keeps.
 * `authorize` hands that hash to the service, then the client is told to redeem.
 * The client answers every `open`, but only once the browser made its window,
 * which takes many seconds on a busy computer. The wait ends for a client that
 * stopped in between. */
export async function openInClient(
  action: HandoffAction,
  authorize: (verifier: string) => Promise<void>,
  /** What the client's restore screen starts with. */
  preset: RestorePreset = {},
  timeoutMs = 30_000,
): Promise<HandoffResult> {
  const actions = await detectClient();
  if (!actions?.includes(action)) return actions ? "notOffered" : "unavailable";
  const reply = await exchange({ type: "open", action, ...preset }, ["opened", "declined"], timeoutMs);
  if (reply?.type !== "opened" || reply.action !== action) return "declined";
  if (typeof reply.verifier === "string" && VERIFIER.test(reply.verifier)) {
    await authorize(reply.verifier);
    post({ type: "authorized", action, nonce: reply.nonce });
  }
  return "opened";
}

export async function unlockClientVault(timeoutMs = 65_000): Promise<
  | {
      ok: true;
      sessionId: string;
      capabilities: HostedVaultCapability[];
      /** When the client closes the session if the person does nothing. */
      expiresAt: number;
      /** When it closes it in any case. */
      endsAt: number;
    }
  | { ok: false; reason: VaultUnlockReason }
> {
  const actions = await detectClient();
  if (!actions?.includes("vault")) return { ok: false, reason: actions ? "unconfigured" : "unavailable" };
  const reply = await exchange({ type: "vault.unlock" }, ["vault.unlocked", "vault.denied"], timeoutMs);
  if (!reply) return { ok: false, reason: "timeout" };
  if (reply.type === "vault.denied") {
    const reason = reply.reason;
    if (reason === "unconfigured" || reason === "timeout" || reason === "declined") return { ok: false, reason };
    return { ok: false, reason: "declined" };
  }
  if (typeof reply.sessionId !== "string" || !reply.sessionId.length) return { ok: false, reason: "declined" };
  const rawCaps = Array.isArray(reply.capabilities) ? reply.capabilities : [];
  const capabilities = VAULT_CAPABILITIES.filter((cap) => rawCaps.includes(cap));
  const time = (value: unknown, minutes: number) => (typeof value === "number" ? value : Date.now() + minutes * 60_000);
  return {
    ok: true,
    sessionId: reply.sessionId,
    capabilities,
    expiresAt: time(reply.expiresAt, 15),
    endsAt: time(reply.endsAt, 60),
  };
}

function parseErrorCode(raw: unknown): VaultBridgeErrorCode {
  if (raw === "locked" || raw === "invalid" || raw === "unsupported" || raw === "failed" || raw === "declined") {
    return raw;
  }
  return "failed";
}

export type BridgeResult<T> = { ok: true; value: T } | { ok: false; code: VaultBridgeErrorCode };

/** One request of an open session, and its checked reply. */
async function ask<T>(
  message: Record<string, unknown>,
  type: ReplyType,
  schema: z.ZodType<T>,
  timeoutMs: number,
): Promise<BridgeResult<T>> {
  const reply = await exchange(message, [type, "vault.error"], timeoutMs);
  if (!reply) return { ok: false, code: "unavailable" };
  if (reply.type === "vault.error") return { ok: false, code: parseErrorCode(reply.code) };
  const parsed = schema.safeParse(reply);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, code: "failed" };
}

const withSnapshot = z.object({ snapshot: snapshotSchema }).transform(({ snapshot }): HostedVaultSnapshot => snapshot);

export const readClientVault = (sessionId: string, timeoutMs = 10_000) =>
  ask({ type: "vault.read", sessionId }, "vault.snapshot", withSnapshot, timeoutMs);

/** Hands over every snapshot the client sends by itself while the session is
 * open, because something in the Vault changed. Returns how to stop. */
export function watchClientVault(sessionId: string, onChange: (snapshot: HostedVaultSnapshot) => void): () => void {
  const listen = (event: MessageEvent) => {
    if (!isMessage(event, ["vault.changed"]) || event.data.sessionId !== sessionId) return;
    const parsed = snapshotSchema.safeParse(event.data.snapshot);
    if (parsed.success) onChange(parsed.data);
  };
  window.addEventListener("message", listen);
  return () => window.removeEventListener("message", listen);
}

// Longer than the client waits for the person to answer its own prompt.
const ASKING_MS = 65_000;

export const mutateClientVault = (
  sessionId: string,
  mutation: HostedVaultMutation,
  timeoutMs = mutation.op.startsWith("items.") ? ASKING_MS : 10_000,
) => ask({ type: "vault.mutate", sessionId, mutation }, "vault.mutated", withSnapshot, timeoutMs);

/** Has the client ask up to 25 sites whether these bookmarks
 * still work. The first request of a check opens the client's own prompt, so it
 * has to follow a click. An empty one ends the check. */
export const checkClientLinks = (sessionId: string, ids: string[]) =>
  ask({ type: "vault.check", sessionId, ids }, "vault.checked", linksSchema, ASKING_MS + 30_000);

/** The icons of up to 100 bookmarks' sites, as the client's browser has them. */
export const readClientIcons = (sessionId: string, ids: string[]) =>
  ask({ type: "vault.icons", sessionId, ids }, "vault.iconSet", iconsSchema, 30_000);

/** The account's restore points, newest first. */
export const readClientPoints = (sessionId: string) =>
  ask({ type: "vault.points", sessionId }, "vault.pointList", pointsSchema, 30_000);

/** What changed after `point`, until `until` was made or, without it, until now. */
export const compareClientPoints = (sessionId: string, point: string, until?: string) =>
  ask(
    { type: "vault.compare", sessionId, point, ...(until && { until }) },
    "vault.compared",
    pointChangesSchema,
    60_000,
  );

/** Sends a best-effort lock notice to the installed client so its ephemeral
 * bridge session closes immediately. */
export function lockClientVault(sessionId: string): void {
  post({ nonce: crypto.randomUUID(), type: "vault.lock", sessionId });
}
