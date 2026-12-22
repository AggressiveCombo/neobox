// The editor's map and the player's library: Save (which updates the map it came from), Save a copy, Map details,
// Version history and Delete.

import {
  ApiError,
  deleteMap,
  errorText,
  getVersion,
  listMine,
  listVersions,
  updateMap,
  uploadMap,
  type LibraryMap,
  type MapVersion,
  type Visibility,
} from "../../account";
import type { AppCtx } from "../../ctx";
import type { EditorController } from "../../editor/controller";
import { decodeMap, downloadMap, isEmptyDoc, mapText } from "../../editor/io";
import type { OpenDocument } from "../../editor/open-document";
import type { Obj } from "../../editor/schema";
import { h, type Child } from "../dom";
import { icon } from "../icons";
import { confirmDialog, field, openModal, seg, setFieldError, uid } from "../kit";
import { UPDATE_PENDING_NOTE, VISIBILITY_LABELS, descriptionInput, forgetMapCode, lazyThumb, oneLine } from "../map-list";
import { signInPrompt } from "./account";

/** The server's limit on a map name. */
const NAME_MAX = 40;
const PUBLIC_NOTE = "Public maps show in Browse once an admin approves them.";

/** The server no longer has the map, or it is not this account's. */
export function mapGone(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 403);
}

/** "X (2)", or the next free number, within the name limit. */
export function copyName(name: string, own: readonly LibraryMap[]): string {
  const base = name.replace(/ \(\d+\)$/, "");
  const taken = new Set(own.map((m) => m.name.toLowerCase()));
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    const candidate = base.slice(0, NAME_MAX - suffix.length).trimEnd() + suffix;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

function nameInput(value: string): HTMLInputElement {
  const input = h("input", { type: "text", maxlength: NAME_MAX, placeholder: "Map name", autocomplete: "off" });
  input.value = value;
  return input;
}

function visibilityField(value: Visibility, onchange: (v: Visibility) => void): HTMLElement {
  const options = (["private", "unlisted", "public"] as const).map((v) => ({ value: v, label: VISIBILITY_LABELS[v] }));
  return h("div", { class: "field" }, h("span", { class: "field-label" }, "Visibility"), seg("Visibility", options, value, onchange).el);
}

/** A dialog with a form and a Cancel button; `actions` sit after Cancel, the submit button among them. */
function formDialog(title: string, body: Child[], actions: HTMLButtonElement[], onsubmit: () => void): { close(): void } {
  const formId = uid("map-form");
  const form = h("form", { id: formId, class: "modal-form" }, body);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    onsubmit();
  });
  for (const action of actions) if (action.type === "submit") action.setAttribute("form", formId);
  const cancel = h("button", { type: "button", class: "quiet" }, "Cancel");
  const modal = openModal({ title, body: [form], actions: [cancel, ...actions] });
  cancel.addEventListener("click", () => modal.close());
  return modal;
}

export interface LibrarySave {
  /** A library request is running. */
  readonly busy: boolean;
  /** The open map's library entry, when the signed-in player may save over it. */
  ownLink(): LibraryMap | null;
  save(): Promise<void>;
  saveCopy(): Promise<void>;
  details(): void;
  history(): Promise<void>;
  remove(map: LibraryMap): Promise<void>;
}

/** `onChange` runs when `busy` or the document's library link may have changed. */
export function librarySave(ctx: AppCtx, ctrl: EditorController, doc: OpenDocument, onChange: () => void): LibrarySave {
  let busy = false;

  /** Run one library request at a time; the editor shows "Saving…" meanwhile, and failures are toasted. */
  async function run(task: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    onChange();
    try {
      await task();
    } catch (err) {
      ctx.toast(errorText(err), "error");
    } finally {
      busy = false;
      onChange();
    }
  }

  function ownLink(): LibraryMap | null {
    const account = ctx.store.state.account;
    return account !== null && doc.link?.author === account.name ? doc.link : null;
  }

  /** The map code of `map`: the document being saved, which may be edited further while the request runs. */
  async function encode(map: Obj): Promise<string> {
    return (await ctx.engine()).mapEncode(mapText(map));
  }

  /** Save: straight over the library map this is, or a dialog for a new one. */
  async function save(): Promise<void> {
    if (busy) return;
    const link = ownLink();
    if (!link) {
      await saveNew("Save to library", doc.name ?? "");
      return;
    }
    let gone = false;
    await run(async () => {
      const name = doc.name ?? link.name;
      // A cleared title keeps the library's.
      doc.rename(name);
      const sent = ctrl.doc;
      // Another map may be opened before the server answers: its state is not this save's.
      const opened = doc.id;
      const code = await encode(sent);
      try {
        const updated = await updateMap(link.id, { name, code });
        forgetMapCode(link.id);
        if (doc.id === opened) doc.saved(sent, name, updated);
        ctx.toast(updated.update === "pending" ? `Saved. ${UPDATE_PENDING_NOTE}` : "Saved");
      } catch (err) {
        if (!mapGone(err) || doc.id !== opened) throw err;
        doc.unlink();
        gone = true;
        ctx.toast("That map is not in your library any more. Save it as a new one.", "error");
      }
    });
    if (gone) await saveNew("Save to library", doc.name ?? "");
  }

  async function saveCopy(): Promise<void> {
    if (busy) return;
    await saveNew("Save a copy", doc.name ?? "", true);
  }

  function guestDialog(): void {
    const actions: HTMLButtonElement[] = [];
    if (!isEmptyDoc(ctrl.doc)) {
      const download = h("button", { type: "button" }, icon("download"), "Download map file");
      download.addEventListener("click", () => {
        downloadMap(ctrl.doc, doc.name);
        if (!doc.link) doc.saved(ctrl.doc, doc.name, null);
        onChange();
        modal.close();
      });
      actions.push(download);
    }
    const modal = openModal({
      title: "Save to library",
      body: [signInPrompt(ctx, "Saving to the library needs an account. Sign in to save this map.")],
      actions,
    });
  }

  /**
   * Upload the map as a new library entry. A name one of the player's maps already has offers to replace that map or
   * keep both (the new one numbered), so saving does not quietly pile up maps of the same name.
   */
  async function saveNew(title: string, initialName: string, copy = false): Promise<void> {
    const account = ctx.store.state.account;
    if (!account) {
      guestDialog();
      return;
    }
    let own: LibraryMap[] = [];
    await run(async () => {
      // Without the list there is only the duplicate check missing; the upload itself reports a real failure.
      own = await listMine().catch(() => []);
    });

    const origin = doc.origin;
    const name = nameInput(copy && initialName !== "" ? copyName(initialName, own) : initialName);
    const description = descriptionInput(origin ? `Original map "${origin.name}" by ${origin.author} on Hitbox.io` : (ownLink()?.description ?? ""));
    // Someone else's map starts private; otherwise the visibility of the map last saved (the list is newest first).
    let visibility: Visibility = origin ? "private" : (own[0]?.visibility ?? "private");
    const duplicate = h("p", { class: "field-hint", role: "status" });
    const replace = h("button", { type: "button" }, icon("save", 18), "Replace it");
    const submit = h("button", { type: "submit", class: "primary" });
    const namesake = (): LibraryMap | undefined => {
      const wanted = name.value.trim().toLowerCase();
      return own.find((m) => m.name.toLowerCase() === wanted);
    };
    const paint = (): void => {
      const taken = namesake();
      duplicate.textContent = taken ? `You already have a map called “${taken.name}”.` : "";
      replace.hidden = !taken;
      submit.replaceChildren(icon("upload", 18), taken ? "Keep both" : "Upload");
    };
    name.addEventListener("input", paint);
    paint();

    const upload = (replacing: LibraryMap | undefined): void => {
      setFieldError(name, null);
      const typed = name.value.trim();
      if (typed === "") {
        setFieldError(name, "Give the map a name.");
        name.focus();
        return;
      }
      const finalName = !replacing && namesake() ? copyName(typed, own) : typed;
      void run(async () => {
        replace.disabled = submit.disabled = true;
        try {
          const sent = ctrl.doc;
          const opened = doc.id;
          const code = await encode(sent);
          const fields = { name: finalName, description: oneLine(description.value), visibility };
          let link: LibraryMap;
          if (replacing) {
            link = await updateMap(replacing.id, { ...fields, code });
            forgetMapCode(replacing.id);
          } else {
            const { id } = await uploadMap({ ...fields, code });
            link = {
              ...fields,
              id,
              author: account.name,
              status: visibility === "public" ? "pending" : "approved",
              votes: 0,
              plays: 0,
              pick: false,
              created: new Date().toISOString(),
            };
          }
          if (doc.id === opened) {
            doc.rename(finalName);
            doc.saved(sent, finalName, link);
          }
          modal.close();
          ctx.toast("Saved to your library");
        } finally {
          replace.disabled = submit.disabled = false;
        }
      });
    };
    replace.addEventListener("click", () => upload(namesake()));

    const modal = formDialog(
      title,
      [
        field("Map name", name),
        duplicate,
        field("Description", description),
        visibilityField(visibility, (v) => {
          visibility = v;
        }),
        h("p", { class: "field-hint" }, PUBLIC_NOTE),
      ],
      [replace, submit],
      () => upload(undefined),
    );
  }

  /** Name, description and visibility of the library map; the map itself is saved by Save. */
  function details(): void {
    const link = ownLink();
    if (!link) return;
    const name = nameInput(doc.name ?? link.name);
    const description = descriptionInput(link.description);
    let visibility = link.visibility;
    const submit = h("button", { type: "submit", class: "primary" }, icon("save", 18), "Save details");
    const modal = formDialog(
      "Map details",
      [
        field("Map name", name),
        field("Description", description),
        visibilityField(visibility, (v) => {
          visibility = v;
        }),
        h("p", { class: "field-hint" }, link.update === "pending" ? UPDATE_PENDING_NOTE : PUBLIC_NOTE),
      ],
      [submit],
      () => {
        setFieldError(name, null);
        if (name.value.trim() === "") {
          setFieldError(name, "Give the map a name.");
          name.focus();
          return;
        }
        void run(async () => {
          const opened = doc.id;
          const updated = await updateMap(link.id, { name: name.value.trim(), description: oneLine(description.value), visibility });
          if (doc.id === opened) doc.described(updated);
          modal.close();
          ctx.toast("Saved");
        });
      },
    );
  }

  /** The versions earlier saves replaced; restoring one opens it as an unsaved edit, which Undo takes back. */
  async function history(): Promise<void> {
    const link = ownLink();
    if (!link) return;
    const status = h("p", { class: "status", role: "status" }, "Loading…");
    const list = h("ul", { class: "editor-versions" });
    const modal = openModal({
      title: "Version history",
      body: [h("p", { class: "field-hint" }, "Each save keeps the version before it, up to 10."), status, list],
    });
    let versions: MapVersion[];
    try {
      versions = await listVersions(link.id);
    } catch (err) {
      status.textContent = err instanceof ApiError && err.status === 404 ? "Version history is not available for this map." : errorText(err);
      return;
    }
    status.textContent = versions.length === 0 ? "No earlier versions yet. Your next save keeps this one." : "";
    list.replaceChildren(
      ...versions.map((v) => {
        let code: Promise<string> | undefined;
        const load = (): Promise<string> => (code ??= getVersion(link.id, v.id).then((version) => version.code));
        const when = new Date(v.created).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
        const restore = h("button", { type: "button" }, icon("undo-2", 18), "Restore");
        restore.addEventListener("click", async () => {
          try {
            const restored = decodeMap(await ctx.engine(), await load());
            modal.close();
            ctrl.commit(restored);
            ctx.toast(`Restored the version from ${when}. Save to keep it.`);
          } catch (err) {
            status.textContent = errorText(err);
          }
        });
        return h("li", { class: "editor-version" }, lazyThumb(ctx, load), h("span", { class: "num" }, when), restore);
      }),
    );
  }

  async function remove(map: LibraryMap): Promise<void> {
    const ok = await confirmDialog({
      title: `Delete "${map.name}"?`,
      message: "This removes the map from your library and cannot be undone.",
      action: "Delete map",
    });
    if (!ok) return;
    await run(async () => {
      await deleteMap(map.id);
      forgetMapCode(map.id);
      if (doc.link?.id === map.id) doc.unlink();
      ctx.toast("Map deleted.");
    });
  }

  return {
    get busy() {
      return busy;
    },
    ownLink,
    save,
    saveCopy,
    details,
    history,
    remove,
  };
}
