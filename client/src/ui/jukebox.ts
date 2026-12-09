// Jukebox: a YouTube video the whole room hears together. A small panel shows when opened from the
// lobby, when a song plays with "Jukebox popup" enabled, or when YouTube consent is needed. The host
// plays a link, pauses, resumes or stops it. Everyone hears it at master volume × jukebox volume.
// The YouTube iframe lives permanently inside one container on document.body (never reparented in the
// DOM, because moving an iframe reloads it and severs the YT IFrame API postMessage channel).

import type { AppCtx } from "../ctx";
import { music } from "../music";
import { prefs } from "../prefs";
import type { JukeboxState } from "../protocol";
import type { AppState } from "../state";
import { local } from "../storage";
import { JUKEBOX_VIDEO_KEY } from "../storage-keys";
import { onYouTubeAllowed, setYouTubeAllowed, youtubeAllowed } from "../youtube-consent";
import { h } from "./dom";
import { icon } from "./icons";
import {
  classifyJukeboxUpdate,
  DRIFT_S,
  effectiveJukeboxAudio,
  parseYouTubeId,
  shouldDriftSeek,
  type JukeboxTransition,
} from "./jukebox-sync";

export { parseYouTubeId };

const API_SRC = "https://www.youtube.com/iframe_api";
/** Seconds to wait for the player to report ready before the jukebox is marked unavailable. */
const PLAYER_READY_MS = 15000;
/** YouTube player states that mean "not playing yet": unstarted, paused, cued (excludes 0 = ENDED). */
const NOT_PLAYING = new Set([-1, 2, 5]);
/** Shown in the jukebox panel until the player allows YouTube. */
const YOUTUBE_PROMPT =
  "This room plays music from YouTube. Turning it on loads YouTube's player, which receives your IP address and may store cookies. If you're under 16, ask a parent or guardian first.";

interface YtPlayer {
  cueVideoById(id: string, start: number): void;
  loadVideoById(id: string, start: number): void;
  playVideo(): void;
  pauseVideo(): void;
  seekTo(seconds: number, allowAhead: boolean): void;
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  setVolume(volume: number): void;
  mute(): void;
  unMute(): void;
  isMuted(): boolean;
  destroy(): void;
}

interface YtApi {
  Player: new (
    el: HTMLElement,
    options: {
      width: string;
      height: string;
      host: string;
      playerVars: { origin: string; enablejsapi?: number; playsinline?: number };
      events: { onReady: () => void; onError: () => void; onStateChange: (e: { data: number }) => void };
    },
  ) => YtPlayer;
}

const ytWindow = window as unknown as { YT?: YtApi; onYouTubeIframeAPIReady?: () => void };

let apiLoad: Promise<YtApi> | null = null;

/** The YouTube IFrame API, loaded once. A failed load is retried on the next use. */
function loadApi(): Promise<YtApi> {
  if (apiLoad !== null) return apiLoad;
  const { promise, resolve, reject } = Promise.withResolvers<YtApi>();
  apiLoad = promise;
  ytWindow.onYouTubeIframeAPIReady = () => {
    if (ytWindow.YT) resolve(ytWindow.YT);
  };
  const script: HTMLScriptElement = h("script", {
    src: API_SRC,
    onerror: () => {
      script.remove();
      apiLoad = null;
      reject(new Error("The video player could not load."));
    },
  });
  document.head.append(script);
  return promise;
}

function isHost(state: AppState): boolean {
  const room = state.room;
  return room !== null && room.quick === null && room.players.some((p) => p.id === state.myId && p.host);
}

/** Whether the video's picture is shown at 16:9 (the "Show video" choice). Off by default; remembered on this device. */
function readLarge(): boolean {
  try {
    return local.getItem(JUKEBOX_VIDEO_KEY) === "1";
  } catch {
    return false;
  }
}

function writeLarge(large: boolean): void {
  try {
    local.setItem(JUKEBOX_VIDEO_KEY, large ? "1" : "0");
  } catch {
    // Storage blocked: the choice simply resets on the next visit.
  }
}

let togglePanelImpl: (() => void) | null = null;

/** Toggle the floating jukebox panel from the lobby header (lets players adjust volume or control playback anytime). */
export function toggleJukeboxPanel(): void {
  togglePanelImpl?.();
}

/** Mounts the jukebox panel on the page and keeps the player in step with the room. */
export function mountJukebox(ctx: AppCtx): void {
  let player: YtPlayer | null = null;
  let playerBuild: Promise<YtPlayer> | null = null;
  /** Bumped when the player is dropped, so a build that finishes late is discarded. */
  let buildGen = 0;
  /** The video the player has loaded, so a new one is loaded only when it changes. */
  let loadedId: string | null = null;
  let current: JukeboxState | null = null;
  /** performance.now() when `current` arrived: the room's position is advanced by the time since. */
  let heardAt = 0;
  /** True once the current track finished playing (YT ENDED or room clock past duration); prevents lobby replay loops. */
  let ended = false;
  /** Timestamp of the last drift seek, to avoid seek/keyframe ping-pong. */
  let lastSeekAt = 0;
  /** The player could not load: the panel says so, and the room's music is not silenced for it. */
  let unavailable = false;
  /** The video's picture is shown at 16:9 (the "Show video" choice); otherwise the player runs hidden. */
  let large = readLarge();
  /** The player's YouTube state: -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued. */
  let playerState = -1;
  /** Explicit open/close override from the lobby Jukebox button or panel Close button; null follows prefs.jukeboxPopup. */
  let panelOverride: boolean | null = null;
  /** Tracks which room code the override belongs to, so leaving or changing rooms resets it. */
  let lastRoomCode: string | null = null;

  // Permanent container on document.body: the iframe NEVER moves between DOM parents, so toggling video
  // or opening/closing the panel never reloads the iframe or breaks YT.Player postMessage volume control.
  const audioHost = h("div", { class: "jukebox-audio-host", "aria-hidden": "true" });
  const playerMount = h("div", { class: "jukebox-screen" });
  audioHost.append(playerMount);

  const videoSlot = h("div", { class: "jukebox-slot", hidden: true });
  const title = h("strong", { class: "jukebox-title" });
  const by = h("p", { class: "jukebox-by", hidden: true });
  const note = h("p", { class: "jukebox-note", hidden: true }, "The video player could not load, so the jukebox is silent.");
  const stateChip = h("span", { class: "chip", role: "status", "aria-live": "polite" });
  const sizeBtn = h("button", {
    type: "button",
    class: "jukebox-size",
    onclick: () => {
      large = !large;
      writeLarge(large);
      render(ctx.store.state);
    },
  });
  const closeBtn = h(
    "button",
    {
      type: "button",
      class: "icon quiet jukebox-close",
      "aria-label": "Hide jukebox panel",
      title: "Hide jukebox panel (audio keeps playing)",
      onclick: () => {
        panelOverride = false;
        render(ctx.store.state);
      },
    },
    icon("x", 18),
  );
  const tapBtn = h(
    "button",
    {
      type: "button",
      class: "jukebox-tap",
      hidden: true,
      onclick: () => {
        if (!ended) {
          applyVolume();
          player?.playVideo();
        }
      },
    },
    icon("play", 18),
    "Tap to play",
  );

  function roomPositionNow(): number {
    if (current === null) return 0;
    return current.position + (current.playing ? Math.max(0, (performance.now() - heardAt) / 1000) : 0);
  }

  function syncMusic(): void {
    const active = current?.playing === true && !ended && !unavailable && youtubeAllowed();
    music.setJukebox(active);
  }

  function applyVolume(): void {
    const p = prefs.value;
    const pct = Math.round(p.jukeboxVolume * 100);
    if (volume.value !== String(pct)) volume.value = String(pct);
    volumeOut.textContent = `${pct}%`;
    if (player === null) return;
    const { volume: effective, muted } = effectiveJukeboxAudio(p);
    try {
      if (muted) {
        player.setVolume(0);
        player.mute();
      } else {
        player.unMute();
        player.setVolume(effective);
      }
    } catch {
      // Player not ready yet; volume will be re-applied on the next state change.
    }
  }

  /** Aligns the permanent iframe host over the panel's 16:9 slot when video is visible, or clips it to 0x0. */
  function syncVideoHost(): void {
    const visible = !panel.hidden && !videoSlot.hidden;
    audioHost.classList.toggle("is-visible", visible);
    audioHost.setAttribute("aria-hidden", String(!visible));
    playerMount.toggleAttribute("inert", !visible);
    if (!visible) {
      audioHost.style.left = "";
      audioHost.style.top = "";
      audioHost.style.width = "";
      audioHost.style.height = "";
      return;
    }
    const r = videoSlot.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    audioHost.style.left = `${r.left}px`;
    audioHost.style.top = `${r.top}px`;
    audioHost.style.width = `${r.width}px`;
    audioHost.style.height = `${r.height}px`;
  }

  /** Creates the player once the API has loaded; it applies the room's state when ready. A load that fails, or a
   *  player that never reports ready, makes the jukebox unavailable until a later attempt succeeds. */
  function ensurePlayer(): void {
    if (playerBuild !== null || !youtubeAllowed()) return;
    const { promise, resolve, reject } = Promise.withResolvers<YtPlayer>();
    playerBuild = promise;
    const gen = buildGen;
    const readyTimer = setTimeout(() => reject(new Error("The video player did not start.")), PLAYER_READY_MS);
    loadApi().then((yt) => {
      if (gen !== buildGen) return;
      try {
        const target = h("div");
        playerMount.replaceChildren(target);
        const created = new yt.Player(target, {
          width: "100%",
          height: "100%",
          host: "https://www.youtube-nocookie.com",
          playerVars: { origin: location.origin, enablejsapi: 1, playsinline: 1 },
          events: {
            onReady: () => resolve(created),
            // removed, private or not embeddable: like the original, ask for another song
            onError: () => ctx.toast("The jukebox could not play this video. Try another one.", "error"),
            onStateChange: (e) => {
              playerState = e.data;
              if (e.data === 0) {
                // Track finished: never loop/restart on subsequent lobby broadcasts, and release game music.
                ended = true;
                syncMusic();
                if (isHost(ctx.store.state) && current?.playing === true && current.video === loadedId) {
                  ctx.send({ t: "jukebox", action: "stop" });
                }
              } else if (e.data === 1) {
                // Re-apply volume once playback actually begins (YouTube can reset volume on loadVideoById).
                applyVolume();
                // Guard late-joiners when a room's track ended long ago and YouTube restarted from 0:00.
                const dur = player?.getDuration?.() ?? 0;
                const at = roomPositionNow();
                if (dur > 0 && at >= dur - 0.5 && current?.playing === true) {
                  ended = true;
                  player?.pauseVideo();
                  syncMusic();
                }
              } else if (e.data === 3 || e.data === 5) {
                applyVolume();
              }
              render(ctx.store.state);
            },
          },
        });
      } catch (err) {
        reject(err);
      }
    }, reject);
    promise.then(
      (p) => {
        clearTimeout(readyTimer);
        if (gen !== buildGen) {
          p.destroy();
          return;
        }
        player = p;
        unavailable = false;
        applyVolume();
        apply("load");
      },
      () => {
        clearTimeout(readyTimer);
        if (gen !== buildGen) return;
        playerBuild = null;
        playerMount.replaceChildren();
        unavailable = true;
        syncMusic();
        render(ctx.store.state);
      },
    );
  }

  /** Removes the player and forgets its build, so nothing from YouTube stays loaded once it is refused. */
  function dropPlayer(): void {
    buildGen++;
    player?.destroy();
    player = null;
    playerBuild = null;
    loadedId = null;
    playerState = -1;
    ended = false;
    unavailable = false;
    playerMount.replaceChildren();
  }

  /** Brings the player in line with the room's jukebox without interrupting smooth playback on 1s lobby polls. */
  function apply(transition: JukeboxTransition): void {
    if (player === null) return;
    const jb = current;
    if (jb === null || transition === "stop") {
      loadedId = null;
      ended = false;
      player.pauseVideo();
      return;
    }
    const at = roomPositionNow();
    if (jb.video !== loadedId || transition === "load" || transition === "restart") {
      loadedId = jb.video;
      ended = false;
      lastSeekAt = performance.now();
      if (jb.playing) player.loadVideoById(jb.video, Math.max(0, at));
      else player.cueVideoById(jb.video, Math.max(0, at));
      applyVolume();
      return;
    }
    if (transition === "toggle") {
      const dur = player.getDuration?.() ?? 0;
      if (jb.playing) {
        if (dur > 0 && at >= dur - 0.5) {
          ended = true;
          player.pauseVideo();
          syncMusic();
          return;
        }
        ended = false;
        if (Math.abs(player.getCurrentTime() - at) > DRIFT_S) {
          lastSeekAt = performance.now();
          player.seekTo(Math.max(0, at), true);
        }
        applyVolume();
        player.playVideo();
      } else {
        player.pauseVideo();
      }
      return;
    }
    // Routine lobby room update ("sync"): never interrupt buffering, never restart ended videos, and
    // only resync genuine drift past DRIFT_S with a cooldown.
    if (
      shouldDriftSeek({
        playerState,
        ended,
        playing: jb.playing,
        currentTime: player.getCurrentTime(),
        duration: player.getDuration?.() ?? 0,
        targetAt: at,
        now: performance.now(),
        lastSeekAt,
      })
    ) {
      lastSeekAt = performance.now();
      player.seekTo(Math.max(0, at), true);
    }
  }

  // A click or key press is a gesture: the browser lets the player start then, so a playing room's video starts.
  function onGesture(): void {
    if (player !== null && current?.playing === true && !ended && NOT_PLAYING.has(playerState)) {
      applyVolume();
      player.playVideo();
    }
  }
  document.addEventListener("pointerdown", onGesture, true);
  document.addEventListener("keydown", onGesture, true);

  function playLink(): void {
    const id = parseYouTubeId(urlInput.value);
    if (id === null) {
      ctx.toast("Paste a YouTube video link.", "error");
      return;
    }
    ctx.send({ t: "jukebox", action: "play", video: id });
    urlInput.value = "";
  }

  const urlInput = h("input", {
    type: "url",
    class: "jukebox-url",
    placeholder: "YouTube link",
    "aria-label": "YouTube link",
    autocomplete: "off",
    spellcheck: "false",
    maxlength: 200,
    onkeydown: (e: Event) => {
      if (e instanceof KeyboardEvent && e.key === "Enter") playLink();
    },
  });
  const toggleBtn = h("button", {
    type: "button",
    onclick: () => ctx.send({ t: "jukebox", action: current?.playing ? "pause" : "resume" }),
  });
  const stopBtn = h(
    "button",
    { type: "button", onclick: () => ctx.send({ t: "jukebox", action: "stop" }) },
    icon("square", 18),
    "Stop",
  );
  const transportRow = h("div", { class: "jukebox-transport" }, toggleBtn, stopBtn);
  const hostRow = h(
    "div",
    { class: "jukebox-host" },
    h("div", { class: "jukebox-add" }, urlInput, h("button", { type: "button", onclick: playLink }, icon("play", 18), "Play")),
    transportRow,
  );
  const onVolumeInput = (): void => {
    prefs.set({ jukeboxVolume: Number(volume.value) / 100 });
  };
  const volumeOut = h("output", { class: "jukebox-vol-val num" }, `${Math.round(prefs.value.jukeboxVolume * 100)}%`);
  const volume = h("input", {
    type: "range",
    min: 0,
    max: 100,
    step: 1,
    "aria-label": "jukebox volume",
    value: String(Math.round(prefs.value.jukeboxVolume * 100)),
    oninput: onVolumeInput,
    onchange: onVolumeInput,
  });
  const topRow = h(
    "div",
    { class: "jukebox-top" },
    h("div", { class: "jukebox-info" }, title, by, h("div", { class: "jukebox-meta" }, stateChip, sizeBtn)),
    closeBtn,
    videoSlot,
    note,
  );
  const consentBtn = h("button", { type: "button", onclick: () => setYouTubeAllowed(true) }, icon("play", 18), "Allow YouTube");
  const consent = h("div", { class: "jukebox-consent" }, h("p", { class: "jukebox-note" }, YOUTUBE_PROMPT), consentBtn);
  const panel = h(
    "section",
    { class: "jukebox", "aria-label": "Jukebox", hidden: true },
    topRow,
    consent,
    tapBtn,
    hostRow,
    h("label", { class: "jukebox-volume" }, h("span", { title: "Volume" }, icon("volume-2", 18)), volume, volumeOut),
  );

  function render(state: AppState): void {
    const room = state.room;
    const jb = room?.jukebox ?? null;
    const inCustomRoom = room !== null && room.quick === null;
    const allowed = youtubeAllowed();
    // Auto-show when consent is needed for an active track, when opted into jukeboxPopup, or when manually opened.
    const defaultShow = jb !== null && (prefs.value.jukeboxPopup || !allowed);
    const showPanel = inCustomRoom && (panelOverride !== null ? panelOverride : defaultShow);
    panel.hidden = !showPanel;

    const showVideo = showPanel && jb !== null && large && !unavailable && allowed;
    videoSlot.hidden = !showVideo;
    playerMount.hidden = unavailable || !allowed;
    consent.hidden = allowed || (jb === null && panelOverride !== true);
    if (!showPanel) {
      syncVideoHost();
      return;
    }

    title.textContent = jb !== null ? jb.title : "Jukebox";
    const suggests = jb !== null ? state.chat.filter((line) => line.suggest?.video === jb.video) : [];
    const suggester = suggests.length > 0 ? suggests[suggests.length - 1].name : null;
    by.hidden = suggester === null;
    by.textContent = suggester === null ? "" : `suggested by ${suggester}`;
    const silent = !allowed || unavailable;
    if (jb === null) {
      stateChip.replaceChildren(icon("music", 14), allowed ? "Idle" : "Off until allowed");
      stateChip.className = "chip";
    } else {
      const label = !allowed ? "Off until allowed" : unavailable ? "Unavailable" : ended ? "Ended" : jb.playing ? "Playing" : "Paused";
      const glyph = silent ? "triangle-alert" : ended ? "square" : jb.playing ? "play" : "pause";
      stateChip.replaceChildren(icon(glyph, 14), label);
      stateChip.className = jb.playing && !ended && !unavailable && allowed ? "chip ink" : "chip";
    }
    panel.classList.toggle("is-large", showVideo);
    panel.dataset.playerState = String(playerState);
    sizeBtn.textContent = large ? "Hide video" : "Show video";
    sizeBtn.hidden = !allowed || jb === null;
    note.hidden = !unavailable || jb === null;
    tapBtn.hidden = unavailable || !allowed || jb === null || ended || !jb.playing || !NOT_PLAYING.has(playerState);
    toggleBtn.replaceChildren(icon(jb?.playing ? "pause" : "play", 18), jb?.playing ? "Pause" : "Resume");
    transportRow.hidden = jb === null;
    hostRow.hidden = !isHost(state);
    requestAnimationFrame(syncVideoHost);
  }

  togglePanelImpl = () => {
    const st = ctx.store.state;
    if (st.room === null || st.room.quick !== null) return;
    panelOverride = panel.hidden;
    render(st);
  };

  document.body.append(audioHost, panel);
  const slotObserver = new ResizeObserver(syncVideoHost);
  slotObserver.observe(panel);
  slotObserver.observe(videoSlot);
  window.addEventListener("resize", syncVideoHost);

  prefs.subscribe((next, prev) => {
    if (next.jukeboxPopup !== prev.jukeboxPopup) panelOverride = null;
    applyVolume();
    render(ctx.store.state);
  });
  onYouTubeAllowed((on) => {
    if (!on) dropPlayer();
    else if (current !== null) ensurePlayer();
    apply(current === null ? "stop" : "load");
    syncMusic();
    render(ctx.store.state);
  });
  ctx.store.subscribe((next, prev) => {
    const roomCode = next.room?.code ?? null;
    if (roomCode !== lastRoomCode) {
      lastRoomCode = roomCode;
      panelOverride = null;
    }
    const jb = next.room?.jukebox ?? null;
    if (jb !== (prev.room?.jukebox ?? null)) {
      const now = performance.now();
      const transition = classifyJukeboxUpdate(current, heardAt, jb, now);
      if (transition === "stop") {
        current = null;
        heardAt = now;
        ended = false;
        unavailable = false;
        apply("stop");
        syncMusic();
      } else if (transition === "load" || transition === "restart") {
        current = jb;
        heardAt = now;
        ended = false;
        if (prefs.value.jukeboxPopup) panelOverride = null;
        ensurePlayer();
        apply(transition);
        syncMusic();
      } else if (transition === "toggle") {
        current = jb;
        heardAt = now;
        ensurePlayer();
        apply("toggle");
        syncMusic();
      } else if (transition === "sync" && jb !== null) {
        // Routine 1-second lobby room broadcast or oEmbed title update: keep clock fresh without
        // restarting playback or re-triggering an already-finished video.
        current = jb;
        heardAt = now;
        if (player === null && !ended) ensurePlayer();
        apply("sync");
      }
    }
    if (next.room !== prev.room || next.myId !== prev.myId || next.chat !== prev.chat) render(next);
  });
  render(ctx.store.state);
}
