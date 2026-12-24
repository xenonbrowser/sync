import { afterEach, expect, it, vi } from "vitest";
import { checkLink } from "./links";

afterEach(() => void vi.unstubAllGlobals());

it.each([
  "http://192.168.1.1/reboot",
  "http://10.0.0.5/",
  "http://172.20.0.1/",
  "http://100.100.4.2/",
  "http://127.0.0.1:3000/",
  "http://[fd00::1]/",
  "http://router/",
  "http://printer.local/",
  "https://user:password@site.example/",
  "javascript:alert(1)",
])("never asks %s", async (url) => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);

  expect(await checkLink(url)).toBe("skipped");
  expect(fetch).not.toHaveBeenCalled();
});

/** A site that answers each method with a status, or not at all. */
const site = (answers: Record<string, number | undefined>) =>
  vi.fn(async (_url: string, { method }: RequestInit) => {
    const status = answers[method!];
    if (status === undefined) throw new TypeError("Failed to fetch");
    return { status } as Response;
  });

it.each([
  ["ok", { HEAD: 200 }],
  ["gone", { HEAD: 404, GET: 404 }],
  ["gone", { HEAD: 410, GET: 410 }],
  // A site that only knows GET, one that wants a sign-in, one that is down for now.
  ["ok", { HEAD: 404, GET: 200 }],
  ["ok", { HEAD: 403, GET: 403 }],
  ["ok", { HEAD: 503, GET: 503 }],
  ["ok", { HEAD: undefined, GET: 200 }],
  ["unreachable", { HEAD: undefined, GET: undefined }],
] as const)("calls a link %s when the site answers %o", async (state, answers) => {
  const fetch = site(answers);
  vi.stubGlobal("fetch", fetch);

  expect(await checkLink("https://site.example/page")).toBe(state);
  for (const [, init] of fetch.mock.calls) {
    expect(init).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer" });
  }
});
