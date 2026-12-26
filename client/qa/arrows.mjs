// The arrow keys on every page and in every dialog, in a real browser. From each control, as the screen opens, after a click
// on its heading and with the focus nowhere, each arrow is pressed and what it changes is recorded: focus, scroll, a value.
// A key that does nothing although there is a control or more to read that way is a dead end, and fails.
// Usage: bun qa/arrows.mjs [state ...]   (QA_ENGINES=chromium,firefox,webkit; QA_VIEW=1000x460 for a low window, where the
// dialogs scroll; QA_JOBS pages at once, 3; QA_EVERY=1 to try every control, also of those that look alike; NEOBOX_DIST for
// the build). Matches, training, practice and replays are left out: there the arrows are the game's.

import {
  ADMIN_PASSWORD,
  Scenario,
  adminPost,
  builtinMaps,
  button,
  createRoom,
  editorReady,
  gotoApp,
  joinByInvite,
  launchEngine,
  matchWithGuest,
  menuName,
  navTo,
  playFromMenu,
  runCleanups,
  signedIn,
  sleep,
  startServer,
  uniqueName,
} from "../e2e/lib.mjs";
import { STATES } from "./states.mjs";

const ENGINES = (process.env.QA_ENGINES ?? "chromium").split(",");
const VIEW = process.env.QA_VIEW?.split("x").map(Number);
const JOBS = Number(process.env.QA_JOBS ?? 3);
const KEYS = ["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"];
const BACK = { ArrowDown: "ArrowUp", ArrowUp: "ArrowDown", ArrowRight: "ArrowLeft", ArrowLeft: "ArrowRight" };
/** Of controls that look alike and stand together, the first two and the last are tried. */
const ALIKE = process.env.QA_EVERY ? Infinity : 3;

/** The arrows are the game's here, or the state is another one's page scrolled to a part of it. */
const LEFT_OUT = /^(match-(running|hud|start-chat|kicked|full|disconnected)|scoreboard|offline-match|rotate-prompt|training|practice-running|settings-.*)$/;
/** The arrows are the map's or the game's from anywhere but these controls. */
const ONLY_IN = { "editor-box": ".editor-side", "editor-shapes": ".editor-side", "match-menu": ".hud-bar", "match-menu-open": ".hud-bar", "room-player-menu": "[role=menu]" };
/** The arrows pan the map while nothing is selected and the focus is nowhere. */
const PANS = /^editor-empty$/;

const dialog = (page, name, role = "dialog") => page.getByRole(role, { name, exact: true });
const guest = async (s, screen) => {
  const h = await s.open("guest", { name: uniqueName("g") });
  await gotoApp(h.page, s.base);
  await menuName(h.page).waitFor();
  if (screen) await navTo(h.page, screen);
  return h;
};
const room = async (s, isPublic = false) => {
  const h = await signedIn(s, "host");
  const name = uniqueName("room");
  const code = await createRoom(h, s.base, name, { isPublic });
  return { h, name, code };
};
const roomOfTwo = async (s) => {
  const { h, name, code } = await room(s);
  const g = await signedIn(s, "guest");
  await joinByInvite(g, s.base, code, name);
  await h.page.locator("li.room-player").nth(1).waitFor();
  return { h, g, name, code };
};
const ownMap = async (s, h, name, visibility = "private") => {
  const [first] = await builtinMaps(s.base);
  const res = await h.context.request.post(`${s.base}/api/library`, { data: { name, description: "A map of the arrow check", visibility, code: first.code } });
  if (!res.ok()) throw new Error(`upload ${name}: HTTP ${res.status()}`);
  return (await res.json()).id;
};
const mine = async (s, names = ["Tower", "Bridge", "Cellar"]) => {
  const h = await signedIn(s, "own");
  for (const name of names) await ownMap(s, h, name);
  await navTo(h.page, "Library");
  await h.page.getByRole("tab", { name: "Mine", exact: true }).click();
  await h.page.locator("ul[aria-label=maps] li").nth(names.length - 1).waitFor();
  return h;
};
const hitboxMaps = async (s, h) => {
  const [first] = await builtinMaps(s.base);
  const maps = Array.from({ length: 9 }, (_, i) => ({ id: 42 + i, name: `Sky Fort ${i + 1}`, author: "Ana", description: "", upvotes: 3, downvotes: 0, published: "2020-01-01", code: first.code }));
  await h.context.route("**/api/hitbox/maps?*", (route) => route.fulfill({ json: { maps, more: false, next_offset: null } }));
};
const drawBox = async (page, fx) => {
  const box = await editorReady(page);
  await button(page, "Box").click();
  await page.mouse.move(box.x + box.width * fx, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * (fx + 0.1), box.y + box.height * 0.4, { steps: 5 });
  await page.mouse.up();
  await button(page, "Select").click();
};
const editor = async (s, { signed = true, saved = false } = {}) => {
  const h = signed ? await signedIn(s, "ed") : await guest(s);
  await navTo(h.page, "Map editor");
  await drawBox(h.page, 0.2);
  if (!saved) return h;
  await h.page.keyboard.press("Control+s");
  const save = dialog(h.page, "Save to library");
  await save.getByLabel("Map name", { exact: true }).fill("Tower");
  await button(save, "Save").click();
  await h.page.locator(".editor-state").filter({ hasText: /^Saved$/ }).waitFor();
  return h;
};
const editorMenu = async (h, item) => {
  await button(h.page, "Menu").click();
  const menu = h.page.locator(".editor-menu");
  await menu.waitFor({ state: "visible" });
  if (item) await button(menu, item).click();
  return h;
};
const friends = async (s) => {
  const a = await signedIn(s, "fra");
  for (const label of ["frb", "frc"]) {
    const b = await signedIn(s, label);
    const ask = await b.context.request.post(`${s.base}/api/friends/request`, { data: { name: a.userName } });
    if (!ask.ok()) throw new Error(`friend request: HTTP ${ask.status()}`);
  }
  await a.page.reload();
  await navTo(a.page, "Friends");
  await button(a.page, "Accept").first().click();
  await a.page.locator("li.friend-row").getByRole("button", { name: / profile$/ }).first().waitFor();
  return a;
};
const admin = (view) => async (s) => {
  const h = await s.open("admin");
  await h.page.goto(`${s.base}/admin#${view}`);
  await h.page.locator("#pw").fill(ADMIN_PASSWORD);
  await button(h.page, "Log in").click();
  await h.page.locator(`.view[data-view="${view}"] h1`).waitFor();
  await sleep(500);
  return h;
};
const inMatchMenu = async (s) => {
  const { host } = await matchWithGuest(s, { clipboard: false, objectiveLimit: 50 });
  await button(host.page, "Menu").click();
  await host.page.locator("#hud-menu").waitFor();
  return host;
};

/** Pages and dialogs that qa/states.mjs has no state for. */
const MORE = {
  terms: async (s) => {
    const h = await guest(s);
    await button(h.page, "Terms").click();
    return h;
  },
  doctor: async (s) => {
    const h = await guest(s);
    await h.page.goto(`${s.base}/doctor`);
    await h.page.getByRole("heading", { level: 1 }).waitFor();
    await sleep(1500);
    return h;
  },
  "status-page": async (s) => {
    const h = await s.open("status");
    await h.page.goto(`${s.base}/status`);
    return h;
  },
  "missing-page": async (s) => {
    const h = await s.open("missing");
    await h.page.goto(`${s.base}/no/such/page`);
    return h;
  },
  "browse-rooms": async (s) => {
    for (let i = 0; i < 9; i++) await createRoom(await s.open(`h${i}`, { name: uniqueName("h") }), s.base, uniqueName("list"), { isPublic: true });
    const h = await guest(s);
    await playFromMenu(h.page, null);
    await h.page.locator("li.room-item").nth(8).waitFor();
    return h;
  },
  "about-news": async (s) => {
    const h = await guest(s, "About");
    await button(h.page, "News").click();
    await dialog(h.page, "Update news").waitFor();
    return h;
  },
  notifications: async (s) => {
    const h = await signedIn(s, "bell");
    for (let i = 0; i < 9; i++) await adminPost(s.base, "/admin/api/notifications", { name: h.userName, body: `Message ${i}. ${"A long answer to something you wrote. ".repeat(6)}` });
    await h.page.reload();
    await h.page.locator(".home-bell").click();
    await dialog(h.page, "Notifications").waitFor();
    return h;
  },
  "notifications-none": async (s) => {
    const h = await signedIn(s, "bell");
    await h.page.locator(".home-bell").click();
    await dialog(h.page, "Notifications").waitFor();
    return h;
  },
  feedback: async (s) => {
    const h = await guest(s, "About");
    await h.page.locator(".wip-actions button").first().click();
    await h.page.locator("dialog[open]").waitFor();
    return h;
  },
  "settings-colour": async (s) => {
    const h = await guest(s, "Settings");
    await button(h.page, "Choose colour").click();
    await h.page.locator("dialog[open]").waitFor();
    return h;
  },
  "settings-reset": async (s) => {
    const h = await guest(s, "Settings");
    await button(h.page, "Reset to defaults").click();
    await h.page.locator("dialog[open]").waitFor();
    return h;
  },
  "join-prompt": async (s) => {
    const { code } = await room(s);
    const h = await s.open("late", { name: uniqueName("late") });
    await gotoApp(h.page, `${s.base}/${code}`);
    await h.page.getByRole("dialog", { name: /^Join room / }).waitFor();
    return h;
  },
  "link-not-recognised": async (s) => {
    const h = await s.open("bad", { name: uniqueName("bad") });
    await h.page.goto(`${s.base}/?room=not-a-code`);
    await h.page.locator("dialog[open]").waitFor();
    return h;
  },
  "no-graphics": async (s) => {
    const h = await s.open("ng", { name: uniqueName("ng") });
    await h.page.addInitScript(() => {
      const real = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
        return /webgl/.test(String(type)) ? null : real.call(this, type, ...rest);
      };
    });
    await h.page.goto(s.base);
    await dialog(h.page, "This browser cannot draw the game").waitFor();
    return h;
  },
  "room-guest": async (s) => (await roomOfTwo(s)).g,
  "room-edit": async (s) => {
    const { h } = await room(s);
    await button(h.page, "Edit room").click();
    await dialog(h.page, "Edit room").waitFor();
    return h;
  },
  "room-suggest-map": async (s) => {
    const { g } = await roomOfTwo(s);
    await button(g.page, "Suggest a map").click();
    await dialog(g.page, "Suggest a map").waitFor();
    return g;
  },
  "room-player-menu": async (s) => {
    const { h, g } = await roomOfTwo(s);
    await h.page.getByRole("button", { name: `Actions for ${g.userName}` }).click();
    await h.page.getByRole("menuitem").first().waitFor();
    return h;
  },
  jukebox: async (s) => {
    const { h } = await room(s);
    await button(h.page, "Jukebox").click();
    await dialog(h.page, "Jukebox").waitFor();
    return h;
  },
  "invite-copy": async (s) => {
    const { h } = await room(s);
    await h.page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
      document.execCommand = () => false;
    });
    await button(h.page, "Invite").click();
    await dialog(h.page, "Copy the invite link").waitFor();
    return h;
  },
  "room-hitbox-picker": async (s) => {
    const { h } = await room(s);
    await hitboxMaps(s, h);
    await button(h.page, "Change map").click();
    await button(h.page, "Hitbox.io").click();
    await dialog(h.page, "Pick a map").locator(".map-card").nth(8).waitFor();
    return h;
  },
  "match-menu-open": inMatchMenu,
  "match-end": async (s) => {
    const { host } = await matchWithGuest(s, { clipboard: false, objectiveLimit: 50 });
    await host.page.locator(".hud-end").click();
    await dialog(host.page, "End the match?", "alertdialog").waitFor();
    return host;
  },
  "match-leave": async (s) => {
    const { host } = await matchWithGuest(s, { clipboard: false, objectiveLimit: 50 });
    await host.page.goBack();
    await dialog(host.page, "Leave the match?", "alertdialog").waitFor();
    return host;
  },
  "practice-library": async (s) => {
    const h = await guest(s, "Practice");
    await button(h.page, "Library").click();
    await dialog(h.page, "Pick a map").waitFor();
    return h;
  },
  "library-mine": mine,
  "library-select": async (s) => {
    const h = await mine(s);
    await button(h.page, "Select").click();
    return h;
  },
  "library-hitbox": async (s) => {
    const h = await guest(s);
    await hitboxMaps(s, h);
    await navTo(h.page, "Library");
    await h.page.getByRole("tab", { name: "Hitbox.io", exact: true }).click();
    await h.page.locator("ul[aria-label=maps] li").nth(8).waitFor();
    return h;
  },
  "library-hitbox-map": async (s) => {
    const h = await MORE["library-hitbox"](s);
    await h.page.locator("ul[aria-label=maps] li .map-card").first().click();
    await dialog(h.page, "Sky Fort 1").waitFor();
    return h;
  },
  "library-own-map": async (s) => {
    const h = await mine(s);
    await h.page.locator("ul[aria-label=maps] li .map-card").first().click();
    await h.page.locator("dialog[open] summary").click();
    return h;
  },
  "library-delete": async (s) => {
    const h = await MORE["library-own-map"](s);
    await button(h.page, "Delete map").click();
    await h.page.getByRole("alertdialog").waitFor();
    return h;
  },
  "library-upload": async (s) => {
    const h = await mine(s, ["Tower"]);
    await button(h.page, "Upload a map").click();
    await dialog(h.page, "Upload a map").waitFor();
    return h;
  },
  "library-report": async (s) => {
    const owner = await signedIn(s, "maker");
    const id = await ownMap(s, owner, "Reported", "public");
    await adminPost(s.base, `/admin/api/maps/${id}/approve`, { rev: 0 });
    const h = await guest(s, "Library");
    await h.page.locator("ul[aria-label=maps] li").filter({ hasText: "Reported" }).first().locator(".map-card").click();
    await button(h.page, "Report map").click();
    await dialog(h.page, "Report map").waitFor();
    return h;
  },
  friends,
  "friend-profile": async (s) => {
    const h = await friends(s);
    await h.page.locator("li.friend-row").getByRole("button", { name: / profile$/ }).first().click();
    await dialog(h.page, "Profile").getByText("friend").first().waitFor();
    return h;
  },
  "friend-block": async (s) => {
    const h = await MORE["friend-profile"](s);
    await button(dialog(h.page, "Profile"), "Block").click();
    await h.page.getByRole("alertdialog").waitFor();
    return h;
  },
  // a selected box: the inspector shows its fields
  "editor-box": async (s) => {
    const h = await editor(s, { signed: false });
    const box = await h.page.locator(".editor-canvas").boundingBox();
    await h.page.mouse.click(box.x + box.width * 0.25, box.y + box.height * 0.35);
    return h;
  },
  "admin-login": async (s) => {
    const h = await s.open("admin");
    await h.page.goto(`${s.base}/admin`);
    await h.page.locator("#pw").waitFor();
    return h;
  },
  ...Object.fromEntries(["overview", "reports", "maps", "feedback", "rooms", "accounts", "bans", "library", "clips", "health", "logs"].map((view) => [`admin-${view}`, admin(view)])),
  "editor-menu": async (s) => editorMenu(await editor(s)),
  "editor-menu-saved": async (s) => editorMenu(await editor(s, { saved: true })),
  "editor-save": async (s) => {
    const h = await editor(s);
    await h.page.keyboard.press("Control+s");
    await dialog(h.page, "Save to library").waitFor();
    return h;
  },
  "editor-save-device": async (s) => {
    const h = await editor(s, { signed: false });
    await h.page.keyboard.press("Control+s");
    await dialog(h.page, "Save on this device").waitFor();
    return h;
  },
  "editor-details": async (s) => {
    const h = await editorMenu(await editor(s, { saved: true }), "Map details");
    await dialog(h.page, "Map details").getByLabel("Map name", { exact: true }).waitFor();
    return h;
  },
  "editor-versions": async (s) => {
    const h = await editor(s, { saved: true });
    for (const fx of [0.4, 0.6]) {
      await drawBox(h.page, fx);
      await h.page.keyboard.press("Control+s");
      await h.page.locator(".editor-state").filter({ hasText: /^Saved$/ }).waitFor();
    }
    await editorMenu(h, "Version history");
    await button(dialog(h.page, "Version history"), "Restore").first().waitFor();
    return h;
  },
  "editor-replace": async (s) => {
    const h = await editorMenu(await editor(s, { signed: false }));
    await h.page.locator(".editor-menu .editor-item").first().click();
    await h.page.getByRole("alertdialog").waitFor();
    return h;
  },
  "editor-hitbox": async (s) => {
    const h = await editor(s, { signed: false });
    await hitboxMaps(s, h);
    await editorMenu(h, "Import from Hitbox.io");
    await dialog(h.page, "Pick a map").locator(".map-card").nth(8).waitFor();
    return h;
  },
};

/** In the page: what the check needs to see and to set up. */
const PROBE = () => {
  const STOPS = 'a[href],button:not(:disabled),summary,input:not(:disabled):not([type=hidden]),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"],:disabled)';
  const shown = (el) => el.checkVisibility({ visibilityProperty: true }) && el.closest("[inert]") === null && el.getClientRects().length > 0;
  const scope = () => [...document.querySelectorAll('dialog[open], [role="dialog"][data-open="true"]')].at(-1) ?? document.body;
  const stops = () => [...scope().querySelectorAll(STOPS)].filter((el) => el.tabIndex >= 0 && shown(el));
  const name = (el) => {
    if (el === null || el === document.body) return "nowhere";
    const label = (el.getAttribute("aria-label") || el.labels?.[0]?.textContent || el.textContent || el.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim();
    return `${el.getAttribute("role") ?? el.tagName.toLowerCase()}${el.type && el.tagName === "INPUT" ? `[${el.type}]` : ""} "${label.slice(0, 32)}"`;
  };
  const scrollers = () => {
    const all = [...scope().querySelectorAll("*"), scope(), document.scrollingElement];
    return [...new Set(all)].filter((el) => {
      if (el instanceof HTMLTextAreaElement || el.scrollHeight <= el.clientHeight + 2) return false;
      return el === document.scrollingElement ? getComputedStyle(el).overflowY !== "hidden" : /auto|scroll/.test(getComputedStyle(el).overflowY) && shown(el);
    });
  };
  const room = (el, sign) => (sign < 0 ? el.scrollTop > 1 : el.scrollTop + el.clientHeight < el.scrollHeight - 2);
  const values = () =>
    JSON.stringify([
      ...[...scope().querySelectorAll("input,select,textarea")].map((el) => [el.value, el.checked]),
      ...[...scope().querySelectorAll("[aria-checked],[aria-selected],[aria-pressed],[aria-expanded],[aria-valuenow]")].map((el) => ["aria-checked", "aria-selected", "aria-pressed", "aria-expanded", "aria-valuenow"].map((a) => el.getAttribute(a)).join()),
      scope().querySelector(".news-count")?.textContent,
    ]);
  const caret = () => {
    const el = document.activeElement;
    try {
      return `${el.selectionStart},${el.selectionEnd}`;
    } catch {
      return "";
    }
  };
  window.__arrows = {
    stops,
    /** What to try: [index of the stop, its name], few of those that stand together and look alike. */
    list(alike, only) {
      const all = stops();
      const groups = new Map();
      all.forEach((el, i) => {
        if (only !== undefined && el.closest(only) === null) return;
        const key = `${el.className}|${el.tagName}|${el.closest("ul,ol,fieldset,[role=radiogroup],[role=tablist],nav,section,form")?.className ?? ""}`;
        groups.set(key, [...(groups.get(key) ?? []), i]);
      });
      return [...groups.values()].flatMap((g) => (g.length <= alike ? g : [g[0], g[1], g.at(-1)])).sort((a, b) => a - b).map((i) => [i, name(all[i])]);
    },
    signature: () => stops().map(name).join("\n"),
    remember() {
      window.__start = document.activeElement;
    },
    /** Puts the focus on `start` (a stop's index, "open", "nowhere" or "click") and everything that scrolls to its start or end. */
    async put(start, key) {
      const from = typeof start === "number" ? stops()[start] : start === "open" ? window.__start : null;
      const to = key === "ArrowUp" && typeof start !== "number" ? 1e6 : 0;
      for (const el of scrollers()) el.scrollTo({ top: to, behavior: "instant" });
      if (start === "nowhere") document.activeElement?.blur();
      else if (from !== null && from !== undefined && from.isConnected && from !== document.body) from.focus();
      const own = document.activeElement;
      if (typeof start === "number" && own !== from) return false;
      if (own instanceof HTMLTextAreaElement || (own instanceof HTMLInputElement && own.selectionStart !== null)) {
        // the caret goes to the end of the text first: from there the key has to lead on
        const at = key === "ArrowUp" || key === "ArrowLeft" ? 0 : own.value.length;
        own.setSelectionRange(at, at);
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      window.__from = document.activeElement;
      window.__was = window.__arrows.see();
      return true;
    },
    see() {
      return { focus: document.activeElement, scroll: scrollers().map((el) => Math.round(el.scrollTop)).join(), values: values(), caret: caret(), url: location.href, open: document.querySelectorAll("dialog[open]").length };
    },
    /** What the key did, once something has changed or `ms` have passed. */
    async effect(key, ms) {
      const was = window.__was;
      const end = performance.now() + ms;
      for (;;) {
        await new Promise((r) => setTimeout(r, 25));
        const now = window.__arrows.see();
        const did = [];
        if (now.focus !== was.focus) did.push("focus");
        if (now.scroll !== was.scroll) did.push("scroll");
        if (now.values !== was.values) did.push("value");
        if (now.focus === was.focus && now.caret !== was.caret) did.push("caret");
        if (now.url !== was.url) did.push("url");
        if (now.open !== was.open) did.push("dialog");
        if (did.length === 0 && performance.now() < end) continue;
        // the box that scrolls takes the focus first
        if (did.length === 1 && did[0] === "focus" && scrollers().includes(now.focus) && performance.now() < end) continue;
        return { did, from: name(window.__from), to: name(now.focus), wrong: did.includes("focus") && !did.includes("scroll") ? window.__arrows.wrongWay(key, now.focus) : null, could: did.length === 0 ? window.__arrows.could(key) : [], inside: scope() === document.body || scope().contains(now.focus) || now.focus === document.body };
      }
    },
    /** The focus went against the arrow. */
    wrongWay(key, to) {
      const from = window.__from;
      if (from === document.body || to === document.body || from.contains(to) || to.contains(from)) return null;
      // drawn again after its value changed, or an open menu, which goes round
      if (!from.isConnected || to.closest("[role=menu], #hud-menu") !== null) return null;
      const a = from.getBoundingClientRect();
      const b = to.getBoundingClientRect();
      const dx = b.x + b.width / 2 - a.x - a.width / 2;
      const dy = b.y + b.height / 2 - a.y - a.height / 2;
      const along = { ArrowDown: dy, ArrowUp: -dy, ArrowRight: dx, ArrowLeft: -dx }[key];
      return along < -2 ? `${Math.round(-along)} px the other way` : null;
    },
    /** What the key could have done from where the focus is: text to scroll to, or controls that way. */
    could(key) {
      const from = document.activeElement;
      const across = key === "ArrowLeft" || key === "ArrowRight";
      // where the caret of a number stands the page cannot tell, and saved logins open with Down
      if (across && from.type === "number") return [];
      // WebKit on Windows has no colour field and shows a text field in its place
      if (from.type === "text" && from.getAttribute("type") === "color") return [];
      if (!across && /username|current-password/.test(from.autocomplete ?? "") && !("userAgentData" in navigator)) return [];
      const sign = key === "ArrowUp" || key === "ArrowLeft" ? -1 : 1;
      const whole = from === document.body || from === scope() || from.matches("h1,h2");
      const out = [];
      const page = (el) => el === document.scrollingElement || el.id === "ui";
      if (!across && scrollers().some((el) => (page(el) || el.contains(from) || scope() !== document.body) && room(el, sign))) out.push("scroll");
      const a = from.getBoundingClientRect();
      // the arrows go past what the next one would change; Tab goes there
      const others = stops().filter((el) => el !== from && !el.contains(from) && !(from.contains(el) && !whole) && !el.matches(across ? "input:is([type=number],[type=radio])" : "select,input:is([type=number],[type=radio])"));
      if (whole) {
        if (!across && sign > 0 && others.length > 0) out.push(name(others[0]));
        return out;
      }
      let best = null;
      const clipped = (el, b) => scrollers().some((box) => box.contains(el) && !box.contains(from) && (b.top >= box.getBoundingClientRect().bottom || b.bottom <= box.getBoundingClientRect().top));
      for (const el of others) {
        const b = el.getBoundingClientRect();
        if (clipped(el, b)) continue;
        const gap = across ? (sign > 0 ? b.left - a.right : a.left - b.right) : sign > 0 ? b.top - a.bottom : a.top - b.bottom;
        if (gap < -2 || (across && (b.bottom <= a.top + 4 || b.top >= a.bottom - 4))) continue;
        if (best === null || gap < best[0]) best = [gap, `${name(el)} ${Math.round(gap)} px away`];
      }
      if (best !== null) out.push(best[1]);
      return out;
    },
  };
};

async function checkState(engine, base, browser, id, prepare) {
  const found = [];
  let presses = 0;
  let s = null;
  let h = null;
  const open = async () => {
    await s?.close();
    s = new Scenario(`arrows-${id}`, { base, browser });
    if (VIEW) {
      const real = s.open.bind(s);
      // built up in the usual window: some steps need the wide page
      s.open = (label, opts) => real(label, opts);
    }
    h = await prepare(s);
    if (VIEW) await h.page.setViewportSize({ width: VIEW[0], height: VIEW[1] });
    await h.page.bringToFront();
    await sleep(500);
    await h.page.evaluate(PROBE);
    await h.page.evaluate(() => window.__arrows.remember());
  };
  try {
    await open();
    const { page } = h;
    const heading = async () => {
      const over = h.page.locator("dialog[open] h2, [role=dialog][data-open=true] h2");
      const at = (await over.count()) > 0 ? over.last() : h.page.locator("h1").first();
      if (await at.isVisible().catch(() => false)) await at.click({ timeout: 2000 }).catch(() => {});
    };
    const list = await page.evaluate(([n, only]) => window.__arrows.list(n, only), [ALIKE, ONLY_IN[id]]);
    if (process.env.QA_EVERY) console.log(`${id}: ${list.length} controls`);
    const starts = ONLY_IN[id] !== undefined || PANS.test(id) ? list : [["open", "as it opens"], ["nowhere", "focus nowhere"], ["click", "after a click on the heading"], ...list];
    if (list.length === 0) throw new Error("no control to start from");
    let signature = await page.evaluate(() => window.__arrows.signature());
    const wait = engine === "firefox" ? 900 : 350;
    for (const [start, label] of starts) {
      for (const key of KEYS) {
        // the keyboard is in use: a key that does nothing by itself
        await h.page.keyboard.press("Shift");
        if (start === "click") await heading();
        const there = await h.page.evaluate(([a, b]) => window.__arrows.put(a, b), [start, key]).catch(() => false);
        if (!there) {
          await open();
          if (!(await h.page.evaluate(([a, b]) => window.__arrows.put(a, b), [start, key]))) continue;
        }
        await h.page.keyboard.press(key);
        presses++;
        let r = await h.page.evaluate(([k, ms]) => window.__arrows.effect(k, ms), [key, wait]);
        // a login field leaves the first Down to the browser
        if (key === "ArrowDown" && r.did.length === 0 && r.could.length > 0 && /^input\[(text|password)\]/.test(r.from)) {
          await h.page.keyboard.press(key);
          r = await h.page.evaluate(([k, ms]) => window.__arrows.effect(k, ms), [key, wait]);
        }
        // in a replay they go back and forth in time
        if (id === "replay-loaded" && (key === "ArrowLeft" || key === "ArrowRight")) continue;
        // the newest entry of the news has none before it
        if (r.did.length === 0 && r.could.length > 0 && !(id.endsWith("news") && key === "ArrowLeft")) found.push({ kind: "dead", start: label, key, detail: r.could.join("; ") });
        // a choice of a few and a row of tabs go round their ends; on the main menu Up and Down turn the drum from everywhere
        const ROUND = /^((radio|tab|menuitem|input\[(radio|color)\]) "|input\[text\] "Custom colour")/;
        const round = ROUND.test(typeof start === "number" ? label : r.from) && ROUND.test(r.to);
        const drum = r.to.includes('listbox "Destinations"');
        const news = id.endsWith("news") && (key === "ArrowLeft" || key === "ArrowRight");
        if (r.wrong && !round && !drum) found.push({ kind: "wrong way", start: label, key, detail: `to ${r.to}, ${r.wrong}` });
        if (!r.inside) found.push({ kind: "left the dialog", start: label, key, detail: `to ${r.to}` });
        if (r.did.includes("url") || r.did.includes("dialog")) found.push({ kind: "opened or closed something", start: label, key, detail: r.did.join() });
        if (r.did.includes("value")) {
          if (!drum && !news && !round && !/^(select|listbox|input\[(range|number)\]|input\[text\] "Chat message)/.test(r.from)) found.push({ kind: "changed a value", start: label, key, detail: `focus on ${r.to}` });
          await h.page.keyboard.press(BACK[key]);
          await sleep(80);
        }
        if ((await h.page.evaluate(() => window.__arrows.signature()).catch(() => null)) !== signature) {
          await sleep(250);
          const now = await h.page.evaluate(() => window.__arrows.signature()).catch(() => null);
          if (now !== signature) {
            await open();
            signature = await h.page.evaluate(() => window.__arrows.signature());
          }
        }
      }
    }
    return { id, presses, starts: starts.length, found, problems: s.problems() };
  } catch (err) {
    return { id, presses, starts: 0, found, error: String(err).split("\n")[0].slice(0, 220) };
  } finally {
    await s?.close();
  }
}

const wanted = process.argv.slice(2);
const all = [...STATES.filter((st) => !LEFT_OUT.test(st.id)).map((st) => [st.id, st.prepare]), ...Object.entries(MORE)].filter(([id]) => wanted.length === 0 || wanted.some((w) => id === w || (w.endsWith("*") && id.startsWith(w.slice(0, -1)))));
let failed = 0;
for (const engine of ENGINES) {
  const server = await startServer();
  const queue = [...all];
  const results = [];
  await Promise.all(
    Array.from({ length: Math.min(JOBS, queue.length) }, async () => {
      const browser = await launchEngine(engine);
      browser.clipboard ??= false;
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        const r = await checkState(engine, server.base, browser, ...next);
        results.push(r);
        const bad = r.found.length > 0 || r.error !== undefined;
        if (bad) failed++;
        console.log(`${bad ? "BAD" : "ok "} ${engine} ${r.id}: ${r.starts} starts, ${r.presses} presses${r.error ? `, STOPPED: ${r.error}` : ""}`);
        for (const f of r.found) console.log(`      ${f.kind}: ${f.start} + ${f.key} -> ${f.detail}`);
      }
      await browser.close();
    }),
  );
  console.log(`${engine}: ${results.length} pages and dialogs, ${results.reduce((n, r) => n + r.presses, 0)} presses, ${results.filter((r) => r.found.length > 0 || r.error).length} with something wrong`);
  await server.stop();
}
await runCleanups();
process.exit(failed > 0 ? 1 : 0);
