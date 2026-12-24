import { expect, it } from "vitest";
import type { Inventory } from "./api";
import { type Known, movesSince } from "./moves";

type Device = [sentAt: number | null, sync: "off" | "behind" | "current"];
/** Feeds the service's answers in order and returns what moved with each. */
function follow(...answers: Device[][]) {
  let known: Known | null = null;
  return answers.map((devices) => {
    const { sent, arrived, ...next } = movesSince(known, {
      enrolled: ["a", "b", "c"].slice(0, devices.length),
      activity: devices.map(([sentAt, sync]) => ({
        online: true,
        seenAt: null,
        sentAt,
        sync,
      })) as Inventory["activity"],
    });
    known = next.known;
    return `${sent.join()}>${arrived.join()}`;
  });
}

it("shows a change leaving its sender, and arriving only where it was confirmed", () => {
  expect(
    follow(
      [
        [5, "current"],
        [null, "current"],
        [null, "off"],
      ],
      [
        [9, "behind"],
        [null, "behind"],
        [null, "off"],
      ],
      // The sender confirms its own change: nothing arrived anywhere.
      [
        [9, "current"],
        [null, "behind"],
        [null, "off"],
      ],
      [
        [9, "current"],
        [null, "current"],
        [null, "off"],
      ],
      [
        [9, "current"],
        [null, "current"],
        [null, "off"],
      ],
    ),
  ).toEqual([">", "a>", ">", ">b", ">"]);
});

it("misses no arrival when a change and its confirmation come in one answer", () => {
  expect(
    follow(
      [
        [5, "current"],
        [6, "current"],
      ],
      [
        [9, "current"],
        [6, "current"],
      ],
    ),
  ).toEqual([">", "a>b"]);
});

it("shows nothing for the past on opening, but does show a device catching up from then on", () => {
  expect(
    follow(
      [
        [5, "behind"],
        [3, "behind"],
      ],
      [
        [5, "current"],
        [3, "current"],
      ],
    ),
  ).toEqual([">", ">b"]);
});
