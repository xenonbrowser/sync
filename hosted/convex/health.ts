import { ConvexError, v, type Infer, type ObjectType } from "convex/values";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { internal } from "./_generated/api";
import {
  internalAction,
  internalMutation,
  mutation,
  query,
  type ActionCtx,
  type DatabaseReader,
  type DatabaseWriter,
} from "./_generated/server";
import { deliver, emailTransport } from "./email";
import { count } from "./metrics";
import { random, relyingParty } from "./policy";
import { healthComponent, healthState } from "./schema";

// The service checks itself on a schedule and publishes only the latest result
// (deployment.md, Service health). A request for it starts no check.
const minute = 60_000;
const runEvery = 2;
const intervals = {
  "sign-in": runEvery * minute,
  sync: runEvery * minute,
  storage: 6 * minute,
  email: 60 * minute,
} as const;
const emailRetry = 6 * minute;
type Component = Infer<typeof healthComponent>;

const latest = (db: DatabaseReader, component: Component) =>
  db
    .query("health")
    .withIndex("by_component", (q) => q.eq("component", component))
    .unique();

const result = v.object({ component: healthComponent, state: healthState, until: v.number() });

// What the status page reads, in one call. It reads no clock, or an answer kept between checks would never grow old:
// the reader counts a result past `until` as a failure, because then the checks stopped running.
export const status = query({
  args: {},
  returns: v.array(result),
  handler: async ({ db }) =>
    (await db.query("health").collect()).map(({ component, state, measuredAt }) => ({
      component,
      state,
      until: measuredAt + 3 * intervals[component],
    })),
});

// The same for anyone, at `/health`.
export function published(rows: Array<Infer<typeof result>>, now: number) {
  const state = (component: Component) => {
    const row = rows.find((row) => row.component === component);
    return row && now <= row.until ? row.state : "down";
  };
  return Object.fromEntries((Object.keys(intervals) as Component[]).map((name) => [name, state(name)]));
}

const outcome = v.object({ component: healthComponent, up: v.boolean() });

// The random content of a run's record also tells the runs apart.
const runOf = (ciphertext: string) => ciphertext.slice(0, 22);
const finished = async (db: DatabaseReader, ciphertext: string) =>
  (await latest(db, "sync"))?.run === runOf(ciphertext);

async function store(db: DatabaseWriter, ciphertext: string, outcomes: Array<Infer<typeof outcome>>) {
  for (const { component, up } of outcomes) {
    const row = await latest(db, component);
    // One message lost to a slow answer is no fault of the service. Two are.
    const state = !up ? ("down" as const) : (row?.failures ?? 0) > 1 ? ("degraded" as const) : ("up" as const);
    const next = { component, state, measuredAt: Date.now(), run: runOf(ciphertext) };
    if (row) await db.replace(row._id, next);
    else await db.insert("health", next);
  }
  // The service's own availability signal: the minutes the scheduler covered.
  await count(db, "service.heartbeat_minutes", runEvery);
}

const failed = (component: Component, step: string) => console.error(`The ${component} health check could not ${step}`);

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
    if (!up) failed(component, step);
  }
  return { component, up };
}

// No account has this ID: real ones are 43 characters long.
const probe = "health";
const probes = (db: DatabaseReader) => db.query("operations").withIndex("by_cursor", (q) => q.eq("accountId", probe));
async function removeProbes(db: DatabaseWriter) {
  for (const row of await probes(db).collect()) await db.delete(row._id);
}

// The first of a run's two transactions: writes a record, and signs in without an account. The rehearsal
// always throws, which rolls back all it did and hands over only the token. Also says which checks are due.
export const begin = internalMutation({
  args: { ciphertext: v.string(), rpId: v.optional(v.string()) },
  // Null when an earlier attempt of this run did store its results, and only its reply was lost.
  returns: v.union(v.null(), v.object({ token: v.union(v.string(), v.null()), due: v.array(healthComponent) })),
  handler: async (ctx, { ciphertext, rpId }) => {
    const { db } = ctx;
    if (await finished(db, ciphertext)) return null;
    try {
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
    } catch {
      failed("sync", "write a record");
    }
    let token: string | null = null;
    try {
      if (rpId) await ctx.runMutation(internal.auth.rehearse, { rpId });
    } catch (error) {
      if (error instanceof ConvexError && typeof error.data === "string") token = error.data;
    }
    if (!token) failed("sign-in", "open a session");
    return { token, due: await dueChecks(db) };
  },
});

const evidence = { ciphertext: v.string(), outcomes: v.array(outcome) };

// Reads the record back and removes it. Without the record's content this does nothing.
async function collect(db: DatabaseWriter, ciphertext: string) {
  try {
    if ((await probes(db).unique())?.entry.payload.ciphertext !== ciphertext) return false;
    await removeProbes(db);
    return true;
  } catch {
    return false;
  }
}

// The second transaction, called as a signed-in client would, so that the deployment first verifies the token against
// auth.config.ts. Anyone can call it, but only the run knows the random content of the record it just wrote.
export const confirm = mutation({
  args: evidence,
  returns: v.boolean(),
  handler: async ({ auth, db }, { ciphertext, outcomes }) => {
    if (!(await auth.getUserIdentity()) || !(await collect(db, ciphertext))) return false;
    await store(db, ciphertext, [...outcomes, { component: "sign-in", up: true }, { component: "sync", up: true }]);
    return true;
  },
});

// Closes a run that could not be confirmed, and tells which of the two failed.
export const conclude = internalMutation({
  args: { ...evidence, signIn: v.boolean() },
  returns: v.null(),
  handler: async ({ db }, { ciphertext, outcomes, signIn }) => {
    if (await finished(db, ciphertext)) return null;
    const sync = await collect(db, ciphertext);
    if (!sync) failed("sync", "read the record back and remove it");
    await store(db, ciphertext, [...outcomes, { component: "sign-in", up: signIn }, { component: "sync", up: sync }]);
    return null;
  },
});

const kibibyte = () => crypto.getRandomValues(new Uint8Array(1024));

const storage = (ctx: ActionCtx) =>
  check("storage", async (at) => {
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
  });

// Resend accepts mail to this address as delivered, without harm to the
// sender's reputation. It counts toward the account's sending quota.
const recipient = "delivered@resend.dev";

const email = () =>
  check("email", async (at) => {
    at("find its settings");
    const { mail } = emailTransport()!;
    at("send a message");
    // A new key each time: Resend refuses a used key with a new message, and no two messages are the same (message.ts).
    if ((await deliver(mail, recipient, "000000", random())) !== "sent") throw Error();
  });

// Storage and email are not checked at every run. Storage is while it is down, but email waits a little even then, and
// codes that keep failing bring only one check forward: the messages would use up the quota the codes need.
async function dueChecks(db: DatabaseReader) {
  const due: Component[] = [];
  for (const component of ["storage", "email"] as const) {
    const row = await latest(db, component);
    const down = row?.state === "down";
    const soon = component === "storage" ? down : row?.state === "up" && (row.failures ?? 0) > 1;
    const interval = component === "email" && down ? emailRetry : intervals[component];
    // The minute allows for a run that starts slightly early.
    if (!row || soon || Date.now() - row.measuredAt >= interval - minute) due.push(component);
  }
  return due;
}

// Whether the deployment took the token, and whether that call stored the results.
async function confirmed(token: string, args: ObjectType<typeof evidence>) {
  try {
    const response = await fetch(process.env.CONVEX_CLOUD_URL + "/api/mutation", {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "health:confirm", args, format: "json" }),
    });
    const { status, value } = (await response.json()) as { status?: unknown; value?: unknown };
    if (response.ok && status === "success") return { signIn: true, stored: value === true };
  } catch {
    // Told below.
  }
  failed("sign-in", "have its token accepted");
  return { signIn: false, stored: false };
}

// Three function calls while all is well, because Convex bills each: this, `begin` and `confirm`.
export const run = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    const ciphertext = isoBase64URL.fromBuffer(kibibyte());
    let outcomes: Array<Infer<typeof outcome>> | undefined;
    let signIn = false;
    // Sign-in and sync get a second attempt before they count as failed.
    for (let attempt = 0; attempt < 2; attempt++) {
      const begun = await ctx
        .runMutation(internal.health.begin, { ciphertext, rpId: relyingParty()?.id })
        .catch(() => undefined);
      if (begun === null) return null;
      if (!begun) continue;
      outcomes ??= await Promise.all(begun.due.map((name) => (name === "email" ? email() : storage(ctx))));
      if (!begun.token) continue;
      const reply = await confirmed(begun.token, { ciphertext, outcomes });
      if (reply.stored) return null;
      signIn ||= reply.signIn;
    }
    return ctx.runMutation(internal.health.conclude, { ciphertext, outcomes: outcomes ?? [], signIn });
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
