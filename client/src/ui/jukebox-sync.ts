// Pure jukebox sync, volume and URL parsing helpers (DOM-free for unit tests).

import type { JukeboxState } from "../protocol";

/** Seconds a playing player may drift from the room's clock before resyncing. High enough to clear YouTube keyframe snaps. */
export const DRIFT_S = 5;
/** Minimum milliseconds between drift-correction seeks so a slow buffer or keyframe snap never loops. */
export const SEEK_COOLDOWN_MS = 10_000;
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
export type JukeboxTransition = "none" | "stop" | "load" | "restart" | "toggle" | "sync";

export function classifyJukeboxUpdate(
  prev: JukeboxState | null,
  prevHeardAt: number,
  next: JukeboxState | null,
  now: number,
): JukeboxTransition {
  if (next === null) return prev === null ? "none" : "stop";
  if (prev === null || next.video !== prev.video) return "load";
  const expectedAt = prev.position + (prev.playing ? Math.max(0, (now - prevHeardAt) / 1000) : 0);
  // Host re-played the same track from the beginning (server position jumped backwards).
  if (next.playing && next.position < expectedAt - 2) return "restart";
  if (next.playing !== prev.playing) return "toggle";
  return "sync";
}

/** Whether a playing player should seek during a routine room sync (never while buffering, ended, or inside cooldown). */
export function shouldDriftSeek(opts: {
  playerState: number;
  ended: boolean;
  playing: boolean;
  currentTime: number;
  duration: number;
  targetAt: number;
  now: number;
  lastSeekAt: number;
}): boolean {
  if (!opts.playing || opts.ended || opts.playerState !== 1) return false;
  if (opts.duration > 0 && opts.targetAt >= opts.duration - 0.5) return false;
  if (opts.now - opts.lastSeekAt < SEEK_COOLDOWN_MS) return false;
  return Math.abs(opts.currentTime - opts.targetAt) > DRIFT_S;
}

/** Effective 0..100 YouTube volume and mute flag for the current sound prefs. */
export function effectiveJukeboxAudio(p: { volume: number; jukeboxVolume: number; muted: boolean }): {
  volume: number;
  muted: boolean;
} {
  const volume = Math.max(0, Math.min(100, Math.round(100 * p.jukeboxVolume * p.volume)));
  return { volume: p.muted ? 0 : volume, muted: p.muted || volume <= 0 };
}
