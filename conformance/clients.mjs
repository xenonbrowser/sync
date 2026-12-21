// Two isolated protocol clients against one running self-hosted server, over
// its public HTTP and WebSocket API only (docs/protocol.md, docs/readiness.md).
// Each client keeps its own token, cursor, sequence and copy of the account key,
// and does its own key work (envelope.mjs). Every account is synthetic and new.
// No browser, extension or native app takes part.
//
//   node conformance/clients.mjs <origin> --quota <MAX_ACCOUNT_STORAGE_BYTES>
//
// The server must have registration open and its storage cap set to the quota
// given. Prints the result as JSON and exits 1 when a check fails.
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  acceptApproval,
  approvalPublicKey,
  approveRequest,
  b64,
  hkdf,
  open,
  random,
  requestKeyPair,
  seal,
  unwrapKey,
  wrapKey,
} from "./envelope.mjs";

const PROTOCOL_VERSION = 1;

function fail(message) {
  throw new Error(message);
}
const equal = (a, b) => isDeepStrictEqual(a, b) || fail(`expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const same = (a, b, what) => Buffer.from(a).equals(Buffer.from(b)) || fail(`${what} differs`);

function client(origin) {
  const api = `${origin.replace(/\/$/, "")}/api/xenon/v1`;
  return async function call(method, path, { token, session, body } = {}) {
    const headers = { "content-type": "application/json", "x-protocol-version": String(PROTOCOL_VERSION) };
    if (token) headers.authorization = `Bearer ${token}`;
    if (session) Object.assign(headers, { cookie: session.cookie, "x-csrf-token": session.csrf });
    const response = await fetch(api + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: response.status, body: json, cookies: response.headers.getSetCookie() };
  };
}

/** The body of a 2xx reply, or the given status. */
async function expect(reply, status) {
  const { status: got, body } = await reply;
  if (status ? got !== status : got < 200 || got > 299)
    fail(`answered ${got}${status ? `, expected ${status}` : ""}: ${JSON.stringify(body)}`);
  return body;
}

// A password stands in as 32 random bytes of M = Argon2id(password); the server never sees M.
async function credentials() {
  const master = random(32);
  const code = random(20);
  return {
    authKey: b64(await hkdf(master, "xenonsync-auth-v1")),
    kek: await hkdf(master, "xenonsync-kek-v1"),
    kdfSalt: b64(random(16)),
    recoveryAuthKey: b64(await hkdf(code, "xenonsync-recovery-auth-v1")),
    recoveryKek: await hkdf(code, "xenonsync-recovery-kek-v1"),
  };
}

async function register(call, email) {
  const ak = random(32);
  const keys = await credentials();
  const body = { ...registration(email, ak, keys), approvalPublicKey: await approvalPublicKey(ak) };
  await expect(call("POST", "/auth/register", { body }));
  return { email, ak, keys };
}
const registration = (email, ak, keys, prefix = "") => {
  const field = (name) => (prefix ? prefix + name[0].toUpperCase() + name.slice(1) : name);
  return {
    ...(prefix ? {} : { email }),
    [field("authKey")]: keys.authKey,
    [field("kdfSalt")]: keys.kdfSalt,
    [field("kdfParams")]: { m: 19456, t: 2, p: 1 },
    [field("wrappedAk")]: wrapKey(keys.kek, ak),
    [field("recoveryAuthKey")]: keys.recoveryAuthKey,
    [field("recoveryWrappedAk")]: wrapKey(keys.recoveryKek, ak),
  };
};

async function signIn(call, account) {
  const reply = await call("POST", "/auth/login", { body: { email: account.email, authKey: account.keys.authKey } });
  const body = await expect(reply);
  return { cookie: reply.cookies.map((c) => c.split(";")[0]).join("; "), csrf: body.csrfToken };
}

/** One installed client: its own credentials, cursor, counters and live channel. */
class Device {
  constructor(call, origin, name, reply, ak) {
    Object.assign(this, { call, origin, name, id: reply.deviceId, token: reply.accessToken, ak });
    this.cursor = 0;
    this.sequence = 0;
    this.lamport = 0;
  }

  static async password(call, origin, account, name) {
    const pre = await expect(call("POST", "/auth/prelogin", { body: { email: account.email } }));
    equal(pre.kdfSalt, account.keys.kdfSalt);
    const reply = await expect(
      call("POST", "/devices/register", { body: { email: account.email, authKey: account.keys.authKey, name } }),
    );
    equal(reply.protocolVersion, PROTOCOL_VERSION);
    return new Device(call, origin, name, reply, unwrapKey(account.keys.kek, reply.wrappedAccountKey));
  }

  /** Builds an operation on `objectId`, sealed under the account key. */
  async operation(objectId, operationType, value, lamport = ++this.lamport) {
    const aad = ["bookmark", objectId, operationType];
    return {
      operationId: crypto.randomUUID(),
      deviceSequence: ++this.sequence,
      lamportTimestamp: lamport,
      objectType: "bookmark",
      objectId,
      operationType,
      encryptionVersion: 1,
      payload: await seal(this.ak, aad, value),
    };
  }

  upload(...operations) {
    return expect(this.call("POST", "/sync/operations", { token: this.token, body: { operations } }));
  }

  /** Every change after `from`, opened. Advances the cursor when reading from it. */
  async pull(from = this.cursor) {
    const changes = [];
    let cursor = from;
    for (;;) {
      const page = await expect(this.call("GET", `/sync/changes?cursor=${cursor}&limit=500`, { token: this.token }));
      for (const op of page.operations) {
        const value = await open(this.ak, [op.objectType, op.objectId, op.operationType], op.payload);
        changes.push({ id: op.operationId, cursor: op.serverCursor, lamport: op.lamportTimestamp, value });
        this.lamport = Math.max(this.lamport, op.lamportTimestamp);
      }
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    if (from === this.cursor) this.cursor = cursor;
    return changes;
  }

  /** Opens the live channel: the token goes as the first frame (§12). */
  async listen() {
    const url = `${this.origin.replace(/^http/, "ws").replace(/\/$/, "")}/api/xenon/v1/ws`;
    const socket = new WebSocket(url);
    const frames = [];
    let waiting = null;
    let malformed = null;
    socket.onmessage = (event) => {
      try {
        frames.push(JSON.parse(event.data));
      } catch {
        malformed ??= `a frame that is not JSON: ${String(event.data).slice(0, 80)}`;
      }
      waiting?.();
    };
    socket.onclose = () => waiting?.();
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error(`${this.name}: WebSocket failed`));
    });
    socket.send(this.token);
    this.channel = {
      socket,
      /** The next frame of `type`, or null once the server closes the channel. */
      async next(type, timeoutMs = 10_000) {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          if (malformed) fail(malformed);
          const index = frames.findIndex((frame) => frame.type === type);
          if (index >= 0) return frames.splice(index, 1)[0];
          if (socket.readyState === WebSocket.CLOSED) return null;
          const left = deadline - Date.now();
          if (left <= 0) fail(`no ${type} frame within ${timeoutMs} ms`);
          await new Promise((resolve) => {
            waiting = resolve;
            setTimeout(resolve, left);
          });
          waiting = null;
        }
      },
      /** Whether the server closes the channel within `timeoutMs`. */
      async closed(timeoutMs = 10_000) {
        try {
          return (await this.next("closed", timeoutMs)) === null;
        } catch (error) {
          if (malformed) throw error;
          return false;
        }
      },
      /** Closes the channel and waits until it has. */
      async close() {
        socket.close();
        if (!(await this.closed())) fail("the live channel did not close");
      },
    };
    if (!(await this.channel.next("connected"))) fail(`${this.name}: the server closed the channel`);
    return this.channel;
  }
}

const ids = (changes) => changes.map((change) => change.id);

/** Runs every check in order against `origin` and stops at the first failure. The
 * readiness manifest (readiness.json, clientChecks) lists the IDs a run must pass. */
export async function scenario(origin, { quota }) {
  const call = client(origin);
  const run = `${Date.now().toString(36)}-${b64(random(4)).toLowerCase()}`;
  const result = { schema: 1, server: null, checks: [] };
  const state = {};
  const steps = {
    async version() {
      const version = await expect(call("GET", "/version"));
      equal([version.protocolVersion, version.registrationEnabled], [PROTOCOL_VERSION, true]);
      result.server = {
        apiVersion: version.apiVersion,
        protocolVersion: version.protocolVersion,
        minimumSupportedProtocolVersion: version.minimumSupportedProtocolVersion,
      };
    },
    async "password-path"() {
      state.account = await register(call, `readiness-${run}@example.test`);
      state.a = await Device.password(call, origin, state.account, "Readiness A");
      same(state.a.ak, state.account.ak, "A's unwrapped account key");
    },
    async "second-device"() {
      state.b = await Device.password(call, origin, state.account, "Readiness B");
      same(state.b.ak, state.account.ak, "B's unwrapped account key");
      if (state.b.id === state.a.id || state.b.token === state.a.token) fail("B shares A's credentials");
    },
    async "encrypted-write"() {
      state.object = crypto.randomUUID();
      state.first = await state.a.operation(state.object, "create", {
        title: "Readiness",
        url: "https://example.test/",
      });
      equal((await state.a.upload(state.first)).accepted, [state.first.operationId]);
      const changes = await state.b.pull();
      equal(ids(changes), [state.first.operationId]);
      equal(changes[0].value, { title: "Readiness", url: "https://example.test/" });
    },
    async replay() {
      // The response to A's upload was lost: the retry is a duplicate, and nothing new reaches B.
      const retry = await state.a.upload(state.first);
      equal([retry.accepted, retry.duplicate], [[], [state.first.operationId]]);
      equal(await state.b.pull(), []);
      equal(ids(await state.b.pull(0)), [state.first.operationId]);
    },
    async reconnect() {
      const channel = await state.b.listen();
      const second = await state.a.operation(state.object, "update", { title: "Second" });
      const { serverCursor } = await state.a.upload(second);
      const hint = await channel.next("changes_available");
      if (!Number.isInteger(hint?.cursor) || hint.cursor < serverCursor)
        fail(`hint ${JSON.stringify(hint)} is behind ${serverCursor}`);
      equal(ids(await state.b.pull()), [second.operationId]);
      await channel.close();
      // B is offline while A writes, then reconnects and resumes from its own cursor.
      const third = await state.a.operation(state.object, "update", { title: "Third" });
      await state.a.upload(third);
      await state.b.listen();
      equal(ids(await state.b.pull()), [third.operationId]);
      await state.b.channel.close();
    },
    async concurrent() {
      await state.a.pull();
      const lamport = Math.max(state.a.lamport, state.b.lamport) + 1;
      const [fromA, fromB] = await Promise.all([
        state.a.operation(state.object, "update", { title: "From A" }, lamport),
        state.b.operation(state.object, "update", { title: "From B" }, lamport),
      ]);
      const [upA, upB] = await Promise.all([state.a.upload(fromA), state.b.upload(fromB)]);
      equal([upA.accepted, upB.accepted], [[fromA.operationId], [fromB.operationId]]);
      const [seenA, seenB] = [await state.a.pull(0), await state.b.pull(0)];
      equal(seenA, seenB);
      if (new Set(seenA.map((c) => c.cursor)).size !== seenA.length) fail("two changes share a cursor");
      if (!ids(seenA).includes(fromA.operationId) || !ids(seenA).includes(fromB.operationId)) fail("a write is lost");
    },
    async pairing() {
      const requester = await requestKeyPair();
      const body = { email: state.account.email, kind: "device", publicKey: requester.publicKey, deviceName: "Paired" };
      const request = await expect(call("POST", "/auth/requests", { body }));
      const pending = await expect(call("GET", "/devices/auth-requests", { token: state.b.token }));
      const listed = pending.find((r) => r.id === request.id) ?? fail("B does not see the request");
      equal(listed.publicKey, requester.publicKey);
      const approval = await approveRequest(state.b.ak, listed.publicKey, request.id);
      await expect(
        call("POST", `/devices/auth-requests/${request.id}/respond`, {
          token: state.b.token,
          body: { approve: true, ...approval },
        }),
      );
      const poll = () => call("POST", `/auth/requests/${request.id}/poll`, { body: { secret: request.secret } });
      const collected = await expect(poll());
      equal(collected.status, "approved");
      const paired = new Device(
        call,
        origin,
        "Paired",
        collected,
        await acceptApproval(requester.privateKey, collected, request.id),
      );
      same(paired.ak, state.account.ak, "the paired device's account key");
      equal((await paired.pull()).length, (await state.a.pull(0)).length);
      equal((await expect(poll())).status, "expired");
      state.paired = paired;
    },
    async "pairing-rejection"() {
      const requester = await requestKeyPair();
      const body = {
        email: state.account.email,
        kind: "device",
        publicKey: requester.publicKey,
        deviceName: "Refused",
      };
      const request = await expect(call("POST", "/auth/requests", { body }));
      const respond = (answer) =>
        call("POST", `/devices/auth-requests/${request.id}/respond`, { token: state.b.token, body: answer });
      await expect(respond({ approve: false }));
      await expect(
        respond({ approve: true, ...(await approveRequest(state.b.ak, requester.publicKey, request.id)) }),
        404,
      );
      const poll = await expect(
        call("POST", `/auth/requests/${request.id}/poll`, { body: { secret: request.secret } }),
      );
      equal(poll, { status: "denied" });
    },
    async "restore-point"() {
      const id = crypto.randomUUID();
      const tree = { children: [{ title: "Readiness", url: "https://example.test/" }] };
      const envelope = await seal(state.a.ak, ["bookmarkRestorePoint", id, "snapshot"], tree);
      await expect(
        call("POST", "/restore-points", {
          token: state.a.token,
          body: { id, kind: "manual", bookmarkCount: 1, encryptionVersion: 1, envelope },
        }),
      );
      const { points } = await expect(call("GET", "/restore-points", { token: state.b.token }));
      if (!points.some((point) => point.id === id)) fail("B does not list the point");
      const point = await expect(call("GET", `/restore-points/${id}`, { token: state.b.token }));
      equal(await open(state.b.ak, ["bookmarkRestorePoint", id, "snapshot"], point.envelope), tree);
    },
    async quota() {
      // A second account fills its storage. The first account keeps writing, and neither sees the other.
      const other = await register(call, `readiness-quota-${run}@example.test`);
      const full = await Device.password(call, origin, other, "Quota");
      const padding = "x".repeat(4096);
      const stored = [];
      let refused = null;
      for (let written = 0; written <= 2 * quota && !refused; written += padding.length) {
        const op = await full.operation(crypto.randomUUID(), "create", { title: padding });
        const response = await full.upload(op);
        stored.push(...response.accepted);
        refused = response.rejected[0] ?? null;
      }
      if (!stored.length) fail("the account was refused before it stored anything");
      equal(refused?.reason, "storage_quota_exceeded");
      const own = await full.pull();
      equal(ids(own), stored);
      if (own.some((change) => change.value.title !== padding)) fail("the full account reads another account's change");
      const later = await state.a.operation(state.object, "update", { title: "After quota" });
      equal((await state.a.upload(later)).accepted, [later.operationId]);
    },
    async revocation() {
      const session = await signIn(call, state.account);
      const channel = await state.b.listen();
      await expect(call("POST", `/devices/${state.b.id}/revoke`, { session }));
      if (!(await channel.closed())) fail("B's live channel stayed open");
      await expect(call("GET", "/sync/changes?cursor=0", { token: state.b.token }), 401);
      await expect(call("GET", "/sync/changes?cursor=0", { token: state.a.token }));
    },
    async "recovery-path"() {
      const { email, keys } = state.account;
      const prepared = await expect(
        call("POST", "/auth/recover/prepare", { body: { email, recoveryAuthKey: keys.recoveryAuthKey } }),
      );
      const ak = unwrapKey(keys.recoveryKek, prepared.recoveryWrappedAk);
      same(ak, state.account.ak, "the key under the recovery code");
      const fresh = await credentials();
      await expect(
        call("POST", "/auth/recover/complete", {
          body: { email, recoveryAuthKey: keys.recoveryAuthKey, ...registration(email, ak, fresh, "new") },
        }),
        204,
      );
      await expect(call("POST", "/auth/login", { body: { email, authKey: keys.authKey } }), 401);
      state.account.keys = fresh;
      state.recovered = await Device.password(call, origin, state.account, "Recovered");
      same(state.recovered.ak, state.account.ak, "the key under the new password");
      // Device credentials survive a password reset.
      await expect(call("GET", "/sync/changes?cursor=0", { token: state.a.token }));
    },
    async erasure() {
      const session = await signIn(call, state.account);
      await expect(call("DELETE", "/auth/account", { session, body: { authKey: state.account.keys.authKey } }), 204);
      for (const device of [state.a, state.paired, state.recovered])
        await expect(call("GET", "/sync/changes?cursor=0", { token: device.token }), 401);
      const { email, keys } = state.account;
      await expect(call("POST", "/auth/login", { body: { email, authKey: keys.authKey } }), 401);
    },
  };
  for (const [id, step] of Object.entries(steps)) {
    try {
      await step();
      result.checks.push({ id, result: "passed" });
    } catch (error) {
      result.checks.push({ id, result: "failed", detail: error.message });
      break;
    }
  }
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { quota: { type: "string" } } });
  const quota = Number(values.quota);
  if (positionals.length !== 1 || !(quota > 0)) {
    console.error("usage: node conformance/clients.mjs <origin> --quota <MAX_ACCOUNT_STORAGE_BYTES>");
    process.exit(2);
  }
  const result = await scenario(positionals[0], { quota });
  console.log(JSON.stringify(result));
  process.exit(result.checks.every((check) => check.result === "passed") ? 0 : 1);
}
