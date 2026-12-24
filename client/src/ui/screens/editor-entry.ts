// The way into the map editor, which is a third of the app's code and a bundle of its own (build.ts, splitting). app.ts
// fetches it right after the start, so it is there before anyone opens it, also in a tab that stays open past a deploy,
// which takes this build's files off the server. Opened sooner, it shows that it is loading.

import type { LibraryMap } from "../../account";
import type { AppCtx, ScreenFactory, ScreenHandle } from "../../ctx";
import type { HitboxOrigin } from "../../editor/origins";
import { h } from "../dom";
import { icon } from "../icons";
import { loading as loadingLine, page, pageHead } from "../kit";

/** A map another screen asks the editor to open (Library -> Open in editor). */
export interface QueuedMap {
  name: string;
  code: string;
  link?: LibraryMap;
  origin?: HitboxOrigin;
}

let queuedMap: QueuedMap | null = null;

/** Open this map in the editor the next time the editor screen mounts. */
export function queueEditorMap(map: QueuedMap): void {
  queuedMap = map;
}

/** The map to open, once. */
export function takeQueuedMap(): QueuedMap | null {
  const map = queuedMap;
  queuedMap = null;
  return map;
}

let editor: ScreenFactory | null = null;
let loading: Promise<void> | null = null;

/** Fetches the editor, once. A call after a failure tries again. */
export function loadEditor(): Promise<void> {
  loading ??= import("./editor").then(
    (module) => {
      editor = module.editorScreen;
    },
    (err: unknown) => {
      loading = null;
      throw err;
    },
  );
  return loading;
}

/** The editor, or a page that waits for it and then calls `reopen`. */
export function openEditor(ctx: AppCtx, reopen: () => void): ScreenHandle {
  if (editor) return editor(ctx);
  const body = h("section", { class: "panel offline-state" }, loadingLine("Loading the map editor…"));
  const el = page("editor-wait", pageHead({ title: "Map editor", back: () => ctx.store.set({ screen: "menu" }) }), body);
  loadEditor().then(
    () => {
      if (el.isConnected) reopen();
    },
    () => {
      // Offline, or a tab older than the last deploy. Some browsers remember a module that failed, so only a reload gets it.
      body.replaceChildren(
        h("h2", null, icon("triangle-alert", 20), "The map editor did not load"),
        h("p", { role: "status" }, "Check your connection, then reload the page."),
        h("div", { class: "offline-state-actions" }, h("button", { type: "button", class: "primary", onclick: () => location.reload() }, icon("refresh-cw", 18), "Reload")),
      );
    },
  );
  return { el, update() {}, destroy: () => el.remove() };
}
