// Christmas: snow over the whole game from December 1 to January 6, and `data-season` on <html>, which turns the name
// white and red and decorates the pages (season.css). Settings > Display > Christmas theme turns all of it off.
//
// The snow (snow.ts) is one canvas above everything, dialogs included, and a worker draws it.

import "./season.css";
import { prefs } from "../prefs";
import { publishGround } from "../theme";
import { reducedMotion } from "./a11y";
import { startSnowfall, type Snowfall, type SnowState } from "./snow";
import type { FromSnow, ToSnow } from "./snow-worker";

// build.ts defines SNOW_URL: the worker's file.
declare const SNOW_URL: string | undefined;

/** The snow falls on this long after the last restSnow(). */
const REST_MS = 400;
/** restSnow() is called for every movement of the pointer; the snow hears of it this often. */
const REST_EVERY_MS = 100;

interface Snow extends Snowfall {
  canvas: HTMLCanvasElement;
}

let snow: Snow | null = null;
let inGame = false;
let restSent = 0;
/**
 * The page draws the snow itself, not a worker. Only Chromium gains from the worker, and only it has userAgentData: Firefox
 * needs up to 40% more processor time that way, and Safari has not been measured.
 */
let onPage = !("userAgentData" in navigator);

const snowState = (): SnowState => ({
  width: window.innerWidth,
  height: window.innerHeight,
  scale: window.devicePixelRatio || 1,
  dark: document.documentElement.dataset.theme === "dark",
  inGame,
  still: reducedMotion(),
  hidden: document.hidden,
});

/** A worker that draws the snow on `canvas`. Null where it cannot. */
function snowWorker(canvas: HTMLCanvasElement, heard: (what: FromSnow) => void): Snowfall | null {
  if (onPage || typeof SNOW_URL !== "string" || !("transferControlToOffscreen" in canvas)) return null;
  const worker = new Worker(SNOW_URL);
  const send = (message: ToSnow, transfer: Transferable[] = []): void => worker.postMessage(message, transfer);
  worker.onmessage = ({ data }: MessageEvent<FromSnow>) => heard(data);
  worker.onerror = () => heard("none");
  const offscreen = canvas.transferControlToOffscreen();
  send({ canvas: offscreen, state: snowState() }, [offscreen]);
  return { update: (state) => send({ state }), rest: (rest) => send({ rest }), stop: () => worker.terminate() };
}

function makeSnow(): Snow | null {
  const canvas = document.createElement("canvas");
  canvas.id = "snow";
  canvas.setAttribute("aria-hidden", "true");
  const heard = (what: FromSnow): void => {
    // from a canvas that has been replaced since
    if (snow !== null && snow.canvas !== canvas) return;
    if (what === "shown" || what === "gone") {
      canvas.style.display = what === "gone" ? "none" : "";
      return;
    }
    stopSnow();
    if (what === "none") {
      // a canvas once given away cannot be drawn on here: the page starts with a new one
      onPage = true;
      sync();
    } else {
      // the browser gives new contexts again once the graphics driver is back
      window.setTimeout(sync, 2000);
    }
  };
  const fall = snowWorker(canvas, heard) ?? startSnowfall(canvas, snowState(), (yes) => heard(yes ? "shown" : "gone"), () => heard("lost"));
  return fall === null ? null : { ...fall, canvas };
}

function stopSnow(): void {
  const old = snow;
  snow = null;
  old?.stop();
  old?.canvas.remove();
}

/** Whether it is Christmas time where the player is. */
export function isChristmas(now: Date): boolean {
  return now.getMonth() === 11 || (now.getMonth() === 0 && now.getDate() <= 6);
}

/** Lays the snow over what was opened last: a modal dialog and a toast sit in the browser's top layer, and so does the snow. */
export function raiseSnow(): void {
  const canvas = snow?.canvas;
  if (canvas === undefined || !("showPopover" in canvas)) return;
  if (canvas.matches(":popover-open")) canvas.hidePopover();
  canvas.showPopover();
}

/** A match, practice, a replay or the map editor is on screen (or no longer is): less snow falls over it. */
export function snowInGame(playing: boolean): void {
  if (playing === inGame) return;
  inGame = playing;
  tellSnow();
}

/**
 * The snow holds still for a moment. Something else that moves on the page makes the browser show what the pointer does
 * a frame or two late, which is felt while dragging and zooming.
 */
export function restSnow(): void {
  const now = performance.now();
  if (now - restSent < REST_EVERY_MS) return;
  restSent = now;
  snow?.rest(REST_MS + REST_EVERY_MS);
}

/** Whether the game is dressed for Christmas now: the players' names wear hats (render/overlay.ts). */
export function dressed(): boolean {
  return document.documentElement.dataset.season === "christmas";
}

const tellSnow = (): void => snow?.update(snowState());

function sync(): void {
  const wanted = prefs.value.christmas;
  const root = document.documentElement;
  if (wanted !== dressed()) {
    if (wanted) root.dataset.season = "christmas";
    else delete root.dataset.season;
    publishGround();
  }
  if (!wanted) stopSnow();
  // the player may have turned motion off or on
  tellSnow();
  if (!wanted || snow !== null) return;
  snow = makeSnow();
  if (snow === null) return;
  snow.canvas.setAttribute("popover", "manual");
  document.body.append(snow.canvas);
  raiseSnow();
}

/** Dresses the game for Christmas while it is Christmas. */
export function startSeason(): void {
  if (!isChristmas(new Date())) return;
  sync();
  prefs.subscribe(sync);
  window.matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", sync);
  window.addEventListener("resize", tellSnow);
  document.addEventListener("visibilitychange", tellSnow);
  new MutationObserver(tellSnow).observe(document.documentElement, { attributeFilter: ["data-theme"] });
  // the page itself goes on top when it fills the screen
  document.addEventListener("fullscreenchange", raiseSnow);
}
