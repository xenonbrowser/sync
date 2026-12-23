import { readdirSync, readFileSync, realpathSync } from "fs";
import { join, resolve } from "path";
import type { Plugin } from "vite";
import { readDesignPin } from "./web/scripts/build-design-static.mjs";

/// Writes the license files into the build output: Xenon Sync's own LICENSE
/// and NOTICE.md from the repository root, and THIRD_PARTY_LICENSES.txt with
/// the license of every npm package whose code ends up in the build, which
/// those licenses require to ship with it. Packages are taken from the modules
/// actually rendered into the output and from the files it emits (a stylesheet's
/// fonts and images), so build tools and tree-shaken packages are left out. The
/// extension and the web dashboard both build with it.
export function thirdPartyLicenses(product: string): Plugin {
  let root = "";
  return {
    name: "xenonsync-third-party-licenses",
    configResolved(config) {
      root = config.root;
    },
    generateBundle(_options, bundle) {
      // Vite module ids use "/" on every OS.
      const marker = "/node_modules/";
      const packageDirs = new Set<string>();
      for (const output of Object.values(bundle)) {
        const files =
          output.type === "chunk"
            ? Object.keys(output.modules).filter((id) => output.modules[id].renderedLength > 0)
            : output.originalFileNames.map((file) => resolve(root, file).replaceAll("\\", "/"));
        for (const id of files) {
          const at = id.lastIndexOf(marker);
          if (at === -1) continue;
          const parts = id.slice(at + marker.length).split("/");
          const name = parts[0].startsWith("@") ? parts.slice(0, 2) : parts.slice(0, 1);
          packageDirs.add(realpathSync(id.slice(0, at + marker.length) + name.join("/")));
        }
      }

      const sections = [...packageDirs].map((dir) => {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
        const licenseFiles = readdirSync(dir)
          .filter((file) => /^(licen[cs]e|copying|notice)(\.|-|$)/i.test(file))
          .sort()
          .map((file) => join(dir, file));
        const nestedFontLicense = join(dir, "src", "assets", "fonts", "Unbounded-LICENSE.txt");
        try {
          readFileSync(nestedFontLicense, "utf8");
          licenseFiles.push(nestedFontLicense);
        } catch {
          // Only packages shipping the bundled Unbounded font include this file.
        }
        const texts = licenseFiles.map((file) => readFileSync(file, "utf8").trim());
        // The design package's Git pin keeps the version committed in its repository, so name the pinned release commit.
        const version = pkg.name === "@xenonbrowser/design" ? readDesignPin().specifier : pkg.version;
        const heading = `${pkg.name} ${version} (${pkg.license ?? "license not stated"})`;
        const body = texts.length > 0 ? texts.join("\n\n") : "The package ships no license file.";
        return { name: pkg.name as string, text: `${"-".repeat(72)}\n${heading}\n${"-".repeat(72)}\n\n${body}\n` };
      });
      sections.sort((a, b) => a.name.localeCompare(b.name));

      for (const fileName of ["LICENSE", "NOTICE.md"]) {
        this.emitFile({ type: "asset", fileName, source: readFileSync(join(import.meta.dirname, fileName), "utf8") });
      }
      this.emitFile({
        type: "asset",
        fileName: "THIRD_PARTY_LICENSES.txt",
        source: `${product} includes the following third-party packages.\n\n${sections.map((s) => s.text).join("\n")}`,
      });
    },
  };
}
