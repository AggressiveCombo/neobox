// Entry point: applies the colour theme, sets the favicon to the logo, mounts
// the app.

import "./compat";
import { installUiSounds } from "./audio";
import { start } from "./app";
import { startTheme } from "./theme";
import { watchServiceWorker } from "./sw-update";
import { LOGO_URL } from "./ui/logo";
import { startSeason } from "./ui/season";
import { returnToRoom } from "./versions";

/**
 * Waits for the stylesheet, which comes after the boot screen (build.ts). WebKit does not hold a module script back for it,
 * and the app reads its font, colours and sizes from it. One that failed never loads: the app is no use without it, and the
 * boot screen stays and says to reload the page.
 */
async function stylesReady(): Promise<void> {
  if (getComputedStyle(document.documentElement).getPropertyValue("--font") !== "") return;
  await new Promise((resolve) => document.querySelector('link[rel="stylesheet"]')?.addEventListener("load", resolve, { once: true }));
}

/** Longest the boot screen waits for the UI typeface before the app draws with the fallback (a very slow first visit). */
const FONT_WAIT_MS = 1500;

/**
 * Waits until the typeface the page uses (`--font`, set by the readable-font preference) has loaded, at most
 * FONT_WAIT_MS. The app's first frame then has its final text metrics: with `font-display: swap` alone the menu drew in
 * the fallback font and every label, title and button changed width when the web font arrived (E74).
 */
async function fontReady(): Promise<void> {
  const family = getComputedStyle(document.documentElement).getPropertyValue("--font").split(",")[0]?.trim();
  if (!family || !document.fonts) return;
  const loads = Promise.all([document.fonts.load(`400 1em ${family}`), document.fonts.load(`700 1em ${family}`)]).catch(() => undefined);
  await Promise.race([loads, new Promise((resolve) => setTimeout(resolve, FONT_WAIT_MS))]);
}

await stylesReady();
startTheme();
startSeason();
// the page is about to be replaced: nothing of this one starts
if (returnToRoom()) await new Promise<never>(() => {});
await fontReady();
const store = start();
installUiSounds();

// Service worker: caches the app shell (offline after one online visit) and takes over updates.
watchServiceWorker(store);

const icon = document.createElement("link");
icon.rel = "icon";
icon.type = "image/svg+xml";
icon.href = LOGO_URL;
document.head.appendChild(icon);
