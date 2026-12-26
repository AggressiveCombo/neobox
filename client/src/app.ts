// Application shell: owns the services, the connection state machine and screen
// mounting. Screens render from the store; this file reacts to server messages.

import { fetchBuiltinMaps, fetchTicket, roomExists, wsUrl, wsUrlFor, type BuiltinMap } from "./api";
import { sfx } from "./audio";
import { backdropCamera, computeCamera, fitView, findLocal, publishBackdrop, publishView, type ViewRect } from "./camera";
import type { AppCtx, HudHandle, Present, ScreenFactory, ScreenHandle, WasmTools } from "./ctx";
import type { Engine } from "./engine";
import { engineLoader } from "./engine-loader";
import { readScene } from "./frame";
import { CLASSIC_ASPECT } from "./map-aspect";
import { MatchLoop, type SnapshotBytes } from "./game";
import { Input, padButton } from "./input";
import { browserKey, Net, type CloseNotice, type NetStatus } from "./net";
import { onceStaying, pageLeaving } from "./page-leave";
import { NAME_RE, PROTOCOL_VERSION, type ClientMsg, type MatchStart, type RoomState, type ServerMsg } from "./protocol";
import { createRenderer, type Renderer } from "./render/webgl2";
import { Overlay } from "./render/overlay";
import { Store, appendChat, initialState, type AppState, type Pending, type Screen } from "./state";
import { NAME_STORAGE_KEY } from "./storage-keys";
import { local } from "./storage";
import { aboutScreen } from "./ui/screens/about";
import { doctorScreen } from "./ui/screens/doctor";
import { browserScreen } from "./ui/screens/browser";
import { hudScreen } from "./ui/screens/hud";
import { guestName, menuScreen, nameProblem, readStoredName, writeStoredName } from "./ui/screens/menu";
import { roomScreen } from "./ui/screens/room";
import { practiceScreen } from "./ui/screens/practice";
import { settingsScreen } from "./ui/screens/settings";
import { replayScreen } from "./ui/screens/replay";
import { mapLinkFrom, ownPasswordKick, refreshAccount, startAccountSync } from "./account";
import { accountScreen } from "./ui/screens/account";
import { friendsScreen } from "./ui/screens/friends";
import { libraryScreen, queueLibraryMap } from "./ui/screens/library";
import { loadEditor, openEditor } from "./ui/screens/editor-entry";
import { quickScreen } from "./ui/screens/quick";
import { trainingScreen } from "./ui/screens/training";
import { privacyScreen } from "./ui/screens/privacy";
import { termsScreen } from "./ui/screens/terms";
import { mountJukebox } from "./ui/jukebox";
import { mountFeedbackBar, openFeedbackModal } from "./ui/feedback";
import { startNotifications } from "./ui/notifications";
import { openInvitePrompt } from "./ui/invite-prompt";
import { showPostGame } from "./ui/postgame";
import { prefs } from "./prefs";
import { music } from "./music";
import type { XpAward } from "./protocol";
import { h, setHidden, setText } from "./ui/dom";
import { buildId } from "./version";
import { LOOP_GUARD_MS, newVersionOut } from "./sw-update";
import { openedAs, openPage, readSeat, writeSeat, type Seat } from "./versions";
import { closeModalsAbove, confirmDialog, keepModal, modalPopPending, openModal, pushDeferredModals, takeModalPop } from "./ui/kit";
import { keepFocus } from "./ui/keep-focus";
import { needsServer, offlinePage } from "./ui/offline-page";
import { pageKeys } from "./ui/page-keys";
import { showToast } from "./ui/toast";
import { publishScrollbarWidth } from "./ui/scrollbars";
import { reducedMotion } from "./ui/a11y";
import { ENTER_MS, showScreen } from "./ui/transition";
import { snowInGame } from "./ui/season";

const SCREEN_FACTORIES: Record<Exclude<Screen, "match" | "editor">, ScreenFactory> = {
  menu: menuScreen,
  about: aboutScreen,
  doctor: doctorScreen,
  privacy: privacyScreen,
  terms: termsScreen,
  browse: browserScreen,
  quick: quickScreen,
  room: roomScreen,
  replay: replayScreen,
  settings: settingsScreen,
  practice: practiceScreen,
  training: trainingScreen,
  account: accountScreen,
  friends: friendsScreen,
  library: libraryScreen,
};

/** What the browser tab calls each screen (WCAG 2.4.2). A room is called by its name. */
const TITLES: Record<Screen, string> = {
  menu: "",
  about: "About",
  doctor: "Doctor",
  privacy: "Privacy",
  terms: "Terms",
  browse: "Browse rooms",
  quick: "Quick play",
  room: "Room",
  match: "Match",
  replay: "Replay",
  settings: "Settings",
  practice: "Practice",
  training: "Training hall",
  account: "Profile",
  friends: "Friends",
  library: "Library",
  editor: "Map editor",
};

/** Screens without menu music. */
const GAME_SCREENS: Partial<Record<Screen, true>> = { room: true, match: true, training: true, practice: true, replay: true, editor: true };

/** The game view hides after this long without a drawn frame. */
const VIEW_IDLE_MS = 250;

/** Room codes: 6 characters from the server's alphabet (no I, O, 0 or 1). */
const ROOM_CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
/** Delays before each reconnect attempt after an unexpected drop; the last one repeats. */
const RECONNECT_DELAYS_MS = [0, 500, 1000, 2000, 4000, 8000];
/** After a second drop this soon, the first attempt waits too: a server that keeps dropping the seat is not hammered. */
const DROPPED_AGAIN_MS = 5_000;
/** Stop retrying this long after the first drop. */
const RECONNECT_GIVE_UP_MS = 60_000;
/** A match whose connection dropped keeps its last picture on screen this long, for most drops are over in a moment. Then the lobby shows. */
const HOLD_MATCH_MS = 5_000;
/** Shown when a room is gone because the game server restarted (its rooms do not survive a restart). */
const RESTARTED_TEXT = "The server restarted, so that room is gone.";
/** The screens a refused version ends. On any other (practice, a replay, the settings) the connection was idle. */
const LINKED_SCREENS: Partial<Record<Screen, true>> = { menu: true, browse: true, quick: true, room: true, match: true };
/** The server's kick reasons (room.rs) as full sentences. Any other reason is shown as given, ended with a period. */
const KICK_TEXT: Record<string, string> = {
  "You were banned": "You were banned from the room.",
  "You were kicked": "You were kicked from the room.",
  "You were removed from the room for being idle too long": "You were removed from the room for being idle too long.",
  "Room closed by an administrator": "The room was closed by an administrator.",
};

function kickText(reason: string): string {
  return KICK_TEXT[reason] ?? `${reason.replace(/\.?$/, "")}.`;
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Decode the base64 snapshot state from a `snapshot` message. */
function decodeSnapshot(state: string): Uint8Array {
  return Uint8Array.from(atob(state), (c) => c.charCodeAt(0));
}

/** Screens with an address of their own (`/about`): a reload or a shared link opens them again. The server serves the app
 *  at each (share.rs SHELL_PAGES). */
const PAGE_SCREENS = ["doctor", "about", "terms", "privacy"] as const;
type PageScreen = (typeof PAGE_SCREENS)[number];

function isPageScreen(name: string): name is PageScreen {
  return (PAGE_SCREENS as readonly string[]).includes(name);
}

/** The address shown for a state. In a room the room's address stays, so a reload rejoins it. */
function addressOf(state: AppState): string {
  if (state.room !== null) return `/${state.room.code}`;
  return isPageScreen(state.screen) ? `/${state.screen}` : "/";
}

/** What the page address asks for: a room code (`/CODE` or `?room=CODE`), one of the pages above, a shared map
 *  (`/#map=…`), an address that names no room, or null for the plain menu. */
type UrlInvite = { code: string } | { screen: PageScreen } | { map: { id: number; key: string } } | { error: "malformed" } | null;

/** The room code the address names, or why it names none. */
function inviteFromUrl(): UrlInvite {
  const fromQuery = new URLSearchParams(location.search).get("room");
  if (fromQuery !== null) {
    const code = fromQuery.trim().toUpperCase();
    return ROOM_CODE_RE.test(code) ? { code } : { error: "malformed" };
  }
  let path: string;
  try {
    path = decodeURIComponent(location.pathname).replace(/^\/+|\/+$/g, "").trim();
  } catch {
    return { error: "malformed" };
  }
  if (path === "") {
    const map = mapLinkFrom(location.hash);
    return map === null ? null : { map };
  }
  const name = path.toLowerCase();
  if (isPageScreen(name)) return { screen: name };
  const code = path.toUpperCase();
  return ROOM_CODE_RE.test(code) ? { code } : { error: "malformed" };
}

/** A history entry: the screen it shows, the screen it was entered from, and the modal it opened, if any. */
interface NavState {
  screen: Screen;
  prev: Screen | null;
  modal?: string;
}

/** Screens reachable while staying in a room (returning via Back keeps the room seat instead of leaving). */
function inRoomScreen(screen: Screen, editorForRoom: boolean): boolean {
  return (
    screen === "room" ||
    screen === "match" ||
    screen === "settings" ||
    screen === "account" ||
    screen === "friends" ||
    screen === "privacy" ||
    screen === "terms" ||
    screen === "about" ||
    screen === "doctor" ||
    (screen === "editor" && editorForRoom)
  );
}

export function start(): Store<AppState> {
  const store = new Store<AppState>(initialState());
  const input = new Input();
  const overlay = new Overlay(byId<HTMLCanvasElement>("overlay"));
  const stage = byId("stage");
  const glHost = byId("gl-host");
  const uiRoot = byId("ui");
  const toastHost = byId("toasts");
  publishScrollbarWidth();

  let engine: Engine | null = null;
  let renderer: Renderer | null = null;
  /** Set once the game could not be drawn: no further attempts. The dialog says so once; game screens entered later toast it. */
  let rendererFailed = false;
  /** The failure has been said on the current screen (ensureRenderer); reset on every screen change. */
  let failureSaid = false;
  let mapsP: Promise<BuiltinMap[]> | null = null;
  let pendingName: string | null = null;
  /** Room to join as soon as we have said hello (invite links, friends), with the password it was given. */
  let pendingJoin: { room: string; password: string | null } | null = null;
  /** The screen a join was started from: Back or Cancel on its pending state returns there. */
  let joinFrom: Screen = "browse";
  /** The room an invite link named, from its join until the server answers: a name the server refuses sends the player back to the prompt. */
  let inviteJoin: string | null = null;
  /** The room an invite named when the player chose Sign in: joined once the account is in place. */
  let inviteAfterSignIn: string | null = null;
  /** The room we are in and its resume token (from `joined`); kept across a dropped connection. */
  let roomCode: string | null = null;
  let resumeToken: string | null = null;
  /** The room of the last join_room we sent: a refused join names the room that needs a password. */
  let joinAttempt: string | null = null;
  /** The password that join carried: refused without one, the server is asking for it, not rejecting a guess. */
  let joinPassword: string | null = null;
  /** This page has been in a room, so it did not just load: it may leave for another version's page without looping. */
  let roomed = false;
  /**
   * Quick-play rooms this page has been in, never offered again (the original's `excludeaddresses`),
   * and the mode being matched while quick play looks for a room.
   */
  const quickVisited = new Set<string>();
  let matching: string | null = null;
  /** A resume join is in flight after a reconnect. */
  let resuming = false;
  /** Base URL of the game server this connection is on; null = the home server (the page's own origin). */
  let server: string | null = null;
  /** Message to send behind the hello to the server we were redirected to (the redirect's `then`). */
  let pendingThen: ClientMsg | null = null;
  /** What went out behind the last hello (sendWish), so its welcome knows what goes on. */
  let wish: "resume" | "then" | "join" | "rooms" = "rooms";
  /** Bumped whenever the connection changes, so an async hello from the old connection is dropped. */
  let linkSeq = 0;
  /** Set while the app itself closes and reopens the socket: that close is not a lost connection. */
  let switching = false;
  /** Callers of ctx.roomMap() waiting for the server's `map_code`; null when it will not come. */
  const mapWaiters: ((map: { code: string; name: string } | null) => void)[] = [];
  /**
   * The map change ctx.changeRoomMap is waiting on: `library` is the map id for set_library_map, `code` the code for
   * set_map. `limited` is the server's refusal for too many messages: the next `map_code` tells whether it met the map.
   */
  let mapChange: { library: number | null; code: string | null; limited: string | null; settle(refusal: string | null): void } | null = null;
  let reconnectTimer: number | null = null;
  let reconnectSince = 0;
  let reconnectAttempt = 0;
  let mounted: Screen | null = null;
  /** The shown page is the offline page in place of a server screen. */
  let offlineShown = false;
  let current: ScreenHandle | null = null;
  /** Practice, training and replay change between their setup page and the game within one screen: their root's class. */
  const wipWatch = new MutationObserver(() => {
    syncWipLine();
    syncSurround();
    // The fade itself adds and removes a class: only a screen that draws a game view has anything to size.
    if (backdrop || inGame()) scheduleResize();
  });
  let hud: HudHandle | null = null;
  let loop: MatchLoop | null = null;
  /** A match whose start arrived while the engine still loads (a reload resumes its match during the download). */
  let pendingMatch: { match: MatchStart; you: number | null; snap: SnapshotBytes | null; frames: { bytes: Uint8Array; at: number }[] } | null = null;
  /** The seat the running match was entered with (null = watching), and whether the player asked for another team since. */
  let matchSeat: number | null = null;
  /** The seed of the match last entered: tells it from another one. */
  let matchSeed: number | null = null;
  /** The match on screen stands still, its connection dropped: the timer that shows the lobby instead. */
  let heldMatch: number | null = null;
  let teamAsked = false;
  /** Binary frames kept for a pending match; past this cap the gap they leave makes the engine ask for a resync. */
  const PENDING_FRAMES_MAX = 600;
  let namesRoom: RoomState | null = null;
  let namesMap = new Map<number, string>();
  /** See AppCtx.matchNames. */
  const matchNames = new Map<number, string>();

  const toast = (text: string, kind: "info" | "error" = "info"): void => showToast(toastHost, text, kind);

  function needEngine(): Engine {
    if (!engine) throw new Error("engine not loaded");
    return engine;
  }

  // The menu mounts immediately; the engine loads in the background and screens that need it show its progress.
  engineLoader.subscribe((state) => {
    if (state.status !== "ready") return;
    engine = state.engine;
    const pending = pendingMatch;
    if (pending === null) return;
    pendingMatch = null;
    startMatch(pending.match, pending.you, pending.snap);
    for (const frame of pending.frames) loop?.onServer(frame.bytes, frame.at);
  });
  // Screens that need the engine show its failure inline with Try again, so the background load reports nothing itself.
  // The editor's bundle comes after it: nothing on the menu waits for either, and the editor needs both.
  engineLoader.get().catch(() => {}).then(loadEditor).catch(() => {});

  /** When the game view was last drawn; the view hides once nothing has drawn it for a moment. */
  let lastPresent = 0;
  let viewShown = true;
  /** The main menu's clip: the view is the menu card, which CSS turns (the scene turns with it); game screens use the view rect. */
  let backdrop = false;
  const overlayCanvas = byId("overlay");
  const stageSurround = byId("stage-surround");
  let surroundShown: boolean | null = null;
  /** The match, or a playing view of practice, training or replay (`.playing`), is on screen. */
  const inGame = (): boolean => mounted === "match" || current?.el.classList.contains("playing") === true;
  /** The surround shows behind game views only, from before their first frame: the menu clip's backdrop is drawn on the page's own ground. */
  const syncSurround = (): void => {
    if (lingering) return;
    const shown = !backdrop && (viewShown || inGame());
    snowInGame(shown || mounted === "editor");
    if (shown === surroundShown) return;
    surroundShown = shown;
    stageSurround.style.visibility = shown ? "" : "hidden";
  };
  const setViewShown = (shown: boolean): void => {
    if (shown === viewShown) return;
    viewShown = shown;
    if (!shown) sfx.stopLoops();
    glHost.style.visibility = shown ? "" : "hidden";
    overlayCanvas.style.visibility = shown ? "" : "hidden";
    syncSurround();
  };
  // Screens that stop drawing (a match ends, a menu clip is unmounted) must not leave
  // their last frame behind the next screen.
  window.setInterval(() => {
    if (!lingering && performance.now() - lastPresent > VIEW_IDLE_MS) setViewShown(false);
  }, VIEW_IDLE_MS);

  /** What a destroyed screen left on the game view (ctx.afterLeave), undone once the view is off. */
  const leaveTasks: (() => void)[] = [];
  /** The last screen's final frame stays up, still, under the page that fades in over it. */
  let lingering = false;
  let lingerTimer = 0;
  /** The last screen's view is done with: hidden, unless the menu or a game draws on it now, and handed over. */
  function dropView(): void {
    window.clearTimeout(lingerTimer);
    lingering = false;
    if (mounted !== "menu") setViewShown(false);
    for (const undo of leaveTasks.splice(0)) undo();
  }
  /** The end of the wait: the view is dropped, and the canvases take the size the shown screen gives them. */
  function releaseView(): void {
    dropView();
    syncSurround();
    resizeAll();
  }

  /** The view aspect of the map being shown (scene.viewAspect of the last match, replay or local game frame). */
  let viewAspect = CLASSIC_ASPECT;

  /** Draw the engine's current frame buffer (built by a match, replay or local game). */
  const present: Present = (names, tickHz, chrome = true) => {
    const fb = engine?.framebuffer();
    if (!fb) return null;
    if (lingering) releaseView();
    ensureRenderer(chrome);
    // Without a renderer nothing is drawn, so the view stays hidden and the caller is told nothing was shown (a clip's
    // first frame would otherwise go live as an empty page-colour square).
    if (!renderer) return null;
    const scene = readScene(fb);
    syncSurround();
    if (viewStale || (!backdrop && scene.viewAspect !== viewAspect)) {
      if (!backdrop) viewAspect = scene.viewAspect;
      fitCanvases();
    }
    scene.localKeys = input.mask();
    const local = computeCamera(scene, findLocal(scene));
    if (backdrop) syncBackdropView();
    const cam = backdrop ? backdropCamera(scene, menuBox(), local) : local;
    if (backdrop) publishBackdrop(cam, scene.arenaW, scene.arenaH);
    renderer?.draw(scene, cam);
    overlay.draw(scene, cam, names, tickHz, chrome);
    lastPresent = performance.now();
    setViewShown(true);
    for (const s of scene.sounds) {
      // Global cues (countdown tick, fanfare) and origin-anchored (0, 0) sounds always play centered.
      const pan = s.kind === 10 || s.kind === 20 || (s.x === 0 && s.y === 0) ? 0 : (s.x - cam.cx) / (cam.w / 2);
      sfx.play(s.kind, s.volume, pan, s.player === scene.localId);
    }
    sfx.scene(scene);
    // Continuous rocket-charge hum while any live player holds rocket aim (sim emits kind 15 only once on frame 4).
    let charger: { x: number; dist: number; local: boolean } | null = null;
    for (const p of scene.players) {
      if (p.rocketCharge < 4 || (p.flags & 2) !== 0) continue;
      const isLocal = (p.flags & 1) !== 0;
      const dist = Math.abs(p.x - cam.cx);
      if (!charger || (isLocal && !charger.local) || (isLocal === charger.local && dist < charger.dist)) {
        charger = { x: p.x, dist, local: isLocal };
      }
    }
    sfx.syncRocketCharge(charger !== null, 0.2, charger ? (charger.x - cam.cx) / (cam.w / 2) : 0);
    return scene;
  };

  /** Marks the game view as in use without drawing it, for `ms` more: the held frame then stays on screen. */
  const holdView = (ms = 0): void => {
    lastPresent = performance.now() + ms;
    // A held frame is not drawn again, so the hum of its last draw must not keep looping over it.
    sfx.stopLoops();
  };

  /** The menu card's rect in CSS px, un-turned (the turn is CSS on the view too); the window when no card shows. */
  function menuBox(): ViewRect {
    const el = document.querySelector<HTMLElement>(".menu-square");
    if (el && el.offsetWidth > 0) {
      // The layout size, not offsetWidth (which rounds to whole px): the arena must fit the card's real size on both axes.
      const s = getComputedStyle(el);
      const w = parseFloat(s.width);
      const h = parseFloat(s.height);
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2 - w / 2, y: r.top + r.height / 2 - h / 2, w, h };
    }
    const top = wipHeight();
    return { x: 0, y: top, w: window.innerWidth, h: window.innerHeight - top };
  }

  /** The card moves with the page and changes size with its art: the view follows it, and the canvases resize only when its rect changed. */
  let backdropView = "";
  function syncBackdropView(): void {
    const v = menuBox();
    const key = `${v.x},${v.y},${v.w},${v.h}`;
    if (key === backdropView) return;
    backdropView = key;
    resizeAll();
  }
  window.addEventListener("scroll", () => {
    if (backdrop) syncBackdropView();
  }, { capture: true, passive: true });

  const wasm: WasmTools = {
    mapPreview: (code) => needEngine().mapPreview(code),
    mapEncode: (json) => needEngine().mapEncode(json),
  };

  const net = new Net({
    onMessage: (msg) => handleServer(msg),
    onBinary: (bytes, at) => {
      if (pendingMatch === null) loop?.onServer(bytes, at);
      else if (pendingMatch.frames.length < PENDING_FRAMES_MAX) pendingMatch.frames.push({ bytes, at });
    },
    onStatus: (status, notice, unexpected) => onStatus(status, notice, unexpected ?? false),
  });

  const ctx: AppCtx = {
    store,
    net,
    input,
    sfx,
    wasm,
    engine: () => engineLoader.get(),
    present,
    holdView,
    matchNames: () => [...matchNames],
    send: (msg) => {
      if (msg.t === "leave_room") {
        sendLeave();
        return;
      }
      if (msg.t === "join_room") noteJoin(msg.room, msg.password);
      else if (msg.t === "set_team") teamAsked = true;
      net.send(msg);
    },
    toast,
    prepare,
    play,
    joinRoom,
    cancelJoin: () => abandonJoin(joinFrom),
    quickPlay,
    disconnect,
    roomMap: () => {
      const { promise, resolve, reject } = Promise.withResolvers<{ code: string; name: string }>();
      if (store.state.room === null) {
        reject(new Error("There is no connection to the room."));
        return promise;
      }
      const waiter = (map: { code: string; name: string } | null): void => {
        window.clearTimeout(timer);
        if (map) resolve(map);
        else reject(new Error("The server did not send the map."));
      };
      // A large map takes a while on a slow link.
      const timer = window.setTimeout(() => {
        mapWaiters.splice(mapWaiters.indexOf(waiter), 1);
        waiter(null);
      }, 20_000);
      mapWaiters.push(waiter);
      // While the connection is being restored it goes out with the seat ("joined").
      if (net.status === "open" && !store.state.reconnecting) net.send({ t: "get_map" });
      return promise;
    },
    changeRoomMap: (msg) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      if (store.state.room === null || net.status !== "open") {
        reject(new Error("You are not in a room."));
        return promise;
      }
      // A large map's code takes a while to upload on a slow link.
      const timer = window.setTimeout(() => mapChange?.settle("The server did not answer."), 20_000);
      mapChange = {
        library: msg.t === "set_library_map" ? msg.id : null,
        code: msg.t === "set_map" ? msg.code : null,
        limited: null,
        settle: (refusal) => {
          mapChange = null;
          window.clearTimeout(timer);
          if (refusal === null) resolve();
          else reject(new Error(refusal));
        },
      };
      net.send(msg);
      // A code is applied as it arrives, so the answer to get_map comes after any refusal. A library map is loaded
      // first: the room broadcast that carries it says it is in.
      if (msg.t === "set_map") net.send({ t: "get_map" });
      return promise;
    },
    maps: () => {
      if (!mapsP) {
        mapsP = fetchBuiltinMaps().catch((err: unknown) => {
          mapsP = null;
          throw err;
        });
      }
      return mapsP;
    },
    reserveTop: (bar) => {
      bar.classList.add("playfield-clear");
      const ro = new ResizeObserver(() => scheduleResize());
      ro.observe(bar);
      const releaseBar = overlay.reserve(bar);
      return () => {
        releaseBar();
        bar.classList.remove("playfield-clear");
        ro.disconnect();
      };
    },
    reserveChrome: (bar) => overlay.reserve(bar),
    setObjectiveInTopbar: (on) => {
      overlay.showObjective = !on;
    },
    openFeedback: (kind) => openFeedbackModal(ctx, kind),
    afterLeave: (undo) => void leaveTasks.push(undo),
  };

  // A signed-in player, or a tab that already holds a seat in the room (a reload), joins at once; a guest first gives the name
  // to join under, in the invite prompt.
  const invite = inviteFromUrl();
  // A map link's key leaves the address at once: nothing that reads the address later gets to see it.
  if (invite !== null && "map" in invite) history.replaceState(history.state, "", "/");
  if (invite !== null && "code" in invite) prepare();
  for (const type of ["pointerover", "input"]) {
    document.addEventListener(type, (e) => {
      if (e.target instanceof Element && e.target.closest("[data-online]") !== null) prepare();
    }, { passive: true });
  }
  startAccountSync(ctx, () => {
    // after the session, so the library knows whose map it is
    if (invite !== null && "map" in invite) return openMapLink(invite.map);
    if (invite === null || !("code" in invite)) return;
    const held = seat(invite.code);
    if (store.state.account !== null || held !== null) {
      joinRoom(invite.code, held?.password ?? null);
      return;
    }
    // A dead link says so instead of first asking for a name.
    void roomExists(invite.code).then((exists) => {
      if (!exists) {
        history.replaceState(history.state, "", "/");
        roomNotFound(invite.code);
        return;
      }
      const stored = readStoredName();
      promptInvite(invite.code, nameProblem(stored) === null ? stored : guestName());
    });
  });
  mountJukebox(ctx);
  mountFeedbackBar(ctx);
  startNotifications(ctx);

  // The appearance colour follows the preference into the room.
  prefs.subscribe((next, prev) => {
    if (next.color !== prev.color && next.color !== null && net.status === "open" && store.state.serverName !== "") {
      net.send({ t: "set_color", color: next.color });
    }
  });
  prefs.subscribe((next, prev) => {
    if (next.touchScale !== prev.touchScale || next.touchLeftHanded !== prev.touchLeftHanded) scheduleResize();
  });

  /** The offline page's Try again once the server answers: Browse needs its socket (welcome mounts the list); the rest mount. */
  function reopen(screen: Screen): void {
    if (screen !== "browse") mount(screen);
    else if (store.state.name === "") store.set({ screen: "menu" });
    else play(store.state.name);
  }

  /**
   * Escape steps back one level: an open question on the page first (its Cancel carries `data-escape`; the last one
   * shown wins), else the page's Back. Whatever handles Escape itself calls preventDefault first (a key being bound, a
   * running practice or lesson, a replay); an open dialog closes on it instead. Added again after each mount, so it runs
   * after the listeners the screen just added. A declaration: the first mount runs before this line.
   */
  function escapeBack(e: KeyboardEvent): void {
    if (e.key !== "Escape" || e.defaultPrevented || e.repeat || document.querySelector("dialog[open]")) return;
    if (stepBack()) e.preventDefault();
  }

  /** The keys of the page or the dialog over it. In a game and in the editor's map they are the game's and the map's. */
  function onPageKey(e: KeyboardEvent): void {
    escapeBack(e);
    const over = Array.from(document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"][data-open="true"]')).at(-1);
    if (over !== undefined) pageKeys(e, over);
    else if (!inGame() && mounted !== "editor") pageKeys(e, document.body);
  }

  /** The page's one level back: the open question, else Back. False when the screen has neither. */
  function stepBack(): boolean {
    if (!current) return false;
    const answers = Array.from(current.el.querySelectorAll<HTMLButtonElement>("button[data-escape]")).filter((b) => !b.disabled && b.getClientRects().length > 0);
    const step = answers.at(-1) ?? current.el.querySelector<HTMLButtonElement>(".page-head .page-back");
    if (!step || step.disabled) return false;
    step.click();
    return true;
  }

  // A pad's B is Escape on pages and dialogs: the menu drum opens pages with A, and a pad must be able to leave them.
  // In a match, practice, training and test play B is the bat.
  let padBackHeld = true;
  function pollPadBack(): void {
    requestAnimationFrame(pollPadBack);
    if (inGame()) {
      // A bat still held when the game ends is not a press.
      padBackHeld = true;
      return;
    }
    const held = padButton(1);
    if (held && !padBackHeld) {
      const dialog = Array.from(document.querySelectorAll("dialog[open]")).at(-1);
      if (dialog) dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
      else stepBack();
    }
    padBackHeld = held;
  }
  window.addEventListener("gamepadconnected", pollPadBack, { once: true });

  /**
   * A screen change starts keyboard and screen reader users at the new screen (its heading, or the control it names),
   * not at the top of an emptied page. The match has neither: its keys are the game's.
   */
  function focusScreen(el: HTMLElement): void {
    if (el.contains(document.activeElement) || document.querySelector("dialog[open]")) return;
    const target = el.querySelector<HTMLElement>("[data-screen-focus]") ?? el.querySelector("h1");
    if (!target) {
      document.querySelector<HTMLElement>(".screen-out :focus")?.blur();
      return;
    }
    if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }

  /** No work-in-progress line (style.css, data-wip-off) where it would cost the game room: the map editor and in the game.
   *  The main menu has its own. */
  function syncWipLine(): void {
    const off = mounted === "menu" || mounted === "editor" || inGame();
    for (const el of [document.documentElement, uiRoot.firstElementChild]) el?.toggleAttribute("data-wip-off", off);
  }

  /** The screen's own ground covers the window (a page, the lobby), so nothing under it shows once it has faded in. */
  function coversView(el: HTMLElement): boolean {
    return [el, el.firstElementChild].some((n) => n !== null && !/^transparent$|, 0\)$/.test(getComputedStyle(n).backgroundColor));
  }

  /** Opens the library on the map a share link names. */
  function openMapLink(link: { id: number; key: string }): void {
    queueLibraryMap(link);
    // a library already on screen mounts again to take it
    if (store.state.screen === "library") mount("library");
    else store.set({ screen: "library" });
  }

  /** Mount a screen factory's output, replacing whatever is shown. */
  function mount(screen: Screen): void {
    const fade = current !== null && !reducedMotion();
    // A change right after another one: the screen before the last is done with.
    if (lingering) dropView();
    if (viewShown) sfx.stopLoops();
    current?.destroy();
    hud = null;
    offlineShown = needsServer(screen) && !navigator.onLine;
    let handle: ScreenHandle;
    if (screen === "match") {
      const hudHandle = hudScreen(ctx);
      hud = hudHandle;
      handle = hudHandle;
    } else if (screen === "editor") {
      handle = openEditor(ctx, () => mount(screen));
    } else {
      handle = offlineShown ? offlinePage(ctx, screen, () => reopen(screen)) : SCREEN_FACTORIES[screen](ctx);
    }
    const from = mounted;
    current = handle;
    mounted = screen;
    wipWatch.disconnect();
    wipWatch.observe(handle.el, { attributeFilter: ["class"] });
    backdrop = screen === "menu";
    // A page draws nothing on the game view, so the canvases take their size when it has faded in (below), not during it.
    const sized = !fade || backdrop || inGame();
    // Both before coversView, so the page's styles are worked out once.
    showScreen(uiRoot, handle.el, fade);
    syncWipLine();
    // Under a page that fades in, the menu's clip or the match's last frame stays and is covered. Any other change takes it
    // off at once: a game or the menu draws its own view, and without motion there is nothing to wait for.
    if (fade && viewShown && coversView(handle.el)) {
      lingering = true;
      lingerTimer = window.setTimeout(releaseView, ENTER_MS);
    } else {
      dropView();
      syncSurround();
      if (sized) resizeAll();
    }
    if (from !== null) focusScreen(handle.el);
    // The controls of a new screen (and the transition's motion) set the band the game view fits between.
    if (sized) scheduleResize();
    handle.el.addEventListener("animationend", (e) => {
      if (e.target === handle.el) scheduleResize();
    });
    window.removeEventListener("keydown", onPageKey);
    window.addEventListener("keydown", onPageKey);
  }

  // Sign in from an invite's prompt: the invite is joined once the account is in (applyAccount has reconnected by then).
  // Leaving the Profile page without signing in drops it.
  store.subscribe((state, prev) => {
    if (inviteAfterSignIn === null) return;
    if (state.account !== null && prev.account === null) {
      const code = inviteAfterSignIn;
      inviteAfterSignIn = null;
      // Runs after applyAccount's own reconnect, which a join made now would cancel.
      queueMicrotask(() => joinRoom(code));
    } else if (state.account === null && state.screen !== "account") inviteAfterSignIn = null;
  });

  store.subscribe((state, prev) => {
    if (state.screen !== mounted) mount(state.screen);
    current?.update(state, prev);
  });
  const syncTitle = (state: AppState): void => {
    const name = (state.screen === "room" && state.room?.name) || TITLES[state.screen];
    const title = name === "" ? "neobox" : `${name} · neobox`;
    if (document.title !== title) document.title = title;
  };
  syncTitle(store.state);
  store.subscribe(syncTitle);
  // A map request outlives a dropped connection (it is sent again once the seat is resumed), not the room.
  store.subscribe((state) => {
    if (state.room === null) for (const waiter of mapWaiters.splice(0)) waiter(null);
  });
  // The open row's password field belongs to the browser: it closes when another screen shows or a room is entered.
  store.subscribe((state, prev) => {
    if (state.openRoom === null) return;
    if ((state.screen !== "browse" && state.screen !== "room") || (state.room !== null && state.room !== prev.room)) store.set({ openRoom: null });
  });

  // The main menu plays its track; a match plays the in-match playlist; the other
  // game screens (rooms, training, practice, replays, editor) are silent.
  const syncMusic = (screen: Screen): void => {
    music.setScene(screen === "match" ? "match" : GAME_SCREENS[screen] ? null : "menu");
  };
  syncMusic(store.state.screen);
  store.subscribe((state, prev) => {
    if (state.screen !== prev.screen) syncMusic(state.screen);
  });

  // The post-game panel opens once per custom-match award, over the room
  // (the award arrives just before the match ends). Quick-play awards are
  // shown and cleared by the match HUD.
  let shownAward: XpAward | null = null;
  let closePostGame: (() => void) | null = null;
  store.subscribe((state) => {
    const award = state.xp;
    if (award === null) {
      closePostGame?.();
      closePostGame = null;
      return;
    }
    if (award.quick || award === shownAward || state.screen !== "room") return;
    shownAward = award;
    // Opened once this change settles: a modal pushes a history entry, and the nav subscriber (which runs after this one)
    // must first write this change's screen entry, or it would take the new modal for a takeover and close it at once.
    queueMicrotask(() => {
      if (store.state.xp !== award || store.state.screen !== "room") return;
      closePostGame = showPostGame(ctx, award, store.state.room?.map ?? null);
    });
  });

  // Shown over every screen while the connection to a room is being restored.
  const bannerText = h("span", null, "Connection lost. Reconnecting…");
  const retry = h("button", { type: "button", onclick: () => retryNow() }, "Try again now");
  const banner = h(
    "div",
    { class: "reconnect-banner", role: "status", "aria-live": "polite" },
    bannerText,
    retry,
    h("button", { type: "button", onclick: () => disconnect() }, "Leave"),
  );
  banner.hidden = true;
  document.body.prepend(banner);
  // An attempt in progress shows as one: the button reads "Retrying…" and is disabled until it settles. Offline, no attempt
  // can succeed, so the button goes and the banner says why; the online and offline events resync it.
  const syncBanner = (): void => {
    setHidden(banner, !store.state.reconnecting);
    const trying = store.state.connection === "connecting";
    const offline = !navigator.onLine;
    retry.disabled = trying;
    setHidden(retry, offline);
    setText(retry, trying ? "Retrying…" : "Try again now");
    setText(bannerText, offline ? "You are offline. Reconnecting when the network returns…" : "Connection lost. Reconnecting…");
  };
  store.subscribe(syncBanner);
  window.addEventListener("online", syncBanner);
  window.addEventListener("offline", syncBanner);

  function names(): ReadonlyMap<number, string> {
    const room = store.state.room;
    if (room !== namesRoom) {
      namesRoom = room;
      namesMap = new Map((room?.players ?? []).map((p): [number, string] => [p.id, p.name]));
    }
    return namesMap;
  }

  /** Create the renderer unless it exists or could not be created before. */
  function ensureRenderer(chrome: boolean): void {
    if (renderer) return;
    if (rendererFailed) {
      // Drawn frames would be empty: say so on the first call on each screen (the dialog covered the first failure).
      if (chrome && !failureSaid) {
        failureSaid = true;
        toast("This browser cannot draw the game: WebGL 2 is unavailable.", "error");
      }
      return;
    }
    try {
      renderer = createRenderer(glHost, onRendererLost);
    } catch (err) {
      rendererFailed = true;
      failureSaid = true;
      // The caller may be entering a screen: the dialog opens over it once it is there.
      queueMicrotask(() => graphicsFailed(errText(err)));
      return;
    }
    document.documentElement.dataset.renderer = "webgl2";
    resizeAll();
  }

  /**
   * WebGL 2 is not available, so the game cannot be drawn. Say so once, in a dialog, rather than
   * on every frame. Back leaves the game screen for the nearest one that needs no graphics.
   */
  function graphicsFailed(detail: string): void {
    let m: { close(): void } | null = null;
    const back = h(
      "button",
      {
        type: "button",
        onclick: () => {
          loop?.stop();
          store.set({
            inMatch: false,
            tickHz: 0,
            showScores: false,
            screen: store.state.room ? "room" : store.state.serverName ? "browse" : "menu",
          });
          m?.close();
        },
      },
      "Back",
    );
    m = openModal({
      title: "This browser cannot draw the game",
      body: [
        h("p", null, `Neobox draws with WebGL 2, and this browser does not offer it (${detail}).`),
        h("p", null, "Turn on hardware acceleration in the browser's settings and reload, or open the game in another browser."),
      ],
      actions: [back],
    });
  }

  store.subscribe((state, prev) => {
    if (state.screen !== prev.screen) failureSaid = false;
  });

  function onRendererLost(): void {
    renderer?.destroy();
    renderer = null;
    toast("Graphics context lost.", "error");
    if (store.state.inMatch) ensureRenderer(true);
  }

  /** The work-in-progress strip's height (CSS --wip-h) on this screen: the game view and the menu fallback sit below it. */
  function wipHeight(): number {
    const box = uiRoot.firstElementChild;
    return box === null ? 0 : parseFloat(getComputedStyle(box).getPropertyValue("--wip-h")) || 0;
  }

  /**
   * The game view: the largest rect of the arena's aspect that nothing covers. Bars and panels across the window's centre
   * line (.playfield-clear: the top bar, the lesson, the replay scoreboard and dock) bound it above and below; one wholly
   * right of it (the replay scoreboard on a short landscape phone) bounds it on that side. In landscape the touch controls,
   * which sit at the arena's two ends, bound it left and right at any Control size; in portrait they lie along the bottom,
   * and an arena that would slide under them moves up.
   */
  function gameView(): ViewRect {
    if (backdrop) return menuBox();
    const winW = window.innerWidth;
    const winH = window.innerHeight;
    const top0 = wipHeight();
    let left = 0;
    let right = winW;
    let top = top0;
    let bottom = winH;
    for (const el of document.querySelectorAll<HTMLElement>(".playfield-clear:not(.screen-out *)")) {
      const r = el.getBoundingClientRect();
      if (r.height !== 0 && r.left > winW / 2) right = Math.min(right, r.left);
      if (r.height === 0 || r.left > winW / 2 || r.right < winW / 2) continue;
      if (r.top + r.height / 2 < winH / 2) top = Math.max(top, r.bottom);
      else bottom = Math.min(bottom, r.top);
    }
    // Under 40% of the window is too small to play in (a very short window): the bars then lie over the arena.
    if (bottom - top < winH * 0.4) {
      top = top0;
      bottom = winH;
    }
    let controlsTop = bottom;
    for (const el of document.querySelectorAll<HTMLElement>(".hud-touch-layer .hud-stick, .hud-touch-layer .hud-actions")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0) continue;
      if (winW <= winH) controlsTop = Math.min(controlsTop, r.top);
      else if (r.left + r.width / 2 < winW / 2) left = Math.max(left, r.right);
      else right = Math.min(right, r.left);
    }
    if (right <= left) {
      left = 0;
      right = winW;
    }
    let v = fitView(right - left, bottom - top, viewAspect);
    if (top + v.y + v.h > controlsTop && controlsTop - top >= winH * 0.4) v = fitView(right - left, controlsTop - top, viewAspect);
    return { x: left + v.x, y: top + v.y, w: v.w, h: v.h };
  }

  /** The canvases do not have the size the window gives them: the next picture sizes them first (present). */
  let viewStale = false;
  /** Fit the game canvases to the window as it is now, where they are on screen. */
  function resizeAll(): void {
    // The last screen's frame keeps its place until the new screen covers it (releaseView resizes then).
    if (lingering) return;
    // Not under a page: a new size waits for the graphics card to finish what it has, which held up the page for up to 0.2 s.
    if (backdrop || viewShown || inGame()) fitCanvases();
    else viewStale = true;
  }

  /** Size the game canvases to the view rect (the original's aspect, centred in the window) and publish it. */
  function fitCanvases(): void {
    viewStale = false;
    const view = gameView();
    publishView(stage, view);
    overlay.setView(view);
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(view.w * dpr);
    const hPx = Math.round(view.h * dpr);
    renderer?.resize(w, hPx);
    overlay.resize(w, hPx);
  }

  /** resizeAll once this frame's layout is applied: prefs and a freshly mounted screen change the controls' rects. */
  let resizePending = 0;
  function scheduleResize(): void {
    if (resizePending === 0) {
      resizePending = requestAnimationFrame(() => {
        resizePending = 0;
        resizeAll();
      });
    }
  }

  // Practice, training, the test play and the replay build their controls after their screen mounts: resize when a layer or a bar or panel over the arena enters or leaves.
  // A panel that grows in place (the replay scoreboard fills its rows after mount) moves the edge the view is fitted to: observe each one's size too.
  const clearSizes = new ResizeObserver((entries) => {
    for (const e of entries) if (!e.target.isConnected) clearSizes.unobserve(e.target);
    scheduleResize();
  });
  new MutationObserver((records) => {
    if (records.some((r) => [...r.addedNodes, ...r.removedNodes].some((n) => n instanceof Element && (n.matches(".hud-touch-layer, .playfield-clear") || n.querySelector(".hud-touch-layer, .playfield-clear"))))) {
      for (const el of document.querySelectorAll<HTMLElement>(".playfield-clear")) clearSizes.observe(el);
      scheduleResize();
    }
  }).observe(uiRoot, { childList: true, subtree: true });

  /** This tab's seat, kept in sessionStorage so a page reload rejoins the same slot on the same server. */
  function saveSeat(): void {
    const held = roomCode !== null && resumeToken !== null;
    const build = server === null ? (buildId ?? null) : null;
    writeSeat(held ? { room: roomCode!, token: resumeToken, server, build, password: null } : null);
  }

  /** This tab's seat in `room`, if any. */
  function seat(room: string): Seat | null {
    const saved = readSeat();
    return saved?.room === room ? saved : null;
  }

  /** The host is in the editor on the room's map: when the room goes away, the editor stays with the work. */
  function editingRoomMap(): boolean {
    return store.state.screen === "editor" && store.state.editorForRoom;
  }

  /** A refusal or removal: on the browser until dismissed, or as a toast over the editor that stays. */
  function tell(text: string): void {
    if (store.state.screen === "editor") toast(text, "error");
    else store.set({ notice: text });
  }

  /** Back to `screen` (the main menu by default), forgetting the room and any reconnect in progress. */
  function resetToMenu(screen: Screen = "menu", pending: Pending = null, keepEditor = true): void {
    const lost = store.state.reconnecting;
    clearReconnect();
    pendingMatch = null;
    roomCode = null;
    resumeToken = null;
    server = null;
    pendingThen = null;
    // Left while the connection was down: the server still holds the seat, so joining that room again takes it back.
    if (!lost) saveSeat();
    store.set({
      screen: keepEditor && editingRoomMap() ? "editor" : screen,
      // With the room, in one change: a screen that saw the link back while the room was still set would talk to it.
      reconnecting: false,
      pending,
      myId: null,
      serverName: "",
      rooms: [],
      room: null,
      people: new Map(),
      chat: [],
      inMatch: false,
      tickHz: 0,
      showScores: false,
      replayReady: false,
      intent: null,
      invite: null,
      xp: null,
      typing: {},
      editorForRoom: false,
    });
  }

  /**
   * Leave the current room (the server said so, or the player did) and show the browser. A room on a game
   * server sends us back to the home server, whose welcome then shows the list.
   */
  function leaveRoom(next: Screen = "browse"): void {
    loop?.stop();
    pendingMatch = null;
    roomCode = null;
    resumeToken = null;
    saveSeat();
    clearReconnect();
    store.set({
      // With the room, as in resetToMenu.
      reconnecting: false,
      room: null,
      people: new Map(),
      chat: [],
      inMatch: false,
      tickHz: 0,
      showScores: false,
      replayReady: false,
      xp: null,
      typing: {},
      editorForRoom: false,
      screen: editingRoomMap() ? "editor" : next,
      pending: null,
    });
    if (server !== null) connectServer(null, null);
    else net.send({ t: "list_rooms" });
  }

  /**
   * The server runs another build and refused this client (`outdated`): it cannot play on. The current version's page
   * takes over, at the room the player was joining if there is one. A page that has only just loaded, or still has
   * something to say, stays: the player lands on the menu, where the reload waits. Whoever is in the editor, in practice
   * or on another screen that needs no connection stays there, and the reload waits for the menu too.
   */
  function versionRefused(): void {
    resuming = false;
    loop?.stop();
    const { pending, reconnecting, notice, screen } = store.state;
    const room = pending?.kind === "room" ? pending.code : reconnecting ? roomCode : null;
    const settled = openedAs !== null || roomed || (screen !== "menu" && performance.now() > LOOP_GUARD_MS);
    const linked = LINKED_SCREENS[screen] === true;
    if (linked && settled && notice === null) {
      // the version the seat was on has refused it: it is not asked again
      const held = readSeat();
      if (held !== null) writeSeat({ ...held, build: null });
      leavePage(room);
      return;
    }
    if (linked) resetToMenu();
    newVersionOut(store);
  }

  /** Opens another page in the place of this one, which from now on changes nothing: the seat is the next page's. */
  function leavePage(room: string | null, build: string | null = null): void {
    switching = true;
    net.close();
    openPage(room, build);
  }

  /** The game server we were on is gone: back to the room list on the home server. */
  function serverGone(text = "The game server went away"): void {
    leaveRoom();
    toast(text, "error");
  }

  function startMatch(match: MatchStart, you: number | null, snap: SnapshotBytes | null): void {
    const eng = engine;
    if (!eng) {
      const state = engineLoader.state;
      if (state.status === "failed") {
        toast(`The game engine failed to load: ${state.error}`, "error");
        return;
      }
      // A reload resumes its match while the engine still downloads: the match is entered once the engine loads.
      pendingMatch = { match, you, snap, frames: [] };
      return;
    }
    ensureRenderer(true);
    loop ??= new MatchLoop({
      engine: eng,
      input,
      net,
      store,
      present,
      hud: () => hud,
      names,
      onError: (message) => {
        toast(`Match stopped: ${message}`, "error");
        store.set({ inMatch: false, tickHz: 0, screen: store.state.room ? "room" : "browse" });
      },
    });
    try {
      loop.begin(match, you ?? -1, snap);
    } catch (err) {
      toast(`Match failed: ${errText(err)}`, "error");
      return;
    }
    // Another match has begun while the connection was down: it gets a screen of its own.
    if (match.seed !== matchSeed) dropHeldMatch();
    matchSeed = match.seed;
    if (heldMatch !== null) window.clearTimeout(heldMatch);
    heldMatch = null;
    // A page that fell behind gets the match it is in once more: whoever has the lobby or the settings open stays there.
    const again = store.state.inMatch && snap !== null && you === matchSeat && !teamAsked;
    matchSeat = you;
    teamAsked = false;
    if (again) store.set({ tickHz: match.tick_hz });
    else store.set({ inMatch: true, tickHz: match.tick_hz, screen: "match", showScores: false, replayReady: false, xp: null });
  }

  function noteJoin(room: string, password: string | null): void {
    joinAttempt = room;
    joinPassword = password || null;
  }

  function sendJoin(room: string, password: string | null): void {
    noteJoin(room, password);
    net.send({ t: "join_room", room, password, resume: seat(room)?.token ?? null });
  }

  /** Point the connection at the server `base` (null = home); `then` is sent once that server welcomes us. */
  function connectServer(base: string | null, then: ClientMsg | null): void {
    linkSeq++;
    server = base;
    pendingThen = then;
    pendingName = store.state.name || null;
    switching = true;
    try {
      net.connect(socketUrl());
    } finally {
      switching = false;
    }
  }

  /** Websocket URL of the server we are on. */
  function socketUrl(): string {
    return server === null ? wsUrl() : wsUrlFor(server);
  }

  /**
   * Say hello on the open socket. A game server needs a ticket from the home server to know the signed-in
   * player; the home server needs none (its session cookie is enough).
   */
  async function sendHello(name: string): Promise<void> {
    const seq = linkSeq;
    // guests have no account to vouch for: no ticket (asking would only get a 401)
    const ticket = server === null || store.state.account === null ? null : await fetchTicket();
    if (seq !== linkSeq || net.status !== "open") return;
    net.send({ t: "hello", version: PROTOCOL_VERSION, name, color: prefs.value.color, ticket, build: buildId ?? null, key: browserKey() });
    sendWish();
  }

  /**
   * Sends what this connection is for right behind its hello: waiting for the welcome would cost a round trip. A server
   * that refuses the hello says why first, and answers these with `no_hello` (see handleServer).
   */
  function sendWish(): void {
    // A reconnect rejoins the room with its resume token; the screen stays where it was.
    if (store.state.reconnecting && roomCode !== null && resumeToken !== null) {
      wish = "resume";
      net.send({ t: "join_room", room: roomCode, password: null, resume: resumeToken });
      return;
    }
    // A redirected connection: the server we were sent to runs the action we asked for.
    if (pendingThen !== null) {
      wish = "then";
      net.send(pendingThen);
      pendingThen = null;
      return;
    }
    const join = pendingJoin;
    pendingJoin = null;
    wish = join !== null ? "join" : "rooms";
    // Before the list: a version that has been replaced answers nobody outside its rooms.
    if (join !== null) sendJoin(join.room, join.password);
    net.send({ t: "list_rooms" });
    if (join === null && store.state.intent !== null) quickPlay(store.state.intent);
  }

  function handleServer(msg: ServerMsg): void {
    switch (msg.t) {
      case "welcome": {
        inviteJoin = null;
        if (wish === "resume") {
          resuming = true;
          return;
        }
        if (wish === "then") {
          store.set({ serverName: msg.server });
          return;
        }
        // A join on a game server resumes this tab's seat (see joinRoom): if that fails, the server is gone.
        if (wish === "join") resuming = server !== null;
        const queue = store.state.intent;
        // A join in progress keeps its screen; Account / Settings / Friends / Library keep their screen too.
        const joining = store.state.pending?.kind === "room";
        const stayOn =
          joining ||
          // A kick, close or restart of a game server leaves the editor open with its work.
          store.state.screen === "editor" ||
          store.state.screen === "account" ||
          store.state.screen === "settings" ||
          store.state.screen === "friends" ||
          store.state.screen === "library";
        store.set({ serverName: msg.server, screen: queue !== null ? "quick" : stayOn ? store.state.screen : "browse", intent: null });
        // The offline page for Browse waits on this welcome: mount the list now that the socket is open.
        if (offlineShown) mount(store.state.screen);
        return;
      }
      case "joined":
        inviteJoin = null;
        resumeToken = msg.token;
        store.set({ myId: msg.you });
        if (resuming || store.state.reconnecting) {
          clearReconnect();
          store.set({ reconnecting: false });
          // The dropped connection took the request with it.
          if (mapWaiters.length > 0) net.send({ t: "get_map" });
        }
        return;
      case "error": {
        // The answer to what went out behind a refused hello: the refusal itself has just been handled.
        if (msg.code === "no_hello") return;
        if (msg.code === "outdated") {
          versionRefused();
          return;
        }
        // Too much at once, soon forgiven. The refused one may be the map request alone, so it is asked again.
        if (msg.code === "rate_limited" && (mapWaiters.length > 0 || typeof mapChange?.code === "string")) {
          if (mapChange !== null) mapChange.limited = msg.message;
          window.setTimeout(() => {
            if (net.status === "open" && (mapWaiters.length > 0 || mapChange !== null)) net.send({ t: "get_map" });
          }, 1000);
          return;
        }
        if (mapChange !== null) {
          mapChange.settle(msg.message);
          return;
        }
        // The invite's join has its answer: a name the server refuses goes back to the prompt, with the reason.
        const invited = inviteJoin;
        inviteJoin = null;
        if (msg.code === "bad_name" && invited !== null) {
          disconnect();
          promptInvite(invited, store.state.name, msg.message);
          return;
        }
        if (resuming) {
          resuming = false;
          if (server !== null) {
            serverGone(msg.code === "server_restarted" ? RESTARTED_TEXT : undefined);
          } else {
            leaveRoom();
            if (msg.code === "server_restarted") tell(RESTARTED_TEXT);
            else if (msg.code === "room_not_found") tell("That room has closed, so you cannot rejoin it.");
            else toast(`Could not rejoin the room: ${msg.message}`, "error");
          }
          return;
        }
        // Before the screen changes, so the browser mounts with it. Refused without one, the server is only asking.
        if (msg.code === "wrong_password") store.set({ refusedPassword: joinPassword !== null ? joinAttempt : null });
        // A list still loading shows the refusal on the browser (with Try again); a join leaves the room screen for the browser.
        const waiting = store.state.pending;
        if (waiting?.kind === "list") {
          store.set({ pending: { kind: "list", error: msg.message } });
          return;
        }
        if (waiting?.kind === "room") store.set({ pending: null, screen: "browse" });
        // A refused join from a locked row keeps the row's field open; any other refused join asks for the password in the invite slot.
        if (msg.code === "wrong_password" && joinAttempt !== null && store.state.openRoom !== joinAttempt) store.set({ invite: joinAttempt, openRoom: null });
        // Quick play found a room that filled up or closed meanwhile: skip it and look again (from home).
        if (matching !== null && roomCode === null && (msg.code === "room_full" || msg.code === "room_not_found")) {
          if (joinAttempt !== null) quickVisited.add(joinAttempt.toUpperCase());
          const retry: ClientMsg = { t: "quick_play", queue: matching, exclude: [...quickVisited] };
          if (server !== null) connectServer(null, retry);
          else net.send(retry);
          return;
        }
        // This page opened in the place of one that lost its room with the server.
        if (msg.code === "server_restarted") {
          tell(RESTARTED_TEXT);
          return;
        }
        // A refusal from a game server we only visited (not in a room there): back to the list on home.
        if (server !== null && roomCode === null) leaveRoom();
        if (msg.code === "room_not_found" && roomCode === null && joinAttempt !== null) {
          // From the browser the screen goes back through history, which would close a modal opened now: say it there.
          if (waiting?.kind === "room" && joinFrom === "browse") {
            store.set({ notice: `No open room has the code ${joinAttempt.toUpperCase()}. It may have closed, or the code has a typo.` });
          } else roomNotFound(joinAttempt);
          return;
        }
        // A join from the list was refused: the browser keeps the cause on screen until it is dismissed.
        if (msg.code === "room_full" && roomCode === null) {
          const full = "The room is full. Pick another room from the list.";
          // The panel already shows this text after a repeat refusal: a toast shows the click was answered.
          if (store.state.notice === full) toast(full, "error");
          store.set({ notice: full, screen: "browse" });
          return;
        }
        if (msg.code === "bad_setting") store.set({ settingRefusals: store.state.settingRefusals + 1 });
        // The password field says it (browser.ts): a toast would repeat it, or blame a guess nobody made.
        if (msg.code === "wrong_password") return;
        toast(msg.message, "error");
        return;
      }
      case "rooms":
        store.set({ rooms: msg.rooms, country: msg.country, pending: store.state.pending?.kind === "room" ? store.state.pending : null });
        return;
      case "redirect":
        // Another server hosts what we asked for: leave our room here and connect there.
        if (roomCode !== null) leaveRoom();
        if (msg.then.t === "join_room") noteJoin(msg.then.room, msg.then.password);
        connectServer(msg.url, msg.then);
        return;
      case "moved":
        // This page is what the address of that version gave: it cannot be reached, and asking again would go round in circles.
        if (openedAs === msg.build) {
          handleServer({ t: "error", code: "room_not_found", message: "Room not found" });
          return;
        }
        // The room goes on in the version before this one: its own page joins, with what was given here.
        writeSeat({ room: msg.room.toUpperCase(), token: null, server: null, build: msg.build, password: joinPassword });
        leavePage(msg.room.toUpperCase(), msg.build);
        return;
      case "room": {
        const sameRoom = store.state.room?.code === msg.room.code;
        const chat = sameRoom ? store.state.chat : [];
        roomCode = msg.room.code;
        roomed = true;
        if (msg.room.quick !== null) quickVisited.add(msg.room.code.toUpperCase());
        matching = null;
        saveSeat();
        // Only switch to the room screen when entering a room; routine updates for the room we are
        // already in must never yank the player back from Settings, Account, Friends, Editor, etc.
        const entering = !sameRoom || store.state.pending?.kind === "room";
        const keep =
          store.state.inMatch ||
          !entering ||
          store.state.screen === "settings" ||
          (store.state.editorForRoom && store.state.screen === "editor");
        sfx.room(store.state.room, msg.room, store.state.myId);
        store.set({
          room: msg.room,
          people: new Map([...(sameRoom ? store.state.people : []), ...msg.room.players.map((p) => [p.id, p] as const)]),
          chat,
          invite: null,
          pending: null,
          screen: keep ? store.state.screen : "room",
        });
        // It ended while the connection was down.
        if (!msg.room.in_match) dropHeldMatch();
        if (mapChange !== null && msg.room.map?.id === mapChange.library) mapChange.settle(null);
        if (!sameRoom) matchNames.clear();
        for (const p of msg.room.players) matchNames.set(p.id, p.name);
        return;
      }
      case "left":
        if (roomCode !== null) leaveRoom();
        return;
      case "kicked":
        // This tab's own password change: drop the link without a notice, changePassword connects again.
        if (ownPasswordKick(msg.reason, store.state.inMatch)) {
          disconnect(store.state.screen === "account" ? "account" : "menu");
          return;
        }
        // Leaves the room in place: a history.back() here would land after any navigation the player started
        // since the kick, and its popstate moves the screen on past the lobby.
        leavingInPlace = true;
        try {
          leaveRoom();
        } finally {
          leavingInPlace = false;
        }
        tell(kickText(msg.reason));
        // Its reason may be a change to the account (a new password signs other browsers out, a new name): show it as it is now.
        if (store.state.account !== null) void refreshAccount(ctx);
        return;
      case "chat":
        if (msg.from !== null && msg.from !== store.state.myId) sfx.chatPop();
        store.set({
          chat: appendChat(store.state.chat, { from: msg.from, name: msg.name, text: msg.text }),
          // the line is sent: its player stopped typing
          ...(msg.from !== null && msg.from in store.state.typing && { typing: { ...store.state.typing, [msg.from]: -Infinity } }),
        });
        return;
      case "suggest":
        if (msg.from !== store.state.myId) sfx.chatPop();
        store.set({
          chat: appendChat(store.state.chat, {
            from: msg.from,
            name: msg.name,
            text: msg.title,
            suggest: { video: msg.video, title: msg.title },
          }),
        });
        return;
      case "map_suggest":
        if (msg.from !== store.state.myId) sfx.chatPop();
        store.set({
          chat: appendChat(store.state.chat, {
            from: msg.from,
            name: msg.name,
            text: "",
            map: { id: msg.map, offer: msg.offer, title: msg.title, author: msg.author },
          }),
        });
        return;
      case "typing":
        store.set({ typing: { ...store.state.typing, [msg.player]: performance.now() } });
        return;
      case "xp": {
        const { t: _t, ...award } = msg;
        const account = store.state.account;
        store.set({ xp: award, account: account !== null && award.xp !== null ? { ...account, xp: award.xp } : account });
        return;
      }
      case "jukebox": {
        const room = store.state.room;
        if (room !== null) store.set({ room: { ...room, jukebox: msg.jukebox } });
        return;
      }
      case "map_code":
        for (const waiter of mapWaiters.splice(0)) waiter({ code: msg.code, name: msg.name });
        if (mapChange === null) return;
        if (msg.code === mapChange.code) mapChange.settle(null);
        else if (mapChange.limited !== null) mapChange.settle(mapChange.limited);
        return;
      case "match_start":
        matchNames.clear();
        for (const [id, name] of names()) matchNames.set(id, name);
        startMatch(msg.start, msg.you, null);
        return;
      case "snapshot":
        startMatch(msg.start, msg.you, { tick: msg.tick, bytes: decodeSnapshot(msg.state), held: msg.held });
        return;
      case "match_end":
        // A host or admin stop awards nothing, so no results panel opens: say why on the room screen.
        if (msg.reason === "ended by the host") {
          // The host who ended the match is told so; everyone else hears who did.
          const room = store.state.room;
          const iEnded = room?.players.some((p) => p.id === store.state.myId && p.host) ?? false;
          toast(iEnded ? "You ended the match. No experience was awarded." : "The host ended the match. No experience was awarded.");
        } else if (msg.reason === "ended by an administrator") toast("An administrator ended the match. No experience was awarded.");
        loop?.stop();
        pendingMatch = null;
        store.set({ inMatch: false, tickHz: 0, showScores: false, replayReady: true, screen: "room" });
        return;
      case "tick_rate":
        store.set({ tickHz: msg.tick_hz });
        return;
      case "rtc_answer":
        // Consumed by Net before it reaches the app.
        return;
    }
  }

  function clearReconnect(): void {
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectAttempt = 0;
    resuming = false;
  }

  /** Open a fresh socket for the resume. A stalled attempt is replaced; nothing happens while the link is up. */
  function connectForResume(): void {
    if (net.status === "open" || !navigator.onLine) return;
    switching = true;
    try {
      net.connect(socketUrl());
    } finally {
      switching = false;
    }
  }

  /** Schedule the next attempt, or give up once the deadline has passed. */
  function scheduleReconnect(): void {
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
    // Offline, a socket fails at once and only fills the console: wait for the online event (retryNow), which resumes.
    if (!navigator.onLine) return;
    if (performance.now() - reconnectSince >= RECONNECT_GIVE_UP_MS) {
      if (server !== null) {
        serverGone();
      } else {
        resetToMenu();
        toast("Could not reconnect to the room.", "error");
      }
      return;
    }
    const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    reconnectAttempt++;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connectForResume();
    }, delay);
  }

  /** The match held on screen did not come back in time, or is over: the lobby shows. */
  function dropHeldMatch(): void {
    if (heldMatch === null) return;
    window.clearTimeout(heldMatch);
    heldMatch = null;
    // The player may have left it meanwhile.
    if (store.state.inMatch && store.state.room !== null) showRoom();
  }

  /** The room's page instead of a match. Its editor stays up, and keeps the work if the room does not come back. */
  function showRoom(): void {
    store.set({ inMatch: false, tickHz: 0, showScores: false, screen: editingRoomMap() ? "editor" : "room" });
  }

  /** The socket dropped while in a room: show the banner and retry with the resume token. */
  function beginReconnect(): void {
    if (!store.state.reconnecting) {
      const now = performance.now();
      reconnectAttempt = now - reconnectSince < DROPPED_AGAIN_MS ? 1 : 0;
      reconnectSince = now;
      store.set({ reconnecting: true });
      if (store.state.inMatch) {
        if (heldMatch !== null) window.clearTimeout(heldMatch);
        heldMatch = window.setTimeout(dropHeldMatch, HOLD_MATCH_MS);
        holdView(HOLD_MATCH_MS);
      } else showRoom();
    }
    scheduleReconnect();
  }

  /** Retry now, from the start of the backoff and replacing a stalled attempt, when the page is shown again or the network returns. */
  function retryNow(): void {
    if (!store.state.reconnecting) return;
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectAttempt = 1;
    connectForResume();
  }

  function onStatus(status: NetStatus, notice: CloseNotice | undefined, unexpected: boolean): void {
    // Firefox closes the socket as soon as it starts to leave the page. The step back in the history that a lost
    // connection can bring would cancel the reload or the address the player asked for.
    if (status === "closed" && pageLeaving()) {
      onceStaying(() => {
        if (net.status === "closed") onStatus(status, notice, unexpected);
      });
      return;
    }
    store.set({ connection: status, connectDetail: notice?.label ?? "" });
    if (switching) return;
    if (status === "open") {
      const name = pendingName ?? (store.state.reconnecting ? store.state.name : null);
      pendingName = null;
      if (name !== null) void sendHello(name);
      return;
    }
    if (status !== "closed") return;
    linkSeq++;
    loop?.stop();
    pendingMatch = null;
    // The editor keeps its work through a socket drop when it needs no room (opened from the menu) or the server refused
    // this build: the version reload waits for the menu, so the player is not moved from the work.
    if (store.state.screen === "editor" && (!store.state.editorForRoom || notice?.outdated)) return;
    if (notice?.outdated && LINKED_SCREENS[store.state.screen] !== true) {
      resetToMenu(store.state.screen);
      return;
    }
    if (unexpected && notice?.reconnect) {
      if (roomCode !== null && resumeToken !== null) {
        beginReconnect();
        return;
      }
      // The game server dropped and there is no room to resume: back to the list on home.
      if (server !== null) {
        serverGone();
        return;
      }
    }
    // A list still loading, or a join in progress, cannot finish now: back to the browser, which says why the list did not load.
    const waiting = store.state.pending;
    if (waiting !== null) {
      pendingJoin = null;
      const error = waiting.kind === "list" && waiting.error !== null ? waiting.error : notice?.text || "Could not reach the server.";
      resetToMenu("browse", { kind: "list", error });
      return;
    }
    // Offline, Browse stays where it is: its offline page says so, and Retry reconnects. Other screens go to the menu.
    const offlineBrowse = !navigator.onLine && store.state.screen === "browse";
    // The browser draws its notice panel only on its own screen. A notice still pending here (the kick that the
    // server sent just before this close) goes out as a toast instead of being lost with the screen change.
    const pending = offlineBrowse ? null : store.state.notice;
    resetToMenu(offlineBrowse ? "browse" : "menu");
    if (pending !== null) {
      store.set({ notice: null });
      toast(pending, "error");
    } else if (notice?.text && !offlineBrowse) toast(notice.text, "error");
  }

  /** See AppCtx.prepare. */
  function prepare(): void {
    if (net.status === "closed" && navigator.onLine) net.warm(wsUrl());
  }

  /** Connect if needed, then say hello with `name`. The welcome message moves the app to the browser. */
  function play(name: string): void {
    store.set({ name });
    // Signed in, the name is the account's: the guest name key keeps this device's own guest name.
    if (store.state.account === null) local.setItem(NAME_STORAGE_KEY, name);
    if (net.status === "open") {
      void sendHello(name);
      return;
    }
    pendingName = name;
    if (net.status === "closed") net.connect(socketUrl());
  }

  /**
   * Ask a guest which name to join invite `code` under; `error` is the server's reason for refusing the last try. The address
   * leaves the bar at once: a reload starts the menu, and a cancelled prompt leaves no invite behind.
   */
  function promptInvite(code: string, name: string, error?: string): void {
    history.replaceState(history.state, "", "/");
    prepare();
    openInvitePrompt({
      code,
      name,
      error,
      onJoin: (typed) => {
        writeStoredName(typed);
        store.set({ name: typed });
        // Offline, joinRoom only says so: nothing is sent, so no refusal is coming.
        if (navigator.onLine) inviteJoin = code;
        joinRoom(code);
      },
      onSignIn: () => {
        inviteAfterSignIn = code;
        store.set({ screen: "account" });
      },
    });
  }

  /**
   * Join room `code` (with `password` if it needs one). The screen moves to the room's pending state at once; the
   * server answers later. A room we hold a seat in lives on that seat's server, any other on the home server (which
   * redirects to the right one). Connects first when needed; the join then follows the hello.
   */
  function joinRoom(code: string, password: string | null = null): void {
    if (!navigator.onLine) {
      toast("You are offline: rooms need the server.", "error");
      return;
    }
    if (store.state.room === null) joinFrom = store.state.screen === "browse" ? "browse" : "menu";
    store.set({ pending: { kind: "room", code }, screen: "room", invite: null });
    const target = seat(code)?.server ?? null;
    if (net.status === "open" && store.state.serverName !== "" && server === target) {
      sendJoin(code, password);
      return;
    }
    pendingJoin = { room: code, password };
    let name = store.state.account?.name ?? (store.state.name || local.getItem(NAME_STORAGE_KEY) || "");
    // A first visit has no name yet: join as a guest, as the menu offers one.
    if (!NAME_RE.test(name)) name = guestName();
    if (net.status === "closed") server = target;
    if (server === target) {
      play(name);
      return;
    }
    store.set({ name });
    connectServer(target, null);
  }

  /**
   * Give up the pending join or list (Back, or Cancel): the connection is replaced, so the server forgets the join,
   * and the screen moves to `next`. Browse reconnects home for its list; any other screen disconnects.
   */
  function abandonJoin(next: Screen): void {
    pendingJoin = null;
    resuming = false;
    if (next === "browse") {
      store.set({ screen: "browse", pending: { kind: "list", error: null }, openRoom: null });
      connectServer(null, null);
      return;
    }
    disconnect();
    if (next !== "menu") store.set({ screen: next });
  }

  /** Find a quick-play room of mode `queue`, skipping the quick-play rooms this page has been in. */
  function quickPlay(queue: string): void {
    matching = queue;
    net.send({ t: "quick_play", queue, exclude: [...quickVisited] });
  }

  /** Close the connection and return to the main menu, or to `screen` (one state change: no transient menu entry). */
  function disconnect(screen: Screen = "menu"): void {
    loop?.stop();
    pendingName = null;
    pendingJoin = null;
    matching = null;
    store.set({ pending: null });
    // Staying on `screen`, the close must not pass through the main menu first (it would also enter the history).
    linkSeq++;
    switching = screen !== "menu";
    net.close();
    switching = false;
    // The player chose to leave, so the room editor goes with the room (its draft keeps the work).
    resetToMenu(screen, null, false);
  }

  input.inGame = inGame;
  keepFocus(input, () => {
    if (current !== null) focusScreen(current.el);
  });
  input.onKey = (code, down) => {
    if (code === "F3" && down) store.set({ showStats: !store.state.showStats });
    else if (code === "Tab") store.set({ showScores: down && store.state.inMatch });
  };

  window.addEventListener("keydown", (e) => {
    if (e.code === "F3") e.preventDefault();
  });
  window.addEventListener("pointerdown", () => sfx.unlock());
  window.addEventListener("keydown", () => sfx.unlock());
  window.addEventListener("resize", resizeAll);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) retryNow();
  });
  // The network came back or went away: check the socket now, and retry a pending reconnect at once.
  window.addEventListener("online", () => {
    net.probe();
    retryNow();
  });
  // A server screen gives way to the offline page while the connection is gone. Coming back is the page's own Retry.
  const onConnectionChange = (): void => {
    if (mounted !== null && needsServer(mounted) && !offlineShown && !navigator.onLine) mount(mounted);
  };
  window.addEventListener("offline", () => {
    net.probe();
    onConnectionChange();
  });

  // Screens are history entries, so the browser's Back and Forward move between them. A room's screens
  // (room, match, the host's editor) share one entry; each entry records the screen it was entered from.
  let navigating = false;

  /** The state a screen change was made from while a modal's history pop is in flight, or under a modal that stays open: recorded once that modal's entry is gone. */
  let deferredFrom: AppState | null = null;

  /** Set while a kick leaves the room: the room's entry is replaced in place, never traversed. */
  let leavingInPlace = false;

  /** Writes the history entry for the screen change from `prev` to `state`: a screen entry, or the modal entry it takes over. */
  function recordScreen(state: AppState, prev: AppState): void {
    const cur: NavState | null = history.state;
    const url = addressOf(state);
    const wasRoom = inRoomScreen(prev.screen, prev.editorForRoom);
    const isRoom = inRoomScreen(state.screen, state.editorForRoom);
    if (keepModal()) {
      // The modal keeps its entry; the change is recorded on the screen's entry below it. Until then this one has the address.
      deferredFrom ??= prev;
      if (cur?.modal !== undefined) history.replaceState({ ...cur, screen: state.screen }, "", url);
    } else if (cur?.modal !== undefined) {
      // A modal's entry takes the screen change: the modal closes, and the entry becomes this screen's.
      closeModalsAbove(cur.modal, true);
      history.replaceState({ screen: state.screen, prev: prev.screen }, "", url);
    } else if (cur === null || state.screen === prev.screen || (wasRoom && isRoom)) {
      history.replaceState({ screen: state.screen, prev: cur?.prev ?? null }, "", url);
    } else if (cur.prev === state.screen && !leavingInPlace) {
      // Back to the screen this one was entered from: the entry below is that screen.
      history.back();
    } else if (wasRoom) {
      // Leaving the room's screens for another: the room's entry becomes that screen (no dead room entry). A kick leaves
      // in place, so the entry keeps no back link: a close that follows the kick pushes its screen, never traverses.
      history.replaceState({ screen: state.screen, prev: leavingInPlace ? null : cur.prev }, "", url);
    } else {
      history.pushState({ screen: state.screen, prev: prev.screen }, "", url);
    }
  }

  store.subscribe((state, prev) => {
    if (navigating) return;
    if (state.screen === prev.screen && state.room?.code === prev.room?.code) return;
    if (modalPopPending()) {
      if (deferredFrom === null) deferredFrom = prev;
      return;
    }
    recordScreen(state, prev);
  });

  window.addEventListener("popstate", (e: PopStateEvent) => {
    const nav: NavState | null = e.state;
    navigating = true;
    try {
      // Back past a modal's entry closes the modals opened after it; a plain screen entry closes them all.
      closeModalsAbove(nav?.modal ?? null);
      // Back onto a modal the screen changed under, or from it onto the entry of the screen it was opened over.
      const changedUnder = deferredFrom !== null && (nav?.modal !== undefined || nav?.screen === deferredFrom.screen);
      if (takeModalPop() || changedUnder) {
        // The pop a page-side modal close asked for: the screen stays. Changes made while it was in flight are recorded on this entry.
        if (!modalPopPending() && deferredFrom !== null) {
          const from = deferredFrom;
          deferredFrom = null;
          recordScreen(store.state, from);
        }
        // Modals opened while the pop was in flight take their entries now that it has landed.
        pushDeferredModals();
        return;
      }
      deferredFrom = null;
      if (nav === null) return;
      const s = store.state;
      let target: Screen = nav.screen === "match" && !s.inMatch ? "room" : nav.screen;
      if ((target === "room" || target === "match") && s.room === null) target = "browse";
      if ((target === "browse" || target === "quick" || target === "room" || target === "match") && s.serverName === "" && target !== s.screen) target = "menu";
      if (target !== s.screen) {
        // A join or list still pending is abandoned on Back: its answer must not land on the screen Back went to.
        if (s.pending !== null) {
          abandonJoin(target);
        } else if (editingRoomMap() && roomCode !== null && !inRoomScreen(target, true)) {
          // Back from the room's editor goes to the room, as its own Back button does; the draft keeps the work.
          history.pushState({ screen: "room", prev: nav.screen }, "", `/${roomCode}`);
          store.set({ screen: "room", editorForRoom: false });
          return;
        } else if (s.inMatch && roomCode !== null && !inRoomScreen(target, s.editorForRoom)) {
          // Back mid-match, often an edge swipe beside the touch controls, asks first: the match stays up, on whichever of
          // its screens shows (the game, or the lobby and settings, which take the match's history entry over).
          history.pushState({ screen: s.screen, prev: nav.screen }, "", `/${roomCode}`);
          void confirmLeaveMatch();
          return;
        } else if (roomCode !== null && !inRoomScreen(target, s.editorForRoom)) {
          // Back out of the room's screens leaves the room, as its Leave button does.
          net.send({ t: "leave_room" });
          leaveRoom(target);
        } else {
          store.set({ screen: target });
        }
      }
      history.replaceState({ ...nav, screen: store.state.screen }, "", addressOf(store.state));
    } finally {
      navigating = false;
    }
  });

  // A map link pasted into this tab changes only what follows the `#`, which loads no page.
  window.addEventListener("hashchange", () => {
    const link = mapLinkFrom(location.hash);
    if (link === null) return;
    history.replaceState({ screen: store.state.screen, prev: null }, "", addressOf(store.state));
    openMapLink(link);
  });

  async function confirmLeaveMatch(): Promise<void> {
    const leave = await confirmDialog({ title: "Leave the match?", message: "You leave the room.", action: "Leave" });
    if (leave) sendLeave();
  }

  /** Leaves the room. While the connection is down the server would not hear it: then as the banner's Leave does. */
  function sendLeave(): void {
    if (store.state.reconnecting) disconnect();
    else net.send({ t: "leave_room" });
  }

  /** A join named a room that is not open: say so, and offer the room list. */
  function roomNotFound(code: string): void {
    let m: { close(): void } | null = null;
    const browse = h(
      "button",
      {
        type: "button",
        class: "primary",
        onclick: () => {
          store.set({ screen: "browse" });
          m?.close();
        },
      },
      "Browse rooms",
    );
    const menu = h(
      "button",
      {
        type: "button",
        onclick: () => {
          store.set({ screen: "menu" });
          m?.close();
        },
      },
      "Back to menu",
    );
    m = openModal({
      title: "Room not found",
      body: [h("p", null, `No open room has the code ${code.toUpperCase()}. It may have closed, or the link may have a typo.`)],
      actions: [menu, browse],
    });
  }

  /** An address that names no room: say so, with a way back to the menu. */
  function badLink(): void {
    let m: { close(): void } | null = null;
    const browse = h(
      "button",
      {
        type: "button",
        class: "primary",
        onclick: () => {
          store.set({ screen: "browse" });
          m?.close();
        },
      },
      "Browse rooms",
    );
    const menu = h("button", { type: "button", onclick: () => m?.close() }, "Back to menu");
    m = openModal({
      title: "Link not recognised",
      body: [h("p", null, "This link is not valid, so it does not open a room. Check the address, or browse the open rooms.")],
      actions: [menu, browse],
    });
  }

  // The first history entry is the screen this page opened on, at the URL it opened at.
  history.replaceState({ screen: store.state.screen, prev: null }, "");
  resizeAll();
  mount(store.state.screen);
  const boot = document.getElementById("boot");
  if (boot) {
    boot.classList.add("is-leaving");
    window.setTimeout(() => {
      boot.hidden = true;
    }, 180);
  }
  if (invite !== null && "error" in invite) badLink();
  if (invite !== null && "screen" in invite) store.set({ screen: invite.screen });
  return store;
}
