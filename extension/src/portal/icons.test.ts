import { afterEach, expect, it, vi } from "vitest";
import { siteIcons } from "./icons";

afterEach(() => vi.unstubAllGlobals());

it("leaves out the browser's stand-in for a page whose icon it doesn't have", async () => {
  vi.stubGlobal("chrome", { runtime: { getURL: (path: string) => `chrome-extension://xenon${path}` } });
  vi.stubGlobal("fetch", async (url: string) => {
    const page = new URL(url).searchParams.get("pageUrl");
    return new Response(page === "https://a.example/?q=1&r=2" ? "own" : "globe");
  });
  expect(await siteIcons(["https://a.example/?q=1&r=2", "https://b.example/"])).toEqual([
    `data:image/png;base64,${btoa("own")}`,
    null,
  ]);
});
