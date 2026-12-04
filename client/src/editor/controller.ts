// Map editor interaction: tools, selection, pointer gestures, view and keys.
// The document lives in a History, so every finished gesture is one undo step.
// Gestures show their work live (history.live) and settle once on release.

import { type Pt, bbox, convexParts, pointInPoly } from "./geom";
import { History } from "./history";
import {
  KIND_ORDER,
  type BodyScope,
  type ClipboardData,
  type Ref,
  addBody,
  addJoint,
  addMarker,
  addShapes,
  bodyColor,
  bodyIdAt,
  bodyXf,
  circleShape,
  copyRefs,
  copyShapes,
  getList,
  hitTest,
  isCircle,
  jointRefusal,
  localPolyShapes,
  mergeBodies,
  moveRefs,
  moveShapes,
  moveSharedVertex,
  nextBodyId,
  pasteClipboard,
  pasteShapes,
  polyShapes,
  refCenter,
  removeRefs,
  removeShapes,
  sameRef,
  setShapeColor,
  setShapeOutline,
  setShapeStrokeColour,
  setShapeStrokeWidth,
  shapeLocal,
  shapeOutline,
  shapeWorld,
  type Stroke,
  toLocal,
  toWorld,
  withStroke,
} from "./model";
import { type MarkerKind, type Preview, type Scene, type View, clampScale, drawMap, fitView, worldAt } from "./view";
import { BODY, MAP, MOTION_DYNAMIC, MOTION_STATIC, SETTINGS, SHAPE, type Obj, asObj, emptyDoc, list, num } from "./schema";
import { loadDraft, saveDraft } from "./io";

export type Tool = "select" | "rect" | "circle" | "poly" | "joint" | "fill" | MarkerKind;

/** Keys that switch tools (no modifier). */
const TOOL_KEYS: Record<string, Tool> = {
  q: "select",
  w: "rect",
  e: "circle",
  r: "poly",
  j: "joint",
  t: "spawn",
  i: "turret",
  g: "grapple",
  y: "cap",
  u: "fill",
};

const HIT_PX = 8;
const DRAG_PX = 3;
/** A box or circle press that moves less than this is a tap (a corner or centre), not a tiny drag: a finger wobbles a few pixels. */
const TAP_PX = 8;
/** Smallest box the editor creates, in map units. */
const MIN_SIZE = 1;
/** The original clamps a circle's radius to half a unit (its circle drag), so a small drag makes the smallest circle rather than none. */
const MIN_RADIUS = 0.5;
/** Half the side of a box, or the radius of a circle, that Enter places at the view centre (screen pixels, so it reads the same at any zoom). */
const KEY_PX = 40;
/** Joints made by the joint tool are pivots; the inspector changes the kind. */
const JOINT_PIVOT = 1;
const DRAFT_MS = 400;
const DOUBLE_MS = 350;
const NUDGE_GROUP_MS = 500;
const DOUBLE_PX = 12;

interface Anchor {
  body: number;
  p: Pt;
  /** World position. */
  w: Pt;
}

type Gesture =
  | { kind: "move"; start: Pt; startPx: Pt; base: Obj; refs: Ref[]; clicked: Ref; collapse: boolean; moved: boolean }
  | { kind: "vertex"; base: Obj; bi: number; si: number; k: number }
  | { kind: "marquee"; a: Pt; b: Pt; keep: Ref[] }
  | { kind: "shapeMove"; start: Pt; startPx: Pt; base: Obj; bi: number; sel: number[]; clicked: number; collapse: boolean; moved: boolean }
  | { kind: "shapeMarquee"; a: Pt; b: Pt; keep: number[]; bi: number }
  | { kind: "rect"; origin: Pt; anchor: Pt; p: Pt; startPx: Pt; moved: boolean }
  | { kind: "circle"; origin: Pt; anchor: Pt; p: Pt; startPx: Pt; moved: boolean }
  | { kind: "pan"; p0: Pt; v0: View; click: Pt | null; moved: boolean };

function dist(a: Pt, b: Pt): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Snap a world value down or up to a grid step (no snapping when step <= 0). */
function floorTo(v: number, step: number): number {
  return step > 0 ? Math.floor(v / step) * step : v;
}
function ceilTo(v: number, step: number): number {
  return step > 0 ? Math.ceil(v / step) * step : v;
}

/** The original's circle for a drag box with corners `anchor` and `p`: inscribed in the box (radius half the shorter side, at least MIN_RADIUS), centre pushed from the anchor towards the pointer. */
function circleOf(anchor: Pt, p: Pt): { c: Pt; r: number } {
  const r = Math.max(MIN_RADIUS, Math.min(Math.abs(p.x - anchor.x), Math.abs(p.y - anchor.y)) / 2);
  return {
    c: { x: anchor.x + Math.sign(p.x - anchor.x) * r, y: anchor.y + Math.sign(p.y - anchor.y) * r },
    r,
  };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A map's physics shapes: shapes of bodies that are not scenery (BODY.scenery) and are not scenery shapes
 *  (SHAPE.noPhysics); `dynamic` of them on dynamic bodies. */
export interface PhysicsShapes {
  all: number;
  dynamic: number;
}

export function physicsShapes(doc: Obj): PhysicsShapes {
  let all = 0;
  let dynamic = 0;
  for (const b of getList(doc, "body")) {
    if (b[BODY.scenery]) continue;
    const moving = num(b, BODY.motion, MOTION_STATIC) === MOTION_DYNAMIC;
    for (const s of list(b, BODY.shapes)) {
      if (asObj(s)?.[SHAPE.noPhysics]) continue;
      all++;
      if (moving) dynamic++;
    }
  }
  return { all, dynamic };
}

/**
 * Editor wording for a map's physics shapes. Measured in the browser by client/qa/lag-bands.mjs (results in
 * client/qa/lag-bands.json `staticBands` and `dynamicBands`): test play of 1 x 1 cubes, the frame engine time's p99 on
 * Chromium at CPU throttle 4x (the weakest devices) and 1x (a typical device). No lag: the weakest device holds 60 fps.
 * May lag: a typical device holds 60 fps with room. Laggy: a typical device holds 30 fps. Each band ends at the most
 * shapes of a measured map in it, static (cubes in rows and on one spot, the stricter) and falling (dynamic cubes); a
 * map with both stays in a band while its static and dynamic shares of those ends add up to at most 1.
 */
export function lagVerdict({ all, dynamic }: PhysicsShapes): string {
  const statics = all - dynamic;
  const within = (staticEnd: number, dynamicEnd: number): boolean => statics / staticEnd + dynamic / dynamicEnd <= 1;
  if (within(3001, 301)) return "no lag expected";
  if (within(4001, 501)) return "may lag on the weakest devices";
  if (within(16001, 1501)) return "laggy on many devices";
  return "probably unplayable on most devices";
}

/** Entities whose centre lies inside the box spanned by a and b. */
function refsIn(doc: Obj, a: Pt, b: Pt): Ref[] {
  const x0 = Math.min(a.x, b.x);
  const x1 = Math.max(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const y1 = Math.max(a.y, b.y);
  const out: Ref[] = [];
  for (const kind of KIND_ORDER) {
    getList(doc, kind).forEach((_, i) => {
      const c = refCenter(doc, { kind, i });
      if (c && c.x >= x0 && c.x <= x1 && c.y >= y0 && c.y <= y1) out.push({ kind, i });
    });
  }
  return out;
}

/** Index of the shape and polygon vertex of a body under `w`, if any. */
function vertexAt(doc: Obj, bodyIdx: number, w: Pt, tol: number): { si: number; k: number } | null {
  const body = getList(doc, "body")[bodyIdx];
  if (!body) return null;
  const xf = bodyXf(body);
  let best: { si: number; k: number } | null = null;
  let bestD = tol;
  list(body, BODY.shapes).forEach((s, si) => {
    const shape = asObj(s);
    if (isCircle(shape)) return;
    shapeLocal(shape).forEach((p, k) => {
      const d = dist(toWorld(xf, p), w);
      if (d <= bestD) {
        bestD = d;
        best = { si, k };
      }
    });
  });
  return best;
}

/** Index of the topmost shape of a body that `w` lies in (within `tol` for circles), if any. */
function shapeAt(body: Obj, w: Pt, tol: number): number | null {
  const xf = bodyXf(body);
  const shapes = list(body, BODY.shapes);
  for (let si = shapes.length - 1; si >= 0; si--) {
    const shape = asObj(shapes[si]);
    if (!shape) continue;
    if (isCircle(shape)) {
      const c = toWorld(xf, { x: num(shape, SHAPE.x, 0), y: num(shape, SHAPE.y, 0) });
      if (dist(c, w) <= num(shape, SHAPE.radius, 0) + tol) return si;
    } else if (pointInPoly(w, shapeWorld(body, shape))) return si;
  }
  return null;
}

/** World-space centre of a shape: the circle centre, or the mean of a polygon's points. */
function shapeMid(body: Obj, shape: Obj): Pt {
  if (isCircle(shape)) return toWorld(bodyXf(body), { x: num(shape, SHAPE.x, 0), y: num(shape, SHAPE.y, 0) });
  const pts = shapeWorld(body, shape);
  const n = pts.length || 1;
  return { x: pts.reduce((a, q) => a + q.x, 0) / n, y: pts.reduce((a, q) => a + q.y, 0) / n };
}

/** Indices of a body's shapes whose centres lie in the box spanned by a and b. */
function shapesIn(body: Obj, a: Pt, b: Pt): number[] {
  const x0 = Math.min(a.x, b.x);
  const x1 = Math.max(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const y1 = Math.max(a.y, b.y);
  const out: number[] = [];
  list(body, BODY.shapes).forEach((s, si) => {
    const m = shapeMid(body, asObj(s));
    if (m.x >= x0 && m.x <= x1 && m.y >= y0 && m.y <= y1) out.push(si);
  });
  return out;
}

export class EditorController {
  private readonly history: History<Obj>;
  private view: View = { x: 0, y: 0, scale: 1 };
  private fitted = false;
  private selection: Ref[] = [];
  private activeTool: Tool = "select";
  private gesture: Gesture | null = null;
  private pinch: { d0: number; m0: Pt; v0: View; w0: Pt } | null = null;
  private readonly pointers = new Map<number, Pt>();
  private hover: Pt | null = null;
  private poly: Pt[] = [];
  private jointFrom: Anchor | null = null;
  /** First corner or centre set by a tap; the next tap completes the box or circle. */
  private pending: Pt | null = null;
  private spaceDown = false;
  /** True while test play runs: pointers and keys belong to the game then. */
  private paused = false;
  /** Map id of the body being edited in place, or null. */
  private scopeId: number | null = null;
  /** Selected shape indices of the body being edited in place. */
  private shapeSel: number[] = [];
  /** The last select-tool press, for double-click and double-tap detection. */
  private lastTap: { t: number; p: Pt } | null = null;
  private draftTimer = 0;
  private paintFrame = 0;
  private note = "";
  private fitShown = true;
  private colour = bodyColor(0);
  /** The outline tool value: new shapes take it, and so do the selected shapes when it changes. */
  private strokeStyle: Stroke = { width: 0, colour: 0xffffff };
  private clipboard: ClipboardData | null = null;
  private pasteCount = 0;
  /** The last nudge: its result, the selection it moved, and when. A repeat of it (same doc, same selection, soon after) joins its undo step. */
  private nudged: { doc: Obj; key: string; t: number } | null = null;
  /** Text fields the user has typed in since their last change event; Ctrl+Z there stays native. */
  private readonly typedFields = new WeakSet<EventTarget>();
  /** Bumped on each load: entity clips copied under an older epoch came from another map. */
  private mapEpoch = 0;
  private readonly cleanups: (() => void)[] = [];
  /** Ctrl+Space: start test play. The screen sets it, since the test play flow lives there. */
  onTest: (() => void) | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly onChange: () => void,
    /** False for a room map: the local draft is neither read nor written. */
    private readonly draft = true,
  ) {
    this.history = new History<Obj>((draft ? loadDraft() : null) ?? emptyDoc());
    this.listen(canvas, "pointerdown", (e) => this.onDown(e as PointerEvent));
    this.listen(canvas, "pointermove", (e) => this.onMove(e as PointerEvent));
    this.listen(canvas, "pointerup", (e) => this.onUp(e as PointerEvent));
    this.listen(canvas, "pointercancel", (e) => this.onUp(e as PointerEvent));
    this.listen(canvas, "pointerleave", () => {
      if (this.pointers.size === 0) {
        this.hover = null;
        this.paint();
      }
    });
    this.listen(canvas, "wheel", (e) => this.onWheel(e as WheelEvent), { passive: false });
    this.listen(canvas, "contextmenu", (e) => e.preventDefault());
    this.listen(window, "keydown", (e) => this.onKey(e as KeyboardEvent));
    this.listen(window, "keyup", (e) => {
      if ((e as KeyboardEvent).code === "Space") this.spaceDown = false;
    });
    this.listen(window, "input", (e) => {
      if (e.target) this.typedFields.add(e.target);
    });
    this.listen(window, "change", (e) => {
      if (e.target) this.typedFields.delete(e.target);
    });
  }

  get doc(): Obj {
    return this.history.present;
  }

  get sel(): readonly Ref[] {
    return this.selection;
  }

  /** True while a pointer gesture (move, marquee, draw, ...) is in progress. */
  get dragging(): boolean {
    return this.gesture !== null;
  }

  get tool(): Tool {
    return this.activeTool;
  }

  /** The body being edited in place and its selected shapes, or null. Found by map id, so it follows the body through edits. */
  get scope(): BodyScope | null {
    if (this.scopeId === null) return null;
    const index = getList(this.doc, "body").findIndex((b) => num(b, BODY.id, -1) === this.scopeId);
    if (index < 0) return null;
    const count = list(getList(this.doc, "body")[index]!, BODY.shapes).length;
    return { index, id: this.scopeId, shapes: this.shapeSel.filter((i) => i < count) };
  }

  get fillColour(): number {
    return this.colour;
  }

  /** The map's physics shapes, lagVerdict's input (see physicsShapes). */
  get physicsShapes(): PhysicsShapes {
    return physicsShapes(this.doc);
  }

  /** The view is already the whole map at the canvas width, so Reset zoom has nothing to do (and no canvas to act on). */
  get atFit(): boolean {
    const { w, h } = this.size();
    if (w === 0 || h === 0) return true;
    const f = fitView(this.doc, w);
    return this.view.x === f.x && this.view.y === f.y && this.view.scale === f.scale;
  }

  setFillColour(colour: number): void {
    this.colour = colour;
    this.editSelectedShapes((doc, bi, si) => setShapeColor(doc, bi, si, colour));
  }

  get strokeWidth(): number {
    return this.strokeStyle.width;
  }

  get strokeColour(): number {
    return this.strokeStyle.colour;
  }

  /** Outline width in reference pixels (0 = none) for new shapes and the selected shapes of the scoped body. */
  setStrokeWidth(width: number): void {
    this.strokeStyle = { ...this.strokeStyle, width };
    this.editSelectedShapes((doc, bi, si) => setShapeStrokeWidth(doc, bi, si, width));
  }

  setStrokeColour(colour: number): void {
    this.strokeStyle = { ...this.strokeStyle, colour };
    this.editSelectedShapes((doc, bi, si) => setShapeStrokeColour(doc, bi, si, colour));
  }

  /** Apply `edit` to each selected shape of the scoped body as one undo step; with no selection there, only the tool value changes. */
  private editSelectedShapes(edit: (doc: Obj, bi: number, si: number) => Obj): void {
    const scope = this.scope;
    if (!scope || scope.shapes.length === 0) {
      this.notify();
      return;
    }
    this.create(() => this.commit(scope.shapes.reduce((doc, si) => edit(doc, scope.index, si), this.doc)));
  }

  get canUndo(): boolean {
    return this.history.canUndo;
  }

  get canRedo(): boolean {
    return this.history.canRedo;
  }

  /** One line of instructions for the current tool. */
  get hint(): string {
    switch (this.activeTool) {
      case "select":
        if (this.scope) {
          return this.scope.shapes.length
            ? "Drag or arrow keys to move. [ ] cycles shapes. Delete removes. Esc leaves the body."
            : "Click a shape, or drag to box-select. [ ] cycles shapes. Esc leaves the body.";
        }
        return this.selection.length
          ? "Drag or arrow keys to move (Shift: 10 units). [ ] cycles. Delete removes."
          : "Tap or drag to select. [ ] cycles entities. Arrow keys pan the view.";
      case "rect":
        if (this.pending) return "Tap the opposite corner, or press Enter for the view centre. Esc cancels.";
        return "Drag a box, or tap two corners. Enter places a box at the view centre.";
      case "circle":
        if (this.pending) return "Tap the edge, or press Enter for the view centre. Esc cancels.";
        return "Drag a box to fit a circle in it, or tap centre then edge. Enter places a circle at the view centre.";
      case "poly":
        return this.poly.length
          ? "Tap points in order. Tap the first point or press Shift+Enter to close. Enter adds the view-centre point."
          : "Tap to place the first point. Enter places it at the view centre.";
      case "joint":
        return this.jointFrom
          ? "Tap the second anchor. Empty space is the ground. Enter joins at the view centre."
          : "Tap the first anchor. Empty space is the ground. Enter anchors at the view centre.";
      case "fill":
        return "Click a shape to paint it with the current colour. Enter paints the shape at the view centre.";
      default:
        return "Tap to place. Enter places at the view centre.";
    }
  }

  /** The last error or notice, empty when there is none. */
  get message(): string {
    return this.note;
  }

  setTool(tool: Tool): void {
    // Picking the active tool again (its rail button, the empty map's prompt) keeps a box, circle or polygon in progress.
    if (tool === this.activeTool) {
      this.notify();
      return;
    }
    const dropped = this.poly.length > 0;
    this.cancelGesture();
    this.poly = [];
    this.jointFrom = null;
    this.pending = null;
    this.activeTool = tool;
    this.note = dropped ? "The unfinished polygon was discarded." : "";
    this.notify();
    this.paint();
  }

  /** Replace the whole map (opened file, built-in map, new map). Clears history. */
  load(doc: Obj): void {
    this.cancelGesture();
    this.history.reset(doc);
    this.selection = [];
    this.scopeId = null;
    // Entity clips record the map they were copied from; pasting them into another map drops what they reference outside the clip.
    this.mapEpoch += 1;
    this.shapeSel = [];
    this.lastTap = null;
    this.poly = [];
    this.jointFrom = null;
    this.pending = null;
    this.note = "";
    this.fitted = false;
    this.fit();
    this.scheduleDraft();
    this.notify();
    this.paint();
  }

  /** Replace the map with `next` as one undo step; the selection is kept. */
  commit(next: Obj): void {
    this.history.set(next);
    this.dropStaleScope();
    this.scheduleDraft();
    this.notify();
    this.paint();
  }

  get hasSelection(): boolean {
    return this.selection.length > 0 || (this.scope?.shapes.length ?? 0) > 0;
  }

  get hasClipboard(): boolean {
    return this.clipboard !== null;
  }

  copySelection(): boolean {
    const scope = this.scope;
    const data = scope ? copyShapes(this.doc, scope.index, scope.shapes) : copyRefs(this.doc, this.selection, this.mapEpoch);
    if (!data) return false;
    this.clipboard = data;
    this.pasteCount = 0;
    this.note = "Copied";
    this.notify();
    return true;
  }

  cutSelection(): boolean {
    if (!this.copySelection()) return false;
    this.pasteCount = -1;
    this.removeSelection();
    this.note = "Cut";
    this.notify();
    this.paint();
    return true;
  }

  pasteSelection(): boolean {
    if (!this.clipboard) return false;
    this.cancelGesture();
    this.pasteCount += 1;
    const step = this.snapStep() > 0 ? this.snapStep() : 1;
    const off = this.pasteCount * step;
    const scope = this.scope;
    if (scope && this.clipboard.mode === "shapes") {
      const made = pasteShapes(this.doc, scope.index, this.clipboard, off, off);
      if (made.shapes.length === 0) return false;
      this.note = "";
      this.commitScoped(made.doc, made.shapes);
      return true;
    }
    if (scope) this.scopeId = null;
    const clip = this.clipboard;
    const sameMap = clip.mode === "entities" && clip.source === this.mapEpoch;
    const made = pasteClipboard(this.doc, clip, off, off, sameMap);
    if (made.refs.length === 0) return false;
    this.note = "";
    this.commitWith(made.doc, made.refs);
    return true;
  }

  removeSelection(): void {
    const scope = this.scope;
    if (scope) {
      if (scope.shapes.length === 0) return;
      this.cancelGesture();
      this.commitScoped(removeShapes(this.doc, scope.index, scope.shapes), []);
      return;
    }
    if (this.selection.length === 0) return;
    this.cancelGesture();
    const next = removeRefs(this.doc, this.selection);
    this.commitWith(next, []);
  }

  undo(): void {
    this.cancelGesture();
    if (this.history.undo()) this.keepExistingSelection();
    this.afterHistory();
  }

  redo(): void {
    this.cancelGesture();
    if (this.history.redo()) this.keepExistingSelection();
    this.afterHistory();
  }

  selectAll(): void {
    const scope = this.scope;
    if (scope) {
      const body = getList(this.doc, "body")[scope.index];
      this.shapeSel = list(body ?? {}, BODY.shapes).map((_, i) => i);
    } else {
      const all: Ref[] = [];
      for (const kind of KIND_ORDER) getList(this.doc, kind).forEach((_, i) => all.push({ kind, i }));
      this.selection = all;
    }
    this.notify();
    this.paint();
  }

  /** Join the selected bodies into one body. One undo step; needs two or more bodies selected. */
  mergeSelected(): void {
    const idx = this.selection.filter((r) => r.kind === "body").map((r) => r.i);
    if (idx.length < 2) {
      this.note = "Select two or more bodies to merge.";
      this.notify();
      return;
    }
    this.cancelGesture();
    this.create(() => {
      const made = mergeBodies(this.doc, idx);
      this.commitWith(made.doc, [{ kind: "body", i: made.index }]);
    });
  }

  /** Show the whole map again (the same view as opening the editor), and say so: a reset that changes nothing visible is otherwise silent. */
  resetZoom(): void {
    this.fit();
    this.note = "Showing the whole map.";
    this.notify();
    this.paint();
  }

  /** Move the selection by whole map units (the scoped shapes while editing in place). */
  nudge(dx: number, dy: number): void {
    const scope = this.scope;
    let next: Obj;
    if (scope) {
      if (scope.shapes.length === 0) return;
      next = moveShapes(this.doc, scope.index, scope.shapes, dx, dy);
    } else {
      if (this.selection.length === 0) return;
      next = moveRefs(this.doc, this.selection, dx, dy);
    }
    const key = JSON.stringify([this.scopeId, this.shapeSel, this.selection]);
    const now = performance.now();
    const chained = this.nudged?.doc === this.doc && this.nudged.key === key && now - this.nudged.t < NUDGE_GROUP_MS;
    if (chained) this.history.amend(next);
    else this.history.set(next);
    this.nudged = { doc: next, key, t: now };
    this.afterHistory();
  }

  /** Scale the view by `factor` around the canvas centre. */
  zoomBy(factor: number): void {
    const { w, h } = this.size();
    const c = { x: w / 2, y: h / 2 };
    this.zoomAt(c, factor, w, h);
  }

  fit(): void {
    const { w, h } = this.size();
    if (w === 0 || h === 0) return;
    this.view = fitView(this.doc, w);
    this.fitted = true;
  }

  /** Called when the canvas box changes size. */
  resize(): void {
    if (!this.fitted) this.fit();
    this.paint();
  }

  /** Save the draft now and drop every listener. */
  destroy(): void {
    clearTimeout(this.draftTimer);
    if (this.draft) saveDraft(this.doc);
    cancelAnimationFrame(this.paintFrame);
    this.cancelGesture();
    for (const off of this.cleanups) off();
    this.cleanups.length = 0;
  }

  /** While paused (test play runs) the editor ignores pointers and keys. */
  pause(on: boolean): void {
    this.paused = on;
    if (on) {
      this.pointers.clear();
      this.cancelGesture();
      this.pinch = null;
    }
    this.paint();
  }

  // Pointer handling

  private onDown(e: PointerEvent): void {
    if (this.paused) return;
    this.canvas.setPointerCapture(e.pointerId);
    const p = this.pos(e);
    this.pointers.set(e.pointerId, p);
    if (this.pointers.size >= 2) {
      this.cancelGesture();
      const [a, b] = [...this.pointers.values()] as [Pt, Pt];
      const m0 = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const { w, h } = this.size();
      this.pinch = { d0: dist(a, b), m0, v0: { ...this.view }, w0: worldAt(this.view, w, h, m0.x, m0.y) };
      this.paint();
      return;
    }
    if (e.button === 1 || e.button === 2 || (e.button === 0 && (this.spaceDown || e.ctrlKey))) {
      // A Ctrl+click that does not move toggles the clicked item in the selection, like Shift+click (finish).
      const click = e.button === 0 && e.ctrlKey && !this.spaceDown ? this.worldOf(p) : null;
      this.gesture = { kind: "pan", p0: p, v0: { ...this.view }, click, moved: false };
      return;
    }
    if (e.button !== 0) return;

    const raw = this.worldOf(p);
    const s = this.snap(raw);
    const tol = HIT_PX / this.view.scale;
    switch (this.activeTool) {
      case "select":
        if (this.tapped(p) && this.enterOrLeave(raw, tol)) break;
        this.selectDown(e, p, raw, tol, s);
        break;
      case "rect":
        this.gesture = { kind: "rect", origin: raw, anchor: { x: floorTo(raw.x, this.snapStep()), y: floorTo(raw.y, this.snapStep()) }, p: s, startPx: p, moved: false };
        break;
      case "circle":
        this.gesture = { kind: "circle", origin: raw, anchor: { x: floorTo(raw.x, this.snapStep()), y: floorTo(raw.y, this.snapStep()) }, p: s, startPx: p, moved: false };
        break;
      case "poly": {
        const first = this.poly[0];
        const onFirst = first !== undefined && (dist(raw, first) <= tol || (s.x === first.x && s.y === first.y));
        if (this.poly.length >= 3 && onFirst) this.finishPoly();
        else if (this.poly.some((q) => q.x === s.x && q.y === s.y)) {
          // A repeated point would give the outline no area there; a tap on the first point closes only from 3 points.
          this.note = onFirst ? "Place at least 3 points to close the shape." : "";
          this.notify();
        } else {
          this.poly.push(s);
          this.notify();
        }
        break;
      }
      case "joint":
        this.jointDown(raw, s, tol);
        break;
      case "fill":
        this.fillDown(raw, tol);
        break;
      default:
        this.placeMarker(this.activeTool, s);
    }
    this.paint();
  }

  private selectDown(e: PointerEvent, p: Pt, raw: Pt, tol: number, s: Pt): void {
    const scope = this.scope;
    if (scope) {
      this.scopedSelectDown(e, p, raw, tol, s, scope);
      return;
    }
    const doc = this.doc;
    const shift = e.shiftKey;
    const first = this.selection.length === 1 ? this.selection[0]! : null;
    if (!shift && first?.kind === "body") {
      const v = vertexAt(doc, first.i, raw, tol);
      if (v) {
        this.gesture = { kind: "vertex", base: doc, bi: first.i, si: v.si, k: v.k };
        return;
      }
    }
    const ref = hitTest(doc, raw, tol);
    if (ref) {
      const was = this.selection.some((r) => sameRef(r, ref));
      const collapse = !shift && this.selection.length > 1 && was;
      if (shift) {
        this.selection = was ? this.selection.filter((r) => !sameRef(r, ref)) : [...this.selection, ref];
        if (!this.selection.some((r) => sameRef(r, ref))) {
          this.notify();
          return;
        }
      } else if (!was) {
        this.selection = [ref];
      }
      this.gesture = { kind: "move", start: s, startPx: p, base: doc, refs: [...this.selection], clicked: ref, collapse, moved: false };
    } else {
      this.gesture = { kind: "marquee", a: raw, b: raw, keep: shift ? [...this.selection] : [] };
      if (!shift) this.selection = [];
    }
    this.notify();
  }

  private jointDown(raw: Pt, s: Pt, tol: number): void {
    const bi = this.bodyUnder(raw, tol);
    const anchor: Anchor =
      bi !== null ? { body: bodyIdAt(this.doc, bi), p: toLocal(bodyXf(getList(this.doc, "body")[bi]!), s), w: s } : { body: -1, p: s, w: s };
    if (!this.jointFrom) {
      this.jointFrom = anchor;
      this.notify();
      return;
    }
    const from = this.jointFrom;
    const refused = jointRefusal(from.body, anchor.body);
    if (refused) {
      this.note = refused;
      this.notify();
      return;
    }
    this.jointFrom = null;
    this.create(() => {
      const made = addJoint(this.doc, from, anchor, JOINT_PIVOT);
      this.commitWith(made.doc, [{ kind: "joint", i: made.index }]);
    });
  }

  /** Paint the shape under the pointer with the current colour. */
  private fillDown(raw: Pt, tol: number): void {
    const bi = this.bodyUnder(raw, tol);
    const body = bi === null ? undefined : getList(this.doc, "body")[bi];
    const si = body ? shapeAt(body, raw, tol) : null;
    if (bi === null || si === null) {
      this.note = "Click a shape to paint it.";
      this.notify();
      return;
    }
    const colour = this.colour;
    this.create(() => this.commit(setShapeColor(this.doc, bi, si, colour)));
  }

  private placeMarker(kind: MarkerKind, s: Pt): void {
    this.create(() => {
      const made = addMarker(this.doc, kind, s.x, s.y);
      this.commitWith(made.doc, [{ kind, i: made.index }]);
    });
  }

  private onMove(e: PointerEvent): void {
    const p = this.pos(e);
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, p);
    if (this.pinch && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()] as [Pt, Pt];
      const pn = this.pinch;
      const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const scale = clampScale((pn.v0.scale * dist(a, b)) / pn.d0);
      const { w, h } = this.size();
      this.view = { scale, x: pn.w0.x - (m.x - w / 2) / scale, y: pn.w0.y - (m.y - h / 2) / scale };
      this.paint();
      return;
    }
    this.hover = this.snap(this.worldOf(p));
    const g = this.gesture;
    if (!g) {
      if (this.poly.length || this.jointFrom || this.pending) this.paint();
      return;
    }
    switch (g.kind) {
      case "pan":
        if (!g.moved && dist(p, g.p0) >= DRAG_PX) g.moved = true;
        this.view = { ...g.v0, x: g.v0.x - (p.x - g.p0.x) / g.v0.scale, y: g.v0.y - (p.y - g.p0.y) / g.v0.scale };
        break;
      case "move": {
        if (!g.moved) {
          if (dist(p, g.startPx) < DRAG_PX) return;
          g.moved = true;
        }
        const cur = this.snap(this.worldOf(p));
        this.history.live(moveRefs(g.base, g.refs, cur.x - g.start.x, cur.y - g.start.y));
        break;
      }
      case "vertex":
        this.dragVertex(g, this.snap(this.worldOf(p)));
        break;
      case "shapeMove": {
        if (!g.moved) {
          if (dist(p, g.startPx) < DRAG_PX) return;
          g.moved = true;
        }
        const cur = this.snap(this.worldOf(p));
        this.history.live(moveShapes(g.base, g.bi, g.sel, cur.x - g.start.x, cur.y - g.start.y));
        break;
      }
      case "shapeMarquee": {
        g.b = this.worldOf(p);
        const body = getList(this.doc, "body")[g.bi];
        const inside = body ? shapesIn(body, g.a, g.b) : [];
        this.shapeSel = [...g.keep, ...inside.filter((i) => !g.keep.includes(i))];
        this.notify();
        break;
      }
      case "marquee": {
        g.b = this.worldOf(p);
        const inside = refsIn(this.doc, g.a, g.b);
        const next = [...g.keep, ...inside.filter((r) => !g.keep.some((k) => sameRef(k, r)))];
        // Notify only when the selection changes: most moves of a box-select keep it, and each notify repaints the editor's chrome.
        const changed = next.length !== this.selection.length || next.some((r, i) => !sameRef(r, this.selection[i]!));
        if (changed) {
          this.selection = next;
          this.notify();
        }
        break;
      }
      case "rect":
        if (!g.moved) {
          if (dist(p, g.startPx) < TAP_PX) return;
          g.moved = true;
        }
        Object.assign(g, this.dragBox(g.origin, g.anchor, this.worldOf(p)));
        break;
      case "circle":
        if (!g.moved) {
          if (dist(p, g.startPx) < TAP_PX) return;
          g.moved = true;
        }
        Object.assign(g, this.dragBox(g.origin, g.anchor, this.worldOf(p)));
        break;
    }
    this.paint();
  }

  private dragVertex(g: Extract<Gesture, { kind: "vertex" }>, target: Pt): void {
    const body = getList(g.base, "body")[g.bi];
    const shape = body ? asObj(list(body, BODY.shapes)[g.si]) : null;
    if (!body || !shape) return;
    const xf = bodyXf(body);
    const local = toLocal(xf, target);
    const ox = num(shape, SHAPE.x, 0);
    const oy = num(shape, SHAPE.y, 0);
    const before = shapeOutline(shape);
    const corner = before[g.k];
    if (!corner) return;
    const outline = before.map((q, i) => (i === g.k ? { x: local.x - ox, y: local.y - oy } : q));
    try {
      const moved = setShapeOutline(g.base, g.bi, g.si, outline);
      // Pieces of one split outline share corners: move the corner in each, so the pieces stay joined.
      const next = moveSharedVertex(moved, g.bi, toWorld(xf, { x: corner.x + ox, y: corner.y + oy }), target);
      const pieces = list(getList(next, "body")[g.bi] ?? {}, BODY.shapes);
      const moveds = list(getList(moved, "body")[g.bi] ?? {}, BODY.shapes);
      pieces.forEach((s, i) => {
        if (s !== moveds[i] && convexParts(shapeOutline(asObj(s))).length !== 1) throw new Error("A piece joined at this corner cannot bend that far.");
      });
      this.history.live(next);
      const was = list(body, BODY.shapes).length;
      if (pieces.length > was) this.note = `The shape was split into ${pieces.length - was + 1} convex pieces.`;
      else if (shapeOutline(asObj(pieces[g.si])).length < outline.length) this.note = "A corner in a straight line was removed.";
      else this.note = "";
    } catch (err) {
      this.note = errText(err);
    }
  }

  private onUp(e: PointerEvent): void {
    this.pointers.delete(e.pointerId);
    if (this.pinch) {
      if (this.pointers.size < 2) this.pinch = null;
      this.paint();
      return;
    }
    const g = this.gesture;
    this.gesture = null;
    if (g) {
      this.finish(g);
      this.notify();
    }
    this.paint();
  }

  private finish(g: Gesture): void {
    switch (g.kind) {
      case "pan":
        if (g.click && !g.moved && this.activeTool === "select") this.toggleAt(g.click);
        return;
      case "move":
        if (g.moved) {
          this.history.settle();
          this.scheduleDraft();
        } else if (g.collapse) {
          this.selection = [g.clicked];
        }
        this.notify();
        return;
      case "vertex":
        this.history.settle();
        this.scheduleDraft();
        this.notify();
        return;
      case "marquee":
        this.notify();
        return;
      case "shapeMove":
        if (g.moved) {
          this.history.settle();
          this.scheduleDraft();
        } else if (g.collapse) {
          this.shapeSel = [g.clicked];
        }
        this.notify();
        return;
      case "shapeMarquee":
        this.notify();
        return;
      case "rect":
        if (!g.moved) return this.tapCorner(this.snap(g.origin));
        this.pending = null;
        if (g.anchor.x === g.p.x || g.anchor.y === g.p.y) {
          this.note = "Drag a larger box.";
          return this.notify();
        }
        this.placeBox(g.anchor, g.p);
        return;
      case "circle": {
        if (!g.moved) return this.tapCentre(this.snap(g.origin));
        this.pending = null;
        const made = circleOf(g.anchor, g.p);
        this.placeCircle(made.c, made.r);
        return;
      }
    }
  }

  /** Close the polygon in progress: its points become convex shapes of one body (or of the scoped body). */
  private finishPoly(): void {
    const pts = this.poly;
    this.create(() => {
      this.addParts(convexParts(pts));
      this.poly = [];
    });
  }

  /** Add a box with corners a and b: to the scoped body while editing in place, else as a new body. One undo step. */
  private placeBox(a: Pt, b: Pt): void {
    this.pending = null;
    this.create(() => {
      const x0 = Math.min(a.x, b.x);
      const x1 = Math.max(a.x, b.x);
      const y0 = Math.min(a.y, b.y);
      const y1 = Math.max(a.y, b.y);
      const corners = [
        { x: x0, y: y0 },
        { x: x1, y: y0 },
        { x: x1, y: y1 },
        { x: x0, y: y1 },
      ];
      this.addParts(convexParts(corners));
    });
  }

  /** Add a circle of radius r around c (see addCircle). One undo step. */
  private placeCircle(c: Pt, r: number): void {
    this.pending = null;
    this.create(() => this.addCircle(c, r));
  }

  /** Box by taps: the first tap sets a corner, the second completes the box. */
  private tapCorner(s: Pt): void {
    if (!this.pending) {
      this.pending = s;
      this.note = "";
      this.notify();
      return;
    }
    const a = this.pending;
    if (Math.abs(s.x - a.x) < MIN_SIZE || Math.abs(s.y - a.y) < MIN_SIZE) {
      this.note = "Tap a corner away from the first.";
      this.notify();
      return;
    }
    this.placeBox(a, s);
  }

  /** Circle by taps: the first tap sets the centre, the second sets the radius. */
  private tapCentre(s: Pt): void {
    if (!this.pending) {
      this.pending = s;
      this.note = "";
      this.notify();
      return;
    }
    const c = this.pending;
    this.placeCircle(c, Math.max(MIN_RADIUS, dist(c, s)));
  }

  /** Add convex world-space parts as polygon shapes: to the scoped body while editing in place, else as a new body. */
  private addParts(parts: Pt[][]): void {
    const scope = this.scope;
    if (scope) {
      const xf = bodyXf(getList(this.doc, "body")[scope.index]!);
      this.addScoped(scope.index, localPolyShapes(parts.map((part) => part.map((p) => toLocal(xf, p))), this.colour).map((s) => withStroke(s, this.strokeStyle)));
      return;
    }
    const box = bbox(parts.flat());
    const centre = { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
    const shapes = polyShapes(parts, centre, bodyColor(nextBodyId(this.doc))).map((s) => withStroke(s, this.strokeStyle));
    const made = addBody(this.doc, shapes, centre);
    this.commitWith(made.doc, [{ kind: "body", i: made.index }]);
  }

  /** Add a circle at world point c: to the scoped body while editing in place, else as a new body. */
  private addCircle(c: Pt, r: number): void {
    const scope = this.scope;
    if (scope) {
      const xf = bodyXf(getList(this.doc, "body")[scope.index]!);
      this.addScoped(scope.index, [withStroke(circleShape(r, this.colour, toLocal(xf, c)), this.strokeStyle)]);
      return;
    }
    const made = addBody(this.doc, [withStroke(circleShape(r, bodyColor(nextBodyId(this.doc))), this.strokeStyle)], c);
    this.commitWith(made.doc, [{ kind: "body", i: made.index }]);
  }

  /** Append shapes to the body at `index` and select them. One undo step. */
  private addScoped(index: number, shapes: Obj[]): void {
    const made = addShapes(this.doc, index, shapes);
    this.commitScoped(made.doc, shapes.map((_, i) => made.first + i));
  }

  private commitScoped(next: Obj, shapeSel: number[]): void {
    this.history.set(next);
    this.selection = [];
    this.shapeSel = shapeSel;
    this.scheduleDraft();
    this.notify();
    this.paint();
  }

  /** Edit inside a body: its shapes become selectable and the other bodies are dimmed. */
  private enterScope(index: number): void {
    this.cancelGesture();
    this.scopeId = bodyIdAt(this.doc, index);
    this.selection = [];
    this.shapeSel = [];
    this.poly = [];
    this.jointFrom = null;
    this.note = "";
    this.notify();
    this.paint();
  }

  /** Leave the body being edited in place (Esc, double-click on empty space, or the notice's button). */
  leaveScope(): void {
    if (this.scopeId === null) return;
    this.cancelGesture();
    this.scopeId = null;
    this.shapeSel = [];
    this.note = "";
    this.notify();
    this.paint();
  }

  /** Leave the scope when its body is gone (deleted, merged away, or undone past its creation). */
  private dropStaleScope(): void {
    if (this.scopeId !== null && !this.scope) {
      this.scopeId = null;
      this.shapeSel = [];
    }
  }

  /** After undo or redo: keep the selected refs the restored map still has, drop the rest. */
  private keepExistingSelection(): void {
    this.selection = this.selection.filter((r) => r.i < getList(this.doc, r.kind).length);
  }

  /** True when this press completes a double tap or click: same spot and close in time. */
  private tapped(p: Pt): boolean {
    const now = performance.now();
    const prev = this.lastTap;
    this.lastTap = { t: now, p };
    if (!prev || now - prev.t > DOUBLE_MS || dist(prev.p, p) > DOUBLE_PX) return false;
    this.lastTap = null;
    return true;
  }

  /** Ctrl+click: add the item under `raw` to the selection, or take it out (a shape while editing in place). */
  private toggleAt(raw: Pt): void {
    const tol = HIT_PX / this.view.scale;
    const scope = this.scope;
    if (scope) {
      const body = getList(this.doc, "body")[scope.index];
      const si = body ? shapeAt(body, raw, tol) : null;
      if (si === null) return;
      this.shapeSel = scope.shapes.includes(si) ? scope.shapes.filter((i) => i !== si) : [...scope.shapes, si];
    } else {
      const ref = hitTest(this.doc, raw, tol);
      if (!ref) return;
      const was = this.selection.some((r) => sameRef(r, ref));
      this.selection = was ? this.selection.filter((r) => !sameRef(r, ref)) : [...this.selection, ref];
    }
    this.notify();
  }

  /** Double-click: enter the body under the pointer, or leave the scope when the pointer is on empty space. False when neither applies. */
  private enterOrLeave(raw: Pt, tol: number): boolean {
    const scope = this.scope;
    if (scope) {
      const body = getList(this.doc, "body")[scope.index]!;
      if (shapeAt(body, raw, tol) !== null) return false;
      this.leaveScope();
      return true;
    }
    const bi = this.bodyUnder(raw, tol);
    if (bi === null) return false;
    this.enterScope(bi);
    return true;
  }

  /** Index of the body a press lands on: only the scoped body (on one of its shapes) while editing in place. */
  private bodyUnder(raw: Pt, tol: number): number | null {
    const scope = this.scope;
    if (scope) {
      const body = getList(this.doc, "body")[scope.index];
      return body && shapeAt(body, raw, tol) !== null ? scope.index : null;
    }
    const ref = hitTest(this.doc, raw, tol);
    return ref?.kind === "body" ? ref.i : null;
  }

  /** Select-tool press inside a body: a shape moves or joins the selection, empty space starts a box-select of shapes. */
  private scopedSelectDown(e: PointerEvent, p: Pt, raw: Pt, tol: number, s: Pt, scope: BodyScope): void {
    const body = getList(this.doc, "body")[scope.index]!;
    const shift = e.shiftKey;
    // One polygon selected in place: its corners drag, as a selected body's do.
    if (!shift && scope.shapes.length === 1) {
      const v = vertexAt(this.doc, scope.index, raw, tol);
      if (v) {
        this.gesture = { kind: "vertex", base: this.doc, bi: scope.index, si: v.si, k: v.k };
        return;
      }
    }
    const si = shapeAt(body, raw, tol);
    if (si !== null) {
      const was = scope.shapes.includes(si);
      const collapse = !shift && scope.shapes.length > 1 && was;
      if (shift) {
        this.shapeSel = was ? scope.shapes.filter((i) => i !== si) : [...scope.shapes, si];
        if (was) {
          this.notify();
          return;
        }
      } else if (!was) {
        this.shapeSel = [si];
      }
      this.gesture = { kind: "shapeMove", start: s, startPx: p, base: this.doc, bi: scope.index, sel: [...this.shapeSel], clicked: si, collapse, moved: false };
    } else {
      this.gesture = { kind: "shapeMarquee", a: raw, b: raw, keep: shift ? [...scope.shapes] : [], bi: scope.index };
      if (!shift) this.shapeSel = [];
    }
    this.notify();
  }

  /** Run a creation step; a failure is shown as the message and nothing changes. */
  private create(step: () => void): void {
    try {
      step();
      this.note = "";
    } catch (err) {
      this.note = errText(err);
      this.notify();
    }
    this.paint();
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    const { w, h } = this.size();
    // Some browsers report wheel deltas in lines or pages; scale them to pixels so a notch zooms the same everywhere.
    const px = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 16 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? e.deltaY * h : e.deltaY;
    this.zoomAt(this.pos(e), Math.exp(-px * 0.0015), w, h);
    this.paint();
  }

  private zoomAt(p: Pt, factor: number, w: number, h: number): void {
    const before = worldAt(this.view, w, h, p.x, p.y);
    const scale = clampScale(this.view.scale * factor);
    this.view = { scale, x: before.x - (p.x - w / 2) / scale, y: before.y - (p.y - h / 2) / scale };
    this.paint();
  }

  // Keys

  private onKey(e: KeyboardEvent): void {
    if (this.paused) return;
    // The Map menu is a dialog-role panel that stays in the DOM; its data-open flag is its open state.
    if (document.querySelector('dialog[open], [role="dialog"][data-open="true"]')) return;
    const t = e.target;
    // Ctrl+Z / Ctrl+Y in a field the user has not typed in: the map's undo, not the field's text undo.
    if (t instanceof HTMLInputElement && !this.typedFields.has(t) && (e.ctrlKey || e.metaKey) && !e.altKey && ["z", "y"].includes(e.key.toLowerCase())) {
      e.preventDefault();
      if (e.key.toLowerCase() === "y" || e.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement) return;
    if (t instanceof HTMLElement && t.isContentEditable) return;
    if (e.code === "Space" && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      // Ctrl+Space starts test play, as in Hitbox. Plain Space keeps panning below.
      if (t !== this.canvas && t !== document.body) return;
      if (!e.repeat) this.onTest?.();
      e.preventDefault();
      return;
    }
    if (e.code === "Space") {
      // Space activates a focused button, link or summary; it pans only when focus is on the canvas or the page.
      if (t !== this.canvas && t !== document.body) return;
      if (!e.repeat) this.spaceDown = true;
      e.preventDefault();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod) {
      if (key === "z") {
        if (e.shiftKey) this.redo();
        else this.undo();
      } else if (key === "y") {
        this.redo();
      } else if (key === "a") {
        this.selectAll();
      } else if (key === "c") {
        if ((window.getSelection()?.toString() ?? "") !== "") return;
        if (!this.copySelection()) return;
      } else if (key === "x") {
        if (!this.cutSelection()) return;
      } else if (key === "v") {
        if (!this.pasteSelection()) return;
      } else {
        return;
      }
      e.preventDefault();
      return;
    }
    if (e.altKey) return;
    if (e.key === "Delete" || e.key === "Backspace") {
      this.removeSelection();
    } else if (e.key === "Escape") {
      this.escape();
    } else if (e.key === "Enter") {
      // A focused button takes Enter as its own activation, except the tool buttons, which place at the view centre.
      if (t instanceof HTMLButtonElement && !t.classList.contains("editor-tool")) return;
      if (e.shiftKey) {
        if (this.activeTool !== "poly") return;
        if (this.poly.length >= 3) this.finishPoly();
        else {
          this.note = "Place at least 3 points to close the shape.";
          this.notify();
        }
      } else if (!this.placeAtView()) return;
    } else if (e.key.startsWith("Arrow")) {
      const big = e.shiftKey;
      const sx = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
      const sy = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
      if (this.selection.length === 0 && !this.scope?.shapes.length) this.pan(sx * (big ? 240 : 80), sy * (big ? 240 : 80));
      else this.nudge(sx * (big ? 10 : 1), sy * (big ? 10 : 1));
    } else if (e.key === "[" || e.key === "]") {
      this.cycle(e.key === "]" ? 1 : -1);
    } else if (TOOL_KEYS[key] && !e.shiftKey) {
      this.setTool(TOOL_KEYS[key]);
    } else {
      return;
    }
    e.preventDefault();
  }

  private escape(): void {
    if (this.gesture) this.cancelGesture();
    else if (this.poly.length) this.poly = [];
    else if (this.jointFrom) this.jointFrom = null;
    else if (this.pending) this.pending = null;
    else if (this.scope) {
      this.leaveScope();
      return;
    } else if (this.activeTool !== "select") this.activeTool = "select";
    else if (this.selection.length) this.selection = [];
    else return;
    this.note = "";
    this.notify();
    this.paint();
  }

  /** Enter: what a tap at the view centre does; a box or circle with nothing started gets the default size. False when the tool places nothing. */
  private placeAtView(): boolean {
    const { w, h } = this.size();
    const raw = worldAt(this.view, w, h, w / 2, h / 2);
    const s = this.snap(raw);
    const tol = HIT_PX / this.view.scale;
    switch (this.activeTool) {
      case "select":
        return false;
      case "rect":
        if (this.pending) this.tapCorner(s);
        else {
          // The default box's half-size on the grid, so its edges land on grid lines like a drawn box's.
          const step = this.snapStep();
          const half = step > 0 ? Math.max(step, Math.round(KEY_PX / this.view.scale / step) * step) : KEY_PX / this.view.scale;
          this.placeBox({ x: s.x - half, y: s.y - half }, { x: s.x + half, y: s.y + half });
        }
        break;
      case "circle":
        if (this.pending) this.tapCentre(s);
        else this.placeCircle(s, KEY_PX / this.view.scale);
        break;
      case "poly":
        this.poly.push(s);
        this.notify();
        break;
      case "joint":
        this.jointDown(raw, s, tol);
        break;
      case "fill":
        this.fillDown(raw, tol);
        break;
      default:
        this.placeMarker(this.activeTool, s);
    }
    this.paint();
    return true;
  }

  /** [ and ]: select the previous or next entity, or shape while editing in place. */
  private cycle(step: 1 | -1): void {
    const scope = this.scope;
    if (scope) {
      const n = list(getList(this.doc, "body")[scope.index] ?? {}, BODY.shapes).length;
      if (n === 0) return;
      const cur = scope.shapes.length === 1 ? scope.shapes[0]! : step > 0 ? -1 : 0;
      this.shapeSel = [(((cur + step) % n) + n) % n];
    } else {
      const all: Ref[] = [];
      for (const kind of KIND_ORDER) getList(this.doc, kind).forEach((_, i) => all.push({ kind, i }));
      if (all.length === 0) return;
      const cur = this.selection.length === 1 ? all.findIndex((r) => sameRef(r, this.selection[0]!)) : -1;
      const next = cur < 0 ? (step > 0 ? 0 : all.length - 1) : (cur + step + all.length) % all.length;
      this.selection = [all[next]!];
    }
    this.notify();
    this.paint();
  }

  /** Pan the view by a screen offset in pixels (arrow keys with nothing selected). */
  private pan(dx: number, dy: number): void {
    this.view = { ...this.view, x: this.view.x + dx / this.view.scale, y: this.view.y + dy / this.view.scale };
    this.paint();
  }

  // Helpers

  /** Drop the gesture in progress, restoring the map it started from. */
  private cancelGesture(): void {
    const g = this.gesture;
    if (!g) return;
    this.gesture = null;
    if ("base" in g) this.history.live(g.base);
    this.notify();
  }

  private commitWith(next: Obj, sel: Ref[]): void {
    this.history.set(next);
    this.dropStaleScope();
    this.selection = sel;
    this.scheduleDraft();
    this.notify();
    this.paint();
  }

  private afterHistory(): void {
    this.dropStaleScope();
    this.scheduleDraft();
    this.notify();
    this.paint();
  }

  private snapStep(): number {
    return num(asObj(this.doc[MAP.settings]), SETTINGS.snap, 0.5);
  }

  private snap(p: Pt): Pt {
    const step = this.snapStep();
    if (step <= 0) return p;
    return { x: Math.round(p.x / step) * step, y: Math.round(p.y / step) * step };
  }

  /** The original's box drag, per axis on the snap grid: `anchor` is the corner that stays put and `p` the moving one. The anchor is the start snapped down, or up once the pointer is below it (the box then runs from the start's ceiling). */
  private dragBox(origin: Pt, anchor: Pt, ptr: Pt): { anchor: Pt; p: Pt } {
    const step = this.snapStep();
    const axis = (o: number, a: number, q: number) =>
      q < a ? { a: ceilTo(o, step), p: floorTo(q, step) } : { a: floorTo(o, step), p: ceilTo(q, step) };
    const x = axis(origin.x, anchor.x, ptr.x);
    const y = axis(origin.y, anchor.y, ptr.y);
    return { anchor: { x: x.a, y: y.a }, p: { x: x.p, y: y.p } };
  }

  private size(): { w: number; h: number } {
    return { w: this.canvas.clientWidth, h: this.canvas.clientHeight };
  }

  private pos(e: MouseEvent): Pt {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private worldOf(p: Pt): Pt {
    const { w, h } = this.size();
    return worldAt(this.view, w, h, p.x, p.y);
  }

  private preview(): Preview | null {
    const g = this.gesture;
    if (g?.kind === "rect" && g.moved) return { kind: "rect", a: g.anchor, b: g.p };
    if (g?.kind === "circle" && g.moved) {
      const { c, r } = circleOf(g.anchor, g.p);
      return { kind: "circle", c, r: { x: c.x + r, y: c.y } };
    }
    if (g?.kind === "marquee") return { kind: "rect", a: g.a, b: g.b };
    if (this.pending && this.activeTool === "rect") return { kind: "rect", a: this.pending, b: this.hover ?? this.pending };
    if (this.pending && this.activeTool === "circle") return { kind: "circle", c: this.pending, r: this.hover ?? this.pending };
    if (this.activeTool === "poly" && this.poly.length) return { kind: "poly", pts: this.poly, cursor: this.hover };
    if (this.activeTool === "joint" && this.jointFrom) return { kind: "joint", from: this.jointFrom.w, cursor: this.hover };
    return null;
  }

  /** The bodies the current gesture moves: drawn live over the static layer of the gesture's start doc. */
  private movingBodies(): Scene["moving"] {
    const g = this.gesture;
    if (g?.kind === "move") return { base: g.base, bodies: g.refs.filter((r) => r.kind === "body").map((r) => r.i) };
    if (g?.kind === "shapeMove") return { base: g.base, bodies: [g.bi] };
    return null;
  }

  private paint(): void {
    if (this.paintFrame) return;
    this.paintFrame = requestAnimationFrame(() => {
      this.paintFrame = 0;
      this.draw();
    });
  }

  private draw(): void {
    if (!this.fitted) this.fit();
    const scope = this.scope;
    const scene: Scene = { sel: this.selection, preview: this.preview(), scope: scope ? { bi: scope.index, shapes: scope.shapes } : null, moving: this.movingBodies() };
    drawMap(this.canvas, this.doc, this.view, scene);
    // Pans and zooms do not notify; the frame that draws a new view is where Reset zoom's state can change.
    const fit = this.atFit;
    if (fit !== this.fitShown) {
      this.fitShown = fit;
      this.notify();
    }
  }

  private notify(): void {
    this.onChange();
  }

  private scheduleDraft(): void {
    if (!this.draft) return;
    clearTimeout(this.draftTimer);
    this.draftTimer = window.setTimeout(() => {
      if (!saveDraft(this.doc)) this.note = "Could not save the draft: browser storage is full.";
    }, DRAFT_MS);
  }

  private listen(target: EventTarget, type: string, fn: (e: Event) => void, options?: AddEventListenerOptions): void {
    target.addEventListener(type, fn, options);
    this.cleanups.push(() => target.removeEventListener(type, fn, options));
  }
}

