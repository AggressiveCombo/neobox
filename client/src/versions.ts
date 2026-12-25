// Versions of the game that run side by side. After an update the rooms of the version before go on until they are empty,
// and only that version's own client can play them: the server answers `/CODE?b=<build>` with it while it runs, and any
// other address with the current one. A tab's seat (its room, and what gets it back in) says which version the room is on.

import { session } from "./storage";
import { SEAT_STORAGE_KEY } from "./storage-keys";
import { buildId } from "./version";

/** The version this page's address asked for. It leaves the address at once, so a copied link names only the room. */
export const openedAs: string | null = takeVersion();

function takeVersion(): string | null {
  const url = new URL(location.href);
  const build = url.searchParams.get("b");
  if (build !== null) {
    url.searchParams.delete("b");
    history.replaceState(history.state, "", url);
  }
  return build;
}

/** Leaves this page for that of `room` (null: the main menu), in the version `build` or the current one. */
export function openPage(room: string | null, build: string | null = null): void {
  location.replace(`/${room ?? ""}${build === null ? "" : `?b=${build}`}`);
}

/** Other versions read what this one stored, and the other way round: fields may be added, never changed. */
export interface Seat {
  room: string;
  /** What gives the seat back; null on the way to a room this tab has not been in yet. */
  token: string | null;
  /** Base URL of the game server the room is on; null: the page's own. */
  server: string | null;
  /** The version the room is on; null: unknown, so the current one. */
  build: string | null;
  /** The password given for the room, on the way to it. */
  password: string | null;
}

/** This tab's seat, if it has one. */
export function readSeat(): Seat | null {
  let saved: unknown;
  try {
    saved = JSON.parse(session.getItem(SEAT_STORAGE_KEY) ?? "null");
  } catch {
    return null;
  }
  if (typeof saved !== "object" || saved === null) return null;
  const field = (name: string): string | null => {
    const value: unknown = Reflect.get(saved, name);
    return typeof value === "string" ? value : null;
  };
  const room = field("room");
  if (room === null) return null;
  return { room, token: field("token"), server: field("server"), build: field("build"), password: field("password") };
}

export function writeSeat(seat: Seat | null): void {
  try {
    if (seat === null) session.removeItem(SEAT_STORAGE_KEY);
    else session.setItem(SEAT_STORAGE_KEY, JSON.stringify(seat));
  } catch {
    // Storage blocked: a reload joins as a new player.
  }
}

/**
 * A reload in a room of another version lands here, on the current one: true once that version's page is on its way. If it
 * was just asked for and this one came again, that version is gone, and the room with it.
 */
export function returnToRoom(): boolean {
  const seat = readSeat();
  if (seat === null || seat.build === null || buildId === undefined) return false;
  if (seat.build === buildId || seat.build === openedAs || location.pathname.toUpperCase() !== `/${seat.room}`) return false;
  openPage(seat.room, seat.build);
  return true;
}
