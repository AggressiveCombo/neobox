// Short transient messages stacked in a host element. Each toast removes itself
// after TOAST_MS; evicting the oldest one clears its timer so none are left behind.
// Toasts float over the page and never resize it. While any shows, the bottom bars
// and controls in CLEAR_SELECTOR are measured and the stack is raised above them
// (--toast-clear, style.css), so a toast does not cover them.

import { h } from "./dom";
import { icon } from "./icons";

const MAX_TOASTS = 4;
const TOAST_MS = 3500;
const LEAVE_MS = 160;
/** Bottom bars and controls a toast must sit above: the editor's hint row, floating button groups and the portrait phone's tool bar, the replay dock, Practice's Start footer, the match's touch controls. The room's dock has its own rule (room.css): it can appear after the toast. */
const CLEAR_SELECTOR = ".editor-foot, .editor-float .editor-cluster, .editor-drawing, .editor-tools, .replay-dock, .practice-actions, .hud-stick, .hud-actions";

const timers = new WeakMap<HTMLElement, number>();

/**
 * The host is a manual popover: a shown popover sits in the top layer, so each toast re-shows it on top of any open
 * modal <dialog> (which would otherwise hide the toast). Browsers without the Popover API keep the plain z-index stack.
 */
function raise(host: HTMLElement): void {
  if (!("showPopover" in host)) return;
  if (host.matches(":popover-open")) host.hidePopover();
  host.showPopover();
}

export function showToast(host: HTMLElement, text: string, kind: "info" | "error"): void {
  raise(host);
  // The same message already on screen: restart its timer instead of stacking a copy.
  for (const el of host.children) {
    if (el instanceof HTMLElement && el.textContent === text && el.classList.contains(`toast-${kind}`) && !el.classList.contains("is-leaving")) {
      dismiss(host, el);
      break;
    }
  }
  while (host.childElementCount >= MAX_TOASTS) {
    const oldest = host.firstElementChild;
    if (!(oldest instanceof HTMLElement)) break;
    dismiss(host, oldest);
  }
  const el = h(
    "div",
    { class: `toast toast-${kind}`, role: kind === "error" ? "alert" : "status" },
    icon(kind === "error" ? "triangle-alert" : "info", 18),
    text,
  );
  host.appendChild(el);
  timers.set(el, window.setTimeout(() => leave(host, el), TOAST_MS));
  sync(host);
}

/** Timed out: fade down, then go. */
function leave(host: HTMLElement, el: HTMLElement): void {
  timers.delete(el);
  el.classList.add("is-leaving");
  window.setTimeout(() => {
    el.remove();
    sync(host);
  }, LEAVE_MS);
}

function dismiss(host: HTMLElement, el: HTMLElement): void {
  const timer = timers.get(el);
  if (timer !== undefined) window.clearTimeout(timer);
  timers.delete(el);
  el.remove();
  sync(host);
}

/** Publishes the bottom clearance while toasts show, re-measuring only when toasts change or the window resizes. */
let resizeBound = false;

function sync(host: HTMLElement): void {
  if (!resizeBound) {
    resizeBound = true;
    window.addEventListener("resize", () => sync(host));
  }
  const doc = host.ownerDocument;
  if (host.childElementCount > 0) doc.documentElement.style.setProperty("--toast-clear", `${clearance(doc)}px`);
  else doc.documentElement.style.removeProperty("--toast-clear");
}

/** Height from the bottom of the viewport to the top of the highest bottom-anchored bar or control. */
function clearance(doc: Document): number {
  const bottom = window.innerHeight * 0.75;
  let px = 0;
  for (const el of doc.querySelectorAll<HTMLElement>(CLEAR_SELECTOR)) {
    const r = el.getBoundingClientRect();
    // A side rail ends at the bottom too, but clearing it would lift the toast to the top of the screen.
    if (r.height === 0 || r.height > window.innerHeight / 2 || r.bottom < bottom || getComputedStyle(el).visibility === "hidden") continue;
    px = Math.max(px, Math.ceil(window.innerHeight - r.top));
  }
  return px;
}
