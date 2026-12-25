// Privacy notice content. Plain data: the screen that shows it renders these strings.
// Keep it in step with what the server stores and deletes (crates/store, crates/server). The screen turns web addresses
// in the text into links.

import { STORAGE_KEYS, type StorageKey } from "./storage-keys";

export interface LegalSection {
  heading: string;
  paragraphs: string[];
}

/** The controller: the operator, a private individual. */
export const OPERATOR_NAME = "aggressivecombo";
export const PRIVACY_UPDATED = "2026-12-25";
// The operator's mailbox: GDPR contact and the Digital Services Act single point of contact.
export const PRIVACY_CONTACT = "neobox@aggressivecombo.com";

/** The purposes of the keys kept in one storage area, as "a, b and c". Raw key names are never shown. */
function describe(scope: StorageKey["scope"]): string {
  const items = STORAGE_KEYS.filter((k) => k.scope === scope).map((k) => k.purpose);
  const last = items.pop() ?? "";
  return items.length > 0 ? `${items.join(", ")} and ${last}` : last;
}

export const PRIVACY_SECTIONS: LegalSection[] = [
  {
    heading: "Who runs neobox",
    paragraphs: [
      "neobox is a free physics platform-fighter, an independent fan project. It has no advertising and no analytics.",
      `The operator is ${OPERATOR_NAME}, a private individual. The operator is the controller of your personal data under the GDPR.`,
    ],
  },
  {
    heading: "Legal basis",
    paragraphs: [
      "To run accounts, rooms, friends, clips and the map library, we process data to provide the service you ask for (GDPR Art. 6(1)(b)). To keep the server secure, handle abuse, keep backups, answer messages and show flags and distances, we rely on our legitimate interest in a safe, working game (Art. 6(1)(f)); you can object to this. To handle notices of illegal content, we follow a legal duty (Art. 6(1)(c)). You need a name and password only for an account; you can play as a guest without one.",
      "Playing YouTube videos is based on your consent (Art. 6(1)(a)). You can withdraw it at any time by turning off Allow YouTube in Settings.",
    ],
  },
  {
    heading: "What an account stores",
    paragraphs: [
      "An account stores its name, a password hash (argon2id; your password is never stored), the creation date, your XP and level, your totals (games, wins, rounds won, kills, deaths, time played), a role badge if you have one, your settings (including accessibility choices), friends and friend requests, the players you have blocked, favourites, votes and maps, messages we send you in the game, and any suspension with its reason. The game never asks for an email address or real name.",
      "For each of your maps, up to 10 earlier versions are kept, so you can get them back. Each map also has a random key: the link to an unlisted map carries it, and whoever has the link can see the map.",
      "Your profile is public: name, role, level, XP, join date, totals, colour, number of friends, published maps and records. Your fastest times are public with their dates. Clips are public and show the names of the player who recorded them and of everyone who plays in them.",
      "Friends you have accepted can also see whether you are online and which room you are in, with its name and code.",
      "You can block a player. Their friend requests then do not reach you, and they are not told. A request they send while blocked is stored until they cancel it, you unblock them or either account is deleted.",
    ],
  },
  {
    heading: "Sessions and cookies",
    paragraphs: [
      "Signing in sets a session cookie, nb_session. It is HttpOnly and SameSite=Lax and is used only to keep you signed in. With Stay signed in ticked it lasts 30 days; otherwise it ends when you close the browser. The server extends a session that you use in its last 15 days, but the cookie is set only at sign-in, so with Stay signed in ticked you sign in again after 30 days.",
      "Signing in, creating an account, changing your password or opening the game while signed in also sets nb_known, a random value by which your account knows this browser again: while someone is guessing your password, only such a browser may still try to sign in. It lasts 180 days, is HttpOnly and SameSite=Lax, and is sent only to the account pages of the server's API. With your account the server stores its SHA-256 digest and the time, for the 10 latest browsers, and forgets the other browsers when your password changes.",
      "The server stores only a SHA-256 digest of each session token and keeps at most 20 sessions per account. Operators who use the admin page get a separate admin cookie, neobox_admin, which is HttpOnly, SameSite=Strict and limited to the /admin path. No other cookies are set.",
    ],
  },
  {
    heading: "Data kept in your browser",
    paragraphs: [
      `localStorage on your device holds ${describe("local")}. Signed-in settings are also synced to the server.`,
      "Your browser makes the random key itself. The game sends it to the server when it connects. The server keeps only a digest of it, in memory, with your seat in a room and with a mute or ban from that room. It is not logged, not stored in the database and not shown to anyone.",
      `IndexedDB on your device holds ${describe("indexedDB")}.`,
      `sessionStorage holds ${describe("session")}. Each tab has its own. It is cleared when the tab closes. Clearing site data removes everything listed here.`,
      "The browser also keeps an offline copy of the game's files. It holds no personal data and is replaced with each update.",
    ],
  },
  {
    heading: "IP addresses, logs and location",
    paragraphs: [
      "The server sees the IP address of every connection. It uses IP addresses to limit simultaneous connections, to rate-limit sign-in attempts and uploads, and to enforce bans. An IP ban stores the address and the reason. A suspension stores the account and the reason. A host's ban or mute from a room holds your IP address, your account and the digest of your browser's random key. It is kept in memory until the host lifts it or the room closes.",
      "Live IP addresses of players in rooms are kept in server memory only and are lost on restart. The admin view shows them.",
      "Server logs, such as joins, admin logins and message-flood disconnects, include IP addresses. They are kept for 14 days in the server's system journal. The admin log view keeps the latest 4000 lines in memory.",
      "Database backups are kept for 14 days on the server, and the newest 30 copies are kept on the operator's own computer.",
      "The server looks up IP addresses in its own copy of the DB-IP City Lite database to show a flag and an approximate distance. No address is sent to a third party. Room lists show the country of the game server, or of the host if the server has no region set, and your approximate distance from that server; your own country is sent to your browser.",
    ],
  },
  {
    heading: "Chat, reports and moderation",
    paragraphs: [
      "Chat messages are kept only in server memory, for the room they were sent in. They are not written to logs or to the database, except the lines copied into a report.",
      "Automatic filters on the server refuse repeated chat spam. Chat words are not filtered on the server; a swear filter that a player turns on in Settings only masks words on that player's own screen. If three different players report the same player in the same room within 10 minutes, that player is muted in that room.",
      "A report stores each player's name, their account id if they are signed in, and their IP address, for both the reporter and the reported player, together with up to 30 recent chat lines from that room as evidence. Feedback you send is stored with your name, account link and IP address.",
      "A report also stores its category and text, the room and the map. Feedback also stores what you wrote, the screen, room and map you were on, your graphics mode, window size and game version.",
      "Reports and feedback are deleted 180 days after they were created. Their IP addresses are cleared after 30 days.",
    ],
  },
  {
    heading: "Third parties and hosting",
    paragraphs: [
      "Hosting: neobox runs on a Vultr server (Vultr Holdings LLC, USA) in Chicago, USA. Your data is therefore transferred to the United States, a country outside the EU. The operator relies on the standard contractual clauses offered by the provider. Write to us for a copy of the clauses. DNS is served by Cloudflare (DNS only, not proxied).",
      "YouTube: the jukebox uses YouTube API Services, provided by Google. Nothing loads from YouTube until you turn on Allow YouTube. After that, your browser loads the player from www.youtube.com and www.youtube-nocookie.com and thumbnails from i.ytimg.com. Google receives your IP address, may store cookies and may process data in the United States. Google's privacy policy: https://policies.google.com/privacy. When a YouTube link is posted, the server asks YouTube's oEmbed service for the video's title, sending only the video id.",
      `Email: messages to ${PRIVACY_CONTACT} are stored on the same server in Chicago. Replies are sent through Resend (Plus Five Five, Inc., USA), which receives your address and the reply and keeps them for 30 days, under standard contractual clauses and the EU-U.S. Data Privacy Framework. We keep messages only as long as needed to handle the matter. Mail backups are kept as long as database backups.`,
      "Hitbox.io map search: when you browse or search the Hitbox.io tab, the neobox server queries Hitbox.io's public map endpoints on your behalf, sending only your search query, whether it searches map names, authors or both, the sort order and the page offset. Your browser does not contact Hitbox.io and your IP address and account are not sent to it.",
      "Regional game servers run by the operator receive a signed ticket with your account id, name and XP when you join, and they can see your IP address. Apart from YouTube, the browser loads nothing from outside services.",
    ],
  },
  {
    heading: "Children",
    paragraphs: [
      "neobox has no age limit and collects no more data from children than from anyone else (no email, no real name).",
      "YouTube is opt-in. If you're under 16, ask a parent or guardian before turning it on.",
      `A parent can ask for a child's account to be deleted by writing to ${PRIVACY_CONTACT}.`,
    ],
  },
  {
    heading: "Retention and deletion",
    paragraphs: [
      "Account data is kept until you delete it. Under Delete account, enter your password to remove your account, its sessions, friendships and friend requests, your block list and your entry on other players' block lists, votes, favourites, settings, your maps with their votes and plays, your clips, your fastest times, your XP grants and the record of the browsers you signed in with.",
      "When you delete your account, your name, IP address and account link are cleared from the feedback you wrote and the reports you filed, so only the text stays. In clips that other players recorded, your name is replaced with \"Deleted player\". Reports about you are kept until the limits below.",
      "Retention limits: server logs 14 days; reports and feedback 180 days after creation, with their IP addresses cleared after 30 days; the record of a browser 180 days after it was made or you last signed in there; expired suspensions and IP bans 180 days after they end; database backups 14 days on the server and the newest 30 copies on the operator's own computer. Chat and live IP addresses exist only in memory and are lost on restart.",
      "A permanent suspension is kept while it is in force. IP bans last at most one year. Deleted data can remain in backups until they are replaced by newer ones.",
      "The server keeps at most 500 clips. When it is full, a new clip takes the place of the oldest clip of whoever has the most, all guests counting as one.",
    ],
  },
  {
    heading: "Your rights and contact",
    paragraphs: [
      "Under the GDPR you can ask for access to your data, correction, erasure, restriction of processing, objection to processing, and a copy of your data in a portable form. Signed-in players can download a JSON copy of the data stored about their account with the Download my data button under Account on the Profile page (the same file is served at /api/account/export). It leaves out your sign-in sessions, the recordings of your clips (the clips themselves are listed) and friend requests from players you have blocked; write to us for those. Write to us for reports about you, or if your account is suspended and you want your data or want it deleted. Requests are answered without undue delay and within one month.",
      "You can complain to a data protection authority, in particular in the EU country where you live, work, or where you think your data was misused.",
      `To use these rights or ask a question, write to ${PRIVACY_CONTACT}.`,
    ],
  },
];

