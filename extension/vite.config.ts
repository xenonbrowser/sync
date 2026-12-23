import { cpSync, existsSync, mkdirSync } from "fs";
import { resolve } from "path";
import { defineConfig, type Plugin } from "vite";
import { chromeTarget } from "./chrome/target";
import { firefoxTarget } from "./firefox/target";
import { thirdPartyLicenses } from "../third-party-licenses";

/// TARGET=firefox builds the Firefox package (firefox/) into dist-firefox/;
/// anything else builds the Chrome one (chrome/) into dist/. Shared code in
/// src/ reaches the browser-specific code only through `@platform`.
const target = process.env.TARGET === "firefox" ? firefoxTarget : chromeTarget;
const OUT_DIR = target.outDir;

/// Copies static extension assets (manifest.json, icons, _locales) into the
/// output after the JS/HTML build, since Vite only processes files reachable
/// from a declared rollup input.
function copyStaticAssets(): Plugin {
  return {
    name: "xenonsync-copy-static-assets",
    closeBundle() {
      const out = resolve(__dirname, OUT_DIR);
      mkdirSync(out, { recursive: true });
      cpSync(resolve(__dirname, target.manifest), resolve(out, "manifest.json"));
      // Interface strings: the manifest's __MSG_*__ names and the popup's own
      // loader (src/i18n.ts) both read these.
      const localesDir = resolve(__dirname, "_locales");
      if (existsSync(localesDir)) {
        cpSync(localesDir, resolve(out, "_locales"), { recursive: true });
      }
      // The font license ships next to the shared design package's font.
      cpSync(
        resolve(__dirname, "node_modules/@xenonbrowser/design/src/assets/fonts/Unbounded-LICENSE.txt"),
        resolve(out, "Unbounded-LICENSE.txt"),
      );
      const iconsDir = resolve(__dirname, "icons");
      if (existsSync(iconsDir)) {
        cpSync(iconsDir, resolve(out, "icons"), { recursive: true });
      }
    },
  };
}

export default defineConfig({
  plugins: [copyStaticAssets(), thirdPartyLicenses("The Xenon Sync extension")],
  resolve: {
    alias: { "@platform": resolve(__dirname, target.platform) },
  },
  build: {
    outDir: OUT_DIR,
    emptyOutDir: true,
    target: "es2022",
    // Fonts and images stay files, so scripts/design-check.mjs can list what the package ships.
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        popup: resolve(__dirname, "popup.html"),
        "portal-approve": resolve(__dirname, "portal-approve.html"),
        background: resolve(__dirname, "src/background/index.ts"),
        "portal-content": resolve(__dirname, "src/portal/content.ts"),
      },
      output: {
        banner: target.banner,
        entryFileNames: (chunk) =>
          chunk.name === "background"
            ? "background.js"
            : chunk.name === "portal-content"
              ? "portal-content.js"
              : "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
});
