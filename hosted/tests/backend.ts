import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, verify } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { registerCore } from "@convex-dev/auth/test";
import { registerPasskey } from "@convex-dev/auth/components/passkey/test";
import { registerAppleOauth } from "@convex-dev/auth/components/apple/test";
import { registerGoogleOauth } from "@convex-dev/auth/components/google/test";
import { registerGithubOauth } from "@convex-dev/auth/components/github/test";
import vectors from "../../web/src/vault/fixtures/protocol-v1.json";
import type { FunctionArgs } from "convex/server";
import { convexTest } from "convex-test";
import { beforeEach, afterEach, expect, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { globalBytes, globalReceipts } from "../convex/access";
import schema from "../convex/schema";
import fixture from "./relying-party.json";

export function backend() {
  // Enforce Convex's per-transaction limits (16 MiB read and written, and the
  // rest), so a function that would fail in production fails here too.
  const t = convexTest({
    schema,
    modules: import.meta.glob("../convex/**/*.ts", { exhaustive: true }),
    transactionLimits: true,
  });
  registerCore(t, "auth");
  registerPasskey(t, "authPasskey");
  registerAppleOauth(t, "authApple");
  registerGoogleOauth(t, "authGoogle");
  registerGithubOauth(t, "authGithub");
  return t;
}
export type Backend = ReturnType<typeof backend>;

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("XENON_") || name.startsWith("AUTH_")) vi.stubEnv(name, undefined);
  }
  vi.stubEnv("CONVEX_CLOUD_URL", "https://xenon-test.convex.cloud");
  vi.stubEnv("CONVEX_SITE_URL", "https://xenon-test.convex.site");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

export function trace(name: string): {
  limit: number;
  steps: Array<{
    action: string;
    expect: unknown;
    as?: string;
    op?: string;
    abort?: boolean;
    loseReply?: boolean;
    generation?: number;
  }>;
} {
  const row = vectors.traces.find((t) => t.name === name);
  if (vectors.schema !== 1 || !row) throw Error("Missing protocol trace");
  return row;
}

export function stored(t: Backend) {
  return t.run(async ({ db }) =>
    Promise.all([
      db.system.query("_scheduled_functions").take(10),
      ...Object.keys(schema.tables).map((table) => db.query(table as keyof typeof schema.tables).take(10)),
    ]),
  );
}

export const origin = fixture.webOrigin;
export const rp = new URL(origin).hostname;
export const hash = (data: string | Buffer) => createHash("sha256").update(data).digest();
export const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

// Mirrors Convex Cloud's auth.config.ts verification: cryptographically verifies
// the Bearer ES256 JWT against the test deployment's JWKS before attaching the
// verified session subject to ctx.auth.getUserIdentity(). Forged, expired, or
// wrong-audience tokens receive no identity and are rejected by the HTTP action.
async function verifyAccessToken(t: Backend, token: string): Promise<string | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as { alg?: string; kid?: string };
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
    sub?: unknown;
    aud?: unknown;
    exp?: unknown;
  };
  if (header.alg !== "ES256" || typeof payload.sub !== "string" || payload.aud !== "convex-auth") return null;
  if (typeof payload.exp === "number" && payload.exp * 1000 <= Date.now()) return null;
  const { keys } = await t.jwks();
  const jwk = keys.find((k) => !header.kid || k.kid === header.kid);
  if (!jwk) return null;
  const key = createPublicKey({ key: jwk as JsonWebKey, format: "jwk" });
  const okSig = verify(
    "sha256",
    Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"),
    { key, dsaEncoding: "ieee-p1363" },
    Buffer.from(parts[2], "base64url"),
  );
  return okSig ? payload.sub : null;
}

/** The backend as called with `token`. An invalid or expired one leaves the caller unauthenticated. */
export async function as(t: Backend, token: string): Promise<Backend> {
  const subject = await verifyAccessToken(t, token).catch(() => null);
  return subject ? (t.withIdentity({ subject }) as Backend) : t;
}

export async function post(
  t: Backend,
  path: string,
  body: unknown,
  token?: string,
  headers: Record<string, string> = {},
) {
  return native(t, path, body, token, { Origin: origin, ...headers });
}

/** A request as an app sends it: without an `Origin` header, unlike a browser. */
export async function native(
  t: Backend,
  path: string,
  body: unknown,
  token?: string,
  headers: Record<string, string> = {},
) {
  const target = token ? await as(t, token) : t;
  return target.fetch("/api/xenon/v1/accounts/" + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token && { Authorization: "Bearer " + token }),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

export async function ok(request: Promise<Response>) {
  const response = await request;
  expect(response.status).toBe(200);
  return response.json();
}

// Synthetic ES256 authenticator. No browser, account, hardware or stored private key.
export function passkey(invalidPoint = false) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array<ArrayBuffer>>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, invalidPoint ? Buffer.alloc(32) : Buffer.from(x!, "base64url")],
      [-3, invalidPoint ? Buffer.alloc(32) : Buffer.from(y!, "base64url")],
    ]),
  );
  const id = randomBytes(32);
  const credential = { id: encode(id), rawId: encode(id), type: "public-key", clientExtensionResults: {} };
  function respond(challenge: string, userHandle?: string, site = origin, flags = 5, domain = rp) {
    const type = userHandle ? "webauthn.get" : "webauthn.create";
    const client = Buffer.from(JSON.stringify({ type, challenge, origin: site }));
    const clientDataJSON = encode(client);
    const data = Buffer.concat([hash(domain), Buffer.from([flags | (userHandle ? 0 : 64), 0, 0, 0, 0])]);
    if (userHandle) {
      const signature = encode(sign("sha256", Buffer.concat([data, hash(client)]), privateKey));
      return { ...credential, response: { clientDataJSON, userHandle, authenticatorData: encode(data), signature } };
    }
    const authData = Buffer.concat([data, Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]);
    const attestationObject = encode(
      isoCBOR.encode(
        new Map<string, string | Uint8Array<ArrayBuffer> | Map<string, string>>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", authData],
        ]),
      ),
    );
    return { ...credential, response: { clientDataJSON, attestationObject } };
  }
  return respond;
}

export async function signup(t: Backend, respond = passkey()) {
  const start = await ok(post(t, "begin", { purpose: "register" }));
  const session = await ok(post(t, "finish", respond(start.challenge)));
  return {
    respond,
    userHandle: start.user.id as string,
    expiresAt: session.expiresAt as number,
    accountId: session.accountId as string,
    token: session.token as string,
  };
}

// Spy on every registered mutation of a module, skipping its plain helpers.
export function handlers(module: Record<string, unknown>) {
  return Object.values(module)
    .filter((fn) => typeof fn === "function" && "isMutation" in fn)
    .map((fn) => vi.spyOn(fn as unknown as { _handler(ctx: unknown, args: unknown): unknown }, "_handler"));
}

export const secret = () => randomBytes(32).toString("base64url");
export const hexOf = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
export const v7 = () => randomUUID().replace(/^(.{14})./, "$17");
export type Proof = { accountId: string; deviceId: string; generation: number; token: string };

// An enrolled installed client. Pairing has its own suite; here a device
// only needs a grant at the account's generation.
export async function device(t: Backend, accountId: string, generation = 1): Promise<Proof> {
  const token = secret();
  const deviceId = randomUUID();
  const enrolled = await t.mutation(internal.access.storeGrant, {
    accountId,
    deviceId,
    generation,
    verifier: hexOf(token),
    expiresAt: Date.now() + 400 * 86_400_000,
  });
  expect(enrolled).toBe("accepted");
  return { accountId, deviceId, generation, token };
}

type Kind = "manual" | "scheduled" | "pre_restore" | "pre_import" | "pre_resync" | "mass_delete";

// The installed client's upload: reserve, send each missing chunk, publish.
// Returns the first refusal, or "published".
export async function upload(t: Backend, proof: Proof, bytes: Uint8Array, id = v7(), kind: Kind = "manual") {
  const begun = await t.mutation(api.points.begin, {
    ...proof,
    id,
    kind,
    bookmarkCount: 1,
    encryptionVersion: 1,
    size: bytes.length,
    sha256: hexOf(bytes),
  });
  if (begun === null || typeof begun === "string" || "error" in begun) return begun;
  if (begun.published) return "published";
  for (const index of begun.missing) {
    const part = bytes.subarray(index * begun.chunkBytes, (index + 1) * begun.chunkBytes);
    const stored = await t.action(api.points.chunk, { ...proof, id, index, bytes: Uint8Array.from(part).buffer });
    if (stored !== "stored") return stored;
  }
  return t.action(api.points.publish, { ...proof, id });
}

// A device's append, which a test never expects to be rate limited.
export async function appended(t: Backend, args: FunctionArgs<typeof api.sync.append>) {
  const receipt = await t.mutation(api.sync.append, args);
  if (receipt && "error" in receipt) throw Error(receipt.error);
  return receipt;
}

/** Folds the log as far as it goes in one call. Null when refused. */
export async function compacted(t: Backend, args: FunctionArgs<typeof api.sync.compact>) {
  const reply = await t.mutation(api.sync.compact, args);
  if (reply && "error" in reply) throw Error(reply.error);
  return reply && reply.floor;
}

// Every account's lease (what it stores, reserves, holds in restore points
// and keeps unspent), the bytes of deleted accounts still awaiting removal,
// and what the pool has not leased add up to exactly the global limits.
export async function expectBalanced(t: Backend) {
  const sum = <T>(rows: T[], of: (row: T) => number | undefined) => rows.reduce((n, row) => n + (of(row) ?? 0), 0);
  const { leases, pool } = await t.run(async ({ db }) => {
    const accounts = await db.query("accounts").collect();
    const files = await db.query("files").collect();
    const cleanup = await db.query("cleanup").collect();
    const capacity = (await db.query("capacity").unique())!;
    return {
      leases: [
        sum(accounts, (a) => a.usedBytes + (a.reservedBytes ?? 0) + (a.leaseBytes ?? 0)) +
          sum(files, (f) => f.size) +
          sum(cleanup, (c) => c.bytes),
        sum(accounts, (a) => (a.receiptSlots ?? 0) + (a.leaseReceipts ?? 0)),
      ],
      pool: [globalBytes() - (capacity.leasedBytes ?? 0), globalReceipts() - (capacity.leasedReceipts ?? 0)],
    };
  });
  expect([leases[0] + pool[0], leases[1] + pool[1]]).toEqual([globalBytes(), globalReceipts()]);
}

// Every chunk of a point, each a checked request, or the first refusal.
export async function download(t: Backend, proof: Proof, id: string) {
  const parts: Buffer[] = [];
  for (let index = 0; ; index++) {
    const chunk = await t.action(api.points.read, { ...proof, id, index });
    if (chunk === null || typeof chunk === "string") return chunk;
    parts.push(Buffer.from(chunk.bytes));
    if (index + 1 === chunk.chunks) return Buffer.concat(parts);
  }
}

export const blobCount = (t: Backend) => t.run(async ({ db }) => (await db.system.query("_storage").collect()).length);

type Syscall = (op: string, arg: never) => unknown;
const outages: Array<() => void> = [];
afterEach(() => outages.splice(0).forEach((heal) => heal()));

const faults = {
  // From an action, and from a mutation.
  store: ["jsSyscall", "storage/storeBlob"],
  keep: ["asyncSyscall", "1.0/storageStore"],
  find: ["asyncSyscall", "1.0/storageGet"],
  read: ["jsSyscall", "storage/getBlob"],
  remove: ["asyncSyscall", "1.0/storageDelete"],
  // Only of synchronized changes, so the rest of the database keeps working.
  append: ["asyncSyscall", "1.0/insert"],
  erase: ["asyncSyscall", "1.0/remove"],
} as const;

// Fail File Storage or the database below the service, the way a provider
// outage would. A failed store keeps the first half of its bytes. Call the
// result to heal.
export function failStorage(kind: keyof typeof faults) {
  const convex = (globalThis as unknown as { Convex: Record<string, Syscall> }).Convex;
  const [name, target] = faults[kind];
  const original = Object.getOwnPropertyDescriptor(convex, name)!;
  const heal = () => Object.defineProperty(convex, name, original);
  outages.push(heal);
  Object.defineProperty(convex, name, {
    configurable: true,
    get: () => {
      const call = original.get!.call(convex) as Syscall;
      return (op: string, arg: { blob: Blob }) => {
        if (op !== target || ((kind === "append" || kind === "erase") && !JSON.stringify(arg).includes("operations")))
          return call(op, arg as never);
        return (async () => {
          if (kind === "store") await call(op, { ...arg, blob: arg.blob.slice(0, arg.blob.size >> 1) } as never);
          throw Error("storage unavailable");
        })();
      };
    },
  });
  return heal;
}
