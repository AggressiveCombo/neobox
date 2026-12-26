// One-shot sound effects. Engine sounds (docs/CLIENT-API.md sound kinds) and interface
// sounds share one path: short clips cut from CC0 recordings (client/public/sfx, see CREDITS.md)
// decoded once and played through WebAudio. Each action has one sound, so a player learns it.

import type { Scene } from "./frame";
import { prefs } from "./prefs";
import { fetchPrecached } from "./precached";
import { HttpError } from "./http-error";
import { music } from "./music";
import { TEAM_BLUE, TEAM_RED, isTeamMode, type RoomState } from "./protocol";
import { CLIPS, CLIP_GAIN_DB, HOVER_LEVEL, SOUND, UI_LEVEL, type SoundKey } from "./sfx-levels";

/** Interface sound names; the screens never play sounds themselves, the global hooks do (installUiSounds). */
export type UiSound =
  | "hover"
  | "scroll"
  | "slider"
  | "click"
  | "tab"
  | "toggle"
  | "open"
  | "close"
  | "error"
  | "win"
  | "lose"
  | "chat"
  | "join"
  | "leave"
  | "starting"
  | "notify";

/** An engine sound kind (docs/CLIENT-API.md) or an interface sound. */
type Key = SoundKey;

/** Caption text for each engine sound kind, shown when captions are on (the sound's visual twin for players who cannot hear it). */
const CAPTIONS: Partial<Record<number, string>> = {
  1: "Jump",
  2: "Air jump",
  3: "Push hit",
  4: "Push",
  6: "Impact",
  7: "Impact (no jump)",
  8: "Freeze",
  9: "Spawn",
  10: "Tick",
  11: "Death",
  12: "Body impact",
  13: "Bat swing",
  14: "Bat hit",
  15: "Rocket charging",
  16: "Rocket fired",
  17: "Explosion",
  18: "Parachute",
  19: "Ghost",
  20: "Fanfare",
  [SOUND.pushEmpty]: "Out of stamina",
  [SOUND.hurt]: "You were hit",
  [SOUND.grab]: "Grab",
  [SOUND.throw]: "Throw",
  [SOUND.turret]: "Turret fired",
  [SOUND.bounce]: "Bounce",
  [SOUND.dash]: "Dash",
  [SOUND.checkpoint]: "Checkpoint",
  [SOUND.finish]: "Finish",
  [SOUND.capture]: "Point being taken",
  [SOUND.captured]: "Point taken",
  [SOUND.go]: "Go",
  [SOUND.kill]: "You got a kill",
  [SOUND.roundWin]: "Round won",
  [SOUND.roundLose]: "Round lost",
  [SOUND.roundDraw]: "Round drawn",
  [SOUND.lastLife]: "Last life",
};

/** Caption text for the interface cues that tell the player something: the match-end jingles, the lobby and messages. */
const UI_CAPTIONS: Partial<Record<UiSound, string>> = {
  win: "Victory fanfare",
  lose: "Defeat",
  join: "Player joined",
  leave: "Player left",
  starting: "Match starting",
  notify: "Notification",
};

/** Interface sounds that are news to the player rather than feedback on a click: they also follow the effects volume. */
const NEWS: Partial<Record<UiSound, true>> = { join: true, leave: true, starting: true, notify: true };

/** Sim cues only the player they happen to hears. */
const OWN_ONLY: ReadonlySet<number> = new Set([SOUND.pushEmpty, SOUND.hurt, SOUND.checkpoint, SOUND.finish]);

/** Other players' sounds play under the local player's own. */
const OTHERS_LEVEL = 0.6;
/** The local player's moments the match music steps back for: death, last life, the round's and the game's end. */
const DIPS: ReadonlySet<number> = new Set([11, 20, SOUND.finish, SOUND.roundWin, SOUND.roundLose, SOUND.roundDraw, SOUND.lastLife]);

/** Things and bodies hitting each other: a light touch is duller than a hard hit, not only quieter. */
const STRUCK: ReadonlySet<number> = new Set([6, 7, 12]);
/** Touches below this volume are not heard under anything else, so they are no sound: no caption either. */
const FAINT = 0.04;

/** QA hook (like __qaClip): the sounds asked for this session (engine kinds, interface names), and the kinds that got a caption. The game never reads it. */
const qaSounds = { emitted: new Set<number>(), captioned: new Set<number>(), ui: new Set<UiSound>() };
Object.assign(globalThis, { __qaSounds: qaSounds });

/** Every distinct file, loaded once. */
const FILES = [...new Set(Object.values(CLIPS).filter((clip): clip is string => clip !== undefined))];

/** A repeat of one key sooner than this is dropped (a burst of ticks reads as noise), unless it is LOUDER times as loud. */
const MIN_GAP_MS = 35;
const LOUDER = 1.5;
/** Longer gaps for what many bodies or players set off at once, or what repeats all match. */
const GAP_MS: Partial<Record<Key, number>> = {
  6: 80,
  7: 80,
  12: 80,
  // a ghost asks 20 times a second; at this gap the swells of its clip overlap into one breath
  19: 380,
  [SOUND.pushEmpty]: 300,
  [SOUND.hurt]: 500,
  [SOUND.grab]: 150,
  [SOUND.throw]: 100,
  [SOUND.turret]: 150,
  [SOUND.bounce]: 120,
  [SOUND.dash]: 150,
  [SOUND.checkpoint]: 200,
  [SOUND.finish]: 1000,
  [SOUND.capture]: 400,
  [SOUND.captured]: 500,
  [SOUND.go]: 1000,
  [SOUND.kill]: 200,
  // a rollback can take a round's end back and predict it again
  [SOUND.roundWin]: 2000,
  [SOUND.roundLose]: 2000,
  [SOUND.roundDraw]: 2000,
  [SOUND.lastLife]: 2000,
  join: 1500,
  leave: 1500,
  starting: 2000,
  notify: 2000,
};
/** Seconds a cue waits so that it follows the death sound of the same moment instead of covering it. */
const DELAY_S: Partial<Record<Key, number>> = {
  [SOUND.roundWin]: 0.35,
  [SOUND.roundLose]: 0.35,
  [SOUND.roundDraw]: 0.35,
  [SOUND.lastLife]: 0.35,
};
/** Scene ticks further apart than this are a jump (a replay seek, a hidden tab), not a change to cue. */
const SEEN_TICKS = 90;
/** On-screen captions for game sounds: how long a caption line stays up. */
const CAPTION_MS = 1600;
/** Sound files fetched at once: one request per file would exhaust the browser's connections under host load. */
const LOAD_CONCURRENCY = 6;
/** A file that fails to fetch or decode is tried this many times before it is given up. */
const LOAD_ATTEMPTS = 2;
/** The first gesture starts the audio device, which takes a moment: sounds asked for within this time wait for it. */
const STARTING_MS = 300;
/** The page first gets this long to start; then the clips load, so the first click already sounds. */
const PRELOAD_DELAY_MS = 1500;

/** Time between two tries at the clips that did not load, ms. */
const RETRY_MS = 5000;

export class Sfx {
  private ctx: AudioContext | null = null;
  private buffers = new Map<string, AudioBuffer>();
  /** Seconds of silence each clip starts with. */
  private leads = new Map<string, number>();
  /** Set when the page starts leaving: pending audio work then rejects by design, not by failure. */
  private leaving = false;
  private loading = false;
  /** Before this (performance.now()) missing clips are not asked for again: in a match every key press is a gesture. */
  private retryAt = 0;
  /** When the audio context was created (performance.now()). */
  private createdAt = -Infinity;
  private lastPlayed = new Map<Key, { at: number; level: number }>();
  /** Silences the engine's scene sounds without touching the saved prefs; interface sounds still play. */
  sceneMuted = false;
  /** Multiplier on engine scene sounds (1 in matches/replays, lower for ambient main-menu replays). */
  sceneScale = 1;
  /** The match state of the last scene drawn: scene() cues what changed since. */
  private seen = { tick: -1, me: -1, intro: -1, roundOver: -1, lives: 0, teamLives: 0 };
  /** Active seamless loop for rocket charging (kind 15) while a player holds the rocket key. */
  private rocketLoop: { src: AudioBufferSourceNode; gain: GainNode; panner: StereoPannerNode | null } | null = null;

  /** Loads the clips before the first gesture. Browsers allow no AudioContext to start until then, but an offline one decodes. */
  preload(): void {
    if (typeof OfflineAudioContext === "function") void this.load(new OfflineAudioContext(1, 1, 48000));
  }

  /** Call from a user gesture: creates the audio context and loads the clips that are not there yet. */
  unlock(): void {
    if (!this.ctx) {
      const w: Window & { webkitAudioContext?: typeof AudioContext } = window;
      const Ctor = window.AudioContext ?? w.webkitAudioContext;
      if (!Ctor) return;
      this.ctx = new Ctor();
      this.createdAt = performance.now();
    }
    void this.load(this.ctx);
    this.ctx.resume().catch((err: unknown) => this.report("Audio could not resume:", err));
  }

  /**
   * Play an engine sound kind at a volume (0..1), panned (-1 left .. 1 right). Repeats of one kind are rate-limited.
   * `own`: the sound is the local player's or nobody's; another player's plays quieter, and some kinds not at all.
   * `away`: how far outside the view it happens, in half views (0 on screen); it fades with the distance.
   */
  play(kind: number, volume: number, pan = 0, own = true, away = 0): void {
    if (this.sceneMuted || (!own && OWN_ONLY.has(kind)) || (STRUCK.has(kind) && volume < FAINT)) return;
    qaSounds.emitted.add(kind);
    const text = CAPTIONS[kind];
    if (text && prefs.value.captions) {
      qaSounds.captioned.add(kind);
      showCaption(text);
    }
    // Kind 15 (rocket charge) runs as a continuous loop via syncRocketCharge() while held.
    if (kind === 15) return;
    const near = (own ? 1 : OTHERS_LEVEL) / (1 + away);
    const level = prefs.value.volume * prefs.value.sfxVolume * this.sceneScale * clamp01(volume) * near;
    if (own && level > 0 && DIPS.has(kind)) music.dip();
    const cutoff = STRUCK.has(kind) ? 600 + 6000 * Math.sqrt(clamp01(volume)) : 0;
    this.trigger(kind, level, OWN_ONLY.has(kind) ? 0 : pan, 1, cutoff);
  }

  /**
   * Cues the frame's sound records do not carry, read off the drawn scene: the start of play, the local player's kills
   * and last life, and how a round went for them.
   */
  scene(scene: Scene): void {
    const seen = this.seen;
    const me = scene.localId;
    let lives = 0;
    let team = 0;
    for (const row of scene.scores) {
      if (row.id !== me) continue;
      lives = row.lives;
      team = row.team;
    }
    const teamLives = team === TEAM_RED ? scene.red : team === TEAM_BLUE ? scene.blue : 0;
    // another match, a jump in time or another followed player: nothing in the first scene is news
    if (seen.me === me && scene.tick >= seen.tick && scene.tick - seen.tick < SEEN_TICKS) {
      if (seen.intro >= 0 && scene.intro < 0) this.play(SOUND.go, 1);
      if (me >= 0) {
        if (seen.roundOver < 0 && scene.roundOver >= 0 && scene.gameOver < 0) this.play(roundCue(scene, me, team), 1);
        // Lives (1): down to one. Lives teams (5): the team's shared lives are used up.
        if ((scene.mode === 1 && lives === 1 && seen.lives > 1) || (scene.mode === 5 && teamLives === 0 && seen.teamLives > 0)) {
          this.play(SOUND.lastLife, 1);
        }
      }
    }
    // confirmed kills: each arrives once
    for (const k of scene.kills) if (k.killer === me && k.victim !== me) this.play(SOUND.kill, 1);
    seen.tick = scene.tick;
    seen.me = me;
    seen.intro = scene.intro;
    seen.roundOver = scene.roundOver;
    seen.lives = lives;
    seen.teamLives = teamLives;
  }

  /** Cues for the lobby's changes: the host started the match, someone joined or left. */
  room(prev: RoomState | null, next: RoomState, me: number | null): void {
    // entering a room is not news about it
    if (prev === null || prev.code !== next.code) return;
    if (next.starting && !prev.starting) this.ui("starting");
    if (next.players.some((p) => p.id !== me && !prev.players.some((q) => q.id === p.id))) this.ui("join");
    else if (prev.players.some((p) => !next.players.some((q) => q.id === p.id))) this.ui("leave");
  }

  /** Keep the rocket-charging hum looping seamlessly for as long as any player holds rocket aim. */
  syncRocketCharge(active: boolean, volume: number, pan = 0): void {
    const ctx = this.ctx;
    const shouldPlay =
      active &&
      !this.sceneMuted &&
      ctx !== null &&
      !prefs.value.muted &&
      ctx.state === "running" &&
      prefs.value.volume * prefs.value.sfxVolume * this.sceneScale * clamp01(volume) > 0;

    if (!shouldPlay) {
      if (this.rocketLoop && ctx) {
        const { src, gain } = this.rocketLoop;
        this.rocketLoop = null;
        const now = ctx.currentTime;
        try {
          gain.gain.cancelScheduledValues(now);
          gain.gain.setValueAtTime(gain.gain.value, now);
          gain.gain.linearRampToValueAtTime(0, now + 0.045);
          src.stop(now + 0.055);
        } catch {
          // Already stopped.
        }
      }
      return;
    }

    const targetGain =
      prefs.value.volume *
      prefs.value.sfxVolume *
      this.sceneScale *
      clamp01(volume) *
      10 ** ((CLIP_GAIN_DB[15] ?? 0) / 20);
    const clampedPan = Math.max(-1, Math.min(1, pan));

    if (this.rocketLoop) {
      const now = ctx.currentTime;
      this.rocketLoop.gain.gain.setTargetAtTime(targetGain, now, 0.025);
      if (this.rocketLoop.panner) this.rocketLoop.panner.pan.setTargetAtTime(clampedPan, now, 0.025);
      return;
    }

    const clip = CLIPS[15];
    const buffer = clip === undefined ? undefined : this.buffers.get(clip);
    if (!buffer) return;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    // Trim past MP3 padding/ramp at start & end so the steady hum loops seamlessly forever.
    const pad = Math.min(0.18, buffer.duration * 0.15);
    if (buffer.duration > pad * 2 + 0.15) {
      src.loopStart = pad;
      src.loopEnd = buffer.duration - pad;
    }
    const gain = ctx.createGain();
    const now = ctx.currentTime;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(targetGain, now + 0.12);
    src.connect(gain);
    let panner: StereoPannerNode | null = null;
    if (ctx.createStereoPanner) {
      panner = ctx.createStereoPanner();
      panner.pan.setValueAtTime(clampedPan, now);
      gain.connect(panner).connect(ctx.destination);
    } else {
      gain.connect(ctx.destination);
    }
    src.start(now, src.loopStart);
    this.rocketLoop = { src, gain, panner };
  }

  /** Stop any continuous looping scene effects (e.g. when a match or replay ends or pauses). */
  stopLoops(): void {
    this.syncRocketCharge(false, 0, 0);
  }

  /** An interface sound, when the "Interface sounds" switch is on. Optional `rate` scales playback pitch. */
  ui(name: UiSound, rate = 1): void {
    qaSounds.ui.add(name);
    const text = UI_CAPTIONS[name];
    if (text && prefs.value.captions) showCaption(text);
    if (!prefs.value.uiSounds) return;
    const isTick = name === "hover" || name === "scroll" || name === "slider";
    const effects = NEWS[name] ? prefs.value.sfxVolume : 1;
    this.trigger(name, prefs.value.volume * UI_LEVEL * (isTick ? HOVER_LEVEL : 1) * effects, 0, rate);
  }

  /** A push hit at the effects volume as it is now, also where no match sound plays: the settings let the player hear the level. */
  previewEffects(): void {
    this.trigger(3, prefs.value.volume * prefs.value.sfxVolume * 0.8, 0);
  }

  /** Short pop for a chat line from another player. */
  chatPop(): void {
    this.ui("chat");
  }

  /** Fetches and decodes every sound file, a few at a time; a file that fails is retried once, and the rest still load. */
  private async load(ctx: BaseAudioContext): Promise<void> {
    if (this.loading || performance.now() < this.retryAt) return;
    this.loading = true;
    // beforeunload comes before a reload or navigation cancels pending fetches, so a load aborted by it is not a failure.
    window.addEventListener("beforeunload", () => (this.leaving = true), { once: true });
    window.addEventListener("pagehide", () => (this.leaving = true), { once: true });
    const pending = FILES.filter((name) => !this.buffers.has(name));
    const failed: unknown[] = [];
    const loadOne = async (name: string): Promise<void> => {
      for (let attempt = 1; ; attempt++) {
        try {
          const res = await fetchPrecached(`/sfx/${name}.mp3`);
          if (!res.ok) throw new HttpError(res.status);
          const buffer = await ctx.decodeAudioData(await res.arrayBuffer());
          this.leads.set(name, leadIn(buffer));
          this.buffers.set(name, buffer);
          return;
        } catch (err) {
          if (attempt === LOAD_ATTEMPTS) {
            failed.push(err);
            return;
          }
        }
      }
    };
    const worker = async (): Promise<void> => {
      for (let name = pending.shift(); name !== undefined; name = pending.shift()) await loadOne(name);
    };
    await Promise.all(Array.from({ length: LOAD_CONCURRENCY }, worker));
    if (failed.length === 0) return;
    // what is missing gets another try on a later gesture
    this.loading = false;
    this.retryAt = performance.now() + RETRY_MS;
    this.report(`Sound effects failed to load (${failed.length} of ${FILES.length}):`, failed[0]);
  }

  /** Logs an audio failure, except one the page causes by leaving: Firefox then rejects pending audio work with "Navigated away from page". */
  private report(what: string, err: unknown): void {
    if (!this.leaving) console.error(what, err);
  }

  /** `cutoff`: a low-pass frequency in Hz, 0 for none. */
  private trigger(key: Key, level: number, pan: number, rate = 1, cutoff = 0): void {
    const ctx = this.ctx;
    const now = performance.now();
    if (!ctx || prefs.value.muted || (ctx.state !== "running" && now - this.createdAt > STARTING_MS)) return;
    const clip = CLIPS[key];
    if (clip === undefined) return;
    const buffer = this.buffers.get(clip);
    if (buffer === undefined) return;
    const last = this.lastPlayed.get(key);
    // a hard hit is heard even right after a faint one
    if (last && now - last.at < (GAP_MS[key] ?? MIN_GAP_MS) && level < last.level * LOUDER) return;
    this.lastPlayed.set(key, { at: now, level });

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = rate;
    const gain = ctx.createGain();
    gain.gain.value = level * 10 ** ((CLIP_GAIN_DB[key] ?? 0) / 20);
    if (cutoff > 0) {
      const filter = ctx.createBiquadFilter();
      filter.frequency.value = cutoff;
      src.connect(filter).connect(gain);
    } else {
      src.connect(gain);
    }
    if (pan !== 0 && ctx.createStereoPanner) {
      const panner = ctx.createStereoPanner();
      panner.pan.value = Math.max(-1, Math.min(1, pan));
      gain.connect(panner).connect(ctx.destination);
    } else {
      gain.connect(ctx.destination);
    }
    src.start(ctx.currentTime + (DELAY_S[key] ?? 0), this.leads.get(clip));
  }
}

/** Seconds before the clip's sound begins. MP3 puts silence there, how much depends on the decoder; playing it would make every sound late. */
function leadIn(buffer: AudioBuffer): number {
  const samples = buffer.getChannelData(0);
  const first = samples.findIndex((v) => Math.abs(v) > 0.003);
  return first < 0 ? 0 : first / buffer.sampleRate;
}

/** How the round just decided went for player `me` of `team`. */
function roundCue(scene: Scene, me: number, team: number): number {
  const teams = isTeamMode(scene.mode);
  const winner = teams ? scene.objectiveTeam : scene.winner;
  if (winner === (teams ? team : me)) return SOUND.roundWin;
  // negative winners are the sim's draws
  return winner >= 0 ? SOUND.roundLose : SOUND.roundDraw;
}

/** Captions line: one at a time, replaced by the next sound. aria-hidden, because screen readers get the game's own text messages. */
let captionEl: HTMLElement | null = null;
let captionTimer = 0;
function showCaption(text: string): void {
  if (captionEl === null) {
    captionEl = document.createElement("div");
    captionEl.className = "sound-captions";
    captionEl.setAttribute("aria-hidden", "true");
    document.body.append(captionEl);
  }
  captionEl.textContent = text;
  captionEl.hidden = false;
  clearTimeout(captionTimer);
  captionTimer = window.setTimeout(() => {
    if (captionEl) captionEl.hidden = true;
  }, CAPTION_MS);
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/** The one audio engine of the page. */
export const sfx = new Sfx();
Object.assign(globalThis, { __qaSfx: sfx });

/** What a hover tick marks: interactive controls that are not already the active selection. */
const HOVERABLE =
  "button:not(:disabled), a[href], summary, select:not(:disabled), [role='tab'], [role='option'], .seg-option, label:has(> input:not(:disabled))";

/** True when clicking this exclusive control is a no-op because it is already selected. */
function isAlreadySelected(el: Element): boolean {
  return (
    el.matches("[role='radio'][aria-checked='true'], [role='tab'][aria-selected='true'], .is-current[aria-pressed='true'], [aria-current='page'], [aria-current='true']") ||
    (el.matches("[aria-current='location']") && el.classList.contains("settings-nav-item"))
  );
}

/** Minimum gap between ticks while dragging a range slider, ms. */
const SLIDER_TICK_MS = 55;

/**
 * Interface sounds for everything that is not a game effect: hovers, buttons, switches, tabs,
 * sliders, selects, disclosures, dialogs opening and closing, error toasts. Delegated, so screens
 * that mount later are covered.
 */
export function installUiSounds(): void {
  window.setTimeout(() => sfx.preload(), PRELOAD_DELAY_MS);
  // A mouse entering a control ticks once; moving inside it, or a touch, does not.
  let hovered: Element | null = null;
  let lastSliderAt = 0;
  let lastSliderVal = "";
  document.addEventListener(
    "pointerover",
    (e) => {
      if (e.pointerType !== "mouse" || !(e.target instanceof Element)) return;
      const el = e.target.closest(HOVERABLE);
      if (el === hovered) return;
      hovered = el;
      if (el !== null && !isAlreadySelected(el)) sfx.ui("hover");
    },
    true,
  );
  document.addEventListener(
    "click",
    (e) => {
      if (!(e.target instanceof Element)) return;
      const hit = e.target.closest(".seg-option, [role='tab'], summary, button, a[href]");
      if (hit === null || isAlreadySelected(hit)) return;
      if (hit.matches(".seg-option, [role='tab']")) sfx.ui("tab");
      else if (hit.matches("summary")) sfx.ui("toggle");
      else sfx.ui("click");
    },
    true,
  );
  document.addEventListener(
    "input",
    (e) => {
      const t = e.target;
      if (!(t instanceof HTMLInputElement) || t.type !== "range") return;
      const now = performance.now();
      if (t.value === lastSliderVal || now - lastSliderAt < SLIDER_TICK_MS) return;
      lastSliderVal = t.value;
      lastSliderAt = now;
      const min = Number(t.min || 0);
      const max = Number(t.max || 100);
      const span = max - min;
      const frac = span > 0 ? clamp01((Number(t.value) - min) / span) : 0.5;
      sfx.unlock();
      sfx.ui("slider", 0.85 + frac * 0.35);
    },
    true,
  );
  document.addEventListener(
    "change",
    (e) => {
      const t = e.target;
      if (t instanceof HTMLInputElement && t.type === "checkbox") sfx.ui("toggle");
      else if (t instanceof HTMLInputElement && t.type === "radio") sfx.ui("tab");
      else if (t instanceof HTMLInputElement && t.type === "color") sfx.ui("click");
      else if (t instanceof HTMLSelectElement) sfx.ui("tab");
    },
    true,
  );
  document.addEventListener(
    "close",
    (e) => {
      if (e.target instanceof HTMLDialogElement && e.target.classList.contains("modal")) sfx.ui("close");
    },
    true,
  );
  const added = new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (!(n instanceof HTMLElement)) continue;
        if (n.matches("dialog.modal")) sfx.ui("open");
        else if (n.matches(".toast-error")) sfx.ui("error");
      }
    }
  });
  // dialogs are appended to the body, toasts to their own host inside it
  added.observe(document.body, { childList: true });
  const toasts = document.getElementById("toasts");
  if (toasts) added.observe(toasts, { childList: true });
}
