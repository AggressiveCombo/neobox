// Player looks: the second colour, block pattern or own drawing, title and banner beside the main colour.
// The catalogue is client/src/looks.json (the server embeds the same file). The rules here mirror
// crates/net/src/look.rs, which decides what others see; the client uses them for its own previews.

import catalogue from "./looks.json";

export interface Look {
  /** Second colour (0xRRGGBB) of the pattern. */
  color2: number;
  /** A pattern id from the catalogue, or `CUSTOM` for the player's own `cells`. */
  pattern: string;
  /** The drawing: 8 rows of 8 cells, 2 bits a cell, as 32 hex digits; null until drawn. */
  cells: string | null;
  /** Title id, or "" for none. */
  title: string;
  /** Banner id, or "" for none. */
  banner: string;
}

/** What a moderator has taken away from an account's drawing. */
export interface DrawingRule {
  blocked: boolean;
  /** A removed drawing's cells ("" for none), not shown again. */
  removed: string;
}

export const PLAIN = "plain";
export const CUSTOM = "custom";
export const DEFAULT_LOOK: Look = { color2: 0x1b1b1b, pattern: PLAIN, cells: null, title: "", banner: "" };
const NO_RULE: DrawingRule = { blocked: false, removed: "" };

export interface Unlock {
  id: string;
  name: string;
  level: number;
}
export interface Pattern extends Unlock {
  /** 8 rows of 8 ink digits (0 main colour, 1 second colour, 2 near-black, 3 near-white). */
  grid: readonly string[];
}

export const PATTERNS: readonly Pattern[] = catalogue.patterns;
export const BANNERS: readonly Unlock[] = catalogue.banners;
export const TITLES: readonly Unlock[] = catalogue.titles;
/** Level from which an account may draw its own block. */
export const DRAW_LEVEL = catalogue.drawLevel;

const CELLS_RE = /^[0-9a-f]{32}$/i;

const find = <T extends Unlock>(list: readonly T[], id: unknown): T | undefined => list.find((i) => i.id === id);

/** Accept anything (old or hand-edited storage, server copies) and return a well-formed look. */
export function sanitizeLook(raw: unknown): Look {
  const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const id = (list: readonly Unlock[], v: unknown) => find(list, v)?.id ?? "";
  const cells = typeof o.cells === "string" && CELLS_RE.test(o.cells) ? o.cells.toLowerCase() : null;
  const color2 = o.color2;
  return {
    color2: typeof color2 === "number" && Number.isInteger(color2) && color2 >= 0 && color2 <= 0xffffff ? color2 : DEFAULT_LOOK.color2,
    pattern: o.pattern === CUSTOM && cells !== null ? CUSTOM : id(PATTERNS, o.pattern) || PLAIN,
    cells,
    title: id(TITLES, o.title),
    banner: id(BANNERS, o.banner),
  };
}

/** What others see of `look` from an account of `level` (0: a guest) under `rule`. Guests have the second
 *  colour and the level 1 patterns; titles, banners and drawings need an account. */
export function allowedLook(look: Look, level: number, rule: DrawingRule = NO_RULE): Look {
  const has = (list: readonly Unlock[], v: string, at: number) => (find(list, v)?.level ?? Infinity) <= at;
  const drawn = look.pattern === CUSTOM && look.cells !== null && level >= DRAW_LEVEL && !rule.blocked && look.cells !== rule.removed;
  return {
    color2: look.color2,
    pattern: drawn ? CUSTOM : has(PATTERNS, look.pattern, Math.max(level, 1)) ? look.pattern : PLAIN,
    cells: drawn ? look.cells : null,
    title: has(TITLES, look.title, level) ? look.title : "",
    banner: has(BANNERS, look.banner, level) ? look.banner : "",
  };
}

/** The look to draw for another player: with their drawings hidden, their two colours in halves. */
export function shownLook(look: Look, own: boolean, showDrawings: boolean): Look {
  return own || showDrawings || look.pattern !== CUSTOM ? look : { ...look, pattern: "halves", cells: null };
}

/** The 64 inks of a drawing, row by row from the top left: each hex digit is two cells, the first in its high bits. */
export function decodeCells(cells: string): Uint8Array {
  const inks = new Uint8Array(64);
  for (let i = 0; i < 32; i++) {
    const v = parseInt(cells[i], 16);
    inks[2 * i] = v >> 2;
    inks[2 * i + 1] = v & 3;
  }
  return inks;
}

export function encodeCells(inks: Uint8Array): string {
  let out = "";
  for (let i = 0; i < 64; i += 2) out += ((inks[i] << 2) | inks[i + 1]).toString(16);
  return out;
}

/** The inks of the block `look` draws, or null for a plain block (all main colour). */
export function lookGrid(look: Look): Uint8Array | null {
  const inks =
    look.pattern === CUSTOM
      ? look.cells === null
        ? null
        : decodeCells(look.cells)
      : Uint8Array.from(find(PATTERNS, look.pattern)?.grid.join("") ?? "", Number);
  return inks?.some((v) => v !== 0) ? inks : null;
}

/** Cover the non-zero cells of an 8x8 grid with rectangles of one ink: runs along each row, grown downwards while
 *  the same run repeats. Returns [x0, y0, x1, y1, ink] for each, in cells. */
export function patternRects(inks: Uint8Array): number[] {
  const used = new Uint8Array(64);
  const rects: number[] = [];
  const run = (y: number, x0: number, x1: number, ink: number): boolean => {
    for (let x = x0; x < x1; x++) if (inks[y * 8 + x] !== ink || used[y * 8 + x]) return false;
    return true;
  };
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const ink = inks[y * 8 + x];
      if (ink === 0 || used[y * 8 + x]) continue;
      let x1 = x + 1;
      while (x1 < 8 && inks[y * 8 + x1] === ink && !used[y * 8 + x1]) x1++;
      let y1 = y + 1;
      while (y1 < 8 && run(y1, x, x1, ink)) y1++;
      for (let row = y; row < y1; row++) used.fill(1, row * 8 + x, row * 8 + x1);
      rects.push(x, y, x1, y1, ink);
    }
  }
  return rects;
}

export const titleName = (id: string): string => find(TITLES, id)?.name ?? "";

/** What going from level `from` to level `to` unlocks, lowest level first, in words. */
export function unlockedBetween(from: number, to: number): string[] {
  const fresh = (i: { level: number }) => i.level > from && i.level <= to;
  return [
    ...TITLES.filter(fresh).map((i) => ({ level: i.level, text: `${i.name} title` })),
    ...PATTERNS.filter(fresh).map((i) => ({ level: i.level, text: `${i.name} pattern` })),
    ...BANNERS.filter(fresh).map((i) => ({ level: i.level, text: `${i.name} banner` })),
    ...(fresh({ level: DRAW_LEVEL }) ? [{ level: DRAW_LEVEL, text: "Drawing your own block" }] : []),
  ]
    .sort((a, b) => a.level - b.level)
    .map((i) => i.text);
}
