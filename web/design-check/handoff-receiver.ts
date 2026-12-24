// A synthetic installed client for the hosted portal handoff and Vault bridge,
// version 1 (docs/protocol.md, "Hosted portal handoff"). UI tests call it
// directly and the design checks pass it to Playwright's addInitScript, so it
// must stay self-contained: no imports and no references outside its body.

export interface SyntheticVaultState {
  bookmarks: Array<{ id: string; title: string; url: string; parent: string | null; position: string }>;
  folders: Array<{ id: string; title: string; parent: string | null; position: string; builtIn?: boolean }>;
  tabs: Array<{
    id: string;
    deviceId: string;
    windowId: string;
    groupId: string | null;
    url: string;
    title: string;
    pinned: boolean;
    index: number;
    active: boolean;
  }>;
  windows: Array<{ id: string; deviceId: string; focused: boolean; incognito: boolean }>;
  tabGroups: Array<{ id: string; deviceId: string; title: string; color: string; collapsed: boolean }>;
  devices: Array<{ id: string; name: string }>;
}

export interface ReceiverOptions {
  /** Actions the client offers in its `ready` reply. */
  actions: string[];
  /** How the client answers an `open` request; "none" for one that stopped. */
  answer: "opened" | "declined" | "none";
  /** The hash of its secret, when the client needs a session of its own. */
  verifier?: string;
  /** Optional extension-backed Vault bridge simulation. */
  vault?: {
    unlock?: "approved" | "declined" | "unconfigured";
    capabilities?: string[];
    /** How long the session lasts without anything the person does. */
    idleMs?: number;
    /** Of the sites that have one, by host. */
    icons?: Record<string, string>;
    state?: SyntheticVaultState;
    /** What a link check finds by address; any other one works. */
    links?: Record<string, "gone" | "unreachable" | "skipped">;
    /** Restore points, newest first, each with what changed after it. */
    points?: Array<Record<string, unknown> & { id: string; changed?: Record<string, unknown> }>;
  };
}

/** Answers the portal's handoff and Vault bridge messages in this window.
 * Returns every message it received, for checking what the portal sent, `change`
 * to alter the Vault as another browser would, and `stop`. */
export function installHandoffReceiver({ actions, answer, verifier, vault }: ReceiverOptions) {
  const received: Record<string, unknown>[] = [];
  let activeSessionId: string | null = null;
  let seq = 1;
  const state: SyntheticVaultState = vault?.state
    ? JSON.parse(JSON.stringify(vault.state))
    : {
        bookmarks: [],
        folders: [],
        tabs: [],
        windows: [],
        tabGroups: [],
        devices: [],
      };

  const snapshot = () => ({ ...JSON.parse(JSON.stringify(state)), loadedAt: Date.now() });

  const listen = (event: MessageEvent) => {
    const message = event.data as Record<string, unknown> | null;
    if (
      event.origin !== window.location.origin ||
      !message ||
      message.channel !== "xenon-account-handoff" ||
      message.v !== 1
    )
      return;
    const type = String(message.type ?? "");
    if (
      type !== "hello" &&
      type !== "open" &&
      type !== "authorized" &&
      type !== "vault.unlock" &&
      type !== "vault.read" &&
      type !== "vault.mutate" &&
      type !== "vault.check" &&
      type !== "vault.icons" &&
      type !== "vault.points" &&
      type !== "vault.compare" &&
      type !== "vault.lock"
    )
      return;
    received.push(message);
    const reply = (body: Record<string, unknown>) =>
      window.postMessage(
        { channel: "xenon-account-handoff", v: 1, nonce: message.nonce, ...body },
        window.location.origin,
      );

    if (type === "hello") {
      reply({ type: "ready", actions });
      return;
    }
    if (type === "open") {
      if (answer === "none") return;
      reply({ type: answer, action: message.action, ...(answer === "opened" && verifier && { verifier }) });
      return;
    }
    if (type === "authorized") return;
    if (type === "vault.unlock") {
      const outcome = vault?.unlock ?? "approved";
      if (outcome !== "approved") {
        reply({ type: "vault.denied", reason: outcome });
        return;
      }
      activeSessionId = `synthetic-vault-${seq++}`;
      reply({
        type: "vault.unlocked",
        sessionId: activeSessionId,
        capabilities: vault?.capabilities ?? ["bookmarks", "tabs", "devices", "edit", "points", "icons"],
        expiresAt: Date.now() + (vault?.idleMs ?? 15 * 60_000),
        endsAt: Date.now() + 60 * 60_000,
      });
      return;
    }
    if (type === "vault.lock") {
      if (message.sessionId === activeSessionId) activeSessionId = null;
      reply({ type: "vault.locked" });
      return;
    }
    if (!activeSessionId || message.sessionId !== activeSessionId) {
      reply({ type: "vault.error", code: "locked" });
      return;
    }
    if (type === "vault.read") {
      reply({ type: "vault.snapshot", snapshot: snapshot() });
      return;
    }
    if (type === "vault.check") {
      const links = (message.ids as string[]).map((id) => {
        const url = state.bookmarks.find((item) => item.id === id)?.url ?? "";
        return { id, state: vault?.links?.[url] ?? "ok" };
      });
      reply({ type: "vault.checked", links });
      return;
    }
    if (type === "vault.icons") {
      const icons = (message.ids as string[]).map((id) => {
        const url = state.bookmarks.find((item) => item.id === id)?.url;
        return { id, icon: (url && vault?.icons?.[new URL(url).host]) || null };
      });
      reply({ type: "vault.iconSet", icons });
      return;
    }
    if (type === "vault.points") {
      const points = (vault?.points ?? []).map((point) => ({ ...point, changed: undefined }));
      reply({ type: "vault.pointList", points });
      return;
    }
    if (type === "vault.compare") {
      const none = { counts: { added: 0, removed: 0, edited: 0, moved: 0 }, changes: [] };
      reply({ type: "vault.compared", ...none, ...vault?.points?.find(({ id }) => id === message.point)?.changed });
      return;
    }
    if (type === "vault.mutate") {
      const m = (message.mutation ?? {}) as Record<string, unknown>;
      if (m.op === "bookmark.create") {
        state.bookmarks.push({
          id: `bm-${seq++}`,
          title: String(m.title ?? ""),
          url: String(m.url ?? ""),
          parent: typeof m.parentId === "string" ? m.parentId : null,
          position: String(state.bookmarks.length).padStart(6, "0"),
        });
      } else if (m.op === "bookmark.update") {
        const bm = state.bookmarks.find((item) => item.id === m.id);
        if (bm) {
          bm.title = String(m.title ?? bm.title);
          bm.url = String(m.url ?? bm.url);
        }
      } else if (m.op === "folder.create") {
        state.folders.push({
          id: `folder-${seq++}`,
          title: String(m.title ?? ""),
          parent: typeof m.parentId === "string" ? m.parentId : null,
          position: String(state.folders.length).padStart(6, "0"),
        });
      } else if (m.op === "folder.rename") {
        const folder = state.folders.find((item) => item.id === m.id);
        if (folder) folder.title = String(m.title ?? folder.title);
      } else if (m.op === "items.move") {
        const ids = m.ids as string[];
        const parent = String(m.parentId);
        const items = [...state.folders, ...state.bookmarks];
        const order = items
          .filter((item) => item.parent === parent && !ids.includes(item.id))
          .sort((x, y) => (x.position < y.position ? -1 : 1))
          .map((item) => item.id);
        order.splice(m.beforeId === null ? order.length : order.indexOf(String(m.beforeId)), 0, ...ids);
        order.forEach((id, i) => {
          const item = items.find((candidate) => candidate.id === id)!;
          item.parent = parent;
          item.position = String(i).padStart(6, "0");
        });
      } else if (m.op === "items.delete") {
        const removed = new Set(m.ids as string[]);
        for (let size = 0; size !== removed.size;) {
          size = removed.size;
          for (const f of state.folders) if (f.parent && removed.has(f.parent)) removed.add(f.id);
        }
        const kept = (item: { id: string; parent: string | null }) =>
          !removed.has(item.id) && !(item.parent && removed.has(item.parent));
        state.folders = state.folders.filter(kept);
        state.bookmarks = state.bookmarks.filter(kept);
      } else if (m.op === "device.rename") {
        const existing = state.devices.find((d) => d.id === m.deviceId);
        if (existing) existing.name = String(m.name ?? existing.name);
        else state.devices.push({ id: String(m.deviceId), name: String(m.name ?? "") });
      }
      reply({ type: "vault.mutated", snapshot: snapshot() });
    }
  };
  window.addEventListener("message", listen);
  const change = (edit: (vault: SyntheticVaultState) => void) => {
    edit(state);
    window.postMessage(
      {
        channel: "xenon-account-handoff",
        v: 1,
        nonce: crypto.randomUUID(),
        type: "vault.changed",
        sessionId: activeSessionId,
        snapshot: snapshot(),
      },
      window.location.origin,
    );
  };
  return { received, change, stop: () => window.removeEventListener("message", listen) };
}
