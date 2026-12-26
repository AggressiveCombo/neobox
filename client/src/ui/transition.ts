// Screen changes are a crossfade: the new screen fades in over the old one, which fades out. Every screen has a box of its
// own that scrolls it and carries the heights its layout reads (--wip-h, --page-head-h), so the old one stays as the player
// last saw it, and the browser has no reason to style it or lay it out again. Opacity only (style.css "Screen changes").

const LEAVE_MS = 160;
/** The new screen covers the window after this long (style.css .screen-in). */
export const ENTER_MS = 240;

/** A press that reaches a screen that is leaving, where the new one has nothing in front of it, does nothing. */
function ignore(e: Event): void {
  e.preventDefault();
  e.stopImmediatePropagation();
}

/**
 * Shows `el` in `host`, in a new box. With `fade`, the screen before it (already destroyed) fades out under it, hidden from
 * assistive tech; otherwise it goes at once.
 */
export function showScreen(host: HTMLElement, el: HTMLElement, fade: boolean): void {
  const before = Array.from(host.children) as HTMLElement[];
  const box = document.createElement("div");
  box.className = "screen-box";
  // A click on the empty page and the arrow keys (page-keys.ts) give it the focus, and with it the keys that scroll.
  box.tabIndex = -1;
  box.append(el);
  // The newest is the first: what looks for a part of the page finds the one of the new screen.
  host.prepend(box);
  const old = fade ? before.shift() : undefined;
  // A change right after another one: the screen before the last is done with.
  for (const gone of before) gone.remove();
  if (old === undefined) return;

  el.classList.add("screen-in");
  const done = (e: AnimationEvent): void => {
    if (e.target !== el) return;
    el.classList.remove("screen-in");
    el.removeEventListener("animationend", done);
  };
  el.addEventListener("animationend", done);

  old.classList.add("screen-out");
  // Not `inert`: every element inherits that, so the whole old page would be styled anew.
  old.setAttribute("aria-hidden", "true");
  for (const press of ["pointerdown", "mousedown", "click"]) old.addEventListener(press, ignore, { capture: true });
  // From the first frame on, like the animation: a page that takes long to build would use up the whole fade before it.
  requestAnimationFrame(() => window.setTimeout(() => old.remove(), LEAVE_MS));
}
