// Camera rules from docs/CLIENT-API.md "Camera".

import type { PlayerRec, ScoreRow, Scene } from "./frame";
import { prefs } from "./prefs";
import { TEAM_SPECTATOR } from "./protocol";

/** PlayerRec.flags bit 2: a ghost body, not a live sprite (frame.rs). */
const FLAG_GHOST = 2;
/** Widest the framing zooms out, as a multiple of the original view width (sprites and name tags stay legible). */
const MAX_ZOOM_OUT = 1.6;
/** HUD insets of the view as fractions of its height (top: objective bar and chip rows) and width (sides). */
const SAFE_TOP = 0.2;
const SAFE_BOTTOM = 0.1;
const SAFE_SIDE = 0.08;

/** The game view's rect in window CSS px: the largest `aspect` rectangle, centred (the rest is letterbox). */
export interface ViewRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function fitView(winW: number, winH: number, aspect: number): ViewRect {
  if (winW <= 0 || winH <= 0) return { x: 0, y: 0, w: 0, h: 0 };
  let w = winW;
  let h = w / aspect;
  if (h > winH) {
    h = winH;
    w = h * aspect;
  }
  w = Math.floor(w);
  h = Math.floor(h);
  return { x: Math.floor((winW - w) / 2), y: Math.floor((winH - h) / 2), w, h };
}

/** Publish the view rect as `--view-x/-y/-w/-h` (px) on `stage`, whose children, the game canvases and the menu's card, are
 *  placed by them. Not on the root element: every element of the page would inherit them and be styled again. */
export function publishView(stage: HTMLElement, view: ViewRect): void {
  const { style } = stage;
  style.setProperty("--view-x", `${view.x}px`);
  style.setProperty("--view-y", `${view.y}px`);
  style.setProperty("--view-w", `${view.w}px`);
  style.setProperty("--view-h", `${view.h}px`);
}

export interface Camera {
  cx: number;
  cy: number;
  /** View size in world units. */
  w: number;
  h: number;
  /** Live opponents outside the view (player ids), drawn as edge indicators. */
  away: readonly number[];
  /** The world rectangle the background must cover past the arena (backdrop only); absent when the view needs none. */
  fill?: Bounds;
}

/**
 * The player the camera and HUD follow: yours, or after death another one, as in the original; -1 none.
 * The spectate bar moves it.
 */
let watchId = -1;
/** Tick the watched player was first missing; -1 while it is there. */
let goneSince = -1;
/** A live match moves on to another player by itself; replays, clips and local games keep the one they follow. */
let autoWatch = false;
/** Where the watched player last was (its body, or its claimed spawn), held while it has neither. */
let lastCentre: { id: number; x: number; y: number } | null = null;
/** Ticks a watched player stays gone before a live match watches another: the original's window. A respawn is just within it. */
const WATCH_GONE_TICKS = 60;

/** Start the camera of a new match (`auto`), replay, clip or local game. */
export function resetCamera(auto: boolean): void {
  watchId = -1;
  goneSince = -1;
  autoWatch = auto;
  lastCentre = null;
}
/** QA hook (client/qa/playfield.mjs): the view the last computed frame was drawn with. The game never reads it. */
const qaView: { cx: number; cy: number; w: number; h: number; aw: number; ah: number; mw: number; mh: number; bx0: number; by0: number; bx1: number; by1: number; tick: number; follow: number; away: readonly number[]; live: readonly (readonly [number, number, number])[] } = {
  cx: 0,
  cy: 0,
  w: 0,
  h: 0,
  aw: 0,
  ah: 0,
  mw: 0,
  mh: 0,
  bx0: 0,
  by0: 0,
  bx1: 0,
  by1: 0,
  tick: -1,
  follow: -1,
  away: [],
  live: [],
};
Object.assign(globalThis, { __qaCam: qaView });

/** QA hook: the menu backdrop's drawn view (backdropCamera), which computeCamera's hook above does not carry. The game never reads it. */
export function publishBackdrop(cam: Camera, arenaW: number, arenaH: number): void {
  qaView.cx = cam.cx;
  qaView.cy = cam.cy;
  qaView.w = cam.w;
  qaView.h = cam.h;
  qaView.aw = arenaW;
  qaView.ah = arenaH;
  // bx/by (the walls' extent) are published by backdropCamera
  qaView.away = cam.away;
}

/**
 * The view for a frame. With a subject (the followed player, else its claimed spawn or held centre) the view follows it at the base
 * view size: other players never widen it, and those out of view are listed in `away`
 * for an edge indicator. Without one (a replay or spectator following nobody) the view frames every live sprite, zooming
 * out only as far as the group needs (up to MAX_ZOOM_OUT) with HUD insets kept clear. Either way it stays inside the arena.
 * The frame's positions are used as they come (no easing). Wrapping maps have no edge indicators, as in the original.
 */
export function computeCamera(scene: Scene, local?: PlayerRec): Camera {
  // The subject: the followed player, else its claimed spawn (the original's camera jumps there before the respawn),
  // else where it last was.
  const spawn = local ? undefined : claimedSpawn(scene);
  let subject: { x: number; y: number } | null = local ?? (spawn ? { x: spawn.spawnX, y: spawn.spawnY } : null);
  if (subject) lastCentre = { id: watchId, x: subject.x, y: subject.y };
  else if (lastCentre?.id === watchId) subject = lastCentre;
  const sx = subject ? subject.x : scene.arenaW / 2;
  const sy = subject ? subject.y : scene.arenaH / 2;
  const live = liveSprites(scene);
  // The framed group: the subject alone when there is one (E42: walking away from the training dummies zoomed the view
  // out to keep them in), else every live sprite.
  const follows = subject !== null;
  let minX = sx;
  let maxX = sx;
  let minY = sy;
  let maxY = sy;
  if (!follows && live.length > 0) {
    minX = Infinity;
    maxX = -Infinity;
    minY = Infinity;
    maxY = -Infinity;
    for (const p of live) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
    }
  }
  const w0 = scene.viewWidth;
  const h0 = w0 / scene.viewAspect;
  // The camera's bounds are the arena, as in the original: a map whose arena fits the base view has a fixed camera
  // centred on it (no follow, no zoom pumping), and a larger arena is followed and clamped to its edges. Ground or
  // map machinery past the arena edge is not framed.
  const bounds: Bounds = { x0: 0, y0: 0, x1: Math.max(0, scene.arenaW), y1: Math.max(0, scene.arenaH) };
  // The view aspect reaches the client as an f32, so a view exactly the arena's size can land a hair short of it (classic
  // 1.6 is 1.6000000238 in f32): the fit test allows that rounding, or a classic arena that fills the view would follow.
  const FIT_EPS = 1e-4;
  const fitsX = bounds.x1 - bounds.x0 <= w0 + FIT_EPS;
  const fitsY = bounds.y1 - bounds.y0 <= h0 + FIT_EPS;
  // The narrowest view that keeps the group inside the insets, on the axes that move.
  const needX = fitsX ? 0 : (maxX - minX) / (1 - 2 * SAFE_SIDE);
  const needY = fitsY ? 0 : ((maxY - minY) * scene.viewAspect) / (1 - SAFE_TOP - SAFE_BOTTOM);
  const w = Math.min(Math.max(needX, needY, w0), w0 * MAX_ZOOM_OUT);
  const h = w / scene.viewAspect;
  const cx = fitsX ? (bounds.x0 + bounds.x1) / 2 : axisCentre(sx, minX, maxX, w, w * SAFE_SIDE, w * SAFE_SIDE, bounds.x0, bounds.x1);
  const cy = fitsY ? (bounds.y0 + bounds.y1) / 2 : axisCentre(sy, minY, maxY, h, h * SAFE_TOP, h * SAFE_BOTTOM, bounds.y0, bounds.y1);
  const away: number[] = [];
  if (!scene.wraps) {
    for (const p of live) {
      if (p === local) continue;
      if (Math.abs(p.x - cx) > w / 2 || Math.abs(p.y - cy) > h / 2) away.push(p.id);
    }
  }
  qaView.cx = cx;
  qaView.cy = cy;
  qaView.w = w;
  qaView.h = h;
  qaView.aw = scene.arenaW;
  qaView.ah = scene.arenaH;
  qaView.bx0 = bounds.x0;
  qaView.by0 = bounds.y0;
  qaView.bx1 = bounds.x1;
  qaView.by1 = bounds.y1;
  qaView.tick = scene.tick;
  qaView.follow = local?.id ?? -1;
  qaView.away = away;
  return { cx, cy, w, h, away };
}

/** Live sprites: spectators, ghosts and dead players are not framed. */
function liveSprites(scene: Scene): PlayerRec[] {
  const out: PlayerRec[] = [];
  for (const p of scene.players) {
    if (p.team === TEAM_SPECTATOR || (p.flags & FLAG_GHOST) !== 0) continue;
    if (scene.scores.find((r) => r.id === p.id)?.alive) out.push(p);
  }
  return out;
}

/**
 * Centre on one axis for the view length `len`, with the group [lo, hi] inside the view (insets `a` on the
 * low side and `b` on the high side when they fit, else without insets, else the subject `l` alone), the
 * centre weighted halfway to the subject, and the view kept inside the playable bounds [blo, bhi] until the group leaves them.
 */
function axisCentre(l: number, lo: number, hi: number, len: number, a: number, b: number, blo: number, bhi: number): number {
  const pref = (l + (lo + hi) / 2) / 2;
  let c0 = hi - len / 2 + b;
  let c1 = lo + len / 2 - a;
  if (c0 > c1) {
    c0 = hi - len / 2;
    c1 = lo + len / 2;
  }
  if (c0 > c1) {
    c0 = l - len / 2 + a;
    c1 = l + len / 2 - b;
  }
  const p = Math.min(Math.max(pref, c0), c1);
  if (hi - lo > len) return p;
  // While the group is inside the bounds the view ends at their edge (no VOID past it). A player may go past them (a
  // blast zone): the view then moves on from where the edge held it, so it never jumps, and gains the inset ahead.
  const q = clampAxis(p, len, blo, bhi);
  const over = hi - (q + len / 2);
  if (over > 0) return Math.min(q + goAlong(over, b), lo + len / 2);
  const under = q - len / 2 - lo;
  if (under > 0) return Math.max(q - goAlong(under, a), hi - len / 2);
  return q;
}

/** How far the view moves for a player `d` past its held edge: as fast as the player at first, then up to `room` further. */
function goAlong(d: number, room: number): number {
  return d + (room * d * d) / (d * d + room * room);
}

/**
 * Backdrop camera (the main menu's clip). The GL view is the menu card itself, untilted: `box` is its rect in CSS px.
 * The card shows what a match shows: `view` is the match camera for the same frame (computeCamera), and the card has
 * the view's shape (the map's aspect), so the view fills it edge to edge. Nothing past the match view is drawn (E04: a
 * margin around the arena showed the walls' outside and read as zoomed out). An arena that fits the base view holds
 * still, as in a match. `fill` is the card's world rect, which the backdrop's background covers (no page colour, no
 * void). Also publishes the walls' extent and the live players' ids and world positions to the QA hook (qaView).
 */
export function backdropCamera(scene: Scene, box: { w: number; h: number }, view: Camera): Camera {
  // World units per CSS px: the larger of the view's ratios to the card, so the whole view fits on both axes.
  const k = Math.max(view.w / box.w, view.h / box.h);
  const w = box.w * k;
  const h = box.h * k;
  const { cx, cy } = view;
  const ext = backdropBounds(scene);
  // the drawn static extent (walls included) and the match view for the QA hook
  qaView.bx0 = ext.x0;
  qaView.by0 = ext.y0;
  qaView.bx1 = ext.x1;
  qaView.by1 = ext.y1;
  qaView.mw = view.w;
  qaView.mh = view.h;
  qaView.live = liveSprites(scene).map((p) => [p.id, p.x, p.y] as const);
  return {
    cx,
    cy,
    w,
    h,
    away: [],
    fill: { x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 },
  };
}

function clampAxis(c: number, view: number, lo: number, hi: number): number {
  if (hi - lo < view) return (lo + hi) / 2;
  return Math.min(Math.max(c, lo + view / 2), hi - view / 2);
}

/** A world-space rectangle. */
export interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
/**
 * The backdrop's bounds: the arena united with the map's static geometry (the frame's fixed extent), so static ground
 * that comes into view past the arena edge is drawn over the backdrop, never over page colour. Moving bodies,
 * projectiles, effects and aim lines are not in the extent.
 */
export function backdropBounds(scene: Scene): Bounds {
  // The fixed extent is infinite (min > max) when the map has no visible static body.
  const has = scene.fixedX0 <= scene.fixedX1 && scene.fixedY0 <= scene.fixedY1;
  return {
    x0: has ? Math.min(0, scene.fixedX0) : 0,
    y0: has ? Math.min(0, scene.fixedY0) : 0,
    x1: Math.max(0, scene.arenaW, has ? scene.fixedX1 : 0),
    y1: Math.max(0, scene.arenaH, has ? scene.fixedY1 : 0),
  };
}

/** Clip-space transform (sx, sy, ox, oy): clip = (x*sx + ox, y*sy + oy). */
export function worldXf(cam: Camera): [number, number, number, number] {
  return [2 / cam.w, -2 / cam.h, (-2 * cam.cx) / cam.w, (2 * cam.cy) / cam.h];
}

/** The original's rules for whom to follow, applied to this frame (repeating them for the same frame changes nothing). */
function updateWatch(scene: Scene): void {
  if (!autoWatch) {
    watchId = scene.localId;
    return;
  }
  // Your own body whenever it is there, or your spot while it is about to be. Joined or reloaded while out, and as a
  // spectator, the view starts on the first living player: there is nothing of yours to watch.
  const own = scene.localId;
  if (own >= 0 && (scene.players.some((p) => p.id === own) || (watchId < 0 && dueBack(scene, own)))) watchId = own;
  if (watchId < 0) watchId = scene.scores.find((r) => r.alive)?.id ?? -1;
  if (scene.players.some((p) => p.id === watchId)) {
    goneSince = -1;
    return;
  }
  if (goneSince < 0) goneSince = scene.tick;
  // Gone for the whole window (dead for good, or left): the lowest-id player there is, except once the match is over.
  const first = scene.players[0];
  if (first && scene.gameOver < 0 && scene.tick - goneSince >= WATCH_GONE_TICKS - 1) {
    watchId = first.id;
    goneSince = -1;
  }
}

/** Alive, or dead with a respawn coming. */
function dueBack(scene: Scene, id: number): boolean {
  const row = scene.scores.find((r) => r.id === id);
  return row !== undefined && (row.alive || (row.eliminated === 0 && row.respawn > 0));
}

/** The record the camera and HUD follow this frame, when it is in the game. */
export function findLocal(scene: Scene): PlayerRec | undefined {
  updateWatch(scene);
  return scene.players.find((p) => p.id === watchId);
}

/** The followed player's score row while it has a claimed spawn: dead and about to respawn. */
export function claimedSpawn(scene: Scene): ScoreRow | undefined {
  const row = scene.scores.find((r) => r.id === watchId);
  return row && Number.isFinite(row.spawnX) && Number.isFinite(row.spawnY) ? row : undefined;
}

/** Follow the player `step` places along (+1 next, -1 previous), wrapping. */
export function cycleSpectate(scene: Scene, step: number): void {
  const ids = scene.players.filter((p) => p.team !== TEAM_SPECTATOR).map((p) => p.id);
  if (ids.length === 0) return;
  const at = ids.indexOf(watchId);
  const next = at < 0 ? (step < 0 ? ids.length - 1 : 0) : (at + step + ids.length) % ids.length;
  watchId = ids[next] ?? -1;
  goneSince = -1;
}

/** Player id the camera follows; -1 none. */
export function watchedId(): number {
  return watchId;
}

/** Your own player in a game you play: not spectating, not a replay or clip, and alive or a ghost. */
export function ownPlayer(scene: Scene): PlayerRec | undefined {
  if (scene.replay || scene.localId < 0) return undefined;
  return scene.players.find((p) => p.id === scene.localId);
}

/** Size of the corner stage map and its gap from the view's edges, as fractions of the view. */
const STAGE_MAP_SIZE = 0.26;
const STAGE_MAP_GAP = 0.015;
/** Room the stage map keeps around the arena, as a fraction of its larger side. */
const STAGE_MAP_MARGIN = 0.08;

/** The corner stage map: its rect as fractions of the view and the camera it is drawn with. */
export interface StageMap {
  x: number;
  y: number;
  w: number;
  h: number;
  cam: Camera;
}

/**
 * The stage map of this frame, while its setting is on and your own player is outside the arena: the whole arena and
 * you, in the view's shape, in the bottom corner away from your side.
 */
export function stageMap(scene: Scene, view: Camera): StageMap | null {
  if (!prefs.value.stageMap) return null;
  const p = ownPlayer(scene);
  if (!p || (p.x >= 0 && p.x <= scene.arenaW && p.y >= 0 && p.y <= scene.arenaH)) return null;
  const margin = STAGE_MAP_MARGIN * Math.max(scene.arenaW, scene.arenaH);
  const x0 = Math.min(-margin, p.x - p.size);
  const x1 = Math.max(scene.arenaW + margin, p.x + p.size);
  const y0 = Math.min(-margin, p.y - p.size);
  const y1 = Math.max(scene.arenaH + margin, p.y + p.size);
  const aspect = view.w / view.h;
  const w = Math.max(x1 - x0, (y1 - y0) * aspect);
  return {
    x: p.x < scene.arenaW / 2 ? 1 - STAGE_MAP_GAP - STAGE_MAP_SIZE : STAGE_MAP_GAP,
    y: 1 - STAGE_MAP_GAP - STAGE_MAP_SIZE,
    w: STAGE_MAP_SIZE,
    h: STAGE_MAP_SIZE,
    cam: { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w, h: w / aspect, away: [] },
  };
}
