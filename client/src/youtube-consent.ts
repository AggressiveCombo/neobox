// Whether the player may load YouTube: jukebox videos and room thumbnails. Off until the player allows it, from the
// jukebox dialog or Settings; the choice is kept on this device. Nothing from YouTube loads while it is off.

import { local } from "./storage";
import { YOUTUBE_ALLOWED_KEY } from "./storage-keys";
import { h } from "./ui/dom";

/** Shown in the jukebox dialog until the player allows YouTube. */
export const YOUTUBE_PROMPT =
  "The jukebox plays music from YouTube. If you allow it, your browser loads YouTube's player. Google receives your IP address and may store cookies. You can turn this off in Settings. If you're under 16, ask a parent or guardian first.";

export const YOUTUBE_TERMS_URL = "https://www.youtube.com/t/terms";
export const GOOGLE_PRIVACY_URL = "https://policies.google.com/privacy";

/** YouTube's Terms of Service and Google's privacy policy, linked wherever the player allows YouTube. */
export function youtubeLegalLinks(): HTMLElement {
  const link = (href: string, text: string): HTMLElement => h("a", { href, target: "_blank", rel: "noopener" }, text);
  return h("p", { class: "youtube-legal" }, link(YOUTUBE_TERMS_URL, "YouTube Terms of Service"), " · ", link(GOOGLE_PRIVACY_URL, "Google privacy policy"));
}

type Listener = (on: boolean) => void;

const listeners = new Set<Listener>();

function readAllowed(): boolean {
  try {
    return local.getItem(YOUTUBE_ALLOWED_KEY) === "1";
  } catch {
    return false;
  }
}

let allowed = readAllowed();

/** Whether YouTube may load on this device. */
export function youtubeAllowed(): boolean {
  return allowed;
}

/** Allows or refuses YouTube on this device and tells every listener. */
export function setYouTubeAllowed(on: boolean): void {
  allowed = on;
  try {
    local.setItem(YOUTUBE_ALLOWED_KEY, on ? "1" : "0");
  } catch {
    // Storage blocked: the choice lasts until the page reloads.
  }
  for (const listener of listeners) listener(on);
}

/** Calls `listener` whenever the choice changes; returns the function that stops it. */
export function onYouTubeAllowed(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
