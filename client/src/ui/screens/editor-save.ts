// The editor's map and the player's library: Save (which updates the map it came from), Save a copy, Map details,
// Version history and Delete. Without an account, Save keeps the map on this device.

import {
  ApiError,
  deleteMap,
  errorText,
  getMap,
  getVersion,
  listMine,
  listVersions,
  updateMap,
  uploadMap,
  type LibraryDetail,
  type LibraryMap,
  type MapVersion,
  type Visibility,
} from "../../account";
import type { AppCtx } from "../../ctx";
import type { EditorController } from "../../editor/controller";
import { deleteDraft, listDrafts, type Draft, type LibraryLink } from "../../editor/drafts";
import { decodeMap, mapText } from "../../editor/io";
import type { DocumentSource, OpenDocument } from "../../editor/open-document";
import { creditLine } from "../../editor/origins";
import type { Obj } from "../../editor/schema";
import { h, type Child } from "../dom";
import { icon } from "../icons";
import { confirmDialog, field, openModal, seg, setFieldError, uid } from "../kit";
import { UPDATE_PENDING_NOTE, VISIBILITY_LABELS, VISIBILITY_NOTE, descriptionInput, lazyThumb, oneLine } from "../map-list";

/** The server's limit on a map name. */
const NAME_MAX = 40;
const GONE_NOTE = "That map is not in your library any more. Save it as a new one.";
const DEVICE_NOTE =
  "The map stays in this browser, with every change you make to it, until you delete it or the browser's data is cleared. With an account your maps are on all your devices, and you can publish them.";

/** The server no longer has the map, or it is not this account's. */
export function mapGone(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 403);
}

/** Whether the library still holds the map a change made from `link` started from: only a review decision, if anything, moved on. */
function sameMap(now: LibraryDetail, link: LibraryLink): boolean {
  return now.rev === link.rev || (now.code === link.code && now.name === link.name);
}

/** "X (2)", or the next free number, within the name limit. */
export function copyName(name: string, own: readonly { name: string }[]): string {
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

function visibilityField(value: Visibility, onchange: (v: Visibility) => void): { el: HTMLElement; set(v: Visibility): void } {
  const options = (["private", "unlisted", "public"] as const).map((v) => ({ value: v, label: VISIBILITY_LABELS[v] }));
  const control = seg("Visibility", options, value, onchange);
  return { el: h("div", { class: "field editor-visibility" }, h("span", { class: "field-label" }, "Visibility"), control.el), set: control.set };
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
  details(): Promise<void>;
  history(): Promise<void>;
  remove(map: LibraryMap): Promise<void>;
  /** Delete the map saved on this device as draft `id`; the one on screen stays there as unsaved work. */
  removeFromDevice(id: string, name: string): Promise<void>;
  /** After a draft opens: a newer save made elsewhere replaces it when it has nothing unsaved. */
  catchUp(): Promise<void>;
}

/** `onChange` runs when `busy` or the document's library link may have changed; `show` puts another map on screen. */
export function librarySave(
  ctx: AppCtx,
  ctrl: EditorController,
  doc: OpenDocument,
  onChange: () => void,
  show: (source: DocumentSource, toast: string) => void,
): LibrarySave {
  let busy = false;
  /** The player's library as last read, newest map first. */
  let library: LibraryMap[] = [];

  /** Run one library request at a time; the editor shows "Saving…" meanwhile, and failures are toasted. */
  async function run<T>(task: () => Promise<T>): Promise<T | undefined> {
    if (busy) return;
    busy = true;
    onChange();
    try {
      return await task();
    } catch (err) {
      ctx.toast(errorText(err), "error");
    } finally {
      busy = false;
      onChange();
    }
  }

  function ownLink(): LibraryLink | null {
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
        const result = await saveOver(link, name, code);
        if ("newer" in result) {
          if (doc.id === opened) offerNewer(result.newer);
          return;
        }
        if (doc.id === opened) doc.saved(sent, name, { ...result.saved, code });
        ctx.toast(result.saved.update === "pending" ? `Saved. ${UPDATE_PENDING_NOTE}` : "Saved");
      } catch (err) {
        if (!mapGone(err) || doc.id !== opened) throw err;
        doc.unlink();
        gone = true;
        ctx.toast(GONE_NOTE, "error");
      }
    });
    if (gone) await saveNew("Save to library", doc.name ?? "");
  }

  /**
   * Save over `link`, naming the revision it was seen at. Resolves with the library's map instead, and writes nothing,
   * when that has had a newer save since.
   */
  async function saveOver(link: LibraryLink, name: string, code: string): Promise<{ saved: LibraryMap } | { newer: LibraryDetail }> {
    try {
      return { saved: await updateMap(link.id, { name, code, rev: link.rev }) };
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 409)) throw err;
      const now = await getMap(link.id);
      // It holds this very map already: an answer that got lost, or the same save from another tab.
      if (now.name === name && now.code === code) return { saved: now };
      // A refused update only put the approved version back: that is no newer save.
      if (!sameMap(now, link) && now.update !== "rejected") return { newer: now };
      return { saved: await updateMap(link.id, { name, code, rev: now.rev }) };
    }
  }

  /** The library has a newer save than the one this map started from: the player says which one stays. */
  function offerNewer(now: LibraryDetail): void {
    const cancel = h("button", { type: "button", class: "quiet" }, "Cancel");
    const open = h("button", { type: "button" }, icon("folder-open", 18), "Open the newer one");
    const over = h("button", { type: "button", class: "primary" }, icon("save", 18), "Save over it");
    const mine = doc.draftError === null ? "yours stays under Recent work" : "your changes are lost, as this device could not keep them";
    const modal = openModal({
      title: "This map has a newer save",
      body: [
        h("p", null, `“${now.name}” was saved from another tab or device after you opened it here.`),
        h("p", null, `Open the newer one and ${mine}. Save over it and the newer one stays in Version history.`),
      ],
      actions: [cancel, open, over],
    });
    cancel.addEventListener("click", () => modal.close());
    open.addEventListener("click", () => {
      modal.close();
      openNewer(now).catch((err: unknown) => ctx.toast(errorText(err), "error"));
    });
    over.addEventListener("click", () => {
      modal.close();
      doc.relink(now);
      void save();
    });
  }

  /** Put the library's newer map on screen: as a document of its own, or in place of the clean draft `draft`. */
  async function openNewer(now: LibraryDetail, draft?: string): Promise<void> {
    const link = doc.link;
    const map = decodeMap(await ctx.engine(), now.code);
    // Something else was opened, or the clean draft edited, while the engine loaded.
    if (doc.link !== link || (draft !== undefined && doc.dirty)) return;
    const record = draft === undefined ? undefined : ({ id: draft, touched: 1 } as const);
    show({ doc: map, name: now.name, link: now, origin: doc.origin, draft: record }, `Opened the newer save of ${now.name}`);
  }

  async function catchUp(): Promise<void> {
    const link = ownLink();
    if (!link) return;
    // Unreachable or gone: Save says so.
    const now = await getMap(link.id).catch(() => null);
    if (!now || doc.link !== link) return;
    // A draft from before links kept their code: the clean map on screen is what the link held.
    if (link.code === undefined && !doc.dirty) link.code = await encode(ctrl.doc);
    if (sameMap(now, link)) doc.relink(now);
    // A draft with changes keeps the revision it started from, so Save asks first.
    else if (doc.dirty) return;
    else if (now.update === "rejected") doc.unsave(now);
    else await openNewer(now, doc.id).catch((err: unknown) => ctx.toast(errorText(err), "error"));
    onChange();
  }

  async function saveCopy(): Promise<void> {
    if (busy) return;
    await saveNew("Save a copy", doc.name ?? "", true);
  }

  async function keepOnDevice(name: string): Promise<void> {
    if (!(await doc.keep(name))) throw new Error("This browser could not keep the map. Download it from the menu instead.");
    // Asks the browser not to clear the map when it runs short of space.
    void navigator.storage?.persist().catch(() => {});
    ctx.toast("Saved on this device");
  }

  /**
   * Save without an account: the name is asked for once. As in the library, a name another map on this device has offers
   * to replace that one or to keep both.
   */
  async function saveOnDevice(): Promise<void> {
    if (doc.onDevice && doc.name !== null) {
      const { name } = doc;
      await run(() => keepOnDevice(name));
      return;
    }
    let own: { id: string; name: string }[] = [];
    await run(async () => {
      const drafts = await listDrafts().catch((): Draft[] => []);
      own = drafts.filter((d) => d.touched === 2 && d.id !== doc.id).map((d) => ({ id: d.id, name: d.name ?? "" }));
    });
    const name = nameInput(doc.name ?? "");
    const duplicate = h("p", { class: "field-hint", role: "status" });
    const replace = h("button", { type: "button" }, icon("save", 18), "Replace it");
    const submit = h("button", { type: "submit", class: "primary" });
    const namesake = (): { id: string; name: string } | undefined => {
      const wanted = name.value.trim().toLowerCase();
      return wanted === "" ? undefined : own.find((m) => m.name.toLowerCase() === wanted);
    };
    const paint = (): void => {
      const taken = namesake();
      duplicate.textContent = taken ? `You already have a map called “${taken.name}” on this device.` : "";
      replace.hidden = !taken;
      // Which map stays is the question then, and three buttons fit one row.
      signIn.hidden = !!taken;
      submit.replaceChildren(icon("save", 18), taken ? "Keep both" : "Save");
    };

    const keep = (replacing: { id: string } | undefined): void => {
      setFieldError(name, null);
      const typed = name.value.trim();
      if (typed === "") {
        setFieldError(name, "Give the map a name.");
        name.focus();
        return;
      }
      void run(async () => {
        await keepOnDevice(!replacing && namesake() ? copyName(typed, own) : typed);
        modal.close();
        if (replacing) await deleteDraft(replacing.id);
      });
    };
    replace.addEventListener("click", () => keep(namesake()));
    const signIn = h("button", { type: "button" }, icon("log-in", 18), "Sign in");
    signIn.addEventListener("click", () => {
      modal.close();
      ctx.store.set({ screen: "account" });
    });
    name.addEventListener("input", paint);
    paint();
    const modal = formDialog(
      "Save on this device",
      [field("Map name", name), duplicate, h("p", { class: "field-hint" }, DEVICE_NOTE)],
      [signIn, replace, submit],
      () => keep(undefined),
    );
  }

  /**
   * Upload the map as a new library entry. A name one of the player's maps already has offers to replace that map or
   * keep both (the new one numbered), so saving does not quietly pile up maps of the same name. The dialog does not wait
   * for the list of those maps; the upload does.
   */
  async function saveNew(title: string, initialName: string, copy = false): Promise<void> {
    if (!ctx.store.state.account) {
      await saveOnDevice();
      return;
    }
    const origin = doc.origin;
    const credit = origin ? creditLine(origin) : null;
    const newName = (): string => (copy && initialName !== "" ? copyName(initialName, library) : initialName);
    let filled = newName();
    const name = nameInput(filled);
    const newDescription = credit ?? ownLink()?.description ?? "";
    // Someone else's map starts private; otherwise the visibility of the map last saved.
    const newVisibility = (): Visibility => (origin ? "private" : (library[0]?.visibility ?? "private"));
    const description = descriptionInput(newDescription);
    let visibility = newVisibility();
    // What the player set here stays when the name changes which map the dialog is about.
    let described = false;
    let chosen = false;
    description.addEventListener("input", () => {
      described = true;
    });
    const visibilityRow = visibilityField(visibility, (v) => {
      visibility = v;
      chosen = true;
    });
    const duplicate = h("p", { class: "field-hint", role: "status" });
    const replace = h("button", { type: "button" }, icon("save", 18), "Replace it");
    const submit = h("button", { type: "submit", class: "primary" });
    const namesake = (): LibraryMap | undefined => {
      const wanted = name.value.trim().toLowerCase();
      return library.find((m) => m.name.toLowerCase() === wanted);
    };
    const paint = (): void => {
      const taken = namesake();
      duplicate.textContent = taken ? `You already have a map called “${taken.name}”.` : "";
      replace.hidden = !taken;
      submit.replaceChildren(icon("save", 18), taken ? "Keep both" : "Save");
      // A taken name shows that map's own description and visibility, which replacing it keeps unless changed here.
      // An imported map's credit stays, though, when that description does not give it.
      if (!described) description.value = taken && (!credit || taken.description.includes(credit)) ? taken.description : newDescription;
      if (!chosen) visibilityRow.set((visibility = taken?.visibility ?? newVisibility()));
    };
    name.addEventListener("input", paint);
    paint();
    const listed = listMine().then(
      (maps) => {
        library = maps;
        if (name.value === filled) name.value = filled = newName();
        paint();
      },
      // Only the check for a taken name goes without the list; the upload itself reports a real failure.
      () => {},
    );

    const upload = (replacing: LibraryMap | undefined): void => {
      setFieldError(name, null);
      if (name.value.trim() === "") {
        setFieldError(name, "Give the map a name.");
        name.focus();
        return;
      }
      const taken = namesake();
      // Who may see the map is what the dialog said at the press, not what the list may still change it to.
      const shown = visibility;
      void run(async () => {
        replace.disabled = submit.disabled = true;
        try {
          await listed;
          // The name turns out to be taken: the dialog asks now.
          if (!taken && namesake()) return;
          const typed = name.value.trim();
          const finalName = !replacing && taken ? copyName(typed, library) : typed;
          const sent = ctrl.doc;
          const opened = doc.id;
          const code = await encode(sent);
          const text = oneLine(description.value);
          let link: LibraryLink;
          if (replacing) {
            // Only what differs from the replaced map goes: it keeps the rest, its public listing with it.
            const changed = {
              ...(text !== replacing.description && { description: text }),
              ...(shown !== replacing.visibility && { visibility: shown }),
            };
            link = { ...(await updateMap(replacing.id, { name: finalName, code, ...changed })), code };
          } else {
            // Kept beside a map of the same name, someone else's map still starts private.
            link = { ...(await uploadMap({ name: finalName, description: text, visibility: origin && !chosen ? "private" : shown, code })), code };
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
        visibilityRow.el,
        h("p", { class: "field-hint" }, VISIBILITY_NOTE),
      ],
      [replace, submit],
      () => upload(undefined),
    );
  }

  /** Name, description and visibility of the library map; the map itself is saved by Save. */
  async function details(): Promise<void> {
    const link = ownLink();
    if (!link) return;
    // As the library has it now: what changed on the library page or another device is shown here, not sent back.
    let now: LibraryDetail;
    try {
      now = await getMap(link.id);
    } catch (err) {
      if (mapGone(err) && doc.link?.id === link.id) {
        doc.unlink();
        onChange();
        ctx.toast(GONE_NOTE, "error");
      } else {
        ctx.toast(errorText(err), "error");
      }
      return;
    }
    const base = doc.link;
    // The editor was left, or another map opened, while the library answered.
    if (ctx.store.state.screen !== "editor" || base?.id !== link.id) return;
    // A title typed here and not saved yet wins over the library's.
    const name = nameInput(doc.name !== null && doc.name !== base.name ? doc.name : now.name);
    const description = descriptionInput(now.description);
    let visibility = now.visibility;
    const submit = h("button", { type: "submit", class: "primary" }, icon("save", 18), "Save details");
    const modal = formDialog(
      "Map details",
      [
        field("Map name", name),
        field("Description", description),
        visibilityField(visibility, (v) => {
          visibility = v;
        }).el,
        h("p", { class: "field-hint" }, VISIBILITY_NOTE),
        now.update === "pending" ? h("p", { class: "field-hint" }, UPDATE_PENDING_NOTE) : null,
      ],
      [submit],
      () => {
        setFieldError(name, null);
        const title = name.value.trim();
        if (title === "") {
          setFieldError(name, "Give the map a name.");
          name.focus();
          return;
        }
        const text = oneLine(description.value);
        const changed = {
          ...(title !== now.name && { name: title }),
          ...(text !== now.description && { description: text }),
          ...(visibility !== now.visibility && { visibility }),
        };
        void run(async () => {
          const opened = doc.id;
          const updated = await updateMap(link.id, { ...changed, rev: now.rev });
          // If the library's map had moved on from the one on screen, Save still starts from the older one and asks.
          const from = sameMap(now, base) ? { rev: updated.rev, code: now.code } : { rev: base.rev, code: base.code };
          if (doc.id === opened) doc.described({ ...updated, ...from });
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
      if (doc.link?.id === map.id) doc.unlink();
      ctx.toast("Map deleted.");
    });
  }

  async function removeFromDevice(id: string, name: string): Promise<void> {
    const ok = await confirmDialog({
      title: `Delete "${name}"?`,
      message: "This removes the map from this device and cannot be undone.",
      action: "Delete map",
    });
    if (!ok) return;
    await run(async () => {
      if (doc.id === id) doc.unkeep();
      else await deleteDraft(id);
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
    removeFromDevice,
    catchUp,
  };
}
