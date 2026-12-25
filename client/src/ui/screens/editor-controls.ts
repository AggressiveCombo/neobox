// The controls over the editor's canvas: paint, edit and zoom, and for touch the nudge arrows, Select more and the
// buttons that finish or undo a shape being drawn. On narrow screens the paint inputs sit in a panel behind one button;
// on phones zoom moves to the canvas edge (editor.css).

import type { EditorController } from "../../editor/controller";
import { colorHex, hexColor } from "../../editor/schema";
import { h, setHidden, setText } from "../dom";
import { icon, type IconName } from "../icons";
import { iconButton, uid } from "../kit";

/** Writes only a changed value, as `setText` does: the chrome refreshes on every selection change. */
export function setAttr(el: Element, name: string, value: string): void {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}
export function setDisabled(el: HTMLButtonElement, off: boolean): void {
  if (el.disabled !== off) el.disabled = off;
}

/** An edit button. Fingers have no tooltip, so on touch screens it also shows a short word (editor.css). */
function editButton(name: IconName, label: string, short: string, run: () => void, className = ""): HTMLButtonElement {
  const button = iconButton(name, label, run, className);
  button.append(h("span", { class: "editor-btn-label" }, short));
  return button;
}

/** `toggle` opens and closes `panel`; a press outside, Escape or the returned function closes it. */
function popup(toggle: HTMLButtonElement, panel: HTMLElement): () => void {
  let open: AbortController | null = null;
  const id = uid("editor-popup");
  panel.id = id;
  toggle.setAttribute("aria-controls", id);
  const show = (on: boolean): void => {
    panel.dataset.open = String(on);
    toggle.setAttribute("aria-expanded", String(on));
  };
  const close = (): void => {
    open?.abort();
    open = null;
    // Focus in the panel would be lost with it (and a dialog opened from here would have nowhere to return to).
    if (panel.contains(document.activeElement)) toggle.focus();
    show(false);
  };
  show(false);
  toggle.addEventListener("click", () => {
    if (open) {
      close();
      return;
    }
    open = new AbortController();
    show(true);
    const { signal } = open;
    document.addEventListener(
      "pointerdown",
      (e) => {
        if (!panel.contains(e.target as Node) && !toggle.contains(e.target as Node)) close();
      },
      { capture: true, signal },
    );
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        close();
      },
      { capture: true, signal },
    );
  });
  return close;
}

export interface CanvasControls {
  /** Appended to the canvas viewport. */
  readonly nodes: HTMLElement[];
  refresh(): void;
  destroy(): void;
}

export function canvasControls(ctrl: EditorController): CanvasControls {
  const fill = h("input", { type: "color", class: "editor-colour", title: "Fill colour", "aria-label": "Fill colour" });
  fill.addEventListener("input", () => ctrl.setFillColour(hexColor(fill.value)));
  const stroke = h("input", { type: "color", class: "editor-colour", title: "Outline colour", "aria-label": "Outline colour" });
  stroke.addEventListener("input", () => ctrl.setStrokeColour(hexColor(stroke.value)));
  // Outline width in the original's reference pixels: 0 draws no outline.
  const width = h("input", {
    type: "number",
    class: "editor-stroke-width",
    min: 0,
    max: 50,
    step: 0.5,
    title: "Outline width (0 = none)",
    "aria-label": "Outline width",
  });
  width.addEventListener("change", () => ctrl.setStrokeWidth(Math.min(50, Math.max(0, Number(width.value) || 0))));
  const paintItem = (label: string, input: HTMLInputElement): HTMLElement =>
    h("label", { class: "editor-paint-item" }, h("span", null, label), input);
  const paintPanel = h("div", { class: "editor-paint" }, paintItem("Fill", fill), paintItem("Outline", stroke), paintItem("Width", width));
  const paintToggle = editButton("palette", "Paint", "Paint", () => {}, "editor-paint-toggle");
  const closePaint = popup(paintToggle, paintPanel);

  const selectMore = editButton("square-plus", "Select more", "More", () => ctrl.setSelectMore(!ctrl.selectMore), "editor-select-more");
  const copy = editButton("copy", "Copy (Ctrl+C)", "Copy", () => ctrl.copySelection());
  const cut = editButton("scissors", "Cut (Ctrl+X)", "Cut", () => ctrl.cutSelection());
  const paste = editButton("clipboard", "Paste (Ctrl+V)", "Paste", () => void ctrl.pasteSelection());
  const merge = editButton("combine", "Merge bodies", "Merge", () => ctrl.mergeSelected());
  const remove = editButton("trash-2", "Delete", "Delete", () => ctrl.removeSelection());

  // The zoom level opens the views to jump to.
  const zoomLevel = h("button", { type: "button", class: "editor-zoom-level num", title: "Zoom" });
  const zoomMenu = h("div", { class: "editor-zoom-menu", role: "group", "aria-label": "Zoom to" });
  const closeZoom = popup(zoomLevel, zoomMenu);
  const zoomItem = (name: IconName, label: string, to: "game" | "all" | "selection", keys: string): HTMLButtonElement =>
    h(
      "button",
      {
        type: "button",
        title: `${label} (${keys})`,
        onclick: () => {
          closeZoom();
          ctrl.zoomTo(to);
        },
      },
      icon(name, 18),
      label,
    );
  const zoomSelection = zoomItem("target", "Selection", "selection", "Shift+2");
  zoomMenu.append(zoomItem("play", "Game view", "game", "Shift+0"), zoomItem("maximize", "Whole map", "all", "Shift+1"), zoomSelection);

  const nudge = h(
    "div",
    { class: "editor-cluster editor-nudge", role: "group", "aria-label": "Nudge the selection", hidden: true },
    iconButton("chevron-left", "Nudge left", () => ctrl.nudge(-1, 0)),
    iconButton("chevron-up", "Nudge up", () => ctrl.nudge(0, -1)),
    iconButton("chevron-down", "Nudge down", () => ctrl.nudge(0, 1)),
    iconButton("chevron-right", "Nudge right", () => ctrl.nudge(1, 0)),
  );

  const float = h(
    "div",
    { class: "editor-float" },
    nudge,
    h("div", { class: "editor-cluster editor-edit", role: "group", "aria-label": "Edit" }, paintPanel, paintToggle, selectMore, copy, cut, paste, merge, remove),
    h(
      "div",
      { class: "editor-cluster editor-view", role: "group", "aria-label": "View" },
      iconButton("zoom-out", "Zoom out", () => ctrl.zoomBy(0.8)),
      zoomLevel,
      iconButton("zoom-in", "Zoom in", () => ctrl.zoomBy(1.25)),
      zoomMenu,
    ),
  );

  const coarse = matchMedia("(pointer: coarse)");

  const undoPoint = h("button", { type: "button", onclick: () => ctrl.undoPoint() }, icon("undo-2", 18), "Undo point");
  const finish = h("button", { type: "button", class: "primary", onclick: () => ctrl.finishDrawing() }, icon("check", 18), "Finish");
  const cancel = h("button", { type: "button", onclick: () => ctrl.cancelDrawing() }, icon("x", 18), "Cancel");
  // Box, circle and joint need one more tap and have nothing to undo or finish: they get the instruction instead.
  const next = h("span", { class: "editor-next" });
  const drawing = h("div", { class: "editor-drawing", role: "group", "aria-label": "Drawing", hidden: true }, next, undoPoint, finish, cancel);

  /** Shows the value unless the field is being edited. */
  const show = (input: HTMLInputElement, value: string): void => {
    if (document.activeElement !== input && input.value !== value) input.value = value;
  };

  function refresh(): void {
    // Selecting a shape picks up its colours.
    show(fill, colorHex(ctrl.fillColour));
    show(stroke, colorHex(ctrl.strokeColour));
    show(width, String(ctrl.strokeWidth));
    setAttr(selectMore, "aria-pressed", String(ctrl.selectMore));
    const selected = ctrl.hasSelection;
    setDisabled(copy, !selected);
    setDisabled(cut, !selected);
    setDisabled(paste, !ctrl.hasClipboard);
    setDisabled(merge, ctrl.sel.filter((r) => r.kind === "body").length < 2);
    setDisabled(remove, !selected);
    const level = `${Math.round(ctrl.zoomPercent)}%`;
    setText(zoomLevel, level);
    setAttr(zoomLevel, "aria-label", `Zoom, ${level}`);
    setDisabled(zoomSelection, !selected);
    const shape = ctrl.drawing;
    setHidden(drawing, !shape);
    if (shape) {
      setHidden(next, !shape.next);
      setHidden(undoPoint, !!shape.next);
      setHidden(finish, !!shape.next);
      setText(next, shape.next ?? "");
      setDisabled(finish, !shape.canFinish);
    }
    setHidden(nudge, !(coarse.matches && selected && !shape && ctrl.tool === "select"));
  }

  return {
    nodes: [float, drawing],
    refresh,
    destroy() {
      closePaint();
      closeZoom();
    },
  };
}
