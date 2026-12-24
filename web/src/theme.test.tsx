import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { setTheme } from "./theme";

// index.html runs public/theme.js on its own before the app's code loads, so
// only this ties what it reads to what the app saved.
it("applies the theme the app saved before the app itself loads", () => {
  setTheme("light");
  document.documentElement.dataset.xnTheme = "dark"; // What index.html ships with.

  window.eval(readFileSync(join(import.meta.dirname, "../public/theme.js"), "utf8"));

  expect(document.documentElement.dataset.xnTheme).toBe("light");
  setTheme("dark");
});
