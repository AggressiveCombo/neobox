// The snow in a worker: the page hands over its canvas and says what changes (season.ts).

import { startSnowfall, type Snowfall, type SnowState } from "./snow";

/** From the page: first the canvas with the state, then either on its own. */
export interface ToSnow {
  canvas?: OffscreenCanvas;
  state?: SnowState;
  rest?: number;
}

/** To the page: `none` when this browser cannot draw here, `lost` when the graphics driver took the canvas away. */
export type FromSnow = "none" | "lost";

const tell = (what: FromSnow): void => (self as unknown as { postMessage(m: FromSnow): void }).postMessage(what);

let snowfall: Snowfall | null = null;

self.onmessage = ({ data }: MessageEvent<ToSnow>): void => {
  if (data.canvas !== undefined && data.state !== undefined) {
    snowfall = startSnowfall(data.canvas, data.state, () => tell("lost"));
    if (snowfall === null) tell("none");
    return;
  }
  if (data.state !== undefined) snowfall?.update(data.state);
  if (data.rest !== undefined) snowfall?.rest(data.rest);
};
