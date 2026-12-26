// The Objects tab: every object of the map with a search box, names, locking, hiding and grouping. Bodies are listed
// front to back and reordered by dragging their grip (Ctrl+[ and Ctrl+] do the same from the keyboard).

import { h } from "../ui/dom";
import { icon, type IconName } from "../ui/icons";
import { plural } from "../ui/map-list";
import type { EditorController } from "./controller";
import { drawOrder, getList, isCircle, type Kind, type Ref, sameRef, shapeOutline } from "./model";
import { BODY, CAP, JOINT, JOINT_KINDS, type Obj, SHAPE, asObj, flag, list, num, shapeColor } from "./schema";
import { zoneLetter } from "../frame";

/** Rows listed per kind before "Show more": thousands of rows would stall the panel. */
const PAGE = 100;

/** Within this many pixels of the list's top or bottom edge, a drag scrolls it. */
const EDGE = 40;

/** What a body looks like, from its shapes. */
export function bodyKind(body: Obj): { name: string; icon: IconName } {
  const shapes = list(body, BODY.shapes).map(asObj);
  // Pieces of one split outline read as one polygon.
  if (shapes.some((s) => flag(s, SHAPE.part, false))) return { name: "Polygon", icon: "pentagon" };
  const only = shapes.length === 1 ? shapes[0]! : null;
  if (!only) return { name: "Body", icon: "combine" };
  if (isCircle(only)) return { name: "Circle", icon: "circle" };
  const pts = shapeOutline(only);
  const box =
    pts.length === 4 &&
    pts.every((p, i) => {
      const q = pts[(i + 1) % 4]!;
      const r = pts[(i + 2) % 4]!;
      return Math.abs((q.x - p.x) * (r.x - q.x) + (q.y - p.y) * (r.y - q.y)) < 1e-3;
    });
  return box ? { name: "Box", icon: "square" } : { name: "Polygon", icon: "pentagon" };
}

const MARKER_LABELS: Record<Exclude<Kind, "body" | "joint">, { name: string; icon: IconName }> = {
  spawn: { name: "Spawn", icon: "flag" },
  turret: { name: "Turret", icon: "crosshair" },
  cap: { name: "Capture zone", icon: "target" },
  grapple: { name: "Grapple point", icon: "anchor" },
};

/** What a body is called until it is named, counted from 1 like the other kinds. */
export function defaultBodyName(body: Obj, i: number): string {
  return `${bodyKind(body).name} ${num(body, BODY.id, i) + 1}`;
}

/** An object's name and icon, as the list, the panel's heading and the body selects show it. A body has its own name. */
export function objectLabel(doc: Obj, ref: Ref): { text: string; icon: IconName } {
  const item = getList(doc, ref.kind)[ref.i] ?? {};
  if (ref.kind === "body") {
    const name = item[BODY.editorName];
    return { text: typeof name === "string" && name !== "" ? name : defaultBodyName(item, ref.i), icon: bodyKind(item).icon };
  }
  if (ref.kind === "joint") {
    const kind = JOINT_KINDS.find((k) => k.value === num(item, JOINT.kind, 0))?.label ?? "Spring";
    return { text: `${kind} joint ${ref.i + 1}`, icon: "link-2" };
  }
  const marker = MARKER_LABELS[ref.kind];
  const sequence = ref.kind === "cap" ? num(item, CAP.sequence, -1) : -1;
  return { text: `${marker.name} ${ref.i + 1}${sequence >= 0 ? ` (${zoneLetter(sequence)})` : ""}`, icon: marker.icon };
}

const SECTIONS: [Kind, string][] = [
  ["body", "Bodies, front first"],
  ["joint", "Joints"],
  ["spawn", "Spawns"],
  ["turret", "Turrets"],
  ["cap", "Capture zones"],
  ["grapple", "Grapple points"],
];

export interface ObjectsList {
  el: HTMLElement;
  /** Lists the controller's current map and selection. */
  render(): void;
}

export function createObjectsList(ctrl: EditorController): ObjectsList {
  const limits = new Map<Kind, number>();
  const search = h("input", { type: "search", placeholder: "Search objects", "aria-label": "Search objects", "data-key": "object-search" });
  const several = h("input", { type: "checkbox", role: "switch", "data-key": "select-several" });
  const listEl = h("div", { class: "object-sections" });
  const el = h(
    "div",
    { class: "inspector objects" },
    h("label", { class: "panel-filter" }, icon("search", 18), search),
    h("label", { class: "check" }, several, h("span", null, "Select several")),
    listEl,
  );
  search.addEventListener("input", () => {
    limits.clear();
    render();
  });

  function pick(ref: Ref, e: MouseEvent): void {
    if (!several.checked && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      ctrl.select([ref], true);
      return;
    }
    const sel = ctrl.sel;
    ctrl.select(sel.some((r) => sameRef(r, ref)) ? sel.filter((r) => !sameRef(r, ref)) : [...sel, ref]);
  }

  function row(doc: Obj, ref: Ref, label: { text: string; icon: IconName }, selected: boolean, draggable: boolean): HTMLElement {
    const item = getList(doc, ref.kind)[ref.i]!;
    const key = `${ref.kind}:${ref.i}`;
    const group = ref.kind === "body" ? num(item, BODY.editorGroup, 0) : 0;
    const shape = ref.kind === "body" ? list(item, BODY.shapes)[0] : undefined;
    let swatch: HTMLElement | null = null;
    if (shape) {
      swatch = h("span", { class: "object-swatch", "aria-hidden": "true" });
      swatch.style.background = shapeColor(asObj(shape));
    }
    const li = h(
      "li",
      { class: "object-row" },
      draggable ? grip(ref.i) : null,
      h(
        "button",
        { type: "button", class: "object-name", title: label.text, "aria-current": selected ? "true" : null, "data-key": `object:${key}`, onclick: (e: Event) => pick(ref, e as MouseEvent) },
        icon(label.icon, 16),
        swatch,
        h("span", { class: "object-text" }, label.text),
        group > 0 && h("span", { class: "object-tag" }, `Group ${group}`),
      ),
    );
    if (ref.kind !== "body") return li;
    const locked = flag(item, BODY.editorLock, false);
    const lock = h(
      "button",
      {
        type: "button",
        class: "icon object-toggle",
        "data-key": `lock:${key}`,
        "aria-label": `${locked ? "Unlock" : "Lock"} ${label.text}`,
        title: locked ? "Unlock" : "Lock: clicks on the canvas pass through it",
        onclick: () => ctrl.setLocked(ref.i, !locked),
      },
      icon(locked ? "lock" : "lock-open", 18),
    );
    // Hiding is not part of the map, so nothing else redraws this row: it updates itself.
    const eye = h("button", { type: "button", class: "icon object-toggle", "data-key": `hide:${key}` });
    const showHidden = (hidden: boolean): void => {
      li.classList.toggle("is-hidden", hidden);
      eye.setAttribute("aria-label", `${hidden ? "Show" : "Hide"} ${label.text}`);
      eye.title = hidden ? "Show" : "Hide in the editor";
      eye.replaceChildren(icon(hidden ? "eye-off" : "eye", 18));
    };
    showHidden(ctrl.isHidden(ref.i));
    eye.addEventListener("click", () => {
      const hidden = !ctrl.isHidden(ref.i);
      ctrl.setHidden(ref.i, hidden);
      showHidden(hidden);
    });
    li.append(lock, eye);
    return li;
  }

  /** Drags the body at `bodyIdx` to a new place in the front-to-back list; released where it was, nothing changes. */
  function grip(bodyIdx: number): HTMLElement {
    const handle = h("span", { class: "object-grip", title: "Drag to reorder", "aria-hidden": "true" }, icon("grip-vertical", 16));
    handle.addEventListener("pointerdown", (start) => {
      start.preventDefault();
      handle.setPointerCapture(start.pointerId);
      const own = handle.parentElement!;
      const rows = [...own.parentElement!.children].filter((c): c is HTMLElement => c.classList.contains("object-row"));
      const from = rows.indexOf(own);
      /** The row the dragged one would go before; rows.length is after the last. */
      let before = from;
      const mark = (): void => {
        rows.forEach((r, i) => {
          r.classList.toggle("drop-before", i === before && before !== from && before !== from + 1);
          r.classList.toggle("drop-after", before === rows.length && i === rows.length - 1 && from !== i);
        });
      };
      const drag = new AbortController();
      const end = (commit: boolean): void => {
        drag.abort();
        own.classList.remove("is-dragged");
        const to = before > from ? before - 1 : before;
        before = from;
        mark();
        // The front-to-back list starts at the front, so a row's position is its front rank.
        if (commit && to !== from) ctrl.moveInOrder(bodyIdx, to);
      };
      own.classList.add("is-dragged");
      handle.addEventListener(
        "pointermove",
        (e) => {
          const scroller = handle.closest(".editor-side-body");
          if (scroller) {
            const box = scroller.getBoundingClientRect();
            if (e.clientY < box.top + EDGE) scroller.scrollTop -= 12;
            else if (e.clientY > box.bottom - EDGE) scroller.scrollTop += 12;
          }
          const under = rows.findIndex((r) => {
            const box = r.getBoundingClientRect();
            return e.clientY < box.top + box.height / 2;
          });
          before = under < 0 ? rows.length : under;
          mark();
        },
        { signal: drag.signal },
      );
      handle.addEventListener("pointerup", () => end(true), { signal: drag.signal });
      handle.addEventListener("pointercancel", () => end(false), { signal: drag.signal });
    });
    return handle;
  }

  function render(): void {
    const doc = ctrl.doc;
    const q = search.value.trim().toLowerCase();
    const scope = ctrl.scope;
    const selected = new Set(ctrl.sel.map((r) => `${r.kind}:${r.i}`));
    if (scope) selected.add(`body:${scope.index}`);
    const sections: HTMLElement[] = [];
    let total = 0;
    for (const [kind, title] of SECTIONS) {
      const items = getList(doc, kind);
      total += items.length;
      // Front to back, the order the list shows bodies in; other kinds keep their map order. drawOrder's array is cached:
      // copy it before reversing.
      let order = kind === "body" ? [...drawOrder(items)].reverse() : items.map((_, i) => i);
      // Labels are only worked out for the rows shown, unless a search has to read them all.
      if (q !== "") order = order.filter((i) => objectLabel(doc, { kind, i }).text.toLowerCase().includes(q));
      if (order.length === 0) continue;
      const limit = limits.get(kind) ?? PAGE;
      const rows = order.slice(0, limit).map((i) => {
        const ref: Ref = { kind, i };
        return row(doc, ref, objectLabel(doc, ref), selected.has(`${kind}:${i}`), kind === "body" && q === "" && items.length > 1);
      });
      const more =
        order.length > limit &&
        h(
          "button",
          {
            type: "button",
            "data-key": `more:${kind}`,
            onclick: () => {
              limits.set(kind, limit + PAGE);
              render();
            },
          },
          `Show more (${order.length - limit} left)`,
        );
      sections.push(
        h(
          "section",
          { class: "panel-group" },
          h("h3", null, icon(kind === "body" ? "layers" : objectLabel(doc, { kind, i: order[0]! }).icon, 20), title),
          h("p", { class: "field-hint" }, plural(order.length, "object")),
          h("ul", { class: "object-list" }, rows),
          more,
        ),
      );
    }
    if (sections.length === 0) {
      sections.push(h("p", { class: "hint" }, total === 0 ? "Nothing here yet. Draw something on the canvas." : "No object matches."));
    }
    listEl.replaceChildren(...sections);
  }

  return { el, render };
}
