// Every key the client writes to localStorage or sessionStorage. Writers import
// these constants; the privacy notice is built from STORAGE_KEYS, and a test fails
// when client source uses a `neobox.` key that is not listed here.
//
// The strings are saved data: never change one without migrating existing players.

export const REMEMBER_KEY = "neobox.staySignedIn";
export const NAME_STORAGE_KEY = "neobox.name";
/** The account name this device last saw signed in: shown while offline, cleared on sign-out. */
export const ACCOUNT_NAME_KEY = "neobox.account";
/** sessionStorage: this tab's room seat `{ room, token }`, so a reload resumes it. */
export const SEAT_STORAGE_KEY = "neobox.seat";
export const PREFS_KEY = "neobox.prefs";
export const GUEST_XP_KEY = "neobox.guestXp";
export const NEWS_SEEN_KEY = "neobox.newsSeen";
export const DRAFT_KEY = "neobox.editor.draft";
/** The editor draft's title and library link, so a reload keeps the title and Save still overwrites the library map. */
export const DRAFT_META_KEY = "neobox.editor.draftMeta";
export const PHONE_SPLASH_SEEN_KEY = "neobox.phoneSplashSeen";
/** The first-visit "Start here" badge on Training was dismissed. */
export const TRAINING_SEEN_KEY = "neobox.hintSeen";
/** The account id whose settings changed on this device and were not saved yet: a reload before the save lands keeps this copy. */
export const PREFS_PENDING_KEY = "neobox.prefsPending";
/** The jukebox shows its video at 16:9: a choice made on this device, off by default so the room hears music only. */
export const JUKEBOX_VIDEO_KEY = "neobox.jukeboxVideo";
/** Whether the player may load YouTube for jukebox videos and room thumbnails: off until the player allows it. */
export const YOUTUBE_ALLOWED_KEY = "neobox.youtubeAllowed";

export interface StorageKey {
  key: string;
  /** localStorage survives visits; sessionStorage lasts as long as the tab. */
  scope: "local" | "session";
  /** What the key holds, as the privacy notice describes it. */
  purpose: string;
}

export const STORAGE_KEYS: readonly StorageKey[] = [
  { key: REMEMBER_KEY, scope: "local", purpose: "your choice to stay signed in" },
  { key: NAME_STORAGE_KEY, scope: "local", purpose: "the guest name you last played under" },
  { key: ACCOUNT_NAME_KEY, scope: "local", purpose: "the account name you last signed in with, shown while you are offline" },
  { key: PREFS_KEY, scope: "local", purpose: "your settings while you are a guest" },
  { key: PREFS_PENDING_KEY, scope: "local", purpose: "a settings change on this device that has not reached your account yet" },
  { key: GUEST_XP_KEY, scope: "local", purpose: "XP you earned as a guest" },
  { key: NEWS_SEEN_KEY, scope: "local", purpose: "the news items you have read" },
  { key: DRAFT_KEY, scope: "local", purpose: "an unsaved map draft from the editor" },
  { key: DRAFT_META_KEY, scope: "local", purpose: "the title and library map of the editor draft" },
  { key: PHONE_SPLASH_SEEN_KEY, scope: "local", purpose: "whether you have seen the phone welcome" },
  { key: TRAINING_SEEN_KEY, scope: "local", purpose: "whether you have dismissed the Training badge" },
  { key: JUKEBOX_VIDEO_KEY, scope: "local", purpose: "whether the jukebox shows its video large" },
  { key: YOUTUBE_ALLOWED_KEY, scope: "local", purpose: "whether you allowed YouTube's player to load for jukebox videos and room thumbnails" },
  { key: SEAT_STORAGE_KEY, scope: "session", purpose: "the room seat you hold, so a reload can rejoin the match" },
];
