// The keyboard keeps its place. When the focused control goes away (a notice dismissed, a row removed, a list drawn
// again), the browser drops the focus on the page itself, where the next key does nothing: here the control that is
// nearest to that place takes it, which is the same one again where a list was only redrawn.

import type { Input } from "../input";
import { TAB_STOPS } from "./page-keys";

/** `toScreen` focuses the start of the screen: the way back when the control was in a dialog that closed. */
export function keepFocus(input: Input, toScreen: () => void): void {
  /** The control the keyboard is on, or was on until it went away, where it stood, and in what: a dialog, the screen or the page. */
  let held: HTMLElement | null = null;
  let place = new DOMRect();
  let home: HTMLElement = document.body;

  const isLost = (): boolean => {
    const at = document.activeElement;
    if (held === null || !input.fromKeys || !(at === null || at === document.body || at === held)) return false;
    // in a game the focus belongs on the page: the keys are the player's
    return !input.inGame() || document.querySelector("dialog[open]") !== null;
  };

  function recover(): void {
    if (home instanceof HTMLDialogElement && !home.open) {
      toScreen();
      return;
    }
    const scope = Array.from(document.querySelectorAll("dialog[open]")).at(-1) ?? home;
    let best: HTMLElement | null = null;
    let bestDistance = Infinity;
    for (const el of scope.querySelectorAll<HTMLElement>(TAB_STOPS)) {
      if (el.tabIndex < 0 || el === held || !el.checkVisibility({ visibilityProperty: true }) || el.closest("[inert], .screen-out") !== null) continue;
      const box = el.getBoundingClientRect();
      const distance = Math.hypot(box.x + box.width / 2 - place.x - place.width / 2, box.y + box.height / 2 - place.y - place.height / 2);
      if (distance >= bestDistance) continue;
      best = el;
      bestDistance = distance;
    }
    if (best === null) toScreen();
    else best.focus();
  }

  // A removed or hidden control loses its box.
  const check = (): void => {
    if (isLost() && held?.getClientRects().length === 0) recover();
  };
  const gone = new ResizeObserver(check);
  // One that was off while its request ran has the focus again when it is back on.
  const usable = new MutationObserver(() => {
    if (isLost() && held?.matches(":disabled") === false) held.focus();
  });

  function hold(el: EventTarget | null): void {
    if (el === held) return;
    gone.disconnect();
    usable.disconnect();
    held = el instanceof HTMLElement && el.matches(TAB_STOPS) ? el : null;
    if (held === null) return;
    place = held.getBoundingClientRect();
    home = held.closest<HTMLElement>("dialog, #ui") ?? document.body;
    gone.observe(held);
    // gone before the observer has seen it once, it would never be reported
    requestAnimationFrame(check);
    usable.observe(held, { attributeFilter: ["disabled"] });
  }

  window.addEventListener("focusin", (e) => hold(input.fromKeys ? e.target : null));
  window.addEventListener(
    "keydown",
    (e) => {
      const at = document.activeElement;
      // a control focused by a click counts from the first key on
      if (at !== null && at !== document.body) hold(at);
      if (held === null) return;
      if (at === held) place = held.getBoundingClientRect();
      else if (e.key.startsWith("Arrow") && held.matches(":disabled") && isLost()) {
        // It stays off (nothing left to send or to reset): the arrows go on from its place.
        e.preventDefault();
        recover();
      }
    },
    { capture: true },
  );
}
