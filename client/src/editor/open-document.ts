// The document on screen: the library map or room it belongs to, whether it differs from what was last saved there,
// and its draft (editor/drafts.ts), which is written shortly after every change.

import { errorText, type LibraryMap } from "../account";
import type { EditorController } from "./controller";
import { draftId, putClosingDraft, putDraft, type HitboxOrigin } from "./drafts";
import type { Obj } from "./schema";

const DRAFT_MS = 400;

/** A document to open and where it belongs. */
export interface DocumentSource {
  doc: Obj;
  name: string | null;
  link?: LibraryMap | null;
  origin?: HitboxOrigin | null;
  room?: string | null;
  /** It already differs from the library copy: a restored draft, or a map the room got unsaved. */
  dirty?: boolean;
  /** The room does not have it. */
  unsent?: boolean;
  /** The map code the room was last sent from this draft. */
  sent?: string | null;
  /** The draft record it was restored from, which it keeps writing. */
  draft?: string;
}

export class OpenDocument {
  name: string | null = null;
  /** The player's library map that Save updates, or null. */
  link: LibraryMap | null = null;
  origin: HitboxOrigin | null = null;
  room: string | null = null;
  /** Room edits the room does not have yet. */
  unsent = false;
  private sentCode: string | null = null;
  /** Why the last draft write failed, or null. */
  draftError: string | null = null;
  id = draftId();
  private savedDoc: Obj | null;
  private savedName: string | null = null;
  /** The last document seen: a different one means an edit. */
  private seen: Obj;
  private touched = false;
  private timer = 0;

  constructor(
    private readonly ctrl: EditorController,
    /** `draftError` changed. */
    private readonly onDraftState: () => void,
  ) {
    this.savedDoc = this.seen = ctrl.doc;
  }

  get dirty(): boolean {
    return this.ctrl.doc !== this.savedDoc || this.name !== this.savedName;
  }

  /** Show `source` in place of the current document, whose pending draft is written first. */
  open(source: DocumentSource): void {
    this.flush();
    this.id = source.draft ?? draftId();
    this.name = this.savedName = source.name;
    this.link = source.link ?? null;
    this.origin = source.origin ?? null;
    this.room = source.room ?? null;
    this.unsent = source.unsent ?? false;
    this.sentCode = source.sent ?? null;
    this.touched = source.draft !== undefined || this.unsent;
    this.savedDoc = source.dirty ? null : source.doc;
    this.seen = source.doc;
    this.ctrl.load(source.doc);
    this.write();
  }

  /** Call after anything may have changed the map: an edit is kept in the draft. */
  sync(): void {
    if (this.ctrl.doc === this.seen) return;
    this.seen = this.ctrl.doc;
    this.edited();
  }

  rename(name: string | null): void {
    if (name === this.name) return;
    this.name = name;
    this.edited();
  }

  /** `doc`, titled `name`, is now in the library as `link`, or in a file when `link` is null. */
  saved(doc: Obj, name: string | null, link: LibraryMap | null): void {
    this.savedDoc = doc;
    this.savedName = name;
    this.link = link;
    this.schedule();
  }

  /** The library entry's name, description or visibility changed; the map itself did not. */
  described(link: LibraryMap): void {
    this.link = link;
    this.name = this.savedName = link.name;
    this.schedule();
  }

  /** The library map is gone, or is not this account's: the next Save makes a new one. */
  unlink(): void {
    this.link = null;
    this.schedule();
  }

  /** The room has the map now; `code` is what was sent, or null when the room loaded the library map itself. */
  sent(code: string | null): void {
    this.unsent = false;
    this.sentCode = code;
    this.touched = true;
    this.write();
  }

  /** The room is gone and the editor stays: the map is now a solo one, so the Map editor reopens it. */
  detach(): void {
    this.room = null;
    this.unsent = false;
    this.sentCode = null;
    this.touched = true;
    this.write();
  }

  /** Write a pending draft now: before the page goes or the editor closes. */
  flush(): void {
    if (this.timer !== 0) this.write(putClosingDraft);
  }

  private edited(): void {
    this.touched = true;
    if (this.room !== null) this.unsent = true;
    this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.write(), DRAFT_MS);
  }

  private write(put = putDraft): void {
    clearTimeout(this.timer);
    this.timer = 0;
    // A room's map as it was opened is in the room already: nothing to keep.
    if (this.room !== null && !this.touched) return;
    const { id, name, link, origin, room, dirty, unsent, sentCode: sent } = this;
    put({ id, doc: this.ctrl.doc, name, link, origin, room, sent, dirty, unsent, touched: this.touched ? 1 : 0, savedAt: Date.now() }).then(
      () => this.report(null),
      (err: unknown) => this.report(errorText(err)),
    );
  }

  private report(error: string | null): void {
    if (error === this.draftError) return;
    this.draftError = error;
    this.onDraftState();
  }
}
