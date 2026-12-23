/// <reference types="node" />
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { defineDesignCheckConfig, runSourceAudit } from "@xenonbrowser/design/check";
import { appAssetUrl, DESIGN_PACKAGE, routerBasename, SOURCE_REPOSITORY_URL } from "./design";
// @ts-expect-error ESM config module without declarations
import designCheckConfig from "../design-check.config.mjs";
// @ts-expect-error ESM script module without declarations
import { buildDesignStatic } from "../scripts/build-design-static.mjs";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("design package integration", () => {
  it("resolves bundled legal and asset URLs across root, subpath, and relative bases", () => {
    expect(appAssetUrl("LICENSE", "/")).toBe("/LICENSE");
    expect(appAssetUrl("/NOTICE.md", "/")).toBe("/NOTICE.md");
    expect(appAssetUrl("LICENSE", "/sync/")).toBe("/sync/LICENSE");
    expect(appAssetUrl("NOTICE.md", "/sync")).toBe("/sync/NOTICE.md");
    expect(appAssetUrl("LICENSE", "./")).toBe("./LICENSE");

    expect(routerBasename("/")).toBeUndefined();
    expect(routerBasename("./")).toBeUndefined();
    expect(routerBasename("/sync/")).toBe("/sync");
    expect(routerBasename("/sync")).toBe("/sync");

    expect(DESIGN_PACKAGE.name).toBe("@xenonbrowser/design");
    expect(SOURCE_REPOSITORY_URL).toBe("https://github.com/xenonbrowser/sync");
  });

  it("passes @xenonbrowser/design source drift audit on web/src", () => {
    const config = defineDesignCheckConfig({
      ...designCheckConfig,
      targets: [],
    });
    const result = runSourceAudit(config);
    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("keeps HTML theme-color and PWA manifest colors aligned with @xenonbrowser/design tokens", () => {
    const tokensCss = readFileSync(
      join(WEB_DIR, "node_modules", "@xenonbrowser", "design", "src", "styles", "tokens.css"),
      "utf8",
    );
    const match = tokensCss.match(/--xn-brand-indigo-900:\s*(#[0-9a-fA-F]{6})\s*;/);
    expect(match).not.toBeNull();
    const indigo900 = match![1].toLowerCase();

    const indexHtml = readFileSync(join(WEB_DIR, "index.html"), "utf8");
    expect(indexHtml.toLowerCase()).toContain(`name="theme-color" content="${indigo900}"`);

    const manifest = JSON.parse(readFileSync(join(WEB_DIR, "public", "manifest.webmanifest"), "utf8"));
    expect(manifest.theme_color.toLowerCase()).toBe(indigo900);
    expect(manifest.background_color.toLowerCase()).toBe(indigo900);
    expect(manifest.id).toBeUndefined();
    expect(manifest.start_url).toBe("./");
    expect(manifest.scope).toBe("./");
  });

  it("exports a self-contained static design entry and refuses to overwrite unrelated non-empty directories", () => {
    const tmp = mkdtempSync(join(tmpdir(), "xenon-design-static-"));
    try {
      const outDir = join(tmp, "vendor", "xenon-design");
      const { manifest } = buildDesignStatic({ outDir });
      expect(manifest.packageName).toBe("@xenonbrowser/design");
      // The same revision the lockfile installs for the dashboard, the account portal and both extension packages.
      const lockfile = readFileSync(join(WEB_DIR, "..", "pnpm-lock.yaml"), "utf8");
      const importers = Object.fromEntries(
        [...lockfile.matchAll(/^ {2}(web|extension):\n(?: {4}.*\n)+/gmu)].map(([block, dir]) => [dir, block]),
      );
      for (const dir of ["web", "extension"]) {
        expect(importers[dir], dir).toContain(
          `'@xenonbrowser/design':\n        specifier: 'catalog:'\n        version: https://codeload.github.com/xenonbrowser/design/tar.gz/${manifest.packageCommit}\n`,
        );
      }

      const requiredFiles = [
        "styles/index.css",
        "styles/fonts.css",
        "styles/tokens.css",
        "styles/themes.css",
        "styles/base.css",
        "styles/controls.css",
        "assets/symbol.svg",
        "assets/sync-symbol.svg",
        "assets/sync-icon.svg",
        "assets/stars.svg",
        "assets/warp.svg",
        "assets/surface-grid.svg",
        "assets/fonts/Unbounded.woff2",
        "assets/fonts/Unbounded-LICENSE.txt",
        "NOTICE.md",
      ];
      for (const rel of requiredFiles) {
        expect(existsSync(join(outDir, rel)), `missing ${rel}`).toBe(true);
        expect(manifest.files[rel], `missing hash for ${rel}`).toMatch(/^[a-f0-9]{64}$/);
      }

      const fontBytes = readFileSync(join(outDir, "assets/fonts/Unbounded.woff2"));
      expect(fontBytes.subarray(0, 4).toString("ascii")).toBe("wOF2");

      // Re-exporting over a previous export succeeds cleanly and never adopts or deletes user-added files.
      writeFileSync(join(outDir, "user-note.txt"), "do not adopt");
      const rerun = buildDesignStatic({ outDir });
      expect(rerun.manifest.packageName).toBe("@xenonbrowser/design");
      expect(rerun.manifest.files["user-note.txt"]).toBeUndefined();
      expect(existsSync(join(outDir, "user-note.txt"))).toBe(true);
      const rerun2 = buildDesignStatic({ outDir });
      expect(rerun2.manifest.files["user-note.txt"]).toBeUndefined();
      expect(existsSync(join(outDir, "user-note.txt"))).toBe(true);

      // Refuses to wipe an unrelated non-empty directory.
      const unrelatedDir = join(tmp, "unrelated");
      mkdtempSync(join(tmp, "marker-"));
      writeFileSync(join(tmp, "sentinel.txt"), "keep me");
      expect(() => buildDesignStatic({ outDir: tmp })).toThrow(/Refusing to overwrite non-empty directory/);
      expect(existsSync(join(tmp, "sentinel.txt"))).toBe(true);
      expect(existsSync(unrelatedDir)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
