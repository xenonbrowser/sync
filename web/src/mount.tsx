import { StrictMode, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { languageReady } from "./i18n";

/** Draws the app before the browser's first paint, which waits for the start
 * script (vite.config.ts), so a reload goes straight from the old page to the new
 * one. Only a language's first load in a build fetches its texts, and leaves one frame empty. */
export async function mount(app: ReactNode): Promise<void> {
  await languageReady;
  flushSync(() => createRoot(document.getElementById("root")!).render(<StrictMode>{app}</StrictMode>));
}
