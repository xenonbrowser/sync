// `pnpm --dir extension run design:check`: checks the two built packages (dist/
// in Chromium, dist-firefox/ in Firefox) against the shared design system.
//
// 1. The package's design files: one stylesheet, and the design assets of the
//    workspace's one pinned revision (check-packages.mjs checks the rest).
// 2. Every page state, with a synthetic `chrome` API and account service and
//    every other request refused: both themes, Arabic, German and 200% text.
// 3. @xenonbrowser/design/check on the source, both packages, and a static copy
//    of each state in every mode.
// 4. The Chromium package loaded as an extension, offline: the About links.
//
// Screenshots go to dist-design-check/screenshots, and those of the store
// listing (store/listing.json) to dist-design-check/store.
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { CHECK_MODES, defineDesignCheckConfig, launchPinnedBrowser, runDesignChecks } from "@xenonbrowser/design/check";
import { readDesignPin } from "../../web/scripts/build-design-static.mjs";
import listing from "../store/listing.json" with { type: "json" };
import { STORES, TARGETS } from "../targets.ts";
import { packageFiles } from "./check-packages.mjs";
import {
  chromeOptions,
  forListing,
  installChrome,
  PAGES,
  READ_MESSAGES,
  routeAccountService,
  shortenNames,
} from "./design-fixtures.mjs";

const EXTENSION_DIR = resolve(import.meta.dirname, "..");
const WEB_DIR = resolve(EXTENSION_DIR, "../web");
const SCREENSHOTS = join(EXTENSION_DIR, "dist-design-check", "screenshots");
// The dashboard's playwright-core is the version the design package pins.
const playwright = createRequire(join(WEB_DIR, "package.json"))("playwright-core");
const temp = mkdtempSync(join(tmpdir(), "xenon-extension-design-"));

const failures = [];
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

// --- 1. Package files ---------------------------------------------------------

function checkPackage(name, dir) {
  const fail = (message) => failures.push(`[${name}] ${message}`);
  const files = packageFiles(dir);

  const design = realpathSync(join(EXTENSION_DIR, "node_modules/@xenonbrowser/design"));
  if (design !== realpathSync(join(WEB_DIR, "node_modules/@xenonbrowser/design")))
    fail("The extension and the dashboard install different design packages");
  const shared = new Map(
    readdirSync(join(design, "src/assets"), { recursive: true })
      .filter((file) => /\.(?:svg|woff2)$/u.test(file))
      .map((file) => [sha256(join(design, "src/assets", file)), file]),
  );
  for (const file of files.filter((path) => /\.(?:svg|woff2)$/u.test(path)))
    if (!shared.has(sha256(join(dir, file)))) fail(`${file} is no asset of the pinned design package`);

  const styles = files.filter((file) => file.endsWith(".css"));
  const css = styles.map((file) => readFileSync(join(dir, file), "utf8")).join("\n");
  if (styles.length !== 1) fail(`Expected one shared stylesheet, found ${styles.length}`);
  for (const once of ["@font-face", "--xn-brand-indigo-950:"])
    if (css.split(once).length !== 2) fail(`The stylesheet must hold ${once} once`);

  const licenses = readFileSync(join(dir, "THIRD_PARTY_LICENSES.txt"), "utf8");
  if (!licenses.includes(`@xenonbrowser/design ${readDesignPin().specifier}`) || !licenses.includes("SIL OPEN FONT"))
    fail("THIRD_PARTY_LICENSES.txt lacks the pinned design package or its font license");

  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  return manifest.content_security_policy.extension_pages ?? manifest.content_security_policy;
}

// --- 2. Page states -------------------------------------------------------------

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

/** Serves a package under its own Content-Security-Policy. */
async function servePackage(dir, policy) {
  const files = new Set(readdirSync(dir, { recursive: true }));
  const server = createServer((request, response) => {
    const file = new URL(request.url, "http://localhost").pathname.slice(1);
    if (!files.has(file)) return response.writeHead(404).end();
    response.writeHead(200, {
      "Content-Type": TYPES[extname(file)] ?? "text/plain; charset=utf-8",
      "Content-Security-Policy": policy,
    });
    response.end(readFileSync(join(dir, file)));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const VARIANTS = {
  light: {},
  dark: { colorScheme: "dark" },
  ar: { language: "ar" },
  de: { language: "de" },
  large: { largeText: true },
};

/** Runs in the page: what is wrong with the state as rendered. */
async function inspectPage() {
  await document.fonts.ready;
  const issues = [];
  const box = document.body.getBoundingClientRect();
  if (document.documentElement.scrollWidth > innerWidth) issues.push("The page overflows sideways");
  for (const node of document.querySelectorAll("body *")) {
    const rect = node.getBoundingClientRect();
    if (rect.width && (rect.left < box.left - 1 || rect.right > box.right + 1))
      issues.push(`<${node.localName} class="${node.className}"> leaves the page box`);
  }
  for (const node of document.querySelectorAll("button, a, input, select, textarea, summary")) {
    const name = node.ariaLabel || node.labels?.[0]?.innerText || node.innerText;
    if (node.checkVisibility() && !name?.trim()) issues.push(`Unnamed control ${node.outerHTML.slice(0, 120)}`);
    if (
      node.matches("input:not([type=checkbox], [type=radio], [type=file]), textarea") &&
      !node.getAttribute("autocomplete")
    )
      issues.push(`Autofill is not told what this is for: ${node.outerHTML.slice(0, 120)}`);
  }
  // Firefox and macOS lay the scrollbar over the content while it scrolls. It
  // takes every press on the last 16px, so no control may reach into them.
  for (const scroller of document.querySelectorAll("body *")) {
    const { overflowY, direction } = getComputedStyle(scroller);
    if (!/auto|scroll/u.test(overflowY) || scroller.scrollHeight <= scroller.clientHeight) continue;
    const left = scroller.getBoundingClientRect().left + scroller.clientLeft;
    for (const node of scroller.querySelectorAll("button, a, input, select, textarea, summary")) {
      if (!node.checkVisibility()) continue;
      const rect = node.getBoundingClientRect();
      const gap = direction === "rtl" ? rect.left - left : left + scroller.clientWidth - rect.right;
      if (gap < 15.5) issues.push(`The scrollbar covers ${node.outerHTML.slice(0, 120)} (${gap}px from the edge)`);
    }
  }
  if (
    document.querySelector("[data-xn-font]") &&
    ![...document.fonts].some((face) => face.family.includes("Unbounded") && face.status === "loaded")
  )
    issues.push("The packaged display font did not load");
  return issues;
}

/** Runs in the page: the state as HTML without scripts, with form state as attributes. */
function serializePage() {
  for (const node of document.querySelectorAll("script, link[rel=modulepreload]")) node.remove();
  for (const node of document.querySelectorAll("input")) {
    node.toggleAttribute("checked", node.checked);
    if (node.type !== "checkbox" && node.type !== "radio") node.setAttribute("value", node.value);
  }
  return `<!doctype html>\n${document.documentElement.outerHTML}`;
}

/** Tabs through a page once. Every control must take the focus, visibly and in view. */
async function checkKeyboard(page, label) {
  const expected = await page.evaluate(
    () =>
      // An open dialog keeps the focus inside, and a radio group takes it once.
      [
        ...(document.querySelector("dialog[open]") ?? document).querySelectorAll(
          "button, a, input, select, textarea, summary",
        ),
      ].filter((n) => n.checkVisibility() && !n.disabled && !(n.type === "radio" && !n.checked)).length,
  );
  // Tab continues from the last focus, so each check starts over from the top.
  await page.evaluate(() => {
    const top = document.querySelector("dialog[open]") ?? document.body;
    top.tabIndex = -1;
    top.focus();
  });
  const reached = new Set();
  for (let presses = 0; reached.size < expected && presses < expected + 5; presses++) {
    await page.keyboard.press("Tab");
    const focus = await page.evaluate(() => {
      const node = document.activeElement;
      if (!node?.matches("button, a, input, select, textarea, summary")) return null;
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {
        key: [...document.querySelectorAll("*")].indexOf(node),
        control: node.outerHTML.slice(0, 120),
        ring: style.boxShadow !== "none",
        place: `${rect.top} to ${rect.bottom} of ${innerHeight}`,
        inView: rect.top > -1 && rect.bottom < innerHeight + 1,
      };
    });
    if (!focus) continue;
    reached.add(focus.key);
    if (!focus.ring) failures.push(`[${label}] No visible focus on ${focus.control}`);
    if (!focus.inView) failures.push(`[${label}] The focused ${focus.control} is out of view (${focus.place})`);
  }
  if (reached.size !== expected) failures.push(`[${label}] Tab reached ${reached.size} of ${expected} controls`);
}

/** Opens a state in a context of its own, once it shows what it is about. */
async function openState({ browser, origin, state, variant, problem, pixels = 1 }) {
  const { colorScheme = "light", language = "en", largeText = false } = VARIANTS[variant];
  const scale = largeText ? 2 : 1;
  const size = state.size ?? { width: 340, height: 600 };
  const context = await browser.newContext({
    viewport: { width: size.width * scale, height: Math.min(600, size.height * scale) },
    deviceScaleFactor: pixels,
    colorScheme,
    locale: language,
  });
  const service = await routeAccountService(context, state, origin, problem);
  await context.addInitScript(installChrome, chromeOptions(state, { language, largeText }));
  const page = await context.newPage();
  page.on("pageerror", (error) => problem(`Page error: ${error.message}`));
  // The browsers also log the failed responses a state asks for.
  page.on("console", (message) => {
    if (message.type() === "error" && !/Failed to load resource|Cross-Origin Request Blocked/u.test(message.text()))
      problem(message.text());
  });

  await page.goto(`${origin}/${state.path ?? "popup.html"}`);
  await state.prepare?.(page);
  await page.locator(state.ready).first().waitFor({ timeout: 10_000 });
  await page.waitForLoadState("networkidle");
  return { context, page, service };
}

async function checkState({ browser, origin, name, state, variant, fixtureDir }) {
  const label = `${name}-${state.name}-${variant}`;
  const problem = (message) => failures.push(`[${label}] ${message}`);
  const { context, page, service } = await openState({ browser, origin, state, variant, problem });
  if (variant === "ar" && (await page.evaluate(() => document.documentElement.dir)) !== "rtl")
    problem("Arabic is not laid out right to left");

  for (const issue of await page.evaluate(inspectPage)) problem(issue);
  const written = (await page.evaluate(() => globalThis.sentMessages)).filter(
    (type) => !READ_MESSAGES.includes(type) && !state.sends?.includes(type),
  );
  if (written.length) problem(`Opening it sent ${written.join(", ")}`);
  if (state.service && !service.requests.includes(state.service)) problem(`${state.service} never reached the service`);
  await page.screenshot({ path: join(SCREENSHOTS, `${label}.png`) });

  if (variant === "light") {
    writeFileSync(join(fixtureDir, `${state.name}.html`), await page.evaluate(serializePage));
    // Not a reload: a window the account portal opened shows its step only once.
    await page.goto(`${origin}/${state.path ?? "popup.html"}`);
    await state.prepare?.(page);
    await page.locator(state.ready).first().waitFor({ timeout: 10_000 });
    await checkKeyboard(page, label);
    await state.verify?.(page, problem);
  }
  await context.close();
}

/** Takes the screenshots of store/listing.json in the size of every store the package goes to. */
async function takeListingScreenshots({ browser, origin, name, stores }) {
  const problem = (message) => failures.push(`[${name}-listing] ${message}`);
  for (const [index, { state: wanted, caption }] of listing.screenshots.entries()) {
    const state = forListing(PAGES.states.find((candidate) => candidate.name === wanted));
    const { context, page } = await openState({ browser, origin, state, variant: "dark", problem, pixels: 2 });
    await page.evaluate(shortenNames);
    const popup = `data:image/png;base64,${(await page.screenshot()).toString("base64")}`;
    await context.close();
    for (const store of stores) {
      const { width, height } = STORES[store].screenshot;
      const frame = await browser.newPage({ viewport: { width, height }, colorScheme: "dark" });
      // Any file of the package: the stylesheet and font load from the same place.
      await frame.goto(`${origin}/_locales/en/messages.json`);
      await frame.evaluate(listingFrame, { popup, caption, styles: await stylesheet(origin) });
      await frame.waitForLoadState("networkidle");
      await frame.evaluate(() => document.fonts.ready);
      const dir = join(EXTENSION_DIR, "dist-design-check", "store", store);
      mkdirSync(dir, { recursive: true });
      await frame.screenshot({ path: join(dir, `${index + 1}-${wanted}.png`) });
      await frame.close();
    }
  }
}

const stylesheet = async (origin) =>
  `${origin}${/href="([^"]+\.css)"/u.exec(await (await fetch(`${origin}/popup.html`)).text())[1]}`;

/** Runs in the page: a caption beside the popup as it was photographed. */
async function listingFrame({ popup, caption, styles }) {
  document.head.replaceChildren(
    Object.assign(document.createElement("link"), { rel: "stylesheet", href: styles }),
    Object.assign(document.createElement("title"), { textContent: caption }),
  );
  const image = Object.assign(new Image(), { src: popup, alt: "" });
  const title = Object.assign(document.createElement("h1"), { textContent: caption });
  document.body.replaceChildren(title, image);
  document.body.style.cssText = `box-sizing: border-box; width: 100vw; height: 100vh; margin: 0; padding: 0 8vw;
    display: flex; align-items: center; justify-content: space-between; gap: 6vw; overflow: hidden;
    background: linear-gradient(135deg, var(--xn-brand-indigo-950), var(--xn-brand-indigo-800));`;
  title.style.cssText = `flex: 1; margin: 0; color: #fff; font: 600 4.4vw / 1.25 "Unbounded", sans-serif;`;
  image.style.cssText = "height: 88vh; border-radius: 1.2vw; box-shadow: 0 2vh 6vh #0008;";
  await image.decode();
}

// --- 4. The loaded extension ------------------------------------------------------

/** The About links of the real Chromium package, with no network at all. */
async function checkAboutLinks(dir) {
  const fail = (message) => failures.push(`[chrome-extension] ${message}`);
  const context = await playwright.chromium.launchPersistentContext(join(temp, "profile"), {
    channel: "chromium",
    args: [
      `--disable-extensions-except=${dir}`,
      `--load-extension=${dir}`,
      "--host-resolver-rules=MAP * ~NOTFOUND",
      "--lang=en",
    ],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const root = new URL("/", worker.url()).href;
    const page = await context.newPage();
    await page.goto(`${root}popup.html`);
    await page.evaluate((record) => chrome.storage.session.set({ deviceCache: record }), PAGES.device);
    await page.reload();
    await page.getByRole("button", { name: "Settings" }).click();
    // LICENSE opens as a text copy, since Chromium would download the file itself.
    for (const [name, first] of [
      ["License", /^\s*GNU GENERAL PUBLIC LICENSE\s+Version 3, 29 June 2007/u],
      ["Notices", /^# Notices[^]*MIT License[^]*Unbounded/u],
    ]) {
      const [opened] = await Promise.all([
        context.waitForEvent("page"),
        page.getByRole("link", { name, exact: true }).click(),
      ]);
      await opened.waitForLoadState();
      if (!first.test(await opened.evaluate(() => document.body.innerText))) fail(`${name} opened ${opened.url()}`);
      await opened.close();
    }
  } finally {
    await context.close();
  }
}

// --- Run --------------------------------------------------------------------------

rmSync(join(EXTENSION_DIR, "dist-design-check"), { recursive: true, force: true });
mkdirSync(SCREENSHOTS, { recursive: true });
const chromium = await launchPinnedBrowser({ cwd: WEB_DIR });
const firefox = await playwright.firefox.launch();
try {
  const targets = [];
  for (const [name, target, browser] of [
    ["chrome", TARGETS.chromium, chromium.browser],
    ["firefox", TARGETS.firefox, firefox],
  ]) {
    const dir = join(EXTENSION_DIR, target.outDir);
    const policy = checkPackage(name, dir);
    const fixtureDir = join(temp, name);
    cpSync(dir, fixtureDir, { recursive: true });
    const server = await servePackage(dir, policy);
    try {
      for (const state of PAGES.states)
        await Promise.all(
          Object.keys(VARIANTS).map((variant) =>
            checkState({ browser, origin: server.origin, name, state, variant, fixtureDir }),
          ),
        );
      await takeListingScreenshots({ browser, origin: server.origin, name, stores: Object.keys(target.stores) });
    } finally {
      server.close();
    }
    for (const state of PAGES.states) {
      const { width, height } = state.size ?? { width: 340, height: 600 };
      const target = {
        // Bundled output: also audits the package's own files, font license included.
        kind: "vite",
        rootDir: fixtureDir,
        entryPath: `${state.name}.html`,
        profiles: ["app"],
        allowRootRelative: true,
        snapshots: [],
      };
      targets.push(
        {
          ...target,
          id: `${name}-${state.name}`,
          viewports: [
            { id: "page", width, height },
            { id: "short", width: state.size ? 320 : width, height: 280 },
          ],
          modes: CHECK_MODES.filter((mode) => mode !== "large-text"),
        },
        // The page is sized in rem, so the browser gives it twice the width.
        {
          ...target,
          id: `${name}-${state.name}-large-text`,
          viewports: [{ id: "page", width: width * 2, height: 600 }],
          modes: ["large-text"],
        },
      );
    }
  }

  const report = await runDesignChecks(
    defineDesignCheckConfig({
      consumer: "xenonbrowser/sync-extension",
      targets,
      sourceAudit: {
        roots: [join(EXTENSION_DIR, "src")],
        allowedVendoredDirs: [],
        allowRootRelative: true,
        exceptions: [
          {
            rule: "broken-local-asset",
            pathGlob: "ui.css",
            reason: "Vite resolves the @xenonbrowser/design specifiers; both built packages are audited too.",
            owner: "xenonbrowser/sync",
          },
        ],
      },
      visual: { artifactDir: join(temp, "report"), requireBaseline: false, saveEvidence: false },
    }),
    { cwd: EXTENSION_DIR, sharedBrowser: { browser: chromium.browser, info: chromium.info } },
  );
  failures.push(
    ...report.sourceAudit.findings.map((f) => `[source] ${f.rule}: ${f.file ?? ""} ${f.message}`),
    ...(report.browserAudit?.findings ?? []).map(
      (f) => `[${f.target}/${f.viewport}/${f.mode}] ${f.rule}: ${f.message}`,
    ),
  );
  await checkAboutLinks(join(EXTENSION_DIR, "dist"));
} finally {
  await firefox.close();
  await chromium.close();
  rmSync(temp, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`Extension design checks failed (${failures.length}):`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`Extension design checks passed (screenshots in ${SCREENSHOTS})`);
}
