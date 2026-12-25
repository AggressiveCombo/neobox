// The Sound panel's controls: the master, music, effects and jukebox levels, and the
// switches for mutes and interface sounds. It reads and writes prefs itself, so the
// settings screen only places it.

import { sfx } from "../audio";
import { prefs, type Prefs } from "../prefs";
import { h } from "./dom";
import { toggle } from "./kit";
import { onYouTubeAllowed, setYouTubeAllowed, youtubeAllowed, youtubeLegalLinks } from "../youtube-consent";

interface Level {
  el: HTMLElement;
  set(percent: number): void;
}

/** A 0..100 slider with its current value shown beside the label. `onSettled` runs once the player lets go of it. */
function level(label: string, onChange: (percent: number) => void, onSettled?: () => void): Level {
  const out = h("output", { class: "settings-value num" });
  const input = h("input", {
    type: "range",
    min: 0,
    max: 100,
    step: 1,
    class: "settings-range",
    "aria-label": label,
    oninput: () => {
      const v = Number(input.value);
      out.textContent = `${v}%`;
      onChange(v);
    },
    onchange: onSettled,
  });
  return {
    el: h("div", { class: "settings-field" }, h("div", { class: "settings-field-head" }, h("span", { class: "field-label" }, label), out), input),
    set(v) {
      input.value = String(v);
      out.textContent = `${v}%`;
    },
  };
}

/** A switch that shows and sets one boolean pref. */
function flag(label: string, hint: string | null, read: (p: Prefs) => boolean, write: (on: boolean) => void): { el: HTMLElement; set(p: Prefs): void } {
  const el = toggle(label, false, write, hint ?? undefined);
  const box = el.querySelector("input");
  if (!box) throw new Error("toggle without a switch");
  return {
    el,
    set(p) {
      box.checked = read(p);
    },
  };
}

/** The Sound panel's body, kept in step with prefs whenever they change. */
export function soundSettingsSection(): HTMLElement {
  const master = level("Volume", (v) => prefs.set({ volume: v / 100 }));
  const music = level("Music volume", (v) => prefs.set({ musicVolume: v / 100 }));
  const effects = level("Effects volume", (v) => prefs.set({ sfxVolume: v / 100 }), () => sfx.previewEffects());
  const jukebox = level("Jukebox volume", (v) => prefs.set({ jukeboxVolume: v / 100 }));
  const muteAll = flag("Mute all sound", null, (p) => p.muted, (on) => prefs.set({ muted: on }));
  const switches = [
    flag("Mute menu music", null, (p) => p.musicMuted, (on) => prefs.set({ musicMuted: on })),
    flag("Mute match music", "The in-game playlist.", (p) => p.matchMusicMuted, (on) => prefs.set({ matchMusicMuted: on })),
    flag("Interface sounds", "Hovers, clicks, switches, tabs, dialogs and toasts.", (p) => p.uiSounds, (on) => prefs.set({ uiSounds: on })),
  ];
  const youtube = toggle(
    "Allow YouTube",
    youtubeAllowed(),
    (on) => setYouTubeAllowed(on),
    "Lets the jukebox load YouTube's player and room lists show thumbnails. Google receives your IP address and may store cookies.",
  );
  const youtubeBox = youtube.querySelector("input");
  if (!youtubeBox) throw new Error("toggle without a switch");
  const unsubscribe = onYouTubeAllowed((on) => {
    youtubeBox.checked = on;
    // The Sound panel is built each time Settings opens: stop listening once it has left the page.
    if (!root.isConnected) unsubscribe();
  });

  // What silences everything first, the other switches and the one that is about privacy; the levels beside them.
  const root = h(
    "div",
    { class: "sound-settings" },
    h("div", { class: "settings-item" }, muteAll.el, ...switches.map((s) => s.el), h("div", { class: "settings-field" }, youtube, youtubeLegalLinks())),
    h("div", { class: "settings-item" }, master.el, music.el, effects.el, jukebox.el),
  );

  const sync = (p: Prefs): void => {
    master.set(Math.round(p.volume * 100));
    music.set(Math.round(p.musicVolume * 100));
    effects.set(Math.round(p.sfxVolume * 100));
    jukebox.set(Math.round(p.jukeboxVolume * 100));
    for (const s of [muteAll, ...switches]) s.set(p);
  };
  sync(prefs.value);
  const unsubPrefs = prefs.subscribe((p) => {
    if (!root.isConnected) {
      unsubPrefs();
      return;
    }
    sync(p);
  });
  return root;
}
