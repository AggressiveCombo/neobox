// The rubric capture plan (RUBRIC rev7, section 2.2): every cell the sweep must cover, by tier.
// Pure data, no browser. A cell is (tier, state, engine, theme, row, axis); a physical run
// is the distinct (engine, theme, row, axis, state) tuple, so a state present in two tiers
// (postgame) is captured once and counted in both.

import { ROW_G_MOCK, TIER_F_ROWS, TIER_P_ROWS, rowById } from "./presets.mjs";

export const ENGINES = ["chromium", "firefox", "webkit"];
export const THEMES = ["light", "dark"];

/** Appearance axes of tier A: reduced motion, forced colours, more contrast, colour-blind palettes. */
export const AXES_A = ["reduce", "forced", "more", "palette-deuteranopia", "palette-protanopia", "palette-tritanopia"];

/** Tier P: page screens, every engine, the 18 viewport rows (T3-notch is added on chromium only). */
export const P_STATES = [
  "menu-anon", "menu-quick", "browse", "room-host", "library-grid", "friends-empty", "settings", "about",
  "privacy", "account-guest", "profile", "menu-news", "postgame", "postgame-user",
];
/** Tier F: fit screens (gameplay, replay, editor), every engine. */
export const F_STATES = ["match-running", "training", "practice-running", "replay-loaded", "editor-empty"];
/** Gameplay screens, which also run under the gamepad mock row. */
export const F_GAMEPLAY = ["match-running", "training", "practice-running"];
/** Tier A, engines x rows x axes: the gameplay, home, room and settings screens. */
export const A_STATES = ["match-running", "menu-anon", "room-host", "settings"];
/** Tier S, canvas states on engines x rows. */
export const S_CANVAS_STATES = ["menu-user", "match-full", "match-kicked", "match-disconnected", "offline-match"];
export const S_STANDALONE = "menu-standalone";
/** Tier S, the remaining states on engines x rows. */
export const S_OTHER_STATES = [
  "create-room", "error-toast", "settings-controls", "account-user", "room-full", "error-404-room", "error-api",
  "toast-invite", "empty-library", "empty-browser", "offline-load", "postgame",
];

/** Cell counts the plan must produce (2386 cells in total). */
export const EXPECTED = { P: 1540, F: 348, A: 288, S: 210 };
export const EXPECTED_TOTAL = 2386;

const rowsA = () => [rowById("T1-M"), rowById("T3-T")];

/** Every planned cell, in a stable order. */
export function planCells() {
  const cells = [];
  const add = (tier, state, engine, theme, row, axis) => cells.push({ tier, state, engine, theme, row, axis });

  for (const state of P_STATES)
    for (const engine of ENGINES)
      for (const theme of THEMES)
        for (const row of TIER_P_ROWS) add("P", state, engine, theme, row, "none");
  for (const state of P_STATES)
    for (const theme of THEMES) add("P", state, "chromium", theme, rowById("T3-notch"), "none");

  for (const state of F_STATES)
    for (const engine of ENGINES)
      for (const theme of THEMES) {
        for (const row of TIER_F_ROWS) add("F", state, engine, theme, row, "none");
        if (F_GAMEPLAY.includes(state)) add("F", state, engine, theme, ROW_G_MOCK, "none");
      }

  for (const state of A_STATES)
    for (const engine of ENGINES)
      for (const theme of THEMES)
        for (const row of rowsA()) for (const axis of AXES_A) add("A", state, engine, theme, row, axis);

  for (const state of S_CANVAS_STATES)
    for (const engine of ENGINES)
      for (const theme of THEMES) for (const row of rowsA()) add("S", state, engine, theme, row, "none");
  for (const engine of ENGINES)
    for (const theme of THEMES) add("S", S_STANDALONE, engine, theme, rowById("T3-T"), "none");
  for (const state of S_OTHER_STATES)
    for (const engine of ENGINES)
      for (const theme of THEMES) for (const row of rowsA()) add("S", state, engine, theme, row, "none");

  return cells;
}

/** Identity of one physical capture; cells that share it run once. */
export const runKey = (c) => [c.engine, c.theme, c.row.id, c.axis, c.state].join("|");

/** Distinct physical runs of the cells, each carrying the list of tiers that name it. */
export function uniqueRuns(cells) {
  const runs = new Map();
  for (const c of cells) {
    const key = runKey(c);
    if (!runs.has(key)) runs.set(key, { ...c, tiers: [] });
    const run = runs.get(key);
    if (!run.tiers.includes(c.tier)) run.tiers.push(c.tier);
  }
  return [...runs.values()];
}

/** Cells matching every given filter (each an array of allowed values; omitted = any). */
export function filterCells(cells, { tiers, states, rows, engines, themes } = {}) {
  const ok = (list, value) => !list || list.includes(value);
  return cells.filter(
    (c) => ok(tiers, c.tier) && ok(states, c.state) && ok(rows, c.row.id) && ok(engines, c.engine) && ok(themes, c.theme),
  );
}

/** Human-readable coverage of one tier: states, rows, engines, axes, themes and the cell count. */
export function describeTier(cells, tier) {
  const mine = cells.filter((c) => c.tier === tier);
  const uniq = (f) => [...new Set(mine.map(f))];
  const lines = [
    `${tier}: ${mine.length} cells, ${uniqueRuns(mine).length} runs`,
    `  states (${uniq((c) => c.state).length}): ${uniq((c) => c.state).join(", ")}`,
    `  rows (${uniq((c) => c.row.id).length}): ${uniq((c) => c.row.id).join(", ")}`,
    `  engines: ${uniq((c) => c.engine).join(", ")}`,
    `  axes: ${uniq((c) => c.axis).join(", ")}; themes: ${uniq((c) => c.theme).join(", ")}`,
  ];
  for (const state of uniq((c) => c.state)) {
    const n = mine.filter((c) => c.state === state).length;
    lines.push(`    ${state}: ${n}`);
  }
  return lines;
}
