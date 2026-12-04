// Outline instrument: a shape's outline (keys 11 width in the original's reference pixels, 12 colour) draws a ring of
// that width, centred on the shape's edge, in the editor canvas and in a match (Test play runs the same wasm frame
// builder). The ring's thickness is checked against its outer radius, so the canvas scale cancels out: the outline
// is outline * FRAME_W / 919 world units wide, the original's 919 px canvas across the map's frame width. Outline 0
// draws no ring. The draft keeps keys 11 and 12 after a round trip through Test play and the editor.
//
// Usage:  cd client && NEOBOX_DIST=<dist> QA_OUT=<dir> QA_ENGINES=chromium node qa/editor-outline.mjs

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";
import { Results, launchEngine, outDir, runCleanups, selectedEngines, startServer, writeIndex } from "./lib-qa.mjs";

const lib = await import("../e2e/lib.mjs");
const { sleep } = lib;

const DRAFT = "neobox.editor.draft";
const FRAME_W = 30;
const RING = { x: 20, y: 12.5, r: 4 };
const OUTLINE = 6;
const RED = 0xff0000;
// Thickness over outer radius of the ring: w / (r + w / 2), w = OUTLINE * FRAME_W / 919 world units.
const wantRatio = (() => {
  const w = (OUTLINE * FRAME_W) / 919;
  return w / (RING.r + w / 2);
})();
const RATIO_TOL = 0.25;
const MIN_THICK = 3;

const isRed = (r, g, b) => r >= 200 && g <= 60 && b <= 60; // the ring is pure red; the editor's red validation text is not

/** The ring in a canvas screenshot: its red pixels' bounding box, outer radius and thickness on its centre row. */
function ring(png) {
  const { width: w, height: h, data } = png;
  const at = (x, y) => {
    const i = (y * w + x) * 4;
    return isRed(data[i], data[i + 1], data[i + 2]);
  };
  let minX = w;
  let maxX = -1;
  let minY = h;
  let maxY = -1;
  let count = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!at(x, y)) continue;
      count++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (count === 0) return { count };
  const cy = Math.round((minY + maxY) / 2);
  let x = minX;
  while (x <= maxX && !at(x, cy)) x++;
  let thick = 0;
  while (x + thick <= maxX && at(x + thick, cy)) thick++;
  const outer = (maxX - minX + 1) / 2;
  return { count, outer, thick, ratio: thick / outer };
}

/** A draft with one outlined circle at the ring's centre, and a spawn there (the match's camera stays on the ring). */
function draftWith(outline) {
  return {
    b: [{ "1": 1, "2": RING.x, "3": RING.y, s: [{ "1": 1, "2": 0, "3": 0, "7": 0x2040ff, "9": RING.r, "8": true, "11": outline, "12": RED, "14": true }] }],
    j: [],
    s: [{ "1": RING.x, "2": RING.y }],
    tu: [],
    gp: [],
    c: [],
    set: { aspect: "wide", "3": FRAME_W, "15": 40, "16": 25 },
  };
}

const CASES = [
  { id: "outline.ring", outline: OUTLINE },
  { id: "outline.none", outline: 0 },
];

const engines = selectedEngines();
const outDirPath = outDir();
mkdirSync(outDirPath, { recursive: true });

for (const engine of engines) {
  const browser = await launchEngine(engine);
  const results = new Results("editor-outline", engine);
  const srv = await startServer();
  for (const c of CASES) {
    await results.case(
      c.id,
      async (s) => {
        const { page } = await s.open(c.id);
        await page.goto(s.base);
        await lib.menuName(page).waitFor();
        await page.evaluate(([key, doc]) => localStorage.setItem(key, JSON.stringify(doc)), [DRAFT, draftWith(c.outline)]);
        await lib.navTo(page, "Map editor");
        const canvas = page.locator("canvas.editor-canvas");
        await canvas.waitFor({ state: "visible" });
        await sleep(800);
        const editorPng = PNG.sync.read(await canvas.screenshot());
        const editor = ring(editorPng);
        writeFileSync(path.join(outDirPath, `${c.id}.editor.${engine}.png`), PNG.sync.write(editorPng));

        await lib.button(page, "Test play").click();
        await page.locator(".offline.playing .offline-title").waitFor();
        const game = page.locator("canvas.game-canvas");
        await game.waitFor({ state: "visible" });
        await sleep(300);
        const matchPng = PNG.sync.read(await game.screenshot());
        const match = ring(matchPng);
        writeFileSync(path.join(outDirPath, `${c.id}.match.${engine}.png`), PNG.sync.write(matchPng));
        await lib.button(page, "Edit").click();
        await canvas.waitFor({ state: "visible" });

        const kept = await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}"), DRAFT);
        const shape = kept.b?.[0]?.s?.[0] ?? {};
        const keptOk = shape["11"] === c.outline && shape["12"] === RED;

        const fails = [];
        for (const [where, r] of [["editor", editor], ["match", match]]) {
          if (c.outline === 0) {
            if (r.count !== 0) fails.push(`${where}: ${r.count} red px with outline 0`);
          } else if (r.count === 0 || r.thick < MIN_THICK) {
            fails.push(`${where}: ring ${r.count ? `${r.thick}px thick` : "missing"}`);
          } else if (Math.abs(r.ratio - wantRatio) / wantRatio > RATIO_TOL) {
            fails.push(`${where}: thickness/outer ${r.ratio.toFixed(4)}, want ${wantRatio.toFixed(4)} +-${RATIO_TOL * 100}%`);
          }
        }
        if (!keptOk) fails.push(`draft keys 11/12 are ${shape["11"]}/${shape["12"]}, want ${c.outline}/${RED}`);
        const round = (r) => ({ red: r.count, thick: r.thick, outer: r.outer && +r.outer.toFixed(1), ratio: r.ratio && +r.ratio.toFixed(4) });
        return {
          pass: fails.length === 0,
          metrics: { [`editorOutline.${c.id}.editorRatio`]: +(editor.ratio ?? 0).toFixed(4), [`editorOutline.${c.id}.matchRatio`]: +(match.ratio ?? 0).toFixed(4) },
          detail: fails.length ? fails.join("; ") : `editor ${JSON.stringify(round(editor))}, match ${JSON.stringify(round(match))}, want ratio ${wantRatio.toFixed(4)}`,
          evidence: [],
        };
      },
      { browser, base: srv.base },
    );
  }
  await srv.stop();
  results.save();
  await browser.close?.();
}
writeIndex();
await runCleanups();
