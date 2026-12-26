import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeStorageArea } from "../test-support/fake-bookmarks";
import { combineRulesets, NO_RULES, type EffectiveRules } from "../rulesets/effective";
import type { DeviceRecord, RemoteObjectRecord } from "../storage/db";
import type { UserSettingsDto } from "../api/client";
import type { HostedDevice } from "../hosted/vault";

let mockDevice: DeviceRecord | undefined;
let mockSettings: Partial<UserSettingsDto> | Error = {
  syncBookmarks: true,
  syncTabs: true,
  syncTabGroups: true,
};
let mockEffectiveRules: EffectiveRules = NO_RULES;
let mockFolderObjectIdToLocalId: Map<string, string> = new Map();
let mockHostedDevices: HostedDevice[] = [];
let mockRemoteTabs: RemoteObjectRecord[] = [];
let mockRemoteWindows: RemoteObjectRecord[] = [];
let mockRemoteGroups: RemoteObjectRecord[] = [];

vi.mock("../storage/db", () => ({
  getSyncState: vi.fn(async () => ({})),
  updateSyncState: vi.fn(async () => {}),
  getDevice: vi.fn(async () => mockDevice),
  getActiveRemoteObjectsByType: vi.fn(async (type: string) => {
    if (type === "tab") return mockRemoteTabs;
    if (type === "window") return mockRemoteWindows;
    if (type === "tabGroup") return mockRemoteGroups;
    return [];
  }),
  getMappingsByObjectIds: vi.fn(async (ids: string[]) => {
    const out = new Map<string, { chromiumLocalId: string; objectId: string }>();
    for (const id of ids) {
      const localId = mockFolderObjectIdToLocalId.get(id);
      if (localId) out.set(id, { chromiumLocalId: localId, objectId: id });
    }
    return out;
  }),
}));

vi.mock("../api/client", () => ({
  fetchSettings: vi.fn(async () => {
    if (mockSettings instanceof Error) throw mockSettings;
    return mockSettings;
  }),
  fetchTabRestorePolicy: vi.fn(async () => "disabled"),
}));

vi.mock("../hosted/vault", () => ({
  listHostedDevices: vi.fn(async () => mockHostedDevices),
  renameDevice: vi.fn(async (deviceId: string, name: string) => {
    mockHostedDevices = mockHostedDevices.map((d) => (d.deviceId === deviceId ? { ...d, name } : d));
  }),
}));

vi.mock("../rulesets", async () => {
  const effective = await import("../rulesets/effective");
  return {
    ...effective,
    getEffectiveRules: vi.fn(async () => mockEffectiveRules),
    getLoadedRulesets: vi.fn(async () => ({ effective: mockEffectiveRules, unreadable: 0 })),
    invalidateRulesetsMemory: vi.fn(),
  };
});

vi.mock("../bookmarks/roots", () => ({
  ROOT_OBJECT_IDS: {
    "0": "00000000-0000-7000-8000-000000000000",
    "1": "00000000-0000-7000-8000-000000000001",
    "2": "00000000-0000-7000-8000-000000000002",
    "3": "00000000-0000-7000-8000-000000000003",
    "4": "00000000-0000-7000-8000-000000000004",
  },
  bookmarkRoots: vi.fn(async () => ({
    objectIdByChromiumId: new Map([
      ["0", "00000000-0000-7000-8000-000000000000"],
      ["1", "00000000-0000-7000-8000-000000000001"],
      ["2", "00000000-0000-7000-8000-000000000002"],
    ]),
    chromiumIdByObjectId: new Map([
      ["00000000-0000-7000-8000-000000000000", "0"],
      ["00000000-0000-7000-8000-000000000001", "1"],
      ["00000000-0000-7000-8000-000000000002", "2"],
    ]),
    standInIds: new Set(),
    unsyncedIds: new Set(),
  })),
  ensureStandInRoot: vi.fn(),
  invalidateBookmarkRoots: vi.fn(),
  isLazyRootObjectId: vi.fn(() => false),
  isNativeRootId: vi.fn((id: string) => id === "0" || id === "1" || id === "2"),
  lazyRootObjectIds: vi.fn(() => []),
  standInRootObjectId: vi.fn(async () => undefined),
}));

import {
  APPROVAL_TIMEOUT_MS,
  classifyRuntimeSender,
  createPortalBridge,
  createRuntimeMessageRouter,
  extractPortalSender,
  HANDOFF_OPEN_MS,
  HANDOFF_SECRET_MS,
  handoffActions,
  portalBridge,
  PUSH_DELAY_MS,
  SESSION_IDLE_MS,
  SESSION_MAX_MS,
  type ApprovalPromptContext,
  type BridgeSnapshot,
  type HandoffAction,
  type PortalMutation,
} from "./bridge";
import { PORTAL_ORIGIN } from "../hosted/service";
import { listHostedDevices } from "../hosted/vault";

function sampleSnapshot(over: Partial<BridgeSnapshot> = {}): BridgeSnapshot {
  return {
    bookmarks: [{ id: "bm-1", title: "Xenon", url: "https://xenonbrowser.com", parent: "f-1", position: "000000" }],
    folders: [
      { id: "f-1", title: "Bookmarks Bar", parent: null, position: "000000", builtIn: true },
      { id: "f-empty", title: "Empty", parent: "f-1", position: "000001", builtIn: false },
      { id: "f-full", title: "Projects", parent: "f-1", position: "000002", builtIn: false },
    ],
    tabs: [],
    windows: [],
    tabGroups: [],
    devices: [{ id: "dev-1", name: "MacBook Pro" }],
    loadedAt: 1_700_000_000_000,
    ...over,
  };
}

function makeDevice(over: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id: "self",
    serverUrl: "https://sync.selfhosted.example.test",
    deviceId: "dev-1",
    userId: "user-1",
    email: "user@example.test",
    accessToken: "tok",
    accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    refreshToken: "ref",
    accountKey: "AAAA",
    accountKeyVersion: 1,
    ...over,
  };
}

const HOSTED_ACTIONS: HandoffAction[] = ["setup", "pair", "restore", "vault"];
const noScreen = async () => ({});

describe("portal Vault bridge", () => {
  beforeEach(() => {
    mockDevice = undefined;
    mockSettings = { syncBookmarks: true, syncTabs: true, syncTabGroups: true };
    mockEffectiveRules = NO_RULES;
    mockFolderObjectIdToLocalId = new Map();
    mockRemoteTabs = [];
    mockRemoteWindows = [];
    mockRemoteGroups = [];
    portalBridge.clearAll();
  });

  it("isolates runtime.onMessage by sender origin and binds PORTAL_APPROVE strictly to its approval window", async () => {
    expect(
      extractPortalSender({ id: "ext-1", origin: PORTAL_ORIGIN, tab: { id: 7 } as chrome.tabs.Tab }, "ext-1"),
    ).toEqual({ tabId: 7, origin: PORTAL_ORIGIN });
    expect(
      extractPortalSender({ id: "other", origin: PORTAL_ORIGIN, tab: { id: 7 } as chrome.tabs.Tab }, "ext-1"),
    ).toBeNull();
    expect(
      extractPortalSender(
        { id: "ext-1", origin: "http://account.xenonbrowser.com", tab: { id: 7 } as chrome.tabs.Tab },
        "ext-1",
      ),
    ).toBeNull();

    const extBase = "chrome-extension://ext-1/";
    expect(
      classifyRuntimeSender(
        { id: "ext-1", url: `${extBase}portal-approve.html?req=r1`, tab: { id: 50, windowId: 42 } as chrome.tabs.Tab },
        "ext-1",
        extBase,
      ),
    ).toEqual({ kind: "approval_window", windowId: 42 });
    expect(
      classifyRuntimeSender(
        { id: "ext-1", url: `${extBase}popup.html`, tab: { id: 51, windowId: 43 } as chrome.tabs.Tab },
        "ext-1",
        extBase,
      ),
    ).toEqual({ kind: "extension_page" });

    let pendingReq: string | null = null;
    const bridge = createPortalBridge({
      offeredActions: async () => HOSTED_ACTIONS,
      openHandoffScreen: noScreen,
      openApprovalPrompt: async (requestId) => {
        pendingReq = requestId;
        return { windowId: 42 };
      },
      readSnapshot: async () => sampleSnapshot(),
      applyMutation: async () => "ok",
    });

    const handleExtensionMessage = vi.fn(async (m: unknown) => ({ handled: (m as { type?: string })?.type }));
    const onMessage = createRuntimeMessageRouter({
      getRuntimeId: () => "ext-1",
      getExtensionBaseUrl: () => extBase,
      bridge,
      handleExtensionMessage,
    });

    const dispatch = (msg: Record<string, unknown>, sender: chrome.runtime.MessageSender) =>
      new Promise<unknown>((resolve) => {
        onMessage(msg, sender, resolve);
      });

    const portalContentSender: chrome.runtime.MessageSender = {
      id: "ext-1",
      origin: PORTAL_ORIGIN,
      url: `${PORTAL_ORIGIN}/vault`,
      tab: { id: 7, windowId: 1 } as chrome.tabs.Tab,
    };
    const approvalWindowSender: chrome.runtime.MessageSender = {
      id: "ext-1",
      url: `${extBase}portal-approve.html?req=r1`,
      tab: { id: 90, windowId: 42 } as chrome.tabs.Tab,
    };
    const wrongApprovalWindowSender: chrome.runtime.MessageSender = {
      id: "ext-1",
      url: `${extBase}portal-approve.html?req=r1`,
      tab: { id: 91, windowId: 999 } as chrome.tabs.Tab,
    };
    const popupInTabSender: chrome.runtime.MessageSender = {
      id: "ext-1",
      url: `${extBase}popup.html`,
      tab: { id: 92, windowId: 1 } as chrome.tabs.Tab,
    };

    // Start a real unlock from the portal content script.
    const unlockPromise = dispatch({ type: "PORTAL_BRIDGE", payload: { type: "vault.unlock" } }, portalContentSender);
    await vi.waitFor(() => expect(pendingReq).toBeTruthy());

    // Portal content script is refused for EVERY non-PORTAL_BRIDGE message type.
    for (const forbidden of [
      { type: "PORTAL_APPROVE", requestId: pendingReq!, approved: true },
      { type: "DEVICE_DISCONNECTED" },
      { type: "SYNC_NOW" },
      { type: "GET_STATUS" },
      { type: "REFRESH_CAPTURE_CONFIG" },
      { type: "START_RESTORE", pointId: "p1", mode: "exact", scope: "all" },
    ]) {
      expect(await dispatch(forbidden, portalContentSender)).toEqual({ error: "untrusted_sender" });
    }
    expect(handleExtensionMessage).not.toHaveBeenCalled();

    // Extension popup in a tab reaches popup handlers (even though it has sender.tab),
    // but cannot send PORTAL_APPROVE or PORTAL_BRIDGE.
    expect(await dispatch({ type: "GET_STATUS" }, popupInTabSender)).toEqual({ handled: "GET_STATUS" });
    expect(
      await dispatch({ type: "PORTAL_APPROVE", requestId: pendingReq!, approved: true }, popupInTabSender),
    ).toEqual({
      error: "untrusted_sender",
    });

    // A manually opened approval window with a different windowId cannot approve.
    expect(
      await dispatch({ type: "PORTAL_APPROVE", requestId: pendingReq!, approved: true }, wrongApprovalWindowSender),
    ).toEqual({ ok: false });

    // The approval window itself cannot invoke arbitrary popup commands.
    expect(await dispatch({ type: "DEVICE_DISCONNECTED" }, approvalWindowSender)).toEqual({
      error: "untrusted_sender",
    });

    // Only the exact approval window opened by the bridge can approve the request.
    expect(
      await dispatch({ type: "PORTAL_APPROVE", requestId: pendingReq!, approved: true }, approvalWindowSender),
    ).toEqual({ ok: true });

    expect(await unlockPromise).toMatchObject({
      type: "vault.unlocked",
      sessionId: expect.any(String),
      capabilities: ["bookmarks", "tabs", "devices", "edit", "points"],
    });
  });

  it("stays completely silent for unconfigured and self-hosted extensions until hosted enrollment is active", async () => {
    expect(handoffActions(undefined, false)).toEqual([]);
    // Removed from the account, it can only join again.
    expect(handoffActions(makeDevice({ profile: "hosted", accessLost: true }), false)).toEqual([
      "setup",
      "pair",
      "recover",
    ]);
    expect(handoffActions(makeDevice(), true)).toEqual([]);
    expect(handoffActions(makeDevice({ profile: "custom" }), true)).toEqual([]);

    const openPrompt = vi.fn(async () => ({ windowId: 11 }));
    let offered: HandoffAction[] = [];
    const bridge = createPortalBridge({
      offeredActions: async () => offered,
      openHandoffScreen: noScreen,
      openApprovalPrompt: openPrompt,
      readSnapshot: async () => sampleSnapshot(),
      applyMutation: async () => "ok",
    });
    const sender = { tabId: 1, origin: PORTAL_ORIGIN };

    // Unconfigured / self-hosted: silence (null), no ready reply, no approval prompt.
    expect(await bridge.handleRequest({ type: "hello" }, sender)).toBeNull();
    expect(await bridge.handleRequest({ type: "vault.unlock" }, sender)).toBeNull();
    expect(openPrompt).not.toHaveBeenCalled();

    // Hosted-enrolled device advertises vault and handles unlock.
    offered = handoffActions(makeDevice({ profile: "hosted" }), false);
    expect(await bridge.handleRequest({ type: "hello" }, sender)).toEqual({ type: "ready", actions: HOSTED_ACTIONS });
  });

  it("enforces snapshot scoping and asks in the extension window before deleting non-empty folders", async () => {
    let clock = 1_700_000_000_000;
    const prompts: Array<{ requestId: string; prompt: ApprovalPromptContext; windowId: number }> = [];
    let nextWindowId = 10;
    const applied: PortalMutation[] = [];
    const bridge = createPortalBridge({
      now: () => clock,
      offeredActions: async () => HOSTED_ACTIONS,
      openHandoffScreen: noScreen,
      openApprovalPrompt: async (requestId, _origin, prompt) => {
        const windowId = ++nextWindowId;
        prompts.push({ requestId, prompt, windowId });
        return { windowId };
      },
      readSnapshot: async () =>
        sampleSnapshot({
          bookmarks: [
            { id: "bm-1", title: "Xenon", url: "https://xenonbrowser.com", parent: "f-1", position: "000000" },
            { id: "bm-2", title: "Child", url: "https://docs.xenonbrowser.com", parent: "f-full", position: "000000" },
          ],
        }),
      inspectDelete: async ([folderId]) => {
        if (folderId === "f-full") return { exists: true, title: "Projects", childCount: 1 };
        if (folderId === "f-empty") return { exists: true, title: "Empty", childCount: 0 };
        return { exists: false, title: "", childCount: 0 };
      },
      applyMutation: async (m) => {
        applied.push(m);
        return "ok";
      },
    });
    const sender = { tabId: 5, origin: PORTAL_ORIGIN };

    // Unlock session.
    const unlockP = bridge.handleRequest({ type: "vault.unlock" }, sender);
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    // Burst concurrent unlock from the same tab is rejected without opening a second window.
    expect(await bridge.handleRequest({ type: "vault.unlock" }, sender)).toEqual({
      type: "vault.denied",
      reason: "declined",
    });
    expect(prompts).toHaveLength(1);

    bridge.resolveApproval(prompts[0].requestId, true, prompts[0].windowId);
    const { sessionId } = (await unlockP) as { sessionId: string };

    // Mutations before any vault.read are refused.
    expect(
      await bridge.handleRequest(
        { type: "vault.mutate", sessionId, mutation: { op: "items.delete", ids: ["bm-1"] } },
        sender,
      ),
    ).toEqual({ type: "vault.error", code: "invalid" });

    // Load snapshot so known IDs are recorded.
    expect((await bridge.handleRequest({ type: "vault.read", sessionId }, sender))?.type).toBe("vault.snapshot");

    // Unseen bookmark ID (e.g. hidden javascript: bookmark "60") and unseen parentId are rejected.
    expect(
      await bridge.handleRequest(
        {
          type: "vault.mutate",
          sessionId,
          mutation: { op: "bookmark.update", id: "60", title: "x", url: "https://evil.example/" },
        },
        sender,
      ),
    ).toEqual({ type: "vault.error", code: "invalid" });
    expect(
      await bridge.handleRequest(
        {
          type: "vault.mutate",
          sessionId,
          mutation: { op: "bookmark.create", title: "x", url: "https://ok.example/", parentId: "999" },
        },
        sender,
      ),
    ).toEqual({ type: "vault.error", code: "invalid" });
    expect(
      await bridge.handleRequest(
        { type: "vault.mutate", sessionId, mutation: { op: "items.delete", ids: ["1"] } },
        sender,
      ),
    ).toEqual({ type: "vault.error", code: "invalid" });
    expect(applied).toEqual([]);

    // Deleting a non-empty folder opens a second confirmation prompt; declining blocks deletion.
    const declineDelP = bridge.handleRequest(
      { type: "vault.mutate", sessionId, mutation: { op: "items.delete", ids: ["f-full"] } },
      sender,
    );
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts[1].prompt).toEqual({ kind: "folder.delete", folderTitle: "Projects", childCount: 1 });
    bridge.resolveApproval(prompts[1].requestId, false, prompts[1].windowId);
    expect(await declineDelP).toEqual({ type: "vault.error", code: "declined" });
    expect(applied).toEqual([]);

    // Approving that confirmation window allows the non-empty folder delete.
    const approveDelP = bridge.handleRequest(
      { type: "vault.mutate", sessionId, mutation: { op: "items.delete", ids: ["f-full"] } },
      sender,
    );
    await vi.waitFor(() => expect(prompts).toHaveLength(3));
    bridge.resolveApproval(prompts[2].requestId, true, prompts[2].windowId);
    expect((await approveDelP)?.type).toBe("vault.mutated");
    expect(applied).toEqual([{ op: "items.delete", ids: ["f-full"] }]);

    // Empty folder deletes without a second prompt.
    const emptyDel = await bridge.handleRequest(
      { type: "vault.mutate", sessionId, mutation: { op: "items.delete", ids: ["f-empty"] } },
      sender,
    );
    expect(emptyDel?.type).toBe("vault.mutated");
    expect(prompts).toHaveLength(3);

    // Continuous polling cannot extend a session past SESSION_MAX_MS.
    let lastType = "";
    for (let i = 0; i < 6; i++) {
      clock += 14 * 60_000;
      const res = await bridge.handleRequest({ type: "vault.read", sessionId }, sender);
      lastType = String(res?.type);
    }
    expect(clock - 1_700_000_000_000).toBeGreaterThanOrEqual(SESSION_MAX_MS);
    expect(lastType).toBe("vault.error");
  });

  it("enforces idle expiry, off-origin navigation lock, and approval timeouts", async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    let lastReq = "";
    const closePrompt = vi.fn(async () => undefined);
    const bridge = createPortalBridge({
      now: () => clock,
      offeredActions: async () => HOSTED_ACTIONS,
      openHandoffScreen: noScreen,
      openApprovalPrompt: async (requestId) => {
        lastReq = requestId;
        return { windowId: 99 };
      },
      closeWindow: closePrompt,
      readSnapshot: async () => sampleSnapshot(),
      applyMutation: async () => "ok",
    });
    const sender = { tabId: 3, origin: PORTAL_ORIGIN };

    const flush = async () => {
      for (let i = 0; i < 4; i++) await Promise.resolve();
    };

    // Unanswered approval times out and closes its window.
    const timedOut = bridge.handleRequest({ type: "vault.unlock" }, sender);
    await flush();
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
    expect(await timedOut).toEqual({ type: "vault.denied", reason: "timeout" });
    expect(closePrompt).toHaveBeenCalledWith(99);
    // Wait out the pause that follows a refused unlock prompt.
    clock += APPROVAL_TIMEOUT_MS + 10_000;

    // Idle expiry locks an approved session.
    const unlock1 = bridge.handleRequest({ type: "vault.unlock" }, sender);
    await flush();
    expect(bridge.resolveApproval(lastReq, true, 99)).toBe(true);
    const s1 = String((await unlock1)?.sessionId);
    clock += SESSION_IDLE_MS;
    expect(await bridge.handleRequest({ type: "vault.read", sessionId: s1 }, sender)).toEqual({
      type: "vault.error",
      code: "locked",
    });

    // Off-origin navigation revokes an active session immediately.
    const unlock2 = bridge.handleRequest({ type: "vault.unlock" }, sender);
    await flush();
    expect(bridge.resolveApproval(lastReq, true, 99)).toBe(true);
    const s2 = String((await unlock2)?.sessionId);
    bridge.onTabUpdated(3, "https://elsewhere.example/");
    expect(await bridge.handleRequest({ type: "vault.read", sessionId: s2 }, sender)).toEqual({
      type: "vault.error",
      code: "locked",
    });
    vi.useRealTimers();
  });

  it("names a folder in its delete prompt by its title from before the session renamed it", async () => {
    const titles = new Map([
      ["f-1", "Bookmarks Bar"],
      ["f-full", "Projects"],
      ["f-work", "Work"],
    ]);
    const prompts: Array<{ requestId: string; prompt: ApprovalPromptContext }> = [];
    const bridge = createPortalBridge({
      offeredActions: async () => HOSTED_ACTIONS,
      openHandoffScreen: noScreen,
      openApprovalPrompt: async (requestId, _origin, prompt) => {
        prompts.push({ requestId, prompt });
        return { windowId: 7 };
      },
      readSnapshot: async () =>
        sampleSnapshot({
          bookmarks: [
            { id: "bm-1", title: "A", url: "https://a.example/", parent: "f-full", position: "000000" },
            { id: "bm-2", title: "B", url: "https://b.example/", parent: "f-work", position: "000000" },
          ],
          folders: [...titles].map(([id, title], i) => ({
            id,
            title,
            parent: id === "f-1" ? null : "f-1",
            position: String(i).padStart(6, "0"),
            builtIn: id === "f-1",
          })),
        }),
      inspectDelete: async ([folderId]) => ({ exists: true, title: titles.get(folderId) ?? "", childCount: 1 }),
      applyMutation: async (m) => {
        if (m.op === "folder.rename") titles.set(m.id, m.title);
        return "ok";
      },
    });
    const sender = { tabId: 8, origin: PORTAL_ORIGIN };
    const unlockP = bridge.handleRequest({ type: "vault.unlock" }, sender);
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    bridge.resolveApproval(prompts[0].requestId, true, 7);
    const { sessionId } = (await unlockP) as { sessionId: string };
    await bridge.handleRequest({ type: "vault.read", sessionId }, sender);
    const mutate = (mutation: PortalMutation) =>
      bridge.handleRequest({ type: "vault.mutate", sessionId, mutation }, sender);
    const deletePromptFor = async (id: string) => {
      const deleteP = mutate({ op: "items.delete", ids: [id] });
      await vi.waitFor(() => expect(prompts.length).toBeGreaterThan(1));
      const { requestId, prompt } = prompts.splice(1)[0];
      bridge.resolveApproval(requestId, false, 7);
      await deleteP;
      return prompt;
    };

    expect((await mutate({ op: "folder.rename", id: "f-full", title: "Old screenshots" }))?.type).toBe("vault.mutated");
    expect((await mutate({ op: "folder.rename", id: "f-full", title: "Empty" }))?.type).toBe("vault.mutated");
    expect(await deletePromptFor("f-full")).toEqual({ kind: "folder.delete", folderTitle: "Projects", childCount: 1 });
    expect(await deletePromptFor("f-work")).toEqual({ kind: "folder.delete", folderTitle: "Work", childCount: 1 });
  });

  /** An unlocked session that has read twelve bookmarks and two folders. */
  async function unlocked(over: Partial<Parameters<typeof createPortalBridge>[0]> = {}) {
    const prompts: Array<{ requestId: string; prompt: ApprovalPromptContext }> = [];
    const bookmarks = Array.from({ length: 12 }, (_, i) => ({
      id: `bm-${i}`,
      title: `Page ${i}`,
      url: `https://page-${i}.example/`,
      parent: "f-1",
      position: String(i).padStart(6, "0"),
    }));
    const bridge = createPortalBridge({
      offeredActions: async () => HOSTED_ACTIONS,
      openHandoffScreen: noScreen,
      openApprovalPrompt: async (requestId, _origin, prompt) => {
        prompts.push({ requestId, prompt });
        return { windowId: 7 };
      },
      readSnapshot: async () => sampleSnapshot({ bookmarks }),
      applyMutation: async () => "ok",
      ...over,
    });
    const sender = { tabId: 9, origin: PORTAL_ORIGIN };
    const ask = (request: Parameters<typeof bridge.handleRequest>[0]) => bridge.handleRequest(request, sender);
    /** What the extension asked for `request`, answered with `approved`. */
    const answer = async (request: Parameters<typeof bridge.handleRequest>[0], approved: boolean) => {
      const seen = prompts.length;
      const reply = ask(request);
      await vi.waitFor(() => expect(prompts).toHaveLength(seen + 1));
      bridge.resolveApproval(prompts[seen].requestId, approved, 7);
      return { reply: await reply, prompt: prompts[seen].prompt };
    };
    const { sessionId } = (await answer({ type: "vault.unlock" }, true)).reply as { sessionId: string };
    await ask({ type: "vault.read", sessionId });
    return { bridge, prompts, sessionId, ask, answer, ids: bookmarks.map(({ id }) => id) };
  }

  it("asks before it deletes many items at once, or one of them with something inside", async () => {
    const applied: PortalMutation[] = [];
    const { sessionId, prompts, ask, answer, ids } = await unlocked({
      inspectDelete: async (chosen) => ({ exists: true, title: "", childCount: chosen.includes("f-full") ? 4 : 0 }),
      applyMutation: async (mutation) => {
        applied.push(mutation);
        return "ok";
      },
    });
    const remove = (chosen: string[]) => ({
      type: "vault.mutate" as const,
      sessionId,
      mutation: { op: "items.delete", ids: chosen },
    });

    expect((await ask(remove(ids.slice(0, 10))))?.type).toBe("vault.mutated");
    expect(prompts).toHaveLength(1);
    expect(applied.splice(0)).toHaveLength(1);

    const many = await answer(remove(ids), false);
    expect(many).toEqual({
      prompt: { kind: "items.delete", items: 12 },
      reply: { type: "vault.error", code: "declined" },
    });
    const withFolder = await answer(remove(["bm-1", "f-full"]), true);
    expect(withFolder.prompt).toEqual({ kind: "items.delete", items: 6 });
    expect(applied).toEqual([{ op: "items.delete", ids: ["bm-1", "f-full"] }]);
  });

  it.each([
    ["an item it never saw", { ids: ["bm-1", "60"], parentId: "f-full", beforeId: null }],
    ["a built-in folder", { ids: ["f-1"], parentId: "f-full", beforeId: null }],
    ["into a folder it never saw", { ids: ["bm-1"], parentId: "60", beforeId: null }],
    ["before itself", { ids: ["bm-1"], parentId: "f-1", beforeId: "bm-1" }],
    ["nothing", { ids: [], parentId: "f-1", beforeId: null }],
  ])("refuses to move %s", async (_what, move) => {
    const applyMutation = vi.fn(async () => "ok" as const);
    const { sessionId, ask } = await unlocked({ applyMutation });

    expect(await ask({ type: "vault.mutate", sessionId, mutation: { op: "items.move", ...move } })).toEqual({
      type: "vault.error",
      code: "invalid",
    });
    expect(applyMutation).not.toHaveBeenCalled();
  });

  it("checks links once the person agreed, and gives the access back when the page is done or locks", async () => {
    const dropLinkAccess = vi.fn(async () => undefined);
    const { sessionId, ask, answer } = await unlocked({
      dropLinkAccess,
      checkLinks: async (ids) => ids.map((id) => ({ id, state: "ok" as const })),
    });
    const check = (ids: string[], unprompted?: boolean) => ({
      type: "vault.check" as const,
      sessionId,
      ids,
      ...(unprompted && { unprompted }),
    });

    expect(await ask(check(["bm-1"], true))).toEqual({ type: "vault.error", code: "declined" });
    // "60" is one it never saw, such as a bookmark deleted since.
    const { prompt, reply } = await answer(check(["bm-1", "60"]), true);
    expect(prompt).toEqual({ kind: "links.check", items: 12 });
    expect(reply).toEqual({
      type: "vault.checked",
      links: [
        { id: "bm-1", state: "ok" },
        { id: "60", state: "skipped" },
      ],
    });
    expect(await ask(check(["bm-2"], true))).toMatchObject({ type: "vault.checked" });
    expect(dropLinkAccess).not.toHaveBeenCalled();

    await ask(check([]));
    expect(dropLinkAccess).toHaveBeenCalledTimes(1);
    expect((await ask(check(["bm-1"], true)))?.type).toBe("vault.error");
    await answer(check(["bm-1"]), true);
    await ask({ type: "vault.lock", sessionId });
    expect(dropLinkAccess).toHaveBeenCalledTimes(2);
  });

  it("closes the prompt of a link check the page stopped, and gives back access granted too late", async () => {
    const dropLinkAccess = vi.fn(async () => undefined);
    const closeWindow = vi.fn(async () => undefined);
    const checkLinks = vi.fn(async () => []);
    const { bridge, sessionId, prompts, ask } = await unlocked({ dropLinkAccess, closeWindow, checkLinks });
    closeWindow.mockClear();

    const checking = ask({ type: "vault.check", sessionId, ids: ["bm-1"] });
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    await ask({ type: "vault.check", sessionId, ids: [], unprompted: true });

    expect(await checking).toEqual({ type: "vault.error", code: "declined" });
    expect(closeWindow).toHaveBeenCalledWith(7);
    expect(bridge.resolveApproval(prompts[1].requestId, true, 7)).toBe(false);
    expect(dropLinkAccess).toHaveBeenCalledTimes(1);
    expect(checkLinks).not.toHaveBeenCalled();
  });

  it("gives no icon for an address the page chose, which would tell it whether the browser was there", async () => {
    const bookmarks = [{ id: "bm-1", title: "Mine", url: "https://mine.example/", parent: "f-1", position: "000000" }];
    const { sessionId, ask } = await unlocked({
      readSnapshot: async () => sampleSnapshot({ bookmarks: [...bookmarks] }),
      applyMutation: async () => {
        bookmarks.push({ ...bookmarks[0], id: "bm-2", url: "https://clinic.example/" });
        return "ok";
      },
      readIcons: async (ids) => ids.map((id) => ({ id, icon: `icon of ${id}` })),
    });
    const icons = () => ask({ type: "vault.icons", sessionId, ids: ["bm-1", "bm-2", "60"] });
    const mutation = { op: "bookmark.create", title: "", url: "https://clinic.example", parentId: "f-1" };

    expect((await ask({ type: "vault.mutate", sessionId, mutation }))?.type).toBe("vault.mutated");

    expect(await icons()).toEqual({
      type: "vault.iconSet",
      icons: [
        { id: "bm-1", icon: "icon of bm-1" },
        { id: "bm-2", icon: null },
        { id: "60", icon: null },
      ],
    });
  });

  it("sends an unlocked page one snapshot for a burst of changes, without keeping its session open", async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    const requestIds: string[] = [];
    const push = vi.fn(async () => undefined);
    const bridge = createPortalBridge({
      now: () => clock,
      offeredActions: async () => HOSTED_ACTIONS,
      openHandoffScreen: async () => ({}),
      openApprovalPrompt: async (requestId) => {
        requestIds.push(requestId);
        return { windowId: 7 };
      },
      readSnapshot: async () => sampleSnapshot(),
      applyMutation: async () => "ok",
      push,
    });
    const sender = { tabId: 8, origin: PORTAL_ORIGIN };
    const burst = async () => {
      for (let i = 0; i < 5; i++) bridge.vaultChanged();
      await vi.advanceTimersByTimeAsync(PUSH_DELAY_MS);
    };

    await burst();
    expect(push).not.toHaveBeenCalled();

    const unlocking = bridge.handleRequest({ type: "vault.unlock" }, sender);
    await vi.waitFor(() => expect(requestIds).toHaveLength(1));
    bridge.resolveApproval(requestIds[0], true, 7);
    const { sessionId } = (await unlocking) as { sessionId: string };
    await bridge.handleRequest({ type: "vault.read", sessionId }, sender);
    await burst();
    expect(push.mock.calls).toEqual([[8, { type: "vault.changed", sessionId, snapshot: sampleSnapshot() }]]);

    clock += SESSION_IDLE_MS;
    await burst();
    expect(push).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("keeps a session open for what the person does, not for what the page asks by itself", async () => {
    let clock = 1_700_000_000_000;
    const { sessionId, ask } = await unlocked({ now: () => clock });
    const read = (unprompted?: boolean) =>
      ask({ type: "vault.read", sessionId, ...(unprompted && { unprompted }) }).then((reply) => reply?.type);

    clock += SESSION_IDLE_MS - 1;
    expect(await read()).toBe("vault.snapshot");
    clock += SESSION_IDLE_MS - 1;
    expect(await read(true)).toBe("vault.snapshot");
    clock += 1;
    expect(await read(true)).toBe("vault.error");
  });

  it("answers vault.unlock without a prompt for 10 seconds after a decline or a timeout", async () => {
    vi.useFakeTimers();
    let clock = 1_700_000_000_000;
    const requestIds: string[] = [];
    const openPrompt = vi.fn(async (requestId: string) => {
      requestIds.push(requestId);
      return { windowId: 99 };
    });
    const bridge = createPortalBridge({
      now: () => clock,
      offeredActions: async () => HOSTED_ACTIONS,
      openHandoffScreen: noScreen,
      openApprovalPrompt: openPrompt,
      readSnapshot: async () => sampleSnapshot(),
      applyMutation: async () => "ok",
    });
    const sender = { tabId: 3, origin: PORTAL_ORIGIN };
    const otherTab = { tabId: 4, origin: PORTAL_ORIGIN };
    const denied = { type: "vault.denied", reason: "declined" };
    const flush = async () => {
      for (let i = 0; i < 4; i++) await Promise.resolve();
    };

    const declinedP = bridge.handleRequest({ type: "vault.unlock" }, sender);
    await vi.waitFor(() => expect(openPrompt).toHaveBeenCalledTimes(1));
    bridge.resolveApproval(requestIds[0], false, 99);
    expect(await declinedP).toEqual(denied);

    clock += 9_999;
    const pausedP = bridge.handleRequest({ type: "vault.unlock" }, sender);
    await flush();
    expect(openPrompt).toHaveBeenCalledTimes(1);
    expect(await pausedP).toEqual(denied);

    // The pause is per tab.
    const otherP = bridge.handleRequest({ type: "vault.unlock" }, otherTab);
    await vi.waitFor(() => expect(openPrompt).toHaveBeenCalledTimes(2));
    bridge.resolveApproval(requestIds[1], false, 99);
    await otherP;

    clock += 1;
    const timedOutP = bridge.handleRequest({ type: "vault.unlock" }, sender);
    await vi.waitFor(() => expect(openPrompt).toHaveBeenCalledTimes(3));
    clock += APPROVAL_TIMEOUT_MS;
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
    expect(await timedOutP).toEqual({ type: "vault.denied", reason: "timeout" });

    clock += 9_999;
    const pausedAgainP = bridge.handleRequest({ type: "vault.unlock" }, sender);
    await flush();
    expect(openPrompt).toHaveBeenCalledTimes(3);
    expect(await pausedAgainP).toEqual(denied);

    clock += 1;
    const approvedP = bridge.handleRequest({ type: "vault.unlock" }, sender);
    await vi.waitFor(() => expect(openPrompt).toHaveBeenCalledTimes(4));
    bridge.resolveApproval(requestIds[3], true, 99);
    expect((await approvedP)?.type).toBe("vault.unlocked");
    vi.useRealTimers();
  });

  it("reads and mutates only what this device actually syncs (sync toggles + effective rulesets)", async () => {
    const bookmarkTree = [
      {
        id: "0",
        title: "",
        syncing: false,
        children: [
          {
            id: "1",
            title: "Bookmarks bar",
            index: 0,
            syncing: false,
            children: [
              {
                id: "57",
                title: "Private",
                index: 0,
                syncing: false,
                children: [
                  { id: "58", title: "Bank", url: "https://bank.example.test/accounts", index: 0, syncing: false },
                ],
              },
              { id: "59", title: "Docs", url: "https://docs.xenonbrowser.com/", index: 1, syncing: false },
              { id: "60", title: "bookmarklet", url: "javascript:void(0)", index: 2, syncing: false },
              {
                id: "61",
                title: "Blocked Domain",
                url: "https://clinic.example.test/results/123",
                index: 3,
                syncing: false,
              },
            ],
          },
        ],
      },
    ] as chrome.bookmarks.BookmarkTreeNode[];
    const openTabs = [
      {
        id: 1,
        windowId: 1,
        index: 0,
        url: "https://mail.example.test/reset?token=SECRET-TOKEN",
        title: "Reset",
        incognito: false,
      },
      {
        id: 2,
        windowId: 1,
        index: 1,
        url: "https://clinic.example.test/results/123",
        title: "Clinic",
        incognito: false,
      },
      { id: 3, windowId: 1, index: 2, url: "http://localhost:3000/admin", title: "Local", incognito: false },
      { id: 4, windowId: 1, index: 3, url: "https://xenonbrowser.com/", title: "Xenon", incognito: false },
    ];
    const created: unknown[] = [];
    const updated: unknown[] = [];
    const removedTrees: unknown[] = [];
    let openedReq = "";

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { getURL: (p: string) => `chrome-extension://ext-1/${p}` },
      storage: { session: createFakeStorageArea() },
      windows: {
        create: async ({ url }: { url: string }) => {
          openedReq = new URL(url).searchParams.get("req") ?? "";
          return { id: 77 };
        },
        remove: async () => undefined,
      },
      bookmarks: {
        getTree: async () => bookmarkTree,
        create: async (arg: unknown) => {
          created.push(arg);
        },
        update: async (...args: unknown[]) => {
          updated.push(args);
        },
        remove: async () => undefined,
        removeTree: async (id: string) => {
          removedTrees.push(id);
        },
      },
      tabs: { query: async () => openTabs },
    };

    const sender = { tabId: 7, origin: PORTAL_ORIGIN };

    // Self-hosted device stays completely silent.
    mockDevice = makeDevice();
    expect(await portalBridge.handleRequest({ type: "hello" }, sender)).toBeNull();

    // Hosted device with rulesets: excluded folder "57", blocked domain, blocked pattern, blockLocal.
    mockDevice = makeDevice({ profile: "hosted" });
    mockHostedDevices = [
      { deviceId: "dev-1", name: "Laptop", self: true },
      { deviceId: "dev-2", self: false },
    ];
    mockFolderObjectIdToLocalId = new Map([["obj-folder-57", "57"]]);
    mockEffectiveRules = combineRulesets([
      {
        v: 1,
        name: "Default",
        isDefault: true,
        rules: [
          { id: "r1", kind: "excludeFolder", folderId: "obj-folder-57" },
          { id: "r2", kind: "blockDomain", domain: "clinic.example.test" },
          { id: "r3", kind: "blockPattern", pattern: "token=" },
          { id: "r4", kind: "blockLocal" },
        ],
      },
    ]);
    mockRemoteTabs = [
      {
        objectId: "rt-1",
        objectType: "tab",
        originDeviceId: "dev-2",
        payload: {
          url: "https://xenonbrowser.com/sync",
          title: "Sync",
          windowObjectId: "rw-1",
          groupObjectId: "rg-1",
          index: 0,
        },
        deleted: 0,
        updatedAt: new Date().toISOString(),
      },
      {
        objectId: "rt-private",
        objectType: "tab",
        originDeviceId: "dev-2",
        payload: { url: "https://xenonbrowser.com/private", title: "Private", windowObjectId: "rw-2", index: 0 },
        deleted: 0,
        updatedAt: new Date().toISOString(),
      },
    ];
    mockRemoteWindows = [
      {
        objectId: "rw-1",
        objectType: "window",
        originDeviceId: "dev-2",
        payload: { focused: true, incognito: false },
        deleted: 0,
        updatedAt: new Date().toISOString(),
      },
      {
        objectId: "rw-2",
        objectType: "window",
        originDeviceId: "dev-2",
        payload: { focused: false, incognito: true },
        deleted: 0,
        updatedAt: new Date().toISOString(),
      },
    ];
    mockRemoteGroups = [
      {
        objectId: "rg-1",
        objectType: "tabGroup",
        originDeviceId: "dev-2",
        payload: { title: "Work", color: "blue", collapsed: false },
        deleted: 0,
        updatedAt: new Date().toISOString(),
      },
    ];

    expect(await portalBridge.handleRequest({ type: "hello" }, sender)).toEqual({
      type: "ready",
      actions: HOSTED_ACTIONS,
    });

    const unlockP = portalBridge.handleRequest({ type: "vault.unlock" }, sender);
    await vi.waitFor(() => expect(openedReq).toBeTruthy());
    expect(portalBridge.resolveApproval(openedReq, true, 77)).toBe(true);
    const { sessionId } = (await unlockP) as { sessionId: string };

    const read1 = (await portalBridge.handleRequest({ type: "vault.read", sessionId }, sender)) as {
      type: string;
      snapshot: BridgeSnapshot;
    };
    expect(read1.type).toBe("vault.snapshot");
    expect(read1.snapshot.folders.map((f) => f.id)).toEqual(["1"]);
    expect(read1.snapshot.bookmarks.map((b) => b.url)).toEqual(["https://docs.xenonbrowser.com/"]);
    expect(read1.snapshot.tabs.map((t) => t.url)).toEqual([
      "https://xenonbrowser.com/",
      "https://xenonbrowser.com/sync",
    ]);
    expect(read1.snapshot.tabs[1]).toMatchObject({ windowId: "rw-1", groupId: "rg-1" });
    expect(read1.snapshot.windows.map((w) => w.id)).toEqual(["local-win-1", "rw-1"]);
    expect(read1.snapshot.tabGroups).toHaveLength(1);

    // A name this device can't read arrives empty. A rename comes back in the next snapshot.
    expect(read1.snapshot.devices).toEqual([
      { id: "dev-1", name: "Laptop" },
      { id: "dev-2", name: "" },
    ]);
    const rename = (deviceId: string, name: string) =>
      portalBridge.handleRequest(
        { type: "vault.mutate", sessionId, mutation: { op: "device.rename", deviceId, name } },
        sender,
      );
    expect(await rename("dev-2", " Desk ")).toMatchObject({
      type: "vault.mutated",
      snapshot: { devices: [{ name: "Laptop" }, { id: "dev-2", name: "Desk" }] },
    });
    vi.mocked(listHostedDevices).mockRejectedValueOnce(new Error("offline"));
    expect(await portalBridge.handleRequest({ type: "vault.read", sessionId }, sender)).toMatchObject({
      snapshot: { devices: [{ name: "Laptop" }, { id: "dev-2", name: "Desk" }] },
    });
    expect(await rename("dev-9", "Unknown")).toEqual({ type: "vault.error", code: "invalid" });
    expect(await rename("dev-2", "")).toEqual({ type: "vault.error", code: "invalid" });
    expect(await rename("dev-2", "x".repeat(65))).toEqual({ type: "vault.error", code: "invalid" });

    // Mutations targeting blocked URLs or excluded folders/unseen IDs are refused.
    expect(
      await portalBridge.handleRequest(
        {
          type: "vault.mutate",
          sessionId,
          mutation: { op: "bookmark.create", title: "Blocked", url: "https://clinic.example.test/x", parentId: "1" },
        },
        sender,
      ),
    ).toEqual({ type: "vault.error", code: "invalid" });
    expect(
      await portalBridge.handleRequest(
        { type: "vault.mutate", sessionId, mutation: { op: "items.delete", ids: ["57"] } },
        sender,
      ),
    ).toEqual({ type: "vault.error", code: "invalid" });
    expect(
      await portalBridge.handleRequest(
        {
          type: "vault.mutate",
          sessionId,
          mutation: { op: "bookmark.update", id: "60", title: "x", url: "https://evil.example/" },
        },
        sender,
      ),
    ).toEqual({ type: "vault.error", code: "invalid" });
    expect(created).toEqual([]);
    expect(updated).toEqual([]);
    expect(removedTrees).toEqual([]);

    // Switching tab groups off strips tabGroups and groupId; switching tabs off omits all tabs.
    mockSettings = { syncBookmarks: true, syncTabs: true, syncTabGroups: false };
    const readNoGroups = (await portalBridge.handleRequest({ type: "vault.read", sessionId }, sender)) as {
      snapshot: BridgeSnapshot;
    };
    expect(readNoGroups.snapshot.tabGroups).toEqual([]);
    expect(readNoGroups.snapshot.tabs.every((t) => t.groupId === null)).toBe(true);

    mockSettings = { syncBookmarks: false, syncTabs: false, syncTabGroups: false };
    const readNone = (await portalBridge.handleRequest({ type: "vault.read", sessionId }, sender)) as {
      snapshot: BridgeSnapshot;
    };
    expect(readNone.snapshot.bookmarks).toEqual([]);
    expect(readNone.snapshot.folders).toEqual([]);
    expect(readNone.snapshot.tabs).toEqual([]);
    expect(readNone.snapshot.windows).toEqual([]);

    // Include-folder mode exposes only the included folder (re-anchored cleanly)
    // and its non-blocked descendants.
    mockSettings = { syncBookmarks: true, syncTabs: false, syncTabGroups: false };
    mockEffectiveRules = combineRulesets([
      {
        v: 1,
        name: "Work only",
        isDefault: false,
        rules: [{ id: "r5", kind: "includeFolder", folderId: "obj-folder-57" }],
      },
    ]);
    const readIncluded = (await portalBridge.handleRequest({ type: "vault.read", sessionId }, sender)) as {
      snapshot: BridgeSnapshot;
    };
    expect(readIncluded.snapshot.folders.map((f) => ({ id: f.id, parent: f.parent }))).toEqual([
      { id: "57", parent: null },
    ]);
    expect(readIncluded.snapshot.bookmarks.map((b) => ({ id: b.id, parent: b.parent }))).toEqual([
      { id: "58", parent: "57" },
    ]);

    // Settings fetch failure fails closed: nothing is returned and mutations fail.
    mockSettings = new Error("offline");
    const readOffline = (await portalBridge.handleRequest({ type: "vault.read", sessionId }, sender)) as {
      snapshot: BridgeSnapshot;
    };
    expect(readOffline.snapshot.bookmarks).toEqual([]);
    expect(readOffline.snapshot.folders).toEqual([]);
    expect(readOffline.snapshot.tabs).toEqual([]);
    expect(
      await portalBridge.handleRequest(
        {
          type: "vault.mutate",
          sessionId,
          mutation: { op: "bookmark.create", title: "Off", url: "https://xenonbrowser.com/off", parentId: null },
        },
        sender,
      ),
    ).toEqual({ type: "vault.error", code: "invalid" });
    expect(created).toEqual([]);
  });
});

describe("portal handoff to a screen of the extension", () => {
  const VERIFIER = "ab".repeat(32);
  const sender = { tabId: 7, origin: PORTAL_ORIGIN };
  const open = { type: "open", action: "setup", nonce: "n-1" } as const;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function handoffBridge() {
    const opened: Array<{ action: string; requestId: string; windowId: number }> = [];
    const closed: number[] = [];
    const bridge = createPortalBridge({
      offeredActions: async () => ["setup", "pair", "recover"],
      openHandoffScreen: async (action, requestId) => {
        const windowId = opened.length + 1;
        opened.push({ action, requestId, windowId });
        return { windowId };
      },
      openApprovalPrompt: async () => ({}),
      closeWindow: async (windowId) => {
        closed.push(windowId);
      },
      readSnapshot: async () => sampleSnapshot(),
      applyMutation: async () => "ok",
    });
    /** Opens the screen and lets it show itself with the hash of its secret. */
    const show = async () => {
      const reply = bridge.handleRequest(open, sender);
      await vi.advanceTimersByTimeAsync(0);
      const screen = opened[opened.length - 1];
      const authorized = bridge.screenReady(screen.requestId, VERIFIER);
      return { reply: await reply, authorized, screen };
    };
    return { bridge, opened, closed, show };
  }

  it("answers with the verifier, then releases the screen only for the same tab and nonce", async () => {
    const { bridge, show, opened } = handoffBridge();
    const { reply, authorized } = await show();
    expect(opened).toMatchObject([{ action: "setup" }]);
    expect(reply).toEqual({ type: "opened", action: "setup", verifier: VERIFIER });

    const settled = vi.fn();
    void authorized.then(settled);
    await bridge.handleRequest({ type: "authorized", nonce: "n-2" }, sender);
    await bridge.handleRequest({ type: "authorized", nonce: "n-1" }, { ...sender, tabId: 8 });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();

    await bridge.handleRequest({ type: "authorized", nonce: "n-1" }, sender);
    expect(await authorized).toBe(true);
  });

  it("declines and closes the window when the screen never shows itself", async () => {
    const { bridge, closed, opened } = handoffBridge();
    const reply = bridge.handleRequest(open, sender);
    await vi.advanceTimersByTimeAsync(HANDOFF_OPEN_MS);

    expect(await reply).toEqual({ type: "declined", action: "setup" });
    expect(closed).toEqual([1]);
    expect(await bridge.screenReady(opened[0].requestId, VERIFIER)).toBe(false);
  });

  it("waits for a window the browser is slow to create", async () => {
    let created: (opened: { windowId: number }) => void = () => {};
    const requests: string[] = [];
    const bridge = createPortalBridge({
      offeredActions: async () => ["setup"],
      openHandoffScreen: (_action, requestId) => {
        requests.push(requestId);
        return new Promise((resolve) => (created = resolve));
      },
      openApprovalPrompt: async () => ({}),
      readSnapshot: async () => sampleSnapshot(),
      applyMutation: async () => "ok",
    });
    const reply = bridge.handleRequest(open, sender);
    await vi.advanceTimersByTimeAsync(2 * HANDOFF_OPEN_MS);
    created({ windowId: 1 });
    await vi.advanceTimersByTimeAsync(HANDOFF_OPEN_MS - 1);
    void bridge.screenReady(requests[0], VERIFIER);

    expect(await reply).toEqual({ type: "opened", action: "setup", verifier: VERIFIER });
  });

  it("declines an action this browser does not offer without opening a window", async () => {
    const { bridge, opened } = handoffBridge();

    expect(await bridge.handleRequest({ ...open, action: "restore" }, sender)).toEqual({
      type: "declined",
      action: "restore",
    });
    expect(opened).toEqual([]);
  });

  it("opens nothing for what was sent without a click, and stays silent before the user chose the service", async () => {
    const windows = vi.fn(async () => ({}));
    let offered: HandoffAction[] = ["setup", "vault"];
    const bridge = createPortalBridge({
      offeredActions: async () => offered,
      openHandoffScreen: windows,
      openApprovalPrompt: windows,
      readSnapshot: async () => sampleSnapshot(),
      applyMutation: async () => "ok",
    });
    const unlock = { type: "vault.unlock", unprompted: true } as const;

    expect(await bridge.handleRequest({ ...open, unprompted: true }, sender)).toMatchObject({ type: "declined" });
    expect(await bridge.handleRequest(unlock, sender)).toEqual({ type: "vault.denied", reason: "declined" });
    offered = [];
    expect(await bridge.handleRequest({ ...open, unprompted: true }, sender)).toBeNull();
    expect(await bridge.handleRequest(unlock, sender)).toBeNull();

    expect(windows).not.toHaveBeenCalled();
  });

  it.each<[string, (b: ReturnType<typeof handoffBridge>) => unknown]>([
    ["the secret expires", () => vi.advanceTimersByTimeAsync(HANDOFF_SECRET_MS)],
    ["its window closes", ({ bridge }) => bridge.onWindowClosed(1)],
    ["the portal tab closes", ({ bridge }) => bridge.revokeTab(7)],
    ["the portal tab goes to another site", ({ bridge }) => bridge.onTabUpdated(7, "https://elsewhere.example/")],
    ["a newer request replaces it", ({ bridge }) => void bridge.handleRequest({ ...open, nonce: "n-3" }, sender)],
  ])("never releases the screen once %s", async (_name, end) => {
    const harness = handoffBridge();
    const { authorized } = await harness.show();

    await end(harness);
    await vi.advanceTimersByTimeAsync(0);
    await harness.bridge.handleRequest({ type: "authorized", nonce: "n-1" }, sender);

    expect(await authorized).toBe(false);
  });
});
