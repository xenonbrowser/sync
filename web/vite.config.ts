import { fileURLToPath, URL } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import { thirdPartyLicenses } from "../third-party-licenses";
import { accountsOrigin, hostedConnectPolicy } from "./src/hosted/origin";

function resolveBasePath(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === "/") return "/";
  if (trimmed === "./" || trimmed === ".") return "./";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

/** `vite build --mode hosted` builds the Xenon Account portal from its own
 * entry, so the self-hosted dashboard's vault and key code never enters it.
 * The accounts origin is fixed at build time and pinned in the page's policy. */
function hostedPortal(mode: string): Plugin | null {
  if (mode !== "hosted") return null;
  const origin = accountsOrigin(process.env.VITE_XENON_ACCOUNTS_URL);
  if (!origin) throw new Error("VITE_XENON_ACCOUNTS_URL must be the accounts service's HTTPS origin");
  return {
    name: "xenon-hosted-portal",
    transformIndexHtml: {
      order: "pre",
      handler: (html) =>
        html
          .replace('src="/src/main.tsx"', 'src="/src/hosted/main.tsx"')
          .replace("<title>Xenon Sync</title>", "<title>Xenon Account</title>")
          .replace(/\s*<link rel="manifest"[^>]*>/, "")
          .replace(
            '<meta charset="UTF-8" />',
            `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${hostedConnectPolicy(origin)}" />`,
          ),
    },
  };
}

export default defineConfig(({ mode }) => ({
  base: resolveBasePath(process.env.VITE_BASE_PATH),
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  plugins: [
    react(),
    tailwindcss(),
    thirdPartyLicenses(mode === "hosted" ? "The Xenon Account portal" : "The Xenon Sync web dashboard"),
    hostedPortal(mode),
  ],
  server: {
    port: 5173,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "vendor-react", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            { name: "vendor-tanstack", test: /node_modules[\\/]@tanstack[\\/]/ },
            { name: "vendor-radix", test: /node_modules[\\/](radix-ui|@radix-ui)[\\/]/ },
            { name: "vendor-zod", test: /node_modules[\\/]zod[\\/]/ },
            { name: "vendor-crypto", test: /node_modules[\\/]@noble[\\/]/ },
            { name: "vendor-i18n", test: /node_modules[\\/](i18next|react-i18next)[\\/]/ },
            { name: "vendor-icons", test: /node_modules[\\/]lucide-react[\\/]/ },
          ],
        },
      },
    },
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "ui",
          environment: "happy-dom",
          include: ["src/**/*.test.tsx"],
          setupFiles: ["src/test-setup.ts"],
        },
      },
    ],
  },
}));
