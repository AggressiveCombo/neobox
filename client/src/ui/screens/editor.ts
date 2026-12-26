// Map editor: draw a map on a canvas, tune its objects in the side panel, test-play it, and open or save it. Pointers
// and keys on the canvas are handled by editor/controller.ts and the side panel by editor/panel.ts; this screen lays out
// the controls and connects them to the document. editor/open-document.ts says which library map or room it belongs to,
// whether it is saved and keeps its draft; editor-save.ts holds the library actions, editor-menu.ts the Map menu and
// editor-controls.ts the controls over the canvas.
// Opened from a room (store.editorForRoom), it edits the room's map and can send it back to the room.

import { errorText, getMap, type LibraryMap } from "../../account";
import type { ScreenFactory } from "../../ctx";
import { EditorController, lagVerdict, type Tool } from "../../editor/controller";
import { lastSoloDraft, listDrafts, putDraft, type Draft } from "../../editor/drafts";
import { objectLabel } from "../../editor/objects";
import { decodeMap, downloadMap, isEmptyDoc, mapText, readMapFile } from "../../editor/io";
import { keptDraft, OpenDocument, type DocumentSource } from "../../editor/open-document";
import { originOf } from "../../editor/origins";
import { createPanel } from "../../editor/panel";
import { MAP, emptyDoc, list, type Obj } from "../../editor/schema";
import { testPlayProblem } from "../../editor/testplay-rules";
import { TEST_PLAY_DEFAULT_MODE, startTestPlay, type TestPlay } from "../../editor/testplay";
import { engineLoader } from "../../engine-loader";
import { GAME_MODES, type RoomState } from "../../protocol";
import type { AppState, Screen } from "../../state";
import { h, setHidden, setText } from "../dom";
import { engineStatus, type EngineStatus } from "../engine-status";
import { icon, type IconName } from "../icons";
import { confirmDialog, iconButton, openModal, uid } from "../kit";
import { openLibraryPicker, type PickedMap } from "../library-picker";
import { pageKeys } from "../page-keys";
import { canvasControls, setAttr, setDisabled } from "./editor-controls";
import { takeQueuedMap, type QueuedMap } from "./editor-entry";
import { editorMenu } from "./editor-menu";
import { librarySave, mapGone } from "./editor-save";

/** Tool groups in rail order; a divider sits between them. */
const TOOL_GROUPS: { tool: Tool; label: string; key: string; icon: IconName }[][] = [
  [{ tool: "select", label: "Select", key: "Q", icon: "mouse-pointer-2" }],
  [
    { tool: "rect", label: "Box", key: "W", icon: "square" },
    { tool: "circle", label: "Circle", key: "E", icon: "circle" },
    { tool: "poly", label: "Polygon", key: "R", icon: "pentagon" },
    { tool: "fill", label: "Fill", key: "U", icon: "paint-bucket" },
  ],
  [{ tool: "joint", label: "Joint", key: "J", icon: "link" }],
  [
    { tool: "spawn", label: "Spawn", key: "T", icon: "flag" },
    { tool: "turret", label: "Turret", key: "I", icon: "crosshair" },
    { tool: "cap", label: "Capture", key: "Y", icon: "target" },
  ],
];

/** The server cuts longer map names. */
const NAME_MAX = 40;

/** The viewer is the host of the room they are in: their map becomes the room's, anyone else's is suggested to the host. */
const roomHost = (state: AppState): boolean => state.room?.players.find((p) => p.id === state.myId)?.host === true;

export const editorScreen: ScreenFactory = (ctx) => {
  const root = h("main", { class: "screen editor" });
  /** Room mode: the editor edits the current room's map. It ends when the room goes away and the editor stays. */
  let inRoom = ctx.store.state.editorForRoom;
  const roomCode = inRoom ? (ctx.store.state.room?.code ?? null) : null;
  let origin: Screen = "menu";
  let originKnown = false;
  let destroyed = false;
  let starting = false;
  /** The canvas and the top bar's actions wait for a map to open. */
  let loading = false;
  /** The map last worked on here. Asked for before anything else: the browser reads it while the screen is put together. */
  let lastWork: Promise<Draft | undefined> | null = lastSoloDraft(keptDraft()).catch(() => undefined);
  /** The engine's loading or failure strip, shown while a test play waits for it. */
  let engineUi: EngineStatus | null = null;
  let testing: TestPlay | null = null;
  let closePicker: (() => void) | null = null;

  // Viewport: the canvas, the scope bar and the lag verdict over it.
  const canvas = h("canvas", { class: "editor-canvas", "aria-label": "Map canvas" });
  const lagEl = h("p", { class: "editor-lag", role: "status" });
  const scopeText = h("span", {});
  const scopeBar = h("div", { class: "editor-scope", role: "status" }, scopeText, h("button", { type: "button", onclick: () => ctrl.leaveScope() }, icon("check", 18), "Done"));
  scopeBar.hidden = true;
  const emptyEl = h(
    "p",
    { class: "empty editor-empty" },
    h("span", { class: "editor-empty-text" }, "Your map is empty. Start with a platform: choose Box, then drag it on the canvas."),
    h("button", { type: "button", class: "primary", onclick: () => ctrl.setTool("rect") }, icon("square", 18), "Draw a platform"),
  );
  const loadingEl = h("p", { class: "editor-loading", role: "status", hidden: true });
  const viewport = h("div", { class: "editor-viewport" }, canvas, scopeBar, lagEl, emptyEl);
  const ctrl = new EditorController(canvas, () => refresh());
  ctrl.onTest = () => void playTest();
  const doc = new OpenDocument(
    ctrl,
    () => draftStateChanged(),
    () => ctx.toast("This map is open in another tab. Changes here are kept as a separate draft."),
  );
  const saver = librarySave(ctx, ctrl, doc, () => refresh(), (source, toast) => show(source, toast));
  const controls = canvasControls(ctrl);
  viewport.append(...controls.nodes, loadingEl);
  const observer = new ResizeObserver(() => {
    if (viewport.isConnected) ctrl.resize();
  });
  observer.observe(canvas);

  const panel = createPanel(ctrl);
  const inspectorId = uid("editor-inspector");
  panel.body.id = inspectorId;
  const sideToggleLabel = h("span", null, "Settings");
  const sideToggle = h(
    "button",
    { type: "button", class: "editor-tool editor-side-toggle", "aria-expanded": "false", "aria-controls": inspectorId, onclick: () => setSide(!sideShown()) },
    icon("sliders-horizontal"),
    sideToggleLabel,
  );
  // The inspector toggle heads the tool rail on phones and narrow windows, and on desktop while the inspector is collapsed.
  const settingsGroup = h("div", { class: "editor-tool-group editor-settings-group" }, sideToggle);

  const toolButtons = new Map<Tool, HTMLButtonElement>();
  const toolRail = h(
    "div",
    { class: "editor-tools", role: "toolbar", "aria-label": "Tools" },
    settingsGroup,
    TOOL_GROUPS.map((group) =>
      h(
        "div",
        { class: "editor-tool-group" },
        group.map(({ tool, label, key, icon: name }) => {
          const btn = h(
            "button",
            { type: "button", class: "editor-tool", "aria-label": label, "aria-keyshortcuts": key, title: `${label} (${key})`, onclick: () => ctrl.setTool(tool) },
            icon(name),
            h("span", null, label),
          );
          toolButtons.set(tool, btn);
          return btn;
        }),
      ),
    ),
  );

  const menu = editorMenu(ctx, ctrl, doc, saver, {
    save: () => void saver.save(),
    openCode: (code, name) => void openCode(code, name),
    openLibrary: (map) => void openLibraryMap(map),
    openDraft: (draft) => void openDraft(draft),
    importHitbox: () => openImport(),
    loadFile: (file) => void loadFile(file),
    download: () => download(),
    newMap: () => void newMap(),
  });

  const undoBtn = iconButton("undo-2", "Undo (Ctrl+Z)", () => ctrl.undo());
  undoBtn.setAttribute("aria-label", "Undo");
  const redoBtn = iconButton("redo-2", "Redo (Ctrl+Shift+Z)", () => ctrl.redo());
  redoBtn.setAttribute("aria-label", "Redo");
  const saveBtn = iconButton("save", "Save (Ctrl+S)", () => void saver.save());
  saveBtn.setAttribute("aria-label", "Save");
  const useRoomLabel = h("span", { class: "editor-label" });
  const useRoomBtn = h(
    "button",
    { type: "button", class: "primary", onclick: () => void useInRoom() },
    icon("door-open"),
    useRoomLabel,
  );
  // Test play is the screen's one primary action; in room mode "Use in room" takes that role.
  const testBtn = h(
    "button",
    { type: "button", "aria-label": "Test play", title: "Test play (Ctrl+Space)", "aria-keyshortcuts": "Control+Space", onclick: () => void playTest() },
    icon("play"),
    h("span", { class: "editor-label" }, "Test play"),
  );
  // The game mode test play starts in; a map built for one mode (a deathball, a capture map) is tried in that mode.
  const modeSelect = h(
    "select",
    { class: "editor-mode", "aria-label": "Test play mode", title: "Test play mode" },
    ...GAME_MODES.map((m) => h("option", { value: String(m.id), selected: m.id === TEST_PLAY_DEFAULT_MODE }, m.name)),
  );

  const nameInput = h("input", { type: "text", class: "editor-name", placeholder: "Untitled map", maxlength: NAME_MAX, "aria-label": "Editor map name", autocomplete: "off" });
  nameInput.addEventListener("change", () => {
    doc.rename(nameInput.value.trim() || null);
    refresh();
  });
  const stateEl = h("p", { class: "editor-state", role: "status" });

  const backBtn = h("button", { type: "button", class: "quiet", "aria-label": "Back", onclick: () => void exit() }, icon("arrow-left"), h("span", { class: "editor-label" }, "Back"));
  const topTools = h("div", { class: "editor-top-tools" }, undoBtn, redoBtn, saveBtn, useRoomBtn, h("div", { class: "editor-play" }, modeSelect, testBtn), menu.button);
  const topbar = h(
    "header",
    { class: "editor-top" },
    backBtn,
    h("h1", { class: "editor-sr" }, "Map editor"),
    h("div", { class: "editor-title" }, nameInput, stateEl),
    topTools,
  );

  // Footer under the canvas: the hint. Phones hide it visually; it is still announced.
  const hintEl = h("p", { class: "editor-hint", role: "status", "aria-live": "polite" });
  const foot = h("div", { class: "editor-foot" }, hintEl);
  const stage = h("div", { class: "editor-stage" }, viewport, foot);

  // Inspector: a side column on desktop; a sheet on phones and narrow windows.
  const sideEl = h(
    "aside",
    { class: "editor-side", "aria-label": "Inspector", "data-open": "false" },
    h(
      "div",
      { class: "editor-side-head" },
      panel.tabs,
      h("button", { type: "button", class: "icon", "aria-label": "Close inspector", title: "Close inspector", onclick: () => setSide(false) }, icon("x")),
    ),
    panel.body,
  );

  const layout = h("div", { class: "editor-body" }, toolRail, stage, sideEl);
  // Tab order follows the screen: on portrait phones the rail sits under the stage, so the DOM moves with it.
  const portraitPhone = matchMedia("(max-width: 600px) and (orientation: portrait)");
  const placeRail = (): void => {
    layout.insertBefore(toolRail, portraitPhone.matches ? sideEl : stage);
  };
  placeRail();
  portraitPhone.addEventListener("change", placeRail);
  const editorNodes: Node[] = [topbar, layout, menu.el];
  root.replaceChildren(...editorNodes);

  // Desktop docks the inspector beside the canvas (collapsible); narrow windows slide it over the canvas as a sheet.
  const desktopSide = matchMedia("(min-width: 900px)");
  const sideShown = (): boolean => (desktopSide.matches ? sideEl.dataset.collapsed !== "true" : sideEl.dataset.open === "true");

  /** Shows or hides the inspector: the sheet on phones and narrow windows, the docked panel on desktop. */
  function setSide(open: boolean): void {
    const hadFocus = sideEl.contains(document.activeElement);
    if (desktopSide.matches) sideEl.dataset.collapsed = String(!open);
    else sideEl.dataset.open = String(open);
    sideToggle.setAttribute("aria-expanded", String(open));
    // Focus would be lost with a closing panel, or with the tool rail a phone's sheet replaces (editor.css).
    if (!open && hadFocus) sideToggle.focus();
    else if (open && toolRail.offsetParent === null) panel.tabs.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
  }

  function stateText(): string {
    if (saver.busy) return "Saving…";
    if (doc.draftError !== null && doc.dirty) return "Not kept on this device";
    if (saver.ownLink()) return doc.dirty ? "Unsaved changes" : "Saved";
    if (doc.onDevice) return "Saved on this device";
    return ctx.store.state.account ? "Not in your library" : "Not saved yet";
  }

  function draftStateChanged(): void {
    if (doc.draftError !== null) ctx.toast(`Could not keep a draft of this map on this device (${doc.draftError}). Save or download it.`, "error");
    refresh();
  }

  function refresh(): void {
    doc.sync();
    for (const [tool, btn] of toolButtons) setAttr(btn, "aria-pressed", String(tool === ctrl.tool));
    setDisabled(undoBtn, !ctrl.canUndo);
    setDisabled(redoBtn, !ctrl.canRedo);
    const scope = ctrl.scope;
    // The prompt asks for a drawing tool; once one is picked it would only sit under the taps that draw.
    const showEmpty = !scope && ctrl.tool === "select" && isEmptyDoc(ctrl.doc);
    setHidden(emptyEl, !showEmpty);
    setHidden(scopeBar, !scope);
    setText(scopeText, scope ? `Editing the shapes of ${objectLabel(ctrl.doc, { kind: "body", i: scope.index }).text}.` : "");
    const shapes = ctrl.physicsShapes;
    const verdict = lagVerdict(shapes);
    // Only a map that may lag says so over the canvas; "no lag expected" was a permanent notice about nothing.
    setHidden(lagEl, verdict === "no lag expected");
    setText(lagEl, `${shapes.all} physics ${shapes.all === 1 ? "shape" : "shapes"}: ${verdict}`);
    setText(hintEl, ctrl.message || ctrl.hint);
    if (document.activeElement !== nameInput && nameInput.value !== (doc.name ?? "")) nameInput.value = doc.name ?? "";
    setText(stateEl, stateText());
    setAttr(stateEl, "data-dirty", String(doc.unsaved));
    const selection = ctrl.sel.length > 0 || scope !== null;
    const sideName = selection ? "Selection" : "Map settings";
    setText(sideToggleLabel, selection ? "Selection" : "Settings");
    setAttr(sideToggle, "title", sideName);
    setAttr(sideToggle, "aria-label", sideName);
    controls.refresh();
    // Drawn once the map is there: the empty one in its place has nothing to set.
    if (!loading) panel.refresh();
    if (menu.el.dataset.open === "true") menu.paint();
  }

  function paintRoomMode(): void {
    useRoomBtn.hidden = !inRoom;
    const label = roomHost(ctx.store.state) ? "Use in room" : "Suggest to host";
    setText(useRoomLabel, label);
    useRoomBtn.setAttribute("aria-label", label);
    testBtn.classList.toggle("primary", !inRoom);
  }

  /** While a map loads, the canvas takes no input and the actions that would use the map wait. */
  function setLoading(text: string | null): void {
    loading = text !== null;
    loadingEl.hidden = !loading;
    setText(loadingEl, text ?? "");
    topTools.inert = loading;
    nameInput.disabled = loading;
    ctrl.pause(loading);
  }

  /** Ask before putting away a map with unsaved changes; it stays under Recent work. */
  async function mayReplace(title = "Replace the current map?", action = "Replace map"): Promise<boolean> {
    if (!doc.unsaved || isEmptyDoc(ctrl.doc)) return true;
    const message = doc.draftError === null ? "Your unsaved changes stay under Recent work on this device." : "Your unsaved changes are lost.";
    return confirmDialog({ title, message, action });
  }

  function show(source: DocumentSource, toast: string | null): void {
    // In a room, whatever is opened is meant for that room, which does not have it yet.
    doc.open(inRoom ? { ...source, room: roomCode, unsent: true } : source);
    menu.toggle(false);
    refresh();
    if (toast !== null) ctx.toast(toast);
  }

  async function openSource(source: DocumentSource): Promise<void> {
    if (await mayReplace()) show(source, source.name ? `Opened ${source.name}` : "Opened map code");
  }

  /** Open a map `load` builds; its failure is toasted. */
  async function open(load: () => Promise<DocumentSource>): Promise<void> {
    try {
      const source = await load();
      if (!destroyed) await openSource(source);
    } catch (err) {
      ctx.toast(errorText(err), "error");
    }
  }

  const openCode = (code: string, name: string | null): Promise<void> =>
    open(async () => ({ doc: decodeMap(await ctx.engine(), code), name, origin: originOf(code) }));

  /** A library map, fetched afresh: your own may have been saved since the list was drawn. */
  const openLibraryMap = (map: LibraryMap): Promise<void> =>
    open(async () => {
      const latest = await getMap(map.id);
      return { doc: decodeMap(await ctx.engine(), latest.code), name: latest.name, link: latest };
    });

  async function openDraft(draft: Draft): Promise<void> {
    await openSource({
      doc: draft.doc,
      name: draft.name,
      link: draft.link,
      origin: draft.origin,
      dirty: draft.dirty,
      // Opened in a room, it is a copy for that room; the record it came from stays as it is.
      draft: inRoom ? undefined : draft,
    });
    await saver.catchUp();
  }

  const loadFile = (file: File): Promise<void> =>
    open(async () => ({ doc: await readMapFile(file), name: file.name.replace(/\.json$/i, "").slice(0, NAME_MAX) || null }));

  /** The library picker on its Hitbox.io tab; clicking any map imports it straight into the editor. */
  function openImport(): void {
    menu.toggle(false);
    closePicker?.();
    closePicker = openLibraryPicker(
      ctx,
      (picked: PickedMap) => {
        closePicker = null;
        void open(async () => ({
          doc: decodeMap(await ctx.engine(), picked.code),
          name: picked.name.slice(0, NAME_MAX),
          link: picked.map && { ...picked.map, code: picked.code },
          origin: picked.origin,
        }));
      },
      "hitbox",
    );
  }

  function download(): void {
    downloadMap(ctrl.doc, doc.name);
    // For a map that is not in the player's library, the file is where it is saved. Signed out, a library map may be
    // theirs: marked as saved, it would pass for the library's copy once they sign in.
    if (!doc.link || (ctx.store.state.account && !saver.ownLink())) {
      doc.saved(ctrl.doc, doc.name, doc.link);
      refresh();
    }
  }

  async function newMap(): Promise<void> {
    if (await mayReplace("Start a new map?", "Start new map")) show({ doc: emptyDoc(), name: null }, null);
  }

  /** Back leaves to the room when the editor was opened from it; otherwise to the screen it came from. */
  async function exit(): Promise<void> {
    // The draft keeps the work; only a browser that cannot keep one needs a warning.
    if (doc.draftError !== null && doc.dirty) {
      const ok = await confirmDialog({
        title: "Leave without saving?",
        message: "This browser could not keep a draft, so your unsaved changes are lost.",
        action: "Leave",
      });
      if (!ok || destroyed) return;
    }
    if (inRoom) ctx.store.set({ screen: "room", editorForRoom: false });
    else ctx.store.set({ screen: origin === "room" && !ctx.store.state.room ? "menu" : origin });
  }

  /** Ask about the room's map: resolves to whether `yes` was chosen over `no`, or null when dismissed. */
  function askAboutRoom(title: string, text: string, no: string, yes: string, yesIcon: IconName): Promise<boolean | null> {
    const { promise, resolve } = Promise.withResolvers<boolean | null>();
    const noBtn = h("button", { type: "button", class: "quiet" }, icon("door-open", 18), no);
    const yesBtn = h("button", { type: "button", class: "primary", autofocus: true }, icon(yesIcon, 18), yes);
    const modal = openModal({ title, body: [h("p", null, text)], actions: [noBtn, yesBtn], onclose: () => resolve(null) });
    for (const [button, answer] of [[noBtn, false], [yesBtn, true]] as const) {
      button.addEventListener("click", () => {
        resolve(answer);
        modal.close();
      });
    }
    return promise;
  }

  /**
   * Room mode: the room's map, or this device's unsent edits of it. A library map of yours stays linked to it, so Save
   * updates that map: the one last sent from here, or the one the room plays.
   */
  async function openRoomMap(room: RoomState): Promise<void> {
    const [held, drafts] = await Promise.all([ctx.roomMap(), listDrafts().catch((): Draft[] => [])]);
    if (destroyed || !inRoom) return;
    const ours = drafts.filter((d) => d.room === room.code);
    const unsent = ours.find((d) => d.unsent);
    if (unsent) {
      const answer = await askAboutRoom(
        "Restore your unsaved edits?",
        "You edited this room's map on this device and did not send it to the room.",
        "Use the room's map",
        "Restore my edits",
        "undo-2",
      );
      if (destroyed || !inRoom) return;
      if (answer === true) {
        doc.open({ doc: unsent.doc, name: unsent.name, link: unsent.link, origin: unsent.origin, room: room.code, dirty: unsent.dirty, unsent: true, sent: unsent.sent, draft: unsent });
        void saver.catchUp();
        return;
      }
      // Turned down once, not offered again; it stays under Recent work.
      if (answer === false) void putDraft({ ...unsent, unsent: false }).catch(() => {});
    }

    // The draft last worked on for this room goes on, its Undo history with it, when it still is the room's map.
    const newest = ours[0];
    const from = newest && held.code !== "" && (await codeOf(newest.doc)) === held.code ? newest : undefined;
    const heldDoc = async (): Promise<Obj> => from?.doc ?? (held.code ? decodeMap(await ctx.engine(), held.code) : emptyDoc());
    // The library map the room's copy came from, as the draft that sent it knew it.
    const base = ours.find((d) => d.sent === held.code && d.link)?.link;
    const playing = room.map?.author === ctx.store.state.account?.name ? room.map?.id : undefined;
    const id = base?.id ?? playing;
    // Without the library the map still opens, unlinked; Save then offers to replace the one of the same name.
    const entry =
      id === undefined
        ? null
        : await getMap(id).catch((err: unknown) => {
            if (!mapGone(err)) ctx.toast(`Could not reach your library: ${errorText(err)}`, "error");
            return null;
          });
    if (destroyed || !inRoom) return;
    if (!entry) {
      const map = await heldDoc();
      // A Hitbox.io map the host sent keeps its author's credit.
      const origin = from?.origin ?? originOf(held.code);
      if (!destroyed) doc.open({ doc: map, name: held.name || null, origin, room: room.code, sent: held.code, draft: from });
      return;
    }
    if (entry.code === held.code) {
      const map = await heldDoc();
      if (!destroyed) doc.open({ doc: map, name: entry.name, link: entry, room: room.code, sent: held.code, draft: from });
    } else if (!base) {
      // The room plays the approved version, or an earlier save: the latest save is the map to edit.
      const latest = decodeMap(await ctx.engine(), entry.code);
      if (destroyed) return;
      doc.open({ doc: latest, name: entry.name, link: entry, room: room.code, unsent: true });
      ctx.toast("Opened your latest save. The room has an earlier version.");
    } else {
      // Sent from here with changes that were not saved to the library. They start from the revision that draft did, so
      // Save asks when the library has had a newer save since.
      const map = await heldDoc();
      const link = { ...entry, rev: base.rev, code: base.code };
      if (!destroyed) doc.open({ doc: map, name: held.name || entry.name, link, room: room.code, sent: held.code, dirty: true, draft: from });
    }
  }

  /** The map code of a draft's document, or null when it does not make one. */
  async function codeOf(map: Obj): Promise<string | null> {
    const engine = await ctx.engine();
    try {
      return engine.mapEncode(mapText(map));
    } catch {
      return null;
    }
  }

  /**
   * Tell the room the editor is open, then load its map. Nothing can be edited until it is there: a blank map in its
   * place could be sent over it.
   */
  async function loadRoomMap(room: RoomState): Promise<void> {
    setLoading("Loading the room's map…");
    ctx.send({ t: "editing", open: true });
    for (let loaded = false; !loaded && inRoom && !destroyed; ) {
      try {
        await openRoomMap(ctx.store.state.room ?? room);
        loaded = true;
      } catch (err) {
        if (destroyed || !inRoom) break;
        const again = await askAboutRoom("The room's map did not load", errorText(err), "Back to the room", "Try again", "refresh-cw");
        if (again || destroyed || !inRoom) continue;
        void exit();
        return;
      }
    }
    if (destroyed) return;
    // The room went away while its map loaded: this is the solo editor now.
    if (!inRoom) {
      await openSolo(null);
      return;
    }
    setLoading(null);
    refresh();
  }

  /** Send the map to the room and go back to it; on a refusal the editor stays and says why. */
  async function useInRoom(): Promise<void> {
    setLoading("Sending the map to the room…");
    try {
      const link = saver.ownLink();
      if (!roomHost(ctx.store.state)) {
        // Their own map, as it is now: the host sees who suggests it and loads it with one press.
        ctx.send({ t: "suggest_code", code: (await ctx.engine()).mapEncode(mapText(ctrl.doc)), name: doc.name });
        if (!destroyed) ctx.store.set({ screen: "room", editorForRoom: false });
        return;
      }
      // Nothing unsaved and no update waiting: the room plays the library map itself, so its votes and records go on.
      if (link && !doc.dirty && link.update !== "pending") {
        await ctx.changeRoomMap({ t: "set_library_map", id: link.id });
        doc.sent(null);
      } else {
        const code = (await ctx.engine()).mapEncode(mapText(ctrl.doc));
        await ctx.changeRoomMap({ t: "set_map", code, name: doc.name });
        doc.sent(code);
      }
      if (!destroyed) ctx.store.set({ screen: "room", editorForRoom: false });
    } catch (err) {
      ctx.toast(errorText(err), "error");
    } finally {
      if (!destroyed) setLoading(null);
    }
  }

  /** The solo editor opens on the map another screen queued, or else on the last one worked on here. */
  async function openSolo(queued: QueuedMap | null): Promise<void> {
    setLoading("Loading your map…");
    try {
      if (queued) {
        const map = decodeMap(await ctx.engine(), queued.code);
        const link = queued.link && { ...queued.link, code: queued.code };
        if (!destroyed) show({ doc: map, name: queued.name.slice(0, NAME_MAX), link, origin: queued.origin }, `Opened ${queued.name}`);
      } else {
        // A browser that keeps no drafts says so when the first one fails to save.
        // This tab goes back to its own work, though another tab has written since.
        const last = await (lastWork ?? lastSoloDraft(keptDraft()).catch(() => undefined));
        lastWork = null;
        if (!destroyed && last) {
          doc.open({ doc: last.doc, name: last.name, link: last.link, origin: last.origin, dirty: last.dirty, draft: last });
          void saver.catchUp();
        }
      }
    } catch (err) {
      ctx.toast(errorText(err), "error");
    }
    if (destroyed) return;
    setLoading(null);
    refresh();
  }

  /** Test play replaces the editor layout with the game's touch layer. */
  async function playTest(): Promise<void> {
    if (testing || starting || destroyed || loading) return;
    // Refused before the engine loads; with no spawn at all, hand over the tool that places one.
    const problem = testPlayProblem(ctrl.doc, Number(modeSelect.value));
    if (problem) {
      ctx.toast(problem, "error");
      if (list(ctrl.doc, MAP.spawns).length === 0) ctrl.setTool("spawn");
      return;
    }
    starting = true;
    testBtn.disabled = true;
    testBtn.setAttribute("aria-busy", "true");
    // The engine loads on first use: the strip shows its progress, or the failure with Try again, which resumes the play.
    if (!engineLoader.ready) {
      engineUi = engineStatus(() => void startPlay());
      root.insertBefore(engineUi.el, layout);
    }
    await startPlay();
  }

  /** Starts the game once the engine is up; a failed engine keeps the request pending for Try again. */
  async function startPlay(): Promise<void> {
    let started: TestPlay;
    try {
      started = await startTestPlay(ctx, ctrl.doc, Number(modeSelect.value), (failure) => stopTest(failure));
    } catch (err) {
      if (destroyed || engineLoader.state.status === "failed") return;
      endPlayWait();
      ctx.toast(`Could not start test play: ${errorText(err)}`, "error");
      return;
    }
    endPlayWait();
    if (destroyed) {
      started.destroy();
      return;
    }
    testing = started;
    menu.toggle(false);
    ctrl.pause(true);
    root.className = "offline playing";
    root.replaceChildren(...started.nodes);
  }

  /** Test play is no longer waiting: the button is usable again and the engine strip goes. */
  function endPlayWait(): void {
    starting = false;
    testBtn.disabled = false;
    testBtn.removeAttribute("aria-busy");
    engineUi?.destroy();
    engineUi?.el.remove();
    engineUi = null;
  }

  /** Back to editing. `failure` is set when the game stopped on an error. */
  function stopTest(failure?: string): void {
    const t = testing;
    if (!t) return;
    testing = null;
    t.destroy();
    root.className = "screen editor";
    root.replaceChildren(...editorNodes);
    ctrl.pause(false);
    ctrl.resize();
    if (failure) ctx.toast(`Test play stopped: ${failure}`, "error");
  }

  /** Ctrl+S saves, from anywhere on the screen, instead of the browser saving the page. */
  function onSaveKey(e: KeyboardEvent): void {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "s") return;
    e.preventDefault();
    if (e.repeat || testing || loading || document.querySelector("dialog[open]")) return;
    // A field being typed in commits on blur, so the save includes it.
    if (document.activeElement instanceof HTMLElement && root.contains(document.activeElement)) document.activeElement.blur();
    menu.toggle(false);
    void saver.save();
  }

  // The draft is written shortly after each change; a page that is hidden or closing writes it at once.
  function flushDraft(): void {
    doc.flush();
  }
  function onBeforeUnload(e: BeforeUnloadEvent): void {
    if (doc.draftError === null || !doc.dirty) return;
    e.preventDefault();
    e.returnValue = "";
  }
  /**
   * The arrows move what is selected, or else the view (editor/controller.ts). In a field they go on from it, and from a
   * button the keyboard went to they go along the controls: in the inspector always, elsewhere while nothing is selected.
   */
  function onControlKey(e: KeyboardEvent): void {
    if (testing || e.shiftKey || !e.key.startsWith("Arrow") || !(e.target instanceof HTMLElement)) return;
    if (document.querySelector('[role="dialog"][data-open="true"]')) return;
    const onControl = ctx.input.onKeyboardControl() && (!ctrl.hasSelection || e.target.closest(".editor-side") !== null);
    if (!onControl && !e.target.matches("input, select, textarea")) return;
    pageKeys(e, root);
    e.stopPropagation();
  }
  root.addEventListener("keydown", onControlKey);
  window.addEventListener("keydown", onSaveKey);
  window.addEventListener("pagehide", flushDraft);
  document.addEventListener("visibilitychange", flushDraft);
  window.addEventListener("beforeunload", onBeforeUnload);

  // Docked and shown on desktop; the sheet starts closed on phones and narrow windows.
  setSide(desktopSide.matches);
  paintRoomMode();
  const room = ctx.store.state.room;
  if (inRoom && room && roomHost(ctx.store.state)) {
    takeQueuedMap();
    void loadRoomMap(room);
  } else if (inRoom) {
    // Not the host: a map of their own to suggest, the last one worked on here.
    ctx.send({ t: "editing", open: true });
    void openSolo(null);
  } else {
    void openSolo(takeQueuedMap());
  }
  refresh();

  return {
    el: root,
    update(state, prev) {
      if (!originKnown) {
        origin = prev.screen;
        originKnown = true;
      }
      let changed = state.account?.id !== prev.account?.id;
      if (inRoom && !state.editorForRoom) {
        // Kicked, closed or restarted: the editor stays with the work, now a map of its own.
        inRoom = false;
        paintRoomMode();
        if (!loading) doc.detach();
        changed = true;
      } else if (inRoom && prev.reconnecting && !state.reconnecting) {
        ctx.send({ t: "editing", open: true });
      }
      if (inRoom && roomHost(state) !== roomHost(prev)) paintRoomMode();
      if (changed) refresh();
      // Signed-in state that arrives after the draft opened: it can only now be compared with the library.
      if (state.account && !prev.account && !loading) void saver.catchUp();
    },
    destroy() {
      destroyed = true;
      closePicker?.();
      closePicker = null;
      endPlayWait();
      doc.close();
      window.removeEventListener("keydown", onSaveKey);
      window.removeEventListener("pagehide", flushDraft);
      document.removeEventListener("visibilitychange", flushDraft);
      window.removeEventListener("beforeunload", onBeforeUnload);
      // the browser keeps the query for as long as it has a listener, and with it this whole screen
      portraitPhone.removeEventListener("change", placeRail);
      observer.disconnect();
      controls.destroy();
      if (testing) {
        testing.destroy();
        testing = null;
      }
      if (inRoom) {
        ctx.send({ t: "editing", open: false });
        if (doc.unsent && ctx.store.state.screen === "room") ctx.toast("The room does not have your edits yet. Open the editor again to restore them.");
      }
      ctrl.destroy();
    },
  };
};
