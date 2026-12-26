// The editor's drafts, in IndexedDB: one record for each document the player works on, so a closed tab, a kick, a server
// restart or a map too large for localStorage cannot lose it. The newest KEEP are offered as "Recent work"; a map saved
// on this device without an account stays until the player deletes it.

import type { LibraryMap } from "../account";
import { local } from "../storage";
import { CLOSING_DRAFT_KEY, DRAFTS_DB, DRAFT_KEY, DRAFT_META_KEY } from "../storage-keys";
import { isEmptyDoc, parseMap } from "./io";
import type { HitboxOrigin } from "./origins";
import type { Obj } from "./schema";

/**
 * The library map a document is linked to, as it was when the document started from it. `code` is what the library held
 * at `rev`, which tells a newer save made elsewhere from a revision that only a review decision moved.
 */
export type LibraryLink = LibraryMap & { code?: string };

export interface Draft {
  id: string;
  doc: Obj;
  name: string | null;
  /** The player's library map that Save updates, or null. */
  link: LibraryLink | null;
  origin: HitboxOrigin | null;
  /** The code of the room whose map this is, when it was edited from a room. */
  room: string | null;
  /** The map code last sent to that room, to recognise it there. */
  sent: string | null;
  /** Differs from what was last saved or opened. */
  dirty: boolean;
  /** Room edits the room does not have yet. */
  unsent: boolean;
  /**
   * 0 while the document is as it was opened: only the newest such record is kept. 2 once it is saved on this device:
   * never tidied away. (IndexedDB cannot index booleans.)
   */
  touched: 0 | 1 | 2;
  savedAt: number;
}

const STORE = "drafts";
const KEEP = 10;

export function draftId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Holds draft `id` for this tab until the returned release is called, so two tabs never write one record. Null when
 * another tab holds it. Without Web Locks (an insecure context, an old browser) every tab gets it.
 */
export function claimDraft(id: string): Promise<(() => void) | null> {
  const free = (): void => {};
  if (!navigator.locks) return Promise.resolve(free);
  const { promise, resolve } = Promise.withResolvers<(() => void) | null>();
  navigator.locks
    .request(`neobox.draft.${id}`, { ifAvailable: true }, (lock) => {
      if (!lock) return resolve(null);
      const held = Promise.withResolvers<void>();
      resolve(held.resolve);
      return held.promise;
    })
    .catch(() => resolve(free));
  return promise;
}

/** The draft older versions kept in localStorage, as a record. Its library copy may differ, so it counts as unsaved. */
function oldDraft(): Draft | null {
  const text = local.getItem(DRAFT_KEY);
  if (text === null) return null;
  try {
    const doc = parseMap(text);
    if (isEmptyDoc(doc)) return null;
    const meta = JSON.parse(local.getItem(DRAFT_META_KEY) ?? "null") as { name?: unknown; library?: LibraryMap | null } | null;
    return {
      id: draftId(),
      doc,
      name: typeof meta?.name === "string" ? meta.name : null,
      link: typeof meta?.library?.id === "number" ? meta.library : null,
      origin: null,
      room: null,
      sent: null,
      dirty: true,
      unsent: false,
      touched: 1,
      savedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

let opening: Promise<IDBDatabase> | null = null;

// `async` so that a browser that refuses IndexedDB by throwing also ends up as a rejection.
async function open(): Promise<IDBDatabase> {
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const request = indexedDB.open(DRAFTS_DB, 1);
  request.onupgradeneeded = () => {
    const store = request.result.createObjectStore(STORE, { keyPath: "id" });
    store.createIndex("savedAt", "savedAt");
    store.createIndex("touched", "touched");
    const old = oldDraft();
    if (old) store.put(old);
  };
  request.onsuccess = () => {
    // The localStorage draft of older versions is in the database now.
    local.removeItem(DRAFT_KEY);
    local.removeItem(DRAFT_META_KEY);
    resolve(request.result);
  };
  request.onerror = () => reject(request.error);
  const db = await promise;
  await adoptClosing(db);
  return db;
}

/** Moves the draft of a page that closed (putClosingDraft) into the database, unless a record as new is there. */
async function adoptClosing(db: IDBDatabase): Promise<void> {
  const text = local.getItem(CLOSING_DRAFT_KEY);
  if (text === null) return;
  const draft = JSON.parse(text) as Draft;
  const tx = db.transaction(STORE, "readwrite");
  const store = tx.objectStore(STORE);
  const held = store.get(draft.id);
  held.onsuccess = () => {
    const known = held.result as Draft | undefined;
    if (known === undefined || known.savedAt < draft.savedAt) store.put(draft);
  };
  await committed(tx);
  local.removeItem(CLOSING_DRAFT_KEY);
}

function database(): Promise<IDBDatabase> {
  opening ??= open().catch((err: unknown) => {
    opening = null;
    throw err;
  });
  return opening;
}

/** Resolves when the transaction is on disk; rejects with its error (a full disk, refused storage). */
function committed(tx: IDBTransaction): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error ?? new Error("The browser did not store the draft"));
  return promise;
}

/** Every draft, newest first. */
export async function listDrafts(): Promise<Draft[]> {
  const tx = (await database()).transaction(STORE, "readonly");
  const request = tx.objectStore(STORE).index("savedAt").getAll();
  await committed(tx);
  return (request.result as Draft[]).reverse();
}

/** Draft `id`, or else the newest one, of those that belong to no room. The others are not read: a big map takes a while. */
export async function lastSoloDraft(id: string | null): Promise<Draft | undefined> {
  const tx = (await database()).transaction(STORE, "readonly");
  const store = tx.objectStore(STORE);
  let found: Draft | undefined;
  const newest = (): void => {
    const request = store.index("savedAt").openCursor(null, "prev");
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const draft = cursor.value as Draft;
      if (draft.room === null) found = draft;
      else cursor.continue();
    };
  };
  if (id === null) {
    newest();
  } else {
    const request = store.get(id);
    request.onsuccess = () => {
      const draft = request.result as Draft | undefined;
      if (draft?.room === null) found = draft;
      else newest();
    };
  }
  await committed(tx);
  return found;
}

export async function putDraft(draft: Draft): Promise<void> {
  const db = await database();
  // The record goes in its own transaction, committed at once: a page that is closing may not finish the tidying.
  const tx = db.transaction(STORE, "readwrite");
  tx.objectStore(STORE).put(draft);
  tx.commit();
  await committed(tx);
  await prune(db, draft);
}

/**
 * putDraft for a page that may be closing. Safari starts a transaction only after an answer from its storage process,
 * which a closing page does not live to see, so a copy goes to localStorage, which is written at once.
 */
export async function putClosingDraft(draft: Draft): Promise<void> {
  local.setItem(CLOSING_DRAFT_KEY, JSON.stringify(draft));
  await putDraft(draft);
  local.removeItem(CLOSING_DRAFT_KEY);
}

export async function deleteDraft(id: string): Promise<void> {
  const tx = (await database()).transaction(STORE, "readwrite");
  tx.objectStore(STORE).delete(id);
  await committed(tx);
}

/** Keep the newest KEEP records besides the saved ones, and only one of those that are just as they were opened. */
async function prune(db: IDBDatabase, latest: Draft): Promise<void> {
  const tx = db.transaction(STORE, "readwrite");
  const store = tx.objectStore(STORE);
  const keepNewest = (): void => {
    const saved = store.index("touched").getAllKeys(2);
    const oldestFirst = store.index("savedAt").getAllKeys();
    // Requests of one transaction answer in order: `saved` has its result by now.
    oldestFirst.onsuccess = () => {
      const stay = new Set(saved.result);
      for (const key of oldestFirst.result.filter((k) => !stay.has(k)).slice(0, -KEEP)) store.delete(key);
    };
  };
  if (latest.touched) {
    keepNewest();
  } else {
    const untouched = store.index("touched").getAllKeys(0);
    untouched.onsuccess = () => {
      for (const key of untouched.result) if (key !== latest.id) store.delete(key);
      keepNewest();
    };
  }
  await committed(tx);
}
