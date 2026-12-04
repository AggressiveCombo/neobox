// Layout-shift QA instrument. Records the bounding boxes of the layout regions of a screen before and
// after an action and fails when a region that should not move does.
//
// Why the earlier instruments missed these shifts: motion.mjs compares pixels of transitions, temporal.mjs
// and escapes.mjs watch the state of single elements over time, and the dead-control scans look for
// unclickable controls. None of them compares where the regions sit before and after content grows or a
// scrollbar appears, so a column that grows with its chat log, or a page that shifts sideways when its
// scrollbar appears, passes every one of them.
//
// Cases (every selected engine):
//   chat.desktop.WxH    room lobby at 1280x720, 1280x800 and 1440x900: the lobby must fit its window before any message,
//                       then 10 chat messages must not move a region, grow the lobby or scroll it
//   chat.phone          room lobby, 390x844 on the Chat tab: the same, for the phone tab layout
//   scroll.<screen>.<mode>  Settings, Friends, Library, About, Privacy, Account at 1280 wide. The menu is measured with
//                       no scrollbar; then the screen is opened and the viewport is shortened until its page scrolls (a
//                       scrollbar appears). Every region must keep its x and width. Chromium runs with classic
//                       scrollbars (Playwright hides them by default, so their width never shows). mode `native` runs the
//                       engine as it is; mode `nogutter` serves the stylesheet with `scrollbar-gutter` renamed, which is
//                       what an engine without that rule (older Safari) does. The layout must still hold. A screen that
//                       does not scroll with the data at hand is info, not a pass.
//   room.settings.WxH   room lobby at 1920x1080, 1366x768 and 1280x720: opening "More settings" must not move a region
//   editor.menu.WxH     map editor at 1366x768 and 1280x720: opening the Menu must not move the editor's header or panels
//   match.menu.WxH      in a match at 1920x1080 and 1366x768: opening the in-match Menu must not move a region
//
// Keys: layout.moved (regions that moved or resized), layout.regions (regions compared), layout.scrolls
// (scroll cases: the page really scrolled after the resize), layout.moved.px (largest move in px).
//
// Usage:  cd client && QA_OUT=C:/Users/aggressivecombo/neobox-scratch/qa/layout bun qa/layout.mjs
//         (QA_ENGINES=chromium narrows the engines; QA_CASES=chat,scroll.settings narrows the cases by prefix)
// Self-test (QA_SELF_TEST=shift): a 40 px margin is added below the chat panel after the messages, so chat.desktop
// must FAIL on every engine. Use a separate QA_OUT for it.

import {
  Results,
  launchEngine,
  runCleanups,
  selectedEngines,
  selfTestMode,
  sleep,
  startServer,
  uniqueName,
  writeIndex,
} from "./lib-qa.mjs";
import { createRoom, gotoApp, matchWithGuest, menuName, navTo, Scenario, signedIn } from "../e2e/lib.mjs";

const mode = selfTestMode();
const TOL = 0.5; // px: below this a sub-pixel difference is not a move
// The server gives each chat sender a burst of 3 messages, then one every 3 s (room.rs CHAT_BURST, CHAT_REFILL_SECS);
// a message sent with no token left is dropped. After the burst the messages wait for a refill.
const CHAT_BURST = 3;
const CHAT_REFILL_MS = 3100;
const MESSAGES = 10; // enough to overflow the chat log on both lobbies
// Ten different two-line messages: the server refuses a third near-repeat of a line within 30 s (moderation.rs).
const CHAT_LINES = [
  "Layout check: the first message is long enough to wrap onto a second line in the log.",
  "Anyone up for a round of Lives on the new arena once the others have joined us here?",
  "Remember that the red team spawns on the left side and the blue team on the right one.",
  "I think the jump pads near the middle platform launch you a little too far to the side.",
  "Quick question about the map editor: can I copy a shape and paste it on another layer?",
  "Good game everyone, that last round was close and the comeback at the end was great!",
  "My connection dropped for a second there, sorry about leaving the match so suddenly.",
  "Shall we switch to Team rounds next time and play with five lives for every player?",
  "Thanks for the invite link, the name prompt before joining works nicely on my phone.",
  "Last message of the layout check: the log should scroll and the lobby must hold still.",
];
const MESSAGE_WAIT_MS = 8000;
const SETTLE_MS = 400;
const SCROLL_HEIGHT = 1200; // the main menu fits here with no scrollbar; every screen opened from it scrolls
const SHIFT_CSS = ".room-col-chat{margin-bottom:40px!important}"; // self-test: a region moves after the messages
const NO_GUTTER = (css) => css.replaceAll("scrollbar-gutter", "scrollbar-gutter-emu"); // an engine that ignores the rule

// Lobby regions: the roster, match and chat panels, the chat log, the dock and the mode tabs.
const ROOM_REGIONS = [".room-screen .room-tabs", ".room-screen h1", ".room-screen .panel", ".room-screen .room-col-chat", ".room-screen .room-chat-log", ".room-screen .room-dock"];
// Page chrome every screen shares (the menu, too), in the same place: a scrollbar that takes width moves it.
const SCREEN_REGIONS = ["#ui main.page", "#ui header"];

// open: the menu control of the screen (the drum for most; the privacy and account buttons sit outside it).
const SCREENS = [
  { id: "settings", open: (page) => navTo(page, "Settings") },
  { id: "friends", open: (page) => navTo(page, "Friends") },
  { id: "library", open: (page) => navTo(page, "Library") },
  { id: "about", open: (page) => navTo(page, "About") },
  { id: "privacy", open: (page) => page.getByRole("button", { name: "Privacy", exact: true }).click() }, // Terms shares the class
  { id: "account", open: (page) => page.locator("button.home-account").click() },
];

async function regionBoxes(page, selectors) {
  return page.evaluate((sels) => {
    const out = [];
    for (const sel of sels) {
      [...document.querySelectorAll(sel)].slice(0, 400).forEach((el, i) => {
        const r = el.getBoundingClientRect();
        out.push({ key: `${sel}#${i}`, x: r.x, y: r.y, w: r.width, h: r.height });
      });
    }
    return out;
  }, selectors);
}

// The lobby's own scroller (.room-content): its scroll offset, its scrollable height and its window height. A lobby
// taller than its window has a bar; messages that grow it change the height; a focus that scrolls it changes the offset.
async function lobbyScroll(page) {
  return page.evaluate(() => {
    const c = document.querySelector(".room-content");
    return c ? { top: c.scrollTop, height: c.scrollHeight, client: c.clientHeight } : { top: 0, height: 0, client: 0 };
  });
}

// Compares two box lists by key. `axes` picks what must stay put: a chat growth moves y and h too.
function compare(before, after, axes) {
  const byKey = new Map(after.map((b) => [b.key, b]));
  const moved = [];
  let compared = 0;
  let maxPx = 0;
  for (const a of before) {
    const b = byKey.get(a.key);
    if (!b || a.w === 0 || b.w === 0) continue; // hidden on one side (a tab that is not selected)
    compared++;
    const deltas = Object.fromEntries(axes.map((axis) => [axis, Math.abs(a[axis] - b[axis])]));
    const worst = Math.max(...Object.values(deltas));
    maxPx = Math.max(maxPx, worst);
    if (worst > TOL) moved.push(`${a.key} ${axes.map((axis) => `${axis} ${a[axis].toFixed(1)}→${b[axis].toFixed(1)}`).join(" ")}`);
  }
  return { compared, moved, maxPx };
}

function report(before, after, axes, metrics, pass = true) {
  const r = compare(before, after, axes);
  metrics["layout.regions"] = r.compared;
  metrics["layout.moved"] = r.moved.length;
  metrics["layout.moved.px"] = Number(r.maxPx.toFixed(2));
  return { pass: pass && r.moved.length === 0 && r.compared > 0, detail: r.moved.slice(0, 6).join("; ") || (r.compared === 0 ? "no regions compared" : undefined), metrics };
}

// width and height: the window the desktop lobby must fit (the phone keeps its tabs and is measured at its own size).
async function chatCase(s, base, { phone, width, height }) {
  const h = await s.open(phone ? "room-phone" : "room", { name: uniqueName("layout"), phone });
  const { page } = h;
  await createRoom(h, base, uniqueName("layout"));
  if (phone) await page.locator("button[role=tab][data-tab=chat]").click();
  else await page.setViewportSize({ width, height });
  await sleep(SETTLE_MS);
  const chat = page.getByLabel("Chat message", { exact: true });
  const before = await regionBoxes(page, ROOM_REGIONS);
  const scrollBefore = await lobbyScroll(page);
  // The desktop lobby fits its window before any message: a taller one shows a bar as soon as the chat is used.
  if (!phone && scrollBefore.height > scrollBefore.client + TOL) {
    return { pass: false, detail: `lobby does not fit: ${scrollBefore.height} px of content in a ${scrollBefore.client} px window`, metrics: { "lobby.height": scrollBefore.height } };
  }
  const start = await page.locator("div.room-chat-log .room-chat-line").count();
  let sent = 0;
  try {
    for (; sent < MESSAGES; sent++) {
      if (sent >= CHAT_BURST) await sleep(CHAT_REFILL_MS);
      await chat.fill(CHAT_LINES[sent % CHAT_LINES.length]);
      await chat.press("Enter");
      await page.waitForFunction((n) => document.querySelectorAll("div.room-chat-log .room-chat-line").length >= n, start + sent + 1, { timeout: MESSAGE_WAIT_MS });
    }
  } catch (err) {
    const shown = await page.locator("div.room-chat-log .room-chat-line").count();
    return { pass: false, detail: `only ${sent} of ${MESSAGES} messages reached the log (${shown - start} lines): ${err.message.split("\n")[0]}` };
  }
  if (mode === "shift") await page.addStyleTag({ content: SHIFT_CSS });
  await sleep(SETTLE_MS);
  const after = await regionBoxes(page, ROOM_REGIONS);
  const scrollAfter = await lobbyScroll(page);
  const metrics = { "layout.messages": MESSAGES, "lobby.height": scrollAfter.height };
  const r = report(before, after, ["x", "y", "w", "h"], metrics);
  const grew = scrollAfter.height !== scrollBefore.height;
  const scrolled = Math.abs(scrollAfter.top - scrollBefore.top) > TOL;
  const extra = [grew && `lobby content ${scrollBefore.height}→${scrollAfter.height} px tall`, scrolled && `lobby scrolled ${scrollBefore.top}→${scrollAfter.top} px`].filter(Boolean);
  return { ...r, pass: r.pass && !grew && !scrolled, detail: [r.detail, ...extra].filter(Boolean).join("; ") || undefined };
}

async function scrollCase(s, base, screen, { nogutter }) {
  const h = await signedIn(s, `scroll-${screen.id}`, uniqueName("layout"));
  const { page } = h;
  if (nogutter) {
    await page.route(/\.css(\?.*)?$/, async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, body: NO_GUTTER(await res.text()) });
    });
    await gotoApp(page, base); // the stylesheet is served through the route from here on
    await menuName(page).waitFor();
  }
  await page.setViewportSize({ width: 1280, height: SCROLL_HEIGHT });
  await sleep(SETTLE_MS);
  const scrollsNow = () =>
    page.evaluate(() => {
      const ui = document.querySelector("#ui");
      return ui.scrollHeight > ui.clientHeight;
    });
  // before: the menu with no scrollbar; after: the screen opened from it, at the first height where it scrolls
  if (await scrollsNow()) return { info: true, detail: `the menu scrolls at ${SCROLL_HEIGHT}px: no scrollbar-free baseline` };
  const before = await regionBoxes(page, SCREEN_REGIONS);
  await screen.open(page);
  let scrolls = false;
  for (const height of [SCROLL_HEIGHT, 900, 700, 540]) {
    await page.setViewportSize({ width: 1280, height });
    await sleep(SETTLE_MS);
    scrolls = await scrollsNow();
    if (scrolls) break;
  }
  const after = await regionBoxes(page, SCREEN_REGIONS);
  const metrics = { "layout.scrolls": scrolls };
  if (!scrolls) return { info: true, detail: `does not scroll at any height tried (${SCROLL_HEIGHT} to 540px) with this data`, metrics };
  return report(before, after, ["x", "w"], metrics);
}

// Options surfaces: the action that opens a fold, a menu or a settings panel must not move a region's x or width.
// A scrollbar that appears inside a container narrows that container, so the regions beside it move sideways.
async function shiftCase(page, selectors, act) {
  const before = await regionBoxes(page, selectors);
  await act();
  await sleep(SETTLE_MS);
  const after = await regionBoxes(page, selectors);
  return report(before, after, ["x", "w"], {});
}

async function roomSettingsCase(s, base, { width, height }) {
  const h = await s.open("room", { name: uniqueName("layout"), phone: false });
  const { page } = h;
  await createRoom(h, base, uniqueName("layout"));
  await page.setViewportSize({ width, height });
  await sleep(SETTLE_MS);
  const fold = page.locator("details.room-all-settings > summary");
  return shiftCase(page, [...ROOM_REGIONS, ".room-screen .room-col"], () => fold.click());
}

async function editorMenuCase(s, base, { width, height }) {
  const h = await signedIn(s, "layout-editor", uniqueName("layout"));
  const { page } = h;
  await navTo(page, "Map editor");
  await page.setViewportSize({ width, height });
  await sleep(SETTLE_MS);
  return shiftCase(page, ["#ui .editor-top", "#ui .editor-tools", "#ui .editor-side"], () => page.locator(".editor-menu-toggle").click());
}

// The in-match Menu, opened from a running match.
async function matchCase(s, base, { width, height }) {
  const { host } = await matchWithGuest(s);
  const { page } = host;
  await page.setViewportSize({ width, height });
  await sleep(SETTLE_MS);
  return shiftCase(page, [".hud-menu-btn", "#hud-menu"], () => page.locator(".hud-menu-btn").click());
}

const CASES = [
  ...[[1280, 720], [1280, 800], [1440, 900]].map(([width, height]) => ({ id: `chat.desktop.${width}x${height}`, run: (s, base) => chatCase(s, base, { phone: false, width, height }) })),
  { id: "chat.phone", run: (s, base) => chatCase(s, base, { phone: true }) },
  ...SCREENS.flatMap((screen) =>
    ["native", "nogutter"].map((m) => ({ id: `scroll.${screen.id}.${m}`, run: (s, base) => scrollCase(s, base, screen, { nogutter: m === "nogutter" }) })),
  ),
  ...[[1920, 1080], [1366, 768], [1280, 720]].map(([width, height]) => ({ id: `room.settings.${width}x${height}`, run: (s, base) => roomSettingsCase(s, base, { width, height }) })),
  ...[[1366, 768], [1280, 720]].map(([width, height]) => ({ id: `editor.menu.${width}x${height}`, run: (s, base) => editorMenuCase(s, base, { width, height }) })),
  ...[[1920, 1080], [1366, 768]].map(([width, height]) => ({ id: `match.menu.${width}x${height}`, run: (s, base) => matchCase(s, base, { width, height }) })),
];

const only = process.env.QA_CASES ? process.env.QA_CASES.split(",") : null;

for (const engine of selectedEngines()) {
  const browser = await launchEngine(engine, { scrollbars: true }); // classic scrollbars: the case is about their width
  const results = new Results("layout", engine);
  for (const c of CASES) {
    if (only && !only.some((p) => c.id.startsWith(p))) continue;
    const srv = await startServer();
    await results.case(c.id, (s) => c.run(s, srv.base), { browser, base: srv.base, info: false });
  }
  results.save();
}

writeIndex();
await runCleanups();
