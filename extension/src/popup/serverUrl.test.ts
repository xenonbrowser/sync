import { describe, expect, it } from "vitest";
import vectors from "../../../web/src/vault/fixtures/protocol-v1.json";
import { SYNC_API_PATH } from "../api/client";
import { wsUrlFor } from "../api/websocket";
import { InsecureServerUrlError, serverUrlFrom } from "./serverUrl";

function endpoints(typed: string) {
  try {
    const serverUrl = serverUrlFrom(typed);
    return { version: `${serverUrl}${SYNC_API_PATH}/version`, live: wsUrlFor(serverUrl) };
  } catch (err) {
    return { expect: err instanceof InsecureServerUrlError ? "insecure" : "invalid" };
  }
}

// The portable cases of docs/testing.md, which every client that takes a server address shares.
describe("[SEC-17] the address of a server of your own", () => {
  it.each(vectors.endpoints)("$name", (example) => {
    const { name, typed } = example;
    expect({ name, typed, ...endpoints(typed) }).toEqual(example);
  });
});
