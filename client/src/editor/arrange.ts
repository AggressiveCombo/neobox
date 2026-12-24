// The "Arrange" group at the top of the selection: copy, turn, mirror, size, align, draw order, grouping and locking.
// Each button is one undo step on the controller.

import { h } from "../ui/dom";
import { icon, type IconName } from "../ui/icons";
import { iconButton } from "../ui/kit";
import type { EditorController } from "./controller";
import { numberInput, searchText, section, type Field } from "./fields";
import { getList, patchEntities } from "./model";
import { BODY, SPAWN, flag } from "./schema";

/** Fifteen degrees, the rotate handle's step. */
const TURN = Math.PI / 12;

const ALIGN = [
  ["left", "align-start-vertical", "Align left edges"],
  ["centerX", "align-center-vertical", "Align centres left to right"],
  ["right", "align-end-vertical", "Align right edges"],
  ["top", "align-start-horizontal", "Align top edges"],
  ["centerY", "align-center-horizontal", "Align centres top to bottom"],
  ["bottom", "align-end-horizontal", "Align bottom edges"],
] as const;

/** Where, icon, the words on the button and its full name. */
const ORDER = [
  ["front", "bring-to-front", "To front", "Bring to front"],
  ["forward", "arrow-up", "Forward", "Bring forward"],
  ["backward", "arrow-down", "Backward", "Send backward"],
  ["back", "send-to-back", "To back", "Send to back"],
] as const;

/** Arrange for the current selection; null when nothing in it can be moved (only joints, or no shape picked). */
export function arrangeSection(ctrl: EditorController): HTMLElement | null {
  const scope = ctrl.scope;
  const sel = ctrl.sel;
  if (scope ? scope.shapes.length === 0 : sel.every((r) => r.kind === "joint")) return null;
  const count = ctrl.selectionCount;
  const bodyRefs = scope ? [] : sel.filter((r) => r.kind === "body");

  const tool = (name: IconName, key: string, label: string, run: () => void): HTMLButtonElement => {
    const button = iconButton(name, label, run);
    button.dataset.key = `arrange:${key}`;
    return button;
  };
  const wide = (name: IconName, key: string, label: string, run: () => void): HTMLButtonElement =>
    h("button", { type: "button", "data-key": `arrange:${key}`, onclick: run }, icon(name, 18), label);

  /** A captioned row of buttons, found by its caption and its buttons' names. */
  const row = (caption: string, buttons: HTMLElement[], layout = "panel-buttons"): HTMLElement =>
    h(
      "div",
      { class: "panel-row", "data-search": searchText(caption, ...buttons.map((b) => b.getAttribute("aria-label") ?? b.textContent ?? "")) },
      h("p", { class: "panel-caption" }, caption),
      h("div", { class: layout, role: "group", "aria-label": caption }, buttons),
    );

  // A lone turret, capture zone or grapple point turns and flips onto itself: only copying does anything.
  const turns = scope !== null || count > 1 || sel.some((r) => r.kind === "body" || r.kind === "spawn");
  const copy = tool("copy-plus", "duplicate", "Duplicate (Ctrl+D)", () => ctrl.duplicateSelection());
  const rows: HTMLElement[] = [
    turns
      ? row("Copy, turn and flip", [
          copy,
          tool("rotate-ccw", "turn-left", "Turn left 15 degrees", () => ctrl.rotateSelection(-TURN)),
          tool("rotate-cw", "turn-right", "Turn right 15 degrees", () => ctrl.rotateSelection(TURN)),
          tool("flip-horizontal-2", "flip-x", "Flip left to right", () => ctrl.flipSelection("horizontal")),
          tool("flip-vertical-2", "flip-y", "Flip top to bottom", () => ctrl.flipSelection("vertical")),
        ])
      : row("Copy", [copy]),
  ];
  const teams = getList(ctrl.doc, "spawn").some((s) => flag(s, SPAWN.teamRed, false) || flag(s, SPAWN.teamBlue, false));
  if (teams && turns && !scope) {
    rows.push(row("Mirror a team side", [wide("arrow-left-right", "flip-teams", "Flip and swap teams", () => ctrl.flipSelection("horizontal", true))]));
  }

  const size = ctrl.selectionSize;
  if (size) {
    const input = (field: Field, value: number, apply: (v: number) => void): HTMLElement =>
      h("label", { class: "field" }, h("span", { class: "field-label" }, field.label), numberInput(field, value, apply, `arrange:${field.key}`));
    const sizeField = (key: string, label: string): Field => ({ key, label, kind: "num", step: 0.5, min: 0.1 });
    const inputs = size.round
      ? [input(sizeField("diameter", "Diameter"), size.w, (d) => ctrl.setSelectionSize(d, d))]
      : [
          input(sizeField("width", "Width"), size.w, (w) => ctrl.setSelectionSize(w, ctrl.selectionSize!.h)),
          input(sizeField("height", "Height"), size.h, (hh) => ctrl.setSelectionSize(ctrl.selectionSize!.w, hh)),
        ];
    rows.push(h("div", { class: "panel-pair", "data-search": "size width height diameter" }, inputs));
  }

  if (count >= 2) {
    rows.push(
      row(
        "Align",
        ALIGN.map(([edge, name, label]) => tool(name, `align-${edge}`, label, () => ctrl.alignSelection(edge))),
        "panel-align",
      ),
    );
  }
  if (count >= 3) {
    rows.push(
      row("Space evenly", [
        tool("align-horizontal-distribute-center", "distribute-x", "Space evenly left to right", () => ctrl.distributeSelection("horizontal")),
        tool("align-vertical-distribute-center", "distribute-y", "Space evenly top to bottom", () => ctrl.distributeSelection("vertical")),
      ]),
    );
  }
  if (scope || bodyRefs.length > 0) {
    // Arrows and stacked squares alone do not say which is which.
    rows.push(
      row(
        "Draw order",
        ORDER.map(([where, name, short, label]) => {
          const button = wide(name, `order-${where}`, short, () => ctrl.orderSelection(where));
          button.setAttribute("aria-label", label);
          button.title = label;
          return button;
        }),
        "panel-order",
      ),
    );
  }

  if (bodyRefs.length > 0) {
    const locked = bodyRefs.every((r) => flag(getList(ctrl.doc, "body")[r.i]!, BODY.editorLock, false));
    const buttons = [
      wide(locked ? "lock-open" : "lock", "lock", locked ? "Unlock" : "Lock", () =>
        ctrl.commit(patchEntities(ctrl.doc, bodyRefs, { [BODY.editorLock]: !locked })),
      ),
    ];
    if (ctrl.canGroup) buttons.push(wide("group", "group", "Group", () => ctrl.groupSelection()));
    if (ctrl.canUngroup) buttons.push(wide("ungroup", "ungroup", "Ungroup", () => ctrl.ungroupSelection()));
    const mergeable = bodyRefs.length === sel.length && bodyRefs.length > 1;
    if (mergeable) buttons.push(wide("combine", "merge", "Merge bodies", () => ctrl.mergeSelected()));
    rows.push(row("Lock and group", buttons));
    if (mergeable) rows.push(h("p", { class: "field-hint", "data-search": "merge bodies" }, "Merging keeps the settings of the body you selected first."));
  }

  return section("Arrange", "layers", rows);
}
