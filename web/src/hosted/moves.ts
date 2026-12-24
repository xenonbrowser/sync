// What really moved between two answers of the service, for the animation on Overview.
import type { Inventory } from "./api";

export interface Known {
  /** When each device had last sent a change. */
  sentAt: Map<string, number>;
  /** Devices that have yet to confirm a change of another one. */
  waiting: Set<string>;
}

/**
 * The devices that sent a change since the last answer, and those that
 * confirmed having every change of the others. The first answer only sets
 * where things stand: what happened before the page was open does not move.
 */
export function movesSince(known: Known | null, { enrolled, activity }: Pick<Inventory, "enrolled" | "activity">) {
  const devices = enrolled.map((id, i) => ({ id, sync: activity[i].sync, sentAt: activity[i].sentAt ?? 0 }));
  const sent = known
    ? devices.filter(({ id, sentAt }) => sentAt > (known.sentAt.get(id) ?? 0)).map(({ id }) => id)
    : [];
  const newest = Math.max(0, ...devices.map(({ sentAt }) => sentAt));
  const owed = devices.filter(
    ({ id, sync, sentAt }) =>
      known?.waiting.has(id) ||
      sent.some((sender) => sender !== id) ||
      // A sender is behind too until it confirms its own change, which is no arrival.
      (!known?.sentAt.has(id) && sync === "behind" && sentAt < newest),
  );
  const ids = (sync: string) => owed.filter((device) => device.sync === sync).map(({ id }) => id);
  return {
    sent,
    arrived: ids("current"),
    known: { sentAt: new Map(devices.map(({ id, sentAt }) => [id, sentAt])), waiting: new Set(ids("behind")) },
  };
}
