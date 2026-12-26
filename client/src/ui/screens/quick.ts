// Quick play, as the original's quick menu: one tile per mode of the server's rotation
// (/api/rotation, the original's maps2.json), with its title, the players playing in it
// (refreshed every 30 s like playercount.json), its description and a carousel of its map
// rotation. Play starts a match in that mode. Not connected yet: the name is sent with the
// connect and the mode is kept in state.intent, so app.ts starts quick play once the server
// welcomes us.

import { fetchQuickModes, fetchStats, type QuickMode } from "../../api";
import type { ScreenFactory } from "../../ctx";
import { MAX_NAME_LEN } from "../../protocol";
import type { AppState } from "../../state";
import { h, setText } from "../dom";
import { field, loading, page, pageHead, setFieldError } from "../kit";
import { icon } from "../icons";
import { previewFits } from "../../render/preview";
import { previewCode } from "../map-list";
import { nameProblem, readStoredName, saveTypedName, writeStoredName } from "./menu";

const REFRESH_MS = 30_000;
/** The preview is drawn again once the card has kept a new size this long. */
const REDRAW_MS = 150;

/** The rotation, fetched once per page load. */
let modesP: Promise<QuickMode[]> | null = null;

function quickModes(): Promise<QuickMode[]> {
  modesP ??= fetchQuickModes().catch((err: unknown) => {
    modesP = null;
    throw err;
  });
  return modesP;
}

function statusText(state: AppState): string {
  if (state.connection === "connecting") return "Connecting…";
  if (state.connection === "open") return "Connected.";
  return state.connectDetail ? `Disconnected: ${state.connectDetail}` : "Disconnected.";
}

interface Card {
  el: HTMLElement;
  choose: HTMLButtonElement;
  count: HTMLElement;
}

export const quickScreen: ScreenFactory = (ctx) => {
  const { store } = ctx;
  let waiting = false;
  let attempted = false;
  /** Whether the matching loader and Cancel are in the wait box. */
  let waitShown = false;
  /** Set once the transport starts connecting, so an earlier "closed" state is not read as a failure. */
  let sawConnecting = false;
  let counts: Record<string, number> | null = null;
  let destroyed = false;

  const account = store.state.account;
  const status = h("p", { class: "quick-status", role: "status", "aria-live": "polite" });
  const waitBox = h("div", { class: "quick-wait" });

  const nameInput = h("input", {
    type: "text",
    placeholder: "name",
    maxlength: MAX_NAME_LEN,
    autocomplete: "nickname",
    spellcheck: "false",
    value: account?.name ?? (store.state.name || readStoredName()),
    readonly: account !== null,
    oninput: () => {
      sync();
      saveTypedName(nameInput.value);
    },
    onblur: () => sync(),
  });
  const nameBlock = h("div", { class: "quick-name" }, field("Name", nameInput));

  const cards = new Map<string, Card>();
  /** The previews' size observers, dropped with the screen. */
  const sizes: ResizeObserver[] = [];
  const cardBox = h("div", { class: "quick-cards" }, h("p", { class: "muted" }, "Loading…"));

  /** The mode's rotation: one map large, its name and place under it, and arrows that step through the others. */
  function carousel(mode: QuickMode): HTMLElement | null {
    const maps = mode.maps;
    if (maps.length === 0) return null;
    let at = 0;
    const canvas = h("canvas", { "aria-hidden": "true" });
    const missing = h("span", { class: "thumb-missing", hidden: true }, "No preview");
    const box = h("div", { class: "quick-map", role: "img" }, canvas, missing);
    const caption = h("p", { class: "quick-map-name", "aria-live": "polite" });
    const place = h("p", { class: "quick-map-place num" });
    const draw = (): void => {
      const map = maps[at]!;
      const label = map.author ? `${map.name} by ${map.author}` : map.name;
      box.title = label;
      box.setAttribute("aria-label", label);
      caption.textContent = label;
      place.textContent = `${at + 1} of ${maps.length}`;
      void previewCode(ctx, canvas, map.code).then((err) => {
        if (maps[at] === map) missing.hidden = err === null;
      });
    };
    // The canvas holds as many pixels as the box had when it was drawn. The first report is of that size: nothing to draw.
    let timer = 0;
    const size = new ResizeObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!previewFits(canvas)) draw();
      }, REDRAW_MS);
    });
    size.observe(box);
    sizes.push(size);
    draw();
    const arrow = (d: 1 | -1, label: string): HTMLElement =>
      h(
        "button",
        {
          type: "button",
          class: "quick-arrow",
          "aria-label": `${label} ${mode.title} map`,
          onclick: () => {
            at = (at + d + maps.length) % maps.length;
            draw();
          },
        },
        icon(d < 0 ? "arrow-left" : "arrow-right", 20),
      );
    const text = h("div", { class: "quick-map-text" }, caption, maps.length > 1 ? place : null);
    return h(
      "div",
      { class: "quick-carousel" },
      box,
      h("div", { class: "quick-map-bar" }, maps.length > 1 ? arrow(-1, "Previous") : null, text, maps.length > 1 ? arrow(1, "Next") : null),
    );
  }

  function dropSizes(): void {
    for (const s of sizes.splice(0)) s.disconnect();
  }

  function buildCards(modes: QuickMode[]): void {
    cards.clear();
    dropSizes();
    if (modes.length === 0) {
      cardBox.replaceChildren(h("p", { class: "empty" }, icon("inbox", 40), "This server has no quick play."));
      return;
    }
    cardBox.replaceChildren(
      ...modes.map((mode) => {
        const count = h("p", { class: "quick-count num" }, "");
        const playButton = h(
          "button",
          { type: "button", class: "primary quick-choose", "data-online": true, onclick: () => choose(mode.id) },
          icon("play", 18),
          `Play ${mode.title}`,
        );
        const el = h(
          "article",
          { class: "quick-card" },
          h("div", { class: "quick-card-head" }, h("h2", null, mode.title), count),
          h("p", { class: "quick-text" }, mode.description),
          carousel(mode),
          playButton,
        );
        cards.set(mode.id, { el, choose: playButton, count });
        return el;
      }),
    );
    renderCounts();
    sync();
  }

  /** Cards need a valid name unless the account supplies one. The reason shows next to them while they are disabled. */
  function sync(): void {
    const problem = account !== null ? null : nameProblem(nameInput.value);
    for (const card of cards.values()) {
      card.choose.disabled = problem !== null || waiting;
    }
    setFieldError(nameInput, problem);
    renderStatus();
  }

  function renderCounts(): void {
    for (const [id, card] of cards) card.count.textContent = `${counts?.[id] ?? 0} playing`;
  }

  /** While matching: the loader and Cancel. Otherwise the connection state after an attempt. */
  function renderStatus(state?: AppState): void {
    if (waiting) {
      // Built once per wait: every store update passes through here, and a rebuilt Cancel loses clicks and focus.
      if (!waitShown) {
        waitBox.replaceChildren(
          loading("Finding a room…"),
          h("button", { type: "button", class: "quiet", onclick: () => cancel() }, icon("x", 18), "Cancel"),
        );
        waitShown = true;
      }
      setText(status, "");
      return;
    }
    if (waitShown) {
      waitBox.replaceChildren();
      waitShown = false;
    }
    setText(status, attempted ? statusText(state ?? store.state) : "");
  }

  async function refresh(): Promise<void> {
    try {
      counts = (await fetchStats()).counts;
      renderCounts();
    } catch {
      // Keep the last counts; the next tick retries.
    }
  }

  /** Find a match: now when connected, otherwise connect and let the welcome start it. */
  function choose(queue: string): void {
    waiting = true;
    sawConnecting = false;
    sync();
    if (store.state.connection === "open") {
      ctx.quickPlay(queue);
      return;
    }
    const name = account?.name ?? nameInput.value.trim();
    if (!account && nameProblem(name) !== null) {
      waiting = false;
      sync();
      return;
    }
    nameInput.value = name;
    if (!account) writeStoredName(name);
    attempted = true;
    store.set({ name, intent: queue });
    ctx.play(name);
  }

  function cancel(): void {
    if (!waiting) return;
    waiting = false;
    ctx.disconnect();
    store.set({ intent: null });
    sync();
  }

  function back(): void {
    if (waiting) {
      cancel();
      return;
    }
    store.set({ screen: store.state.connection === "open" ? "browse" : "menu" });
  }

  ctx.prepare();
  void quickModes().then(
    (modes) => {
      if (!destroyed) buildCards(modes);
    },
    () => {
      if (!destroyed) cardBox.replaceChildren(h("p", { class: "empty" }, icon("triangle-alert", 40), "Could not load quick play. Try again later."));
    },
  );
  void refresh();
  const timer = window.setInterval(() => void refresh(), REFRESH_MS);

  const head = pageHead({ title: "Quick play", back: () => back() });
  const el = page(
    "quick",
    head,
    account ? null : nameBlock,
    cardBox,
    waitBox,
    status,
  );

  renderStatus();

  return {
    el,
    update(state) {
      if (state.connection === "connecting") sawConnecting = true;
      // A connection that started and then closed before a room was found: report it and allow a retry.
      if (waiting && sawConnecting && state.connection === "closed") {
        waiting = false;
      }
      if (state.account && !nameInput.readOnly) {
        nameInput.value = state.account.name;
        nameInput.readOnly = true;
      }
      sync();
      renderStatus(state);
    },
    destroy() {
      destroyed = true;
      dropSizes();
      window.clearInterval(timer);
      el.remove();
    },
  };
};
