// Map editor interaction: tools, selection, pointer gestures, view, keys and clipboard.
// The document lives in a History, so every finished gesture is one undo step.
// Gestures show their work live (history.live) and settle once on release.

import { h } from "../ui/dom";
import { restSnow } from "../ui/season";
import { type AlignEdge, type Axis, type Box, type Pt, boxOf, convexParts, nearestEdge, rotatePt, unionBox } from "./geom";
import { History } from "./history";
import {
  KIND_ORDER,
  type BodyScope,
  type ClipboardData,
  type JointEnd,
  type Ref,
  type Stroke,
  addBody,
  addJoint,
  addMarker,
  addShapes,
  bodyIdAt,
  bodyIndexById,
  bodyXf,
  circleShape,
  clipText,
  copyRefs,
  copyShapes,
  drawOrder,
  getList,
  groupBodies,
  hitTest,
  insertCorner,
  isCircle,
  isPickable,
  isSlider,
  joinedPieces,
  jointHidden,
  jointPoint,
  jointRefusal,
  localPolyShapes,
  mapShape,
  mergeBodies,
  moveRefs,
  moveShapes,
  moveSharedVertex,
  parallaxOffset,
  parseClip,
  pasteClipboard,
  pasteShapes,
  patchBodyShapes,
  patchEntity,
  patchShapes,
  polyShapes,
  refCenter,
  removeCorner,
  removeRefs,
  removeShapes,
  sameRef,
  setBodyShapes,
  setJointAnchor,
  settleCorners,
  shapeAt,
  shapeLocal,
  shapeWorld,
  toLocal,
  toWorld,
  ungroupBodies,
  withStroke,
} from "./model";
import {
  type Order,
  alignRefs,
  alignShapes,
  distributeRefs,
  distributeShapes,
  flipRefs,
  flipShapes,
  localBox,
  orderBodies,
  orderShapes,
  pivotOf,
  resizeShapes,
  restackBodies,
  rotateRefs,
  rotateShapes,
  selectionBox,
  shapeBoxes,
  sizeOf,
  units,
} from "./transform";
import { type Handle, type MarkerKind, type Preview, type Scene, type View, clampScale, drawMap, fitView, mapBounds, screenAt, worldAt } from "./view";
import { BODY, MAP, MOTION_DYNAMIC, MOTION_STATIC, SETTINGS, SETTINGS_DEFAULTS, SHAPE, SHAPE_DEFAULTS, SPAWN, TURRET, type Obj, asObj, emptyDoc, list, num, withField } from "./schema";

/** Grapple points have no effect in the game, so there is no tool for them; maps that have them keep them. */
export type Tool = "select" | "rect" | "circle" | "poly" | "joint" | "fill" | Exclude<MarkerKind, "grapple">;

/** Keys that switch tools (no modifier). */
const TOOL_KEYS: Record<string, Tool> = {
  q: "select",
  w: "rect",
  e: "circle",
  r: "poly",
  j: "joint",
  t: "spawn",
  i: "turret",
  y: "cap",
  u: "fill",
};

const HIT_PX = 8;
/** A finger is less exact than a mouse: handles and taps reach further. */
const TOUCH_HANDLE_PX = 22;
const TOUCH_HIT_PX = 16;
const DRAG_PX = 3;
/** A box or circle press that moves less than this is a tap (a corner or centre), not a tiny drag: a finger wobbles a few pixels. */
const TAP_PX = 8;
/** Smallest box the editor creates, in map units. */
const MIN_SIZE = 1;
/** The original clamps a circle's radius to half a unit (its circle drag), so a small drag makes the smallest circle rather than none. */
const MIN_RADIUS = 0.5;
/** Smallest side or radius a resize handle leaves. */
const MIN_SIDE = 0.1;
/** Half the side of a box, or the radius of a circle, that Enter places at the view centre (screen pixels, so it reads the same at any zoom). */
const KEY_PX = 40;
/** Joints made by the joint tool are pivots; the inspector changes the kind. */
const JOINT_PIVOT = 1;
/** Density of a drawn body, as the original's editor writes it (a map without the key means 1). */
const DRAWN_DENSITY = 3;
/** Canvas px the edit buttons cover along the bottom: a selection there counts as out of sight. */
const EDIT_BAR_PX = 64;
/** Resize cursors by the handle's direction from its shape, in eighths of a turn from the right, halved. */
const RESIZE_CURSORS = ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"] as const;
const DOUBLE_MS = 350;
const DOUBLE_PX = 12;
/** Repeats of a nudge, or colour changes while a picker is open, within this long join one undo step. */
const NUDGE_GROUP_MS = 500;
const PAINT_GROUP_MS = 1000;
/** Corner and size handles show only on shapes at least this wide on screen, so a drag on a small body moves it. A box
 *  twice this long keeps its resize handles however thin: its middle is far from every corner. */
const HANDLE_MIN_PX = 48;
const ROTATE_HANDLE_PX = 22;
/** The original's rotate steps; Shift turns in 15 degree steps. */
const TURN_STEP = Math.PI / 64;
const TURN_SHIFT_STEP = Math.PI / 12;
/** The fill of new shapes: visible on a new map's blue background and on a white one. */
const DEFAULT_FILL = 0xe8a33b;
/** Zoom to selection never frames less than this many map units. */
const MIN_ZOOM_BOX = 6;
const ZERO: Pt = { x: 0, y: 0 };

interface Anchor {
  body: number;
  p: Pt;
  /** World position. */
  w: Pt;
}

/** Edges and centres of what stays put during a move, sorted, and the moving selection's bounds at its start. */
interface GuideLines {
  x: Float64Array;
  y: Float64Array;
  box: Box;
}

/** What a move drags: `base` is the map at the press, `from` the map the offsets apply to (with the copies of an Alt+drag). */
interface Drag {
  /** Press position on the map and on the canvas. */
  start: Pt;
  startPx: Pt;
  base: Obj;
  from: Obj;
  copy: boolean;
  collapse: boolean;
  moved: boolean;
  delta: Pt;
  lines: GuideLines | null;
}

/** A group or lone item as one thing to box-select: selected when any of its centres is inside. */
interface BoxUnit {
  refs: Ref[];
  centres: Pt[];
  kept: boolean;
}

interface Reshape {
  base: Obj;
  startPx: Pt;
  moved: boolean;
}

type Gesture =
  /** `bodies` and `joints` are the indices in `refs` of those kinds, listed once for drawing. */
  | (Drag & { kind: "move"; refs: Ref[]; before: Ref[]; clicked: Ref[]; bodies: number[]; joints: number[] })
  | (Drag & { kind: "shapeMove"; bi: number; sel: number[]; before: number[]; clicked: number })
  | (Reshape & { kind: "vertex"; bi: number; si: number; k: number; to: Pt })
  /** A box corner `k`, or a circle's rim (`k` null). */
  | (Reshape & { kind: "resize"; bi: number; si: number; k: number | null })
  /** `handle` is the rotate handle as it was at the press: during the turn it is turned, not measured again. */
  | (Reshape & { kind: "rotate"; pivot: Pt; a0: number; angle: number; bodies: number[]; joints: number[]; handle: Extract<Handle, { kind: "rotate" }> })
  | (Reshape & { kind: "anchor"; ji: number; end: JointEnd })
  | { kind: "marquee"; a: Pt; b: Pt; keep: Ref[]; units: BoxUnit[] }
  /** `centres` are those of every shape of the body, read once. */
  | { kind: "shapeMarquee"; a: Pt; b: Pt; keep: number[]; centres: Pt[] }
  | { kind: "rect"; origin: Pt; anchor: Pt; p: Pt; startPx: Pt; moved: boolean }
  | { kind: "circle"; origin: Pt; anchor: Pt; p: Pt; startPx: Pt; moved: boolean }
  | { kind: "pan"; p0: Pt; v0: View; click: Pt | null; moved: boolean }
  /** A finger with a tool that places on a press: it places on release, so a pinch leaves nothing behind. */
  | { kind: "tap"; moved: false };

function dist(a: Pt, b: Pt): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

const add = (a: Pt, b: Pt): Pt => ({ x: a.x + b.x, y: a.y + b.y });
const sub = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, y: a.y - b.y });
const centreOf = (b: Box): Pt => ({ x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 });
const refKey = (r: Ref): string => `${r.kind}:${r.i}`;

function indicesOf(refs: readonly Ref[], kind: "body" | "joint"): number[] {
  return refs.flatMap((r) => (r.kind === kind ? [r.i] : []));
}

/** `refs` without the ones in `drop`. */
function without(refs: readonly Ref[], drop: readonly Ref[]): Ref[] {
  const gone = new Set(drop.map(refKey));
  return refs.filter((r) => !gone.has(refKey(r)));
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

/** A number for the pointer and size readout. */
function fmt(v: number): string {
  return String(Math.round(v * 100) / 100);
}

/** Whether a sorted array holds a value within `tol` of `v`. */
function hasNear(sorted: Float64Array, v: number, tol: number): boolean {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < v - tol) lo = mid + 1;
    else hi = mid;
  }
  return lo < sorted.length && sorted[lo]! <= v + tol;
}

function guideLines(stay: readonly Box[], box: Box): GuideLines {
  const x = new Float64Array(stay.length * 3);
  const y = new Float64Array(stay.length * 3);
  stay.forEach((b, i) => {
    x.set([b.minX, (b.minX + b.maxX) / 2, b.maxX], i * 3);
    y.set([b.minY, (b.minY + b.maxY) / 2, b.maxY], i * 3);
  });
  return { x: x.sort(), y: y.sort(), box };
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

/** Whether a point lies in the box spanned by a and b. */
function within(a: Pt, b: Pt): (p: Pt) => boolean {
  const x0 = Math.min(a.x, b.x);
  const x1 = Math.max(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const y1 = Math.max(a.y, b.y);
  return (p) => p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1;
}

export class EditorController {
  /** The open map's Undo history; `load` replaces it. */
  history = new History<Obj>(emptyDoc());
  private view: View = { x: 0, y: 0, scale: 1 };
  /** The view `fit` made last: while it is still the view, a resize fits again. Null before the first. */
  private fitted: View | null = null;
  private selection: Ref[] = [];
  private activeTool: Tool = "select";
  private gesture: Gesture | null = null;
  private pinch: { d0: number; m0: Pt; v0: View; w0: Pt } | null = null;
  private readonly pointers = new Map<number, Pt>();
  /** Where the pointer is on the map, snapped, or null off the canvas. */
  private hover: Pt | null = null;
  private poly: Pt[] = [];
  private jointFrom: Anchor | null = null;
  /** First corner or centre set by a tap; the next tap completes the box or circle. */
  private pending: Pt | null = null;
  private spaceDown = false;
  /** Alt is held: gestures leave the snap grid. */
  private free = false;
  /** True while test play runs: pointers and keys belong to the game then. */
  private paused = false;
  private destroyed = false;
  /** Map id of the body being edited in place, or null. */
  private scopeId: number | null = null;
  /** Selected shape indices of the body being edited in place. */
  private shapeSel: number[] = [];
  /** The corner of a selected shape that Delete removes. */
  private corner: { si: number; k: number } | null = null;
  /** Body ids hidden on the canvas. Never part of the map. */
  private hidden: ReadonlySet<number> = new Set();
  private selectMoreOn = false;
  private guides: Scene["guides"] = null;
  /** The last select-tool press, for double-click and double-tap detection. */
  private lastTap: { t: number; p: Pt } | null = null;
  private paintFrame = 0;
  private box: { w: number; h: number } | null = null;
  private note = "";
  private shownZoom = 100;
  private colour = DEFAULT_FILL;
  /** The outline tool value: new shapes take it, and so does the selection when it changes. */
  private strokeStyle: Stroke = { width: 0, colour: 0xffffff };
  private clipboard: ClipboardData | null = null;
  /** The clipboard as text, to tell a new clip (copied in another tab) from the one held. */
  private clipSent = "";
  private pasteCount = 0;
  /** The last nudge or paint: its result, what it was, and when. A repeat soon after joins its undo step. */
  private lastEdit: { doc: Obj; key: string; t: number } | null = null;
  /** Text fields the user has typed in since their last change event; Ctrl+Z there stays native. */
  private readonly typedFields = new WeakSet<EventTarget>();
  /** Tells this map's clips from those of other tabs and maps: pasted elsewhere, they drop references outside them. */
  private readonly tab = Math.random().toString(36).slice(2);
  private mapEpoch = 0;
  private counted: { doc: Obj; shapes: PhysicsShapes } | null = null;
  private boxed: { doc: Obj; sel: readonly Ref[]; box: Box | null } | null = null;
  private readonly readout = h("p", { class: "editor-readout", "aria-hidden": "true" });
  private readonly cleanups: (() => void)[] = [];
  /** Ctrl+Space: start test play. The screen sets it, since the test play flow lives there. */
  onTest: (() => void) | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly onChange: () => void,
  ) {
    canvas.after(this.readout);
    this.listen(canvas, "pointerdown", (e) => this.onDown(e as PointerEvent));
    this.listen(canvas, "pointermove", (e) => this.onMove(e as PointerEvent));
    this.listen(canvas, "pointerup", (e) => this.onUp(e as PointerEvent));
    this.listen(canvas, "pointercancel", (e) => this.onCancel(e as PointerEvent));
    this.listen(canvas, "pointerleave", () => {
      if (this.pointers.size === 0) {
        this.hover = null;
        this.showReadout();
        this.paint();
      }
    });
    this.listen(canvas, "wheel", (e) => this.onWheel(e as WheelEvent), { passive: false });
    this.listen(canvas, "contextmenu", (e) => e.preventDefault());
    this.listen(window, "keydown", (e) => this.onKey(e as KeyboardEvent));
    this.listen(window, "keyup", (e) => {
      const key = e as KeyboardEvent;
      if (key.code === "Space") this.spaceDown = false;
      // Alt released alone would focus the browser's menu in the middle of a drag.
      if (key.key === "Alt" && this.gesture) key.preventDefault();
    });
    this.listen(window, "paste", (e) => this.onPaste(e as ClipboardEvent));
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
    const index = bodyIndexById(this.doc, this.scopeId);
    if (index < 0) return null;
    const count = list(getList(this.doc, "body")[index]!, BODY.shapes).length;
    return { index, id: this.scopeId, shapes: this.shapeSel.filter((i) => i < count) };
  }

  get fillColour(): number {
    return this.colour;
  }

  get strokeWidth(): number {
    return this.strokeStyle.width;
  }

  get strokeColour(): number {
    return this.strokeStyle.colour;
  }

  /** The map's physics shapes, lagVerdict's input (see physicsShapes). */
  get physicsShapes(): PhysicsShapes {
    const doc = this.doc;
    if (this.counted?.doc !== doc) this.counted = { doc, shapes: physicsShapes(doc) };
    return this.counted.shapes;
  }

  /** Zoom relative to the game view, in percent. */
  get zoomPercent(): number {
    const { w } = this.size();
    return w === 0 ? 100 : (this.view.scale / fitView(this.doc, w).scale) * 100;
  }

  get canUndo(): boolean {
    return this.history.canUndo || this.drawing !== null;
  }

  get canRedo(): boolean {
    return this.history.canRedo;
  }

  /** A shape begun by taps: whether it can close (a polygon), or what the second tap picks (box, circle, joint). */
  get drawing(): { canFinish: boolean; next: null } | { canFinish: false; next: string } | null {
    if (this.poly.length) return { canFinish: this.poly.length >= 3, next: null };
    if (this.jointFrom) return { canFinish: false, next: "Pick the second body" };
    if (!this.pending) return null;
    return { canFinish: false, next: this.activeTool === "circle" ? "Pick where the edge goes" : "Pick the opposite corner" };
  }

  /** Taps add to the selection, as Shift+click does: for touch, which has no Shift. */
  get selectMore(): boolean {
    return this.selectMoreOn;
  }

  setSelectMore(on: boolean): void {
    this.selectMoreOn = on;
    this.notify();
  }

  /** One line of instructions for the current tool. */
  get hint(): string {
    switch (this.activeTool) {
      case "select":
        if (this.corner) return "Delete removes the corner. Drag it to move it. Esc deselects it.";
        if (this.scope) {
          return this.scope.shapes.length
            ? "Drag to move (Alt+drag copies). Double-click an edge to add a corner. [ and ] pick another shape. Esc goes back."
            : "Click a shape, or drag a box around several. Esc goes back.";
        }
        if (this.selection.length === 1 && this.selection[0]!.kind === "joint") return "Drag an end to move it. Delete removes the joint.";
        if (this.selection.length === 1 && this.selection[0]!.kind === "body") {
          return "Drag or arrow keys to move. Double-click to edit its shapes. Alt+drag or Ctrl+D copies. Delete removes.";
        }
        return this.selection.length
          ? "Drag or arrow keys to move (Shift: 10 units). Alt+drag or Ctrl+D copies. Delete removes."
          : "Click or drag to select. Scroll to zoom. Right-drag or arrow keys move the view.";
      case "rect":
        if (this.pending) return "Click the opposite corner, or press Enter for the view centre. Esc cancels.";
        return "Drag a box, or click two corners. Hold Alt to leave the grid. Enter places one at the view centre.";
      case "circle":
        if (this.pending) return "Click where the edge goes, or press Enter for the view centre. Esc cancels.";
        return "Drag a box to fit a circle in it, or click its centre then its edge.";
      case "poly":
        return this.poly.length
          ? "Click points in order. Click the first point or press Shift+Enter to close. Ctrl+Z removes the last point."
          : "Click to place the first point of the shape.";
      case "joint":
        return this.jointFrom
          ? "Now click the second body. Empty space is the ground."
          : "Click the first body to join. Empty space is the ground.";
      case "fill":
        return "Click a shape to give it the fill and outline. Enter paints the shape at the view centre.";
      case "spawn":
        return "Click where players appear. Test play needs at least one spawn.";
      case "turret":
        return "Click to place a turret. It shoots players inside its range.";
      case "cap":
        return "Click to place a capture zone.";
    }
  }

  /** The last error or notice, empty when there is none. */
  get message(): string {
    return this.note;
  }

  setFillColour(colour: number): void {
    this.colour = colour;
    this.paintSelection("fill", { [SHAPE.color]: colour });
  }

  /** Outline width in reference pixels (0 = none) for new shapes and the selection. */
  setStrokeWidth(width: number): void {
    this.strokeStyle = { ...this.strokeStyle, width };
    this.paintSelection("width", { [SHAPE.outlineWidth]: width });
  }

  setStrokeColour(colour: number): void {
    this.strokeStyle = { ...this.strokeStyle, colour };
    this.paintSelection("outline", { [SHAPE.outlineColor]: colour });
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
    this.corner = null;
    this.activeTool = tool;
    this.note = dropped ? "The unfinished polygon was discarded." : "";
    this.notify();
    this.paint();
  }

  /** Replace the whole map (opened file, built-in map, new map). Undo starts empty unless `history`, ending at `doc`, is given. */
  load(doc: Obj, history = new History(doc)): void {
    this.cancelGesture();
    this.history = history;
    this.selection = [];
    this.scopeId = null;
    this.hidden = new Set();
    // Entity clips record the map they were copied from; pasting them into another map drops what they reference outside the clip.
    this.mapEpoch += 1;
    this.shapeSel = [];
    this.corner = null;
    this.lastTap = null;
    this.lastEdit = null;
    this.poly = [];
    this.jointFrom = null;
    this.pending = null;
    this.note = "";
    this.fitted = null;
    this.fit();
    this.notify();
    this.paint();
  }

  /** Replace the map with `next` as one undo step; the selection is kept. */
  commit(next: Obj): void {
    if (next === this.doc) return;
    this.history.set(next);
    this.afterHistory();
  }

  get hasSelection(): boolean {
    return this.selection.length > 0 || (this.scope?.shapes.length ?? 0) > 0;
  }

  /** Whether Paste can do anything: something was copied here, or the system clipboard can be read. */
  get hasClipboard(): boolean {
    return this.clipboard !== null || navigator.clipboard?.readText !== undefined;
  }

  copySelection(): boolean {
    const scope = this.scope;
    const data = scope ? copyShapes(this.doc, scope.index, scope.shapes) : copyRefs(this.doc, this.selection, this.source());
    if (!data) return false;
    this.clipboard = data;
    this.clipSent = clipText(data);
    this.pasteCount = 0;
    // Another tab can paste it too. Without clipboard access the copy still works in this one.
    navigator.clipboard?.writeText(this.clipSent).catch(() => {});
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

  /** Paste, taking a clip copied in another tab from the system clipboard (the Paste button; Ctrl+V comes as an event). */
  async pasteSelection(): Promise<void> {
    try {
      const clip = parseClip(await navigator.clipboard.readText());
      if (clip) this.takeClip(clip);
    } catch {
      // No clipboard access: paste what was copied here.
    }
    if (!this.destroyed) this.paste();
  }

  removeSelection(): void {
    const scope = this.scope;
    if (scope) {
      if (this.corner) {
        this.deleteCorner(scope.index, this.corner);
        return;
      }
      if (scope.shapes.length === 0) return;
      this.cancelGesture();
      this.commitScoped(removeShapes(this.doc, scope.index, scope.shapes), []);
      return;
    }
    if (this.selection.length === 0) return;
    this.cancelGesture();
    this.commitWith(removeRefs(this.doc, this.selection), []);
  }

  undo(): void {
    if (this.drawing) {
      this.undoPoint();
      return;
    }
    this.cancelGesture();
    if (this.history.undo()) this.afterHistory();
    else this.notify();
  }

  redo(): void {
    this.cancelGesture();
    if (this.history.redo()) this.afterHistory();
    else this.notify();
  }

  /** Take back the last point (or the first corner, centre or anchor) of what is being drawn. */
  undoPoint(): void {
    if (this.poly.length) this.poly.pop();
    else if (this.jointFrom) this.jointFrom = null;
    else this.pending = null;
    this.note = "";
    this.notify();
    this.paint();
  }

  finishDrawing(): void {
    if (this.poly.length >= 3) this.finishPoly();
  }

  cancelDrawing(): void {
    this.poly = [];
    this.jointFrom = null;
    this.pending = null;
    this.note = "";
    this.notify();
    this.paint();
  }

  selectAll(): void {
    const scope = this.scope;
    if (scope) {
      const body = getList(this.doc, "body")[scope.index];
      this.setShapeSel(list(body ?? {}, BODY.shapes).map((_, i) => i));
    } else this.setSelection(this.everything());
    this.notify();
    this.paint();
  }

  /** Join the selected bodies into one body. One undo step; needs two or more bodies selected. */
  mergeSelected(): void {
    const idx = this.selectedBodies();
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

  // Arrange

  /** How many things align would move: shapes while editing in place, else groups and lone items. */
  get selectionCount(): number {
    const scope = this.scope;
    return scope ? scope.shapes.length : units(this.doc, this.selection).length;
  }

  /** Width and height of the one selected body or shape, in its own frame; null when it cannot be sized. */
  get selectionSize(): { w: number; h: number; round: boolean } | null {
    const target = this.sized();
    return target && sizeOf(target.shapes.filter((_, i) => target.idxs.includes(i)));
  }

  setSelectionSize(w: number, h: number): void {
    const target = this.sized();
    if (!target) return;
    this.cancelGesture();
    const resized = resizeShapes(
      target.shapes.filter((_, i) => target.idxs.includes(i)),
      Math.max(MIN_SIDE, w),
      Math.max(MIN_SIDE, h),
    );
    const shapes = target.shapes.map((s, i) => {
      const n = target.idxs.indexOf(i);
      return n < 0 ? s : resized[n]!;
    });
    this.commit(setBodyShapes(this.doc, target.bi, shapes));
  }

  rotateSelection(angle: number): void {
    const pivot = this.pivot();
    if (!pivot) return;
    this.cancelGesture();
    const scope = this.scope;
    this.commit(scope ? rotateShapes(this.doc, scope.index, scope.shapes, pivot, angle) : rotateRefs(this.doc, this.selection, pivot, angle));
  }

  flipSelection(axis: Axis, swapTeams = false): void {
    const pivot = this.pivot();
    if (!pivot) return;
    this.cancelGesture();
    const scope = this.scope;
    this.commit(scope ? flipShapes(this.doc, scope.index, scope.shapes, axis, pivot) : flipRefs(this.doc, this.selection, axis, pivot, swapTeams));
  }

  alignSelection(edge: AlignEdge): void {
    this.cancelGesture();
    const scope = this.scope;
    this.commit(scope ? alignShapes(this.doc, scope.index, scope.shapes, edge) : alignRefs(this.doc, this.selection, edge));
  }

  distributeSelection(axis: Axis): void {
    this.cancelGesture();
    const scope = this.scope;
    this.commit(scope ? distributeShapes(this.doc, scope.index, scope.shapes, axis) : distributeRefs(this.doc, this.selection, axis));
  }

  orderSelection(where: Order): void {
    this.cancelGesture();
    const scope = this.scope;
    if (scope) {
      const made = orderShapes(this.doc, scope.index, scope.shapes, where);
      if (made.doc !== this.doc) this.commitScoped(made.doc, made.shapes);
      return;
    }
    this.commit(orderBodies(this.doc, this.selectedBodies(), where));
  }

  /** Drag in the objects list: the body ends up `frontRank` places from the front. */
  moveInOrder(bodyIdx: number, frontRank: number): void {
    this.cancelGesture();
    const under = getList(this.doc, "body").length - 1 - frontRank;
    this.commit(restackBodies(this.doc, new Set([bodyIdx]), Math.max(0, under)));
  }

  /** Copy the selection one snap step down and right, without touching the clipboard. */
  duplicateSelection(): void {
    this.cancelGesture();
    const made = this.duplicated(this.doc);
    if (!made) return;
    const step = this.snapStep() || 1;
    const scope = this.scope;
    if (scope) this.commitScoped(moveShapes(made.doc, scope.index, made.shapes, step, step), made.shapes);
    else this.commitWith(moveRefs(made.doc, made.refs, step, step), made.refs);
  }

  // Objects list

  isHidden(bodyIdx: number): boolean {
    return this.hidden.has(bodyIdAt(this.doc, bodyIdx));
  }

  /** Hide a body on the canvas, for working behind it. Never saved. */
  setHidden(bodyIdx: number, on: boolean): void {
    this.cancelGesture();
    const id = bodyIdAt(this.doc, bodyIdx);
    const hidden = new Set(this.hidden);
    if (on) hidden.add(id);
    else hidden.delete(id);
    this.hidden = hidden;
    if (on) this.drop(bodyIdx);
    this.notify();
    this.paint();
  }

  setLocked(bodyIdx: number, on: boolean): void {
    this.cancelGesture();
    if (on) this.drop(bodyIdx);
    this.commit(patchEntity(this.doc, { kind: "body", i: bodyIdx }, { [BODY.editorLock]: on }));
  }

  /** Select items (locked and hidden ones too), and centre the view on them when `centre` is set. */
  select(refs: readonly Ref[], centre = false): void {
    this.cancelGesture();
    this.cancelDrawing();
    this.scopeId = null;
    this.shapeSel = [];
    this.activeTool = "select";
    this.setSelection([...refs]);
    const box = centre ? selectionBox(this.doc, refs) : null;
    if (box) this.view = { ...this.view, ...centreOf(box) };
    this.notify();
    this.paint();
  }

  get canGroup(): boolean {
    const bodies = getList(this.doc, "body");
    const groups = this.selectedBodies().map((i) => num(bodies[i]!, BODY.editorGroup, 0));
    return groups.length > 1 && (groups[0] === 0 || groups.some((g) => g !== groups[0]));
  }

  get canUngroup(): boolean {
    const bodies = getList(this.doc, "body");
    return this.selectedBodies().some((i) => num(bodies[i]!, BODY.editorGroup, 0) > 0);
  }

  groupSelection(): void {
    this.cancelGesture();
    this.commit(groupBodies(this.doc, this.selectedBodies()));
  }

  ungroupSelection(): void {
    this.cancelGesture();
    this.commit(ungroupBodies(this.doc, this.selectedBodies()));
  }

  // View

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
    this.record(next, "nudge", NUDGE_GROUP_MS);
  }

  /** Scale the view by `factor` around the canvas centre. */
  zoomBy(factor: number): void {
    const { w, h } = this.size();
    const c = { x: w / 2, y: h / 2 };
    this.zoomAt(c, factor, w, h);
  }

  /** The game's opening view, everything on the map, or the selection. */
  zoomTo(target: "game" | "all" | "selection"): void {
    const { w, h } = this.size();
    if (w === 0 || h === 0) return;
    if (target === "game") this.fit();
    else {
      const scope = this.scope;
      const box = target === "all" ? mapBounds(this.doc) : scope ? unionBox(shapeBoxes(this.doc, scope.index, scope.shapes)) : selectionBox(this.doc, this.selection);
      if (!box || !Number.isFinite(box.minX)) return;
      const bw = Math.max(box.maxX - box.minX, MIN_ZOOM_BOX);
      const bh = Math.max(box.maxY - box.minY, (MIN_ZOOM_BOX * h) / w);
      this.view = { ...centreOf(box), scale: clampScale(0.9 * Math.min(w / bw, h / bh)) };
    }
    this.note = { game: "Showing the game view.", all: "Showing the whole map.", selection: "Showing the selection." }[target];
    this.notify();
    this.paint();
  }

  fit(): void {
    const { w, h } = this.size();
    if (w === 0 || h === 0) return;
    this.view = this.fitted = fitView(this.doc, w);
  }

  /** Called when the canvas box changes size. */
  resize(): void {
    this.box = null;
    if (this.view === this.fitted || !this.fitted) this.fit();
    this.reveal();
    this.paint();
  }

  /** The inspector sheet or a turned phone can push the selection off the canvas or under the edit buttons: pan to it. */
  private reveal(): void {
    const { w, h } = this.size();
    const box = w > 0 && this.selection.length > 0 ? this.selectedBox() : null;
    if (!box) return;
    const a = screenAt(this.view, w, h, { x: box.minX, y: box.minY });
    const b = screenAt(this.view, w, h, { x: box.maxX, y: box.maxY });
    if (a.x >= 0 && b.x <= w && a.y >= 0 && b.y <= h - EDIT_BAR_PX) return;
    const c = centreOf(box);
    this.view = { ...this.view, x: c.x, y: c.y + EDIT_BAR_PX / 2 / this.view.scale };
  }

  /** Drop every listener. */
  destroy(): void {
    this.destroyed = true;
    cancelAnimationFrame(this.paintFrame);
    this.cancelGesture();
    for (const off of this.cleanups) off();
    this.cleanups.length = 0;
    this.readout.remove();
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
    restSnow();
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
    // Alt+drag on an object copies it instead, and its copies still snap.
    this.free = e.altKey && this.activeTool !== "select";
    const s = this.snap(raw);
    this.hover = s;
    const touch = e.pointerType === "touch";
    const tol = (touch ? TOUCH_HIT_PX : HIT_PX) / this.view.scale;
    switch (this.activeTool) {
      case "select":
        this.selectPress(e, p, raw, tol, touch);
        break;
      case "rect":
      case "circle": {
        const anchor = this.free ? raw : { x: floorTo(raw.x, this.snapStep()), y: floorTo(raw.y, this.snapStep()) };
        this.gesture = { kind: this.activeTool, origin: raw, anchor, p: s, startPx: p, moved: false };
        break;
      }
      default:
        if (touch) this.gesture = { kind: "tap", moved: false };
        else this.press(raw, s, tol);
    }
    this.showCursor(e);
    this.showReadout();
    this.paint();
  }

  /** A press with a tool that places at once: a polygon point, a joint end, paint or a marker. */
  private press(raw: Pt, s: Pt, tol: number): void {
    switch (this.activeTool) {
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
      case "spawn":
      case "turret":
      case "cap":
        this.placeMarker(this.activeTool, s);
    }
  }

  /** The pointer's shape says what a press there does. Fingers have none. */
  private showCursor(e: PointerEvent): void {
    if (e.pointerType === "touch") return;
    const cursor = this.cursorAt(this.pos(e));
    if (this.canvas.style.cursor !== cursor) this.canvas.style.cursor = cursor;
  }

  private cursorAt(p: Pt): string {
    const g = this.gesture;
    switch (g?.kind) {
      case "pan":
      case "rotate":
        return "grabbing";
      case "move":
      case "shapeMove":
        return g.copy ? "copy" : "move";
      case "resize":
        // Keep the cursor the drag started with.
        return this.canvas.style.cursor;
      case "vertex":
      case "anchor":
        return "move";
      case "marquee":
      case "shapeMarquee":
        return "default";
      case "rect":
      case "circle":
      case "tap":
        return "crosshair";
    }
    if (this.spaceDown) return "grab";
    if (this.activeTool !== "select") return this.activeTool === "fill" ? "pointer" : "crosshair";
    const handle = this.handleAt(p, false);
    switch (handle?.kind) {
      case "rotate":
        return "grab";
      case "vertex":
      case "anchor":
        return "move";
      case "box":
      case "radius": {
        const body = getList(this.doc, "body")[handle.bi]!;
        const shape = asObj(list(body, BODY.shapes)[handle.si]);
        const centre = add(toWorld(bodyXf(body), { x: num(shape, SHAPE.x, 0), y: num(shape, SHAPE.y, 0) }), parallaxOffset(this.doc, body));
        const d = sub(handle.at, centre);
        return RESIZE_CURSORS[((Math.round(Math.atan2(d.y, d.x) / (Math.PI / 4)) % 4) + 4) % 4]!;
      }
    }
    const raw = this.worldOf(p);
    const tol = HIT_PX / this.view.scale;
    const scope = this.scope;
    if (scope) {
      const body = getList(this.doc, "body")[scope.index]!;
      return shapeAt(body, this.inBody(body, raw), tol) === null ? "default" : "move";
    }
    return hitTest(this.doc, raw, tol, this.hidden) ? "move" : "default";
  }

  private selectPress(e: PointerEvent, p: Pt, raw: Pt, tol: number, touch: boolean): void {
    const handle = this.handleAt(p, touch);
    // The rotate, rim and joint handles are not on the body's own area: two presses there are not a double-click.
    const own = handle?.kind === "rotate" || handle?.kind === "radius" || handle?.kind === "anchor";
    if (!own && this.tapped(p) && this.enterOrLeave(raw, tol)) return;
    if (handle && !e.shiftKey) {
      this.grab(handle, p, raw);
      return;
    }
    const scope = this.scope;
    if (scope) this.scopedSelectDown(e, p, raw, tol, scope);
    else this.selectDown(e, p, raw, tol);
  }

  /** Start dragging a handle. */
  private grab(handle: Handle, p: Pt, raw: Pt): void {
    const start = { base: this.doc, startPx: p, moved: false };
    switch (handle.kind) {
      case "vertex":
        this.corner = this.scope ? { si: handle.si, k: handle.k } : null;
        this.gesture = { ...start, kind: "vertex", bi: handle.bi, si: handle.si, k: handle.k, to: handle.at };
        break;
      case "box":
        this.gesture = { ...start, kind: "resize", bi: handle.bi, si: handle.si, k: handle.k };
        break;
      case "radius":
        this.gesture = { ...start, kind: "resize", bi: handle.bi, si: handle.si, k: null };
        break;
      case "rotate": {
        const pivot = this.pivot();
        if (!pivot) break;
        const scope = this.scope;
        const bodies = scope ? [scope.index] : indicesOf(this.selection, "body");
        const a0 = Math.atan2(raw.y - pivot.y, raw.x - pivot.x);
        this.gesture = { ...start, kind: "rotate", pivot, a0, angle: 0, bodies, joints: indicesOf(this.selection, "joint"), handle };
        break;
      }
      case "anchor":
        this.gesture = { ...start, kind: "anchor", ji: handle.ji, end: handle.end };
        break;
    }
    this.notify();
  }

  private selectDown(e: PointerEvent, p: Pt, raw: Pt, tol: number): void {
    const additive = e.shiftKey || this.selectMoreOn;
    const ref = hitTest(this.doc, raw, tol, this.hidden);
    if (!ref) {
      this.gesture = this.marquee(raw, additive ? [...this.selection] : []);
      if (!additive) this.setSelection([]);
      this.notify();
      return;
    }
    const unit = this.membersOf(ref);
    const was = this.selection.some((r) => sameRef(r, ref));
    const collapse = !additive && was && this.selection.length > unit.length;
    if (additive) {
      this.setSelection(was ? without(this.selection, unit) : [...this.selection, ...without(unit, this.selection)]);
      if (was) {
        this.notify();
        return;
      }
    } else if (!was) this.setSelection(unit);
    this.gesture = {
      kind: "move",
      start: raw,
      startPx: p,
      base: this.doc,
      from: this.doc,
      copy: e.altKey,
      collapse,
      moved: false,
      delta: ZERO,
      lines: null,
      refs: [...this.selection],
      before: [...this.selection],
      clicked: unit,
      bodies: [],
      joints: [],
    };
    this.notify();
  }

  /** Select-tool press inside a body: a shape moves or joins the selection, empty space starts a box-select of shapes. */
  private scopedSelectDown(e: PointerEvent, p: Pt, raw: Pt, tol: number, scope: BodyScope): void {
    const body = getList(this.doc, "body")[scope.index]!;
    const additive = e.shiftKey || this.selectMoreOn;
    const si = shapeAt(body, this.inBody(body, raw), tol);
    if (si === null) {
      const all = list(body, BODY.shapes).map((_, i) => i);
      const centres = shapeBoxes(this.doc, scope.index, all).map(centreOf);
      this.gesture = { kind: "shapeMarquee", a: raw, b: raw, keep: additive ? [...scope.shapes] : [], centres };
      if (!additive) this.setShapeSel([]);
      this.notify();
      return;
    }
    const was = scope.shapes.includes(si);
    const collapse = !additive && was && scope.shapes.length > 1;
    if (additive) {
      this.setShapeSel(was ? scope.shapes.filter((i) => i !== si) : [...scope.shapes, si]);
      if (was) {
        this.notify();
        return;
      }
    } else if (!was) this.setShapeSel([si]);
    this.corner = null;
    this.gesture = {
      kind: "shapeMove",
      start: raw,
      startPx: p,
      base: this.doc,
      from: this.doc,
      copy: e.altKey,
      collapse,
      moved: false,
      delta: ZERO,
      lines: null,
      bi: scope.index,
      sel: [...this.shapeSel],
      before: [...this.shapeSel],
      clicked: si,
    };
    this.notify();
  }

  private jointDown(raw: Pt, s: Pt, tol: number): void {
    const bi = this.bodyUnder(raw, tol);
    const body = bi === null ? null : getList(this.doc, "body")[bi]!;
    const anchor: Anchor = body ? { body: bodyIdAt(this.doc, bi!), p: toLocal(bodyXf(body), this.inBody(body, s)), w: s } : { body: -1, p: s, w: s };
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

  /** Give the shape under the pointer (a split outline as a whole) the fill and outline. */
  private fillDown(raw: Pt, tol: number): void {
    const bi = this.bodyUnder(raw, tol);
    const body = bi === null ? undefined : getList(this.doc, "body")[bi];
    const si = body ? shapeAt(body, this.inBody(body, raw), tol) : null;
    if (!body || bi === null || si === null) {
      this.note = "Click a shape to paint it.";
      this.notify();
      return;
    }
    const pieces = joinedPieces(list(body, BODY.shapes).map(asObj), si);
    const paint = { [SHAPE.color]: this.colour, [SHAPE.outlineWidth]: this.strokeStyle.width, [SHAPE.outlineColor]: this.strokeStyle.colour };
    this.create(() => this.commit(patchShapes(this.doc, bi, pieces, paint)));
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
    if (this.gesture || this.pinch) restSnow();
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
    const raw = this.worldOf(p);
    const g = this.gesture;
    // A drag that began as an Alt+drag copy keeps snapping.
    this.free = e.altKey && !(g && (g.kind === "move" || g.kind === "shapeMove") && g.copy);
    this.hover = this.snap(raw);
    if (!g) {
      this.showCursor(e);
      this.showReadout();
      if (this.drawing) this.paint();
      return;
    }
    switch (g.kind) {
      case "pan":
        if (!g.moved && dist(p, g.p0) >= DRAG_PX) g.moved = true;
        this.view = { ...g.v0, x: g.v0.x - (p.x - g.p0.x) / g.v0.scale, y: g.v0.y - (p.y - g.p0.y) / g.v0.scale };
        break;
      case "move":
      case "shapeMove":
        if (!g.moved) {
          if (dist(p, g.startPx) < DRAG_PX) return;
          g.moved = true;
          this.startDrag(g);
        }
        this.dragTo(g, raw);
        break;
      case "vertex":
      case "resize":
      case "rotate":
      case "anchor":
        if (!g.moved) {
          if (dist(p, g.startPx) < DRAG_PX) return;
          g.moved = true;
          this.warm(g.base);
        }
        this.reshape(g, raw, e.shiftKey);
        break;
      case "shapeMarquee": {
        g.b = raw;
        const inside = within(g.a, raw);
        const kept = new Set(g.keep);
        const next = g.keep.slice();
        g.centres.forEach((c, si) => {
          if (!kept.has(si) && inside(c)) next.push(si);
        });
        if (next.length !== this.shapeSel.length || next.some((i, n) => i !== this.shapeSel[n])) {
          this.setShapeSel(next);
          this.notify();
        }
        break;
      }
      case "marquee": {
        g.b = raw;
        const inside = within(g.a, raw);
        const next = g.keep.slice();
        for (const u of g.units) if (!u.kept && u.centres.some(inside)) next.push(...u.refs);
        // Notify only when the selection changes: most moves of a box-select keep it, and each notify repaints the editor's chrome.
        if (next.length !== this.selection.length || next.some((r, i) => !sameRef(r, this.selection[i]!))) {
          this.setSelection(next);
          this.notify();
        }
        break;
      }
      case "rect":
      case "circle":
        if (!g.moved) {
          if (dist(p, g.startPx) < TAP_PX) return;
          g.moved = true;
        }
        Object.assign(g, this.dragBox(g.origin, g.anchor, raw));
        break;
    }
    this.showReadout();
    this.paint();
  }

  /** The first movement of a move: an Alt+drag makes its copies now, and the guide lines are collected once. */
  private startDrag(g: Extract<Gesture, { kind: "move" | "shapeMove" }>): void {
    if (g.copy) {
      const made = this.duplicated(g.base);
      if (made) {
        g.from = made.doc;
        if (g.kind === "move") {
          g.refs = made.refs;
          this.selection = made.refs;
        } else {
          g.sel = made.shapes;
          this.shapeSel = made.shapes;
        }
      }
    }
    this.warm(g.from);
    if (g.kind === "move") {
      g.bodies = indicesOf(g.refs, "body");
      g.joints = indicesOf(g.refs, "joint");
      const box = selectionBox(g.from, g.refs);
      if (!box) return;
      const moving = new Set(g.refs.map(refKey));
      const stay: Box[] = [];
      for (const ref of this.everything(g.from)) {
        if (ref.kind === "joint" || moving.has(refKey(ref))) continue;
        const b = selectionBox(g.from, [ref]);
        if (b) stay.push(b);
      }
      g.lines = guideLines(stay, box);
    } else {
      const count = list(getList(g.from, "body")[g.bi]!, BODY.shapes).length;
      const moving = new Set(g.sel);
      const still = Array.from({ length: count }, (_, i) => i).filter((i) => !moving.has(i));
      g.lines = guideLines(shapeBoxes(g.from, g.bi, still), unionBox(shapeBoxes(g.from, g.bi, g.sel)));
    }
  }

  /** Fill the per-list caches of a drag's start map, so each step's new lists take them over. */
  private warm(doc: Obj): void {
    drawOrder(getList(doc, "body"));
    bodyIndexById(doc, 0);
  }

  private dragTo(g: Extract<Gesture, { kind: "move" | "shapeMove" }>, raw: Pt): void {
    g.delta = this.free ? sub(raw, g.start) : sub(this.snap(raw), this.snap(g.start));
    const d = g.delta;
    this.history.live(g.kind === "move" ? moveRefs(g.from, g.refs, d.x, d.y) : moveShapes(g.from, g.bi, g.sel, d.x, d.y));
    this.guides = g.lines && this.matchGuides(g.lines, d);
  }

  /** The edges and centres of the moved box that line up with something that stayed. */
  private matchGuides(lines: GuideLines, d: Pt): Scene["guides"] {
    const tol = Math.max(1e-3, 0.5 / this.view.scale);
    const { box } = lines;
    const x = [box.minX, (box.minX + box.maxX) / 2, box.maxX].map((v) => v + d.x).filter((v) => hasNear(lines.x, v, tol));
    const y = [box.minY, (box.minY + box.maxY) / 2, box.maxY].map((v) => v + d.y).filter((v) => hasNear(lines.y, v, tol));
    return x.length || y.length ? { x, y } : null;
  }

  private reshape(g: Extract<Gesture, { kind: "vertex" | "resize" | "rotate" | "anchor" }>, raw: Pt, shift: boolean): void {
    switch (g.kind) {
      case "vertex": {
        const body = getList(g.base, "body")[g.bi]!;
        const from = shapeWorld(body, asObj(list(body, BODY.shapes)[g.si]))[g.k]!;
        const off = parallaxOffset(g.base, body);
        g.to = this.snap(raw);
        this.history.live(moveSharedVertex(g.base, g.bi, from, sub(g.to, off)));
        break;
      }
      case "resize":
        this.history.live(this.resized(g, raw));
        break;
      case "rotate": {
        g.angle = this.turnBy(g, raw, shift);
        const scope = this.scope;
        this.history.live(scope ? rotateShapes(g.base, scope.index, scope.shapes, g.pivot, g.angle) : rotateRefs(g.base, this.selection, g.pivot, g.angle));
        break;
      }
      case "anchor":
        this.history.live(setJointAnchor(g.base, g.ji, g.end, this.snap(raw)));
        break;
    }
  }

  /** A box keeps the corner opposite the dragged one; a circle keeps its centre. */
  private resized(g: Extract<Gesture, { kind: "resize" }>, raw: Pt): Obj {
    const body = getList(g.base, "body")[g.bi]!;
    const shapes = list(body, BODY.shapes).map(asObj);
    const shape = shapes[g.si]!;
    const xf = bodyXf(body);
    const target = sub(this.snap(raw), parallaxOffset(g.base, body));
    let next: Obj;
    if (g.k === null) {
      const centre = toWorld(xf, { x: num(shape, SHAPE.x, 0), y: num(shape, SHAPE.y, 0) });
      const step = this.free ? 0 : this.snapStep();
      const d = dist(target, centre);
      const r = Math.max(MIN_SIDE, step > 0 ? Math.round(d / step) * step : d);
      next = withField(shape, SHAPE.radius, Math.round(r * 1e6) / 1e6, SHAPE_DEFAULTS);
    } else {
      const pts = shapeLocal(shape);
      const held = pts[g.k]!;
      const box = localBox([shape])!;
      const fixed = { x: held.x - box.minX < box.maxX - held.x ? box.maxX : box.minX, y: held.y - box.minY < box.maxY - held.y ? box.maxY : box.minY };
      const q = toLocal(xf, target);
      const scaleOf = (from: number, at: number, to: number): number => {
        const side = to - at;
        const kept = Math.abs(side) < MIN_SIDE ? Math.sign(from - at) * MIN_SIDE : side;
        return kept / (from - at);
      };
      const sx = scaleOf(held.x, fixed.x, q.x);
      const sy = scaleOf(held.y, fixed.y, q.y);
      next = mapShape(shape, (p) => ({ x: fixed.x + (p.x - fixed.x) * sx, y: fixed.y + (p.y - fixed.y) * sy }), sx * sy < 0);
    }
    return setBodyShapes(
      g.base,
      g.bi,
      shapes.map((s, i) => (i === g.si ? next : s)),
    );
  }

  /** How far the rotate handle has turned the selection: in steps (of one body's own angle), unless Alt is held. */
  private turnBy(g: Extract<Gesture, { kind: "rotate" }>, raw: Pt, shift: boolean): number {
    let turn = Math.atan2(raw.y - g.pivot.y, raw.x - g.pivot.x) - g.a0;
    turn = Math.atan2(Math.sin(turn), Math.cos(turn));
    if (this.free) return turn;
    const step = shift ? TURN_SHIFT_STEP : TURN_STEP;
    let own = 0;
    const only = !this.scope && this.selection.length === 1 ? this.selection[0]! : null;
    const key = only && { body: BODY.angle, spawn: SPAWN.angle, turret: null, joint: null, grapple: null, cap: null }[only.kind];
    if (only && key) own = num(getList(g.base, only.kind)[only.i]!, key, 0);
    return Math.round((own + turn) / step) * step - own;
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
    this.guides = null;
    if (g?.kind === "tap") {
      const raw = this.worldOf(this.pos(e));
      this.press(raw, this.snap(raw), TOUCH_HIT_PX / this.view.scale);
    } else if (g) {
      this.finish(g);
      this.notify();
    }
    this.showCursor(e);
    this.showReadout();
    this.paint();
  }

  /** The browser took the pointer (a system gesture, a scroll): the gesture never happened. */
  private onCancel(e: PointerEvent): void {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinch = null;
    this.cancelGesture();
    this.paint();
  }

  private finish(g: Exclude<Gesture, { kind: "tap" }>): void {
    switch (g.kind) {
      case "pan":
        if (g.click && !g.moved && this.activeTool === "select") this.toggleAt(g.click);
        return;
      case "move":
        if (g.moved) this.history.settle();
        else if (g.collapse) this.setSelection(g.clicked);
        return;
      case "shapeMove":
        if (g.moved) this.history.settle();
        else if (g.collapse) this.setShapeSel([g.clicked]);
        return;
      case "vertex":
        if (g.moved) this.settleVertex(g);
        return;
      case "resize":
      case "rotate":
      case "anchor":
        if (g.moved) this.history.settle();
        return;
      case "marquee":
      case "shapeMarquee":
        return;
      case "rect":
        if (!g.moved) return this.tapCorner(this.snap(g.origin));
        this.pending = null;
        if (g.anchor.x === g.p.x || g.anchor.y === g.p.y) {
          this.note = "Drag a larger box.";
          return;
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

  /** Give a dragged corner's shapes the convex pieces physics needs, once, on release; refuse a drag that cannot be. */
  private settleVertex(g: Extract<Gesture, { kind: "vertex" }>): void {
    const before = list(getList(g.base, "body")[g.bi]!, BODY.shapes).map(asObj);
    const after = list(getList(this.doc, "body")[g.bi]!, BODY.shapes).map(asObj);
    const changed = after.flatMap((s, i) => (s === before[i] ? [] : [i]));
    let next: Obj;
    try {
      next = settleCorners(this.doc, g.bi, changed);
    } catch (err) {
      this.history.live(g.base);
      this.note = errText(err);
      return;
    }
    this.history.live(next);
    this.history.settle();
    const pieces = list(getList(next, "body")[g.bi]!, BODY.shapes).map(asObj);
    const corners = (shapes: Obj[]): number => shapes.reduce((n, s) => n + shapeLocal(s).length, 0);
    if (pieces.length > before.length) this.note = `The shape was split into ${pieces.length - before.length + 1} convex pieces.`;
    else if (corners(pieces) < corners(before)) this.note = "A corner in a straight line was removed.";
    else this.note = "";
    if (!this.scope) return;
    // The pieces that replaced the dragged shape stay selected, and the dragged corner with them.
    const old = new Set(before);
    this.shapeSel = pieces.flatMap((s, i) => (old.has(s) ? [] : [i]));
    this.corner = null;
    const at = sub(g.to, parallaxOffset(next, getList(next, "body")[g.bi]!));
    const body = getList(next, "body")[g.bi]!;
    for (const si of this.shapeSel) {
      const k = shapeWorld(body, pieces[si]!).findIndex((q) => dist(q, at) < 1e-3);
      if (k >= 0) {
        this.corner = { si, k };
        break;
      }
    }
  }

  private deleteCorner(bi: number, corner: { si: number; k: number }): void {
    this.cancelGesture();
    this.create(() => {
      const made = removeCorner(this.doc, bi, corner.si, corner.k);
      this.commitScoped(made.doc, made.shapes);
    });
  }

  /** Add a corner on edge `k` of a shape at `at` (body frame removed of parallax), and select it. */
  private addCorner(bi: number, si: number, k: number, at: Pt): void {
    this.cancelGesture();
    const body = getList(this.doc, "body")[bi]!;
    this.history.set(insertCorner(this.doc, bi, si, k, toLocal(bodyXf(body), at)));
    this.shapeSel = [si];
    this.corner = { si, k: k + 1 };
    this.note = "";
    this.afterHistory();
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
      const body = getList(this.doc, "body")[scope.index]!;
      const xf = bodyXf(body);
      const local = parts.map((part) => part.map((p) => toLocal(xf, this.inBody(body, p))));
      this.addScoped(scope.index, localPolyShapes(local, this.colour).map((s) => withStroke(s, this.strokeStyle)));
      return;
    }
    const box = unionBox(parts.flat().map((p) => ({ minX: p.x, minY: p.y, maxX: p.x, maxY: p.y })));
    const centre = centreOf(box);
    this.addDrawn(polyShapes(parts, centre, this.colour).map((s) => withStroke(s, this.strokeStyle)), centre);
  }

  /** Add a circle at world point c: to the scoped body while editing in place, else as a new body. */
  private addCircle(c: Pt, r: number): void {
    const scope = this.scope;
    if (scope) {
      const body = getList(this.doc, "body")[scope.index]!;
      this.addScoped(scope.index, [withStroke(circleShape(r, this.colour, toLocal(bodyXf(body), this.inBody(body, c))), this.strokeStyle)]);
      return;
    }
    this.addDrawn([withStroke(circleShape(r, this.colour), this.strokeStyle)], c);
  }

  /** A new body of drawn shapes, selected. */
  private addDrawn(shapes: Obj[], centre: Pt): void {
    const made = addBody(this.doc, shapes, centre);
    const ref: Ref = { kind: "body", i: made.index };
    this.commitWith(patchEntity(made.doc, ref, { [BODY.density]: DRAWN_DENSITY }), [ref]);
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
    this.corner = null;
    this.afterHistory();
  }

  private commitWith(next: Obj, sel: Ref[]): void {
    this.history.set(next);
    this.selection = sel;
    this.corner = null;
    this.afterHistory();
  }

  /** Edit inside a body: its shapes become selectable and the other bodies are dimmed. */
  private enterScope(index: number): void {
    this.cancelGesture();
    this.scopeId = bodyIdAt(this.doc, index);
    this.selection = [];
    this.shapeSel = [];
    this.corner = null;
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
    this.corner = null;
    this.note = "";
    this.notify();
    this.paint();
  }

  /** Drop what the map no longer has: the scope's body, selected items and the picked corner. */
  private dropStale(): void {
    if (this.scopeId !== null && !this.scope) {
      this.scopeId = null;
      this.shapeSel = [];
    }
    const doc = this.doc;
    if (this.selection.some((r) => r.i >= getList(doc, r.kind).length)) this.selection = this.selection.filter((r) => r.i < getList(doc, r.kind).length);
    const corner = this.corner;
    const scope = this.scope;
    if (!corner) return;
    const shape = scope?.shapes.includes(corner.si) ? asObj(list(getList(doc, "body")[scope.index]!, BODY.shapes)[corner.si]) : null;
    if (!shape || corner.k >= shapeLocal(shape).length) this.corner = null;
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
      const si = body ? shapeAt(body, this.inBody(body, raw), tol) : null;
      if (si === null) return;
      this.setShapeSel(scope.shapes.includes(si) ? scope.shapes.filter((i) => i !== si) : [...scope.shapes, si]);
    } else {
      const ref = hitTest(this.doc, raw, tol, this.hidden);
      if (!ref) return;
      const unit = this.membersOf(ref);
      const was = this.selection.some((r) => sameRef(r, ref));
      this.setSelection(was ? without(this.selection, unit) : [...this.selection, ...without(unit, this.selection)]);
    }
  }

  /**
   * Double-click: enter the body under the pointer; inside one, add a corner on the edge of a selected shape, or leave
   * from empty space. False when none applies.
   */
  private enterOrLeave(raw: Pt, tol: number): boolean {
    const scope = this.scope;
    if (scope) {
      const body = getList(this.doc, "body")[scope.index]!;
      const at = this.inBody(body, raw);
      const shapes = list(body, BODY.shapes).map(asObj);
      for (const si of scope.shapes) {
        const pts = shapeWorld(body, shapes[si]!);
        if (pts.some((q) => dist(q, at) <= tol)) return false;
        const edge = nearestEdge(at, pts);
        if (edge && edge.d <= tol) {
          this.addCorner(scope.index, si, edge.k, edge.at);
          return true;
        }
      }
      if (shapeAt(body, at, tol) !== null) return false;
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
      return body && shapeAt(body, this.inBody(body, raw), tol) !== null ? scope.index : null;
    }
    const ref = hitTest(this.doc, raw, tol, this.hidden);
    return ref?.kind === "body" ? ref.i : null;
  }

  /** A canvas point as a body's geometry sees it: scenery with parallax is drawn shifted from where it is stored. */
  private inBody(body: Obj, p: Pt): Pt {
    return sub(p, parallaxOffset(this.doc, body));
  }

  private selectedBodies(): number[] {
    return this.selection.filter((r) => r.kind === "body").map((r) => r.i);
  }

  /** Every item that can be picked: not locked or hidden. */
  private everything(doc: Obj = this.doc): Ref[] {
    const out: Ref[] = [];
    for (const kind of KIND_ORDER) {
      getList(doc, kind).forEach((o, i) => {
        if (kind === "body" && !isPickable(o, this.hidden)) return;
        if (kind === "joint" && jointHidden(doc, o, this.hidden)) return;
        out.push({ kind, i });
      });
    }
    return out;
  }

  /** A grouped body brings its whole group. */
  private membersOf(ref: Ref): Ref[] {
    if (ref.kind !== "body") return [ref];
    const bodies = getList(this.doc, "body");
    const group = num(bodies[ref.i]!, BODY.editorGroup, 0);
    if (group <= 0) return [ref];
    return bodies.flatMap((b, i) => (num(b, BODY.editorGroup, 0) === group && isPickable(b, this.hidden) ? [{ kind: "body" as const, i }] : []));
  }

  /** A box-select starting at `a`: centres are read once, so each step only compares numbers. */
  private marquee(a: Pt, keep: Ref[]): Gesture {
    const doc = this.doc;
    const kept = new Set(keep.map(refKey));
    const bodies = getList(doc, "body");
    const groups = new Map<number, BoxUnit>();
    const found: BoxUnit[] = [];
    for (const ref of this.everything()) {
      const c = refCenter(doc, ref);
      if (!c) continue;
      const group = ref.kind === "body" ? num(bodies[ref.i]!, BODY.editorGroup, 0) : 0;
      let unit = group > 0 ? groups.get(group) : undefined;
      if (!unit) {
        unit = { refs: [], centres: [], kept: false };
        if (group > 0) groups.set(group, unit);
        found.push(unit);
      }
      unit.refs.push(ref);
      unit.centres.push(c);
      unit.kept ||= kept.has(refKey(ref));
    }
    return { kind: "marquee", a, b: a, keep, units: found };
  }

  private setSelection(refs: Ref[]): void {
    this.selection = refs;
    this.corner = null;
    this.pickUpPaint();
  }

  private setShapeSel(shapes: number[]): void {
    this.shapeSel = shapes;
    this.corner = null;
    this.pickUpPaint();
  }

  /** Selecting picks up the object's colours, as in the original: new shapes take them too. */
  private pickUpPaint(): void {
    const scope = this.scope;
    const bi = scope ? scope.index : this.selection.find((r) => r.kind === "body")?.i;
    if (bi === undefined) return;
    const si = scope ? scope.shapes[0] : 0;
    const body = getList(this.doc, "body")[bi];
    if (!body || si === undefined) return;
    const shape = asObj(list(body, BODY.shapes)[si]);
    this.colour = num(shape, SHAPE.color, SHAPE_DEFAULTS[SHAPE.color] as number);
    this.strokeStyle = { width: num(shape, SHAPE.outlineWidth, 0), colour: num(shape, SHAPE.outlineColor, this.strokeStyle.colour) };
  }

  /** Apply paint to the selected shapes, or every shape of the selected bodies; with neither, only the tool changes. */
  private paintSelection(kind: string, patch: Obj): void {
    const scope = this.scope;
    const bodies = scope ? [] : this.selectedBodies();
    if (scope ? scope.shapes.length === 0 : bodies.length === 0) {
      this.notify();
      return;
    }
    this.record(scope ? patchShapes(this.doc, scope.index, scope.shapes, patch) : patchBodyShapes(this.doc, bodies, patch), kind, PAINT_GROUP_MS);
  }

  /** Record `next`, joining the previous undo step when it repeats the same edit of the same selection soon after. */
  private record(next: Obj, kind: string, window: number): void {
    const key = JSON.stringify([kind, this.scopeId, this.shapeSel, this.selection]);
    const now = performance.now();
    const chained = this.lastEdit?.doc === this.doc && this.lastEdit.key === key && now - this.lastEdit.t < window;
    if (chained) this.history.amend(next);
    else this.history.set(next);
    this.lastEdit = { doc: next, key, t: now };
    this.afterHistory();
  }

  /** The bodies and shapes the size fields change: one selected body, or one shape while editing in place. */
  private sized(): { bi: number; idxs: number[]; shapes: Obj[] } | null {
    const scope = this.scope;
    const only = this.selection.length === 1 && this.selection[0]!.kind === "body" ? this.selection[0]!.i : null;
    const bi = scope ? (scope.shapes.length === 1 ? scope.index : null) : only;
    if (bi === null) return null;
    const shapes = list(getList(this.doc, "body")[bi]!, BODY.shapes).map(asObj);
    return { bi, shapes, idxs: scope ? [...scope.shapes] : shapes.map((_, i) => i) };
  }

  /** The point rotate and flip keep still, or null when nothing can turn. */
  private pivot(): Pt | null {
    const scope = this.scope;
    if (scope) return scope.shapes.length ? centreOf(unionBox(shapeBoxes(this.doc, scope.index, scope.shapes))) : null;
    return this.selection.some((r) => r.kind !== "joint") ? pivotOf(this.doc, this.selection) : null;
  }

  private selectedBox(): Box | null {
    const doc = this.doc;
    if (this.boxed?.doc !== doc || this.boxed.sel !== this.selection) this.boxed = { doc, sel: this.selection, box: selectionBox(doc, this.selection) };
    return this.boxed.box;
  }

  /** Copies of the selection placed on top of it, without the clipboard. */
  private duplicated(doc: Obj): { doc: Obj; refs: Ref[]; shapes: number[] } | null {
    const scope = this.scope;
    const clip = scope ? copyShapes(doc, scope.index, scope.shapes) : copyRefs(doc, this.selection, this.source());
    if (!clip) return null;
    if (scope) {
      const made = pasteShapes(doc, scope.index, clip, 0, 0);
      return { doc: made.doc, refs: [], shapes: made.shapes };
    }
    const made = pasteClipboard(doc, clip, 0, 0, true);
    return { doc: made.doc, refs: made.refs, shapes: [] };
  }

  private source(): string {
    return `${this.tab}:${this.mapEpoch}`;
  }

  private takeClip(clip: ClipboardData): void {
    const text = clipText(clip);
    if (text === this.clipSent) return;
    this.clipboard = clip;
    this.clipSent = text;
    this.pasteCount = 0;
  }

  /** Paste the held clip, a step further each time, or at the view centre when that would be off screen. */
  private paste(): boolean {
    const clip = this.clipboard;
    if (!clip) {
      this.note = "Nothing to paste. Copy something first.";
      this.notify();
      return false;
    }
    this.cancelGesture();
    this.pasteCount += 1;
    const off = this.pasteCount * (this.snapStep() || 1);
    const scope = this.scope;
    if (scope && clip.mode === "shapes") {
      const made = pasteShapes(this.doc, scope.index, clip, off, off);
      if (made.shapes.length === 0) return false;
      const shift = this.intoView(unionBox(shapeBoxes(made.doc, scope.index, made.shapes)));
      this.note = "";
      this.commitScoped(moveShapes(made.doc, scope.index, made.shapes, shift.x, shift.y), made.shapes);
      return true;
    }
    if (scope) this.scopeId = null;
    const sameMap = clip.mode === "entities" && clip.source === this.source();
    const made = pasteClipboard(this.doc, clip, off, off, sameMap);
    if (made.refs.length === 0) return false;
    const box = selectionBox(made.doc, made.refs);
    const shift = box ? this.intoView(box) : ZERO;
    this.note = "";
    this.commitWith(moveRefs(made.doc, made.refs, shift.x, shift.y), made.refs);
    return true;
  }

  /** No shift when `box` is on screen, else the one that brings its middle to the view centre. */
  private intoView(box: Box): Pt {
    const { w, h } = this.size();
    const a = worldAt(this.view, w, h, 0, 0);
    const b = worldAt(this.view, w, h, w, h);
    if (box.maxX >= a.x && box.minX <= b.x && box.maxY >= a.y && box.minY <= b.y) return ZERO;
    return sub(this.snap({ x: this.view.x, y: this.view.y }), this.snap(centreOf(box)));
  }

  private onPaste(e: ClipboardEvent): void {
    if (this.paused || this.elsewhere(e.target)) return;
    const clip = parseClip(e.clipboardData?.getData("text/plain") ?? "");
    if (clip) this.takeClip(clip);
    if (this.paste()) e.preventDefault();
  }

  /** Whether keys and pastes belong to a dialog or text field rather than the map. */
  private elsewhere(t: EventTarget | null): boolean {
    // The Map menu is a dialog-role panel that stays in the DOM; its data-open flag is its open state.
    if (document.querySelector('dialog[open], [role="dialog"][data-open="true"]')) return true;
    if (t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement) return true;
    return t instanceof HTMLElement && t.isContentEditable;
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
    restSnow();
    const { w, h } = this.size();
    // Some browsers report wheel deltas in lines or pages; scale them to pixels so a notch zooms the same everywhere.
    const px = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 16 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? e.deltaY * h : e.deltaY;
    this.zoomAt(this.pos(e), Math.exp(-px * 0.0015), w, h);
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
    const t = e.target;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    // Ctrl+Z / Ctrl+Y in a field the user has not typed in: the map's undo, not the field's text undo.
    if (t instanceof HTMLInputElement && !this.typedFields.has(t) && mod && !e.altKey && (key === "z" || key === "y")) {
      if (document.querySelector('dialog[open], [role="dialog"][data-open="true"]')) return;
      e.preventDefault();
      if (key === "y" || e.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (this.elsewhere(t)) return;
    // Alt during a drag frees it from the grid; alone it would focus the browser's menu.
    if (e.key === "Alt" && this.gesture) {
      e.preventDefault();
      return;
    }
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
      if (!e.repeat) {
        this.spaceDown = true;
        this.canvas.style.cursor = "grab";
      }
      e.preventDefault();
      return;
    }
    if (mod) {
      if (e.code === "BracketLeft" || e.code === "BracketRight") {
        const up = e.code === "BracketRight";
        this.orderSelection(up ? (e.shiftKey ? "front" : "forward") : e.shiftKey ? "back" : "backward");
      } else if (key === "z") {
        if (e.shiftKey) this.redo();
        else this.undo();
      } else if (key === "y") {
        this.redo();
      } else if (key === "a") {
        this.selectAll();
      } else if (key === "d") {
        this.duplicateSelection();
      } else if (key === "c") {
        if ((window.getSelection()?.toString() ?? "") !== "") return;
        if (!this.copySelection()) return;
      } else if (key === "x") {
        if (!this.cutSelection()) return;
      } else {
        // Ctrl+V arrives as a paste event, which can read what another tab copied.
        return;
      }
      e.preventDefault();
      return;
    }
    if (e.altKey) return;
    if (e.shiftKey && /^Digit[012]$/.test(e.code)) {
      if (e.code === "Digit2" && !this.hasSelection) return;
      this.zoomTo(e.code === "Digit0" ? "game" : e.code === "Digit1" ? "all" : "selection");
    } else if (e.key === "Delete" || e.key === "Backspace") {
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
      if (!this.hasSelection) this.pan(sx * (big ? 240 : 80), sy * (big ? 240 : 80));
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
    else if (this.drawing) {
      this.poly = [];
      this.jointFrom = null;
      this.pending = null;
    } else if (this.corner) this.corner = null;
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
    this.free = false;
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
      this.setShapeSel([(((cur + step) % n) + n) % n]);
    } else {
      const all = this.everything();
      if (all.length === 0) return;
      const cur = this.selection.length === 1 ? all.findIndex((r) => sameRef(r, this.selection[0]!)) : -1;
      const next = cur < 0 ? (step > 0 ? 0 : all.length - 1) : (cur + step + all.length) % all.length;
      this.setSelection([all[next]!]);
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

  /** Drop the gesture in progress, restoring the map and selection it started from. */
  private cancelGesture(): void {
    const g = this.gesture;
    if (!g) return;
    this.gesture = null;
    this.guides = null;
    if ("base" in g) this.history.live(g.base);
    if (g.kind === "move" && g.moved) this.selection = g.before;
    if (g.kind === "shapeMove" && g.moved) this.shapeSel = g.before;
    this.showReadout();
    this.notify();
  }

  /** Leave a body out of the selection and the scope (hidden or locked). */
  private drop(bodyIdx: number): void {
    if (this.scope?.index === bodyIdx) this.leaveScope();
    if (this.selection.some((r) => r.kind === "body" && r.i === bodyIdx)) this.selection = this.selection.filter((r) => r.kind !== "body" || r.i !== bodyIdx);
  }

  private afterHistory(): void {
    this.dropStale();
    this.notify();
    this.paint();
  }

  private snapStep(): number {
    return num(asObj(this.doc[MAP.settings]), SETTINGS.snap, SETTINGS_DEFAULTS[SETTINGS.snap] as number);
  }

  private snap(p: Pt): Pt {
    const step = this.snapStep();
    if (this.free || step <= 0) return p;
    return { x: Math.round(p.x / step) * step, y: Math.round(p.y / step) * step };
  }

  /** The original's box drag, per axis on the snap grid: `anchor` is the corner that stays put and `p` the moving one. The anchor is the start snapped down, or up once the pointer is below it (the box then runs from the start's ceiling). */
  private dragBox(origin: Pt, anchor: Pt, ptr: Pt): { anchor: Pt; p: Pt } {
    if (this.free) return { anchor: origin, p: ptr };
    const step = this.snapStep();
    const axis = (o: number, a: number, q: number) =>
      q < a ? { a: ceilTo(o, step), p: floorTo(q, step) } : { a: floorTo(o, step), p: ceilTo(q, step) };
    const x = axis(origin.x, anchor.x, ptr.x);
    const y = axis(origin.y, anchor.y, ptr.y);
    return { anchor: { x: x.a, y: y.a }, p: { x: x.p, y: y.p } };
  }

  /** The canvas box, measured once until resize(): asked after a change to the page, the browser lays all of it out first. */
  private size(): { w: number; h: number } {
    if (this.box) return this.box;
    const box = { w: this.canvas.clientWidth, h: this.canvas.clientHeight };
    // Not on the page yet.
    if (box.w > 0) this.box = box;
    return box;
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
    if (g?.kind === "marquee" || g?.kind === "shapeMarquee") return { kind: "rect", a: g.a, b: g.b };
    if (this.pending && this.activeTool === "rect") return { kind: "rect", a: this.pending, b: this.hover ?? this.pending };
    if (this.pending && this.activeTool === "circle") return { kind: "circle", c: this.pending, r: this.hover ?? this.pending };
    if (this.activeTool === "poly" && this.poly.length) return { kind: "poly", pts: this.poly, cursor: this.hover };
    if (this.activeTool === "joint" && this.jointFrom) return { kind: "joint", from: this.jointFrom.w, cursor: this.hover };
    return null;
  }

  /** What the current gesture changes: drawn live over the static layer of the gesture's start map. */
  private moving(): Scene["moving"] {
    const g = this.gesture;
    if (!g || !("base" in g) || !g.moved) return null;
    switch (g.kind) {
      case "move":
        return { base: g.from, bodies: g.bodies, joints: g.joints, motion: { kind: "shift", d: g.delta } };
      case "shapeMove":
        return { base: g.from, bodies: [g.bi], joints: [], motion: null };
      case "vertex":
      case "resize":
        return { base: g.base, bodies: [g.bi], joints: [], motion: null };
      case "rotate":
        return { base: g.base, bodies: g.bodies, joints: g.joints, motion: this.scope ? null : { kind: "turn", c: g.pivot, angle: g.angle } };
      case "anchor":
        return { base: g.base, bodies: [], joints: [g.ji], motion: null };
    }
  }

  /** The handles on the canvas, for drawing and for presses. None while the selection is being moved. */
  private handles(): Handle[] {
    const g = this.gesture;
    if (this.activeTool !== "select" || g?.kind === "marquee" || g?.kind === "shapeMarquee") return [];
    if ((g?.kind === "move" || g?.kind === "shapeMove") && g.moved) return [];
    if (g?.kind === "rotate" && g.moved) {
      const turned = (p: Pt): Pt => rotatePt(p, g.pivot, g.angle);
      return [{ kind: "rotate", at: turned(g.handle.at), corner: turned(g.handle.corner), group: null }];
    }
    const doc = this.doc;
    const out: Handle[] = [];
    const scope = this.scope;
    const one = this.selection.length === 1 ? this.selection[0]! : null;
    const bi = scope ? scope.index : one?.kind === "body" ? one.i : null;
    // Locked and hidden bodies are selected from the objects list only: the canvas does not reshape them.
    if (!scope && this.selection.some((r) => r.kind === "body" && !isPickable(getList(doc, "body")[r.i]!, this.hidden))) return [];
    if (bi !== null) {
      const body = getList(doc, "body")[bi]!;
      const off = parallaxOffset(doc, body);
      const shapes = list(body, BODY.shapes).map(asObj);
      const radius = (si: number): Handle => {
        const s = shapes[si]!;
        const at = toWorld(bodyXf(body), { x: num(s, SHAPE.x, 0) + num(s, SHAPE.radius, 0), y: num(s, SHAPE.y, 0) });
        return { kind: "radius", at: add(at, off), bi, si };
      };
      const corners = (si: number): void => {
        shapeWorld(body, shapes[si]!).forEach((q, k) => {
          out.push({ kind: "vertex", at: add(q, off), bi, si, k, active: scope !== null && this.corner?.si === si && this.corner.k === k });
        });
      };
      if (scope) {
        for (const si of scope.shapes) {
          if (!isCircle(shapes[si]!)) corners(si);
          else if (scope.shapes.length === 1) out.push(radius(si));
        }
      } else {
        // Handles only on bodies big enough on screen: on a small one, a drag should move it.
        const box = localBox(shapes);
        const sides = box ? [(box.maxX - box.minX) * this.view.scale, (box.maxY - box.minY) * this.view.scale] : [0, 0];
        const big = Math.min(...sides) >= HANDLE_MIN_PX;
        if (shapes.length === 1 && boxOf(shapeLocal(shapes[0]!))) {
          if (big || Math.max(...sides) >= 2 * HANDLE_MIN_PX) shapeWorld(body, shapes[0]!).forEach((q, k) => out.push({ kind: "box", at: add(q, off), bi, si: 0, k }));
        } else if (big) {
          if (shapes.length === 1 && isCircle(shapes[0]!)) out.push(radius(0));
          else shapes.forEach((s, si) => { if (!isCircle(s)) corners(si); });
        }
      }
    } else if (one?.kind === "joint") {
      const j = getList(doc, "joint")[one.i]!;
      const ends: JointEnd[] = isSlider(j) ? ["a", "b", "axis"] : ["a", "b"];
      for (const end of ends) out.push({ kind: "anchor", at: jointPoint(doc, j, end), ji: one.i, end });
      return out;
    }
    // A lone turret turns onto itself in the game, so it has no handle.
    const turns = scope ? scope.shapes.length > 0 : this.selection.some((r) => r.kind === "body" || r.kind === "spawn") || this.selection.length > 1;
    const box = turns ? (scope ? unionBox(shapeBoxes(doc, scope.index, scope.shapes)) : this.selectedBox()) : null;
    if (box) {
      const d = ROTATE_HANDLE_PX / this.view.scale;
      const inset = 4 / this.view.scale;
      const group = (scope ? scope.shapes.length : this.selection.length) > 1 ? box : null;
      out.push({ kind: "rotate", corner: { x: box.maxX + inset, y: box.minY - inset }, at: { x: box.maxX + d, y: box.minY - d }, group });
    }
    return out;
  }

  private handleAt(p: Pt, touch: boolean): Handle | null {
    const { w, h } = this.size();
    let best: Handle | null = null;
    let bestD = touch ? TOUCH_HANDLE_PX : HIT_PX + 2;
    for (const handle of this.handles()) {
      const d = dist(screenAt(this.view, w, h, handle.at), p);
      if (d <= bestD) {
        best = handle;
        bestD = d;
      }
    }
    return best;
  }

  /** The pointer position, or the size or distance of what is being dragged. */
  private readoutText(): string {
    const g = this.gesture;
    const at = this.hover;
    if (g && g.kind !== "pan" && g.kind !== "marquee" && g.kind !== "shapeMarquee" && g.moved) {
      switch (g.kind) {
        case "rect":
          return `${fmt(Math.abs(g.p.x - g.anchor.x))} × ${fmt(Math.abs(g.p.y - g.anchor.y))}`;
        case "circle":
          return `Radius ${fmt(circleOf(g.anchor, g.p).r)}`;
        case "move":
        case "shapeMove":
          return `Moved ${fmt(g.delta.x)}, ${fmt(g.delta.y)}`;
        case "rotate":
          return `${fmt((g.angle * 180) / Math.PI)}°`;
        case "resize": {
          const size = sizeOf([asObj(list(getList(this.doc, "body")[g.bi]!, BODY.shapes)[g.si])]);
          if (size) return size.round ? `Radius ${fmt(size.w / 2)}` : `${fmt(size.w)} × ${fmt(size.h)}`;
          break;
        }
      }
    }
    if (!at) return "";
    if (this.pending && this.activeTool === "rect") return `${fmt(Math.abs(at.x - this.pending.x))} × ${fmt(Math.abs(at.y - this.pending.y))}`;
    if (this.pending && this.activeTool === "circle") return `Radius ${fmt(Math.max(MIN_RADIUS, dist(this.pending, at)))}`;
    return `x ${fmt(at.x)}, y ${fmt(at.y)}`;
  }

  private showReadout(): void {
    const text = this.readoutText();
    if (this.readout.textContent !== text) this.readout.textContent = text;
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
    // Nothing fits a canvas with no size yet.
    if (!this.fitted) return;
    const scope = this.scope;
    const scene: Scene = {
      sel: this.selection,
      hidden: this.hidden,
      preview: this.preview(),
      scope: scope ? { bi: scope.index, shapes: scope.shapes } : null,
      moving: this.moving(),
      handles: this.paused ? [] : this.handles(),
      guides: this.guides,
    };
    drawMap(this.canvas, this.doc, this.view, scene);
    // Pans and zooms do not notify; the frame that draws a new view is where the zoom label can change.
    const zoom = Math.round(this.zoomPercent);
    if (zoom !== this.shownZoom) {
      this.shownZoom = zoom;
      this.notify();
    }
  }

  private notify(): void {
    this.onChange();
  }

  private listen(target: EventTarget, type: string, fn: (e: Event) => void, options?: AddEventListenerOptions): void {
    target.addEventListener(type, fn, options);
    this.cleanups.push(() => target.removeEventListener(type, fn, options));
  }
}
