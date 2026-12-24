// Jukebox: a YouTube song the whole room hears together, sound only. Nothing of it is ever drawn over the page or the
// game: the player sits in a host clipped to nothing, and its controls are a dialog that opens only from the lobby's
// Jukebox button or the match menu. The host plays a link, pauses, resumes or stops it; everyone hears it at master
// volume × jukebox volume. The iframe is never moved: moving one reloads it and severs the IFrame API's messages.

import type { AppCtx } from "../ctx";
import { music } from "../music";
import { prefs } from "../prefs";
import type { JukeboxState } from "../protocol";
import type { AppState, ChatLine } from "../state";
import { onYouTubeAllowed, setYouTubeAllowed, YOUTUBE_PROMPT, youtubeAllowed, youtubeLegalLinks } from "../youtube-consent";
import { h } from "./dom";
import { icon, type IconName } from "./icons";
import {
  classifyJukeboxUpdate,
  DRIFT_S,
  effectiveJukeboxAudio,
  parseYouTubeId,
  shouldDriftSeek,
  type JukeboxTransition,
} from "./jukebox-sync";
import { openModal } from "./kit";

const API_SRC = "https://www.youtube.com/iframe_api";
/** Seconds to wait for the player to report ready before the jukebox is marked unavailable. */
const PLAYER_READY_MS = 15000;
/** YouTube player states that mean "not playing yet": unstarted, paused, cued (excludes 0 = ENDED). */
const NOT_PLAYING = new Set([-1, 2, 5]);
/** How many different suggestions the dialog lists, newest first. */
const MAX_SUGGESTIONS = 6;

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

let open: (() => void) | null = null;

/** Opens the jukebox dialog: the lobby's Jukebox button and the match menu's. */
export function openJukebox(): void {
  open?.();
}

/** Mounts the player on the page and keeps it in step with the room. */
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
  /** The player could not load: the dialog says so, and the room's music is not silenced for it. */
  let unavailable = false;
  /** The player's YouTube state: -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued. */
  let playerState = -1;
  /** Redraws the open dialog; null while it is closed. */
  let refresh: (() => void) | null = null;
  /** The room whose lobby has said that music is playing, for a player who has not allowed YouTube. */
  let toldRoom: string | null = null;

  const playerMount = h("div", { class: "jukebox-player", "aria-hidden": "true", inert: true });

  function roomPositionNow(): number {
    if (current === null) return 0;
    return current.position + (current.playing ? Math.max(0, (performance.now() - heardAt) / 1000) : 0);
  }

  /** The game's music gives way only while the song can be heard. */
  function syncMusic(): void {
    music.setJukebox(current?.playing === true && !ended && !unavailable && youtubeAllowed());
  }

  /** The room is playing but the player has not started: the browser holds sound back until the player clicks or taps. */
  function heldBack(): boolean {
    return player !== null && current?.playing === true && !ended && NOT_PLAYING.has(playerState);
  }

  function applyVolume(): void {
    if (player === null) return;
    const { volume, muted } = effectiveJukeboxAudio(prefs.value);
    try {
      if (muted) {
        player.setVolume(0);
        player.mute();
      } else {
        player.unMute();
        player.setVolume(volume);
      }
    } catch {
      // Player not ready yet; volume will be re-applied on the next state change.
    }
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
              } else if (e.data === 1 && current?.playing !== true) {
                // A start that was still loading when the host paused or stopped the song.
                player?.pauseVideo();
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
              refresh?.();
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
        update("load");
      },
      () => {
        clearTimeout(readyTimer);
        if (gen !== buildGen) return;
        playerBuild = null;
        playerMount.replaceChildren();
        unavailable = true;
        syncMusic();
        refresh?.();
      },
    );
  }

  /** Removes the player and forgets its build, so nothing from YouTube stays loaded. */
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
    if (jb === null) {
      if (loadedId !== null) player.pauseVideo();
      loadedId = null;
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

  // A click, tap or key press lets the browser start sound, so it also starts a song the browser held back. pointerup, not
  // pointerdown: a touch counts as the user acting only once the finger lifts.
  function onGesture(): void {
    if (!heldBack()) return;
    applyVolume();
    player?.playVideo();
  }
  document.addEventListener("pointerup", onGesture, true);
  document.addEventListener("keydown", onGesture, true);

  /** Loads the player when there is a song to hear, then brings it and the open dialog in line with the room. */
  function update(transition: JukeboxTransition = "sync"): void {
    if (current !== null && !ended) ensurePlayer();
    apply(transition);
    syncMusic();
    refresh?.();
  }

  open = () => {
    if (refresh !== null || !hasJukebox(ctx.store.state)) return;
    const dialog = jukeboxDialog(ctx, () => ({
      song: current,
      status: unavailable ? "unavailable" : ended ? "ended" : heldBack() ? "held" : current?.playing ? "playing" : "paused",
    }));
    const unsubscribe = [ctx.store.subscribe(redraw), prefs.subscribe(redraw)];
    const modal = openModal({
      title: "Jukebox",
      body: dialog.body,
      onclose: () => {
        refresh = null;
        for (const stop of unsubscribe) stop();
      },
    });
    modal.dialog.classList.add("jukebox-dialog");
    function redraw(): void {
      if (hasJukebox(ctx.store.state)) dialog.render();
      else modal.close();
    }
    refresh = redraw;
    redraw();
    // On a touch screen focus would open the keyboard over the controls.
    if (matchMedia("(pointer: fine)").matches) dialog.link.focus();
  };

  document.body.append(playerMount);

  prefs.subscribe(applyVolume);
  onYouTubeAllowed((on) => {
    if (!on) dropPlayer();
    update("load");
  });
  ctx.store.subscribe((next, prev) => {
    const jb = next.room?.jukebox ?? null;
    if (jb !== (prev.room?.jukebox ?? null)) {
      const now = performance.now();
      const transition = classifyJukeboxUpdate(current, heardAt, jb, now);
      if (transition !== "none") {
        current = jb;
        heardAt = now;
        if (transition === "stop") unavailable = false;
        if (transition !== "sync" && transition !== "toggle") ended = false;
        update(transition);
      }
    }
    // Out of the room no song can follow soon: free the player's memory.
    if (next.room === null && prev.room !== null) dropPlayer();
    // Nothing opens by itself, so a player who has not allowed YouTube is told once per room, in the lobby.
    if (current?.playing === true && !youtubeAllowed() && next.screen === "room" && next.room !== null && next.room.code !== toldRoom) {
      toldRoom = next.room.code;
      ctx.toast("The host is playing music. Open Jukebox to hear it.");
    }
  });
}

/** The jukebox belongs to rooms with a host, not to quick play. */
function hasJukebox(state: AppState): boolean {
  return state.room !== null && state.room.quick === null;
}

type Status = "playing" | "paused" | "ended" | "held" | "unavailable";

const STATUS_CHIPS: Record<Status, readonly [IconName, string]> = {
  playing: ["play", "Playing"],
  paused: ["pause", "Paused"],
  ended: ["square", "Ended"],
  held: ["pause", "Waiting"],
  unavailable: ["triangle-alert", "Unavailable"],
};

/** Why a playing song is not heard. */
const STATUS_NOTES: Partial<Record<Status, string>> = {
  held: "Your browser is holding the sound back. Click or tap anywhere to start it.",
  unavailable: "YouTube's player could not load, so the jukebox is silent.",
};

/** The dialog's controls: what is playing, the host's transport, the link field, the volume and recent suggestions. */
function jukeboxDialog(
  ctx: AppCtx,
  read: () => { song: JukeboxState | null; status: Status },
): { body: HTMLElement[]; link: HTMLInputElement; render(): void } {
  const send = ctx.send;
  const title = h("a", { class: "jukebox-title", target: "_blank", rel: "noopener" });
  const chip = h("span", { class: "chip", role: "status", "aria-live": "polite" });
  /** What the chip says: a live region rebuilt on every store change would be read out again each time. */
  let chipShown = "";
  const track = h("div", { class: "jukebox-track" }, icon("music", 18), title, chip);
  const idle = h("p", { class: "muted" }, "Nothing is playing.");
  const by = h("p", { class: "jukebox-by" });
  const note = h("p", { class: "jukebox-note" });
  const consent = h(
    "div",
    { class: "jukebox-consent" },
    h("p", { class: "jukebox-note" }, YOUTUBE_PROMPT),
    youtubeLegalLinks(),
    h("button", { type: "button", onclick: () => setYouTubeAllowed(true) }, icon("check", 18), "Allow YouTube"),
  );
  const toggle = h("button", {
    type: "button",
    onclick: () => send({ t: "jukebox", action: read().song?.playing ? "pause" : "resume" }),
  });
  const stop = h("button", { type: "button", onclick: () => send({ t: "jukebox", action: "stop" }) }, icon("square", 18), "Stop");
  const transport = h("div", { class: "jukebox-transport" }, toggle, stop);

  const link = h("input", {
    type: "text",
    inputmode: "url",
    placeholder: "YouTube link",
    "aria-label": "YouTube link",
    autocomplete: "off",
    spellcheck: "false",
    maxlength: 200,
  });
  const submit = h("button", { type: "submit" });
  const form = h(
    "form",
    {
      class: "jukebox-add",
      onsubmit: (e: Event) => {
        e.preventDefault();
        const video = parseYouTubeId(link.value);
        if (video === null) {
          ctx.toast("Paste a YouTube video link.", "error");
          return;
        }
        link.value = "";
        if (isHost(ctx.store.state)) send({ t: "jukebox", action: "play", video });
        else {
          // A chat line that is only a link becomes a suggestion the host can play.
          send({ t: "chat", text: `https://youtu.be/${video}` });
          ctx.toast("Suggested to the host.");
        }
      },
    },
    link,
    submit,
  );

  const onVolume = (): void => prefs.set({ jukeboxVolume: Number(volume.value) / 100 });
  const volume = h("input", { type: "range", min: 0, max: 100, step: 1, oninput: onVolume, onchange: onVolume });
  const volumeOut = h("output", { class: "num" });
  const suggestions = h("div", { class: "jukebox-suggestions" });
  /** What `suggestions` shows, so the rows are rebuilt only when they change: a rebuild takes focus off a Play button. */
  let listed = "";

  function renderSuggestions(chat: readonly ChatLine[], host: boolean): void {
    const recent = new Map<string, { title: string; name: string }>();
    for (let i = chat.length - 1; i >= 0 && recent.size < MAX_SUGGESTIONS; i--) {
      const { suggest, name } = chat[i];
      if (suggest !== undefined && !recent.has(suggest.video)) recent.set(suggest.video, { title: suggest.title, name });
    }
    const key = JSON.stringify([host, ...recent]);
    if (key === listed) return;
    listed = key;
    suggestions.hidden = recent.size === 0;
    suggestions.replaceChildren(
      h("p", { class: "field-label" }, "Suggestions"),
      ...[...recent].map(([video, { title, name }]) =>
        h(
          "div",
          { class: "jukebox-suggestion" },
          h("span", { title }, `${title} · ${name}`),
          host
            ? h(
                "button",
                { type: "button", "aria-label": `Play ${title}`, onclick: () => send({ t: "jukebox", action: "play", video }) },
                icon("play", 16),
                "Play",
              )
            : null,
        ),
      ),
    );
  }

  function render(): void {
    const { song, status } = read();
    const { chat } = ctx.store.state;
    const host = isHost(ctx.store.state);
    const allowed = youtubeAllowed();

    idle.hidden = song !== null;
    track.hidden = song === null;
    if (song !== null) {
      title.textContent = song.title;
      title.href = `https://www.youtube.com/watch?v=${song.video}`;
      const [glyph, label] = allowed ? STATUS_CHIPS[status] : (["volume-x", "Off for you"] as const);
      if (chipShown !== `${glyph} ${label}`) {
        chipShown = `${glyph} ${label}`;
        chip.replaceChildren(icon(glyph, 14), label);
      }
      chip.classList.toggle("ink", allowed && status === "playing");
    }
    const suggester = song === null ? undefined : chat.filter((line) => line.suggest?.video === song.video).pop()?.name;
    by.hidden = suggester === undefined;
    by.textContent = suggester === undefined ? "" : `Suggested by ${suggester}`;

    const message = song !== null && allowed ? STATUS_NOTES[status] : undefined;
    note.hidden = message === undefined;
    note.textContent = message ?? "";
    consent.hidden = allowed;

    transport.hidden = song === null || !host;
    const playing = song?.playing === true;
    toggle.replaceChildren(icon(playing ? "pause" : "play", 18), playing ? "Pause" : "Resume");
    submit.replaceChildren(icon("play", 18), host ? "Play" : "Suggest");

    const pct = Math.round(prefs.value.jukeboxVolume * 100);
    if (volume.value !== String(pct)) volume.value = String(pct);
    volumeOut.textContent = `${pct}%`;
    renderSuggestions(chat, host);
  }

  return {
    body: [
      h("div", { class: "jukebox-now" }, idle, track, by),
      note,
      consent,
      transport,
      form,
      h("label", { class: "jukebox-volume" }, icon("volume-2", 18), h("span", null, "Jukebox volume"), volume, volumeOut),
      suggestions,
    ],
    link,
    render,
  };
}
