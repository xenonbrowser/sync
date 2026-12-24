// Site icons for the portal's Vault, out of the browser's own store: nothing
// is downloaded, and no site or service learns which pages are bookmarked.
import { platform } from "@platform";

const read = async (url: string): Promise<string> => {
  const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
  return `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`;
};

/** Null for a page whose icon the browser doesn't have. */
export async function siteIcons(pages: readonly string[]): Promise<Array<string | null>> {
  const { siteIconUrl } = platform;
  if (!siteIconUrl) return pages.map(() => null);
  // The browser answers with a stand-in instead of an error. No page is at this address, so this is it.
  const standIn = await read(siteIconUrl("https://icon.invalid/"));
  return Promise.all(
    pages.map(async (page) => {
      const icon = await read(siteIconUrl(page)).catch(() => null);
      return icon === standIn ? null : icon;
    }),
  );
}
