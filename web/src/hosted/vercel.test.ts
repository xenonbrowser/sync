import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { vercelResponse } from "../../design-check/vercel";

const built = new Set(["/index.html", "/LICENSE", "/assets/index-abc123.js"]);
const respond = (path: string) => vercelResponse(path, (file) => built.has(file));

function policy(csp: string) {
  return Object.fromEntries(
    csp.split(";").map((directive) => {
      const [name, ...sources] = directive.trim().split(/\s+/);
      return [name, sources.join(" ")];
    }),
  );
}

function nginxHeaders() {
  const conf = readFileSync(new URL("../../security-headers.conf", import.meta.url), "utf8");
  return Object.fromEntries(
    [...conf.matchAll(/^add_header ([A-Za-z-]+) "([^"]+)" always;$/gm)].map(([, key, value]) => [
      key.toLowerCase(),
      value,
    ]),
  );
}

describe("Vercel configuration of the account portal", () => {
  it("answers every page route with the app and a missing asset with 404", () => {
    expect(respond("/").file).toBe("/index.html");
    expect(respond("/privacy").file).toBe("/index.html");
    expect(respond("/LICENSE").file).toBe("/LICENSE");
    expect(respond("/assets/index-abc123.js").file).toBe("/assets/index-abc123.js");
    expect(respond("/assets/missing.js").file).toBeNull();
  });

  it("answers Apple's association file as JSON, and with 404 rather than the page when the build has none", () => {
    const path = "/.well-known/apple-app-site-association";
    expect(respond(path).file).toBeNull();
    const served = vercelResponse(path, (file) => file === path);
    expect(served.file).toBe(path);
    expect(served.headers["content-type"]).toBe("application/json");
    expect(respond("/").headers["content-type"]).toBeUndefined();
  });

  it("never caches the page and caches fingerprinted assets for a year", () => {
    expect(respond("/devices").headers["cache-control"]).toBe("no-store");
    expect(respond("/LICENSE").headers["cache-control"]).toBe("no-store");
    expect(respond("/assets/index-abc123.js").headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  it("sends the self-hosted security headers, opening connect-src only to encrypted connections for the build to narrow", () => {
    const nginx = nginxHeaders();
    for (const path of ["/", "/assets/index-abc123.js"]) {
      const headers = respond(path).headers;
      const { "connect-src": connect, ...rest } = policy(headers["content-security-policy"]);
      const { "connect-src": nginxConnect, ...nginxRest } = policy(nginx["content-security-policy"]);
      expect(rest).toEqual(nginxRest);
      expect([nginxConnect, connect]).toEqual(["'self'", "'self' https: wss:"]);
      for (const key of ["x-content-type-options", "x-frame-options", "permissions-policy"])
        expect(headers[key]).toBe(nginx[key]);
      expect(headers["referrer-policy"]).toBe("no-referrer");
      expect(headers["strict-transport-security"]).toBe("max-age=31536000");
    }
  });
});
