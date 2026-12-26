// In-match HUD: touch pad, scoreboard, stats overlay, chat and leave button.
// DOM only; it sits over the render canvases and enables pointer events only on
// interactive elements (see hud.css).

import { applyAccount, errorText, signOutAccount } from "../../account";
import type { AppCtx, HudFactory } from "../../ctx";
import { cycleSpectate, watchedId } from "../../camera";
import type { Scene } from "../../frame";
import { BIT } from "../../input";
import { filterProfanity } from "../../profanity";
import { TOUCH_SLOTS, muteMusic, prefs, type TouchAction, type TouchSlot } from "../../prefs";
import { MAX_CHAT_LEN, TEAM_BLUE, TEAM_FFA, TEAM_RED, TEAM_SPECTATOR, isTeamMode, roomMode, type PlayerInfo, type XpAward } from "../../protocol";
import { cssHex, mixRgb, playerRgb, setPlayerColors } from "../../render/geometry";
import { objectiveLabel, objectiveProgress } from "../../render/overlay";
import type { AppState, ChatLine, Stats } from "../../state";
import { chatDraft, chatPlaceholder, endRecall, keepDraft, recallLine, sendLine } from "../chat";
import { commandList } from "../commands";
import { h, setText } from "../dom";
import { icon, type IconName } from "../icons";
import { openJukebox } from "../jukebox";
import { confirmDialog, contrastRatio, menuKeys } from "../kit";
import { showProfile } from "../profile";
import { createScoreboard } from "../scoreboard";
import { stickBits, stickOctant } from "../../touch-stick";

const SCORE_INTERVAL_MS = 100;
/** A player counts as typing this long after their last typing signal. */
const TYPING_MS = 3000;
/** Minimum gap between our own typing signals. */
const TYPING_SEND_MS = 1000;
const TYPING_TICK_MS = 1000;
/** How long the quick-play XP popup stays up. */
const XP_SHOW_MS = 3000;
/** Ping above this turns the connection chip red. */
const BAD_PING_MS = 150;

/** The chat's ground at its lightest: a line's 90 % ink (hud.css) over a white map. */
const CHAT_GROUND = 0x232323;
/**
 * A player's colour as a name in the chat, as light as 4.5:1 on its ground asks for. First brighter at the same hue and
 * saturation, so that a dark colour stays recognisable, and toward white only from there.
 */
function nameText(rgb: number): number {
  const reads = (c: number): boolean => contrastRatio(c, CHAT_GROUND) >= 4.5;
  const brightest = 255 / Math.max(1, rgb >>> 16, (rgb >>> 8) & 0xff, rgb & 0xff);
  for (let k = 1; k < brightest; k += 0.02) if (reads(mixRgb(0, rgb, k))) return mixRgb(0, rgb, k);
  const bright = mixRgb(0, rgb, brightest);
  for (let t = 0; t < 1; t += 0.02) if (reads(mixRgb(bright, 0xffffff, t))) return mixRgb(bright, 0xffffff, t);
  return 0xffffff;
}

/** What each touch action looks like and feeds the engine. Settings draws the same icons. */
export const TOUCH_BUTTONS: Record<TouchAction, { bit: number; label: string; icon: IconName }> = {
  up: { bit: BIT.UP, label: "Jump", icon: "move-up" },
  push: { bit: BIT.PUSH, label: "Push", icon: "arrow-right" },
  rocket: { bit: BIT.ROCKET, label: "Rocket", icon: "rocket" },
  bat: { bit: BIT.BAT, label: "Bat", icon: "swords" },
  grab: { bit: BIT.GRAB, label: "Grab", icon: "hand" },
};

/** A touch button in `slot` performing `action`: its name, icon and engine bit follow the action. */
function touchButton(ctx: AppCtx, slot: TouchSlot, action: TouchAction): HTMLButtonElement {
  const spec = TOUCH_BUTTONS[action];
  const btn = h(
    "button",
    { type: "button", class: `hud-touch hud-touch-${slot}`, "data-action": action, "aria-label": spec.label, tabindex: -1 },
    icon(spec.icon, 22),
    h("span", { class: "hud-touch-label" }, spec.label),
  );
  const press = (on: boolean): void => {
    ctx.input.setTouch("buttons", spec.bit, on);
    btn.classList.toggle("hud-on", on);
  };
  // Every finger on the button holds it: a second one that lifts must not let go (a grab would drop).
  const fingers = new Set<number>();
  btn.addEventListener("pointerdown", (e: PointerEvent) => {
    if (btn.disabled) return;
    e.preventDefault();
    btn.setPointerCapture(e.pointerId);
    // released from outside (setLive) while held: those fingers no longer count
    if (!btn.classList.contains("hud-on")) fingers.clear();
    fingers.add(e.pointerId);
    press(true);
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
    btn.addEventListener(type, (e) => {
      if (fingers.delete(e.pointerId) && fingers.size === 0) press(false);
    });
  }
  btn.addEventListener("touchstart", (e) => e.preventDefault(), { passive: false });
  btn.addEventListener("contextmenu", (e) => e.preventDefault());
  return btn;
}

/**
 * Movement stick: one thumb anywhere on the pad steers in 8 directions and
 * can slide between them without lifting (the pad itself never moves).
 */
function touchStick(ctx: AppCtx): HTMLElement {
  const knob = h("div", { class: "hud-stick-knob" });
  const pad = h("div", { class: "hud-stick", role: "group", "aria-label": "Movement" }, knob);
  let active: number | null = null;
  let cx = 0;
  let cy = 0;
  let radius = 1;
  let octant = -1;
  const set = (dx: number, dy: number): void => {
    octant = stickOctant(octant, dx, dy, radius);
    const bits = stickBits(octant);
    for (const bit of [BIT.LEFT, BIT.RIGHT, BIT.UP, BIT.DOWN]) ctx.input.setTouch("stick", bit, (bits & bit) !== 0);
    const dist = Math.hypot(dx, dy);
    const k = dist > radius ? radius / dist : 1;
    knob.style.transform = `translate(${dx * k}px, ${dy * k}px)`;
    pad.classList.toggle("hud-on", octant >= 0);
  };
  pad.addEventListener("pointerdown", (e: PointerEvent) => {
    if (active !== null) return;
    e.preventDefault();
    active = e.pointerId;
    pad.setPointerCapture(e.pointerId);
    const r = pad.getBoundingClientRect();
    cx = r.left + r.width / 2;
    cy = r.top + r.height / 2;
    radius = r.width / 2;
    set(e.clientX - cx, e.clientY - cy);
  });
  pad.addEventListener("pointermove", (e: PointerEvent) => {
    if (e.pointerId === active) set(e.clientX - cx, e.clientY - cy);
  });
  const release = (e: PointerEvent): void => {
    if (e.pointerId !== active) return;
    active = null;
    set(0, 0);
  };
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
    pad.addEventListener(type, release);
  }
  pad.addEventListener("touchstart", (e) => e.preventDefault(), { passive: false });
  pad.addEventListener("contextmenu", (e) => e.preventDefault());
  return pad;
}

/** Phones and tablets: a coarse pointer or any touch point. */
export function isTouchDevice(): boolean {
  return matchMedia("(pointer: coarse)").matches || navigator.maxTouchPoints > 0;
}

/** Quick play with nobody else playing yet: the HUD's matching notice shows. Room state, not frames, so a slow device still sees it. */
function aloneInQuickMatch(state: AppState): boolean {
  const room = state.room;
  return state.inMatch && room?.quick != null && room.players.filter((p) => p.team !== TEAM_SPECTATOR).length === 1;
}

/** Full screen, then the landscape lock where the browser allows it (Android Chrome). */
export async function goLandscape(): Promise<void> {
  if (document.fullscreenElement === null) {
    try {
      await document.documentElement.requestFullscreen();
    } catch {
      return;
    }
  }
  try {
    // `lock` is missing from the TypeScript DOM lib; Android Chrome has it.
    await (screen.orientation as ScreenOrientation & { lock(o: "landscape"): Promise<void> }).lock("landscape");
  } catch {
    // unsupported, or not fullscreen: the phone keeps its orientation
  }
}

// Leaving fullscreen releases the orientation lock.
document.addEventListener("fullscreenchange", () => {
  if (document.fullscreenElement === null) screen.orientation?.unlock?.();
});

/**
 * Portrait gate for game screens on phones: asks for landscape, offers full
 * screen, and can be dismissed for this screen. It comes back after the phone
 * has been landscape again. An upright tablet is wide enough to play on.
 * `el` goes first into its parent: while it shows, it hides what follows it (hud.css).
 */
export function rotateGate(): { el: HTMLElement; destroy(): void } {
  const portrait = matchMedia("(orientation: portrait) and (max-width: 699px)");
  const coarse = matchMedia("(pointer: coarse)");
  let dismissed = false;
  const sync = (): void => {
    if (!portrait.matches) dismissed = false;
    const hide = !(isTouchDevice() && portrait.matches && !dismissed);
    const opened = el.hidden && !hide;
    el.hidden = hide;
    // Shown over a running game: screen readers hear it, and it is where the keys go. Not yet in the page on the first
    // call, so focus waits a task.
    if (opened) queueMicrotask(() => el.querySelector<HTMLButtonElement>("button:not([hidden])")?.focus({ preventScroll: true }));
  };
  const full = h(
    "button",
    { type: "button", class: "primary", hidden: !document.fullscreenEnabled, onclick: () => void goLandscape() },
    icon("maximize", 18),
    h("span", null, "Full screen"),
  );
  const anyway = h(
    "button",
    {
      type: "button",
      onclick: () => {
        dismissed = true;
        sync();
      },
    },
    icon("play", 18),
    "Play in portrait anyway",
  );
  const el: HTMLElement = h(
    "div",
    { class: "hud-rotate", role: "dialog", "aria-modal": "true", "aria-label": "Turn your phone sideways", hidden: true },
    h("div", { class: "hud-rotate-icon", "aria-hidden": "true" }),
    h("h2", null, icon("smartphone", 20), "Turn your phone sideways"),
    h("p", null, "Matches play in landscape. Turn the phone, or go full screen to keep it locked there."),
    h("div", { class: "hud-rotate-actions" }, full, anyway),
  );
  portrait.addEventListener("change", sync);
  coarse.addEventListener("change", sync);
  sync();
  return {
    el,
    destroy() {
      portrait.removeEventListener("change", sync);
      coarse.removeEventListener("change", sync);
      el.remove();
    },
  };
}

/**
 * Movement stick and action buttons, sized and handed by the touch prefs (live).
 * Feeds ctx.input. The offline test-play screens reuse it outside a match.
 */
export function touchControls(ctx: AppCtx): { el: HTMLElement; setLive(on: boolean): void; destroy(): void } {
  const touchCapable = isTouchDevice();
  const actions = h("div", { class: "hud-actions" });
  const el = h("div", { class: "hud-touch-layer", hidden: !touchCapable }, touchStick(ctx), actions);
  let layoutJson = "";
  // The buttons act only while live: the start countdown and spectating leave them off (setLive).
  let live = true;
  const applyLive = (): void => {
    for (const btn of actions.querySelectorAll<HTMLButtonElement>(".hud-touch")) {
      btn.disabled = !live;
      // Let go while held, so the engine does not keep the bit set.
      if (!live && btn.classList.contains("hud-on")) {
        ctx.input.setTouch("buttons", TOUCH_BUTTONS[btn.dataset.action as TouchAction].bit, false);
        btn.classList.remove("hud-on");
      }
    }
  };
  const applyPrefs = (): void => {
    el.style.setProperty("--hud-touch-scale", String(prefs.value.touchScale));
    el.classList.toggle("hud-left-handed", prefs.value.touchLeftHanded);
    const layout = prefs.value.touchLayout;
    const json = JSON.stringify(layout);
    if (json === layoutJson) return;
    layoutJson = json;
    // A held button leaves with its old layout: release the bits it set first.
    ctx.input.clearTouch();
    actions.replaceChildren(...TOUCH_SLOTS.map((slot) => touchButton(ctx, slot, layout[slot])));
    applyLive();
  };
  applyPrefs();
  const unsubscribe = prefs.subscribe(applyPrefs);
  return {
    el,
    setLive(on: boolean) {
      if (on === live) return;
      live = on;
      applyLive();
    },
    destroy() {
      unsubscribe();
      ctx.input.clearTouch();
      el.remove();
    },
  };
}

interface StatRow {
  el: HTMLElement;
  value: HTMLElement;
}

function statRow(label: string): StatRow {
  const value = h("span", { class: "hud-stat-value" });
  const el = h("div", { class: "hud-stat-row" }, h("span", { class: "hud-stat-label" }, label), value);
  return { el, value };
}

export const hudScreen: HudFactory = (ctx) => {
  let latestScene: Scene | null = null;
  let lastScoresAt = -Infinity;
  let chatOpen = false;
  let roomPlayers = new Map<number, PlayerInfo>();
  let roomNames: ReadonlyMap<number, string> = new Map();
  let lastTypingSent = -Infinity;
  let spectating = false;
  let spectateLabel = "";
  let xpTimer: number | undefined;
  let typingLine = "";

  // Touch controls. The Chat button sits in the top-right bar (shown on touch devices).
  const touch = touchControls(ctx);
  const chatBtn = h(
    "button",
    { type: "button", class: "hud-chat-btn", "aria-expanded": "false", hidden: !isTouchDevice(), onclick: () => (chatOpen ? closeChat() : openChat()) },
    icon("message-square", 18),
    h("span", { class: "hud-chip-label" }, "Chat"),
  );

  // Spectator: a click on the arena follows the next player. Hidden unless spectating.
  const spectateLayer = h("div", { class: "hud-spectate", hidden: true, onclick: () => spectateStep(1) });
  // The original's spectate bar: previous / followed player / next (also Left and Right). The arena is fitted above it
  // (.playfield-clear), so it never covers the players it names.
  const spectateName = h("span", { class: "hud-spectate-name", "aria-live": "polite" });
  const spectateLabelEl = h(
    "div",
    { class: "hud-spectate-label playfield-clear", hidden: true },
    h("button", { type: "button", class: "hud-spectate-prev", "aria-label": "Previous player", onclick: () => spectateStep(-1) }, icon("chevron-right", 22)),
    spectateName,
    h("button", { type: "button", "aria-label": "Next player", onclick: () => spectateStep(1) }, icon("chevron-right", 22)),
  );

  // Stats overlay with a compact FPS & RTT sparkline graph (same width, minimal height).
  const statsRows = {
    transport: statRow("Transport"),
    fps: statRow("FPS"),
    rtt: statRow("RTT"),
    predDepth: statRow("Prediction"),
    rollbacks: statRow("Rollbacks"),
    rollbackP95: statRow("Rollback p95"),
    desync: statRow("Desync"),
  };
  statsRows.fps.el.classList.add("is-fps");
  statsRows.rtt.el.classList.add("is-rtt");
  const GRAPH_SAMPLES = 48;
  const fpsHist: number[] = [];
  const rttHist: number[] = [];
  const statsGraph = h("canvas", { class: "hud-stats-graph", width: 190, height: 34, "aria-hidden": "true" });
  const statsGraphCtx = statsGraph.getContext("2d");
  const statsEl = h("div", { class: "hud-stats" }, ...Object.values(statsRows).map((r) => r.el), statsGraph);
  // Connection chip: the ping, red when bad. The transport is a detail for the tooltip and the stats panel.
  const linkPing = h("span", { class: "hud-link-ping" });
  const linkEl = h("span", { class: "hud-link" }, icon("wifi", 16), linkPing);

  // Scoreboard and kill/hit log (shared with the replay viewer).
  const board = createScoreboard();
  const scoresEl = board.el;
  scoresEl.addEventListener("click", () => ctx.store.set({ showScores: false }));

  // Chat.
  // Out of the Tab order, where Firefox puts what scrolls: the keyboard scrolls it from the chat box.
  const chatLog = h("div", { class: "hud-chat-log", "aria-live": "polite", tabindex: "-1" });
  const typingEl = h("div", { class: "hud-typing", hidden: true });
  const chatInput = h("input", {
    class: "hud-chat-input",
    type: "text",
    maxlength: MAX_CHAT_LEN,
    autocomplete: "off",
    placeholder: chatPlaceholder(),
    "aria-label": "Chat message",
    value: chatDraft,
  });
  const commands = commandList(
    chatInput,
    () => ctx.store.state.room,
    () => ctx.store.state.room?.players.find((p) => p.id === ctx.store.state.myId)?.host === true,
  );
  const chatForm = h("div", { class: "hud-chat-form", hidden: true }, chatInput, commands.el);
  const topLeftEl = h("div", { class: "hud-topleft" }, statsEl, board.events, chatLog, typingEl, chatForm);

  // Quick-play XP popup, centre screen.
  const xpGain = h("div", { class: "hud-xp-gain" });
  const xpLimit = h("div", { class: "hud-xp-limit" });
  const xpEl = h("div", { class: "hud-xp", hidden: true, role: "status" }, xpGain, xpLimit);
  // Start countdown announcement (polite): each second, then "Go"; visually hidden like the kill log.
  const countdownLive = h("div", { class: "hud-events", role: "status", "aria-live": "polite" });
  /** Whole seconds last announced; -1 outside a countdown. */
  let countdownSecs = -1;

  const leaveBtn = h(
    "button",
    { type: "button", class: "hud-leave", onclick: () => ctx.send({ t: "leave_room" }) },
    icon("arrow-left", 18),
    h("span", { class: "hud-chip-label" }, "Leave"),
  );
  // Quick play with nobody else in the game yet (the original's matchmaking notification).
  const matchingEl = h(
    "div",
    { class: "hud-matching", role: "status", hidden: true },
    "Waiting for other players to join this arena...",
  );

  // Match menu, the original's in-game menu: the lobby (the match keeps
  // running behind it), fullscreen, volume, music, controls, sign out.
  // Leave and End match keep their own buttons.
  const fullscreenLabel = h("span");
  const fullscreenItem = h(
    "button",
    { type: "button", hidden: !document.fullscreenEnabled, onclick: toggleFullscreen },
    icon("maximize", 18),
    fullscreenLabel,
  );
  const muteLabel = h("span");
  const muteItem = h(
    "button",
    { type: "button", onclick: () => muteMusic(!prefs.value.matchMusicMuted) },
    icon("volume-2", 18),
    muteLabel,
  );
  const volumeInput = h("input", {
    type: "range",
    min: 0,
    max: 100,
    step: 1,
    oninput: (e: Event) => prefs.set({ volume: Number((e.target as HTMLInputElement).value) / 100 }),
  });
  const isRoomHost = (): boolean => {
    const r = ctx.store.state.room;
    return r !== null && r.quick === null && r.players.some((p) => p.id === ctx.store.state.myId && p.host);
  };

  const jukeboxItem = h(
    "button",
    {
      type: "button",
      onclick: () => {
        setMenu(false);
        openJukebox();
      },
    },
    icon("music", 18),
    h("span", null, "Jukebox"),
  );
  const feedbackItem = (kind: "bug" | "suggestion", glyph: IconName, label: string): HTMLButtonElement =>
    h(
      "button",
      {
        type: "button",
        onclick: () => {
          setMenu(false);
          ctx.openFeedback(kind);
        },
      },
      icon(glyph, 18),
      h("span", null, label),
    );
  // Where the bar has no room for labels, End match is here by name instead of a red flag beside Leave (hud.css).
  const endItem = h(
    "button",
    {
      type: "button",
      class: "hud-end-item",
      hidden: true,
      onclick: () => {
        setMenu(false);
        void endMatch();
      },
    },
    icon("circle-stop", 18),
    h("span", null, "End match"),
  );
  const signOutItem = h("button", { type: "button", onclick: () => void signOut() }, icon("log-out", 18), h("span", null, "Sign out"));
  // Tab holds the scoreboard open on a keyboard; here it stays until hidden, and a tap on it hides it.
  const scoresLabel = h("span", null);
  const scoresItem = h(
    "button",
    {
      type: "button",
      onclick: () => {
        setMenu(false);
        ctx.store.set({ showScores: !ctx.store.state.showScores });
      },
    },
    icon("trophy", 18),
    scoresLabel,
  );
  const menuPanel = h(
    "div",
    { class: "hud-menu", id: "hud-menu", hidden: true },
    h("button", { type: "button", onclick: () => ctx.store.set({ screen: "room" }) }, icon("users", 18), h("span", null, "Show lobby")),
    scoresItem,
    jukeboxItem,
    fullscreenItem,
    h("label", { class: "hud-menu-volume" }, icon("volume-2", 18), h("span", null, "Volume"), volumeInput),
    muteItem,
    h("button", { type: "button", onclick: () => ctx.store.set({ screen: "settings" }) }, icon("keyboard", 18), h("span", null, "Change controls")),
    feedbackItem("bug", "bug", "Report a bug"),
    feedbackItem("suggestion", "lightbulb", "Send a suggestion"),
    endItem,
    signOutItem,
  );
  const menuBtn = h(
    "button",
    { type: "button", class: "hud-menu-btn", "aria-expanded": "false", "aria-controls": "hud-menu", onclick: () => setMenu(menuPanel.hidden === true) },
    icon("menu", 18),
    h("span", { class: "hud-chip-label" }, "Menu"),
  );

  /** The keyboard opened the menu on its button, so closing returns there; otherwise focus goes back to the game. */
  let menuFromButton = false;

  function setMenu(open: boolean): void {
    if (open) menuFromButton = document.activeElement === menuBtn && ctx.input.onKeyboardControl();
    else if (menuPanel.contains(document.activeElement)) {
      if (menuFromButton) menuBtn.focus();
      else (document.activeElement as HTMLElement).blur();
    }
    menuPanel.hidden = !open;
    menuBtn.setAttribute("aria-expanded", String(open));
    if (open) {
      syncMenu();
      menuPanel.querySelector<HTMLButtonElement>("button:not([hidden])")?.focus();
    }
  }

  /** In the menu, Up, Down, Home and End are the menu's, and on a low window, where it has two columns, Left and Right too. A key held since before it opened is still the player's. */
  function onMenuKey(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      e.preventDefault();
      setMenu(false);
    } else {
      if (ctx.input.holds(e.code)) return;
      const items = Array.from(menuPanel.querySelectorAll<HTMLElement>("button, input")).filter((el) => el.getClientRects().length > 0);
      const at = items.indexOf(document.activeElement as HTMLElement);
      const beside = e.key === "ArrowRight" ? items[at + 1] : e.key === "ArrowLeft" ? items[at - 1] : undefined;
      if (beside !== undefined && !items[at].matches("input") && beside.getBoundingClientRect().top === items[at].getBoundingClientRect().top) {
        e.preventDefault();
        beside.focus();
      } else if (!menuKeys(e, items)) return;
    }
    e.stopPropagation();
  }

  function syncMenu(): void {
    scoresLabel.textContent = ctx.store.state.showScores ? "Hide scores" : "Show scores";
    const full = document.fullscreenElement !== null;
    fullscreenLabel.textContent = full ? "Exit fullscreen" : "Fullscreen";
    fullBtn.hidden = full || !isTouchDevice() || !document.fullscreenEnabled;
    const muted = prefs.value.matchMusicMuted;
    muteLabel.textContent = muted ? "Unmute music" : "Mute music";
    muteItem.replaceChildren(icon(muted ? "volume-2" : "volume-x", 18), muteLabel);
    volumeInput.value = String(Math.round(prefs.value.volume * 100));
    jukeboxItem.hidden = ctx.store.state.room === null || ctx.store.state.room.quick !== null;
    signOutItem.hidden = ctx.store.state.account === null;
  }

  function toggleFullscreen(): void {
    if (document.fullscreenElement !== null) {
      document.exitFullscreen().catch(() => undefined);
    } else {
      void goLandscape();
    }
  }

  async function signOut(): Promise<void> {
    try {
      await signOutAccount(ctx);
      applyAccount(ctx, null);
      setMenu(false);
    } catch (err) {
      ctx.toast(errorText(err), "error");
    }
  }
  menuPanel.addEventListener("keydown", onMenuKey);

  /** While the menu is open and the keyboard is on the bar, Left and Right go along its buttons and Down into the menu. */
  function onBarKey(e: KeyboardEvent): void {
    if (menuPanel.hidden || e.defaultPrevented || !ctx.input.onKeyboardControl() || ctx.input.holds(e.code)) return;
    const buttons = Array.from(topBar.querySelectorAll<HTMLElement>("button")).filter((el) => !menuPanel.contains(el) && el.getClientRects().length > 0);
    const at = buttons.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    if (e.key === "ArrowDown") menuPanel.querySelector<HTMLButtonElement>("button:not([hidden])")?.focus();
    else if (e.key === "ArrowLeft" || e.key === "ArrowRight") buttons[Math.max(0, at + (e.key === "ArrowRight" ? 1 : -1))]?.focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  const unsubPrefs = prefs.subscribe(() => {
    syncMenu();
    tintNames();
  });
  document.addEventListener("fullscreenchange", syncMenu);

  const endBtn = h("button", { type: "button", class: "hud-end", hidden: true, onclick: endMatch }, icon("circle-stop", 16), h("span", { class: "hud-chip-label" }, "End match"));
  // A phone's browser bars take a fifth of a landscape screen: full screen is one tap away until it is on.
  const fullBtn = h(
    "button",
    { type: "button", class: "hud-full", title: "Fullscreen", hidden: true, onclick: toggleFullscreen },
    icon("maximize", 18),
    h("span", { class: "hud-chip-label" }, "Fullscreen"),
  );
  syncMenu();
  const barLeft = h("div", { class: "hud-bar hud-bar-left" }, menuBtn, linkEl, menuPanel);
  const objectiveBody = h("div", { class: "hud-objective-body" });
  const objectiveRule = h("div", { class: "hud-objective-rule" });
  const roundEl = h("span", { class: "hud-obj-round" });
  const moreEl = h("span", { class: "hud-obj-more" });
  const objectiveEl = h("div", { class: "hud-objective" }, objectiveBody, moreEl, roundEl, objectiveRule);
  const barRight = h("div", { class: "hud-bar hud-bar-right" }, fullBtn, chatBtn, endBtn, leaveBtn);
  // Thin top bar above the playfield (.playfield-clear via reserveTop) combining Menu, ping,
  // objective/lives readout, End match and Leave in one unified strip outside the arena.
  const topBar = h("header", { class: "hud-topbar" }, barLeft, objectiveEl, barRight);
  topBar.addEventListener("keydown", onBarKey);
  const releaseTop = ctx.reserveTop(topBar);
  ctx.setObjectiveInTopbar(true);
  let lastObjectiveKey = "";
  /** The players in the lives bar by id; `look` is what their element was made from, all but the lives. */
  let lifeItems = new Map<number, { el: HTMLElement; num: HTMLElement; look: string }>();
  /** Everything that sets the widths in the lives bar, as it was last fitted. */
  let livesFitted = "";
  const rotate = rotateGate();
  const el = h(
    "main",
    { class: "hud-root" },
    rotate.el,
    h("h1", { class: "hud-sr" }, "Match"),
    spectateLayer,
    touch.el,
    scoresEl,
    topLeftEl,
    xpEl,
    countdownLive,
    topBar,
    matchingEl,
    spectateLabelEl,
  );

  function drawStatsGraph(): void {
    const g = statsGraphCtx;
    if (!g) return;
    const w = statsGraph.width;
    const hPx = statsGraph.height;
    g.clearRect(0, 0, w, hPx);
    g.strokeStyle = "rgba(255,255,255,0.08)";
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(0, hPx / 2);
    g.lineTo(w, hPx / 2);
    g.stroke();
    const plot = (vals: number[], maxFloor: number, color: string): void => {
      if (vals.length < 2) return;
      let peak = maxFloor;
      for (const v of vals) if (v > peak) peak = v;
      g.strokeStyle = color;
      g.lineWidth = 1.5;
      g.beginPath();
      const step = w / (GRAPH_SAMPLES - 1);
      const offset = (GRAPH_SAMPLES - vals.length) * step;
      for (let i = 0; i < vals.length; i++) {
        const x = offset + i * step;
        const y = hPx - 2 - (Math.max(0, vals[i]!) / peak) * (hPx - 4);
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      g.stroke();
    };
    plot(fpsHist, 60, "#4ade80");
    const lastRtt = rttHist[rttHist.length - 1] ?? 0;
    plot(rttHist, 100, lastRtt > BAD_PING_MS ? "#f87171" : "#60a5fa");
  }

  function renderStats(s: Stats): void {
    const fps = Math.max(0, Math.round(s.fps));
    const rtt = s.rttMs < 0 ? 0 : Math.round(s.rttMs);
    fpsHist.push(fps);
    rttHist.push(rtt);
    if (fpsHist.length > GRAPH_SAMPLES) fpsHist.shift();
    if (rttHist.length > GRAPH_SAMPLES) rttHist.shift();
    setText(statsRows.transport.value, s.transport === "udp" ? "WebRTC" : "WebSocket");
    setText(statsRows.fps.value, String(fps));
    setText(statsRows.rtt.value, s.rttMs < 0 ? "-" : `${rtt} ms`);
    setText(statsRows.predDepth.value, `${s.predDepth} ticks`);
    setText(statsRows.rollbacks.value, `${s.rollbacksPerSec.toFixed(1)}/s`);
    setText(statsRows.rollbackP95.value, `${s.rollbackDepthP95} ticks`);
    setText(statsRows.desync.value, s.netDesync);
    drawStatsGraph();
  }

  /**
   * Whole names while they fit the rows the bar has; a crowd shares the rows, and whoever still does not fit is counted.
   * `widths` unchanged since the last time (somebody died): names stay as short as they are, only the count can be off.
   */
  function fitLives(widths = ""): void {
    const items = objectiveBody.classList.contains("hud-lives") ? ([...objectiveBody.children] as HTMLElement[]) : [];
    const cutOff = (): string => {
      const height = objectiveBody.clientHeight;
      const left = items.filter((el) => el.offsetTop >= height).length;
      return left === 0 ? "" : `+${left}`;
    };
    if (widths !== "" && widths === livesFitted) {
      const crowded = objectiveBody.classList.contains("is-crowded");
      for (let pass = 0; pass < 2; pass++) {
        const left = cutOff();
        if (left === moreEl.textContent) return;
        if (!crowded) break;
        moreEl.textContent = left;
      }
      if (crowded) return;
    }
    if (widths !== "") livesFitted = widths;
    moreEl.textContent = "";
    objectiveBody.classList.remove("is-crowded");
    // first squeeze the names, then count; counted twice because showing the count narrows the rows
    for (let pass = 0; pass < 3; pass++) {
      const left = cutOff();
      if (left === "") return;
      if (pass === 0) objectiveBody.classList.add("is-crowded");
      else moreEl.textContent = left;
    }
  }

  /**
   * Puts `items` into the lives bar in their order. From the back, because whoever loses a life goes down the bar: that
   * player is then the only one moved, where going from the front moves everybody passed on the way.
   */
  function placeLives(items: readonly HTMLElement[]): void {
    const wanted = new Set<Element>(items);
    for (const el of [...objectiveBody.children]) if (!wanted.has(el)) el.remove();
    let next: HTMLElement | null = null;
    for (let i = items.length - 1; i >= 0; i--) {
      const el = items[i];
      if (el.parentElement !== objectiveBody || el.nextElementSibling !== next) objectiveBody.insertBefore(el, next);
      next = el;
    }
  }

  function renderObjective(scene: Scene): void {
    const round = scene.round > 0 ? Math.round(scene.round) : 0;
    roundEl.textContent = round > 0 ? `R${round}` : "";
    objectiveBody.classList.toggle("hud-lives", scene.mode === 1);
    if (scene.mode !== 1) moreEl.textContent = "";
    const progress = objectiveProgress(scene);
    const pct = progress !== null ? Math.round(progress * 100) : -1;
    if (scene.mode === 1) {
      // Lives mode: show every player's colour swatch, name, and remaining lives right in the top bar (no hearts on nameplates).
      const rows = scene.scores
        .filter((r) => r.team !== TEAM_SPECTATOR)
        .map((r) => ({
          id: r.id,
          team: r.team,
          local: r.id === scene.localId,
          name: roomNames.get(r.id) ?? `#${r.id}`,
          lives: Math.max(0, Math.round(r.lives)),
        }))
        .sort((a, b) => Number(b.local) - Number(a.local) || b.lives - a.lives || a.id - b.id);
      const key = `1|${round}|${pct}|${rows.map((r) => `${r.id}:${r.name}:${r.lives}:${r.team}`).join(",")}`;
      if (key === lastObjectiveKey) return;
      lastObjectiveKey = key;
      const kept = lifeItems;
      lifeItems = new Map();
      const items = rows.map((r) => {
        const colour = cssHex(playerRgb(r.team, r.id));
        const cls = r.lives === 0 ? "hud-life-item is-out" : r.local ? "hud-life-item is-local" : "hud-life-item";
        const look = `${colour}|${cls}|${r.name}`;
        let item = kept.get(r.id);
        if (item?.look !== look) {
          const swatch = h("span", { class: "hud-life-swatch" });
          swatch.style.background = colour;
          const num = h("span", { class: "hud-life-num" });
          item = { el: h("span", { class: cls }, swatch, h("span", { class: "hud-life-name" }, r.name), num), num, look };
        }
        setText(item.num, String(r.lives));
        lifeItems.set(r.id, item);
        return item.el;
      });
      placeLives(items);
      const width = (r: (typeof rows)[number]): string => `${r.id}:${r.name}:${String(r.lives).length}:${r.local && r.lives > 0}`;
      fitLives(rows.map(width).sort().join(","));
    } else if (isTeamMode(scene.mode)) {
      const label = objectiveLabel(scene);
      const red = Math.round(scene.red);
      const blue = Math.round(scene.blue);
      const key = `t|${scene.mode}|${round}|${pct}|${red}|${blue}|${label}`;
      if (key === lastObjectiveKey) return;
      lastObjectiveKey = key;
      objectiveBody.replaceChildren(
        h("span", { class: "hud-obj-label" }, label),
        h(
          "span",
          { class: "hud-obj-score" },
          // The teams are named: red and blue alone do not tell them apart for every player.
          h("span", { class: "hud-obj-red" }, `Red ${red}`),
          " - ",
          h("span", { class: "hud-obj-blue" }, `${blue} Blue`),
        ),
      );
    } else {
      const label = objectiveLabel(scene);
      const key = `o|${scene.mode}|${round}|${pct}|${label}`;
      if (key === lastObjectiveKey) return;
      lastObjectiveKey = key;
      objectiveBody.replaceChildren(h("span", { class: "hud-obj-label" }, label));
    }
    objectiveRule.style.transform = pct >= 0 ? `scaleX(${pct / 100})` : "scaleX(0)";
  }

  function renderLink(s: Stats): void {
    const over = `Ping over ${s.transport === "udp" ? "WebRTC" : "WebSocket"}`;
    if (linkEl.title !== over) linkEl.title = over;
    setText(linkPing, s.rttMs < 0 ? "- ms" : `${Math.round(s.rttMs)} ms`);
    linkEl.classList.toggle("hud-link-bad", s.rttMs > BAD_PING_MS);
  }

  function renderScores(state: AppState): void {
    const scene = latestScene;
    if (scene === null) return;
    lastScoresAt = performance.now();
    board.render(scene, roomNames, state.myId ?? -1, state.tickHz);
  }

  /**
   * The colours of the names in the chat, as custom properties of the log: a change reaches every line, those of players
   * who left too. A player has the team's colour while the mode has teams, else their own.
   */
  function tintNames(): void {
    const { room, people } = ctx.store.state;
    const teams = room !== null && isTeamMode(roomMode(room) ?? -1);
    for (const p of people.values()) {
      const team = teams && p.team !== TEAM_SPECTATOR ? p.team : TEAM_FFA;
      chatLog.style.setProperty(`--player-${p.id}`, cssHex(nameText(playerRgb(team, p.id, p.color))));
    }
  }

  /** The name of a line's player. With an account it opens their profile, as in the lobby. */
  function chatName(line: ChatLine): HTMLElement {
    const player = line.from === null ? undefined : ctx.store.state.people.get(line.from);
    const style = `color:var(--player-${line.from})`;
    if (player?.account !== true) return h("span", { class: "hud-chat-name", style }, line.name);
    return h(
      "button",
      {
        type: "button",
        class: "hud-chat-name hud-chat-profile",
        style,
        title: "View profile",
        // a full log would put 200 names in the Tab order: Shift+Tab in the chat box goes to them (onLogKey)
        tabindex: "-1",
        // the chat box keeps the focus, for when the profile closes
        onmousedown: (e: Event) => e.preventDefault(),
        onclick: () => showProfile(ctx, player.name),
      },
      line.name,
    );
  }

  /** One chat line. Others' text is masked when the profanity filter pref is on; our own is not. */
  function chatElement(line: ChatLine, host: boolean): HTMLElement {
    // the host loads a suggested map in the lobby, between matches: here it is only read
    if (line.map !== undefined) {
      return h("div", { class: "hud-chat-line" }, chatName(line), line.map.offer === null ? ` suggests ${line.map.title} by ${line.map.author}` : ` suggests their map ${line.map.title}`);
    }
    if (line.suggest !== undefined) {
      const sug = line.suggest;
      return h(
        "div",
        { class: "hud-chat-line hud-chat-suggest" },
        icon("music", 14),
        h("span", null, chatName(line), ` suggests ${sug.title}`),
        host
          ? h(
              "button",
              {
                type: "button",
                class: "hud-chat-play",
                onclick: () => ctx.send({ t: "jukebox", action: "play", video: sug.video }),
              },
              icon("play", 12),
              "Play",
            )
          : null,
      );
    }
    const mine = line.from !== null && line.from === ctx.store.state.myId;
    const text = prefs.value.filterProfanity && line.from !== null && !mine ? filterProfanity(line.text) : line.text;
    const el = h("div", { class: line.from === null ? "hud-chat-line hud-chat-system" : "hud-chat-line" });
    if (line.name !== "") el.append(chatName(line), ": ");
    el.append(text === " " ? "\u00A0" : text);
    return el;
  }

  const CHAT_FADE_MS = 10_000;
  let chatFadeTimer: number | undefined;
  let chatIdle = false;

  /** The log follows its newest line: the player has not scrolled back. */
  let chatFollows = true;
  function onChatScroll(): void {
    // a name the keyboard is on holds the log where it is
    const atNewest = !onChatButton() && chatLog.scrollHeight - chatLog.clientHeight - chatLog.scrollTop <= 24;
    if (atNewest && chatFollows) return;
    chatFollows = atNewest;
    fitChat();
    scheduleChatFade();
  }
  chatLog.addEventListener("scroll", onChatScroll, { passive: true });

  /** The names with a profile, and Play on a suggested song. */
  const chatButtons = (): HTMLElement[] => Array.from(chatLog.querySelectorAll("button"));
  const onChatButton = (): boolean => chatOpen && chatLog.querySelector("button:focus") !== null;

  /** Shows the line the log's top cuts through before the keyboard goes there: a hidden name takes no focus. */
  function holdChat(): void {
    chatFollows = false;
    fitChat();
  }

  /**
   * Keys in the open chat's log: Up, Down, Home and End go along the names, and past the newest one to the chat box;
   * Enter and Space press one. Tab, Escape and typing go to the chat box.
   */
  function onLogKey(e: KeyboardEvent): void {
    e.stopPropagation();
    if (e.key === "Enter" || e.key === " ") return;
    const buttons = chatButtons();
    holdChat();
    if (!(e.key === "ArrowDown" && document.activeElement === buttons.at(-1)) && menuKeys(e, buttons)) return;
    if (e.key === "Tab" || e.key === "Escape" || e.key === "ArrowDown") e.preventDefault();
    chatInput.focus();
    onChatScroll();
  }

  /** Shows the faded log again, at its newest line. */
  function wakeChat(): void {
    clearTimeout(chatFadeTimer);
    if (!chatIdle) return;
    chatIdle = false;
    chatLog.classList.remove("is-idle");
    chatFollows = true;
    fitChat();
  }

  function scheduleChatFade(): void {
    wakeChat();
    if (chatOpen) return;
    chatFadeTimer = window.setTimeout(() => {
      chatFadeTimer = undefined;
      if (!chatOpen) {
        chatIdle = true;
        chatLog.classList.add("is-idle");
      }
    }, CHAT_FADE_MS);
  }

  /** The lines' elements, and what they were built with. The log is a live region: a kept line stays in place, so
   *  only new ones are read out. */
  let chatEls = new Map<ChatLine, HTMLElement>();
  let chatBuilt = "";

  function renderChat(lines: readonly ChatLine[]): void {
    const host = isRoomHost();
    const built = `${host}|${prefs.value.filterProfanity}`;
    if (built !== chatBuilt) {
      chatBuilt = built;
      // only the lines that change with it, or a screen reader would read the whole chat again
      for (const line of chatEls.keys()) if (line.suggest !== undefined || filterProfanity(line.text) !== line.text) chatEls.delete(line);
    }
    chatEls = new Map(lines.map((line) => [line, chatEls.get(line) ?? chatElement(line, host)]));
    const shown = new Set<Element>(chatEls.values());
    for (const el of Array.from(chatLog.children)) if (!shown.has(el)) el.remove();
    let next = chatLog.firstElementChild;
    for (const el of chatEls.values()) {
      if (el === next) next = next.nextElementSibling;
      else chatLog.insertBefore(el, next);
    }
    if (lines.length > 0) scheduleChatFade();
    fitChat();
  }

  /** The line hidden by fitChat. */
  let cutLine: HTMLElement | null = null;

  /**
   * Keeps the newest line in view, unless the player has scrolled back, and hides the one the log's top would cut
   * through: half a sentence there reads as a glitch.
   */
  function fitChat(): void {
    if (cutLine !== null) cutLine.style.visibility = "";
    cutLine = null;
    if (!chatFollows) return;
    chatLog.scrollTop = chatLog.scrollHeight;
    const lines = chatLog.children as HTMLCollectionOf<HTMLElement>;
    // offsets are whole pixels, the scroll position need not be
    const top = chatLog.offsetTop + chatLog.scrollTop - 1;
    let i = lines.length - 1;
    while (i >= 0 && lines[i].offsetTop >= top) i--;
    if (i < 0 || i === lines.length - 1 || lines[i].offsetTop + lines[i].offsetHeight <= top) return;
    cutLine = lines[i];
    cutLine.style.visibility = "hidden";
  }

  /** Who is typing now (not us), from the server's typing signals. */
  function renderTyping(): void {
    const state = ctx.store.state;
    const now = performance.now();
    const names: string[] = [];
    for (const [id, at] of Object.entries(state.typing)) {
      const pid = Number(id);
      if (pid === state.myId || now - at > TYPING_MS) continue;
      names.push(roomPlayers.get(pid)?.name ?? `#${pid}`);
    }
    // Past two, names would wrap over the arena: the count is enough.
    const who = names.length > 2 ? `${names.length} players` : names.join(" and ");
    const text = names.length === 0 ? "" : `${who} ${names.length === 1 ? "is" : "are"} typing…`;
    if (text === typingLine) return;
    typingLine = text;
    typingEl.textContent = text;
    typingEl.hidden = text === "";
  }

  function showXp(award: XpAward): void {
    xpGain.textContent = `+${award.gained} xp`;
    xpLimit.textContent = award.limit === "short" ? "XP limit reached" : award.limit === "long" ? "Daily XP limit reached" : "";
    xpLimit.hidden = award.limit === null;
    xpEl.hidden = false;
    // Restart the entrance animation when awards arrive back to back.
    xpEl.classList.remove("hud-xp-pop");
    void xpEl.offsetWidth;
    xpEl.classList.add("hud-xp-pop");
    clearTimeout(xpTimer);
    xpTimer = window.setTimeout(() => {
      xpTimer = undefined;
      xpEl.hidden = true;
      if (ctx.store.state.xp === award) ctx.store.set({ xp: null });
    }, XP_SHOW_MS);
  }

  /** The spectate bar shows to spectators, and to a player out for good once the camera follows someone alive. */
  function updateSpectate(scene: Scene): void {
    const id = watchedId();
    const now = scene.localId < 0 || (id >= 0 && id !== scene.localId && scene.scores.some((r) => r.alive));
    if (now !== spectating) {
      spectating = now;
      spectateLayer.hidden = !now;
      spectateLabelEl.hidden = !now;
      // A spectator has nothing to press: the controls leave and the arena takes their room.
      touch.el.hidden = now || !isTouchDevice();
      spectateLabel = "";
    }
    if (!now) return;
    const name = id >= 0 ? (roomPlayers.get(id)?.name ?? `#${id}`) : "";
    const text = name === "" ? "Spectating" : `Spectating ${name}`;
    if (text === spectateLabel) return;
    spectateLabel = text;
    spectateName.textContent = text;
  }

  function spectateStep(step: number): void {
    if (latestScene !== null) cycleSpectate(latestScene, step);
    spectateLabel = "";
  }

  function openChat(): void {
    chatOpen = true;
    wakeChat();
    chatLog.classList.add("is-open");
    chatForm.hidden = false;
    chatBtn.setAttribute("aria-expanded", "true");
    chatInput.focus();
  }

  function closeChat(): void {
    chatOpen = false;
    endRecall();
    chatInput.value = "";
    chatInput.blur();
    chatForm.hidden = true;
    chatLog.classList.remove("is-open");
    chatFollows = true;
    fitChat();
    chatBtn.setAttribute("aria-expanded", "false");
    if (!chatIdle && chatLog.childElementCount > 0) scheduleChatFade();
  }

  function sendChat(): void {
    const raw = Array.from(chatInput.value).slice(0, MAX_CHAT_LEN).join("");
    const trimmed = raw.trim();
    const text = raw.length > 0 && trimmed === "" ? " " : trimmed;
    if (text !== "") sendLine(ctx, text);
    closeChat();
  }

  /** Tell the room we are typing, at most once per TYPING_SEND_MS. */
  function onTypingInput(): void {
    const now = performance.now();
    if (now - lastTypingSent < TYPING_SEND_MS) return;
    lastTypingSent = now;
    ctx.send({ t: "typing" });
  }

  /** True while the End match confirm is open: its keys belong to the dialog, not to chat, the menu or the spectator. */
  let endConfirming = false;

  async function endMatch(): Promise<void> {
    if (endConfirming) return;
    endConfirming = true;
    try {
      const ok = await confirmDialog({
        title: "End the match?",
        message: "The match ends for everyone in the room now.",
        action: "End match",
      });
      if (ok) ctx.send({ t: "end_match" });
    } finally {
      endConfirming = false;
    }
  }

  // Capture phase: while chat is open, keys go to chat and never reach the movement input.
  function onWindowKey(e: KeyboardEvent): void {
    if (endConfirming || document.querySelector("dialog.modal[open]") !== null) return;
    const t = e.target;
    if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || e.isComposing) return;
    if (!chatOpen) {
      // Tab holds the scoreboard open. It moves focus only once the keyboard is in the HUD (through the menu), or a
      // peek at the scores would leave a button focused to swallow the next Enter or Space.
      if (e.key === "Tab") {
        if (!ctx.input.onKeyboardControl()) e.preventDefault();
      } else if (e.key === "Enter" && !e.repeat && !ctx.input.onKeyboardControl()) {
        e.preventDefault();
        openChat();
      } else if (e.key === "/" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && !Object.values(prefs.value.keys).some((codes) => codes.includes(e.code))) {
        // the key itself goes on into the box and starts a command
        openChat();
      } else if (e.key === "Escape" && !e.repeat) {
        e.preventDefault();
        setMenu(menuPanel.hidden === true);
      } else if (spectating && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        spectateStep(e.key === "ArrowRight" ? 1 : -1);
      }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.key === "Control" || e.key === "Meta" || e.key === "Alt" || e.key === "Shift") {
      return;
    }
    if (t instanceof HTMLButtonElement && chatLog.contains(t)) {
      onLogKey(e);
      return;
    }
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      sendChat();
    } else if (e.key === "Escape") {
      closeChat();
    } else {
      chatInput.focus();
    }
  }

  function onInputKey(e: KeyboardEvent): void {
    if (e.isComposing) return;
    if (commands.key(e)) {
      e.stopPropagation();
      return;
    }
    if (e.key === "Enter") sendChat();
    else if (e.key === "Escape") closeChat();
    else if (e.key === "ArrowUp") recallLine(chatInput, 1);
    else if (e.key === "ArrowDown") recallLine(chatInput, -1);
    else if (e.key === "PageUp" || e.key === "PageDown") chatLog.scrollBy(0, (e.key === "PageUp" ? -0.8 : 0.8) * chatLog.clientHeight);
    else if (e.key === "Tab" && e.shiftKey && chatButtons().length > 0) {
      holdChat();
      chatButtons().at(-1)?.focus();
    }
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  /** Apply the parts of `state` that differ from `prev` (all parts when prev is null). */
  function sync(state: AppState, prev: AppState | null): void {
    const same = <K extends keyof AppState>(k: K): boolean => prev !== null && prev[k] === state[k];
    if (!same("room")) {
      roomPlayers = new Map((state.room?.players ?? []).map((p): [number, PlayerInfo] => [p.id, p]));
      roomNames = new Map([...roomPlayers].map(([id, p]): [number, string] => [id, p.name]));
      setPlayerColors(new Map([...roomPlayers].map(([id, p]): [number, number] => [id, p.color])));
      tintNames();
    }
    if (!same("showStats")) statsEl.hidden = !state.showStats;
    if (state.showStats && (!same("showStats") || !same("stats"))) renderStats(state.stats);
    if (!same("stats")) renderLink(state.stats);
    if (!same("showScores")) scoresEl.hidden = !state.showScores;
    if (state.showScores && (!same("showScores") || !same("room"))) renderScores(state);
    if (!same("room") || !same("inMatch")) matchingEl.hidden = !aloneInQuickMatch(state);
    if (!same("chat")) renderChat(state.chat);
    if (!same("chat")) {
      const last = state.chat[state.chat.length - 1];
      if (prev !== null && last !== undefined && last !== prev.chat[prev.chat.length - 1] && last.from !== null && last.from !== state.myId) {
        ctx.sfx.chatPop();
      }
    }
    if (!same("typing") || !same("room")) renderTyping();
    if (prev !== null && !same("xp") && state.xp !== null && state.xp.quick) showXp(state.xp);
    if (!same("room") || !same("myId")) {
      endBtn.hidden = endItem.hidden = state.room?.players.find((p) => p.id === state.myId)?.host !== true;
    }
  }

  window.addEventListener("keydown", onWindowKey, true);
  chatInput.addEventListener("keydown", onInputKey);
  chatInput.addEventListener("input", onTypingInput);
  sync(ctx.store.state, null);
  const typingTimer = setInterval(renderTyping, TYPING_TICK_MS);
  // The window changes which players fit, and with the log's height which lines do.
  const refit = new ResizeObserver((entries) => {
    if (entries.some((e) => e.target === el)) fitLives();
    fitChat();
  });
  refit.observe(el);
  refit.observe(chatLog);

  return {
    el,
    update(state, prev) {
      sync(state, prev);
    },
    onFrame(scene) {
      latestScene = scene;
      board.record(scene, roomNames);
      renderObjective(scene);
      updateSpectate(scene);
      touch.setLive(scene.intro < 0 && !spectating);
      // The start countdown is announced each second ("Match starting in 3 seconds", then 2, 1) and then "Go"; its digits are also drawn on the canvas.
      const secs = Math.ceil(scene.intro / ctx.store.state.tickHz);
      if (scene.intro < 0) {
        if (countdownSecs > 0) countdownLive.textContent = "Go";
        countdownSecs = -1;
      } else if (secs > 0 && secs !== countdownSecs) {
        countdownSecs = secs;
        countdownLive.textContent = `Match starting in ${secs} ${secs === 1 ? "second" : "seconds"}`;
      }
      if (!ctx.store.state.showScores) return;
      if (performance.now() - lastScoresAt < SCORE_INTERVAL_MS) return;
      renderScores(ctx.store.state);
    },
    destroy() {
      window.removeEventListener("keydown", onWindowKey, true);
      document.removeEventListener("fullscreenchange", syncMenu);
      refit.disconnect();
      unsubPrefs();
      clearInterval(typingTimer);
      clearTimeout(xpTimer);
      clearTimeout(chatFadeTimer);
      touch.destroy();
      rotate.destroy();
      keepDraft(chatInput.value);
      chatInput.blur();
      latestScene = null;
      setPlayerColors(new Map());
      ctx.setObjectiveInTopbar(false);
      releaseTop();
      el.remove();
    },
  };
};
