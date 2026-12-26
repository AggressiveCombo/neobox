// Map library: browse public maps (hot, top rated, new, most played, staff picks), your own
// maps (upload, search, rename, replace, delete one or many) and favourites. A map opens in a
// dialog with its Fastest Times, where it can be voted on, starred, copied, reported, opened
// in the editor, or played in a room. Browsing works signed out; the other tabs and voting need
// an account. The owner of an unlisted map copies its link here; the link opens the map's dialog for anyone.

import {
  ApiError,
  deleteMap,
  deleteMaps,
  errorText,
  favouriteMap,
  getMap,
  LIBRARY_PAGE_SIZE,
  listMakers,
  listRecords,
  mapLink,
  returnScreen,
  updateMap,
  uploadMap,
  voteMap,
  type LibraryMap,
  type LibrarySort,
  type MapRecord,
  type Visibility,
} from "../../account";
import { fetchHitboxMaps, MAP_REPORT_REASONS, sendReport, type HitboxMap, type HitboxSearchBy, type HitboxSort } from "../../api";
import type { AppCtx, ScreenFactory } from "../../ctx";
import type { ClientMsg } from "../../protocol";
import type { AppState } from "../../state";
import { h, placeChildren, type Child } from "../dom";
import { afterPress } from "../press";
import { icon, type IconName } from "../icons";
import { confirmDialog, field, openModal, page, pageHead, seg, setFieldError, uid, type SegOption } from "../kit";
import {
  HITBOX_BROWSE_SORTS,
  HITBOX_BY_OPTIONS,
  HITBOX_SEARCH_SORTS,
  SORT_LABELS,
  VISIBILITY_LABELS,
  VISIBILITY_NOTE,
  hitboxMapCard,
  loadMore,
  UPDATE_PENDING_NOTE,
  descriptionInput,
  keepCode,
  keptCards,
  loadTab,
  mapCard,
  mapCode,
  mapState,
  oneLine,
  plural,
  previewCode,
  previewCodeThumb,
  previewThumb,
  searchDelay,
  tabBar,
  type CardCache,
  type LibraryTab,
} from "../map-list";
import { signInPrompt } from "./account";
import { queueEditorMap } from "./editor-entry";
import { guestName, nameProblem, readStoredName } from "./menu";
import { creditLine, originOf, rememberOrigin } from "../../editor/origins";

const PREVIEW_DELAY_MS = 300;
const ROOM_WAIT_MS = 15_000;
const ROOM_MAX_PLAYERS = 32;
const TICKS_PER_SECOND = 30;
const SORTS: readonly (readonly [LibrarySort, string])[] = (["hot", "top", "new", "plays", "picks"] as const).map(
  (s) => [s, SORT_LABELS[s]] as const,
);
const VISIBILITY_OPTIONS: SegOption<Visibility>[] = (["public", "unlisted", "private"] as const).map((v) => ({
  value: v,
  label: VISIBILITY_LABELS[v],
}));

const REPORT_OPTIONS: SegOption<string>[] = MAP_REPORT_REASONS.map((r) => ({ value: r.label, label: r.label }));

/** The map dialog: the map as last fetched, and the element its counts and actions are painted into. */
interface Detail {
  id: number;
  map: LibraryMap;
  info: HTMLElement;
  close(): void;
}

/** The Fastest Times table, fastest first. */
function recordsTable(rows: MapRecord[]): HTMLElement {
  return h(
    "table",
    { class: "data" },
    h(
      "thead",
      null,
      h("tr", null, h("th", { scope: "col" }, "Rank"), h("th", { scope: "col" }, "Name"), h("th", { scope: "col" }, "Time"), h("th", { scope: "col" }, "Date")),
    ),
    h(
      "tbody",
      null,
      rows.map((r) =>
        h(
          "tr",
          null,
          h("td", { class: "num" }, String(r.rank)),
          h("td", null, r.name),
          h("td", { class: "num" }, (r.ticks / TICKS_PER_SECOND).toFixed(2) + " s"),
          h("td", { class: "num" }, new Date(r.date * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })),
        ),
      ),
    ),
  );
}

/** A room name the server accepts (letters, digits, spaces, underscores; 15 characters), from a map name. */
function roomName(mapName: string): string {
  const clean = mapName.replace(/[^A-Za-z0-9 _]/g, "").trim().slice(0, 15).trim();
  return clean === "" ? "Library room" : clean;
}

/** The map of a share link (see `mapLink`), for the library to open the next time it mounts. */
let queuedLink: { id: number; key: string } | null = null;

export function queueLibraryMap(link: { id: number; key: string }): void {
  queuedLink = link;
}

export const libraryScreen: ScreenFactory = (ctx) => {
  const { store } = ctx;
  let tab: LibraryTab = "browse";
  let sort: LibrarySort = "hot";
  let hitboxSort: HitboxSort = "hot";
  let hitboxBy: HitboxSearchBy = "both";
  let q = "";
  let pageNo = 0;
  let hitboxOffset = 0;
  let more = false;
  let maps: LibraryMap[] = [];
  let hitboxMaps: HitboxMap[] = [];
  let seq = 0;
  let busy = false;
  /** Picking your maps to delete (the Mine tab): the ids picked so far. */
  let selecting = false;
  const selected = new Set<number>();
  let detail: Detail | null = null;
  let hitboxDetail: { map: HitboxMap; info: HTMLElement; close(): void } | null = null;
  let searchTimer: number | undefined;
  let previewTimer: number | undefined;
  let hitboxAbort: AbortController | null = null;

  const status = h("p", { class: "status", role: "status", "aria-live": "polite" });
  const emptyBox = h("div", { class: "library-empty", hidden: true });
  const scope = tabBar(tab, selectTab);
  const gate = h("div", { class: "library-gate", hidden: true });

  const searchInput = h("input", {
    type: "search",
    placeholder: "Search maps",
    "aria-label": "Search maps",
    "aria-keyshortcuts": "/",
    autocomplete: "off",
    spellcheck: "false",
    maxlength: 50,
    oninput: onSearch,
  });
  const searchWrap = h("div", { class: "library-search" }, icon("search", 18), searchInput);
  const sortSelect = h(
    "select",
    { "aria-label": "Sort maps", onchange: () => selectSort(sortSelect.value as LibrarySort) },
    SORTS.map(([value, label]) => h("option", { value }, label)),
  );
  const sortWrap = h("div", { class: "library-sort" }, icon("arrow-up-down", 18), sortSelect);
  const hitboxSortSelect = h("select", {
    "aria-label": "Sort Hitbox.io maps",
    onchange: () => {
      hitboxSort = hitboxSortSelect.value as HitboxSort;
      reload();
    },
  });
  const hitboxSortWrap = h("div", { class: "library-sort", hidden: true }, icon("arrow-up-down", 18), hitboxSortSelect);
  const hitboxBySelect = h(
    "select",
    {
      "aria-label": "Search in",
      onchange: () => {
        hitboxBy = hitboxBySelect.value as HitboxSearchBy;
        reload();
      },
    },
    HITBOX_BY_OPTIONS.map(([value, label]) => h("option", { value }, label)),
  );
  const hitboxByWrap = h("div", { class: "library-sort", hidden: true }, icon("sliders-horizontal", 18), hitboxBySelect);
  const uploadBtn = h("button", { type: "button", class: "primary", onclick: () => openUpload() }, icon("upload", 18), "Upload a map");
  // Clearing out your own maps: pick several, delete them in one go.
  const selectBtn = h("button", { type: "button", onclick: () => setSelecting(true) }, icon("check", 18), "Select");
  const selectAllBtn = h("button", { type: "button", onclick: () => selectShown() }, icon("check", 18), "Select all");
  const deleteSelectedBtn = h("button", { type: "button", class: "danger", onclick: () => void deleteSelected() });
  const cancelSelectBtn = h("button", { type: "button", class: "quiet", "data-escape": true, onclick: () => setSelecting(false) }, icon("x", 18), "Cancel");
  const selectBar = h("div", { class: "library-select" }, selectAllBtn, deleteSelectedBtn, cancelSelectBtn);
  const toolbar = h("div", { class: "library-toolbar" }, searchWrap, sortWrap, hitboxSortWrap, hitboxByWrap, selectBtn, selectBar, uploadBtn);

  const grid = h("ul", { class: "map-grid", "aria-label": "maps" });
  const moreBtn = h(
    "button",
    {
      type: "button",
      class: "library-more",
      hidden: true,
      onclick: () => {
        if (tab !== "hitbox") pageNo += 1;
        void loadMore(ctx, grid, () => load(true));
      },
    },
    icon("chevron-down", 18),
    "More maps",
  );

  const makersList = h("ol", { class: "library-makers-list" });
  const makersStatus = h("p", { class: "status", role: "status", "aria-live": "polite" });
  const makers = h(
    "section",
    { class: "library-makers panel", "aria-label": "top makers this week", hidden: true },
    h("h2", null, icon("trophy", 20), "Top makers this week"),
    h("p", { class: "library-makers-hint" }, "Upvotes and plays on their maps."),
    makersStatus,
    makersList,
  );

  function needAccount(what: string): boolean {
    if (store.state.account !== null) return false;
    ctx.toast(`Sign in to ${what}.`, "error");
    return true;
  }

  function syncHitboxSortOptions(): void {
    const searching = q !== "";
    const opts = searching ? HITBOX_SEARCH_SORTS : HITBOX_BROWSE_SORTS;
    if (!opts.some(([v]) => v === hitboxSort)) {
      hitboxSort = opts[0][0];
    }
    hitboxSortSelect.replaceChildren(...opts.map(([value, label]) => h("option", { value }, label)));
    hitboxSortSelect.value = hitboxSort;
    hitboxByWrap.hidden = tab !== "hitbox" || !searching;
  }

  function paintChrome(): void {
    const browse = tab === "browse";
    const hitbox = tab === "hitbox";
    const signedOut = !browse && !hitbox && store.state.account === null;
    const mine = tab === "mine" && !signedOut;
    sortSelect.value = sort;
    searchInput.placeholder = hitbox ? "Search Hitbox.io maps" : mine ? "Search your maps" : "Search maps";
    searchWrap.hidden = !browse && !hitbox && !mine;
    sortWrap.hidden = !browse;
    hitboxSortWrap.hidden = !hitbox;
    syncHitboxSortOptions();
    paintSelection();
    toolbar.hidden = searchWrap.hidden && uploadBtn.hidden;
    makers.hidden = !browse;
    grid.hidden = signedOut;
    gate.hidden = !signedOut;
    if (signedOut) {
      const text = tab === "mine" ? "Sign in to see and upload your maps. Maps you saved on this device without an account are in the Map editor, under Menu." : "Sign in to see your favourite maps.";
      gate.replaceChildren(signInPrompt(ctx, tab === "mine" ? "library-big" : "star", text));
    } else {
      gate.replaceChildren();
    }
  }

  /** The maps on screen: your own are searched here, the other tabs by the server. */
  function shownMaps(): LibraryMap[] {
    const wanted = q.toLowerCase();
    return tab === "mine" && wanted !== "" ? maps.filter((m) => m.name.toLowerCase().includes(wanted)) : maps;
  }

  function paintSelection(): void {
    const mine = tab === "mine" && store.state.account !== null;
    uploadBtn.hidden = !mine || selecting;
    selectBtn.hidden = !mine || selecting || maps.length === 0;
    selectBar.hidden = !selecting;
    deleteSelectedBtn.disabled = selected.size === 0;
    deleteSelectedBtn.replaceChildren(icon("trash-2", 18), selected.size === 0 ? "Delete" : `Delete ${plural(selected.size, "map")}`);
    grid.classList.toggle("is-selecting", selecting);
    for (const [id, { el }] of cards) {
      const card = el.querySelector(".map-card");
      if (selecting) card?.setAttribute("aria-pressed", String(selected.has(id)));
      else card?.removeAttribute("aria-pressed");
    }
  }

  function setSelecting(on: boolean): void {
    selecting = on;
    selected.clear();
    paintSelection();
  }

  function toggleSelected(id: number): void {
    if (!selected.delete(id)) selected.add(id);
    paintSelection();
  }

  function selectShown(): void {
    for (const m of shownMaps()) selected.add(m.id);
    paintSelection();
  }

  function forget(ids: readonly number[]): void {
    for (const id of ids) {
      cards.delete(id);
      selected.delete(id);
    }
    maps = maps.filter((m) => !ids.includes(m.id));
    paintList();
  }

  async function deleteSelected(): Promise<void> {
    const ids = [...selected];
    const ok = await confirmDialog({
      title: `Delete ${plural(ids.length, "map")}?`,
      message: "They are removed from your library and this cannot be undone.",
      action: "Delete",
    });
    if (!ok) return;
    deleteSelectedBtn.disabled = true;
    const deleted: number[] = [];
    try {
      try {
        deleted.push(...(await deleteMaps(ids)));
      } catch (err) {
        // A server without bulk delete (it answers "not found" or "not allowed"): one at a time.
        if (!(err instanceof ApiError && (err.status === 404 || err.status === 405))) throw err;
        for (const id of ids) {
          await deleteMap(id);
          deleted.push(id);
        }
      }
      ctx.toast(`${plural(deleted.length, "map")} deleted.`);
      selecting = false;
    } catch (err) {
      ctx.toast(errorText(err), "error");
    }
    forget(deleted);
  }

  function selectTab(next: LibraryTab): void {
    if (next === tab) return;
    tab = next;
    selecting = false;
    selected.clear();
    maps = [];
    hitboxMaps = [];
    grid.replaceChildren();
    moreBtn.hidden = true;
    paintChrome();
    reload();
  }

  function selectSort(next: LibrarySort): void {
    if (next === sort) return;
    sort = next;
    paintChrome();
    reload();
  }

  function onSearch(): void {
    clearTimeout(searchTimer);
    searchTimer = window.setTimeout(applySearch, searchDelay(tab));
  }

  function applySearch(): void {
    clearTimeout(searchTimer);
    searchTimer = undefined;
    q = searchInput.value.trim();
    if (tab === "hitbox") syncHitboxSortOptions();
    if (tab === "mine") paintList();
    else reload();
  }

  function clearSearch(): void {
    searchInput.value = "";
    applySearch();
    searchInput.focus();
  }

  function reload(): void {
    pageNo = 0;
    hitboxOffset = 0;
    void load(false);
  }

  async function loadMakers(): Promise<void> {
    try {
      const got = await listMakers();
      makersList.replaceChildren(
        ...got.map((m) => h("li", null, h("span", { class: "maker-name" }, m.name), h("span", { class: "maker-score num" }, String(m.score)))),
      );
      makersStatus.textContent = got.length === 0 ? "Nobody has earned votes or plays this week yet." : "";
    } catch (err) {
      makersStatus.textContent = errorText(err);
    }
  }

  /**
   * While a fresh list loads, the layout is marked `is-loading`: on one-column screens the top makers panel sits under
   * the list and waits for it (library.css), so the cards or the empty state arriving do not push it down (E74).
   */
  function settled(): void {
    layout.classList.remove("is-loading");
  }

  async function load(append: boolean): Promise<void> {
    const req = ++seq;
    hitboxAbort?.abort();
    hitboxAbort = null;
    if (!append) layout.classList.add("is-loading");

    if (tab === "hitbox") {
      const controller = new AbortController();
      hitboxAbort = controller;
      status.textContent = q !== "" ? "Searching Hitbox.io…" : "Loading Hitbox.io maps…";
      emptyBox.hidden = true;
      if (!append) moreBtn.hidden = true;
      try {
        const res = await fetchHitboxMaps({ q, sort: hitboxSort, by: hitboxBy, offset: hitboxOffset }, controller.signal);
        if (req !== seq) return;
        hitboxMaps = append ? [...hitboxMaps, ...res.maps] : res.maps;
        more = res.more && res.next_offset !== null;
        if (res.next_offset !== null) hitboxOffset = res.next_offset;
      } catch (err) {
        if (req !== seq) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        loadFailed(err, append);
        return;
      } finally {
        if (hitboxAbort === controller) hitboxAbort = null;
      }
      afterPress(() => {
        if (req !== seq) return;
        paintHitboxList(!append);
        settled();
      });
      return;
    }

    if (tab !== "browse" && store.state.account === null) {
      maps = [];
      more = false;
      grid.replaceChildren();
      moreBtn.hidden = true;
      emptyBox.hidden = true;
      status.textContent = "";
      settled();
      return;
    }
    status.textContent = "Loading…";
    emptyBox.hidden = true;
    try {
      const got = await loadTab(tab, { sort, q, page: pageNo });
      if (req !== seq) return;
      more = tab === "browse" && got.length === LIBRARY_PAGE_SIZE;
      maps = append ? [...maps, ...got] : got;
    } catch (err) {
      if (req === seq) {
        if (append) pageNo -= 1;
        loadFailed(err, append);
      }
      return;
    }
    afterPress(() => {
      if (req !== seq) return;
      paintList(!append);
      settled();
    });
  }

  /** A failed next page keeps what is on screen; a failed list clears it, so old maps never pass for the answer. */
  function loadFailed(err: unknown, append: boolean): void {
    status.textContent = "";
    if (append) {
      ctx.toast(errorText(err), "error");
    } else {
      maps = [];
      hitboxMaps = [];
      grid.replaceChildren();
      moreBtn.hidden = true;
      showEmpty("triangle-alert", errorText(err), h("button", { type: "button", onclick: () => reload() }, icon("refresh-cw", 18), "Try again"));
    }
    settled();
  }

  function showEmpty(glyph: IconName, text: string, next: HTMLElement | null): void {
    emptyBox.replaceChildren(icon(glyph, 40), h("p", { role: glyph === "triangle-alert" ? "alert" : undefined }, text), ...(next ? [next] : []));
    emptyBox.hidden = false;
  }

  /** An empty list says why, and offers the way on. Your own maps' way on is Upload, in the toolbar. */
  function paintEmpty(): void {
    const searched = q !== "" && tab !== "favourites" && (tab !== "mine" || maps.length > 0);
    const button = (glyph: IconName, label: string, onclick: () => void): HTMLElement =>
      h("button", { type: "button", onclick }, icon(glyph, 18), label);
    if (searched) {
      const text = tab === "mine" ? `None of your maps match "${q}".` : tab === "hitbox" ? `No Hitbox.io maps match "${q}".` : `No maps match "${q}".`;
      showEmpty("search-x", text, button("x", "Clear search", clearSearch));
    } else if (tab === "mine") {
      showEmpty("inbox", "No maps yet. Upload one; it shows in Browse once an admin approves it.", null);
    } else if (tab === "favourites") {
      // the first tab is Browse
      showEmpty("inbox", "No favourites yet. Star a map to keep it here.", button("search", "Browse maps", () => scope.querySelector<HTMLElement>('[role="tab"]')?.click()));
    } else if (tab === "hitbox") {
      showEmpty("inbox", "No maps found on Hitbox.io.", null);
    } else {
      const toEditor = button("pencil-ruler", "Open the map editor", () => store.set({ screen: "editor", editorForRoom: false }));
      showEmpty("inbox", "No maps yet. Maps show here once an admin approves them.", toEditor);
    }
  }

  function paintHitboxList(fresh = false): void {
    grid.classList.toggle("enter", fresh);
    if (fresh) {
      grid.replaceChildren(...hitboxMaps.map((m) => hitboxMapCard(ctx, m, () => openHitboxDetail(m))));
    } else {
      const have = grid.children.length;
      grid.append(...hitboxMaps.slice(have).map((m) => hitboxMapCard(ctx, m, () => openHitboxDetail(m))));
    }
    status.textContent = "";
    if (hitboxMaps.length === 0) paintEmpty();
    else emptyBox.hidden = true;
    moreBtn.hidden = !more;
  }

  const cards: CardCache = new Map();

  /** Paint the cards. In a `fresh` list (not a refresh) the cards that were not there rise in once. */
  function paintList(fresh = false): void {
    grid.classList.toggle("enter", fresh);
    const list = shownMaps();
    const els = keptCards(cards, tab, list, (m) => {
      const onDel = tab === "mine" ? () => void confirmAndDelete(m) : undefined;
      return mapCard(ctx, m, () => (selecting ? toggleSelected(m.id) : openDetail(m)), tab === "mine", onDel);
    });
    placeChildren(grid, els);
    status.textContent = "";
    if (list.length === 0) paintEmpty();
    else emptyBox.hidden = true;
    moreBtn.hidden = !more;
    paintSelection();
  }

  /** Shows a map's new state on its card and in its dialog. The favourites tab lists the starred maps, so there it comes or goes. */
  function show(fresh: LibraryMap): void {
    const listed = maps.some((m) => m.id === fresh.id);
    if (tab === "favourites" && listed !== (fresh.favourite === true)) maps = listed ? maps.filter((m) => m.id !== fresh.id) : [fresh, ...maps];
    else maps = maps.map((m) => (m.id === fresh.id ? fresh : m));
    paintList();
    if (detail?.id === fresh.id) {
      detail.map = fresh;
      paintInfo();
    }
  }

  /** Shows what the server has once no press is held, unless the player has changed the map again meanwhile. */
  function settle(fresh: LibraryMap): void {
    afterPress(() => {
      if (!sending.has(fresh.id)) show(fresh);
    });
  }

  /** Reload one map's counts and flags. */
  async function refresh({ id, key }: LibraryMap): Promise<void> {
    let fresh: LibraryMap;
    try {
      const { code: _, ...map } = await getMap(id, key);
      fresh = map;
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) throw err;
      // An unlisted map opened through the star alone closes with it.
      forget([id]);
      if (detail?.id === id) detail.close();
      ctx.toast("You can't open that map again without its link.");
      return;
    }
    // the key of a followed link stays with the map
    fresh.key ??= key;
    settle(fresh);
  }

  /** Maps with a vote or star on its way: the map as the server has it, and the changes still to be answered. */
  const sending = new Map<number, { held: LibraryMap; left: number; last: Promise<void> }>();

  /** Shows `next` at once and sends the change, one after the other for each map. A refused change is taken back. */
  function change(map: LibraryMap, next: LibraryMap, send: () => Promise<void>): void {
    const job = sending.get(map.id) ?? { held: map, left: 0, last: Promise.resolve() };
    sending.set(map.id, job);
    job.left += 1;
    show(next);
    job.last = job.last.then(async () => {
      try {
        await send();
        job.held = next;
      } catch (err) {
        ctx.toast(errorText(err), "error");
      }
      job.left -= 1;
      if (job.left > 0) return;
      sending.delete(map.id);
      settle(job.held);
      // the votes of others since the list was loaded; without them the page is still right about your own
      await refresh(job.held).catch(() => {});
    });
  }

  function vote(map: LibraryMap, v: 1 | -1): void {
    if (needAccount("vote")) return;
    const had = map.my_vote ?? 0;
    const next = had === v ? 0 : v;
    const upvotes = (map.upvotes ?? Math.max(0, map.votes)) + Number(next === 1) - Number(had === 1);
    const downvotes = (map.downvotes ?? Math.max(0, -map.votes)) + Number(next === -1) - Number(had === -1);
    change(map, { ...map, my_vote: next, upvotes, downvotes, votes: upvotes - downvotes }, () => voteMap(map.id, next, map.key));
  }

  function toggleFavourite(map: LibraryMap): void {
    if (needAccount("star maps")) return;
    const on = map.favourite !== true;
    const favourites = map.favourites + (on ? 1 : -1);
    change(map, { ...map, favourites, favourite: on }, () => favouriteMap(map.id, on, map.key));
  }

  /** Puts what `text` gives on the clipboard and says `done`. */
  async function copy(text: () => string | Promise<string>, done: string): Promise<void> {
    try {
      const value = await text();
      if (!navigator.clipboard) throw new Error("Copying needs a secure connection.");
      await navigator.clipboard.writeText(value);
      ctx.toast(done);
    } catch (err) {
      ctx.toast(errorText(err), "error");
    }
  }

  /** The Fastest Times of a library map: the table, or how to set the first one. */
  function recordsSection({ id, key }: LibraryMap): HTMLElement {
    const text = h("p", { class: "status", role: "status", "aria-live": "polite" }, "Fetching…");
    const body = h("div");
    // It scrolls sideways when the table is wider (large text, phones): focusable and named, so the keyboard can scroll it.
    const section = h("section", { class: "map-records", tabindex: "0", "aria-label": "Fastest Times" }, h("h3", null, icon("timer", 20), "Fastest Times"), text, body);
    listRecords(id, key).then(
      (rows) => {
        if (!section.isConnected) return;
        if (rows.length === 0) {
          text.textContent = "No times yet. A race map keeps each finish time when its room has record mode on (/set recordMode true in chat).";
          return;
        }
        text.textContent = "";
        body.replaceChildren(recordsTable(rows));
      },
      (err: unknown) => {
        if (section.isConnected) text.textContent = errorText(err);
      },
    );
    return section;
  }

  /** The play action for the room the viewer is in: the host sets the map; a new room is made otherwise. */
  function roomAction(map: LibraryMap): HTMLElement | null {
    const { room, myId } = store.state;
    if (room !== null) {
      const host = room.quick === null && room.players.some((p) => p.id === myId && p.host);
      if (!host) return h("p", { class: "status" }, "Only the room's host can change the room's map.");
      return h("button", { type: "button", class: "primary", onclick: () => void useInRoom(map) }, icon("play", 18), "Use in my room");
    }
    return h("button", { type: "button", class: "primary", onclick: () => void playInNewRoom(map) }, icon("play", 18), "Play in a new room");
  }

  /**
   * The message that makes `map` the room's map. A room loads a library map's public version, so your own map with a
   * newer save waiting for review is sent as its code instead.
   */
  async function roomMapMessage(map: LibraryMap): Promise<ClientMsg> {
    // A refused update leaves no newer save waiting: by id the room collects the map's votes and records.
    if (map.update !== "pending") return { t: "set_library_map", id: map.id, key: map.key };
    const latest = await getMap(map.id);
    return { t: "set_map", code: latest.code, name: latest.name };
  }

  async function useInRoom(map: LibraryMap): Promise<void> {
    let message: ClientMsg;
    try {
      message = await roomMapMessage(map);
    } catch (err) {
      ctx.toast(errorText(err), "error");
      return;
    }
    ctx.send(message);
    detail?.close();
    ctx.toast(`${map.name} is the room's map.`);
    store.set({ screen: returnScreen(store.state) });
  }

  async function playInNewRoom(map: LibraryMap): Promise<void> {
    let message: ClientMsg;
    try {
      message = await roomMapMessage(map);
    } catch (err) {
      ctx.toast(errorText(err), "error");
      return;
    }
    newRoomWith(message, map.name);
    detail?.close();
  }

  /**
   * A new room that plays the map `message` sets. The server answers with the room's state, which moves the app to the
   * room screen; the map is sent then. A tab that has not been on a server screen yet connects first.
   */
  function newRoomWith(message: ClientMsg, mapName: string): void {
    if (!navigator.onLine) {
      ctx.toast("You are offline: rooms need the server.", "error");
      return;
    }
    let asked = false;
    const step = (s: AppState): void => {
      if (s.room !== null) {
        clearTimeout(timer);
        unsubscribe();
        ctx.send(message);
      } else if (!asked && s.serverName !== "") {
        asked = true;
        ctx.send({ t: "create_room", name: roomName(mapName), password: null, max_players: ROOM_MAX_PLAYERS, public: true });
      }
    };
    const unsubscribe = store.subscribe(step);
    // Give up waiting if the room never arrives.
    const timer = setTimeout(unsubscribe, ROOM_WAIT_MS);
    if (store.state.serverName !== "") return step(store.state);
    const stored = store.state.name || readStoredName();
    ctx.play(store.state.account?.name ?? (nameProblem(stored) === null ? stored : guestName()));
  }

  /** The window's description, when the maker wrote one. */
  function descLine(text: string): HTMLElement | null {
    return text === "" ? null : h("p", { class: "map-desc" }, text);
  }

  function openHitboxDetail(map: HitboxMap): void {
    // A room gets only the code, and Copy code copies only it: the editor and Upload look the author up by it.
    rememberOrigin(map.code, { id: map.id, name: map.name, author: map.author });
    const info = h("div", { class: "map-info" });
    const modal = openModal({
      title: map.name,
      body: [previewCodeThumb(ctx, map.code, "detail-thumb"), info],
      onclose: () => {
        hitboxDetail = null;
      },
    });
    modal.dialog.classList.add("map-dialog");
    hitboxDetail = { map, info, close: modal.close };
    paintHitboxInfo();
  }

  function hitboxRoomAction(map: HitboxMap): HTMLElement {
    const { room, myId } = store.state;
    if (room !== null) {
      const host = room.quick === null && room.players.some((p) => p.id === myId && p.host);
      if (!host) return h("p", { class: "status" }, "Only the room's host can change the room's map.");
      return h("button", { type: "button", class: "primary", onclick: () => useHitboxInRoom(map) }, icon("play", 18), "Use in my room");
    }
    return h("button", { type: "button", class: "primary", onclick: () => playHitboxInNewRoom(map) }, icon("play", 18), "Play in a new room");
  }

  function useHitboxInRoom(map: HitboxMap): void {
    ctx.send({ t: "set_map", code: map.code, name: map.name });
    hitboxDetail?.close();
    ctx.toast(`${map.name} is the room's map.`);
    store.set({ screen: returnScreen(store.state) });
  }

  function playHitboxInNewRoom(map: HitboxMap): void {
    newRoomWith({ t: "set_map", code: map.code, name: map.name }, map.name);
    hitboxDetail?.close();
  }

  function paintHitboxInfo(): void {
    if (hitboxDetail === null) return;
    const { map, info } = hitboxDetail;
    info.replaceChildren(
      ...[
        h("p", { class: "map-byline" }, `by ${map.author}`, h("span", { class: "chip" }, icon("globe", 14), "Hitbox.io")),
        descLine(map.description),
      ].filter((el) => el !== null),
      h("div", { class: "map-play" }, hitboxRoomAction(map)),
      h(
        "p",
        { class: "map-stats num" },
        h("span", { title: "Upvotes on Hitbox.io" }, icon("thumbs-up", 14), String(map.upvotes)),
        h("span", { title: "Downvotes on Hitbox.io" }, icon("thumbs-down", 14), String(map.downvotes)),
      ),
      h(
        "div",
        { class: "map-actions" },
        h(
          "button",
          {
            type: "button",
            onclick: () => {
              queueEditorMap({ name: map.name, code: map.code, origin: { id: map.id, name: map.name, author: map.author } });
              hitboxDetail?.close();
              store.set({ screen: "editor", editorForRoom: false });
            },
          },
          icon("pencil-ruler", 18),
          "Open in editor",
        ),
        h(
          "button",
          {
            type: "button",
            onclick: () => {
              void navigator.clipboard
                .writeText(map.code)
                .then(() => ctx.toast("Code copied."))
                .catch(() => ctx.toast("Could not copy the map code.", "error"));
            },
          },
          icon("copy", 18),
          "Copy code",
        ),
      ),
    );
  }

  function openDetail(map: LibraryMap): void {
    const info = h("div", { class: "map-info" });
    let thumb = previewThumb(ctx, map, "detail-thumb");
    const body: Child[] = [thumb, info];
    let heading: Element | null = null;
    if (store.state.account?.name === map.author) {
      body.push(
        ownSection(map, (saved, newCode) => {
          if (heading) heading.textContent = saved.name;
          if (!newCode) return;
          const redrawn = previewThumb(ctx, saved, "detail-thumb");
          thumb.replaceWith(redrawn);
          thumb = redrawn;
        }),
      );
    }
    body.push(recordsSection(map));
    const modal = openModal({
      title: map.name,
      body,
      onclose: () => {
        detail = null;
      },
    });
    heading = modal.dialog.querySelector(".modal-head h2");
    modal.dialog.classList.add("map-dialog");
    detail = { id: map.id, map, info, close: modal.close };
    paintInfo();
  }

  /** The dialog of the map a share link names. */
  async function openLinked({ id, key }: { id: number; key: string }): Promise<void> {
    try {
      const map = await getMap(id, key);
      // left the library, or opened another map, while it loaded
      if (!el.isConnected || detail !== null) return;
      map.key ??= key;
      keepCode(map);
      openDetail(map);
    } catch (err) {
      if (!el.isConnected) return;
      if (!(err instanceof ApiError && err.status === 404)) {
        ctx.toast(errorText(err), "error");
        return;
      }
      openModal({
        title: "Map not found",
        body: [h("p", null, "This link does not open a map. Its author may have made the map private or deleted it, or the link may have a typo.")],
      });
    }
  }

  /** Open one of your maps in the editor, linked, so Save updates it. */
  async function openInEditor(map: LibraryMap): Promise<void> {
    try {
      const { code, ...link } = await getMap(map.id);
      queueEditorMap({ name: link.name, code, link });
      detail?.close();
      store.set({ screen: "editor", editorForRoom: false });
    } catch (err) {
      ctx.toast(errorText(err), "error");
    }
  }

  /** The byline, description, play button, votes and other actions of the open map. Repainted after every change. */
  function paintInfo(): void {
    if (detail === null) return;
    const { map, info } = detail;
    const own = store.state.account?.name === map.author;
    const starred = map.favourite === true;
    // The count sits on its button, so voting reads as the action it is. The server refuses votes on your own map;
    // a guest's press asks them to sign in (vote).
    const voteBtn = (v: 1 | -1, label: string, glyph: IconName, count: number): HTMLElement =>
      h(
        "button",
        {
          type: "button",
          "aria-pressed": map.my_vote === v ? "true" : "false",
          disabled: own,
          title: own ? "You can't vote on your own map" : undefined,
          onclick: () => vote(map, v),
        },
        icon(glyph, 18),
        label,
        h("span", { class: "map-count num", title: `${label}s` }, String(count)),
      );
    info.replaceChildren(
      ...[
        h(
          "p",
          { class: "map-byline" },
          `by ${map.author} · ${plural(map.plays, "play")}`,
          map.pick ? h("span", { class: "chip" }, icon("award", 14), "Staff pick") : null,
        ),
        own ? h("p", { class: map.status === "rejected" ? "map-state is-rejected" : "map-state" }, mapState(map)) : null,
        map.update === "pending" ? h("p", { class: "field-hint" }, UPDATE_PENDING_NOTE) : null,
        descLine(map.description),
      ].filter((el) => el !== null),
      h("div", { class: "map-play" }, roomAction(map)),
      h(
        "div",
        { class: "map-actions" },
        voteBtn(1, "Upvote", "thumbs-up", map.upvotes ?? Math.max(0, map.votes)),
        voteBtn(-1, "Downvote", "thumbs-down", map.downvotes ?? Math.max(0, -map.votes)),
        h(
          "button",
          { type: "button", class: "map-star-btn", "aria-pressed": starred ? "true" : "false", onclick: () => toggleFavourite(map) },
          icon("star", 18),
          starred ? "Starred" : "Star",
        ),
        h("button", { type: "button", onclick: () => void copy(() => mapCode(map), "Map code copied.") }, icon("copy", 18), "Copy code"),
        own && map.visibility === "unlisted" && map.status === "approved" && map.key !== undefined
          ? h("button", { type: "button", onclick: () => void copy(() => mapLink(map.id, map.key!), "Link copied.") }, icon("link", 18), "Copy link")
          : null,
        own ? h("button", { type: "button", onclick: () => void openInEditor(map) }, icon("pencil-ruler", 18), "Open in editor") : null,
      ),
    );
    if (!own) info.append(h("button", { type: "button", class: "quiet map-report", onclick: () => openReport(map) }, icon("octagon-alert", 18), "Report map"));
  }

  async function confirmAndDelete(map: LibraryMap): Promise<void> {
    const ok = await confirmDialog({
      title: `Delete "${map.name}"?`,
      message: "This cannot be undone.",
      action: "Delete map",
    });
    if (!ok) return;
    try {
      await deleteMap(map.id);
      forget([map.id]);
      if (detail?.id === map.id) detail.close();
      ctx.toast("Map deleted.");
    } catch (err) {
      ctx.toast(errorText(err), "error");
    }
  }

  /** A map code field with a preview of what is in it; `check` tells whether it holds a map. */
  function codeField(label: string, placeholder: string): { input: HTMLTextAreaElement; nodes: HTMLElement[]; check(): Promise<boolean> } {
    const input = h("textarea", { rows: 4, placeholder, "aria-label": "map code", autocomplete: "off", spellcheck: "false" });
    const canvas = h("canvas", { "aria-hidden": "true" });
    const preview = h("div", { class: "map-preview", hidden: true }, canvas);
    const nodes = [field(label, input), preview];
    const check = async (): Promise<boolean> => {
      const code = input.value.trim();
      preview.hidden = code === "";
      // the engine's reason ("bad base64") means nothing to a player
      const valid = code === "" || (await previewCode(ctx, canvas, code)) === null;
      preview.hidden = code === "" || !valid;
      setFieldError(input, valid ? null : "That is not a valid map code.");
      return valid;
    };
    input.addEventListener("input", (e) => {
      clearTimeout(previewTimer);
      const pasted = (e as InputEvent).inputType === "insertFromPaste";
      previewTimer = window.setTimeout(
        () => {
          previewTimer = undefined;
          // the preview moves the buttons below it: not under a press
          afterPress(() => void check());
        },
        pasted ? 0 : PREVIEW_DELAY_MS,
      );
    });
    return { input, nodes, check };
  }

  /** Owner's controls, folded away: name, description, visibility and the map itself. */
  function ownSection(map: LibraryMap, onSaved: (saved: LibraryMap, newCode: boolean) => void): HTMLElement {
    let visibility = map.visibility;
    const name = h("input", { type: "text", maxlength: 40, autocomplete: "off" });
    name.value = map.name;
    const desc = descriptionInput(map.description);
    const replacement = codeField("Replace the map (optional)", "Paste a map code");
    const visSeg = seg("Visibility", VISIBILITY_OPTIONS, map.visibility, (v) => {
      visibility = v;
    });
    const save = h(
      "button",
      {
        type: "button",
        onclick: async () => {
          const cur = detail?.id === map.id ? detail.map : map;
          const patch: { name?: string; description?: string; visibility?: Visibility; code?: string } = {};
          const title = name.value.trim();
          const text = oneLine(desc.value);
          const code = replacement.input.value.trim();
          setFieldError(name, title === "" ? "Give the map a name." : null);
          if (title === "" || !(await replacement.check())) return;
          if (title !== cur.name) patch.name = title;
          if (text !== cur.description) patch.description = text;
          if (visibility !== cur.visibility) patch.visibility = visibility;
          if (code !== "") patch.code = code;
          if (Object.keys(patch).length === 0) {
            ctx.toast("No changes to save.");
            return;
          }
          let saved: LibraryMap;
          try {
            saved = await updateMap(map.id, patch);
          } catch (err) {
            ctx.toast(errorText(err), "error");
            return;
          }
          if (patch.code !== undefined) {
            keepCode({ ...saved, code: patch.code });
            cards.delete(map.id);
          }
          show(saved);
          replacement.input.value = "";
          void replacement.check();
          onSaved(saved, patch.code !== undefined);
          ctx.toast(saved.update === "pending" ? `Map saved. ${UPDATE_PENDING_NOTE}` : "Map saved.");
        },
      },
      icon("save", 18),
      "Save changes",
    );
    return h(
      "details",
      { class: "map-owner" },
      h("summary", null, icon("pencil", 18), "Edit your map", icon("chevron-down", 16)),
      h(
        "div",
        { class: "map-owner-body" },
        field("Name", name),
        field("Description", desc),
        h("div", { class: "field" }, h("span", { class: "field-label" }, "Visibility"), visSeg.el),
        h("p", { class: "field-hint" }, VISIBILITY_NOTE),
        ...replacement.nodes,
        h(
          "div",
          { class: "actions" },
          save,
          h(
            "button",
            { type: "button", class: "quiet map-delete", onclick: () => void confirmAndDelete(detail?.id === map.id ? detail.map : map) },
            icon("trash-2", 18),
            "Delete map",
          ),
        ),
      ),
    );
  }

  function openReport(map: LibraryMap): void {
    let reason = "Offensive";
    let modal: { close(): void } | undefined;
    let sending = false;
    const formId = uid("report");
    const details = h("textarea", { rows: 3, maxlength: 300, autocomplete: "off", spellcheck: "false" });
    const formError = h("p", { class: "field-error", role: "alert" });
    const send = h("button", { type: "submit", class: "primary", form: formId }, icon("send", 18), "Send report");
    const cancel = h("button", { type: "button", onclick: () => modal?.close() }, icon("x", 18), "Cancel");
    const form = h(
      "form",
      {
        id: formId,
        class: "modal-form",
        onsubmit: async (e: Event) => {
          e.preventDefault();
          if (sending) return;
          sending = true;
          send.disabled = true;
          formError.textContent = "";
          const extra = details.value.trim();
          try {
            const category = MAP_REPORT_REASONS.find((r) => r.label === reason)?.category ?? "other";
            const text = extra === "" ? reason : `${reason}: ${extra}`;
            await sendReport({ kind: "map", map: map.id, category, reason: text }, map.key);
            modal?.close();
            ctx.toast("Thanks. An admin will look at this map.");
          } catch (err) {
            formError.textContent = errorText(err);
          } finally {
            sending = false;
            send.disabled = false;
          }
        },
      },
      h("p", { class: "field-hint" }, `Tell an admin what is wrong with "${map.name}".`),
      h("div", { class: "field" }, h("span", { class: "field-label" }, "Reason"), seg("Reason", REPORT_OPTIONS, reason, (v) => {
        reason = v;
      }).el),
      field("Details (optional)", details),
      formError,
    );
    const report = openModal({ title: "Report map", body: [form], actions: [cancel, send] });
    report.dialog.classList.add("map-form");
    modal = report;
  }

  function openUpload(): void {
    if (needAccount("upload maps")) return;
    let visibility: Visibility = "public";
    let modal: { close(): void } | undefined;
    const formId = uid("upload");
    const nameInput = h("input", {
      type: "text",
      placeholder: "Map name",
      "aria-label": "map name",
      maxlength: 40,
      autocomplete: "off",
      spellcheck: "false",
    });
    const descInput = descriptionInput();
    const codes = codeField("Map code", "Paste a map code");
    const codeInput = codes.input;
    let chosen = false;
    const visibilitySeg = seg("Visibility", VISIBILITY_OPTIONS, visibility, (v) => {
      visibility = v;
      chosen = true;
    });
    // A code from a Hitbox.io map keeps its author's credit, and someone else's map starts private.
    let filled = "";
    codeInput.addEventListener("input", () => {
      const origin = originOf(codeInput.value);
      const credit = origin ? creditLine(origin) : "";
      // What an earlier code filled in goes; what the player wrote stays.
      descInput.value = [credit, descInput.value.replace(filled, "").trim()].filter(Boolean).join(" ");
      filled = credit;
      if (!chosen) visibilitySeg.set((visibility = origin ? "private" : "public"));
    });
    const formError = h("p", { class: "field-error", role: "alert" });
    const submit = h("button", { type: "submit", class: "primary", form: formId }, icon("upload", 18), "Upload map");
    const cancel = h("button", { type: "button", onclick: () => modal?.close() }, icon("x", 18), "Cancel");

    async function onUpload(e: Event): Promise<void> {
      e.preventDefault();
      if (busy) return;
      const name = nameInput.value.trim();
      const code = codeInput.value.trim();
      setFieldError(nameInput, name === "" ? "Give the map a name." : null);
      if (code === "") setFieldError(codeInput, "Paste the map code.");
      if (name === "" || code === "" || !(await codes.check())) return;
      busy = true;
      submit.disabled = true;
      formError.textContent = "";
      try {
        const added = await uploadMap({ name, description: oneLine(descInput.value), code, visibility });
        keepCode({ ...added, code });
        modal?.close();
        ctx.toast(visibility === "public" ? "Map uploaded. It shows once an admin approves it." : "Map uploaded.");
        if (tab === "mine") {
          // first in the list, as the reload has it
          maps = [added, ...maps];
          paintList(true);
          reload();
        }
      } catch (err) {
        formError.textContent = errorText(err);
      } finally {
        busy = false;
        submit.disabled = false;
      }
    }

    const form = h(
      "form",
      { id: formId, class: "modal-form", onsubmit: onUpload },
      field("Name", nameInput),
      field("Description", descInput),
      ...codes.nodes,
      h("div", { class: "field" }, h("span", { class: "field-label" }, "Visibility"), visibilitySeg.el),
      h("p", { class: "field-hint" }, VISIBILITY_NOTE),
      formError,
    );
    const upload = openModal({
      title: "Upload a map",
      body: [form],
      actions: [cancel, submit],
      onclose: () => clearTimeout(previewTimer),
    });
    upload.dialog.classList.add("map-form");
    modal = upload;
  }

  /** What the detail's play action depends on: the room and whether the viewer hosts it. Room broadcasts that leave it unchanged do not repaint the detail. */
  function roomKey(state: AppState): string {
    const { room, myId } = state;
    if (room === null) return "";
    const host = room.quick === null && room.players.some((p) => p.id === myId && p.host);
    return `${room.code}|${host}`;
  }

  // The empty state sits where the cards go: above the layout it pushed the top makers panel down when a list came
  // back empty (E74). The loading line above keeps its height whether it has text or not (library.css .status).
  const layout = h("div", { class: "library-layout is-loading" }, h("div", { class: "library-main" }, emptyBox, grid, moreBtn), makers);
  const el = page(
    "library-page",
    pageHead({ title: "Library", back: () => store.set({ screen: returnScreen(store.state) }) }),
    scope,
    toolbar,
    gate,
    status,
    layout,
  );

  paintChrome();
  reload();
  void loadMakers();
  if (queuedLink !== null) {
    void openLinked(queuedLink);
    queuedLink = null;
  }

  return {
    el,
    update(state: AppState, prev: AppState) {
      if (state.account?.id !== prev.account?.id) {
        paintChrome();
        reload();
      }
      if (detail !== null && roomKey(state) !== roomKey(prev)) paintInfo();
      if (hitboxDetail !== null && roomKey(state) !== roomKey(prev)) paintHitboxInfo();
    },
    destroy() {
      clearTimeout(searchTimer);
      clearTimeout(previewTimer);
      hitboxAbort?.abort();
      hitboxAbort = null;
      seq += 1;
      detail?.close();
      hitboxDetail?.close();
    },
  };
};
