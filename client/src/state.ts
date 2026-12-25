// Minimal observable store for app-level state (screen, identity, room, stats).

import type { PlayerInfo, QuickQueue, RoomInfo, RoomState, XpAward } from "./protocol";
import type { NetStatus, Transport } from "./net";

export type Screen =
  | "menu"
  | "about"
  | "privacy"
  | "terms"
  | "browse"
  | "quick"
  | "room"
  | "match"
  | "replay"
  | "practice"
  | "training"
  | "settings"
  | "account"
  | "friends"
  | "library"
  | "editor"
  | "doctor";

export interface ChatLine {
  /** null = server/system message. */
  from: number | null;
  name: string;
  text: string;
  /** A YouTube link the player pasted: the host can play it on the jukebox. */
  suggest?: { video: string; title: string };
  /** A map the player proposes: the host can load it, a library one by `id`, their own by `offer`. */
  map?: { id: number | null; offer: number | null; title: string; author: string };
}

/** Live numbers for the F3 stats overlay (refreshed about 4 times a second). */
export interface Stats {
  transport: Transport;
  /** Round-trip time to the server, ms (-1 unknown): the engine's app-level measure, shown by the HUD badge and RTT row. */
  rttMs: number;
  /** Confirmed ticks behind the head (prediction depth). */
  predDepth: number;
  rollbacksPerSec: number;
  /** Why the match session asked for a snapshot: "none", "gap 12-19" (ticks skipped) or "hash 240" (checksum mismatch). */
  netDesync: string;
  /** p95 rollback depth in ticks over the recent rollbacks. */
  rollbackDepthP95: number;
  fps: number;
}

/** The signed-in account (from GET /api/account/me), or null for guests. */
export interface Account {
  id: number;
  name: string;
  /** Experience total (see levels.ts). */
  xp: number;
}

/**
 * What a screen shows while the server has not answered yet: the room list being loaded (`error` set when the
 * connection failed), or a room being joined. Set when the player acts, so the screen moves at once.
 */
export type Pending = { kind: "list"; error: string | null } | { kind: "room"; code: string } | null;

export interface AppState {
  screen: Screen;
  name: string;
  account: Account | null;
  myId: number | null;
  serverName: string;
  connection: NetStatus;
  /** Close reason or error detail for the last connection change. */
  connectDetail: string;
  rooms: RoomInfo[];
  /** The viewer's country (ISO alpha-2) from the room list: km or miles, and the flag column. Null if unknown. */
  country: string | null;
  room: RoomState | null;
  /** Everyone who has been in the room since we came, by id, as last seen: their chat lines stay when they leave. */
  people: ReadonlyMap<number, PlayerInfo>;
  chat: ChatLine[];
  /** Set while a match is running (from match_start or snapshot). */
  inMatch: boolean;
  /** Server tick rate for the current match (0 = none). */
  tickHz: number;
  stats: Stats;
  /** Stats overlay (F3) and scoreboard (Tab held) visibility. Toggled by app.ts from keys. */
  showStats: boolean;
  showScores: boolean;
  /** A finished online match can be saved as a replay (cleared when a match starts or the room is left). */
  replayReady: boolean;
  /** The connection dropped while in a room; retrying with the room's resume token. */
  reconnecting: boolean;
  /** Quick-play queue to join after the next welcome (menu quick play). */
  intent: QuickQueue | null;
  /** Room code that needs a password (invite link or a join that was refused). */
  invite: string | null;
  /** Room code whose password the server just refused: the field that sent it says so. */
  refusedPassword: string | null;
  /** Experience from the last game (shown by the post-game panel; cleared when it closes or a match starts). */
  xp: XpAward | null;
  /** Players typing a chat line: player id → time (performance.now()) of their last typing signal. */
  typing: Readonly<Record<number, number>>;
  /** The map editor was opened from the room by the host: it can send its map back to the room. */
  editorForRoom: boolean;
  /** A refusal or removal from the server, shown on the browser until dismissed (e.g. kicked from a room). */
  notice: string | null;
  /** Counts refused settings, so the room puts the real values back in its inputs. */
  settingRefusals: number;
  /** What the screen shows until the server answers (see Pending). */
  pending: Pending;
  /** Browse row whose password field is open. Kept when its join is refused, so the field stays for another try. */
  openRoom: string | null;
}

export type Listener<T> = (state: T, prev: T) => void;

export class Store<T extends object> {
  private listeners = new Set<Listener<T>>();

  constructor(public state: T) {}

  set(patch: Partial<T>): void {
    const prev = this.state;
    this.state = { ...prev, ...patch };
    for (const fn of this.listeners) fn(this.state, prev);
  }

  subscribe(fn: Listener<T>): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

const CHAT_LIMIT = 200;

/** `chat` with `line` added, without its oldest lines past the limit. */
export function appendChat(chat: ChatLine[], line: ChatLine): ChatLine[] {
  const next = [...chat, line];
  return next.length > CHAT_LIMIT ? next.slice(next.length - CHAT_LIMIT) : next;
}

export function initialState(): AppState {
  return {
    screen: "menu",
    name: "",
    account: null,
    myId: null,
    serverName: "",
    connection: "closed",
    connectDetail: "",
    rooms: [],
    country: null,
    room: null,
    people: new Map(),
    chat: [],
    inMatch: false,
    tickHz: 0,
    stats: { transport: "ws", rttMs: -1, predDepth: 0, rollbacksPerSec: 0, netDesync: "none", rollbackDepthP95: 0, fps: 0 },
    showStats: false,
    showScores: false,
    replayReady: false,
    reconnecting: false,
    intent: null,
    invite: null,
    refusedPassword: null,
    xp: null,
    typing: {},
    editorForRoom: false,
    notice: null,
    settingRefusals: 0,
    pending: null,
    openRoom: null,
  };
}
