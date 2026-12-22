// A player's block, title and banner as lobby rows, profiles, the post-game panel and the Look dialog show them
// (styled by look.css).

import { lookGrid, patternRects, titleName, type Look } from "../looks";
import { cssHex } from "../render/geometry";
import { h } from "./dom";
import { avatar } from "./kit";

const NS = "http://www.w3.org/2000/svg";
/** The third and fourth ink of a pattern. */
export const BLACK_INK = "#141414";
export const WHITE_INK = "#f4f4f4";

/** `avatar` with the player's pattern drawn over it in place of the initial. */
export function lookAvatar(name: string, color: number | null, look: Look, small = false): HTMLElement {
  const el = avatar(name, color, small);
  const inks = lookGrid(look);
  if (!inks) return el;
  el.classList.add("is-patterned");
  el.replaceChildren(patternSvg(inks, look.color2));
  return el;
}

/** The pattern's inks as an 8x8 image; the main colour's cells are left to what lies under it. */
function patternSvg(inks: Uint8Array, color2: number): SVGSVGElement {
  const paths = ["", "", "", ""];
  const rects = patternRects(inks);
  for (let i = 0; i < rects.length; i += 5) {
    paths[rects[i + 4]] += `M${rects[i]} ${rects[i + 1]}H${rects[i + 2]}V${rects[i + 3]}H${rects[i]}Z`;
  }
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 8 8");
  svg.setAttribute("aria-hidden", "true");
  [cssHex(color2), BLACK_INK, WHITE_INK].forEach((fill, i) => {
    const d = paths[i + 1];
    if (!d) return;
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", fill);
    svg.append(path);
  });
  return svg;
}

/** The title under a player's name; null without one. */
export const titleEl = (title: string): HTMLElement | null => (title ? h("span", { class: "player-title" }, titleName(title)) : null);

/** A player as others see them: block, name and title on their banner. */
export function playerCard(name: string, color: number | null, look: Look): HTMLElement {
  return h(
    "div",
    { class: "player-card", "data-banner": look.banner || null },
    lookAvatar(name, color, look),
    h("span", { class: "player-card-text" }, h("span", { class: "player-card-name" }, name), titleEl(look.title)),
  );
}
