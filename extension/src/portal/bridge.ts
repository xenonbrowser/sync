// Extension-side handler for the hosted account portal's Vault bridge
// (docs/protocol.md, "Hosted portal handoff"). Keys and cryptographic work
// stay strictly inside the extension: an approved session is ephemeral,
// bound to a single tab on the exact portal origin, scoped to what this
// device actually syncs, and revoked on lock, idle/absolute timeout, tab
// close, off-origin navigation, or disconnect.
import { chainExcluded, createChainReader, localRules, moveIndex, type LocalRules } from "../bookmarks";
import { platform } from "@platform";
import { getEffectiveRules, isUrlBlocked, type EffectiveRules } from "../rulesets";
import { getActiveRemoteObjectsByType, getDevice, type DeviceRecord } from "../storage/db";
import { readCaptureSettings } from "../api/capture";
import { ReauthRequiredError } from "../api/http";
import { hostedOptIn, isHosted, isShareableUrl, PORTAL_ORIGIN } from "../hosted/service";
import { MAX_DEVICE_NAME } from "../hosted/crypto";
import { listHostedDevices, renameDevice, type HostedDevice } from "../hosted/vault";
import { openPopupWindow } from "../util/popup-window";
import { isSyncableUrl } from "../util/url-scheme";
import { listRestorePoints } from "../api/client";
import { changesSince, type PointChanges } from "../restore-points/changes";
import { restorePointsAvailable } from "../restore-points/triggers";
import { fetchAccountTabs } from "../sync/engine";
import { siteIcons } from "./icons";
import { checkLink, dropLinkAccess, type LinkState } from "./links";

export const PORTAL_APPROVE_PATH = "/portal-approve.html";
export const SESSION_IDLE_MS = 15 * 60_000;
export const SESSION_MAX_MS = 60 * 60_000;
export const APPROVAL_TIMEOUT_MS = 60_000;
/** How long a screen may take to show itself once its window exists. Creating
 * the window is not counted: a busy browser can take many seconds for it. */
export const HANDOFF_OPEN_MS = 10_000;
/** Changes come in bursts, such as a page load or a sync: one snapshot this
 * long after the first stands for all of them. */
export const PUSH_DELAY_MS = 250;
/** How long a handoff secret counts, here and at the service. */
export const HANDOFF_SECRET_MS = 2 * 60_000;
// After a declined or timed-out unlock prompt, the same tab gets no new prompt
// for this long, so a page cannot reopen the prompt each time it is closed.
const UNLOCK_RETRY_PAUSE_MS = 10_000;
/** More bookmarks than this are deleted at once only after the extension asked. */
export const DELETE_WITHOUT_ASKING = 10;
/** Links the page can have checked with one request. */
export const LINKS_PER_CHECK = 25;
/** Bookmarks the page can get the site icons of with one request. */
export const ICONS_PER_REQUEST = 100;

export const HANDOFF_SCREENS = ["setup", "pair", "recover", "restore"] as const;
/** The screens the portal can ask for. The page never does the work itself. */
export type HandoffScreen = (typeof HANDOFF_SCREENS)[number];
export type HandoffAction = HandoffScreen | "vault";

/** What this browser offers the portal. Nothing for a custom server or before
 * the user chose Xenon Account: the page then can't even tell it is here. */
export function handoffActions(device: DeviceRecord | undefined, optedIn: boolean): HandoffAction[] {
  if (device && !isHosted(device)) return [];
  // A browser that was removed from the account can only join again.
  if (device && !device.accessLost) return ["setup", "pair", "restore", "vault"];
  return device || optedIn ? ["setup", "pair", "recover"] : [];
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
  /** One of the browser's own, which can't be renamed, moved or deleted. */
  builtIn: boolean;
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
  | { op: "folder.create"; title: string; parentId: string | null }
  | { op: "folder.rename"; id: string; title: string }
  /** Bookmarks and folders, put before the sibling `beforeId` or last. */
  | { op: "items.move"; ids: string[]; parentId: string; beforeId: string | null }
  | { op: "items.delete"; ids: string[] }
  | { op: "device.rename"; deviceId: string; name: string };

/** A restore point as the portal's timeline lists it. */
export interface BridgePoint {
  id: string;
  kind: string;
  createdAt: string;
  deviceId: string | null;
  bookmarkCount: number;
  pinned: boolean;
}

/** What the restore screen starts with: a point, and one folder of it. */
export interface RestorePreset {
  point?: string;
  folder?: string;
}

export interface PortalBridgeRequest {
  type:
    | "hello"
    | "open"
    | "authorized"
    | "vault.unlock"
    | "vault.read"
    | "vault.mutate"
    | "vault.check"
    | "vault.icons"
    | "vault.points"
    | "vault.compare"
    | "vault.lock";
  /** Not sent right after a click or a key on the page (content.ts). */
  unprompted?: boolean;
  action?: string;
  nonce?: string;
  sessionId?: string;
  mutation?: unknown;
  ids?: unknown;
  point?: unknown;
  folder?: unknown;
  until?: unknown;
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
  | { kind: "folder.delete"; folderTitle: string; childCount: number }
  | { kind: "items.delete"; items: number }
  | { kind: "links.check"; items: number };

export interface DeleteInspection {
  exists: boolean;
  /** Of the first item. */
  title: string;
  /** Everything inside the items. */
  childCount: number;
}

export interface PortalBridgeDeps {
  allowedOrigin?: string;
  now?: () => number;
  randomId?: () => string;
  offeredActions: () => Promise<readonly HandoffAction[]>;
  /** Opens the extension's own screen, which answers with `screenReady`. */
  openHandoffScreen: (
    action: HandoffScreen,
    requestId: string,
    preset: RestorePreset,
  ) => Promise<{ windowId?: number }>;
  openApprovalPrompt: (
    requestId: string,
    origin: string,
    prompt: ApprovalPromptContext,
  ) => Promise<{ windowId?: number }>;
  closeWindow?: (windowId: number) => Promise<void>;
  readSnapshot: () => Promise<BridgeSnapshot>;
  /** Fetches what may be new for a page that just read the Vault. It gets that like any later change. */
  refresh?: () => Promise<void>;
  /** Sends the page in this tab a message it did not ask for. */
  push?: (tabId: number, message: Record<string, unknown>) => Promise<unknown>;
  inspectDelete?: (ids: readonly string[]) => Promise<DeleteInspection>;
  applyMutation: (mutation: PortalMutation) => Promise<"ok" | "invalid" | "unsupported">;
  /** Missing where the browser gives extensions no icons. */
  readIcons?: (ids: readonly string[]) => Promise<Array<{ id: string; icon: string | null }>>;
  checkLinks?: (ids: readonly string[]) => Promise<Array<{ id: string; state: LinkState }>>;
  /** Gives back the permission a link check needed. */
  dropLinkAccess?: () => Promise<unknown>;
  /** Undefined when this browser doesn't sync bookmarks. */
  readPoints?: () => Promise<BridgePoint[] | undefined>;
  readChanges?: (pointId: string, untilId: string | null) => Promise<PointChanges | undefined>;
}

interface BridgeSession {
  tabId: number;
  origin: string;
  createdAt: number;
  lastActiveAt: number;
  hasSnapshot: boolean;
  /** What the page was last shown: the address of each bookmark by its ID. */
  knownBookmarks: Map<string, string>;
  knownFolders: Map<string, BridgeFolder>;
  knownDeviceIds: Set<string>;
  nonEmptyFolderIds: Set<string>;
  // Title each folder had before this session first renamed it, so a delete
  // prompt never shows a name the page chose.
  titlesBeforeRename: Map<string, string>;
  /** The person agreed to the link check that is running. */
  checkingLinks: boolean;
}

interface PendingApproval {
  tabId: number;
  kind: ApprovalPromptContext["kind"];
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
  timer?: ReturnType<typeof setTimeout>;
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

/** IDs without repeats, or null for anything else. */
function parseIds(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || !raw.every((id) => typeof id === "string" && id)) return null;
  return [...new Set(raw as string[])];
}

const POINT_ID = /^[0-9a-f-]{36}$/i;
const isPointId = (value: unknown): value is string => typeof value === "string" && POINT_ID.test(value);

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
    case "folder.create":
      if (typeof obj.title !== "string" || (obj.parentId !== null && typeof obj.parentId !== "string")) return null;
      return { op: "folder.create", title: obj.title.trim(), parentId: obj.parentId };
    case "folder.rename":
      if (typeof obj.id !== "string" || !obj.id || typeof obj.title !== "string") return null;
      return { op: "folder.rename", id: obj.id, title: obj.title.trim() };
    case "items.move":
    case "items.delete": {
      const ids = parseIds(obj.ids);
      if (!ids?.length) return null;
      if (obj.op === "items.delete") return { op: "items.delete", ids };
      const { parentId, beforeId } = obj;
      if (typeof parentId !== "string" || (beforeId !== null && typeof beforeId !== "string")) return null;
      return { op: "items.move", ids, parentId, beforeId };
    }
    case "device.rename":
      if (typeof obj.deviceId !== "string" || !obj.deviceId || typeof obj.name !== "string") return null;
      return { op: "device.rename", deviceId: obj.deviceId, name: obj.name.trim() };
    default:
      return null;
  }
}

function recordSnapshot(session: BridgeSession, snapshot: BridgeSnapshot): void {
  session.hasSnapshot = true;
  session.knownBookmarks = new Map(snapshot.bookmarks.map((b) => [b.id, b.url]));
  session.knownFolders = new Map(snapshot.folders.map((f) => [f.id, f]));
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
  const isItem = (id: string) => session.knownBookmarks.has(id) || session.knownFolders.has(id);
  switch (mutation.op) {
    case "bookmark.create":
    case "folder.create":
      return mutation.parentId === null ? session.knownFolders.size > 0 : session.knownFolders.has(mutation.parentId);
    case "bookmark.update":
      return session.knownBookmarks.has(mutation.id);
    case "folder.rename":
      return session.knownFolders.has(mutation.id);
    case "items.move":
      return (
        mutation.ids.every(isItem) &&
        session.knownFolders.has(mutation.parentId) &&
        (mutation.beforeId === null || (isItem(mutation.beforeId) && !mutation.ids.includes(mutation.beforeId)))
      );
    case "items.delete":
      return mutation.ids.every(isItem);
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
  // Addresses the page put into bookmarks. The browser only has icons of pages
  // it was on, so one of these would tell the page about the history.
  const writtenUrls = new Set<string>();
  // One at a time: a newer request replaces a screen left open.
  let handoff: Handoff | undefined;
  let pushTimer: ReturnType<typeof setTimeout> | undefined;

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

  async function openHandoff(action: HandoffScreen, nonce: string, tabId: number, preset: RestorePreset) {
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
      };
      handoff = entry;
      deps.openHandoffScreen(action, requestId, preset).then(
        ({ windowId }) => {
          entry.windowId = windowId;
          if (entry.authorize) return; // It showed itself first.
          // Replaced before its window existed.
          if (handoff !== entry) return closeWindow(windowId);
          entry.timer = setTimeout(() => {
            closeWindow(windowId);
            endHandoff(entry);
          }, HANDOFF_OPEN_MS);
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

  function dropUnusedLinkAccess(): void {
    if (![...sessions.values()].some(({ checkingLinks }) => checkingLinks)) void deps.dropLinkAccess?.();
  }

  function stopLinkCheck(session: BridgeSession): void {
    for (const [requestId, { tabId, kind }] of pending) {
      if (tabId === session.tabId && kind === "links.check") settlePending(requestId, "declined");
    }
    if (!session.checkingLinks) return;
    session.checkingLinks = false;
    dropUnusedLinkAccess();
  }

  function endSession(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (session) stopLinkCheck(session);
    sessions.delete(sessionId);
  }

  function openSession(sessionId: string): BridgeSession | null {
    const session = sessions.get(sessionId);
    if (!session) return null;
    const current = now();
    if (current - session.lastActiveAt >= SESSION_IDLE_MS || current - session.createdAt >= SESSION_MAX_MS) {
      endSession(sessionId);
      return null;
    }
    return session;
  }

  function verifySession(
    { sessionId, unprompted }: PortalBridgeRequest,
    sender: PortalSenderContext,
  ): BridgeSession | null {
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (!sessionId || session?.tabId !== sender.tabId || session.origin !== sender.origin) return null;
    const open = openSession(sessionId);
    if (open && !unprompted) open.lastActiveAt = now();
    return open;
  }

  /** Something an unlocked page shows may have changed: it gets the new
   * snapshot by itself. That is no activity of the person using it, so it
   * never keeps a session open. */
  function vaultChanged(): void {
    if (sessions.size === 0 || pushTimer !== undefined) return;
    pushTimer = setTimeout(() => {
      pushTimer = undefined;
      void pushSnapshot().catch(() => undefined);
    }, PUSH_DELAY_MS);
  }

  async function pushSnapshot(): Promise<void> {
    if (![...sessions.keys()].some(openSession) || !(await vaultOffered())) return;
    const snapshot = await deps.readSnapshot();
    for (const sessionId of sessions.keys()) {
      const session = openSession(sessionId);
      // Before its first read the page waits for that.
      if (!session?.hasSnapshot) continue;
      recordSnapshot(session, snapshot);
      await deps.push?.(session.tabId, { type: "vault.changed", sessionId, snapshot }).catch(() => undefined);
    }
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
        kind: prompt.kind,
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
        const preset: RestorePreset = {};
        if (action === "restore" && isPointId(request.point)) {
          preset.point = request.point;
          if (isPointId(request.folder)) preset.folder = request.folder;
        }
        return openHandoff(action, request.nonce, sender.tabId, preset);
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
          knownBookmarks: new Map(),
          knownFolders: new Map(),
          knownDeviceIds: new Set(),
          nonEmptyFolderIds: new Set(),
          titlesBeforeRename: new Map(),
          checkingLinks: false,
        });
        return {
          type: "vault.unlocked",
          sessionId,
          capabilities: ["bookmarks", "tabs", "devices", "edit", "points", ...(deps.readIcons ? ["icons"] : [])],
          expiresAt: ts + SESSION_IDLE_MS,
          endsAt: ts + SESSION_MAX_MS,
        };
      }
      case "vault.read": {
        const session = verifySession(request, sender);
        if (!session) return { type: "vault.error", code: "locked" };
        try {
          const snapshot = await deps.readSnapshot();
          recordSnapshot(session, snapshot);
          void deps.refresh?.().catch(() => undefined);
          return { type: "vault.snapshot", snapshot };
        } catch {
          return { type: "vault.error", code: "failed" };
        }
      }
      case "vault.mutate": {
        const session = verifySession(request, sender);
        if (!session) return { type: "vault.error", code: "locked" };
        const mutation = parseMutation(request.mutation);
        if (!mutation) return { type: "vault.error", code: "invalid" };
        if ((mutation.op === "bookmark.create" || mutation.op === "bookmark.update") && !isSyncableUrl(mutation.url)) {
          return { type: "vault.error", code: "invalid" };
        }
        const items = mutation.op === "folder.rename" ? [mutation.id] : "ids" in mutation ? mutation.ids : [];
        if (items.some((id) => session.knownFolders.get(id)?.builtIn)) return { type: "vault.error", code: "invalid" };
        if ((mutation.op === "folder.create" || mutation.op === "folder.rename") && mutation.title.length === 0) {
          return { type: "vault.error", code: "invalid" };
        }
        if (mutation.op === "device.rename" && !(mutation.name.length > 0 && mutation.name.length <= MAX_DEVICE_NAME)) {
          return { type: "vault.error", code: "invalid" };
        }
        if (!mutationTargetsKnownSnapshot(session, mutation)) {
          return { type: "vault.error", code: "invalid" };
        }
        if (mutation.op === "items.delete") {
          const [first] = mutation.ids;
          let title = session.knownFolders.get(first)?.title ?? "";
          let childCount = mutation.ids.filter((id) => session.nonEmptyFolderIds.has(id)).length;
          if (deps.inspectDelete) {
            try {
              const info = await deps.inspectDelete(mutation.ids);
              if (!info.exists) return { type: "vault.error", code: "invalid" };
              title = info.title || title;
              childCount = Math.max(info.childCount, childCount);
            } catch {
              return { type: "vault.error", code: "failed" };
            }
          }
          if (childCount > 0 || mutation.ids.length > DELETE_WITHOUT_ASKING) {
            const decision = await requestApproval(
              sender,
              mutation.ids.length === 1
                ? {
                    kind: "folder.delete",
                    folderTitle: session.titlesBeforeRename.get(first) ?? title,
                    childCount,
                  }
                : { kind: "items.delete", items: mutation.ids.length + childCount },
            );
            if (decision !== "approved") {
              return { type: "vault.error", code: "declined" };
            }
            if (!(await vaultOffered()) || !verifySession(request, sender)) {
              return { type: "vault.error", code: "locked" };
            }
          }
        }
        const titleBeforeRename =
          mutation.op === "folder.rename" ? session.knownFolders.get(mutation.id)?.title : undefined;
        if ("url" in mutation) {
          const { href } = new URL(mutation.url);
          if (![...session.knownBookmarks.values()].includes(href)) writtenUrls.add(href);
        }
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
      case "vault.check": {
        const session = verifySession(request, sender);
        if (!session) return { type: "vault.error", code: "locked" };
        const ids = parseIds(request.ids);
        if (!ids || ids.length > LINKS_PER_CHECK) return { type: "vault.error", code: "invalid" };
        if (!deps.checkLinks) return { type: "vault.error", code: "unsupported" };
        // Nothing left to check: the page is done.
        if (ids.length === 0) {
          stopLinkCheck(session);
          return { type: "vault.checked", links: [] };
        }
        if (!session.checkingLinks) {
          const prompt: ApprovalPromptContext = { kind: "links.check", items: session.knownBookmarks.size };
          if (request.unprompted || (await requestApproval(sender, prompt)) !== "approved") {
            return { type: "vault.error", code: "declined" };
          }
          if (!verifySession(request, sender)) {
            dropUnusedLinkAccess();
            return { type: "vault.error", code: "locked" };
          }
          session.checkingLinks = true;
        }
        try {
          // One may have been deleted since the page asked.
          const checked = await deps.checkLinks(ids.filter((id) => session.knownBookmarks.has(id)));
          const states = new Map(checked.map(({ id, state }) => [id, state]));
          return { type: "vault.checked", links: ids.map((id) => ({ id, state: states.get(id) ?? "skipped" })) };
        } catch {
          return { type: "vault.error", code: "failed" };
        }
      }
      case "vault.icons": {
        const session = verifySession(request, sender);
        if (!session) return { type: "vault.error", code: "locked" };
        const ids = parseIds(request.ids);
        if (!ids || ids.length > ICONS_PER_REQUEST) return { type: "vault.error", code: "invalid" };
        if (!deps.readIcons) return { type: "vault.error", code: "unsupported" };
        try {
          const shown = ids.filter((id) => {
            const url = session.knownBookmarks.get(id);
            return url !== undefined && !writtenUrls.has(url);
          });
          const icons = new Map((await deps.readIcons(shown)).map(({ id, icon }) => [id, icon]));
          return { type: "vault.iconSet", icons: ids.map((id) => ({ id, icon: icons.get(id) ?? null })) };
        } catch {
          return { type: "vault.error", code: "failed" };
        }
      }
      case "vault.points":
      case "vault.compare": {
        if (!verifySession(request, sender)) return { type: "vault.error", code: "locked" };
        try {
          if (request.type === "vault.points") {
            const points = await deps.readPoints?.();
            return points ? { type: "vault.pointList", points } : { type: "vault.error", code: "unsupported" };
          }
          const until = request.until ?? null;
          if (!isPointId(request.point) || (until !== null && !isPointId(until))) {
            return { type: "vault.error", code: "invalid" };
          }
          const changes = await deps.readChanges?.(request.point, until);
          return changes ? { type: "vault.compared", ...changes } : { type: "vault.error", code: "unsupported" };
        } catch {
          return { type: "vault.error", code: "failed" };
        }
      }
      case "vault.lock": {
        if (request.sessionId) {
          const session = sessions.get(request.sessionId);
          if (session && session.tabId === sender.tabId && session.origin === sender.origin) {
            endSession(request.sessionId);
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
    // The browser may have granted access to all sites for a check the page has stopped meanwhile.
    if (!entry && approved) dropUnusedLinkAccess();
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
      if (session.tabId === tabId) endSession(sessionId);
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
    for (const sessionId of sessions.keys()) endSession(sessionId);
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
    vaultChanged,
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
          builtIn: depth === 1,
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

/** What the last lookup found, for when the service can't be reached. */
let lastDevices: { self: string; devices: HostedDevice[] } | undefined;

async function knownDevices(self: string): Promise<HostedDevice[]> {
  try {
    lastDevices = { self, devices: await listHostedDevices() };
  } catch (err) {
    // A removed device shows nothing.
    if (err instanceof ReauthRequiredError) throw err;
  }
  return lastDevices?.self === self ? lastDevices.devices : [];
}

async function readBrowserSnapshot(): Promise<BridgeSnapshot> {
  const selfDeviceId = (await getDevice())?.deviceId ?? "local";
  const [toggles, rules, devices] = await Promise.all([
    readCaptureSettings(),
    getEffectiveRules(),
    knownDevices(selfDeviceId),
  ]);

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

/** `ids` without what sits inside another of them: it goes where that goes. */
async function topmost(ids: readonly string[], chainOf: ReturnType<typeof createChainReader>): Promise<string[]> {
  const chosen = new Set(ids);
  const out: string[] = [];
  for (const id of ids) {
    if (!(await chainOf(id)).slice(1).some((above) => chosen.has(above))) out.push(id);
  }
  return out;
}

async function inspectBrowserDelete(ids: readonly string[]): Promise<DeleteInspection> {
  const nodes = indexBookmarkTree(await chrome.bookmarks.getTree());
  if (!ids.every((id) => nodes.has(id))) return { exists: false, title: "", childCount: 0 };
  const top = await topmost(ids, createChainReader(nodes));
  const inside = top.reduce((sum, id) => sum + countTreeDescendants(nodes.get(id)!), 0);
  // An item inside another one is not counted twice.
  return { exists: true, title: nodes.get(ids[0])!.title || "", childCount: inside - (ids.length - top.length) };
}

/** Puts `ids` into a folder in this order, before `beforeId` or last. */
async function moveBrowserItems(ids: readonly string[], parentId: string, beforeId: string | null): Promise<void> {
  const order = (await chrome.bookmarks.getChildren(parentId)).map(({ id }) => id);
  for (const id of ids) {
    await chrome.bookmarks.move(id, { parentId, index: moveIndex(order, id, beforeId ?? undefined) });
    const from = order.indexOf(id);
    if (from !== -1) order.splice(from, 1);
    order.splice(beforeId === null ? order.length : order.indexOf(beforeId), 0, id);
  }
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

  const editable = async (id: string) => nodeMap.has(id) && !chainExcluded(lr, await chainOf(id));

  if (mutation.op === "items.move" || mutation.op === "items.delete") {
    for (const id of mutation.ids) if (!(await editable(id))) return "invalid";
    const ids = await topmost(mutation.ids, chainOf);
    if (mutation.op === "items.delete") {
      for (const id of ids) {
        if (nodeMap.get(id)!.url === undefined) await chrome.bookmarks.removeTree(id);
        else await chrome.bookmarks.remove(id);
      }
      return "ok";
    }
    const { parentId, beforeId } = mutation;
    if (!(await editable(parentId)) || (beforeId !== null && nodeMap.get(beforeId)?.parentId !== parentId)) {
      return "invalid";
    }
    // A folder can't go into itself.
    const above = await chainOf(parentId);
    if (ids.some((id) => above.includes(id))) return "invalid";
    await moveBrowserItems(ids, parentId, beforeId);
    return "ok";
  }

  if (!(await editable(mutation.id))) return "invalid";
  if (mutation.op === "bookmark.update") {
    await chrome.bookmarks.update(mutation.id, { title: mutation.title || mutation.url, url: mutation.url });
  } else {
    await chrome.bookmarks.update(mutation.id, { title: mutation.title });
  }
  return "ok";
}

async function readBrowserIcons(ids: readonly string[]) {
  const nodes = await Promise.all(ids.map((id) => chrome.bookmarks.get(id).catch(() => [])));
  const icons = await siteIcons(nodes.map(([node]) => node?.url ?? ""));
  return ids.map((id, i) => ({ id, icon: icons[i] }));
}

async function checkBrowserLinks(ids: readonly string[]) {
  if (navigator.onLine === false) throw new Error("offline");
  return Promise.all(
    ids.map(async (id) => {
      // Gone from the browser since the page last saw it.
      const [node] = await chrome.bookmarks.get(id).catch(() => []);
      return { id, state: node?.url ? await checkLink(node.url) : ("skipped" as const) };
    }),
  );
}

async function readBrowserPoints(): Promise<BridgePoint[] | undefined> {
  if (!(await restorePointsAvailable())) return undefined;
  const points = await listRestorePoints();
  return points
    .map(({ id, kind, createdAt, deviceId, bookmarkCount, pinned }) => ({
      id,
      kind,
      createdAt,
      deviceId: deviceId ?? null,
      bookmarkCount,
      pinned,
    }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export const portalBridge = createPortalBridge({
  offeredActions: async () => handoffActions(await getDevice(), await hostedOptIn()),
  openHandoffScreen: (handoff, request, preset) => openPopupWindow({ handoff, request, ...preset }),
  openApprovalPrompt: async (requestId, origin, prompt) => {
    const params = new URLSearchParams({ req: requestId, origin, kind: prompt.kind });
    if (prompt.kind === "folder.delete") {
      params.set("folder", prompt.folderTitle);
      params.set("items", String(prompt.childCount));
    } else if (prompt.kind !== "vault.unlock") {
      params.set("items", String(prompt.items));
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
  refresh: () => fetchAccountTabs(),
  push: (tabId, payload) => chrome.tabs.sendMessage(tabId, { type: "PORTAL_BRIDGE", payload }, { frameId: 0 }),
  inspectDelete: inspectBrowserDelete,
  applyMutation: applyBrowserMutation,
  readIcons: platform.siteIconUrl && readBrowserIcons,
  checkLinks: checkBrowserLinks,
  dropLinkAccess,
  readPoints: readBrowserPoints,
  readChanges: async (pointId, untilId) =>
    (await restorePointsAvailable()) ? changesSince(pointId, untilId) : undefined,
});
