// Every key the client writes to localStorage or sessionStorage. Writers import
// these constants; the privacy notice is built from STORAGE_KEYS, and a test fails
// when client source uses a `neobox.` key that is not listed here.
//
// The strings are saved data: never change one without migrating existing players.

export const REMEMBER_KEY = "neobox.staySignedIn";
export const NAME_STORAGE_KEY = "neobox.name";
/** The account name this device last saw signed in: shown while offline, cleared on sign-out. */
export const ACCOUNT_NAME_KEY = "neobox.account";
/** sessionStorage: this tab's room seat (versions.ts `Seat`), so a reload resumes it. */
export const SEAT_STORAGE_KEY = "neobox.seat";
/** A random key of this browser, sent with `hello` (net.ts `browserKey`): rooms give a guest their seat back and hold their bans by it. */
export const BROWSER_KEY = "neobox.browserKey";
export const PREFS_KEY = "neobox.prefs";
export const GUEST_XP_KEY = "neobox.guestXp";
export const NEWS_SEEN_KEY = "neobox.newsSeen";
/** The editor draft of older versions, and its title and library map: moved into DRAFTS_DB when that is first created. */
export const DRAFT_KEY = "neobox.editor.draft";
export const DRAFT_META_KEY = "neobox.editor.draftMeta";
/** IndexedDB database of the editor's drafts (editor/drafts.ts). */
export const DRAFTS_DB = "neobox.editor.drafts";
/** The draft of a page that closed before DRAFTS_DB had it: moved there when the editor next opens. */
export const CLOSING_DRAFT_KEY = "neobox.editor.closing";
/** The first-visit "Start here" badge on Training was dismissed. */
export const TRAINING_SEEN_KEY = "neobox.hintSeen";
/** The account id whose settings changed on this device and were not saved yet: a reload before the save lands keeps this copy. */
export const PREFS_PENDING_KEY = "neobox.prefsPending";
/** Whether the player may load YouTube for jukebox videos and room thumbnails: off until the player allows it. */
export const YOUTUBE_ALLOWED_KEY = "neobox.youtubeAllowed";

export interface StorageKey {
  key: string;
  /** localStorage and IndexedDB survive visits; sessionStorage lasts as long as the tab. */
  scope: "local" | "session" | "indexedDB";
  /** What the key holds, as the privacy notice describes it. */
  purpose: string;
}

export const STORAGE_KEYS: readonly StorageKey[] = [
  { key: REMEMBER_KEY, scope: "local", purpose: "your choice to stay signed in" },
  { key: NAME_STORAGE_KEY, scope: "local", purpose: "the guest name you last played under" },
  { key: ACCOUNT_NAME_KEY, scope: "local", purpose: "the account name you last signed in with, shown while you are offline" },
  { key: PREFS_KEY, scope: "local", purpose: "your settings" },
  { key: PREFS_PENDING_KEY, scope: "local", purpose: "a settings change on this device that has not reached your account yet" },
  { key: GUEST_XP_KEY, scope: "local", purpose: "XP you earned as a guest" },
  { key: BROWSER_KEY, scope: "local", purpose: "a random key that rooms need to give you your seat back and to enforce their bans" },
  { key: NEWS_SEEN_KEY, scope: "local", purpose: "the news items you have read" },
  { key: DRAFT_KEY, scope: "local", purpose: "a map draft saved by an older version, until the editor moves it to IndexedDB" },
  { key: DRAFT_META_KEY, scope: "local", purpose: "the title and library map of that older draft" },
  { key: CLOSING_DRAFT_KEY, scope: "local", purpose: "your last change in the map editor, if the page closed right after it" },
  { key: DRAFTS_DB, scope: "indexedDB", purpose: "the maps you saved on this device without an account, and your last 10 other pieces of work in the map editor, including unsaved changes" },
  { key: TRAINING_SEEN_KEY, scope: "local", purpose: "whether you have dismissed the Training badge" },
  { key: YOUTUBE_ALLOWED_KEY, scope: "local", purpose: "whether you allowed YouTube's player to load for jukebox videos and room thumbnails" },
  { key: SEAT_STORAGE_KEY, scope: "session", purpose: "the room you are in, or on your way to with its password, so a reload can rejoin the match" },
];
