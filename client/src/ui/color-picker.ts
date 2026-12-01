// Appearance colour picker: a grid of preset colour squares and a custom colour input in a dialog, for the main colour
// and an optional second colour (the block is split corner to corner between the two).
// Saving hands both colours (0xRRGGBB; the second null for one colour) to `onSave`; Cancel, Escape or the scrim close
// without saving.

import { cssBlock, cssHex } from "../render/geometry";
import { h } from "./dom";
import { icon } from "./icons";
import { openModal, seg } from "./kit";

/** Preset appearance colours. Pale and dark ends are included so every background stays readable. */
const PRESETS: readonly { color: number; name: string }[] = [
  { color: 0xe53935, name: "Red" },
  { color: 0xff7043, name: "Orange" },
  { color: 0xffb300, name: "Amber" },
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

const STEP: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

type Slot = "main" | "second";

/** Ink for the check on a swatch: dark on the pale presets, white on the rest. */
function markColor(color: number): string {
  const luma = 0.299 * ((color >> 16) & 0xff) + 0.587 * ((color >> 8) & 0xff) + 0.114 * (color & 0xff);
  return luma > 160 ? "#0a0a0a" : "#ffffff";
}

/** Preset name of `color`, or "Custom #rrggbb". */
function colourName(color: number): string {
  return PRESETS.find((p) => p.color === color)?.name ?? `Custom ${cssHex(color)}`;
}

/** Open the colour picker over the current screen. Returns a function that closes it. */
export function openColorPicker(
  initial: number,
  initial2: number | null,
  onSave: (color: number, color2: number | null) => void,
): () => void {
  let main = initial;
  let second = initial2;
  let slot: Slot = "main";

  const preview = h("span", { class: "color-preview", "aria-hidden": "true" });
  const colorName = h("span", { class: "color-name", "aria-live": "polite" });
  const custom = h("input", {
    type: "color",
    class: "color-custom",
    "aria-label": "Custom colour",
    oninput: () => select(Number.parseInt(custom.value.slice(1), 16)),
  });
  // `null`: the second slot's "no second colour" choice, listed first and shown only there.
  const choices: readonly (number | null)[] = [null, ...PRESETS.map((p) => p.color)];
  const swatches: HTMLButtonElement[] = choices.map((color) =>
    color === null
      ? h(
          "button",
          { type: "button", role: "radio", class: "color-swatch is-none", "aria-label": "No second colour", "aria-checked": "false", onclick: () => select(null) },
        )
      : h("button", {
          type: "button",
          role: "radio",
          class: "color-swatch",
          "aria-label": colourName(color),
          "aria-checked": "false",
          style: `background:${cssHex(color)};color:${markColor(color)}`,
          onclick: () => select(color),
        }),
  );
  const slots = seg<Slot>(
    "Colour to edit",
    [
      { value: "main", label: "Main colour" },
      { value: "second", label: "Second colour" },
    ],
    slot,
    (v) => {
      slot = v;
      render();
    },
  );

  /** Arrow keys move the choice around the grid, as in any radio group. */
  function onGridKey(e: Event): void {
    if (!(e instanceof KeyboardEvent)) return;
    const step = STEP[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const shown = swatches.filter((el) => !el.hidden);
    const at = shown.indexOf(document.activeElement as HTMLButtonElement);
    const next = shown[(Math.max(0, at) + step + shown.length) % shown.length];
    next.click();
    next.focus();
  }

  /** Make `color` the edited slot's colour (`null`: no second colour). */
  function select(color: number | null): void {
    if (slot === "main") {
      if (color !== null) main = color;
    } else {
      second = color;
    }
    render();
  }

  /** Preview, name, custom input and the radio states follow the colours and the edited slot. */
  function render(): void {
    const current = slot === "main" ? main : second;
    preview.style.background = cssBlock(main, second);
    colorName.textContent = second === null ? colourName(main) : `${colourName(main)} and ${colourName(second)}`;
    custom.value = cssHex(current ?? main);
    const index = choices.indexOf(current);
    swatches.forEach((el, i) => {
      el.hidden = choices[i] === null && slot === "main";
      const on = i === index && !el.hidden;
      el.setAttribute("aria-checked", String(on));
      // Roving tabindex: the grid is one tab stop, on the chosen colour (or the first shown when custom).
      const firstShown = slot === "main" ? 1 : 0;
      el.tabIndex = on || (index < 0 && i === firstShown) ? 0 : -1;
      el.replaceChildren(...(on ? [icon(choices[i] === null ? "x" : "check", 18)] : []));
    });
  }

  const cancelBtn = h("button", { type: "button", onclick: () => close() }, icon("x", 18), "Cancel");
  const saveBtn = h(
    "button",
    {
      type: "button",
      class: "primary",
      onclick: () => {
        onSave(main, second);
        close();
      },
    },
    icon("save", 18),
    "Save colour",
  );

  const { close } = openModal({
    title: "Appearance colour",
    body: [
      h(
        "div",
        { class: "color-picker" },
        h("div", { class: "color-preview-row" }, preview, h("div", { class: "color-preview-text" }, colorName)),
        slots.el,
        h("div", { class: "color-swatches", role: "radiogroup", "aria-label": "Colour", onkeydown: onGridKey }, swatches),
        h("label", { class: "color-custom-row" }, "Custom colour", custom),
      ),
    ],
    actions: [cancelBtn, saveBtn],
  });

  render();
  return close;
}
