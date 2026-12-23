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
export type HandoffResult = "opened" | "declined" | "unavailable";

export const VAULT_CAPABILITIES = ["bookmarks", "tabs", "devices", "edit"] as const;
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
  | { op: "bookmark.delete"; id: string }
  | { op: "folder.create"; title: string; parentId: string | null }
  | { op: "folder.rename"; id: string; title: string }
  | { op: "folder.delete"; id: string }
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

type ReplyType =
  | "ready"
  | "opened"
  | "declined"
  | "vault.unlocked"
  | "vault.denied"
  | "vault.snapshot"
  | "vault.mutated"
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
function isReply(event: MessageEvent, nonce: string, types: readonly ReplyType[]): event is MessageEvent<BridgeReply> {
  const data = event.data as Partial<BridgeReply> | null;
  return (
    event.origin === window.location.origin &&
    !!data &&
    data.channel === HANDOFF_CHANNEL &&
    data.v === HANDOFF_VERSION &&
    data.nonce === nonce &&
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
      if (isReply(event, nonce, types)) done(event.data);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    window.addEventListener("message", listen);
    post({ nonce, ...message });
  });
}

/** The actions an installed client on this device offers, or null when none answers. */
export async function detectClient(timeoutMs = 800): Promise<HandoffAction[] | null> {
  const reply = await exchange({ type: "hello" }, ["ready"], timeoutMs);
  if (!reply || !Array.isArray(reply.actions)) return null;
  return HANDOFF_ACTIONS.filter((action) => (reply.actions as unknown[]).includes(action));
}

const VERIFIER = /^[0-9a-f]{64}$/;

/** Asks the installed client to open `action`. "opened" only means its own
 * screen is showing: the portal learns the outcome from the service. A client
 * that needs its own session answers with the hash of a secret it keeps.
 * `authorize` hands that hash to the service, then the client is told to redeem. */
export async function openInClient(
  action: HandoffAction,
  authorize: (verifier: string) => Promise<void>,
  timeoutMs = 5000,
): Promise<HandoffResult> {
  const actions = await detectClient();
  if (!actions?.includes(action)) return "unavailable";
  const reply = await exchange({ type: "open", action }, ["opened", "declined"], timeoutMs);
  if (!reply) return "unavailable";
  if (reply.type !== "opened" || reply.action !== action) return "declined";
  if (typeof reply.verifier === "string" && VERIFIER.test(reply.verifier)) {
    await authorize(reply.verifier);
    post({ type: "authorized", action, nonce: reply.nonce });
  }
  return "opened";
}

export async function unlockClientVault(
  timeoutMs = 65_000,
): Promise<
  | { ok: true; sessionId: string; capabilities: HostedVaultCapability[]; expiresAt: number }
  | { ok: false; reason: VaultUnlockReason }
> {
  const actions = await detectClient();
  if (!actions?.includes("vault")) return { ok: false, reason: "unavailable" };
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
  const expiresAt = typeof reply.expiresAt === "number" ? reply.expiresAt : Date.now() + 15 * 60_000;
  return { ok: true, sessionId: reply.sessionId, capabilities, expiresAt };
}

function parseErrorCode(raw: unknown): VaultBridgeErrorCode {
  if (raw === "locked" || raw === "invalid" || raw === "unsupported" || raw === "failed" || raw === "declined") {
    return raw;
  }
  return "failed";
}

export async function readClientVault(
  sessionId: string,
  timeoutMs = 10_000,
): Promise<{ ok: true; snapshot: HostedVaultSnapshot } | { ok: false; code: VaultBridgeErrorCode }> {
  const reply = await exchange({ type: "vault.read", sessionId }, ["vault.snapshot", "vault.error"], timeoutMs);
  if (!reply) return { ok: false, code: "unavailable" };
  if (reply.type === "vault.error") return { ok: false, code: parseErrorCode(reply.code) };
  const parsed = snapshotSchema.safeParse(reply.snapshot);
  if (!parsed.success) return { ok: false, code: "failed" };
  return { ok: true, snapshot: parsed.data };
}

export async function mutateClientVault(
  sessionId: string,
  mutation: HostedVaultMutation,
  timeoutMs = mutation.op === "folder.delete" ? 65_000 : 10_000,
): Promise<{ ok: true; snapshot: HostedVaultSnapshot } | { ok: false; code: VaultBridgeErrorCode }> {
  const reply = await exchange(
    { type: "vault.mutate", sessionId, mutation },
    ["vault.mutated", "vault.error"],
    timeoutMs,
  );
  if (!reply) return { ok: false, code: "unavailable" };
  if (reply.type === "vault.error") return { ok: false, code: parseErrorCode(reply.code) };
  const parsed = snapshotSchema.safeParse(reply.snapshot);
  if (!parsed.success) return { ok: false, code: "failed" };
  return { ok: true, snapshot: parsed.data };
}

/** Sends a best-effort lock notice to the installed client so its ephemeral
 * bridge session closes immediately. */
export function lockClientVault(sessionId: string): void {
  post({ nonce: crypto.randomUUID(), type: "vault.lock", sessionId });
}
