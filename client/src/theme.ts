// Applies the colour theme: `data-theme` on <html> (read by style.css) and the
// browser's theme colour, following the system setting unless the player chose one.

import { prefs, type Theme } from "./prefs";
import { startA11y } from "./ui/a11y";

const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

function resolve(theme: Theme): "light" | "dark" {
  if (theme === "system") return systemDark.matches ? "dark" : "light";
  return theme;
}

function apply(): void {
  document.documentElement.dataset.theme = resolve(prefs.value.theme);
  publishGround();
}

/** The browser's own bars take the page's ground colour, which the theme and the season (ui/season.ts) decide. */
export function publishGround(): void {
  const ground = getComputedStyle(document.documentElement).getPropertyValue("--ground").trim();
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = ground;
}

/** Apply the theme and the accessibility prefs now, and again whenever they change. */
export function startTheme(): void {
  startA11y();
  apply();
  prefs.subscribe((next, prev) => {
    if (next.theme !== prev.theme) apply();
  });
  systemDark.addEventListener("change", apply);
}
