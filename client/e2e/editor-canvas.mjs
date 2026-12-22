// Scenarios for working on the editor's canvas: joints and slider tracks, rotate, resize, flip, align, draw order,
// corners, undo while drawing, copies (Alt+drag, another tab) and touch.

import { button, draftWhere, menuName, navTo, savedDraft, sleep, waitStable } from "./lib.mjs";

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
const near = (a, b) => Math.abs(a - b) < 1e-6;

/** Open the solo editor. A new map opens on the middle of its 40 x 25 arena, 30 units across: `at` maps map units to the screen. */
async function openEditor(s, h) {
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Map editor");
  const canvas = page.locator("canvas.editor-canvas");
  await canvas.waitFor({ state: "visible" });
  await page.locator(".editor-loading").waitFor({ state: "hidden" });
  const box = await waitStable(canvas);
  const scale = box.width / 30;
  const at = (x, y) => ({ x: box.x + box.width / 2 + (x - 20) * scale, y: box.y + box.height / 2 + (y - 12.5) * scale });
  return { page, canvas, box, scale, at };
}

async function drag(page, from, to, { steps = 8, alt = false, during } = {}) {
  await page.mouse.move(from.x, from.y);
  if (alt) await page.keyboard.down("Alt");
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps });
  if (during) await during();
  await page.mouse.up();
  if (alt) await page.keyboard.up("Alt");
}

/** Drag a box from (x0, y0) to (x1, y1), starting and ending just inside so the grid snaps to exactly these. */
const drawBox = (page, at, x0, y0, x1, y1, how = drag) => how(page, at(x0 + 0.1, y0 + 0.1), at(x1 - 0.1, y1 - 0.1));

async function click(page, p) {
  await page.mouse.click(p.x, p.y);
  // A second click on the same spot would be read as a double-click.
  await sleep(400);
}

/** Map-space bounds of a draft body (its angle must be 0). */
function bounds(body) {
  const xs = [];
  const ys = [];
  for (const shape of body.s) {
    const ox = (body["2"] ?? 0) + (shape["2"] ?? 0);
    const oy = (body["3"] ?? 0) + (shape["3"] ?? 0);
    for (let i = 0; i < (shape.p?.length ?? 0); i += 2) {
      xs.push(ox + shape.p[i]);
      ys.push(oy + shape.p[i + 1]);
    }
  }
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}

const bodiesAre = (page, what, ok) => draftWhere(page, (d) => ok(d.doc.b ?? []), what).then((d) => d.doc.b);

/** A slider made from a joint, its track drawn and dragged, and played. */
async function editorSlider(s) {
  const h = await s.open("editor-slider");
  const { page, at } = await openEditor(s, h);
  await page.keyboard.press("w");
  await drawBox(page, at, 18, 12, 22, 13);
  await page.keyboard.press("j");
  await click(page, at(20, 12.5));
  await click(page, at(20, 8));
  // Drawn from the body to empty space: the ground is stored as body A.
  await draftWhere(page, (d) => d.doc.j?.length === 1 && d.doc.j[0]["7"] === -1 && d.doc.j[0]["8"] === d.doc.b[0]["1"], "with a ground pivot");
  await page.keyboard.press("q");
  await page.locator(".editor-side").getByLabel("Kind", { exact: true }).selectOption({ label: "Slider" });
  const slider = await draftWhere(page, (d) => d.doc.j[0]["5"] === 2, "with a slider");
  const [j, body] = [slider.doc.j[0], slider.doc.b[0]];
  check(j["7"] === -1 && j["1"] === 12 && j["2"] === 12.5 && j["18"] === 28 && j["19"] === 12.5, `the new track is ${JSON.stringify(j)}`);
  check(body["14"] === 2, "a body on a new slider does not become dynamic");
  // Both ends of the track drag.
  await drag(page, at(28, 12.5), at(26, 9));
  await draftWhere(page, (d) => d.doc.j[0]["18"] === 26 && d.doc.j[0]["19"] === 9, "with the axis end dragged");
  await drag(page, at(12, 12.5), at(13, 14));
  await draftWhere(page, (d) => d.doc.j[0]["1"] === 13 && d.doc.j[0]["2"] === 14, "with the start dragged");
  // Moving the body takes its ground track along, so it does not jump when the match starts.
  await click(page, at(30, 16));
  await drag(page, at(18.5, 12.9), at(18.5, 11.9));
  await draftWhere(page, (d) => d.doc.b[0]["3"] === 11.5 && d.doc.j[0]["2"] === 13 && d.doc.j[0]["19"] === 8, "with the track moved with its body");
  await page.keyboard.press("t");
  await click(page, at(16, 8));
  await button(page, "Test play").click();
  await page.locator(".offline.playing").waitFor();
  await sleep(1500);
  await button(page, "Edit").click();
  await page.locator("canvas.editor-canvas").waitFor({ state: "visible" });
  return "a slider gets a track on the ground, its ends drag, and the track follows its body";
}

/** Rotate, resize, flip, duplicate, align and draw order, each one undo step. */
async function editorArrange(s) {
  const h = await s.open("editor-arrange");
  const { page, at } = await openEditor(s, h);
  const readout = page.locator(".editor-readout");
  await page.keyboard.press("w");
  await drawBox(page, at, 14, 10, 18, 12);
  await page.keyboard.press("q");
  await click(page, at(16, 11));

  // The rotate handle sits past the top-right corner; a quarter turn around the middle.
  const corner = at(18, 10);
  const handle = { x: corner.x + 22, y: corner.y - 22 };
  const c = at(16, 11);
  const r = Math.hypot(handle.x - c.x, handle.y - c.y);
  const a0 = Math.atan2(handle.y - c.y, handle.x - c.x);
  const turned = { x: c.x + r * Math.cos(a0 + Math.PI / 2), y: c.y + r * Math.sin(a0 + Math.PI / 2) };
  await drag(page, handle, turned);
  await bodiesAre(page, "turned a quarter", (b) => Math.abs(b[0]["4"] - Math.PI / 2) < 1e-5);
  await page.keyboard.press("Control+z");
  await bodiesAre(page, "turned back by one undo", (b) => !b[0]["4"]);

  // A box's corner handle resizes it, keeping the opposite corner.
  await drag(page, at(18, 12), at(20, 13), { during: async () => check((await readout.textContent()) === "6 × 3", `resize readout: ${await readout.textContent()}`) });
  await bodiesAre(page, "resized to 6 x 3", (b) => {
    const box = bounds(b[0]);
    return near(box.minX, 14) && near(box.minY, 10) && near(box.maxX, 20) && near(box.maxY, 13) && b[0].s.length === 1;
  });

  await page.keyboard.press("Control+d");
  await bodiesAre(page, "duplicated", (b) => b.length === 2);
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Control+a");
  await button(page, "Align left edges").click();
  await bodiesAre(page, "aligned left", (b) => near(bounds(b[0]).minX, bounds(b[1]).minX));
  await page.keyboard.press("Control+z");
  await bodiesAre(page, "unaligned by one undo", (b) => near(bounds(b[1]).minX - bounds(b[0]).minX, 10.5));

  // A right triangle flips its right angle to the other side.
  await page.keyboard.press("r");
  for (const p of [at(22, 6), at(26, 6), at(22, 9)]) await click(page, p);
  await click(page, at(22, 6));
  await page.keyboard.press("q");
  await click(page, at(23, 7));
  await button(page, "Flip left to right").click();
  await bodiesAre(page, "flipped", (b) => {
    const tri = b.at(-1);
    return tri.s[0].p.some((x, i) => i % 2 === 0 && near(x + tri["2"], 26) && near(tri.s[0].p[i + 1] + tri["3"], 9));
  });

  // Overlapping boxes: send the newer one to the back, so it draws first.
  await click(page, at(30, 18));
  await page.keyboard.press("w");
  await drawBox(page, at, 15, 11, 19, 14);
  await page.keyboard.press("q");
  await click(page, at(18, 13.5));
  await page.keyboard.press("Control+Shift+BracketLeft");
  await bodiesAre(page, "sent to back", (b) => (b.at(-1)["24"] ?? 0) < (b[0]["24"] ?? 0));
  await click(page, at(30, 18));
  await click(page, at(16, 11.5));
  // The click lands on the box drawn on top now: the first one.
  await page.keyboard.press("ArrowUp");
  await bodiesAre(page, "moved the body on top", (b) => bounds(b[0]).minY === 9);

  // Dragging shows what moved.
  await drag(page, at(16, 10), at(17, 10), { during: async () => check((await readout.textContent()).startsWith("Moved 1,"), `move readout: ${await readout.textContent()}`) });
  return "rotate, resize, duplicate, align, flip and draw order, each undone in one step";
}

/** Undo while drawing takes back the last point, never an object already on the map. */
async function editorUndoDrawing(s) {
  const h = await s.open("editor-undo-drawing");
  const { page, at } = await openEditor(s, h);
  await page.keyboard.press("w");
  await drawBox(page, at, 14, 14, 18, 16);
  await page.keyboard.press("r");
  for (const p of [at(20, 8), at(24, 8), at(24, 11)]) await click(page, p);
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await click(page, at(20, 11));
  await click(page, at(22, 12));
  await click(page, at(20, 8));
  const bodies = await bodiesAre(page, "with the triangle", (b) => b.length === 2);
  const pts = bodies[1].s[0].p.map((v, i) => v + (i % 2 ? bodies[1]["3"] : bodies[1]["2"]));
  const got = new Set(Array.from({ length: pts.length / 2 }, (_, i) => `${pts[2 * i]},${pts[2 * i + 1]}`));
  check(got.size === 3 && ["20,8", "20,11", "22,12"].every((p) => got.has(p)), `the two undone points stayed: ${[...got].join(" ")}`);
  return "Ctrl+Z removes polygon points while drawing";
}

/** Corners: a double-click on an edge adds one, Delete removes it; Alt+drag copies; a clip pastes into another tab. */
async function editorCorners(s) {
  const h = await s.open("editor-corners", { clipboard: true });
  const { page, at, scale } = await openEditor(s, h);
  await page.keyboard.press("w");
  await drawBox(page, at, 14, 10, 22, 14);
  await page.keyboard.press("q");
  await page.mouse.dblclick(at(18, 12).x, at(18, 12).y);
  await page.locator(".editor-scope").waitFor({ state: "visible" });
  await sleep(400);
  await click(page, at(18, 12));
  await page.mouse.dblclick(at(18, 10).x, at(18, 10).y);
  await bodiesAre(page, "with a fifth corner", (b) => b[0].s[0].p.length === 10);
  await page.keyboard.press("Delete");
  await bodiesAre(page, "with the corner removed", (b) => b[0].s[0].p.length === 8 && b[0].s.length === 1);
  await page.keyboard.press("Escape");
  await page.locator(".editor-scope").waitFor({ state: "hidden" });

  // A small body moves when dragged just off its middle: no corner hijacks the drag.
  await page.keyboard.press("w");
  await drawBox(page, at, 26, 10, 27, 11);
  await page.keyboard.press("q");
  await click(page, at(26.5, 10.5));
  const off = { x: at(26.5, 10.5).x + 8, y: at(26.5, 10.5).y };
  await drag(page, off, { x: off.x + 2 * scale, y: off.y });
  await bodiesAre(page, "moved, not bent", (b) => near(bounds(b[1]).minX, 28) && near(bounds(b[1]).maxX, 29));

  await drag(page, at(28.5, 10.5), at(28.5, 13.5), { alt: true });
  await bodiesAre(page, "copied by Alt+drag", (b) => b.length === 3 && near(bounds(b[1]).minY, 10) && near(bounds(b[2]).minY, 13));
  await page.keyboard.press("Control+c");
  const text = await page.evaluate(() => navigator.clipboard.readText());
  check(text.startsWith("neobox-clip:"), `copy wrote ${text.slice(0, 40)}`);

  // Ctrl+V reaches another tab's editor as a paste event carrying the system clipboard.
  const other = await s.open("editor-paste");
  const b = await openEditor(s, other);
  await b.page.evaluate((clip) => {
    const data = new DataTransfer();
    data.setData("text/plain", clip);
    // Firefox ignores clipboardData in the constructor
    const paste = Object.defineProperty(new ClipboardEvent("paste", { cancelable: true }), "clipboardData", { value: data });
    window.dispatchEvent(paste);
  }, text);
  await bodiesAre(b.page, "with the pasted copy", (bodies) => bodies.length === 1 && near(bounds(bodies[0]).maxX - bounds(bodies[0]).minX, 1));
  return "corners are added and removed, small bodies move, and copies go by Alt+drag and to another tab";
}

/** Touch: polygon buttons on the canvas, a finger drag, select more and the nudge pad. */
async function editorTouch(s) {
  const h = await s.open("editor-touch", { phone: true });
  const { page, at } = await openEditor(s, h);
  const cdp = await h.context.newCDPSession(page);
  const touch = async (from, to) => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
    for (let i = 1; i <= 6; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x + ((to.x - from.x) * i) / 6, y: from.y + ((to.y - from.y) * i) / 6 }] });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(400);
  };
  const tap = async (p) => {
    await page.touchscreen.tap(p.x, p.y);
    await sleep(400);
  };
  await button(page, "Polygon").click();
  await tap(at(14, 8));
  await tap(at(18, 8));
  await tap(at(25, 16));
  await button(page, "Undo point").click();
  await tap(at(18, 11));
  await tap(at(14, 11));
  await button(page, "Finish").click();
  await bodiesAre(page, "with a four-cornered polygon", (b) => b.length === 1 && b[0].s[0].p.length === 8 && near(bounds(b[0]).maxY, 11));
  await button(page, "Box").click();
  await drawBox(page, at, 22, 14, 26, 16, (_, from, to) => touch(from, to));
  await button(page, "Select").click();
  await touch(at(24, 15), at(24, 18));
  await bodiesAre(page, "moved by a finger", (b) => b.length === 2 && near(bounds(b[1]).minY, 17));
  await button(page, "Select more").click();
  await tap(at(16, 9.5));
  await button(page, "Nudge right").click();
  await bodiesAre(page, "both nudged", (b) => near(bounds(b[0]).minX, 15) && near(bounds(b[1]).minX, 23));
  const draft = await savedDraft(page);
  check(draft.doc.b.length === 2, "touch gestures made extra bodies");
  return "polygon buttons, finger drags, select more and the nudge pad work on a phone";
}

export const editorCanvasScenarios = [
  { name: "editor slider joints", run: editorSlider },
  { name: "editor arrange", run: editorArrange },
  { name: "editor undo while drawing", run: editorUndoDrawing },
  { name: "editor corners and copies", run: editorCorners },
  { name: "editor touch", cdp: true, run: editorTouch },
];
