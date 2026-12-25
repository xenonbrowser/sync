// Executable specification for docs/protocol.md §18. Only the crypto cases
// run a client implementation. The traces are portable inputs for adapters.
import { beforeAll, expect, it } from "vitest";
import {
  buildOperationAad,
  decryptWithSdek,
  deriveApprovalPublicKey,
  deriveAuthKey,
  deriveKek,
  deriveMasterKey,
  deriveRecoveryKeys,
  parseRecoveryCode,
  unwrapAccountKey,
  fromB64,
  getSdek,
  toB64,
  UnsupportedEnvelopeVersionError,
  type EncryptionEnvelope,
} from "../crypto";
import extension from "./fixtures/extension-vectors.json";
import vectors from "./fixtures/protocol-v1.json";

beforeAll(() => {
  if (vectors.schema !== 1) throw new Error("Unsupported Sync vector schema");
});

function negotiate(selected: string, offer: Record<string, unknown>) {
  if (offer.apiVersion !== "v1" || offer.protocolVersion !== 1 || offer.minimumSupportedProtocolVersion !== 1) {
    return "unsupported";
  }
  const markers = ["protocol", "capabilitiesVersion", "profile", "transport", "envelopeVersion", "history"];
  if (selected === "custom" && markers.every((key) => !(key in offer))) return "websocket";
  if (
    offer.protocol !== "xenon-sync" ||
    offer.capabilitiesVersion !== 1 ||
    offer.envelopeVersion !== 2 ||
    offer.profile !== selected
  ) {
    return "unsupported";
  }
  if (
    selected === "custom" &&
    offer.transport === "websocket" &&
    (!("history" in offer) || typeof offer.history === "boolean")
  ) {
    return "websocket";
  }
  if (selected === "hosted" && offer.transport === "subscription" && offer.history === false) return "subscription";
  return "unsupported";
}

it.each(vectors.negotiation)("$name", ({ selected, offer, patch, expect: expected }) => {
  const base = vectors.offers[offer as keyof typeof vectors.offers];
  if (!base) throw new Error(`Unknown offer: ${offer}`);
  expect(negotiate(selected, { ...base, ...patch })).toBe(expected);
});

it("both custom registration wraps unlock the extension fixture", async () => {
  const { password, recoveryCode, registration } = vectors.customAccount;
  const master = await deriveMasterKey(password, registration.kdfSalt, registration.kdfParams);
  const recovery = await deriveRecoveryKeys(parseRecoveryCode(recoveryCode));
  expect(await deriveAuthKey(master)).toBe(registration.authKey);
  expect(recovery.authKey).toBe(registration.recoveryAuthKey);
  expect(toB64(unwrapAccountKey(await deriveKek(master), registration.wrappedAk))).toBe(extension.akB64);
  expect(toB64(unwrapAccountKey(recovery.kek, registration.recoveryWrappedAk))).toBe(extension.akB64);
  expect(await deriveApprovalPublicKey(fromB64(extension.akB64))).toBe(registration.approvalPublicKey);
});

async function openRecord(vector: (typeof vectors.records)[number]) {
  if (!["visit", "bookmark", "rotated"].includes(vector.source)) throw new Error(`Unknown record: ${vector.source}`);
  const record =
    vector.source === "visit"
      ? { ...extension.visit, objectType: "historyVisit", operationType: "visit" }
      : extension.bookmark;
  if (vector.profile === "hosted" && record.objectType === "historyVisit") return "unsupported_collection";
  const envelope = { ...(vector.source === "rotated" ? vectors.rotated : record).envelope };
  if (vector.v !== undefined) envelope.v = vector.v;
  if (vector.flipFirstBit) {
    const bytes = fromB64(envelope.ciphertext);
    bytes[0] ^= 1;
    envelope.ciphertext = toB64(bytes);
  }
  const root = vector.key === "rotated" ? vectors.rotated : extension;
  const sdek = await getSdek(fromB64(root.akB64), envelope.keyVersion);
  const aad = buildOperationAad(record.objectType, record.objectId, vector.operationType ?? record.operationType);
  if (vector.key === "rotated") {
    expect(toB64(sdek)).toBe(vectors.rotated.sdekB64);
    expect(toB64(aad)).toBe(vectors.rotated.aadB64);
  }
  try {
    return decryptWithSdek(envelope as EncryptionEnvelope, sdek, aad);
  } catch (error) {
    if (error instanceof UnsupportedEnvelopeVersionError) return "upgrade_required";
    if (error instanceof Error && /invalid tag/i.test(error.message)) return "unreadable";
    throw error;
  }
}

interface Step {
  action: string;
  as?: string;
  op?: string;
  abort?: boolean;
  bytes?: number;
  cursor?: number;
  listener?: number;
  loseReply?: boolean;
  generation?: number;
  flipFirstBit?: boolean;
}
type Operation = keyof typeof vectors.operations;

// One writer account, one bookmark, one file, and one subscriber per trace.
// The quota includes pending uploads, so an append can race a reservation.
function reference(limit: number, initiallyConnected = true) {
  const log: Operation[] = [];
  let head = 0;
  const sequences = new Map<string, number>();
  let used = 0;
  let reserved = 0;
  let staged: Uint8Array<ArrayBuffer> | undefined;
  let published: Uint8Array | undefined;
  let online = initiallyConnected;
  let listener = online ? 1 : 0;
  let otherAccount = false;
  let pulls = 0;
  let pairing: "pending" | "approved" | "expired" = "expired";
  let revoked = false;
  let generation = 1;
  const signals: number[] = [];
  // What waits for the subscriber, and how much of it this subscription has not received.
  const inbox: string[] = [];
  let fresh = 0;
  let floor = 0;
  let ack = 0;
  let fetched = 0;
  let winner: Operation | undefined;

  function append(id: Operation, abort: boolean) {
    const op = vectors.operations[id];
    if (log.includes(id) || op.sequence <= (sequences.get(op.device) ?? 0)) return "duplicate";
    if (used + reserved + op.bytes > limit) return "quota";
    if (abort) return "aborted";
    used += op.bytes;
    sequences.set(op.device, op.sequence);
    log.push(id);
    head++;
    // Moves never compete with deletes. Other edits to this fixture's
    // single field use the §8.1 order (device IDs a < b).
    const prior = winner && vectors.operations[winner];
    if (
      !prior ||
      (op.kind !== "move" && (op.lamport > prior.lamport || (op.lamport === prior.lamport && op.device > prior.device)))
    ) {
      winner = id;
    }
    if (online && !revoked && !otherAccount && op.device !== "b") signals.push(head);
    return "accepted";
  }

  function pull() {
    pulls++;
    // The second account is empty. Its cursor stays at zero.
    if (otherAccount) return [];
    if (ack < floor) return "cursor_too_old";
    fetched = head;
    return log.slice(ack - floor);
  }

  function disconnect() {
    online = false;
    fresh = inbox.length;
    signals.length = 0;
    fetched = ack;
    return "offline";
  }

  return async (step: Step) => {
    const id = step.op as Operation;
    if (step.generation !== undefined && step.generation !== generation) return "denied";
    if (step.action === "pair" || step.action === "collect") {
      // Only the requester has the one-time proof, even within the account.
      if (step.as !== undefined && step.as !== "requester") return "denied";
      if (step.action === "pair") pairing = "pending";
      const result = pairing;
      if (result === "approved") pairing = "expired";
      return result;
    }
    const callback = ["pull", "apply", "hint", "snapshot", "receive", "requests", "restart"].includes(step.action);
    if (callback && (!online || (step.listener !== undefined && step.listener !== listener))) return "ignored";
    const reader = callback || ["switchAccount", "reconnect", "approve"].includes(step.action);
    const actor = step.as ?? (id ? vectors.operations[id].device : reader || step.action === "acknowledge" ? "b" : "a");
    // This trace has exactly one subscriber. A writer cannot reopen its listener.
    if (reader && actor !== "b") return "denied";
    if (actor !== "a" && (actor !== "b" || revoked)) return "denied";
    switch (step.action) {
      case "append":
        return append(id, step.abort === true);
      case "usage":
        return [used, reserved];
      case "signals":
        return signals.splice(0);
      case "pullCount":
        return pulls;
      case "disconnect":
        return disconnect();
      case "expireSubscription":
        disconnect();
        return "expired";
      case "switchAccount":
      case "restart":
      case "reconnect":
        disconnect();
        if (step.action === "switchAccount") otherAccount = !otherAccount;
        listener++;
        online = true;
        return pull();
      case "hint":
      case "pull":
        return pull();
      case "apply":
        if (otherAccount) return 0;
        ack = fetched;
        return ack;
      case "compact":
        // Replace the retained log with the fixture's compacted snapshot.
        if (step.bytes === undefined) throw new Error("Missing snapshot size");
        used += step.bytes - log.reduce((total, op) => total + vectors.operations[op].bytes, 0);
        floor = head;
        log.length = 0;
        return floor;
      case "snapshot":
        if (otherAccount) return [0, null];
        ack = fetched = head;
        return [ack, winner && vectors.operations[winner].kind === "delete" ? "deleted" : winner];
      case "reserve":
        if (step.bytes !== vectors.file.bytes) throw new Error("Unexpected file size");
        if (used + reserved + step.bytes > limit) return "quota";
        reserved = step.bytes;
        return "reserved";
      case "write":
        staged = fromB64(extension.bookmark.envelope.ciphertext).slice(0, step.bytes);
        if (step.flipFirstBit) staged[0] ^= 1;
        return "staged";
      case "publish":
        if (published) return "published";
        if (!staged || !reserved || staged.length !== reserved) return "incomplete";
        if (toB64(new Uint8Array(await crypto.subtle.digest("SHA-256", staged))) !== vectors.file.sha256) {
          return "corrupt";
        }
        published = staged;
        used += reserved;
        staged = undefined;
        reserved = 0;
        return "published";
      case "readFile":
        return published ? toB64(published) : "missing";
      case "expire":
        reserved = 0;
        staged = undefined;
        return "removed";
      case "remove":
        used -= published?.length ?? 0;
        published = undefined;
        return "removed";
      case "rotate":
        // The one-use request and any approval belong to the old generation.
        pairing = "expired";
        return ++generation;
      case "revoke":
        revoked = true;
        pairing = "expired";
        disconnect();
        return "revoked";
      case "send":
        if (revoked || actor === "b") return "denied";
        inbox.push("tab");
        fresh++;
        return online && !otherAccount ? "delivered" : "waiting";
      case "receive": {
        if (otherAccount) return [];
        const received = inbox.slice(inbox.length - fresh);
        fresh = 0;
        return received;
      }
      case "acknowledge":
        // Another device's acknowledgement is about its own inbox.
        if (actor === "b") fresh = inbox.length = 0;
        return "acknowledged";
      case "requests":
        return !otherAccount && pairing === "pending" ? ["pair"] : [];
      case "approve":
        if (!online || otherAccount) return "denied";
        if (pairing !== "pending") return "expired";
        pairing = "approved";
        return step.loseReply ? disconnect() : pairing;
      case "expirePair":
        pairing = "expired";
        return pairing;
      default:
        throw new Error(`Unknown protocol step: ${step.action}`);
    }
  };
}

it.each(vectors.records)("$name", async (vector) => {
  const plaintext = vector.source === "visit" ? extension.visit.plaintext : extension.bookmark.plaintext;
  expect(await openRecord(vector)).toEqual(vector.expect === "plaintext" ? plaintext : vector.expect);
});

it.each(vectors.traces)("$name", async ({ limit, steps, initiallyConnected }) => {
  const run = reference(limit, initiallyConnected);
  for (const { expect: expected, ...input } of steps) {
    expect(await run(input), JSON.stringify(input)).toEqual(
      expected === "file" ? extension.bookmark.envelope.ciphertext : expected,
    );
  }
});
