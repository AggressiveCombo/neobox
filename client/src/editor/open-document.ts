// The document on screen: the library map or room it belongs to, whether it differs from what was last saved there,
// and its draft (editor/drafts.ts), which is written shortly after every change.

import { errorText } from "../account";
import type { EditorController } from "./controller";
import { claimDraft, draftId, putClosingDraft, putDraft, type Draft, type LibraryLink } from "./drafts";
import type { History } from "./history";
import { mapText } from "./io";
import type { HitboxOrigin } from "./origins";
import type { Obj } from "./schema";

const DRAFT_MS = 400;

/**
 * The Undo history of the document the editor last closed, so leaving (to the room, say) and coming back keeps it. One
 * document only, and History bounds its steps.
 */
let kept: { id: string; history: History<Obj>; saved: Obj | null } | null = null;

/** The draft the editor last closed: this tab goes back to its own work, not to another tab's. */
export const keptDraft = (): string | null => kept?.id ?? null;

/** A document to open and where it belongs. */
export interface DocumentSource {
  doc: Obj;
  name: string | null;
  link?: LibraryLink | null;
  origin?: HitboxOrigin | null;
  room?: string | null;
  /** It already differs from the library copy: a restored draft, or a map the room got unsaved. */
  dirty?: boolean;
  /** The room does not have it. */
  unsent?: boolean;
  /** The map code the room was last sent from this draft. */
  sent?: string | null;
  /** The draft record it was restored from, which it keeps writing. */
  draft?: Pick<Draft, "id" | "touched">;
}

export class OpenDocument {
  name: string | null = null;
  /** The player's library map that Save updates, or null. */
  link: LibraryLink | null = null;
  origin: HitboxOrigin | null = null;
  room: string | null = null;
  /** Room edits the room does not have yet. */
  unsent = false;
  /** Saved on this device: its draft stays until the player deletes it, and has every change. */
  onDevice = false;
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
  /** Settles when the last draft write has, its outcome in `draftError`. */
  private written: Promise<void> = Promise.resolve();
  /** The draft this tab holds, or is asking for (no `release` yet). */
  private claim: { id: string; release?: () => void } | null = null;
  /** The record this document was restored from: the one another tab may be writing. */
  private restored: string | null = null;
  /** The editor is gone: a late write (a save that answered afterwards) holds the draft only while it writes. */
  private closed = false;

  constructor(
    private readonly ctrl: EditorController,
    /** `draftError` changed. */
    private readonly onDraftState: () => void,
    /** Another tab holds the draft that was opened: this one goes on in a copy. */
    private readonly onCopy: () => void,
  ) {
    this.savedDoc = this.seen = ctrl.doc;
  }

  get dirty(): boolean {
    return this.ctrl.doc !== this.savedDoc || this.name !== this.savedName;
  }

  /** It has changes that only a save keeps for good. */
  get unsaved(): boolean {
    return this.dirty && !(this.onDevice && this.draftError === null);
  }

  /** Show `source` in place of the current document, whose pending draft is written first. */
  open(source: DocumentSource): void {
    this.flush();
    this.restored = source.draft?.id ?? null;
    this.id = this.restored ?? draftId();
    if (this.claim?.id !== this.id) this.release();
    // The document closed last, back again: its Undo goes on, and undoing to what was saved reads as saved.
    const last = kept?.id === this.id && mapText(kept.history.present) === mapText(source.doc) ? kept : null;
    const doc = last ? last.history.present : source.doc;
    this.name = this.savedName = source.name;
    this.link = source.link ?? null;
    this.origin = source.origin ?? null;
    this.room = source.room ?? null;
    this.unsent = source.unsent ?? false;
    this.onDevice = source.draft?.touched === 2;
    this.sentCode = source.sent ?? null;
    this.touched = source.draft !== undefined || this.unsent;
    this.savedDoc = !source.dirty ? doc : last && last.saved !== doc ? last.saved : null;
    this.seen = doc;
    this.ctrl.load(doc, last?.history);
    this.write();
  }

  /** The editor closes: the draft is written and given up, and its Undo history is kept for the return. */
  close(): void {
    this.flush();
    this.closed = true;
    // Closed before any map opened, the history kept from last time stays.
    if (this.claim) kept = { id: this.id, history: this.ctrl.history, saved: this.savedDoc };
    this.release();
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
  saved(doc: Obj, name: string | null, link: LibraryLink | null): void {
    this.savedDoc = doc;
    this.savedName = name;
    this.link = link;
    if (link) this.onDevice = false;
    this.schedule();
  }

  /**
   * Save the map on this device, titled `name`, as a map of its own: no library map is updated from it. Resolves to
   * whether the browser stored it.
   */
  async keep(name: string): Promise<boolean> {
    this.rename(name);
    this.link = null;
    this.onDevice = this.touched = true;
    this.write();
    await this.written;
    this.onDevice = this.draftError === null;
    return this.onDevice;
  }

  /** The player deleted the map from this device: what is on screen is unsaved work again. */
  unkeep(): void {
    this.onDevice = false;
    this.savedDoc = null;
    this.write();
  }

  /** The library entry's name, description or visibility changed; the map itself did not. */
  described(link: LibraryLink): void {
    this.link = link;
    this.name = this.savedName = link.name;
    this.schedule();
  }

  /** The same map's library entry as it is now: Save starts from there. */
  relink(link: LibraryLink): void {
    this.link = link;
    this.schedule();
  }

  /** The library no longer holds what is on screen (an update was refused): it is unsaved again. */
  unsave(link: LibraryLink): void {
    this.savedDoc = null;
    this.relink(link);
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
    if (!this.claim?.release) {
      this.take();
      // A record another tab may hold is written only once it is this tab's. A new one cannot wait: the page may close.
      if (this.id === this.restored) return;
    }
    const { id, name, link, origin, room, dirty, unsent, sentCode: sent } = this;
    const touched = this.onDevice ? 2 : this.touched ? 1 : 0;
    this.written = put({ id, doc: this.ctrl.doc, name, link, origin, room, sent, dirty, unsent, touched, savedAt: Date.now() }).then(
      () => this.report(null),
      (err: unknown) => this.report(errorText(err)),
    );
    if (this.closed) this.release();
  }

  /** Asks for the draft, so two tabs never write one record; held by another, this document goes on as a copy. */
  private take(): void {
    if (this.claim?.id === this.id) return;
    this.release();
    const claim: NonNullable<OpenDocument["claim"]> = (this.claim = { id: this.id });
    void claimDraft(claim.id).then((release) => {
      // Another document was opened or the editor closed meanwhile.
      if (this.claim !== claim) return release?.();
      if (release) {
        claim.release = release;
      } else if (this.closed) {
        return;
      } else {
        this.id = draftId();
        this.onCopy();
      }
      this.write();
    });
  }

  private release(): void {
    this.claim?.release?.();
    this.claim = null;
  }

  private report(error: string | null): void {
    if (error === this.draftError) return;
    this.draftError = error;
    this.onDraftState();
  }
}
