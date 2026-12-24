// Completion for the chat commands, in the lobby and the match: while the line starts with "/", a list over the chat box
// shows the commands it can become, and after a command the values it takes. Tab or a click fills the choice in. Up and
// Down mark one, which Enter then fills in; otherwise Enter sends the line as it was typed.

import "./commands.css";
import { isTeamMode, roomMode, type RoomState } from "../protocol";
import { SETTINGS, formatValue } from "../settings";
import { h } from "./dom";
import { uid } from "./kit";

/** A completed line, and what the list says about it. */
export interface Choice {
  line: string;
  label: string;
  hint: string;
}

/** A value a command takes; `more`: another value follows it. */
interface Value {
  text: string;
  hint?: string;
  more?: boolean;
}

interface Command {
  name: string;
  /** What follows the name, as the server's /help writes it; empty when nothing does. */
  args: string;
  hint: string;
  host?: boolean;
  /** The values that fit where the line is; `rest` is what was typed after the name, in lower case. */
  values?(room: RoomState, rest: string): Value[];
}

/** `/mode` words by mode number (crates/server/src/room.rs MODE_NAMES). */
const MODE_WORDS = ["kills", "lives", "rounds", "teamrounds", "endlessteams", "livesteams", "endless"];

const teams = (room: RoomState): Value[] =>
  (isTeamMode(roomMode(room) ?? -1) ? ["red", "blue", "spec"] : ["ffa", "spec"]).map((text) => ({ text }));
const names = (room: RoomState): Value[] => room.players.map((p) => ({ text: p.name }));

const COMMANDS: readonly Command[] = [
  { name: "help", args: "", hint: "List the commands" },
  { name: "join", args: "<team>", hint: "Change your team", values: teams },
  { name: "settings", args: "", hint: "Show the match settings" },
  { name: "upvote", args: "", hint: "Vote this map up" },
  { name: "downvote", args: "", hint: "Vote this map down" },
  { name: "fav", args: "", hint: "Add this map to your favourites" },
  { name: "unfav", args: "", hint: "Remove it from your favourites" },
  { name: "record", args: "", hint: "Save the last seconds of the match as a clip" },
  { name: "start", args: "", hint: "Start the match", host: true },
  { name: "end", args: "", hint: "End the match", host: true },
  { name: "mode", args: "<name>", hint: "Change the mode", host: true, values: () => MODE_WORDS.map((text) => ({ text })) },
  {
    name: "set",
    args: "<setting> <value>",
    hint: "Change a match setting",
    host: true,
    values(room, rest) {
      const def = SETTINGS.find((s) => rest.startsWith(`${s.label.toLowerCase()} `));
      if (def) return def.kind === "b" ? ["true", "false"].map((v) => ({ text: `${def.label} ${v}` })) : [];
      return SETTINGS.map((s) => ({ text: s.label, hint: `${s.name}, now ${formatValue(room.settings[s.field])}`, more: true }));
    },
  },
  { name: "reset", args: "", hint: "Set the match settings back", host: true },
  { name: "lock", args: "", hint: "Lock the teams", host: true },
  { name: "unlock", args: "", hint: "Unlock the teams", host: true },
  {
    name: "team",
    args: "<player> <team>",
    hint: "Move a player to a team",
    host: true,
    values(room, rest) {
      const player = room.players.find((p) => rest.startsWith(`${p.name.toLowerCase()} `));
      return player ? teams(room).map((t) => ({ text: `${player.name} ${t.text}` })) : names(room).map((n) => ({ ...n, more: true }));
    },
  },
  { name: "host", args: "<player>", hint: "Make a player the host", host: true, values: names },
  { name: "mute", args: "<player>", hint: "Hide a player's chat from the room", host: true, values: names },
  { name: "unmute", args: "<player>", hint: "Show it again", host: true, values: names },
  { name: "kick", args: "<player>", hint: "Remove a player", host: true, values: names },
  { name: "ban", args: "<player>", hint: "Remove a player for good", host: true, values: names },
  { name: "unban", args: "<player>", hint: "Let a banned player back in", host: true, values: (room) => room.bans.map((text) => ({ text })) },
  { name: "play", args: "<YouTube link>", hint: "Play a video's sound for the room", host: true },
  { name: "pause", args: "", hint: "Pause the jukebox", host: true },
  { name: "resume", args: "", hint: "Play on", host: true },
  { name: "stop", args: "", hint: "Stop the jukebox", host: true },
];

/** What `line` can be completed to in this room; none unless it starts with "/". */
export function completions(line: string, room: RoomState, host: boolean): Choice[] {
  if (!line.startsWith("/")) return [];
  const space = line.indexOf(" ");
  const word = line.slice(1, space === -1 ? undefined : space).toLowerCase();
  const usable = COMMANDS.filter((c) => host || !c.host);
  if (space === -1) {
    return usable
      .filter((c) => c.name.startsWith(word))
      .map((c) => ({ line: c.args === "" ? `/${c.name}` : `/${c.name} `, label: c.args === "" ? `/${c.name}` : `/${c.name} ${c.args}`, hint: c.hint }));
  }
  const rest = line.slice(space + 1).trimStart().toLowerCase();
  const values = usable.find((c) => c.name === word)?.values?.(room, rest) ?? [];
  // A value typed out in full has nothing left to offer.
  return values
    .filter((v) => v.text.toLowerCase().includes(rest) && v.text.toLowerCase() !== rest)
    .map((v) => ({ line: `/${word} ${v.text}${v.more ? " " : ""}`, label: v.text, hint: v.hint ?? "" }));
}

/**
 * The list for one chat box. Put `el` next to the box in a positioned parent, offer it each key first (`key` is true when
 * the list took it), and call `refresh` after setting the box's text by script.
 */
export function commandList(input: HTMLInputElement, room: () => RoomState | null, isHost: () => boolean): { el: HTMLElement; key(e: KeyboardEvent): boolean; refresh(): void } {
  let choices: Choice[] = [];
  /** The marked choice, or -1. */
  let at = -1;
  const id = uid("commands");
  const el = h("ul", { id, class: "commands", role: "listbox", "aria-label": "Commands", hidden: true });
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", id);

  function mark(next: number): void {
    at = next;
    for (const [i, row] of [...el.children].entries()) row.setAttribute("aria-selected", String(i === at));
    if (at === -1) input.removeAttribute("aria-activedescendant");
    else {
      input.setAttribute("aria-activedescendant", `${id}-${at}`);
      el.children[at].scrollIntoView({ block: "nearest" });
    }
  }

  function show(next: Choice[]): void {
    choices = next;
    el.hidden = next.length === 0;
    el.replaceChildren(
      ...next.map((c, i) =>
        h(
          "li",
          { id: `${id}-${i}`, role: "option", class: "command", onclick: () => fill(i) },
          h("span", { class: "command-label" }, c.label),
          c.hint === "" ? null : h("span", { class: "command-hint" }, c.hint),
        ),
      ),
    );
    mark(-1);
  }

  function refresh(): void {
    const r = room();
    show(r === null || document.activeElement !== input ? [] : completions(input.value, r, isHost()));
  }

  function fill(i: number): void {
    input.value = choices[i].line;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  // The box keeps the focus while the list is pressed, so a click arrives before the list goes.
  el.addEventListener("pointerdown", (e) => e.preventDefault());
  input.addEventListener("input", refresh);
  input.addEventListener("focus", refresh);
  input.addEventListener("blur", () => show([]));

  return {
    el,
    refresh,
    key(e) {
      if (el.hidden || e.isComposing) return false;
      const n = choices.length;
      if (e.key === "ArrowDown") mark((at + 1) % n);
      else if (e.key === "ArrowUp") mark((at <= 0 ? n : at) - 1);
      else if (e.key === "Tab" && !e.shiftKey) fill(Math.max(at, 0));
      else if (e.key === "Enter" && at !== -1) fill(at);
      else if (e.key === "Escape") show([]);
      else return false;
      e.preventDefault();
      return true;
    },
  };
}
