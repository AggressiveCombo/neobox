// Room lobby: header, players and teams, map, mode, match settings, chat, and the dock with Start.
// Room-derived sections rebuild only when the inputs they read change, so settings
// inputs and draft text survive unrelated room updates.

import { h, labelSwap, setHidden, setText, showLabel } from "../dom";
import { afterPress } from "../press";
import type { AppCtx, ScreenFactory } from "../../ctx";
import { PLAYER_REPORT_REASONS, sendReport, type BuiltinMap } from "../../api";
import type { AppState, ChatLine } from "../../state";
import {
  GAME_MODES,
  MAX_CHAT_LEN,
  TEAM_BLUE,
  TEAM_FFA,
  TEAM_RED,
  TEAM_SPECTATOR,
  isTeamMode,
  roomMode,
} from "../../protocol";
import type { PlayerInfo, RoomState } from "../../protocol";
import { SETTINGS, formatValue, normalizeInput, readOnlyKeys, readOnlyLabel } from "../../settings";
import { PALETTES, cssHex } from "../../render/geometry";
import { chatDraft, keepDraft, recallLine, sendLine } from "../chat";
import type { SettingDef } from "../../settings";
import { drawMapPreview } from "../../render/preview";
import { commandList } from "../commands";
import { openLibraryPicker } from "../library-picker";
import type { LibraryTab } from "../map-list";
import { avatar, field, menuKeys, openModal, seg, tabKeys, uid, type SegOption } from "../kit";
import {
  acceptFriend,
  blockPlayer,
  errorText,
  listFriends,
  removeFriend,
  requestFriend,
  unblockPlayer,
  type Friend,
  type FriendState,
} from "../../account";
import { filterProfanity } from "../../profanity";
import { prefs } from "../../prefs";
import { openColorPicker } from "../color-picker";
import { icon, type IconName } from "../icons";
import { openJukebox } from "../jukebox";
import { openRoomForm } from "../room-form";
import { confirmBlock, showProfile } from "../profile";

interface TeamAction {
  label: string;
  /** As the host's action on another player. */
  move: string;
  team: number;
}

const TEAM_ACTIONS_TEAMS: readonly TeamAction[] = [
  { label: "Red", move: "Move to Red", team: TEAM_RED },
  { label: "Blue", move: "Move to Blue", team: TEAM_BLUE },
  { label: "Spectate", move: "Move to spectators", team: TEAM_SPECTATOR },
];

const TEAM_ACTIONS_FFA: readonly TeamAction[] = [
  { label: "Join", move: "Move into the game", team: TEAM_FFA },
  { label: "Spectate", move: "Move to spectators", team: TEAM_SPECTATOR },
];

/** A player's typing signal shows in the roster for this long after the last one. */
const TYPING_SHOW_MS = 3000;
/** Our own typing signals are sent at most this often. */
const TYPING_SEND_MS = 1000;
/** How often the roster checks whether a typing signal has expired. */
const TYPING_TICK_MS = 500;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function modeName(mode: number | null): string {
  return GAME_MODES.find((m) => m.id === mode)?.name ?? "mode";
}

/** The icon of each game mode, shown on its mode button. */
const MODE_ICONS: Record<number, IconName> = {
  0: "swords",
  1: "heart",
  2: "flag",
  3: "flag-triangle-right",
  4: "users",
  5: "shield",
  6: "infinity",
};

/** One line on what each game mode means, shown in the mode picker. */
const MODE_BLURBS: Record<number, string> = {
  0: "Ranked by kills.",
  1: "Each player has lives; the last one left wins.",
  2: "Play rounds; the most round wins takes the match.",
  3: "Red and Blue play rounds; the team with more round wins takes the match.",
  4: "Red and Blue score kills endlessly, or deliver objectives to win on objective maps.",
  5: "Red and Blue share lives; the last team with lives left wins.",
  6: "Score kills in an endless match.",
};

/** What the score to win counts in each mode; endless has none. */
const LIMIT_NAMES: Record<number, string> = {
  0: "Kills to win",
  1: "Lives each",
  2: "Rounds to win",
  3: "Rounds to win",
  4: "Objectives to win",
  5: "Team lives",
};

/** Column a player is listed under: team modes use red/blue/spectators, others players/spectators. */
function columnOf(p: PlayerInfo, teams: boolean): number {
  if (p.team === TEAM_SPECTATOR) return TEAM_SPECTATOR;
  if (!teams) return TEAM_FFA;
  return p.team === TEAM_RED || p.team === TEAM_BLUE ? p.team : TEAM_SPECTATOR;
}

function show(v: unknown): string {
  return v === undefined ? "" : formatValue(v);
}

/** A setting that is only read: switches in words. */
const onOff = (v: unknown): string => (typeof v === "boolean" ? (v ? "On" : "Off") : show(v));

function fact(label: string, value: string): HTMLElement {
  return h("div", { class: "room-fact" }, h("dt", null, label), h("dd", null, value));
}

/** How long ago a unix-seconds time was, in the largest whole unit ("3 days ago"). */
function ageText(unixSeconds: number): string {
  const s = Math.max(0, Date.now() / 1000 - unixSeconds);
  for (const [size, unit] of [
    [86_400, "day"],
    [3600, "hour"],
    [60, "minute"],
  ] as const) {
    if (s >= size) {
      const n = Math.floor(s / size);
      return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
    }
  }
  return "just now";
}

/** What the host can do with a suggestion in the chat log. */
interface HostActions {
  play(video: string): void;
  useMap(map: NonNullable<ChatLine["map"]>): void;
}

function chatLine(line: ChatLine, myId: number | null, text: string, host: HostActions | null): HTMLElement {
  const display = text === " " ? "\u00A0" : text;
  if (line.from === null) return h("div", { class: "room-chat-line room-chat-system" }, display);
  const mine = line.from === myId ? "room-chat-line is-me" : "room-chat-line";
  const { suggest, map } = line;
  return h(
    "div",
    { class: mine },
    h("span", { class: "room-chat-name" }, line.name),
    map ? (map.offer === null ? ` suggests ${map.title} by ${map.author}` : ` suggests their map ${map.title}`) : `: ${display}`,
    suggest
      ? h(
          "div",
          { class: "room-chat-suggest" },
          h("span", null, `suggests ${suggest.title}`),
          host ? h("button", { type: "button", class: "room-btn quiet", onclick: () => host.play(suggest.video) }, icon("play", 16), "Play on jukebox") : null,
        )
      : null,
    map && host
      ? h("div", { class: "room-chat-suggest" }, h("button", { type: "button", class: "room-btn quiet", onclick: () => host.useMap(map) }, icon("map", 16), "Use map"))
      : null,
  );
}

/** Ping quality tier for the roster bars: under 80 ms good, under 160 fair, otherwise poor. */
function pingTier(ms: number): string {
  if (ms < 0) return "is-none";
  if (ms < 80) return "is-good";
  return ms < 160 ? "is-fair" : "is-poor";
}

/**
 * Rebuilds `slot` only when `key` differs from the previous call. A rebuild keeps the scroll position of the
 * slot's scrolling ancestors, and returns focus to the rebuilt control with the same `data-focus-key`.
 */
function keyed(slot: HTMLElement, build: () => Node[]): (key: string) => void {
  let last: string | null = null;
  return (key) => {
    if (key === last) return;
    last = key;
    // The first fill has no scroll position or focus to keep, and reading them would lay the lobby out once per slot.
    if (slot.firstChild === null) {
      slot.append(...build());
      return;
    }
    const active = document.activeElement;
    const focusKey = active instanceof HTMLElement && slot.contains(active) ? (active.dataset.focusKey ?? null) : null;
    const scrolled: [HTMLElement, number][] = [];
    for (let el = slot.parentElement; el !== null; el = el.parentElement) {
      if (el.scrollTop > 0) scrolled.push([el, el.scrollTop]);
    }
    slot.replaceChildren(...build());
    for (const [el, top] of scrolled) el.scrollTop = top;
    if (focusKey !== null) {
      for (const el of slot.querySelectorAll<HTMLElement>("[data-focus-key]")) {
        if (el.dataset.focusKey === focusKey) {
          el.focus({ preventScroll: true });
          break;
        }
      }
    }
  };
}

/** Compress a replay JSON document with gzip (the .nbreplay file format). */
async function gzipText(text: string): Promise<Blob> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).blob();
}

/** Link to a room for sharing: the server serves `/CODE` as an invite. */
function inviteUrl(code: string): string {
  return `${location.origin}/${code}`;
}

export const roomScreen: ScreenFactory = (ctx: AppCtx) => {
  let st: AppState = ctx.store.state;
  let alive = true;
  let builtins: BuiltinMap[] | null = null;
  let mapsError: string | null = null;
  let lastMapName: string | null = null;
  let drawnCode: string | null = null;
  /** The map name whose code was last asked of the server for the preview. */
  let previewAsked: string | null = null;
  let closeLibrary: (() => void) | null = null;
  let closePicker: (() => void) | null = null;
  let closeMapPicker: (() => void) | null = null;
  let closeModePicker: (() => void) | null = null;
  let closeRoomForm: (() => void) | null = null;
  /** Friend relations with the signed-in viewer, by lowercase name; the roster shows them. */
  let relations = new Map<string, FriendState>();
  let relationsSeq = 0;
  /** The roster player whose action menu is open, if any. */
  let menuFor: number | null = null;

  let lastTypingSent = Number.NEGATIVE_INFINITY;
  /** What the chat log was last built from; it is rebuilt only when one of these changes. */
  let shownChat: { list: readonly ChatLine[]; count: number; last: ChatLine | null; myId: number | null; host: boolean; filter: boolean } | null = null;

  const isHost = (): boolean =>
    st.room !== null && st.room.quick === null && st.room.players.some((p) => p.id === st.myId && p.host);

  // Actions. Host-only messages are guarded here as well as disabled in the DOM.
  const leave = (): void => ctx.send({ t: "leave_room" });
  const kick = (player: number, ban: boolean): void => {
    if (isHost()) ctx.send({ t: "kick", player, ban });
  };
  const giveHost = (player: number): void => {
    if (isHost()) ctx.send({ t: "give_host", player });
  };
  const mute = (player: number, muted: boolean): void => {
    if (isHost()) ctx.send({ t: "mute", player, muted });
  };
  const moveTo = (player: number, team: number): void => {
    if (isHost()) ctx.send({ t: "move_player", player, team });
  };
  const setLock = (locked: boolean): void => {
    if (isHost()) ctx.send({ t: "set_lock", locked });
  };
  const endMatch = (): void => {
    if (isHost()) ctx.send({ t: "end_match" });
  };
  const unban = (name: string): void => {
    if (isHost()) ctx.send({ t: "unban", name });
  };
  const start = (): void => {
    if (isHost()) ctx.send({ t: "start" });
  };
  const abortStart = (): void => {
    if (isHost()) ctx.send({ t: "abort_start" });
  };
  const setMode = (mode: number): void => {
    if (isHost()) ctx.send({ t: "set_mode", mode });
  };
  const resetSettings = (): void => {
    if (isHost()) ctx.send({ t: "reset_settings" });
  };
  /** Sends the value and returns it as sent: an input shows what the server will store. */
  const setSetting = (def: SettingDef, raw: string): string => {
    const value = normalizeInput(def.kind, raw);
    if (isHost()) ctx.send({ t: "set_setting", key: def.label, value });
    return value;
  };
  const hostActions: HostActions = {
    play: (video) => {
      if (isHost()) ctx.send({ t: "jukebox", action: "play", video });
    },
    useMap: ({ id, offer }) => {
      if (!isHost()) return;
      if (id !== null) ctx.send({ t: "set_library_map", id });
      else if (offer !== null) ctx.send({ t: "use_offer", offer });
    },
  };

  const toastError = (err: unknown): void => ctx.toast(errorMessage(err), "error");

  /** Loads the viewer's friend relations for the roster, or takes them from the answer to a change; the latest request wins. */
  function loadFriends(ask: () => Promise<Friend[]> = listFriends): Promise<void> {
    const seq = ++relationsSeq;
    if (st.account === null) {
      relations = new Map();
      refreshPlayers();
      return Promise.resolve();
    }
    return ask().then(
      (list) => {
        if (!alive || seq !== relationsSeq) return;
        relations = new Map<string, FriendState>(list.map((f): [string, FriendState] => [f.name.toLowerCase(), f.state]));
        refreshPlayers();
      },
      (err: unknown) => {
        if (alive && seq === relationsSeq) toastError(err);
      },
    );
  }

  /** Runs a friend action from the roster, toasts its result and shows the relations it answers with. */
  function friendAction(run: () => Promise<Friend[]>, done: string): void {
    void run().then(
      (list) => {
        ctx.toast(done);
        void loadFriends(() => Promise.resolve(list));
      },
      (err: unknown) => {
        toastError(err);
        void loadFriends();
      },
    );
  }

  /** Friend mark on a roster row: a pending request to the viewer, a friend, or a player they blocked. */
  function friendChip(name: string): HTMLElement | null {
    const rel = relations.get(name.toLowerCase());
    if (rel === "incoming") {
      return h("span", { class: "room-friend-request" }, "wants to be friends");
    }
    return rel === "friend" || rel === "blocked" ? h("span", null, rel) : null;
  }

  /** Friend actions for a roster row's menu, shaped by the relation with the viewer, then Block or Unblock. */
  function friendMenuItems(name: string): HTMLElement[] {
    const rel = relations.get(name.toLowerCase());
    if (rel === "blocked") {
      return [menuItem("Unblock", () => friendAction(() => unblockPlayer(name), `Unblocked ${name}.`), { icon: "ban" })];
    }
    const block = async (): Promise<void> => {
      if (await confirmBlock(name)) friendAction(() => blockPlayer(name), `Blocked ${name}.`);
    };
    return [...relationItems(name, rel), menuItem("Block", () => void block(), { icon: "ban" })];
  }

  function relationItems(name: string, rel: Exclude<FriendState, "blocked"> | undefined): HTMLElement[] {
    if (rel === undefined) {
      return [menuItem("Add friend", () => friendAction(() => requestFriend(name), `Friend request sent to ${name}.`), { icon: "user-plus" })];
    }
    if (rel === "incoming") {
      return [
        menuItem("Accept", () => friendAction(() => acceptFriend(name), `You and ${name} are now friends.`), { icon: "user-check" }),
        menuItem("Decline", () => friendAction(() => removeFriend(name), `Declined ${name}'s request.`), { icon: "user-x" }),
      ];
    }
    if (rel === "friend") {
      return [menuItem("Remove friend", () => friendAction(() => removeFriend(name), `Removed ${name} from friends.`), { icon: "user-x" })];
    }
    return [menuItem("Request sent", null)];
  }

  /** Report a roster player: a reason and optional details, filed with this room's code. */
  function openPlayerReport(p: PlayerInfo): void {
    const room = st.room;
    if (room === null) return;
    const reasons: SegOption<string>[] = PLAYER_REPORT_REASONS.map((r) => ({ value: r.label, label: r.label }));
    let reason = "Harassment or hate";
    let modal: { close(): void } | undefined;
    let sending = false;
    const formId = uid("report");
    const details = h("textarea", { rows: 3, maxlength: 300, autocomplete: "off", spellcheck: "false" });
    const formError = h("p", { class: "field-error", role: "alert" });
    const send = h("button", { type: "submit", class: "primary", form: formId }, icon("send", 18), "Send report");
    const cancel = h("button", { type: "button", onclick: () => modal?.close() }, icon("x", 18), "Cancel");
    const form = h(
      "form",
      {
        id: formId,
        class: "modal-form report-form",
        onsubmit: async (e: Event) => {
          e.preventDefault();
          if (sending) return;
          sending = true;
          send.disabled = true;
          formError.textContent = "";
          const extra = details.value.trim();
          try {
            const category = PLAYER_REPORT_REASONS.find((r) => r.label === reason)?.category ?? "other";
            const text = extra === "" ? reason : `${reason}: ${extra}`;
            await sendReport({ kind: "player", room: room.code, player: p.id, category, reason: text });
            modal?.close();
            ctx.toast(`Thanks. An admin will look at ${p.name}.`);
          } catch (err: unknown) {
            formError.textContent = errorText(err);
          } finally {
            sending = false;
            send.disabled = false;
          }
        },
      },
      h("p", { class: "field-hint" }, `Tell an admin what ${p.name} did.`),
      seg("Reason", reasons, reason, (v) => {
        reason = v;
      }).el,
      field("Details (optional)", details),
      formError,
    );
    // the roster may have been rebuilt under the dialog: focus then goes to the row's new button
    const refocus = (): void => queueMicrotask(() => document.activeElement === document.body && triggerOf(p.id)?.focus());
    modal = openModal({ title: `Report ${p.name}`, body: [form], actions: [cancel, send], onclose: refocus, outlivesScreen: true });
  }

  /** Opens the roster action menu for a player (null closes it); `focusFirst` moves focus into it. */
  function setMenu(id: number | null, focusFirst = false): void {
    menuFor = id;
    refreshPlayers();
    if (focusFirst) playersBody.querySelector<HTMLElement>(".room-menu-item:not(:disabled)")?.focus();
  }

  /** The open row menu floats over the columns, which would cut it off: under its button, or over it where there is more room. */
  function placeMenu(): void {
    const menu = playersBody.querySelector<HTMLElement>(".room-menu");
    if (menu === null) return;
    menu.style.top = menu.style.left = "0";
    const origin = menu.getBoundingClientRect();
    const by = menu.parentElement!.getBoundingClientRect();
    const below = window.innerHeight - by.bottom;
    const top = below >= origin.height + 12 || below >= by.top ? by.bottom + 4 : by.top - origin.height - 4;
    menu.style.top = `${Math.max(8, Math.min(top, window.innerHeight - origin.height - 8)) - origin.top}px`;
    menu.style.left = `${Math.max(8, by.right - origin.width) - origin.left}px`;
  }

  const triggerOf = (id: number): HTMLElement | null =>
    playersBody.querySelector<HTMLElement>(`.room-player-tools[data-player="${id}"] .room-more`);

  /** Outside presses close the roster menu; presses on its own trigger or menu do not. */
  function onMenuOutside(e: Event): void {
    const target = e.target;
    if (menuFor === null || !(target instanceof Element)) return;
    if (target.closest(`.room-player-tools[data-player="${menuFor}"]`) !== null) return;
    setMenu(null);
  }

  /** Escape closes the roster menu and returns focus to its trigger; arrows, Home and End move between its items. */
  function onMenuKey(e: KeyboardEvent): void {
    if (menuFor === null) return;
    if (e.key === "Escape") {
      const id = menuFor;
      setMenu(null);
      triggerOf(id)?.focus();
    } else menuKeys(e, Array.from(playersBody.querySelectorAll<HTMLElement>(".room-menu-item:not(:disabled)")));
  }

  /** One roster action-menu item. Choosing it closes the menu, then runs `run`; a null `run` leaves it disabled. */
  function menuItem(label: string, run: (() => void) | null, opts: { danger?: boolean; icon?: IconName } = {}): HTMLElement {
    return h(
      "button",
      {
        type: "button",
        class: opts.danger ? "quiet room-menu-item list-row is-danger" : "quiet room-menu-item list-row",
        role: "menuitem",
        disabled: run === null,
        onclick: () => {
          const id = menuFor;
          setMenu(null);
          // Back on the row's button first, so a dialog this opens has somewhere to return focus to.
          if (id !== null) triggerOf(id)?.focus();
          run?.();
        },
      },
      opts.icon ? icon(opts.icon, 16) : null,
      label,
    );
  }

  /** Actions for one roster row: host controls (make host, team moves, mute, kick, ban), friend actions, then Report. */
  function rowMenuItems(p: PlayerInfo, host: boolean, teams: boolean): HTMLElement[] {
    const items: HTMLElement[] = [];
    if (host) {
      items.push(menuItem("Make host", () => giveHost(p.id), { icon: "crown" }));
      for (const a of teams ? TEAM_ACTIONS_TEAMS : TEAM_ACTIONS_FFA) {
        if (p.team !== a.team) items.push(menuItem(a.move, () => moveTo(p.id, a.team), { icon: "arrow-right" }));
      }
    }
    if (p.account) items.push(menuItem("View profile", () => showProfile(ctx, p.name, () => void loadFriends()), { icon: "user" }));
    if (st.account !== null && p.account) items.push(...friendMenuItems(p.name));
    if (host) {
      items.push(menuItem(p.muted ? "Unmute" : "Mute", () => mute(p.id, !p.muted), { icon: p.muted ? "volume-2" : "volume-x" }));
      items.push(menuItem("Kick", () => kick(p.id, false), { icon: "user-x" }));
      items.push(menuItem("Ban", () => kick(p.id, true), { danger: true, icon: "ban" }));
    }
    items.push(menuItem("Report", () => openPlayerReport(p), { icon: "octagon-alert" }));
    return items;
  }

  /**
   * One roster row: avatar, the name over what there is to know about the player, ping, and the row's button: the action
   * menu, or the colour picker on your own row.
   */
  function playerRow(p: PlayerInfo, host: boolean, teams: boolean, typing: boolean): HTMLElement {
    const isMe = p.id === st.myId;
    const open = menuFor === p.id;
    return h(
      "li",
      { class: isMe ? "room-player is-me" : "room-player" },
      avatar(p.name, p.color),
      h(
        "div",
        { class: "room-player-id" },
        h(
          "div",
          { class: "room-player-line" },
          p.account
            ? h("button", { type: "button", class: "quiet room-player-name room-profile-link", title: "View profile", onclick: () => showProfile(ctx, p.name, () => void loadFriends()) }, p.name)
            : h("span", { class: "room-player-name" }, p.name),
          p.host ? h("span", { class: "room-host-mark", role: "img", title: "Room host", "aria-label": "Room host" }, icon("crown", 16)) : null,
        ),
        h(
          "div",
          { class: "room-player-facts" },
          p.account ? h("span", { class: "room-level", title: "Account level" }, `Lv ${p.level}`) : h("span", null, "Guest"),
          isMe ? h("span", { class: "room-you" }, "you") : null,
          st.account !== null && p.account && !isMe ? friendChip(p.name) : null,
          p.muted ? h("span", null, "muted") : null,
          !p.connected
            ? h("span", { class: "room-offline" }, "reconnecting")
            : typing
              ? h("span", { class: "room-typing" }, h("span", { class: "room-sr" }, `${p.name} is `), "typing…")
              : p.editing
                ? h("span", { class: "room-editing" }, "drawing a map")
                : null,
        ),
      ),
      h("span", { class: "room-ping", "data-ping": String(p.id) }, icon("signal", 14), h("span", { class: "room-ping-text" })),
      isMe
        ? h("button", { type: "button", class: "quiet icon room-appearance", "data-focus-key": "colour", "aria-label": "Your colour", title: "Your colour", onclick: openAppearance }, icon("palette", 18))
        : h(
            "div",
            { class: "room-player-tools", "data-player": String(p.id) },
            h(
              "button",
              {
                type: "button",
                class: "quiet room-more",
                "data-focus-key": `more:${p.id}`,
                "aria-label": `Actions for ${p.name}`,
                "aria-haspopup": "menu",
                "aria-expanded": open ? "true" : "false",
                onclick: () => (open ? setMenu(null) : setMenu(p.id, true)),
              },
              icon("ellipsis", 18),
            ),
            open ? h("div", { class: "room-menu", role: "menu", "aria-label": `Actions for ${p.name}` }, rowMenuItems(p, host, teams)) : null,
          ),
    );
  }

  function refreshPlayers(): void {
    afterPress(paintPlayers);
  }

  /** Rebuilds the roster when anything it shows has changed. */
  function paintPlayers(): void {
    const room = st.room;
    if (room === null) return;
    if (menuFor !== null && !room.players.some((p) => p.id === menuFor)) menuFor = null;
    const mode = roomMode(room);
    renderPlayers(
      JSON.stringify([
        // ping changes every broadcast: it repaints in place (paintPings) instead of rebuilding the roster
        room.players.map(({ ping_ms: _ping, ...p }) => p),
        room.max_players,
        st.myId,
        mode,
        isHost(),
        room.locked,
        prefs.value.palette,
        st.account !== null,
        st.reconnecting,
        activeTypers(),
        Array.from(relations),
        menuFor,
      ]),
    );
    placeMenu();
    paintPings(room);
  }

  /** Sets each roster ping to the room's latest figure. */
  function paintPings(room: RoomState): void {
    for (const p of room.players) {
      const el = playersBody.querySelector<HTMLElement>(`[data-ping="${p.id}"]`);
      if (el === null) continue;
      const text = el.querySelector(".room-ping-text");
      const label = p.ping_ms >= 0 ? `${p.ping_ms} ms` : "-";
      if (text === null || text.textContent === label) continue;
      setText(text, label);
      el.className = `room-ping ${pingTier(p.ping_ms)}`;
      el.title = p.ping_ms >= 0 ? "ping" : "no ping";
    }
  }

  function buildPlayers(): Node[] {
    const room = st.room;
    if (room === null) return [];
    const mode = roomMode(room);
    const teams = mode !== null && isTeamMode(mode);
    const host = isHost();
    const typers = new Set(activeTypers());
    const me = room.players.find((p) => p.id === st.myId);
    const teamActions = teams ? TEAM_ACTIONS_TEAMS : TEAM_ACTIONS_FFA;
    const members = (bucket: number): PlayerInfo[] => room.players.filter((p) => columnOf(p, teams) === bucket);
    const group = (title: string, ps: PlayerInfo[], colour: number | null = null): HTMLElement => {
      const head = h("h3", { class: "panel-sub" }, `${title} (${ps.length})`);
      if (colour !== null) {
        head.prepend(h("span", { class: "room-team-mark", "aria-hidden": "true" }));
        head.style.setProperty("--team", cssHex(colour));
      }
      return h(
        "section",
        { class: "room-roster-group" },
        head,
        ps.length === 0
          ? h("p", { class: "room-muted room-roster-empty" }, "No one yet")
          : h("ul", { class: "room-roster-list" }, ps.map((p) => playerRow(p, host, teams, typers.has(p.id)))),
      );
    };
    const nodes: Node[] = [
      h(
        "div",
        { class: "room-panel-head room-players-head" },
        h("h2", { class: "panel-title" }, "Players", h("span", { class: "room-count" }, `${room.players.length}/${room.max_players}`)),
        h(
          "div",
          { class: "room-team-pick" },
          seg(
            teams ? "Your team" : "Join or spectate",
            teamActions.map((a) => ({ value: String(a.team), label: a.label, disabled: st.reconnecting || (room.locked && !host) })),
            String(me?.team ?? ""),
            (v) => ctx.send({ t: "set_team", team: Number(v) }),
          ).el,
        ),
      ),
    ];
    const colours = PALETTES[prefs.value.palette];
    const spectators = members(TEAM_SPECTATOR);
    nodes.push(
      teams
        ? h("div", { class: "room-teams" }, group("Red", members(TEAM_RED), colours.red), group("Blue", members(TEAM_BLUE), colours.blue))
        : group("Playing", members(TEAM_FFA)),
    );
    if (spectators.length > 0) nodes.push(group("Spectating", spectators));
    if (host) {
      nodes.push(
        h(
          "div",
          { class: "room-team-lock" },
          h("p", { class: "room-muted" }, room.locked ? "Only you can move players between teams." : "Players can change team."),
          h("button", { type: "button", class: "room-btn", "data-focus-key": "lock", disabled: st.reconnecting, onclick: () => setLock(!room.locked) }, icon(room.locked ? "lock-open" : "lock", 16), room.locked ? "Unlock teams" : "Lock teams"),
        ),
      );
    } else if (room.locked) {
      nodes.push(h("p", { class: "room-team-lock room-muted" }, icon("lock", 16), "The host has locked the teams."));
    }
    return nodes;
  }

  function buildMode(): Node[] {
    const room = st.room;
    if (room === null) return [];
    const mode = roomMode(room);
    const host = isHost();
    const nodes: Node[] = [
      h(
        "div",
        { class: "room-panel-head" },
        h("h2", { class: "panel-title" }, "Mode"),
        host
          ? h(
              "button",
              { type: "button", class: "room-btn", "data-focus-key": "mode", disabled: room.in_match, title: room.in_match ? "Wait for the match to end" : null, onclick: openModePicker },
              "Change mode",
            )
          : null,
      ),
      h("p", { class: "room-mode-name" }, icon(MODE_ICONS[mode ?? -1] ?? "swords", 18), modeName(mode)),
      h("p", { class: "room-muted" }, MODE_BLURBS[mode ?? -1] ?? ""),
    ];
    const limit = LIMIT_NAMES[mode ?? -1];
    if (limit !== undefined) {
      const value = room.settings["objective_limit"];
      nodes.push(
        host
          ? settingRow({ label: "objectiveLimit", name: limit, field: "objective_limit", kind: "i", group: "Mode" }, value, true)
          : h("dl", { class: "room-facts room-limits" }, fact(limit, show(value))),
      );
    }
    return nodes;
  }

  /** Host-only ban list; each banned player can be unbanned. */
  function buildBans(): Node[] {
    const room = st.room;
    if (room === null) return [];
    return [
      h(
        "ul",
        { class: "room-bans" },
        room.bans.map((name) =>
          h(
            "li",
            { class: "room-ban" },
            h("span", { class: "room-player-name" }, name),
            h("button", { type: "button", class: "room-btn", onclick: () => unban(name) }, "Unban"),
          ),
        ),
      ),
    ];
  }

  /** Opens the appearance colour picker; the saved colour is kept locally and sent to the room. */
  function openAppearance(): void {
    closePicker?.();
    const me = st.room?.players.find((p) => p.id === st.myId);
    closePicker = openColorPicker(me?.color ?? prefs.value.color ?? 0x888888, (color) => {
      closePicker = null;
      prefs.set({ color });
      ctx.send({ t: "set_color", color });
    });
  }

  /** Sends a typing signal, at most once per TYPING_SEND_MS. */
  function typingSignal(): void {
    const now = performance.now();
    if (now - lastTypingSent < TYPING_SEND_MS) return;
    lastTypingSent = now;
    ctx.send({ t: "typing" });
  }

  /** Opens the map editor, which can send its map back to this room: the host's becomes the room's, anyone else's is suggested. */
  function openEditor(): void {
    ctx.store.set({ editorForRoom: true, screen: "editor" });
    ctx.send({ t: "editing", open: true });
  }

  /** Copy the invite link (no system share sheet: one press, the link is on the clipboard), else show it to copy by hand. */
  async function shareInvite(): Promise<void> {
    const room = st.room;
    if (room === null) return;
    const url = inviteUrl(room.code);
    if (await copyText(url)) {
      flashInviteCopied();
      ctx.toast("Invite link copied.");
      return;
    }
    showInviteLink(url);
  }

  /**
   * Copies text. Without a secure context there is no async clipboard, so a hidden textarea is selected and copied
   * with execCommand, which still works on plain http.
   */
  async function copyText(text: string): Promise<boolean> {
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // fall through to the textarea copy
    }
    return copyWithTextarea(text);
  }

  function copyWithTextarea(text: string): boolean {
    const box = document.createElement("textarea");
    box.value = text;
    box.setAttribute("readonly", "");
    box.style.position = "fixed";
    box.style.opacity = "0";
    document.body.append(box);
    box.select();
    box.setSelectionRange(0, text.length);
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    box.remove();
    return ok;
  }

  /** Last resort when the browser will not copy: the link in a selectable field, with a button to try again. */
  function showInviteLink(url: string): void {
    const box = h("input", { type: "text", readonly: true, "aria-label": "Invite link", class: "invite-link-box" });
    box.value = url;
    const copy = h(
      "button",
      {
        type: "button",
        class: "primary",
        onclick: async () => {
          box.select();
          if (await copyText(url)) {
            ctx.toast("Invite link copied.");
            close();
          } else {
            ctx.toast("Copy did not work: select the link and copy it with Ctrl+C.", "error");
          }
        },
      },
      icon("link", 16),
      "Copy this link",
    );
    const done = h("button", { type: "button", class: "quiet", onclick: () => close() }, icon("x", 18), "Close");
    const { close } = openModal({
      title: "Copy the invite link",
      body: [h("p", null, "This connection is not secure, so the browser cannot copy for you. Select the link and copy it."), box],
      actions: [copy, done],
    });
    box.select();
  }

  /** Shows a check and "Link copied" on the invite button for a moment, so the copy reads as done. */
  function flashInviteCopied(): void {
    const swap = header.querySelector<HTMLElement>(".room-invite .label-swap");
    if (swap === null) return;
    showLabel(swap, 1);
    setTimeout(() => showLabel(swap, 0), 1600);
  }

  /** Save the last finished match as a .nbreplay download. */
  async function saveReplay(): Promise<void> {
    const room = st.room;
    if (room === null) return;
    const eng = await ctx.engine();
    const json = eng.replayExport(ctx.matchNames());
    if (json === null) {
      ctx.toast("Nothing has been recorded to save", "error");
      return;
    }
    const blob = await gzipText(json);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const url = URL.createObjectURL(blob);
    const link = h("a", { href: url, download: `${room.code}-${stamp}.nbreplay` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  const sendChat = (): void => {
    const raw = chatInput.value;
    if (raw.length === 0 || st.reconnecting) return;
    const trimmed = raw.trim();
    stickChatToBottom = true;
    sendLine(ctx, trimmed === "" ? " " : trimmed);
    chatInput.value = "";
    commands.refresh();
    syncChatSend(st.reconnecting);
  };

  /** Enter sends; Up/Down recall earlier messages and return to the draft, and with none that way leave the box (page-keys.ts). */
  function chatKey(e: KeyboardEvent): void {
    if (e.isComposing) return;
    if (commands.key(e)) {
      e.stopPropagation();
    } else if (e.key === "Enter") {
      sendChat();
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      if (recallLine(chatInput, e.key === "ArrowUp" ? 1 : -1)) e.preventDefault();
    }
    syncChatSend(st.reconnecting);
  }

  // Map handling.
  /** Draws the preview of `code`; false (and a toast) when the engine rejects it. */
  function showPreview(code: string): boolean {
    if (code === drawnCode) return true;
    try {
      drawMapPreview(mapCanvas, ctx.wasm.mapPreview(code));
      drawnCode = code;
      return true;
    } catch (err: unknown) {
      ctx.toast(errorMessage(err), "error");
      return false;
    }
  }

  function chooseMap(code: string, name: string | null): boolean {
    if (isHost()) {
      if (!showPreview(code)) return false;
      ctx.send({ t: "set_map", code, name });
    } else ctx.send({ t: "suggest_code", code, name });
    return true;
  }

  /** Accepts a map code, or map JSON (starts with "{") that is compacted into a code first. */
  function submitMapText(raw: string): boolean {
    const text = raw.trim();
    if (text === "") {
      ctx.toast("Paste a map code or map JSON first", "error");
      return false;
    }
    if (!text.startsWith("{")) return chooseMap(text, null);
    let code: string;
    try {
      code = ctx.wasm.mapEncode(text);
    } catch (err: unknown) {
      ctx.toast(errorMessage(err), "error");
      return false;
    }
    return chooseMap(code, null);
  }

  async function loadMapFile(): Promise<void> {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    let text: string;
    try {
      text = await file.text();
    } catch (err: unknown) {
      ctx.toast(errorMessage(err), "error");
      return;
    }
    submitMapText(text);
  }

  /** Pick a map from the library or Hitbox.io: the server loads a library map by its id, which keeps its votes and records. */
  function openLibrary(initialTab: LibraryTab = "browse"): void {
    closeLibrary?.();
    closeLibrary = openLibraryPicker(
      ctx,
      (m) => {
        closeLibrary = null;
        // Your own save that still waits for approval goes as its code: by id the room would get the approved version. So
        // does a map the public does not see, when it is suggested: the host could not load it.
        const listed = m.map?.visibility === "public" && m.map.status === "approved";
        if (m.id === null || m.map?.update === "pending" || (!isHost() && !listed)) {
          if (chooseMap(m.code, m.name)) closeMapPicker?.();
          return;
        }
        if (!isHost()) ctx.send({ t: "suggest_map", id: m.id });
        else if (showPreview(m.code)) ctx.send({ t: "set_library_map", id: m.id });
        else return;
        closeMapPicker?.();
      },
      initialTab,
    );
  }

  /** Runs a preview draw once the engine is loaded: a room that opens before the engine is not an error to show. */
  function afterEngine(draw: () => void): void {
    ctx.engine().then(
      () => {
        if (alive) draw();
      },
      () => {},
    );
  }

  /**
   * Previews the room's current map (visible to everyone): a built-in by name, otherwise the
   * code the server holds for the room (asked once per map name).
   */
  function previewRoomMap(): void {
    const name = lastMapName;
    const map = builtins?.find((m) => m.name === name);
    if (map) {
      afterEngine(() => showPreview(map.code));
      return;
    }
    if (!name || previewAsked === name) return;
    previewAsked = name;
    ctx.roomMap().then(
      ({ code }) => {
        if (alive && code !== "" && lastMapName === name) afterEngine(() => showPreview(code));
      },
      () => {
        previewAsked = null; // the link was down: the next room state asks again
      },
    );
  }

  /** Opens the built-in maps and the other places a map comes from; picking one sets the room's map, or suggests it to the host. */
  function openMapPicker(): void {
    closeMapPicker?.();
    const modal = openModal({
      title: isHost() ? "Choose a map" : "Suggest a map",
      body: [mapList, mapControls],
      onclose: () => {
        closeMapPicker = null;
      },
    });
    closeMapPicker = () => modal.close();
    refreshMapList();
  }

  /** Opens the game modes in a dialog; picking one sets the room's mode and closes it. */
  function openModePicker(): void {
    closeModePicker?.();
    refreshModeList();
    const modal = openModal({
      title: "Game mode",
      body: [modeList],
      onclose: () => {
        closeModePicker = null;
      },
    });
    closeModePicker = () => modal.close();
  }

  /** The game modes as a list: icon, name, and one line on what the mode is. */
  function buildModeList(): Node[] {
    const current = st.room === null ? null : roomMode(st.room);
    return GAME_MODES.map((m) =>
      h(
        "button",
        {
          type: "button",
          class: "room-mode-option list-row",
          "data-focus-key": String(m.id),
          "aria-pressed": m.id === current ? "true" : "false",
          onclick: () => {
            setMode(m.id);
            closeModePicker?.();
          },
        },
        icon(MODE_ICONS[m.id] ?? "swords", 18),
        h("span", { class: "room-mode-text" }, h("span", { class: "room-mode-option-name" }, m.name), h("span", { class: "room-mode-option-desc" }, MODE_BLURBS[m.id] ?? "")),
      ),
    );
  }

  /** A map's preview thumbnail, drawn from its code once the engine is ready and the canvas has layout size. */
  function mapThumb(code: string): HTMLCanvasElement {
    const canvas = h("canvas", { class: "room-map-thumb", "aria-hidden": "true" });
    afterEngine(() => {
      const draw = (): void => {
        if (!alive) return;
        try {
          drawMapPreview(canvas, ctx.wasm.mapPreview(code));
        } catch {
          // no thumbnail: the name alone still picks the map
        }
      };
      if (canvas.clientWidth > 0) draw();
      else requestAnimationFrame(draw);
    });
    return canvas;
  }

  function buildMapList(): Node[] {
    if (mapsError !== null) return [h("p", { class: "room-status is-error" }, `Could not load the built-in maps: ${mapsError}`)];
    if (builtins === null) return [h("p", { class: "room-muted" }, "Loading maps…")];
    if (builtins.length === 0) return [h("p", { class: "room-muted" }, "No built-in maps")];
    return builtins.map((map) => {
      const current = map.name === lastMapName;
      return h(
        "button",
        {
          type: "button",
          class: current ? "room-btn is-current" : "room-btn",
          "data-focus-key": map.code,
          "aria-pressed": current ? "true" : "false",
          onclick: () => {
            if (chooseMap(map.code, map.name)) closeMapPicker?.();
          },
        },
        mapThumb(map.code),
        h("span", null, map.name),
      );
    });
  }

  /** The map panel's first row: the host changes the map, everyone else in a hosted room can suggest one. */
  function buildMapHead(room: RoomState): Node[] {
    const nodes: Node[] = [h("h2", { class: "panel-title" }, "Map")];
    if (isHost()) {
      nodes.push(
        h(
          "button",
          { type: "button", class: "room-btn", "data-focus-key": "map", disabled: room.in_match, title: room.in_match ? "Wait for the match to end" : null, onclick: openMapPicker },
          icon("map", 16),
          "Change map",
        ),
      );
    } else if (room.quick === null) {
      nodes.push(h("button", { type: "button", class: "room-btn", "data-focus-key": "suggest", onclick: openMapPicker }, icon("lightbulb", 16), "Suggest a map"));
    }
    return nodes;
  }

  /** Under the map's name, for a library map: its author, age, votes and description. */
  function buildMapInfo(room: RoomState): Node[] {
    const m = room.map;
    if (m === null) return [];
    const canVote = st.account !== null && m.id > 0;
    // The original's Vote Up and Vote Down: the room's /upvote and /downvote commands.
    const vote = (name: IconName, label: string, count: number, command: string): HTMLElement =>
      canVote
        ? h("button", { type: "button", class: "quiet room-vote", "data-focus-key": command, title: label, "aria-label": `${label}, ${count} so far`, onclick: () => ctx.send({ t: "chat", text: command }) }, icon(name, 16), String(count))
        : h("span", { class: "room-vote", title: m.id > 0 ? "Sign in to vote" : null }, icon(name, 16), h("span", { class: "room-sr" }, `${label}: `), String(count));
    const nodes: Node[] = [
      h(
        "div",
        { class: "room-map-meta" },
        h("p", { class: "room-muted" }, `by ${m.author}, ${ageText(m.created)}`),
        h("div", { class: "room-votes" }, vote("thumbs-up", "Vote up", m.up, "/upvote"), vote("thumbs-down", "Vote down", m.down, "/downvote")),
      ),
    ];
    if (m.description !== "") nodes.push(h("p", { class: "room-map-desc", title: m.description }, m.description));
    return nodes;
  }

  // Static DOM. Sections are built once; their contents are rebuilt by the keyed renderers.
  const header = h("header", { class: "room-header" });
  // A join waiting for the server's answer: the room's name and a Cancel that returns to the browser (or the menu).
  const joiningText = h("p", { class: "room-joining-text" });
  const joining = h(
    "section",
    { class: "room-joining", role: "status", "aria-live": "polite" },
    h("span", { class: "room-joining-dot", "aria-hidden": "true" }),
    joiningText,
    h("button", { type: "button", "data-escape": "", onclick: () => ctx.cancelJoin() }, icon("x", 18), "Cancel"),
  );
  const dockStatus = h("p", { class: "room-dock-status", role: "status" });
  const dockActions = h("div", { class: "room-dock-actions" });
  const dock = h("footer", { class: "room-dock", "aria-label": "Match controls" }, dockStatus, dockActions);

  // Phone: one section at a time. Desktop shows every section and ignores the tab.
  const tabNames = { players: "Players", match: "Match", chat: "Chat" } as const;
  type TabId = keyof typeof tabNames;
  const tabIcons: Record<TabId, IconName> = { players: "users", match: "gamepad-2", chat: "message-square" };
  const tabButtons = (Object.keys(tabNames) as TabId[]).map((id) =>
    h(
      "button",
      { type: "button", role: "tab", class: "tab", "data-tab": id, "aria-selected": id === "players" ? "true" : "false", onclick: () => selectTab(id) },
      icon(tabIcons[id], 16),
      tabNames[id],
    ),
  );
  const tabBar = h("nav", { class: "tabs room-tabs", role: "tablist", "aria-label": "Room sections" }, tabButtons);
  tabKeys(tabBar);
  /** Chat lines from others since the Chat tab was last open: the tab carries a dot and says how many. */
  let unread = 0;
  function setUnread(count: number): void {
    unread = count;
    const tab = tabButtons.find((b) => b.dataset.tab === "chat")!;
    tab.toggleAttribute("data-unread", count > 0);
    if (count > 0) tab.setAttribute("aria-label", `Chat, ${count} new`);
    else tab.removeAttribute("aria-label");
  }
  function selectTab(id: TabId): void {
    root.dataset.tab = id;
    for (const b of tabButtons) b.setAttribute("aria-selected", String(b.dataset.tab === id));
    if (id === "chat") {
      setUnread(0);
      stickChatToBottom = true;
      requestAnimationFrame(scrollChatToBottom);
    }
  }

  const playersBody = h("div", { class: "room-players-body" });
  const renderPlayers = keyed(playersBody, buildPlayers);
  const playersPanel = h("section", { class: "panel room-panel room-players" }, playersBody);

  const modeBody = h("div", { class: "room-mode-body" });
  const modeList = h("div", { class: "room-mode-list" });
  const renderMode = keyed(modeBody, buildMode);
  const modePanel = h("section", { class: "panel room-panel room-mode-panel" }, modeBody);

  const mapHead = h("div", { class: "room-panel-head" });
  const mapName = h("p", { class: "room-map-name" });
  const mapInfo = h("div", { class: "room-map-info" });
  const mapCanvas = h("canvas", {
    class: "room-map-preview",
    width: 480,
    height: 240,
    role: "img",
    "aria-label": "Map preview",
  });
  const mapList = h("div", { class: "room-map-list" });
  const textarea = h("textarea", {
    class: "room-map-code",
    rows: 3,
    placeholder: "Map code or map JSON",
    "aria-label": "Map code or JSON",
  });
  const fileInput = h("input", {
    type: "file",
    accept: ".txt,.json,.neobox",
    onchange: () => {
      void loadMapFile();
    },
  });
  const mapControls = h(
    "div",
    { class: "room-map-controls" },
    h("h3", { class: "panel-sub" }, "Paste a map code"),
    textarea,
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        {
          type: "button",
          class: "room-btn",
          onclick: () => {
            if (submitMapText(textarea.value)) {
              textarea.value = "";
              closeMapPicker?.();
            }
          },
        },
        icon("clipboard", 16),
        "Use code",
      ),
      h("button", { type: "button", class: "room-btn", onclick: () => openLibrary("browse") }, icon("library-big", 16), "Library"),
      h("button", { type: "button", class: "room-btn", onclick: () => openLibrary("hitbox") }, icon("globe", 16), "Hitbox.io"),
      h("button", { type: "button", class: "room-btn", onclick: openEditor }, icon("pencil-ruler", 16), "Editor"),
      h("label", { class: "room-file" }, icon("upload", 16), "Load file", fileInput),
    ),
  );
  const mapPanel = h("section", { class: "panel room-panel room-map-panel" }, mapHead, mapCanvas, mapName, mapInfo);

  const bansBody = h("div", { class: "room-bans-body" });
  const renderBans = keyed(bansBody, buildBans);
  const bansPanel = h("section", { class: "panel room-panel room-bans-panel" }, h("h2", { class: "panel-title" }, "Bans"), bansBody);

  const settingsBody = h("div", { class: "room-settings-body" });
  let settingsOpen = false;
  const renderSettings = keyed(settingsBody, buildSettings);
  const settingsPanel = h("section", { class: "panel room-panel room-settings-panel" }, settingsBody);

  const renderHeader = keyed(header, () => (st.room === null ? [] : buildHeader(st.room)));
  const renderDock = keyed(dockActions, () => (st.room === null ? [] : buildDock(st.room)));
  const renderMapHead = keyed(mapHead, () => (st.room === null ? [] : buildMapHead(st.room)));
  const renderMapInfo = keyed(mapInfo, () => (st.room === null ? [] : buildMapInfo(st.room)));
  const renderMapList = keyed(mapList, buildMapList);
  const renderModeList = keyed(modeList, buildModeList);

  // Focusable so the keyboard can scroll it back.
  const chatLog = h("div", { class: "room-chat-log", role: "log", "aria-label": "Chat messages", "aria-live": "polite", tabindex: "0" });
  let stickChatToBottom = true;
  const scrollChatToBottom = (): void => {
    if (chatLog.clientHeight <= 0) return;
    chatLog.scrollTop = chatLog.scrollHeight;
  };
  chatLog.addEventListener(
    "scroll",
    () => {
      if (chatLog.clientHeight <= 0) return;
      stickChatToBottom = chatLog.scrollHeight - chatLog.clientHeight - chatLog.scrollTop <= 24;
    },
    { passive: true },
  );
  // Keep chat pinned to the newest message once mounted, resized, or revealed on the mobile Chat tab.
  const chatSize = new ResizeObserver(() => {
    if (stickChatToBottom) scrollChatToBottom();
  });
  chatSize.observe(chatLog);
  const chatInput = h("input", {
    type: "text",
    class: "room-chat-input",
    maxlength: MAX_CHAT_LEN,
    placeholder: "Write a message",
    "aria-label": "Chat message",
    value: chatDraft,
    onkeydown: (e) => {
      if (e instanceof KeyboardEvent) chatKey(e);
    },
    oninput: () => {
      typingSignal();
      syncChatSend(st.reconnecting);
    },
  });
  const commands = commandList(chatInput, () => st.room, () => isHost());
  const chatSend = h("button", { type: "button", class: "icon", "aria-label": "Send", title: "Send", disabled: true, onclick: sendChat }, icon("send", 18));
  /** Send is off while the draft is empty (nothing to send) or the connection is being restored. */
  const syncChatSend = (reconnecting: boolean): void => {
    chatSend.disabled = reconnecting || chatInput.value.length === 0;
  };
  /**
   * Enter puts the cursor in the chat field, as in a match, and "/" starts a command there. A focused control, an open
   * menu and a dialog keep their Enter.
   */
  function onChatKey(e: KeyboardEvent): void {
    const command = e.key === "/";
    if ((!command && e.key !== "Enter") || e.repeat || e.isComposing || e.defaultPrevented) return;
    if (e.ctrlKey || e.metaKey || e.altKey || (e.shiftKey && !command)) return;
    if (st.room === null || menuFor !== null || document.querySelector("dialog[open]") !== null) return;
    // the page around the lobby, its title (focused on entry) and the log are no controls: Enter does nothing on them
    const at = e.target;
    if (!(at instanceof Element)) return;
    if (command) {
      if (at.matches("input, textarea, select")) return;
    } else {
      if (!(at.contains(root) || at === chatLog || at.matches(".room-title"))) return;
      e.preventDefault();
    }
    // on phones the field is on a tab of its own
    if (!chatInput.checkVisibility()) selectTab("chat");
    chatInput.focus();
    chatInput.setSelectionRange(chatInput.value.length, chatInput.value.length);
  }
  const chatPanel = h(
    "section",
    { class: "panel room-panel room-chat" },
    h("div", { class: "room-panel-head" }, h("h2", { class: "panel-title" }, "Chat")),
    chatLog,
    h(
      "div",
      { class: "room-chat-form" },
      commands.el,
      chatInput,
      chatSend,
    ),
  );

  const main = h(
    "div",
    { class: "room-main" },
    h("div", { class: "room-col room-col-roster" }, playersPanel, bansPanel),
    h("div", { class: "room-col room-col-match" }, mapPanel, modePanel, settingsPanel),
    h("div", { class: "room-col room-col-chat" }, chatPanel),
  );
  // On phones the tab bar sits above the scroller (directly under the top bar), so the lobby header and panels scroll cleanly underneath it without ever peeking above the tabs. The dock stays fixed below the scroller.
  const content = h("main", { class: "room-content" }, header, joining, main);
  const root = h("div", { class: "room-screen", "data-tab": "players" }, tabBar, content, dock);

  // The reconnect banner floats over the top edge of the app. While it shows, the room's top padding starts below it (room.css), so no content scrolls under it.
  const banner = document.querySelector<HTMLElement>(".reconnect-banner");
  let reserved = 0;
  const bannerSpace = (): void => {
    const under = banner && !banner.hidden ? banner.getBoundingClientRect().bottom - root.getBoundingClientRect().top : 0;
    const space = under > 0 ? under + 8 : 0;
    // everything in the room inherits it: a write restyles the whole page
    if (space === reserved) return;
    reserved = space;
    root.style.setProperty("--reconnect-space", `${space}px`);
  };
  const bannerSize = new ResizeObserver(bannerSpace);
  if (banner) bannerSize.observe(banner);

  // Section builders. Each reads `st`, which is set before any render runs.

  function buildHeader(room: RoomState): Node[] {
    return [
      h(
        "div",
        { class: "room-heading" },
        h(
          "div",
          { class: "room-title-line" },
          h("h1", { class: "room-title", tabindex: "-1", "data-focus-key": "title" }, room.name),
          isHost() ? h("button", { type: "button", class: "quiet icon", "data-focus-key": "edit", "aria-label": "Edit room", title: "Edit room", disabled: st.reconnecting, onclick: editRoom }, icon("pencil", 18)) : null,
        ),
        h(
          "dl",
          { class: "room-facts" },
          fact("Code", room.code),
          room.quick === null ? fact("Visibility", room.public ? "Public" : "Private") : fact("Type", "Quick play"),
          room.password ? fact("Password", "On") : null,
        ),
      ),
      h(
        "div",
        { class: "actions room-header-actions" },
        h("button", { type: "button", class: "room-btn room-invite", "data-focus-key": "invite", title: "Copy invite link", disabled: st.reconnecting, onclick: () => void shareInvite() }, labelSwap([[icon("link", 16), "Invite"], [icon("check", 16), "Link copied"]])),
        st.replayReady
          ? h(
              "button",
              { type: "button", class: "room-btn", "data-focus-key": "save", onclick: () => void saveReplay().catch(toastError) },
              icon("download", 16),
              "Save replay",
            )
          : null,
        // the player's Settings, the same screen as the main menu's: the room stays connected behind it and Back returns here
        room.quick === null
          ? h(
              "button",
              {
                type: "button",
                class: room.jukebox?.playing ? "room-btn is-jukebox-playing" : "room-btn",
                "data-focus-key": "jukebox",
                title: room.jukebox ? `Jukebox: ${room.jukebox.title}` : "Open jukebox controls and volume",
                onclick: openJukebox,
              },
              icon("music", 16),
              "Jukebox",
            )
          : null,
        h("button", { type: "button", class: "room-btn", "data-focus-key": "settings", onclick: () => ctx.store.set({ screen: "settings" }) }, icon("settings", 16), "Settings"),
        h("button", { type: "button", class: "room-btn quiet", "data-focus-key": "leave", disabled: st.reconnecting, onclick: leave }, icon("arrow-left", 16), "Leave"),
      ),
    ];
  }

  /** The host changes the room's name, password, size and visibility. */
  function editRoom(): void {
    const room = st.room;
    if (room === null) return;
    closeRoomForm?.();
    const form = openRoomForm({
      title: "Edit room",
      action: "Save",
      actionIcon: "check",
      draft: { name: room.name, password: "", max: room.max_players, isPublic: room.public },
      nameHint: "Players see it in the room list.",
      hasPassword: room.password,
      min: room.players.length,
      onsubmit: (fields) => ctx.send({ t: "edit_room", ...fields }),
      onclose: () => {
        closeRoomForm = null;
      },
    });
    closeRoomForm = () => form.close();
  }

  /** Ids of players whose typing signal is recent, sorted. Part of the roster key so the roster refreshes when it changes. */
  function activeTypers(): number[] {
    const now = performance.now();
    return Object.entries(st.typing)
      .filter(([, at]) => now - at < TYPING_SHOW_MS)
      .map(([id]) => Number(id))
      .sort((a, b) => a - b);
  }

  function settingRow(def: SettingDef, value: unknown, host: boolean): HTMLElement {
    if (def.kind === "b") {
      const box = h("input", {
        type: "checkbox",
        role: "switch",
        checked: value === true,
        "data-focus-key": def.field,
        disabled: !host,
        onchange: () => setSetting(def, String(box.checked)),
      });
      return h("label", { class: "room-setting" }, h("span", { class: "room-setting-label" }, def.name), box);
    }
    const num = h("input", {
      type: "number",
      "data-focus-key": def.field,
      step: def.kind === "f" ? "any" : "1",
      value: show(value),
      disabled: !host,
      onchange: () => {
        num.value = num.value === "" ? show(value) : setSetting(def, num.value);
      },
    });
    return h("label", { class: "room-setting" }, h("span", { class: "room-setting-label" }, def.name), num);
  }

  function buildSettings(): Node[] {
    const room = st.room;
    if (room === null) return [];
    const host = isHost();
    const groups = new Map<string, SettingDef[]>();
    for (const def of SETTINGS) {
      const defs = groups.get(def.group);
      if (defs) defs.push(def);
      else groups.set(def.group, [def]);
    }
    const nodes: Node[] = [];
    for (const [group, defs] of groups) {
      nodes.push(
        h(
          "fieldset",
          { class: "room-settings-group" },
          h("legend", null, group),
          defs.map((def) => settingRow(def, room.settings[def.field], host)),
        ),
      );
    }
    const extra = readOnlyKeys(room.settings);
    if (extra.length > 0) {
      nodes.push(
        h(
          "fieldset",
          { class: "room-settings-group" },
          h("legend", null, "Read-only"),
          extra.map((key) =>
            h(
              "div",
              { class: "room-setting" },
              h("span", { class: "room-setting-label" }, readOnlyLabel(key)),
              h("span", { class: "room-setting-value" }, onOff(room.settings[key])),
            ),
          ),
        ),
      );
    }
    if (host) {
      nodes.push(
        h(
          "div",
          { class: "actions" },
          h("button", { type: "button", onclick: resetSettings }, "Reset settings"),
        ),
      );
    }
    // The score to win sits with the mode; everything else (editable for the host) is behind the disclosure.
    return [
      h(
        "details",
        {
          class: "room-all-settings",
          open: settingsOpen,
          ontoggle: (e: Event) => (settingsOpen = (e.currentTarget as HTMLDetailsElement).open),
        },
        h("summary", null, h("h2", { class: "panel-title" }, "Match settings"), icon("chevron-down", 18)),
        nodes,
      ),
    ];
  }

  /** The dock's status line: what the room is doing or waiting for, if anything. */
  function dockText(room: RoomState, host: boolean): string {
    if (room.starting) return "Match starting";
    if (room.in_match) return "Match in progress";
    if (room.quick !== null) return "The next match starts by itself";
    if (!host) return "Waiting for host to start";
    return room.players.every((p) => p.team === TEAM_SPECTATOR) ? "Everyone is spectating" : "";
  }

  /** The match controls: Start, or what can be done with the match that starts or runs. */
  function buildDock(room: RoomState): Node[] {
    const host = isHost();
    const nodes: Node[] = [];
    if (host && room.starting) nodes.push(h("button", { type: "button", class: "room-btn", "data-focus-key": "abort", onclick: abortStart }, icon("x", 16), "Abort start"));
    if (host && room.in_match) nodes.push(h("button", { type: "button", class: "room-btn danger", "data-focus-key": "end", disabled: st.reconnecting, onclick: endMatch }, icon("circle-stop", 16), "End match"));
    // the lobby opened from the match menu: the match keeps running behind it
    if (st.inMatch) nodes.push(h("button", { type: "button", class: "room-btn primary", "data-focus-key": "back", onclick: () => ctx.store.set({ screen: "match" }) }, icon("arrow-left", 16), "Back to game"));
    if (host && !room.in_match) nodes.push(h("button", { type: "button", class: "room-btn primary", "data-focus-key": "start", disabled: room.starting || st.reconnecting, onclick: start }, icon("play", 16), "Start"));
    return nodes;
  }

  function renderRoom(): void {
    const room = st.room;
    const joinCode = st.pending?.kind === "room" ? st.pending.code : null;
    setHidden(joining, joinCode === null);
    setText(joiningText, joinCode === null ? "" : `Joining room ${joinCode}…`);
    setHidden(tabBar, room === null);
    setHidden(header, room === null);
    setHidden(main, room === null);
    setHidden(dock, room === null);
    if (room === null) return;

    const host = isHost();
    const mode = roomMode(room);
    lastMapName = room.map_name;
    previewRoomMap();
    renderHeader(JSON.stringify([room.name, room.code, host, room.public, room.password, room.quick === null, room.jukebox?.playing === true, st.replayReady, st.reconnecting]));
    // Entered from the list or an invite, the screen opened without its heading: focus was left on the page.
    if (document.activeElement === document.body) header.querySelector<HTMLElement>(".room-title")?.focus({ preventScroll: true });
    renderDock(JSON.stringify([host, room.starting, room.in_match, st.inMatch, st.reconnecting]));
    setText(dockStatus, dockText(room, host));
    refreshPlayers();
    renderMode(JSON.stringify([host, mode, room.settings["objective_limit"], room.in_match, st.settingRefusals]));
    setText(mapName, room.map_name);
    renderMapHead(JSON.stringify([host, room.in_match, room.quick === null]));
    renderMapInfo(JSON.stringify([room.map, st.account !== null, room.map === null ? null : ageText(room.map.created)]));
    // last in its column, so a first ban moves nothing the host is using
    setHidden(bansPanel, !host || room.bans.length === 0);
    renderBans(JSON.stringify([host, room.bans]));
    // a picker's list is built when it opens; while open it follows builtins, the current map and the mode
    if (closeMapPicker !== null) refreshMapList();
    if (closeModePicker !== null) refreshModeList();
    renderSettings(`${host}|${st.settingRefusals}|${JSON.stringify(room.settings)}`);
  }

  /** The map picker's list: what it shows (the load state, the built-ins and the current map). */
  function refreshMapList(): void {
    renderMapList(JSON.stringify([mapsError, builtins?.length ?? -1, lastMapName]));
  }

  function refreshModeList(): void {
    renderModeList(String(st.room === null ? null : roomMode(st.room)));
  }

  function chatNode(line: ChatLine, host: boolean, filter: boolean): HTMLElement {
    // Other players' lines are masked when the viewer filters profanity; their own lines show as typed.
    const masked = line.from !== null && line.from !== st.myId && filter;
    return chatLine(line, st.myId, masked ? filterProfanity(line.text) : line.text, host ? hostActions : null);
  }

  /**
   * Keeps the chat log in step with the chat list. New lines are appended and lines the list dropped (it holds the last
   * 200) go; the log rebuilds when the viewer, the host status or the profanity filter changed, or on another list.
   */
  function renderChat(): void {
    const host = isHost();
    const filter = prefs.value.filterProfanity;
    const shown = shownChat;
    const sameView = shown !== null && shown.myId === st.myId && shown.host === host && shown.filter === filter;
    if (shown !== null && sameView && shown.list === st.chat) return;
    /** Lines of the list that are on screen already (its oldest ones); -1: it is another list. */
    const kept = shown === null || !sameView ? -1 : shown.last === null ? 0 : st.chat.lastIndexOf(shown.last) + 1 || -1;
    shownChat = { list: st.chat, count: st.chat.length, last: st.chat[st.chat.length - 1] ?? null, myId: st.myId, host, filter };
    if (shown !== null && kept >= 0) {
      for (let i = shown.count - kept; i > 0; i--) chatLog.firstElementChild?.remove();
      const added = st.chat.slice(kept);
      chatLog.append(...added.map((line) => chatNode(line, host, filter)));
      if (root.dataset.tab !== "chat") setUnread(unread + added.filter((l) => l.from !== null && l.from !== st.myId).length);
    } else {
      chatLog.replaceChildren(...st.chat.map((line) => chatNode(line, host, filter)));
    }
    if (stickChatToBottom) {
      scrollChatToBottom();
      requestAnimationFrame(scrollChatToBottom);
    }
  }

  renderRoom();
  renderChat();

  // Built-in maps are loaded once; they feed the list (host) and the room map preview (everyone).
  ctx.maps().then(
    (list) => {
      if (!alive) return;
      builtins = list;
      renderRoom();
    },
    (err: unknown) => {
      if (!alive) return;
      mapsError = errorMessage(err);
      renderRoom();
    },
  );

  // The roster's friend controls need the viewer's relations; load them on entry.
  void loadFriends();

  // Typing signals expire on their own: refresh the roster when one does.
  const typingTimer = setInterval(refreshPlayers, TYPING_TICK_MS);
  const unsubPrefs = prefs.subscribe(() => {
    renderChat();
    refreshPlayers();
  });
  // The roster's action menu closes on an outside press or Escape.
  window.addEventListener("pointerdown", onMenuOutside, true);
  window.addEventListener("keydown", onMenuKey);
  window.addEventListener("keydown", onChatKey);
  window.addEventListener("resize", placeMenu);
  root.addEventListener("scroll", placeMenu, { capture: true, passive: true });

  return {
    el: root,
    update(next, prev) {
      st = next;
      bannerSpace();
      if (next.account !== prev.account) void loadFriends();
      if (
        next.pending !== prev.pending ||
        next.room !== prev.room ||
        next.myId !== prev.myId ||
        next.inMatch !== prev.inMatch ||
        next.replayReady !== prev.replayReady ||
        next.reconnecting !== prev.reconnecting ||
        next.settingRefusals !== prev.settingRefusals ||
        next.account !== prev.account
      ) {
        afterPress(renderRoom);
      } else if (next.typing !== prev.typing) {
        refreshPlayers();
      }
      renderChat();
      // The room's server-bound actions wait for the connection: they are disabled, not silently dropped, while it is restored.
      syncChatSend(next.reconnecting);
    },
    destroy() {
      alive = false;
      keepDraft(chatInput.value);
      clearInterval(typingTimer);
      bannerSize.disconnect();
      chatSize.disconnect();
      unsubPrefs();
      window.removeEventListener("pointerdown", onMenuOutside, true);
      window.removeEventListener("keydown", onMenuKey);
      window.removeEventListener("keydown", onChatKey);
      window.removeEventListener("resize", placeMenu);
      closeRoomForm?.();
      closeLibrary?.();
      closeLibrary = null;
      closePicker?.();
      closePicker = null;
    },
  };
};
