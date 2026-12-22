// Rows and groups of the editor's side panel: one field per row with its help sentence under it, rare groups folded
// away, rows the game ignores left out, and a filter over what is left.

import { type Child, h } from "../ui/dom";
import { icon, type IconName } from "../ui/icons";
import { uid } from "../ui/kit";
import { type Obj, colorHex, flag, hexColor, num } from "./schema";

export type Value = number | boolean | string;

export interface Option {
  value: number | string;
  label: string;
}

export interface Field {
  key: string;
  label: string;
  kind: "num" | "bool" | "select" | "colour";
  /** One plain sentence under the row. */
  help?: string;
  step?: number;
  min?: number;
  max?: number;
  /** Stored in radians, shown in degrees. */
  deg?: boolean;
  options?: readonly Option[];
  /** Values offered as buttons under a number. */
  presets?: readonly Option[];
  /** Sits beside the next half field. */
  half?: boolean;
  /** Note under the row while the value is 0. */
  zeroHint?: string;
  /** The game ignores the field for such an item, so its row is left out. */
  inert?: (o: Obj) => boolean;
}

export interface Group {
  title: string;
  icon: IconName;
  fields: readonly Field[];
  /** Settings few maps touch start folded. */
  rare?: boolean;
  /** Said under the group when `inert` left rows out: why, or how to get them back. */
  note?: (items: readonly Obj[]) => string | null;
}

/** What the panel remembers while it is rebuilt. */
export interface PanelState {
  /** Folds the user opened or closed, by id; a fold not listed has its default. */
  folds: Map<string, boolean>;
  filter: string;
  /** How many shapes of a body are listed. */
  shapeLimit: number;
}

/** Current value of a field, as its control shows it (degrees for angles). */
export function readField(o: Obj, f: Field, defaults: Obj): Value {
  const d = defaults[f.key];
  if (f.kind === "bool") return flag(o, f.key, d === true);
  if (typeof d === "string") {
    const v = o[f.key];
    return typeof v === "string" ? v : d;
  }
  const v = num(o, f.key, typeof d === "number" ? d : 0);
  return f.deg ? wrapDeg((v * 180) / Math.PI) : v;
}

/** Stored form of a control's value: degrees back to radians, floats rounded to shed float noise. */
export function stored(f: Field, v: Value): Value {
  if (typeof v !== "number") return v;
  const x = f.deg ? (v * Math.PI) / 180 : v;
  return Math.round(x * 1e6) / 1e6;
}

/** Wraps degrees to [0, 360), rounded to shed float noise. */
function wrapDeg(d: number): number {
  const r = Math.round(d * 1e6) / 1e6;
  return ((r % 360) + 360) % 360;
}

/** A typed number as it commits: angles wrap to [0, 360), other numbers clamp to the field's range. */
function committed(f: Field, n: number): number {
  if (f.deg) return wrapDeg(n);
  let x = n;
  if (f.min !== undefined) x = Math.max(f.min, x);
  if (f.max !== undefined) x = Math.min(f.max, x);
  return x;
}

/** A number as an input shows it, rounded to shed float noise. */
function displayNumber(v: number): string {
  return String(Math.round(v * 1e6) / 1e6);
}

/** A number input that commits a finite number in the field's range; anything else puts the shown value back. */
export function numberInput(f: Field, value: number, apply: (v: number) => void, key: string, mixed = false, describedBy?: string): HTMLInputElement {
  const shown = mixed ? "" : displayNumber(value);
  return h("input", {
    type: "number",
    step: f.step ?? "any",
    min: f.min,
    max: f.max,
    value: shown,
    placeholder: mixed ? "Mixed" : undefined,
    // The decimal keypad of iOS has no minus sign: only fields that cannot go below zero ask for it.
    inputmode: f.min !== undefined && f.min >= 0 ? "decimal" : undefined,
    "data-key": key,
    "aria-describedby": describedBy,
    onchange: (e: Event) => {
      const el = e.target as HTMLInputElement;
      const n = Number(el.value);
      if (el.value.trim() === "" || !Number.isFinite(n)) {
        el.value = shown;
        return;
      }
      const v = committed(f, n);
      el.value = displayNumber(v);
      apply(v);
    },
  });
}

/** One field's row. `key` names its control, so focus finds it again after a rebuild. */
export function fieldRow(f: Field, value: Value, apply: (v: Value) => void, key: string, mixed = false): HTMLElement {
  const help = f.help ? h("p", { class: "field-hint", id: uid("panel-help") }, f.help) : null;
  const label = mixed ? `${f.label} (mixed)` : f.label;
  let control: HTMLElement;
  if (f.kind === "bool") {
    const input = h("input", {
      type: "checkbox",
      role: "switch",
      checked: !mixed && value === true,
      "data-key": key,
      "aria-describedby": help?.id,
      onchange: (e: Event) => apply((e.target as HTMLInputElement).checked),
    });
    if (mixed) input.indeterminate = true;
    control = h("label", { class: "check" }, input, h("span", null, label));
  } else if (f.kind === "select") {
    const options = f.options ?? [];
    const select = h(
      "select",
      {
        // Named outright: the wrapping label's text would otherwise take in the option names.
        "aria-label": label,
        "data-key": key,
        "aria-describedby": help?.id,
        onchange: (e: Event) => {
          const picked = (e.target as HTMLSelectElement).value;
          const option = options.find((o) => String(o.value) === picked);
          if (option) apply(option.value);
        },
      },
      mixed && h("option", { value: "__mixed__", disabled: true }, "Mixed…"),
      options.map((o) => h("option", { value: String(o.value) }, o.label)),
      // An imported map can hold a value the list does not offer: show it rather than an empty box.
      !mixed && !options.some((o) => o.value === value) && h("option", { value: String(value) }, String(value)),
    );
    select.value = mixed ? "__mixed__" : String(value);
    control = h("label", { class: "field" }, h("span", { class: "field-label" }, label), select);
  } else if (f.kind === "colour") {
    const input = h("input", {
      type: "color",
      class: "editor-colour",
      value: colorHex(Number(value)),
      "data-key": key,
      "aria-describedby": help?.id,
      onchange: (e: Event) => apply(hexColor((e.target as HTMLInputElement).value)),
    });
    control = h("label", { class: "field panel-colour" }, h("span", { class: "field-label" }, label), input);
  } else {
    control = h("label", { class: "field" }, h("span", { class: "field-label" }, label), numberInput(f, Number(value), apply, key, mixed, help?.id));
  }
  const presets =
    f.presets &&
    h(
      "div",
      { class: "panel-presets", role: "group", "aria-label": `${f.label} presets` },
      f.presets.map((p) =>
        h(
          "button",
          { type: "button", "data-key": `${key}:${p.value}`, "aria-pressed": String(!mixed && p.value === value), onclick: () => apply(p.value) },
          p.label,
        ),
      ),
    );
  const zero = f.zeroHint && !mixed && value === 0 ? h("p", { class: "field-hint" }, f.zeroHint) : null;
  return h("div", { class: "panel-row" }, control, presets, help, zero);
}

/** Text a row or block is found by in the filter. */
export function searchText(...parts: (string | undefined)[]): string {
  return parts.filter(Boolean).join(" ").toLowerCase();
}

/** Each field's row, half fields side by side in twos. */
export function fieldList(fields: readonly Field[], row: (f: Field) => HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  let pair: HTMLElement | null = null;
  for (const f of fields) {
    const el = row(f);
    el.dataset.search = searchText(f.label, f.help);
    if (!f.half) {
      pair = null;
      out.push(el);
    } else if (pair) {
      pair.append(el);
      pair = null;
    } else {
      pair = h("div", { class: "panel-pair" }, el);
      out.push(pair);
    }
  }
  return out;
}

/** A group that is always open: its heading, then the rows. */
export function section(title: string, name: IconName, ...children: Child[]): HTMLElement {
  return h("section", { class: "panel-group", "data-group": title.toLowerCase() }, h("h3", null, icon(name, 20), title), children);
}

/** A disclosure that keeps what the user chose across rebuilds. */
export function fold(state: PanelState, id: string, defaultOpen: boolean, summary: Child[], ...children: Child[]): HTMLDetailsElement {
  const details: HTMLDetailsElement = h("details", { open: state.folds.get(id) ?? defaultOpen, "data-fold": id, "data-default-open": String(defaultOpen) });
  // A click (or Enter or Space) lands before the disclosure flips.
  details.append(h("summary", { "data-key": `fold:${id}`, onclick: () => state.folds.set(id, !details.open) }, icon("chevron-right", 18), summary));
  for (const child of children) {
    if (child instanceof Node) details.append(child);
  }
  return details;
}

/** Shared value across `items` for field `f`, plus whether the items disagree. */
function readMulti(items: readonly Obj[], f: Field, defaults: Obj): { value: Value; mixed: boolean } {
  const first = readField(items[0]!, f, defaults);
  return { value: first, mixed: items.some((o) => readField(o, f, defaults) !== first) };
}

/**
 * The groups of the edited `items` (one, or several of one kind). `set` gets each change. A rare group's heading says
 * how many of its values differ from the default, so a folded one still shows it is in use.
 */
export function fieldGroups(
  groups: readonly Group[],
  items: readonly Obj[],
  defaults: Obj,
  state: PanelState,
  set: (f: Field, v: Value) => void,
): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const g of groups) {
    const shown = g.fields.filter((f) => !f.inert || !items.every(f.inert));
    const note = shown.length < g.fields.length ? (g.note?.(items) ?? null) : null;
    if (shown.length === 0 && note === null) continue;
    const rows = fieldList(shown, (f) => {
      const { value, mixed } = readMulti(items, f, defaults);
      return fieldRow(f, value, (v) => set(f, v), `f:${f.key}`, mixed);
    });
    const noteEl = note === null ? null : h("p", { class: "field-hint", "data-unfiltered": "" }, note);
    if (!g.rare) {
      out.push(section(g.title, g.icon, rows, noteEl));
      continue;
    }
    const changed = items.length === 1 ? shown.filter((f) => readField(items[0]!, f, defaults) !== readField({}, f, defaults)).length : 0;
    const details = fold(
      state,
      `group:${g.title}`,
      false,
      [h("h3", null, icon(g.icon, 20), g.title), changed > 0 && h("span", { class: "panel-count" }, `${changed} changed`)],
      h("div", { class: "panel-rows" }, rows, noteEl),
    );
    details.className = "panel-group";
    details.dataset.group = g.title.toLowerCase();
    out.push(details);
  }
  return out;
}

/**
 * Shows the rows of `root` that match the filter: by their label or help text, or all of a group whose title matches.
 * Folds holding a match open while filtering. Parts marked `data-unfiltered` hide until the filter is cleared.
 */
export function applyFilter(root: HTMLElement, state: PanelState): void {
  const q = state.filter.trim().toLowerCase();
  const chosen = (d: HTMLDetailsElement): boolean => state.folds.get(d.dataset.fold!) ?? d.dataset.defaultOpen === "true";
  let found = false;
  for (const group of root.querySelectorAll<HTMLElement>("[data-group]")) {
    const all = q === "" || group.dataset.group!.includes(q);
    let matches = q === "";
    for (const row of group.querySelectorAll<HTMLElement>("[data-search]")) {
      const hit = all || row.dataset.search!.includes(q);
      row.hidden = !hit;
      matches ||= hit;
    }
    group.hidden = !matches;
    found ||= matches;
    if (group instanceof HTMLDetailsElement) group.open = q === "" ? chosen(group) : matches;
    for (const inner of group.querySelectorAll<HTMLDetailsElement>("details[data-fold]")) {
      const holds = q !== "" && inner.querySelector("[data-search]:not([hidden])") !== null;
      // A fold found by its own name stays as the player left it; one holding a match opens to show it.
      inner.hidden = q !== "" && !holds && (inner.dataset.search === undefined || inner.hidden);
      inner.open = holds || chosen(inner);
    }
  }
  for (const el of root.querySelectorAll<HTMLElement>("[data-unfiltered]")) el.hidden = q !== "";
  const empty = root.querySelector<HTMLElement>(".panel-nomatch");
  if (empty) empty.hidden = found;
}
