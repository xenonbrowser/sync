// docs/protocol.md §18.1: which transport a service offers, checked before any
// credential or record is sent to it. The profile is what the user selected,
// never something a reply may change.
import { ApiError } from "./http";

export type Profile = "custom" | "hosted";

const DESCRIPTOR = ["protocol", "capabilitiesVersion", "profile", "transport", "envelopeVersion", "history"] as const;

/** The transport `offer` provides for the selected profile, or "unsupported". */
export function negotiate(selected: Profile, offer: unknown): "websocket" | "subscription" | "unsupported" {
  if (typeof offer !== "object" || offer === null) return "unsupported";
  const o = offer as Record<string, unknown>;
  if (o.apiVersion !== "v1" || o.protocolVersion !== 1 || o.minimumSupportedProtocolVersion !== 1) return "unsupported";
  // A custom server from before profiles leaves all six fields out. One that
  // leaves out only some is not that server.
  if (selected === "custom" && DESCRIPTOR.every((field) => !(field in o))) return "websocket";
  const transport = selected === "custom" ? "websocket" : "subscription";
  const history =
    selected === "custom" ? o.history === undefined || typeof o.history === "boolean" : o.history === false;
  return o.protocol === "xenon-sync" &&
    o.capabilitiesVersion === 1 &&
    o.profile === selected &&
    o.transport === transport &&
    o.envelopeVersion === 2 &&
    history
    ? transport
    : "unsupported";
}

/** Throws unless `offer` fits the selected profile. */
export function assertCompatible(selected: Profile, offer: unknown): void {
  if (negotiate(selected, offer) === "unsupported") {
    throw new ApiError("this service speaks another protocol version", 426, "incompatible_service");
  }
}
