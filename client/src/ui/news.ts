// Update news: release notes, one entry per page, shown in a modal over the menu.
// The player has seen the news when the count of entries they last viewed matches
// NEWS.length; a new entry at the top lights the menu's News button again.

import { h } from "./dom";
import { openModal } from "./kit";
import { icon } from "./icons";
import { NEWS_SEEN_KEY } from "../storage-keys";
import { local } from "../storage";

interface NewsEntry {
  /** ISO date (YYYY-MM-DD). */
  date: string;
  items: string[];
}

/**
 * Newest first. Player-facing wording only: each entry says what changed for players since the previous public
 * release. Development builds before the public launch get no entries (players never saw them).
 */
const NEWS: NewsEntry[] = [
  {
    date: "2026-12-26",
    items: ["Very large maps load from the Library again, and so do the Hitbox.io searches that failed since yesterday."],
  },
  {
    date: "2026-12-26",
    items: [
      "Votes and stars on maps show the moment you press them, however far you are from the server.",
      "Friend requests, blocking and saving your own maps show their result twice as fast.",
      "A map you upload is in your list sooner, with its picture. A map code you paste shows its preview at once, and the preview no longer moves the button away while you press it.",
    ],
  },
  {
    date: "2026-12-26",
    items: ["Searching for maps in the Library and in the lobby shows results sooner while you type."],
  },
  {
    date: "2026-12-26",
    items: [
      "When your connection drops during a match, the match stays on screen while the game reconnects. The lobby used to flash up every time. What you write in the chat meanwhile is kept.",
      "Once your connection is back after a longer outage, you are in the match again within two seconds. It could take up to eight.",
      "If you live far from the server, the game opens about a fifth of a second sooner on your first visit.",
    ],
  },
  {
    date: "2026-12-26",
    items: ["If your connection drops for a moment during a match, you are back in it half a second sooner."],
  },
  {
    date: "2026-12-26",
    items: ["Matches with many players run more smoothly on phones and slower computers."],
  },
  {
    date: "2026-12-26",
    items: [
      "Windows such as Report a bug and Upload a map stay open when you select text with the mouse and let go outside them. They used to close, and what you had typed was gone.",
      "Clicks and taps no longer get lost when a list changes under them, such as the players in a lobby, your friends or the maps you search.",
    ],
  },
  {
    date: "2026-12-26",
    items: ["The first page you open after loading the game no longer makes it stop for a moment."],
  },
  {
    date: "2026-12-26",
    items: [
      "The snow keeps falling in matches in every browser. It used to stop during the countdown if your browser was drawing without the graphics card, which also happens after its graphics process has crashed. Restart the browser then, and it uses the card again.",
      "Going from one page to another is quicker on slower computers and phones, most of all when you leave Settings or the map editor.",
    ],
  },
  {
    date: "2026-12-26",
    items: [
      "In full rooms on slower computers, the game stays smoother while the scoreboard is open, and going from the lobby to the match and back takes less time.",
      "On big maps and slow computers, matches had a tiny hitch every five seconds. It is about half as long now.",
    ],
  },
  {
    date: "2026-12-26",
    items: [
      "Full rooms run on slower computers and phones too. With many players, the game there could get slower and slower until the picture almost stood still. On fast computers, full rooms take less work.",
      "On a slow computer, the lobby or Settings opened during a match no longer close by themselves.",
    ],
  },
  {
    date: "2026-12-26",
    items: [
      "Joining is quicker, most of all if you live far from the server: Browse rooms, Quick play and invite links connect while you are still pointing at the button or typing your name.",
      "If you open an invite link on a slow connection, the match appears much sooner. The game itself now loads first, and the music and sounds follow.",
      "Firefox: on Browse rooms, opening a bookmark or typing another address works again. You used to end up in the main menu instead.",
      "The game takes less memory if you open the map editor or Settings many times without reloading the page.",
    ],
  },
  {
    date: "2026-12-26",
    items: [
      "The arrow keys work on every page and in every dialog, also when nothing is selected. Up and Down scroll what does not fit on the screen, and go on from the last button, list or slider.",
      "In the menu of a match, the arrow keys also reach the buttons of the top bar. In a replay, Up and Down go through the controls.",
      "Map editor: with the keyboard on a button or field, the arrow keys go along the controls. With an object selected they still move it.",
      "The server status page and the page for a wrong address can be used with the arrow keys too.",
      "A map that is too much for the server is stopped after a moment. Some could hold up every match for a long time.",
    ],
  },
  {
    date: "2026-12-26",
    items: [
      "The sound effects are the ones from before again. The new ones were live for a short time.",
      "Sounds that did not load on a bad connection are loaded again. They used to stay silent until you reloaded the page.",
      "In Update news, Left and Right turn to a newer or older entry, and Up and Down scroll its text.",
      "On phones, pages no longer slide sideways.",
      "Capture zones with letters are taken in order: Red starts at A, Blue at the last letter. If you stand on one your team can't take yet, the game now tells you which one comes first and where it is.",
      "When you spectate, you see exactly what happened. Players used to run past a turn and get pulled back when their keys arrived late. For that, the picture is about a quarter of a second behind the players, on a bad connection a little more.",
      "The Christmas snow costs your computer less. In Chrome and Edge, pages open with about half the work, and matches on slower computers run more evenly. On fast screens, a page you leave open takes less work in every browser.",
      "On a slow connection the loading screen shows up more than twice as fast. If the page's design fails to load, it stays and tells you to reload.",
      "Map editor: on big maps, zooming and dragging follow the mouse sooner. The snow holds still while you do either.",
      "Map editor: big maps open sooner, and Save opens its dialog at once instead of waiting for the server.",
    ],
  },
  {
    date: "2026-12-25",
    items: [
      "Updates no longer end your match. The room you are in stays on its version until everyone has left, and friends can still join it. New rooms are on the new version.",
      "You can scroll back through the chat in a match: with the mouse wheel or a finger over it, or with Page Up while the chat box is open. A click on the name of a player with an account opens their profile.",
      "Names in the match chat have the player's colour, in every line and also after they have left. In modes with teams it is the team's colour.",
    ],
  },
  {
    date: "2026-12-25",
    items: [
      "The view stops at the edge of the arena, as on hitbox.io. It no longer moves on with a player who leaves the arena. While you are outside, a bubble at the edge shows where you are.",
      "The Christmas hat no longer covers the stamina bar on a name. On very short names it hid half of it.",
    ],
  },
  {
    date: "2026-12-25",
    items: [
      "Merry Christmas! Snow falls over the whole game until January 6. You can turn it off with Christmas theme in Settings > Display.",
      "You can block a player: in a friend request, your friends list, a profile or a room's player menu. Their friend requests no longer reach you, and they are not told.",
      "Mute music in a match now mutes the match music. Until now it only muted the main menu's.",
      "Explosions are easier to see: a white blast with an orange rim, as wide as the blast really is.",
      "/record now saves the last 15 to 20 seconds as the server saw them. Watchers can use it too.",
      "An unlisted map opens only with its link. Copy the link from the map's page in the library. Old links to unlisted maps no longer work.",
      "A new map needs two votes before Quick play uses it.",
      "If you lose the connection as a guest, you get your seat back only in the same browser, and now also from another network. A ban from a room removes every seat of that browser, and nobody else on the same network.",
    ],
  },
  {
    date: "2026-12-25",
    items: [
      "Accounts: after many wrong passwords for a name, only a browser that has been signed in to that account may still try.",
      "Changing your password disconnects everyone else who uses your account at that moment. It used to leave them playing.",
      "New accounts cannot use the most common passwords, or names such as Admin or Moderator. Guests cannot use those names either.",
      "Two guests with the same name in a room: the second one is shown with a number, such as Bob 2.",
      "Quick play puts at most four players from one address in the same room. The next one is sent to another room.",
      "Matches count for your profile only when a second person plays: someone with another account, or a guest on another network.",
      "When players mute someone by reporting them, the mute ends after 10 minutes. Only reports from people who have been in the room for a while count.",
      "When the clip list is full, a new clip replaces the oldest one of whoever has the most, so nobody can push out everyone else's.",
    ],
  },
  {
    date: "2026-12-25",
    items: [
      "The game server is better protected against attacks that slow it down or stop it.",
      "A map can have at most 64 turrets, 64 capture points, 512 spawns, 256 joints and 1,024 points in one polygon. Of 376 hitbox.io maps tested, none comes close.",
      "A match on a map that keeps the server too busy is stopped sooner, and the chat says so.",
    ],
  },
  {
    date: "2026-12-25",
    items: [
      "Online matches: when another player steps left and right, you see the steps they made. Until now they ran too far each time and were pulled back. For this, a player who changes direction is shown a moment late, usually less than their own width behind.",
      "When you switch quickly between left and right, your own player no longer flickers to the side for an instant.",
    ],
  },
  {
    date: "2026-12-25",
    items: [
      "Online matches: when another player makes a small movement, the jump to their new place is spread over a tenth of a second. (This line used to say that they no longer jump. That was wrong.)",
      "When your network drops out for a second, the match goes on about 0.2 seconds sooner, and you keep the fast connection. It used to be given up, often for up to a minute.",
      "When you watch a match, the players are drawn closer to where they really are, as exactly as for those who play.",
      "Clips and saved replays show the names of everyone who plays in them. In a clip, the others used to be called Player 1, Player 2 and so on, and in a saved replay, someone who had left the room had no name. Clips and replays saved before stay as they are.",
      "A bug report, a suggestion or a report on a player stays open with your text when a match starts or ends while you write.",
      "In a room, Enter puts the cursor in the chat.",
      "Jukebox: a song starts again when it is over, until the host stops it. It plays on without a break when a match starts and when you come back to the lobby.",
      "The game is lighter on your device: preparing each picture takes the game's code about half as long as before.",
      "In Chrome and Edge, your graphics card does 15 to 30% less work. In Chrome, the game view is also ready about 0.17 seconds sooner.",
    ],
  },
  {
    date: "2026-12-25",
    items: [
      "Online matches feel more direct on networks that block neobox's fast connection, as some schools and offices do: what the others do reaches you about 15 milliseconds sooner.",
      "On a phone's connection, the game is ready to play about 0.2 seconds sooner.",
    ],
  },
  {
    date: "2026-12-24",
    items: ["Replays on the main menu play to their end. A clip saved with /record used to stop there 4 seconds early, often just before the moment it was saved for. Clips saved before play whole too."],
  },
  {
    date: "2026-12-24",
    items: [
      "The main menu and every page use the whole window: a larger menu with the replay on its own card, bigger maps in Quick play and Practice, and Friends, Profile, Settings and the lobby side by side.",
      "One name for your page: Profile, in the menu and everywhere else. Your password, your data and deleting your account are under Account on it.",
      "Nothing jumps any more: panels keep their size when a scrollbar appears, and the menu stands still while the next page opens.",
      "Colour picker: your own colour is a square in the grid, next to the others.",
    ],
  },
  {
    date: "2026-12-24",
    items: [
      "Map editor: guests can save maps too. Without an account, Save keeps the map on your device, as many as you like, and they open from Menu, My maps (thanks for the suggestion).",
      "Map editor in a room: when the room's map is slow to arrive or does not load, the editor waits and offers Try again. It no longer opens empty, where one press could replace the room's map.",
    ],
  },
  {
    date: "2026-12-24",
    items: [
      "Matches no longer turn choppy and late after you change team or your connection comes back.",
      "Rooms have a new lobby: players, the map and the chat side by side, with Red and Blue apart, and tabs on a phone. The host can change the room's name, password and player limit, and mute a player. When the host loses their connection for 15 seconds, someone else takes over until they return.",
      "Anyone can suggest a map to the host, their own unpublished maps too, from the lobby or straight from the editor.",
      "Chat: type / to see every command and the values it takes.",
      "In a match, names no longer cover each other, the scoreboard shows only what the mode counts, and shots are drawn over players.",
      "Map editor: every tool has its name, and on a phone nothing covers the map or the buttons any more. Your map stays safe when you save it from two tabs or it changed somewhere else.",
      "A public map's new description waits for approval, like its code, and the old one stays up until then.",
      "The second colour, patterns, banners, titles and drawings for your block are gone again. Your colour stays.",
      "Guests can no longer play under a name that belongs to an account.",
    ],
  },
  {
    date: "2026-12-22",
    items: [
      "Phones and tablets: match settings have a place under the Match tab, the score has its own row on an upright phone, and an upright tablet plays without asking you to turn it.",
      "Menus, rooms and matches work better with a keyboard or a screen reader: dialogs give focus back where you were, chat and knockouts are read out, and Back in a match asks before you leave.",
    ],
  },
  {
    date: "2026-12-22",
    items: [
      "Rooms: anyone can suggest a map from the Library, and the host loads it with one press.",
      "Rooms: picking a mode sets its usual score (25 kills, 3 rounds, 50 team lives), and the score is next to the mode. If you join and have to wait, a line says why and when you play.",
      "Chat: what you are typing stays when a match starts or ends, and Up brings back your earlier lines. /help lists the host's commands on their own line, and a mistyped command is answered with the one you probably meant.",
      "On phones, the scoreboard opens from the match menu.",
    ],
  },
  {
    date: "2026-12-22",
    items: [
      "Map editor: Save updates the map you opened instead of adding another copy to your library. Unsaved work is kept on your device, the last 10 versions of a saved map can be brought back, and leaving the room or losing the connection no longer closes the editor.",
      "Map editor: a list of everything on the map, with search, names, locking, hiding, groups and draw order. Objects can be turned, resized, flipped, aligned and spaced evenly, and every setting explains itself.",
      "Map editor: checkpoints and capture points go from A to Z (thanks for the suggestion, whaleice), and Can be grabbed decides whether players can hold on to a body (thanks, whaleice).",
      "Map editor: sliders have a track with ends you can drag, and joints can be moved on the canvas.",
      "Maps show their scenery again: mountains and other backdrops that had gone missing are back (thanks for the report, whaleice), and parallax moves as it does in Hitbox.io (thanks for the suggestion, Nitric_).",
      "Library: open your maps in the editor, search them, rename them and delete several at once. A public map stays up while its update waits for approval.",
    ],
  },
  {
    date: "2026-12-22",
    items: [
      "Phones: neobox no longer shows an empty page when your browser is a bit behind, for example on an iPhone before iOS 17.4 (thanks for the report, ___). In a match nothing covers the arena any more, full screen is one tap away, and End match has its name.",
      "Matches no longer freeze when your connection hiccups. The game could stand still for seconds at a time, sometimes until the match ended, while everyone else played on; now it switches to another connection within about half a second.",
      "After you die the view follows your next spawn, and spectators follow the players (thanks for the suggestion, ___). Off the stage, a bubble at the edge shows where you are, and Settings has a small stage map for it (thanks, Elemental).",
      "More sounds: hits, grabs, dashes, throws, turrets, checkpoints, capture points, round results, your last life, players joining and leaving, and new messages (thanks for the suggestion, ErolDede31).",
      "Jukebox: sound only, with nothing over the page or the game. Its controls open from the Jukebox button in the lobby or the match menu.",
      "Main menu: the next recording loads while the current one plays, so the picture no longer stands still between them (thanks for the report, Euzcom).",
      "Leaving a room and coming back no longer shows you twice in the player list (thanks for the report, ErolDede31).",
      "Practice: maps can be picked from the Library too. Team matches in quick play give the winners' experience to the winning team.",
      "Terms and Privacy are rewritten in plain words. When something of yours is removed, you are told why and how to appeal. Recordings on the main menu name only the player who made them.",
    ],
  },
  {
    date: "2026-12-04",
    items: [
      "Shape outlines: a shape can have an outline with its own colour and width, drawn in matches, replays and the map editor. Hitbox.io maps that use outlines now show them (thanks for the suggestion, Elemental).",
      "Map editor: set a shape's outline in the side panel, or for new shapes from the toolbar.",
      "Map editor: joints have Show line in game, which draws a spring, pivot or slider during play, and Connected to, which picks the ground or another body.",
      "Map editor: motor modes use Hitbox.io's names (Always in one direction, Alternating direction, Touch activated), and a spawn has three switches: used outside team modes, by red team, by blue team.",
      "Map editor: Ctrl+Space starts test play (Space alone still moves the view), and a selected open shape shows where its last side ends.",
      "Map editor on a phone held sideways: the toolbar stays on one row and the empty map's Box prompt sits clear of it.",
      "Pages stay still while they load: every page starts at the same height, text appears in the game's font from the start, and the menu, Library, Friends and Practice keep their place while your account and lists arrive.",
    ],
  },
  {
    date: "2026-12-01",
    items: [
      "Notifications: signed-in players can get messages from the neobox team, for example a question about a suggestion you sent. The bell at the top right of the main menu shows how many are new.",
      "Doctor (About, or neobox.aggressivecombo.com/doctor): checks what in your browser and device can change how the game plays, such as drawing without a graphics card, or game data falling back to WebSocket, and says what to do. Copy report adds it to a bug report.",
      "The Bug and Suggest buttons at the top are bigger.",
      "Piles of static shapes no longer slow the game down, even with a player standing on them: the physics keeps them from one frame to the next instead of rebuilding them.",
      "Map editor: the lag estimate is measured again for the faster physics: a map of up to 3000 static shapes now says no lag expected, and falling shapes have their own limits instead of counting double.",
      "Map editor: colour fields in the side panel show a square swatch.",
    ],
  },
  {
    date: "2026-11-30",
    items: [
      "Map editor: the two Scenery switches now say what they cover, the whole body or a single shape, and a shape's Z index reads Z index within body (thanks for the suggestion, whaleice).",
      "Map editor: new maps come with an arena, so players no longer fall out the moment test play starts; a red line marks where players fall out.",
      "Maps with turrets no longer stop test play or matches.",
      "Overlapping static shapes no longer slow the game down (1000 of them piled on one spot used to drop test play to about 5 frames a second).",
      "Map editor: the lag estimate under the canvas is now measured in the browser on slow and typical devices, and dynamic shapes count double. A map of 1000 static shapes now says it may lag on the weakest devices.",
      "Map editor: the bottom toolbar's icons are visible in the dark theme.",
      "Map editor: undo keeps your selection, held arrow keys undo as one step, Ctrl+click adds to the selection, polygon corners can be dragged while editing inside a body, and pieces of a split polygon stay joined.",
      "Map editor: fields that do nothing for the selected body or joint are greyed out, and Turret bullet shape is a list (Round, Rocket, Capsule).",
      "Map editor: the map name and library link survive a page reload, Save uses the name on screen, and a pasted or unreadable map code gives a clear message.",
    ],
  },
  {
    date: "2026-11-29",
    items: [
      "Chat: the limit on repeating a message also catches small changes such as extra letters, punctuation or one swapped character (mango, mangoo, mango1), so a line can't be spammed by tweaking it (thanks for the report, whaleice).",
    ],
  },
  {
    date: "2026-11-28",
    items: [
      "Hitbox.io map search: browse Hot, Top rated, Newest and Picks or search by map name and author, then click any map to import it straight into your room, the map editor or Practice. Also available under the Hitbox.io tab in the Library.",
      "Lobby: removed the Fastest Times button from the room's map panel (Fastest Times stay on each map in the Library).",
      "Server status page at /status (also linked from About) and a proper 404 page for unknown addresses.",
    ],
  },
  {
    date: "2026-11-27",
    items: [
      "Invite links: guests choose their name before joining a room from a link.",
      "Swear filter: off by default. Turn it on in Settings to hide swearing on your screen.",
      "Reports: new reasons, including illegal content, and a player reported by three different people in the same room is muted there.",
      "YouTube: the jukebox and video thumbnails load only after you choose Allow YouTube (in the jukebox or in Settings).",
      "New Terms page, a clearer Privacy page, and Download my data on the Account screen.",
    ],
  },
  {
    date: "2026-11-26",
    items: [
      "Phones and tablets: the main menu's buttons and the Bug and Suggest buttons are bigger and easier to tap (thanks for the suggestion, whaleice).",
      "Connection drops: if your connection drops, your seat is held for 60 seconds again so you can rejoin; closing the tab still leaves the room straight away.",
      "Sound: effects play from the centre, without random pitch changes, jumps are softer, and the rocket hum no longer keeps playing over the menu.",
      "Lobby: less repeated information and no duplicate controls; the host's End match button is back.",
      "Map editor: pasted shapes keep their rotation, and pasting into another map no longer attaches joints to the wrong objects.",
      "Account: the Account screen stays open when room updates arrive and when you sign in or out.",
    ],
  },
  {
    date: "2026-11-24",
    items: [
      "Bug reports & suggestions: click Bug or Suggest in the top bar at any time to report issues or share ideas directly from the game.",
      "In-game Jukebox: open Menu → Jukebox or use /play, /pause, /resume and /stop in chat to control music during a match, or click Play right on a chat song suggestion.",
      "Map editor: selecting multiple objects or shapes now lets you bulk-edit their shared properties and colours at once instead of only merging.",
      "Endless teams: maps without objectives now show Endless teams cleanly instead of displaying a misleading objective limit.",
      "Lobby settings: scrolling or tweaking Settings while in a room lobby no longer closes the Settings screen when room updates arrive.",
      "Updates: opening the site fresh after a new release no longer triggers a false \"new version\" banner when you are already on the latest build.",
    ],
  },
  {
    date: "2026-11-23",
    items: [
      "Main menu: the replay showcase is larger on widescreen displays and cycles infinitely between replays with a smooth sliding transition.",
      "Match HUD: lives, scores and objectives now live inside one slim top bar instead of floating over the arena, with each player's remaining lives shown cleanly at the top.",
      "Advanced stats (F3): added a compact live FPS and ping graph over time.",
      "Sound effects: refreshed gameplay and interface sounds with distinct effects for each action, including menu wheel scrolling and pitch-tracked sliders.",
      "Map editor and library: added Cut, Copy and Paste (Ctrl+X / Ctrl+C / Ctrl+V) in the editor, Delete buttons for your own maps in the library and editor, properly framed map previews, and fair play-count tracking.",
      "Chat and Jukebox: keyboard copy and paste now work directly in chat, space-only chat lines are allowed, and the Jukebox plays audio-only with no popup unless you enable the popup in Sound settings.",
      "Performance, connections and polish: fixed matches locking to 30 FPS on smooth displays, reduced unnecessary WebRTC fallbacks, matched room flags to server regions, and fixed initial page scrollbars and layout shifts.",
    ],
  },
  {
    date: "2026-11-22",
    items: [
      "Capturing the flag now ends the round, and the match ends when a team reaches the objective limit.",
      "Quick play no longer picks team-only maps for free-for-all modes.",
      "Everyone's stamina bar shows on their name, not only yours.",
      "The camera follows you at the normal size instead of zooming out to keep other players in view.",
      "Training hall: landing on a dummy completes that lesson.",
      "Phones: hold Jump to jump again once your air jump is ready, and the stick steers in eight directions without flicking between them.",
      "Jukebox: music only by default; Show video turns the video on.",
      "Sounds and music are evened out, so no effect is much louder or quieter than the others.",
      "The lobby fits your window: new chat messages and More settings no longer push things around.",
      "When a new version is out, the game tells you and reloads on the menu, so you never join a room on an old version.",
    ],
  },
  {
    date: "2026-11-21",
    items: [
      "neobox is out: a free browser game inspired by Hitbox.io. Play straight away as a guest, or sign up to keep your level, friends and maps.",
      "Quick play has two modes: Last One Standing (up to 4 players, first to 2 round wins) and Team Battle (up to 8 players in two teams, each with a shared pool of 50 lives).",
      "Custom rooms: the host picks the map and rules, can lock teams, kick or ban players, move players between teams and hand over host. Vote on the room's map.",
      "Jukebox: the room host can play YouTube videos for everyone. Suggest one by pasting its link in chat.",
      "Map editor and library: make maps (race checkpoints included), publish them, browse new, hot, top and most-played maps and vote on them. Rooms in record mode keep each map's Fastest Times.",
      "Training hall teaches the moves. Practice lets you play offline on any built-in or pasted map.",
      "Earn XP and levels by finishing games. Open a player's profile from the room or your friends list, see which room your friends are in, and watch replays of your matches.",
      "Phones and tablets: touch controls in landscape, with a Control size slider and a Left-handed layout (Settings, Touch). Add neobox to your home screen to play it like an app.",
      "Settings: light or dark theme, your player colour, music and sound, and a profanity filter.",
    ],
  },
];

function readSeen(): number {
  try {
    const n = Number(local.getItem(NEWS_SEEN_KEY));
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

function writeSeen(count: number): void {
  try {
    local.setItem(NEWS_SEEN_KEY, String(count));
  } catch {
    // Storage blocked (private mode, quota): the news shows as unread next time.
  }
}

// The entries' dates are calendar days, so they are written out in UTC: no zone moves them a day.
const longDate = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

/** True while entries exist that the player has not opened the news for. */
export function hasUnreadNews(): boolean {
  return readSeen() < NEWS.length;
}

/** Open the news modal (marks it read). Returns a function that closes it; calling it again does nothing. */
export function openNews(): () => void {
  writeSeen(NEWS.length);
  let index = 0;
  const list = h("div", { class: "news-body", role: "region", tabindex: "0", autofocus: true, "aria-label": "Update news" });
  const pages = NEWS.map((entry) =>
    h(
      "div",
      { class: "news-page" },
      h("time", { class: "news-date", datetime: entry.date }, longDate.format(new Date(entry.date))),
      h("ul", { class: "news-list boxed-list" }, entry.items.map((text) => h("li", null, text))),
    ),
  );
  list.replaceChildren(...pages);
  const counter = h("span", { class: "news-count", "aria-live": "polite" });
  // Newest first, so paging forward reads older news: the buttons say which way they go.
  const newer = h("button", { type: "button", "aria-label": "Newer news", onclick: () => show(index - 1) }, icon("arrow-left", 18), h("span", null, "Newer"));
  const older = h("button", { type: "button", "aria-label": "Older news", onclick: () => show(index + 1) }, h("span", null, "Older"), icon("arrow-right", 18));
  const done = h("button", { type: "button", onclick: () => close() }, "Close");

  function show(i: number): void {
    index = Math.min(NEWS.length - 1, Math.max(0, i));
    pages.forEach((page, n) => page.classList.toggle("is-active", n === index));
    list.scrollTop = 0;
    counter.textContent = `${index + 1} of ${NEWS.length}`;
    newer.disabled = index === 0;
    older.disabled = index === NEWS.length - 1;
    // a button that is off would drop the focus on the page
    if (document.activeElement?.matches(":disabled")) list.focus();
  }

  /** Left and Right turn to a newer or older entry, Up and Down scroll it, wherever the focus is: also when a click left it nowhere. */
  function onKey(e: KeyboardEvent): void {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      show(index + (e.key === "ArrowRight" ? 1 : -1));
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      // the browser scrolls what has the focus
      list.focus();
    }
  }

  show(0);
  document.addEventListener("keydown", onKey);
  const { dialog, close } = openModal({
    title: "Update news",
    body: [list],
    actions: [h("div", { class: "news-pager" }, newer, counter, older), done],
    onclose: () => document.removeEventListener("keydown", onKey),
  });
  dialog.classList.add("news-modal");
  return () => close();
}

