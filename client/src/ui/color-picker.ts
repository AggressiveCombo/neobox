// Appearance colour picker: a grid of preset colour squares and a custom colour input in a dialog.
// Saving hands the colour (0xRRGGBB) to `onSave`; Cancel, Escape or the scrim close without saving.

import { cssHex } from "../render/geometry";
import { h } from "./dom";
import { icon } from "./icons";
import { openModal } from "./kit";

/** Preset appearance colours. Pale and dark ends are included so every background stays readable. */
const PRESETS: readonly { color: number; name: string }[] = [
  { color: 0xe53935, name: "Red" },
  { color: 0xff7043, name: "Orange" },
  { color: 0xffb300, name: "Amber" },
  { color: 0xc0ca33, name: "Lime" },
  { color: 0x7cb342, name: "Green" },
  { color: 0x26a69a, name: "Teal" },
  { color: 0x29b6f6, name: "Light blue" },
  { color: 0x1e88e5, name: "Blue" },
  { color: 0x3949ab, name: "Dark blue" },
  { color: 0x8e24aa, name: "Purple" },
  { color: 0xec407a, name: "Pink" },
  { color: 0xf5f5f5, name: "White" },
  { color: 0x9e9e9e, name: "Grey" },
  { color: 0x5d4037, name: "Brown" },
  { color: 0x1b1b1b, name: "Black" },
];

/** Ink for the check on a swatch: dark on the pale presets, white on the rest. */
function markColor(color: number): string {
  const luma = 0.299 * ((color >> 16) & 0xff) + 0.587 * ((color >> 8) & 0xff) + 0.114 * (color & 0xff);
  return luma > 160 ? "#0a0a0a" : "#ffffff";
}

/** Open the colour picker over the current screen. Returns a function that closes it. */
export function openColorPicker(initial: number, onSave: (color: number) => void): () => void {
  let chosen = initial;

  const preview = h("span", { class: "color-preview", "aria-hidden": "true" });
  const colorName = h("span", { class: "color-name", "aria-live": "polite" });
  const custom = h("input", {
    type: "color",
    "aria-label": "Custom colour",
    value: cssHex(initial),
    oninput: () => select(Number.parseInt(custom.value.slice(1), 16)),
  });
  const customMark = h("span", { "aria-hidden": "true", style: "display:grid" });
  const customCell = h("label", { class: "color-swatch color-custom", title: "Custom colour" }, customMark, custom);
  const swatches: HTMLButtonElement[] = PRESETS.map(({ color, name }) =>
    h("button", {
      type: "button",
      role: "radio",
      class: "color-swatch",
      "aria-label": name,
      "aria-checked": "false",
      style: `background-color:${cssHex(color)};color:${markColor(color)}`,
      onclick: () => select(color),
    }),
  );

  /**
   * Left and Right move the choice along the colours, round the ends; Up and Down by a row, and off the grid at its edge.
   * The last cell is the custom colour: Enter or Space opens the browser's picker there.
   */
  function onGridKey(e: Event): void {
    if (!(e instanceof KeyboardEvent)) return;
    const cells: HTMLElement[] = [...swatches, custom];
    const at = Math.max(0, cells.indexOf(document.activeElement as HTMLElement));
    const n = cells.length;
    const columns = swatches.filter((el) => el.offsetTop === swatches[0].offsetTop).length;
    const to: Record<string, number> = { ArrowRight: (at + 1) % n, ArrowLeft: (at + n - 1) % n, ArrowDown: at + columns, ArrowUp: at - columns };
    const next = to[e.key];
    if (next === undefined || next < 0 || next >= n) return;
    e.preventDefault();
    if (next < swatches.length) select(PRESETS[next].color);
    cells[next].focus();
  }

  /** Mark `color` as the chosen one: preview, name, custom input and the radio states follow it. */
  function select(color: number): void {
    chosen = color;
    const hex = cssHex(color);
    preview.style.background = hex;
    custom.value = hex;
    const index = PRESETS.findIndex((p) => p.color === color);
    colorName.textContent = index >= 0 ? PRESETS[index].name : `Custom ${hex}`;
    swatches.forEach((el, i) => {
      const on = i === index;
      el.setAttribute("aria-checked", String(on));
      // Roving tabindex: the grid is one tab stop, on the chosen colour (or the first when custom).
      el.tabIndex = on || (index < 0 && i === 0) ? 0 : -1;
      el.replaceChildren(...(on ? [icon("check", 18)] : []));
    });
    const own = index < 0;
    customCell.classList.toggle("is-chosen", own);
    customCell.style.backgroundColor = own ? hex : "";
    customCell.style.color = own ? markColor(color) : "";
    customMark.replaceChildren(icon(own ? "check" : "pipette", 18));
  }

  const cancelBtn = h("button", { type: "button", onclick: () => close() }, icon("x", 18), "Cancel");
  const saveBtn = h(
    "button",
    {
      type: "button",
      class: "primary",
      onclick: () => {
        onSave(chosen);
        close();
      },
    },
    icon("save", 18),
    "Save colour",
  );

  const { close } = openModal({
    title: "Your colour",
    body: [
      h(
        "div",
        { class: "color-picker" },
        h(
          "div",
          { class: "color-preview-row" },
          preview,
          h("div", { class: "color-preview-text" }, colorName),
        ),
        h(
          "div",
          { class: "color-swatches", onkeydown: onGridKey },
          h("div", { class: "color-presets", role: "radiogroup", "aria-label": "Colour" }, swatches),
          customCell,
        ),
      ),
    ],
    actions: [cancelBtn, saveBtn],
  });

  select(initial);
  return close;
}
