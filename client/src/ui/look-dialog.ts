// The Look dialog: a live preview of the block, name, title and banner exactly as others see them, then the colours,
// pattern, drawing, title and banner. Locked items stay visible with the level that unlocks them. Saving writes the
// preferences, which follow the player into the room and onto their account; Cancel, Escape and the scrim do not.

import { refreshAccount } from "../account";
import type { AppCtx } from "../ctx";
import { levelOf } from "../levels";
import {
  allowedLook,
  BANNERS,
  CUSTOM,
  decodeCells,
  DRAW_LEVEL,
  encodeCells,
  lookGrid,
  PATTERNS,
  TITLES,
  type Look,
} from "../looks";
import { prefs } from "../prefs";
import { cssHex } from "../render/geometry";
import { h, type Child } from "./dom";
import { icon } from "./icons";
import { openModal, uid } from "./kit";
import { BLACK_INK, lookAvatar, playerCard, WHITE_INK } from "./look";

/** Preset colours. Pale and dark ends are included so every background stays readable. */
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

const TABS = ["Colours", "Pattern", "Draw", "Title", "Banner"] as const;
type Tab = (typeof TABS)[number];
const INKS = ["Main colour", "Second colour", "Black", "White"];
const STEP: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
const SIDE = 8;

/** Ink for a mark on a swatch: dark on pale colours, white on the rest. */
function markColor(color: number): string {
  const luma = 0.299 * ((color >> 16) & 0xff) + 0.587 * ((color >> 8) & 0xff) + 0.114 * (color & 0xff);
  return luma > 160 ? "#0a0a0a" : "#ffffff";
}

interface Choice {
  label: string;
  checked: boolean;
  /** Why it cannot be chosen, shown on it ("Level 10"); null when it can. */
  lock: string | null;
  content: Child[];
  pick(): void;
  cls: string;
  style?: string;
}

/** A radio group. Arrows move and choose; a locked choice can be reached, so its level is read, but not chosen. */
function radios(label: string, cls: string, choices: readonly Choice[]): HTMLElement {
  const buttons = choices.map((c) =>
    h(
      "button",
      {
        type: "button",
        role: "radio",
        class: c.cls,
        style: c.style,
        "aria-label": c.lock ? `${c.label}, locked: ${c.lock}` : c.label,
        "aria-checked": String(c.checked),
        "aria-disabled": c.lock ? "true" : null,
      },
      ...c.content,
      c.lock ? h("span", { class: "look-lock" }, icon("lock", 14), c.lock) : null,
    ),
  );
  /** The group is one tab stop, on the choice last reached. */
  const rove = (i: number): void => buttons.forEach((b, j) => (b.tabIndex = i === j ? 0 : -1));
  const choose = (i: number): void => {
    if (choices[i].lock) return;
    buttons.forEach((b, j) => b.setAttribute("aria-checked", String(i === j)));
    choices[i].pick();
  };
  rove(Math.max(0, choices.findIndex((c) => c.checked)));
  buttons.forEach((b, i) => {
    b.addEventListener("click", () => choose(i));
    b.addEventListener("focus", () => rove(i));
    b.addEventListener("keydown", (e) => {
      const step = STEP[e.key];
      if (step === undefined) return;
      e.preventDefault();
      const next = (i + step + buttons.length) % buttons.length;
      buttons[next].focus();
      choose(next);
    });
  });
  return h("div", { class: cls, role: "radiogroup", "aria-label": label }, ...buttons);
}

/** Open the Look dialog over the current screen; `roomColor` is the colour the room gave a player who never chose
 *  one. Returns a function that closes it. */
export function openLookDialog(ctx: AppCtx, roomColor: number | null = null): () => void {
  let color = prefs.value.color;
  let look: Look = prefs.value.look;
  let tab: Tab = "Colours";
  let ink = 1;
  let mirror = false;
  const undo: Uint8Array[] = [];

  const account = () => ctx.store.state.account;
  const level = (): number => {
    const a = account();
    return a ? levelOf(a.xp) : 0;
  };
  /** Why an item of level `needed` is locked for a player of level `have`; null when it is not. */
  const lockFor = (needed: number, have = level()): string | null =>
    needed <= have ? null : have === 0 && needed === 1 ? "Account" : `Level ${needed}`;
  const name = (): string => account()?.name ?? (ctx.store.state.name || "You");
  const shownColor = (): number | null => color ?? roomColor;

  const preview = h("div", { class: "look-preview", role: "group", "aria-label": "Preview, as others see you" });
  const updatePreview = (): void => preview.replaceChildren(playerCard(name(), shownColor(), allowedLook(look, level(), account()?.drawing)));

  const panelId = uid("look-panel");
  const panel = h("div", { class: "look-panel", id: panelId, role: "tabpanel" });
  const tabs = TABS.map((t) =>
    h("button", { type: "button", role: "tab", class: "seg-option", id: uid("look-tab"), "aria-controls": panelId, onclick: () => show(t) }, t),
  );
  tabs.forEach((b, i) =>
    b.addEventListener("keydown", (e) => {
      const step = STEP[e.key];
      if (step === undefined) return;
      e.preventDefault();
      const next = (i + step + tabs.length) % tabs.length;
      show(TABS[next]);
      tabs[next].focus();
    }),
  );

  function show(next: Tab): void {
    tab = next;
    tabs.forEach((b, i) => {
      const on = TABS[i] === next;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
      if (on) panel.setAttribute("aria-labelledby", b.id);
    });
    const build = { Colours: coloursPanel, Pattern: patternPanel, Draw: drawPanel, Title: titlePanel, Banner: bannerPanel }[next];
    panel.replaceChildren(...build());
  }

  /** The presets and a custom colour. `automatic`: the choice of no colour of one's own comes first. */
  function swatches(label: string, value: number | null, automatic: boolean, pick: (c: number | null) => void): Node[] {
    const choice = (c: number | null, title: string, content: Child[]): Choice => ({
      label: title,
      checked: value === c,
      lock: null,
      content,
      cls: "look-swatch",
      style: c === null ? undefined : `background:${cssHex(c)};color:${markColor(c)}`,
      pick: () => {
        pick(c);
        updatePreview();
      },
    });
    const group = radios(label, "look-swatches", [
      ...(automatic ? [choice(null, "Automatic", ["Auto"])] : []),
      ...PRESETS.map((p) => choice(p.color, p.name, [icon("check", 18)])),
    ]);
    const custom = h("input", {
      type: "color",
      class: "look-custom",
      value: cssHex(value ?? roomColor ?? 0x888888),
      oninput: () => {
        for (const b of group.children) b.setAttribute("aria-checked", "false");
        pick(Number.parseInt(custom.value.slice(1), 16));
        updatePreview();
      },
    });
    return [h("h3", null, label), group, h("label", { class: "look-custom-row" }, `Custom ${label.toLowerCase()}`, custom)];
  }

  function coloursPanel(): Node[] {
    return [
      ...swatches("Main colour", color, true, (c) => (color = c)),
      ...swatches("Second colour", look.color2, false, (c) => (look = { ...look, color2: c as number })),
    ];
  }

  function patternPanel(): Node[] {
    const tile = (id: string, title: string, lock: string | null): Choice => ({
      label: title,
      checked: look.pattern === id,
      lock,
      cls: "look-tile",
      content: [
        h("span", { class: "look-art" }, lookAvatar(name(), shownColor(), { ...look, pattern: id })),
        h("span", { class: "look-tile-name" }, title),
      ],
      pick: () => {
        look = { ...look, pattern: id };
        updatePreview();
      },
    });
    const own = account()?.drawing.blocked ? "Turned off" : lockFor(DRAW_LEVEL);
    return [
      radios("Pattern", "look-tiles", [
        ...PATTERNS.map((p) => tile(p.id, p.name, lockFor(p.level, Math.max(level(), 1)))),
        ...(look.cells ? [tile(CUSTOM, "Your drawing", own)] : []),
      ]),
    ];
  }

  function titlePanel(): Node[] {
    const option = (id: string, title: string, lock: string | null): Choice => ({
      label: title,
      checked: look.title === id,
      lock,
      cls: "look-option",
      content: [h("span", null, title)],
      pick: () => {
        look = { ...look, title: id };
        updatePreview();
      },
    });
    return [radios("Title", "look-options", [option("", "No title", null), ...TITLES.map((t) => option(t.id, t.name, lockFor(t.level)))])];
  }

  function bannerPanel(): Node[] {
    const option = (id: string, title: string, lock: string | null): Choice => ({
      label: title,
      checked: look.banner === id,
      lock,
      cls: "look-banner",
      content: [h("span", { class: "look-banner-art", "data-banner": id || null }), h("span", { class: "look-tile-name" }, title)],
      pick: () => {
        look = { ...look, banner: id };
        updatePreview();
      },
    });
    return [radios("Banner", "look-banners", [option("", "No banner", null), ...BANNERS.map((b) => option(b.id, b.name, lockFor(b.level)))])];
  }

  function drawPanel(): Node[] {
    if (level() < DRAW_LEVEL) {
      const why = level() === 0 ? `Sign in to draw your own block. Drawing unlocks at level ${DRAW_LEVEL}.` : `Drawing your own block unlocks at level ${DRAW_LEVEL}.`;
      return [h("p", { class: "look-note" }, why)];
    }
    if (account()?.drawing.blocked) return [h("p", { class: "look-note" }, "A moderator has turned off drawing for your account.")];

    // start from the saved drawing, else from the preset shown, so a preset can be changed into one's own
    const inks = look.cells ? decodeCells(look.cells) : (lookGrid(look) ?? new Uint8Array(SIDE * SIDE));
    const removed = look.cells !== null && look.cells === account()?.drawing.removed;
    const note = h("p", { class: "look-note", hidden: !removed }, "A moderator removed this drawing. Change it to show it again.");
    const inkCss = (i: number): string => [cssHex(shownColor() ?? 0x888888), cssHex(look.color2), BLACK_INK, WHITE_INK][i];
    const cells = Array.from(inks, (_, i) => h("button", { type: "button", role: "gridcell", class: "look-cell", tabindex: i === 0 ? "0" : "-1" }));
    const paintCell = (i: number): void => {
      cells[i].style.background = inkCss(inks[i]);
      cells[i].setAttribute("aria-label", `Row ${Math.floor(i / SIDE) + 1}, column ${(i % SIDE) + 1}: ${INKS[inks[i]]}`);
    };
    cells.forEach((_, i) => paintCell(i));
    const pad = h(
      "div",
      { class: "look-pad", role: "grid", "aria-label": "Your drawing, 8 by 8. Keys 1 to 4 choose the ink." },
      ...Array.from({ length: SIDE }, (_, y) => h("div", { role: "row" }, ...cells.slice(y * SIDE, (y + 1) * SIDE))),
    );
    const undoBtn = h("button", { type: "button", disabled: undo.length === 0 }, icon("undo-2", 18), "Undo");

    const commit = (): void => {
      look = { ...look, pattern: CUSTOM, cells: encodeCells(inks) };
      note.hidden = true;
      undoBtn.disabled = undo.length === 0;
      updatePreview();
    };
    /** The drawing before the stroke in progress, kept for Undo once the stroke changes a cell. */
    let before: Uint8Array | null = null;
    const paint = (i: number): void => {
      const x = i % SIDE;
      const changed = (mirror ? [i, i - x + (SIDE - 1 - x)] : [i]).filter((k) => inks[k] !== ink);
      if (changed.length === 0) return;
      if (before) undo.push(before);
      before = null;
      for (const k of changed) {
        inks[k] = ink;
        paintCell(k);
      }
      commit();
    };
    const paintAt = (e: PointerEvent): void => {
      const box = pad.getBoundingClientRect();
      const cell = (at: number, from: number, size: number): number => Math.min(SIDE - 1, Math.max(0, Math.floor(((at - from) / size) * SIDE)));
      paint(cell(e.clientY, box.top, box.height) * SIDE + cell(e.clientX, box.left, box.width));
    };
    pad.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      pad.setPointerCapture(e.pointerId);
      before = inks.slice();
      paintAt(e);
    });
    pad.addEventListener("pointermove", (e) => {
      if (pad.hasPointerCapture(e.pointerId)) paintAt(e);
    });
    // pointers paint on the way down; a click without one is Enter or Space on a cell
    pad.addEventListener("click", (e) => {
      const i = cells.indexOf(e.target as HTMLButtonElement);
      if (e.detail !== 0 || i < 0) return;
      before = inks.slice();
      paint(i);
    });
    const focusCell = (i: number): void => {
      cells.forEach((c, j) => (c.tabIndex = i === j ? 0 : -1));
      cells[i].focus();
    };
    pad.addEventListener("keydown", (e) => {
      const i = cells.indexOf(e.target as HTMLButtonElement);
      if (i < 0) return;
      const x = i % SIDE;
      const y = Math.floor(i / SIDE);
      const to: Record<string, number> = {
        ArrowLeft: x > 0 ? i - 1 : i,
        ArrowRight: x < SIDE - 1 ? i + 1 : i,
        ArrowUp: y > 0 ? i - SIDE : i,
        ArrowDown: y < SIDE - 1 ? i + SIDE : i,
      };
      if (to[e.key] !== undefined) {
        e.preventDefault();
        focusCell(to[e.key]);
        return;
      }
      const picked = Number(e.key) - 1;
      if (Number.isInteger(picked) && picked >= 0 && picked < INKS.length) {
        e.preventDefault();
        ink = picked;
        [...inkRow.children].forEach((b, j) => b.setAttribute("aria-checked", String(j === ink)));
      }
    });

    const inkRow = radios(
      "Ink",
      "look-inks",
      INKS.map((label, i) => ({
        label,
        checked: ink === i,
        lock: null,
        cls: "look-swatch",
        style: `background:${inkCss(i)};color:${markColor(Number.parseInt(inkCss(i).slice(1), 16))}`,
        content: [icon("check", 18)],
        pick: () => (ink = i),
      })),
    );
    const mirrorBtn = h("button", { type: "button", "aria-pressed": String(mirror) }, icon("flip-horizontal-2", 18), "Mirror");
    mirrorBtn.addEventListener("click", () => {
      mirror = !mirror;
      mirrorBtn.setAttribute("aria-pressed", String(mirror));
    });
    undoBtn.addEventListener("click", () => {
      const last = undo.pop();
      if (!last) return;
      inks.set(last);
      cells.forEach((_, i) => paintCell(i));
      commit();
    });
    const clearBtn = h("button", { type: "button" }, icon("trash-2", 18), "Clear");
    clearBtn.addEventListener("click", () => {
      if (inks.every((v) => v === 0)) return;
      undo.push(inks.slice());
      inks.fill(0);
      cells.forEach((_, i) => paintCell(i));
      commit();
    });
    return [note, h("div", { class: "look-draw" }, pad, h("div", { class: "look-tools" }, inkRow, h("div", { class: "look-actions" }, mirrorBtn, undoBtn, clearBtn)))];
  }

  const saveBtn = h(
    "button",
    {
      type: "button",
      class: "primary",
      onclick: () => {
        prefs.set({ color, look });
        close();
      },
    },
    icon("save", 18),
    "Save look",
  );
  const { dialog, close } = openModal({
    title: "Your look",
    body: [h("div", { class: "look" }, h("div", { class: "look-side" }, preview, h("div", { class: "seg look-tabs", role: "tablist", "aria-label": "Parts of your look" }, ...tabs)), panel)],
    actions: [h("button", { type: "button", onclick: () => close() }, icon("x", 18), "Cancel"), saveBtn],
  });

  updatePreview();
  show(tab);
  // the level or the drawing rule may have changed since this page last asked
  const known = JSON.stringify(account());
  if (account()) {
    void refreshAccount(ctx).then(() => {
      if (!dialog.open || JSON.stringify(account()) === known) return;
      updatePreview();
      show(tab);
    });
  }
  return close;
}
