// Screen changes are a crossfade: the new screen fades in while a still copy of the old one fades out over it. Nothing
// travels: the copy keeps the place, the size and the scroll positions the player last saw, whatever the new screen does to
// the window (its own top line, its scrollbar, its page head). Opacity only (style.css "Screen changes").

import { reducedMotion } from "./a11y";

const LEAVE_MS = 160;
/** The new screen covers the window after this long (style.css .screen-in). */
export const ENTER_MS = 240;
/** Root values a screen's layout reads: the copy keeps the ones it was laid out with. */
const ROOT_VARS = ["--wip-h", "--page-head-h"];

/** A screen as the player last saw it, taken before it is destroyed. */
export interface HeldScreen {
  el: HTMLElement;
  /** The host's box without its scrollbar, and where it was scrolled. */
  box: { left: number; top: number; width: number; height: number; scroll: number };
  vars: [string, string][];
  /** Every scrolled element inside: taking an element out of the page resets its scroll position. */
  scrolled: [Element, number, number][];
}

/** Take down how `el` stands in `host`. Null when screens change without motion. */
export function holdScreen(host: HTMLElement, el: HTMLElement): HeldScreen | null {
  if (reducedMotion()) return null;
  // Not clientWidth and clientHeight, which are whole px: a window at 125% or 150% has a fraction of one.
  const { left, top, width, height } = host.getBoundingClientRect();
  const track = host.offsetWidth - host.clientWidth;
  const root = getComputedStyle(document.documentElement);
  const scrolled: HeldScreen["scrolled"] = [];
  for (const node of el.querySelectorAll("*")) {
    if (node.scrollTop !== 0 || node.scrollLeft !== 0) scrolled.push([node, node.scrollTop, node.scrollLeft]);
  }
  return {
    el,
    box: { left, top, width: width - track, height, scroll: host.scrollTop },
    vars: ROOT_VARS.map((name) => [name, root.getPropertyValue(name)]),
    scrolled,
  };
}

/**
 * Animate a screen change inside `host`, which already holds `entering`. `held` (the old screen, already destroyed) is shown
 * still on top while it fades, then removed; it is inert and hidden from assistive tech. It sits in a box of the host's old
 * size that scrolls as the host did, so its sticky parts stay where they were pinned.
 */
export function playScreenTransition(host: HTMLElement, held: HeldScreen, entering: HTMLElement): void {
  entering.classList.add("screen-in");
  const done = (e: AnimationEvent): void => {
    if (e.target !== entering) return;
    entering.classList.remove("screen-in");
    entering.removeEventListener("animationend", done);
  };
  entering.addEventListener("animationend", done);
  const copy = document.createElement("div");
  copy.className = "screen-out";
  copy.inert = true;
  copy.setAttribute("aria-hidden", "true");
  const { left, top, width, height, scroll } = held.box;
  Object.assign(copy.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
  for (const [name, value] of held.vars) copy.style.setProperty(name, value);
  copy.append(held.el);
  host.append(copy);
  // Written only where needed: each write lays the page out.
  if (scroll !== 0) copy.scrollTop = scroll;
  for (const [node, y, x] of held.scrolled) node.scrollTo({ top: y, left: x, behavior: "instant" });
  window.setTimeout(() => copy.remove(), LEAVE_MS);
}
