// Keys of the pages and dialogs. Tab goes through every control in order, as in any page; on top of that the arrow keys go
// to the nearest control that way, Home and End to the ends of a list, and "/" to the page's search field. Whatever has a
// use of its own for a key keeps it: it calls preventDefault first, or is named here.

import { TAB_STOPS } from "./kit";

const ARROWS: Record<string, { across: boolean; sign: 1 | -1 }> = {
  ArrowUp: { across: false, sign: -1 },
  ArrowDown: { across: false, sign: 1 },
  ArrowLeft: { across: true, sign: -1 },
  ArrowRight: { across: true, sign: 1 },
};

/** The next arrow would change these, not move on: the arrows go past them, and Tab reaches them. */
const PASSED = "select, input:is([type=number], [type=radio])";
/** The same, for Left and Right only. */
const PASSED_ACROSS = `${PASSED}, input[type=range], [role=radio], [role=tab]`;
const NOT_TEXT = "input:is([type=checkbox], [type=radio], [type=range], [type=file], [type=button], [type=submit], [type=color])";
/** Left and Right reach a control this far above or below the row, in px: rows of two columns need not line up. */
const ROW_SLACK = 48;

function isTextField(el: Element): boolean {
  return el.matches("input, textarea, [contenteditable=true]") && !el.matches(NOT_TEXT);
}

function isShown(el: Element): boolean {
  return el.checkVisibility({ visibilityProperty: true }) && el.closest("[inert]") === null;
}

/** Whether `el`, focused, uses the arrow itself. */
function ownsArrow(el: HTMLElement, { across, sign }: (typeof ARROWS)[string], held: boolean): boolean {
  // the update news scroll and turn their entries by the arrows alone (news.ts)
  if (el.matches(`${PASSED}, [contenteditable=true], .news-body`)) return true;
  if (el.matches("input[type=range]")) return across;
  if (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && isTextField(el))) {
    // Up and Down open the browser's saved logins.
    if (!across && el instanceof HTMLInputElement) return /username|current-password/.test(el.autocomplete);
    // The caret moves to the end of the text first, and a held key stops there.
    return held || el.selectionStart !== el.selectionEnd || el.selectionStart !== (sign < 0 ? 0 : el.value.length);
  }
  // a focused region scrolls to its end first
  if (across || !/auto|scroll/.test(getComputedStyle(el).overflowY)) return false;
  return sign < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1;
}

/** Scrolled out of a box that `from` is not in: what stands at that place on the screen is something else. */
function isClipped(el: Element, box: DOMRect, from: Element): boolean {
  for (let p = el.parentElement; p !== null && !p.contains(from); p = p.parentElement) {
    const { top, bottom } = p.getBoundingClientRect();
    if ((box.bottom <= top || box.top >= bottom) && getComputedStyle(p).overflowY !== "visible") return true;
  }
  return false;
}

/** The control an arrow leads to from `from`, or null when none is near: the page then scrolls. */
function nearest(from: HTMLElement, scope: HTMLElement, { across, sign }: (typeof ARROWS)[string]): HTMLElement | null {
  const passed = across ? PASSED_ACROSS : PASSED;
  const stops = Array.from(scope.querySelectorAll<HTMLElement>(TAB_STOPS)).filter(
    // a scrolling region is a stop only for the text in it: its controls are stops of their own
    (el) => el.tabIndex >= 0 && el !== from && !el.contains(from) && !el.matches(passed) && isShown(el) && el.querySelector(TAB_STOPS) === null,
  );
  const height = window.innerHeight;
  const near = (box: DOMRect): boolean => box.top < height * 1.5 && box.bottom > height * -0.5;
  // From the dialog (or region) itself: into it.
  const inside = stops.filter((el) => from.contains(el));
  if (inside.length > 0) return sign > 0 && near(inside[0].getBoundingClientRect()) ? inside[0] : null;

  let start = from.getBoundingClientRect();
  // The player scrolled past the focused control: the way starts at the edge of what shows.
  if (!across && (sign > 0 ? start.bottom < 0 : start.top > height)) start = new DOMRect(start.left, sign > 0 ? 0 : height, start.width, 0);
  const along = (box: DOMRect): [number, number] => (across ? [box.left, box.right] : [box.top, box.bottom]);
  const beside = (box: DOMRect): [number, number] => (across ? [box.top, box.bottom] : [box.left, box.right]);
  const [a0, a1] = along(start);
  const [b0, b1] = beside(start);

  let best: HTMLElement | null = null;
  let bestScore = Infinity;
  for (const el of stops) {
    // its first line: a link that wraps would count for the whole width of its paragraph
    const box = el.getClientRects()[0];
    const [c0, c1] = along(box);
    const [d0, d1] = beside(box);
    const gap = sign > 0 ? c0 - a1 : a0 - c1;
    // close by also counts out of view, as while the page still scrolls to a heading jumped to
    if (!near(box) && gap > height / 2) continue;
    if (gap < -Math.min(a1 - a0, c1 - c0) / 2 || (c0 + c1 - a0 - a1) * sign <= 0) continue;
    const off = Math.max(0, d0 - b1, b0 - d1);
    if (across && off > ROW_SLACK) continue;
    // Nearest first; to the side counts more, and of a row's controls the one that lines up wins.
    const score = Math.max(0, gap) + 3 * off + 0.1 * Math.min(Math.abs(d0 - b0), Math.abs(d0 + d1 - b0 - b1) / 2);
    if (score >= bestScore || isClipped(el, box, from)) continue;
    best = el;
    bestScore = score;
  }
  return best;
}

/** The first or last control of the list `from` is in. */
function listEnd(from: HTMLElement, last: boolean): HTMLElement | null {
  if (isTextField(from) || from.matches("input[type=range], select")) return null;
  const stops = Array.from(from.closest("ul, ol, nav, [role=menu]")?.querySelectorAll<HTMLElement>(TAB_STOPS) ?? []).filter((el) => el.tabIndex >= 0 && isShown(el));
  return stops.at(last ? -1 : 0) ?? null;
}

/** Acts on a key pressed in `scope`, the open dialog or the page. */
export function pageKeys(e: KeyboardEvent, scope: HTMLElement): void {
  if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
  const from = document.activeElement;
  if (!(from instanceof HTMLElement)) return;
  let to: HTMLElement | null = null;
  if (e.key === "/") {
    if (isTextField(from)) return;
    to = Array.from(scope.querySelectorAll<HTMLElement>('[aria-keyshortcuts="/"]')).find(isShown) ?? null;
  } else if (e.shiftKey || from === document.body || !scope.contains(from)) {
    return;
  } else if (e.key === "Home" || e.key === "End") {
    to = listEnd(from, e.key === "End");
  } else {
    const arrow = ARROWS[e.key];
    if (arrow === undefined || ownsArrow(from, arrow, e.repeat)) return;
    to = nearest(from, scope, arrow);
    // Up and Down would change a slider that has nowhere to go on to
    if (to === null && from.matches("input[type=range]")) e.preventDefault();
  }
  if (to === null) return;
  e.preventDefault();
  to.focus();
}
