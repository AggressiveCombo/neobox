// Nothing on screen moves, resizes or flashes by itself. These run frame by frame and with real scrollbars, because a
// finished screenshot shows neither: a strip that is on screen for three frames, a menu that shifts while the next page fades
// in over it, a column that narrows when its scrollbar appears.

import { button, createRoom, gotoApp, menuName, navTo, rollDrum, sleep, uniqueName } from "./lib.mjs";

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};

/** A desktop window with a fractional scale, as a 2560x1440 screen at 125% has. */
const DESKTOP = { width: 2048, height: 1030 };
/** The boxes a scrollbar never narrows by surprise: a popup is laid out once, when it opens, around rows that do not change. */
const POPUPS = ".room-menu, .hud-menu";

/** From the first frame on, counts the frames in which the site strip can be seen. */
const STRIP_SPY = () => {
  window.__strip = { frames: 0, shown: 0 };
  const frame = () => {
    const strip = document.querySelector(".wip-mark");
    if (strip) {
      const style = getComputedStyle(strip);
      window.__strip.frames++;
      if (style.visibility !== "hidden" && Number(style.opacity) > 0.01) window.__strip.shown++;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
};

/** The main menu has its own Bug and Suggest buttons: the strip of the other pages is never seen there, not for a frame. */
async function menuLoad(s) {
  const details = [];
  for (const [label, opts] of [["desktop", { viewport: DESKTOP }], ["phone", { phone: true }]]) {
    const h = await s.open(label, opts);
    await h.context.addInitScript(STRIP_SPY);
    await gotoApp(h.page, s.base);
    await menuName(h.page).waitFor();
    await sleep(600);
    // a slow machine draws few frames in that time
    await h.page.waitForFunction(() => window.__strip.frames > 10);
    const { frames, shown } = await h.page.evaluate(() => window.__strip);
    check(shown === 0, `${label}: the site strip was on screen in ${shown} of ${frames} frames of the menu's load`);
    details.push(`${label} ${frames} frames`);
  }
  return `no strip in ${details.join(", ")}`;
}

/** Every visible box of the screen, then each frame the ones that left their place while the screen fades out. */
const watchLeaving = (page) =>
  page.evaluate(() => {
    const root = document.querySelector("#ui > :not(.screen-out)");
    const boxes = new Map();
    // The drum turns by itself while the pointer lets go of it.
    for (const el of [root, ...root.querySelectorAll("*")]) {
      if (el.closest("svg, .drum")) continue;
      const { x, y, width, height } = el.getBoundingClientRect();
      if (width > 0 && height > 0 && getComputedStyle(el).visibility !== "hidden") boxes.set(el, [x, y, width, height]);
    }
    const watch = (window.__leaving = { frames: 0, moved: [] });
    const frame = () => {
      if (window.__leaving !== watch) return;
      if (root.isConnected && root.closest(".screen-out")) {
        watch.frames++;
        for (const [el, was] of boxes) {
          const { x, y, width, height } = el.getBoundingClientRect();
          const by = [x, y, width, height].map((v, i) => Math.round((v - was[i]) * 10) / 10);
          if (by.every((d) => Math.abs(d) <= 0.2)) continue;
          watch.moved.push(`${el.tagName.toLowerCase()}.${String(el.className).split(" ")[0]} by ${by.join(", ")}`);
          boxes.delete(el);
        }
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });

/** The screen a player leaves stands still while the next one fades in over it. */
async function leavingStandsStill(s) {
  for (const [label, opts] of [["desktop", { viewport: DESKTOP }], ["phone", { phone: true }]]) await leavePages(s, label, opts);
  return `${LEFT_PAGES.length} pages there and back on desktop and phone`;
}

const LEFT_PAGES = ["Settings", "Library", "Quick play", "Browse rooms", "Friends", "Practice", "Replay", "Map editor", "About"];

async function leavePages(s, device, opts) {
  const h = await s.open(`leaving-${device}`, opts);
  const { page } = h;
  await gotoApp(page, s.base);
  // A real window at 125% is a fraction of a CSS px larger than a whole number; the browser under test only takes whole ones.
  await page.addStyleTag({ content: "#ui { right: 0.4px; bottom: 0.4px; }" });
  await menuName(page).waitFor();
  const leave = async (label, act) => {
    await watchLeaving(page);
    await act();
    await page.waitForFunction(() => window.__leaving.frames > 0 && !document.querySelector(".screen-out"));
    const { moved } = await page.evaluate(() => window.__leaving);
    check(moved.length === 0, `${label} on ${device}: the old screen moved while it faded out: ${moved.slice(0, 4).join("; ")}`);
  };
  for (const name of LEFT_PAGES) {
    await rollDrum(page, name);
    // The clip's card settles after the drum.
    await sleep(400);
    await leave(`menu to ${name}`, () => navTo(page, name));
    // A page scrolled down stays where the player saw it.
    await page.evaluate(() => document.querySelector(".screen-box").scrollTo(0, 200));
    await sleep(300);
    await leave(`${name} to menu`, () => page.goBack());
    await menuName(page).waitFor();
  }
}

/** From the click on, each frame: the parts of the new page that leave the place they first had. A part may grow downwards. */
const watchEntering = (page) =>
  page.evaluate(() => {
    const old = document.querySelector("#ui > :not(.screen-out)");
    const watch = (window.__entering = { frames: 0, moved: [] });
    const first = new Map();
    const frame = () => {
      if (window.__entering !== watch) return;
      const root = document.querySelector("#ui > :not(.screen-out)");
      if (root !== null && root !== old) {
        watch.frames++;
        for (const el of root.querySelectorAll("*")) {
          if (el.closest("svg")) continue;
          const { x, y, width, height } = el.getBoundingClientRect();
          if (width === 0 || height === 0) continue;
          const was = first.get(el);
          if (was === undefined) first.set(el, [x, y]);
          else if (Math.abs(x - was[0]) > 0.5 || Math.abs(y - was[1]) > 0.5) {
            // Half a pixel: at 125% that is already a different row of the screen.
            watch.moved.push(`${el.tagName.toLowerCase()}.${String(el.className).split(" ")[0]} by ${(x - was[0]).toFixed(1)}, ${(y - was[1]).toFixed(1)}`);
            first.set(el, [x, y]);
          }
        }
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });

/** A page opens in its final places: what loads later does not push what is already there. */
async function pagesOpenInPlace(s) {
  const pages = ["Settings", "Profile", "Friends", "Library", "Quick play", "Browse rooms", "Practice", "Replay", "About"];
  for (const [label, opts] of [["desktop", { viewport: DESKTOP }], ["phone", { phone: true }]]) {
    const { page } = await s.open(label, opts);
    for (const name of pages) {
      // A fresh load each time: nothing is measured or cached by the page before.
      await gotoApp(page, s.base);
      await menuName(page).waitFor();
      await rollDrum(page, name);
      await watchEntering(page);
      await navTo(page, name);
      await page.waitForFunction(() => window.__entering.frames > 0);
      await sleep(700);
      const { moved } = await page.evaluate(() => window.__entering);
      check(moved.length === 0, `${name} on ${label}: parts moved after the page opened: ${moved.slice(0, 4).join("; ")}`);
    }
  }
  return `${pages.length} pages on desktop and phone`;
}

/** The scrollers in front whose content gets narrower when their scrollbar appears; not those of a page still fading out. */
const narrowed = (page) =>
  page.evaluate((popups) => {
    const front = [...document.querySelectorAll("dialog[open]")].at(-1) ?? document.getElementById("ui");
    const out = [];
    for (const el of [front, ...front.querySelectorAll("*")]) {
      if (el.getClientRects().length === 0 || el.closest(popups) || el.closest(".screen-out") || getComputedStyle(el).overflowY !== "auto") continue;
      const inline = el.style.overflowY;
      el.style.overflowY = "hidden";
      const without = el.clientWidth;
      el.style.overflowY = "scroll";
      const taken = without - el.clientWidth;
      el.style.overflowY = inline;
      if (taken !== 0) out.push(`${el.tagName.toLowerCase()}.${el.className || el.id} by ${taken}px`);
    }
    return out;
  }, POPUPS);

/** A scrollbar takes room that was kept for it: no page, panel or dialog changes size when one appears. */
async function scrollbarsTakeNoRoom(s) {
  const h = await s.open("scrollbars", { viewport: { width: 1280, height: 720 }, name: uniqueName("bar") });
  const { page } = h;
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  const real = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;width:100px;height:100px;overflow-y:scroll";
    document.body.append(probe);
    const width = 100 - probe.clientWidth;
    probe.remove();
    return width;
  });
  const seen = [];
  const steady = async (label) => {
    await sleep(350);
    const bad = await narrowed(page);
    check(bad.length === 0, `${label}: a scrollbar narrows ${bad.join("; ")}`);
    seen.push(label);
  };
  for (const name of ["Settings", "Library", "Quick play", "Browse rooms", "Friends", "Practice", "Replay", "About", "Map editor"]) {
    await navTo(page, name);
    await steady(name);
    if (name === "Settings") {
      await button(page, "Choose colour").click();
      await steady("colour dialog");
      await page.keyboard.press("Escape");
    }
    await gotoApp(page, s.base);
    await menuName(page).waitFor();
  }
  await createRoom(h, s.base, uniqueName("bars"), { isPublic: false });
  await steady("lobby");
  // Opening Match settings is what makes the lobby's middle column scroll.
  const panels = () => page.evaluate(() => [...document.querySelectorAll(".room-screen section, .room-screen .panel")].map((el) => { const r = el.getBoundingClientRect(); return `${el.className} ${r.x} ${r.width}`; }));
  const before = await panels();
  await page.locator(".room-settings-panel").getByText("Match settings", { exact: true }).click();
  await sleep(400);
  const after = await panels();
  for (const was of before) check(after.includes(was), `opening Match settings moved a panel: "${was}" is now ${after.filter((p) => p.split(" ")[0] === was.split(" ")[0]).join(" / ")}`);
  await steady("lobby with Match settings open");
  for (const name of ["Change map", "Change mode", "Jukebox"]) {
    await button(page, name).click();
    await page.locator("dialog[open]").waitFor();
    await steady(name);
    await page.keyboard.press("Escape");
    await page.locator("dialog[open]").waitFor({ state: "detached" });
  }
  return `${real}px scrollbars; ${seen.join(", ")}`;
}

export const steadyScenarios = [
  { name: "steady menu load", run: menuLoad, serial: true },
  { name: "steady screen changes", run: leavingStandsStill, serial: true },
  { name: "steady page entry", run: pagesOpenInPlace, serial: true },
  { name: "steady scrollbars", run: scrollbarsTakeNoRoom },
];
