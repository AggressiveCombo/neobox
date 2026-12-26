// Canvas2D overlay above the renderer canvas: player names (each with its
// stamina bar), the out-of-view bubble and stage map markers, intro countdown,
// round/match banners, the local player's kill line, the kill feed and the
// objective bar. Drawn in CSS pixels; resize() takes device pixels.

import type { Camera, ViewRect } from "../camera";
import { findLocal, ownPlayer, stageMap, worldXf } from "../camera";
import type { PlayerRec, Scene } from "../frame";
import { FLAG_AIR_JUMP, FLAG_FROZEN, FLAG_GHOST, FLAG_LOCAL, HIT_KIND_PLAYER, zoneLetter } from "../frame";
import { TEAM_BLUE, TEAM_FFA, TEAM_RED, TEAM_SPECTATOR, isTeamMode } from "../protocol";
import { reducedMotion } from "../ui/a11y";
import { dressed } from "../ui/season";
import { AWAY_RING_BELOW_LUM, cssHex, mapRect, playerRgb, relLuminance } from "./geometry";

/** Text styles, weight and size; the family is the page's (`--font`, which the readable-font setting changes). */
const FONT_SPECS = {
  name: "500 12px",
  localName: "700 13px",
  intro: "700 72px",
  bannerTitle: "700 22px",
  bannerSub: "500 13px",
  cardLower: "700 110px",
  cardUpper: "600 90px",
  bar: "500 11.5px",
  personal: "700 15px",
  feed: "600 12px",
} as const;
type Fonts = Record<keyof typeof FONT_SPECS, string>;
/** Countdown numbers: start this many times their size and settle over INTRO_IN_S seconds. */
const INTRO_FROM = 1.35;
const INTRO_IN_S = 0.25;
/** Winner card: a 35% black veil, #dddddd text, a 130 px box with a 10 px border (CSS content-box), rotated -28 degrees. */
const CARD_VEIL = "rgba(0, 0, 0, 0.35)";
const CARD_TEXT = "#dddddd";
const CARD_BOX = 130;
const CARD_BORDER = 10;
const CARD_ANGLE = (-28 * Math.PI) / 180;
/** A view smaller than this draws the whole card scaled down to it. */
const CARD_FIT_W = 730;
const CARD_FIT_H = 500;
/** The card waits CARD_DELAY_S after the round ends, fades in over CARD_FADE_S, then slides in over CARD_SLIDE_S after CARD_SLIDE_DELAY_S. */
const CARD_DELAY_S = 0.5;
const CARD_FADE_S = 0.3;
const CARD_SLIDE_DELAY_S = 0.2;
const CARD_SLIDE_S = 0.6;
const OUTLINE = "rgba(0, 0, 0, 0.7)";
const PANEL = "rgba(0, 0, 0, 0.5)";
const TEXT = "#ffffff";
/** Stamina bar on every name label: the original's green fill on a black track, one CSS px tall like the label's fixed-size text. */
const STAMINA_FILL = "#34ba56";
const STAMINA_TRACK = "#000000";
const STAMINA_H = 1; // CSS px
/** Damage bar: black border (CSS px, centred on the body) and the white fill inside its 1 px rim. */
const BAR_BORDER_W = 32;
const BAR_BORDER_H = 6;
const BAR_FILL_W = 30;
const BAR_FILL_H = 4;
/** Turret: range ring (1 CSS px, white at 10%) and health bar, its top edge TURRET_BAR_TOP CSS px above the centre. */
const TURRET_RING = "rgba(255,255,255,0.1)";
const TURRET_BAR_TOP = 30;
const TURRET_BORDER_W = 42;
const TURRET_BORDER_H = 7;
const TURRET_FILL_W = 40;
const TURRET_FILL_H = 5;
/** Local kill line: top edge and height, CSS px (under the objective bar). */
const PERSONAL_TOP = 26;
const PERSONAL_H = 22;
/** Kill feed, top right: top edge, row height and gap. */
const FEED_TOP = 30;
const FEED_ROW_H = 18;
const FEED_GAP = 2;
/** Kill feed: lifetime in ms and the number of rows kept. A short view shows fewer, one per FEED_VIEW_PER_ROW px. */
const FEED_MS = 4000;
const FEED_MAX = 4;
const FEED_MIN = 2;
const FEED_VIEW_PER_ROW = 100;
/** Bat hit flash (ring around the hit player): lifetime in ms. */
const HIT_FLASH_MS = 160;
/** Objective bar: compact height, and its width limits (CSS px). */
const OBJECTIVE_H = 20;
const OBJECTIVE_MIN_W = 110;
const OBJECTIVE_MAX_W = 320;
/** Objective bar: translucent HUD chip ink, the progress rule in the accent blue (lifted for the ink ground) and its height. */
const CHIP = "rgba(10, 10, 10, 0.52)";
const PROGRESS = "#3d94ff";
const RULE_H = 2;
/** Objective bar: its row sits this far below the view's top edge; it keeps CHIP_GAP from reserved bars. */
const BAR_ROW_INSET = 2;
const CHIP_GAP = 6;
/** Edge indicators (off-screen opponents): inset of the arrow from the view edge, arrow length, chip height, padding and gap. */
const AWAY_EDGE = 16;
const AWAY_ARROW = 9;
const AWAY_CHIP_H = 18;
const AWAY_CHIP_PAD = 5;
const AWAY_CHIP_GAP = 4;
/** Name chip: the player colour is a 6 px swatch on the panel (a non-text mark); the name is white. */
const AWAY_SWATCH = 6;
/** One drawn edge chip, in window CSS px (QA hook). */
interface AwayChip { id: number; x: number; y: number; w: number; h: number }
/** Name box, as the original's: 60% black, 18 CSS px tall, 3 px above the body, 3 px padding each side; white 80% text, no outline. */
const NAME_BOX_H = 18;
const NAME_BOX_GAP = 3;
const NAME_BOX_PAD = 3;
const NAME_BOX_FILL = "rgba(0, 0, 0, 0.6)";
const NAME_TEXT = "rgba(255, 255, 255, 0.8)";
/** Name labels: px gap between neighbouring labels. */
const NAME_GAP = 2;
/** The followed player's marker (the original's jump emblem) above the box: tip gap in CSS px, height and half width in player sides, and its 1 px outline. */
const MARKER_GAP = 4; // box top to marker tip, CSS px (the original: about 4 device rows)
const MARKER_HEIGHT = 0.38; // of the body side
const MARKER_HALF_WIDTH = 0.31; // of the body side
/** The original's marker fill by body state (client bundle, marker draw): frozen blue, air jump ready yellow, air jump spent grey. */
const MARKER_FROZEN_FILL = "#6b8aff";
const MARKER_READY_FILL = "#ffd440";
const MARKER_SPENT_FILL = "#bbbbbb";
function markerFill(flags: number): string {
  if ((flags & FLAG_FROZEN) !== 0) return MARKER_FROZEN_FILL;
  return (flags & FLAG_AIR_JUMP) !== 0 ? MARKER_READY_FILL : MARKER_SPENT_FILL;
}
const MARKER_OUTLINE = "#000222";
/** Christmas: the hat on the left corner of a name box, CSS px. It stays off the body, whose shape and place matter. */
const HAT_W = 26;
const HAT_H = 22;
/** The middle of its brim in the hat's picture. */
const HAT_X = 16;
const HAT_Y = 16;
/** How far the brim's middle is over the box: the stamina bar on the box's top row stays whole, with a gap above it. */
const HAT_LIFT = 3;
/** How far the brim reaches in over the box, at most this share of a short name's box. */
const HAT_REACH = 7;
const HAT_SHARE = 0.3;
const HAT_RED = "#e8202f";
const HAT_BLUE = "#0a7cf0";
/** Out-of-view bubble of your own player: radius, gap from the view edge, pointer length, square side and name opacity. */
const BUBBLE_R = 22;
const BUBBLE_EDGE = 8;
const BUBBLE_POINTER = 9;
const BUBBLE_SQUARE = 18;
const BUBBLE_NAME_ALPHA = 0.6;
/** Darker than the other chips: the bubble is drawn over opponents' edge chips and must stay readable there. */
const BUBBLE_FILL = "rgba(10, 10, 10, 0.82)";
/** A ghost's square in the bubble, as faint as its body in the arena. */
const BUBBLE_GHOST_ALPHA = 0.35;
/** Stage map: its frame, the arena outline and the radii of players, you and projectiles that can hit you. */
const MAP_FRAME = "rgba(255, 255, 255, 0.45)";
const MAP_ARENA = "rgba(255, 255, 255, 0.75)";
const MAP_DOT = 3;
const MAP_OWN_DOT = 4.5;
const MAP_SHOT = 3.5;
const MAP_SHOT_FILL = "#ff9f1c";
/** A name label for this frame: anchor (box bottom-centre, CSS px) and its draw data. */
interface NameLabel {
  player: Scene["players"][number];
  name: string;
  x: number;
  y: number;
  local: boolean;
  /** The followed player: its marker sits above the box. */
  marked: boolean;
  font: string;
  /** Box width: the text plus NAME_BOX_PAD each side. */
  w: number;
  /** CSS px per player side at this zoom: the marker's scale. */
  unit: number;
}
/** Axis-aligned box of a placed name label, in CSS px. */
interface Box { left: number; right: number; top: number; bottom: number }
/** A drawn rect for the QA draw-order hook, in window CSS px. z: 0 = the GL layer (drawn first), 1 = the overlay canvas (drawn over GL). */
interface DrawRect { kind: "label" | "marker"; id: number; z: number; box: Box }

interface KillEntry {
  killer: number;
  victim: number;
  /** performance.now() when the kill was drawn first. */
  at: number;
}

const METRIC_CACHE_MAX = 512;
/** Name label sprites: room past the ink box for antialiasing; and the entries kept. */
const LABEL_PAD = 3;
const LABEL_SPRITE_MAX = 64;
/** A name label rendered once in device px; (ax, ay) is the text centre in it, CSS px. */
interface LabelSprite { canvas: HTMLCanvasElement; w: number; h: number; ax: number; ay: number }

function overlaps(a: Box, b: Box): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/** `p`'s body lies wholly outside the view: no name label (your own gets the bubble instead). */
function outOfView(p: PlayerRec, cam: Camera): boolean {
  return Math.abs(p.x - cam.cx) > (cam.w + p.size) / 2 || Math.abs(p.y - cam.cy) > (cam.h + p.size) / 2;
}

export class Overlay {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly cssCache = new Map<number, string>();
  private readonly metricCache = new Map<string, { w: number; h: number }>();
  /** Name text is the overlay's costliest draw, so each label is drawn once into a sprite and blitted per frame. */
  private readonly labelSprites = new Map<string, LabelSprite>();
  private readonly hats = new Map<string, HTMLCanvasElement>();
  private readonly feed: KillEntry[] = [];
  private readonly hitFlashes: { id: number; at: number }[] = [];
  /** Tick the round-end winner card began (its delay and animation count from here); null while no card is due. */
  private cardFrom: number | null = null;
  /** False when the live HUD topbar renders the objective info directly instead of a separate canvas bar. */
  showObjective = true;
  /** The game view's rect in window CSS px (the canvas covers it). */
  private view: ViewRect = { x: 0, y: 0, w: 0, h: 0 };
  /** Reserved DOM bars (see reserve) and their window rects. */
  private readonly reserved = new Set<HTMLElement>();
  private rects: DOMRect[] = [];
  private readonly observer = new ResizeObserver(() => this.measure());
  /** The `data-font` the fonts were built for. */
  private face: string | null = null;
  private family = "";
  private fonts = {} as Fonts;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2d canvas unavailable");
    this.ctx = ctx;
    // A face that arrives after it was first measured changes every width and sprite.
    document.fonts.addEventListener("loadingdone", () => this.forgetText());
  }

  private useFace(face: string): void {
    this.face = face;
    this.family = getComputedStyle(document.documentElement).getPropertyValue("--font");
    this.fonts = Object.fromEntries(Object.entries(FONT_SPECS).map(([k, spec]) => [k, `${spec} ${this.family}`])) as Fonts;
    this.forgetText();
  }

  private forgetText(): void {
    this.metricCache.clear();
    this.labelSprites.clear();
  }

  /** Backing-store size in device pixels. */
  resize(widthPx: number, heightPx: number): void {
    const w = Math.max(1, Math.round(widthPx));
    const h = Math.max(1, Math.round(heightPx));
    // Assigning width or height resets the 2D backing store even to the same value: resizeAll runs on every mount and every
    // screen-in end, so only a real change may reallocate it.
    if (w === this.canvas.width && h === this.canvas.height) return;
    this.canvas.width = w;
    this.canvas.height = h;
  }

  /** The game view's rect in window CSS px (the canvas covers it). */
  setView(view: ViewRect): void {
    this.view = view;
    this.measure();
  }

  /** Keep the objective bar clear of `bar` (a HUD chip row or screen top strip) until the returned function is called. */
  reserve(bar: HTMLElement): () => void {
    this.reserved.add(bar);
    this.observer.observe(bar);
    this.measure();
    return () => {
      this.reserved.delete(bar);
      this.observer.unobserve(bar);
      this.measure();
    };
  }

  /** Window rects of the reserved bars, re-read on resize and when a bar changes size. */
  private measure(): void {
    this.rects = [...this.reserved].map((bar) => bar.getBoundingClientRect());
  }

  clear(): void {
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  /**
   * Draw the labels and bars over the view. `chrome: false` leaves only names and damage bars
   * (menu clips): no intro, banners, kill lines, kill feed or objective bar.
   */
  draw(scene: Scene, cam: Camera, names: ReadonlyMap<number, string>, tickHz: number, chrome = true): void {
    this.clear();
    const face = document.documentElement.dataset.font ?? "";
    if (face !== this.face) this.useFace(face);
    const dpr = window.devicePixelRatio || 1;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cssW = this.canvas.width / dpr;
    const cssH = this.canvas.height / dpr;
    if (chrome) this.recordEvents(scene);
    this.drawDamageBars(scene, cam, cssW, cssH);
    this.drawTurrets(scene, cam, cssW, cssH);
    if (chrome) this.drawIntro(scene, tickHz, cssW, cssH);
    // your own player off screen is shown by the bubble at the edge
    const own = chrome ? ownPlayer(scene) : undefined;
    const off = own && outOfView(own, cam) ? own : undefined;
    const bar = chrome && this.showObjective ? this.objectiveLayout(scene, cssW) : null;
    this.publishDraw(scene.tick, this.drawNames(scene, cam, names, cssW, cssH, bar));
    if (chrome) this.drawHitFlashes(scene, cam, cssW, cssH);
    if (!chrome) return;
    this.publishAway(scene.tick, this.drawAway(scene, cam, names, cssW, cssH));
    if (off) this.drawBubble(scene, cam, names, off, cssW, cssH);
    if (own) this.drawTakeFirst(scene, cam, own, off !== undefined, cssW, cssH);
    this.drawStageMap(scene, cam, cssW, cssH);
    this.drawWinnerCard(scene, names, tickHz, cssW, cssH);
    this.drawBanner(scene, names, cssW, cssH);
    const personal = this.drawPersonal(scene, names, cssW);
    this.drawFeed(names, cssW, cssH, personal);
    if (bar) this.drawObjectiveBar(scene, bar);
  }

  /** How far down the view the reserved top bars reach, CSS px. */
  private clearTop(): number {
    let clear = 0;
    for (const r of this.rects) {
      if (r.top < this.view.y + this.view.h / 2) clear = Math.max(clear, r.bottom - this.view.y);
    }
    return clear;
  }

  /**
   * Each present consumes the frame feed's new events once (the feed holds only the ticks new since
   * the previous frame). Kills are confirmed, so the KO feed never shows a rolled-back kill; hit
   * flashes come from the predicted hits, so they show at once.
   */
  private recordEvents(scene: Scene): void {
    const now = performance.now();
    for (const k of scene.kills) this.feed.push({ killer: k.killer, victim: k.victim, at: now });
    for (const h of scene.hits) if (h.kind === HIT_KIND_PLAYER) this.hitFlashes.push({ id: h.index, at: now });
    while (this.feed.length > FEED_MAX) this.feed.shift();
    while (this.feed.length > 0 && now - (this.feed[0]?.at ?? 0) > FEED_MS) this.feed.shift();
  }

  /** A ring around each player hit by a bat recently (predicted hits; bodies and projectiles have no flash). */
  private drawHitFlashes(scene: Scene, cam: Camera, cssW: number, cssH: number): void {
    const now = performance.now();
    while (this.hitFlashes.length > 0 && now - (this.hitFlashes[0]?.at ?? 0) > HIT_FLASH_MS) this.hitFlashes.shift();
    if (this.hitFlashes.length === 0) return;
    const ctx = this.ctx;
    const [sx, sy, ox, oy] = worldXf(cam);
    const pxPerUnit = cssW / cam.w;
    ctx.lineWidth = 3;
    ctx.strokeStyle = TEXT;
    for (const f of this.hitFlashes) {
      const p = scene.players.find((q) => q.id === f.id);
      if (!p) continue;
      // Reduced motion: the same ring, held at full strength for the flash's lifetime, without growing or fading.
      const still = reducedMotion();
      const t = still ? 0 : (now - f.at) / HIT_FLASH_MS;
      const x = ((p.x * sx + ox) + 1) * cssW / 2;
      const y = (1 - (p.y * sy + oy)) * cssH / 2;
      ctx.globalAlpha = 1 - t;
      ctx.beginPath();
      ctx.arc(x, y, (p.size / 2) * pxPerUnit + 4 + 10 * t, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  /**
   * Width and ink height of `text` in `font`. Both are independent of the text baseline, so one entry serves
   * every frame; the cache is cleared when it fills (names change with the players in the match).
   */
  private textSize(font: string, text: string): { w: number; h: number } {
    const key = `${font}\u0000${text}`;
    let m = this.metricCache.get(key);
    if (m === undefined) {
      this.ctx.font = font;
      const t = this.ctx.measureText(text);
      m = { w: t.width, h: t.actualBoundingBoxAscent + t.actualBoundingBoxDescent };
      if (this.metricCache.size >= METRIC_CACHE_MAX) this.metricCache.clear();
      this.metricCache.set(key, m);
    }
    return m;
  }

  /** The sprite for `name` in `font` at `dpr`, made on first use: white name text centred on its anchor, no outline. */
  private labelSprite(font: string, name: string, dpr: number): LabelSprite {
    const key = `${font}\u0000${dpr}\u0000${name}`;
    let s = this.labelSprites.get(key);
    if (s !== undefined) return s;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2d canvas unavailable");
    const setup = (): void => {
      ctx.font = font;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
    };
    // The ink box around the anchor, measured as drawn: engines place descenders and overhangs differently
    // relative to the baseline, so neither the advance nor the font box holds it.
    setup();
    const t = ctx.measureText(name);
    const ax = Math.ceil(t.actualBoundingBoxLeft) + LABEL_PAD;
    const ay = Math.ceil(t.actualBoundingBoxAscent) + LABEL_PAD;
    canvas.width = Math.ceil((ax + Math.ceil(t.actualBoundingBoxRight) + LABEL_PAD) * dpr);
    canvas.height = Math.ceil((ay + Math.max(0, Math.ceil(t.actualBoundingBoxDescent)) + LABEL_PAD) * dpr);
    // Resizing reset the context state.
    setup();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = NAME_TEXT;
    ctx.fillText(name, ax, ay);
    s = { canvas, w: canvas.width / dpr, h: canvas.height / dpr, ax, ay };
    if (this.labelSprites.size >= LABEL_SPRITE_MAX) this.labelSprites.clear();
    this.labelSprites.set(key, s);
    return s;
  }

  /** The hat in `colour` at `dpr`, drawn once: a bent cone, its white brim and the ball at its tip. */
  private hatSprite(colour: string, dpr: number): HTMLCanvasElement {
    const key = `${colour}\u0000${dpr}`;
    let canvas = this.hats.get(key);
    if (canvas !== undefined) return canvas;
    canvas = document.createElement("canvas");
    canvas.width = Math.ceil(HAT_W * dpr);
    canvas.height = Math.ceil(HAT_H * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2d canvas unavailable");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.translate(HAT_X, HAT_Y);
    // its tip hangs outwards, away from the name and the followed player's marker
    ctx.rotate(-0.3);
    ctx.scale(-1, 1);
    ctx.fillStyle = colour;
    ctx.beginPath();
    ctx.moveTo(-6.2, 0);
    ctx.quadraticCurveTo(-5, -8.5, 1.2, -11);
    ctx.quadraticCurveTo(5.4, -12, 8.6, -8.2);
    ctx.quadraticCurveTo(4.8, -8.8, 4.6, -6.4);
    ctx.quadraticCurveTo(5.6, -3, 6.2, 0);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.roundRect(-7.6, -2.2, 15.2, 4.4, 2.2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(8.9, -7.2, 2.4, 0, Math.PI * 2);
    ctx.fill();
    this.hats.set(key, canvas);
    return canvas;
  }

  private drawNames(scene: Scene, cam: Camera, names: ReadonlyMap<number, string>, cssW: number, cssH: number, bar: Box | null): DrawRect[] {
    const ctx = this.ctx;
    const hats = dressed();
    const [sx, sy, ox, oy] = worldXf(cam);
    const pxPerUnit = cssW / cam.w;
    const followed = findLocal(scene);
    const dpr = window.devicePixelRatio || 1;
    // Device px, so the box, bar and marker edges sit on the pixel grid.
    const snap = (v: number): number => Math.round(v * dpr) / dpr;
    ctx.lineJoin = "round";
    // Off-screen players get the edge indicator chip in drawAway; a wrapped or ghost body out of view gets nothing.
    const away = cam.away.length > 0 ? new Set(cam.away) : null;
    const labels: NameLabel[] = [];
    for (const p of scene.players) {
      if (p.team === TEAM_SPECTATOR || outOfView(p, cam)) continue;
      if (away !== null && away.has(p.id)) continue;
      const name = names.get(p.id);
      if (name === undefined) continue;
      const x = ((p.x * sx + ox) + 1) * cssW / 2;
      // The box sits NAME_BOX_GAP above the body's top edge.
      const bodyTop = (1 - (p.y * sy + oy)) * cssH / 2 - (p.size / 2) * pxPerUnit;
      const local = (p.flags & FLAG_LOCAL) !== 0;
      const font = local ? this.fonts.localName : this.fonts.name;
      labels.push({
        player: p,
        name,
        x,
        y: bodyTop - NAME_BOX_GAP,
        local,
        marked: followed?.id === p.id,
        font,
        w: this.textSize(font, name).w + 2 * NAME_BOX_PAD,
        unit: p.size * pxPerUnit,
      });
    }
    // The marker stands above the box (the bar is on its top row): a label's extent includes the marker.
    // Every player's label carries its stamina bar (E45: opponents' stamina was hidden), not only the local one.
    const hasBar = (_l: NameLabel): boolean => scene.maxStamina > 0;
    const extent = (l: NameLabel): Box => {
      const above = l.marked ? MARKER_GAP + MARKER_HEIGHT * l.unit : 0;
      return { left: l.x - l.w / 2, right: l.x + l.w / 2, top: l.y - NAME_BOX_H - above, bottom: l.y };
    };
    // Each label takes the first free spot: centred above its body, then higher or under it, then to a side; clear of its
    // body, of the labels already placed and of the canvas objective bar. The local player's goes first (and is drawn
    // last, on top).
    const placed: Box[] = bar ? [bar] : [];
    const drawn: DrawRect[] = [];
    const step = NAME_BOX_H + NAME_GAP;
    // A label past the view's edge moves in (the view clips what it leaves out): on small cards the name stays whole.
    const put = (l: NameLabel, x: number, y: number): Box => {
      l.x = x;
      l.y = y;
      const e = extent(l);
      l.x += e.left < 0 ? -e.left : e.right > cssW ? cssW - e.right : 0;
      l.y += e.top < 0 ? -e.top : e.bottom > cssH ? cssH - e.bottom : 0;
      return extent(l);
    };
    for (const l of [...labels].sort((a, b) => Number(b.local) - Number(a.local))) {
      const { x, y } = l;
      const aside = l.w + NAME_GAP;
      const body: Box = { left: x - l.unit / 2, right: x + l.unit / 2, top: y + NAME_BOX_GAP, bottom: y + NAME_BOX_GAP + l.unit };
      // the bottom edge of a box hung under the body, its marker between them
      const under = body.bottom + NAME_BOX_GAP + NAME_BOX_H + (l.marked ? MARKER_GAP + MARKER_HEIGHT * l.unit : 0);
      const rows = [y, y - step, under, y - 2 * step, under + step, y - 3 * step, under + 2 * step];
      const free = [x, x - aside, x + aside].some((col) =>
        rows.some((row) => {
          const e = put(l, col, row);
          return !overlaps(body, e) && !placed.some((b) => overlaps(b, e));
        }),
      );
      placed.push(free ? extent(l) : put(l, x, y));
      drawn.push({ kind: "label", id: l.player.id, z: 1, box: { left: l.x - l.w / 2, right: l.x + l.w / 2, top: l.y - NAME_BOX_H, bottom: l.y } });
    }
    for (const l of labels.sort((a, b) => Number(a.local) - Number(b.local))) {
      const left = snap(l.x - l.w / 2);
      const right = snap(l.x + l.w / 2);
      const top = snap(l.y - NAME_BOX_H);
      const bottom = snap(l.y);
      ctx.fillStyle = NAME_BOX_FILL;
      ctx.fillRect(left, top, right - left, bottom - top);
      // The text is centred on the box and blitted at device px so the copy is 1:1.
      const s = this.labelSprite(l.font, l.name, dpr);
      ctx.drawImage(s.canvas, snap(l.x - s.ax), snap((top + bottom) / 2 - s.ay), s.w, s.h);
      if (hats) {
        const hat = this.hatSprite(l.player.team === TEAM_BLUE ? HAT_BLUE : HAT_RED, dpr);
        const x = left - HAT_REACH + Math.min(HAT_REACH, (right - left) * HAT_SHARE);
        ctx.drawImage(hat, snap(x - HAT_X), snap(top - HAT_LIFT - HAT_Y), HAT_W, HAT_H);
      }
      // The player's status: the stamina bar, one CSS px tall, on the box's top row at the box width, over everything else.
      if (hasBar(l)) this.drawStamina(l.player.stamina / scene.maxStamina, left, right - left, top);
      if (l.marked) {
        const tipY = top - MARKER_GAP;
        const h = MARKER_HEIGHT * l.unit;
        const hw = MARKER_HALF_WIDTH * l.unit;
        this.drawMarker(l.x, tipY, h, hw, l.player.flags);
        drawn.push({ kind: "marker", id: l.player.id, z: 1, box: { left: l.x - hw, right: l.x + hw, top: tipY - h, bottom: tipY } });
      }
    }
    return drawn;
  }

  /** The jump emblem: a triangle `h` tall and 2 `hw` wide pointing down at (x, tipY), in the colour of the body state. */
  private drawMarker(x: number, tipY: number, h: number, hw: number, flags: number): void {
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.moveTo(x, tipY);
    ctx.lineTo(x - hw, tipY - h);
    ctx.lineTo(x + hw, tipY - h);
    ctx.closePath();
    ctx.fillStyle = markerFill(flags);
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = MARKER_OUTLINE;
    ctx.stroke();
  }

  /** The centre of your bubble while you are out of the view, and the direction to you from there. */
  private bubbleAt(cam: Camera, p: PlayerRec, cssW: number, cssH: number): [x: number, y: number, angle: number] {
    const [sx, sy, ox, oy] = worldXf(cam);
    const px = ((p.x * sx + ox) + 1) * cssW / 2;
    const py = (1 - (p.y * sy + oy)) * cssH / 2;
    const margin = BUBBLE_EDGE + BUBBLE_R;
    const x = Math.min(Math.max(px, margin), cssW - margin);
    const y = Math.min(Math.max(py, this.clearTop() + margin + NAME_BOX_H + NAME_BOX_GAP), cssH - margin);
    return [x, y, Math.atan2(py - y, px - x)];
  }

  /**
   * Your own player while it is out of the view, as a bubble at the edge nearest to it: your square with the jump emblem
   * (it shows whether the air jump is left), a pointer towards you and your faint name with its stamina bar. It stays
   * clear of the bars over the top of the view.
   */
  private drawBubble(scene: Scene, cam: Camera, names: ReadonlyMap<number, string>, p: PlayerRec, cssW: number, cssH: number): void {
    const ctx = this.ctx;
    const [x, y, a] = this.bubbleAt(cam, p, cssW, cssH);
    const colour = this.colourCss(playerRgb(p.team, p.id));

    ctx.beginPath();
    ctx.moveTo(x + Math.cos(a) * (BUBBLE_R + BUBBLE_POINTER), y + Math.sin(a) * (BUBBLE_R + BUBBLE_POINTER));
    ctx.arc(x, y, BUBBLE_R, a + 0.45, a - 0.45 + 2 * Math.PI);
    ctx.closePath();
    ctx.fillStyle = BUBBLE_FILL;
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = colour;
    ctx.stroke();

    ctx.save();
    ctx.translate(x, y + 3);
    ctx.rotate(p.angle);
    ctx.globalAlpha = (p.flags & FLAG_GHOST) !== 0 ? BUBBLE_GHOST_ALPHA : 1;
    ctx.fillStyle = colour;
    ctx.fillRect(-BUBBLE_SQUARE / 2, -BUBBLE_SQUARE / 2, BUBBLE_SQUARE, BUBBLE_SQUARE);
    ctx.restore();
    this.drawMarker(x, y + 1 - BUBBLE_SQUARE / 2, BUBBLE_SQUARE * MARKER_HEIGHT, BUBBLE_SQUARE * MARKER_HALF_WIDTH, p.flags);

    const name = names.get(p.id);
    if (name === undefined) return;
    const w = this.textSize(this.fonts.localName, name).w + 2 * NAME_BOX_PAD;
    const left = Math.min(Math.max(x - w / 2, 0), cssW - w);
    const top = y - BUBBLE_R - NAME_BOX_GAP - NAME_BOX_H;
    const s = this.labelSprite(this.fonts.localName, name, window.devicePixelRatio || 1);
    ctx.globalAlpha = BUBBLE_NAME_ALPHA;
    ctx.fillStyle = NAME_BOX_FILL;
    ctx.fillRect(left, top, w, NAME_BOX_H);
    ctx.drawImage(s.canvas, left + w / 2 - s.ax, top + NAME_BOX_H / 2 - s.ay, s.w, s.h);
    if (scene.maxStamina > 0) this.drawStamina(p.stamina / scene.maxStamina, left, w, top);
    ctx.globalAlpha = 1;
  }

  /**
   * The markers of the corner stage map (the renderer draws the stage itself): its frame, the arena's outline, every
   * player, you ringed in white, and the projectiles that can hit you.
   */
  private drawStageMap(scene: Scene, cam: Camera, cssW: number, cssH: number): void {
    const map = stageMap(scene, cam);
    const own = ownPlayer(scene);
    if (!map || !own) return;
    const ctx = this.ctx;
    const [left, top, w, h] = mapRect(map, cssW, cssH);
    const scale = w / map.cam.w;
    const toX = (x: number): number => left + w / 2 + (x - map.cam.cx) * scale;
    const toY = (y: number): number => top + h / 2 + (y - map.cam.cy) * scale;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, w, h);
    ctx.clip();
    ctx.lineWidth = 1;
    ctx.strokeStyle = MAP_ARENA;
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(toX(0), toY(0), scene.arenaW * scale, scene.arenaH * scale);
    ctx.setLineDash([]);
    for (const p of scene.players) {
      if (p.team === TEAM_SPECTATOR || p.id === own.id) continue;
      ctx.beginPath();
      ctx.arc(toX(p.x), toY(p.y), MAP_DOT, 0, 2 * Math.PI);
      ctx.fillStyle = this.colourCss(playerRgb(p.team, p.id));
      ctx.fill();
    }
    ctx.fillStyle = MAP_SHOT_FILL;
    for (const s of scene.shots) {
      // your own and your team's projectiles cannot hit you
      if (s.owner === own.id || (s.team === own.team && own.team !== TEAM_FFA)) continue;
      const x = toX(s.x);
      const y = toY(s.y);
      ctx.beginPath();
      ctx.moveTo(x, y - MAP_SHOT);
      ctx.lineTo(x + MAP_SHOT, y);
      ctx.lineTo(x, y + MAP_SHOT);
      ctx.lineTo(x - MAP_SHOT, y);
      ctx.fill();
    }
    ctx.beginPath();
    ctx.arc(toX(own.x), toY(own.y), MAP_OWN_DOT, 0, 2 * Math.PI);
    ctx.fillStyle = this.colourCss(playerRgb(own.team, own.id));
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = TEXT;
    ctx.stroke();
    ctx.restore();
    ctx.lineWidth = 1;
    ctx.strokeStyle = MAP_FRAME;
    ctx.strokeRect(left + 0.5, top + 0.5, w - 1, h - 1);
  }

  /**
   * Edge indicators for the live opponents outside the view (`cam.away`): an arrow on the view's edge
   * in the direction of the opponent, with its name chip just inside it. Drawn with the chrome only.
   */
  private drawAway(scene: Scene, cam: Camera, names: ReadonlyMap<number, string>, cssW: number, cssH: number): AwayChip[] {
    if (cam.away.length === 0) return [];
    const ctx = this.ctx;
    const [sx, sy, ox, oy] = worldXf(cam);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = this.fonts.name;
    const chips: AwayChip[] = [];
    for (const id of cam.away) {
      const p = scene.players.find((q) => q.id === id);
      if (!p) continue;
      const dx = ((p.x * sx + ox) + 1) * cssW / 2 - cssW / 2;
      const dy = (1 - (p.y * sy + oy)) * cssH / 2 - cssH / 2;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      // Scale the ray from the view centre onto the edge rect inset by AWAY_EDGE.
      const hx = cssW / 2 - AWAY_EDGE;
      const hy = cssH / 2 - AWAY_EDGE;
      const t = Math.min(ux !== 0 ? hx / Math.abs(ux) : Infinity, uy !== 0 ? hy / Math.abs(uy) : Infinity);
      const ex = cssW / 2 + ux * t;
      const ey = cssH / 2 + uy * t;
      const rgb = playerRgb(p.team, p.id);
      const colour = this.colourCss(rgb);
      // Arrow: tip outward from the edge point, base just inside it.
      const px = -uy;
      const py = ux;
      ctx.beginPath();
      ctx.moveTo(ex + ux * AWAY_ARROW, ey + uy * AWAY_ARROW);
      ctx.lineTo(ex + px * AWAY_ARROW * 0.6, ey + py * AWAY_ARROW * 0.6);
      ctx.lineTo(ex - px * AWAY_ARROW * 0.6, ey - py * AWAY_ARROW * 0.6);
      ctx.closePath();
      ctx.fillStyle = colour;
      ctx.fill();
      const name = names.get(id);
      if (name === undefined) continue;
      const textW = ctx.measureText(name).width;
      const width = AWAY_CHIP_PAD + AWAY_SWATCH + AWAY_CHIP_GAP + textW + AWAY_CHIP_PAD;
      const height = AWAY_CHIP_H;
      const inward = AWAY_ARROW + AWAY_CHIP_GAP + height / 2;
      const chipX = Math.min(Math.max(ex - ux * inward, width / 2 + 2), cssW - width / 2 - 2);
      const chipY = Math.min(Math.max(ey - uy * inward, height / 2 + 2), cssH - height / 2 - 2);
      const left = chipX - width / 2;
      ctx.fillStyle = PANEL;
      ctx.fillRect(left, chipY - height / 2, width, height);
      // The colour is a swatch (a non-text mark); darker colours get a white ring so the swatch meets 3:1 on the panel. The name stays white.
      if (relLuminance(rgb) < AWAY_RING_BELOW_LUM) {
        ctx.fillStyle = TEXT;
        ctx.fillRect(left + AWAY_CHIP_PAD - 1, chipY - AWAY_SWATCH / 2 - 1, AWAY_SWATCH + 2, AWAY_SWATCH + 2);
      }
      ctx.fillStyle = colour;
      ctx.fillRect(left + AWAY_CHIP_PAD, chipY - AWAY_SWATCH / 2, AWAY_SWATCH, AWAY_SWATCH);
      ctx.fillStyle = TEXT;
      ctx.fillText(name, left + AWAY_CHIP_PAD + AWAY_SWATCH + AWAY_CHIP_GAP + textW / 2, chipY + 0.5);
      chips.push({ id, x: this.view.x + left, y: this.view.y + chipY - height / 2, w: width, h: height });
    }
    return chips;
  }

  /**
   * While you stand on a capture zone your team cannot take yet: which one it takes first, and the way there. Under you,
   * or under your bubble while you are out of the view (above its name at the bottom edge).
   */
  private drawTakeFirst(scene: Scene, cam: Camera, own: PlayerRec, off: boolean, cssW: number, cssH: number): void {
    const zone = scene.takeFirst;
    if (zone === null || scene.replay) return;
    const ctx = this.ctx;
    let x: number;
    let mid: number;
    if (off) {
      const [bx, by] = this.bubbleAt(cam, own, cssW, cssH);
      x = bx;
      mid = by + BUBBLE_R + BUBBLE_POINTER + AWAY_CHIP_GAP + AWAY_CHIP_H / 2;
      if (mid + AWAY_CHIP_H / 2 > cssH) mid = by - BUBBLE_R - 2 * NAME_BOX_GAP - NAME_BOX_H - AWAY_CHIP_H / 2;
    } else {
      const [sx, sy, ox, oy] = worldXf(cam);
      x = ((own.x * sx + ox) + 1) * cssW / 2;
      const y = (1 - (own.y * sy + oy)) * cssH / 2;
      mid = Math.min(y + (own.size / 2 + 1) * (cssW / cam.w) + AWAY_CHIP_H / 2, cssH - AWAY_CHIP_H / 2 - 2);
    }
    const text = `Take ${zoneLetter(zone.n)} first`;
    const textW = this.textSize(this.fonts.bar, text).w;
    const arrow = AWAY_ARROW * 2;
    const w = AWAY_CHIP_PAD * 2 + textW + AWAY_CHIP_GAP + arrow;
    const left = Math.min(Math.max(x - w / 2, 2), cssW - w - 2);
    ctx.fillStyle = PANEL;
    ctx.fillRect(left, mid - AWAY_CHIP_H / 2, w, AWAY_CHIP_H);
    ctx.fillStyle = TEXT;
    ctx.font = this.fonts.bar;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(text, left + AWAY_CHIP_PAD, mid + 0.5);
    ctx.save();
    ctx.translate(left + w - AWAY_CHIP_PAD - arrow / 2, mid);
    ctx.rotate(Math.atan2(zone.y - own.y, zone.x - own.x));
    ctx.beginPath();
    ctx.moveTo(AWAY_ARROW * 0.6, 0);
    ctx.lineTo(-AWAY_ARROW * 0.4, AWAY_ARROW * 0.6);
    ctx.lineTo(-AWAY_ARROW * 0.4, -AWAY_ARROW * 0.6);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  /** QA hook (like __qaCam): this frame's edge chips in window CSS px, keyed by the scene tick. */
  private publishAway(tick: number, chips: AwayChip[]): void {
    Object.assign(globalThis, { __qaAway: { tick, chips } });
  }

  /** QA hook (like __qaCam): this frame's name labels and the followed player's marker, in window CSS px, with their z order. */
  private publishDraw(tick: number, rects: DrawRect[]): void {
    Object.assign(globalThis, { __qaDraw: { tick, rects } });
  }

  /**
   * Damage bars of the bodies that have a threshold (the original's `x$` bar): drawn upright on
   * the body centre, the fill scaled to the fraction still left before the next threshold.
   */
  private drawDamageBars(scene: Scene, cam: Camera, cssW: number, cssH: number): void {
    const ctx = this.ctx;
    const [sx, sy, ox, oy] = worldXf(cam);
    for (const b of scene.bars) {
      const x = ((b.x * sx + ox) + 1) * cssW / 2;
      const y = (1 - (b.y * sy + oy)) * cssH / 2;
      ctx.fillStyle = "#000000";
      ctx.fillRect(x - BAR_BORDER_W / 2, y - BAR_BORDER_H / 2, BAR_BORDER_W, BAR_BORDER_H);
      ctx.fillStyle = this.colourCss(b.colour);
      ctx.fillRect(x - BAR_FILL_W / 2, y - BAR_FILL_H / 2, BAR_FILL_W * b.fraction, BAR_FILL_H);
    }
  }

  /** Turret range rings and health bars (the original's turret sprite): the ring is `range` world units around the centre. */
  private drawTurrets(scene: Scene, cam: Camera, cssW: number, cssH: number): void {
    const ctx = this.ctx;
    const [sx, sy, ox, oy] = worldXf(cam);
    for (const t of scene.turrets) {
      const x = ((t.x * sx + ox) + 1) * cssW / 2;
      const y = (1 - (t.y * sy + oy)) * cssH / 2;
      ctx.strokeStyle = TURRET_RING;
      ctx.lineWidth = 1;
      ctx.beginPath();
      // worldXf's y scale is negative (screen y runs down); radii are lengths, so take magnitudes.
      ctx.ellipse(x, y, Math.abs(t.range * sx * cssW / 2), Math.abs(t.range * sy * cssH / 2), 0, 0, 2 * Math.PI);
      ctx.stroke();
      const left = x - TURRET_BORDER_W / 2;
      const top = y - TURRET_BAR_TOP;
      ctx.fillStyle = "#000000";
      ctx.fillRect(left, top, TURRET_BORDER_W, TURRET_BORDER_H);
      ctx.fillStyle = this.colourCss(t.colour);
      ctx.fillRect(left + 1, top + 1, TURRET_FILL_W * t.fraction, TURRET_FILL_H);
    }
  }

  /** Stamina bar of `fraction` (0..1) across `width` at `left`, STAMINA_H CSS px tall with its top edge at `top`. */
  private drawStamina(fraction: number, left: number, width: number, top: number): void {
    const ctx = this.ctx;
    ctx.fillStyle = STAMINA_TRACK;
    ctx.fillRect(left, top, width, STAMINA_H);
    ctx.fillStyle = STAMINA_FILL;
    ctx.fillRect(left, top, width * Math.min(1, Math.max(0, fraction)), STAMINA_H);
  }

  private drawIntro(scene: Scene, tickHz: number, cssW: number, cssH: number): void {
    if (scene.intro < 0) return;
    const remaining = scene.intro / (tickHz > 0 ? tickHz : 1);
    const seconds = Math.ceil(remaining);
    if (seconds < 1) return;
    // The number has shown for `age` seconds: it settles from INTRO_FROM times its size and fades in.
    const age = seconds - remaining;
    const t = Math.min(1, age / INTRO_IN_S);
    const eased = 1 - (1 - t) ** 3;
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = eased;
    ctx.translate(cssW / 2, cssH * 0.4);
    const scale = INTRO_FROM + (1 - INTRO_FROM) * eased;
    ctx.scale(scale, scale);
    const text = String(seconds);
    ctx.font = this.fonts.intro;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 6;
    ctx.strokeStyle = OUTLINE;
    ctx.strokeText(text, 0, 0);
    ctx.fillStyle = TEXT;
    ctx.fillText(text, 0, 0);
    ctx.restore();
  }

  private drawBanner(scene: Scene, names: ReadonlyMap<number, string>, cssW: number, cssH: number): void {
    const banner = bannerText(scene, names);
    if (banner === null) return;
    const ctx = this.ctx;
    const sub = banner.sub;
    const width = Math.min(cssW - 16, 360);
    const height = sub !== null ? 72 : 48;
    const left = (cssW - width) / 2;
    const top = cssH * 0.25 - height / 2;
    ctx.fillStyle = PANEL;
    ctx.fillRect(left, top, width, height);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = TEXT;
    ctx.font = this.fonts.bannerTitle;
    ctx.fillText(banner.title, cssW / 2, top + (sub !== null ? 24 : height / 2), width - 24);
    if (sub !== null) {
      ctx.font = this.fonts.bannerSub;
      ctx.fillText(sub, cssW / 2, top + 52, width - 24);
    }
  }

  /**
   * The round-end winner card (the original's E7) for a non-team round a player won: a rotated box in the winner's colour
   * with a border 85% of that colour, "WINS" and the name, on a 35% black veil. It appears CARD_DELAY_S after the round
   * ends (no text banner meanwhile), fades in, and its contents slide down from two window heights. Reduced motion shows it still.
   */
  private drawWinnerCard(scene: Scene, names: ReadonlyMap<number, string>, tickHz: number, cssW: number, cssH: number): void {
    if (scene.roundOver < 0 || scene.gameOver >= 0 || scene.winner < 0 || isTeamMode(scene.mode)) {
      this.cardFrom = null;
      this.publishCard(null);
      return;
    }
    this.cardFrom ??= scene.tick;
    const hz = tickHz > 0 ? tickHz : 1;
    const age = reducedMotion() ? Infinity : (scene.tick - this.cardFrom) / hz - CARD_DELAY_S;
    if (age < 0) {
      this.publishCard(null);
      return;
    }
    const opacity = Math.min(1, age / CARD_FADE_S);
    const slide = Math.min(1, Math.max(0, age - CARD_SLIDE_DELAY_S) / CARD_SLIDE_S);
    // easeInExpo: the contents start two window heights up and reach their place at the end.
    const eased = slide === 0 ? 0 : 2 ** (10 * slide - 10);
    const offsetY = -2 * cssH * (1 - eased);
    const rgb = playerRgb(TEAM_FFA, scene.winner);
    const name = nameOf(names, scene.winner);
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = opacity;
    ctx.fillStyle = CARD_VEIL;
    ctx.fillRect(0, 0, cssW, cssH);
    // Laid out for a desktop view; a phone's draws it smaller, in (w, h) units.
    const k = Math.min(1, cssW / CARD_FIT_W, cssH / CARD_FIT_H);
    const w = cssW / k;
    const h = cssH / k;
    ctx.translate(0, offsetY);
    ctx.scale(k, k);
    ctx.textAlign = "right";
    ctx.textBaseline = "bottom";
    ctx.fillStyle = CARD_TEXT;
    ctx.font = this.fonts.cardLower;
    ctx.fillText("WINS", w * 0.98, h);
    ctx.font = this.fonts.cardUpper;
    const nameW = ctx.measureText(name).width;
    if (nameW > w * 0.96) ctx.font = `600 ${Math.floor((90 * w * 0.96) / nameW)}px ${this.family}`;
    ctx.fillText(name, w * 0.98, h - 105);
    const outer = CARD_BOX + 2 * CARD_BORDER;
    ctx.translate(w - 50 - outer / 2, h - 200 - outer / 2);
    ctx.rotate(CARD_ANGLE);
    ctx.fillStyle = cssHex(darken(rgb));
    ctx.fillRect(-outer / 2, -outer / 2, outer, outer);
    ctx.fillStyle = cssHex(rgb);
    ctx.fillRect(-CARD_BOX / 2, -CARD_BOX / 2, CARD_BOX, CARD_BOX);
    ctx.restore();
    this.publishCard({ tick: scene.tick, name, colour: cssHex(rgb), opacity, offsetY });
  }

  /** QA hook (like __qaDraw): the winner card this frame, or null when none is drawn. */
  private publishCard(card: { tick: number; name: string; colour: string; opacity: number; offsetY: number } | null): void {
    Object.assign(globalThis, { __qaCard: card });
  }

  /**
   * The local player's latest kill, death or suicide: the largest active timer in its score row. Returns the box drawn,
   * for the kill feed to keep clear of.
   */
  private drawPersonal(scene: Scene, names: ReadonlyMap<number, string>, cssW: number): Box | null {
    const row = scene.scores.find((r) => r.id === scene.localId);
    if (row === undefined) return null;
    let text: string | null = null;
    let best = 0;
    if (row.killTimer > best) {
      best = row.killTimer;
      text = row.lastVictim >= 0 ? `You killed ${nameOf(names, row.lastVictim)}` : "You scored a kill";
    }
    if (row.deathTimer > best) {
      best = row.deathTimer;
      text = row.killedBy >= 0 ? `${nameOf(names, row.killedBy)} killed you` : "You died";
    }
    if (row.suicideTimer > best) text = "You knocked yourself out";
    if (text === null) return null;
    const ctx = this.ctx;
    ctx.font = this.fonts.personal;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const width = Math.min(cssW - 16, ctx.measureText(text).width + 24);
    const left = (cssW - width) / 2;
    ctx.fillStyle = PANEL;
    const top = PERSONAL_TOP + this.clearTop();
    ctx.fillRect(left, top, width, PERSONAL_H);
    ctx.fillStyle = TEXT;
    ctx.fillText(text, cssW / 2, top + PERSONAL_H / 2, width - 24);
    return { left, right: left + width, top, bottom: top + PERSONAL_H };
  }

  /** Recent kills, newest first, right-aligned under the buttons; under the personal line when they would meet it. */
  private drawFeed(names: ReadonlyMap<number, string>, cssW: number, cssH: number, personal: Box | null): void {
    if (this.feed.length === 0) return;
    const ctx = this.ctx;
    ctx.font = this.fonts.feed;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    const rows = Math.min(FEED_MAX, Math.max(FEED_MIN, Math.floor(cssH / FEED_VIEW_PER_ROW)));
    const texts = this.feed.slice(-rows).reverse().map((k) => killText(k, names));
    const widths = texts.map((t) => ctx.measureText(t).width + 16);
    const right = cssW - 8;
    let top = FEED_TOP + this.clearTop();
    if (personal && right - Math.max(...widths) < personal.right + FEED_GAP) top = Math.max(top, personal.bottom + FEED_GAP);
    for (const [i, text] of texts.entries()) {
      const width = widths[i] ?? 0;
      ctx.fillStyle = PANEL;
      ctx.fillRect(right - width, top, width, FEED_ROW_H);
      ctx.fillStyle = TEXT;
      ctx.fillText(text, right - 8, top + FEED_ROW_H / 2);
      top += FEED_ROW_H + FEED_GAP;
    }
  }

  /**
   * Objective bar box in view CSS px. Its row sits at the view's top edge and takes the widest run of
   * that row left between the reserved DOM bars (HUD chips, a screen's top strip), centred in it. When no
   * run is wide enough it goes under those bars, centred in the view. Always kept inside the view.
   */
  private objectiveBox(cssW: number, desiredW: number): { left: number; width: number; top: number } {
    const { x, y, w, h } = this.view;
    const rowTop = y + BAR_ROW_INSET;
    const rowBottom = rowTop + OBJECTIVE_H;
    let below = rowTop;
    const blocked: [number, number][] = [];
    for (const r of this.rects) {
      if (r.top >= rowBottom || r.bottom <= rowTop) continue;
      blocked.push([r.left - CHIP_GAP, r.right + CHIP_GAP]);
      below = Math.max(below, r.bottom + CHIP_GAP);
    }
    blocked.sort((a, b) => a[0] - b[0]);
    const viewRight = x + w;
    let runLeft = x;
    let runW = 0;
    let cursor = x;
    for (const [l, r] of [...blocked, [viewRight, viewRight]] as [number, number][]) {
      const end = Math.min(l, viewRight);
      if (end - cursor > runW) {
        runLeft = cursor;
        runW = end - cursor;
      }
      cursor = Math.max(cursor, r);
    }
    const targetW = Math.min(OBJECTIVE_MAX_W, Math.max(OBJECTIVE_MIN_W, desiredW));
    if (runW >= OBJECTIVE_MIN_W) {
      const width = Math.min(targetW, runW);
      return { left: runLeft + (runW - width) / 2 - x, width, top: BAR_ROW_INSET };
    }
    const width = Math.min(targetW, cssW - 16);
    const top = Math.min(below, y + h - OBJECTIVE_H - BAR_ROW_INSET) - y;
    return { left: (cssW - width) / 2, width, top };
  }

  /** Where the objective bar goes this frame. */
  private objectiveLayout(scene: Scene, cssW: number): Box {
    const roundText = scene.round > 0 ? `R${Math.round(scene.round)}` : "";
    const width = (text: string): number => this.textSize(this.fonts.bar, text).w;
    const labelW = width(objectiveLabel(scene));
    const roundW = roundText ? width(roundText) : 0;
    const desiredW = isTeamMode(scene.mode)
      ? (Math.max(labelW, roundW) + Math.max(width(`Red ${Math.round(scene.red)}`), width(`${Math.round(scene.blue)} Blue`)) + 28) * 2
      : labelW + (roundW > 0 ? roundW + 16 : 0) + 18;
    const box = this.objectiveBox(cssW, desiredW);
    return { left: box.left, right: box.left + box.width, top: box.top, bottom: box.top + OBJECTIVE_H };
  }

  private drawObjectiveBar(scene: Scene, box: Box): void {
    const ctx = this.ctx;
    ctx.font = this.fonts.bar;
    const label = objectiveLabel(scene);
    const roundText = scene.round > 0 ? `R${Math.round(scene.round)}` : "";
    const team = isTeamMode(scene.mode);
    // The teams are named: red and blue alone do not tell them apart for every player.
    const red = team ? `Red ${Math.round(scene.red)}` : "";
    const blue = team ? `${Math.round(scene.blue)} Blue` : "";
    const { left, top } = box;
    const width = box.right - box.left;
    const height = OBJECTIVE_H;
    const mid = top + height / 2;
    ctx.fillStyle = CHIP;
    ctx.fillRect(left, top, width, height);
    const progress = objectiveProgress(scene);
    if (progress !== null) {
      ctx.fillStyle = PROGRESS;
      ctx.fillRect(left, top + height - RULE_H, width * progress, RULE_H);
    }
    ctx.textBaseline = "middle";

    ctx.textAlign = "left";
    ctx.fillStyle = TEXT;
    ctx.fillText(label, left + 8, mid);

    if (roundText) {
      ctx.textAlign = "right";
      ctx.fillText(roundText, left + width - 8, mid);
    }

    if (team) {
      const cx = left + width / 2;
      ctx.textAlign = "right";
      ctx.fillStyle = this.colourCss(playerRgb(TEAM_RED, 0));
      ctx.fillText(red, cx - 10, mid);
      ctx.textAlign = "center";
      ctx.fillStyle = TEXT;
      ctx.fillText("-", cx, mid);
      ctx.textAlign = "left";
      ctx.fillStyle = this.colourCss(playerRgb(TEAM_BLUE, 0));
      ctx.fillText(blue, cx + 10, mid);
    }
  }

  private colourCss(rgb: number): string {
    let css = this.cssCache.get(rgb);
    if (css === undefined) {
      css = cssHex(rgb);
      this.cssCache.set(rgb, css);
    }
    return css;
  }
}

function nameOf(names: ReadonlyMap<number, string>, id: number): string {
  return names.get(id) ?? `player ${id}`;
}

/** `rgb` with each channel at 85%: the winner card's border. */
function darken(rgb: number): number {
  const channel = (shift: number) => Math.round(((rgb >> shift) & 255) * 0.85);
  return (channel(16) << 16) | (channel(8) << 8) | channel(0);
}

function killText(k: KillEntry, names: ReadonlyMap<number, string>): string {
  const victim = nameOf(names, k.victim);
  if (k.killer < 0 || k.killer === k.victim) return `${victim} died`;
  return `${nameOf(names, k.killer)} killed ${victim}`;
}

interface Banner {
  title: string;
  /** Second line; null when there is none. */
  sub: string | null;
}

/** Round or match end banner; null while neither is running. Match end takes precedence. */
function bannerText(scene: Scene, names: ReadonlyMap<number, string>): Banner | null {
  const matchOver = scene.gameOver >= 0;
  if (!matchOver && scene.roundOver < 0) return null;
  // A round a player wins is the winner card's (drawWinnerCard); only team rounds and match ends read as text.
  if (!matchOver && scene.winner >= 0 && !isTeamMode(scene.mode)) return null;
  const sub = matchOver ? null : "New round incoming…";
  // The original's round-end texts: a team round with no team to score reads "New round incoming" (-1) or "Draw" (-2);
  // a non-team round with nobody left reads the same. Neither has a second line.
  if (isTeamMode(scene.mode)) {
    if (scene.objectiveTeam === TEAM_RED) return { title: matchOver ? "Red team wins the match" : "Red team scores", sub };
    if (scene.objectiveTeam === TEAM_BLUE) return { title: matchOver ? "Blue team wins the match" : "Blue team scores", sub };
    if (matchOver) return { title: "Draw", sub: null };
    return { title: scene.objectiveTeam === -1 ? "New round incoming…" : "Draw", sub: null };
  }
  if (scene.winner === -1) return { title: matchOver ? "Draw" : "New round incoming…", sub: null };
  if (scene.winner < 0) return { title: matchOver ? "Match over" : "Draw", sub: null };
  const name = nameOf(names, scene.winner);
  return { title: matchOver ? `${name} wins the match` : `${name} wins the round`, sub };
}

/** Left side of the objective bar: what the match is played for, in the mode's terms. */
export function objectiveLabel(scene: Scene): string {
  const limit = Math.round(scene.objectiveLimit);
  const local = scene.scores.find((r) => r.id === scene.localId);
  switch (scene.mode) {
    case 0:
      if (limit <= 0) return "Kills";
      return local !== undefined ? `${Math.round(local.kills)} of ${limit} kills` : `${limit} kills to win`;
    case 1:
      return local !== undefined ? `Lives remaining: ${Math.round(local.lives)}` : "Lives";
    case 2:
      if (limit > 0 && local !== undefined) return `${Math.round(local.wins)} of ${limit} rounds won`;
      return limit > 0 ? `${limit} rounds to win` : "Rounds";
    case 3:
      return limit > 0 ? `${limit} rounds to win` : "Rounds";
    case 4:
      return scene.hasObjectives && limit > 0 ? `${limit} objectives to win` : "Endless teams";
    case 5: {
      const teamLives = local?.team === TEAM_RED ? scene.red : local?.team === TEAM_BLUE ? scene.blue : null;
      return teamLives !== null ? `Spawns remaining: ${Math.round(teamLives)}` : "Lives teams";
    }
    case 6:
      return "Endless";
    default:
      return "";
  }
}

/** Progress rule of the objective bar, 0..1 of the mode's limit for the local player; null when there is none. */
export function objectiveProgress(scene: Scene): number | null {
  if (!(scene.objectiveLimit > 0)) return null;
  const local = scene.scores.find((r) => r.id === scene.localId);
  if (local === undefined) return null;
  let value: number;
  switch (scene.mode) {
    case 0:
      value = local.kills;
      break;
    case 1:
      value = local.lives;
      break;
    case 5:
      if (local.team === TEAM_RED) value = scene.red;
      else if (local.team === TEAM_BLUE) value = scene.blue;
      else return null;
      break;
    case 2:
      value = local.wins;
      break;
    case 3:
      if (local.team === TEAM_RED) value = scene.red;
      else if (local.team === TEAM_BLUE) value = scene.blue;
      else return null;
      break;
    case 4:
      if (!scene.hasObjectives) return null;
      if (local.team === TEAM_RED) value = scene.red;
      else if (local.team === TEAM_BLUE) value = scene.blue;
      else value = Math.max(scene.red, scene.blue);
      break;
    default:
      return null;
  }
  return Math.min(1, Math.max(0, value / scene.objectiveLimit));
}
