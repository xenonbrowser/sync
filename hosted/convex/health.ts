import { ConvexError, v, type Infer } from "convex/values";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { internal } from "./_generated/api";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
  type DatabaseReader,
  type DatabaseWriter,
} from "./_generated/server";
import { deliver, emailTransport } from "./email";
import { random, relyingParty } from "./policy";
import { healthComponent, healthState } from "./schema";

// The service checks itself on a schedule and publishes only the latest result
// (deployment.md, Service health). A request for it starts no check.
const minute = 60_000;
const intervals = { "sign-in": minute, sync: minute, storage: 5 * minute, email: 60 * minute } as const;
type Component = Infer<typeof healthComponent>;

const latest = (db: DatabaseReader, component: Component) =>
  db
    .query("health")
    .withIndex("by_component", (q) => q.eq("component", component))
    .unique();

const result = v.object({
  component: healthComponent,
  state: healthState,
  measuredAt: v.number(),
  failures: v.optional(v.number()),
});

// Reads no clock, so its answer stays cached between checks.
export const results = internalQuery({
  args: {},
  returns: v.array(result),
  handler: async ({ db }) => (await db.query("health").collect()).map(({ _id, _creationTime, ...row }) => row),
});

// What anyone may read. A check that stopped running counts as a failure.
export function published(rows: Array<Infer<typeof result>>, now: number) {
  const state = (component: Component) => {
    const row = rows.find((row) => row.component === component);
    return row && now - row.measuredAt <= 3 * intervals[component] ? row.state : "down";
  };
  return Object.fromEntries((Object.keys(intervals) as Component[]).map((name) => [name, state(name)]));
}

const outcome = v.object({ component: healthComponent, up: v.boolean() });

export const report = internalMutation({
  args: { outcomes: v.array(outcome) },
  returns: v.null(),
  handler: async ({ db }, { outcomes }) => {
    for (const { component, up } of outcomes) {
      const row = await latest(db, component);
      // One message lost to a slow answer is no fault of the service. Two are.
      const state = !up ? ("down" as const) : (row?.failures ?? 0) > 1 ? ("degraded" as const) : ("up" as const);
      const next = { component, state, measuredAt: Date.now() };
      if (row) await db.replace(row._id, next);
      else await db.insert("health", next);
    }
    return null;
  },
});

// Runs one check, twice before it counts as failed. The log names the step
// that failed, never the error: a provider's text can hold an address.
async function check(
  component: Component,
  run: (at: (step: string) => void) => Promise<void>,
): Promise<Infer<typeof outcome>> {
  let up = false;
  for (let attempt = 0; attempt < 2 && !up; attempt++) {
    let step = "start";
    up = await run((next) => (step = next)).then(
      () => true,
      () => false,
    );
    if (!up) console.error(`The ${component} health check could not ${step}`);
  }
  return { component, up };
}

// Signs in without an account and undoes all of it: the rehearsal always
// throws, which rolls back its transaction and hands over only the token.
export const accessToken = internalMutation({
  args: { rpId: v.string() },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    try {
      await ctx.runMutation(internal.auth.rehearse, args);
    } catch (error) {
      if (error instanceof ConvexError && typeof error.data === "string") return error.data;
      throw error;
    }
    throw Error("The rehearsal kept its session");
  },
});

const signIn = (ctx: ActionCtx) =>
  check("sign-in", async (at) => {
    at("open a session");
    const token = await ctx.runMutation(internal.health.accessToken, { rpId: relyingParty()!.id });
    // The deployment verifies the token of any call against auth.config.ts first and answers 401 to a bad one.
    at("have its token accepted");
    const response = await fetch(process.env.CONVEX_CLOUD_URL + "/api/query", {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "version:version", args: {}, format: "json" }),
    });
    const { status } = (await response.json()) as { status?: unknown };
    if (!response.ok || status !== "success") throw Error();
  });

// No account has this ID: real ones are 43 characters long.
const probe = "health";
const probes = (db: DatabaseReader) => db.query("operations").withIndex("by_cursor", (q) => q.eq("accountId", probe));
async function removeProbes(db: DatabaseWriter) {
  for (const row of await probes(db).collect()) await db.delete(row._id);
  return null;
}

export const write = internalMutation({
  args: { ciphertext: v.string() },
  returns: v.null(),
  handler: async ({ db }, { ciphertext }) => {
    // What a check that failed halfway left behind.
    await removeProbes(db);
    const entry = {
      operationId: probe,
      operationType: "create",
      lamportTimestamp: 1,
      deviceSequence: 1,
      objectType: "bookmark",
      objectId: probe,
      encryptionVersion: 1,
      payload: { v: 2, keyVersion: 1, alg: "xchacha20poly1305", nonce: random(), ciphertext },
      deviceId: probe,
      generation: 1,
      serverCursor: 1,
    };
    await db.insert("operations", { accountId: probe, entry });
    return null;
  },
});
// Reads the record back and removes it.
export const take = internalMutation({
  args: {},
  returns: v.union(v.null(), v.string()),
  handler: async ({ db }) => {
    const row = await probes(db).unique();
    await removeProbes(db);
    return row?.entry.payload.ciphertext ?? null;
  },
});

const kibibyte = () => crypto.getRandomValues(new Uint8Array(1024));

const sync = (ctx: ActionCtx) =>
  check("sync", async (at) => {
    const ciphertext = isoBase64URL.fromBuffer(kibibyte());
    at("write a record");
    await ctx.runMutation(internal.health.write, { ciphertext });
    at("read the record back and remove it");
    if ((await ctx.runMutation(internal.health.take, {})) !== ciphertext) throw Error();
  });

// One run and one report for both, because Convex bills every function call.
export const signInAndSync = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> =>
    ctx.runMutation(internal.health.report, { outcomes: await Promise.all([signIn(ctx), sync(ctx)]) }),
});

export const storage = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    const outcomes = [
      await check("storage", async (at) => {
        const bytes = kibibyte();
        at("store a file");
        const id = await ctx.storage.store(new Blob([bytes]));
        try {
          at("read the file back");
          const kept = await (await ctx.storage.get(id))!.arrayBuffer();
          if (String(new Uint8Array(kept)) !== String(bytes)) throw Error();
        } catch (error) {
          await ctx.storage.delete(id).catch(() => {});
          throw error;
        }
        // Bytes that stay behind are orphans, which the storage sweep removes (points.ts).
        at("delete the file");
        await ctx.storage.delete(id);
      }),
    ];
    return ctx.runMutation(internal.health.report, { outcomes });
  },
});

// Resend accepts mail to this address as delivered, without harm to the
// sender's reputation. It counts toward the account's sending quota.
const recipient = "delivered@resend.dev";

// Sends once an interval, and at the next run while email is down or once codes start to fail. Codes that keep
// failing bring no more checks forward: the messages would use up the quota the codes need.
export const email = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    const row = (await ctx.runQuery(internal.health.results, {})).find(({ component }) => component === "email");
    // The minute allows for a run that starts slightly early.
    const recent = row && Date.now() - row.measuredAt < intervals.email - minute;
    const failing = row?.state === "up" && (row.failures ?? 0) > 1;
    if (recent && row.state !== "down" && !failing) return null;
    const outcomes = [
      await check("email", async (at) => {
        at("find its settings");
        const { mail } = emailTransport()!;
        at("send a message");
        // A new key each time: Resend refuses a used key with a new message, and no two messages are the same (message.ts).
        if ((await deliver(mail, recipient, "000000", random())) !== "sent") throw Error();
      }),
    ];
    return ctx.runMutation(internal.health.report, { outcomes });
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
