import type { SendTabResult } from "./send";

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** The text a user sees after a send, in the popup and in notifications. */
export function resultMessage(t: Translate, result: SendTabResult, name: string): string {
  if (result.ok) return t(result.delivered ? "sendtab_sent" : "sendtab_waiting", { device: name });
  switch (result.reason) {
    case "inbox_full":
      return t("sendtab_inboxFull", { device: name });
    case "not_connected":
      return t("sendtab_notConnected");
    case "unsupported":
      return t("sendtab_unsupported");
    case "bad_url":
      return t("sendtab_badUrl");
    case "too_large":
      return t("sendtab_tooLarge");
    case "device_gone":
      return t("sendtab_deviceGone");
    case "rate_limited":
      return t("sendtab_rateLimited");
    case "rotation_required":
      return t("statusErr_rotation_required");
    default:
      return t("sendtab_failed", { message: result.message ?? "" });
  }
}
