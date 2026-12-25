import { describe, expect, test } from "bun:test";
import { classifyJukeboxUpdate, DRIFT_S, effectiveJukeboxAudio, resumePoint } from "./jukebox-sync";

describe("jukebox sync transitions", () => {
  const song = { video: "dQw4w9WgXcQ", title: "Track", playing: true, position: 12.0, play: 1 };

  test("a room update about the playing song leaves it alone, however late it arrives", () => {
    expect(classifyJukeboxUpdate(song, { ...song, position: 13.0 })).toBe("sync");
    expect(classifyJukeboxUpdate(song, { ...song, position: 12.1 })).toBe("sync");
    expect(classifyJukeboxUpdate(song, { ...song, title: "Its real title" })).toBe("sync");
  });

  test("the host starting a song loads it, the same video too", () => {
    expect(classifyJukeboxUpdate(null, song)).toBe("load");
    expect(classifyJukeboxUpdate(song, { ...song, position: 0, play: 2 })).toBe("load");
    expect(classifyJukeboxUpdate(song, { ...song, video: "bbbbbbbbbbb", position: 0, play: 2 })).toBe("load");
  });

  test("play/pause toggle and stop classify distinctly", () => {
    expect(classifyJukeboxUpdate(song, { ...song, playing: false })).toBe("toggle");
    expect(classifyJukeboxUpdate(song, null)).toBe("stop");
    expect(classifyJukeboxUpdate(null, null)).toBe("none");
  });

  test("a song goes on where it is unless the room is well away from there", () => {
    expect(resumePoint(60, 60 + DRIFT_S, 180)).toBe(60);
    expect(resumePoint(60, 70, 180)).toBe(70);
    // the length is unknown until the song sounds
    expect(resumePoint(0, 70, 0)).toBe(70);
  });

  test("the room's place wraps with the loop", () => {
    // over at the end of its third round, on time and 20 seconds late
    expect(resumePoint(0, 3 * 180 + 1, 180)).toBe(0);
    expect(resumePoint(0, 3 * 180 - 1, 180)).toBe(0);
    expect(resumePoint(0, 3 * 180 + 20, 180)).toBe(20);
    // joined in the third round
    expect(resumePoint(180, 2 * 180 + 50, 180)).toBe(50);
  });

  test("effective volume mutes cleanly at 0% or when master mute is on", () => {
    expect(effectiveJukeboxAudio({ volume: 0.6, jukeboxVolume: 0.5, muted: false })).toEqual({ volume: 30, muted: false });
    expect(effectiveJukeboxAudio({ volume: 0.6, jukeboxVolume: 0, muted: false })).toEqual({ volume: 0, muted: true });
    expect(effectiveJukeboxAudio({ volume: 0, jukeboxVolume: 0.8, muted: false })).toEqual({ volume: 0, muted: true });
    expect(effectiveJukeboxAudio({ volume: 0.6, jukeboxVolume: 0.5, muted: true })).toEqual({ volume: 0, muted: true });
  });
});
