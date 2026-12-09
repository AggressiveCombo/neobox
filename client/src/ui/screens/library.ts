// Map library: browse public maps (hot, top rated, new, most played, staff picks), your own
// maps (upload, edit, delete) and favourites. A map opens in a dialog with its Fastest Times,
// where it can be voted on, starred, copied, reported, or played in a room. Browsing works
// signed out; the other tabs and voting need an account.

import {
  deleteMap,
  errorText,
  favouriteMap,
  getMap,
  LIBRARY_PAGE_SIZE,
  listMakers,
  listRecords,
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
import type { AppState } from "../../state";
import { h, type Child } from "../dom";
import { icon } from "../icons";
import { confirmDialog, field, openModal, page, pageHead, seg, setFieldError, uid, type SegOption } from "../kit";
import {
  HITBOX_BROWSE_SORTS,
  HITBOX_BY_OPTIONS,
  HITBOX_SEARCH_SORTS,
  SORT_LABELS,
  VISIBILITY_LABELS,
  hitboxMapCard,
  loadTab,
  mapCard,
  mapCode,
  mapState,
  plural,
  previewCode,
  previewCodeThumb,
  previewThumb,
  tabBar,
  type LibraryTab,
} from "../map-list";
import { signInPrompt } from "./account";
import { queueEditorMap } from "./editor";

const SEARCH_DELAY_MS = 300;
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
          h("td", null, new Date(r.date * 1000).toLocaleDateString()),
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
  let detail: Detail | null = null;
  let hitboxDetail: { map: HitboxMap; info: HTMLElement; close(): void } | null = null;
  let searchTimer: number | undefined;
  let previewTimer: number | undefined;
  let hitboxAbort: AbortController | null = null;

  const status = h("p", { class: "status", role: "status", "aria-live": "polite" });
  const emptyBox = h("div", { class: "library-empty", hidden: true });
  const scopeHost = h("div");
  const gate = h("div", { hidden: true });

  const searchInput = h("input", {
    type: "search",
    placeholder: "Search maps",
    "aria-label": "Search maps",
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
  const toolbar = h("div", { class: "library-toolbar" }, searchWrap, sortWrap, hitboxSortWrap, hitboxByWrap, uploadBtn);

  const grid = h("ul", { class: "map-grid", "aria-label": "maps" });
  const moreBtn = h(
    "button",
    {
      type: "button",
      class: "library-more",
      hidden: true,
      onclick: () => {
        if (tab === "hitbox") {
          void load(true);
        } else {
          pageNo += 1;
          void load(true);
        }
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
    scopeHost.replaceChildren(tabBar(tab, selectTab));
    const browse = tab === "browse";
    const hitbox = tab === "hitbox";
    const signedOut = !browse && !hitbox && store.state.account === null;
    sortSelect.value = sort;
    searchInput.placeholder = hitbox ? "Search Hitbox.io maps" : "Search maps";
    searchWrap.hidden = !browse && !hitbox;
    sortWrap.hidden = !browse;
    hitboxSortWrap.hidden = !hitbox;
    syncHitboxSortOptions();
    uploadBtn.hidden = tab !== "mine" || signedOut;
    toolbar.hidden = searchWrap.hidden && uploadBtn.hidden;
    makers.hidden = !browse;
    grid.hidden = signedOut;
    gate.hidden = !signedOut;
    if (signedOut) {
      const text = tab === "mine" ? "Sign in to see and upload your maps." : "Sign in to see your favourite maps.";
      gate.replaceChildren(signInPrompt(ctx, text));
    } else {
      gate.replaceChildren();
    }
  }

  function selectTab(next: LibraryTab): void {
    if (next === tab) return;
    tab = next;
    maps = [];
    hitboxMaps = [];
    grid.replaceChildren();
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
    searchTimer = window.setTimeout(() => {
      searchTimer = undefined;
      q = searchInput.value.trim();
      if (tab === "hitbox") syncHitboxSortOptions();
      reload();
    }, SEARCH_DELAY_MS);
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
        ...got.map((m) => h("li", null, h("span", { class: "maker-name" }, icon("circle-user", 16), m.name), h("span", { class: "maker-score num" }, String(m.score)))),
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
        status.textContent = errorText(err);
        settled();
        return;
      } finally {
        if (hitboxAbort === controller) hitboxAbort = null;
      }
      paintHitboxList(!append);
      settled();
      return;
    }

    if (tab !== "browse" && store.state.account === null) {
      maps = [];
      more = false;
      grid.replaceChildren();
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
        status.textContent = errorText(err);
        settled();
      }
      return;
    }
    paintList(!append);
    settled();
  }

  function emptyText(): string {
    if (tab === "mine") return "No maps yet. Upload one; it shows in Browse once an admin approves it.";
    if (tab === "favourites") return "No favourites yet. Star a map to keep it here.";
    if (tab === "hitbox") return q === "" ? "No maps found on Hitbox.io." : `No Hitbox.io maps match "${q}".`;
    return q === "" ? "No maps yet. Maps show here once an admin approves them." : `No maps match "${q}".`;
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
    const empty = hitboxMaps.length === 0;
    emptyBox.replaceChildren(...(empty ? [icon(q !== "" ? "search-x" : "inbox", 40), h("p", null, emptyText())] : []));
    emptyBox.hidden = !empty;
    moreBtn.hidden = !more;
  }

  /** Cards by map, kept while the map's content and tab are unchanged, so a repaint keeps their drawn previews. */
  const cards = new Map<number, { key: string; el: HTMLElement }>();

  /** Paint the cards. `fresh` (a new list, not a refresh) lets the cards rise in once. */
  function paintList(fresh = false): void {
    grid.classList.toggle("enter", fresh);
    const els = maps.map((m) => {
      const key = `${tab}|${JSON.stringify(m)}`;
      const cached = cards.get(m.id);
      if (cached?.key === key) return cached.el;
      const onDel = tab === "mine" ? () => void confirmAndDelete(m) : undefined;
      const el = mapCard(ctx, m, () => openDetail(m), tab === "mine", onDel);
      cards.set(m.id, { key, el });
      return el;
    });
    const shown = new Set(maps.map((m) => m.id));
    for (const id of cards.keys()) if (!shown.has(id)) cards.delete(id);
    const have = Array.from(grid.children);
    if (!fresh && have.every((el, i) => el === els[i])) grid.append(...els.slice(have.length));
    else grid.replaceChildren(...els);
    status.textContent = "";
    const empty = maps.length === 0;
    emptyBox.replaceChildren(...(empty ? [icon(tab === "browse" && q !== "" ? "search-x" : "inbox", 40), h("p", null, emptyText())] : []));
    emptyBox.hidden = !empty;
    moreBtn.hidden = !more;
  }

  /** Reload one map's counts and flags. On the favourites tab an un-starred map leaves the list. */
  async function refresh(id: number): Promise<void> {
    const fresh = await getMap(id);
    const keep = tab !== "favourites" || fresh.favourite === true;
    maps = maps.flatMap((m) => (m.id !== id ? [m] : keep ? [fresh] : []));
    paintList();
    if (detail?.id === id) {
      detail.map = fresh;
      paintInfo();
    }
  }

  /** Run a map action, then show the map's new state. Failures go to a toast. */
  async function act(run: () => Promise<void>, id: number): Promise<boolean> {
    try {
      await run();
      await refresh(id);
      return true;
    } catch (err) {
      ctx.toast(errorText(err), "error");
      return false;
    }
  }

  async function vote(map: LibraryMap, v: 1 | -1): Promise<void> {
    if (needAccount("vote")) return;
    const next = map.my_vote === v ? 0 : v;
    await act(() => voteMap(map.id, next), map.id);
  }

  async function toggleFavourite(map: LibraryMap): Promise<void> {
    if (needAccount("star maps")) return;
    await act(() => favouriteMap(map.id, map.favourite !== true), map.id);
  }

  async function copyCode(map: LibraryMap): Promise<void> {
    try {
      const code = await mapCode(map.id);
      if (!navigator.clipboard) throw new Error("Copying needs a secure connection.");
      await navigator.clipboard.writeText(code);
      ctx.toast("Map code copied.");
    } catch (err) {
      ctx.toast(errorText(err), "error");
    }
  }

  /** The Fastest Times of a library map: the table, or "No Records" before anyone has raced it. */
  function recordsSection(id: number): HTMLElement {
    const text = h("p", { class: "status", role: "status", "aria-live": "polite" }, "Fetching…");
    const body = h("div");
    // It scrolls sideways when the table is wider (large text, phones): focusable and named, so the keyboard can scroll it.
    const section = h("section", { class: "map-records", tabindex: "0", "aria-label": "Fastest Times" }, h("h3", null, icon("trophy", 20), "Fastest Times"), text, body);
    listRecords(id).then(
      (rows) => {
        if (!section.isConnected) return;
        if (rows.length === 0) {
          text.textContent = "No Records";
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
      return h("button", { type: "button", class: "primary", onclick: () => useInRoom(map) }, icon("play", 18), "Use in my room");
    }
    return h("button", { type: "button", class: "primary", onclick: () => playInNewRoom(map) }, icon("play", 18), "Play in a new room");
  }

  function useInRoom(map: LibraryMap): void {
    ctx.send({ t: "set_library_map", id: map.id });
    detail?.close();
    ctx.toast(`${map.name} is the room's map.`);
    store.set({ screen: returnScreen(store.state) });
  }

  function playInNewRoom(map: LibraryMap): void {
    // The server answers with the new room's state, which moves the app to the room screen;
    // the map is set then. Give up waiting if the room never arrives.
    const unsubscribe = store.subscribe((s) => {
      if (s.room === null) return;
      clearTimeout(timer);
      unsubscribe();
      ctx.send({ t: "set_library_map", id: map.id });
    });
    const timer = setTimeout(unsubscribe, ROOM_WAIT_MS);
    ctx.send({ t: "create_room", name: roomName(map.name), password: null, max_players: ROOM_MAX_PLAYERS, public: true });
    detail?.close();
  }

  function openHitboxDetail(map: HitboxMap): void {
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
    const unsubscribe = store.subscribe((s) => {
      if (s.room === null) return;
      clearTimeout(timer);
      unsubscribe();
      ctx.send({ t: "set_map", code: map.code, name: map.name });
    });
    const timer = setTimeout(unsubscribe, ROOM_WAIT_MS);
    ctx.send({ t: "create_room", name: roomName(map.name), password: null, max_players: ROOM_MAX_PLAYERS, public: true });
    hitboxDetail?.close();
  }

  function paintHitboxInfo(): void {
    if (hitboxDetail === null) return;
    const { map, info } = hitboxDetail;
    info.replaceChildren(
      h("p", { class: "map-byline" }, `by ${map.author}`, h("span", { class: "chip" }, icon("globe", 14), "Hitbox.io")),
      h("p", { class: "map-desc" }, map.description !== "" ? map.description : "No description."),
      h(
        "p",
        { class: "map-stats num" },
        h("span", null, icon("thumbs-up", 14), String(map.upvotes)),
        h("span", null, icon("thumbs-down", 14), String(map.downvotes)),
      ),
      h(
        "div",
        { class: "map-actions" },
        h(
          "button",
          {
            type: "button",
            onclick: () => {
              queueEditorMap(map.name, map.code);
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
      h("div", { class: "map-play" }, hitboxRoomAction(map)),
    );
  }

  function openDetail(map: LibraryMap): void {
    const info = h("div", { class: "map-info" });
    const body: Child[] = [previewThumb(ctx, map.id, "detail-thumb"), info];
    if (store.state.account?.name === map.author) body.push(ownSection(map));
    body.push(recordsSection(map.id));
    const modal = openModal({
      title: map.name,
      body,
      onclose: () => {
        detail = null;
      },
    });
    modal.dialog.classList.add("map-dialog");
    detail = { id: map.id, map, info, close: modal.close };
    paintInfo();
  }

  /** The counts, description, actions and report link of the open map. Repainted after every change. */
  function paintInfo(): void {
    if (detail === null) return;
    const { map, info } = detail;
    const own = store.state.account?.name === map.author;
    const up = map.my_vote === 1;
    const down = map.my_vote === -1;
    const starred = map.favourite === true;
    // the server refuses votes on your own map; a guest has to sign in first
    const voteOff = own || store.state.account === null;
    const voteTitle = own ? "You can't vote on your own map" : voteOff ? "Sign in to vote." : undefined;
    info.replaceChildren(
      h("p", { class: "map-byline" }, `by ${map.author}`, map.pick ? h("span", { class: "chip" }, icon("award", 14), "Staff pick") : null),
      ...(own ? [h("p", { class: "map-state" }, mapState(map))] : []),
      h("p", { class: "map-desc" }, map.description !== "" ? map.description : "No description."),
      h(
        "p",
        { class: "map-stats num" },
        h("span", { title: "Upvotes" }, icon("thumbs-up", 14), String(map.upvotes ?? Math.max(0, map.votes))),
        h("span", { title: "Downvotes" }, icon("thumbs-down", 14), String(map.downvotes ?? Math.max(0, -map.votes))),
        h("span", null, icon("play", 14), plural(map.plays, "play")),
      ),
      h(
        "div",
        { class: "map-actions" },
        h(
          "button",
          {
            type: "button",
            "aria-pressed": up ? "true" : "false",
            disabled: voteOff,
            title: voteTitle,
            onclick: () => void vote(map, 1),
          },
          icon("thumbs-up", 18),
          "Upvote",
        ),
        h(
          "button",
          {
            type: "button",
            "aria-pressed": down ? "true" : "false",
            disabled: voteOff,
            title: voteTitle,
            onclick: () => void vote(map, -1),
          },
          icon("thumbs-down", 18),
          "Downvote",
        ),
        h(
          "button",
          { type: "button", class: "map-star-btn", "aria-pressed": starred ? "true" : "false", onclick: () => void toggleFavourite(map) },
          icon("star", 18),
          starred ? "Starred" : "Star",
        ),
        h("button", { type: "button", onclick: () => void copyCode(map) }, icon("copy", 18), "Copy code"),
        ...(own ? [h("button", { type: "button", class: "danger", onclick: () => void confirmAndDelete(map) }, icon("trash-2", 18), "Delete map")] : []),
      ),
      h("div", { class: "map-play" }, roomAction(map)),
      ...(own ? [] : [h("button", { type: "button", class: "quiet map-report", onclick: () => openReport(map) }, icon("flag", 18), "Report map")]),
    );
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
      maps = maps.filter((m) => m.id !== map.id);
      cards.delete(map.id);
      paintList();
      if (detail?.id === map.id) detail.close();
      ctx.toast("Map deleted.");
    } catch (err) {
      ctx.toast(errorText(err), "error");
    }
  }

  /** Owner's controls, folded away: description, visibility, save and delete. */
  function ownSection(map: LibraryMap): HTMLElement {
    let visibility = map.visibility;
    const desc = h("textarea", {
      rows: 3,
      maxlength: 300,
      placeholder: "What is the map about? (optional)",
      autocomplete: "off",
      spellcheck: "false",
    });
    desc.value = map.description;
    const visSeg = seg("Visibility", VISIBILITY_OPTIONS, map.visibility, (v) => {
      visibility = v;
    });
    const save = h(
      "button",
      {
        type: "button",
        onclick: async () => {
          const cur = detail?.id === map.id ? detail.map : map;
          const patch: { description?: string; visibility?: Visibility } = {};
          const text = desc.value.trim();
          if (text !== cur.description) patch.description = text;
          if (visibility !== cur.visibility) patch.visibility = visibility;
          if (Object.keys(patch).length === 0) {
            ctx.toast("No changes to save.");
            return;
          }
          if (await act(() => updateMap(map.id, patch), map.id)) ctx.toast("Map saved.");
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
        field("Description", desc),
        h("div", { class: "field" }, h("span", { class: "field-label" }, "Visibility"), visSeg.el),
        h("p", { class: "field-hint" }, "Public maps show in Browse once an admin approves them."),
        h("div", { class: "actions" }, save),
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
            await sendReport({ kind: "map", map: map.id, category, reason: text });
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
    modal = openModal({ title: "Report map", body: [form], actions: [cancel, send] });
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
      autocomplete: "off",
      spellcheck: "false",
    });
    const descInput = h("textarea", {
      rows: 2,
      maxlength: 300,
      placeholder: "What is the map about? (optional)",
      autocomplete: "off",
      spellcheck: "false",
    });
    const codeInput = h("textarea", {
      rows: 4,
      placeholder: "Paste a map code",
      "aria-label": "map code",
      autocomplete: "off",
      spellcheck: "false",
      oninput: onCodeInput,
    });
    const previewCanvas = h("canvas", { "aria-hidden": "true" });
    const previewBox = h("div", { class: "map-preview", hidden: true }, previewCanvas);
    const formError = h("p", { class: "field-error", role: "alert" });
    const submit = h("button", { type: "submit", class: "primary", form: formId }, icon("upload", 18), "Upload map");
    const cancel = h("button", { type: "button", onclick: () => modal?.close() }, icon("x", 18), "Cancel");

    function onCodeInput(): void {
      clearTimeout(previewTimer);
      previewTimer = window.setTimeout(() => {
        previewTimer = undefined;
        void showPreview();
      }, PREVIEW_DELAY_MS);
    }

    async function showPreview(): Promise<void> {
      const code = codeInput.value.trim();
      previewBox.hidden = code === "";
      if (code === "") {
        setFieldError(codeInput, null);
        return;
      }
      setFieldError(codeInput, (await previewCode(ctx, previewCanvas, code)) ?? null);
    }

    async function onUpload(e: Event): Promise<void> {
      e.preventDefault();
      if (busy) return;
      const name = nameInput.value.trim();
      const code = codeInput.value.trim();
      if (name === "" || code === "") {
        setFieldError(nameInput, name === "" ? "Give the map a name." : null);
        setFieldError(codeInput, code === "" ? "Paste the map code." : null);
        return;
      }
      busy = true;
      submit.disabled = true;
      formError.textContent = "";
      try {
        await uploadMap({ name, description: descInput.value.trim(), code, visibility });
        modal?.close();
        ctx.toast(visibility === "public" ? "Map uploaded. It shows once an admin approves it." : "Map uploaded.");
        if (tab === "mine") reload();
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
      field("Map code", codeInput),
      previewBox,
      h("div", { class: "field" }, h("span", { class: "field-label" }, "Visibility"), seg("Visibility", VISIBILITY_OPTIONS, visibility, (v) => {
        visibility = v;
      }).el),
      h("p", { class: "field-hint" }, "Public maps show in Browse once an admin approves them."),
      formError,
    );
    modal = openModal({
      title: "Upload a map",
      body: [form],
      actions: [cancel, submit],
      onclose: () => clearTimeout(previewTimer),
    });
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
    scopeHost,
    toolbar,
    gate,
    status,
    layout,
  );

  paintChrome();
  reload();
  void loadMakers();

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
      el.remove();
    },
  };
};
