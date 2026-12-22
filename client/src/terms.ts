// Terms of use: plain data, rendered by ui/screens/terms.ts. Keep the moderation text in step with
// crates/server (chat filters, reports, auto-mute) and the admin actions in crates/server/src/admin.rs. The screen turns
// web addresses in the text into links.

import { OPERATOR_NAME, PRIVACY_CONTACT, type LegalSection } from "./privacy";

export const TERMS_UPDATED = "2026-12-22";

export const TERMS_SECTIONS: LegalSection[] = [
  {
    heading: "Who runs neobox",
    paragraphs: [
      `neobox is run by ${OPERATOR_NAME}, a private individual. The contact address is ${PRIVACY_CONTACT}. That address is also the single point of contact for authorities and users under the Digital Services Act (DSA). You can write in English or in any official language of the EU; we may use a translation tool.`,
    ],
  },
  {
    heading: "Accounts",
    paragraphs: [
      "You can play as a guest. To keep your level, friends and maps, create an account. By creating an account you agree to these Terms.",
      "You are responsible for what happens on your account, and you must keep your password secret. You may not sign in to someone else's account, or choose a name that impersonates another player.",
    ],
  },
  {
    heading: "Rules for using neobox",
    paragraphs: [
      "You must not publish illegal content; harass, threaten or spread hate; spam; cheat or exploit bugs; or publish maps, names, block drawings or descriptions with illegal, sexual or hateful content.",
    ],
  },
  {
    heading: "Moderation",
    paragraphs: [
      "The server refuses a chat message when the same or nearly the same text is sent a third time within 30 seconds. Chat words are not filtered on the server; players can turn on a swear filter for their own screen in Settings. Players can report others. When three different players report the same player in one room within 10 minutes, that player is muted in that room.",
      "Room hosts can mute, kick and ban players from their room.",
      "The operator reviews reports and can reject or remove maps, clips and block drawings, stop an account from drawing, rename accounts, suspend accounts for a set time or permanently, and ban IP addresses for up to one year. The operator deletes an account when its owner asks or the law requires it.",
      "New public maps and changes to them are listed only after the operator approves them. The mute and spam limits are automatic; a person takes every other decision.",
    ],
  },
  {
    heading: "Reasons for decisions",
    paragraphs: [
      "When we reject or remove a map, remove a clip or a drawing, stop an account from drawing, rename an account or suspend it, we tell you what was decided, for how long and why, in a notification or when you sign in.",
    ],
  },
  {
    heading: "Appeals",
    paragraphs: [
      `To appeal a decision, write to ${PRIVACY_CONTACT} with your account name and the decision you are appealing. We reply without undue delay. You can also go to court.`,
    ],
  },
  {
    heading: "Reporting illegal content",
    paragraphs: [
      `Report illegal content with the in-game report (category "Illegal content") or by email to ${PRIVACY_CONTACT}. The operator sees illegal-content reports first.`,
      "In an email, say where the content is (room code, map name or link, player name), why you believe it is illegal, and your name and email address, and confirm that your report is accurate and made in good faith. If you give an email address, you get a confirmation and a note of the decision.",
      "The in-game report does not ask for your email address. If you want a reply, send the notice by email.",
      "Where content suggests a threat to someone's life or safety, the operator informs the police.",
    ],
  },
  {
    heading: "Your content",
    paragraphs: [
      "Maps, names, block drawings, clips and chat that you publish remain yours. You give the operator a non-exclusive, free licence to store, copy and show them within neobox, and to let other players play and view them there. Other players can see what you publish.",
      "Publish only what you made or have the right to share. Publish someone else's map, for example from Hitbox.io, only with the maker's permission, and name the maker in the description.",
    ],
  },
  {
    heading: "Copyright",
    paragraphs: [
      `If something on neobox infringes your copyright, write to ${PRIVACY_CONTACT} with the work, where it appears on neobox, and how to reach you. The operator removes infringing content once it is confirmed.`,
      "If you made a map that neobox includes and want it removed, write to us and we remove it.",
    ],
  },
  {
    heading: "Availability",
    paragraphs: [
      "neobox is free and provided as it is. It can change or stop. To the extent the law allows, the operator gives no warranty and is not liable for losses from using neobox, except for damage caused intentionally or by gross negligence, injury to life, body or health, and wherever the law does not allow a limit.",
    ],
  },
  {
    heading: "Ending your use",
    paragraphs: [
      "You can stop playing and delete your account at any time. If your account is suspended, write to us to have it deleted. The operator can suspend accounts that break these Terms, for a set time or permanently.",
    ],
  },
  {
    heading: "Open source",
    paragraphs: [
      "neobox's code is free software under the GNU Affero General Public License v3. The About screen links the source, the licence and the licences of the third-party work neobox uses.",
    ],
  },
  {
    heading: "YouTube",
    paragraphs: [
      "The jukebox uses YouTube API Services. By playing videos in neobox you agree to be bound by the YouTube Terms of Service: https://www.youtube.com/t/terms.",
    ],
  },
  {
    heading: "Changes",
    paragraphs: ["We may update these Terms. The date at the top shows the last change. We announce significant changes in the News on the main menu before they apply."],
  },
];
