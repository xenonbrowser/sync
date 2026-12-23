import { v } from "convex/values";
import { internal } from "./_generated/api";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
  type DatabaseReader,
  type DatabaseWriter,
} from "./_generated/server";
import { deviceCount } from "./access";
import { findEmail } from "./email";
import { routes } from "./policy";
import { collection, pointKind } from "./schema";

// Aggregate-only reporting (encryption §10.4, docs/analytics.md). A count
// commits in the transaction of the effect it counts, so an aborted or
// refused retry adds nothing. Only allowlisted names, summed per UTC day,
// exist; no row holds an account, device, request, address or exact time.
const dayMs = 86_400_000;
const graceMs = 3_600_000;
// Gauges describe a day only when measured this soon after it closes.
const gaugeMs = 6 * 3_600_000;
const keepMs = 14 * dayMs;
// Every exported value, and the day's account total, must reach this.
export const minimum = 10;
export const reportEvent = "xenon_sync_daily_totals";
export const serviceId = "xenon-sync-service";

export const rejections = [
  "unsupported_collection",
  "invalid_operation",
  "invalid_revision",
  "invalid_envelope",
  "operation_conflict",
  "sequence_retired",
  "sequence_out_of_order",
  "rotation_required",
  "batch_blocked",
  "invalid_owner",
  "revision_conflict",
  "cursor_exhausted",
  "restore_required",
  "storage_quota_exceeded",
] as const;
export type Rejection = (typeof rejections)[number];
const outcomes = ["ok", "denied", "refused", "limited", "unavailable", "failed"] as const;
const latencies = [
  [100, "lt_100ms"],
  [300, "lt_300ms"],
  [1000, "lt_1s"],
  [3000, "lt_3s"],
] as const;
const bands = [
  [0, "0"],
  [1, "1"],
  [2, "2"],
  [4, "3_4"],
  [8, "5_8"],
] as const;
const pointRefusals = ["restore_point_recent", "restore_point_limit", "upload_pending", "storage_quota_exceeded"];

type Unit = "accounts" | "devices" | "sessions" | "operations" | "requests" | "points" | "slots" | "minutes" | "MiB";
const each = (prefix: string, labels: readonly string[], unit: Unit) =>
  labels.map((label) => [prefix + "." + label, unit] as const);
const route = (path: string) => path.replace("/", "_");

// The strict schema: nothing else is counted, stored or exported.
export const dictionary = new Map<string, Unit>([
  ["accounts.created", "accounts"],
  ["accounts.deleted", "accounts"],
  ["accounts.reset", "accounts"],
  ["sessions.passkey", "sessions"],
  ["sessions.apple", "sessions"],
  ["sessions.google", "sessions"],
  ["sessions.github", "sessions"],
  ["sessions.email", "sessions"],
  ["sessions.handoff", "sessions"],
  ["oauth.linked", "accounts"],
  ["oauth.removed", "accounts"],
  ["email.linked", "accounts"],
  ["email.removed", "accounts"],
  ["devices.enrolled", "devices"],
  ["devices.refused_quota", "operations"],
  ["devices.revoked", "devices"],
  ["keys.rotated", "operations"],
  ...each("pairing", ["requested", "limited", "approved", "denied", "collected", "expired"], "operations"),
  ...each("recovery", ["released", "completed", "refused"], "operations"),
  ...each("kits", ["confirmed", "replaced"], "operations"),
  ...each(
    "operations.accepted",
    collection.members.map((m) => m.value),
    "operations",
  ),
  ["operations.duplicate", "operations"],
  ...each("operations.rejected", rejections, "operations"),
  ["operations.upload_mib", "MiB"],
  ...each(
    "points.published",
    pointKind.members.map((m) => m.value),
    "points",
  ),
  ...each("points.refused", pointRefusals, "operations"),
  ...each("points", ["failed", "restored", "removed", "evicted", "expired", "stage_expired"], "points"),
  ["transfer.upload_mib", "MiB"],
  ["transfer.download_mib", "MiB"],
  ["storage.read_failed", "operations"],
  ["storage.write_failed", "operations"],
  ["storage.cleanup_failed", "operations"],
  ...routes.flatMap((path) => each("requests." + route(path), outcomes, "requests")),
  ["requests.limited_minutes", "minutes"],
  ...each("requests.latency", [...latencies.map(([, label]) => label), "ge_3s"], "requests"),
  ["service.heartbeat_minutes", "minutes"],
  // Gauges, measured once when a day is sealed for export.
  ["accounts.total", "accounts"],
  ["accounts.with_email", "accounts"],
  ["accounts.without_email", "accounts"],
  ...each("accounts.devices", [...bands.map(([, label]) => label), "9_plus"], "accounts"),
  ["storage.used_mib", "MiB"],
  ["storage.reserved_mib", "MiB"],
  ["storage.receipt_slots", "slots"],
]);

const dayOf = (time: number) => Math.floor(time / dayMs) * dayMs;

// Each count lands on one of `shards` rows per name and day, picked at
// random, so callers of one name rarely write the same row. Gauges use shard 0.
const shards = 16;
// Every row one day can hold, with room for rows outside the dictionary.
const dayRows = dictionary.size * shards + 100;

async function store(db: DatabaseWriter, day: number, name: string, shard: number, value: (old: number) => number) {
  const row = await db
    .query("metrics")
    .withIndex("by_day", (q) => q.eq("day", day).eq("name", name).eq("shard", shard))
    .unique();
  if (row) await db.patch(row._id, { value: value(row.value) });
  else await db.insert("metrics", { day, name, shard, value: value(0) });
}

export async function count(db: DatabaseWriter, name: string, by = 1) {
  if (!dictionary.has(name) || !Number.isSafeInteger(by) || by <= 0) return;
  await store(db, dayOf(Date.now()), name, Math.floor(Math.random() * shards), (old) => old + by);
}

const counts = v.array(v.object({ name: v.string(), by: v.number() }));

// For actions, whose effects commit in several transactions.
export const tally = internalMutation({
  args: { counts },
  returns: v.null(),
  handler: async ({ db }, args) => {
    for (const { name, by } of args.counts.slice(0, 4)) await count(db, name, by);
    return null;
  },
});

// A failed count never fails the request it describes.
export const tallyFrom = (ctx: ActionCtx, entries: Array<{ name: string; by?: number }>) =>
  ctx
    .runMutation(internal.metrics.tally, { counts: entries.map(({ name, by = 1 }) => ({ name, by })) })
    .catch(() => null);

export function requestNames(path: string, status: number, ms: number) {
  const outcome =
    status < 300
      ? "ok"
      : status === 401
        ? "denied"
        : status === 429
          ? "limited"
          : status === 503
            ? "unavailable"
            : status < 500
              ? "refused"
              : "failed";
  const latency = latencies.find(([below]) => ms < below)?.[1] ?? "ge_3s";
  return [{ name: `requests.${route(path)}.${outcome}` }, { name: "requests.latency." + latency }];
}

// Point-in-time account gauges, one page of accounts at a time.
export const census = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({ gauges: v.record(v.string(), v.number()), cursor: v.string(), done: v.boolean() }),
  handler: async ({ db }, { cursor }) => {
    const page = await db.query("accounts").paginate({ cursor, numItems: 32 });
    const gauges: Record<string, number> = {};
    const add = (name: string, by = 1) => (gauges[name] = (gauges[name] ?? 0) + by);
    for (const account of page.page) {
      if (account.deleting) continue;
      const devices = await deviceCount(db, account.accountId);
      add("storage.used_mib", account.usedBytes + (account.fileBytes ?? 0));
      add("storage.reserved_mib", account.reservedBytes ?? 0);
      add("storage.receipt_slots", account.receiptSlots ?? 0);
      add("accounts.total");
      add((await findEmail(db, account.accountId)) ? "accounts.with_email" : "accounts.without_email");
      add("accounts.devices." + (bands.find(([most]) => devices <= most)?.[1] ?? "9_plus"));
    }
    return { gauges, cursor: page.continueCursor, done: page.isDone };
  },
});

// Accounts that exist and are not being deleted, at this moment. Fails
// closed (zero) when more accounts are being erased than one scan reads.
export const erasureScan = 8192;
async function living(db: DatabaseReader) {
  const capacity = await db.query("capacity").unique();
  const erasing = await db
    .query("accounts")
    .withIndex("by_erasing", (q) => q.eq("erasing", true))
    .take(erasureScan);
  if (erasing.length === erasureScan) return 0;
  return (capacity?.accounts ?? 0) - erasing.filter((row) => row.deleting).length;
}
export const population = internalQuery({ args: {}, returns: v.number(), handler: ({ db }) => living(db) });

// Fix a day's population and gauges once, so every retry of its export is
// identical. Without timely gauges, a day keeps its counters only.
export const seal = internalMutation({
  args: { day: v.number(), gauges: v.optional(v.record(v.string(), v.number())) },
  returns: v.null(),
  handler: async ({ db }, { day, gauges }) => {
    if (
      await db
        .query("reports")
        .withIndex("by_day", (q) => q.eq("day", day))
        .unique()
    )
      return null;
    for (const [name, value] of Object.entries(gauges ?? {})) {
      if (!dictionary.has(name) || !Number.isSafeInteger(value) || value <= 0) continue;
      await store(db, day, name, 0, () => value);
    }
    await db.insert("reports", { day, accounts: await living(db) });
    return null;
  },
});

// The oldest day that has closed, with its totals once sealed.
export const next = internalQuery({
  args: {},
  returns: v.union(
    v.null(),
    v.object({
      day: v.number(),
      // The population recorded at sealing, once sealed.
      sealed: v.union(v.null(), v.number()),
      totals: v.array(v.object({ name: v.string(), value: v.number() })),
    }),
  ),
  handler: async ({ db }) => {
    const first = await db.query("metrics").withIndex("by_day").first();
    if (!first || first.day + dayMs + graceMs > Date.now()) return null;
    const { day } = first;
    const sealed =
      (
        await db
          .query("reports")
          .withIndex("by_day", (q) => q.eq("day", day))
          .unique()
      )?.accounts ?? null;
    const rows = await db
      .query("metrics")
      .withIndex("by_day", (q) => q.eq("day", day))
      .take(dayRows);
    return { day, sealed, totals: rows.map(({ name, value }) => ({ name, value })) };
  },
});

// Discard a reported day, or any day older than the retention window.
export const finish = internalMutation({
  args: { day: v.optional(v.number()) },
  returns: v.null(),
  handler: async ({ db }, { day }) => {
    const rows = await db
      .query("metrics")
      .withIndex("by_day", (q) => (day === undefined ? q.lt("day", Date.now() - keepMs) : q.eq("day", day)))
      .take(dayRows);
    const reports = await db
      .query("reports")
      .withIndex("by_day", (q) => (day === undefined ? q.lt("day", Date.now() - keepMs) : q.eq("day", day)))
      .take(100);
    for (const row of [...rows, ...reports]) await db.delete(row._id);
    return null;
  },
});

type Report = {
  event: string;
  distinct_id: string;
  uuid: string;
  timestamp: string;
  properties: Record<string, number | boolean | string>;
};
// No person profile, GeoIP lookup or client library context.
const fixed = { $process_person_profile: false, $geoip_disable: true, period: "day" };

// One event per day, named by its day so a resent report replaces itself.
// Every value is rounded down to a multiple of `minimum`, so neither a small
// value nor the difference between related ones (accounts and accounts with
// email, requests and their latency bands) can be read exactly.
export async function build(day: number, totals: Array<{ name: string; value: number }>): Promise<Report> {
  const sum = new Map<string, number>();
  for (const { name, value } of totals) sum.set(name, (sum.get(name) ?? 0) + value);
  const properties: Report["properties"] = { ...fixed };
  for (const [name, unit] of dictionary) {
    const value = Math.floor((sum.get(name) ?? 0) / (unit === "MiB" ? 1024 * 1024 : 1) / minimum) * minimum;
    if (value > 0) properties[name] = value;
  }
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(reportEvent + day)));
  const hex = Array.from(hash.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  return { event: reportEvent, distinct_id: serviceId, uuid, timestamp: new Date(day).toISOString(), properties };
}

// The last check before anything leaves. Refuse the whole report on any
// field outside the schema, rather than send part of it.
export function validate(report: Report) {
  const keys = Object.keys(report).sort().join();
  const time = Date.parse(report.timestamp);
  const valid =
    keys === "distinct_id,event,properties,timestamp,uuid" &&
    report.event === reportEvent &&
    report.distinct_id === serviceId &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/.test(report.uuid) &&
    time % dayMs === 0 &&
    new Date(time).toISOString() === report.timestamp &&
    Object.entries(fixed).every(([key, value]) => report.properties[key] === value) &&
    Object.entries(report.properties).every(
      ([key, value]) =>
        key in fixed ||
        (dictionary.has(key) &&
          typeof value === "number" &&
          Number.isSafeInteger(value) &&
          value >= minimum &&
          value % minimum === 0),
    );
  if (!valid) throw Error("Invalid analytics report");
}

// XENON_POSTHOG_KEY and XENON_POSTHOG_HOST name a dedicated PostHog Cloud
// project. Anything else disables export; counts still expire.
function destination() {
  const key = process.env.XENON_POSTHOG_KEY;
  const host = process.env.XENON_POSTHOG_HOST;
  if (!key || !/^phc_[A-Za-z0-9]{20,64}$/.test(key) || !host) return null;
  try {
    const url = new URL(host);
    if (url.protocol !== "https:" || url.origin !== host.replace(/\/$/, "")) return null;
    return { key, url: url.origin + "/batch/" };
  } catch {
    return null;
  }
}

// Hourly: seal, send and discard closed days, oldest first. A failed send
// stops the pass and the next one sends the identical report again.
export const report = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await ctx.runMutation(internal.metrics.finish, {});
    const target = destination();
    if (!target) return null;
    for (let pass = 0; pass < 3; pass++) {
      let found = await ctx.runQuery(internal.metrics.next, {});
      if (!found) return null;
      if (found.sealed === null) {
        const timely = Date.now() < found.day + dayMs + gaugeMs;
        const gauges: Record<string, number> | undefined = timely ? {} : undefined;
        for (let cursor: string | null = null; gauges;) {
          const page: { gauges: Record<string, number>; cursor: string; done: boolean } = await ctx.runQuery(
            internal.metrics.census,
            { cursor },
          );
          for (const [name, value] of Object.entries(page.gauges)) gauges![name] = (gauges![name] ?? 0) + value;
          if (page.done) break;
          cursor = page.cursor;
        }
        await ctx.runMutation(internal.metrics.seal, { day: found.day, gauges });
        found = (await ctx.runQuery(internal.metrics.next, {}))!;
      }
      // Report nothing for a day sealed with fewer accounts than the
      // threshold, and send nothing while the deployment has fewer now.
      if (found.sealed! >= minimum) {
        if ((await ctx.runQuery(internal.metrics.population, {})) < minimum) return null;
        const event = await build(found.day, found.totals);
        validate(event);
        const sent = await fetch(target.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ api_key: target.key, batch: [event] }),
        }).catch(() => null);
        if (!sent?.ok) return null;
      }
      await ctx.runMutation(internal.metrics.finish, { day: found.day });
    }
    return null;
  },
});
