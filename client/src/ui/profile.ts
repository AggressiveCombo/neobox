// Player profile: a signed-in player's public stats from GET /api/players/{name}.
// `showProfile` opens the card in a modal, where a signed-in viewer can also block
// the player; `profileSummary` is the same card as a block for other screens. Both
// load themselves and show their own loading and error states.

import "./profile.css";
import {
  ApiError,
  blockPlayer,
  errorText,
  getPlayer,
  unblockPlayer,
  type PlayerMap,
  type PlayerProfile,
  type PlayerRole,
} from "../account";
import type { AppCtx } from "../ctx";
import { xpForLevel } from "../levels";
import { reducedMotion } from "./a11y";
import { h } from "./dom";
import { icon, type IconName } from "./icons";
import { avatar, confirmDialog, loading, openModal } from "./kit";

/** How long the numbers take to count up to their values (once per card). */
const COUNT_MS = 700;

/** Open a player's profile in a modal. The card loads the profile itself. `changed` runs after a block or unblock made there. */
export function showProfile(ctx: AppCtx, name: string, changed?: () => void): void {
  const modal = openModal({ title: "Profile", body: [profileSummary(name, (p) => blockControl(ctx, p, changed))] });
  modal.dialog.classList.add("profile-dialog");
}

/** Asks before a block, which ends a friendship that unblocking does not bring back. */
export function confirmBlock(name: string): Promise<boolean> {
  return confirmDialog({
    title: `Block ${name}?`,
    message: "Their friend requests will not reach you, and they will not see when you are online. A friendship with them ends. They are not told.",
    action: "Block",
  });
}

/** The Block or Unblock button on another player's card; nothing for a guest or on one's own. */
function blockControl(ctx: AppCtx, p: PlayerProfile, changed?: () => void): HTMLElement | null {
  if (p.blocked === undefined) return null;
  let blocked = p.blocked;
  const label = h("span", null, blocked ? "Unblock" : "Block");
  const toggle = async (): Promise<void> => {
    if (!blocked && !(await confirmBlock(p.name))) return;
    try {
      await (blocked ? unblockPlayer : blockPlayer)(p.name);
    } catch (err) {
      ctx.toast(errorText(err), "error");
      return;
    }
    blocked = !blocked;
    label.textContent = blocked ? "Unblock" : "Block";
    ctx.toast(blocked ? `Blocked ${p.name}.` : `Unblocked ${p.name}.`);
    changed?.();
  };
  return h("div", null, h("button", { type: "button", onclick: () => void toggle() }, icon("ban", 18), label));
}

/** The profile card for `name`, loading itself: safe to embed in any screen. `actions` adds what the viewer can do about the player. */
export function profileSummary(name: string, actions?: (p: PlayerProfile) => HTMLElement | null): HTMLElement {
  const root = h("div", { class: "profile enter" });
  const load = (): void => {
    root.replaceChildren(loading("Loading profile…"));
    getPlayer(name).then(
      (p) => root.replaceChildren(card(p, actions?.(p) ?? null)),
      (err: unknown) => root.replaceChildren(failure(name, err, load)),
    );
  };
  load();
  return root;
}

function status(text: string, ...extra: Node[]): HTMLElement {
  return h("p", { class: "profile-status", role: "status" }, icon("triangle-alert", 18), text, ...extra);
}

/** Not found is a fact about the name; anything else is worth a retry. */
function failure(name: string, err: unknown, retry: () => void): HTMLElement {
  if (err instanceof ApiError && err.status === 404) {
    return status(`No profile for ${name}. Only signed-in players have one.`);
  }
  if (err instanceof ApiError && err.status === 429) return status(errorText(err));
  const again = h("button", { type: "button", onclick: retry }, icon("refresh-cw", 18), "Try again");
  if (!navigator.onLine) {
    // Offline there is nothing to fetch: the card loads again once the connection is back.
    window.addEventListener("online", retry, { once: true });
    return status(`${name}'s profile is unavailable offline.`, again);
  }
  return status(`Couldn't load ${name}'s profile. Check the connection, then try again.`, again);
}

function card(p: PlayerProfile, actions: HTMLElement | null): HTMLElement {
  const from = xpForLevel(p.level);
  const to = xpForLevel(p.level + 1);
  const into = Math.min(to - from, Math.max(0, p.xp - from));

  // The fill starts empty and grows once the card is on the page (the meter's own transition).
  const fill = h("span", {});
  const meter = h(
    "div",
    {
      class: "meter",
      role: "progressbar",
      "aria-label": `Experience to level ${p.level + 1}`,
      "aria-valuemin": "0",
      "aria-valuemax": String(to - from),
      "aria-valuenow": String(into),
    },
    fill,
  );
  requestAnimationFrame(() => requestAnimationFrame(() => (fill.style.width = `${(100 * into) / (to - from)}%`)));

  const s = p.stats;

  return h(
    "div",
    { class: "profile enter" },
    h(
      "div",
      { class: "profile-main" },
      h(
        "div",
        { class: "profile-head" },
        avatar(p.name, p.color),
        h(
          "div",
          { class: "profile-id" },
          h("div", { class: "profile-name-row" }, h("p", { class: "profile-name" }, p.name), p.role ? roleBadge(p.role) : null),
          h("div", { class: "profile-level" }, h("span", {}, `Level ${p.level}`), h("span", { class: "num" }, `${p.xp.toLocaleString()} xp`)),
          meter,
          h("p", { class: "profile-xp" }, `${(to - p.xp).toLocaleString()} xp to level ${p.level + 1}`),
        ),
      ),
      h(
        "div",
        { class: "profile-stats" },
        stat("gamepad-2", "Games", s.games),
        stat("trophy", "Wins", s.wins),
        stat("flag", "Rounds won", s.rounds_won),
        stat("swords", "Kills", s.kills),
        stat("skull", "Deaths", s.deaths),
        stat("clock", "Time played", s.play_seconds, playTime),
      ),
      h(
        "ul",
        { class: "profile-facts" },
        h("li", {}, icon("calendar", 16), `Joined ${joinedDate(p.joined)}`),
        h("li", {}, icon("map", 16), plural(p.published, "map published", "maps published")),
        h("li", {}, icon("timer", 16), plural(p.records, "fastest time", "fastest times")),
        h("li", {}, icon("users", 16), plural(p.friends, "friend", "friends")),
      ),
      actions,
    ),
    mapsSection(p),
  );
}

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

/** Pick dark or light ink for a custom role fill using WCAG relative luminance. */
export function roleInk(hex: string): "#0a0a0a" | "#ffffff" {
  const n = Number.parseInt(hex.slice(1), 16);
  const lin = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * lin((n >> 16) & 0xff) + 0.7152 * lin((n >> 8) & 0xff) + 0.0722 * lin(n & 0xff);
  return lum > 0.36 ? "#0a0a0a" : "#ffffff";
}

function roleBadge(role: PlayerRole): HTMLElement {
  const el = h("span", { class: "profile-role", title: `Role: ${role.label}` }, role.label);
  if (role.color && HEX_COLOR_RE.test(role.color)) {
    el.style.setProperty("--role-bg", role.color);
    el.style.setProperty("--role-ink", roleInk(role.color));
  }
  return el;
}

function mapsSection(p: PlayerProfile): HTMLElement {
  const body = p.maps.length === 0 ? h("p", { class: "muted small" }, "No listed maps yet.") : h("ul", {}, p.maps.map(mapRow));
  return h("section", { class: "profile-maps" }, h("h3", {}, "Top maps"), body);
}

function mapRow(m: PlayerMap): HTMLElement {
  return h(
    "li",
    {},
    h("span", { class: "profile-map-name", title: m.name }, m.name),
    h(
      "span",
      { class: "profile-map-figs" },
      h("span", {}, h("span", { class: "num" }, m.plays.toLocaleString()), " plays"),
      h("span", {}, h("span", { class: "num" }, m.score.toLocaleString()), " score"),
    ),
  );
}

/** One figure with its icon and label; the number counts up once. */
function stat(glyph: IconName, label: string, value: number, format: (n: number) => string = (n) => n.toLocaleString()): HTMLElement {
  const num = h("span", { class: "num" });
  countUp(num, value, format);
  return h(
    "div",
    { class: "profile-stat" },
    h("span", { class: "profile-stat-icon" }, icon(glyph, 22)),
    num,
    h("span", { class: "profile-stat-label" }, label),
  );
}

function countUp(el: HTMLElement, to: number, format: (n: number) => string): void {
  if (reducedMotion() || to === 0) {
    el.textContent = format(to);
    return;
  }
  el.textContent = format(0);
  const start = performance.now();
  const frame = (now: number): void => {
    const t = Math.min(1, (now - start) / COUNT_MS);
    el.textContent = format(Math.round(to * (1 - (1 - t) ** 3)));
    if (t < 1) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

/** Seconds as hours and minutes: "45m", "3h 12m". */
function playTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** A join date, written out in the viewer's locale. */
export function joinedDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
}
