import { fenceTable } from "../fences";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// "add" enrolls another passkey on an existing account from a fresh strong session.
// "handoff" lets an installed client open its own session, authorized by a portal session.
export const purpose = v.union(v.literal("register"), v.literal("login"), v.literal("add"), v.literal("handoff"));
export const oauthProvider = v.union(v.literal("apple"), v.literal("google"), v.literal("github"));
export const authMethod = v.union(
  v.literal("passkey"),
  v.literal("apple"),
  v.literal("google"),
  v.literal("github"),
  v.literal("email"),
  v.literal("handoff"),
);
const expiry = { expiresAt: v.number() };
const account = { accountId: v.string() };
export const lookup = { keyVersion: v.number(), fingerprint: v.string() };

export const grant = { ...account, deviceId: v.string(), verifier: v.string(), generation: v.number() };

export const proof = { ...account, deviceId: v.string(), generation: v.number(), token: v.string() };
export const envelope = v.object({
  v: v.number(),
  keyVersion: v.number(),
  alg: v.string(),
  nonce: v.string(),
  ciphertext: v.string(),
});
const orderFields = {
  operationId: v.string(),
  operationType: v.string(),
  lamportTimestamp: v.number(),
  revision: v.optional(v.number()),
};
export const ordering = { ...orderFields, deviceId: v.string() };
export const operation = {
  ...orderFields,
  deviceSequence: v.number(),
  objectType: v.string(),
  objectId: v.string(),
  encryptionVersion: v.number(),
  payload: envelope,
};
export const record = v.object({
  ...operation,
  deviceId: v.string(),
  generation: v.number(),
  serverCursor: v.number(),
});
export const frame = v.object({ id: v.string(), fromDeviceId: v.string(), envelope });
export const collection = v.union(v.literal("bookmarks"), v.literal("tabs"), v.literal("settings"), v.literal("rules"));
export const snapshot = {
  objectId: v.string(),
  objectType: v.string(),
  deleted: v.boolean(),
  hasEarlier: v.boolean(),
  layers: v.array(record),
};
const usage = { usedBytes: v.number(), reservedBytes: v.optional(v.number()), receiptSlots: v.optional(v.number()) };
// Encryption §10: only clients can open these. A kit holds the recovery proof
// verifier and the authenticated wrap of the current root, never the code.
export const kit = { kitId: v.string(), verifier: v.string(), wrap: v.string() };
export const labelled = v.object({ sealed: v.string(), revision: v.number() });
// An erased account, a removed device, a retired recovery kit or a reset namespace.
export { fence } from "../fences";
export const pointKind = v.union(
  v.literal("manual"),
  v.literal("scheduled"),
  v.literal("pre_restore"),
  v.literal("pre_import"),
  v.literal("pre_resync"),
  v.literal("mass_delete"),
);
export const point = v.object({
  kind: pointKind,
  bookmarkCount: v.number(),
  encryptionVersion: v.number(),
  codec: v.optional(v.literal("deflate-raw")),
  pinned: v.boolean(),
  createdAt: v.number(),
  lastRestoredAt: v.optional(v.number()),
});
export const healthComponent = v.union(
  v.literal("sign-in"),
  v.literal("sync"),
  v.literal("storage"),
  v.literal("email"),
);
export const healthState = v.union(v.literal("up"), v.literal("degraded"), v.literal("down"));
export default defineSchema({
  operations: defineTable({ ...account, entry: record }).index("by_cursor", ["accountId", "entry.serverCursor"]),
  receipts: defineTable({ ...account, identity: v.string(), fingerprint: v.string() }).index("by_operation", [
    "accountId",
    "identity",
  ]),
  objects: defineTable({
    ...account,
    objectId: v.string(),
    objectType: v.string(),
    owner: v.string(),
    winner: v.object(ordering),
    lastCursor: v.number(),
    retired: v.boolean(),
  }).index("by_object", ["accountId", "objectId"]),
  snapshots: defineTable({
    ...account,
    ...snapshot,
    pageKey: v.string(),
    layerEpoch: v.number(),
    cutoff: v.string(),
    sweeping: v.boolean(),
  })
    .index("by_object", ["accountId", "objectId"])
    .index("by_page", ["accountId", "pageKey"])
    .index("by_sweep", ["sweeping"]),
  earlierLayers: defineTable({ ...account, objectId: v.string(), position: v.string(), entry: record }).index(
    "by_position",
    ["accountId", "objectId", "position"],
  ),
  // One per connected browser, and all its subscription reads besides the account's requests to join (live.ts).
  // Convex bills a call for each change here, so a write that this browser need not hear of goes elsewhere:
  // the lease is on its device, and the links that wait for it have their own table.
  listeners: defineTable({
    ...grant,
    ...expiry,
    enrollment: v.id("devices"),
    // A row from before a deployment that added this and the next field lacks them, and Convex refuses a schema its
    // rows do not match. Without a verifier `live:watch` ends the connection, and the browser opens a new one.
    verifier: v.optional(v.string()),
    // The newest change this browser was told of.
    head: v.optional(v.number()),
    // When the account's devices last changed, and when the portal last asked whether this browser is there.
    named: v.optional(v.number()),
    asked: v.optional(v.number()),
    // The IDs of the last links it sent that were collected. One subscription update can stand for several.
    arrived: v.optional(v.array(v.string())),
    // The ID of the last link sent to it, or of one that waited, which stays after it collected that one.
    tab: v.optional(v.string()),
    // Nothing reads these. A browser connected since before the frame moved to its device can still have them.
    frame: v.optional(v.any()),
    sender: v.optional(v.any()),
    frameExpiry: v.optional(v.any()),
    taken: v.optional(v.any()),
  }).index("by_device", ["accountId", "deviceId"]),
  // Links sent to a device (protocol §12.5), until it opens or dismisses them. `taken` once it collected one.
  links: defineTable({ ...account, ...frame.fields, ...expiry, deviceId: v.string(), taken: v.optional(v.boolean()) })
    .index("by_device", ["accountId", "deviceId", "id"])
    .index("by_sender", ["accountId", "fromDeviceId"])
    .index("by_expiry", ["expiresAt"]),
  accounts: defineTable({
    ...account,
    generation: v.number(),
    ...usage,
    head: v.optional(v.number()),
    // The newest change the other browsers were told of: any but one to tabs.
    told: v.optional(v.number()),
    floor: v.optional(v.number()),
    kit: v.optional(v.object({ ...kit, confirmed: v.boolean() })),
    // Earlier roots, sealed under the current one by the rotating client.
    keyring: v.optional(v.string()),
    // Connected social sign-in providers (provider names only, never PII or tokens).
    providers: v.optional(v.array(oauthProvider)),
    // A revocation blocks new writes until a fresh root replaces the one the removed device held.
    rotate: v.optional(v.boolean()),
    reset: v.optional(v.object({ digest: v.string(), ...expiry, purpose: v.optional(v.literal("delete")) })),
    erasing: v.optional(v.boolean()),
    // Set by account deletion: the last erasure pass removes this row.
    deleting: v.optional(v.boolean()),
    // Published restore point bytes, a budget separate from replication.
    fileBytes: v.optional(v.number()),
    // Global capacity leased to this account and not yet spent (access.ts lease).
    leaseBytes: v.optional(v.number()),
    leaseReceipts: v.optional(v.number()),
    // The device call token bucket (access.ts throttle).
    bucket: v.optional(v.object({ tokens: v.number(), at: v.number() })),
  })
    .index("by_account", ["accountId"])
    .index("by_erasing", ["erasing"]),
  // What people call the account, readable and apart from its row because every sync call reads that one.
  profiles: defineTable({ ...account, name: v.optional(v.string()), image: v.optional(v.bytes()) }).index(
    "by_account",
    ["accountId"],
  ),
  pairings: defineTable({
    ...account,
    requestId: v.string(),
    deviceId: v.string(),
    generation: v.number(),
    publicKey: v.string(),
    deviceKey: v.string(),
    verifier: v.string(),
    approver: v.optional(v.id("devices")),
    approverKey: v.optional(v.string()),
    grant: v.optional(v.string()),
    denied: v.optional(v.boolean()),
    ...expiry,
  })
    .index("by_request", ["requestId"])
    .index("by_account", ["accountId", "expiresAt"])
    .index("by_expiry", ["expiresAt"]),
  // Per-session authentication method and freshness metadata for @convex-dev/auth sessions.
  // A session opened by an email code ("email") or for an installed client
  // ("handoff") never counts as strong or fresh proof (policy.ts isStrong).
  sessionProofs: defineTable({
    ...account,
    sessionId: v.string(),
    method: authMethod,
    provedAt: v.number(),
    // The session a renewed one goes back to, so signing out ends them all.
    root: v.optional(v.string()),
    ...expiry,
  })
    .index("by_session", ["sessionId"])
    .index("by_account", ["accountId", "expiresAt"])
    .index("by_expiry", ["expiresAt"]),
  // Binds passkey registration / add ceremonies and client handoffs to rpId,
  // 2-minute expiry, and (for add and handoff) the requesting session.
  passkeyCeremonies: defineTable({
    digest: v.string(),
    purpose,
    rpId: v.string(),
    accountId: v.optional(v.string()),
    sessionId: v.optional(v.string()),
    ...expiry,
  })
    .index("by_digest", ["digest"])
    .index("by_account", ["accountId"])
    .index("by_expiry", ["expiresAt"]),
  // Only keyed fingerprints of verified addresses, one per configured key version.
  // A row exists only after proof of the address.
  emails: defineTable({ ...account, ...lookup })
    .index("by_fingerprint", ["fingerprint"])
    .index("by_account", ["accountId"])
    .index("by_version", ["keyVersion"]),
  emailChallenges: defineTable({
    digest: v.string(),
    verifier: v.string(),
    purpose: v.union(v.literal("login"), v.literal("add")),
    accountId: v.optional(v.string()),
    ...lookup,
    older: v.array(v.object(lookup)),
    attempts: v.number(),
    ...expiry,
  })
    .index("by_digest", ["digest"])
    .index("by_fingerprint", ["fingerprint", "expiresAt"])
    .index("by_account", ["accountId", "expiresAt"])
    .index("by_expiry", ["expiresAt"]),
  windows: defineTable({ count: v.number(), ...expiry }),
  // Global bytes and receipts leased to accounts, or held by the cleanup of a
  // deleted account's files. Written only to lease, return, sign up or delete.
  capacity: defineTable({
    accounts: v.number(),
    publicSignups: v.optional(v.number()),
    leasedBytes: v.optional(v.number()),
    leasedReceipts: v.optional(v.number()),
  }),
  charges: defineTable({ ...account, resourceId: v.string(), bytes: v.number(), deviceId: v.string() }).index(
    "by_account_resource",
    ["accountId", "resourceId"],
  ),
  devices: defineTable({
    ...grant,
    ...expiry,
    sequence: v.optional(v.number()),
    ack: v.optional(v.number()),
    // When it last had a change accepted, and when its last connection ended.
    sentAt: v.optional(v.number()),
    seenAt: v.optional(v.number()),
    // While it is connected: when that ends unless it is renewed.
    liveUntil: v.optional(v.number()),
    // Nothing reads these. A row from before sent links had their own table can still have them.
    frame: v.optional(v.any()),
    taken: v.optional(v.any()),
    collections: v.optional(v.array(collection)),
    // The device's static P-256 key, so a rotating client can wrap a new root to it.
    publicKey: v.optional(v.string()),
    label: v.optional(labelled),
    rekey: v.optional(v.string()),
  })
    .index("by_account_device", ["accountId", "deviceId"])
    .index("by_lease", ["liveUntil"])
    .index("by_device", ["deviceId"]),
  // Restore points (protocol §16, §18.4). The bytes live in Convex File
  // Storage as fixed-size chunks; only these rows know their storage IDs.
  files: defineTable({
    ...account,
    fileId: v.string(),
    deviceId: v.string(),
    generation: v.number(),
    size: v.number(),
    sha256: v.string(),
    chunkBytes: v.number(),
    // A stage holds its reservation until it publishes or expires.
    ...expiry,
    published: v.boolean(),
    point,
  })
    .index("by_file", ["accountId", "fileId"])
    .index("by_stage", ["published", "expiresAt"])
    .index("by_created", ["accountId", "published", "point.createdAt"])
    .index("by_age", ["published", "point.pinned", "point.createdAt"]),
  chunks: defineTable({
    ...account,
    fileId: v.string(),
    index: v.number(),
    storageId: v.id("_storage"),
    size: v.number(),
    sha256: v.string(),
  })
    .index("by_file", ["accountId", "fileId", "index"])
    .index("by_storage", ["storageId"]),
  // Bytes whose reference is gone, removed once due and retried until gone.
  // Their bytes stay in the account's lease, or in capacity once it is gone.
  cleanup: defineTable({
    ...account,
    storageId: v.id("_storage"),
    bytes: v.number(),
    dueAt: v.number(),
    attempts: v.number(),
  })
    .index("by_due", ["dueAt"])
    .index("by_storage", ["storageId"]),
  // What an operator backup taken earlier must not bring back: an erased
  // account, a removed device, a retired kit or a reset namespace. Each
  // fence outlives the last backup that could restore what it retired.
  fences: fenceTable(),
  // Allowlisted per-day totals (metrics.ts) and the days sealed for export.
  // No account, device or request identity, and no time finer than the day.
  // Each counter is spread over shard rows (metrics.ts count); a report sums them.
  metrics: defineTable({ day: v.number(), name: v.string(), shard: v.number(), value: v.number() }).index("by_day", [
    "day",
    "name",
    "shard",
  ]),
  // `accounts` is the population when the day was sealed, the export gate.
  reports: defineTable({ day: v.number(), accounts: v.number() }).index("by_day", ["day"]),
  // The latest result of each self-check (health.ts), and how many account
  // codes Resend refused or did not answer since the last one of email.
  health: defineTable({
    component: healthComponent,
    state: healthState,
    measuredAt: v.number(),
    failures: v.optional(v.number()),
    // Nothing writes this. A result from before the status page ran the checks can still have it.
    run: v.optional(v.string()),
  }).index("by_component", ["component"]),
  // Progress of the sweep's bounded passes over stored bytes and old points.
  scans: defineTable({ name: v.union(v.literal("orphans"), v.literal("retention")), after: v.number() }).index(
    "by_name",
    ["name"],
  ),
});
