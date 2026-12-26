// The mouse press under way. The browser clicks what the press and the release have in common. A button that is rebuilt or
// moved in between gets no click, and a press that ends outside a dialog clicks the dialog itself.

let start: EventTarget | null = null;
let down = false;
const waiting = new Set<() => void>();

function flush(): void {
  if (down) return;
  const due = [...waiting];
  waiting.clear();
  for (const run of due) run();
}

/** The click comes in the same task as the release: what it changes shows at once, what waited follows it. */
function release(): void {
  down = false;
  if (waiting.size > 0) setTimeout(flush);
}

window.addEventListener(
  "pointerdown",
  (e) => {
    start = e.target;
    // a finger has no such gap: the browser sends its press, release and click together, after it lifts
    down = e.button === 0 && e.pointerType !== "touch";
  },
  { capture: true },
);
window.addEventListener("pointerup", release, { capture: true });
window.addEventListener("pointercancel", release, { capture: true });
window.addEventListener("blur", release);

/** Where the latest press began. */
export function pressStart(): EventTarget | null {
  return start;
}

/** Runs `paint` now, or right after the click when the mouse button is down: for repaints the player did not ask for. */
export function afterPress(paint: () => void): void {
  if (down) waiting.add(paint);
  else paint();
}
