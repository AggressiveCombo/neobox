import { describe, expect, test } from "bun:test";
import { classifyJukeboxUpdate, DRIFT_S, effectiveJukeboxAudio, SEEK_COOLDOWN_MS, shouldDriftSeek } from "./jukebox-sync";

describe("jukebox sync transitions", () => {
  test("routine 1-second lobby room broadcasts classify as sync, not reload or restart", () => {
    const t0 = 10_000;
    const prev = { video: "dQw4w9WgXcQ", title: "Track", playing: true, position: 12.0 };
    const next = { video: "dQw4w9WgXcQ", title: "Track", playing: true, position: 13.0 };
    expect(classifyJukeboxUpdate(prev, t0, next, t0 + 1000)).toBe("sync");
  });

  test("host replaying the same track from 0 classifies as restart", () => {
    const t0 = 10_000;
    const prev = { video: "dQw4w9WgXcQ", title: "Track", playing: true, position: 45.0 };
    const next = { video: "dQw4w9WgXcQ", title: "Track", playing: true, position: 0.0 };
    expect(classifyJukeboxUpdate(prev, t0, next, t0 + 1000)).toBe("restart");
  });

  test("new video, play/pause toggle, and stop classify distinctly", () => {
    const t0 = 10_000;
    const a = { video: "aaaaaaaaaaa", title: "A", playing: true, position: 5.0 };
    const b = { video: "bbbbbbbbbbb", title: "B", playing: true, position: 0.0 };
    expect(classifyJukeboxUpdate(null, 0, a, t0)).toBe("load");
    expect(classifyJukeboxUpdate(a, t0, b, t0 + 1000)).toBe("load");
    expect(classifyJukeboxUpdate(a, t0, { ...a, playing: false, position: 6.0 }, t0 + 1000)).toBe("toggle");
    expect(classifyJukeboxUpdate(a, t0, null, t0 + 1000)).toBe("stop");
    expect(classifyJukeboxUpdate(null, t0, null, t0 + 1000)).toBe("none");
  });

  test("drift seek never fires when ended, buffering, past duration, or inside cooldown", () => {
    const base = {
      playerState: 1,
      ended: false,
      playing: true,
      currentTime: 10,
      duration: 180,
      targetAt: 10 + DRIFT_S + 2,
      now: 20_000,
      lastSeekAt: 0,
    };
    expect(shouldDriftSeek(base)).toBe(true);
    expect(shouldDriftSeek({ ...base, ended: true })).toBe(false);
    expect(shouldDriftSeek({ ...base, playerState: 0 })).toBe(false);
    expect(shouldDriftSeek({ ...base, playerState: 3 })).toBe(false);
    expect(shouldDriftSeek({ ...base, targetAt: 185 })).toBe(false);
    expect(shouldDriftSeek({ ...base, lastSeekAt: base.now - SEEK_COOLDOWN_MS + 100 })).toBe(false);
    expect(shouldDriftSeek({ ...base, targetAt: 12 })).toBe(false);
  });

  test("effective volume mutes cleanly at 0% or when master mute is on", () => {
    expect(effectiveJukeboxAudio({ volume: 0.6, jukeboxVolume: 0.5, muted: false })).toEqual({ volume: 30, muted: false });
    expect(effectiveJukeboxAudio({ volume: 0.6, jukeboxVolume: 0, muted: false })).toEqual({ volume: 0, muted: true });
    expect(effectiveJukeboxAudio({ volume: 0, jukeboxVolume: 0.8, muted: false })).toEqual({ volume: 0, muted: true });
    expect(effectiveJukeboxAudio({ volume: 0.6, jukeboxVolume: 0.5, muted: true })).toEqual({ volume: 0, muted: true });
  });
});
