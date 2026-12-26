// The editor's side panel: a Selection tab (the map settings while nothing is selected) and an Objects tab listing
// everything in the map. It redraws in a later task after the map or the selection changes, keeping focus, open groups
// and the filter.

import { h } from "../ui/dom";
import { icon, type IconName } from "../ui/icons";
import { tabKeys } from "../ui/kit";
import type { EditorController } from "./controller";
import type { PanelState } from "./fields";
import { renderInspector, SHAPE_PAGE } from "./inspector";
import { createObjectsList } from "./objects";
import type { Obj } from "./schema";
import "./panel.css";

type Tab = "selection" | "objects";

export interface Panel {
  /** The tab strip, for the panel's head. */
  tabs: HTMLElement;
  /** The scrolling content. */
  body: HTMLElement;
  /** Call after every change of the map, the selection or the body being edited. */
  refresh(): void;
}

export function createPanel(ctrl: EditorController): Panel {
  const state: PanelState = { folds: new Map(), filter: "", shapeLimit: SHAPE_PAGE };
  const objects = createObjectsList(ctrl);
  // focusable, so that the arrow keys scroll it (page-keys.ts)
  const body = h("div", { class: "editor-side-body", role: "tabpanel", tabindex: "-1" });
  let tab: Tab = "selection";
  /** What the body shows: the map and the selection (null before the first draw and after a tab change). */
  let shownDoc: Obj | null = null;
  let shownSel = "";
  let timer = 0;
  /** A pointer is down in the body. */
  let pressed = false;

  const tabButton = (value: Tab, glyph: IconName, label: HTMLElement): HTMLButtonElement =>
    h("button", { type: "button", class: "tab", role: "tab", "aria-selected": String(value === tab), onclick: () => show(value) }, icon(glyph, 16), label);
  const selectionLabel = h("span", null, "Map settings");
  const selectionTab = tabButton("selection", "sliders-horizontal", selectionLabel);
  const objectsTab = tabButton("objects", "layers", h("span", null, "Objects"));
  const tabs = h("div", { class: "tabs panel-tabs", role: "tablist", "aria-label": "Inspector" }, selectionTab, objectsTab);
  tabKeys(tabs);

  function show(next: Tab): void {
    tab = next;
    selectionTab.setAttribute("aria-selected", String(tab === "selection"));
    objectsTab.setAttribute("aria-selected", String(tab === "objects"));
    shownDoc = null;
    shownSel = "";
    body.scrollTop = 0;
    rebuild();
  }

  const selectionKey = (): string => JSON.stringify([ctrl.sel, ctrl.scope]);

  // The redraw waits for a later task: redrawing inside a press would dirty the page ahead of the press's hit test,
  // which forces a full style and layout.
  function schedule(): void {
    if (!timer) timer = window.setTimeout(rebuild, 0);
  }

  function release(): void {
    pressed = false;
    schedule();
  }
  body.addEventListener("pointerdown", () => {
    pressed = true;
    const press = new AbortController();
    const done = (): void => {
      press.abort();
      release();
    };
    window.addEventListener("pointerup", done, { signal: press.signal });
    window.addEventListener("pointercancel", done, { signal: press.signal });
  });
  // A select's popup swallows the release of the press that opened it.
  body.addEventListener("change", (e) => {
    if (e.target instanceof HTMLSelectElement) release();
  });

  function rebuild(): void {
    timer = 0;
    // A gesture notifies again when it ends. A press in the panel must land on what was under it: redraw after it.
    if (ctrl.dragging || pressed) return;
    const key = selectionKey();
    if (ctrl.doc === shownDoc && key === shownSel) return;
    const sameSel = key === shownSel;
    const focused = document.activeElement;
    const held = focused instanceof HTMLElement && body.contains(focused) ? focused : null;
    // Some colour pickers report every change while open; replacing their input would close them.
    if (sameSel && held instanceof HTMLInputElement && held.type === "color") {
      held.addEventListener("blur", schedule, { once: true });
      return;
    }
    // A focused field may hold text that commits on blur: commit it before its input is replaced.
    held?.blur();
    shownDoc = ctrl.doc;
    shownSel = selectionKey();
    if (!sameSel) {
      state.shapeLimit = SHAPE_PAGE;
      for (const id of state.folds.keys()) if (id.startsWith("shape:") || id.startsWith("points:")) state.folds.delete(id);
    }
    if (tab === "objects") {
      if (body.firstChild !== objects.el) body.replaceChildren(objects.el);
      objects.render();
    } else {
      body.replaceChildren(renderInspector(ctrl, state));
      if (!sameSel) body.scrollTop = 0;
    }
    // Give the keyboard its place back. After the selection changed only a button keeps it: a field would edit another object.
    const id = held?.dataset.key;
    if (!id || !(sameSel || tab === "objects" || held instanceof HTMLButtonElement)) return;
    const next = body.querySelector<HTMLElement>(`[data-key="${CSS.escape(id)}"]`);
    next?.focus({ preventScroll: true });
    // Tabbing into a field selects its text, so typing replaces it; keep that after the redraw.
    if (next instanceof HTMLInputElement && (next.type === "number" || next.type === "text")) next.select();
  }

  function refresh(): void {
    const label = ctrl.sel.length > 0 || ctrl.scope ? "Selection" : "Map settings";
    if (selectionLabel.textContent !== label) selectionLabel.textContent = label;
    if (ctrl.dragging || (ctrl.doc === shownDoc && selectionKey() === shownSel)) return;
    // The first content waits for the frame that draws the map.
    if (body.firstChild) schedule();
    else requestAnimationFrame(schedule);
  }

  return { tabs, body, refresh };
}
