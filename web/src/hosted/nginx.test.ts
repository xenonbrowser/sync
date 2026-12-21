import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

type Block = { args: string[]; directives: string[][]; blocks: Block[] };

// Parses nginx syntax into nested blocks and inlines the image's
// /etc/nginx/snippets/<name> includes from web/<name>.
function parse(text: string): Block {
  const tokens = text.replace(/#.*$/gm, "").match(/"[^"]*"|[{};]|[^\s{};"]+/g) ?? [];
  let i = 0;
  const block = (args: string[]): Block => {
    const out: Block = { args, directives: [], blocks: [] };
    let words: string[] = [];
    while (i < tokens.length) {
      const token = tokens[i++];
      if (token === "}") break;
      if (token === "{") out.blocks.push(block(words));
      else if (token !== ";") {
        words.push(token);
        continue;
      } else if (words[0] === "include") {
        const snippet = parse(read(`web/${words[1].replace("/etc/nginx/snippets/", "")}`));
        out.directives.push(words, ...snippet.directives);
      } else out.directives.push(words);
      words = [];
    }
    return out;
  };
  return block([]);
}

const values = (b: Block, name: string) => b.directives.filter(([n]) => n === name).map(([, ...v]) => v.join(" "));
const bytes = (size: string) =>
  Number.parseInt(size, 10) * (({ k: 1024, m: 1024 ** 2 } as Record<string, number>)[size.at(-1)!] ?? 1);

// Evaluates a Rust byte constant (or struct default) from its source
// expression, resolving the constants it refers to in the same files.
function rust(files: string[], name: string): number {
  const source = files.map((f) => read(`server/src/${f}`)).join("\n");
  for (const [, expr] of source.matchAll(new RegExp(`\\b${name}(?::\\s*usize)?\\s*[:=]\\s*([^;,\\n]+)[;,]`, "g"))) {
    const resolved = expr.replace(/\b[A-Z_]{2,}\b/g, (ident) => String(rust(files, ident)));
    if (/^[\d\s*+()]+$/.test(resolved)) return Function(`return ${resolved}`)();
  }
  throw new Error(`no numeric value for ${name}`);
}

const conf = parse(read("web/nginx.conf"));
const server = conf.blocks.find(({ args }) => args[0] === "server")!;
const locations = server.blocks.filter(({ args }) => args[0] === "location");
const path = (l: Block) => l.args.at(-1)!;
const DEFAULT = 2 * 1024 ** 2;

const location = (route: string) => locations.find((l) => path(l) === route)!;

// The routes whose DefaultBodyLimit::max is above the server's 2MB default.
const uploads = (): Record<string, number> => ({
  "/api/xenon/v1/sync/operations": rust(["sync/routes.rs", "sync/batch.rs"], "MAX_UPLOAD_BODY_BYTES"),
  "/api/xenon/v1/restore-points":
    rust(["config.rs"], "max_bytes") + rust(["restore_points/routes.rs"], "BODY_OVERHEAD_BYTES"),
});

describe("bundled nginx configuration", () => {
  it("accepts 2MB bodies except on the upload routes, which get exactly the server's own limit", () => {
    expect(values(server, "client_max_body_size")).toEqual(["2m"]);
    for (const limit of [
      rust(["rulesets/routes.rs"], "MAX_BODY_BYTES"),
      rust(["devices/routes.rs"], "SEND_TAB_MAX_BODY_BYTES"),
    ])
      expect(limit).toBeLessThanOrEqual(DEFAULT);

    const larger = Object.fromEntries(
      locations
        .filter((l) => values(l, "client_max_body_size").some((size) => bytes(size) > DEFAULT))
        .map((l) => [path(l), bytes(values(l, "client_max_body_size")[0])]),
    );
    expect(larger).toEqual(uploads());
    for (const route of Object.keys(larger)) {
      expect(location(route).args).toEqual(["location", "=", route]);
      expect(values(location(route), "proxy_pass")).toEqual(values(location("/api/"), "proxy_pass"));
    }
  });

  it("leaves API compression to the server and keeps it for static files", () => {
    expect(values(conf, "gzip")).toEqual(["on"]);
    const gzipOff = locations.filter((l) => values(l, "gzip").includes("off")).map(path);
    expect(gzipOff.sort()).toEqual(["/api/", ...Object.keys(uploads())].sort());
    expect(values(server, "gzip")).toEqual([]);
  });

  it("hides the nginx version", () => {
    expect(values(server, "server_tokens")).toEqual(["off"]);
  });

  it("sends the security headers from every location", () => {
    const headers = values(server, "add_header");
    expect(headers.length).toBeGreaterThan(0);
    for (const location of locations) {
      const own = values(location, "add_header");
      // add_header in a location drops the server's, so it must repeat them.
      if (own.length > 0) expect(own).toEqual(expect.arrayContaining(headers));
    }
  });

  it("copies every included snippet into the image", () => {
    const dockerfile = read("web/Dockerfile");
    for (const [, snippet] of read("web/nginx.conf").matchAll(/include \/etc\/nginx\/snippets\/(\S+);/g))
      expect(dockerfile).toContain(`COPY web/${snippet} /etc/nginx/snippets/${snippet}`);
  });
});
