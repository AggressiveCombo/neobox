// Inventory rows for the match HUD, its menu, chat, input, offline, phone and editor screens. Each scenario names
// the rows it proves in `inv`; every check asserts a row's "shows" column, with role/name locators where they exist.

import { allowYouTube, answerInvite, builtinMaps, button, createRoom, DIST_DIR, dismissRotateGate, editorReady, joinByInvite, matchWithGuest, menuName, navTo, playFromMenu, probeChanges, roomTitle, signedIn, sleep, startMatch, startServer, uniqueName, waitForPixels, waitQuiet, waitStable } from "./lib.mjs";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};

/** The match menu chip and its panel (#hud-menu). */
const menuBtn = (page) => page.locator(".hud-menu-btn");
const menuPanel = (page) => page.locator("#hud-menu");
const menuItem = (page, name) => menuPanel(page).getByRole("button", { name, exact: true });

async function openMenu(page) {
  if (await menuPanel(page).isHidden()) await menuBtn(page).click();
  await menuPanel(page).waitFor({ state: "visible" });
}

async function closeMenu(page) {
  await page.keyboard.press("Escape");
  await menuPanel(page).waitFor({ state: "hidden" });
}

/** hud-main, hud-menu and its items (volume, mute, fullscreen, controls), F3 stats, Tab scoreboard, host End match. */
async function matchHudMenu(s) {
  const { host, guest } = await matchWithGuest(s, { clipboard: true });
  const { page } = host;

  // hud-main: the match HUD is up on the host, with the Leave chip.
  await page.locator(".hud-root").waitFor({ state: "visible" });
  check(await page.locator(".hud-leave").isVisible(), "host has no Leave chip in the match HUD");

  // hud-menu: the chip opens the panel and reports it with aria-expanded.
  await openMenu(page);
  check((await menuBtn(page).getAttribute("aria-expanded")) === "true", "menu chip is not aria-expanded while open");

  // hud-menu (Volume): the slider keeps its value across a reopen.
  const volume = menuPanel(page).getByRole("slider", { name: "Volume", exact: true });
  await volume.fill("40");
  await closeMenu(page);
  await openMenu(page);
  check((await volume.inputValue()) === "40", `volume did not survive a reopen (${await volume.inputValue()})`);

  // hud-menu (Mute music): the label flips and back, and the match's own track stops and starts again.
  await page.evaluate(() => {
    window.__tracks = [];
    for (const what of ["play", "pause"]) {
      const real = HTMLMediaElement.prototype[what];
      HTMLMediaElement.prototype[what] = function () {
        window.__tracks.push(`${what} ${new URL(this.src).pathname}`);
        return real.call(this);
      };
    }
  });
  const track = (what) => page.waitForFunction((want) => window.__tracks.some((t) => t.startsWith(want)), `${what} /music/match-`);
  await menuItem(page, "Mute music").click();
  await menuItem(page, "Unmute music").waitFor({ state: "visible" });
  await track("pause");
  await menuItem(page, "Unmute music").click();
  await menuItem(page, "Mute music").waitFor({ state: "visible" });
  await track("play");

  // hud-menu (Fullscreen): the item shows where the browser allows fullscreen, and flips to Exit fullscreen.
  const fullscreen = menuItem(page, "Fullscreen");
  check(await fullscreen.isVisible(), "Fullscreen item is hidden although fullscreen is enabled");
  await fullscreen.click();
  await menuItem(page, "Exit fullscreen").waitFor({ state: "visible" });
  await menuItem(page, "Exit fullscreen").click();
  await menuItem(page, "Fullscreen").waitFor({ state: "visible" });

  // hud-menu: Escape closes it and returns focus to the chip.
  await closeMenu(page);
  check((await menuBtn(page).getAttribute("aria-expanded")) === "false", "menu chip still aria-expanded after Escape");

  // hud-menu (Change controls): opens the settings screen; Back returns to the match.
  await openMenu(page);
  await menuItem(page, "Change controls").click();
  await button(page, "Back").first().waitFor({ state: "visible" });
  await button(page, "Back").first().click();
  await page.locator(".hud-root").waitFor({ state: "visible" });

  // hud-stats: F3 toggles the stats panel (Transport row shows).
  await page.keyboard.press("F3");
  await page.locator(".hud-stats").waitFor({ state: "visible" });
  check(await page.locator(".hud-stats").getByText("Transport", { exact: true }).isVisible(), "stats panel has no Transport row");
  await page.keyboard.press("F3");
  await page.locator(".hud-stats").waitFor({ state: "hidden" });

  // hud-scores: holding Tab shows the scoreboard, releasing hides it.
  await page.keyboard.down("Tab");
  await page.locator(".hud-scores").waitFor({ state: "visible" });
  await page.keyboard.up("Tab");
  await page.locator(".hud-scores").waitFor({ state: "hidden" });

  // hud-end (host End match): the confirm dialog ends the match for everyone in the room.
  await page.locator(".hud-end").click();
  const dialog = page.getByRole("alertdialog").filter({ hasText: "End the match?" });
  await dialog.waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "End match", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await page.locator(".hud-leave").waitFor({ state: "hidden" });
  await guest.page.locator(".hud-leave").waitFor({ state: "hidden" });
  return "host HUD, menu items, stats, scores and End match all checked";
}

/** hud-menu (Show lobby): the menu's lobby item leaves the match HUD for the room screen. */
async function matchMenuLobby(s) {
  const { host, roomName } = await matchWithGuest(s, { clipboard: true });
  const { page } = host;
  await openMenu(page);
  await menuItem(page, "Show lobby").click();
  await roomTitle(page, roomName).waitFor({ state: "visible" });
  return "Show lobby opened the room screen";
}

/** hud-leave: the Leave chip leaves at once, with no confirm, and the Browse rooms list shows. */
async function matchLeave(s) {
  const { guest } = await matchWithGuest(s, { clipboard: true });
  const { page } = guest;
  await page.locator(".hud-leave").click();
  await page.getByRole("heading", { name: "Browse rooms", exact: true }).waitFor({ state: "visible" });
  check((await page.getByRole("alertdialog").count()) === 0, "Leave opened a confirm dialog");
  await page.locator(".hud-leave").waitFor({ state: "hidden" });
  return "Leave went straight to Browse rooms";
}

/** Back mid-match asks before it leaves, from the game and from the lobby shown over it; Cancel stays. */
async function matchBackAsks(s) {
  const { host, roomName } = await matchWithGuest(s, { clipboard: true });
  const { page } = host;
  const ask = page.getByRole("alertdialog", { name: "Leave the match?", exact: true });
  const askAndStay = async (from) => {
    await page.goBack();
    await ask.waitFor({ state: "visible" });
    await ask.getByRole("button", { name: "Cancel", exact: true }).click();
    await ask.waitFor({ state: "detached" });
    check(await from.isVisible(), "Cancel did not stay on the screen Back was pressed on");
  };

  await askAndStay(page.locator(".hud-root"));
  await openMenu(page);
  await menuItem(page, "Show lobby").click();
  await roomTitle(page, roomName).waitFor({ state: "visible" });
  await askAndStay(roomTitle(page, roomName));

  await page.goBack();
  await ask.getByRole("button", { name: "Leave", exact: true }).click();
  await page.getByRole("heading", { name: "Browse rooms", exact: true }).waitFor({ state: "visible" });
  return "Back asked from the game and from the lobby; Leave left the room";
}

/** Chat rows: Enter opens and focuses the box, Enter sends to both players, ArrowUp recalls, Escape closes, the length cap, and another player's typing line. */
async function matchChat(s) {
  const { host, guest, guestName } = await matchWithGuest(s, { clipboard: true });
  const hp = host.page;
  const gp = guest.page;
  const input = (p) => p.getByLabel("Chat message", { exact: true });
  const form = (p) => p.locator(".hud-chat-form");
  const log = (p) => p.locator(".hud-chat-log");

  // chat-open-enter: Enter with nothing focused opens the box and focuses it.
  await hp.locator(".hud-root").waitFor({ state: "visible" });
  await hp.keyboard.press("Enter");
  await input(hp).waitFor({ state: "visible" });
  check((await input(hp).getAttribute("placeholder")) === "Press Enter to send a message", "chat placeholder is not the keyboard hint");
  check(await input(hp).evaluate((el) => el === document.activeElement), "chat box is not focused after Enter");

  // chat-send: Enter sends the line to both players and closes the box.
  await hp.keyboard.type("hello there");
  await hp.keyboard.press("Enter");
  await form(hp).waitFor({ state: "hidden" });
  await log(hp).getByText("hello there").waitFor({ state: "visible" });
  await log(gp).getByText("hello there").waitFor({ state: "visible" });

  // chat-history: Enter then ArrowUp recalls the last own line.
  await hp.keyboard.press("Enter");
  await input(hp).waitFor({ state: "visible" });
  await input(hp).press("ArrowUp");
  check((await input(hp).inputValue()) === "hello there", "ArrowUp did not recall the last line");

  // chat-close: Escape closes the box without sending and clears it.
  await input(hp).press("Escape");
  await form(hp).waitFor({ state: "hidden" });
  check((await log(hp).getByText("hello there").count()) === 1, "Escape sent or duplicated the recalled line");

  // chat-escape-menu: with chat closed, Escape opens the match menu (not chat); a second Escape closes it.
  await hp.keyboard.press("Escape");
  await hp.locator("#hud-menu").waitFor({ state: "visible" });
  await hp.keyboard.press("Escape");
  await hp.locator("#hud-menu").waitFor({ state: "hidden" });

  // chat-length: the box stops at the protocol's cap.
  await hp.keyboard.press("Enter");
  const max = Number(await input(hp).getAttribute("maxlength"));
  check(max > 0, "chat box has no maxlength");
  await input(hp).fill("x".repeat(max + 50));
  check((await input(hp).inputValue()).length <= max, `chat box accepted more than ${max} characters`);
  await input(hp).press("Escape");
  await form(hp).waitFor({ state: "hidden" });

  // hud-typing: another player's open box shows "<name> is typing…" to the room.
  await gp.keyboard.press("Enter");
  await input(gp).waitFor({ state: "visible" });
  await gp.keyboard.type("typing now");
  await hp.locator(".hud-typing").filter({ hasText: guestName }).waitFor({ state: "visible" });
  check(((await hp.locator(".hud-typing").textContent()) ?? "").includes("typing"), "typing line lacks the word typing");
  await gp.keyboard.press("Enter");
  await hp.locator(".hud-chat-line").filter({ hasText: "typing now" }).waitFor();
  check(await hp.locator(".hud-typing").isHidden(), "the typing line stays after the line is sent");
  return "chat open, send, recall, close, length cap and typing line checked";
}

/** Sends `text` in the page's chat box, which is open. */
async function say(page, text) {
  const box = page.getByLabel("Chat message", { exact: true });
  await box.fill(text);
  await box.press("Enter");
}

/** Hue (0 to 360) and WCAG relative luminance of an [r, g, b] colour. */
function hueAndLight([r, g, b]) {
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  const sextant = max === r ? (g - b) / d : max === g ? 2 + (b - r) / d : 4 + (r - g) / d;
  const [lr, lg, lb] = [r, g, b].map((c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
  return { hue: d === 0 ? 0 : (sextant * 60 + 360) % 360, light: 0.2126 * lr + 0.7152 * lg + 0.0722 * lb };
}

/**
 * chat-name-colour: every line's name has its player's own colour, and the team's while the mode has teams: the links, a
 * guest's name, both kinds of suggestion, and the lines of players who left.
 */
async function matchChatColours(s) {
  const host = await s.open("host", { name: uniqueName("host") });
  const { page } = host;
  const roomName = uniqueName("room");
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  const pal = await signedIn(s, "pal");
  await joinByInvite(pal, s.base, code, roomName);
  const gone = await s.open("gone", { name: uniqueName("gone") });
  await joinByInvite(gone, s.base, code, roomName);
  await say(page, "from the host");
  await say(pal.page, "from the pal");
  await say(gone.page, "from who left");
  await button(pal.page, "Suggest a map").click();
  await pal.page.getByRole("dialog", { name: "Suggest a map", exact: true }).locator('.room-map-list button[aria-pressed="false"]').first().click();
  await say(pal.page, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  const lobby = page.locator(".room-chat-line");
  await lobby.filter({ hasText: "from who left" }).waitFor({ state: "attached" });
  await lobby.filter({ hasText: "suggests" }).nth(1).waitFor({ state: "attached" });

  /** The colour a player picked, as their avatar in the lobby shows it. */
  const own = (name) =>
    page
      .locator("li.room-player")
      .filter({ hasText: name })
      .locator(".avatar")
      .evaluate((el) => el.style.getPropertyValue("--avatar").match(/[0-9a-f]{2}/g).map((x) => parseInt(x, 16)));
  const names = await Promise.all([host, pal, gone].map((h) => h.page.evaluate(() => localStorage.getItem("neobox.name"))));
  names[1] = pal.userName;
  const colours = new Map();
  for (const name of names) colours.set(name, await own(name));

  const lines = page.locator(".hud-chat-line").filter({ has: page.locator(".hud-chat-name") });
  /** The name of every player's line in the match, its colour as drawn, and the text after it. */
  const drawn = () =>
    lines.evaluateAll((els) =>
      els.map((el) => {
        const name = el.querySelector(".hud-chat-name");
        return { name: name.textContent, text: el.textContent, link: name.matches("button"), rgb: getComputedStyle(name).color.match(/\d+/g).slice(0, 3).map(Number) };
      }),
    );
  /** Checks each line against `expected(name)`, an [r, g, b] whose hue it must have, at 4.5:1 on the lightest ground a line has. */
  const compare = async (when, expected) => {
    const all = await drawn();
    check(all.length >= 5, `${when}: ${all.length} lines have a name`);
    for (const { name, text, rgb } of all) {
      const [got, want] = [hueAndLight(rgb), hueAndLight(expected(name))];
      const off = Math.abs(((got.hue - want.hue + 540) % 360) - 180);
      check(off <= 4, `${when}: "${text}" has a name of rgb(${rgb}), and its player is rgb(${expected(name)})`);
      const ground = hueAndLight([0x23, 0x23, 0x23]).light;
      check((got.light + 0.05) / (ground + 0.05) >= 4.49, `${when}: rgb(${rgb}) does not reach 4.5:1 on the chat's ground`);
    }
    return all;
  };
  const play = async (others) => {
    await startMatch(host, others);
    await waitForPixels(host, "match canvas");
  };
  const end = async () => {
    await page.keyboard.press("Enter");
    await say(page, "/end");
    await page.locator(".hud-root").waitFor({ state: "detached" });
    // the server takes one line in 3 s
    await sleep(3500);
  };

  // no teams: everyone's own colour, also when they are gone
  await play([pal, gone]);
  const all = await compare("no teams", (name) => colours.get(name));
  check(all.filter((l) => l.link).every((l) => l.name === pal.userName) && all.filter((l) => l.link).length === 3, "the pal's three lines are the links");
  await gone.page.locator(".hud-leave").click();
  await page.locator(".hud-chat-line").filter({ hasText: `${names[2]} has left` }).waitFor({ state: "attached" });
  await compare("no teams, one left", (name) => colours.get(name));
  const link = lines.locator("button.hud-chat-name").last();
  const plain = await link.evaluate((el) => getComputedStyle(el).color);
  await link.hover();
  check((await link.evaluate((el) => getComputedStyle(el).color)) === plain, "the link changes its colour under the mouse");
  await end();

  // teams: the team's colour for whoever plays in one, also once they are gone
  await say(page, "/mode teamrounds");
  await page.locator(".room-mode-panel").getByText("Team rounds", { exact: true }).waitFor({ state: "visible" });
  await play([pal]);
  const teams = { red: [0xd4, 0x42, 0x34], blue: [0x34, 0x7b, 0xd4] };
  const isRed = ({ rgb: [r, , b] }) => r > b;
  const hostRed = isRed((await drawn()).find((l) => l.name === names[0]));
  const team = (name) => (name === names[2] ? colours.get(name) : teams[(name === names[0]) === hostRed ? "red" : "blue"]);
  await compare("teams", team);
  await pal.page.locator(".hud-leave").click();
  await page.locator(".hud-chat-line").filter({ hasText: `${pal.userName} has left` }).waitFor({ state: "attached" });
  await compare("teams, one left", team);
  await end();

  // and their own again without them
  await say(page, "/mode kills");
  await page.locator(".room-mode-panel").getByText("Kills", { exact: true }).waitFor({ state: "visible" });
  await play([]);
  await compare("no teams again", (name) => colours.get(name));
  return "own colours without teams, the team's with them, the same for links, guests, suggestions and players who left; 4.5:1";
}

/**
 * chat-scrollback and chat-profile: the wheel and Page Up reach the first line of a long chat, a name with an account
 * opens the profile, and none of it is input for the game, which goes on with the key the player holds.
 */
async function matchChatHistory(s) {
  withMaskHook(s);
  const host = await s.open("host", { name: uniqueName("host") });
  const { page } = host;
  const roomName = uniqueName("room");
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  const pal = await signedIn(s, "pal");
  await joinByInvite(pal, s.base, code, roomName);
  const lobby = page.locator(".room-chat-log");
  await say(pal.page, "the first words");
  await lobby.getByText("the first words").waitFor();
  // the server takes three lines at once: the last two answer with more text than the log shows
  await say(page, "a guest speaks");
  for (let i = 0; i < 2; i++) await say(page, "/help");
  await lobby.getByText("Host commands:").nth(1).waitFor({ state: "attached" });
  await startMatch(host, [pal]);
  await waitForPixels(host, "match canvas");
  await sleep(4000);

  const log = page.locator(".hud-chat-log");
  const line = (text) => log.locator(".hud-chat-line").filter({ hasText: text });
  /** Whether the line is inside the log's box, and drawn. */
  const inView = (text) =>
    line(text).evaluate((el) => {
      const [a, b] = [el.getBoundingClientRect(), el.parentElement.getBoundingClientRect()];
      return a.top >= b.top - 1 && a.bottom <= b.bottom + 1 && getComputedStyle(el).visibility === "visible";
    });
  const until = async (what, ok) => {
    for (let i = 0; i < 100; i++) {
      if (await ok()) return;
      await sleep(50);
    }
    throw new Error(`chat: ${what}`);
  };
  const profile = page.locator("dialog.profile-dialog[open]");
  const name = () => line("the first words").getByRole("button", { name: pal.userName, exact: true });

  // a line brings the faded log back, at its end
  const enterChat = async (p) => {
    await p.keyboard.press("Enter");
    await p.locator(".hud-chat-form").waitFor({ state: "visible" });
  };
  await enterChat(pal.page);
  await say(pal.page, "news one");
  await until("the newest line is not in view", () => inView("news one"));
  check(!(await inView("the first words")), "the log shows all of the chat, so this scenario scrolls nothing");

  // the wheel, with a movement key held
  await page.keyboard.down("ArrowRight");
  await until("ArrowRight does not reach the engine", () => page.evaluate(() => window.__mask.cur === 2));
  await page.evaluate(() => (window.__mask.seen = 0));
  await line("news one").hover();
  await page.mouse.wheel(0, -3000);
  await until("the wheel does not reach the first line", () => inView("the first words"));
  await enterChat(pal.page);
  await say(pal.page, "news two");
  await line("news two").waitFor({ state: "attached" });
  check(await inView("the first words"), "a new line moved the log from where the player had scrolled");

  // the name of a player with an account
  check((await line("a guest speaks").getByRole("button").count()) === 0, "a guest's name is a link, and guests have no profile");
  await name().click();
  await profile.getByText(pal.userName).first().waitFor();
  const calls = await page.evaluate(() => window.__mask.calls);
  await sleep(500);
  const during = await page.evaluate(() => ({ ...window.__mask }));
  check(during.calls > calls, "the match stopped under the profile");
  check(during.cur === 2 && during.seen === 2, `scrolling and the click changed the input: now ${during.cur}, seen ${during.seen}, expected 2`);
  await page.keyboard.up("ArrowRight");
  await until("ArrowRight stays pressed after a release under the profile", () => page.evaluate(() => window.__mask.cur === 0));
  await page.keyboard.press("Escape");
  await profile.waitFor({ state: "hidden" });
  check(await page.locator("#hud-menu").isHidden(), "Escape on the profile also opened the match menu");
  check(await page.locator(".hud-leave").isVisible(), "the match is gone after the profile");

  // the chat box: Page Up scrolls, and a look at a profile keeps the draft
  await page.evaluate(() => (window.__mask.seen = 0));
  await enterChat(page);
  const box = page.getByLabel("Chat message", { exact: true });
  await page.keyboard.type("half a line");
  await until("Page Up does not reach the first line", async () => {
    await page.keyboard.press("PageUp");
    return inView("the first words");
  });
  await name().click();
  await profile.waitFor();
  await page.keyboard.press("Escape");
  await profile.waitFor({ state: "hidden" });
  check((await box.inputValue()) === "half a line", "the profile lost the draft");
  check(await box.evaluate((el) => el === document.activeElement), "the chat box lost the focus to the profile");
  await page.keyboard.press("Enter");
  await until("a sent line does not bring the log back to its end", async () => (await line("half a line").count()) === 1 && (await inView("half a line")));
  check((await page.evaluate(() => window.__mask.seen)) === 0, "typing, Page Up or the click in the open chat was input for the game");
  return "wheel and Page Up reach the first line; a new line does not move it; the name opens the profile, a guest's does not; the held key alone reaches the engine";
}

/**
 * The match by keyboard: the arrows, Home and End go round the menu, "/" starts a command, Shift+Tab in the chat box goes
 * to the names, and none of it moves the player. A key held since before the menu opened stays the player's.
 */
async function matchKeyboard(s) {
  withMaskHook(s);
  const host = await s.open("host", { name: uniqueName("host") });
  const { page } = host;
  const roomName = uniqueName("room");
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  const pal = await signedIn(s, "pal");
  await joinByInvite(pal, s.base, code, roomName);
  for (const text of ["words one", "words two"]) await say(pal.page, text);
  await page.locator(".room-chat-log").getByText("words two").waitFor();
  await startMatch(host, [pal]);
  await waitForPixels(host, "match canvas");
  await sleep(4000);
  await page.evaluate(() => (window.__mask.seen = 0));

  const focused = (locator) => locator.evaluate((el) => el === document.activeElement);
  const items = menuPanel(page).locator("button:visible, input:visible");
  await page.keyboard.press("Escape");
  await menuPanel(page).waitFor({ state: "visible" });
  const last = (await items.count()) - 1;
  for (const [key, at] of [["ArrowDown", 1], ["ArrowUp", 0], ["ArrowUp", last], ["ArrowDown", 0], ["End", last], ["Home", 0]]) {
    await page.keyboard.press(key);
    check(await focused(items.nth(at)), `${key} does not lead to item ${at + 1} of the match menu`);
  }
  await page.keyboard.press("Escape");
  await menuPanel(page).waitFor({ state: "hidden" });

  const form = page.locator(".hud-chat-form");
  const box = page.getByLabel("Chat message", { exact: true });
  await page.keyboard.press("/");
  await form.waitFor({ state: "visible" });
  check((await box.inputValue()) === "/", `"/" opened the chat with "${await box.inputValue()}"`);
  await page.keyboard.press("Escape");
  if (await form.isVisible()) await page.keyboard.press("Escape"); // the first one closed the command list
  await form.waitFor({ state: "hidden" });

  const name = (text) => page.locator(".hud-chat-line").filter({ hasText: text }).getByRole("button", { name: pal.userName, exact: true });
  await page.keyboard.press("Enter");
  await form.waitFor({ state: "visible" });
  await page.keyboard.press("Shift+Tab");
  check(await focused(name("words two")), "Shift+Tab does not lead to the newest name");
  await page.keyboard.press("ArrowUp");
  check(await focused(name("words one")), "ArrowUp does not lead to the name before");
  await page.keyboard.press("Enter");
  const profile = page.locator("dialog.profile-dialog[open]");
  await profile.getByText(pal.userName).first().waitFor();
  await page.keyboard.press("Escape");
  await profile.waitFor({ state: "hidden" });
  check(await focused(name("words one")), "the closed profile does not give the focus back to the name");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  check(await focused(box), "ArrowDown past the newest name does not lead to the chat box");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.type("on");
  check((await box.inputValue()) === "on", `typing on a name wrote "${await box.inputValue()}"`);
  await page.keyboard.press("Escape");
  await form.waitFor({ state: "hidden" });
  check((await page.evaluate(() => window.__mask.seen)) === 0, "a key for the menu or the chat was input for the game");

  await page.keyboard.down("ArrowUp");
  await page.waitForFunction(() => window.__mask.cur !== 0);
  await page.keyboard.press("Escape");
  await menuPanel(page).waitFor({ state: "visible" });
  await page.keyboard.down("ArrowUp"); // the keyboard repeats a held key
  check(await focused(items.first()), "a held Jump goes through the menu");
  await page.keyboard.up("ArrowUp");
  await page.waitForFunction(() => window.__mask.cur === 0);
  return "menu by arrows, / for a command, names by Shift+Tab, no input for the game";
}

/** Controls rows: the Change button arms a key capture ("Press a key"); each reserved key is refused with its notice; Escape cancels. */
async function matchKeys(s) {
  const { host } = await matchWithGuest(s, { clipboard: true });
  const { page } = host;
  const busy = () => page.getByText("Press a key", { exact: true }).first();
  await page.locator(".hud-root").waitFor({ state: "visible" });
  await page.locator(".hud-menu-btn").click();
  await menuItem(page, "Change controls").click();
  const bind = page.getByRole("button", { name: /key 1: .*\. Change$/ }).first();
  await bind.waitFor({ state: "visible" });
  // kb-reserved: each reserved key is refused with its notice, and the capture ends.
  for (const key of ["F3", "Tab", "Enter"]) {
    await bind.click();
    await busy().waitFor({ state: "visible" });
    await page.keyboard.press(key);
    await page.getByText(`${key} is used by the game or browser. Pick another key.`).first().waitFor({ state: "visible" });
    await busy().waitFor({ state: "hidden" });
  }
  // Escape cancels a capture.
  await bind.click();
  await busy().waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await busy().waitFor({ state: "hidden" });
  return "Change arms a key capture; F3, Tab, Enter refused with notices; Escape cancels";
}

/** kb-default-bindings: the default keys move and jump the player (D right, A left, Space jump). */
async function matchDefaults(s) {
  const { host } = await matchWithGuest(s, { clipboard: true });
  const { page } = host;
  await waitForPixels(host, "match canvas");
  // Keys go to the host's page; bring it to front after the guest's page was opened.
  await page.bringToFront();
  // Frames freeze during the start countdown (see roomMatch in scenarios.mjs); wait it out before holding keys.
  await sleep(4000);
  const held = async (code) => {
    await waitQuiet(page);
    const before = await probeChanges(page);
    await page.keyboard.down(code);
    await sleep(600);
    await page.keyboard.up(code);
    return (await probeChanges(page)) - before;
  };
  // A held key can land while the host is still settling from the previous move under load: retry, as the jump below does.
  const movedBy = async (code) => {
    let n = 0;
    for (let attempt = 0; attempt < 3 && n === 0; attempt++) {
      if (attempt > 0) await sleep(1000);
      n = await held(code);
    }
    return n;
  };
  check((await movedBy("KeyD")) > 0, "holding KeyD (right) does not change the canvas");
  check((await movedBy("KeyA")) > 0, "holding KeyA (left) does not change the canvas");
  // A jump needs ground (or the single air jump); a first press can land while the host is still airborne from D/A.
  let jumped = 0;
  for (let attempt = 0; attempt < 3 && jumped === 0; attempt++) {
    if (attempt > 0) await sleep(1000);
    jumped = await held("Space");
  }
  check(jumped > 0, "holding Space (jump) does not change the canvas");
  return "KeyD, KeyA and Space change the match canvas";
}

/** mouse-input: a pointer hover then click opens the match menu; Escape closes it. */
async function matchMouse(s) {
  const { host } = await matchWithGuest(s, { clipboard: true });
  const { page } = host;
  await page.locator(".hud-root").waitFor({ state: "visible" });
  await menuBtn(page).hover();
  await menuBtn(page).click();
  await menuPanel(page).waitFor({ state: "visible" });
  check((await menuBtn(page).getAttribute("aria-expanded")) === "true", "menu button is not aria-expanded after click");
  await page.keyboard.press("Escape");
  await menuPanel(page).waitFor({ state: "hidden" });
  return "hover then click opens the menu (aria-expanded=true); Escape closes it";
}

/**
 * gamepad-map: a standard-mapping pad (getGamepads overridden as in qa/input.mjs) moves the player on the d-pad and jumps on A.
 * Push, bat, rocket and grab have no visible effect in an empty match, so they are not proven here.
 */
async function matchPad(s) {
  const { host } = await matchWithGuest(s, { clipboard: true });
  const { page } = host;
  await waitForPixels(host, "match canvas");
  // Frames freeze during the start countdown (see roomMatch in scenarios.mjs); wait it out before pressing the pad.
  await sleep(4000);
  await page.evaluate(() => {
    const pad = {
      id: "qa-pad (STANDARD GAMEPAD)",
      index: 0,
      connected: true,
      mapping: "standard",
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
      axes: [0, 0, 0, 0],
    };
    window.__e2ePad = pad;
    Object.defineProperty(navigator, "getGamepads", { value: () => [pad], configurable: true });
    // A browser fires gamepadconnected when a pad appears; the game polls only while one is connected.
    window.dispatchEvent(Object.assign(new Event("gamepadconnected"), { gamepad: pad }));
  });
  const pressPad = (index, down) =>
    page.evaluate(([i, d]) => {
      window.__e2ePad.buttons[i] = { pressed: d, value: d ? 1 : 0 };
    }, [index, down]);
  for (const [name, index] of [["DPadRight", 15], ["DPadLeft", 14], ["A", 0]]) {
    await waitQuiet(page);
    const before = await probeChanges(page);
    await pressPad(index, true);
    await sleep(1000);
    await pressPad(index, false);
    const moved = (await probeChanges(page)) - before;
    check(moved > 0, `${name} did not change the match canvas (${moved} changes)`);
  }
  return "DPadRight, DPadLeft and A change the match canvas";
}

/** Void map: no ground, three spawns at different heights, so the players fall out one at a time. */
const SPECTATE_MAP = '{"b":[],"j":[],"s":[{"1":15,"2":10},{"1":25,"2":40},{"1":35,"2":70}],"p":[],"tu":[],"tc":[],"gp":[],"c":[],"set":{"3":40,"15":40,"16":25}}';

/** A floor with two spawns and a third far below it: one of three is out at once and two stay alive to follow. */
const ONE_OUT_MAP = '{"b":[{"1":0,"2":20,"3":21,"s":[{"7":3754574,"p":[-14,-0.5,14,-0.5,14,0.5,-14,0.5]}]}],"j":[],"s":[{"1":14,"2":19},{"1":26,"2":19},{"1":20,"2":200}],"p":[],"tu":[],"tc":[],"gp":[],"c":[],"set":{"3":40,"15":40,"16":25}}';

/**
 * hud-spectate (a) and chat-spectate-step: one life each; the player who falls out is eliminated and the spectator bar
 * follows the living players. ArrowRight moves the followed player.
 */
async function matchSpectate(s) {
  const host = await s.open("sp-host", { name: uniqueName("sph") });
  const roomName = uniqueName("sp");
  const code = await createRoom(host, s.base, roomName, { isPublic: false });
  const guests = [];
  const names = [];
  for (const id of ["spa", "spb"]) {
    const name = uniqueName(id);
    const guest = await s.open(id, { name });
    await joinByInvite(guest, s.base, code, roomName);
    guests.push(guest);
    names.push(name);
  }
  for (const name of names) await host.page.locator("li.room-player").filter({ hasText: name }).waitFor();
  const { page } = host;
  await button(page, "Change map").click();
  await page.getByLabel("Map code or JSON", { exact: true }).fill(ONE_OUT_MAP);
  await button(page, "Use code").click();
  const chat = page.getByLabel("Chat message", { exact: true });
  await chat.fill("/mode 1");
  await chat.press("Enter");
  await chat.fill("/set objectiveLimit 1");
  await chat.press("Enter");
  await page.locator("div.room-chat-log").getByText("objectiveLimit: 1").waitFor();
  await startMatch(host, guests);
  const spectator = await Promise.any(
    [host, ...guests].map((h) =>
      h.page
        .locator(".hud-spectate-label")
        .waitFor({ state: "visible", timeout: 60_000 })
        .then(() => h),
    ),
  );
  const name = spectator.page.locator(".hud-spectate-name");
  const first = await name.textContent();
  check(first.startsWith("Spectating"), `spectator bar reads "${first}", expected "Spectating ..."`);
  const followed = spectator.page.locator(".hud-spectate-name");
  await spectator.page.keyboard.press("ArrowRight");
  await followed.filter({ hasNotText: first }).waitFor({ timeout: 5000 });
  const second = await followed.textContent();
  // chat-spectate-step: ArrowLeft steps back to the first player
  await spectator.page.keyboard.press("ArrowLeft");
  await followed.filter({ hasText: first }).waitFor({ timeout: 5000 });
  check(second !== first, "ArrowRight did not change the followed player");
  return `eliminated player sees the spectator bar ("${first}"); ArrowRight and ArrowLeft move the followed player`;
}

/** hud-spectate (b): a player who joins a running match spectates it; the bar shows after Back to game. */
async function matchSpectateJoin(s) {
  const { code } = await matchWithGuest(s, { clipboard: true });
  const late = await s.open("spc", { name: uniqueName("spl") });
  // a running match moves the joiner straight to the HUD, so the room title may pass unseen; accept either
  await late.page.goto(`${s.base}/${code}`);
  await answerInvite(late.page);
  await late.page.locator("h1.room-title").or(late.page.locator(".hud-root")).first().waitFor();
  await late.page.locator(".hud-root").waitFor({ state: "visible" });
  await openMenu(late.page);
  await menuItem(late.page, "Show lobby").click();
  await late.page.locator(".room-team-pick").getByText("Spectate", { exact: true }).click();
  // Choosing Spectate can return the lobby to the match by itself, so "Back to game" may be gone before a click lands: the spectator bar is the signal.
  // Of the page itself: who was watching before has the old bar in the old page, too, while that fades.
  const label = late.page.locator(".screen-box:not(.screen-out) > .hud-root > .hud-spectate-label");
  await label.waitFor({ state: "visible" });
  const text = await label.locator(".hud-spectate-name").textContent();
  check(text.startsWith("Spectating"), `late joiner's spectator bar reads "${text}"`);
  return `mid-match joiner chooses Spectate in the lobby; the spectator bar shows ("${text}")`;
}

/**
 * A team change in a running match arrives as a new session, and so does a reload. Over a link with 100 ms round trip
 * the first batches after it still carry timing readings of the old session. The new clock must take the readings of
 * its own frames all the same: without them the game steps at the 30 Hz tick rate and lags behind.
 */
async function matchTeamChangeClock(s) {
  const roomName = uniqueName("tc");
  const host = await s.open("tc-host", { name: uniqueName("tch") });
  const code = await createRoom(host, s.base, roomName, { isPublic: false });
  const guest = await s.open("tc-guest", { name: uniqueName("tcg") });
  await guest.page.routeWebSocket(/./, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => setTimeout(() => server.send(m), 50));
    server.onMessage((m) => setTimeout(() => ws.send(m), 50));
  });
  await joinByInvite(guest, s.base, code, roomName);
  // a mode that goes on with one player left
  await host.page.getByLabel("Chat message", { exact: true }).fill("/mode endless");
  await host.page.getByLabel("Chat message", { exact: true }).press("Enter");
  await guest.page.locator(".room-mode-panel").getByText("Endless", { exact: true }).waitFor({ state: "visible" });
  await startMatch(host, [guest]);
  const { page } = guest;
  await sleep(6000); // frames enough that a session numbering them from 1 again stays behind for longer than readings() waits
  await openMenu(page);
  await menuItem(page, "Show lobby").click();
  await page.locator(".room-team-pick").getByText("Spectate", { exact: true }).click();
  await page.locator(".hud-spectate-label").waitFor({ state: "visible" });
  const readings = async (after) => {
    // Until the server has a frame of the new session its readings are of the old one, and a slow page sends its first
    // late. From then on the clock takes most of them (one that names the same frame again is dropped): three steps of
    // 200 ms in which it took more than it dropped.
    let taking = 0;
    let last = { margins: 0, staleMargins: 0 };
    const from = Date.now();
    while (taking < 3 && Date.now() - from < 5000) {
      await sleep(200);
      const now = await page.evaluate(() => __qaNet.engine.stallStats());
      if (now.margins - last.margins > now.staleMargins - last.staleMargins) taking += 1;
      last = now;
    }
    check(taking >= 3, `5 s after ${after} the clock still drops its timing readings (${last.margins} taken, ${last.staleMargins} dropped)`);
    return `${((Date.now() - from) / 1000).toFixed(1)} s after ${after}`;
  };
  const change = await readings("a team change");
  // a reloaded page takes its seat back and numbers its frames from 1 again
  await page.reload();
  await page.locator(".hud-spectate-label").waitFor({ state: "visible" });
  return `the clock takes its timing readings ${change} and ${await readings("a reload")}`;
}

/** Mask-only copy of the qa/input.mjs HOOK: each page records the input mask the engine receives (window.__mask). */
const MASK_HOOK = () => {
  window.__mask = { cur: 0, seen: 0, calls: 0 };
  const record = (mask) => {
    window.__mask.cur = mask;
    window.__mask.seen |= mask;
    window.__mask.calls++;
  };
  const wrap = (result) => {
    const ex = result.instance.exports;
    const api = { ...ex };
    const localFrame = ex.nb_local_frame;
    api.nb_local_frame = (dt, mask) => {
      record(mask);
      return localFrame(dt, mask);
    };
    const frame = ex.nb_frame;
    api.nb_frame = (nowMs, mask) => {
      record(mask);
      return frame(nowMs, mask);
    };
    return { module: result.module, instance: { exports: api } };
  };
  const origStreaming = WebAssembly.instantiateStreaming;
  WebAssembly.instantiateStreaming = async (...a) => wrap(await origStreaming.apply(WebAssembly, a));
  const origInstantiate = WebAssembly.instantiate;
  WebAssembly.instantiate = async (...a) => {
    const r = await origInstantiate.apply(WebAssembly, a);
    return r.instance ? wrap(r) : r;
  };
};

/** Opens each page of `s` with MASK_HOOK installed before its scripts run (every context the scenario opens). */
function withMaskHook(s) {
  const open = s.open.bind(s);
  s.open = async (label, opts) => {
    const h = await open(label, opts);
    await h.context.addInitScript(MASK_HOOK);
    return h;
  };
  return s;
}

/** Standard-mapping pad on the page (getGamepads overridden, as in qa/input.mjs PAD_INIT). */
async function installPad(page) {
  await page.evaluate(() => {
    const pad = {
      id: "qa-pad (STANDARD GAMEPAD)",
      index: 0,
      connected: true,
      mapping: "standard",
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
      axes: [0, 0, 0, 0],
    };
    window.__e2ePad = pad;
    Object.defineProperty(navigator, "getGamepads", { value: () => [pad], configurable: true });
    window.dispatchEvent(Object.assign(new Event("gamepadconnected"), { gamepad: pad }));
  });
}

const pressPad = (page, index, down) =>
  page.evaluate(
    ([i, d]) => {
      window.__e2ePad.buttons[i] = { pressed: d, value: d ? 1 : 0 };
    },
    [index, down],
  );

/**
 * A pedal or wheel axis that reads -1 from the start (mapping ""): the engine gets no direction bits. Once the stick has
 * been seen at rest, moving it to +1 sets RIGHT in the engine mask.
 */
async function matchPedalAxis(s) {
  withMaskHook(s);
  const { host } = await matchWithGuest(s, { clipboard: true });
  const { page } = host;
  await waitForPixels(host, "match canvas");
  // Frames freeze during the start countdown (see roomMatch in scenarios.mjs); wait it out before pressing the pad.
  await sleep(4000);
  await page.evaluate(() => {
    const pad = {
      id: "qa-pedal (no mapping)",
      index: 0,
      connected: true,
      mapping: "",
      buttons: [],
      axes: [0, -1, 0, 0],
    };
    window.__e2ePad = pad;
    Object.defineProperty(navigator, "getGamepads", { value: () => [pad], configurable: true });
    window.dispatchEvent(Object.assign(new Event("gamepadconnected"), { gamepad: pad }));
  });
  await waitQuiet(page);
  await page.evaluate(() => {
    window.__mask.seen = 0;
  });
  await sleep(1500);
  const idle = await page.evaluate(() => window.__mask.seen);
  check(idle === 0, `a pedal axis at -1 set engine mask bits ${idle}`);
  await page.evaluate(() => {
    window.__e2ePad.axes = [0, 0, 0, 0];
  });
  await sleep(200);
  await waitQuiet(page);
  await page.evaluate(() => {
    window.__mask.seen = 0;
    window.__e2ePad.axes = [1, 0, 0, 0];
  });
  await sleep(500);
  await page.evaluate(() => {
    window.__e2ePad.axes = [0, 0, 0, 0];
  });
  const moved = await page.evaluate(() => window.__mask.seen);
  check((moved & 2) !== 0, `the stick moved right did not set the RIGHT bit (mask seen ${moved})`);
  return "pedal axis at -1 from the start sets no engine direction bits; the stick, once at rest, sets RIGHT";
}

/** gamepad-push, -bat, -rocket, -grab: each standard-mapping button sets its action's mask bit in the engine (input.ts BIT). */
async function matchPadActions(s) {
  withMaskHook(s);
  const { host } = await matchWithGuest(s, { clipboard: true });
  const { page } = host;
  await waitForPixels(host, "match canvas");
  // Frames freeze during the start countdown (see roomMatch in scenarios.mjs); wait it out before pressing the pad.
  await sleep(4000);
  await installPad(page);
  const actions = [
    { row: "gamepad-push", button: 2, name: "X", bit: 16 },
    { row: "gamepad-bat", button: 1, name: "B", bit: 64 },
    { row: "gamepad-rocket", button: 3, name: "Y", bit: 32 },
    { row: "gamepad-rocket", button: 5, name: "RB", bit: 32 },
    { row: "gamepad-grab", button: 4, name: "LB", bit: 128 },
  ];
  for (const { row, button: index, name, bit } of actions) {
    await waitQuiet(page);
    await page.evaluate(() => {
      window.__mask.seen = 0;
    });
    await pressPad(page, index, true);
    await sleep(500);
    await pressPad(page, index, false);
    const seen = await page.evaluate(() => window.__mask.seen);
    check((seen & bit) !== 0, `${row} (${name}): the engine mask never had bit ${bit} (mask seen ${seen})`);
  }
  return "X push, B bat, Y and RB rocket, LB grab each set their mask bit in the engine";
}

/** kb-blur-clear: a held key reaches the engine; a window blur drops it from the mask while the match loop keeps running. */
async function matchBlurClear(s) {
  withMaskHook(s);
  const { host } = await matchWithGuest(s, { clipboard: true });
  const { page } = host;
  await waitForPixels(host, "match canvas");
  await sleep(4000);
  await page.keyboard.down("ArrowRight");
  await sleep(500);
  const held = await page.evaluate(() => window.__mask.cur);
  check((held & 2) !== 0, `ArrowRight held but the engine mask is ${held}`);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  const calls = await page.evaluate(() => window.__mask.calls);
  await sleep(500);
  const after = await page.evaluate(() => ({ cur: window.__mask.cur, calls: window.__mask.calls }));
  await page.keyboard.up("ArrowRight");
  check(after.calls > calls, "the match loop stopped after the window blurred");
  check((after.cur & 2) === 0, `blur left ArrowRight in the engine mask (${after.cur})`);
  return "ArrowRight reaches the engine while held; after window blur the mask drops it and frames keep running";
}

/** NEW-chat-record: "/record" in the match chat cuts a clip and the chat log reports it. */
async function matchChatRecord(s) {
  const { host } = await matchWithGuest(s, { clipboard: true });
  const { page } = host;
  await waitForPixels(host, "match canvas");
  // the clip is cut from recorded frames: let some play accumulate first
  await sleep(7000);
  await page.keyboard.press("Enter");
  const input = page.getByLabel("Chat message", { exact: true });
  await input.waitFor({ state: "visible" });
  await input.fill("/record");
  await input.press("Enter");
  await page.locator(".hud-chat-log").getByText(/Clip saved/).waitFor({ state: "visible" });
  return "/record reports the clip as saved in the match chat log";
}

/**
 * A phone host alone in a public room; its match runs with the rotate gate up unless `dismissGate` clears it.
 * `portrait` holds the phone upright.
 */
async function phoneSoloMatch(s, { dismissGate, portrait = false }) {
  const host = await s.open("phone", { phone: true, name: uniqueName("phone") });
  const roomName = uniqueName("room");
  await createRoom(host, s.base, roomName, { isPublic: true });
  if (portrait) {
    await host.page.setViewportSize({ width: 390, height: 844 });
    await host.page.waitForFunction(() => innerWidth === 390);
  }
  await startMatch(host, [], { keepRotateGate: !dismissGate });
  return host;
}

/** hud-rotate: a portrait phone in a running match shows the turn-sideways dialog with Full screen and Play in portrait anyway. */
async function matchRotateGate(s) {
  const { page } = await phoneSoloMatch(s, { dismissGate: false, portrait: true });
  const gate = page.getByRole("dialog", { name: "Turn your phone sideways", exact: true });
  await gate.waitFor({ state: "visible" });
  // Full screen is offered only where the browser can go full screen (hud.ts rotateGate: hidden when unsupported).
  const fullscreen = await page.evaluate(() => document.fullscreenEnabled === true);
  const fullVisible = await gate.getByRole("button", { name: "Full screen" }).isVisible();
  check(fullVisible === fullscreen, `rotate gate Full screen visible=${fullVisible}, but the browser fullscreenEnabled=${fullscreen}`);
  check((await gate.getByRole("button", { name: "Play in portrait anyway", exact: true }).count()) === 1, "rotate gate has no Play in portrait anyway button");
  return `portrait phone match: the rotate dialog shows "Play in portrait anyway" and Full screen ${fullscreen ? "(browser supports it)" : "hidden (browser has no fullscreen)"}`;
}

/** hud-chat (touch Chat button): on a phone the top-bar Chat button opens the chat form on tap and closes it on a second tap. */
async function matchPhoneChat(s) {
  const { page } = await phoneSoloMatch(s, { dismissGate: true });
  const chatBtn = page.locator(".hud-chat-btn");
  const form = page.locator(".hud-chat-form");
  await chatBtn.waitFor({ state: "visible" });
  await chatBtn.tap();
  await form.waitFor({ state: "visible" });
  await chatBtn.tap();
  await form.waitFor({ state: "hidden" });
  return "phone Chat button opens the chat form on tap and closes it on a second tap";
}

/** chat-scrollback on a phone: a finger over the chat scrolls it back, with the box closed and open, and is no input for the game. */
async function matchPhoneChatScroll(s) {
  withMaskHook(s);
  const phone = await s.open("phone", { phone: true, name: uniqueName("phone"), viewport: { width: 844, height: 390 } });
  const { page } = phone;
  await createRoom(phone, s.base, uniqueName("room"), { isPublic: false });
  await startMatch(phone);
  await waitForPixels(phone, "match canvas");
  await sleep(4000);
  const chatBtn = page.locator(".hud-chat-btn");
  const log = page.locator(".hud-chat-log");
  for (let i = 1; i <= 2; i++) {
    await chatBtn.tap();
    await say(page, "/help");
    await log.getByText("Host commands:").nth(i - 1).waitFor({ state: "attached" });
  }
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, touchPoints) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  await page.evaluate(() => (window.__mask.seen = 0));
  for (const state of ["closed", "open"]) {
    if (state === "open") await chatBtn.tap();
    const box = await log.boundingBox();
    const from = { x: box.x + 60, y: box.y + box.height / 2 };
    const before = await log.evaluate((el) => el.scrollTop);
    await touch("touchStart", [from]);
    for (let i = 1; i <= 8; i++) await touch("touchMove", [{ x: from.x, y: from.y + i * 10 }]);
    await touch("touchEnd", []);
    await page.waitForFunction((top) => document.querySelector(".hud-chat-log").scrollTop < top - 30, before, { timeout: 5000 });
  }
  check((await page.evaluate(() => window.__mask.seen)) === 0, "scrolling the chat with a finger was input for the game");
  return "a finger scrolls the chat back with the box closed and open; nothing of it reaches the engine";
}

/** hud-matching: a quick-play player alone in the match sees the waiting notice (hud.ts matchingEl). */
async function matchQuickAlone(s) {
  const solo = await s.open("solo", { name: uniqueName("solo") });
  await solo.page.goto(s.base);
  await menuName(solo.page).waitFor();
  await playFromMenu(solo.page, null, { quick: true });
  await solo.page.locator(".quick-choose").first().click();
  const notice = solo.page.locator(".hud-matching");
  await notice.waitFor({ state: "visible", timeout: 120_000 });
  const text = ((await notice.textContent()) ?? "").trim();
  check(text === "Waiting for other players to join this arena...", `quick-play notice reads "${text}"`);
  return `quick play alone shows "${text}"`;
}

/** Opens the Last One Standing quick-play card from the menu and waits for the match HUD. */
async function quickLastStanding(page) {
  await playFromMenu(page, null, { quick: true });
  await page.locator(".quick-card", { hasText: "Last One Standing" }).locator(".quick-choose").click();
  await page.locator(".hud-leave").waitFor({ state: "visible", timeout: 30_000 });
}

/** Quick play with one flat map: a player who stands still there stays alive, on some of the rotation's maps one does not. */
async function flatRotationServer() {
  const maps = mkdtempSync(path.join(os.tmpdir(), "neobox-e2e-maps-"));
  cpSync(path.join(DIST_DIR, "maps"), maps, { recursive: true });
  const file = path.join(maps, "rotation", "maps2.json");
  const { meta } = JSON.parse(readFileSync(file, "utf8"));
  const { name, map } = JSON.parse(readFileSync(path.join(maps, "01-proving-grounds.json"), "utf8"));
  const leveldata = encodeURIComponent(deflateSync(JSON.stringify(map)).toString("base64"));
  writeFileSync(file, JSON.stringify({ meta, maps: [{ name, leveldata, modes: ["qp_1"] }] }));
  const srv = await startServer({ extraEnv: { NEOBOX_MAPS: maps } });
  const stop = async () => {
    await srv.stop();
    rmSync(maps, { recursive: true, force: true });
  };
  return { base: srv.base, nodeBase: null, output: srv.output, stop };
}

/**
 * hud-xp and xp-quick: a signed-in player who wins a Last One Standing game (two round wins) gets the quick-play XP chip.
 * A rival that joins a solo round ends it as a draw and watches until the next round starts; in that one both are alive, so
 * the rival's leave hands it to the winner. The rival comes twice, and leaves at the "Go" of a round it plays in.
 */
async function matchQuickXp(s) {
  const winner = await signedIn(s, "xpwin", uniqueName("xpwin"));
  await quickLastStanding(winner.page);
  const { page } = await s.open("xp-rival", { name: uniqueName("rival") });
  for (let win = 0; win < 2; win++) {
    await page.goto(s.base);
    await menuName(page).waitFor();
    await quickLastStanding(page);
    await page.waitForFunction(
      () => [...document.querySelectorAll(".hud-events")].some((el) => el.textContent === "Go") && document.querySelector(".hud-spectate-label")?.hidden === true,
    );
    await page.locator(".hud-leave").click();
  }
  await winner.page.locator(".hud-xp").waitFor({ state: "visible", timeout: 15_000 });
  const gained = ((await winner.page.locator(".hud-xp-gain").textContent()) ?? "").trim();
  check(gained === "+50 xp", `quick-play win shows "${gained}", not the first-place quick award +50 xp`);
  return `signed-in quick-play win shows the XP chip "${gained}"`;
}

/** hud-error: the server refuses sign-out; the player stays signed in and an error toast shows (hud.ts signOut). */
async function matchSignOutError(s) {
  const host = await signedIn(s, "acct", uniqueName("acct"));
  await createRoom(host, s.base, uniqueName("room"), { isPublic: true });
  await startMatch(host, []);
  const { page } = host;
  await page.route("**/api/account/logout", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "sign-out refused (e2e)" }) }),
  );
  await openMenu(page);
  await menuItem(page, "Sign out").click();
  const toast = page.locator(".toast.toast-error").first();
  await toast.waitFor({ state: "visible" });
  // The refused request logs the browser's own 500 line; that is the forced failure, so only that one line is dropped.
  host.problems = host.problems.filter((p) => !(p.includes("status of 500") && p.includes("/api/account/logout")));
  const text = ((await toast.textContent()) ?? "").trim();
  check(text.length > 0, "the error toast is empty");
  check(await menuItem(page, "Sign out").isVisible(), "the player lost the signed-in menu after a refused sign-out");
  return `refused sign-out shows the error toast ("${text}") and the player stays signed in`;
}

const back = (page) => button(page, "Back").first();
const editorCanvas = (page) => page.locator("canvas.editor-canvas");

/** jukebox-url-enter, jukebox-panel, jukebox-toasts and toast-host: a pasted link suggests a play; the Jukebox button opens the controls; a bad link in the box toasts an error. */
async function matchJukebox(s) {
  const roomName = uniqueName("jb");
  const host = await s.open("jb-host", { name: uniqueName("jh") });
  await allowYouTube(host, s.base);
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  const guest = await s.open("jb-guest", { name: uniqueName("jg") });
  await allowYouTube(guest, s.base);
  await joinByInvite(guest, s.base, code, roomName);
  const chat = guest.page.getByLabel("Chat message", { exact: true });
  await chat.fill("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  await chat.press("Enter");
  const play = host.page.getByRole("button", { name: "Play on jukebox" });
  await play.waitFor({ timeout: 15_000 });
  await play.click();
  for (const { page } of [host, guest]) {
    await button(page, "Jukebox").click();
    await page.getByRole("dialog", { name: "Jukebox", exact: true }).waitFor();
  }
  const url = host.page.getByLabel("YouTube link", { exact: true });
  await url.fill("hello");
  await url.press("Enter");
  const toast = host.page.locator(".toast.toast-error").filter({ hasText: "Paste a YouTube video link." });
  await toast.waitFor({ state: "visible" });
  check((await toast.getAttribute("role")) === "alert", "the error toast has no alert role");
  return "suggestion, the controls on both pages, and the bad-link error toast";
}

/** screen-transition: a menu change animates the entering screen and the frozen old one (document.getAnimations during the change). */
async function matchScreenTransition(s) {
  const visitor = await s.open("tr", { name: uniqueName("tr") });
  const { page } = visitor;
  await page.goto(s.base);
  await menuName(page).waitFor();
  const animated = async (go) => {
    await page.evaluate(() => {
      const names = new Set();
      window.__animNames = names;
      const end = performance.now() + 1500;
      const sample = () => {
        for (const a of document.getAnimations()) names.add(a.animationName ?? a.constructor.name);
        if (performance.now() < end) requestAnimationFrame(sample);
      };
      sample();
    });
    await go();
    await sleep(1600);
    return page.evaluate(() => [...window.__animNames]);
  };
  const settings = await animated(() => navTo(page, "Settings"));
  check(settings.length > 0, "opening Settings ran no animation");
  await back(page).click();
  await menuName(page).waitFor();
  const library = await animated(() => navTo(page, "Library"));
  check(library.length > 0, "opening Library ran no animation");
  await back(page).click();
  await menuName(page).waitFor();
  return `Settings animated [${settings.join(", ")}]; Library animated [${library.join(", ")}]`;
}

/** boot-splash: the boot card is up while the page loads (status role, Loading label) and hides once the menu is ready. */
async function matchBoot(s) {
  const h = await s.open("boot");
  const { page } = h;
  await page.goto(s.base, { waitUntil: "commit" });
  await page.waitForFunction(() => document.getElementById("boot") !== null, null, { timeout: 10_000 });
  const boot = page.locator("#boot");
  check((await boot.getAttribute("role")) === "status", "boot card has no status role");
  check((await boot.getAttribute("aria-label")) === "Loading neobox", "boot card is not labelled Loading neobox");
  await menuName(page).waitFor();
  await page.waitForFunction(() => {
    const el = document.getElementById("boot");
    return el === null || el.hidden;
  });
  return "boot card (status, Loading neobox) shown on load, hidden once the menu is up";
}

/** hud-full and the match menu on a landscape phone: a first visit's match has nothing over the arena, which starts below the
 *  bar; Fullscreen is one tap; the menu shows every item without scrolling and holds End match and Report a bug. */
async function matchPhoneHud(s) {
  const viewport = { width: 844, height: 390 };
  const h = await s.open("phone-hud", { phone: true, viewport });
  const { page } = h;
  await createRoom(h, s.base, uniqueName("hud"), { isPublic: false });
  await button(page, "Start").click();
  await page.locator(".hud-leave").waitFor();
  await sleep(800);
  check((await page.locator("dialog[open], [role=dialog]:visible").count()) === 0, "a dialog lies over the first match");
  const bar = await page.locator(".hud-topbar").boundingBox();
  const view = await page.evaluate(() => {
    const px = (name) => parseFloat(getComputedStyle(document.getElementById("stage")).getPropertyValue(name));
    return { y: px("--view-y"), h: px("--view-h") };
  });
  check(view.y >= bar.y + bar.height - 1, `the arena starts at ${view.y}px, under the bar that ends at ${bar.y + bar.height}px`);
  check(view.y + view.h <= viewport.height, "the arena leaves the screen");
  check(!(await page.locator(".hud-end").isVisible()), "an unlabelled End match sits in the bar");

  await openMenu(page);
  const menu = await menuPanel(page).evaluate((el) => ({ scrolls: el.scrollHeight > el.clientHeight + 1, bottom: el.getBoundingClientRect().bottom }));
  check(!menu.scrolls && menu.bottom <= viewport.height, `the menu does not fit (${JSON.stringify(menu)})`);
  await menuItem(page, "Report a bug").click();
  const report = page.getByRole("dialog", { name: "Report a bug", exact: true });
  await report.waitFor();
  await page.keyboard.press("Escape");
  await report.waitFor({ state: "detached" });
  await openMenu(page);
  await menuItem(page, "End match").click();
  const confirm = page.getByRole("alertdialog").filter({ hasText: "End the match?" });
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await confirm.waitFor({ state: "detached" });

  // Last: a fullscreen request resizes some headless browsers away from the phone viewport.
  const full = page.locator(".hud-full");
  if (await page.evaluate(() => document.fullscreenEnabled === true)) {
    await full.click();
    await page.waitForFunction(() => document.fullscreenElement !== null);
  }
  await full.waitFor({ state: "hidden" });
  return "nothing over the first match, the arena below the bar, a menu that fits with Report a bug and End match, one-tap Fullscreen where the browser has it";
}

/** practice-setup and practice-play: the setup lists the built-in maps with Start; a map plays, Leave returns to setup, Back to the menu. */
async function matchPractice(s) {
  const h = await s.open("practice");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Practice");
  const choices = page.locator(".offline-list .offline-choice");
  await choices.first().waitFor({ state: "visible" });
  const maps = await builtinMaps(s.base);
  const shown = await choices.count();
  check(shown === maps.length, `practice lists ${shown} map choices, the server has ${maps.length}`);
  await button(page, "Start").waitFor({ state: "visible" });
  await choices.first().click();
  await button(page, "Start").click();
  await page.locator(".offline.playing").waitFor();
  await waitForPixels(h, "practice canvas");
  await button(page, "Leave").click();
  await button(page, "Start").waitFor({ state: "visible" });
  await back(page).click();
  await menuName(page).waitFor();
  return `${shown} map choices and Start; the first map plays, Leave returns to setup, Back to the menu`;
}

/** training-hall: Next advances the lesson text; Replay tutorial returns to lesson 1; Leave returns to the menu. */
async function matchTraining(s) {
  const h = await s.open("training");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Training");
  const text = page.locator(".training-text");
  const count = page.locator(".training-count");
  await text.waitFor({ state: "visible" });
  const first = ((await text.textContent()) ?? "").trim();
  check((await count.textContent())?.startsWith("1 of"), `first lesson counter reads "${await count.textContent()}"`);
  await page.getByRole("button", { name: /^Next/ }).click();
  await count.filter({ hasText: "2 of" }).waitFor({ state: "visible" });
  const second = ((await text.textContent()) ?? "").trim();
  check(second !== first, "Next did not change the lesson text");
  await button(page, "Replay tutorial").click();
  await count.filter({ hasText: "1 of" }).waitFor({ state: "visible" });
  check(((await text.textContent()) ?? "").trim() === first, "Replay tutorial did not return to lesson 1");
  await button(page, "Leave").click();
  await menuName(page).waitFor();
  return "Next changes the lesson, Replay tutorial returns to lesson 1, Leave returns to the menu";
}

/** A report someone is writing stays open, text and cursor too, when the host ends the match or starts the next one, and is
 *  sent as if nothing had happened. Closing it, by its button or by Back, leaves the player on the screen the game went to. */
async function matchReportStays(s) {
  const { host, guest, hostName, code, roomName } = await matchWithGuest(s, { clipboard: false });
  const { page } = guest;
  await openMenu(page);
  await menuItem(page, "Report a bug").click();
  const bug = page.getByRole("dialog", { name: "Report a bug", exact: true });
  const text = bug.getByRole("textbox", { name: "Details", exact: true });
  await text.pressSequentially("The box stops at ");
  await host.page.locator(".hud-end").click();
  await host.page.getByRole("alertdialog", { name: "End the match?", exact: true }).getByRole("button", { name: "End match", exact: true }).click();
  await page.locator(".hud-leave").waitFor({ state: "detached" });
  await sleep(500);
  await page.keyboard.type("the wall");
  check((await text.inputValue()) === "The box stops at the wall", `the report holds "${await text.inputValue()}"`);
  const [sent] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/feedback")), bug.getByRole("button", { name: "Send bug report", exact: true }).click()]);
  const { message, screen } = sent.request().postDataJSON();
  check(sent.ok() && message === "The box stops at the wall" && screen === "match", `HTTP ${sent.status()} for "${message}" from ${screen}`);
  await page.getByText("Bug report sent. Thank you.", { exact: true }).waitFor();
  await bug.waitFor({ state: "detached" });
  // the dialog's history entry went with it
  const onEntry = (name) => page.waitForFunction((n) => history.state.screen === n && history.state.modal === undefined, name, { timeout: 5000 });
  await onEntry("room");
  await roomTitle(page, roomName).waitFor();
  check(new URL(page.url()).pathname === `/${code}`, `the address is ${page.url()}`);

  await page.getByRole("button", { name: `Actions for ${hostName}`, exact: true }).click();
  await page.getByRole("menuitem", { name: "Report", exact: true }).click();
  const player = page.getByRole("dialog", { name: `Report ${hostName}`, exact: true });
  await player.getByRole("textbox").fill("Blocks the door");
  await button(host.page, "Start").click();
  await page.locator(".hud-leave").waitFor();
  await sleep(500);
  check((await player.getByRole("textbox").inputValue()) === "Blocks the door", "the report on a player lost its text");
  await page.goBack();
  await player.waitFor({ state: "detached" });
  await onEntry("match");
  check(await page.locator(".hud-leave").isVisible(), "Back closed the report and the match with it");
  check((await page.locator("dialog[open]").count()) === 0, "Back closed the report and asked to leave the match");
  return "typed on through End match and sent; a player report through Start, closed with Back in the match";
}

/** NEW-replay-save, replay-picker and replay-view: a match's Save replay downloads a .nbreplay that the Replay screen opens and plays. */
async function matchReplay(s) {
  const { host } = await matchWithGuest(s, { clipboard: false });
  await waitForPixels(host, "match canvas");
  await host.page.locator(".hud-end").click();
  // a closed dialog stays in the DOM while it animates out, so only an open one counts
  const endDialog = host.page.getByRole("alertdialog", { name: "End the match?", exact: true }).and(host.page.locator("dialog[open]"));
  await endDialog.waitFor();
  await endDialog.getByRole("button", { name: "End match", exact: true }).click();
  const save = button(host.page, "Save replay");
  await save.waitFor();
  const [download] = await Promise.all([host.page.waitForEvent("download"), save.click()]);
  check(download.suggestedFilename().endsWith(".nbreplay"), `download is ${download.suggestedFilename()}`);
  const dir = mkdtempSync(path.join(os.tmpdir(), "neobox-replay-"));
  const file = path.join(dir, download.suggestedFilename());
  await download.saveAs(file);
  await host.page.goto(s.base);
  await menuName(host.page).waitFor();
  await navTo(host.page, "Replay");
  // replay-picker: the Replay screen takes a .nbreplay file
  const picker = host.page.locator("input[type=file]").first();
  await picker.waitFor({ state: "attached" });
  check(((await picker.getAttribute("accept")) ?? "").includes(".nbreplay"), "the replay file input does not accept .nbreplay");
  await picker.setInputFiles(file);
  await host.page.locator(".offline.playing").waitFor();
  await waitForPixels(host, "replay canvas");
  // replay-view: Play and Pause toggle; the seek bar moves the replay
  await button(host.page, "Play").click();
  await button(host.page, "Pause").waitFor({ state: "visible" });
  await button(host.page, "Pause").click();
  await button(host.page, "Play").waitFor({ state: "visible" });
  const seek = host.page.getByLabel("Seek", { exact: true });
  const target = String(Math.floor(Number(await seek.getAttribute("max")) / 2));
  await seek.fill(target);
  check((await seek.inputValue()) === target, "the seek bar did not take the new position");
  return `saved ${download.suggestedFilename()}; the Replay screen opened it, Play/Pause toggled, seek moved`;
}

/** editor-page, editor-menu and editor-testplay: the editor canvas and tools, its Menu with the built-in maps and share code, and Test play. */
async function matchEditorMenu(s) {
  const user = await signedIn(s, "edmenu");
  const { page } = user;
  await navTo(page, "Map editor");
  const canvas = editorCanvas(page);
  await editorReady(page);
  // The canvas takes the stage's size (the side panel and viewport decide it); its first paint, a frame or more after the box is known, sets its backing store at the device ratio. Wait for that paint: a snapshot right after "visible" still sees the 300x150 default.
  await page.waitForFunction(
    () => {
      const c = document.querySelector("canvas.editor-canvas");
      if (!c || c.clientWidth === 0 || c.clientHeight === 0) return false;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      return Math.abs(c.width - Math.round(c.clientWidth * dpr)) <= 1 && Math.abs(c.height - Math.round(c.clientHeight * dpr)) <= 1;
    },
    null,
    { timeout: 10000 },
  ).catch(() => {});
  const size = await canvas.evaluate((c) => ({ w: c.width, h: c.height, cssW: c.clientWidth, cssH: c.clientHeight, dpr: Math.min(window.devicePixelRatio || 1, 2) }));
  check(size.cssW > 0 && size.cssH > 0, `editor canvas has no box (${size.cssW}x${size.cssH})`);
  check(Math.abs(size.w - Math.round(size.cssW * size.dpr)) <= 1 && Math.abs(size.h - Math.round(size.cssH * size.dpr)) <= 1, `editor canvas backing ${size.w}x${size.h} does not match its box ${size.cssW}x${size.cssH} at ${size.dpr}x`);
  for (const name of ["Box", "Select", "Undo", "Redo", "Menu"]) await button(page, name).waitFor({ state: "visible" });
  const menu = page.locator(".editor-menu");
  const items = page.locator(".editor-list .editor-item");
  await button(page, "Menu").click();
  await menu.waitFor({ state: "visible" });
  const maps = await builtinMaps(s.base);
  // The list fills from the server after the menu opens: wait for the full count, then report the count that was checked.
  await page.waitForFunction((n) => document.querySelectorAll(".editor-list .editor-item").length >= n, maps.length, { timeout: 10000 }).catch(() => {});
  const listed = await items.count();
  check(listed === maps.length, `editor menu lists ${listed} maps, the server has ${maps.length}`);
  await button(page, "Close").click();
  await menu.waitFor({ state: "hidden" });
  // a built-in map from the menu; a fresh editor has nothing to replace
  await button(page, "Menu").click();
  await items.first().click();
  const replace = page.getByRole("alertdialog", { name: "Replace the current map?", exact: true });
  if (await replace.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false)) {
    await replace.getByRole("button", { name: "Replace map", exact: true }).click();
  }
  await menu.waitFor({ state: "hidden" });
  await button(page, "Menu").click();
  await menu.waitFor({ state: "visible" });
  const code = await page.locator("textarea.editor-code").inputValue();
  check(code.length > 0, "share code is empty");
  await button(page, "Close").click();
  await menu.waitFor({ state: "hidden" });
  // editor-testplay: Test play starts an offline match; Edit returns to the canvas
  await button(page, "Test play").click();
  const title = page.locator(".offline.playing .offline-title");
  await title.waitFor({ state: "visible" });
  check(((await title.textContent()) ?? "").trim().length > 0, "test play shows no match title");
  await button(page, "Edit").click();
  await canvas.waitFor({ state: "visible" });
  return "editor canvas drawn at its box with tools; Menu lists the built-in maps and Close hides it; Test play then Edit";
}

/** modal-kit and editor-save-dialog: Save to library opens a modal with Map name and Save; Cancel closes it. editor-toasts: Save saves and toasts. */
async function matchEditorSave(s) {
  const user = await signedIn(s, "edsave");
  const { page } = user;
  await navTo(page, "Map editor");
  await editorReady(page);
  const modal = page.locator("dialog.modal[open]");
  await button(page, "Menu").click();
  await page.getByRole("button", { name: "Save to library", exact: true }).click();
  await modal.waitFor({ state: "visible" });
  check((await modal.count()) === 1, `${await modal.count()} modals open after Save to library`);
  check(await modal.getByLabel("Map name", { exact: true }).isVisible(), "save dialog has no Map name field");
  check(await modal.getByRole("button", { name: "Save", exact: true }).isVisible(), "save dialog has no Save button");
  await modal.getByRole("button", { name: "Cancel", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  const name = uniqueName("edsave");
  await button(page, "Menu").click();
  await page.getByRole("button", { name: "Save to library", exact: true }).click();
  await modal.getByLabel("Map name", { exact: true }).fill(name);
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await page.locator(".toast-info").filter({ hasText: "Saved to your library" }).waitFor({ state: "visible" });
  return `Save dialog (Map name, Save) closes on Cancel; Save toasts "Saved to your library" (${name})`;
}

/** editor-save-dialog (guest variant): a guest's Save opens the modal that keeps the map on this device or signs them in. */
async function matchEditorGuest(s) {
  const guest = await s.open("edguest", { name: uniqueName("edg") });
  const { page } = guest;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Map editor");
  await editorReady(page);
  await button(page, "Menu").click();
  for (const name of ["Save on this device", "Load file", "Download", "Copy map code", "New map"]) {
    check(await page.getByRole("button", { name, exact: true }).first().isVisible(), `editor menu has no ${name}`);
  }
  await page.getByRole("button", { name: "Save on this device", exact: true }).click();
  const modal = page.locator("dialog.modal[open]");
  await modal.waitFor({ state: "visible" });
  check((await modal.count()) === 1, `${await modal.count()} modals open for a guest save`);
  check(await modal.getByLabel("Map name", { exact: true }).isVisible(), "the guest's save dialog has no Map name field");
  await modal.getByRole("button", { name: "Cancel", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  await button(page, "Menu").click();
  await page.getByRole("button", { name: "Save on this device", exact: true }).click();
  await modal.getByRole("button", { name: "Sign in", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  await editorCanvas(page).waitFor({ state: "detached" });
  return "guest Save asks for a name in one modal; Cancel closes it and Sign in goes to the Profile page";
}

/**
 * editor-inspector: shape fields keep every edit across a reselect: one committed with Enter, one committed by a click on the canvas, both read back after the body is selected again.
 * The body's lone shape shows under the body's own fields, so no label may name both a body field and a shape field
 * (player report #4: two "Scenery (no physics)" switches, one per scope). The offsets sit under the shape's "More".
 */
async function matchEditorInspector(s) {
  const user = await signedIn(s, "edinsp");
  const { page } = user;
  await navTo(page, "Map editor");
  const canvas = editorCanvas(page);
  await editorReady(page);
  const box = await waitStable(canvas);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await button(page, "Box").click();
  await page.mouse.move(cx - 80, cy - 50);
  await page.mouse.down();
  await page.mouse.move(cx + 80, cy + 50, { steps: 8 });
  await page.mouse.up();
  await button(page, "Select").click();
  const shape = page.locator('.editor-side [data-group="shape"]');
  const offX = shape.getByLabel("Offset X", { exact: true });
  const offY = shape.getByLabel("Offset Y", { exact: true });
  const selectBody = async () => {
    await page.mouse.click(cx, cy);
    await shape.locator("summary").filter({ hasText: "More" }).click();
    await offX.waitFor({ state: "visible" });
  };
  await selectBody();
  const repeats = await page.locator(".editor-side .inspector").first().evaluate((panel) => {
    const text = (l) => (l.querySelector("input, select")?.getAttribute("aria-label") ?? l.querySelector(".field-label, span")?.textContent ?? "").trim();
    const shapeEl = panel.querySelector('[data-group="shape"]');
    const own = [...panel.querySelectorAll("label")].filter((l) => !shapeEl.contains(l)).map(text);
    const names = [...shapeEl.querySelectorAll("label")].map(text);
    return names.filter((t, i) => t !== "" && (own.includes(t) || names.indexOf(t) !== i));
  });
  check(repeats.length === 0, `body and shape fields share labels: ${[...new Set(repeats)].join(", ")}`);
  // The offsets move the shape in map units: at the opening zoom (Screen width across the canvas) 7.5 units is about
  // 200px, past the 160px box, so the reselect click at the centre would miss it. Small offsets keep it under the pointer.
  await offX.fill("1.5");
  await offX.press("Enter");
  await offY.fill("0.5");
  // A canvas press blurs the field (its change commits the 0.5), then clears the selection.
  await page.mouse.click(box.x + 5, box.y + 5);
  await shape.waitFor({ state: "detached" });
  await selectBody();
  const want = { x: "1.5", y: "0.5" };
  let got = {};
  for (let i = 0; i < 30; i++) {
    got = { x: await offX.inputValue(), y: await offY.inputValue() };
    if (got.x === want.x && got.y === want.y) break;
    await sleep(100);
  }
  check(got.x === want.x, `Offset X is ${got.x} after reselect, edited to ${want.x}`);
  check(got.y === want.y, `Offset Y is ${got.y} after reselect, edited to ${want.y}`);
  return "shape Offset X and Y survive a reselect after Enter and blur commits; body and shape labels distinct";
}

/**
 * editor-inspector-close and editor-testplay-mode: on desktop the inspector's close button hides the panel (the canvas
 * widens) and the rail's Map settings button brings it back; test play starts in the mode picked beside it.
 */
async function matchEditorPanelAndMode(s) {
  const user = await signedIn(s, "edpanel");
  const { page } = user;
  await navTo(page, "Map editor");
  const canvas = editorCanvas(page);
  await editorReady(page);
  const side = page.getByRole("complementary", { name: "Inspector", exact: true });
  await side.waitFor({ state: "visible" });
  const wideBefore = (await waitStable(canvas)).width;
  await page.getByRole("button", { name: "Close inspector", exact: true }).click();
  await side.waitFor({ state: "hidden" });
  const wideAfter = (await waitStable(canvas)).width;
  check(wideAfter > wideBefore + 100, `the canvas did not take the inspector's width (${wideBefore} -> ${wideAfter})`);
  await page.locator(".editor-side-toggle").click();
  await side.waitFor({ state: "visible" });
  // A built-in map from the editor's Menu: a fresh map has no ground, so nobody would stay on screen.
  await button(page, "Menu").click();
  await page.locator(".editor-list .editor-item").first().click();
  const replace = page.getByRole("alertdialog", { name: "Replace the current map?", exact: true });
  if (await replace.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false)) {
    await replace.getByRole("button", { name: "Replace map", exact: true }).click();
  }
  await page.locator(".editor-menu").waitFor({ state: "hidden" });
  const mode = page.getByRole("combobox", { name: "Test play mode", exact: true });
  check((await mode.inputValue()) === "6", `test play mode starts at ${await mode.inputValue()}, not Endless`);
  await mode.selectOption({ label: "Team rounds" });
  await button(page, "Test play").click();
  await page.locator(".offline.playing").waitFor();
  // A mode other than Endless adds a dummy opponent: the overlay's QA hook draws two name labels (you and Dummy).
  await page.waitForFunction(() => (globalThis.__qaDraw?.rects ?? []).filter((r) => r.kind === "label").length === 2, null, { timeout: 15000 });
  await button(page.locator(".offline-top"), "Edit").click();
  await canvas.waitFor({ state: "visible" });
  return `inspector closes (canvas ${wideBefore} -> ${wideAfter} px) and reopens; test play in Team rounds runs with a dummy opponent`;
}

/**
 * editor-testplay-drawn: a map drawn from scratch plays. A floor, two spawns above it and a turret; in Team rounds both
 * players stand on the floor for 2 s (they fell out of a new map's 0 x 0 arena at once) and the turret's range ring
 * draws (a negative ellipse radius stopped test play).
 */
async function matchEditorDrawnPlays(s) {
  const user = await signedIn(s, "eddrawn");
  const { page } = user;
  await navTo(page, "Map editor");
  const canvas = editorCanvas(page);
  await editorReady(page);
  const box = await waitStable(canvas);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await button(page, "Box").click();
  await page.mouse.move(cx - 250, cy + 100);
  await page.mouse.down();
  await page.mouse.move(cx + 250, cy + 140, { steps: 8 });
  await page.mouse.up();
  for (const [tool, dx, dy] of [["Spawn", -120, 40], ["Spawn", 120, 40], ["Turret", 0, 60]]) {
    await button(page, tool).click();
    await page.mouse.click(cx + dx, cy + dy);
  }
  await page.getByRole("combobox", { name: "Test play mode", exact: true }).selectOption({ label: "Team rounds" });
  await button(page, "Test play").click();
  await page.locator(".offline.playing").waitFor();
  const labels = () => page.evaluate(() => (globalThis.__qaDraw?.rects ?? []).filter((r) => r.kind === "label").length);
  await page.waitForFunction(() => (globalThis.__qaDraw?.rects ?? []).filter((r) => r.kind === "label").length === 2, null, { timeout: 15000 });
  await sleep(2000);
  const stopped = await page.getByText(/Test play stopped/).count();
  check(stopped === 0, `test play stopped: ${stopped ? await page.getByText(/Test play stopped/).first().textContent() : ""}`);
  const left = await labels();
  check(left === 2, `${left} of 2 players are still on the map 2 s into test play`);
  await button(page.locator(".offline-top"), "Edit").click();
  await canvas.waitFor({ state: "visible" });
  return "a drawn floor, two spawns and a turret play in Team rounds: both players stay 2 s, no stop";
}

/** A box across the middle of the canvas: the Box tool draws it, then Select is back. */
async function drawEditorBox(page, box) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await button(page, "Box").click();
  await page.mouse.move(cx - 80, cy - 50);
  await page.mouse.down();
  await page.mouse.move(cx + 80, cy + 50, { steps: 8 });
  await page.mouse.up();
  await button(page, "Select").click();
}

/**
 * editor-draft-title: the title and the library link are kept in the draft. The title shows after Save to library; after
 * a reload with unsaved edits the title is back, Save updates the library map without asking, and no leave-page prompt
 * was raised.
 */
async function matchEditorDraftTitle(s) {
  const user = await signedIn(s, "eddraft");
  const { page } = user;
  const dialogs = [];
  page.on("dialog", (d) => {
    dialogs.push(d.type());
    void d.accept();
  });
  await navTo(page, "Map editor");
  const canvas = editorCanvas(page);
  await editorReady(page);
  const title = page.getByRole("textbox", { name: "Editor map name", exact: true });
  const name = uniqueName("eddraft");
  await title.fill(name);
  await title.press("Tab");
  await drawEditorBox(page, await waitStable(canvas));
  await button(page, "Menu").click();
  await page.getByRole("button", { name: "Save to library", exact: true }).click();
  const modal = page.locator("dialog.modal[open]");
  await modal.waitFor({ state: "visible" });
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await page.locator(".toast-info").filter({ hasText: "Saved to your library" }).waitFor({ state: "visible" });
  check((await title.inputValue()) === name, `title is "${await title.inputValue()}" after Save to library, named "${name}"`);
  await drawEditorBox(page, await waitStable(canvas));
  await page.reload();
  await menuName(page).waitFor();
  await navTo(page, "Map editor");
  await canvas.waitFor({ state: "visible" });
  await page.locator(".editor-loading").waitFor({ state: "hidden" });
  const restored = page.getByRole("textbox", { name: "Editor map name", exact: true });
  check((await restored.inputValue()) === name, `title after reload is "${await restored.inputValue()}", not "${name}"`);
  await page.locator(".editor-state").filter({ hasText: /^Unsaved changes$/ }).waitFor();
  await button(page, "Save").click();
  await page.locator(".editor-state").filter({ hasText: /^Saved$/ }).waitFor();
  check((await page.locator("dialog.modal[open]").count()) === 0, "saving a map that is in the library opened a dialog");
  check(!dialogs.includes("beforeunload"), "reloading the editor with unsaved edits asked to leave the page");
  return `title "${name}" and the library link survive a reload; Save updates it; no leave prompt`;
}

/**
 * editor-paste-messages: the menu's paste box and file load explain a refusal in a plain sentence: an empty box, a code
 * that does not decode, and a file with no map keys. A pasted code opens untitled.
 */
async function matchEditorPasteMessages(s) {
  const user = await signedIn(s, "edpaste");
  const { page } = user;
  await navTo(page, "Map editor");
  const canvas = editorCanvas(page);
  await editorReady(page);
  const menu = page.locator(".editor-menu");
  const toast = (text, kind) => page.locator(`.toast-${kind}`).filter({ hasText: text });
  const pasteBox = page.getByRole("textbox", { name: "Map code to open", exact: true });
  await button(page, "Menu").click();
  await menu.waitFor({ state: "visible" });
  const open = menu.getByRole("button", { name: "Open", exact: true });
  await open.click();
  await toast("Paste a map code first", "error").waitFor({ state: "visible" });
  await pasteBox.fill("not a map code");
  await open.click();
  await toast("That is not a map code.", "error").waitFor({ state: "visible" });
  await page.locator('input[type="file"][aria-label="Open map file"]').setInputFiles({
    name: "hitbox.json",
    mimeType: "application/json",
    buffer: Buffer.from('{"name":"hitbox","maps":[]}'),
  });
  await toast("This is not a neobox map.", "error").waitFor({ state: "visible" });
  await button(page, "Close").click();
  await menu.waitFor({ state: "hidden" });
  await drawEditorBox(page, await waitStable(canvas));
  await button(page, "Menu").click();
  await menu.waitFor({ state: "visible" });
  const code = await page.locator("textarea.editor-code").inputValue();
  check(code.length > 0, "share code is empty after a box is drawn");
  await pasteBox.fill(code);
  await open.click();
  const replace = page.getByRole("alertdialog", { name: "Replace the current map?", exact: true });
  await replace.waitFor({ state: "visible" });
  await replace.getByRole("button", { name: "Replace map", exact: true }).click();
  await toast("Opened map code", "info").waitFor({ state: "visible" });
  const title = await page.getByRole("textbox", { name: "Editor map name", exact: true }).inputValue();
  check(title === "", `a pasted code titled the map "${title}"`);
  return "empty paste, bad code and a file with no map keys show plain messages; a pasted code opens untitled";
}

/**
 * editor-testplay-pending: Test play waits for the engine download. The button is busy and the engine strip shows
 * progress; a failed download keeps the play pending behind Try again, and Try again starts the game.
 */
async function matchEditorTestPlayPending(s) {
  const h = await s.open("edwasm", { name: uniqueName("edw") });
  const { page } = h;
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let first = true;
  await page.route("**/neobox*.wasm", async (route) => {
    if (!first) return route.continue();
    first = false;
    await gate;
    await route.abort();
  });
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Map editor");
  // Test play refuses a map with no spawn before it loads the engine; one spawn is enough for Endless.
  const box = await editorReady(page);
  await button(page, "Spawn").click();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const test = page.locator('button[aria-label="Test play"]');
  await test.click();
  await page.waitForFunction(() => document.querySelector('button[aria-label="Test play"]')?.disabled === true, null, { timeout: 300 });
  const strip = page.locator(".engine-status");
  await strip.getByText("Loading the game engine", { exact: false }).waitFor({ state: "visible" });
  check(await test.getAttribute("aria-busy") === "true", "Test play is not busy while the engine loads");
  release();
  await strip.getByText("The game engine failed to load", { exact: false }).waitFor({ state: "visible" });
  check(await test.isDisabled(), "Test play is enabled behind a failed engine download");
  await strip.getByRole("button", { name: "Try again", exact: true }).click();
  await page.locator(".offline.playing").waitFor();
  check((await page.locator(".engine-status").count()) === 0, "the engine strip stayed up in the game");
  await button(page.locator(".offline-top"), "Edit").click();
  // The aborted download is this scenario's own doing: the browser logs the failed wasm request as a console error.
  h.problems.splice(0, h.problems.length, ...h.problems.filter((p) => !/console error: .*neobox-\w+\.wasm/.test(p)));
  await page.locator("canvas.editor-canvas").waitFor({ state: "visible" });
  return "Test play is busy while the engine downloads; a failed download offers Try again, which starts the game";
}

/** round-card: a round a non-team player wins ends with the winner card naming them (no text banner); the match goes on. */
async function matchWinnerCard(s) {
  const hostName = uniqueName("wch");
  const host = await s.open("wc-host", { name: hostName });
  const roomName = uniqueName("wc");
  const code = await createRoom(host, s.base, roomName, { isPublic: false });
  const guestName = uniqueName("wcg");
  const guest = await s.open("wcg", { name: guestName });
  await joinByInvite(guest, s.base, code, roomName);
  const { page } = host;
  await page.locator("li.room-player").filter({ hasText: guestName }).waitFor();
  // no ground: the players fall off the map; Rounds (mode 2) ends each round with a winner while the match (objectiveLimit 10 round wins) goes on
  await button(page, "Change map").click();
  await page.getByLabel("Map code or JSON", { exact: true }).fill(SPECTATE_MAP);
  await button(page, "Use code").click();
  const chat = page.getByLabel("Chat message", { exact: true });
  await chat.fill("/mode 2");
  await chat.press("Enter");
  await chat.fill("/set objectiveLimit 10");
  await chat.press("Enter");
  await page.locator("div.room-chat-log").getByText("objectiveLimit: 10").waitFor();
  await startMatch(host, [guest]);
  await page.waitForFunction(() => globalThis.__qaCard?.name, null, { timeout: 60_000 });
  const card = await page.evaluate(() => globalThis.__qaCard);
  check([hostName, guestName].includes(card.name), `card names "${card.name}", expected one of ${hostName}, ${guestName}`);
  return `round-end card names "${card.name}" (colour ${card.colour}); the match goes on`;
}

/** postgame: a private room's signed-in host and guest see Game over with an XP line; Escape closes the host's; the room roster shows the level chip. */
async function matchPostgame(s) {
  const user = await signedIn(s, "pg");
  const { page } = user;
  const roomName = uniqueName("pg");
  const code = await createRoom(user, s.base, roomName, { isPublic: false });
  const guest = await signedIn(s, "pgg");
  await joinByInvite(guest, s.base, code, roomName);
  await page.locator("li.room-player").filter({ hasText: guest.userName }).waitFor();
  // a map with no ground and one life each: the match ends by itself
  const voidMap = '{"b":[],"j":[],"s":[{"1":15,"2":10},{"1":25,"2":10}],"p":[],"tu":[],"tc":[],"gp":[],"c":[],"set":{"3":40,"15":40,"16":25}}';
  await button(page, "Change map").click();
  await page.getByLabel("Map code or JSON", { exact: true }).fill(voidMap);
  await button(page, "Use code").click();
  const chat = page.getByLabel("Chat message", { exact: true });
  await chat.fill("/mode 1");
  await chat.press("Enter");
  await chat.fill("/set objectiveLimit 1");
  await chat.press("Enter");
  await page.locator("div.room-chat-log").getByText("objectiveLimit: 1").waitFor();
  await button(page, "Start").click();
  const panel = page.getByRole("dialog", { name: "Game over" });
  await panel.waitFor({ timeout: 60_000 });
  const xp = panel.getByText(/\+\d+ xp/);
  // the count runs up to the award after a short delay; read it once it lands
  await panel.getByText(/\+[1-9]\d* xp/).waitFor();
  const guestPanel = guest.page.getByRole("dialog", { name: "Game over" });
  await guestPanel.waitFor({ timeout: 20_000 });
  const gain = (await xp.textContent())?.trim();
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  await page.locator("span.room-level").filter({ hasText: /^Lv \d+$/ }).first().waitFor();
  return `Game over on both pages with "${gain}"; Escape closes it; level chip shows`;
}

export const matchInvScenarios = [
  { name: "inv match hud and menu", inv: ["hud-main", "hud-menu", "hud-menu (Volume)", "hud-menu (Mute music)", "hud-menu (Fullscreen)", "hud-menu (Change controls)", "hud-stats", "hud-scores", "hud-end (host End match)"], run: matchHudMenu, serial: true },
  { name: "inv match menu lobby", inv: ["hud-menu (Show lobby)"], run: matchMenuLobby },
  { name: "inv match leave", inv: ["hud-leave"], run: matchLeave },
  { name: "inv match back asks", inv: ["hud-menu (Show lobby)"], run: matchBackAsks },
  { name: "inv match chat", inv: ["chat-open-enter", "chat-send", "chat-history", "chat-close", "chat-escape-menu", "chat-length", "hud-typing"], run: matchChat },
  { name: "inv match chat history", inv: ["chat-scrollback", "chat-profile"], run: matchChatHistory },
  { name: "inv match keyboard", run: matchKeyboard },
  { name: "inv match chat colours", inv: ["chat-name-colour"], run: matchChatColours },
  { name: "inv match keys", inv: ["kb-reserved (F3/Tab/Enter in capture)"], run: matchKeys },
  { name: "inv match defaults", inv: ["kb-default-bindings"], run: matchDefaults },
  { name: "inv match mouse", inv: ["mouse-input"], run: matchMouse },
  { name: "inv match gamepad", inv: ["gamepad-map"], run: matchPad },
  { name: "inv match spectate", inv: ["hud-spectate", "chat-spectate-step"], run: matchSpectate },
  { name: "inv match spectate join", inv: ["hud-spectate"], run: matchSpectateJoin },
  { name: "inv match team change clock", inv: [], run: matchTeamChangeClock, serial: true },
  { name: "inv match gamepad actions", inv: ["gamepad-push", "gamepad-bat", "gamepad-rocket", "gamepad-grab"], run: matchPadActions },
  { name: "match pedal axis", run: matchPedalAxis },
  { name: "inv match blur", inv: ["kb-blur-clear"], run: matchBlurClear },
  { name: "inv match record", inv: ["NEW-chat-record"], run: matchChatRecord },
  { name: "inv match rotate gate", inv: ["hud-rotate"], run: matchRotateGate },
  { name: "inv match phone chat", inv: ["hud-chat (touch Chat button)"], run: matchPhoneChat },
  { name: "inv match phone chat scroll", inv: ["chat-scrollback"], cdp: true, run: matchPhoneChatScroll },
  { name: "inv match matching", inv: ["hud-matching"], run: matchQuickAlone },
  { name: "inv match sign-out error", inv: ["hud-error"], run: matchSignOutError },
  { name: "inv match quick xp", inv: ["hud-xp", "xp-quick"], topology: flatRotationServer, run: matchQuickXp },
  { name: "inv match jukebox", inv: ["jukebox-url-enter", "jukebox-panel", "jukebox-toasts", "toast-host"], run: matchJukebox },
  { name: "inv match screen transition", inv: ["screen-transition", "modal-kit"], run: matchScreenTransition },
  { name: "inv match boot", inv: ["boot-splash"], run: matchBoot },
  { name: "inv match phone hud", inv: ["hud-full", "hud-menu (End match)", "hud-menu (Report a bug)"], run: matchPhoneHud },
  { name: "inv match practice", inv: ["practice-setup", "practice-play"], run: matchPractice },
  { name: "inv match training", inv: ["training-hall"], run: matchTraining },
  { name: "inv match report stays", inv: ["hud-menu (Report a bug)", "modal-kit"], run: matchReportStays },
  { name: "inv match replay", inv: ["NEW-replay-save", "replay-picker", "replay-view"], run: matchReplay },
  { name: "inv match editor menu", inv: ["editor-page", "editor-menu", "editor-testplay"], run: matchEditorMenu },
  { name: "inv match editor save", inv: ["editor-save-dialog", "editor-toasts"], run: matchEditorSave },
  { name: "inv match editor guest", inv: ["editor-save-dialog (guest)"], run: matchEditorGuest },
  { name: "inv match editor inspector", inv: ["editor-inspector-shape"], run: matchEditorInspector },
  { name: "inv match editor panel and mode", inv: ["editor-inspector-close", "editor-testplay-mode"], run: matchEditorPanelAndMode },
  { name: "inv match editor drawn map plays", inv: ["editor-testplay-drawn"], run: matchEditorDrawnPlays },
  { name: "inv match editor draft title", inv: ["editor-draft-title", "editor-save-dialog (linked)"], run: matchEditorDraftTitle },
  { name: "inv match editor paste messages", inv: ["editor-paste-messages", "editor-file-refused"], run: matchEditorPasteMessages },
  { name: "inv match editor test play pending", inv: ["editor-testplay-pending"], run: matchEditorTestPlayPending },
  { name: "inv match postgame", inv: ["postgame"], run: matchPostgame },
  { name: "inv match round card", inv: ["round-winner-card"], run: matchWinnerCard },
];
