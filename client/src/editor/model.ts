// Map document operations. A document is the plain map JSON object; every
// operation returns a new object and shares all untouched arrays and entries
// with the previous one, so undo snapshots stay cheap.

import { type Box, type Pt, bbox, ccw, convexParts, cornerKey, nearestOnSegment, pointInPoly, unionLoop } from "./geom";
import {
  BODY,
  BODY_DEFAULTS,
  CAP,
  CAP_DEFAULTS,
  GRAPPLE,
  GRAPPLE_DEFAULTS,
  JOINT,
  JOINT_DEFAULTS,
  MAP,
  MARKER,
  MAX_OBJECT_ID,
  MOTION_DYNAMIC,
  SETTINGS,
  type ListKey,
  type Obj,
  SHAPE,
  SHAPE_DEFAULTS,
  SPAWN_DEFAULTS,
  TURRET_DEFAULTS,
  asObj,
  colorHex,
  flag,
  flatPoints,
  list,
  num,
  shapeColor,
  withField,
} from "./schema";

export type Kind = "body" | "joint" | "spawn" | "turret" | "grapple" | "cap";

export interface Ref {
  kind: Kind;
  /** Index in the kind's list. */
  i: number;
}

/** A body being edited in place: its index, map id and selected shape indices. */
export interface BodyScope {
  index: number;
  id: number;
  shapes: readonly number[];
}

export const LIST_OF: Record<Kind, ListKey> = {
  body: MAP.bodies,
  joint: MAP.joints,
  spawn: MAP.spawns,
  turret: MAP.turrets,
  grapple: MAP.grapples,
  cap: MAP.caps,
};

const DEFAULTS_OF: Record<Kind, Obj> = {
  body: BODY_DEFAULTS,
  joint: JOINT_DEFAULTS,
  spawn: SPAWN_DEFAULTS,
  turret: TURRET_DEFAULTS,
  grapple: GRAPPLE_DEFAULTS,
  cap: CAP_DEFAULTS,
};

export const KIND_ORDER: readonly Kind[] = ["body", "spawn", "turret", "grapple", "cap", "joint"];

/** Radius of a turret's body in the game, in map units. */
export const TURRET_RADIUS = 0.7;
/** Half the width of a player's square at the default size (crates/sim settings.rs), in map units. */
export const PLAYER_HALF = 0.4;
const JOINT_SPRING = 0;
const JOINT_PIVOT = 1;
const JOINT_SLIDER = 2;
/** Half the length of a new slider's track, as the original's "Create Line Joint" makes it. */
const TRACK_HALF = 8;
const NONE: ReadonlySet<number> = new Set();

export function sameRef(a: Ref, b: Ref): boolean {
  return a.kind === b.kind && a.i === b.i;
}

export function getList(doc: Obj, kind: Kind): Obj[] {
  return list(doc, LIST_OF[kind]);
}

export function withList(doc: Obj, kind: Kind, items: Obj[]): Obj {
  return { ...doc, [LIST_OF[kind]]: items };
}

function replaceAt<T>(arr: T[], i: number, v: T): T[] {
  const out = arr.slice();
  out[i] = v;
  return out;
}

export function round(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

/** Positions moved by a drag or nudge keep 3 decimals; outline corners keep round()'s 1e-6. */
function roundMove(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/** The selected indices of each kind. */
export function refsByKind(refs: readonly Ref[]): Map<Kind, Set<number>> {
  const out = new Map<Kind, Set<number>>();
  for (const r of refs) {
    let set = out.get(r.kind);
    if (!set) out.set(r.kind, (set = new Set()));
    set.add(r.i);
  }
  return out;
}

// Caches per body array. Arrays are never mutated in place, so an entry stays valid for the array it was made for.

const bodyIndexes = new WeakMap<Obj[], Map<number, number>>();
const drawOrders = new WeakMap<Obj[], number[]>();
const parallaxed = new WeakMap<Obj[], boolean>();

/** `to` holds the same bodies as `from`, in the same places with the same ids and z indices, only moved or reshaped:
 *  it takes over `from`'s caches, so a drag does not rebuild them on every frame. */
function keepCaches(from: Obj[], to: Obj[]): void {
  const index = bodyIndexes.get(from);
  if (index) bodyIndexes.set(to, index);
  const order = drawOrders.get(from);
  if (order) drawOrders.set(to, order);
  const shifted = parallaxed.get(from);
  if (shifted !== undefined) parallaxed.set(to, shifted);
}

/** Whether any body is drawn away from where it is stored, so loops over every body can skip looking otherwise. */
export function anyParallax(bodies: Obj[]): boolean {
  let found = parallaxed.get(bodies);
  if (found === undefined) {
    found = bodies.some((b) => Boolean(b[BODY.scenery]) && num(b, BODY.parallax, 0) !== 0);
    parallaxed.set(bodies, found);
  }
  return found;
}

/** The index of the first body with map id `id`, or -1. */
export function bodyIndexById(doc: Obj, id: number): number {
  const bodies = getList(doc, "body");
  let index = bodyIndexes.get(bodies);
  if (!index) {
    index = new Map();
    for (let i = 0; i < bodies.length; i++) {
      const bid = num(bodies[i]!, BODY.id, -1);
      if (!index.has(bid)) index.set(bid, i);
    }
    bodyIndexes.set(bodies, index);
  }
  return index.get(id) ?? -1;
}

export function bodyById(doc: Obj, id: number): Obj | null {
  const i = bodyIndexById(doc, id);
  return i < 0 ? null : getList(doc, "body")[i]!;
}

/** Body indices back to front, as the game draws them: by z index, then by map id. */
export function drawOrder(bodies: Obj[]): readonly number[] {
  let order = drawOrders.get(bodies);
  if (!order) {
    const z = bodies.map((b) => num(b, BODY.zIndex, 0));
    const id = bodies.map((b) => num(b, BODY.id, 0));
    order = bodies.map((_, i) => i).sort((a, b) => z[a]! - z[b]! || id[a]! - id[b]!);
    drawOrders.set(bodies, order);
  }
  return order;
}

export function nextBodyId(doc: Obj): number {
  let max = -1;
  for (const b of getList(doc, "body")) max = Math.max(max, num(b, BODY.id, 0));
  return Math.min(max + 1, MAX_OBJECT_ID);
}

export function bodyIdAt(doc: Obj, i: number): number {
  return num(getList(doc, "body")[i] ?? {}, BODY.id, -1);
}

// Transforms: a body's shapes are local to its position and angle (Box2D convention).

export interface Xf {
  x: number;
  y: number;
  c: number;
  s: number;
}

export function bodyXf(b: Obj): Xf {
  const a = num(b, BODY.angle, 0);
  return { x: num(b, BODY.x, 0), y: num(b, BODY.y, 0), c: Math.cos(a), s: Math.sin(a) };
}

export function toWorld(xf: Xf, p: Pt): Pt {
  return { x: xf.x + xf.c * p.x - xf.s * p.y, y: xf.y + xf.s * p.x + xf.c * p.y };
}

export function toLocal(xf: Xf, w: Pt): Pt {
  const dx = w.x - xf.x;
  const dy = w.y - xf.y;
  return { x: xf.c * dx + xf.s * dy, y: -xf.s * dx + xf.c * dy };
}

const ORIGIN: Pt = { x: 0, y: 0 };

/**
 * How far from its stored position the editor draws and picks a body. Scenery with a parallax follows the camera in
 * the game (stored + camera centre × parallax); the editor shows it as the camera over the arena's middle sees it.
 */
export function parallaxOffset(doc: Obj, body: Obj): Pt {
  const p = num(body, BODY.parallax, 0);
  if (p === 0 || !body[BODY.scenery]) return ORIGIN;
  const settings = asObj(doc[MAP.settings]);
  return { x: (p * num(settings, SETTINGS.width, 0)) / 2, y: (p * num(settings, SETTINGS.height, 0)) / 2 };
}

/** Set the parallax of bodies and move scenery so that it stays where the editor showed it (the original does the same). */
export function setParallax(doc: Obj, idxs: readonly number[], p: number): Obj {
  const sel = new Set(idxs);
  const bodies = getList(doc, "body").map((b, i) => {
    if (!sel.has(i)) return b;
    const before = parallaxOffset(doc, b);
    const next = withField(b, BODY.parallax, p, BODY_DEFAULTS);
    const after = parallaxOffset(doc, next);
    if (before.x === after.x && before.y === after.y) return next;
    next[BODY.x] = round(num(b, BODY.x, 0) + before.x - after.x);
    next[BODY.y] = round(num(b, BODY.y, 0) + before.y - after.y);
    return next;
  });
  return withList(doc, "body", bodies);
}

export function isCircle(shape: Obj): boolean {
  return num(shape, SHAPE.kind, 0) === 1;
}

/** A polygon shape's points relative to the body (shape offset applied). */
export function shapeLocal(shape: Obj): Pt[] {
  const ox = num(shape, SHAPE.x, 0);
  const oy = num(shape, SHAPE.y, 0);
  const flat = flatPoints(shape);
  const out: Pt[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) out.push({ x: ox + flat[i]!, y: oy + flat[i + 1]! });
  return out;
}

/** A polygon shape's own points, relative to its offset. */
export function shapeOutline(shape: Obj): Pt[] {
  const flat = flatPoints(shape);
  const out: Pt[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) out.push({ x: flat[i]!, y: flat[i + 1]! });
  return out;
}

/** World-space polygon points of a shape (empty for circles), without parallax. */
export function shapeWorld(body: Obj, shape: Obj): Pt[] {
  const xf = bodyXf(body);
  return shapeLocal(shape).map((p) => toWorld(xf, p));
}

/** Whether the game fills a shape: a solid one, or an open polygon that takes no part in physics. */
function isFilled(body: Obj, shape: Obj): boolean {
  if (flag(shape, SHAPE.closed, true)) return true;
  return !isCircle(shape) && Boolean(shape[SHAPE.noPhysics] || body[BODY.scenery]);
}

/** One shape in world space: a circle's centre and radius, or a polygon's points. */
export interface ShapeGeo {
  /** Index in the body's shapes. */
  si: number;
  circle: boolean;
  x: number;
  y: number;
  r: number;
  pts: Pt[];
  colour: string;
  /** The game draws it filled; otherwise it draws nothing and the editor shows a dashed hint. */
  filled: boolean;
  /** Outline width in reference pixels (0 = none) and its colour (CSS hex). */
  outline: number;
  outlineColour: string;
  /** Per edge: shared with another piece of the same split outline, so it is not stroked. Null when none is. */
  inner: boolean[] | null;
}

export interface BodyGeo {
  bounds: Box | null;
  /** Shapes back to front, as the game draws them. */
  shapes: ShapeGeo[];
}

/** Pieces of one split outline look alike; only their shared edges may be left unstroked. */
function partStyle(shape: Obj): string {
  return `${shapeColor(shape)} ${num(shape, SHAPE.outlineWidth, 0)} ${num(shape, SHAPE.outlineColor, 0)}`;
}

/** For each piece of a split outline, which of its edges another piece of the same style runs the other way. */
function innerEdges(shapes: readonly Obj[]): Map<number, boolean[]> {
  const pieces: { si: number; keys: string[] }[] = [];
  const edges = new Set<string>();
  shapes.forEach((shape, si) => {
    if (!shape[SHAPE.part] || isCircle(shape)) return;
    const style = partStyle(shape);
    const pts = ccw(shapeLocal(shape));
    const keys = shapeLocal(shape).map(cornerKey);
    for (let i = 0; i < pts.length; i++) edges.add(`${style} ${cornerKey(pts[i]!)} ${cornerKey(pts[(i + 1) % pts.length]!)}`);
    pieces.push({ si, keys });
  });
  const out = new Map<number, boolean[]>();
  for (const { si, keys } of pieces) {
    const style = partStyle(shapes[si]!);
    // Pieces are wound counter-clockwise (convexParts), so a shared edge runs the opposite way in the other one.
    out.set(si, keys.map((from, i) => edges.has(`${style} ${keys[(i + 1) % keys.length]} ${from}`)));
  }
  return out;
}

const geoCache = new WeakMap<Obj, BodyGeo>();

/**
 * World-space geometry of a body (without parallax), cached per body object. Edits never mutate a body; they build a
 * new object, so an entry stays valid for the object it was made for.
 */
export function bodyGeo(body: Obj): BodyGeo {
  const cached = geoCache.get(body);
  if (cached) return cached;
  const xf = bodyXf(body);
  const shapes: ShapeGeo[] = [];
  const all: Pt[] = [];
  const raw = list(body, BODY.shapes).map(asObj);
  const inner = raw.some((s) => s[SHAPE.part]) ? innerEdges(raw) : null;
  raw.forEach((shape, si) => {
    const colour = shapeColor(shape);
    const filled = isFilled(body, shape);
    const outline = num(shape, SHAPE.outlineWidth, 0);
    const outlineColour = colorHex(num(shape, SHAPE.outlineColor, 0));
    if (isCircle(shape)) {
      const c = toWorld(xf, { x: num(shape, SHAPE.x, 0), y: num(shape, SHAPE.y, 0) });
      const r = Math.abs(num(shape, SHAPE.radius, 0));
      shapes.push({ si, circle: true, x: c.x, y: c.y, r, pts: [], colour, filled, outline, outlineColour, inner: null });
      all.push({ x: c.x - r, y: c.y - r }, { x: c.x + r, y: c.y + r });
    } else {
      const pts = shapeLocal(shape).map((p) => toWorld(xf, p));
      const skip = inner?.get(si);
      shapes.push({ si, circle: false, x: 0, y: 0, r: 0, pts, colour, filled, outline, outlineColour, inner: skip?.includes(true) ? skip : null });
      for (const p of pts) all.push(p);
    }
  });
  // Stable: shapes with one z index keep their order in the body.
  if (shapes.length > 1) shapes.sort((a, b) => num(raw[a.si]!, SHAPE.zIndex, 0) - num(raw[b.si]!, SHAPE.zIndex, 0));
  const geo: BodyGeo = { bounds: all.length ? bbox(all) : null, shapes };
  geoCache.set(body, geo);
  return geo;
}

/** World-space bounds of a body's shapes (without parallax), or null when it has none. */
export function bodyBounds(body: Obj): Box | null {
  return bodyGeo(body).bounds;
}

/** Where the editor draws an entity: a body's shapes, a joint's ends, a marker's point. */
export function refBounds(doc: Obj, ref: Ref): Box | null {
  const o = getList(doc, ref.kind)[ref.i];
  if (!o) return null;
  if (ref.kind === "body") {
    const off = parallaxOffset(doc, o);
    const b = bodyBounds(o) ?? { minX: num(o, BODY.x, 0), minY: num(o, BODY.y, 0), maxX: num(o, BODY.x, 0), maxY: num(o, BODY.y, 0) };
    return { minX: b.minX + off.x, minY: b.minY + off.y, maxX: b.maxX + off.x, maxY: b.maxY + off.y };
  }
  if (ref.kind === "joint") return bbox(jointAnchors(doc, o));
  const x = num(o, MARKER.x, 0);
  const y = num(o, MARKER.y, 0);
  return { minX: x, minY: y, maxX: x, maxY: y };
}

/** Centre used for marquee selection and cycling. */
export function refCenter(doc: Obj, ref: Ref): Pt | null {
  const b = refBounds(doc, ref);
  return b && { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
}

export function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const q = nearestOnSegment(p, a, b);
  return Math.hypot(p.x - q.x, p.y - q.y);
}

/** Whether `w` lies in a shape's geometry, or within `tol` of its edge. */
export function shapeHit(s: ShapeGeo, w: Pt, tol: number): boolean {
  if (s.circle) return Math.hypot(w.x - s.x, w.y - s.y) <= s.r + tol;
  const pts = s.pts;
  if (pts.length < 2) return false;
  if (s.filled && pointInPoly(w, pts)) return true;
  for (let i = 0; i < pts.length; i++) {
    if (distToSegment(w, pts[i]!, pts[(i + 1) % pts.length]!) <= tol) return true;
  }
  return !s.filled && pointInPoly(w, pts);
}

/** Index of the topmost shape of a body that `w` (without parallax) lies on, or null. */
export function shapeAt(body: Obj, w: Pt, tol: number): number | null {
  const shapes = bodyGeo(body).shapes;
  for (let n = shapes.length - 1; n >= 0; n--) if (shapeHit(shapes[n]!, w, tol)) return shapes[n]!.si;
  return null;
}

/** Locked and hidden bodies are left out of picking, box-selecting and Select all. */
export function isPickable(body: Obj, hidden: ReadonlySet<number> = NONE): boolean {
  return !body[BODY.editorLock] && (hidden.size === 0 || !hidden.has(num(body, BODY.id, -1)));
}

function bodyHit(body: Obj, w: Pt, tol: number): boolean {
  const geo = bodyGeo(body);
  const b = geo.bounds;
  if (!b || w.x < b.minX - tol || w.x > b.maxX + tol || w.y < b.minY - tol || w.y > b.maxY + tol) return false;
  return geo.shapes.some((s) => shapeHit(s, w, tol));
}

/** A joint is hidden with a body it is attached to. */
export function jointHidden(doc: Obj, j: Obj, hidden: ReadonlySet<number>): boolean {
  return hidden.size > 0 && bodyEnds(j).some((id) => hidden.has(id) && bodyById(doc, id) !== null);
}

/** Whether a press at `w` lands on a marker: its point, or for turrets and capture points their body in the game. */
function markerHit(kind: Kind, o: Obj, w: Pt, tol: number): boolean {
  const dx = w.x - num(o, MARKER.x, 0);
  const dy = w.y - num(o, MARKER.y, 0);
  const d = Math.hypot(dx, dy);
  if (kind === "turret") return d <= Math.max(tol, TURRET_RADIUS);
  if (kind === "spawn") return d <= Math.max(tol, PLAYER_HALF);
  if (kind === "cap") {
    const half = num(o, CAP.width, 3) / 2 + 0.5;
    return d <= tol || (Math.abs(dx) <= half && dy <= 0 && dy >= -0.5);
  }
  return d <= tol;
}

const HIT_ORDER: readonly Kind[] = ["spawn", "turret", "grapple", "cap", "joint", "body"];

/**
 * The entity under a world point; `tol` is the pick radius in world units.
 * Markers win over bodies; among bodies the one drawn last wins, among others the last in the list.
 */
export function hitTest(doc: Obj, w: Pt, tol: number, hidden: ReadonlySet<number> = NONE): Ref | null {
  for (const kind of HIT_ORDER) {
    const items = getList(doc, kind);
    if (kind === "body") {
      const order = drawOrder(items);
      const shifted = anyParallax(items);
      for (let n = order.length - 1; n >= 0; n--) {
        const i = order[n]!;
        const b = items[i]!;
        const off = shifted ? parallaxOffset(doc, b) : ORIGIN;
        if (bodyHit(b, off === ORIGIN ? w : { x: w.x - off.x, y: w.y - off.y }, tol) && isPickable(b, hidden)) return { kind, i };
      }
      continue;
    }
    for (let i = items.length - 1; i >= 0; i--) {
      const o = items[i]!;
      if (kind === "joint") {
        if (jointHidden(doc, o, hidden)) continue;
        const [a, b] = jointAnchors(doc, o);
        if (Math.hypot(w.x - a.x, w.y - a.y) <= tol || Math.hypot(w.x - b.x, w.y - b.y) <= tol) return { kind, i };
        if (isSlider(o) && distToSegment(w, a, jointPoint(doc, o, "axis")) <= tol) return { kind, i };
      } else if (markerHit(kind, o, w, tol)) {
        return { kind, i };
      }
    }
  }
  // Over empty canvas, a joint is also picked by the line between its ends; bodies under it come first.
  const joints = getList(doc, "joint");
  for (let i = joints.length - 1; i >= 0; i--) {
    if (jointHidden(doc, joints[i]!, hidden)) continue;
    const [a, b] = jointAnchors(doc, joints[i]!);
    if (distToSegment(w, a, b) <= tol) return { kind: "joint", i };
  }
  return null;
}

// Joints. A body id of -1 is the ground, and a missing id is body 0 (crates/sim map.rs). The original makes no joint
// whose second body is the ground, and a slider's track always runs on the ground, so the ground is always body A.

export type JointEnd = "a" | "b" | "axis";

export function isSlider(j: Obj): boolean {
  return num(j, JOINT.kind, JOINT_SPRING) === JOINT_SLIDER;
}

export function jointBody(j: Obj, end: "a" | "b"): number {
  return num(j, end === "a" ? JOINT.bodyA : JOINT.bodyB, 0);
}

/** The body id an end is attached to, or -1 for the ground: a slider's first end is the ground whatever key 7 says. */
function endBody(j: Obj, end: JointEnd): number {
  if (end === "b") return jointBody(j, "b");
  return isSlider(j) || end === "axis" ? -1 : jointBody(j, "a");
}

/** The bodies a joint holds (ids), without the ground. */
export function bodyEnds(j: Obj): number[] {
  return [endBody(j, "a"), endBody(j, "b")].filter((id) => id >= 0);
}

const END_KEYS: Record<JointEnd, readonly [string, string]> = {
  a: [JOINT.anchorAX, JOINT.anchorAY],
  b: [JOINT.anchorBX, JOINT.anchorBY],
  axis: [JOINT.axisX, JOINT.axisY],
};

/** A joint end as stored: local to its body, or a world point on the ground. */
export function endRaw(j: Obj, end: JointEnd): Pt {
  const [kx, ky] = END_KEYS[end];
  return { x: num(j, kx, 0), y: num(j, ky, 0) };
}

/** Where a joint end is drawn: anchors are local to their body; ground anchors and a slider's track are world points. */
export function jointPoint(doc: Obj, j: Obj, end: JointEnd): Pt {
  const p = endRaw(j, end);
  const id = endBody(j, end);
  const body = id < 0 ? null : bodyById(doc, id);
  if (!body) return p;
  const w = toWorld(bodyXf(body), p);
  const off = parallaxOffset(doc, body);
  return { x: w.x + off.x, y: w.y + off.y };
}

/** The two anchor points of a joint in world space. */
export function jointAnchors(doc: Obj, j: Obj): [Pt, Pt] {
  return [jointPoint(doc, j, "a"), jointPoint(doc, j, "b")];
}

/** Write a world point to a joint end of `j`, in the frame of the body it is on. */
export function writeEnd(doc: Obj, j: Obj, end: JointEnd, world: Pt): void {
  const id = endBody(j, end);
  const body = id < 0 ? null : bodyById(doc, id);
  let p = world;
  if (body) {
    const off = parallaxOffset(doc, body);
    p = toLocal(bodyXf(body), { x: world.x - off.x, y: world.y - off.y });
  }
  const [kx, ky] = END_KEYS[end];
  j[kx] = round(p.x);
  j[ky] = round(p.y);
}

/** A joint whose second end is the ground, with its ends swapped so the ground is body A. */
function groundFirst(j: Obj): Obj {
  const a = jointBody(j, "a");
  const b = jointBody(j, "b");
  if (b >= 0 || a < 0) return j;
  const pa = endRaw(j, "a");
  const pb = endRaw(j, "b");
  return {
    ...j,
    [JOINT.bodyA]: b,
    [JOINT.bodyB]: a,
    [JOINT.anchorAX]: pb.x,
    [JOINT.anchorAY]: pb.y,
    [JOINT.anchorBX]: pa.x,
    [JOINT.anchorBY]: pa.y,
  };
}

/**
 * Why a joint between two bodies (ids; -1 is the ground) is refused, or null when it is allowed.
 * Ground-to-ground and body-to-itself joints make no sense, so the editor rejects them up front.
 */
export function jointRefusal(bodyA: number, bodyB: number): string | null {
  if (bodyA < 0 && bodyB < 0) return "A joint needs at least one body. The ground cannot join to itself.";
  if (bodyA === bodyB) return "A joint cannot join a body to itself.";
  return null;
}

/** Append a joint between two anchored points. `body` is a body id, or -1 for the ground; `p` is in its frame.
 *  Throws when `jointRefusal` refuses the pair. */
export function addJoint(doc: Obj, a: { body: number; p: Pt }, b: { body: number; p: Pt }, kind: number): { doc: Obj; index: number } {
  const refused = jointRefusal(a.body, b.body);
  if (refused) throw new Error(refused);
  const items = getList(doc, "joint");
  const joint = groundFirst({
    [JOINT.anchorAX]: round(a.p.x),
    [JOINT.anchorAY]: round(a.p.y),
    [JOINT.anchorBX]: round(b.p.x),
    [JOINT.anchorBY]: round(b.p.y),
    [JOINT.kind]: kind,
    [JOINT.bodyA]: a.body,
    [JOINT.bodyB]: b.body,
  });
  return { doc: withList(doc, "joint", [...items, joint]), index: items.length };
}

/**
 * Change a joint's kind. A new slider gets what the original's "Create Line Joint" makes: the ground as body A, a
 * track of 8 units to either side of body B's origin (which rides it, so it does not jump at the start), and a
 * dynamic body B. A former slider pivots where its body is and drops its track.
 */
export function setJointKind(doc: Obj, ji: number, kind: number): Obj {
  const joints = getList(doc, "joint");
  const j = joints[ji];
  if (!j || num(j, JOINT.kind, JOINT_SPRING) === kind) return doc;
  let out: Obj = { ...j };
  if (kind === JOINT_SPRING) delete out[JOINT.kind];
  else out[JOINT.kind] = kind;
  if (kind === JOINT_SLIDER) {
    const moving = jointBody(j, "b") >= 0 ? jointBody(j, "b") : jointBody(j, "a");
    const bi = bodyIndexById(doc, moving);
    if (bi < 0) return withList(doc, "joint", replaceAt(joints, ji, out));
    const body = getList(doc, "body")[bi]!;
    const x = num(body, BODY.x, 0);
    const y = num(body, BODY.y, 0);
    out = {
      ...out,
      [JOINT.bodyA]: -1,
      [JOINT.bodyB]: moving,
      [JOINT.anchorAX]: round(x - TRACK_HALF),
      [JOINT.anchorAY]: round(y),
      [JOINT.anchorBX]: 0,
      [JOINT.anchorBY]: 0,
      [JOINT.axisX]: round(x + TRACK_HALF),
      [JOINT.axisY]: round(y),
      [JOINT.latched]: true,
    };
    const next = patchEntity(doc, { kind: "body", i: bi }, { [BODY.motion]: MOTION_DYNAMIC });
    return withList(next, "joint", replaceAt(joints, ji, out));
  }
  if (isSlider(j)) {
    if (kind === JOINT_PIVOT) writeEnd(doc, out, "a", jointPoint(doc, j, "b"));
    delete out[JOINT.axisX];
    delete out[JOINT.axisY];
  }
  return withList(doc, "joint", replaceAt(joints, ji, out));
}

/** Move one end of a joint (or a slider's track end, "axis") to a world point. */
export function setJointAnchor(doc: Obj, ji: number, end: JointEnd, world: Pt): Obj {
  const joints = getList(doc, "joint");
  const j = joints[ji];
  if (!j) return doc;
  const out: Obj = { ...j };
  writeEnd(doc, out, end, world);
  return withList(doc, "joint", replaceAt(joints, ji, out));
}

/** Put one end of a joint on another body (id, or -1 for the ground) without moving it. Throws `jointRefusal`'s text. */
export function setJointBody(doc: Obj, ji: number, end: "a" | "b", bodyId: number): Obj {
  const joints = getList(doc, "joint");
  const j = joints[ji];
  if (!j) return doc;
  if (isSlider(j) && end === "a" && bodyId >= 0) throw new Error("A slider's first end is always the ground.");
  const other = endBody(j, end === "a" ? "b" : "a");
  const refused = jointRefusal(end === "a" ? bodyId : other, end === "a" ? other : bodyId);
  if (refused) throw new Error(refused);
  const world = jointPoint(doc, j, end);
  const out: Obj = { ...j, [end === "a" ? JOINT.bodyA : JOINT.bodyB]: bodyId };
  writeEnd(doc, out, end, world);
  return withList(doc, "joint", replaceAt(joints, ji, groundFirst(out)));
}

// Moving

/** Shift each entity of `refs` by the matching delta, in one pass per list. */
export function moveEach(doc: Obj, refs: readonly Ref[], deltas: readonly Pt[]): Obj {
  const byKind = new Map<Kind, Map<number, Pt>>();
  refs.forEach((r, k) => {
    let m = byKind.get(r.kind);
    if (!m) byKind.set(r.kind, (m = new Map()));
    m.set(r.i, deltas[k]!);
  });
  /** Body id to how far it moved. */
  const moved = new Map<number, Pt>();
  for (const [i, d] of byKind.get("body") ?? []) if (d.x !== 0 || d.y !== 0) moved.set(bodyIdAt(doc, i), d);
  let next = doc;
  for (const [kind, m] of byKind) {
    if (kind === "joint") continue;
    const items = getList(doc, kind);
    let changed = false;
    const out = items.map((o, i) => {
      const d = m.get(i);
      if (!d || (d.x === 0 && d.y === 0)) return o;
      changed = true;
      return shiftEntity(kind, o, d);
    });
    if (!changed) continue;
    if (kind === "body") keepCaches(items, out);
    next = withList(next, kind, out);
  }
  const selJoints = byKind.get("joint");
  if (moved.size === 0 && !selJoints) return next;
  let changed = false;
  const joints = getList(doc, "joint").map((j, i) => {
    const out = shiftJoint(doc, j, moved, selJoints?.get(i));
    if (out !== j) changed = true;
    return out;
  });
  return changed ? withList(next, "joint", joints) : next;
}

/** Shift the entities by (dx, dy). Joint anchors on a body follow it by themselves. */
export function moveRefs(doc: Obj, refs: readonly Ref[], dx: number, dy: number): Obj {
  if (refs.length === 0 || (dx === 0 && dy === 0)) return doc;
  const d = { x: dx, y: dy };
  return moveEach(doc, refs, refs.map(() => d));
}

function shiftEntity(kind: Kind, o: Obj, d: Pt): Obj {
  const [kx, ky] = kind === "body" ? [BODY.x, BODY.y] : [MARKER.x, MARKER.y];
  return { ...o, [kx]: roundMove(num(o, kx, 0) + d.x), [ky]: roundMove(num(o, ky, 0) + d.y) };
}

/**
 * The ground ends of a joint after its bodies moved. A selected joint (`sel`) moves every end not carried by a moved
 * body. An unselected pivot or slider keeps its ground end (and track) on the body it holds, so the body does not
 * jump at the start; a spring's ground end stays where it was, which stretches the spring.
 */
function shiftJoint(doc: Obj, j: Obj, moved: ReadonlyMap<number, Pt>, sel: Pt | undefined): Obj {
  const follows = num(j, JOINT.kind, JOINT_SPRING) !== JOINT_SPRING;
  let out = j;
  const ends: readonly JointEnd[] = isSlider(j) ? ["a", "b", "axis"] : ["a", "b"];
  for (const end of ends) {
    const id = endBody(j, end);
    if (id >= 0 && moved.has(id)) continue;
    const other = endBody(j, end === "b" ? "a" : "b");
    const d = sel ?? (id < 0 && follows ? moved.get(other) : undefined);
    if (!d || (d.x === 0 && d.y === 0)) continue;
    const w = jointPoint(doc, j, end);
    if (out === j) out = { ...j };
    writeEnd(doc, out, end, { x: w.x + d.x, y: w.y + d.y });
  }
  return out;
}

/** Delete entities. Joints on a deleted body go with it; grapples attached to it are detached. */
export function removeRefs(doc: Obj, refs: readonly Ref[]): Obj {
  const kill = refsByKind(refs);
  const bodyIds = new Set<number>();
  for (const i of kill.get("body") ?? []) {
    const id = bodyIdAt(doc, i);
    if (id >= 0) bodyIds.add(id);
  }
  let next = doc;
  if (bodyIds.size > 0) {
    const set = kill.get("joint") ?? new Set<number>();
    getList(doc, "joint").forEach((j, i) => {
      if (bodyIds.has(jointBody(j, "a")) || bodyIds.has(jointBody(j, "b"))) set.add(i);
    });
    kill.set("joint", set);
    // Later bodies can reuse a removed id (nextBodyId takes max + 1), so the grapple must not keep it.
    const grapples = getList(doc, "grapple");
    if (grapples.some((g) => bodyIds.has(num(g, GRAPPLE.body, -1)))) {
      next = withList(next, "grapple", grapples.map((g) => (bodyIds.has(num(g, GRAPPLE.body, -1)) ? withField(g, GRAPPLE.body, -1, GRAPPLE_DEFAULTS) : g)));
    }
  }
  for (const [kind, set] of kill) {
    if (set.size === 0) continue;
    next = withList(
      next,
      kind,
      getList(next, kind).filter((_, i) => !set.has(i)),
    );
  }
  return next;
}

// Turning and mirroring

/** A change of place and facing for a selection (rotate, flip). Points are map points as drawn (parallax included). */
export interface Transform {
  /** Where a map point goes. */
  point(p: Pt): Pt;
  /** Where a point in a moved body's frame goes: its shapes change the same way (see `entity`). */
  local(p: Pt): Pt;
  /** The body or marker with everything but its position changed. */
  entity(kind: Kind, o: Obj): Obj;
  /** Mirrored: a pivot motor then turns the other way. */
  mirrored: boolean;
}

/** Apply a transform to the selected entities, taking joint ends along as a move does. */
export function transformRefs(doc: Obj, refs: readonly Ref[], t: Transform): Obj {
  const byKind = refsByKind(refs);
  const moved = new Set<number>();
  for (const i of byKind.get("body") ?? []) moved.add(bodyIdAt(doc, i));
  let next = doc;
  for (const [kind, set] of byKind) {
    if (kind === "joint") continue;
    const items = getList(doc, kind).map((o, i) => {
      if (!set.has(i)) return o;
      const out = { ...t.entity(kind, o) };
      const [kx, ky] = kind === "body" ? [BODY.x, BODY.y] : [MARKER.x, MARKER.y];
      const off = kind === "body" ? parallaxOffset(doc, o) : ORIGIN;
      const p = t.point({ x: num(o, kx, 0) + off.x, y: num(o, ky, 0) + off.y });
      out[kx] = round(p.x - off.x);
      out[ky] = round(p.y - off.y);
      return out;
    });
    next = withList(next, kind, items);
  }
  const selJoints = byKind.get("joint");
  if (moved.size === 0 && !selJoints) return next;
  const joints = getList(doc, "joint").map((j, i) => {
    const sel = selJoints?.has(i) ?? false;
    const follows = num(j, JOINT.kind, JOINT_SPRING) !== JOINT_SPRING;
    const ends: readonly JointEnd[] = isSlider(j) ? ["a", "b", "axis"] : ["a", "b"];
    const held = bodyEnds(j);
    let out = j;
    for (const end of ends) {
      const id = endBody(j, end);
      const [kx, ky] = END_KEYS[end];
      if (id >= 0 && moved.has(id)) {
        const p = t.local(endRaw(j, end));
        if (p.x === num(j, kx, 0) && p.y === num(j, ky, 0)) continue;
        if (out === j) out = { ...j };
        out[kx] = round(p.x);
        out[ky] = round(p.y);
      } else if (sel || (id < 0 && follows && held.some((other) => moved.has(other)))) {
        const w = t.point(jointPoint(doc, j, end));
        if (out === j) out = { ...j };
        writeEnd(next, out, end, w);
      }
    }
    const speed = num(j, JOINT.motorSpeed, 0);
    if (t.mirrored && speed !== 0 && num(j, JOINT.kind, JOINT_SPRING) === JOINT_PIVOT && (sel || (held.length > 0 && held.every((id) => moved.has(id))))) {
      if (out === j) out = { ...j };
      out[JOINT.motorSpeed] = -speed;
    }
    return out;
  });
  return withList(next, "joint", joints);
}

/** A shape carried by a change of its body frame: `f` maps body-frame points and must be affine; mirroring reverses the
 *  point order so the polygon keeps its winding. */
export function mapShape(shape: Obj, f: (p: Pt) => Pt, mirrored: boolean): Obj {
  const at = f({ x: num(shape, SHAPE.x, 0), y: num(shape, SHAPE.y, 0) });
  let next = withField(withField(shape, SHAPE.x, round(at.x), SHAPE_DEFAULTS), SHAPE.y, round(at.y), SHAPE_DEFAULTS);
  const pts = shapeLocal(shape);
  if (pts.length === 0) return next;
  const moved = pts.map((p) => {
    const q = f(p);
    return { x: q.x - at.x, y: q.y - at.y };
  });
  if (mirrored) moved.reverse();
  next = withPoints(next, moved);
  return next;
}

// Field edits

function patched(o: Obj, patch: Obj, defaults: Obj): Obj {
  let out = o;
  for (const [k, v] of Object.entries(patch)) out = withField(out, k, v, defaults);
  return out;
}

/** Write fields of many entities, copying each list once. Values equal to their default are removed from the JSON. */
export function patchEntities(doc: Obj, refs: readonly Ref[], patch: Obj): Obj {
  let next = doc;
  for (const [kind, set] of refsByKind(refs)) {
    const items = getList(doc, kind);
    next = withList(
      next,
      kind,
      items.map((o, i) => (set.has(i) ? patched(o, patch, DEFAULTS_OF[kind]) : o)),
    );
  }
  return next;
}

/** Write fields of one entity. */
export function patchEntity(doc: Obj, ref: Ref, patch: Obj): Obj {
  return patchEntities(doc, [ref], patch);
}

/** Replace the shapes of one body. */
export function setBodyShapes(doc: Obj, bodyIdx: number, shapes: Obj[]): Obj {
  const bodies = getList(doc, "body");
  const b = bodies[bodyIdx];
  if (!b) return doc;
  const next = replaceAt(bodies, bodyIdx, { ...b, [BODY.shapes]: shapes });
  keepCaches(bodies, next);
  return withList(doc, "body", next);
}

/** Append shapes to one body, in its frame. `first` is the index of the first one added (-1 if no such body). */
export function addShapes(doc: Obj, bodyIdx: number, shapes: Obj[]): { doc: Obj; first: number } {
  const body = getList(doc, "body")[bodyIdx];
  if (!body) return { doc, first: -1 };
  const old = list(body, BODY.shapes);
  return { doc: setBodyShapes(doc, bodyIdx, [...old, ...shapes]), first: old.length };
}

/** Delete shapes of one body; a body left without any goes too (it would be invisible and could not be picked). */
export function removeShapes(doc: Obj, bodyIdx: number, shapeIdxs: readonly number[]): Obj {
  const body = getList(doc, "body")[bodyIdx];
  if (!body) return doc;
  const drop = new Set(shapeIdxs);
  const rest = list(body, BODY.shapes).filter((_, i) => !drop.has(i));
  return rest.length ? setBodyShapes(doc, bodyIdx, rest) : removeRefs(doc, [{ kind: "body", i: bodyIdx }]);
}

/** Shift shapes of one body by world-space offsets (one per index). Shape offsets are in the body's frame, so each is rotated into it. */
export function moveShapesEach(doc: Obj, bodyIdx: number, shapeIdxs: readonly number[], deltas: readonly Pt[]): Obj {
  const body = getList(doc, "body")[bodyIdx];
  if (!body || deltas.every((d) => d.x === 0 && d.y === 0)) return doc;
  const xf = bodyXf(body);
  const by = new Map(shapeIdxs.map((i, k) => [i, deltas[k]!]));
  const shapes = list(body, BODY.shapes).map((s, i) => {
    const d = by.get(i);
    if (!d || (d.x === 0 && d.y === 0)) return s;
    const shape = asObj(s);
    const moved = withField(shape, SHAPE.x, round(num(shape, SHAPE.x, 0) + xf.c * d.x + xf.s * d.y), SHAPE_DEFAULTS);
    return withField(moved, SHAPE.y, round(num(moved, SHAPE.y, 0) - xf.s * d.x + xf.c * d.y), SHAPE_DEFAULTS);
  });
  return setBodyShapes(doc, bodyIdx, shapes);
}

/** Shift shapes of one body by one world-space offset. */
export function moveShapes(doc: Obj, bodyIdx: number, shapeIdxs: readonly number[], dx: number, dy: number): Obj {
  if (dx === 0 && dy === 0) return doc;
  const d = { x: dx, y: dy };
  return moveShapesEach(doc, bodyIdx, shapeIdxs, shapeIdxs.map(() => d));
}

/** `shape` with the outline `pts` (relative to its offset). */
function withPoints(shape: Obj, pts: readonly Pt[]): Obj {
  return { ...shape, [SHAPE.points]: pts.flatMap((p) => [round(p.x), round(p.y)]) };
}

/** Mark the pieces of a split outline, so renderers leave their shared edges unstroked. */
function markPieces(pieces: Obj[]): Obj[] {
  if (pieces.length > 1) for (const p of pieces) p[SHAPE.part] = true;
  return pieces;
}

/** Corners are stored rounded to 1e-6, so two copies of one corner can differ by that much. */
const CORNER_TOL = 1e-5;

/**
 * Move the polygon corner at world point `from` to `to` in every shape of one body that has a corner there.
 * A split outline is several shapes sharing corners; moving only the dragged one would open a gap between them.
 * Returns `doc` unchanged when no shape has the corner.
 */
export function moveSharedVertex(doc: Obj, bodyIdx: number, from: Pt, to: Pt): Obj {
  const body = getList(doc, "body")[bodyIdx];
  if (!body) return doc;
  const xf = bodyXf(body);
  const a = toLocal(xf, from);
  const b = toLocal(xf, to);
  let hit = false;
  const shapes = list(body, BODY.shapes).map((s) => {
    const shape = asObj(s);
    const flat = flatPoints(shape);
    const ox = num(shape, SHAPE.x, 0);
    const oy = num(shape, SHAPE.y, 0);
    const next = flat.slice();
    let touched = false;
    for (let k = 0; k + 1 < flat.length; k += 2) {
      if (Math.abs(ox + flat[k]! - a.x) > CORNER_TOL || Math.abs(oy + flat[k + 1]! - a.y) > CORNER_TOL) continue;
      next[k] = round(b.x - ox);
      next[k + 1] = round(b.y - oy);
      touched = true;
    }
    if (!touched) return s;
    hit = true;
    return { ...shape, [SHAPE.points]: next };
  });
  return hit ? setBodyShapes(doc, bodyIdx, shapes) : doc;
}

/** The pieces of the split outline that shape `si` belongs to, itself included: same style, joined by shared edges. */
export function joinedPieces(shapes: readonly Obj[], si: number): number[] {
  const first = shapes[si]!;
  if (!first[SHAPE.part]) return [si];
  const style = partStyle(first);
  const keysOf = (i: number): string[] => shapeLocal(shapes[i]!).map(cornerKey);
  const edgesOf = (i: number): string[] => {
    const k = keysOf(i);
    return k.map((from, n) => (from < k[(n + 1) % k.length]! ? `${from} ${k[(n + 1) % k.length]}` : `${k[(n + 1) % k.length]} ${from}`));
  };
  const rest = new Set(shapes.map((_, i) => i).filter((i) => i !== si && shapes[i]![SHAPE.part] && !isCircle(shapes[i]!) && partStyle(shapes[i]!) === style));
  const out = [si];
  const edges = new Set(edgesOf(si));
  for (let grown = true; grown; ) {
    grown = false;
    for (const i of rest) {
      const mine = edgesOf(i);
      if (!mine.some((e) => edges.has(e))) continue;
      rest.delete(i);
      out.push(i);
      for (const e of mine) edges.add(e);
      grown = true;
    }
  }
  return out.sort((a, b) => a - b);
}

/** Put `pieces` where the first of the shapes `idxs` was and drop the others. Returns the shapes and the pieces' indices. */
function replacePieces(shapes: readonly Obj[], idxs: readonly number[], pieces: Obj[]): { shapes: Obj[]; made: number[] } {
  const drop = new Set(idxs);
  const at = idxs[0]!;
  const out = shapes.filter((_, i) => !drop.has(i));
  out.splice(at, 0, ...pieces);
  return { shapes: out, made: pieces.map((_, i) => at + i) };
}

/** The polygon physics needs from a corner loop: convex pieces, or the loop itself for scenery. */
function piecesOf(body: Obj, style: Obj, loop: readonly Pt[]): Obj[] {
  const ox = num(style, SHAPE.x, 0);
  const oy = num(style, SHAPE.y, 0);
  const parts = body[BODY.scenery] || style[SHAPE.noPhysics] ? [[...loop]] : convexParts(loop);
  const plain: Obj = { ...style };
  delete plain[SHAPE.part];
  return markPieces(parts.map((part) => withPoints(plain, part.map((p) => ({ x: p.x - ox, y: p.y - oy })))));
}

/**
 * After a corner drag moved corners of the shapes `changed` of one body: make them what physics needs. The pieces of a
 * split outline are merged back and split again, so they stay as few as possible; scenery may stay concave.
 * Throws when an outline cannot be split (it crosses itself or has no area).
 */
export function settleCorners(doc: Obj, bodyIdx: number, changed: readonly number[]): Obj {
  const body = getList(doc, "body")[bodyIdx];
  if (!body || body[BODY.scenery]) return doc;
  let shapes = list(body, BODY.shapes).map(asObj);
  const todo = new Set(changed.filter((i) => !shapes[i]![SHAPE.noPhysics]).map((i) => shapes[i]!));
  for (const shape of todo) {
    const si = shapes.indexOf(shape);
    if (si < 0) continue;
    const idxs = joinedPieces(shapes, si);
    for (const i of idxs) todo.delete(shapes[i]!);
    const loop = idxs.length > 1 ? unionLoop(idxs.map((i) => shapeLocal(shapes[i]!))) : null;
    const pieces = loop ? piecesOf(body, shape, loop) : idxs.flatMap((i) => piecesOf(body, shapes[i]!, shapeLocal(shapes[i]!)));
    shapes = replacePieces(shapes, idxs, pieces).shapes;
  }
  return setBodyShapes(doc, bodyIdx, shapes);
}

/**
 * Move corner `k` of a polygon shape to `to` (relative to the shape offset), as a canvas drag does: every piece of a
 * split outline with a corner there moves with it, then the pieces are settled. Throws as `settleCorners` does.
 */
export function setCorner(doc: Obj, bodyIdx: number, shapeIdx: number, k: number, to: Pt): Obj {
  const body = getList(doc, "body")[bodyIdx]!;
  const before = list(body, BODY.shapes);
  const shape = asObj(before[shapeIdx]);
  const target = toWorld(bodyXf(body), { x: num(shape, SHAPE.x, 0) + to.x, y: num(shape, SHAPE.y, 0) + to.y });
  const moved = moveSharedVertex(doc, bodyIdx, shapeWorld(body, shape)[k]!, target);
  const changed = list(getList(moved, "body")[bodyIdx]!, BODY.shapes).flatMap((s, i) => (s === before[i] ? [] : [i]));
  return settleCorners(moved, bodyIdx, changed);
}

/** Add a corner at `p` (body frame) on edge `k` of a polygon shape, in every shape that has that edge. */
export function insertCorner(doc: Obj, bodyIdx: number, shapeIdx: number, k: number, p: Pt): Obj {
  const body = getList(doc, "body")[bodyIdx];
  if (!body) return doc;
  const shapes = list(body, BODY.shapes).map(asObj);
  const pts = shapeLocal(shapes[shapeIdx]!);
  const from = cornerKey(pts[k]!);
  const to = cornerKey(pts[(k + 1) % pts.length]!);
  return setBodyShapes(
    doc,
    bodyIdx,
    shapes.map((shape) => {
      if (isCircle(shape)) return shape;
      const corners = shapeLocal(shape).map(cornerKey);
      const n = corners.findIndex((c, i) => {
        const next = corners[(i + 1) % corners.length];
        return (c === from && next === to) || (c === to && next === from);
      });
      if (n < 0) return shape;
      const ox = num(shape, SHAPE.x, 0);
      const oy = num(shape, SHAPE.y, 0);
      const own = shapeOutline(shape);
      own.splice(n + 1, 0, { x: p.x - ox, y: p.y - oy });
      return withPoints(shape, own);
    }),
  );
}

/**
 * Remove corner `k` of a polygon shape; a split outline loses it as a whole and is split again.
 * Throws when fewer than 3 corners would be left or the rest cannot be split. `shapes` are the resulting pieces.
 */
export function removeCorner(doc: Obj, bodyIdx: number, shapeIdx: number, k: number): { doc: Obj; shapes: number[] } {
  const body = getList(doc, "body")[bodyIdx];
  if (!body) return { doc, shapes: [] };
  const shapes = list(body, BODY.shapes).map(asObj);
  const pts = shapeLocal(shapes[shapeIdx]!);
  const corner = cornerKey(pts[k]!);
  let idxs = joinedPieces(shapes, shapeIdx);
  let loop = idxs.length > 1 ? unionLoop(idxs.map((i) => shapeLocal(shapes[i]!))) : null;
  if (!loop) {
    idxs = [shapeIdx];
    loop = pts;
  }
  const rest = loop.filter((p) => cornerKey(p) !== corner);
  if (rest.length < 3) throw new Error("A shape needs at least 3 corners.");
  const done = replacePieces(shapes, idxs, piecesOf(body, shapes[shapeIdx]!, rest));
  return { doc: setBodyShapes(doc, bodyIdx, done.shapes), shapes: done.made };
}

/** Append a body with the given shapes (already relative to `centre`) and rotation `angle`. Returns the new doc and its index. */
export function addBody(doc: Obj, shapes: Obj[], centre: Pt, angle = 0): { doc: Obj; index: number } {
  const items = getList(doc, "body");
  const body: Obj = { [BODY.id]: nextBodyId(doc), [BODY.x]: round(centre.x), [BODY.y]: round(centre.y), [BODY.shapes]: shapes };
  if (angle !== 0) body[BODY.angle] = round(angle);
  return { doc: withList(doc, "body", [...items, body]), index: items.length };
}

/** Polygon shapes for world-space convex parts of one outline, positioned relative to `centre`. */
export function polyShapes(parts: Pt[][], centre: Pt, colour: number): Obj[] {
  return markPieces(
    parts.map((part) => ({
      [SHAPE.points]: part.flatMap((p) => [round(p.x - centre.x), round(p.y - centre.y)]),
      [SHAPE.color]: colour,
    })),
  );
}

/** Circle shape; `at` is its centre in the body's frame (omitted when at the origin). */
export function circleShape(r: number, colour: number, at: Pt = { x: 0, y: 0 }): Obj {
  const shape: Obj = { [SHAPE.kind]: 1, [SHAPE.radius]: round(r), [SHAPE.color]: colour };
  if (at.x !== 0) shape[SHAPE.x] = round(at.x);
  if (at.y !== 0) shape[SHAPE.y] = round(at.y);
  return shape;
}

/** Polygon shapes for convex parts of one outline given in a body's own frame; each part is offset to its own centre. */
export function localPolyShapes(parts: Pt[][], colour: number): Obj[] {
  return markPieces(
    parts.map((part) => {
      const box = bbox(part);
      const c = { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
      const shape: Obj = { [SHAPE.points]: part.flatMap((p) => [round(p.x - c.x), round(p.y - c.y)]), [SHAPE.color]: colour };
      if (c.x !== 0) shape[SHAPE.x] = round(c.x);
      if (c.y !== 0) shape[SHAPE.y] = round(c.y);
      return shape;
    }),
  );
}

/** Append an anchored entity (spawn, turret, grapple, capture point) at (x, y). */
export function addMarker(doc: Obj, kind: Exclude<Kind, "body" | "joint">, x: number, y: number): { doc: Obj; index: number } {
  const items = getList(doc, kind);
  return { doc: withList(doc, kind, [...items, { [MARKER.x]: round(x), [MARKER.y]: round(y) }]), index: items.length };
}

export function kindLabel(kind: Kind): string {
  return { body: "Body", joint: "Joint", spawn: "Spawn", turret: "Turret", grapple: "Grapple", cap: "Capture" }[kind];
}

// Shape fields

/** Set keys of several shapes of one body, copying the shapes once: undefined removes a key, defaults are dropped. */
export function patchShapes(doc: Obj, bodyIdx: number, shapeIdxs: readonly number[], patch: Obj): Obj {
  const body = getList(doc, "body")[bodyIdx];
  if (!body) return doc;
  const sel = new Set(shapeIdxs);
  const shapes = list(body, BODY.shapes).map((s, i) => {
    if (!sel.has(i)) return s;
    const next: Obj = { ...asObj(s) };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || (k in SHAPE_DEFAULTS && SHAPE_DEFAULTS[k] === v)) delete next[k];
      else next[k] = v;
    }
    return next;
  });
  return setBodyShapes(doc, bodyIdx, shapes);
}

/** Set one shape's keys: undefined removes a key, values equal to the default are dropped. */
export function patchShape(doc: Obj, bodyIdx: number, shapeIdx: number, patch: Obj): Obj {
  return patchShapes(doc, bodyIdx, [shapeIdx], patch);
}

/** Set keys of every shape of several bodies (as patchShapes), copying the body list once. */
export function patchBodyShapes(doc: Obj, bodyIdxs: readonly number[], patch: Obj): Obj {
  const sel = new Set(bodyIdxs);
  const bodies = getList(doc, "body");
  const next = bodies.map((b, i) => (sel.has(i) ? { ...b, [BODY.shapes]: list(b, BODY.shapes).map((s) => patched(asObj(s), patch, SHAPE_DEFAULTS)) } : b));
  keepCaches(bodies, next);
  return withList(doc, "body", next);
}

/** Set the fill colour (0xRRGGBB) of every shape of several bodies. */
export function setBodiesColour(doc: Obj, bodyIdxs: readonly number[], colour: number): Obj {
  return patchBodyShapes(doc, bodyIdxs, { [SHAPE.color]: colour });
}

/** Set one shape's fill colour (0xRRGGBB). */
export function setShapeColor(doc: Obj, bodyIdx: number, shapeIdx: number, colour: number): Obj {
  return patchShape(doc, bodyIdx, shapeIdx, { [SHAPE.color]: colour });
}

/** A shape's outline: width in reference pixels (0 = none) and colour (0xRRGGBB). */
export interface Stroke {
  width: number;
  colour: number;
}

/** `shape` with the outline of `stroke`; zero values stay absent, as the default. */
export function withStroke(shape: Obj, stroke: Stroke): Obj {
  const next: Obj = { ...shape };
  if (stroke.width) next[SHAPE.outlineWidth] = stroke.width;
  if (stroke.colour) next[SHAPE.outlineColor] = stroke.colour;
  return next;
}

/** Set one shape's outline width in reference pixels (0 removes the outline). */
export function setShapeStrokeWidth(doc: Obj, bodyIdx: number, shapeIdx: number, width: number): Obj {
  return patchShape(doc, bodyIdx, shapeIdx, { [SHAPE.outlineWidth]: width });
}

/** Set one shape's outline colour (0xRRGGBB). */
export function setShapeStrokeColour(doc: Obj, bodyIdx: number, shapeIdx: number, colour: number): Obj {
  return patchShape(doc, bodyIdx, shapeIdx, { [SHAPE.outlineColor]: colour });
}

/**
 * Merge bodies into the first of `bodyIdxs` (the one selected first): its settings are kept. Their shapes move onto it,
 * re-expressed in its frame; joints and grapples that pointed at a merged body point at the survivor.
 * A joint whose ends would both be the survivor is dropped.
 */
export function mergeBodies(doc: Obj, bodyIdxs: number[]): { doc: Obj; index: number } {
  const bodies = getList(doc, "body");
  const [surv, ...others] = [...new Set(bodyIdxs)].filter((i) => bodies[i]);
  if (surv === undefined || others.length === 0) return { doc, index: surv ?? -1 };
  const sb = bodies[surv]!;
  const sx = bodyXf(sb);
  const survId = bodyIdAt(doc, surv);
  const absorbed = others.sort((a, b) => a - b);
  /** Absorbed body id to its transform. */
  const merged = new Map(absorbed.map((i) => [bodyIdAt(doc, i), bodyXf(bodies[i]!)]));
  const moved: Obj[] = [];
  for (const i of absorbed) {
    const b = bodies[i]!;
    const bx = bodyXf(b);
    const origin = toLocal(sx, toWorld(bx, { x: 0, y: 0 }));
    const dir = (x: number, y: number): Pt => {
      const w = toLocal(sx, toWorld(bx, { x, y }));
      return { x: w.x - origin.x, y: w.y - origin.y };
    };
    for (const s of list(b, BODY.shapes)) {
      const shape = asObj(s);
      const at = toLocal(sx, toWorld(bx, { x: num(shape, SHAPE.x, 0), y: num(shape, SHAPE.y, 0) }));
      const next: Obj = { ...shape, [SHAPE.x]: round(at.x), [SHAPE.y]: round(at.y) };
      const pts = flatPoints(shape);
      if (pts.length) {
        const rot: number[] = [];
        for (let k = 0; k + 1 < pts.length; k += 2) {
          const q = dir(pts[k]!, pts[k + 1]!);
          rot.push(round(q.x), round(q.y));
        }
        next[SHAPE.points] = rot;
      }
      moved.push(next);
    }
  }
  const survBody: Obj = { ...sb, [BODY.shapes]: [...list(sb, BODY.shapes), ...moved] };
  let next = withList(
    doc,
    "body",
    bodies.map((b, i) => (i === surv ? survBody : b)).filter((_, i) => !absorbed.includes(i)),
  );
  const joints: Obj[] = [];
  for (const j of getList(doc, "joint")) {
    const a = jointBody(j, "a");
    const b = jointBody(j, "b");
    const na = merged.has(a) ? survId : a;
    const nb = merged.has(b) ? survId : b;
    if (na === nb && na !== -1) continue;
    const out: Obj = { ...j };
    for (const [end, id, key] of [["a", a, JOINT.bodyA], ["b", b, JOINT.bodyB]] as const) {
      const from = merged.get(id);
      if (!from) continue;
      out[key] = survId;
      // The anchor was local to the absorbed body: the same world point in the survivor's frame. A slider's end A is on the ground.
      if (end === "a" && isSlider(j)) continue;
      const p = toLocal(sx, toWorld(from, endRaw(j, end)));
      const [kx, ky] = END_KEYS[end];
      out[kx] = round(p.x);
      out[ky] = round(p.y);
    }
    joints.push(out);
  }
  next = withList(next, "joint", joints);
  const grapples = getList(next, "grapple").map((g) => (merged.has(num(g, GRAPPLE.body, -1)) ? { ...g, [GRAPPLE.body]: survId } : g));
  next = withList(next, "grapple", grapples);
  return { doc: next, index: surv - absorbed.filter((i) => i < surv).length };
}

// Editor groups

function maxGroup(bodies: readonly Obj[]): number {
  let max = 0;
  for (const b of bodies) max = Math.max(max, num(b, BODY.editorGroup, 0));
  return max;
}

/** Put bodies in one new editor group. */
export function groupBodies(doc: Obj, idxs: readonly number[]): Obj {
  const bodies = getList(doc, "body");
  const id = maxGroup(bodies) + 1;
  const sel = new Set(idxs);
  return withList(
    doc,
    "body",
    bodies.map((b, i) => (sel.has(i) ? { ...b, [BODY.editorGroup]: id } : b)),
  );
}

/** Dissolve every group that one of these bodies is in. */
export function ungroupBodies(doc: Obj, idxs: readonly number[]): Obj {
  const bodies = getList(doc, "body");
  const groups = new Set(idxs.map((i) => num(bodies[i] ?? {}, BODY.editorGroup, 0)).filter((g) => g > 0));
  return withList(
    doc,
    "body",
    bodies.map((b) => {
      if (!groups.has(num(b, BODY.editorGroup, 0))) return b;
      const out = { ...b };
      delete out[BODY.editorGroup];
      return out;
    }),
  );
}

// Clipboard

/** Deep-cloned editor clipboard payload: top-level entities (with the map they came from) or in-body shapes. */
export type ClipboardData =
  | { mode: "entities"; source: string; bodies: Obj[]; joints: Obj[]; spawns: Obj[]; turrets: Obj[]; grapples: Obj[]; caps: Obj[] }
  | { mode: "shapes"; shapes: Obj[]; origin: Pt; angle: number };

/** Marks a map editor clip on the system clipboard, so it can be pasted into another tab. */
const CLIP_PREFIX = "neobox-clip:";

export function clipText(clip: ClipboardData): string {
  return CLIP_PREFIX + JSON.stringify(clip);
}

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const objList = (v: unknown): v is Obj[] => Array.isArray(v) && v.every(isObj);

/** The clip in clipboard text, or null when the text is something else: any program can write to the clipboard. */
export function parseClip(text: string): ClipboardData | null {
  if (!text.startsWith(CLIP_PREFIX)) return null;
  let data: unknown;
  try {
    data = JSON.parse(text.slice(CLIP_PREFIX.length));
  } catch {
    return null;
  }
  if (!isObj(data)) return null;
  if (data.mode === "shapes") {
    const origin = data.origin;
    if (!objList(data.shapes) || !isObj(origin) || typeof origin.x !== "number" || typeof origin.y !== "number" || typeof data.angle !== "number") return null;
    return { mode: "shapes", shapes: data.shapes, origin: { x: origin.x, y: origin.y }, angle: data.angle };
  }
  const { source, bodies, joints, spawns, turrets, grapples, caps } = data;
  if (data.mode !== "entities" || typeof source !== "string") return null;
  if (!objList(bodies) || !objList(joints) || !objList(spawns) || !objList(turrets) || !objList(grapples) || !objList(caps)) return null;
  return { mode: "entities", source, bodies, joints, spawns, turrets, grapples, caps };
}

/** Rotate a shape's offset and polygon points by `angle` about the body origin. */
export function turnShape(shape: Obj, angle: number): Obj {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const x = num(shape, SHAPE.x, 0);
  const y = num(shape, SHAPE.y, 0);
  const next = withField(withField(shape, SHAPE.x, round(c * x - s * y), SHAPE_DEFAULTS), SHAPE.y, round(s * x + c * y), SHAPE_DEFAULTS);
  const flat = flatPoints(shape);
  if (flat.length === 0) return next;
  const rot: number[] = [];
  for (let k = 0; k + 1 < flat.length; k += 2) {
    const px = flat[k]!;
    const py = flat[k + 1]!;
    rot.push(round(c * px - s * py), round(s * px + c * py));
  }
  return { ...next, [SHAPE.points]: rot };
}

/**
 * Re-point a copied joint's ends at the pasted bodies, or at the ground (-1) with an offset. An end on a body the
 * clip did not copy keeps its body only within the same map; from another map it would hit an unrelated body, so the
 * joint is dropped (returns false).
 */
function relinkJoint(j: Obj, idMap: Map<number, number>, doc: Obj, sameMap: boolean, dx: number, dy: number): boolean {
  const slider = isSlider(j);
  const shift = (end: JointEnd): void => {
    const [kx, ky] = END_KEYS[end];
    j[kx] = round(num(j, kx, 0) + dx);
    j[ky] = round(num(j, ky, 0) + dy);
  };
  for (const [end, key] of [["a", JOINT.bodyA], ["b", JOINT.bodyB]] as const) {
    const oldId = endBody(j, end);
    const mapped = oldId >= 0 ? idMap.get(oldId) : undefined;
    if (mapped !== undefined) {
      j[key] = mapped;
      continue;
    }
    if (oldId >= 0) {
      if (!sameMap) return false;
      const host = bodyById(doc, oldId);
      if (host) {
        const world = toWorld(bodyXf(host), endRaw(j, end));
        const local = toLocal(bodyXf(host), { x: world.x + dx, y: world.y + dy });
        const [kx, ky] = END_KEYS[end];
        j[kx] = round(local.x);
        j[ky] = round(local.y);
        continue;
      }
    }
    j[key] = -1;
    shift(end);
    if (end === "a" && slider) shift("axis");
  }
  return true;
}

/** Copy the selected top-level entities, plus the joints whose bodies are all copied (ground joints too). */
export function copyRefs(doc: Obj, refs: readonly Ref[], source: string): ClipboardData | null {
  if (refs.length === 0) return null;
  const byKind = refsByKind(refs);
  const copiedBodyIds = new Set<number>();
  const bodies: Obj[] = [];
  for (const i of [...(byKind.get("body") ?? [])].sort((a, b) => a - b)) {
    const b = getList(doc, "body")[i];
    if (!b) continue;
    copiedBodyIds.add(num(b, BODY.id, -1));
    bodies.push(structuredClone(b));
  }
  const jointIdxs = new Set<number>(byKind.get("joint") ?? []);
  if (copiedBodyIds.size > 0) {
    getList(doc, "joint").forEach((j, i) => {
      const ends = bodyEnds(j);
      if (ends.length && ends.every((id) => copiedBodyIds.has(id))) jointIdxs.add(i);
    });
  }
  const pick = (kind: Kind, idxs: Iterable<number>): Obj[] => {
    const items = getList(doc, kind);
    const out: Obj[] = [];
    for (const i of [...idxs].sort((a, b) => a - b)) {
      const o = items[i];
      if (o) out.push(structuredClone(o));
    }
    return out;
  };
  const joints = pick("joint", jointIdxs);
  const spawns = pick("spawn", byKind.get("spawn") ?? []);
  const turrets = pick("turret", byKind.get("turret") ?? []);
  const grapples = pick("grapple", byKind.get("grapple") ?? []);
  const caps = pick("cap", byKind.get("cap") ?? []);
  if (bodies.length + joints.length + spawns.length + turrets.length + grapples.length + caps.length === 0) return null;
  return { mode: "entities", source, bodies, joints, spawns, turrets, grapples, caps };
}

/** Copy selected shapes from one body. */
export function copyShapes(doc: Obj, bodyIdx: number, shapeIdxs: readonly number[]): ClipboardData | null {
  const body = getList(doc, "body")[bodyIdx];
  if (!body || shapeIdxs.length === 0) return null;
  const src = list(body, BODY.shapes);
  const shapes: Obj[] = [];
  for (const i of [...new Set(shapeIdxs)].sort((a, b) => a - b)) {
    const s = src[i];
    if (s) shapes.push(structuredClone(asObj(s)));
  }
  if (shapes.length === 0) return null;
  return { mode: "shapes", shapes, origin: { x: num(body, BODY.x, 0), y: num(body, BODY.y, 0) }, angle: num(body, BODY.angle, 0) };
}

/** Paste copied top-level entities with fresh body IDs and groups, remapped joints/grapples, and a world offset.
 *  `sameMap` is false when the clip came from another map: references to bodies it did not copy are dropped. */
export function pasteClipboard(doc: Obj, clip: ClipboardData, dx: number, dy: number, sameMap: boolean): { doc: Obj; refs: Ref[] } {
  if (clip.mode === "shapes") {
    const cloned = clip.shapes.map((s) => structuredClone(s));
    const made = addBody(doc, cloned, { x: round(clip.origin.x + dx), y: round(clip.origin.y + dy) }, clip.angle);
    return { doc: made.doc, refs: [{ kind: "body", i: made.index }] };
  }
  let next = doc;
  const refs: Ref[] = [];
  const idMap = new Map<number, number>();
  let allocId = nextBodyId(next);

  if (clip.bodies.length > 0) {
    const existing = getList(next, "body");
    const groups = new Map<number, number>();
    let nextGroup = maxGroup(existing);
    const added: Obj[] = [];
    for (const raw of clip.bodies) {
      const b = structuredClone(raw);
      const oldId = num(b, BODY.id, -1);
      const newId = Math.min(allocId, MAX_OBJECT_ID);
      allocId = Math.min(allocId + 1, MAX_OBJECT_ID);
      if (oldId >= 0) idMap.set(oldId, newId);
      b[BODY.id] = newId;
      b[BODY.x] = round(num(b, BODY.x, 0) + dx);
      b[BODY.y] = round(num(b, BODY.y, 0) + dy);
      const group = num(b, BODY.editorGroup, 0);
      if (group > 0) {
        if (!groups.has(group)) groups.set(group, ++nextGroup);
        b[BODY.editorGroup] = groups.get(group);
      }
      refs.push({ kind: "body", i: existing.length + added.length });
      added.push(b);
    }
    next = withList(next, "body", [...existing, ...added]);
  }

  for (const [kind, items] of [["spawn", clip.spawns], ["turret", clip.turrets], ["cap", clip.caps], ["grapple", clip.grapples]] as const) {
    if (items.length === 0) continue;
    const existing = getList(next, kind);
    const added = items.map((raw, k) => {
      const o = structuredClone(raw);
      o[MARKER.x] = round(num(o, MARKER.x, 0) + dx);
      o[MARKER.y] = round(num(o, MARKER.y, 0) + dy);
      const attached = kind === "grapple" ? num(o, GRAPPLE.body, -1) : -1;
      if (attached >= 0) {
        const mapped = idMap.get(attached);
        if (mapped !== undefined) o[GRAPPLE.body] = mapped;
        else if (!sameMap || !bodyById(next, attached)) delete o[GRAPPLE.body];
      }
      refs.push({ kind, i: existing.length + k });
      return o;
    });
    next = withList(next, kind, [...existing, ...added]);
  }

  if (clip.joints.length > 0) {
    const existing = getList(next, "joint");
    const added: Obj[] = [];
    for (const raw of clip.joints) {
      const j = structuredClone(raw);
      // A body the joint held may be gone: the game makes no joint whose second end is the ground, or with both ends there.
      if (!relinkJoint(j, idMap, next, sameMap, dx, dy) || bodyEnds(j).length === 0) continue;
      refs.push({ kind: "joint", i: existing.length + added.length });
      added.push(groundFirst(j));
    }
    next = withList(next, "joint", [...existing, ...added]);
  }

  return { doc: next, refs };
}

/** Paste copied shapes into a scoped body and shift them by a world offset. Their geometry turns by the body angle difference, so they keep their world orientation. */
export function pasteShapes(doc: Obj, bodyIdx: number, clip: ClipboardData, dx: number, dy: number): { doc: Obj; shapes: number[] } {
  if (clip.mode !== "shapes") return { doc, shapes: [] };
  const target = getList(doc, "body")[bodyIdx];
  if (!target) return { doc, shapes: [] };
  const turn = clip.angle - num(target, BODY.angle, 0);
  const pasted = turn === 0 ? clip.shapes.map((s) => structuredClone(s)) : clip.shapes.map((s) => turnShape(s, turn));
  const made = addShapes(doc, bodyIdx, pasted);
  const idxs = pasted.map((_, i) => made.first + i);
  return { doc: moveShapes(made.doc, bodyIdx, idxs, dx, dy), shapes: idxs };
}
