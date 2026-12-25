import { ConvexError, v, type Infer } from "convex/values";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { internal } from "./_generated/api";
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  type DatabaseReader,
  type DatabaseWriter,
  type MutationCtx,
} from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { deliver, emailTransport } from "./email";
import { count } from "./metrics";
import { digest, random, relyingParty } from "./policy";
import { healthComponent, healthState } from "./schema";

// The status page has the service check itself every minute, with one call to `tick`, and `/health` publishes the latest
// results (deployment.md, Service health). Nothing here runs by itself, so a deployment nobody watches checks nothing.
const minute = 60_000;
const intervals = { "sign-in": minute, sync: minute, storage: minute, email: 60 * minute } as const;
const emailRetry = 6 * minute;
type Component = Infer<typeof healthComponent>;

const latest = (db: DatabaseReader, component: Component) =>
  db
    .query("health")
    .withIndex("by_component", (q) => q.eq("component", component))
    .unique();

const result = v.object({ component: healthComponent, state: healthState, until: v.number() });

// It reads no clock: whoever reads this counts a result past `until` as a failure, because then the checks stopped.
const results = async (db: DatabaseReader) =>
  (await db.query("health").collect()).map(({ component, state, measuredAt }) => ({
    component,
    state,
    until: measuredAt + 3 * intervals[component],
  }));
export const status = internalQuery({ args: {}, returns: v.array(result), handler: ({ db }) => results(db) });

// What `/health` tells anyone.
export function published(rows: Array<Infer<typeof result>>, now: number) {
  const state = (component: Component) => {
    const row = rows.find((row) => row.component === component);
    return row && now <= row.until ? row.state : "down";
  };
  return Object.fromEntries((Object.keys(intervals) as Component[]).map((name) => [name, state(name)]));
}

async function store(db: DatabaseWriter, component: Component, up: boolean) {
  const row = await latest(db, component);
  // One message lost to a slow answer is no fault of the service. Two are.
  const state = !up ? ("down" as const) : (row?.failures ?? 0) > 1 ? ("degraded" as const) : ("up" as const);
  const next = { component, state, measuredAt: Date.now() };
  if (row) await db.replace(row._id, next);
  else await db.insert("health", next);
}

// The log names the step that failed, never the error: a provider's text can hold an address.
const failed = (component: Component, step: string) => console.error(`The ${component} health check could not ${step}`);

/** Whether every step of a check passed. */
async function passes(component: Component, run: (at: (step: string) => void) => Promise<void>) {
  let step = "start";
  try {
    await run((next) => (step = next));
    return true;
  } catch {
    failed(component, step);
    return false;
  }
}

// What a run leaves behind for the next one to find, in a later transaction: a record and a file, both with the same
// random content. The caller keeps what that is, so a run that finds something else knows that it is not its own.
const left = v.object({ content: v.string(), file: v.optional(v.id("_storage")) });
type Left = Infer<typeof left>;

// No account has this ID: real ones are 43 characters long.
const probe = "health";

const checkSync = (db: DatabaseWriter, before: Left | undefined, content: string) =>
  passes("sync", async (at) => {
    at("read the record back and remove it");
    const rows = await db
      .query("operations")
      .withIndex("by_cursor", (q) => q.eq("accountId", probe))
      .collect();
    for (const row of rows) await db.delete(row._id);
    const intact = !before || (rows.length === 1 && rows[0].entry.payload.ciphertext === before.content);
    at("write a record");
    const entry = {
      operationId: probe,
      operationType: "create",
      lamportTimestamp: 1,
      deviceSequence: 1,
      objectType: "bookmark",
      objectId: probe,
      encryptionVersion: 1,
      payload: { v: 2, keyVersion: 1, alg: "xchacha20poly1305", nonce: random(), ciphertext: content },
      deviceId: probe,
      generation: 1,
      serverCursor: 1,
    };
    await db.insert("operations", { accountId: probe, entry });
    at("find the record of the run before");
    if (!intact) throw Error();
  });

async function checkStorage(
  { storage }: MutationCtx,
  before: Left | undefined,
  content: string,
): Promise<{ up: boolean; file?: Id<"_storage"> }> {
  let file: Id<"_storage"> | undefined;
  const up = await passes("storage", async (at) => {
    // First, so that the next run finds one even when this one fails below.
    at("store a file");
    file = await storage.store(new Blob([content]));
    if (!before?.file) return;
    at("read the file back");
    const kept = await (await storage.get(before.file))?.text();
    at("delete the file");
    // Bytes that stay behind are orphans, which the storage sweep removes (points.ts).
    await storage.delete(before.file);
    at("find what it stored");
    if (kept !== before.content) throw Error();
  });
  return { up, file };
}

/** Signs in without an account. The rehearsal always throws, which rolls back all it did and hands over only the token. */
async function rehearse(ctx: MutationCtx) {
  try {
    const rpId = relyingParty()?.id;
    if (rpId) await ctx.runMutation(internal.auth.rehearse, { rpId });
  } catch (error) {
    if (error instanceof ConvexError && typeof error.data === "string") return error.data;
  }
  failed("sign-in", "open a session");
  return null;
}

async function trusted(key: string) {
  const own = process.env.XENON_HEALTH_KEY;
  return !!own && /^[\w-]{43}$/.test(own) && (await digest(key)) === (await digest(own));
}

// Email costs quota, so it has its own pace, also while it is down. Codes that keep failing bring one check forward.
async function emailDue(db: DatabaseReader) {
  const row = await latest(db, "email");
  if (!row || (row.state === "up" && (row.failures ?? 0) > 1)) return true;
  // Half a minute allows for a run that starts slightly early.
  return Date.now() - row.measuredAt >= (row.state === "down" ? emailRetry : intervals.email) - minute / 2;
}

// One transaction checks sign-in, sync and storage, because Convex bills each function call. It takes what the run
// before returned. Convex refuses the whole call when it does not accept the bearer token of that run, and rolls it back
// when File Storage breaks it, so the caller then says in `down` which part failed, and the rest is still checked. A part
// that lacks what it needs from the run before keeps its last result.
export const tick = mutation({
  args: {
    key: v.string(),
    before: v.optional(left),
    down: v.optional(v.union(v.literal("sign-in"), v.literal("storage"))),
  },
  returns: v.union(v.null(), v.object({ token: v.union(v.string(), v.null()), left, health: v.array(result) })),
  handler: async (ctx, { key, before, down }) => {
    const { auth, db, scheduler } = ctx;
    if (!(await trusted(key))) return null;
    const content = isoBase64URL.fromBuffer(crypto.getRandomValues(new Uint8Array(1024)));
    const token = await rehearse(ctx);
    const sync = await checkSync(db, before, content);
    const { up: storage, file } = down === "storage" ? { up: false } : await checkStorage(ctx, before, content);

    const last = await latest(db, "sync");
    // The service's own availability signal: the minutes in which it answered.
    if (Math.floor((last?.measuredAt ?? 0) / minute) !== Math.floor(Date.now() / minute))
      await count(db, "service.heartbeat_minutes");
    const known = { "sign-in": !!(await auth.getUserIdentity()), sync: !!before, storage: !!before?.file };
    const up = { "sign-in": !!token && down !== "sign-in", sync, storage };
    for (const component of ["sign-in", "sync", "storage"] as const)
      if (known[component] || !up[component]) await store(db, component, up[component]);
    if (await emailDue(db)) await scheduler.runAfter(0, internal.health.email, {});
    return { token, left: { content, file }, health: await results(db) };
  },
});

// Resend accepts mail to this address as delivered, without harm to the
// sender's reputation. It counts toward the account's sending quota.
const recipient = "delivered@resend.dev";

// Runs apart from the rest: only an action can reach Resend. Fails only when it failed twice.
export const email = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    const send = () =>
      passes("email", async (at) => {
        at("find its settings");
        const { mail } = emailTransport()!;
        at("send a message");
        // A new key each time: Resend refuses a used key with a new message, and no two are the same (message.ts).
        if ((await deliver(mail, recipient, "000000", random())) !== "sent") throw Error();
      });
    return ctx.runMutation(internal.health.emailed, { up: (await send()) || (await send()) });
  },
});

export const emailed = internalMutation({
  args: { up: v.boolean() },
  returns: v.null(),
  handler: async ({ db }, { up }) => {
    await store(db, "email", up);
    return null;
  },
});

// An account code that Resend refused or did not answer.
export const codeFailed = internalMutation({
  args: {},
  returns: v.null(),
  handler: async ({ db }) => {
    const row = await latest(db, "email");
    if (row) await db.patch(row._id, { failures: (row.failures ?? 0) + 1 });
    return null;
  },
});
