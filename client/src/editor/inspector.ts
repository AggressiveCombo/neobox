// The Selection tab of the side panel: the selected object's name, Arrange, its fields (or the map settings when
// nothing is selected) and Delete. Every change is one undoable commit on the controller.

import { h } from "../ui/dom";
import { icon, type IconName } from "../ui/icons";
import { plural } from "../ui/map-list";
import { arrangeSection } from "./arrange";
import type { EditorController } from "./controller";
import { applyFilter, fieldGroups, fieldList, fieldRow, fold, numberInput, readField, section, stored, type Field, type Option, type PanelState, type Value } from "./fields";
import {
  BODY_POSITION,
  BODY_RARE,
  BODY_SURFACE,
  CAP_GROUPS,
  GRAPPLE_GROUPS,
  JOINT_OPTIONS,
  JOINT_SPRING,
  MAP_GROUPS,
  SHAPE_MORE,
  SPAWN_GROUPS,
  TURRET_GROUPS,
  motorGroup,
  shapeFields,
} from "./inspector-fields";
import {
  type BodyScope,
  getList,
  isCircle,
  jointBody,
  jointPoint,
  type Kind,
  patchEntities,
  patchEntity,
  patchShape,
  patchShapes,
  type Ref,
  setBodiesColour,
  setJointAnchor,
  setJointBody,
  setJointKind,
  setParallax,
  setCorner,
  setShapeColor,
  setShapeStrokeColour,
  shapeOutline,
} from "./model";
import { bodyKind, defaultBodyName, objectLabel } from "./objects";
import {
  BODY,
  BODY_DEFAULTS,
  CAP_DEFAULTS,
  GRAPPLE_DEFAULTS,
  JOINT,
  JOINT_DEFAULTS,
  MAP,
  type Obj,
  SETTINGS_DEFAULTS,
  SHAPE,
  SHAPE_DEFAULTS,
  SPAWN,
  SPAWN_DEFAULTS,
  TURRET_DEFAULTS,
  asObj,
  flag,
  flatPoints,
  list,
  num,
  withField,
} from "./schema";

/** Shapes of one body listed at first, and by each "Show more". */
export const SHAPE_PAGE = 50;

/** A map edit: takes the current map and returns the next one. */
type Edit = (doc: Obj) => Obj;
/** Fields commit edits, not maps: an edit runs at commit time against the map then, so a commit after another edit keeps that edit. */
type Commit = (edit: Edit) => void;

/** Below this many rows the filter would be noise. */
const FILTER_ROWS = 8;

const MARKER_FIELDS = {
  spawn: [SPAWN_GROUPS, SPAWN_DEFAULTS],
  turret: [TURRET_GROUPS, TURRET_DEFAULTS],
  grapple: [GRAPPLE_GROUPS, GRAPPLE_DEFAULTS],
  cap: [CAP_GROUPS, CAP_DEFAULTS],
} as const;

const KIND_ICONS: Record<Exclude<Kind, "body">, IconName> = { joint: "link-2", spawn: "flag", turret: "crosshair", grapple: "anchor", cap: "target" };

/** One and several of a kind, for counts. */
const KIND_WORDS: Record<Kind, readonly [string, string]> = {
  body: ["body", "bodies"],
  joint: ["joint", "joints"],
  spawn: ["spawn", "spawns"],
  turret: ["turret", "turrets"],
  grapple: ["grapple point", "grapple points"],
  cap: ["capture zone", "capture zones"],
};

function counted(kind: Kind, n: number): string {
  return `${n} ${KIND_WORDS[kind][n === 1 ? 0 : 1]}`;
}

/** The words that find a folded shape in the filter: its rows are built only when it is opened. */
const SHAPE_SEARCH = "shape colour outline width radius scenery offset z index points own density friction bounce";

/** The Selection tab for the controller's current selection. */
export function renderInspector(ctrl: EditorController, state: PanelState): HTMLElement {
  const doc = ctrl.doc;
  const commit: Commit = (edit) => ctrl.commit(edit(ctrl.doc));
  const scope = ctrl.scope;
  const scoped = scope && getList(doc, "body")[scope.index];
  if (scope && scoped) return scopeContent(ctrl, state, commit, scope, scoped);
  const sel = ctrl.sel;
  if (sel.length > 1) return multiContent(ctrl, state, commit, sel);
  const ref = sel[0];
  const item = ref && getList(doc, ref.kind)[ref.i];
  if (!ref || !item) return mapContent(doc, state, commit);
  if (ref.kind === "body") return bodyContent(ctrl, state, commit, ref, item);
  if (ref.kind === "joint") return jointContent(ctrl, state, commit, ref, item);
  const label = objectLabel(doc, ref);
  const set = (f: Field, v: Value): void => commit((d) => patchEntity(d, ref, { [f.key]: stored(f, v) }));
  const note =
    ref.kind === "grapple"
      ? "Grapple points do nothing in the game. Maps keep them."
      : ref.kind === "spawn" && !flag(item, SPAWN.teamFreeForAll, true) && !flag(item, SPAWN.teamRed, false) && !flag(item, SPAWN.teamBlue, false)
        ? "No team is ticked. This spawn is used only in team modes, and only when a team has no spawn of its own."
        : null;
  const [groups, defaults] = MARKER_FIELDS[ref.kind];
  return layout(state, { icon: label.icon, text: label.text, sub: note }, [arrangeSection(ctrl), ...fieldGroups(groups, [item], defaults, state, set), deleteRow(ctrl)]);
}

/** The heading, the filter (on long panels) and the parts below it. */
function layout(state: PanelState, title: { icon: IconName; text: string; sub?: string | null }, parts: (HTMLElement | null)[]): HTMLElement {
  const search = h("input", {
    type: "search",
    placeholder: "Find a setting",
    "aria-label": "Find a setting",
    value: state.filter,
    "data-key": "filter",
  });
  const filter = h("label", { class: "panel-filter" }, icon("search", 18), search);
  const root = h(
    "div",
    { class: "inspector" },
    h("h2", { class: "inspector-title" }, icon(title.icon, 20), h("span", null, title.text)),
    title.sub && h("p", { class: "hint" }, title.sub),
    filter,
    parts,
    h("p", { class: "hint panel-nomatch", hidden: true }, "No setting matches."),
  );
  search.addEventListener("input", () => {
    state.filter = search.value;
    applyFilter(root, state);
  });
  filter.hidden = root.querySelectorAll("[data-search]").length <= FILTER_ROWS;
  if (filter.hidden) state.filter = "";
  applyFilter(root, state);
  return root;
}

function deleteRow(ctrl: EditorController): HTMLElement {
  return h(
    "div",
    { class: "panel-danger", "data-unfiltered": "" },
    h("button", { type: "button", class: "danger", "data-key": "delete", onclick: () => ctrl.removeSelection() }, icon("trash-2", 18), "Delete"),
  );
}

/** Map-wide settings, shown when nothing is selected. */
function mapContent(doc: Obj, state: PanelState, commit: Commit): HTMLElement {
  const set = (f: Field, v: Value): void =>
    commit((d) => ({ ...d, [MAP.settings]: withField(asObj(d[MAP.settings]), f.key, stored(f, v), SETTINGS_DEFAULTS) }));
  return layout(
    state,
    { icon: "map", text: "Map", sub: `${counted("body", getList(doc, "body").length)}, ${counted("joint", getList(doc, "joint").length)}.` },
    fieldGroups(MAP_GROUPS, [asObj(doc[MAP.settings])], SETTINGS_DEFAULTS, state, set),
  );
}

/** Sets a body field on the bodies at `refs`; parallax also moves them so they stay where they are drawn. */
function setBodyField(commit: Commit, refs: readonly Ref[]): (f: Field, v: Value) => void {
  return (f, v) =>
    commit((d) =>
      f.key === BODY.parallax ? setParallax(d, refs.map((r) => r.i), Number(stored(f, v))) : patchEntities(d, refs, { [f.key]: stored(f, v) }),
    );
}

function bodyContent(ctrl: EditorController, state: PanelState, commit: Commit, ref: Ref, body: Obj): HTMLElement {
  const doc = ctrl.doc;
  const kind = bodyKind(body);
  const fallback = defaultBodyName(body, ref.i);
  const name = typeof body[BODY.editorName] === "string" ? (body[BODY.editorName] as string) : "";
  const set = setBodyField(commit, [ref]);
  const nameRow = h(
    "label",
    { class: "field", "data-unfiltered": "" },
    h("span", { class: "field-label" }, "Name"),
    h("input", {
      type: "text",
      maxlength: 40,
      value: name,
      placeholder: fallback,
      "data-key": "name",
      onchange: (e: Event) => commit((d) => patchEntity(d, ref, { [BODY.editorName]: (e.target as HTMLInputElement).value.trim() })),
    }),
  );
  const locked = flag(body, BODY.editorLock, false);
  return layout(
    state,
    { icon: kind.icon, text: objectLabel(doc, ref).text, sub: locked ? "Locked: clicks on the canvas pass through it." : name ? fallback : null },
    [
      nameRow,
      arrangeSection(ctrl),
      ...fieldGroups([BODY_POSITION, BODY_SURFACE], [body], BODY_DEFAULTS, state, set),
      shapesSection(state, commit, ref.i, body),
      ...fieldGroups(BODY_RARE, [body], BODY_DEFAULTS, state, set),
      deleteRow(ctrl),
    ],
  );
}

/** Bulk editing when several objects are selected. */
function multiContent(ctrl: EditorController, state: PanelState, commit: Commit, sel: readonly Ref[]): HTMLElement {
  const doc = ctrl.doc;
  const kinds = new Map<Kind, number>();
  for (const r of sel) kinds.set(r.kind, (kinds.get(r.kind) ?? 0) + 1);
  const only = kinds.size === 1 ? sel[0]!.kind : null;
  const bodyRefs = sel.filter((r) => r.kind === "body");
  const items = (refs: readonly Ref[]): Obj[] => refs.map((r) => getList(doc, r.kind)[r.i]!);
  const set = (f: Field, v: Value): void => commit((d) => patchEntities(d, sel, { [f.key]: stored(f, v) }));

  let fields: HTMLElement[] = [];
  if (bodyRefs.length > 0) {
    const bodies = items(bodyRefs);
    const colours = bodies.flatMap((b) => list(b, BODY.shapes).map((s) => num(asObj(s), SHAPE.color, Number(SHAPE_DEFAULTS[SHAPE.color]))));
    const colourRow = fieldRow(
      { key: SHAPE.color, label: "Shape colour", kind: "colour" },
      colours[0] ?? Number(SHAPE_DEFAULTS[SHAPE.color]),
      (v) => commit((d) => setBodiesColour(d, bodyRefs.map((r) => r.i), Number(v))),
      "colour",
      colours.some((c) => c !== colours[0]),
    );
    colourRow.dataset.search = "shape colour";
    fields = [
      section("Shapes", "pentagon", colourRow),
      ...fieldGroups([BODY_POSITION, BODY_SURFACE, ...BODY_RARE], bodies, BODY_DEFAULTS, state, setBodyField(commit, bodyRefs)),
    ];
  } else if (only === "joint") {
    fields = jointFields(state, commit, sel, items(sel));
  } else if (only && only !== "body") {
    const [groups, defaults] = MARKER_FIELDS[only as Exclude<Kind, "body" | "joint">];
    fields = fieldGroups(groups, items(sel), defaults, state, set);
  }

  let sub = "Changes apply to all of them.";
  if (!only) {
    sub = [...kinds].map(([k, n]) => counted(k, n)).join(", ") + ".";
    if (bodyRefs.length > 0) sub += " The settings below change the bodies.";
  }
  const glyph: IconName = only && only !== "body" ? KIND_ICONS[only] : "layers";
  return layout(state, { icon: glyph, text: `${sel.length} selected`, sub }, [arrangeSection(ctrl), ...fields, deleteRow(ctrl)]);
}

/** Kind, behaviour, spring and motor of one joint or several. */
function jointFields(state: PanelState, commit: Commit, refs: readonly Ref[], joints: readonly Obj[]): HTMLElement[] {
  const kinds = joints.map((j) => num(j, JOINT.kind, 0));
  const kind = kinds.every((k) => k === kinds[0]) ? kinds[0]! : null;
  const set = (f: Field, v: Value): void =>
    commit((d) =>
      f.key === JOINT.kind ? refs.reduce((acc, r) => setJointKind(acc, r.i, Number(v)), d) : patchEntities(d, refs, { [f.key]: stored(f, v) }),
    );
  return fieldGroups([JOINT_OPTIONS, JOINT_SPRING, motorGroup(kind ?? 2)], joints, JOINT_DEFAULTS, state, set);
}

function jointContent(ctrl: EditorController, state: PanelState, commit: Commit, ref: Ref, joint: Obj): HTMLElement {
  const doc = ctrl.doc;
  const kind = num(joint, JOINT.kind, 0);
  const bodyA = jointBody(joint, "a");
  const bodyB = jointBody(joint, "b");
  const bodies: Option[] = getList(doc, "body").map((b, i) => ({ value: num(b, BODY.id, -1), label: objectLabel(doc, { kind: "body", i }).text }));
  const bodyName = (id: number): string => (id < 0 ? "the ground" : (bodies.find((o) => o.value === id)?.label ?? `body ${id}`));
  const bodySelect = (end: "a" | "b", label: string, value: number, options: Option[], help: string): HTMLElement => {
    const row = fieldRow(
      { key: `body-${end}`, label, kind: "select", options, help },
      value,
      (v) => commit((d) => setJointBody(d, ref.i, end, Number(v))),
      `joint-body-${end}`,
    );
    row.dataset.search = `${label} ${help}`.toLowerCase();
    return row;
  };
  // A joint needs a moving body (end B); the other end is another body or the ground. A slider always runs on the ground.
  const ground: Option = { value: -1, label: "Ground" };
  const moving = bodies.filter((o) => o.value !== bodyA);
  const connection = section(
    "Connection",
    "link",
    // An imported joint can have the ground as its moving end; the game then makes no joint.
    bodySelect("b", "Body", bodyB, bodyB < 0 ? [ground, ...moving] : moving, "The body this joint moves."),
    kind === 2 ? null : bodySelect("a", "Connected to", bodyA, [ground, ...bodies.filter((o) => o.value !== bodyB)], "What it hangs on."),
  );
  const anchors = (end: "a" | "b" | "axis", label: string): HTMLElement[] => {
    const at = jointPoint(doc, joint, end);
    const fields: Field[] = [
      { key: "x", label: `${label} X`, kind: "num", step: 0.5, half: true },
      { key: "y", label: `${label} Y`, kind: "num", step: 0.5, half: true },
    ];
    return fieldList(fields, (f) =>
      fieldRow(
        f,
        Math.round(at[f.key as "x" | "y"] * 1000) / 1000,
        (v) =>
          commit((d) => {
            const now = jointPoint(d, getList(d, "joint")[ref.i]!, end);
            return setJointAnchor(d, ref.i, end, { ...now, [f.key]: Number(v) });
          }),
        `joint-${end}-${f.key}`,
      ),
    );
  };
  const ends = section(
    kind === 2 ? "Track" : "Anchors",
    "crosshair",
    h("p", { class: "field-hint" }, "Points on the map. You can also drag them on the canvas."),
    anchors("b", "Body anchor"),
    kind === 2 ? [anchors("a", "Track start"), anchors("axis", "Track end")] : anchors("a", "Other anchor"),
  );
  const [options, ...groups] = jointFields(state, commit, [ref], [joint]);
  return layout(state, { icon: "link-2", text: objectLabel(doc, ref).text, sub: `Joins ${bodyName(bodyB)} and ${kind === 2 ? "its track" : bodyName(bodyA)}.` }, [
    options!,
    connection,
    ends,
    ...groups,
    deleteRow(ctrl),
  ]);
}

/** The panel while editing inside a body: the picked shapes' fields, or the body's shape list when none is picked. */
function scopeContent(ctrl: EditorController, state: PanelState, commit: Commit, scope: BodyScope, body: Obj): HTMLElement {
  const bi = scope.index;
  const bodyName = objectLabel(ctrl.doc, { kind: "body", i: bi }).text;
  const picked = scope.shapes;
  if (picked.length === 0) {
    return layout(state, { icon: "square", text: bodyName, sub: "Click a shape to edit it." }, [shapesSection(state, commit, bi, body)]);
  }
  const all = list(body, BODY.shapes).map(asObj);
  if (picked.length === 1) {
    const si = picked[0]!;
    const editor = h("div", { class: "panel-rows" }, shapeEditor(state, commit, bi, body, si, all[si] ?? {}));
    return layout(state, { icon: "pentagon", text: `Shape ${si + 1}`, sub: `In ${bodyName}.` }, [
      arrangeSection(ctrl),
      section("Shape", "pentagon", editor),
      deleteRow(ctrl),
    ]);
  }
  const shapes = picked.map((si) => all[si] ?? {});
  const patch = (p: Obj): void => commit((d) => patchShapes(d, bi, picked, p));
  const colourRow = (key: string, label: string, fallback: number): HTMLElement => {
    const values = shapes.map((s) => num(s, key, fallback));
    const row = fieldRow({ key, label, kind: "colour" }, values[0]!, (v) => patch({ [key]: v }), `shapes:${key}`, values.some((v) => v !== values[0]));
    row.dataset.search = label.toLowerCase();
    return row;
  };
  const rows = fieldList([...shapeFields(shapes.every(isCircle)), ...SHAPE_MORE], (f) => {
    const first = readField(shapes[0]!, f, SHAPE_DEFAULTS);
    const mixed = shapes.some((s) => readField(s, f, SHAPE_DEFAULTS) !== first);
    return fieldRow(f, first, (v) => patch({ [f.key]: stored(f, v) }), `shapes:${f.key}`, mixed);
  });
  return layout(state, { icon: "pentagon", text: `${picked.length} shapes selected`, sub: "Changes apply to all of them." }, [
    arrangeSection(ctrl),
    section(
      "Shapes",
      "pentagon",
      h("div", { class: "panel-rows" }, colourRow(SHAPE.color, "Colour", Number(SHAPE_DEFAULTS[SHAPE.color])), colourRow(SHAPE.outlineColor, "Outline colour", 0), rows),
    ),
    deleteRow(ctrl),
  ]);
}

/** A body's shapes. A lone shape is shown outright; several are folded, built on opening, and listed a page at a time. */
function shapesSection(state: PanelState, commit: Commit, bi: number, body: Obj): HTMLElement {
  const shapes = list(body, BODY.shapes).map(asObj);
  if (shapes.length === 1) {
    return section("Shape", "pentagon", h("div", { class: "panel-rows" }, shapeEditor(state, commit, bi, body, 0, shapes[0]!)));
  }
  const entry = (shape: Obj, si: number): HTMLElement => {
    const details = fold(state, `shape:${si}`, false, [h("span", null, `Shape ${si + 1}: ${isCircle(shape) ? "circle" : `polygon, ${flatPoints(shape).length / 2} points`}`)]);
    details.className = "panel-shape";
    details.dataset.search = SHAPE_SEARCH;
    let built = false;
    const build = (): void => {
      if (built || !details.open) return;
      built = true;
      details.append(h("div", { class: "panel-rows" }, shapeEditor(state, commit, bi, body, si, shape)));
    };
    details.addEventListener("toggle", build);
    build();
    return details;
  };
  const rows = h("div", { class: "panel-rows" }, shapes.slice(0, state.shapeLimit).map(entry));
  if (shapes.length > state.shapeLimit) {
    const more = h("button", { type: "button", "data-key": "more-shapes" }, `Show more (${shapes.length - state.shapeLimit} left)`);
    more.addEventListener("click", () => {
      const from = state.shapeLimit;
      state.shapeLimit += SHAPE_PAGE;
      more.before(...shapes.slice(from, state.shapeLimit).map((s, i) => entry(s, from + i)));
      if (shapes.length > state.shapeLimit) more.textContent = `Show more (${shapes.length - state.shapeLimit} left)`;
      else more.remove();
    });
    rows.append(more);
  }
  return section(`Shapes (${shapes.length})`, "pentagon", rows);
}

/** Every setting of one shape: looks first, then position, points and its own material under "More". */
function shapeEditor(state: PanelState, commit: Commit, bi: number, body: Obj, si: number, shape: Obj): HTMLElement[] {
  const circle = isCircle(shape);
  const row = (f: Field): HTMLElement =>
    fieldRow(f, readField(shape, f, SHAPE_DEFAULTS), (v) => commit((d) => patchShape(d, bi, si, { [f.key]: stored(f, v) })), `s${si}:${f.key}`);
  const colour = fieldRow(
    { key: SHAPE.color, label: "Colour", kind: "colour" },
    num(shape, SHAPE.color, Number(SHAPE_DEFAULTS[SHAPE.color])),
    (v) => commit((d) => setShapeColor(d, bi, si, Number(v))),
    `s${si}:colour`,
  );
  const outlineColour = fieldRow(
    { key: SHAPE.outlineColor, label: "Outline colour", kind: "colour" },
    num(shape, SHAPE.outlineColor, 0),
    (v) => commit((d) => setShapeStrokeColour(d, bi, si, Number(v))),
    `s${si}:outline`,
  );
  colour.dataset.search = "colour";
  outlineColour.dataset.search = "outline colour";
  const scenery = flag(body, BODY.scenery, false) || flag(shape, SHAPE.noPhysics, false);
  // The game neither draws nor collides with an open outline unless it is scenery: offer to close it.
  const open = !circle && !flag(shape, SHAPE.closed, true) && !scenery;
  const openNote = open
    ? h(
        "div",
        { class: "panel-row", "data-search": "close open outline" },
        h("p", { class: "field-hint" }, "This outline is open, so the game ignores the shape."),
        h(
          "button",
          { type: "button", "data-key": `s${si}:close`, onclick: () => commit((d) => patchShape(d, bi, si, { [SHAPE.closed]: true })) },
          "Close outline",
        ),
      )
    : null;
  const more = fold(state, `shape:${si}:more`, false, [h("span", null, "More")]);
  more.className = "panel-shape";
  more.append(
    h(
      "div",
      { class: "panel-rows" },
      fieldList(SHAPE_MORE, row),
      circle ? null : pointFields(state, commit, bi, si, shape),
      scenery ? null : overrides(commit, bi, body, si, shape),
    ),
  );
  return [colour, outlineColour, ...(openNote ? [openNote] : []), ...fieldList(shapeFields(circle), row), more];
}

/** Shape keys that can override the body's material: shape key, label, body key it inherits from, least value. */
const OVERRIDES: [string, string, string, number | undefined][] = [
  [SHAPE.density, "density", BODY.density, 0],
  [SHAPE.friction, "friction", BODY.friction, 0],
  [SHAPE.restitution, "bounce", BODY.restitution, undefined],
];

function overrides(commit: Commit, bi: number, body: Obj, si: number, shape: Obj): HTMLElement[] {
  return OVERRIDES.map(([key, label, bodyKey, min]) => {
    const inherited = num(body, bodyKey, Number(BODY_DEFAULTS[bodyKey]));
    const own = key in shape;
    const value = numberInput(
      { key, label, kind: "num", step: 0.1, min },
      num(shape, key, inherited),
      (v) => commit((d) => patchShape(d, bi, si, { [key]: v })),
      `s${si}:own-${key}`,
    );
    value.disabled = !own;
    value.setAttribute("aria-label", `Own ${label}`);
    return h(
      "div",
      { class: "panel-override", "data-search": `own ${label}` },
      h(
        "label",
        { class: "check" },
        h("input", {
          type: "checkbox",
          role: "switch",
          checked: own,
          "data-key": `s${si}:has-${key}`,
          onchange: (e: Event) => {
            const on = (e.target as HTMLInputElement).checked;
            // The inherited value is read when the edit runs, like the other shape commits.
            commit((d) => patchShape(d, bi, si, { [key]: on ? num(getList(d, "body")[bi] ?? {}, bodyKey, Number(BODY_DEFAULTS[bodyKey])) : undefined }));
          },
        }),
        h("span", null, `Own ${label}`),
      ),
      value,
    );
  });
}

/** Numeric X/Y fields for each corner of a polygon shape: the keyboard route to the corner drag. Shape-relative, like the stored outline. */
function pointFields(state: PanelState, commit: Commit, bi: number, si: number, shape: Obj): HTMLElement {
  const outline = shapeOutline(shape);
  const axis = (k: number, which: "x" | "y", value: number): HTMLElement => {
    const shown = String(Math.round(value * 1e6) / 1e6);
    const input = h("input", {
      type: "number",
      step: 0.5,
      value: shown,
      "aria-label": `Point ${k + 1} ${which.toUpperCase()}`,
      "data-key": `s${si}:p${k}${which}`,
      onchange: (e: Event) => {
        const el = e.target as HTMLInputElement;
        const n = Number(el.value);
        if (el.value.trim() === "" || !Number.isFinite(n)) {
          el.value = shown;
          return;
        }
        try {
          commit((d) => {
            const pts = shapeOutline(asObj(list(getList(d, "body")[bi]!, BODY.shapes)[si]));
            return setCorner(d, bi, si, k, { ...pts[k]!, [which]: n });
          });
        } catch {
          // The outline would cross itself: keep the stored one and show it again.
          el.value = shown;
        }
      },
    });
    return h("label", { class: "field point-field" }, h("span", { class: "field-label" }, which.toUpperCase()), input);
  };
  const details = fold(state, `points:${si}`, false, [h("span", null, `Points (${outline.length})`)]);
  details.className = "panel-shape";
  details.dataset.search = "points";
  details.append(
    h(
      "div",
      { class: "panel-rows" },
      outline.map((p, k) => h("div", { class: "point-row" }, h("span", { class: "field-label" }, `Point ${k + 1}`), axis(k, "x", p.x), axis(k, "y", p.y))),
    ),
  );
  return details;
}
