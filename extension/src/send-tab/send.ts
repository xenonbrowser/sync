import { ApiError, sendTabToServer, serverSupportsSendTab } from "../api/client";
import { buildTabSendAad, encryptPayload } from "../crypto";
import { isHosted, isShareableUrl } from "../hosted/service";
import { getDevice } from "../storage/db";
import { isSyncableUrl } from "../util/url-scheme";
import { MAX_ENVELOPE_BYTES, MAX_TITLE_CHARS } from "./limits";

export type SendTabFailure =
  | "not_connected"
  | "unsupported"
  | "bad_url"
  | "too_large"
  | "inbox_full"
  | "device_gone"
  | "rate_limited"
  | "rotation_required"
  | "failed";

/** `delivered: false` means the link waits for its device to connect. */
export type SendTabResult = { ok: true; delivered: boolean } | { ok: false; reason: SendTabFailure; message?: string };

/** The plaintext inside a send-tab envelope. */
export interface TabSendPayload {
  url: string;
  title?: string;
  sentAt: number;
}

/** `text` without a user name and password, which stay on this device. */
function withoutCredentials(text: string): string {
  if (!URL.canParse(text)) return text;
  const url = new URL(text);
  url.username = url.password = "";
  return url.href;
}

/** Encrypts `address` for `targetDeviceId` and sends it. The server keeps it
 * until that device opened it. */
export async function sendTabToDevice(targetDeviceId: string, address: string, title?: string): Promise<SendTabResult> {
  const device = await getDevice();
  if (!device) return { ok: false, reason: "not_connected" };
  const url = withoutCredentials(address);
  if (!(isHosted(device) ? isShareableUrl(url) : isSyncableUrl(url))) return { ok: false, reason: "bad_url" };
  if (!(await serverSupportsSendTab())) return { ok: false, reason: "unsupported" };

  const payload: TabSendPayload = { url, sentAt: Date.now() };
  if (title) payload.title = title.slice(0, MAX_TITLE_CHARS);

  const id = crypto.randomUUID();
  const envelope = await encryptPayload(
    payload,
    device.accountKey,
    device.accountKeyVersion,
    buildTabSendAad(id, device.deviceId, targetDeviceId),
  );
  if (new TextEncoder().encode(JSON.stringify(envelope)).length > MAX_ENVELOPE_BYTES) {
    return { ok: false, reason: "too_large" };
  }

  try {
    const { delivered } = await sendTabToServer(targetDeviceId, { id, envelope });
    return { ok: true, delivered };
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 404) return { ok: false, reason: "device_gone" };
      if (err.code === "rotation_required" || err.code === "inbox_full") return { ok: false, reason: err.code };
      if (err.status === 429) return { ok: false, reason: "rate_limited" };
    }
    return { ok: false, reason: "failed", message: err instanceof Error ? err.message : String(err) };
  }
}
