// Plane geometry for the map editor: polygon checks, ear clipping and the
// convex split the sim needs (it builds polygons without a hull step).

export interface Pt {
  x: number;
  y: number;
}

export interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const EPS = 1e-9;

export function cross(o: Pt, a: Pt, b: Pt): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

export function area2(pts: readonly Pt[]): number {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    s += p.x * q.y - q.x * p.y;
  }
  return s;
}

export function bbox(pts: readonly Pt[]): Box {
  const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const p of pts) {
    if (p.x < b.minX) b.minX = p.x;
    if (p.y < b.minY) b.minY = p.y;
    if (p.x > b.maxX) b.maxX = p.x;
    if (p.y > b.maxY) b.maxY = p.y;
  }
  return b;
}

export function pointInPoly(p: Pt, pts: readonly Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i]!;
    const b = pts[j]!;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export function rotatePt(p: Pt, c: Pt, angle: number): Pt {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { x: c.x + cos * (p.x - c.x) - sin * (p.y - c.y), y: c.y + sin * (p.x - c.x) + cos * (p.y - c.y) };
}

/** A rectangle with its sides along the axes: its centre and size, or null. */
export function boxOf(pts: readonly Pt[]): { cx: number; cy: number; w: number; h: number } | null {
  if (pts.length !== 4) return null;
  const b = bbox(pts);
  const w = b.maxX - b.minX;
  const h = b.maxY - b.minY;
  const tol = (w + h) * 1e-6;
  const corners = new Set<number>();
  for (const p of pts) {
    const left = Math.abs(p.x - b.minX) <= tol;
    const top = Math.abs(p.y - b.minY) <= tol;
    if ((!left && Math.abs(p.x - b.maxX) > tol) || (!top && Math.abs(p.y - b.maxY) > tol)) return null;
    corners.add((left ? 0 : 1) + (top ? 0 : 2));
  }
  return corners.size === 4 && w > 0 && h > 0 ? { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, w, h } : null;
}

export type AlignEdge = "left" | "centerX" | "right" | "top" | "centerY" | "bottom";
export type Axis = "horizontal" | "vertical";

/** How far each box moves so that all line up on `edge` of their common bounds. */
export function alignDeltas(boxes: readonly Box[], edge: AlignEdge): Pt[] {
  const all = unionBox(boxes);
  return boxes.map((b) => {
    switch (edge) {
      case "left":
        return { x: all.minX - b.minX, y: 0 };
      case "right":
        return { x: all.maxX - b.maxX, y: 0 };
      case "centerX":
        return { x: (all.minX + all.maxX - b.minX - b.maxX) / 2, y: 0 };
      case "top":
        return { x: 0, y: all.minY - b.minY };
      case "bottom":
        return { x: 0, y: all.maxY - b.maxY };
      case "centerY":
        return { x: 0, y: (all.minY + all.maxY - b.minY - b.maxY) / 2 };
    }
  });
}

/** How far each box moves so the gaps between neighbours along `axis` are equal; the two end boxes stay. */
export function distributeDeltas(boxes: readonly Box[], axis: Axis): Pt[] {
  const lo = axis === "horizontal" ? "minX" : "minY";
  const hi = axis === "horizontal" ? "maxX" : "maxY";
  const order = boxes.map((_, i) => i).sort((a, b) => boxes[a]![lo] + boxes[a]![hi] - boxes[b]![lo] - boxes[b]![hi]);
  const out: Pt[] = boxes.map(() => ({ x: 0, y: 0 }));
  if (order.length < 3) return out;
  const first = boxes[order[0]!]!;
  const last = boxes[order[order.length - 1]!]!;
  const sizes = order.reduce((sum, i) => sum + boxes[i]![hi] - boxes[i]![lo], 0);
  const gap = (last[hi] - first[lo] - sizes) / (order.length - 1);
  let at = first[hi] + gap;
  for (const i of order.slice(1, -1)) {
    const b = boxes[i]!;
    const d = at - b[lo];
    out[i] = axis === "horizontal" ? { x: d, y: 0 } : { x: 0, y: d };
    at += b[hi] - b[lo] + gap;
  }
  return out;
}

export function unionBox(boxes: readonly Box[]): Box {
  const out = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const b of boxes) {
    if (b.minX < out.minX) out.minX = b.minX;
    if (b.minY < out.minY) out.minY = b.minY;
    if (b.maxX > out.maxX) out.maxX = b.maxX;
    if (b.maxY > out.maxY) out.maxY = b.maxY;
  }
  return out;
}

/** The edge of a closed polygon closest to p: edge `k` runs from point k to the next. */
export function nearestEdge(p: Pt, pts: readonly Pt[]): { k: number; at: Pt; d: number } | null {
  let best: { k: number; at: Pt; d: number } | null = null;
  for (let k = 0; k < pts.length; k++) {
    const at = nearestOnSegment(p, pts[k]!, pts[(k + 1) % pts.length]!);
    const d = Math.hypot(p.x - at.x, p.y - at.y);
    if (!best || d < best.d) best = { k, at, d };
  }
  return best;
}

/** A corner, keyed so that two copies of it (stored rounded, each relative to its own shape) match. */
export function cornerKey(p: Pt): string {
  return `${Math.round(p.x * 1e4)},${Math.round(p.y * 1e4)}`;
}

/**
 * The outline of polygons that share edges, as one loop: a shared edge runs both ways and drops out. Null when what is
 * left is not exactly one loop (parts apart, touching at a corner, or a hole).
 */
export function unionLoop(parts: readonly (readonly Pt[])[]): Pt[] | null {
  const edges = new Map<string, { from: string; to: string; p: Pt }>();
  for (const part of parts) {
    const pts = ccw(part);
    for (let i = 0; i < pts.length; i++) {
      const from = cornerKey(pts[i]!);
      const to = cornerKey(pts[(i + 1) % pts.length]!);
      if (!edges.delete(`${to}>${from}`)) edges.set(`${from}>${to}`, { from, to, p: pts[i]! });
    }
  }
  const next = new Map<string, { to: string; p: Pt }>();
  for (const e of edges.values()) {
    if (next.has(e.from)) return null;
    next.set(e.from, e);
  }
  const start = next.keys().next().value;
  if (start === undefined) return null;
  const out: Pt[] = [];
  let key = start;
  do {
    const e = next.get(key);
    if (!e) return null;
    next.delete(key);
    out.push(e.p);
    key = e.to;
  } while (key !== start);
  return next.size === 0 ? out : null;
}

/** Closest point on segment ab to p. */
export function nearestOnSegment(p: Pt, a: Pt, b: Pt): Pt {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return { x: a.x + t * dx, y: a.y + t * dy };
}

function segmentsCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  return ((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) && ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS));
}

/** True when two non-adjacent edges of the closed polygon properly cross. */
export function selfIntersects(pts: readonly Pt[]): boolean {
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = pts[j]!;
      const d = pts[(j + 1) % n]!;
      if (segmentsCross(a, b, c, d)) return true;
    }
  }
  return false;
}

function samePt(a: Pt, b: Pt): boolean {
  return a.x === b.x && a.y === b.y;
}

/**
 * Drops repeated points and points that sit straight on the line between
 * their neighbours (same outline). Keeps the winding.
 */
export function cleanPoly(pts: readonly Pt[]): Pt[] {
  let out: Pt[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && Math.hypot(p.x - last.x, p.y - last.y) < EPS) continue;
    out.push(p);
  }
  if (out.length > 1 && Math.hypot(out[0]!.x - out[out.length - 1]!.x, out[0]!.y - out[out.length - 1]!.y) < EPS) out.pop();
  let changed = true;
  while (changed && out.length >= 3) {
    changed = false;
    for (let i = 0; i < out.length; i++) {
      const prev = out[(i + out.length - 1) % out.length]!;
      const cur = out[i]!;
      const next = out[(i + 1) % out.length]!;
      const straight = Math.abs(cross(prev, cur, next)) <= EPS * (Math.hypot(cur.x - prev.x, cur.y - prev.y) + 1);
      const forward = (cur.x - prev.x) * (next.x - cur.x) + (cur.y - prev.y) * (next.y - cur.y) >= 0;
      if (straight && forward) {
        out = out.filter((_, k) => k !== i);
        changed = true;
        break;
      }
    }
  }
  return out;
}

export function ccw(pts: readonly Pt[]): Pt[] {
  return area2(pts) < 0 ? [...pts].reverse() : [...pts];
}

export function isConvexCcw(pts: readonly Pt[]): boolean {
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    if (cross(pts[i]!, pts[(i + 1) % n]!, pts[(i + 2) % n]!) < -EPS) return false;
  }
  return true;
}

function insideTri(p: Pt, a: Pt, b: Pt, c: Pt): boolean {
  const d1 = cross(a, b, p);
  const d2 = cross(b, c, p);
  const d3 = cross(c, a, p);
  const neg = d1 < -EPS || d2 < -EPS || d3 < -EPS;
  const pos = d1 > EPS || d2 > EPS || d3 > EPS;
  return !(neg && pos);
}

/** Ear clipping of a simple CCW polygon. Returns CCW triangles as point indices. */
function triangulate(pts: readonly Pt[]): number[][] {
  let idx = pts.map((_, i) => i);
  const tris: number[][] = [];
  let guard = pts.length * pts.length + 8;
  while (idx.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let k = 0; k < idx.length; k++) {
      const a = pts[idx[(k + idx.length - 1) % idx.length]!]!;
      const b = pts[idx[k]!]!;
      const c = pts[idx[(k + 1) % idx.length]!]!;
      if (cross(a, b, c) <= EPS) continue;
      let ok = true;
      for (const j of idx) {
        const p = pts[j]!;
        if (samePt(p, a) || samePt(p, b) || samePt(p, c)) continue;
        if (insideTri(p, a, b, c)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      tris.push([idx[(k + idx.length - 1) % idx.length]!, idx[k]!, idx[(k + 1) % idx.length]!]);
      idx = idx.filter((_, m) => m !== k);
      clipped = true;
      break;
    }
    if (!clipped) {
      // Only collinear corners are left: drop one and keep going.
      const k = idx.findIndex((ib, m) => {
        const a = pts[idx[(m + idx.length - 1) % idx.length]!]!;
        const c = pts[idx[(m + 1) % idx.length]!]!;
        return Math.abs(cross(a, pts[ib]!, c)) <= EPS;
      });
      if (k < 0) break;
      idx = idx.filter((_, m) => m !== k);
    }
  }
  if (idx.length === 3) tris.push([idx[0]!, idx[1]!, idx[2]!]);
  return tris;
}

/**
 * Hertel-Mehlhorn: drop every diagonal of the triangulation whose two parts stay convex without it. Each diagonal is
 * looked at once, and only its two ends can turn concave, so this stays quick for outlines of many points.
 */
function mergeConvex(pts: readonly Pt[], tris: number[][]): Pt[][] {
  const n = pts.length;
  const parts: (number[] | null)[] = [...tris];
  /** Directed edge (from * n + to) to the part that runs it. */
  const owner = new Map<number, number>();
  tris.forEach((t, id) => t.forEach((i, k) => owner.set(i * n + t[(k + 1) % t.length]!, id)));
  for (const edge of [...owner.keys()]) {
    const i = Math.floor(edge / n);
    const j = edge % n;
    const a = owner.get(edge);
    const b = owner.get(j * n + i);
    if (i > j || a === undefined || b === undefined) continue;
    // Part A runs i -> j and part B runs j -> i.
    const A = parts[a]!;
    const B = parts[b]!;
    const at = A.indexOf(i);
    const bt = B.indexOf(j);
    const around = (part: number[], k: number): Pt => pts[part[(k + part.length) % part.length]!]!;
    if (cross(around(A, at - 1), pts[i]!, around(B, bt + 2)) < -EPS || cross(around(B, bt - 1), pts[j]!, around(A, at + 2)) < -EPS) continue;
    const merged = A.map((_, k) => A[(at + 1 + k) % A.length]!);
    for (let k = 2; k < B.length; k++) merged.push(B[(bt + k) % B.length]!);
    B.forEach((from, k) => owner.set(from * n + B[(k + 1) % B.length]!, a));
    owner.delete(edge);
    owner.delete(j * n + i);
    parts[a] = merged;
    parts[b] = null;
  }
  return parts.filter((p) => p !== null).map((p) => cleanPoly(p.map((i) => pts[i]!)));
}

/**
 * Splits a simple polygon into convex CCW parts. A convex input returns one
 * part. Throws on self-intersection or a degenerate outline.
 */
export function convexParts(input: readonly Pt[]): Pt[][] {
  const pts = cleanPoly(input);
  if (pts.length < 3) throw new Error("A shape needs at least 3 different points");
  if (selfIntersects(pts)) throw new Error("The outline crosses itself");
  if (Math.abs(area2(pts)) < EPS) throw new Error("The shape has no area");
  const outline = ccw(pts);
  if (isConvexCcw(outline)) return [outline];
  const tris = triangulate(outline);
  if (tris.length === 0) throw new Error("The shape could not be split into convex parts");
  return mergeConvex(outline, tris);
}
