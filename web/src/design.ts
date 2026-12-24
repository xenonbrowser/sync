import { PACKAGE_NAME } from "@xenonbrowser/design";
import symbolUrl from "@xenonbrowser/design/assets/sync-symbol.svg";
import unboundedLicenseUrl from "@xenonbrowser/design/assets/fonts/Unbounded-LICENSE.txt?url";
import designNoticeUrl from "@xenonbrowser/design/NOTICE.md?url";

export const SOURCE_REPOSITORY_URL = "https://github.com/xenonbrowser/sync";
/** How to install the extension. Point it at the store listings once they are public. */
export const INSTALL_GUIDE_URL = `${SOURCE_REPOSITORY_URL}/blob/main/docs/installation.md#3-install-the-extension`;

/** Packaged Xenon Design identity and redistribution assets retained in the build output. */
export const DESIGN_PACKAGE = {
  name: PACKAGE_NAME,
  symbolUrl,
  unboundedLicenseUrl,
  designNoticeUrl,
} as const;

/** Resolves a bundled root asset (such as LICENSE or NOTICE.md) against Vite's configured base path. */
export function appAssetUrl(fileName: string, baseUrl: string = import.meta.env.BASE_URL): string {
  const clean = fileName.replace(/^\/+/, "");
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return `${normalizedBase}${clean}`;
}

/** Computes the TanStack Router basepath from Vite's base URL, returning undefined for root or relative builds. */
export function routerBasename(baseUrl: string = import.meta.env.BASE_URL): string | undefined {
  if (!baseUrl || baseUrl === "/" || baseUrl === "./" || baseUrl === ".") return undefined;
  return baseUrl.replace(/\/+$/, "");
}
