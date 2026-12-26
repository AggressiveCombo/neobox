// The editor's Map menu: the open map's library actions, files and codes, recent work kept on this device, and the
// built-in, own and favourite maps to open.

import { errorText, listFavourites, listMine, type LibraryMap } from "../../account";
import type { AppCtx } from "../../ctx";
import type { EditorController } from "../../editor/controller";
import { listDrafts, type Draft } from "../../editor/drafts";
import { isEmptyDoc, mapText } from "../../editor/io";
import type { OpenDocument } from "../../editor/open-document";
import { h } from "../dom";
import { icon, type IconName } from "../icons";
import { uid } from "../kit";
import { UPDATE_PENDING_NOTE, mapState } from "../map-list";
import type { LibrarySave } from "./editor-save";

/** What the menu asks the editor to do; the library actions are `saver`'s. */
export interface MenuActions {
  save(): void;
  openCode(code: string, name: string | null): void;
  openLibrary(map: LibraryMap): void;
  openDraft(draft: Draft): void;
  importHitbox(): void;
  loadFile(file: File): void;
  download(): void;
  newMap(): void;
}

export interface EditorMenu {
  readonly el: HTMLElement;
  /** The top bar's button that shows and hides it. */
  readonly button: HTMLButtonElement;
  toggle(show?: boolean): void;
  /** Keep the open map's section current. */
  paint(): void;
}

function textButton(name: IconName, label: string, onclick: () => void): HTMLButtonElement {
  return h("button", { type: "button", onclick }, icon(name, 18), label);
}

function group(name: IconName, title: string, ...content: Node[]): HTMLElement {
  return h("section", { class: "editor-group" }, h("h3", null, icon(name, 20), title), ...content);
}

export function editorMenu(ctx: AppCtx, ctrl: EditorController, doc: OpenDocument, saver: LibrarySave, actions: MenuActions): EditorMenu {
  const builtinList = h("div", { class: "editor-list" });
  const mineList = h("div", { class: "editor-list" });
  const favList = h("div", { class: "editor-list" });
  const recentList = h("div", { class: "editor-recent" });
  const codeBox = h("textarea", { class: "editor-code", readonly: "", rows: 3, "aria-label": "Map code" });
  const pasteInput = h("input", { type: "text", placeholder: "Paste a map code", "aria-label": "Map code to open" });
  const fileInput = h("input", { type: "file", accept: ".json,application/json", "aria-label": "Open map file", hidden: true });
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (file) actions.loadFile(file);
  });

  // The open map's library entry: what Save does, and what else can be done with it.
  const saveLabel = document.createTextNode("Save to library");
  const saveBtn = h(
    "button",
    { type: "button", title: "Save (Ctrl+S)", onclick: () => { toggle(false); actions.save(); } },
    icon("save", 18),
    saveLabel,
  );
  const copyBtn = textButton("copy", "Save a copy", () => { toggle(false); void saver.saveCopy(); });
  const detailsBtn = textButton("pencil", "Map details", () => { toggle(false); void saver.details(); });
  const historyBtn = textButton("history", "Version history", () => { toggle(false); void saver.history(); });
  const linkLine = h("p", { class: "editor-status" });
  const deleteBtn = h(
    "button",
    {
      type: "button",
      class: "danger",
      onclick: () => {
        const link = saver.ownLink();
        if (link) void remove(() => saver.remove(link));
      },
    },
    icon("trash-2", 18),
    "Delete map",
  );
  // Destructive, so set apart below a divider.
  const deleteRow = h("div", { class: "editor-delete-row", hidden: true }, deleteBtn);

  const close = h("button", { type: "button", class: "quiet", onclick: () => toggle(false) }, icon("x", 18), "Close");
  const id = uid("editor-menu");
  const el = h(
    "div",
    // focusable, so that the arrow keys scroll it (page-keys.ts)
    { class: "editor-menu", id, role: "dialog", "aria-label": "Map menu", "data-open": "false", tabindex: "-1" },
    h("div", { class: "editor-menu-head" }, h("h2", null, "Map"), close),
    h(
      "div",
      { class: "editor-menu-body" },
      group("map", "This map", linkLine, h("div", { class: "editor-buttons" }, saveBtn, copyBtn, detailsBtn, historyBtn), deleteRow),
      group(
        "folder-open",
        "File",
        h(
          "div",
          { class: "editor-buttons" },
          textButton("globe", "Import from Hitbox.io", actions.importHitbox),
          textButton("upload", "Load file", () => fileInput.click()),
          textButton("download", "Download", actions.download),
          textButton("copy", "Copy map code", () => void copyCode()),
          textButton("file-plus", "New map", actions.newMap),
        ),
        fileInput,
      ),
      group("history", "Recent work", recentList),
      group("library-big", "Built-in maps", builtinList),
      group("user", "My maps", mineList),
      group("star", "Favourites", favList),
      group(
        "clipboard",
        "Open from a code",
        h("div", { class: "editor-row" }, pasteInput, h("button", { type: "button", onclick: () => openPasted() }, icon("folder-open", 18), "Open")),
      ),
      group("copy", "This map's code", codeBox),
    ),
  );
  const button = h(
    "button",
    { type: "button", class: "editor-menu-toggle", "aria-label": "Menu", title: "Menu", "aria-expanded": "false", "aria-controls": id, onclick: () => toggle() },
    icon("menu"),
    h("span", { class: "editor-label" }, "Menu"),
  );
  el.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    toggle(false);
  });

  function toggle(show = el.dataset.open !== "true"): void {
    if (show === (el.dataset.open === "true")) return;
    // Focus in the menu would be lost with it (and a dialog opened from here would have nowhere to return to).
    if (!show && el.contains(document.activeElement)) button.focus();
    el.dataset.open = String(show);
    button.setAttribute("aria-expanded", String(show));
    if (!show) return;
    paint();
    void showCode();
    void showRecent();
    void showBuiltins();
    void showLibrary();
    close.focus();
  }

  function paint(): void {
    const link = saver.ownLink();
    const signedIn = ctx.store.state.account !== null;
    saveLabel.textContent = link ? "Save" : signedIn ? "Save to library" : doc.onDevice ? "Save" : "Save on this device";
    saveBtn.disabled = saver.busy;
    copyBtn.disabled = saver.busy;
    copyBtn.hidden = detailsBtn.hidden = historyBtn.hidden = deleteRow.hidden = link === null;
    const text = link === null
      ? doc.onDevice
        ? "Saved on this device."
        : signedIn
          ? "Not in your library yet."
          : "Not saved yet."
      : `“${link.name}” · ${mapState(link)}${link.update === "pending" ? `. ${UPDATE_PENDING_NOTE}` : ""}`;
    if (linkLine.textContent !== text) linkLine.textContent = text;
  }

  async function showCode(): Promise<void> {
    codeBox.value = "";
    try {
      codeBox.value = (await ctx.engine()).mapEncode(mapText(ctrl.doc));
    } catch (err) {
      ctx.toast(errorText(err), "error");
    }
  }

  async function copyCode(): Promise<void> {
    codeBox.select();
    try {
      await navigator.clipboard.writeText(codeBox.value);
      ctx.toast("Code copied");
    } catch {
      ctx.toast("Select the code and copy it by hand");
    }
  }

  /** A pasted code has no title: it opens untitled. */
  function openPasted(): void {
    if (pasteInput.value.trim() === "") {
      ctx.toast("Paste a map code first", "error");
      return;
    }
    actions.openCode(pasteInput.value, null);
  }

  async function showBuiltins(): Promise<void> {
    builtinList.replaceChildren(h("p", { class: "editor-status" }, "Loading maps…"));
    try {
      const maps = await ctx.maps();
      builtinList.replaceChildren(
        ...maps.map((m) => h("button", { type: "button", class: "editor-item list-row", onclick: () => actions.openCode(m.code, m.name) }, m.name)),
      );
    } catch (err) {
      builtinList.replaceChildren(h("p", { class: "editor-status error" }, errorText(err)));
    }
  }

  async function showRecent(): Promise<void> {
    let drafts: Draft[];
    try {
      drafts = await listDrafts();
    } catch (err) {
      recentList.replaceChildren(h("p", { class: "editor-status error" }, `This browser does not keep drafts: ${errorText(err)}`));
      return;
    }
    // The maps saved on this device are under My maps.
    const others = drafts.filter((d) => d.id !== doc.id && d.touched !== 2 && !isEmptyDoc(d.doc));
    if (others.length === 0) {
      recentList.replaceChildren(h("p", { class: "editor-status" }, "Maps you work on are kept on this device and listed here."));
      return;
    }
    recentList.replaceChildren(
      ...others.map((d) => {
        const when = new Date(d.savedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
        const notes = [when, d.room !== null ? "from a room" : null, d.dirty ? "unsaved changes" : null].filter(Boolean).join(" · ");
        return h(
          "button",
          { type: "button", class: "editor-recent-item list-row", onclick: () => actions.openDraft(d) },
          h("span", { class: "editor-recent-name" }, d.name ?? "Untitled map"),
          h("span", { class: "editor-recent-when" }, notes),
        );
      }),
    );
  }

  /** Buttons for a list of library maps, or a notice when the list is empty or failed. `own` maps can be deleted. */
  function libraryButtons(result: PromiseSettledResult<LibraryMap[]>, empty: string, own: boolean): Node[] {
    if (result.status === "rejected") return [h("p", { class: "editor-status error" }, errorText(result.reason))];
    if (result.value.length === 0) return [h("p", { class: "editor-status" }, empty)];
    return result.value.map((m) => {
      const open = h(
        "button",
        { type: "button", class: "editor-item list-row", onclick: () => actions.openLibrary(m) },
        `${m.name} · ${own ? mapState(m) : `by ${m.author}`}`,
      );
      if (!own) return open;
      return h(
        "div",
        { class: "editor-map-row" },
        open,
        h(
          "button",
          { type: "button", class: "editor-map-del", "aria-label": `Delete ${m.name}`, title: "Delete map", onclick: () => void remove(() => saver.remove(m)) },
          icon("trash-2", 16),
        ),
      );
    });
  }

  /** A map saved on this device, with its delete button. */
  function deviceRow(d: Draft): HTMLElement {
    const name = d.name ?? "Untitled map";
    return h(
      "div",
      { class: "editor-map-row" },
      h(
        "button",
        // Open already, the one on screen is newer than this list.
        { type: "button", class: "editor-item list-row", onclick: () => (d.id === doc.id ? toggle(false) : actions.openDraft(d)) },
        `${name} · On this device`,
      ),
      h(
        "button",
        { type: "button", class: "editor-map-del", "aria-label": `Delete ${name}`, title: "Delete map", onclick: () => void remove(() => saver.removeFromDevice(d.id, name)) },
        icon("trash-2", 16),
      ),
    );
  }

  async function showLibrary(): Promise<void> {
    // A browser that keeps no drafts says so under Recent work.
    const drafts = await listDrafts().catch((): Draft[] => []);
    const onDevice = drafts.filter((d) => (d.id === doc.id ? doc.onDevice : d.touched === 2)).map(deviceRow);
    if (!ctx.store.state.account) {
      mineList.replaceChildren(
        ...onDevice,
        h("p", { class: "editor-status" }, "Sign in to open and save maps in your library."),
        h("button", { type: "button", onclick: () => ctx.store.set({ screen: "account" }) }, icon("log-in", 18), "Sign in"),
      );
      favList.replaceChildren(h("p", { class: "editor-status" }, "Sign in to see your favourites."));
      return;
    }
    mineList.replaceChildren(...onDevice, h("p", { class: "editor-status" }, "Loading your maps…"));
    favList.replaceChildren(h("p", { class: "editor-status" }, "Loading favourites…"));
    const [mine, favs] = await Promise.allSettled([listMine(), listFavourites()]);
    mineList.replaceChildren(...onDevice, ...libraryButtons(mine, onDevice.length > 0 ? "No maps in your library yet." : "No saved maps yet.", true));
    favList.replaceChildren(...libraryButtons(favs, "No favourites yet.", false));
  }

  async function remove(task: () => Promise<void>): Promise<void> {
    await task();
    await showLibrary();
    // The button that opened the confirmation is gone with the old rows: focus stays in the menu.
    if (el.dataset.open === "true" && !el.contains(document.activeElement)) close.focus();
  }

  return { el, button, toggle, paint };
}
