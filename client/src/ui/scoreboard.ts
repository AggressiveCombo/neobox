// Scoreboard table and kill log, shared by the in-match HUD and the replay viewer.
// The table is the DOM view of a scene's score rows; the log is the DOM view of the scene's
// confirmed kills (the canvas feed draws them too; this copy is for screen readers).

import type { KillRec, LogHitRec, Scene, ScoreRow } from "../frame";
import { isTeamMode, TEAM_BLUE, TEAM_FFA, TEAM_RED, TEAM_SPECTATOR } from "../protocol";
import { h, placeChildren, setHidden, setText } from "./dom";

/** Log entries kept in the DOM; older ones drop off. */
const EVENTS_MAX = 100;

/** Kills that follow another within this time are read out together: every line put on the page costs a restyle, and a full room has several kills a second. */
const READ_OUT_MS = 1000;

/** QA hook (like __qaTick): the confirmed kills and bat hits in order, when an instrument has put an array there. The game never reads it. */
const qa = globalThis as { __qaEvents?: { kills: KillRec[]; hits: LogHitRec[]; names: ReadonlyMap<number, string> }[] };

export interface Scoreboard {
  /** The score table (`.hud-scores`). */
  readonly el: HTMLElement;
  /** Kill log (`.hud-events` list in a role "log" region); screen-reader only. */
  readonly events: HTMLElement;
  /** Redraw the table from the scene's score rows. `myId` is highlighted (-1 for none). */
  render(scene: Scene, names: ReadonlyMap<number, string>, myId: number, tickHz: number): void;
  /** Log the confirmed kills this scene adds (each present reports only new events). */
  record(scene: Scene, names: ReadonlyMap<number, string>): void;
  /** Empty the log (a replay seek starts a new run of events). */
  clear(): void;
}

/** Display order of scoreboard teams; unknown teams sort last. */
const TEAM_ORDER: readonly number[] = [TEAM_RED, TEAM_BLUE, TEAM_FFA, TEAM_SPECTATOR];

function teamRank(team: number): number {
  const i = TEAM_ORDER.indexOf(team);
  return i === -1 ? TEAM_ORDER.length : i;
}

function teamInfo(team: number): { label: string; cls: string } {
  switch (team) {
    case TEAM_RED:
      return { label: "Red", cls: "hud-team-red" };
    case TEAM_BLUE:
      return { label: "Blue", cls: "hud-team-blue" };
    case TEAM_FFA:
      return { label: "FFA", cls: "hud-team-ffa" };
    default:
      return { label: "", cls: "hud-team-spec" };
  }
}

function statusText(row: ScoreRow, tickHz: number): string {
  if (row.team === TEAM_SPECTATOR) return "Watching";
  if (row.alive) return "Alive";
  if (row.eliminated !== 0) return "Out";
  if (row.respawn <= 0) return "Dead";
  return tickHz > 0 ? `Back in ${(row.respawn / tickHz).toFixed(1)}s` : `Back in ${Math.ceil(row.respawn)} ticks`;
}

/** Columns a mode has no use for stay in the table, hidden, so every row keeps the same cells. */
function hiddenColumns(mode: number): { team: boolean; wins: boolean; lives: boolean } {
  return { team: !isTeamMode(mode), wins: mode !== 2, lives: mode !== 1 };
}

/** What ranks a player within a team in this mode. */
function standing(row: ScoreRow, mode: number): number {
  return mode === 1 ? row.lives : mode === 2 ? row.wins : row.kills;
}

interface RowView {
  readonly el: HTMLTableRowElement;
  /** Shows `row`, writing only what changed: with a full room somebody's respawn countdown moves on at every redraw. */
  show(row: ScoreRow, name: string, self: boolean, tickHz: number, mode: number): void;
}

function rowView(id: number): RowView {
  const name = h("td", { class: "hud-name" });
  const team = h("td");
  const kills = h("td", { class: "hud-num" });
  const wins = h("td", { class: "hud-num" });
  const lives = h("td", { class: "hud-num" });
  const status = h("td");
  const el = h("tr", { "data-id": id }, name, team, kills, wins, lives, status);
  return {
    el,
    show(row, nameText, self, tickHz, mode) {
      const { label, cls } = teamInfo(row.team);
      const hide = hiddenColumns(mode);
      setClass(el, self ? "hud-row hud-row-self" : "hud-row");
      setText(name, nameText);
      setClass(team, cls);
      setText(team, label);
      setHidden(team, hide.team);
      setText(kills, String(Math.round(row.kills)));
      setText(wins, String(Math.round(row.wins)));
      setHidden(wins, hide.wins);
      setText(lives, String(Math.round(row.lives)));
      setHidden(lives, hide.lives);
      setText(status, statusText(row, tickHz));
    },
  };
}

function setClass(el: Element, cls: string): void {
  if (el.className !== cls) el.className = cls;
}

export function createScoreboard(): Scoreboard {
  const tbody = h("tbody");
  const teamHead = h("th", null, "Team");
  const winsHead = h("th", { class: "hud-num" }, "Wins");
  const livesHead = h("th", { class: "hud-num" }, "Lives");
  const el = h(
    "section",
    { class: "hud-scores", "aria-label": "Scoreboard" },
    h(
      "table",
      { class: "hud-table" },
      h(
        "thead",
        null,
        h(
          "tr",
          null,
          h("th", null, "Player"),
          teamHead,
          h("th", { class: "hud-num" }, "Kills"),
          winsHead,
          livesHead,
          h("th", null, "Status"),
        ),
      ),
      tbody,
    ),
  );
  const list = h("ol", { class: "hud-events" });
  const events = h("div", { role: "log", "aria-label": "Kills" }, list);
  let unread: string[] = [];
  let reading: number | undefined;
  let views = new Map<number, RowView>();

  function render(scene: Scene, names: ReadonlyMap<number, string>, myId: number, tickHz: number): void {
    const mode = scene.mode;
    const rows = [...scene.scores].sort(
      (a, b) => teamRank(a.team) - teamRank(b.team) || standing(b, mode) - standing(a, mode) || b.kills - a.kills || a.id - b.id,
    );
    const hide = hiddenColumns(mode);
    setHidden(teamHead, hide.team);
    setHidden(winsHead, hide.wins);
    setHidden(livesHead, hide.lives);
    const kept = views;
    views = new Map();
    for (const row of rows) {
      const view = kept.get(row.id) ?? rowView(row.id);
      view.show(row, names.get(row.id) ?? `#${row.id}`, row.id === myId, tickHz, mode);
      views.set(row.id, view);
    }
    placeChildren(
      tbody,
      [...views.values()].map((v) => v.el),
    );
  }

  function readOut(): void {
    reading = undefined;
    if (unread.length === 0) return;
    list.append(...unread.map((text) => h("li", null, text)));
    unread = [];
    while (list.childElementCount > EVENTS_MAX) list.firstElementChild?.remove();
    reading = window.setTimeout(readOut, READ_OUT_MS);
  }

  // Each present's frame feed holds only the events new since the previous frame, so each is logged once.
  function record(scene: Scene, names: ReadonlyMap<number, string>): void {
    if (scene.kills.length > 0 || scene.logHits.length > 0) qa.__qaEvents?.push({ kills: scene.kills, hits: scene.logHits, names: new Map(names) });
    if (scene.kills.length === 0) return;
    const who = (id: number): string => (id < 0 ? "nobody" : (names.get(id) ?? `#${id}`));
    for (const k of scene.kills) unread.push(`${who(k.killer)} KO ${who(k.victim)}`);
    if (reading === undefined) readOut();
  }

  function clear(): void {
    unread = [];
    list.replaceChildren();
  }

  return { el, events, render, record, clear };
}
