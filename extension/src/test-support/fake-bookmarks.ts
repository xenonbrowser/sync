// An in-memory stand-in for chrome.bookmarks, with Chromium's tree semantics
// (ids, ordering, `move` index meaning, removeTree) so restore tests can run
// the real bookmark code end to end. Every change fires its event, whoever
// made it, before the call returns.
interface FakeNode {
  id: string;
  title: string;
  url?: string;
  parentId?: string;
  children: string[];
}

type Tree = chrome.bookmarks.BookmarkTreeNode;

/** A chrome.* event that `emit` fires. */
export function createFakeEvent<A extends unknown[]>() {
  const listeners = new Set<(...args: A) => unknown>();
  return {
    addListener: (listener: (...args: A) => unknown) => void listeners.add(listener),
    removeListener: (listener: (...args: A) => unknown) => void listeners.delete(listener),
    clear: () => listeners.clear(),
    emit: (...args: A) => [...listeners].map((listener) => listener(...args)),
  };
}
type FakeEvent<A extends unknown[]> = ReturnType<typeof createFakeEvent<A>>;

/** The built-in folders: the tree's root, bookmarks bar, other and mobile. */
type RootIds = readonly [string, string, string, string];

export interface FakeBookmarksApi {
  getTree(): Promise<Tree[]>;
  get(id: string | string[]): Promise<Tree[]>;
  getChildren(id: string): Promise<Tree[]>;
  getSubTree(id: string): Promise<Tree[]>;
  create(details: { parentId: string; title?: string; url?: string; index?: number }): Promise<Tree>;
  update(id: string, changes: { title?: string; url?: string }): Promise<Tree>;
  move(id: string, destination: { parentId?: string; index?: number }): Promise<Tree>;
  remove(id: string): Promise<void>;
  removeTree(id: string): Promise<void>;
  onCreated: FakeEvent<[string, Tree]>;
  onRemoved: FakeEvent<[string, { parentId: string; index: number; node: Tree }]>;
  onChanged: FakeEvent<[string, { title: string; url?: string }]>;
  onMoved: FakeEvent<[string, { parentId: string; index: number; oldParentId: string; oldIndex: number }]>;
}

export interface FakeBookmarks {
  api: FakeBookmarksApi;
  /** Adds a node directly, as the user would; returns its Chromium id. */
  add(parentId: string, title: string, url?: string, index?: number): string;
  remove(id: string): void;
  has(id: string): boolean;
  node(id: string): Tree;
  /** Titles of a folder's children, in order. */
  titles(parentId: string): string[];
  childIds(parentId: string): string[];
  find(parentId: string, title: string): string | undefined;
  count(): number;
}

export function createFakeBookmarks([top, ...folders]: RootIds = ["0", "1", "2", "3"]): FakeBookmarks {
  const nodes = new Map<string, FakeNode>();
  let nextId = 10;
  nodes.set(top, { id: top, title: "", children: [...folders] });
  folders.forEach((id, i) => {
    const title = ["Bookmarks bar", "Other bookmarks", "Mobile bookmarks"][i];
    nodes.set(id, { id, title, parentId: top, children: [] });
  });

  const must = (id: string): FakeNode => {
    const node = nodes.get(id);
    if (!node) throw new Error(`Can't find bookmark for id ${id}.`);
    return node;
  };
  const view = (node: FakeNode, withChildren: boolean): chrome.bookmarks.BookmarkTreeNode => {
    const parent = node.parentId ? nodes.get(node.parentId) : undefined;
    const out: Record<string, unknown> = {
      id: node.id,
      title: node.title,
      syncing: false,
      ...(node.url !== undefined ? { url: node.url } : {}),
      ...(node.parentId !== undefined ? { parentId: node.parentId, index: parent!.children.indexOf(node.id) } : {}),
    };
    if (withChildren && node.url === undefined) out.children = node.children.map((c) => view(must(c), true));
    return out as unknown as chrome.bookmarks.BookmarkTreeNode;
  };
  const detach = (node: FakeNode) => {
    const parent = must(node.parentId!);
    parent.children.splice(parent.children.indexOf(node.id), 1);
  };
  const dropSubtree = (id: string) => {
    for (const child of must(id).children) dropSubtree(child);
    nodes.delete(id);
  };
  const add = (parentId: string, title: string, url?: string, index?: number): string => {
    const parent = must(parentId);
    const id = String(nextId++);
    nodes.set(id, { id, title, ...(url !== undefined ? { url } : {}), parentId, children: [] });
    parent.children.splice(index ?? parent.children.length, 0, id);
    api.onCreated.emit(id, view(must(id), false));
    return id;
  };
  const drop = (id: string) => {
    const node = must(id);
    const parentId = node.parentId!;
    const info = { parentId, index: must(parentId).children.indexOf(id), node: view(node, true) };
    detach(node);
    dropSubtree(id);
    api.onRemoved.emit(id, info);
  };

  const api: FakeBookmarksApi = {
    getTree: async () => [view(must(top), true)],
    get: async (id: string | string[]) => (Array.isArray(id) ? id : [id]).map((i) => view(must(i), false)),
    getChildren: async (id: string) => must(id).children.map((c) => view(must(c), false)),
    getSubTree: async (id: string) => [view(must(id), true)],
    create: async (details: { parentId: string; title?: string; url?: string; index?: number }) => {
      const id = add(details.parentId, details.title ?? "", details.url, details.index);
      return view(must(id), false);
    },
    update: async (id: string, changes: { title?: string; url?: string }) => {
      const node = must(id);
      if (changes.title !== undefined) node.title = changes.title;
      if (changes.url !== undefined) node.url = changes.url;
      api.onChanged.emit(id, { title: node.title, ...(node.url !== undefined && { url: node.url }) });
      return view(node, false);
    },
    move: async (id: string, destination: { parentId?: string; index?: number }) => {
      const node = must(id);
      const parentId = destination.parentId ?? node.parentId!;
      const oldParentId = node.parentId!;
      const oldParent = must(oldParentId);
      const oldIndex = oldParent.children.indexOf(id);
      let index = destination.index ?? must(parentId).children.length;
      // Chromium reads the index as if the node were still where it was.
      if (parentId === node.parentId && index > oldIndex) index -= 1;
      detach(node);
      node.parentId = parentId;
      must(parentId).children.splice(index, 0, id);
      api.onMoved.emit(id, { parentId, index, oldParentId, oldIndex });
      return view(node, false);
    },
    remove: async (id: string) => {
      const node = must(id);
      if (node.children.length > 0) throw new Error("Can't remove non-empty folder (use removeTree instead).");
      drop(id);
    },
    removeTree: async (id: string) => drop(id),
    onCreated: createFakeEvent(),
    onRemoved: createFakeEvent(),
    onChanged: createFakeEvent(),
    onMoved: createFakeEvent(),
  };

  return {
    api,
    add,
    remove: drop,
    has: (id) => nodes.has(id),
    node: (id) => view(must(id), false),
    titles: (parentId) => must(parentId).children.map((c) => must(c).title),
    childIds: (parentId) => [...must(parentId).children],
    find: (parentId, title) => must(parentId).children.find((c) => must(c).title === title),
    count: () => nodes.size - 4,
  };
}

/** A chrome.storage area backed by a Map. */
export function createFakeStorageArea() {
  const store = new Map<string, unknown>();
  return {
    store,
    get: async (keys?: string | string[]) => {
      const list = keys === undefined ? [...store.keys()] : Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const key of list) if (store.has(key)) out[key] = store.get(key);
      return out;
    },
    set: async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) store.set(key, value);
    },
    remove: async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
    },
  };
}
