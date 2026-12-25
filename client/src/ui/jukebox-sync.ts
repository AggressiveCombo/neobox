// Pure jukebox sync, volume and URL parsing helpers (DOM-free for unit tests).

import type { JukeboxState } from "../protocol";

/** Seconds a player may be off the room's place in the song when its sound starts. High enough to clear YouTube keyframe snaps. */
export const DRIFT_S = 5;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** A YouTube video id from a bare id or a watch, short, embed or youtu.be link; null otherwise. */
export function parseYouTubeId(text: string): string | null {
  const s = text.trim();
  if (VIDEO_ID_RE.test(s)) return s;
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  let id: string | null = null;
  if (host === "youtu.be") {
    id = url.pathname.slice(1);
  } else if (host === "youtube.com") {
    if (url.pathname === "/watch") id = url.searchParams.get("v");
    else id = /^\/(?:embed|shorts)\/([^/]+)$/.exec(url.pathname)?.[1] ?? null;
  }
  return id !== null && VIDEO_ID_RE.test(id) ? id : null;
}

/** How an incoming room jukebox snapshot relates to what the player is already tracking. */
export type JukeboxTransition = "none" | "stop" | "load" | "toggle" | "sync";

/** Only the server's count tells a song started again from a message that arrives late: both show an earlier position than expected. */
export function classifyJukeboxUpdate(prev: JukeboxState | null, next: JukeboxState | null): JukeboxTransition {
  if (next === null) return prev === null ? "none" : "stop";
  if (prev === null || next.play !== prev.play) return "load";
  return next.playing === prev.playing ? "sync" : "toggle";
}

/**
 * Where a looping song goes on from `from` (seconds into the video): there, or at the room's place if that is more than
 * DRIFT_S away. `elapsed` is how long the room has played the song, `duration` the video's length, 0 while it is unknown.
 */
export function resumePoint(from: number, elapsed: number, duration: number): number {
  const at = duration > 0 ? elapsed % duration : elapsed;
  const apart = Math.abs(at - from);
  // the short way round: the last second and the first are next to each other
  return (duration > 0 ? Math.min(apart, duration - apart) : apart) > DRIFT_S ? at : from;
}

/** Effective 0..100 YouTube volume and mute flag for the current sound prefs. */
export function effectiveJukeboxAudio(p: { volume: number; jukeboxVolume: number; muted: boolean }): {
  volume: number;
  muted: boolean;
} {
  const volume = Math.max(0, Math.min(100, Math.round(100 * p.jukeboxVolume * p.volume)));
  return { volume: p.muted ? 0 : volume, muted: p.muted || volume <= 0 };
}
