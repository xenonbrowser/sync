import { expect, it } from "vitest";
import vectors from "../../../web/src/vault/fixtures/protocol-v1.json";
import { negotiate, type Profile } from "./negotiate";

// The portable cases of docs/protocol.md §18.1, shared with the dashboard and both services.
it.each(vectors.negotiation)("$name", ({ selected, offer, patch, expect: expected }) => {
  const base = vectors.offers[offer as keyof typeof vectors.offers];
  expect(base).toBeDefined();
  expect(negotiate(selected as Profile, { ...base, ...patch })).toBe(expected);
});

it.each([null, "ok", []])("refuses %j, which is no description of a service", (offer) => {
  expect(negotiate("custom", offer)).toBe("unsupported");
});
