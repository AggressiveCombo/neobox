// Which clip plays for each sound, and how loud each clip is mastered. Kept apart from audio.ts (no imports, so
// the loudness check in client/qa/sfx-loudness.mjs can read it without a browser).

import type { UiSound } from "./audio";

/** An engine sound kind (docs/CLIENT-API.md sound kinds) or an interface sound. */
export type SoundKey = number | UiSound;

/** Interface sounds sit well under the game effects. */
export const UI_LEVEL = 0.5;
/** Hover ticks play under the other interface sounds: they fire far more often. */
export const HOVER_LEVEL = 0.4;

/** Background music level per track, relative to the music volume (music.ts). The match music leaves room for the effects. */
export const MUSIC_LEVEL = { menu: 0.4, match: 0.35 };

/**
 * Game cues beyond the sim's own sound kinds: 5 and 21-30 arrive in the frame (wasm frame.rs, read off the state),
 * 31 and up are played by this client from the drawn scene (audio.ts).
 */
export const SOUND = {
  pushEmpty: 5,
  hurt: 21,
  grab: 22,
  throw: 23,
  turret: 24,
  bounce: 25,
  dash: 26,
  checkpoint: 27,
  finish: 28,
  capture: 29,
  captured: 30,
  go: 31,
  kill: 32,
  roundWin: 33,
  roundLose: 34,
  roundDraw: 35,
  lastLife: 36,
} as const;

/** The clip for each key, a file name in client/public/sfx (without `.mp3`); no two actions share a clip. */
export const CLIPS: Partial<Record<SoundKey, string>> = {
  1: "jump", // jump
  2: "air-jump", // air jump
  3: "push-hit", // push hit
  4: "push-miss", // push miss
  6: "impact", // impact
  7: "impact-plate", // impact on a no-jump body
  8: "freeze", // freeze
  9: "spawn", // spawn
  10: "tick", // countdown tick (also the post-game point tick)
  11: "death", // death
  12: "impact-body", // body impact
  13: "bat-swing", // bat swing
  14: "bat-hit", // bat hit
  15: "rocket-charge", // rocket aim (a loop)
  16: "rocket-fire", // rocket fire
  17: "explosion", // explosion
  18: "parachute", // parachute
  19: "ghost", // ghost trail (quiet)
  20: "fanfare", // fanfare (game over, level up)
  [SOUND.pushEmpty]: "push-empty",
  [SOUND.hurt]: "hurt",
  [SOUND.grab]: "grab",
  [SOUND.throw]: "throw",
  [SOUND.turret]: "turret",
  [SOUND.bounce]: "bounce",
  [SOUND.dash]: "dash",
  [SOUND.checkpoint]: "checkpoint",
  [SOUND.finish]: "finish",
  [SOUND.capture]: "capture",
  [SOUND.captured]: "captured",
  [SOUND.go]: "go",
  [SOUND.kill]: "kill",
  [SOUND.roundWin]: "round-win",
  [SOUND.roundLose]: "round-lose",
  [SOUND.roundDraw]: "round-draw",
  [SOUND.lastLife]: "last-life",
  join: "join",
  leave: "leave",
  starting: "starting",
  notify: "notify",
  hover: "hover",
  scroll: "scroll",
  slider: "slider",
  click: "click",
  tab: "tab",
  toggle: "toggle",
  open: "open",
  close: "close",
  error: "error",
  win: "victory",
  lose: "defeat",
  chat: "chat",
};

/**
 * Mastering gain in dB per key, on top of the clip's own level: each clip is brought to its loudness class
 * (targets and tolerance in client/qa/sfx-loudness.mjs). Keys absent here play at 0 dB.
 */
export const CLIP_GAIN_DB: Partial<Record<SoundKey, number>> = {
  1: -11.0,
  2: -11.2,
  3: -3.9,
  4: -7.1,
  6: 0.6,
  7: 0.3,
  8: -3.5,
  9: -7.6,
  10: -7.8,
  11: 8.7,
  12: 5.2,
  13: -10.9,
  14: -4.2,
  15: -5.9,
  16: 5.5,
  17: 2.3,
  18: -1.4,
  19: -17.4,
  20: -5.2,
  [SOUND.pushEmpty]: -0.2,
  [SOUND.hurt]: -5.8,
  [SOUND.grab]: -6.1,
  [SOUND.throw]: -11.3,
  [SOUND.turret]: -5.6,
  [SOUND.bounce]: -8.1,
  [SOUND.dash]: -12.0,
  [SOUND.checkpoint]: -9.5,
  [SOUND.finish]: -6.7,
  [SOUND.capture]: -12.6,
  [SOUND.captured]: -9.7,
  [SOUND.go]: -6.6,
  [SOUND.kill]: -6.8,
  [SOUND.roundWin]: -9.7,
  [SOUND.roundLose]: -11.2,
  [SOUND.roundDraw]: -9.9,
  [SOUND.lastLife]: -10.7,
  join: -8.9,
  leave: -9.4,
  starting: -9.3,
  notify: -10.0,
  hover: -0.6,
  scroll: -1.4,
  slider: 2.4,
  click: -2.1,
  tab: -3.1,
  toggle: -1.8,
  open: -6.2,
  close: -6.2,
  error: -4.2,
  win: -0.5,
  lose: -3.0,
  chat: -1.6,
};
