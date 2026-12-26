// Keys of the pages and dialogs. Tab goes through every control in order, as in any page; on top of that the arrow keys go
// to the nearest control that way, Home and End to the ends of a list, and "/" to the page's search field. Whatever has a
// use of its own for a key keeps it: it calls preventDefault first, or is named here. The server's own pages (/status, /admin,
// the 404 page) load this as well (src/server-pages.ts).

/** What Tab stops at. */
export const TAB_STOPS = 'a[href],button:not(:disabled),summary,input:not(:disabled):not([type=hidden]),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"],:disabled)';

const ARROWS: Record<string, { across: boolean; sign: 1 | -1 }> = {
  ArrowUp: { across: false, sign: -1 },
  ArrowDown: { across: false, sign: 1 },
  ArrowLeft: { across: true, sign: -1 },
  ArrowRight: { across: true, sign: 1 },
};

/** The next Up or Down would change these, not move on: the arrows go past them, and Tab reaches them. */
const PASSED = "select, input:is([type=number], [type=radio])";
/** The same for Left and Right, which reach the last three when nothing else is in the row. */
const PASSED_ACROSS = "input:is([type=number], [type=radio], [type=range]), [role=radio], [role=tab]";
const NEVER_ACROSS = "input:is([type=number], [type=radio])";
const NOT_TEXT = "input:is([type=checkbox], [type=radio], [type=range], [type=file], [type=button], [type=submit], [type=color])";
/** Left and Right reach a control this far above or below the row, in px: rows of two columns need not line up. */
const ROW_SLACK = 48;

function isTextField(el: Element): boolean {
  return el.matches("input, textarea, [contenteditable=true]") && !el.matches(NOT_TEXT);
}

function isShown(el: Element): boolean {
  return el.checkVisibility({ visibilityProperty: true }) && el.closest("[inert], .screen-out") === null;
}

/** Whether `el` scrolls and has more that way. */
function hasMore(el: Element, sign: 1 | -1): boolean {
  if (!/auto|scroll/.test(getComputedStyle(el).overflowY)) return false;
  return sign < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1;
}

/** The login field in which Down was left to the browser, for its saved logins. */
let asked: Element | null = null;

/** Whether a login field keeps Up and Down for the browser's list of saved logins. */
function ownsLogin(el: HTMLInputElement, sign: 1 | -1, held: boolean): boolean {
  if (!/username|current-password/.test(el.autocomplete)) return false;
  // Chromium keeps the keys to itself while the list is open: a second Down that comes here found none.
  if (asked === el) return held || !("userAgentData" in navigator);
  if (sign < 0) return false;
  asked = el;
  return true;
}

/** Whether `el`, focused, uses the arrow itself. What a key changes keeps a held one at its end; the next press goes on. */
function ownsArrow(el: HTMLElement, { across, sign }: (typeof ARROWS)[string], held: boolean): boolean {
  // the update news scroll and turn their entries by the arrows alone (news.ts)
  if (el.matches("[contenteditable=true], .news-body")) return true;
  if (el instanceof HTMLSelectElement) {
    const options = Array.from(el.options).filter((o) => !o.disabled);
    return !across && (held || el.selectedOptions[0] !== options.at(sign < 0 ? 0 : -1));
  }
  if (el instanceof HTMLInputElement) {
    const { type, min, max, valueAsNumber } = el;
    if (type === "range") return across && (held || (sign < 0 ? valueAsNumber > Number(min) : valueAsNumber < Number(max || 100)));
    // Down counts a number down. Where its caret stands the browser does not tell.
    if (type === "number") return across || held || !(sign > 0 ? min !== "" && valueAsNumber <= Number(min) : max !== "" && valueAsNumber >= Number(max));
    if (type === "radio") {
      const group = Array.from(document.getElementsByName(el.name)).filter((r) => r.matches("input[type=radio]:not(:disabled)"));
      return across || held || el !== group.at(sign < 0 ? 0 : -1);
    }
  }
  if (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && isTextField(el))) {
    if (!across && el instanceof HTMLInputElement) return ownsLogin(el, sign, held);
    // The caret moves to the end of the text first, and a held key stops there.
    return held || el.selectionStart !== el.selectionEnd || el.selectionStart !== (sign < 0 ? 0 : el.value.length);
  }
  // a focused region scrolls to its end first
  return !across && hasMore(el, sign);
}

/** Scrolled out of a box that `from` is not in: what stands at that place on the screen is something else. */
function isClipped(el: Element, box: DOMRect, from: Element): boolean {
  for (let p = el.parentElement; p !== null && !p.contains(from); p = p.parentElement) {
    const { top, bottom } = p.getBoundingClientRect();
    if ((box.bottom <= top || box.top >= bottom) && getComputedStyle(p).overflowY !== "visible") return true;
  }
  return false;
}

/** The control an arrow leads to from `from`, or null when none but those `passed` is near: the page then scrolls. */
function nearest(from: HTMLElement, scope: HTMLElement, { across, sign }: (typeof ARROWS)[string], passed: string): HTMLElement | null {
  const stops = Array.from(scope.querySelectorAll<HTMLElement>(TAB_STOPS)).filter(
    // a scrolling region is a stop only for the text in it: its controls are stops of their own
    (el) => el.tabIndex >= 0 && el !== from && !el.contains(from) && !el.matches(passed) && isShown(el) && el.querySelector(TAB_STOPS) === null,
  );
  const height = window.innerHeight;
  const near = (box: DOMRect): boolean => box.top < height * 1.5 && box.bottom > height * -0.5;
  let start = from.getBoundingClientRect();
  // From the page, the dialog or a region itself: into it, at what shows of it.
  const inside = stops.filter((el) => from.contains(el)).map((el) => ({ el, box: el.getBoundingClientRect() }));
  if (inside.length > 0 && sign > 0) return inside.find(({ box }) => box.bottom > Math.max(0, start.top) && near(box))?.el ?? null;

  // The player scrolled past the focused control: the way starts at the edge of what shows.
  if (!across && (sign > 0 ? start.bottom < 0 : start.top > height)) start = new DOMRect(start.left, sign > 0 ? 0 : height, start.width, 0);
  const along = (box: DOMRect): [number, number] => (across ? [box.left, box.right] : [box.top, box.bottom]);
  const beside = (box: DOMRect): [number, number] => (across ? [box.top, box.bottom] : [box.left, box.right]);
  const [a0, a1] = along(start);
  const [b0, b1] = beside(start);

  let best: HTMLElement | null = null;
  let bestScore = Infinity;
  for (const el of stops) {
    if (from.contains(el)) continue;
    // its first line: a link that wraps would count for the whole width of its paragraph
    const box = el.getClientRects()[0];
    const [c0, c1] = along(box);
    const [d0, d1] = beside(box);
    const gap = sign > 0 ? c0 - a1 : a0 - c1;
    // close by also counts out of view, as while the page still scrolls to a heading jumped to
    if (!across && !near(box) && gap > height / 2) continue;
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

/**
 * The dialog's or the page's box with more to read that way, when the browser would not scroll it: the focus is outside it,
 * or in a text field. On a page with several parts (the editor) only the part the focus is in.
 */
function unread(scope: HTMLElement, sign: 1 | -1): HTMLElement | null {
  const boxes = [scope, ...scope.querySelectorAll<HTMLElement>(scope === document.body ? ".screen-box" : "[tabindex]")].filter((el) => hasMore(el, sign) && isShown(el));
  const active = document.activeElement;
  const around = boxes.find((el) => el.contains(active));
  if (around !== undefined) return active !== null && isTextField(active) ? around : null;
  return scope === document.body || scope.matches("dialog, [role=dialog]") ? (boxes[0] ?? null) : null;
}

/** Acts on a key pressed in `scope`, the open dialog or the page. */
export function pageKeys(e: KeyboardEvent, scope: HTMLElement): void {
  if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
  const active = document.activeElement;
  // With the focus nowhere, or behind the dialog, the way starts at the whole of the page or the dialog.
  const from = active instanceof HTMLElement && active !== document.body && scope.contains(active) ? active : (scope.querySelector<HTMLElement>(".screen-box") ?? scope);
  let to: HTMLElement | null = null;
  if (e.key === "/") {
    if (isTextField(from)) return;
    to = Array.from(scope.querySelectorAll<HTMLElement>('[aria-keyshortcuts="/"]')).find(isShown) ?? null;
  } else if (e.shiftKey) {
    return;
  } else if (e.key === "Home" || e.key === "End") {
    to = listEnd(from, e.key === "End");
  } else {
    const arrow = ARROWS[e.key];
    if (arrow === undefined) return;
    if (active !== asked) asked = null;
    if (active instanceof HTMLElement && ownsArrow(active, arrow, e.repeat)) return;
    to = nearest(from, scope, arrow, arrow.across ? PASSED_ACROSS : PASSED);
    if (to === null && arrow.across && !e.repeat) to = nearest(from, scope, arrow, NEVER_ACROSS);
    if (to === null && !arrow.across) unread(scope, arrow.sign)?.focus({ preventScroll: true });
    // the browser would change these when there is nowhere to go on to
    if (to === null && from.matches("select, input[type=range]")) e.preventDefault();
  }
  if (to === null) return;
  e.preventDefault();
  to.focus();
}
