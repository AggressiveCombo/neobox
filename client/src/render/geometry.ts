// CPU geometry shared by every backend. One interleaved vertex format:
// position f32 x, f32 y, then colour u8 r, g, b, a (12 bytes: float32x2 + unorm8x4).
// Vertices are built into reused typed arrays that grow by doubling and never
// shrink, so steady-state frames allocate nothing here.

import type { PlayerRec, Scene } from "../frame";
import { FLAG_BAT, FLAG_FROZEN, FLAG_GHOST, FLAG_LOCAL } from "../frame";
import { backdropBounds, claimedSpawn, stageMap, type Bounds, type Camera, type StageMap } from "../camera";
import { TEAM_BLUE, TEAM_FFA, TEAM_RED, TEAM_SPECTATOR } from "../protocol";
import { prefs, type Palette } from "../prefs";
import { BIT } from "../input";
import { lookGrid, patternRects, type Look } from "../looks";

/** Bytes per vertex. */
export const VERTEX_BYTES = 12;
/** Colour outside the arena inside the view, and the clear colour: the letterbox ink (#0a0a0a) in both themes. */
export const VOID_RGB = [10 / 255, 10 / 255, 10 / 255, 1] as const;
const WORDS_PER_VERTEX = 3;
const INITIAL_CAPACITY = 1024;
const BACKGROUND_VERTICES = 18;
/** Body (6), launcher (90), egg (6) and highlight ring (24). */
const PLAYER_MAX_VERTICES = 126;
/** A pattern's most quads: one per cell of its 8x8 grid. */
const PATTERN_MAX_VERTICES = 384;
/** How much lighter (positive) or darker than the block's own colour each ink is where only shades of it may show. */
const SHADES = [0, 0.22, -0.35, 0.42];

/** Clip transform (sx, sy, ox, oy): clip = (x*sx + ox, y*sy + oy). */
export type Xf = [number, number, number, number];

/** The stage map's rect in a target of `width` x `height` (pixels), from the top left. */
export function mapRect(map: StageMap, width: number, height: number): [number, number, number, number] {
  return [Math.round(map.x * width), Math.round(map.y * height), Math.round(map.w * width), Math.round(map.h * height)];
}

/** Vertex range of one draw call. */
export interface Span {
  first: number;
  count: number;
}

/** Team and FFA colours per palette pref (FFA is indexed by player id). Each colour-blind palette is checked under its own
 *  deficiency (RUBRIC D06 cvd.minDeltaE >= 15): team pairs and FFA sets keep CIEDE2000 >= 15 after the Machado 2009 simulation. */
export const PALETTES: Record<Palette, { red: number; blue: number; ffa: readonly number[] }> = {
  default: { red: 0xd44234, blue: 0x347bd4, ffa: [0xf9fc91, 0x33658a, 0xe34a6f, 0x3acf60, 0xbc56d5, 0xeea210] },
  deuteranopia: { red: 0xf85800, blue: 0x0860a0, ffa: [0x706060, 0x0050e0, 0x108030, 0x0090e0, 0x407080, 0xf06020, 0x20a090, 0xf05080] },
  protanopia: { red: 0xc00800, blue: 0x1090f0, ffa: [0x30a000, 0xa000e0, 0x609070, 0x1090f0, 0xb02060, 0x307010, 0xc00030, 0x208090] },
  tritanopia: { red: 0xfcd4d8, blue: 0x98e8fc, ffa: [0xccacf4, 0x80f4f0, 0xf0d87c, 0xf498e8, 0xf8fcd4, 0xb4b4f4, 0xb8c40c, 0xb4e438] },
};
/** WCAG relative luminance of an 0xRRGGBB colour. */
export function relLuminance(rgb: number): number {
  const lin = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((rgb >> 16) & 255) + 0.7152 * lin((rgb >> 8) & 255) + 0.0722 * lin(rgb & 255);
}
/** Edge-chip swatches darker than this relative luminance get a white ring; lighter colours already meet 3:1 on the panel. */
export const AWAY_RING_BELOW_LUM = 0.25;

const ICE_RGB = 0xbfe9ff;
const WHITE_RGB = 0xffffff;
const GHOST_ALPHA = 0.35;
const FROZEN_MIX = 0.5;
/** Launcher and egg aim lines, and the countdown outline: the original's light grey, half-opaque lines. */
const LINE_RGB = 0xdddddd;
const LINE_ALPHA = 0.5;
const LINE_WIDTH = 0.03;
const LAUNCHER_RED_RGB = 0x8c2020;
/** Launcher in player sides: pivot, dashes, hub, fade-in length in charge frames, and egg reach. */
const LAUNCHER_PIVOT_X = 0.11;
const LAUNCHER_PIVOT_Y = 0.12;
const LAUNCHER_FADE_FRAMES = 6;
const DASH_COUNT = 6;
const DASH_PERIOD = 0.3;
const DASH_LENGTH = 0.15;
const HUB_X = 0.625;
const HUB_RADIUS = 0.0475;
const HUB_SIDES = 12;
const EGG_REACH = 4;
/** Countdown outline stroke, and the keys that light it (the original's push, rocket, bat and grab). */
const HIGHLIGHT_STROKE = 0.08;
const HIGHLIGHT_KEYS = BIT.PUSH | BIT.ROCKET | BIT.BAT | BIT.GRAB;
/** Spawn preview: alpha and the vertices of its square. */
const SPAWN_ALPHA = 0.6;
const SPAWN_VERTICES = 6;

/** Backing-store size for a device-pixel request, scaled by the renderScale pref. */
export function scaledSize(widthPx: number, heightPx: number): [number, number] {
  const s = prefs.value.renderScale;
  return [Math.max(1, Math.round(widthPx * s)), Math.max(1, Math.round(heightPx * s))];
}

/** Colours the room gave its players (id to 0xRRGGBB); used for FFA players on the default palette. */
let playerColours = new Map<number, number>();

/** What a player's block shows besides its own colour: the second colour and [x0, y0, x1, y1, ink] per rectangle,
 *  in cells of the 8x8 grid. */
export interface PlayerPattern {
  color2: number;
  rects: readonly number[];
}
let playerPatterns = new Map<number, PlayerPattern>();
/** `playerColourWords` until the colours, looks or palette change. */
let colourWords: { palette: Palette; words: Uint32Array } | null = null;

/** Replace the room's player colours; players without one keep the palette colour. */
export function setPlayerColors(colours: ReadonlyMap<number, number>): void {
  playerColours = new Map(colours);
  colourWords = null;
}

/** Replace the room's player looks; a look that draws a plain block gives no pattern. */
export function setPlayerLooks(looks: ReadonlyMap<number, Look>): void {
  playerPatterns = new Map();
  for (const [id, look] of looks) {
    const inks = lookGrid(look);
    if (inks) playerPatterns.set(id, { color2: look.color2, rects: patternRects(inks) });
  }
  colourWords = null;
}

export const playerPattern = (id: number): PlayerPattern | undefined => playerPatterns.get(id);

/** Whether a block of `team` shows only shades of its colour: in team modes and with colour-blind palettes, so the
 *  side a player is on stays plain to see. */
export const inkShaded = (team: number): boolean => team !== TEAM_FFA || prefs.value.palette !== "default";

/** The colour of `ink` on a block of colour `base`. */
export function inkRgb(ink: number, base: number, color2: number, shaded: boolean): number {
  if (ink === 0) return base;
  if (shaded) return mixRgb(base, SHADES[ink] < 0 ? 0 : 0xffffff, Math.abs(SHADES[ink]));
  return ink === 1 ? color2 : ink === 2 ? 0x141414 : 0xf4f4f4;
}

/** Team colour (red, blue) or the per-id FFA colour, from the palette pref, as 0xRRGGBB. */
export function playerRgb(team: number, id: number): number {
  const c = PALETTES[prefs.value.palette];
  if (team === TEAM_RED) return c.red;
  if (team === TEAM_BLUE) return c.blue;
  if (team === TEAM_FFA && prefs.value.palette === "default") {
    const own = playerColours.get(id);
    if (own !== undefined) return own;
  }
  return c.ffa[id % c.ffa.length];
}
/** QA hook (like __qaCam): the client's colour for a player, so instruments can check the frame's corpse colour against it. */
Object.assign(globalThis, { __qaPlayerRgb: playerRgb });

/** The colours `playerRgb` draws players with, as the words `nb_set_colours` reads (see `PlayerColours::from_words`): red, blue,
 *  the FFA palette (count, colours), the room's colours (count, id and colour pairs; default palette only), then the
 *  patterns. The same array until something changes. */
export function playerColourWords(): Uint32Array {
  const palette = prefs.value.palette;
  if (colourWords?.palette === palette) return colourWords.words;
  const c = PALETTES[palette];
  const room = palette === "default" ? [...playerColours] : [];
  const words = [c.red, c.blue, c.ffa.length, ...c.ffa, room.length];
  for (const [id, rgb] of room) words.push(id, rgb);
  words.push(playerPatterns.size);
  for (const [id, { color2, rects }] of playerPatterns) {
    const count = words.push(id, 0) - 1;
    for (let i = 0; i < rects.length; i += 5) {
      const ink = rects[i + 4];
      if (ink === 0) continue;
      words.push(
        rects[i] | (rects[i + 1] << 4) | (rects[i + 2] << 8) | (rects[i + 3] << 12),
        inkRgb(ink, playerRgb(TEAM_FFA, id), color2, inkShaded(TEAM_FFA)),
        inkRgb(ink, c.red, color2, true),
        inkRgb(ink, c.blue, color2, true),
      );
      words[count]++;
    }
  }
  colourWords = { palette, words: new Uint32Array(words) };
  return colourWords.words;
}

/** Linear blend of two 0xRRGGBB colours. */
export function mixRgb(a: number, b: number, t: number): number {
  return (mixChannel(a, b, 16, t) << 16) | (mixChannel(a, b, 8, t) << 8) | mixChannel(a, b, 0, t);
}

function mixChannel(a: number, b: number, shift: number, t: number): number {
  const x = (a >>> shift) & 0xff;
  const y = (b >>> shift) & 0xff;
  return Math.round(x + (y - x) * t);
}

/** Pack 0xRRGGBB and alpha (0..1) into the u32 colour word whose bytes are R, G, B, A. */
export function packRgba(rgb: number, alpha: number): number {
  const r = (rgb >>> 16) & 0xff;
  const g = (rgb >>> 8) & 0xff;
  const b = rgb & 0xff;
  const a = Math.round(alpha * 255);
  return ((r | (g << 8) | (b << 16) | (a << 24)) >>> 0);
}

/** CSS hex colour for 0xRRGGBB. */
export function cssHex(rgb: number): string {
  return `#${rgb.toString(16).padStart(6, "0")}`;
}

function bodyRgb(flags: number, rgb: number): number {
  let c = rgb;
  if ((flags & FLAG_FROZEN) !== 0) c = mixRgb(c, ICE_RGB, FROZEN_MIX);
  let lift = 0;
  if ((flags & FLAG_BAT) !== 0) lift += 0.15;
  return mixRgb(c, WHITE_RGB, Math.min(lift, 0.5));
}

/** Scratch output of poseAt, reused so mapping a vertex allocates nothing. */
const at = { x: 0, y: 0 };
/** Current local-to-world transform: origin, rotation, y-flip, pivot and scale (the original's pixi pose). */
const pose = { ox: 0, oy: 0, co: 1, si: 0, flip: 1, px: 0, py: 0, sc: 1 };

/** Set `pose`; angle in radians, flip -1 mirrors y before rotating, pivot and scale in player sides. */
function setPose(ox: number, oy: number, angle: number, flip: number, px: number, py: number, sc: number): void {
  pose.ox = ox;
  pose.oy = oy;
  pose.co = Math.cos(angle);
  pose.si = Math.sin(angle);
  pose.flip = flip;
  pose.px = px;
  pose.py = py;
  pose.sc = sc;
}

/** Map local (lx, ly), in player sides, into `at`: translate by -pivot, scale, flip y, rotate, translate. */
function poseAt(lx: number, ly: number): void {
  const a = (lx - pose.px) * pose.sc;
  const b = pose.flip * (ly - pose.py) * pose.sc;
  at.x = pose.ox + a * pose.co - b * pose.si;
  at.y = pose.oy + a * pose.si + b * pose.co;
}

/** The original's easing (`us`): a + b * easeOutBack over x in [0, c]; overshoots past a + b. */
function ease(x: number, a: number, b: number, c: number): number {
  const t = x / c - 1;
  return a + b * (t * t * ((1.70158 + 1) * t + 1.70158) + 1);
}

export class Geometry {
  private f32 = new Float32Array(0);
  private u32 = new Uint32Array(0);
  /** Capacity in vertices. */
  private capacity = 0;
  /** Vertices written by the current build(). */
  private used = 0;

  readonly background: Span = { first: 0, count: 0 };
  readonly world: Span = { first: 0, count: 0 };
  readonly players: Span = { first: 0, count: 0 };
  /** The stage map's backdrop; it shows the world and player spans again under its own camera. */
  readonly mapBackground: Span = { first: 0, count: 0 };
  /** The stage map of the current frame, or none. */
  map: StageMap | null = null;

  /** Word view of the vertex store; the first `wordCount` words are the current frame. Valid until the next build(). */
  get words(): Uint32Array {
    return this.u32;
  }

  /** Number of 32-bit words in the current frame (3 per vertex). */
  get wordCount(): number {
    return this.used * WORDS_PER_VERTEX;
  }

  /** Rebuild every vertex for `scene` seen by `cam`. Reads scene.view fresh; keeps no views of the frame buffer. */
  build(scene: Scene, cam: Camera): void {
    this.used = 0;
    // The backdrop covers the arena united with the map geometry, and past it what `cam.fill` asks for.
    const b = backdropBounds(scene);
    const fill = cam.fill;
    if (fill) {
      b.x0 = Math.min(b.x0, fill.x0);
      b.y0 = Math.min(b.y0, fill.y0);
      b.x1 = Math.max(b.x1, fill.x1);
      b.y1 = Math.max(b.y1, fill.y1);
    }
    this.putBackground(this.background, scene, cam, scene.bgParallax, b);
    this.copyWorld(scene);
    this.shiftParallax(scene, cam);
    this.putPlayers(scene);
    this.map = stageMap(scene, cam);
    if (this.map) {
      const m = this.map.cam;
      this.putBackground(this.mapBackground, scene, m, 0, { x0: m.cx - m.w / 2, y0: m.cy - m.h / 2, x1: m.cx + m.w / 2, y1: m.cy + m.h / 2 });
    }
  }

  /**
   * The original's backdrop into `span`: a gradient the size of view + (1 - p) x (arena - view), placed at p times the
   * view's top left (background parallax p: 0 covers the arena, 1 stays on screen), with its edge colours over the rest
   * of `b`.
   */
  private putBackground(span: Span, scene: Scene, cam: Camera, p: number, b: Bounds): void {
    this.reserve(BACKGROUND_VERTICES);
    const top = packRgba(scene.bgTop, 1);
    const bottom = packRgba(scene.bgBottom, 1);
    const x0 = p * (cam.cx - cam.w / 2);
    const y0 = p * (cam.cy - cam.h / 2);
    const x1 = x0 + cam.w + (1 - p) * (scene.arenaW - cam.w);
    const y1 = y0 + cam.h + (1 - p) * (scene.arenaH - cam.h);
    const left = Math.min(b.x0, x0);
    const right = Math.max(b.x1, x1);
    span.first = this.used;
    this.putBand(left, Math.min(b.y0, y0), right, y0, top, top);
    this.putBand(left, y0, right, y1, top, bottom);
    this.putBand(left, y1, right, Math.max(b.y1, y1), bottom, bottom);
    span.count = BACKGROUND_VERTICES;
  }

  /** Scenery with parallax `p` moves with the view: each vertex of its spans by the camera centre times `p`. */
  private shiftParallax(scene: Scene, cam: Camera): void {
    const f = this.f32;
    for (const span of scene.parallax) {
      const dx = cam.cx * span.p;
      const dy = cam.cy * span.p;
      const end = (this.world.first + Math.min(span.first + span.count, this.world.count)) * WORDS_PER_VERTEX;
      for (let w = (this.world.first + span.first) * WORDS_PER_VERTEX; w < end; w += WORDS_PER_VERTEX) {
        f[w] += dx;
        f[w + 1] += dy;
      }
    }
  }

  /** Quad over x0..x1 and y0..y1: colour c0 along the y0 edge, c1 along the y1 edge. */
  private putBand(x0: number, y0: number, x1: number, y1: number, c0: number, c1: number): void {
    this.put(x0, y0, c0);
    this.put(x1, y0, c0);
    this.put(x1, y1, c1);
    this.put(x0, y0, c0);
    this.put(x1, y1, c1);
    this.put(x0, y1, c1);
  }

  /** Bitwise copy of the engine's world vertices (x f32, y f32, colour u32). */
  private copyWorld(scene: Scene): void {
    const src = scene.view.u32;
    const available = Math.floor((src.length - scene.worldOffset) / WORDS_PER_VERTEX);
    const count = Math.max(0, Math.min(scene.worldCount, available));
    this.reserve(count);
    const words = count * WORDS_PER_VERTEX;
    const dst = this.u32;
    const to = this.used * WORDS_PER_VERTEX;
    for (let i = 0; i < words; i++) dst[to + i] = src[scene.worldOffset + i];
    this.world.first = this.used;
    this.world.count = count;
    this.used += count;
  }

  private putPlayers(scene: Scene): void {
    const players = scene.players;
    const perPlayer = PLAYER_MAX_VERTICES + (playerPatterns.size > 0 ? PATTERN_MAX_VERTICES : 0);
    this.reserve(players.length * perPlayer + SPAWN_VERTICES + PATTERN_MAX_VERTICES);
    this.players.first = this.used;
    this.putSpawn(scene);
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (p.team !== TEAM_SPECTATOR) this.putPlayer(scene, p);
    }
    this.players.count = this.used - this.players.first;
  }

  private putPlayer(scene: Scene, p: PlayerRec): void {
    const rgb = playerRgb(p.team, p.id);
    const pattern = playerPatterns.get(p.id);
    const ghost = (p.flags & FLAG_GHOST) !== 0;
    // a see-through block takes its whole pattern instead of a body under it, so no cell is drawn twice
    if (!pattern || !ghost) this.putBody(p, rgb);
    if (pattern) {
      setPose(p.x, p.y, p.angle, 1, 0, 0, p.size);
      this.putCells(pattern, rgb, p.team, p.flags, ghost ? GHOST_ALPHA : 1, ghost);
    }
    // The launcher and egg aim are drawn over the body, as the original's are (its bar crosses the body).
    this.putLauncher(p);
    this.putEgg(p);
    if ((p.flags & FLAG_LOCAL) !== 0 && scene.intro > -1 && (scene.localKeys & HIGHLIGHT_KEYS) !== 0) this.putHighlight(p);
  }

  /**
   * The original's launcher, in its own frame: a dashed rail, a red hub and two grey blocks, pivoted
   * near the back and turned to the aim. Idle (charge -1) it is hidden; a fresh charge fades it in while
   * it rises from below the body.
   */
  private putLauncher(p: PlayerRec): void {
    if (p.rocketCharge < 0) return;
    const s = p.size;
    let yoff = 0;
    let alpha = 1;
    if (p.rocketCharge < LAUNCHER_FADE_FRAMES) {
      alpha = Math.min(1, Math.max(0, ease(p.rocketCharge, 0.2, 1, LAUNCHER_FADE_FRAMES)));
      yoff = ease(p.rocketCharge, -0.7 * s, 0.7 * s, LAUNCHER_FADE_FRAMES);
    }
    const flip = Math.abs(p.rocketRot) < Math.PI / 2 ? 1 : -1;
    setPose(p.x, p.y + yoff, p.rocketRot, flip, LAUNCHER_PIVOT_X, LAUNCHER_PIVOT_Y, s);
    const line = packRgba(LINE_RGB, LINE_ALPHA * alpha);
    const grey = packRgba(LINE_RGB, alpha);
    for (let k = 0; k < DASH_COUNT; k++) {
      const x0 = k * DASH_PERIOD;
      this.rectLocal(x0, -LINE_WIDTH / 2, x0 + DASH_LENGTH, LINE_WIDTH / 2, line);
    }
    const red = packRgba(LAUNCHER_RED_RGB, alpha);
    for (let i = 0; i < HUB_SIDES; i++) {
      const a0 = (2 * Math.PI * i) / HUB_SIDES;
      const a1 = (2 * Math.PI * (i + 1)) / HUB_SIDES;
      this.triLocal(
        HUB_X,
        0,
        HUB_X + HUB_RADIUS * Math.cos(a0),
        HUB_RADIUS * Math.sin(a0),
        HUB_X + HUB_RADIUS * Math.cos(a1),
        HUB_RADIUS * Math.sin(a1),
        red,
      );
    }
    this.rectLocal(-0.625, -0.095, 0.625, 0.095, grey);
    this.rectLocal(-0.625, -0.125, -0.525, 0.125, grey);
    this.rectLocal(0.15625, 0, 0.22625, 0.15, grey);
  }

  /** The egg aim line: from the centre along the egg aim, its length following the charge. */
  private putEgg(p: PlayerRec): void {
    if (p.eggCharge <= 0) return;
    setPose(p.x, p.y, p.eggAim, 1, 0, 0, p.size);
    this.rectLocal(0, -LINE_WIDTH / 2, EGG_REACH * p.eggCharge, LINE_WIDTH / 2, packRgba(LINE_RGB, LINE_ALPHA));
  }

  /** Countdown outline on the local body, drawn while the intro runs and a fire key is held. */
  private putHighlight(p: PlayerRec): void {
    setPose(p.x, p.y, p.angle, 1, 0, 0, p.size);
    const outer = 0.5 + HIGHLIGHT_STROKE / 2;
    const inner = 0.5 - HIGHLIGHT_STROKE / 2;
    const c = packRgba(LINE_RGB, 1);
    this.rectLocal(-outer, -outer, outer, -inner, c);
    this.rectLocal(-outer, inner, outer, outer, c);
    this.rectLocal(-outer, -inner, -inner, inner, c);
    this.rectLocal(inner, -inner, outer, inner, c);
  }

  /** Rectangle [x0, x1] x [y0, y1] in the current pose. */
  private rectLocal(x0: number, y0: number, x1: number, y1: number, colour: number): void {
    this.quadLocal(x0, y0, x1, y0, x1, y1, x0, y1, colour);
  }

  /** Quad with corners in order, in the current pose. */
  private quadLocal(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, colour: number): void {
    poseAt(x0, y0);
    const ax = at.x;
    const ay = at.y;
    poseAt(x1, y1);
    const bx = at.x;
    const by = at.y;
    poseAt(x2, y2);
    const cx = at.x;
    const cy = at.y;
    poseAt(x3, y3);
    const dx = at.x;
    const dy = at.y;
    this.put(ax, ay, colour);
    this.put(bx, by, colour);
    this.put(cx, cy, colour);
    this.put(ax, ay, colour);
    this.put(cx, cy, colour);
    this.put(dx, dy, colour);
  }

  /** Triangle in the current pose. */
  private triLocal(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, colour: number): void {
    poseAt(x0, y0);
    const ax = at.x;
    const ay = at.y;
    poseAt(x1, y1);
    const bx = at.x;
    const by = at.y;
    poseAt(x2, y2);
    this.put(ax, ay, colour);
    this.put(bx, by, colour);
    this.put(at.x, at.y, colour);
  }

  /** A block's pattern in the current pose; the main colour's cells only with `whole`, where no body is under them. */
  private putCells(pattern: PlayerPattern, rgb: number, team: number, flags: number, alpha: number, whole: boolean): void {
    const shaded = inkShaded(team);
    const r = pattern.rects;
    for (let i = 0; i < r.length; i += 5) {
      const ink = r[i + 4];
      if (ink === 0 && !whole) continue;
      const colour = packRgba(bodyRgb(flags, inkRgb(ink, rgb, pattern.color2, shaded)), alpha);
      this.rectLocal(r[i] / 8 - 0.5, r[i + 1] / 8 - 0.5, r[i + 2] / 8 - 0.5, r[i + 3] / 8 - 0.5, colour);
    }
  }

  /** Square of side `size` centred on the player, rotated by `angle`. */
  private putBody(p: PlayerRec, rgb: number): void {
    const colour = packRgba(bodyRgb(p.flags, rgb), (p.flags & FLAG_GHOST) !== 0 ? GHOST_ALPHA : 1);
    const h = p.size / 2;
    const co = Math.cos(p.angle);
    const si = Math.sin(p.angle);
    const x = p.x;
    const y = p.y;
    // Corner (lx, ly) maps to (x + lx*co - ly*si, y + lx*si + ly*co).
    const ax = x - h * co + h * si;
    const ay = y - h * si - h * co;
    const bx = x + h * co + h * si;
    const by = y + h * si - h * co;
    const cx = x + h * co - h * si;
    const cy = y + h * si + h * co;
    const dx = x - h * co - h * si;
    const dy = y - h * si + h * co;
    this.put(ax, ay, colour);
    this.put(bx, by, colour);
    this.put(cx, cy, colour);
    this.put(ax, ay, colour);
    this.put(cx, cy, colour);
    this.put(dx, dy, colour);
  }

  /**
   * The original's spawn preview: a square of the player's size on the followed player's claimed
   * spawn, drawn under the bodies and blinking on the wall clock (shown for the first half of each 100 ms).
   */
  private putSpawn(scene: Scene): void {
    const row = claimedSpawn(scene);
    if (!row || Date.now() % 100 >= 50) return;
    const h = scene.playerSize / 2;
    const x = row.spawnX;
    const y = row.spawnY;
    const rgb = playerRgb(row.team, row.id);
    const pattern = playerPatterns.get(row.id);
    if (pattern) {
      setPose(x, y, 0, 1, 0, 0, scene.playerSize);
      this.putCells(pattern, rgb, row.team, 0, SPAWN_ALPHA, true);
      return;
    }
    const colour = packRgba(rgb, SPAWN_ALPHA);
    this.put(x - h, y - h, colour);
    this.put(x + h, y - h, colour);
    this.put(x + h, y + h, colour);
    this.put(x - h, y - h, colour);
    this.put(x + h, y + h, colour);
    this.put(x - h, y + h, colour);
  }

  /** Grow the store (doubling) so `extra` more vertices fit. Keeps the vertices written so far. */
  private reserve(extra: number): void {
    const need = this.used + extra;
    if (need <= this.capacity) return;
    let capacity = Math.max(this.capacity * 2, INITIAL_CAPACITY);
    while (capacity < need) capacity *= 2;
    const buffer = new ArrayBuffer(capacity * VERTEX_BYTES);
    const u32 = new Uint32Array(buffer);
    u32.set(this.u32.subarray(0, this.used * WORDS_PER_VERTEX));
    this.f32 = new Float32Array(buffer);
    this.u32 = u32;
    this.capacity = capacity;
  }

  /** Append one vertex. Callers reserve capacity first. */
  private put(x: number, y: number, colour: number): void {
    const w = this.used * WORDS_PER_VERTEX;
    this.f32[w] = x;
    this.f32[w + 1] = y;
    this.u32[w + 2] = colour;
    this.used++;
  }
}
