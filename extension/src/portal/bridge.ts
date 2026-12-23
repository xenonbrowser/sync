// Extension-side handler for the hosted account portal's Vault bridge
// (docs/protocol.md, "Hosted portal handoff"). Keys and cryptographic work
// stay strictly inside the extension: an approved session is ephemeral,
// bound to a single tab on the exact portal origin, scoped to what this
// device actually syncs, and revoked on lock, idle/absolute timeout, tab
// close, off-origin navigation, or disconnect.
import { chainExcluded, createChainReader, localRules, type LocalRules } from "../bookmarks";
import { getEffectiveRules, isUrlBlocked, type EffectiveRules } from "../rulesets";
import { getActiveRemoteObjectsByType, getDevice, type DeviceRecord } from "../storage/db";
import { readCaptureSettings } from "../api/capture";
import { ReauthRequiredError } from "../api/http";
import { hostedOptIn, isHosted, isShareableUrl, PORTAL_ORIGIN } from "../hosted/service";
import { MAX_DEVICE_NAME } from "../hosted/crypto";
import { listHostedDevices, renameDevice } from "../hosted/vault";
import { openPopupWindow } from "../util/popup-window";
import { isSyncableUrl } from "../util/url-scheme";

export const PORTAL_APPROVE_PATH = "/portal-approve.html";
export const SESSION_IDLE_MS = 15 * 60_000;
export const SESSION_MAX_MS = 60 * 60_000;
export const APPROVAL_TIMEOUT_MS = 60_000;
/** The portal waits five seconds for `opened` (docs/protocol.md §18.2). */
export const HANDOFF_OPEN_MS = 4_500;
/** How long a handoff secret counts, here and at the service. */
export const HANDOFF_SECRET_MS = 2 * 60_000;
// After a declined or timed-out unlock prompt, the same tab gets no new prompt
// for this long, so a page cannot reopen the prompt each time it is closed.
const UNLOCK_RETRY_PAUSE_MS = 10_000;

const PROTECTED_BOOKMARK_IDS = new Set([
  "0",
  "1",
  "2",
  "3",
  "root________",
  "toolbar_____",
  "menu________",
  "unfiled_____",
  "mobile______",
]);

export const HANDOFF_SCREENS = ["setup", "pair", "recover", "restore"] as const;
/** The screens the portal can ask for. The page never does the work itself. */
export type HandoffScreen = (typeof HANDOFF_SCREENS)[number];
export type HandoffAction = HandoffScreen | "vault";

/** What this browser offers the portal. Nothing for a custom server or before
 * the user chose Xenon Account: the page then can't even tell it is here. */
export function handoffActions(device: DeviceRecord | undefined, optedIn: boolean): HandoffAction[] {
  if (device) return isHosted(device) ? ["setup", "pair", "restore", "vault"] : [];
  return optedIn ? ["setup", "pair", "recover"] : [];
}

export interface BridgeBookmark {
  id: string;
  title: string;
  url: string;
  parent: string | null;
  position: string;
}

export interface BridgeFolder {
  id: string;
  title: string;
  parent: string | null;
  position: string;
}

export interface BridgeTab {
  id: string;
  deviceId: string;
  windowId: string;
  groupId: string | null;
  url: string;
  title: string;
  pinned: boolean;
  index: number;
  active: boolean;
}

export interface BridgeWindow {
  id: string;
  deviceId: string;
  focused: boolean;
  incognito: boolean;
}

export interface BridgeTabGroup {
  id: string;
  deviceId: string;
  title: string;
  color: string;
  collapsed: boolean;
}

export interface BridgeSnapshot {
  bookmarks: BridgeBookmark[];
  folders: BridgeFolder[];
  tabs: BridgeTab[];
  windows: BridgeWindow[];
  tabGroups: BridgeTabGroup[];
  devices: Array<{ id: string; name: string }>;
  loadedAt: number;
}

export type PortalMutation =
  | { op: "bookmark.create"; title: string; url: string; parentId: string | null }
  | { op: "bookmark.update"; id: string; title: string; url: string }
  | { op: "bookmark.delete"; id: string }
  | { op: "folder.create"; title: string; parentId: string | null }
  | { op: "folder.rename"; id: string; title: string }
  | { op: "folder.delete"; id: string }
  | { op: "device.rename"; deviceId: string; name: string };

export interface PortalBridgeRequest {
  type: "hello" | "open" | "authorized" | "vault.unlock" | "vault.read" | "vault.mutate" | "vault.lock";
  /** Not sent right after a click on the page (content.ts). */
  unprompted?: boolean;
  action?: string;
  nonce?: string;
  sessionId?: string;
  mutation?: unknown;
}

export interface PortalSenderContext {
  tabId: number;
  origin: string;
}

export type RuntimeSenderClass =
  | { kind: "approval_window"; windowId: number | undefined }
  | { kind: "extension_page" }
  | { kind: "portal_content"; portalSender: PortalSenderContext }
  | { kind: "untrusted" };

export type ApprovalPromptContext =
  | { kind: "vault.unlock" }
  | { kind: "folder.delete"; folderTitle: string; childCount: number };

export interface FolderDeleteInspection {
  exists: boolean;
  title: string;
  childCount: number;
}

export interface PortalBridgeDeps {
  allowedOrigin?: string;
  now?: () => number;
  randomId?: () => string;
  offeredActions: () => Promise<readonly HandoffAction[]>;
  /** Opens the extension's own screen, which answers with `screenReady`. */
  openHandoffScreen: (action: HandoffScreen, requestId: string) => Promise<{ windowId?: number }>;
  openApprovalPrompt: (
    requestId: string,
    origin: string,
    prompt: ApprovalPromptContext,
  ) => Promise<{ windowId?: number }>;
  closeWindow?: (windowId: number) => Promise<void>;
  readSnapshot: () => Promise<BridgeSnapshot>;
  inspectFolderDelete?: (folderId: string) => Promise<FolderDeleteInspection>;
  applyMutation: (mutation: PortalMutation) => Promise<"ok" | "invalid" | "unsupported">;
}

interface BridgeSession {
  tabId: number;
  origin: string;
  createdAt: number;
  lastActiveAt: number;
  hasSnapshot: boolean;
  knownBookmarkIds: Set<string>;
  knownFolderIds: Set<string>;
  knownFolderTitles: Map<string, string>;
  knownDeviceIds: Set<string>;
  nonEmptyFolderIds: Set<string>;
  // Title each folder had before this session first renamed it, so a delete
  // prompt never shows a name the page chose.
  titlesBeforeRename: Map<string, string>;
}

interface PendingApproval {
  tabId: number;
  origin: string;
  windowId?: number;
  resolve: (result: "approved" | "declined" | "timeout") => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One screen the portal asked for, until its session is authorized. */
interface Handoff {
  requestId: string;
  action: HandoffScreen;
  nonce: string;
  tabId: number;
  windowId?: number;
  /** Answers the portal's `open`. */
  answer: (reply: { verifier?: string } | null) => void;
  /** Tells the waiting screen whether it can redeem its secret. */
  authorize?: (authorized: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

const VERIFIER = /^[0-9a-f]{64}$/;

export function extractPortalSender(
  sender: chrome.runtime.MessageSender,
  runtimeId: string,
  allowedOrigin = PORTAL_ORIGIN,
): PortalSenderContext | null {
  if (!runtimeId || sender.id !== runtimeId || sender.tab?.id === undefined) return null;
  let origin = sender.origin;
  if (!origin && sender.url) {
    try {
      origin = new URL(sender.url).origin;
    } catch {
      return null;
    }
  }
  if (origin !== allowedOrigin) return null;
  return { tabId: sender.tab.id, origin };
}

/** Classifies a `chrome.runtime.onMessage` sender strictly by origin and path,
 * never by whether `sender.tab` is present (extension popup windows also carry
 * `sender.tab`, and content scripts share `chrome.runtime.id`). */
export function classifyRuntimeSender(
  sender: chrome.runtime.MessageSender,
  runtimeId: string,
  extensionBaseUrl: string,
  allowedOrigin = PORTAL_ORIGIN,
): RuntimeSenderClass {
  if (!runtimeId || sender.id !== runtimeId) return { kind: "untrusted" };
  if (typeof sender.url === "string" && extensionBaseUrl) {
    try {
      const senderUrl = new URL(sender.url);
      const extUrl = new URL(extensionBaseUrl);
      if (senderUrl.origin === extUrl.origin) {
        if (senderUrl.pathname === PORTAL_APPROVE_PATH) {
          return { kind: "approval_window", windowId: sender.tab?.windowId };
        }
        return { kind: "extension_page" };
      }
    } catch {
      return { kind: "untrusted" };
    }
  }
  const portalSender = extractPortalSender(sender, runtimeId, allowedOrigin);
  if (portalSender) return { kind: "portal_content", portalSender };
  return { kind: "untrusted" };
}

export interface RuntimeMessageRouterDeps {
  getRuntimeId: () => string;
  getExtensionBaseUrl: () => string;
  allowedOrigin?: string;
  bridge: Pick<ReturnType<typeof createPortalBridge>, "handleRequest" | "resolveApproval">;
  handleExtensionMessage: (message: unknown) => Promise<unknown>;
  onError?: (context: string, err: unknown) => void;
}

/** Builds the `chrome.runtime.onMessage` listener enforcing strict sender
 * isolation: `portal-approve.html` may send only `PORTAL_APPROVE` (bound to
 * the exact approval window ID); portal content scripts may send only
 * `PORTAL_BRIDGE`; other extension pages may reach popup handlers only. */
export function createRuntimeMessageRouter(deps: RuntimeMessageRouterDeps) {
  return (
    message: Record<string, unknown> | undefined,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void,
  ): boolean => {
    const classification = classifyRuntimeSender(
      sender,
      deps.getRuntimeId(),
      deps.getExtensionBaseUrl(),
      deps.allowedOrigin ?? PORTAL_ORIGIN,
    );

    if (classification.kind === "untrusted") {
      sendResponse({ error: "untrusted_sender" });
      return false;
    }

    if (classification.kind === "approval_window") {
      if (
        message?.type !== "PORTAL_APPROVE" ||
        typeof message.requestId !== "string" ||
        typeof classification.windowId !== "number"
      ) {
        sendResponse({ error: "untrusted_sender" });
        return false;
      }
      sendResponse({
        ok: deps.bridge.resolveApproval(message.requestId, Boolean(message.approved), classification.windowId),
      });
      return false;
    }

    if (classification.kind === "portal_content") {
      if (message?.type !== "PORTAL_BRIDGE" || !message.payload || typeof message.payload !== "object") {
        sendResponse({ error: "untrusted_sender" });
        return false;
      }
      deps.bridge
        .handleRequest(message.payload as PortalBridgeRequest, classification.portalSender)
        .then(sendResponse)
        .catch((err) => {
          deps.onError?.("portal bridge handling failed", err);
          sendResponse({ type: "vault.error", code: "failed" });
        });
      return true;
    }

    // Extension's own pages (popup.html, etc.) cannot spoof portal bridge or
    // approval responses.
    if (message?.type === "PORTAL_APPROVE" || message?.type === "PORTAL_BRIDGE") {
      sendResponse({ error: "untrusted_sender" });
      return false;
    }

    deps
      .handleExtensionMessage(message)
      .then(sendResponse)
      .catch((err) => {
        deps.onError?.("message handling failed", err);
        sendResponse({ error: "internal_error" });
      });
    return true;
  };
}

function parseMutation(raw: unknown): PortalMutation | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  switch (obj.op) {
    case "bookmark.create":
      if (
        typeof obj.title !== "string" ||
        typeof obj.url !== "string" ||
        (obj.parentId !== null && typeof obj.parentId !== "string")
      )
        return null;
      return { op: "bookmark.create", title: obj.title.trim(), url: obj.url.trim(), parentId: obj.parentId };
    case "bookmark.update":
      if (typeof obj.id !== "string" || !obj.id || typeof obj.title !== "string" || typeof obj.url !== "string")
        return null;
      return { op: "bookmark.update", id: obj.id, title: obj.title.trim(), url: obj.url.trim() };
    case "bookmark.delete":
      if (typeof obj.id !== "string" || !obj.id) return null;
      return { op: "bookmark.delete", id: obj.id };
    case "folder.create":
      if (typeof obj.title !== "string" || (obj.parentId !== null && typeof obj.parentId !== "string")) return null;
      return { op: "folder.create", title: obj.title.trim(), parentId: obj.parentId };
    case "folder.rename":
      if (typeof obj.id !== "string" || !obj.id || typeof obj.title !== "string") return null;
      return { op: "folder.rename", id: obj.id, title: obj.title.trim() };
    case "folder.delete":
      if (typeof obj.id !== "string" || !obj.id) return null;
      return { op: "folder.delete", id: obj.id };
    case "device.rename":
      if (typeof obj.deviceId !== "string" || !obj.deviceId || typeof obj.name !== "string") return null;
      return { op: "device.rename", deviceId: obj.deviceId, name: obj.name.trim() };
    default:
      return null;
  }
}

function recordSnapshot(session: BridgeSession, snapshot: BridgeSnapshot): void {
  session.hasSnapshot = true;
  session.knownBookmarkIds = new Set(snapshot.bookmarks.map((b) => b.id));
  session.knownFolderIds = new Set(snapshot.folders.map((f) => f.id));
  session.knownFolderTitles = new Map(snapshot.folders.map((f) => [f.id, f.title]));
  session.knownDeviceIds = new Set(snapshot.devices.map((d) => d.id));
  const nonEmpty = new Set<string>();
  for (const b of snapshot.bookmarks) {
    if (b.parent) nonEmpty.add(b.parent);
  }
  for (const f of snapshot.folders) {
    if (f.parent) nonEmpty.add(f.parent);
  }
  session.nonEmptyFolderIds = nonEmpty;
}

function mutationTargetsKnownSnapshot(session: BridgeSession, mutation: PortalMutation): boolean {
  if (!session.hasSnapshot) return false;
  switch (mutation.op) {
    case "bookmark.create":
    case "folder.create":
      return mutation.parentId === null
        ? session.knownFolderIds.size > 0
        : session.knownFolderIds.has(mutation.parentId);
    case "bookmark.update":
    case "bookmark.delete":
      return session.knownBookmarkIds.has(mutation.id);
    case "folder.rename":
    case "folder.delete":
      return session.knownFolderIds.has(mutation.id);
    case "device.rename":
      return session.knownDeviceIds.has(mutation.deviceId);
  }
}

export function createPortalBridge(deps: PortalBridgeDeps) {
  const allowedOrigin = deps.allowedOrigin ?? PORTAL_ORIGIN;
  const now = deps.now ?? (() => Date.now());
  const randomId = deps.randomId ?? (() => crypto.randomUUID());

  const sessions = new Map<string, BridgeSession>();
  const pending = new Map<string, PendingApproval>();
  const unlockRefusedAt = new Map<number, number>();
  // One at a time: a newer request replaces a screen left open.
  let handoff: Handoff | undefined;

  const vaultOffered = async () => (await deps.offeredActions()).includes("vault");

  function closeWindow(windowId: number | undefined): void {
    if (windowId !== undefined) void deps.closeWindow?.(windowId).catch(() => undefined);
  }

  function endHandoff(entry: Handoff | undefined, authorized = false): void {
    if (!entry || handoff !== entry) return;
    handoff = undefined;
    clearTimeout(entry.timer);
    entry.answer(null);
    entry.authorize?.(authorized);
  }

  async function openHandoff(action: HandoffScreen, nonce: string, tabId: number) {
    closeWindow(handoff?.windowId);
    endHandoff(handoff);
    const requestId = randomId();
    const reply = await new Promise<{ verifier?: string } | null>((answer) => {
      const entry: Handoff = {
        requestId,
        action,
        nonce,
        tabId,
        answer,
        timer: setTimeout(() => {
          closeWindow(entry.windowId);
          endHandoff(entry);
        }, HANDOFF_OPEN_MS),
      };
      handoff = entry;
      deps.openHandoffScreen(action, requestId).then(
        ({ windowId }) => {
          entry.windowId = windowId;
          // Given up on, or replaced, before its window existed.
          if (handoff !== entry && !entry.authorize) closeWindow(windowId);
        },
        () => endHandoff(entry),
      );
    });
    return reply ? { type: "opened", action, ...reply } : { type: "declined", action };
  }

  /** The screen of `requestId` is showing. With `verifier`, the hash of its
   * secret, this resolves once the portal reports that the service accepted
   * it, or to false when that won't happen any more. */
  function screenReady(requestId: string, verifier?: string): Promise<boolean> {
    const entry = handoff;
    if (!entry || entry.requestId !== requestId || entry.authorize) return Promise.resolve(false);
    if (verifier !== undefined && !VERIFIER.test(verifier)) return Promise.resolve(false);
    clearTimeout(entry.timer);
    return new Promise((resolve) => {
      entry.authorize = resolve;
      entry.answer(verifier === undefined ? {} : { verifier });
      if (verifier === undefined) endHandoff(entry, true);
      else entry.timer = setTimeout(() => endHandoff(entry), HANDOFF_SECRET_MS);
    });
  }

  function verifySession(sessionId: string | undefined, sender: PortalSenderContext): BridgeSession | null {
    if (!sessionId) return null;
    const session = sessions.get(sessionId);
    if (!session) return null;
    if (session.tabId !== sender.tabId || session.origin !== sender.origin) return null;
    const current = now();
    if (current - session.lastActiveAt >= SESSION_IDLE_MS || current - session.createdAt >= SESSION_MAX_MS) {
      sessions.delete(sessionId);
      return null;
    }
    session.lastActiveAt = current;
    return session;
  }

  function hasPendingForTab(tabId: number): boolean {
    for (const entry of pending.values()) {
      if (entry.tabId === tabId) return true;
    }
    return false;
  }

  function settlePending(requestId: string, outcome: "approved" | "declined" | "timeout") {
    const entry = pending.get(requestId);
    if (!entry) return false;
    pending.delete(requestId);
    clearTimeout(entry.timer);
    closeWindow(entry.windowId);
    entry.resolve(outcome);
    return true;
  }

  function requestApproval(
    sender: PortalSenderContext,
    prompt: ApprovalPromptContext,
  ): Promise<"approved" | "declined" | "timeout"> {
    if (hasPendingForTab(sender.tabId)) return Promise.resolve("declined");
    const requestId = randomId();
    return new Promise<"approved" | "declined" | "timeout">((resolve) => {
      const timer = setTimeout(() => {
        settlePending(requestId, "timeout");
      }, APPROVAL_TIMEOUT_MS);
      const entry: PendingApproval = {
        tabId: sender.tabId,
        origin: sender.origin,
        resolve,
        timer,
      };
      pending.set(requestId, entry);
      void deps
        .openApprovalPrompt(requestId, sender.origin, prompt)
        .then((opened) => {
          if (typeof opened.windowId !== "number") {
            settlePending(requestId, "declined");
            return;
          }
          if (pending.has(requestId)) {
            entry.windowId = opened.windowId;
          } else {
            closeWindow(opened.windowId);
          }
        })
        .catch(() => {
          settlePending(requestId, "declined");
        });
    });
  }

  async function handleRequest(
    request: PortalBridgeRequest,
    sender: PortalSenderContext,
  ): Promise<Record<string, unknown> | null> {
    if (sender.origin !== allowedOrigin) return null;
    const actions = await deps.offeredActions();
    if (actions.length === 0) return null;
    if (request.type.startsWith("vault.") && !actions.includes("vault")) return null;

    switch (request.type) {
      case "hello": {
        return { type: "ready", actions };
      }
      case "open": {
        const action = HANDOFF_SCREENS.find((screen) => screen === request.action);
        if (!action || !actions.includes(action) || !request.nonce || request.unprompted) {
          return { type: "declined", action: request.action };
        }
        return openHandoff(action, request.nonce, sender.tabId);
      }
      case "authorized": {
        const entry = handoff;
        if (entry?.authorize && entry.nonce === request.nonce && entry.tabId === sender.tabId) endHandoff(entry, true);
        return null;
      }
      case "vault.unlock": {
        const refusedAt = unlockRefusedAt.get(sender.tabId);
        if (request.unprompted) return { type: "vault.denied", reason: "declined" };
        if (refusedAt !== undefined && now() - refusedAt < UNLOCK_RETRY_PAUSE_MS) {
          return { type: "vault.denied", reason: "declined" };
        }
        unlockRefusedAt.delete(sender.tabId);
        const decision = await requestApproval(sender, { kind: "vault.unlock" });
        if (decision !== "approved") {
          unlockRefusedAt.set(sender.tabId, now());
          return { type: "vault.denied", reason: decision };
        }
        if (!(await vaultOffered())) return null;
        const sessionId = randomId();
        const ts = now();
        sessions.set(sessionId, {
          tabId: sender.tabId,
          origin: sender.origin,
          createdAt: ts,
          lastActiveAt: ts,
          hasSnapshot: false,
          knownBookmarkIds: new Set(),
          knownFolderIds: new Set(),
          knownFolderTitles: new Map(),
          knownDeviceIds: new Set(),
          nonEmptyFolderIds: new Set(),
          titlesBeforeRename: new Map(),
        });
        return {
          type: "vault.unlocked",
          sessionId,
          capabilities: ["bookmarks", "tabs", "devices", "edit"],
          expiresAt: ts + SESSION_IDLE_MS,
        };
      }
      case "vault.read": {
        const session = verifySession(request.sessionId, sender);
        if (!session) return { type: "vault.error", code: "locked" };
        try {
          const snapshot = await deps.readSnapshot();
          recordSnapshot(session, snapshot);
          return { type: "vault.snapshot", snapshot };
        } catch {
          return { type: "vault.error", code: "failed" };
        }
      }
      case "vault.mutate": {
        const session = verifySession(request.sessionId, sender);
        if (!session) return { type: "vault.error", code: "locked" };
        const mutation = parseMutation(request.mutation);
        if (!mutation) return { type: "vault.error", code: "invalid" };
        if ((mutation.op === "bookmark.create" || mutation.op === "bookmark.update") && !isSyncableUrl(mutation.url)) {
          return { type: "vault.error", code: "invalid" };
        }
        if (
          (mutation.op === "bookmark.delete" || mutation.op === "folder.rename" || mutation.op === "folder.delete") &&
          PROTECTED_BOOKMARK_IDS.has(mutation.id)
        ) {
          return { type: "vault.error", code: "invalid" };
        }
        if ((mutation.op === "folder.create" || mutation.op === "folder.rename") && mutation.title.length === 0) {
          return { type: "vault.error", code: "invalid" };
        }
        if (mutation.op === "device.rename" && !(mutation.name.length > 0 && mutation.name.length <= MAX_DEVICE_NAME)) {
          return { type: "vault.error", code: "invalid" };
        }
        if (!mutationTargetsKnownSnapshot(session, mutation)) {
          return { type: "vault.error", code: "invalid" };
        }
        if (mutation.op === "folder.delete") {
          let folderTitle = session.knownFolderTitles.get(mutation.id) ?? "";
          let childCount = session.nonEmptyFolderIds.has(mutation.id) ? 1 : 0;
          if (deps.inspectFolderDelete) {
            try {
              const info = await deps.inspectFolderDelete(mutation.id);
              if (!info.exists) return { type: "vault.error", code: "invalid" };
              folderTitle = info.title || folderTitle;
              childCount = Math.max(info.childCount, childCount);
            } catch {
              return { type: "vault.error", code: "failed" };
            }
          }
          folderTitle = session.titlesBeforeRename.get(mutation.id) ?? folderTitle;
          if (childCount > 0) {
            const decision = await requestApproval(sender, {
              kind: "folder.delete",
              folderTitle,
              childCount,
            });
            if (decision !== "approved") {
              return { type: "vault.error", code: "declined" };
            }
            if (!(await vaultOffered()) || !verifySession(request.sessionId, sender)) {
              return { type: "vault.error", code: "locked" };
            }
          }
        }
        const titleBeforeRename =
          mutation.op === "folder.rename" ? session.knownFolderTitles.get(mutation.id) : undefined;
        try {
          const outcome = await deps.applyMutation(mutation);
          if (outcome !== "ok") return { type: "vault.error", code: outcome };
          if (
            mutation.op === "folder.rename" &&
            titleBeforeRename !== undefined &&
            !session.titlesBeforeRename.has(mutation.id)
          ) {
            session.titlesBeforeRename.set(mutation.id, titleBeforeRename);
          }
          const snapshot = await deps.readSnapshot();
          recordSnapshot(session, snapshot);
          return { type: "vault.mutated", snapshot };
        } catch {
          return { type: "vault.error", code: "failed" };
        }
      }
      case "vault.lock": {
        if (request.sessionId) {
          const session = sessions.get(request.sessionId);
          if (session && session.tabId === sender.tabId && session.origin === sender.origin) {
            sessions.delete(request.sessionId);
          }
        }
        return { type: "vault.locked" };
      }
      default:
        return { type: "vault.error", code: "invalid" };
    }
  }

  function resolveApproval(requestId: string, approved: boolean, senderWindowId: number): boolean {
    const entry = pending.get(requestId);
    if (!entry || entry.windowId === undefined || entry.windowId !== senderWindowId) return false;
    return settlePending(requestId, approved ? "approved" : "declined");
  }

  function onWindowClosed(windowId: number): void {
    if (handoff?.windowId === windowId) endHandoff(handoff);
    for (const [requestId, entry] of pending) {
      if (entry.windowId === windowId) settlePending(requestId, "declined");
    }
  }

  function revokeTab(tabId: number): void {
    for (const [sessionId, session] of sessions) {
      if (session.tabId === tabId) sessions.delete(sessionId);
    }
    for (const [requestId, entry] of pending) {
      if (entry.tabId === tabId) settlePending(requestId, "declined");
    }
    if (handoff?.tabId === tabId) endHandoff(handoff);
  }

  function onTabUpdated(tabId: number, url: string | undefined): void {
    if (!url) return;
    let origin: string | null = null;
    try {
      origin = new URL(url).origin;
    } catch {
      origin = null;
    }
    if (origin !== allowedOrigin) revokeTab(tabId);
  }

  function clearAll(): void {
    sessions.clear();
    unlockRefusedAt.clear();
    for (const requestId of pending.keys()) settlePending(requestId, "declined");
    endHandoff(handoff);
  }

  return {
    handleRequest,
    screenReady,
    resolveApproval,
    onWindowClosed,
    revokeTab,
    onTabUpdated,
    clearAll,
  };
}

function padIndex(index: number): string {
  return String(index).padStart(6, "0");
}

function indexBookmarkTree(nodes: chrome.bookmarks.BookmarkTreeNode[]): Map<string, chrome.bookmarks.BookmarkTreeNode> {
  const byId = new Map<string, chrome.bookmarks.BookmarkTreeNode>();
  const walk = (list: chrome.bookmarks.BookmarkTreeNode[], parentId?: string) => {
    for (const node of list) {
      const normalized = node.parentId === undefined && parentId !== undefined ? { ...node, parentId } : node;
      byId.set(node.id, normalized);
      if (node.children) walk(node.children, node.id);
    }
  };
  walk(nodes);
  return byId;
}

function countTreeDescendants(node: chrome.bookmarks.BookmarkTreeNode): number {
  if (!node.children || node.children.length === 0) return 0;
  let total = 0;
  for (const child of node.children) {
    total += 1 + countTreeDescendants(child);
  }
  return total;
}

function flattenBookmarkTree(
  nodes: chrome.bookmarks.BookmarkTreeNode[],
  rules: EffectiveRules,
  lr: LocalRules,
): {
  bookmarks: BridgeBookmark[];
  folders: BridgeFolder[];
  defaultParentId: string | null;
} {
  const bookmarks: BridgeBookmark[] = [];
  const folders: BridgeFolder[] = [];
  let defaultParentId: string | null = null;

  const walk = (
    list: chrome.bookmarks.BookmarkTreeNode[],
    emittedParentId: string | null,
    ancestorChain: readonly string[],
    depth: number,
  ) => {
    list.forEach((node, idx) => {
      const nodeChain = [node.id, ...ancestorChain];
      if (depth === 0) {
        if (node.children) walk(node.children, null, nodeChain, 1);
        return;
      }
      if (node.url !== undefined) {
        if (!isSyncableUrl(node.url) || isUrlBlocked(node.url, rules) || chainExcluded(lr, ancestorChain)) return;
        bookmarks.push({
          id: node.id,
          title: node.title || "",
          url: node.url,
          parent: emittedParentId,
          position: padIndex(node.index ?? idx),
        });
        return;
      }
      // Exclude always wins over include, so prune an excluded folder's entire
      // subtree immediately.
      if (lr.active && lr.excluded.has(node.id)) return;

      const folderSynced = !chainExcluded(lr, nodeChain);
      if (folderSynced) {
        if (defaultParentId === null) defaultParentId = node.id;
        folders.push({
          id: node.id,
          title: node.title || "",
          parent: emittedParentId,
          position: padIndex(node.index ?? idx),
        });
        if (node.children) walk(node.children, node.id, nodeChain, depth + 1);
      } else if (node.children) {
        // Include mode: descend without emitting this ancestor so any included
        // subfolder underneath is still discovered and anchored cleanly.
        walk(node.children, emittedParentId, nodeChain, depth + 1);
      }
    });
  };

  walk(nodes, null, [], 0);
  return { bookmarks, folders, defaultParentId };
}

async function readBrowserSnapshot(): Promise<BridgeSnapshot> {
  const [device, toggles, rules, devices] = await Promise.all([
    getDevice(),
    readCaptureSettings(),
    getEffectiveRules(),
    // Offline, the rest of the snapshot is still there. A removed device shows nothing.
    listHostedDevices().catch((err: unknown) => {
      if (err instanceof ReauthRequiredError) throw err;
      return [];
    }),
  ]);
  const selfDeviceId = device?.deviceId ?? "local";

  let bookmarks: BridgeBookmark[] = [];
  let folders: BridgeFolder[] = [];
  if (toggles.bookmarks) {
    const [tree, lr] = await Promise.all([chrome.bookmarks.getTree(), localRules(rules)]);
    ({ bookmarks, folders } = flattenBookmarkTree(tree, rules, lr));
  }

  const tabs: BridgeTab[] = [];
  const windows: BridgeWindow[] = [];
  const tabGroups: BridgeTabGroup[] = [];

  if (toggles.tabs) {
    const active = devices.length > 0 ? new Set(devices.map((d) => d.deviceId)) : undefined;
    // This browser's own come from the browser, not from the account's copy.
    // A removed device's are nobody's any more.
    const fromOthers = ({ originDeviceId: from }: { originDeviceId: string }) =>
      from !== selfDeviceId && (!active || active.has(from));
    const [localTabs, localGroups, remoteTabs, remoteWindows, remoteGroups] = await Promise.all([
      chrome.tabs.query({}),
      toggles.tabGroups && chrome.tabGroups ? chrome.tabGroups.query({}) : Promise.resolve([]),
      getActiveRemoteObjectsByType("tab"),
      getActiveRemoteObjectsByType("window"),
      toggles.tabGroups ? getActiveRemoteObjectsByType("tabGroup") : Promise.resolve([]),
    ]);

    const seenWindows = new Set<string>();
    for (const tab of localTabs) {
      if (tab.incognito || !tab.url || !isShareableUrl(tab.url) || isUrlBlocked(tab.url, rules)) continue;
      const windowId = `local-win-${tab.windowId}`;
      if (!seenWindows.has(windowId)) {
        seenWindows.add(windowId);
        windows.push({ id: windowId, deviceId: selfDeviceId, focused: false, incognito: false });
      }
      tabs.push({
        id: `local-tab-${tab.id ?? tabs.length}`,
        deviceId: selfDeviceId,
        windowId,
        groupId: localGroups.some((g) => g.id === tab.groupId) ? `local-group-${tab.groupId}` : null,
        url: tab.url,
        title: tab.title ?? "",
        pinned: Boolean(tab.pinned),
        index: tab.index ?? 0,
        active: Boolean(tab.active),
      });
    }

    for (const { id, title, color, collapsed } of localGroups) {
      tabGroups.push({ id: `local-group-${id}`, deviceId: selfDeviceId, title: title ?? "", color, collapsed });
    }

    const privateWindows = new Set<string>();
    for (const row of remoteWindows.filter(fromOthers)) {
      const p = (row.payload ?? {}) as Record<string, unknown>;
      if (p.incognito === true) {
        privateWindows.add(row.objectId);
        continue;
      }
      windows.push({
        id: row.objectId,
        deviceId: row.originDeviceId,
        focused: p.focused === true,
        incognito: false,
      });
    }

    if (toggles.tabGroups) {
      for (const row of remoteGroups.filter(fromOthers)) {
        const p = (row.payload ?? {}) as Record<string, unknown>;
        tabGroups.push({
          id: row.objectId,
          deviceId: row.originDeviceId,
          title: typeof p.title === "string" ? p.title : "",
          color: typeof p.color === "string" ? p.color : "grey",
          collapsed: p.collapsed === true,
        });
      }
    }

    for (const row of remoteTabs.filter(fromOthers)) {
      const p = (row.payload ?? {}) as Record<string, unknown>;
      if (typeof p.url !== "string" || !isShareableUrl(p.url) || isUrlBlocked(p.url, rules)) continue;
      const windowId = typeof p.windowObjectId === "string" ? p.windowObjectId : "default";
      if (privateWindows.has(windowId)) continue;
      tabs.push({
        id: row.objectId,
        deviceId: row.originDeviceId,
        windowId,
        groupId: toggles.tabGroups && typeof p.groupObjectId === "string" ? p.groupObjectId : null,
        url: p.url,
        title: typeof p.title === "string" ? p.title : "",
        pinned: p.pinned === true,
        index: typeof p.index === "number" ? p.index : 0,
        active: p.active === true,
      });
    }
  }

  return {
    bookmarks,
    folders,
    tabs,
    windows,
    tabGroups,
    devices: devices.map(({ deviceId, name }) => ({ id: deviceId, name: name ?? "" })),
    loadedAt: Date.now(),
  };
}

async function inspectBrowserFolderDelete(folderId: string): Promise<FolderDeleteInspection> {
  const tree = await chrome.bookmarks.getTree();
  const node = indexBookmarkTree(tree).get(folderId);
  if (!node || node.url !== undefined) return { exists: false, title: "", childCount: 0 };
  return { exists: true, title: node.title || "", childCount: countTreeDescendants(node) };
}

async function applyBrowserMutation(mutation: PortalMutation): Promise<"ok" | "invalid" | "unsupported"> {
  if (mutation.op === "device.rename") {
    await renameDevice(mutation.deviceId, mutation.name);
    return "ok";
  }

  const [toggles, rules] = await Promise.all([readCaptureSettings(), getEffectiveRules()]);
  if (!toggles.bookmarks) return "unsupported";
  if ((mutation.op === "bookmark.create" || mutation.op === "bookmark.update") && isUrlBlocked(mutation.url, rules)) {
    return "invalid";
  }

  const [tree, lr] = await Promise.all([chrome.bookmarks.getTree(), localRules(rules)]);
  const nodeMap = indexBookmarkTree(tree);
  const chainOf = createChainReader(nodeMap);

  if (mutation.op === "bookmark.create" || mutation.op === "folder.create") {
    let parentId = mutation.parentId;
    if (!parentId) {
      parentId = flattenBookmarkTree(tree, rules, lr).defaultParentId;
    }
    if (!parentId || !nodeMap.has(parentId)) return "invalid";
    if (chainExcluded(lr, await chainOf(parentId))) return "invalid";
    if (mutation.op === "bookmark.create") {
      await chrome.bookmarks.create({ parentId, title: mutation.title || mutation.url, url: mutation.url });
    } else {
      await chrome.bookmarks.create({ parentId, title: mutation.title });
    }
    return "ok";
  }

  if (!nodeMap.has(mutation.id) || chainExcluded(lr, await chainOf(mutation.id))) return "invalid";

  if (mutation.op === "bookmark.update") {
    await chrome.bookmarks.update(mutation.id, { title: mutation.title || mutation.url, url: mutation.url });
    return "ok";
  }

  if (mutation.op === "bookmark.delete") {
    await chrome.bookmarks.remove(mutation.id);
    return "ok";
  }

  if (mutation.op === "folder.rename") {
    await chrome.bookmarks.update(mutation.id, { title: mutation.title });
    return "ok";
  }

  if (mutation.op === "folder.delete") {
    await chrome.bookmarks.removeTree(mutation.id);
    return "ok";
  }

  return "unsupported";
}

export const portalBridge = createPortalBridge({
  offeredActions: async () => handoffActions(await getDevice(), await hostedOptIn()),
  openHandoffScreen: (handoff, request) => openPopupWindow({ handoff, request }),
  openApprovalPrompt: async (requestId, origin, prompt) => {
    const params = new URLSearchParams({ req: requestId, origin, kind: prompt.kind });
    if (prompt.kind === "folder.delete") {
      params.set("folder", prompt.folderTitle);
      params.set("items", String(prompt.childCount));
    }
    const url = chrome.runtime.getURL(`portal-approve.html?${params.toString()}`);
    const created = await chrome.windows.create({
      url,
      type: "popup",
      width: 420,
      height: 280,
      focused: true,
    });
    return { windowId: created?.id };
  },
  closeWindow: async (windowId) => {
    await chrome.windows.remove(windowId);
  },
  readSnapshot: readBrowserSnapshot,
  inspectFolderDelete: inspectBrowserFolderDelete,
  applyMutation: applyBrowserMutation,
});
