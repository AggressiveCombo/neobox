// Lag-band calibration for the editor's physics counter (editor/controller.ts lagVerdict). Measured in the browser, the
// way a player meets it: test play of a map of N 1 x 1 cubes, each its own body, all on screen, in three layouts:
//   static   static cubes in rows, every second one overlapping a neighbour (players build with copy and paste)
//   stacked  static cubes all on one spot (paste in place, again and again)
//   dynamic  dynamic cubes in rows that fall onto the floor and each other (contacts every tick)
// Every animation frame's engine time (localFrame: the physics ticks due, plus the frame's geometry) is recorded for SECS
// seconds on Chromium at CPU throttle 1x (this desktop: a typical device) and 4x (the weakest devices we support).
//
// Bands, from the frame-time p99 (a frame over budget at least once every two seconds at 60 Hz is visible stutter):
//   no lag expected                     4x p99 <= 16.7 ms  (the weakest device still holds 60 fps)
//   may lag on the weakest devices      1x p99 <= 8 ms     (a typical device holds 60 fps with room to spare)
//   laggy on many devices               1x p99 <= 33.3 ms  (a typical device holds 30 fps)
//   probably unplayable on most devices beyond
// Writes client/qa/lag-bands.json: per layout the measurements and the largest count in each band; `staticBands` takes
// the static layout that ends a band first, `dynamicBands` the dynamic layout's. lagVerdict keeps a map in a band while
// its static and dynamic shares of the two ends add up to at most 1 (one weight cannot fit both: static shapes cost far
// less per shape than falling ones, and grow differently). Run (from client/): NEOBOX_DIST=<dist> bun qa/lag-bands.mjs

import { writeFileSync } from "node:fs";
import path from "node:path";
import { QA_DIR, Scenario, launchEngine, menuName, navTo, runCleanups, setCpu, startServer, cdpOf, percentile } from "./lib-qa.mjs";

// The two static layouts share their counts: a layout still inside a band at its largest count would cap the combined
// band at that count. The counts run on until a typical device drops under 30 fps, so every band ends on a measurement
// (rows past the arena cost the same: frame geometry is built for every body, on screen or not).
const STATIC_COUNTS = [250, 500, 1000, 1500, 2000, 3000, 4000, 6000, 9000, 12000, 16000, 24000];
const COUNTS = { static: STATIC_COUNTS, stacked: STATIC_COUNTS, dynamic: [50, 100, 200, 300, 500, 750, 1000, 1500, 2000, 3000] };
const SECS = 4;
const FRAME_60 = 1000 / 60;
const FRAME_30 = 1000 / 30;

/** A map of `n` 1 x 1 cubes on a floor in `layout`. */
function cubes(layout, n) {
  const doc = { b: [{ 1: 0, 2: 0, 3: 0, s: [{ p: [-60, 30, 60, 30, 60, 31, -60, 31] }] }], j: [], s: [{ 1: 0, 2: 29 }], tu: [], gp: [], c: [], set: { aspect: "wide", 3: 80, 15: 200, 16: 100 } };
  for (let i = 0; i < n; i++) {
    const col = i % 60;
    const row = Math.floor(i / 60);
    const at = layout === "stacked" ? [0, 20] : [col * 1.25 - 37 + (layout === "static" && col % 2 ? -0.5 : 0), 27 - row * 1.25];
    doc.b.push({ 1: i + 1, 2: at[0], 3: at[1], ...(layout === "dynamic" ? { 14: 2 } : {}), s: [{ p: [-0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5] }] });
  }
  return doc;
}

/** Frame engine times (ms) of SECS seconds of test play of `doc` at CPU `rate`. */
async function measure(s, doc, rate) {
  const h = await s.open(`lag-${rate}`);
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await page.evaluate((d) => localStorage.setItem("neobox.editor.draft", JSON.stringify(d)), doc);
  await navTo(page, "Map editor");
  await page.locator("canvas.editor-canvas").waitFor();
  await page.getByRole("button", { name: "Test play", exact: true }).click();
  await page.locator(".offline.playing").waitFor();
  await page.waitForTimeout(1500);
  const cdp = await cdpOf(page);
  await setCpu(cdp, rate);
  const times = await page.evaluate(async (secs) => {
    const eng = globalThis.__qaEngine;
    const out = [];
    const orig = eng.localFrame.bind(eng);
    eng.localFrame = (...a) => {
      const t = performance.now();
      try {
        return orig(...a);
      } finally {
        out.push(performance.now() - t);
      }
    };
    await new Promise((r) => setTimeout(r, secs * 1000));
    eng.localFrame = orig;
    return out;
  }, SECS);
  await setCpu(cdp, 1);
  await h.context.close();
  return times;
}

const browser = await launchEngine("chromium");
const srv = await startServer();
const s = new Scenario("lag-bands", { base: srv.base, browser });
/** The largest measured shape count whose frames pass `ok`, or 0. */
const largest = (rows, ok) => rows.filter(ok).reduce((m, r) => Math.max(m, r.shapes), 0);
const layouts = {};
for (const [layout, counts] of Object.entries(COUNTS)) {
  const rows = [];
  for (const n of counts) {
    const row = { shapes: n + 1 };
    for (const rate of [1, 4]) {
      const t = await measure(s, cubes(layout, n), rate);
      row[`x${rate}`] = { frames: t.length, p50: +percentile(t, 50).toFixed(2), p99: +percentile(t, 99).toFixed(2), max: +Math.max(...t).toFixed(2) };
    }
    rows.push(row);
    console.log(layout, JSON.stringify(row));
  }
  const bands = { noLag: largest(rows, (r) => r.x4.p99 <= FRAME_60), mayLag: largest(rows, (r) => r.x1.p99 <= 8), laggy: largest(rows, (r) => r.x1.p99 <= FRAME_30) };
  layouts[layout] = { bands, rows };
  console.log(layout, "bands", JSON.stringify(bands));
}
await srv.stop();
await runCleanups();

const keys = ["noLag", "mayLag", "laggy"];
const staticBands = Object.fromEntries(keys.map((k) => [k, Math.min(layouts.static.bands[k], layouts.stacked.bands[k])]));
const dynamicBands = layouts.dynamic.bands;
const file = path.join(QA_DIR, "lag-bands.json");
writeFileSync(file, `${JSON.stringify({ measured: new Date().toISOString().slice(0, 10), staticBands, dynamicBands, layouts }, null, 2)}\n`);
console.log(`static bands ${JSON.stringify(staticBands)}, dynamic bands ${JSON.stringify(dynamicBands)} -> ${file}`);
