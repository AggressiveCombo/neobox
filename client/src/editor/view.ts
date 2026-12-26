// Map editor drawing: the map's background, grid, bodies, joints, markers, selection, handles and the gesture in
// progress. The canvas is sized to its CSS box times the device pixel ratio (capped at 2, at 3 while it is small) and
// drawn in CSS pixels.
import { aspectFor } from "../map-aspect";
import { prefs } from "../prefs";
import { PALETTES } from "../render/geometry";
import { type IconName, iconPath } from "../ui/icons";

import { type Box, type Pt } from "./geom";
import {
  type BodyGeo,
  type JointEnd,
  type Ref,
  type Kind,
  PLAYER_HALF,
  TURRET_RADIUS,
  anyParallax,
  bodyBounds,
  bodyEnds,
  bodyGeo,
  bodyIndexById,
  bodyXf,
  drawOrder,
  getList,
  isCircle,
  isSlider,
  jointAnchors,
  jointHidden,
  jointPoint,
  parallaxOffset,
  shapeLocal,
  shapeWorld,
  toWorld,
} from "./model";
import { BODY, CAP, JOINT, MAP, MARKER, SETTINGS, SETTINGS_DEFAULTS, SHAPE, SPAWN, TURRET, type Obj, asObj, colorHex, flag, list, num } from "./schema";
import { zoneLetter } from "../frame";

/** `scale` is screen pixels per map unit; (x, y) is the map point at the canvas centre. */
export interface View {
  x: number;
  y: number;
  scale: number;
}

export const MIN_SCALE = 0.02;
export const MAX_SCALE = 200;

export type Preview =
  | { kind: "rect"; a: Pt; b: Pt }
  | { kind: "circle"; c: Pt; r: Pt }
  | { kind: "poly"; pts: Pt[]; cursor: Pt | null }
  | { kind: "joint"; from: Pt; cursor: Pt | null };

/** Something on the canvas that drags by itself: a corner, a box corner or circle rim that resizes, the rotate
 *  handle above the selection, or a joint end. `at` is in map units. */
export type Handle =
  | { kind: "vertex"; at: Pt; bi: number; si: number; k: number; active: boolean }
  | { kind: "box"; at: Pt; bi: number; si: number; k: number }
  | { kind: "radius"; at: Pt; bi: number; si: number }
  /** `group` is the box of several selected things, drawn so the handle has something to hang from. */
  | { kind: "rotate"; at: Pt; corner: Pt; group: Box | null }
  | { kind: "anchor"; at: Pt; ji: number; end: JointEnd };

/** How a gesture moves bodies as a whole: shifted or turned about a point. Anything else redraws them. */
export type Motion = { kind: "shift"; d: Pt } | { kind: "turn"; c: Pt; angle: number } | null;

export interface Scene {
  sel: readonly Ref[];
  /** Body ids hidden in the editor: not drawn. */
  hidden: ReadonlySet<number>;
  preview: Preview | null;
  /** Body being edited in place: other bodies are dimmed and its selected shapes highlighted. */
  scope: { bi: number; shapes: readonly number[] } | null;
  /**
   * A gesture changes `bodies` and `joints` of `base` (the doc it started from): the static layer keeps the others, and
   * these are drawn over it on each frame, so a drag does not redraw the map.
   */
  moving: { base: Obj; bodies: readonly number[]; joints: readonly number[]; motion: Motion } | null;
  handles: readonly Handle[];
  /** Alignment guides: map x and y of vertical and horizontal lines. */
  guides: { x: readonly number[]; y: readonly number[] } | null;
}

export function clampScale(s: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

export function worldAt(v: View, w: number, h: number, px: number, py: number): Pt {
  return { x: v.x + (px - w / 2) / v.scale, y: v.y + (py - h / 2) / v.scale };
}

export function screenAt(v: View, w: number, h: number, p: Pt): Pt {
  return { x: w / 2 + (p.x - v.x) * v.scale, y: h / 2 + (p.y - v.y) * v.scale };
}

/** Kind of entity the editor can place as a point marker. */
export type MarkerKind = Exclude<Kind, "body" | "joint">;

const MARKER_KINDS = ["spawn", "turret", "grapple", "cap"] as const;

/** The editor's opening view: the game's default view (`frameOf`), `Screen width` map units across the canvas. */
export function fitView(doc: Obj, w: number): View {
  const f = frameOf(doc);
  return { x: f.cx, y: f.cy, scale: clampScale(w / f.width) };
}

const BG = "#0a0a0a";
// Grid, outlines and labels read on the dark canvas and on any map background.
const SNAP_GRID = "rgba(128, 128, 128, 0.12)";
const GRID = "rgba(128, 128, 128, 0.24)";
const AXIS = "rgba(128, 128, 128, 0.45)";
const EDGE = "rgba(128, 128, 128, 0.7)";
const INK = "#ffffff";
const INK_HALO = "rgba(0, 0, 0, 0.65)";
const ACCENT = "#0095ff";
const ACCENT_FILL = "rgba(0, 149, 255, 0.14)";
const GUIDE = "#ff4fa3";
// Light on a dark edge, not the accent: the accent marks what is selected.
const FRAME = "rgba(255, 255, 255, 0.75)";
const FRAME_HALO = "rgba(0, 0, 0, 0.35)";
/** Words on the canvas, at the player's text size. */
const canvasFont = (weight = ""): string => `${weight}${12 * prefs.value.textScale}px system-ui, sans-serif`;
/** The highest a caption's baseline goes: the shape count and the pointer readout are above it. */
const captionTop = (): number => 40 + 20 * prefs.value.textScale;
/** The arena's bottom edge: players fall out of the map below it (the HUD's danger red, readable on the dark canvas). */
const OUT = "rgba(255, 122, 110, 0.9)";
const JOINT_COLOUR = ["#e8a33b", "#5ab38b", "#4fa3d1"] as const;
const SPAWN_GREEN = "#5ab38b";
const TURRET_NEUTRAL = "#cccccc";
const CAP_NEUTRAL = "#bbbbbb";
const GRAPPLE_COLOUR = "#7d6bd6";
const STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
const TAU = Math.PI * 2;
/** The snap grid is drawn once its lines are at least this many pixels apart. */
const SNAP_GRID_PX = 8;
/** Canvases up to this many CSS px (a phone's) are drawn at a 3x screen's own density; larger ones stop at 2x, where
 *  their layers already hold as many pixels. */
const SHARP_AREA = 400_000;
/** Radius of the rotate handle's disc. */
const ROTATE_R = 11;

/** Set the dashed line pattern, or none. */
function dash(c: CanvasRenderingContext2D, pattern: readonly number[] = []): void {
  c.setLineDash(pattern as number[]);
}

function gridStep(scale: number): number {
  for (const s of STEPS) if (s * scale >= 40) return s;
  return STEPS[STEPS.length - 1]!;
}

/**
 * The static layers of the last drawn view, rendered LAYER_MARGIN CSS px past each edge of the canvas. With up to
 * MAX_MOVING_LAYERS moving bodies they are cut at them in draw order: `runs[j]` holds the static bodies drawn between
 * moving body `cuts[j - 1]` and `cuts[j]`, so a drag frame keeps the game's z order by drawing each moving body live
 * between two blits. With more, one run holds every static body and the moving ones go over it in their own bitmap.
 * The first run is opaque and also holds the background, grid and frame. Joints touching a moving body, markers,
 * the selection and the handles are drawn on every frame; a pan blits the layers shifted, redrawing only once the view
 * has moved more than the margin.
 */
interface Layer {
  target: HTMLCanvasElement;
  doc: Obj;
  view: View;
  w: number;
  h: number;
  dpr: number;
  scopeBi: number;
  hidden: ReadonlySet<number>;
  skip: readonly number[];
  skipJoints: readonly number[];
  /** The moving bodies cut into the runs, in draw order; empty when they are drawn over the layer instead. */
  cuts: readonly number[];
  runs: readonly (HTMLCanvasElement | null)[];
  /** Indices of the joints that change or touch a moving body, drawn live. */
  liveJoints: readonly number[];
}

/** The moving bodies of a large drag, drawn once and then only moved. */
interface Sprite {
  layer: Layer;
  /** The shift the bodies were drawn with. */
  at: Pt;
  canvas: HTMLCanvasElement;
  /** The selection without those bodies, whose boxes are in the bitmap. */
  rest: readonly Ref[];
}

let layer: Layer | null = null;
let sprite: Sprite | null = null;
/** CSS px drawn past each canvas edge, so a pan of up to this much reuses the layer. */
const LAYER_MARGIN = 256;
/** A view change within this long of the previous one is part of a gesture: the layer is moved and scaled, not redrawn. */
const GESTURE_MS = 250;
/** The full render after a gesture follows this long after its last view change. */
const SETTLE_MS = 120;
/** The view of the previous draw and when it last changed. */
let lastView: View | null = null;
let lastChange = -Infinity;
let settleTimer: number | undefined;
/** Set while the settle timer draws: the gesture is over, so the layer is redrawn. */
let settling = false;
/** Reused canvases of the layer runs, by run index, and of the sprite. */
const runScratch: HTMLCanvasElement[] = [];
let spriteScratch: HTMLCanvasElement | null = null;
const NO_SKIP: readonly number[] = [];
const ORIGIN: Pt = { x: 0, y: 0 };
/** Most moving bodies a drag keeps runs for: each one costs a canvas. */
const MAX_MOVING_LAYERS = 4;

/** The match's canvas width in outline reference pixels: an outline's width is in these, as the original's 919 px canvas. */
const REF_WIDTH = 919;

/** CSS px per outline reference pixel at zoom `k`: the frame is `frameOf(doc).width` map units across REF_WIDTH px. */
function refScale(doc: Obj, k: number): number {
  return (k * frameOf(doc).width) / REF_WIDTH;
}

/** Map-to-pixel transform of one drawing surface. */
interface Pen {
  /** Pixel position of the map origin, and pixels per map unit. */
  ox: number;
  oy: number;
  k: number;
  /** CSS px per outline reference pixel. */
  refPx: number;
  /** Size of the surface, for culling. */
  w: number;
  h: number;
  /** Whether any body is drawn with a parallax offset. */
  shifted: boolean;
}

function penFor(doc: Obj, view: View, w: number, h: number): Pen {
  const shifted = anyParallax(getList(doc, "body"));
  return { ox: w / 2 - view.x * view.scale, oy: h / 2 - view.y * view.scale, k: view.scale, refPx: refScale(doc, view.scale), w, h, shifted };
}

/** Draw body `i` of `doc` (shifted by `shift`) when it meets the surface and is not hidden. */
function drawBodyAt(c: CanvasRenderingContext2D, doc: Obj, i: number, pen: Pen, scopeBi: number, hidden: ReadonlySet<number>, shift: Pt = ORIGIN): void {
  const body = getList(doc, "body")[i];
  if (!body || (hidden.size > 0 && hidden.has(num(body, BODY.id, -1)))) return;
  const geo = bodyGeo(body);
  const bb = geo.bounds;
  if (!bb) return;
  const off = pen.shifted ? parallaxOffset(doc, body) : ORIGIN;
  const ox = pen.ox + (off.x + shift.x) * pen.k;
  const oy = pen.oy + (off.y + shift.y) * pen.k;
  if (bb.maxX * pen.k + ox < 0 || bb.minX * pen.k + ox > pen.w || bb.maxY * pen.k + oy < 0 || bb.minY * pen.k + oy > pen.h) return;
  drawBody(c, geo, body[BODY.invisible] === true, ox, oy, pen.k, pen.refPx, scopeBi >= 0 && i !== scopeBi ? 0.3 : 1);
}

/** A canvas of the given device size, reusing `reuse` when it is given. */
function sizedCanvas(reuse: HTMLCanvasElement | null, pw: number, ph: number): HTMLCanvasElement {
  const el = reuse ?? document.createElement("canvas");
  if (el.width !== pw || el.height !== ph) {
    el.width = pw;
    el.height = ph;
  }
  return el;
}

/** Draw joints at the joint alpha of the scope. */
function drawJointSet(c: CanvasRenderingContext2D, doc: Obj, joints: readonly Obj[], hidden: ReadonlySet<number>, S: (p: Pt) => Pt, scopeBi: number): void {
  c.globalAlpha = scopeBi >= 0 ? 0.3 : 1;
  drawJoints(c, doc, hidden.size ? joints.filter((j) => !jointHidden(doc, j, hidden)) : joints, S);
  c.globalAlpha = 1;
}

const sameList = (a: readonly number[], b: readonly number[]): boolean => a === b || (a.length === b.length && a.every((v, i) => v === b[i]));

/** Draw the static runs for this view: the canvases' device size plus LAYER_MARGIN on each side, same centre. */
function renderLayer(
  target: HTMLCanvasElement,
  doc: Obj,
  view: View,
  w: number,
  h: number,
  dpr: number,
  scopeBi: number,
  hidden: ReadonlySet<number>,
  skip: readonly number[],
  skipJoints: readonly number[],
): Layer | null {
  const bodies = getList(doc, "body");
  const moving = new Set(skip);
  const order = drawOrder(bodies);
  const cuts = moving.size <= MAX_MOVING_LAYERS ? order.filter((i) => moving.has(i)) : [];
  // The layers are a larger viewport on the same centre, so every drawing helper works on them unchanged.
  const lw = w + 2 * LAYER_MARGIN;
  const lh = h + 2 * LAYER_MARGIN;
  const pw = Math.round(lw * dpr);
  const ph = Math.round(lh * dpr);
  const S = (p: Pt): Pt => screenAt(view, lw, lh, p);
  const pen = penFor(doc, view, lw, lh);
  const joints = getList(doc, "joint");
  const changing = new Set(skipJoints);
  const liveJoints: number[] = [];
  const fixed = joints.filter((j, i) => {
    if (!changing.has(i) && (moving.size === 0 || !bodyEnds(j).some((id) => moving.has(bodyIndexById(doc, id))))) return true;
    liveJoints.push(i);
    return false;
  });
  const runs: (HTMLCanvasElement | null)[] = [];
  let at = 0;
  for (let j = 0; j <= cuts.length; j++) {
    const first = j === 0;
    const last = j === cuts.length;
    const end = last ? order.length : order.indexOf(cuts[j]!, at);
    if (!first && !last && at >= end) {
      runs.push(null);
      at = end + 1;
      continue;
    }
    const canvas = sizedCanvas(runScratch[j] ?? null, pw, ph);
    runScratch[j] = canvas;
    const c = canvas.getContext("2d");
    if (!c) return null;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, lw, lh);
    if (first) {
      c.fillStyle = BG;
      c.fillRect(0, 0, lw, lh);
      drawBackground(c, doc, S);
      drawGrid(c, doc, view, lw, lh);
      drawFrame(c, doc, S);
      drawOutLine(c, doc, S, lw);
    }
    for (let n = at; n < end; n++) {
      const i = order[n]!;
      if (!moving.has(i)) drawBodyAt(c, doc, i, pen, scopeBi, hidden);
    }
    at = end + 1;
    if (last) drawJointSet(c, doc, fixed, hidden, S, scopeBi);
    runs.push(canvas);
  }
  return { target, doc, view: { ...view }, w, h, dpr, scopeBi, hidden, skip, skipJoints, cuts, runs, liveJoints };
}

/** Draw the moving bodies of a large drag, with their selection boxes, into their own bitmap. */
function renderSprite(base: Layer, shift: Pt, sel: readonly Ref[]): Sprite | null {
  const { doc, view, w, h, dpr, scopeBi, hidden, skip } = base;
  const lw = w + 2 * LAYER_MARGIN;
  const lh = h + 2 * LAYER_MARGIN;
  spriteScratch = sizedCanvas(spriteScratch, Math.round(lw * dpr), Math.round(lh * dpr));
  const c = spriteScratch.getContext("2d");
  if (!c) return null;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, lw, lh);
  const pen = penFor(doc, view, lw, lh);
  const moving = new Set(skip);
  for (const i of drawOrder(getList(doc, "body"))) if (moving.has(i)) drawBodyAt(c, doc, i, pen, scopeBi, hidden, shift);
  const S = (p: Pt): Pt => screenAt(view, lw, lh, { x: p.x + shift.x, y: p.y + shift.y });
  const inBitmap: Ref[] = [];
  const rest: Ref[] = [];
  for (const r of sel) (r.kind === "body" && moving.has(r.i) ? inBitmap : rest).push(r);
  drawBodyBoxes(c, doc, inBitmap, S, lw, lh);
  return { layer: base, at: shift, canvas: spriteScratch, rest };
}

/** Draw the whole map and the scene's overlays onto `canvas`. */
export function drawMap(canvas: HTMLCanvasElement, doc: Obj, view: View, scene: Scene): void {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (w === 0 || h === 0) return;
  const dpr = Math.min(window.devicePixelRatio || 1, w * h <= SHARP_AREA ? 3 : 2);
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const c = canvas.getContext("2d");
  if (!c) return;
  const scope = scene.scope;
  const scopeBi = scope ? scope.bi : -1;
  const hidden = scene.hidden;
  const moving = scene.moving;
  const layerDoc = moving ? moving.base : doc;
  const skip = moving ? moving.bodies : NO_SKIP;
  const skipJoints = moving ? moving.joints : NO_SKIP;
  const same =
    layer !== null &&
    layer.target === canvas &&
    layer.doc === layerDoc &&
    layer.w === w &&
    layer.h === h &&
    layer.dpr === dpr &&
    layer.scopeBi === scopeBi &&
    layer.hidden === hidden &&
    sameList(layer.skip, skip) &&
    sameList(layer.skipJoints, skipJoints);
  // The layer's scale relative to the view, and where the layer's centre lands on the canvas (CSS px).
  const ratio = layer ? view.scale / layer.view.scale : 1;
  const shiftX = layer ? (layer.view.x - view.x) * view.scale : 0;
  const shiftY = layer ? (layer.view.y - view.y) * view.scale : 0;
  const exact = same && ratio === 1 && Math.abs(shiftX) <= LAYER_MARGIN && Math.abs(shiftY) <= LAYER_MARGIN;
  // During a pan or zoom gesture (view changes closer than GESTURE_MS apart), the last layer is shown moved and scaled,
  // and one full render follows SETTLE_MS after the last change, so a gesture never redraws every body on every event.
  const now = performance.now();
  const changed = lastView === null || lastView.x !== view.x || lastView.y !== view.y || lastView.scale !== view.scale;
  const inGesture = changed && now - lastChange < GESTURE_MS;
  if (changed) {
    lastChange = now;
    lastView = { ...view };
  }
  const approx = !exact && same && !settling && inGesture;
  window.clearTimeout(settleTimer);
  if (approx) {
    settleTimer = window.setTimeout(() => {
      settling = true;
      drawMap(canvas, doc, view, scene);
      settling = false;
    }, SETTLE_MS);
  } else if (!exact) layer = renderLayer(canvas, layerDoc, view, w, h, dpr, scopeBi, hidden, skip, skipJoints);
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, pw, ph);
  // A run is blitted: in a gesture it is moved and scaled (approx), otherwise copied 1:1 at whole device pixels.
  const blit = (src: HTMLCanvasElement): void => {
    c.setTransform(1, 0, 0, 1, 0, 0);
    if (approx) {
      const lw = (w + 2 * LAYER_MARGIN) * ratio;
      const lh = (h + 2 * LAYER_MARGIN) * ratio;
      c.drawImage(src, (w / 2 + shiftX - lw / 2) * dpr, (h / 2 + shiftY - lh / 2) * dpr, lw * dpr, lh * dpr);
    } else {
      // Whole device pixels, so the blit copies the layer 1:1 (a fractional offset would resample and blur it).
      const sx = exact ? shiftX : 0;
      const sy = exact ? shiftY : 0;
      c.drawImage(src, Math.round((sx - LAYER_MARGIN) * dpr), Math.round((sy - LAYER_MARGIN) * dpr));
    }
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  if (layer && approx) {
    c.fillStyle = BG;
    c.fillRect(0, 0, pw, ph);
  }
  const S = (p: Pt): Pt => screenAt(view, w, h, p);
  const pen = penFor(doc, view, w, h);
  const bodies = getList(doc, "body");
  /** The selection boxes still to draw: those of bodies drawn as a bitmap are in it. */
  let boxed = scene.sel;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (layer) {
    // Each run is blitted, then the moving body after it is drawn live: the bodies in the game's order.
    for (let j = 0; j < layer.runs.length; j++) {
      const run = layer.runs[j];
      if (run) blit(run);
      if (j < layer.cuts.length) drawBodyAt(c, doc, layer.cuts[j]!, pen, scopeBi, hidden);
    }
    if (moving && skip.length > layer.cuts.length) {
      const motion = moving.motion;
      let drawn = false;
      if (motion) {
        const d = motion.kind === "shift" ? motion.d : ORIGIN;
        const outside = !sprite || Math.abs(d.x - sprite.at.x) * view.scale > LAYER_MARGIN || Math.abs(d.y - sprite.at.y) * view.scale > LAYER_MARGIN;
        if (!sprite || sprite.layer !== layer || outside) sprite = renderSprite(layer, d, scene.sel);
        if (sprite) {
          c.setTransform(dpr, 0, 0, dpr, 0, 0);
          if (motion.kind === "turn") {
            const p = S(motion.c);
            c.translate(p.x, p.y);
            c.rotate(motion.angle);
            c.translate(-p.x, -p.y);
          }
          c.drawImage(
            sprite.canvas,
            -LAYER_MARGIN + (d.x - sprite.at.x) * view.scale,
            -LAYER_MARGIN + (d.y - sprite.at.y) * view.scale,
            w + 2 * LAYER_MARGIN,
            h + 2 * LAYER_MARGIN,
          );
          c.setTransform(dpr, 0, 0, dpr, 0, 0);
          boxed = sprite.rest;
          drawn = true;
        }
      }
      if (!drawn) {
        const set = new Set(skip);
        for (const i of drawOrder(bodies)) if (set.has(i)) drawBodyAt(c, doc, i, pen, scopeBi, hidden);
      }
    }
    const joints = getList(doc, "joint");
    const live: Obj[] = [];
    for (const i of layer.liveJoints) if (joints[i]) live.push(joints[i]!);
    drawJointSet(c, doc, live, hidden, S, scopeBi);
  }
  if (!moving) sprite = null;
  drawCaptions(c, doc, S, h);
  for (const kind of MARKER_KINDS) {
    for (const o of getList(doc, kind)) drawMarker(c, kind, o, S, view.scale);
  }
  c.globalAlpha = 1;
  drawSelection(c, doc, boxed, S, view.scale, w, h);
  const scoped = scope ? bodies[scope.bi] : undefined;
  if (scope && scoped) drawScope(c, doc, scoped, scope.shapes, view.scale, S);
  drawPreview(c, scene.preview, S);
  if (scene.guides) drawGuides(c, scene.guides, S, w, h);
  drawHandles(c, scene.handles, S);
}

/** The map's background gradient over the arena, as the game draws it. */
function drawBackground(c: CanvasRenderingContext2D, doc: Obj, S: (p: Pt) => Pt): void {
  const settings = asObj(doc[MAP.settings]);
  const width = num(settings, SETTINGS.width, 0);
  const height = num(settings, SETTINGS.height, 0);
  if (width <= 0 || height <= 0) return;
  const a = S({ x: 0, y: 0 });
  const b = S({ x: width, y: height });
  const gradient = c.createLinearGradient(0, a.y, 0, b.y);
  gradient.addColorStop(0, colorHex(num(settings, SETTINGS.colorTop, SETTINGS_DEFAULTS[SETTINGS.colorTop] as number)));
  gradient.addColorStop(1, colorHex(num(settings, SETTINGS.colorBottom, SETTINGS_DEFAULTS[SETTINGS.colorBottom] as number)));
  c.fillStyle = gradient;
  c.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
}

/** Vertical and horizontal lines every `step` map units. */
function gridLines(c: CanvasRenderingContext2D, v: View, w: number, h: number, step: number, colour: string): void {
  const left = v.x - w / 2 / v.scale;
  const right = v.x + w / 2 / v.scale;
  const top = v.y - h / 2 / v.scale;
  const bottom = v.y + h / 2 / v.scale;
  c.strokeStyle = colour;
  c.beginPath();
  for (let x = Math.ceil(left / step) * step; x <= right; x += step) {
    const sx = Math.round(w / 2 + (x - v.x) * v.scale) + 0.5;
    c.moveTo(sx, 0);
    c.lineTo(sx, h);
  }
  for (let y = Math.ceil(top / step) * step; y <= bottom; y += step) {
    const sy = Math.round(h / 2 + (y - v.y) * v.scale) + 0.5;
    c.moveTo(0, sy);
    c.lineTo(w, sy);
  }
  c.stroke();
}

function drawGrid(c: CanvasRenderingContext2D, doc: Obj, v: View, w: number, h: number): void {
  c.lineWidth = 1;
  const major = gridStep(v.scale);
  const snap = num(asObj(doc[MAP.settings]), SETTINGS.snap, SETTINGS_DEFAULTS[SETTINGS.snap] as number);
  if (snap > 0 && snap < major && snap * v.scale >= SNAP_GRID_PX) gridLines(c, v, w, h, snap, SNAP_GRID);
  gridLines(c, v, w, h, major, GRID);
  c.strokeStyle = AXIS;
  c.beginPath();
  const ox = Math.round(w / 2 + (0 - v.x) * v.scale) + 0.5;
  const oy = Math.round(h / 2 + (0 - v.y) * v.scale) + 0.5;
  c.moveTo(ox, 0);
  c.lineTo(ox, h);
  c.moveTo(0, oy);
  c.lineTo(w, oy);
  c.stroke();
}

/**
 * The game's default view (camera.ts clampAxis): centred on the arena middle and held inside
 * it; a view wider than the arena stays centred on it. Map units; the y axis points down.
 */
function frameOf(doc: Obj): { cx: number; cy: number; width: number; height: number } {
  const settings = asObj(doc[MAP.settings]);
  const width = num(settings, SETTINGS.screenWidth, 30);
  const height = width / aspectFor(settings[SETTINGS.aspect] === "wide");
  const arenaW = num(settings, SETTINGS.width, 0);
  const arenaH = num(settings, SETTINGS.height, 0);
  return { cx: clampAxis(arenaW / 2, width, arenaW), cy: clampAxis(arenaH / 2, height, arenaH), width, height };
}

/** Text on a dark chip: an outline around the letters turned to mud on a light map background. */
function label(c: CanvasRenderingContext2D, text: string, x: number, y: number, colour = INK): void {
  const { width, fontBoundingBoxAscent: up, fontBoundingBoxDescent: down } = c.measureText(text);
  const left = c.textAlign === "center" ? x - width / 2 : x;
  c.fillStyle = INK_HALO;
  c.fillRect(left - 4, y - up - 1, width + 8, up + down + 2);
  c.fillStyle = colour;
  c.fillText(text, x, y);
}

/** The frame marks what a player would see on spawn, in world units. */
function drawFrame(c: CanvasRenderingContext2D, doc: Obj, S: (p: Pt) => Pt): void {
  const { cx, cy, width, height } = frameOf(doc);
  const a = S({ x: cx - width / 2, y: cy - height / 2 });
  const b = S({ x: cx + width / 2, y: cy + height / 2 });
  const x = Math.round(a.x) + 0.5;
  const y = Math.round(a.y) + 0.5;
  c.save();
  dash(c, [6, 4]);
  for (const [colour, line] of [[FRAME_HALO, 3], [FRAME, 1]] as const) {
    c.lineWidth = line;
    c.strokeStyle = colour;
    c.strokeRect(x, y, Math.round(b.x - a.x), Math.round(b.y - a.y));
  }
  c.restore();
}

/** The y of the line below which a player is out (crates/sim player.rs post_step), or null when players wrap around
 *  the arena. */
function outLineY(doc: Obj, S: (p: Pt) => Pt): number | null {
  const settings = asObj(doc[MAP.settings]);
  if (flag(settings, SETTINGS.wrap, false)) return null;
  return Math.round(S({ x: 0, y: num(settings, SETTINGS.height, 0) }).y) + 0.5;
}

function drawOutLine(c: CanvasRenderingContext2D, doc: Obj, S: (p: Pt) => Pt, w: number): void {
  const y = outLineY(doc, S);
  if (y === null) return;
  c.lineWidth = 1;
  c.strokeStyle = OUT;
  c.beginPath();
  c.moveTo(0, y);
  c.lineTo(w, y);
  c.stroke();
}

/** The frame's and the out line's words. Drawn on the canvas rather than into a layer, so they are whole or not there:
 *  never cut at an edge of a short or zoomed canvas, and never under the readouts along its top. */
function drawCaptions(c: CanvasRenderingContext2D, doc: Obj, S: (p: Pt) => Pt, h: number): void {
  const { cx, cy, width, height } = frameOf(doc);
  const corner = S({ x: cx - width / 2, y: cy - height / 2 });
  // Zoomed or panned past the frame's left edge, the words stay at the canvas's.
  const x = Math.max(Math.round(corner.x), 0) + 6;
  const top = captionTop();
  const put = (text: string, y: number, colour?: string): void => {
    if (y >= top && y <= h - 3) label(c, text, x, y, colour);
  };
  c.save();
  c.font = canvasFont();
  put(`Player view ${width} × ${height.toFixed(1)}`, Math.round(corner.y) + 15);
  const out = outLineY(doc, S);
  if (out !== null) put("Players fall out below this line", out - 5, OUT);
  c.restore();
}

/** camera.ts clampAxis: centre a view on `c`, held inside `[0, arena]`; a view wider than the arena is centred on it. */
function clampAxis(c: number, view: number, arena: number): number {
  if (arena < view) return arena / 2;
  return Math.min(Math.max(c, view / 2), arena - view / 2);
}

/** Shapes back to front. The pieces of one split outline are filled as one, so no seam shows where they meet. */
function drawBody(c: CanvasRenderingContext2D, geo: BodyGeo, invisible: boolean, ox: number, oy: number, k: number, refPx: number, alpha: number): void {
  const shapes = geo.shapes;
  for (let i = 0; i < shapes.length; ) {
    const s = shapes[i]!;
    let end = i + 1;
    if (s.inner) {
      while (end < shapes.length) {
        const t = shapes[end]!;
        if (!t.inner || t.colour !== s.colour || t.outline !== s.outline || t.outlineColour !== s.outlineColour) break;
        end++;
      }
    }
    c.beginPath();
    for (let j = i; j < end; j++) {
      const p = shapes[j]!;
      if (p.circle) {
        c.moveTo(ox + (p.x + p.r) * k, oy + p.y * k);
        c.arc(ox + p.x * k, oy + p.y * k, p.r * k, 0, TAU);
        continue;
      }
      // The game draws a polygon from 3 points.
      if (p.pts.length < 3) continue;
      for (let n = 0; n < p.pts.length; n++) {
        const q = p.pts[n]!;
        if (n === 0) c.moveTo(ox + q.x * k, oy + q.y * k);
        else c.lineTo(ox + q.x * k, oy + q.y * k);
      }
      if (p.filled) c.closePath();
    }
    if (invisible || !s.filled) {
      // The match draws nothing for an invisible body or an open shape; the editor keeps a dashed hint of it.
      c.globalAlpha = alpha;
      c.lineWidth = 1;
      c.strokeStyle = EDGE;
      dash(c, [4, 3]);
      c.stroke();
      dash(c);
    } else {
      c.globalAlpha = 0.85 * alpha;
      c.fillStyle = s.colour;
      c.fill();
      c.globalAlpha = alpha;
      if (s.inner) outerEdges(c, shapes.slice(i, end), ox, oy, k);
      c.lineWidth = 1;
      c.strokeStyle = EDGE;
      c.stroke();
      if (s.outline > 0) {
        // Centred on the edge with round joins, drawn over the fill as the match does.
        c.lineWidth = s.outline * refPx;
        c.strokeStyle = s.outlineColour;
        c.lineJoin = "round";
        c.lineCap = "round";
        c.stroke();
        c.lineJoin = "miter";
        c.lineCap = "butt";
      }
    }
    i = end;
  }
  c.globalAlpha = 1;
}

/** A path along the edges of split-outline pieces that no other piece shares. */
function outerEdges(c: CanvasRenderingContext2D, pieces: BodyGeo["shapes"], ox: number, oy: number, k: number): void {
  c.beginPath();
  for (const s of pieces) {
    const n = s.pts.length;
    let drawing = false;
    for (let i = 0; i < n; i++) {
      if (s.inner![i]) {
        drawing = false;
        continue;
      }
      const a = s.pts[i]!;
      const b = s.pts[(i + 1) % n]!;
      if (!drawing) c.moveTo(ox + a.x * k, oy + a.y * k);
      c.lineTo(ox + b.x * k, oy + b.y * k);
      drawing = true;
    }
  }
}

/**
 * Joints grouped by kind: each kind is one stroke and one fill, so a frame costs a few canvas calls
 * rather than several per joint. A slider shows its track and a thin line from the body's anchor to it, as the game does.
 */
function drawJoints(c: CanvasRenderingContext2D, doc: Obj, joints: readonly Obj[], S: (p: Pt) => Pt): void {
  const groups = new Map<number, { segs: Pt[]; thin: Pt[]; ends: Pt[] }>();
  for (const j of joints) {
    const [a, b] = jointAnchors(doc, j);
    const kind = num(j, JOINT.kind, 0);
    let g = groups.get(kind);
    if (!g) groups.set(kind, (g = { segs: [], thin: [], ends: [] }));
    const pa = S(a);
    const pb = S(b);
    if (isSlider(j)) {
      const axis = S(jointPoint(doc, j, "axis"));
      g.segs.push(pa, axis);
      const dx = axis.x - pa.x;
      const dy = axis.y - pa.y;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((pb.x - pa.x) * dx + (pb.y - pa.y) * dy) / len2)) : 0;
      g.thin.push(pb, { x: pa.x + t * dx, y: pa.y + t * dy });
      g.ends.push(pa, axis, pb);
    } else {
      g.segs.push(pa, pb);
      g.ends.push(pa, pb);
    }
  }
  for (const [kind, g] of groups) {
    const colour = JOINT_COLOUR[kind] ?? JOINT_COLOUR[0];
    c.strokeStyle = colour;
    c.fillStyle = colour;
    for (const [segs, width] of [[g.segs, kind === 2 ? 3 : 1.5], [g.thin, 1]] as const) {
      c.lineWidth = width;
      dash(c, kind === 0 ? [6, 4] : []);
      c.beginPath();
      for (let i = 0; i < segs.length; i += 2) {
        c.moveTo(segs[i]!.x, segs[i]!.y);
        c.lineTo(segs[i + 1]!.x, segs[i + 1]!.y);
      }
      c.stroke();
    }
    dash(c);
    c.beginPath();
    for (const p of g.ends) {
      c.moveTo(p.x + 3, p.y);
      c.arc(p.x, p.y, 3, 0, TAU);
    }
    c.fill();
  }
}

/** The team colour of a turret, capture point or spawn flag: red 2, blue 3, else `other`. */
function teamColour(team: number, other: string): string {
  const palette = PALETTES[prefs.value.palette];
  return team === 2 ? colorHex(palette.red) : team === 3 ? colorHex(palette.blue) : other;
}

/** A sequence letter just above a marker. */
function drawZone(c: CanvasRenderingContext2D, zone: number, p: Pt): void {
  c.font = canvasFont("600 ");
  c.textAlign = "center";
  label(c, zoneLetter(zone), p.x, p.y - 11);
  c.textAlign = "start";
}

/** Outline the marker path so it stays visible on light backgrounds, after filling it. */
function fillMarker(c: CanvasRenderingContext2D, colour: string): void {
  c.fillStyle = colour;
  c.fill();
  c.lineWidth = 1;
  c.strokeStyle = INK_HALO;
  c.stroke();
}

/** The icon set's glyph `size` px across and `line` px thick, centred on `p` in the current stroke colour. */
function glyph(c: CanvasRenderingContext2D, name: IconName, p: Pt, size: number, line: number): void {
  const k = size / 24;
  c.save();
  c.translate(p.x - size / 2, p.y - size / 2);
  c.scale(k, k);
  c.lineWidth = line / k;
  c.lineCap = "square";
  c.lineJoin = "miter";
  c.stroke(iconPath(name));
  c.restore();
}

/** Half the side of the spawn square on screen: the player's own size, but never too small for its flag. */
const spawnHalf = (scale: number): number => Math.max(9, PLAYER_HALF * scale);
const turretRadius = (scale: number): number => Math.max(7, TURRET_RADIUS * scale);

function drawMarker(c: CanvasRenderingContext2D, kind: MarkerKind, o: Obj, S: (p: Pt) => Pt, scale: number): void {
  const x = num(o, MARKER.x, 0);
  const y = num(o, MARKER.y, 0);
  const p = S({ x, y });
  c.beginPath();
  switch (kind) {
    case "spawn": {
      // The player as it appears: a square of their size at the start angle, one stripe per team that may use it.
      const colours: string[] = [];
      if (flag(o, SPAWN.teamFreeForAll, true)) colours.push(SPAWN_GREEN);
      if (flag(o, SPAWN.teamRed, false)) colours.push(teamColour(2, SPAWN_GREEN));
      if (flag(o, SPAWN.teamBlue, false)) colours.push(teamColour(3, SPAWN_GREEN));
      if (colours.length === 0) colours.push(TURRET_NEUTRAL);
      const half = spawnHalf(scale);
      const stripe = (2 * half) / colours.length;
      c.save();
      c.translate(p.x, p.y);
      c.rotate(num(o, SPAWN.angle, 0));
      colours.forEach((colour, i) => {
        c.fillStyle = colour;
        c.fillRect(i * stripe - half, -half, stripe, 2 * half);
      });
      c.lineWidth = 1;
      c.strokeStyle = INK_HALO;
      c.strokeRect(-half, -half, 2 * half, 2 * half);
      // Which side is up.
      for (const [colour, line] of [[INK_HALO, 3], [INK, 1.5]] as const) {
        c.beginPath();
        c.moveTo(0, -half);
        c.lineTo(0, -half - 6);
        c.lineWidth = line;
        c.strokeStyle = colour;
        c.stroke();
      }
      c.restore();
      c.strokeStyle = BG;
      glyph(c, "flag", p, half * 1.4, 1.5);
      const zone = num(o, SPAWN.capSequence, -2);
      if (zone >= 0) drawZone(c, zone, { x: p.x, y: p.y - half + 3 });
      break;
    }
    case "turret": {
      const colour = teamColour(num(o, TURRET.team, 1), TURRET_NEUTRAL);
      const range = num(o, TURRET.range, 5) * scale;
      c.arc(p.x, p.y, Math.max(0, range), 0, TAU);
      // A dark halo under the dashes, or a light background swallows a neutral turret's range.
      dash(c, [4, 5]);
      for (const [stroke, line] of [[INK_HALO, 3.5], [colour, 1.5]] as const) {
        c.lineWidth = line;
        c.strokeStyle = stroke;
        c.stroke();
      }
      dash(c);
      // The sim's octagon.
      const r = turretRadius(scale);
      c.beginPath();
      for (let g = 0; g < 8; g++) {
        const a = (g * Math.PI) / 4 + Math.PI / 8;
        if (g === 0) c.moveTo(p.x + r * Math.cos(a), p.y + r * Math.sin(a));
        else c.lineTo(p.x + r * Math.cos(a), p.y + r * Math.sin(a));
      }
      c.closePath();
      fillMarker(c, colour);
      c.strokeStyle = BG;
      if (r >= 9) glyph(c, "crosshair", p, r * 1.4, 1.5);
      break;
    }
    case "grapple":
      c.moveTo(p.x, p.y - 8);
      c.lineTo(p.x + 8, p.y);
      c.lineTo(p.x, p.y + 8);
      c.lineTo(p.x - 8, p.y);
      c.closePath();
      fillMarker(c, GRAPPLE_COLOUR);
      break;
    case "cap": {
      // The game's capture point shape, as wide as it is in play.
      const half = num(o, CAP.width, 3) / 2;
      const corners = [{ x: -half - 0.5, y: 0 }, { x: -half, y: -0.5 }, { x: half, y: -0.5 }, { x: half + 0.5, y: 0 }];
      corners.forEach((q, i) => {
        const at = S({ x: x + q.x, y: y + q.y });
        if (i === 0) c.moveTo(at.x, at.y);
        else c.lineTo(at.x, at.y);
      });
      c.closePath();
      fillMarker(c, teamColour(num(o, CAP.owner, -1), CAP_NEUTRAL));
      c.beginPath();
      c.arc(p.x, p.y, 3, 0, TAU);
      fillMarker(c, INK);
      const zone = num(o, CAP.sequence, -1);
      if (zone >= 0) drawZone(c, zone, { x: p.x, y: S({ x, y: y - 0.5 }).y + 6 });
      break;
    }
  }
}

/** An open polygon's last segment as its (dx, dy) in body units, beside its end point. */
function drawOpenLength(c: CanvasRenderingContext2D, body: Obj, shape: Obj, S: (p: Pt) => Pt): void {
  if (isCircle(shape) || flag(shape, SHAPE.closed, true)) return;
  const pts = shapeLocal(shape);
  const n = pts.length;
  if (n < 2) return;
  const last = pts[n - 1]!;
  const prev = pts[n - 2]!;
  const q = S(toWorld(bodyXf(body), last));
  c.save();
  c.translate(q.x, q.y);
  c.rotate(num(body, BODY.angle, 0));
  c.font = canvasFont();
  label(c, `(${(last.x - prev.x).toFixed(2)}, ${(last.y - prev.y).toFixed(2)})`, 8, -8);
  c.restore();
}

/** One dashed box around each body on the surface (a whole map can be selected). */
function drawBodyBoxes(c: CanvasRenderingContext2D, doc: Obj, refs: readonly Ref[], S: (p: Pt) => Pt, w: number, h: number): void {
  const bodies = getList(doc, "body");
  const shifted = anyParallax(bodies);
  c.strokeStyle = ACCENT;
  c.lineWidth = 1.5;
  dash(c, [5, 3]);
  for (const ref of refs) {
    const o = bodies[ref.i];
    const bb = o && bodyBounds(o);
    if (!bb) continue;
    const off = shifted ? parallaxOffset(doc, o) : ORIGIN;
    const a = S({ x: bb.minX + off.x, y: bb.minY + off.y });
    const b = S({ x: bb.maxX + off.x, y: bb.maxY + off.y });
    if (b.x + 4 < 0 || a.x - 4 > w || b.y + 4 < 0 || a.y - 4 > h) continue;
    c.strokeRect(a.x - 4, a.y - 4, b.x - a.x + 8, b.y - a.y + 8);
  }
  dash(c);
}

function drawSelection(c: CanvasRenderingContext2D, doc: Obj, sel: readonly Ref[], S: (p: Pt) => Pt, scale: number, w: number, h: number): void {
  drawBodyBoxes(c, doc, sel.filter((r) => r.kind === "body"), S, w, h);
  c.strokeStyle = ACCENT;
  c.lineWidth = 1.5;
  for (const ref of sel) {
    const o = getList(doc, ref.kind)[ref.i];
    if (!o) continue;
    if (ref.kind === "body") {
      for (const s of list(o, BODY.shapes)) drawOpenLength(c, o, asObj(s), S);
      continue;
    }
    const at = ref.kind === "joint" ? jointAnchors(doc, o) : [{ x: num(o, MARKER.x, 0), y: num(o, MARKER.y, 0) }];
    if (ref.kind === "joint" && isSlider(o)) at.push(jointPoint(doc, o, "axis"));
    // A ring clear of the marker at any zoom.
    const marker = ref.kind === "spawn" ? spawnHalf(scale) * Math.SQRT2 + 5 : ref.kind === "turret" ? turretRadius(scale) + 5 : 14;
    const radius = ref.kind === "joint" ? 8 : Math.max(14, marker);
    for (const p of at) {
      const q = S(p);
      c.beginPath();
      c.arc(q.x, q.y, radius, 0, TAU);
      c.stroke();
    }
  }
}

/** Outline the selected shapes of the body being edited in place, and the body's bounds. */
function drawScope(c: CanvasRenderingContext2D, doc: Obj, body: Obj, sel: readonly number[], scale: number, S: (p: Pt) => Pt): void {
  const off = parallaxOffset(doc, body);
  const at = (p: Pt): Pt => S({ x: p.x + off.x, y: p.y + off.y });
  c.strokeStyle = ACCENT;
  c.lineWidth = 1.5;
  const bb = bodyBounds(body);
  if (bb) {
    const a = at({ x: bb.minX, y: bb.minY });
    const b = at({ x: bb.maxX, y: bb.maxY });
    dash(c, [5, 3]);
    c.strokeRect(a.x - 4, a.y - 4, b.x - a.x + 8, b.y - a.y + 8);
    dash(c);
  }
  const shapes = list(body, BODY.shapes);
  for (const si of sel) {
    const s = shapes[si];
    if (s === undefined) continue;
    const shape = asObj(s);
    c.beginPath();
    if (isCircle(shape)) {
      const centre = at(toWorld(bodyXf(body), { x: num(shape, SHAPE.x, 0), y: num(shape, SHAPE.y, 0) }));
      c.arc(centre.x, centre.y, Math.abs(num(shape, SHAPE.radius, 0)) * scale + 3, 0, TAU);
    } else {
      shapeWorld(body, shape).forEach((q, i) => {
        const p = at(q);
        if (i === 0) c.moveTo(p.x, p.y);
        else c.lineTo(p.x, p.y);
      });
      c.closePath();
    }
    c.stroke();
    drawOpenLength(c, body, shape, at);
  }
}

function square(c: CanvasRenderingContext2D, p: Pt): void {
  c.fillRect(p.x - 4, p.y - 4, 8, 8);
  c.strokeRect(p.x - 4, p.y - 4, 8, 8);
}

function drawHandles(c: CanvasRenderingContext2D, handles: readonly Handle[], S: (p: Pt) => Pt): void {
  // Handles start on a whole device pixel, so their edges and glyph stay sharp.
  const dpr = c.getTransform().a;
  for (const h of handles) {
    const q = S(h.at);
    const p = { x: Math.round(q.x * dpr) / dpr, y: Math.round(q.y * dpr) / dpr };
    c.fillStyle = ACCENT;
    c.strokeStyle = BG;
    c.lineWidth = 1;
    switch (h.kind) {
      case "vertex":
        if (h.active) {
          c.fillStyle = INK;
          c.strokeStyle = ACCENT;
          c.lineWidth = 2;
        }
        square(c, p);
        break;
      case "box":
        c.fillStyle = INK;
        c.strokeStyle = ACCENT;
        c.lineWidth = 1.5;
        square(c, p);
        break;
      case "radius":
        c.beginPath();
        c.arc(p.x, p.y, 5, 0, TAU);
        c.fillStyle = INK;
        c.fill();
        c.strokeStyle = ACCENT;
        c.lineWidth = 1.5;
        c.stroke();
        break;
      case "rotate": {
        const corner = S(h.corner);
        c.strokeStyle = ACCENT;
        if (h.group) {
          const a = S({ x: h.group.minX, y: h.group.minY });
          const b = S({ x: h.group.maxX, y: h.group.maxY });
          c.setLineDash([2, 4]);
          // Four px out, where the handle's stem starts.
          c.strokeRect(a.x - 4, a.y - 4, b.x - a.x + 8, b.y - a.y + 8);
          c.setLineDash([]);
        }
        c.beginPath();
        c.moveTo(corner.x, corner.y);
        c.lineTo(p.x, p.y);
        c.stroke();
        c.beginPath();
        c.arc(p.x, p.y, ROTATE_R, 0, TAU);
        c.fillStyle = INK;
        c.fill();
        c.lineWidth = 1.5;
        c.stroke();
        glyph(c, "rotate-cw", p, 16, 1.6);
        break;
      }
      case "anchor":
        c.beginPath();
        c.arc(p.x, p.y, 7, 0, TAU);
        c.fillStyle = INK;
        c.fill();
        c.strokeStyle = ACCENT;
        c.lineWidth = 2;
        c.stroke();
        break;
    }
  }
}

function drawGuides(c: CanvasRenderingContext2D, guides: { x: readonly number[]; y: readonly number[] }, S: (p: Pt) => Pt, w: number, h: number): void {
  c.strokeStyle = GUIDE;
  c.lineWidth = 1;
  c.beginPath();
  for (const x of guides.x) {
    const sx = Math.round(S({ x, y: 0 }).x) + 0.5;
    c.moveTo(sx, 0);
    c.lineTo(sx, h);
  }
  for (const y of guides.y) {
    const sy = Math.round(S({ x: 0, y }).y) + 0.5;
    c.moveTo(0, sy);
    c.lineTo(w, sy);
  }
  c.stroke();
}

function drawPreview(c: CanvasRenderingContext2D, pv: Preview | null, S: (p: Pt) => Pt): void {
  if (!pv) return;
  c.strokeStyle = ACCENT;
  c.fillStyle = ACCENT_FILL;
  c.lineWidth = 1.5;
  switch (pv.kind) {
    case "rect": {
      const a = S(pv.a);
      const b = S(pv.b);
      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      const w = Math.abs(a.x - b.x);
      const h = Math.abs(a.y - b.y);
      c.fillRect(x, y, w, h);
      c.strokeRect(x, y, w, h);
      break;
    }
    case "circle": {
      const centre = S(pv.c);
      const edge = S(pv.r);
      c.beginPath();
      c.arc(centre.x, centre.y, Math.hypot(edge.x - centre.x, edge.y - centre.y), 0, TAU);
      c.fill();
      c.stroke();
      c.beginPath();
      c.moveTo(centre.x, centre.y);
      c.lineTo(edge.x, edge.y);
      c.stroke();
      break;
    }
    case "poly": {
      const pts = pv.cursor ? [...pv.pts, pv.cursor] : pv.pts;
      if (pts.length > 1) {
        c.beginPath();
        pts.forEach((q, i) => {
          const p = S(q);
          if (i === 0) c.moveTo(p.x, p.y);
          else c.lineTo(p.x, p.y);
        });
        c.stroke();
      }
      c.fillStyle = ACCENT;
      for (const q of pv.pts) {
        const p = S(q);
        c.beginPath();
        c.arc(p.x, p.y, 3, 0, TAU);
        c.fill();
      }
      if (pv.pts.length >= 3) {
        const first = S(pv.pts[0]!);
        c.beginPath();
        c.arc(first.x, first.y, 9, 0, TAU);
        c.stroke();
      }
      break;
    }
    case "joint": {
      const from = S(pv.from);
      c.fillStyle = ACCENT;
      c.beginPath();
      c.arc(from.x, from.y, 4, 0, TAU);
      c.fill();
      if (pv.cursor) {
        const to = S(pv.cursor);
        dash(c, [4, 4]);
        c.beginPath();
        c.moveTo(from.x, from.y);
        c.lineTo(to.x, to.y);
        c.stroke();
        dash(c);
      }
      break;
    }
  }
}

/** Union bounds of the drawn map: bodies, markers, joints and the arena. */
export function mapBounds(doc: Obj): Box {
  const settings = asObj(doc[MAP.settings]);
  const out = { minX: 0, minY: 0, maxX: num(settings, SETTINGS.width, 0), maxY: num(settings, SETTINGS.height, 0) };
  const add = (x0: number, y0: number, x1: number, y1: number): void => {
    out.minX = Math.min(out.minX, x0);
    out.minY = Math.min(out.minY, y0);
    out.maxX = Math.max(out.maxX, x1);
    out.maxY = Math.max(out.maxY, y1);
  };
  for (const body of getList(doc, "body")) {
    const bb = bodyBounds(body);
    if (!bb) continue;
    const off = parallaxOffset(doc, body);
    add(bb.minX + off.x, bb.minY + off.y, bb.maxX + off.x, bb.maxY + off.y);
  }
  for (const kind of MARKER_KINDS) {
    for (const o of getList(doc, kind)) add(num(o, MARKER.x, 0), num(o, MARKER.y, 0), num(o, MARKER.x, 0), num(o, MARKER.y, 0));
  }
  for (const j of getList(doc, "joint")) for (const p of jointAnchors(doc, j)) add(p.x, p.y, p.x, p.y);
  return out;
}
