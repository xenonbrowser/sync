import { describe, expect, it } from "vitest";
import { appleAssociation, serviceOrigin } from "./origin";

describe("serviceOrigin", () => {
  it.each([
    ["https://accounts.example.test", "https://accounts.example.test"],
    ["https://accounts.example.test/", "https://accounts.example.test"],
    [" https://accounts.example.test:8443 ", "https://accounts.example.test:8443"],
    ["http://localhost:3211", "http://localhost:3211"],
    ["http://127.0.0.1:3211", "http://127.0.0.1:3211"],
  ])("accepts the bare origin %j", (raw, origin) => {
    expect(serviceOrigin(raw)).toBe(origin);
  });

  it.each([
    undefined,
    "",
    "accounts.example.test",
    "http://accounts.example.test",
    "https://accounts.example.test/api",
    "https://accounts.example.test/?x=1",
    "https://accounts.example.test/#x",
    "https://user:pass@accounts.example.test",
    "javascript:alert(1)",
  ])("refuses %j", (raw) => {
    expect(serviceOrigin(raw)).toBeNull();
  });
});

describe("appleAssociation", () => {
  it("names only the configured app, for passkeys and the sign-in callback", () => {
    expect(JSON.parse(appleAssociation(" ABC123TEST.test.example.browser ")!)).toEqual({
      webcredentials: { apps: ["ABC123TEST.test.example.browser"] },
    });
  });

  it.each([undefined, "", " "])("is absent without an app (%j)", (raw) => {
    expect(appleAssociation(raw)).toBeNull();
  });

  it.each([
    "test.example.browser",
    "ABC123TEST",
    "ABC123TEST.*",
    "ABC123TEST.test.example.browser,ABC123TEST.other",
    "abc123test.test.example.browser",
  ])("refuses %j", (raw) => {
    expect(() => appleAssociation(raw)).toThrow("XENON_APPLE_APP_ID");
  });
});
