// Shared pieces of the map library UI: cached map codes, lazily drawn preview
// thumbnails, map cards and the tab strips. The library screen and the room's map picker use them.

import {
  getMap,
  listFavourites,
  listLibrary,
  listMine,
  type LibraryDetail,
  type LibraryMap,
  type LibraryQuery,
  type LibrarySort,
  type MapStatus,
  type Visibility,
} from "../account";
import type { HitboxMap, HitboxSearchBy, HitboxSort } from "../api";
import type { AppCtx } from "../ctx";
import { drawMapPreview } from "../render/preview";
import { h, type Child } from "./dom";
import { icon, type IconName } from "./icons";
import { tabKeys } from "./kit";

export type LibraryTab = "browse" | "mine" | "favourites" | "hitbox";

/** Milliseconds typing rests before a search starts. Hitbox.io searches are few per minute, our own list takes many. */
export function searchDelay(tab: LibraryTab): number {
  return tab === "hitbox" ? 300 : 120;
}

export const HITBOX_BROWSE_SORTS: readonly (readonly [HitboxSort, string])[] = [
  ["hot", "Hot"],
  ["top", "Top rated"],
  ["new", "Newest"],
  ["picks", "Picks"],
];

export const HITBOX_SEARCH_SORTS: readonly (readonly [HitboxSort, string])[] = [
  ["best", "Best"],
  ["new", "Newest"],
];

export const HITBOX_BY_OPTIONS: readonly (readonly [HitboxSearchBy, string])[] = [
  ["both", "Name & author"],
  ["name", "Map name"],
  ["author", "Author"],
];

export const SORT_LABELS: Record<LibrarySort, string> = {
  hot: "Hot",
  top: "Top rated",
  new: "New",
  plays: "Most played",
  picks: "Staff picks",
};

export const STATUS_LABELS: Record<MapStatus, string> = {
  pending: "Awaiting approval",
  approved: "Approved",
  rejected: "Rejected",
};

export const VISIBILITY_LABELS: Record<Visibility, string> = {
  public: "Public",
  unlisted: "Unlisted",
  private: "Private",
};

/** The code of each map at the revision it was fetched, so lists and thumbnails fetch each once. */
const codes = new Map<number, { rev: number; code: Promise<string> }>();

export function mapCode({ id, rev, key }: Pick<LibraryMap, "id" | "rev" | "key">): Promise<string> {
  const cached = codes.get(id);
  if (cached?.rev === rev) return cached.code;
  const code = getMap(id, key).then(
    (map) => map.code,
    (err: unknown) => {
      codes.delete(id);
      throw err;
    },
  );
  codes.set(id, { rev, code });
  return code;
}

/** Keeps the code that came with a map fetched whole, so `mapCode` does not fetch it again. */
export function keepCode({ id, rev, code }: LibraryDetail): void {
  codes.set(id, { rev, code: Promise.resolve(code) });
}

export function loadTab(tab: Exclude<LibraryTab, "hitbox">, query: LibraryQuery): Promise<LibraryMap[]> {
  if (tab === "browse") return listLibrary(query);
  return tab === "mine" ? listMine() : listFavourites();
}

interface Pending {
  ctx: AppCtx;
  code: () => Promise<string>;
}

const waiting = new WeakMap<Element, Pending>();
let observer: IntersectionObserver | undefined;

function onVisible(entries: IntersectionObserverEntry[]): void {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const job = waiting.get(entry.target);
    if (job === undefined) continue;
    observer?.unobserve(entry.target);
    waiting.delete(entry.target);
    void drawThumb(entry.target, job);
  }
}

async function drawThumb(box: Element, job: Pending): Promise<void> {
  const canvas = box.querySelector("canvas");
  if (!canvas) return;
  try {
    const code = await job.code();
    await job.ctx.engine();
    drawMapPreview(canvas, job.ctx.wasm.mapPreview(code));
  } catch {
    box.replaceChildren(h("span", { class: "thumb-missing" }, "No preview"));
  }
}

/**
 * A preview thumbnail of the map `code` loads. The code is fetched and drawn only
 * once the thumbnail scrolls near the viewport, so long lists stay cheap.
 */
export function lazyThumb(ctx: AppCtx, code: () => Promise<string>, class_ = "map-thumb"): HTMLElement {
  const box = h("span", { class: class_ }, h("canvas", { "aria-hidden": "true" }));
  waiting.set(box, { ctx, code });
  observer ??= new IntersectionObserver(onVisible, { rootMargin: "200px" });
  observer.observe(box);
  return box;
}

/** A preview thumbnail for a library map. */
export function previewThumb(ctx: AppCtx, map: LibraryMap, class_ = "map-thumb"): HTMLElement {
  return lazyThumb(ctx, () => mapCode(map), class_);
}

/** A preview thumbnail for a map whose code is already loaded (e.g. Hitbox.io search results). */
export function previewCodeThumb(ctx: AppCtx, code: string, class_ = "map-thumb"): HTMLElement {
  return lazyThumb(ctx, () => Promise.resolve(code), class_);
}

/** Draw a preview of a code the player is typing; resolves with an error message when it is not a valid map. */
export async function previewCode(ctx: AppCtx, canvas: HTMLCanvasElement, code: string): Promise<string | null> {
  try {
    await ctx.engine();
    drawMapPreview(canvas, ctx.wasm.mapPreview(code));
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Shown to an author whose public map has a save the public does not see yet. */
export const UPDATE_PENDING_NOTE = "Live version stays up until the update is approved.";

/** Under the visibility choice of a map. */
export const VISIBILITY_NOTE = "Public maps show in Browse once an admin approves them. Anyone with the link can see an unlisted map.";

/** Visibility and approval state of one of your own maps, e.g. "Public · Awaiting approval". */
export function mapState(map: LibraryMap): string {
  if (map.status === "rejected" && map.reject_reason) return `Rejected: ${map.reject_reason}`;
  const parts = [VISIBILITY_LABELS[map.visibility]];
  if (map.visibility === "public") parts.push(STATUS_LABELS[map.status]);
  if (map.update === "pending") parts.push("Update awaiting approval");
  if (map.update === "rejected") parts.push(map.reject_reason ? `Update refused: ${map.reject_reason}` : "Update refused");
  return parts.join(" · ");
}

/** A description as the server takes it: it refuses line breaks, tabs and every other control character. */
export function oneLine(text: string): string {
  return text.replace(/\s*\p{Cc}[\s\p{Cc}]*/gu, " ").trim();
}

/** The description field of the map dialogs, at the server's length limit. */
export function descriptionInput(value = ""): HTMLTextAreaElement {
  const input = h("textarea", { rows: 3, maxlength: 300, placeholder: "What is the map about? (optional)", autocomplete: "off" });
  input.value = value;
  return input;
}

/** "1 vote", "2 plays": a count with its word. */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** A row of tabs (`.tabs`), built once: a click or the arrow keys move the selection. `label` names the tablist. */
export function tabStrip<T extends string>(
  label: string,
  items: readonly (readonly [T, string, IconName?])[],
  current: T,
  onSelect: (value: T) => void,
): HTMLElement {
  const buttons = items.map(([value, text, glyph]) =>
    h(
      "button",
      {
        type: "button",
        class: "tab",
        role: "tab",
        "aria-selected": value === current ? "true" : "false",
        onclick: (e: Event) => {
          for (const b of buttons) b.setAttribute("aria-selected", String(b === e.currentTarget));
          onSelect(value);
        },
      },
      glyph ? icon(glyph, 16) : null,
      text,
    ),
  );
  const list = h("div", { class: "tabs", role: "tablist", "aria-label": label }, buttons);
  tabKeys(list);
  return list;
}

/**
 * Runs `load`, a grid's "More maps". Pressed from the keyboard, the first new card has the focus next: the button is
 * behind all of them then, or gone.
 */
export async function loadMore(ctx: AppCtx, grid: HTMLElement, load: () => Promise<void>): Promise<void> {
  const button = document.activeElement;
  const fromKeys = ctx.input.onKeyboardControl();
  const have = grid.children.length;
  await load();
  const now = document.activeElement;
  if (fromKeys && (now === button || now === document.body)) grid.children[have]?.querySelector("button")?.focus();
}

/** The library's tab strip (browse, mine, favourites, hitbox.io). */
export function tabBar(current: LibraryTab, onSelect: (tab: LibraryTab) => void): HTMLElement {
  return tabStrip(
    "Library",
    [
      ["browse", "Browse", "layout-grid"],
      ["mine", "Mine", "pencil-ruler"],
      ["favourites", "Favourites", "star"],
      ["hitbox", "Hitbox.io", "globe"],
    ] as const,
    current,
    onSelect,
  );
}

/** A card: the preview (with a chip over it, if any), the name, and a foot pinned to the bottom so a row's lines align. */
function card(thumb: HTMLElement, chip: Child, name: string, foot: Child[], onOpen: () => void): HTMLElement {
  return h(
    "button",
    { type: "button", class: "map-card", onclick: onOpen },
    thumb,
    chip,
    h("span", { class: "map-body" }, h("span", { class: "map-name" }, name), h("span", { class: "map-foot" }, foot)),
  );
}

/** Upvotes and downvotes; plays when the source counts them. A narrow card keeps "plays" for screen readers only. */
function cardStats(up: number, down: number, plays?: number): HTMLElement {
  return h(
    "span",
    { class: "map-stats num" },
    h("span", { title: "Upvotes" }, icon("thumbs-up", 14), String(up)),
    h("span", { title: "Downvotes" }, icon("thumbs-down", 14), String(down)),
    plays === undefined
      ? null
      : h("span", { title: "Plays" }, icon("play", 14), String(plays), h("span", { class: "map-plays-word" }, plays === 1 ? " play" : " plays")),
  );
}

/**
 * A map as a card: the preview, then name, author, votes and plays. A staff pick
 * gets a chip; `withState` (your own maps) shows the visibility and approval state instead of the author.
 * When `onDelete` is given, a corner delete button sits beside the card button.
 */
export function mapCard(
  ctx: AppCtx,
  map: LibraryMap,
  onOpen: () => void,
  withState = false,
  onDelete?: () => void,
): HTMLElement {
  const stats = cardStats(map.upvotes ?? Math.max(0, map.votes), map.downvotes ?? Math.max(0, -map.votes), map.plays);
  const foot = withState
    ? [stats, h("span", { class: "map-state" }, mapState(map))]
    : [h("span", { class: "map-meta" }, byline(map.author)), stats];
  const chip = map.pick ? h("span", { class: "chip map-pick" }, icon("award", 14), "Staff pick") : null;
  const del =
    onDelete === undefined
      ? null
      : h(
          "button",
          {
            type: "button",
            class: "map-card-delete",
            "aria-label": `Delete ${map.name}`,
            title: "Delete map",
            onclick: onDelete,
          },
          icon("trash-2", 16),
        );
  return h("li", { class: del !== null ? "map-card-wrap" : undefined }, card(previewThumb(ctx, map), chip, map.name, foot, onOpen), del);
}

/** Built cards by map id. `key` is the content a card was built from. */
export type CardCache = Map<number, { key: string; el: HTMLElement }>;

/** How many cards of maps outside the list stay built. */
const SPARE_CARDS = 100;

/**
 * The cards of `maps`. A card is built once and kept while its map and the tab stay the same, so a repaint keeps the drawn
 * previews. Cards that leave the list stay for a while: changing or clearing a search brings them back.
 */
export function keptCards(
  cache: CardCache,
  tab: LibraryTab,
  maps: readonly LibraryMap[],
  make: (map: LibraryMap) => HTMLElement,
): HTMLElement[] {
  const els = maps.map((map) => {
    const key = `${tab}|${JSON.stringify(map)}`;
    const cached = cache.get(map.id);
    if (cached?.key === key) return cached.el;
    const el = make(map);
    cache.set(map.id, { key, el });
    return el;
  });
  let extra = cache.size - maps.length - SPARE_CARDS;
  if (extra > 0) {
    const listed = new Set(maps.map((map) => map.id));
    for (const id of cache.keys()) {
      if (listed.has(id)) continue;
      cache.delete(id);
      if (--extra === 0) break;
    }
  }
  return els;
}

/** No break after "by": a long name otherwise leaves "by" alone on its line. */
const byline = (author: string): string => `by\u00a0${author}`;

/** A Hitbox.io map as a card: local WASM preview, name, author and votes. */
export function hitboxMapCard(ctx: AppCtx, map: HitboxMap, onOpen: () => void): HTMLElement {
  const foot = [h("span", { class: "map-meta" }, byline(map.author)), cardStats(map.upvotes, map.downvotes)];
  return h("li", null, card(previewCodeThumb(ctx, map.code), null, map.name, foot, onOpen));
}
