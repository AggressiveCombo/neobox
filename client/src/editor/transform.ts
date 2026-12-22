// Arrange operations on a selection: rotate, flip, resize, align, distribute and draw order. Each is a plain document
// operation, so the controller records it as one undo step.

import { type AlignEdge, type Axis, type Box, type Pt, alignDeltas, bbox, distributeDeltas, rotatePt, unionBox } from "./geom";
import {
  type Kind,
  type Ref,
  type Transform,
  bodyGeo,
  bodyXf,
  drawOrder,
  getList,
  isCircle,
  mapShape,
  moveEach,
  moveShapesEach,
  parallaxOffset,
  refBounds,
  setBodyShapes,
  shapeLocal,
  toLocal,
  toWorld,
  transformRefs,
  withList,
} from "./model";
import { BODY, BODY_DEFAULTS, CAP, CAP_DEFAULTS, SHAPE, SHAPE_DEFAULTS, SPAWN, SPAWN_DEFAULTS, TURRET, TURRET_DEFAULTS, type Obj, asObj, flag, list, num, withField } from "./schema";

/** Turret team, pass and objective values: 2 is red, 3 is blue. */
const TEAM_SWAP: Record<number, number> = { 2: 3, 3: 2 };

export type Order = "front" | "forward" | "backward" | "back";

/** Bounds of the shapes of one body in its own frame, or null. */
export function localBox(shapes: readonly Obj[]): Box | null {
  const pts: Pt[] = [];
  for (const shape of shapes) {
    if (isCircle(shape)) {
      const x = num(shape, SHAPE.x, 0);
      const y = num(shape, SHAPE.y, 0);
      const r = Math.abs(num(shape, SHAPE.radius, 0));
      pts.push({ x: x - r, y: y - r }, { x: x + r, y: y + r });
    } else pts.push(...shapeLocal(shape));
  }
  return pts.length ? bbox(pts) : null;
}

/** Union bounds of the selection as drawn, or null. */
export function selectionBox(doc: Obj, refs: readonly Ref[]): Box | null {
  const boxes: Box[] = [];
  for (const r of refs) {
    const b = refBounds(doc, r);
    if (b) boxes.push(b);
  }
  return boxes.length ? unionBox(boxes) : null;
}

const centreOf = (b: Box): Pt => ({ x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 });

/** The point a rotation or flip of the selection keeps still: one body's own middle, or the middle of all bounds. */
export function pivotOf(doc: Obj, refs: readonly Ref[]): Pt | null {
  const only = refs.length === 1 && refs[0]!.kind === "body" ? getList(doc, "body")[refs[0]!.i] : undefined;
  if (only) {
    const box = localBox(list(only, BODY.shapes).map(asObj));
    if (box) {
      const w = toWorld(bodyXf(only), centreOf(box));
      const off = parallaxOffset(doc, only);
      return { x: w.x + off.x, y: w.y + off.y };
    }
  }
  const box = selectionBox(doc, refs);
  return box && centreOf(box);
}

/** Turn an angle field by `by` radians. */
function turned(o: Obj, key: string, by: number, defaults: Obj): Obj {
  const a = num(o, key, 0) + by;
  return withField(o, key, Math.round(a * 1e6) / 1e6, defaults);
}

/** Turn the selection around `c`: positions circle it and bodies, spawns and turrets face the new way. */
export function rotateRefs(doc: Obj, refs: readonly Ref[], c: Pt, angle: number): Obj {
  return transformRefs(doc, refs, {
    point: (p) => rotatePt(p, c, angle),
    local: (p) => p,
    entity: (kind, o) => {
      if (kind === "body") return turned(o, BODY.angle, angle, BODY_DEFAULTS);
      if (kind === "spawn") return turned(o, SPAWN.angle, angle, SPAWN_DEFAULTS);
      if (kind === "turret") return turned(o, TURRET.angle, angle, TURRET_DEFAULTS);
      return o;
    },
    mirrored: false,
  });
}

/** Negate a numeric field when it is set. */
function negated(o: Obj, key: string): Obj {
  const v = num(o, key, 0);
  return v === 0 ? o : { ...o, [key]: -v };
}

/** Swap red and blue in a team-numbered field. */
function otherTeam(o: Obj, key: string, defaults: Obj): Obj {
  const to = TEAM_SWAP[num(o, key, 0)];
  return to === undefined ? o : withField(o, key, to, defaults);
}

function swapTeams(kind: Kind, o: Obj): Obj {
  switch (kind) {
    case "body": {
      let out = o;
      for (const key of [BODY.playerPass, BODY.projectilePass, BODY.objective, BODY.objectiveTarget]) out = otherTeam(out, key, BODY_DEFAULTS);
      return out;
    }
    case "spawn": {
      const red = flag(o, SPAWN.teamRed, false);
      const blue = flag(o, SPAWN.teamBlue, false);
      return withField(withField(o, SPAWN.teamRed, blue, SPAWN_DEFAULTS), SPAWN.teamBlue, red, SPAWN_DEFAULTS);
    }
    case "turret":
      return otherTeam(o, TURRET.team, TURRET_DEFAULTS);
    case "cap":
      return otherTeam(otherTeam(o, CAP.owner, CAP_DEFAULTS), CAP.capturer, CAP_DEFAULTS);
    default:
      return o;
  }
}

/** Mirror a point in a line through `c`: "horizontal" flips left to right. */
const mirrorAt = (axis: Axis, c: Pt) => (p: Pt): Pt => (axis === "horizontal" ? { x: 2 * c.x - p.x, y: p.y } : { x: p.x, y: 2 * c.y - p.y });

/**
 * Mirror the selection through `c`. A body keeps facing the same way up: its shapes mirror in its own frame and its
 * angle, velocities, forces, pin and joint anchors mirror with them. With `teams`, red and blue swap too.
 */
export function flipRefs(doc: Obj, refs: readonly Ref[], axis: Axis, c: Pt, teams = false): Obj {
  const local = mirrorAt(axis, { x: 0, y: 0 });
  const along = axis === "horizontal" ? 0 : 1;
  const t: Transform = {
    point: mirrorAt(axis, c),
    local,
    entity: (kind, o) => {
      let out = o;
      if (kind === "body") {
        out = negated(negated(out, BODY.angle), BODY.angularVelocity);
        out = negated(negated(out, BODY.torque), [BODY.velocityX, BODY.velocityY][along]!);
        out = negated(negated(out, [BODY.forceX, BODY.forceY][along]!), [BODY.zoneX, BODY.zoneY][along]!);
        out = negated(out, [BODY.pinX, BODY.pinY][along]!);
        out = { ...out, [BODY.shapes]: list(out, BODY.shapes).map((s) => mapShape(asObj(s), local, true)) };
      } else if (kind === "spawn") {
        out = negated(out, SPAWN.angle);
      } else if (kind === "turret") {
        out = negated(negated(out, TURRET.angle), TURRET.angularVelocity);
        out = negated(out, [TURRET.vx, TURRET.vy][along]!);
      }
      return teams ? swapTeams(kind, out) : out;
    },
    mirrored: true,
  };
  return transformRefs(doc, refs, t);
}

/** The shapes `idxs` of a body, changed by a map-point function. */
function mapShapes(doc: Obj, bodyIdx: number, idxs: readonly number[], f: (p: Pt) => Pt, mirrored: boolean): Obj {
  const body = getList(doc, "body")[bodyIdx];
  if (!body) return doc;
  const xf = bodyXf(body);
  const off = parallaxOffset(doc, body);
  const local = (p: Pt): Pt => {
    const w = toWorld(xf, p);
    const q = f({ x: w.x + off.x, y: w.y + off.y });
    return toLocal(xf, { x: q.x - off.x, y: q.y - off.y });
  };
  const sel = new Set(idxs);
  return setBodyShapes(
    doc,
    bodyIdx,
    list(body, BODY.shapes).map((s, i) => (sel.has(i) ? mapShape(asObj(s), local, mirrored) : s)),
  );
}

/** Turn shapes of one body around the map point `c`. */
export function rotateShapes(doc: Obj, bodyIdx: number, idxs: readonly number[], c: Pt, angle: number): Obj {
  return mapShapes(doc, bodyIdx, idxs, (p) => rotatePt(p, c, angle), false);
}

/** Mirror shapes of one body through the map point `c`. */
export function flipShapes(doc: Obj, bodyIdx: number, idxs: readonly number[], axis: Axis, c: Pt): Obj {
  return mapShapes(doc, bodyIdx, idxs, mirrorAt(axis, c), true);
}

/** Bounds of each selected shape as drawn, for aligning and pivots. */
export function shapeBoxes(doc: Obj, bodyIdx: number, idxs: readonly number[]): Box[] {
  const body = getList(doc, "body")[bodyIdx];
  if (!body) return [];
  const off = parallaxOffset(doc, body);
  const geo = bodyGeo(body);
  const bySi = new Map(geo.shapes.map((s) => [s.si, s]));
  return idxs.map((si) => {
    const s = bySi.get(si)!;
    const pts = s.circle
      ? [
          { x: s.x - s.r, y: s.y - s.r },
          { x: s.x + s.r, y: s.y + s.r },
        ]
      : s.pts;
    const b = bbox(pts);
    return { minX: b.minX + off.x, minY: b.minY + off.y, maxX: b.maxX + off.x, maxY: b.maxY + off.y };
  });
}

/** Width and height of one body's shapes (or one shape) in its own frame; `round` for a lone circle. Null when they
 *  cannot be resized (a circle among other shapes cannot be stretched). */
export function sizeOf(shapes: readonly Obj[]): { w: number; h: number; round: boolean } | null {
  const round = shapes.length === 1 && isCircle(shapes[0]!);
  if (!round && shapes.some(isCircle)) return null;
  const box = localBox(shapes);
  return box && { w: box.maxX - box.minX, h: box.maxY - box.minY, round };
}

/** Scale shapes about their middle to the size `w` x `h` (a lone circle takes `w` as its diameter). */
export function resizeShapes(shapes: readonly Obj[], w: number, h: number): Obj[] {
  const size = sizeOf(shapes);
  if (!size) return [...shapes];
  if (size.round) return [withField(shapes[0]!, SHAPE.radius, Math.round((w / 2) * 1e6) / 1e6, SHAPE_DEFAULTS)];
  const c = centreOf(localBox(shapes)!);
  const sx = size.w > 0 ? w / size.w : 1;
  const sy = size.h > 0 ? h / size.h : 1;
  return shapes.map((s) => mapShape(s, (p) => ({ x: c.x + (p.x - c.x) * sx, y: c.y + (p.y - c.y) * sy }), false));
}

/** The selection as the things that move as one: each editor group together, everything else on its own. Joints follow
 *  their bodies, so they are not arranged. */
export function units(doc: Obj, refs: readonly Ref[]): Ref[][] {
  const out: Ref[][] = [];
  const groups = new Map<number, Ref[]>();
  const bodies = getList(doc, "body");
  for (const r of refs) {
    if (r.kind === "joint") continue;
    const group = r.kind === "body" ? num(bodies[r.i] ?? {}, BODY.editorGroup, 0) : 0;
    const known = group > 0 ? groups.get(group) : undefined;
    if (known) {
      known.push(r);
      continue;
    }
    const unit = [r];
    if (group > 0) groups.set(group, unit);
    out.push(unit);
  }
  return out;
}

function moveUnits(doc: Obj, parts: Ref[][], deltas: (boxes: Box[]) => Pt[]): Obj {
  const boxes = parts.map((p) => selectionBox(doc, p)!);
  const by = deltas(boxes);
  const refs: Ref[] = [];
  const each: Pt[] = [];
  parts.forEach((p, k) => {
    for (const r of p) {
      refs.push(r);
      each.push(by[k]!);
    }
  });
  return moveEach(doc, refs, each);
}

export function alignRefs(doc: Obj, refs: readonly Ref[], edge: AlignEdge): Obj {
  return moveUnits(doc, units(doc, refs), (boxes) => alignDeltas(boxes, edge));
}

export function distributeRefs(doc: Obj, refs: readonly Ref[], axis: Axis): Obj {
  return moveUnits(doc, units(doc, refs), (boxes) => distributeDeltas(boxes, axis));
}

export function alignShapes(doc: Obj, bodyIdx: number, idxs: readonly number[], edge: AlignEdge): Obj {
  return moveShapesEach(doc, bodyIdx, idxs, alignDeltas(shapeBoxes(doc, bodyIdx, idxs), edge));
}

export function distributeShapes(doc: Obj, bodyIdx: number, idxs: readonly number[], axis: Axis): Obj {
  return moveShapesEach(doc, bodyIdx, idxs, distributeDeltas(shapeBoxes(doc, bodyIdx, idxs), axis));
}

// Draw order

/** How many of the items that stay put go below the moved ones, after `where`. `order` is back to front; `overlaps`
 *  tells which of them cover the moved ones, so one step forward or back goes past the next one that shows a change. */
function below(order: readonly number[], moving: ReadonlySet<number>, where: Order, overlaps: (i: number) => boolean): number {
  const others = order.filter((i) => !moving.has(i));
  if (where === "front") return others.length;
  if (where === "back") return 0;
  // The others under the topmost moved one (going forward) or under the bottom one (going back).
  let under = 0;
  let seen = 0;
  for (const i of order) {
    if (!moving.has(i)) {
      seen++;
      continue;
    }
    under = seen;
    if (where === "backward") break;
  }
  if (where === "forward") {
    for (let n = under; n < others.length; n++) if (overlaps(others[n]!)) return n + 1;
    return Math.min(others.length, under + 1);
  }
  for (let n = under - 1; n >= 0; n--) if (overlaps(others[n]!)) return n;
  return Math.max(0, under - 1);
}

const overlap = (a: Box, b: Box): boolean => a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY;

/**
 * Put the bodies `moving` above `under` of the others, keeping their own order, by rewriting z indices: the game draws
 * by z index and then map id, so only what must change does.
 */
export function restackBodies(doc: Obj, moving: ReadonlySet<number>, under: number): Obj {
  const bodies = getList(doc, "body");
  const order = drawOrder(bodies);
  const others = order.filter((i) => !moving.has(i));
  const block = order.filter((i) => moving.has(i));
  const target = [...others.slice(0, under), ...block, ...others.slice(under)];
  if (target.every((v, i) => v === order[i])) return doc;
  const z = (i: number): number => num(bodies[i]!, BODY.zIndex, 0);
  const id = (i: number): number => num(bodies[i]!, BODY.id, 0);
  const set = new Map<number, number>();
  if (under === 0) {
    // Below everything: count down from the lowest of the others.
    let nextZ = z(others[0]!);
    let nextId = id(others[0]!);
    for (let n = block.length - 1; n >= 0; n--) {
      const i = block[n]!;
      nextZ = id(i) < nextId ? nextZ : nextZ - 1;
      nextId = id(i);
      set.set(i, nextZ);
    }
  } else {
    let prevZ = z(others[under - 1]!);
    let prevId = id(others[under - 1]!);
    for (const i of block) {
      prevZ = id(i) > prevId ? prevZ : prevZ + 1;
      prevId = id(i);
      set.set(i, prevZ);
    }
    // Lift the ones above out of the way, all by the same amount so their order holds.
    const upper = others[under];
    if (upper !== undefined && !(z(upper) > prevZ || (z(upper) === prevZ && id(upper) > prevId))) {
      const lift = prevZ - z(upper) + (id(upper) > prevId ? 0 : 1);
      for (const i of others.slice(under)) set.set(i, z(i) + lift);
    }
  }
  return withList(
    doc,
    "body",
    bodies.map((b, i) => (set.has(i) ? withField(b, BODY.zIndex, set.get(i)!, BODY_DEFAULTS) : b)),
  );
}

export function orderBodies(doc: Obj, idxs: readonly number[], where: Order): Obj {
  const moving = new Set(idxs);
  if (moving.size === 0) return doc;
  const box = selectionBox(doc, idxs.map((i) => ({ kind: "body", i })))!;
  const overlaps = (i: number): boolean => overlap(selectionBox(doc, [{ kind: "body", i }])!, box);
  return restackBodies(doc, moving, below(drawOrder(getList(doc, "body")), moving, where, overlaps));
}

/** Reorder shapes within a body: the list order becomes the draw order, so shape z indices go. `shapes` are the moved
 *  ones' new indices. */
export function orderShapes(doc: Obj, bodyIdx: number, idxs: readonly number[], where: Order): { doc: Obj; shapes: number[] } {
  const body = getList(doc, "body")[bodyIdx];
  if (!body || idxs.length === 0) return { doc, shapes: [...idxs] };
  const order = bodyGeo(body).shapes.map((s) => s.si);
  const moving = new Set(idxs);
  const all = shapeBoxes(doc, bodyIdx, order);
  const boxOfShape = new Map(order.map((si, n) => [si, all[n]!]));
  const box = unionBox(idxs.map((si) => boxOfShape.get(si)!));
  const under = below(order, moving, where, (i) => overlap(boxOfShape.get(i)!, box));
  const others = order.filter((i) => !moving.has(i));
  const block = order.filter((i) => moving.has(i));
  const target = [...others.slice(0, under), ...block, ...others.slice(under)];
  if (target.every((si, n) => si === order[n])) return { doc, shapes: [...idxs] };
  const shapes = list(body, BODY.shapes).map(asObj);
  const next = target.map((si) => withField(shapes[si]!, SHAPE.zIndex, 0, SHAPE_DEFAULTS));
  return { doc: setBodyShapes(doc, bodyIdx, next), shapes: block.map((_, n) => under + n) };
}
