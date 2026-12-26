// The press under way, with a mouse button or a finger. The browser clicks what the press and the release have in common.
// A button that is rebuilt or moved in between gets no click, and a press that ends outside a dialog clicks the dialog
// itself.

/** How long after a finger lifts its click may still come; a mouse button's comes in the same task as the release. */
const TAP_CLICK_MS = 100;

let start: EventTarget | null = null;
let down = false;
let timer: number | undefined;
const waiting = new Set<() => void>();

function end(): void {
  down = false;
  const due = [...waiting];
  waiting.clear();
  for (const paint of due) paint();
}

function endAfter(ms: number): void {
  clearTimeout(timer);
  timer = window.setTimeout(end, ms);
}

window.addEventListener(
  "pointerdown",
  (e) => {
    clearTimeout(timer);
    start = e.target;
    down = e.button === 0;
  },
  { capture: true },
);
window.addEventListener("pointerup", (e) => endAfter(e.pointerType === "mouse" ? 0 : TAP_CLICK_MS), { capture: true });
window.addEventListener("pointercancel", end, { capture: true });
window.addEventListener("blur", end);
// Before the button's own listener: what the click changes shows at once, and what waited follows it.
window.addEventListener(
  "click",
  () => {
    down = false;
    endAfter(0);
  },
  { capture: true },
);

/** Where the latest press began. */
export function pressStart(): EventTarget | null {
  return start;
}

/** Runs `paint` now, or right after the click when a press is under way: for repaints the player did not ask for. */
export function afterPress(paint: () => void): void {
  if (down) waiting.add(paint);
  else paint();
}
