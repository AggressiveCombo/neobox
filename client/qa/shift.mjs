// Shift QA instrument. Finds anything on screen that moves without the user asking for it: content that
// appears and then pushes or resizes what was already there, screens whose shared anchors (page head, Back,
// title, content column) sit in different places, and actions (folds, menus, errors, toasts, hover and focus)
// that move things they did not touch.
//
// Why the earlier instruments missed these: layout.mjs checks a few named regions around one action at a time,
// and its API responses arrive before first paint on a local server. Real servers answer later, and the centring
// of short pages by their own height moves their content as soon as anything grows. Neither shows on a local server
// with one screen at a time.
//
// How it works: every same-origin API call is held API_DELAY_MS and every web font FONT_DELAY_MS, so data that
// arrives late is exercised. For each surface the instrument samples every visible element's box
// (getBoundingClientRect, keyed by element identity) every SAMPLE_STEP_MS for SAMPLE_MS after the surface appears; an
// element present in two samples whose box moved fails it. Chromium also reports layout-shift entries
// (hadRecentInput false, so no user input is blamed). Hub pages share anchors: the page head's title and Back button,
// and the content column's top, x and width, which must match the first hub page seen at that viewport.
//
// Intended motion is excluded, narrowly, and only while it is happening or by its nature:
//   - an element with a running animation or transition, and everything inside it, while the animation runs
//     (screen crossfades, button and panel transitions);
//   - an element with a CSS transform, and everything inside it (hover lifts, the drum, slide-in panels). A transform
//     moves the painted box but not the layout, so a layout shift is still caught in the elements beside it;
//   - canvases and SVG internals (the game view draws its own frames; icons have fixed boxes);
//   - fixed-position overlays (toasts, dialogs, the rotate gate). They take no room in the page; the scrollbar check
//     still catches a dialog that takes the page's scrollbar away.
//   - boxes with no width or no height (an empty list or status line shows nothing, so its move is not seen);
//   - a change of an element's height alone: it grew or shrank below what it shows (a list filling in). Whatever it
//     pushes is still a move of the elements below it;
//   - layout-shift entries whose only source is a screen root (#ui's child): the same root switching views (Training's
//     loading page to its game view) is a screen change, which the anchors check covers;
//   - the scroll Playwright makes to bring a control into view before clicking it (done before the "before" sample).
//
// Surfaces, each run at 1920x1080, 1366x768, 1280x720, phone 390x844 and phone landscape 844x390, on every engine:
//   tour.WxH    signed in: every hub page (Training, Practice, Library, Friends, Replay, Settings, About, Profile, Quick
//               play, Browse rooms, News, Privacy, Terms, Doctor), the map editor, the create-room dialog, a room lobby,
//               practice play and the offline page.
//   guest.WxH   the guest home: a name the server refuses shows its hint under the field and must not move the drum.
//   match.WxH   a running match: opening the in-match Menu must not move the HUD.
//
// Actions per surface:
//   none  nothing that was visible may move: hover, focus, errors and hints under a field, dialogs and menus that open
//         as overlays, label swaps (a button that grows when it says "Link copied").
//   fold  a control that opens content in place. Everything above it keeps its place; the control's own row keeps
//         its y; content outside the control's box keeps its x and width. Content the fold reveals or pushes down
//         inside its box, and content below it, may move: that is the reflow the user asked for.
//
// Keys: shift.moves (boxes that moved), shift.shifts (layout-shift entries with no input), shift.anchors (anchor
// differences from the first hub page), shift.overlaps (controls drawn over other controls once the surface settles,
// see overlapFn), shift.surfaces.failing (surfaces that failed).
// Self-test (QA_SELF_TEST=shift-inject): the Library surface gets a 24 px top margin on its page head one second
// after it appears, so the tour must FAIL there. Run it with its own QA_OUT and QA_CASES=tour.1920x1080.
//
// Usage:  cd client && QA_OUT=C:/Users/aggressivecombo/neobox-scratch/qa/shift bun qa/shift.mjs
//         (QA_ENGINES=chromium narrows the engines; QA_CASES=tour.1366 narrows the cases by prefix)

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  NavError,
  Results,
  button,
  createRoom,
  dismissPhoneSplash,
  joinByInvite,
  launchEngine,
  menuName,
  navTo,
  outDir,
  rel,
  roomTitle,
  runCleanups,
  selectedEngines,
  selfTestMode,
  shot,
  signUp,
  sleep,
  startMatch,
  startPractice,
  startServer,
  uniqueName,
  writeIndex,
} from "./lib-qa.mjs";
import { gotoApp } from "../e2e/lib.mjs";

const mode = selfTestMode();
const TOL = 0.5; // px: below this a sub-pixel difference is not a move
const LS_TOL = 0.0005; // layout-shift score below this is noise
const OVERLAP_PX = 2; // px on both axes: controls that touch or share a border are not drawn over each other
const API_DELAY_MS = 600; // an API response arrives this late (public-server latency, a slow page)
const FONT_DELAY_MS = 1200; // a web font arrives this late (the fallback font shows first)
const SAMPLE_MS = 3000; // how long each surface is watched after it appears
const SAMPLE_STEP_MS = 200;
const ACTION_SETTLE_MS = 600; // an action's reaction (a fold, a toast, a label swap) is finished by then
const INJECT_AT_MS = 1000;
const INJECT_CSS = "#ui main.page > .page-head{margin-top:24px!important}";
// Static assets are not delayed: a page's code comes from the cache of a warm visit. Fonts and API calls are.
const ASSET_RE = /\.(js|mjs|css|wasm|png|jpe?g|gif|webp|svg|ico|webmanifest|mp3|ogg|wav|m4a|map)(\?.*)?$/i;
const FONT_RE = /\.(woff2?|ttf|otf)(\?.*)?$/i;
const PAGE_BUTTON = "#ui main.page button";
const COLLAPSED = "#ui main.page [aria-expanded='false']";

export const VIEWPORTS = [
  { width: 1920, height: 1080 },
  { width: 1366, height: 768 },
  { width: 1280, height: 720 },
  { width: 390, height: 844, phone: true },
  { width: 844, height: 390, phone: true },
];

// Installed before any page code: every layout-shift entry, kept for the instrument to read.
const LS_INIT = () => {
  window.__lsEntries = [];
  const name = (n) => {
    if (!n || n.nodeType !== 1) return "?";
    const cls = typeof n.className === "string" && n.className.trim() ? `.${n.className.trim().split(/\s+/).slice(0, 2).join(".")}` : "";
    return `${n.nodeName.toLowerCase()}${n.id ? `#${n.id}` : ""}${cls}`;
  };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        const nodes = (e.sources ?? []).map((s) => s.node);
        // A screen root (a direct child of #ui) that moves is the same root switching views (Training's loading page to
        // its game view): a screen change, which the anchors check covers, not content moving inside a screen.
        const root = nodes.length > 0 && nodes.every((n) => n?.parentElement?.id === "ui");
        window.__lsEntries.push({ v: e.value, t: e.startTime, rec: e.hadRecentInput, root, src: nodes.map(name) });
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {
    // no layout-shift entries in this engine: the box sampling still runs
  }
};

// Boxes of every visible element, keyed by element identity so a box can be compared with the same element in the
// next sample. Skipped: fixed overlays, canvases, SVG internals, anything animated or transformed (and its descendants).
// With `fold`, `trigger` is the control: its box and the box of its container are recorded for the fold rule.
function snapFn({ trigger, at, fold }) {
  const ids = (window.__shiftIds ??= new WeakMap());
  window.__shiftSeq ??= 0;
  const moving = new Set();
  for (const a of document.getAnimations()) if (a.effect?.target) moving.add(a.effect.target);
  for (const el of document.body.querySelectorAll("*")) if (getComputedStyle(el).transform !== "none") moving.add(el);
  const skip = (el) => {
    for (let n = el; n; n = n.parentElement) if (moving.has(n)) return true;
    return false;
  };
  const trig = trigger ? (document.querySelectorAll(trigger)[at] ?? null) : null;
  const trigTop = trig ? trig.getBoundingClientRect().top : null;
  const box = fold && trig ? trig.parentElement : null;
  const describe = (el) => {
    const cls = typeof el.className === "string" && el.className.trim() ? `.${el.className.trim().split(/\s+/)[0]}` : "";
    const text = el.children.length === 0 ? (el.textContent ?? "").trim().slice(0, 24) : "";
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${cls}${text ? ` "${text}"` : ""}`;
  };
  const items = [];
  for (const el of document.body.querySelectorAll("*")) {
    if (el instanceof SVGElement && el.tagName.toLowerCase() !== "svg") continue;
    if (el.tagName === "CANVAS" || el.closest("canvas")) continue;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.position === "fixed") continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue; // an empty box shows nothing, so its move is not seen
    if (skip(el)) continue;
    let id = ids.get(el);
    if (id === undefined) {
      id = ++window.__shiftSeq;
      ids.set(el, id);
    }
    items.push({ id, x: r.x, y: r.y, w: r.width, h: r.height, d: describe(el), inBox: box ? box.contains(el) : false });
  }
  return { items, trigTop };
}

// Controls drawn over other controls: two visible buttons, inputs, selects, links or summaries of the same layer whose
// visible boxes intersect by more than OVERLAP_PX on both axes, neither inside the other. A control that does not fit
// its toolbar lands on its neighbour (the editor's outline width box once covered the zoom buttons); no shift check sees
// that, because nothing moves.
//   - Visible box: each line box of an inline control (a link that wraps has one per line; its bounding box would
//     cover the next link), cut to every ancestor that clips its overflow (content scrolled under a footer is hidden).
//   - Layer: the nearest fixed-position ancestor (#ui for pages, the HUD, a splash or toast). An overlay is meant to
//     cover the layer under it, so controls of different layers are not compared. An open modal dialog covers the
//     page, so only its controls are compared.
//   - Skipped: the leaving screen of a crossfade (inert), controls with opacity 0 (a file input kept under its label).
function overlapFn(OVERLAP_PX) {
  const sel = "button, input:not([type=hidden]), select, textarea, a[href], summary, [role=button]";
  const shown = (el) => {
    if (el.closest("[inert], .screen-out")) return false;
    for (let n = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return false;
    }
    return true;
  };
  const describe = (el) => {
    const label = el.getAttribute("aria-label") ?? el.getAttribute("title") ?? (el.textContent ?? "").trim().slice(0, 20);
    const cls = typeof el.className === "string" && el.className.trim() ? `.${el.className.trim().split(/\s+/)[0]}` : "";
    return `${el.tagName.toLowerCase()}${cls}${label ? ` "${label}"` : ""}`;
  };
  const layerOf = (el) => {
    for (let n = el; n; n = n.parentElement) if (getComputedStyle(n).position === "fixed") return n;
    return document.documentElement;
  };
  const visibleRects = (el) => {
    const inline = getComputedStyle(el).display.startsWith("inline") && !/^(BUTTON|INPUT|SELECT|TEXTAREA)$/.test(el.tagName);
    let rects = [...(inline ? el.getClientRects() : [el.getBoundingClientRect()])].map((r) => ({ l: r.left, t: r.top, r: r.right, b: r.bottom }));
    for (let n = el.parentElement; n && rects.length; n = n.parentElement) {
      const cs = getComputedStyle(n);
      const clipX = cs.overflowX !== "visible";
      const clipY = cs.overflowY !== "visible";
      if (clipX || clipY) {
        const c = n.getBoundingClientRect();
        rects = rects
          .map((r) => ({ l: clipX ? Math.max(r.l, c.left) : r.l, t: clipY ? Math.max(r.t, c.top) : r.t, r: clipX ? Math.min(r.r, c.right) : r.r, b: clipY ? Math.min(r.b, c.bottom) : r.b }))
          .filter((r) => r.r > r.l && r.b > r.t);
      }
      if (cs.position === "fixed") break;
    }
    return rects;
  };
  const modal = [...document.querySelectorAll("dialog[open]")].filter((d) => d.matches(":modal")).pop() ?? null;
  const ctrls = [...(modal ?? document).querySelectorAll(sel)]
    .filter(shown)
    .map((el) => ({ el, rects: visibleRects(el), layer: layerOf(el) }))
    .filter(({ rects }) => rects.length > 0);
  const out = [];
  for (let i = 0; i < ctrls.length; i++) {
    for (let j = i + 1; j < ctrls.length; j++) {
      const a = ctrls[i];
      const b = ctrls[j];
      if (a.layer !== b.layer || a.el.contains(b.el) || b.el.contains(a.el)) continue;
      let worst = null;
      for (const p of a.rects) {
        for (const q of b.rects) {
          const ox = Math.min(p.r, q.r) - Math.max(p.l, q.l);
          const oy = Math.min(p.b, q.b) - Math.max(p.t, q.t);
          if (ox > OVERLAP_PX && oy > OVERLAP_PX && (worst === null || ox * oy > worst.ox * worst.oy)) worst = { ox, oy };
        }
      }
      if (worst) out.push(`overlap ${describe(a.el)} × ${describe(b.el)} (${worst.ox.toFixed(0)}x${worst.oy.toFixed(0)} px)`);
    }
  }
  return out.slice(0, 20);
}

// The shared anchors of a hub page: the page head's title and Back, and the first content box below the head.
function anchorsFn() {
  const box = (el) => {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: b.x, y: b.y, w: b.width };
  };
  const main = document.querySelector("#ui main.page");
  const head = main?.querySelector(":scope > .page-head") ?? null;
  const content = main ? ([...main.children].find((e) => !e.matches(".page-head")) ?? null) : null;
  return { head: head !== null, h1: box(head?.querySelector("h1")), back: box(head?.querySelector(".page-back")), content: box(content) };
}

// Compares two samples. `fold` applies the fold rule (see the header); otherwise every box present in both must be
// unchanged in x, y, w and h. Returns one line per element that moved.
function compareSnaps(before, after, fold) {
  const bm = new Map(before.items.map((i) => [i.id, i]));
  const moves = [];
  for (const a of after.items) {
    const b = bm.get(a.id);
    if (!b) continue;
    let keys = ["x", "y", "w", "h"];
    if (fold) {
      const t = before.trigTop;
      if (b.y + b.h <= t + TOL) keys = ["x", "y", "w", "h"]; // above the control: nothing moves
      else if (b.y <= t + TOL) keys = ["x", "y", "w"]; // the control's own row keeps its place
      else if (b.inBox) keys = []; // revealed or pushed down inside the control's box: the reflow
      else keys = ["x", "w"]; // outside the box and below: only vertical reflow is allowed
    }
    const changed = keys.filter((k) => Math.abs(a[k] - b[k]) > TOL);
    // Only the bottom edge moved: the element grew or shrank below everything it shows (a list filling in). What it
    // pushes is still caught, as a move of the elements below it.
    if (changed.length === 1 && changed[0] === "h") continue;
    if (changed.length) moves.push(`${b.d} ${changed.map((k) => `${k} ${b[k].toFixed(0)}→${a[k].toFixed(0)}`).join(" ")}`);
  }
  return moves;
}

// A hub page's anchors must match the first hub page's (same title, Back and content column, see the header).
// Returns one line per anchor that differs, with both values.
function anchorDiffs(ref, cur) {
  const pairs = [
    ["h1.x", ref.h1?.x, cur.h1?.x],
    ["h1.y", ref.h1?.y, cur.h1?.y],
    ["back.x", ref.back?.x, cur.back?.x],
    ["back.y", ref.back?.y, cur.back?.y],
    ["content.x", ref.content?.x, cur.content?.x],
    ["content.y", ref.content?.y, cur.content?.y],
    ["content.w", ref.content?.w, cur.content?.w],
  ];
  return pairs
    .filter(([, a, b]) => a !== undefined && b !== undefined && a !== null && b !== null && Math.abs(a - b) > TOL)
    .map(([k, a, b]) => `anchor ${k} ${a.toFixed(0)}→${b.toFixed(0)}`);
}

const snapshot = (page, opts = {}) => page.evaluate(snapFn, opts);
const firstLine = (err) => String(err?.message ?? err).split("\n")[0];

// Hover and focus on the first three buttons of the page that are fully in view (a scroll would move everything and
// is not a shift the user caused). `touch` runs in the page and returns the button's centre for a hover or focuses it.
function touch({ i, focus }) {
  const visible = [...document.querySelectorAll("#ui main.page button")].filter((b) => {
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && !b.disabled;
  });
  const b = visible[i];
  if (!b) return null;
  if (focus) {
    b.focus({ preventScroll: true });
    return null;
  }
  const r = b.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}

async function hoverFocusActions() {
  const acts = [];
  for (let i = 0; i < 3; i++) {
    acts.push({
      id: `hover.${i}`,
      rule: "none",
      run: async (c) => {
        const at = await c.page.evaluate(touch, { i, focus: false });
        if (at) await c.page.mouse.move(at.x, at.y);
      },
    });
    acts.push({
      id: `focus.${i}`,
      rule: "none",
      run: (c) => c.page.evaluate(touch, { i, focus: true }),
    });
  }
  // The first collapsed control of the page opens its content in place.
  acts.push({ id: "expand", rule: "fold", trigger: COLLAPSED, at: 0, run: (c) => c.page.locator(COLLAPSED).first().click({ timeout: 3000 }) });
  return acts;
}

const home = async (c) => {
  await gotoApp(c.page, c.base);
  await menuName(c.page).waitFor();
  await dismissPhoneSplash(c.page);
};
const to = (label) => async (c) => {
  await home(c);
  await navTo(c.page, label);
};
const hub = (id, label) => ({ id, hub: true, reach: to(label), actions: "hub" });
const onMenu = (id, label) => ({
  id,
  hub: true,
  reach: async (c) => {
    await home(c);
    await button(c.page.locator("#ui"), label).click();
  },
  actions: "hub",
});

// Each surface: how to reach it (`reach`), whether it is a hub page (its anchors are compared), and its actions
// (`actions: "hub"` expands to the hover, focus and fold actions above).
const TOUR = [
  { id: "menu", reach: home },
  hub("training", "Training"),
  hub("practice", "Practice"),
  hub("library", "Library"),
  hub("friends", "Friends"),
  hub("replay", "Replay"),
  hub("settings", "Settings"),
  hub("about", "About"),
  hub("profile", "Profile"),
  hub("quick", "Quick play"),
  hub("browse", "Browse rooms"),
  { id: "news", reach: to("News") },
  {
    id: "editor",
    reach: to("Map editor"),
    actions: [{ id: "menu-open", rule: "none", run: (c) => c.page.locator(".editor-menu-toggle").click({ timeout: 3000 }) }],
  },
  onMenu("privacy", "Privacy"),
  onMenu("terms", "Terms"),
  { id: "doctor", hub: true, reach: (c) => gotoApp(c.page, new URL("/doctor", c.base).href), actions: "hub" },
  {
    id: "new-room",
    reach: async (c) => {
      await to("Browse rooms")(c);
      await button(c.page, "New room").click();
      await c.page.getByText("Create a room", { exact: true }).waitFor();
    },
  },
  {
    id: "room-lobby",
    reach: (c) => createRoom(c.h, c.base, uniqueName("shift")),
    actions: [
      {
        id: "more-settings",
        rule: "fold",
        trigger: "details.room-all-settings > summary",
        run: (c) => c.page.locator("details.room-all-settings > summary").click({ timeout: 3000 }),
      },
      { id: "invite", rule: "none", target: "button:has-text('Invite')", run: (c) => button(c.page, "Invite").click({ timeout: 3000 }) },
    ],
  },
  { id: "practice-play", reach: (c) => startPractice(c.h, c.base, null, { pixels: false }) },
  {
    id: "offline",
    // Last on the tour: the network stays off. Its failed requests are the state under test, not problems (see runSurfaces).
    offline: true,
    reach: async (c) => {
      await home(c);
      await c.h.context.setOffline(true);
      await navTo(c.page, "Browse rooms");
    },
  },
];

const GUEST = [
  {
    id: "menu-name",
    reach: home,
    actions: [
      { id: "name-refused", rule: "none", run: (c) => menuName(c.page).fill("bad!") },
      { id: "name-accepted", rule: "none", run: (c) => menuName(c.page).fill("ok") },
    ],
  },
];

const MATCH = [
  {
    id: "match-hud",
    reach: async () => {},
    actions: [{ id: "hud-menu", rule: "none", run: (c) => c.page.locator(".hud-menu-btn").click({ timeout: 3000 }) }],
  },
];

// Holds same-origin API calls and fonts. Registered after the Scenario's own route, so it runs first (Playwright runs
// the latest route first) and then falls through to it. Navigations and static assets pass straight through.
async function delayNetwork(context, base) {
  const origin = new URL(base).origin;
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = req.url();
    if (new URL(url).origin !== origin || req.isNavigationRequest()) return route.fallback();
    if (FONT_RE.test(url)) await sleep(FONT_DELAY_MS);
    else if (!ASSET_RE.test(url)) await sleep(API_DELAY_MS);
    return route.fallback();
  });
}

async function openShiftContext(s, base, label, vp, name) {
  const h = await s.open(label, { phone: !!vp.phone, viewport: { width: vp.width, height: vp.height }, name });
  await h.context.addInitScript(LS_INIT);
  await delayNetwork(h.context, base);
  return h;
}

function finish(r) {
  r.pass = r.moves.length === 0 && r.shifts.length === 0 && r.anchors.length === 0 && r.overlaps.length === 0 && r.problems.length === 0;
  return r;
}

// Runs one surface: samples it for SAMPLE_MS after it appears, checks its anchors against the first hub page, runs its
// actions and records what moved. A failing surface gets a screenshot in the engine's evidence folder.
async function runSurface(c, surf, ctx) {
  const r = { id: surf.id, moves: [], shifts: [], anchors: [], overlaps: [], problems: [], evidence: null };
  try {
    await surf.reach(c);
  } catch (err) {
    if (err instanceof NavError) throw err;
    r.problems.push(`reach: ${firstLine(err)}`);
    return finish(r);
  }
  const page = c.page;
  const lsFrom = await page.evaluate(() => (window.__lsEntries ?? []).length);
  const timer = mode === "shift-inject" && surf.id === "library" ? setTimeout(() => void page.addStyleTag({ content: INJECT_CSS }).catch(() => {}), INJECT_AT_MS) : null;
  let prev = await snapshot(page);
  const t0 = Date.now();
  while (Date.now() - t0 < SAMPLE_MS) {
    await sleep(SAMPLE_STEP_MS);
    const cur = await snapshot(page);
    r.moves.push(...compareSnaps(prev, cur, false));
    prev = cur;
  }
  clearTimeout(timer);
  r.shifts = (await page.evaluate((from) => (window.__lsEntries ?? []).slice(from), lsFrom))
    .filter((e) => !e.rec && !e.root && e.v > LS_TOL)
    .map((e) => `layout-shift ${e.v.toFixed(4)} at ${e.t.toFixed(0)} ms: ${e.src.join(", ") || "?"}`);
  r.overlaps = await page.evaluate(overlapFn, OVERLAP_PX);
  if (surf.hub) {
    const cur = await page.evaluate(anchorsFn);
    if (cur.head) {
      if (ctx.ref === null) ctx.ref = { ...cur, from: surf.id };
      else r.anchors = anchorDiffs(ctx.ref, cur).map((d) => `${d} (${ctx.ref.from}→${surf.id})`);
    }
  }
  const actions = surf.actions === "hub" ? await hoverFocusActions() : (surf.actions ?? []);
  for (const act of actions) {
    const opts = act.rule === "fold" ? { trigger: act.trigger, at: act.at ?? 0, fold: true } : {};
    // Playwright scrolls a control into view before it clicks it: that scroll happens first, so it is not the action's.
    const target = act.target ?? act.trigger;
    if (target) await page.locator(target).nth(act.at ?? 0).scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    const before = await snapshot(page, opts);
    if (act.rule === "fold" && before.trigTop === null) continue; // this page has no such control
    try {
      await act.run(c);
    } catch (err) {
      r.problems.push(`${act.id}: ${firstLine(err)}`);
      continue;
    }
    await sleep(ACTION_SETTLE_MS);
    const after = await snapshot(page, opts);
    r.moves.push(...compareSnaps(before, after, act.rule === "fold").map((m) => `${act.id}: ${m}`));
  }
  return finish(r);
}

// What the browser and the app log for requests refused while the context is offline: Chromium, Firefox and WebKit
// network errors, and the app's own report that its sound effects could not load.
const OFFLINE_NOISE = /ERR_INTERNET_DISCONNECTED|NetworkError|Failed to fetch|Load failed|network connection was lost|not connected to the internet|WebKit encountered an internal error|Sound effects failed to load/i;

async function runSurfaces(c, surfaces, ctx) {
  const results = [];
  for (const surf of surfaces) {
    // From here on the network is off (the offline surface is last): what it logs is filtered when the case ends.
    if (surf.offline) ctx.offlineFrom = c.h.problems.length;
    const r = await runSurface(c, surf, ctx);
    if (!r.pass) {
      const dir = path.join(outDir(), "evidence", `shift-${ctx.engine}`);
      const base = path.join(dir, `${ctx.tag}-${surf.id}`.replaceAll(/[^\w.\-]+/g, "_"));
      const saved = await shot(c.page, `${base}.png`).catch(() => null);
      r.evidence = saved ? rel(saved) : null;
      // every move, shift and anchor difference of the surface (the case detail shows the first two)
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${base}.json`, JSON.stringify({ moves: r.moves, shifts: r.shifts, anchors: r.anchors, overlaps: r.overlaps, problems: r.problems }, null, 1));
    }
    results.push(r);
    const why = [...r.moves, ...r.shifts, ...r.anchors, ...r.overlaps, ...r.problems];
    console.log(`  ${r.pass ? "ok  " : "MOVE"} ${surf.id}${r.pass ? "" : `: ${why.length} (${why.slice(0, 2).join(" | ")})`}`);
  }
  return results;
}

function recordResults(results) {
  const failing = results.filter((r) => !r.pass);
  const sum = (key) => results.reduce((n, r) => n + r[key].length, 0);
  const detail = failing
    .map((r) => {
      const why = [...r.moves, ...r.shifts, ...r.anchors, ...r.overlaps, ...r.problems];
      return `${r.id} (${why.length}): ${why.slice(0, 2).join(" | ")}`;
    })
    .join("; ");
  return {
    pass: failing.length === 0,
    detail: detail || undefined,
    metrics: {
      "shift.surfaces": results.length,
      "shift.surfaces.failing": failing.length,
      "shift.moves": sum("moves"),
      "shift.shifts": sum("shifts"),
      "shift.anchors": sum("anchors"),
      "shift.overlaps": sum("overlaps"),
    },
    evidence: failing.map((r) => r.evidence).filter(Boolean),
  };
}

async function tourCase(s, base, vp, engine, tag) {
  const name = uniqueName("shift");
  const h = await openShiftContext(s, base, "tour", vp, name);
  await signUp(h, base, name);
  await gotoApp(h.page, base);
  await menuName(h.page).waitFor();
  await dismissPhoneSplash(h.page);
  const ctx = { ref: null, engine, tag, offlineFrom: null };
  const results = await runSurfaces({ page: h.page, base, h }, TOUR, ctx);
  // Requests refused while offline are the state under test; entries logged before it are kept.
  if (ctx.offlineFrom !== null) h.problems = [...h.problems.slice(0, ctx.offlineFrom), ...h.problems.slice(ctx.offlineFrom).filter((p) => !OFFLINE_NOISE.test(p))];
  return recordResults(results);
}

async function guestCase(s, base, vp, engine, tag) {
  const h = await openShiftContext(s, base, "guest", vp, undefined);
  const results = await runSurfaces({ page: h.page, base, h }, GUEST, { ref: null, engine, tag });
  return recordResults(results);
}

// A two-player match, opened at this viewport (matchWithGuest takes no viewport, so the setup is spelled out here).
async function matchCase(s, base, vp, engine, tag) {
  const hostName = uniqueName("host");
  const guestName = uniqueName("guest");
  const roomName = uniqueName("room");
  const host = await openShiftContext(s, base, "host", vp, hostName);
  const code = await createRoom(host, base, roomName, { isPublic: true });
  await dismissPhoneSplash(host.page);
  const guest = await openShiftContext(s, base, "guest", vp, guestName);
  await joinByInvite(guest, base, code, roomName);
  await roomTitle(guest.page, roomName).waitFor();
  await dismissPhoneSplash(guest.page);
  await host.page.locator("li.room-player").filter({ hasText: guestName }).waitFor();
  await startMatch(host, [guest]);
  const results = await runSurfaces({ page: host.page, base, h: host }, MATCH, { ref: null, engine, tag });
  return recordResults(results);
}

const CASES = VIEWPORTS.flatMap((vp) => {
  const tag = `${vp.width}x${vp.height}`;
  return [
    { id: `tour.${tag}`, run: (s, base, engine) => tourCase(s, base, vp, engine, `tour-${tag}`) },
    { id: `guest.${tag}`, run: (s, base, engine) => guestCase(s, base, vp, engine, `guest-${tag}`) },
    { id: `match.${tag}`, run: (s, base, engine) => matchCase(s, base, vp, engine, `match-${tag}`) },
  ];
});

const only = process.env.QA_CASES ? process.env.QA_CASES.split(",") : null;

for (const engine of selectedEngines()) {
  const browser = await launchEngine(engine, { scrollbars: true }); // classic scrollbars: one that appears is a move
  const results = new Results("shift", engine);
  for (const c of CASES) {
    if (only && !only.some((p) => c.id.startsWith(p))) continue;
    const srv = await startServer();
    await results.case(c.id, (s) => c.run(s, srv.base, engine), { browser, base: srv.base, info: false });
  }
  results.save();
}

writeIndex();
await runCleanups();
