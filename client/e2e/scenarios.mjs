// The e2e scenarios. Each one drives the real UI of a real server (see lib.mjs)
// and returns an optional detail string for its `ok` line. Each scenario gets its own server (a fresh database) unless
// it brings a topology, so `run.mjs` can run any subset in any order, in parallel.

import {
  ADMIN_PASSWORD,
  adminRoom,
  button,
  builtinMaps,
  createRoom,
  draftWhere,
  expectNoOverflow,
  savedDraft,
  gotoApp,
  matchWithGuest,
  menuName,
  phoneOptions,
  measureFirstChange,
  navTo,
  drumOption,
  editorReady,
  rollDrum,
  waitStable,
  PASSWORD,
  playFromMenu,
  probeChanges,
  waitQuiet,
  roomCode,
  allowYouTube,
  pressUpload,
  roomTitle,
  signedIn,
  sleep,
  uniqueName,
  waitForPixels,
  ensureProbe,
  joinByInvite,
  answerInvite,
  ensureRoomMap,
  startMatch,
  signUp,
  ipIn,
  geoServer,
  regionServers,
  rtcServer,
} from "./lib.mjs";
import { livenessScenarios } from "./liveness.mjs";
import { matchInvScenarios } from "./inv-match.mjs";
import { accountsInvScenarios } from "./inv-accounts.mjs";
import { roomsInvScenarios } from "./inv-rooms.mjs";
import { serverInvScenarios } from "./inv-server.mjs";
import { steadyScenarios } from "./steady.mjs";
import { transitionScenarios } from "./transition.mjs";
import { mapAspectScenarios } from "./mapaspect.mjs";
import { versionScenarios } from "./version.mjs";
import { updateScenarios } from "./update.mjs";
import { editorScenarios } from "./editor.mjs";
import { editorCanvasScenarios } from "./editor-canvas.mjs";
import { writeFileSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};

/** The Back button of the current screen (every screen has one). */
const back = (page) => button(page, "Back").first();

/** Waits until the menu's name box shows `name` (a signed-in account fills it in). */
async function expectMenuName(page, name) {
  for (let i = 0; i < 100; i++) {
    if ((await menuName(page).inputValue()) === name) return;
    await sleep(100);
  }
  throw new Error(`menu name is not "${name}"`);
}

/** Waits for a friend row matching `text`, re-opening the Friends screen (it only refreshes on open). */
async function friendRow(page, text, sub = "", timeoutMs = 25_000) {
  const end = Date.now() + timeoutMs;
  const row = page.locator("li.friend-row").filter({ hasText: text }).filter({ hasText: sub }).first();
  for (;;) {
    // the list loads after the screen opens, so give each open a moment before re-opening
    if (await row.waitFor({ state: "attached", timeout: 2_000 }).then(() => true, () => false)) return row;
    if (Date.now() > end) throw new Error(`friend row "${text}" never appeared`);
    await back(page).click();
    await navTo(page, "Friends");
  }
}

/** Lobby room-player row for a name. */
const playerRow = (page, name) => page.locator("li.room-player").filter({ hasText: name });

// ------------------------------------------------------------------ scenarios

async function menu(s) {
  const h = await s.open("desktop");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  check(await drumOption(page, "Quick play").isVisible(), "Quick play option not visible");
  check(await drumOption(page, "Browse rooms").isVisible(), "Browse rooms option not visible");
  const links = ["Training", "Library", "Friends", "Practice", "Replay", "Map editor", "Settings", "About"];
  for (const link of links) {
    await navTo(page, link);
    if (link === "Map editor") {
      await button(page, "Back").click();
    } else if (link === "Training") {
      // the training hall is a game view: it leaves like practice does
      await button(page, "Leave").click();
    } else {
      // the other screens show a Back button
      await back(page).click();
    }
    await menuName(page).waitFor();
  }
  return `${links.length} links`;
}

async function settings(s) {
  const h = await s.open("desktop");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Settings");
  const jump = page.getByRole("button", { name: /^Jump key/ }).first();
  await jump.click();
  await page.keyboard.press("KeyK");
  await page.getByRole("button", { name: /^Jump key.*KeyK|^Jump key.*K\b/ }).first().waitFor();
  await page.reload();
  await menuName(page).waitFor();
  await navTo(page, "Settings");
  check(
    (await page.getByRole("button", { name: /^Jump key/ }).first().getAttribute("aria-label"))?.includes("K"),
    "rebound Jump key did not persist across reload",
  );
  const volume = page.getByRole("slider", { name: "Volume", exact: true });
  await volume.fill("30");
  await page.reload();
  await menuName(page).waitFor();
  await navTo(page, "Settings");
  check((await page.getByRole("slider", { name: "Volume", exact: true }).inputValue()) === "30", "volume did not persist");
  await page.getByLabel("Deuteranopia (green-blind)", { exact: false }).check();
  await page.reload();
  await menuName(page).waitFor();
  await navTo(page, "Settings");
  check(
    await page.getByLabel("Deuteranopia (green-blind)", { exact: false }).isChecked(),
    "palette choice did not persist",
  );
  // Touch: the tall Jump slot takes Bat; Bat moves into the slot Jump left. Persists across a reload.
  await page.locator(".settings-nav-item", { hasText: "Touch" }).click();
  await page.locator('.touch-layout select[data-slot="jump"]').selectOption("bat");
  await page.reload();
  await menuName(page).waitFor();
  await navTo(page, "Settings");
  check(
    (await page.locator('.touch-layout select[data-slot="jump"]').inputValue()) === "bat" &&
      (await page.locator('.touch-layout select[data-slot="bat"]').inputValue()) === "up",
    "touch button layout did not persist as a swap",
  );
  await button(page, "Reset to defaults").click();
  return "jump rebind, volume, palette, touch layout persisted";
}

async function accessibilityPrefs(s) {
  const { page } = await s.open("desktop");
  const openSettings = async () => {
    await page.goto(s.base);
    await menuName(page).waitFor();
    await navTo(page, "Settings");
    await page.getByRole("radiogroup", { name: "Motion", exact: true }).waitFor();
  };
  const choose = (group, option) =>
    page.getByRole("radiogroup", { name: group, exact: true }).getByRole("radio", { name: option, exact: true }).click();
  const rootData = (key) => page.evaluate((k) => document.documentElement.dataset[k], key);
  const rootFontSize = () => page.evaluate(() => getComputedStyle(document.documentElement).fontSize);
  const bodyFont = () => page.evaluate(() => getComputedStyle(document.body).fontFamily);

  // The system's reduce-motion setting applies while the player has not chosen one.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openSettings();
  check((await rootData("motion")) === "reduce", "system reduce-motion did not apply");
  // The player's choice overrides the system both ways.
  await choose("Motion", "Full");
  check((await rootData("motion")) === "full", "Full did not override the system reduce-motion");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await choose("Motion", "Reduce");
  check((await rootData("motion")) === "reduce", "Reduce did not override the system setting");
  await openSettings();
  check((await rootData("motion")) === "reduce", "Reduce did not persist across reload");

  await choose("Text size", "150%");
  check((await rootFontSize()) === "24px", `150% text size gave root font-size ${await rootFontSize()}`);
  await openSettings();
  check((await rootFontSize()) === "24px", "150% text size did not persist across reload");

  await page.getByRole("switch", { name: /^Readable font/ }).check();
  check((await rootData("font")) === "readable", "readable font did not apply");
  check((await bodyFont()).includes("OpenDyslexic"), `body font is ${await bodyFont()}`);
  await openSettings();
  check(await page.getByRole("switch", { name: /^Readable font/ }).isChecked(), "readable font did not persist across reload");
  check((await bodyFont()).includes("OpenDyslexic"), "readable font not applied after reload");

  await button(page, "Reset to defaults").click();
  await page.getByRole("dialog").getByRole("button", { name: "Reset everything", exact: true }).click();
  check((await rootFontSize()) === "16px", "reset did not restore the text size");
  check((await rootData("font")) === "default", "reset did not restore the font");
  return "motion override, 150% text, readable font persisted; reset restores";
}

async function accounts(s) {
  const name = uniqueName("acct");
  const h = await s.open("desktop");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await page.getByRole("button", { name: /^(Sign in|Profile, Level \d+)$/ }).first().click();
  await page.locator(".account-form").getByLabel("name", { exact: true }).fill(name);
  await page.getByLabel("password", { exact: true }).fill(PASSWORD);
  await button(page, "Create account").click();
  await page.getByText("Account created.").waitFor();
  await page.goto(s.base);
  await menuName(page).waitFor();
  await page.reload();
  await expectMenuName(page, name);
  await page.getByRole("button", { name: /^(Sign in|Profile, Level \d+)$/ }).first().click();
  await page.getByText(name, { exact: false }).first().waitFor();
  await button(page, "Sign out").click();
  await page.locator(".account-form").getByLabel("name", { exact: true }).waitFor();
  await page.locator(".account-form").getByLabel("name", { exact: true }).fill(name);
  await page.getByLabel("password", { exact: true }).fill(PASSWORD);
  await button(page, "Sign in").click();
  await page.getByText("Signed in.").waitFor();
  return `account ${name}`;
}

async function friends(s) {
  const a = await signedIn(s, "alice");
  const b = await signedIn(s, "bob");
  await navTo(a.page, "Friends");
  await a.page.getByLabel("friend's name", { exact: true }).fill(b.userName);
  await button(a.page, "Send request").click();
  await a.page.getByText(`Request sent to ${b.userName}.`).waitFor();
  await navTo(b.page, "Friends");
  const incoming = await friendRow(b.page, a.userName);
  await incoming.getByRole("button", { name: "Accept", exact: true }).click();
  await b.page.getByText(`You are now friends with ${a.userName}.`).waitFor();
  // B enters a room, which also marks B online: A sees the room in the friend row and can join it.
  const roomName = uniqueName("fr");
  await createRoom(b, s.base, roomName, { isPublic: true });
  await a.page.goto(s.base);
  await menuName(a.page).waitFor();
  await navTo(a.page, "Friends");
  const inRoom = await friendRow(a.page, b.userName, `in ${roomName}`);
  await inRoom.getByText(`in ${roomName}`, { exact: true }).waitFor();
  await inRoom.getByRole("button", { name: "Join", exact: true }).click();
  await roomTitle(a.page, roomName).waitFor();
  return "request, accept, online in a room, join";
}

async function library(s) {
  const user = await signedIn(s, "maker");
  const maps = await builtinMaps(s.base);
  const map = maps[0];
  const name = uniqueName("lib");
  const { page } = user;
  const openMap = async (p, mapName) => {
    await p.locator("ul[aria-label=maps] li").filter({ hasText: mapName }).first().locator(".map-card").click();
    const dlg = p.getByRole("dialog", { name: mapName, exact: true });
    await dlg.waitFor();
    return dlg;
  };
  await navTo(page, "Library");
  await page.getByRole("tab", { name: "Mine", exact: true }).or(button(page, "Mine")).first().click();
  await page.getByRole("button", { name: "Upload a map", exact: true }).click();
  await page.getByPlaceholder("Map name", { exact: true }).fill(name);
  await page.getByLabel("map code", { exact: true }).fill(map.code);
  await page.getByRole("radiogroup", { name: "Visibility", exact: true }).getByRole("radio", { name: "Public", exact: true }).click();
  await pressUpload(page);
  await page.locator("ul[aria-label=maps] li").filter({ hasText: name }).waitFor();
  // Not in public Browse until an admin approves it. The owner sees their own pending map
  // there too, so look from another visitor's browser.
  const visitor = await s.open("visitor");
  await visitor.page.goto(s.base);
  await menuName(visitor.page).waitFor();
  await navTo(visitor.page, "Library");
  await button(visitor.page, "Browse").or(visitor.page.getByRole("tab", { name: "Browse", exact: true })).first().click();
  check((await visitor.page.locator("ul[aria-label=maps] li").filter({ hasText: name }).count()) === 0, "unapproved map is public");

  const admin = await s.open("admin");
  await admin.page.goto(`${s.base}/admin#maps`);
  await admin.page.locator("#pw").fill(ADMIN_PASSWORD);
  await button(admin.page, "Log in").click();
  await admin.page.getByRole("heading", { name: "Map approvals" }).waitFor();
  await admin.page
    .locator("table#maps tbody tr")
    .filter({ hasText: name })
    .getByRole("button", { name: "Approve", exact: true })
    .click();
  await admin.page.getByText(`Approved ${name}.`).waitFor();

  await page.reload();
  await navTo(page, "Library");
  await button(page, "Browse").or(page.getByRole("tab", { name: "Browse", exact: true })).first().click();
  const card = page.locator("ul[aria-label=maps] li").filter({ hasText: name });
  await card.first().waitFor();
  const dlg = await openMap(page, name);
  check(await dlg.getByRole("button", { name: /^Upvote/ }).isDisabled(), "the author can vote on their own map");
  await dlg.getByRole("button", { name: "Star", exact: true }).click();
  await dlg.getByRole("button", { name: "Starred", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await dlg.waitFor({ state: "detached" });

  // Another account upvotes; the vote is still shown after a reload.
  const voter = await signedIn(s, "voter");
  await navTo(voter.page, "Library");
  let vote = await openMap(voter.page, name);
  await vote.getByRole("button", { name: /^Upvote/ }).click();
  await vote.locator('button[aria-pressed="true"]', { hasText: "Upvote" }).waitFor();
  await vote.getByTitle("Upvotes", { exact: true }).filter({ hasText: /^1$/ }).waitFor();
  await voter.page.keyboard.press("Escape");
  await vote.waitFor({ state: "detached" });
  await voter.page.reload();
  await navTo(voter.page, "Library");
  vote = await openMap(voter.page, name);
  await vote.locator('button[aria-pressed="true"]', { hasText: "Upvote" }).waitFor();
  await vote.getByTitle("Upvotes", { exact: true }).filter({ hasText: /^1$/ }).waitFor();

  // A room host picks the approved map from the room's Library picker.
  await back(page).click();
  const roomName = uniqueName("pick");
  await createRoom(user, s.base, roomName, { isPublic: true });
  await button(page, "Change map").click();
  await button(page, "Library").click();
  const picker = page.getByRole("dialog", { name: "Pick a map" });
  await picker.waitFor();
  await picker.locator(".map-card").filter({ hasText: name }).first().click();
  await page.locator(".room-map-name").filter({ hasText: name }).waitFor();
  return `approved ${name}, voted, starred, picked in room`;
}

/** An unlisted map's copied link opens its dialog for a guest, who can play it; private ends the link. */
async function mapLink(s) {
  const owner = await signedIn(s, "maker", uniqueName("maker"), { clipboard: true });
  const { page } = owner;
  const [map] = await builtinMaps(s.base);
  const name = uniqueName("link");
  await navTo(page, "Library");
  await page.getByRole("tab", { name: "Mine", exact: true }).click();
  await button(page, "Upload a map").click();
  await page.getByPlaceholder("Map name", { exact: true }).fill(name);
  await page.getByLabel("map code", { exact: true }).fill(map.code);
  await page.getByRole("radiogroup", { name: "Visibility", exact: true }).getByRole("radio", { name: "Unlisted", exact: true }).click();
  await pressUpload(page);
  await page.locator("ul[aria-label=maps] li").filter({ hasText: name }).locator(".map-card").click();
  const own = page.getByRole("dialog", { name, exact: true });
  await button(own, "Copy link").click();
  await page.getByText("Link copied.").waitFor();
  const link = await page.evaluate(() => navigator.clipboard.readText());

  const visitor = await s.open("visitor");
  const dialog = visitor.page.getByRole("dialog", { name, exact: true });
  const missing = visitor.page.getByRole("dialog", { name: "Map not found", exact: true });
  await gotoApp(visitor.page, link);
  await dialog.getByText("No times yet.").waitFor();
  check(visitor.page.url() === `${s.base}/`, `the key stays in the address: ${visitor.page.url()}`);
  check((await dialog.getByRole("button", { name: "Copy link", exact: true }).count()) === 0, "a visitor can copy the link");
  await button(dialog, "Play in a new room").click();
  await visitor.page.locator(".room-map-name").filter({ hasText: name }).waitFor();

  // a link pasted into an open tab changes only what follows the #, which loads no page
  await gotoApp(visitor.page, s.base);
  await visitor.page.evaluate((hash) => (location.hash = hash), new URL(link).hash);
  await dialog.waitFor();
  await visitor.page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await visitor.page.evaluate((hash) => (location.hash = hash), new URL(link).hash.replace(/key=.*/, `key=${"0".repeat(32)}`));
  await missing.waitFor();

  await own.locator("summary").click();
  await own.getByRole("radiogroup", { name: "Visibility", exact: true }).getByRole("radio", { name: "Private", exact: true }).click();
  await button(own, "Save changes").click();
  await button(own, "Copy link").waitFor({ state: "detached" });
  await gotoApp(visitor.page, "about:blank");
  await visitor.page.goto(link);
  await missing.waitFor();
  // Chromium logs the two refusals as console errors
  visitor.problems = visitor.problems.filter((p) => !p.includes("status of 404"));
  return "copied, opened as a guest, played, pasted into an open tab; private ends it";
}

async function roomMatch(s) {
  const m = await matchWithGuest(s, { clipboard: true });
  const { host, guest } = m;
  await waitForPixels(host, "host canvas");
  await waitForPixels(guest, "guest canvas");
  // Frames freeze during the start countdown; wait it out, then holding
  // ArrowRight moves the guest's player, so the rendered frames keep changing.
  await sleep(4000);
  const tick = () => guest.page.evaluate(() => globalThis.__qaTick?.tick ?? -1);
  const before = await probeChanges(guest.page);
  const ticks0 = await tick();
  await guest.page.keyboard.down("ArrowRight");
  // The sim runs on its own clock while the frames wait for the browser's animation frames, which a loaded host
  // delivers more slowly. Hold until the frames show the move and the sim has advanced, for up to 10 s.
  const end = Date.now() + 10_000;
  let moved = 0;
  let ticks = 0;
  for (;;) {
    moved = (await probeChanges(guest.page)) - before;
    ticks = (await tick()) - ticks0;
    if ((moved > 5 && ticks >= 10) || Date.now() > end) break;
    await sleep(100);
  }
  await guest.page.keyboard.up("ArrowRight");
  check(ticks >= 10, `the simulation did not advance while holding ArrowRight (${ticks} ticks)`);
  check(moved > 5, `guest frames barely changed while holding ArrowRight (${moved} changes over ${ticks} sim ticks)`);
  await host.page.locator(".hud-scores table.hud-table").waitFor({ state: "attached" }).catch(() => {});
  return `both canvases render; ${moved} frame changes while holding Right`;
}

/** Lobby: lock teams, kick, ban/unban, chat with Up-arrow recall. Runs before the match starts. */
async function roomLobby(s) {
  const hostName = uniqueName("host");
  const guestName = uniqueName("guest");
  const extraName = uniqueName("extra");
  const roomName = uniqueName("lobby");
  const host = await s.open("host", { name: hostName });
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  const guest = await s.open("guest", { name: guestName });
  await joinByInvite(guest, s.base, code, roomName);
  const extra = await s.open("extra", { name: extraName });
  await joinByInvite(extra, s.base, code, roomName);
  await playerRow(host.page, guestName).waitFor();
  await playerRow(host.page, extraName).waitFor();

  await button(host.page, "Lock teams").click();
  await button(host.page, "Unlock teams").waitFor();

  await playerRow(host.page, extraName).getByRole("button", { name: `Actions for ${extraName}`, exact: true }).click();
  await host.page.getByRole("menuitem", { name: "Kick", exact: true }).click();
  await playerRow(host.page, extraName).waitFor({ state: "detached" });
  await extra.page.getByText(/kicked/i).first().waitFor();

  await playerRow(host.page, guestName).getByRole("button", { name: `Actions for ${guestName}`, exact: true }).click();
  await host.page.getByRole("menuitem", { name: "Ban", exact: true }).click();
  await host.page.locator("li.room-ban").filter({ hasText: guestName }).waitFor();
  await host.page.locator("li.room-ban").filter({ hasText: guestName }).getByRole("button", { name: "Unban", exact: true }).click();
  await host.page.locator("li.room-ban").filter({ hasText: guestName }).waitFor({ state: "detached" });
  await joinByInvite(guest, s.base, code, roomName);
  await playerRow(host.page, guestName).waitFor();

  const message = `hello ${uniqueName("")}`.slice(0, 20);
  const chat = guest.page.getByLabel("Chat message", { exact: true });
  await chat.fill(message);
  await chat.press("Enter");
  await host.page.locator("div.room-chat-log").getByText(message, { exact: false }).waitFor();
  await guest.page.getByLabel("Chat message", { exact: true }).focus();
  await guest.page.keyboard.press("ArrowUp");
  check(
    (await guest.page.getByLabel("Chat message", { exact: true }).inputValue()) === message,
    "Up arrow did not recall the last chat line",
  );
  return `lock, kick, ban/unban, chat recall (room ${code})`;
}

/**
 * The lobby's Settings opens the player's Settings without leaving the room: the room code, the players and the connection
 * stay, and a volume changed there is applied. Back (desktop) or Escape (phone) returns to the same lobby.
 */
async function roomSettingsRoundTrip(s, phone) {
  const label = phone ? "phone" : "desktop";
  const hostName = uniqueName(`host${label}`);
  const guestName = uniqueName(`guest${label}`);
  const roomName = uniqueName(`settings${label}`);
  const host = await s.open(`host-${label}`, { name: hostName, phone });
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  const guest = await s.open(`guest-${label}`, { name: guestName });
  await joinByInvite(guest, s.base, code, roomName);
  const { page } = host;
  await playerRow(page, guestName).waitFor();

  await button(page, "Settings").click();
  const back = page.locator(".page-head .page-back");
  await back.waitFor({ state: "visible" });
  await page.locator(".settings-nav-item", { hasText: "Sound" }).click();
  await page.getByRole("slider", { name: "Volume", exact: true }).fill("30");
  const volume = await page.evaluate(() => JSON.parse(localStorage.getItem("neobox.prefs") || "null")?.volume);
  check(volume === 0.3, `Volume did not apply in Settings on ${label} (stored ${volume})`);

  if (phone) await page.keyboard.press("Escape");
  else await back.click();
  await roomTitle(page, roomName).waitFor();
  check((await roomCode(page)) === code, `Settings left room ${code} on ${label}`);
  await playerRow(page, guestName).waitFor();
  await connectedSeat(s.base, code, hostName);
  check((await page.evaluate(() => JSON.parse(localStorage.getItem("neobox.prefs") || "null")?.volume)) === 0.3, `Volume was lost on closing Settings on ${label}`);
}

async function roomSettingsFromLobby(s) {
  await roomSettingsRoundTrip(s, false);
  await roomSettingsRoundTrip(s, true);
  return "lobby Settings: same room code, players and connection after Back/Escape; volume applied (desktop, phone)";
}

/** Polls the admin view (refreshed about once a second) until `name` holds exactly one connected seat in room `code`. */
async function connectedSeat(base, code, name) {
  const end = Date.now() + 5000;
  for (;;) {
    const players = (await adminRoom(base, code)).players;
    const seats = players.filter((p) => p.name === name);
    if (seats.length === 1 && seats[0].connected) return seats[0];
    if (Date.now() > end) throw new Error(`${name} has no single connected seat: ${JSON.stringify(players.map((p) => [p.id, p.name, p.connected]))}`);
    await sleep(250);
  }
}

async function reconnect(s) {
  const m = await matchWithGuest(s, { clipboard: false });
  const { host, guest, guestName, code } = m;
  const before = await connectedSeat(s.base, code, guestName);
  await guest.page.reload();
  await guest.page.locator(".hud-leave").waitFor({ state: "visible", timeout: 20_000 });
  await waitForPixels(guest, "guest canvas after reload");
  await host.page.locator(".hud-leave").waitFor({ state: "visible" });
  // the reload resumed the held seat rather than joining as a second player
  await sleep(1500);
  const after = await connectedSeat(s.base, code, guestName);
  check(after.id === before.id, `the guest came back as player ${after.id}, was ${before.id}`);
  return `guest resumed seat ${before.id} in the same match`;
}

/**
 * The reload's resumed snapshot lands while the engine is still downloading (a slow link, a loaded host): the match
 * is entered once the engine has loaded, not left on the room screen.
 */
async function reconnectSlowEngine(s) {
  const m = await matchWithGuest(s, { clipboard: false });
  const { host, guest, guestName, code } = m;
  const before = await connectedSeat(s.base, code, guestName);
  // the engine's download is held until the resumed match is on the room screen
  let asked = () => {};
  const requested = new Promise((resolve) => {
    asked = resolve;
  });
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await guest.context.route("**/neobox*.wasm", async (route) => {
    asked();
    await gate;
    await route.continue();
  });
  // a slower CPU also stretches the engine's compile (chromium exposes the throttle)
  const cdp = s.env.browser.browserType().name() === "chromium" ? await guest.context.newCDPSession(guest.page) : null;
  await cdp?.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  guest.reloading = true;
  await guest.page.reload();
  const didAsk = await Promise.race([requested.then(() => true), sleep(10_000).then(() => false)]);
  check(didAsk, "the reloaded page did not ask for the engine");
  await guest.page.locator(".room-dock-status").getByText("Match in progress", { exact: true }).waitFor();
  // the resumed snapshot follows the room on the same socket: let it land while the engine still waits
  await sleep(500);
  check((await guest.page.locator(".hud-leave").count()) === 0, "the match opened before the engine loaded");
  release();
  await cdp?.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  await guest.page.locator(".hud-leave").waitFor({ state: "visible", timeout: 20_000 });
  await waitForPixels(guest, "guest canvas after reload");
  await host.page.locator(".hud-leave").waitFor({ state: "visible" });
  // the reload resumed the held seat rather than joining as a second player
  await sleep(1500);
  const after = await connectedSeat(s.base, code, guestName);
  check(after.id === before.id, `the guest came back as player ${after.id}, was ${before.id}`);
  return `guest resumed seat ${before.id} while the engine loaded, then entered the match`;
}

async function quickPlay(s) {
  const host = await s.open("qhost", { name: uniqueName("qh") });
  const roomName = uniqueName("qroom");
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  const fresh = await s.open("fresh", { name: uniqueName("qf") });
  await fresh.page.goto(s.base);
  await menuName(fresh.page).fill(uniqueName("qf"));
  await playFromMenu(fresh.page, null, { quick: true });
  await fresh.page.getByRole("heading", { name: "Quick play", exact: true }).waitFor();
  // the original's cards: players online and a rotation carousel that steps through the maps
  const card = fresh.page.locator(".quick-card", { hasText: "Last One Standing" });
  await card.getByText(/\d+ playing/).waitFor();
  const mid = card.locator(".quick-map");
  const first = await mid.getAttribute("title");
  await card.getByRole("button", { name: "Next Last One Standing map" }).click();
  check((await mid.getAttribute("title")) !== first, "the carousel did not move");
  await card.locator(".quick-choose").click();
  // quick-play rooms start by themselves: the match HUD comes up without a host
  await fresh.page.locator(".hud-leave").waitFor({ state: "visible", timeout: 20_000 });
  await waitForPixels(fresh, "quick-play canvas");
  check(!fresh.page.url().endsWith(`/${code}`), "quick play joined the custom room");
  // alone in the room: the original's matchmaking notice
  await fresh.page.getByText("Waiting for other players to join this arena...").waitFor();
  return "mode card (count, carousel) opened a self-starting quick-play match with the matching notice";
}

/** Experience: a finished match shows the post-game panel and levels appear in the roster. */
async function levels(s) {
  const user = await signedIn(s, "lvl");
  const { page } = user;
  const roomName = uniqueName("lv");
  const code = await createRoom(user, s.base, roomName, { isPublic: false });
  const guestName = uniqueName("lg");
  const guest = await s.open("lv-guest", { name: guestName });
  await joinByInvite(guest, s.base, code, roomName);
  await playerRow(page, guestName).first().waitFor();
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
  await panel.getByText(/\+\d+ xp/).waitFor();
  const guestPanel = guest.page.getByRole("dialog", { name: "Game over" });
  await guestPanel.waitFor({ timeout: 20_000 });
  // A guest's meter stops at the guest cap (level 1, 99 of 100 xp) however large the award: no "Level 2!", no count past it.
  const guestRange = guestPanel.locator(".postgame-level-range");
  let last = "";
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    const now = `${await guestPanel.locator(".postgame-gain").textContent()}|${await guestRange.textContent()}`;
    if (now === last) break;
    last = now;
  }
  const range = ((await guestRange.textContent()) ?? "").trim();
  const kept = /^(\d+) \/ (\d+) xp$/.exec(range);
  check(kept !== null && Number(kept[2]) === 100 && Number(kept[1]) <= 99, `guest meter reads "${range}", not at most 99 / 100 xp`);
  check(!(await guestPanel.locator(".postgame-levelup").isVisible()), "a guest's post-game panel announces a level past the guest cap");
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  await page.locator("span.room-level").filter({ hasText: /^Lv \d+$/ }).first().waitFor();
  return "post-game panel for the account and the guest, level in the roster";
}

/** Lobby signals: emoji shortcodes, typing indicator, start countdown with abort. */
async function lobbySignals(s) {
  const hostName = uniqueName("sh");
  const guestName = uniqueName("sg");
  const roomName = uniqueName("sig");
  const host = await s.open("sig-host", { name: hostName });
  const code = await createRoom(host, s.base, roomName, { isPublic: false });
  const guest = await s.open("sig-guest", { name: guestName });
  await joinByInvite(guest, s.base, code, roomName);
  await host.page.locator("div.room-chat-log").getByText(`${guestName} has joined the game`).waitFor();
  const chat = guest.page.getByLabel("Chat message", { exact: true });
  await chat.pressSequentially("gg :fire:", { delay: 30 });
  await host.page.locator(".room-typing", { hasText: `${guestName} is` }).waitFor();
  await chat.press("Enter");
  await host.page.locator("div.room-chat-log").getByText("gg 🔥").waitFor();
  await button(host.page, "Start").click();
  await button(host.page, "Abort start").click();
  await button(host.page, "Start").waitFor();
  check(!(await host.page.locator(".hud-leave").isVisible()), "aborted countdown still started the match");
  return "join line, typing indicator, emoji, start abort";
}

/** Training hall: lessons name the bound keys; Leave returns to the menu. */
async function training(s) {
  const h = await s.open("training", { name: uniqueName("tr") });
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Training");
  await page.locator(".training-text").waitFor();
  await waitForPixels(h, "training canvas");
  const first = await page.locator(".training-text").textContent();
  await button(page, "Next").click();
  const second = await page.locator(".training-text").textContent();
  check(first !== second, "Next did not change the lesson");
  await button(page, "Replay tutorial").click();
  const again = await page.locator(".training-text").textContent();
  check(again === first, `Replay tutorial did not return to the first lesson: ${again}`);
  await button(page, "Leave").click();
  await menuName(page).waitFor();
  return "lessons step, replay tutorial, canvas renders, leave";
}

/**
 * Training hall, knockout lesson: the local player stomps a dummy from above (a kill by player 0 of dummy 1 or 2, read from
 * the framebuffer's kill list), which completes lesson 3 and opens lesson 4. The lesson names no key, so the kill is the check.
 */
async function trainingKnockout(s) {
  const h = await s.open("training-knockout", { name: uniqueName("tk") });
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Training");
  await page.locator(".training-text").waitFor();
  await waitForPixels(h, "training canvas");
  await button(page, "Next").click();
  await button(page, "Next").click();
  check((await page.locator(".training-count").textContent()) === "3 of 7", "the knockout lesson is not third of seven");
  const snap = () =>
    page.evaluate(() => {
      const fb = globalThis.__qaEngine?.framebuffer?.();
      if (!fb) return null;
      const u = fb.u32,
        f = fb.f32;
      const players = [];
      for (let i = 0; i < u[3]; i++) {
        const o = u[4] + i * 14;
        players.push({ id: u[o], x: f[o + 1], y: f[o + 2] });
      }
      const kills = [];
      for (let i = 0; i < u[30]; i++) {
        const o = u[31] + i * 3;
        kills.push({ killer: u[o], victim: u[o + 1] });
      }
      return { players, kills };
    });
  let held = null;
  const setHeld = async (k) => {
    if (held === k) return;
    if (held) await page.keyboard.up(held);
    if (k) await page.keyboard.down(k);
    held = k;
  };
  // the framebuffer's kill list is transient (a kill can pass between two reads), so a knock also shows as dummy 1 leaving
  // the framebuffer: a dummy only leaves by dying
  let knocked = false;
  let dummySeen = false;
  const scan = async () => {
    const v = await snap();
    if (v?.kills.some((k) => k.killer === 0 && (k.victim === 1 || k.victim === 2))) knocked = true;
    if (v?.players.some((p) => p.id === 1)) dummySeen = true;
    else if (dummySeen && v?.players.some((p) => p.id === 0)) knocked = true;
    return v;
  };
  // the local player and dummy 1 while both stand; null once a kill ends the walk
  const state = async () => {
    for (let i = 0; i < 100; i++) {
      const v = await scan();
      if (knocked) return null;
      const me = v?.players.find((p) => p.id === 0);
      const d = v?.players.find((p) => p.id === 1);
      if (me && d) return { me, d };
      await sleep(100);
    }
    throw new Error("the local player and dummy 1 never appeared in the framebuffer");
  };
  try {
    // walk to the dummy's right, jump, and steer left over it; repeat until the local player's kill lands
    for (let attempt = 0; attempt < 8 && !knocked; attempt++) {
      for (let i = 0; i < 80; i++) {
        const st = await state();
        if (!st) break;
        const dx = st.d.x - st.me.x;
        if (dx > -3.2 && dx < -1.2 && st.me.y > 23.4) break;
        await setHeld(dx > -2.2 ? "ArrowRight" : "ArrowLeft");
        await sleep(30);
      }
      if (knocked) break;
      await setHeld("ArrowLeft");
      await page.keyboard.down("ArrowUp");
      await sleep(100);
      await page.keyboard.up("ArrowUp");
      for (let i = 0; i < 40 && !knocked; i++) {
        await scan();
        await sleep(30);
      }
      await setHeld(null);
      await sleep(800);
    }
  } finally {
    await setHeld(null);
  }
  check(knocked, "the local player never knocked a dummy out");
  // the completed check shows for ADVANCE_MS (450 ms) before lesson 4 opens
  let count = "";
  for (let i = 0; i < 30 && count !== "4 of 7"; i++) {
    await sleep(100);
    count = await page.locator(".training-count").textContent();
  }
  check(count === "4 of 7", `the knockout did not complete its lesson (counter ${count})`);
  await button(page, "Leave").click();
  await menuName(page).waitFor();
  return "stomped a dummy from above: lesson 3 completed, lesson 4 of 7 opened";
}

/**
 * E42: in the training hall the camera follows the player at the base view size. Walking right, away from the dummies,
 * the view width (camera.ts publishes it on globalThis.__qaCam) must not change; it zoomed out to keep the dummies in.
 */
async function trainingCamera(s) {
  const h = await s.open("training-camera", { name: uniqueName("tc") });
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  // Always the same game, the one that starts at the hall's left end. In one of twenty games a dummy starts right beside the
  // player, who then pushes it along for a minute instead of walking.
  await page.waitForFunction(() => globalThis.__qaEngine);
  await page.evaluate(() => {
    const engine = globalThis.__qaEngine;
    const start = engine.localStart.bind(engine);
    engine.localStart = (match, player) => start({ ...match, seed: 4 }, player);
  });
  await navTo(page, "Training");
  await page.locator(".training-text").waitFor();
  await waitForPixels(h, "training canvas");
  // the view and the first player record's x (src/engine.ts framebuffer: record base u32[4], x at +1)
  const view = () =>
    page.evaluate(() => {
      const fb = globalThis.__qaEngine?.framebuffer?.();
      return { w: globalThis.__qaCam?.w ?? 0, x: fb && fb.u32[3] > 0 ? fb.f32[fb.u32[4] + 1] : null };
    });
  const start = await view();
  const widths = [start.w];
  let x = start.x;
  // Walk (hopping over the hall's steps) until the player stops at the right wall, at most 90 s (a CI machine draws slowly): the dummies stay left,
  // and the old camera widened to keep them in once the player was far enough right.
  await page.keyboard.down("ArrowRight");
  await page.keyboard.down("ArrowUp");
  let stillSince = Date.now();
  for (let i = 0; i < 900 && Date.now() - stillSince < 1500; i++) {
    await sleep(100);
    const v = await view();
    widths.push(v.w);
    if (v.x !== null && (x === null || v.x > x + 0.01)) stillSince = Date.now();
    x = v.x;
  }
  await page.keyboard.up("ArrowUp");
  await page.keyboard.up("ArrowRight");
  const aw = await page.evaluate(() => globalThis.__qaCam?.aw ?? 0);
  const min = Math.min(...widths);
  const max = Math.max(...widths);
  check(min > 0, "the training view published no camera");
  check(x !== null && aw > 0 && x > aw * 0.85, `the player did not reach the hall's right side (x ${start.x} -> ${x} of ${aw})`);
  check(max / min <= 1.001, `the view width changed while walking right: ${min.toFixed(1)} to ${max.toFixed(1)} world units`);
  await button(page, "Leave").click();
  await menuName(page).waitFor();
  return `view width ${min.toFixed(1)} held while the player walked right (x ${start.x.toFixed(1)} -> ${x.toFixed(1)})`;
}

/**
 * E45: every player's name label carries its stamina bar, the opponent's included (only the local label had one). On the
 * host's screen the guest's label (overlay.ts __qaDraw rect, id != the followed local id) must have the bar's green fill
 * on its top row of the overlay canvas.
 */
async function opponentStamina(s) {
  const { host } = await matchWithGuest(s, { clipboard: false });
  const { page } = host;
  await page.waitForFunction(() => (globalThis.__qaDraw?.rects ?? []).filter((r) => r.kind === "label").length === 2, null, { timeout: 20_000 });
  // The bar's fill is #34ba56 (overlay.ts STAMINA_FILL) on the box's top CSS px row; read it from the overlay's device pixels.
  const rows = await page.evaluate(() => {
    const ov = document.getElementById("overlay");
    const ctx = ov.getContext("2d");
    const kx = ov.width / parseFloat(getComputedStyle(ov).width);
    const local = globalThis.__qaCam?.follow ?? -1;
    return globalThis.__qaDraw.rects
      .filter((r) => r.kind === "label")
      .map((r) => {
        const x0 = Math.round(r.box.left * kx);
        const w = Math.max(1, Math.round((r.box.right - r.box.left) * kx));
        const { data } = ctx.getImageData(x0, Math.round(r.box.top * kx), w, 1);
        let green = 0;
        for (let i = 0; i < data.length; i += 4) if (Math.abs(data[i] - 0x34) < 8 && Math.abs(data[i + 1] - 0xba) < 8 && Math.abs(data[i + 2] - 0x56) < 8) green++;
        return { id: r.id, local: r.id === local, green, width: w };
      });
  });
  const other = rows.find((r) => !r.local);
  check(other !== undefined, `no opponent label on the host's screen: ${JSON.stringify(rows)}`);
  check(other.green > other.width / 2, `the opponent's label shows no stamina bar: ${JSON.stringify(rows)}`);
  return `stamina bars: ${rows.map((r) => `${r.local ? "you" : "opponent"} ${r.green}/${r.width} px green`).join(", ")}`;
}

/**
 * In-match menu (the original's): the lobby and the controls while the match runs, then back to the game. A page that
 * falls behind is sent the running match again, which must not close the lobby.
 */
async function matchMenu(s) {
  const { host, code } = await matchWithGuest(s, { clipboard: false });
  const { page } = host;
  await waitForPixels(host, "host canvas");

  await button(page, "Menu").click();
  await button(page, "Show lobby").click();
  await button(page, "Back to game").waitFor();
  const resent = () => (s.env.output?.() ?? "").split("\n").filter((l) => l.includes("sending a snapshot") && l.includes(`room=${code}`)).length;
  const before = resent();
  await page.evaluate(() => {
    const end = performance.now() + 4000;
    while (performance.now() < end) {
      // busy: the page acknowledges nothing, and the server sends it the match again
    }
  });
  for (let i = 0; i < 50 && resent() === before; i++) await sleep(100);
  check(resent() > before, "the server did not send the stalled page the match again");
  await sleep(1000);
  check(await page.locator(".hud-root").count() === 0, "the lobby closed by itself when the page caught up");
  await button(page, "Back to game").click();
  await page.locator(".hud-root").waitFor();

  await button(page, "Menu").click();
  await button(page, "Change controls").click();
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  await button(page, "Back").click();
  await page.locator(".hud-root").waitFor();
  await waitForPixels(host, "host canvas after the menu");

  // Escape opens and closes the menu while the chat is closed
  await page.keyboard.press("Escape");
  await page.locator("#hud-menu").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#hud-menu").waitFor({ state: "hidden" });
  return "lobby and controls during a match, the lobby stays open when the page falls behind, back to the running game";
}

const hasFocus = (locator) => locator.evaluate((el) => el === document.activeElement);

/**
 * Keyboard only: a new screen takes focus and names the tab, the menu remembers its place, a dialog opened from a
 * roster menu gives focus back, and in a match Enter on the focused Menu button opens the menu, not the chat.
 */
async function keyboardFocus(s) {
  const solo = await s.open("menu", { name: uniqueName("kb") });
  await gotoApp(solo.page, s.base);
  await menuName(solo.page).waitFor();
  await navTo(solo.page, "Settings");
  const heading = solo.page.getByRole("heading", { name: "Settings", exact: true });
  await heading.waitFor();
  check(await hasFocus(heading), "the new screen's heading does not have focus");
  check((await solo.page.title()) === "Settings · neobox", `the tab is called "${await solo.page.title()}"`);
  await solo.page.keyboard.press("Escape");
  await menuName(solo.page).waitFor();
  check(await hasFocus(solo.page.getByRole("listbox", { name: "Destinations", exact: true })), "back on the menu, the destinations do not have focus");
  check((await drumOption(solo.page, "Settings").getAttribute("aria-selected")) === "true", "the menu forgot the destination that was open");

  const roomName = uniqueName("room");
  const host = await s.open("host", { name: uniqueName("host") });
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  const guest = await s.open("guest", { name: uniqueName("guest") });
  await joinByInvite(guest, s.base, code, roomName);
  const { page } = host;
  const trigger = page.locator("li.room-player").locator('button[aria-haspopup="menu"]').first();
  await trigger.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Report", exact: true }).press("Enter");
  await page.locator("dialog[open]").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("dialog[open]").waitFor({ state: "detached" });
  check(await hasFocus(trigger), "closing the report dialog did not give focus back to the player's button");

  await startMatch(host, [guest]);
  // In a match Tab is the scoreboard until the keyboard is in the HUD: Escape opens the menu, which puts it there.
  await page.keyboard.press("Escape");
  await page.locator("#hud-menu").waitFor();
  const menuButton = button(page, "Menu");
  for (let i = 0; i < 20 && !(await hasFocus(menuButton)); i++) await page.keyboard.press("Shift+Tab");
  check(await hasFocus(menuButton), "Shift+Tab does not reach the match menu button");
  // Enter on the button presses it (closing, then reopening the menu) and does not open the chat.
  await page.keyboard.press("Enter");
  await page.locator("#hud-menu").waitFor({ state: "hidden" });
  await page.keyboard.press("Enter");
  await page.locator("#hud-menu").waitFor();
  check(await page.locator(".hud-chat-input").isHidden(), "Enter on the Menu button opened chat");
  await page.keyboard.press("Escape");
  await page.locator("#hud-menu").waitFor({ state: "hidden" });
  check(await hasFocus(menuButton), "closing the match menu did not give focus back to its button");
  // Space presses the focused button too, instead of jumping.
  await page.keyboard.press("Space");
  await page.locator("#hud-menu").waitFor();
  return "screen focus and title, menu place, dialog and match menu focus return";
}

/**
 * The arrow keys, Home, End and "/" outside a match: from the search field into the room list and back, through the
 * settings without changing one, and a control that goes away hands the focus on. Space and the arrows scroll a page.
 */
async function keyboardPages(s) {
  const prefix = uniqueName("kb");
  for (const n of [1, 2, 3]) {
    const host = await s.open(`host${n}`, { name: uniqueName("host") });
    await createRoom(host, s.base, `${prefix}${n}`, { isPublic: true });
  }
  const { page } = await s.open("keys", { name: uniqueName("keys") });
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  const until = async (what, ok) => {
    for (let i = 0; i < 100; i++) {
      if (await ok()) return;
      await sleep(50);
    }
    throw new Error(what);
  };

  await button(page, "Privacy").click();
  await page.getByRole("heading", { name: "Privacy", exact: true }).waitFor();
  const scrolled = () => page.evaluate(() => document.querySelector(".screen-box").scrollTop);
  await page.keyboard.press("Space");
  await until("Space does not scroll a page", async () => (await scrolled()) > 0);
  await page.keyboard.press("Home");
  await until("Home does not scroll a page back", async () => (await scrolled()) === 0);
  await page.keyboard.press("Escape");
  await menuName(page).waitFor();

  await playFromMenu(page, null);
  const row = page.locator("li.room-item .room-row").filter({ hasText: prefix });
  await row.nth(2).waitFor();
  const search = page.getByLabel("Search rooms");
  await page.keyboard.press("/");
  check(await hasFocus(search), '"/" does not go to the search field');
  await page.keyboard.type(prefix);
  await until("the search does not leave the three rooms", async () => (await page.locator("li.room-item").count()) === 3);
  for (const [key, at] of [["ArrowDown", 0], ["End", 2], ["ArrowDown", null], ["Home", 0], ["ArrowDown", 1], ["ArrowDown", 2], ["ArrowUp", 1], ["ArrowUp", 0]]) {
    if (key === "Home") await row.nth(2).focus();
    await page.keyboard.press(key);
    if (at !== null) check(await hasFocus(row.nth(at)), `${key} does not lead to room ${at + 1} of the list`);
  }
  await page.keyboard.press("ArrowUp");
  check(await hasFocus(search), "ArrowUp from the first room does not lead back to the search field");
  check((await search.inputValue()) === prefix, "the arrows changed the search");

  await page.keyboard.press("Escape");
  await menuName(page).waitFor();
  await navTo(page, "Settings");
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  const values = () =>
    page.evaluate(() => JSON.stringify([...document.querySelectorAll(".settings-page :is(input, select, [aria-checked])")].map((el) => [el.value, el.checked, el.getAttribute("aria-checked")])));
  const before = await values();
  const volume = page.getByRole("slider", { name: "Volume", exact: true }).first();
  const theme = page.getByRole("radiogroup", { name: "Theme", exact: true }).locator('[aria-checked="true"]');
  for (const start of [volume, theme]) {
    await start.focus();
    for (const key of ["ArrowDown", "ArrowUp"]) {
      for (let i = 0; i < 12; i++) await page.keyboard.press(key);
      check(!(await hasFocus(start)) || key === "ArrowUp", `${key} does not leave the control`);
    }
  }
  check((await values()) === before, "going through the settings with Up and Down changed one");

  // the first key of the first action goes: its place is taken by a neighbour, not by the page
  const keys = page.locator(".bind-row").first().locator(".bind-remove");
  const had = await keys.count();
  await keys.first().focus();
  await page.keyboard.press("Enter");
  await until("the key was not removed", async () => (await keys.count()) === had - 1);
  await until("a removed control leaves the focus on the page", () => page.evaluate(() => document.activeElement?.closest(".bind-row") !== null && document.activeElement !== document.body));
  return "arrows, Home, End and / in a list and the settings; Space scrolls; a removed control hands the focus on";
}

/**
 * The arrow keys where nothing has the focus, where a dialog has more text than it shows, at the end of a list of options,
 * and on the server's own pages. qa/arrows.mjs goes through every page and dialog.
 */
async function keyboardEdges(s) {
  const h = await s.open("edges", { name: uniqueName("edges") });
  const { page } = h;
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  const blur = async () => {
    await page.evaluate(() => document.activeElement.blur());
    check(await page.evaluate(() => document.activeElement === document.body), "something has the focus: this tests nothing");
  };
  const focusIn = (selector) => page.evaluate((q) => document.activeElement.closest(q) !== null, selector);

  await playFromMenu(page, null);
  await page.getByLabel("Search rooms").waitFor();
  await blur();
  await page.keyboard.press("ArrowDown");
  check((await focusIn("#ui .page *")), "with the focus nowhere, ArrowDown does not lead into the page");
  await page.keyboard.press("Escape");
  await menuName(page).waitFor();

  await navTo(page, "Settings");
  await button(page, "Choose colour").click();
  const dialog = page.getByRole("dialog", { name: "Your colour", exact: true });
  await dialog.waitFor();
  await blur();
  await page.keyboard.press("ArrowDown");
  check(await focusIn("dialog[open]"), "with the focus nowhere, ArrowDown does not lead into the dialog");
  await page.setViewportSize({ width: 500, height: 200 });
  const body = dialog.locator(".modal-body");
  check(await body.evaluate((el) => el.scrollHeight > el.clientHeight + 40), "the dialog fits the window: there is nothing to scroll");
  const top = () => body.evaluate((el) => el.scrollTop);
  await button(dialog, "Save colour").focus();
  await body.evaluate((el) => el.scrollTo(0, 0));
  await page.keyboard.press("ArrowDown");
  for (let i = 0; i < 40 && (await top()) === 0; i++) await sleep(50);
  check((await top()) > 0, "ArrowDown on the last button does not scroll the rest of the dialog into view");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await page.setViewportSize({ width: 1280, height: 720 });

  const select = page.locator(".settings-page select").first();
  const last = await select.evaluate((el) => {
    el.selectedIndex = el.options.length - 1;
    el.focus();
    return el.value;
  });
  await page.keyboard.press("ArrowDown");
  check(!(await hasFocus(select)), "ArrowDown at a select's last option does not go on");
  check((await select.inputValue()) === last, "leaving a select changed it");

  await page.goto(`${s.base}/status`);
  await button(page, "Refresh").waitFor();
  for (const [key, to] of [["ArrowDown", page.getByRole("link", { name: "Server status" })], ["ArrowRight", button(page, "Refresh")], ["ArrowRight", page.getByRole("link", { name: "Play neobox" })], ["ArrowLeft", button(page, "Refresh")]]) {
    await page.keyboard.press(key);
    check(await hasFocus(to), `${key} does nothing on the status page`);
  }
  await page.goto(`${s.base}/no/such/page`);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  check(await hasFocus(page.getByRole("link", { name: "Back to neobox" })), "ArrowDown does not lead to the way back on the 404 page");
  h.problems = h.problems.filter((p) => !p.includes("status of 404"));
  return "arrows with no focus, past a dialog's last button, out of a select, on /status and the 404 page";
}

/**
 * Update news: opens, closes; the menu shows players online. Left and Right turn to a newer or older entry and Up and Down
 * scroll it: as it opens, with the focus on each button, after a click on the title, and with the focus nowhere. One entry per
 * day, and News is lit only for whoever has not seen the newest day or its newest line.
 */
async function news(s) {
  const h = await s.open("news", { name: uniqueName("nw") });
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await page.getByText(/\d+ players? online/).waitFor();
  await navTo(page, "News");
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  // every entry is longer than its box, however little it says
  await page.addStyleTag({ content: '.news-body::after { content: ""; display: block; height: 800px; }' });
  const body = dialog.locator(".news-body");
  const entry = async () => Number.parseInt(await dialog.locator(".news-count").textContent(), 10);
  const until = async (what, ok) => {
    for (let i = 0; i < 40; i++) {
      if (await ok()) return;
      await sleep(50);
    }
    throw new Error(`Update news, ${what}`);
  };
  const top = () => body.evaluate((el) => el.scrollTop);
  const starts = {
    "as it opens": async () => {},
    "Newer focused": () => dialog.getByRole("button", { name: "Newer news", exact: true }).focus(),
    "Older focused": () => dialog.getByRole("button", { name: "Older news", exact: true }).focus(),
    "Close focused": () => button(dialog, "Close").focus(),
    "after a click on the title": () => dialog.getByRole("heading", { name: "Update news", exact: true }).click(),
    "nothing focused": async () => {
      await page.evaluate(() => document.activeElement.blur());
      check(await page.evaluate(() => document.activeElement === document.body), "something has the focus: this tests nothing");
    },
  };
  for (const [start, focus] of Object.entries(starts)) {
    for (const [there, back, moved] of [["ArrowRight", "ArrowLeft", entry], ["ArrowDown", "ArrowUp", top]]) {
      await navTo(page, "News");
      await dialog.waitFor();
      if (start !== "as it opens") {
        // Newer is off on the first entry
        await page.keyboard.press("ArrowRight");
        await until(`${start}: no second entry`, async () => (await entry()) === 2);
      }
      check(await body.evaluate((el) => el.scrollHeight > el.clientHeight + 40), "the entry fits its box: Up and Down have nothing to scroll");
      await focus();
      const from = await moved();
      await page.keyboard.press(there);
      await until(`${start}: ${there} does nothing`, async () => (await moved()) > from);
      if (moved === entry) check((await entry()) === from + 1, `${start}: ${there} skips an entry`);
      // Firefox drops an Up that comes while the text still moves down, on any page
      for (let was = -1; was !== (await top()); await sleep(150)) was = await top();
      await focus();
      await page.keyboard.press(back);
      await until(`${start}: ${back} does not go back`, async () => (await moved()) === from);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
    }
  }
  // to the last entry with the button, which is off there, and back with the key
  await navTo(page, "News");
  const older = dialog.getByRole("button", { name: "Older news", exact: true });
  await older.focus();
  while (await older.isEnabled()) await page.keyboard.press("Enter");
  const last = await entry();
  await page.keyboard.press("ArrowRight");
  check((await entry()) === last, "ArrowRight goes past the last entry");
  await page.keyboard.press("ArrowLeft");
  check((await entry()) === last - 1, "ArrowLeft does nothing after the last entry was reached with the button");

  const days = await body.locator(".news-date").evaluateAll((dates) => dates.map((date) => date.dateTime));
  check(days.join() === [...new Set(days)].sort().reverse().join(), `news days twice or out of order: ${days}`);
  const seen = await page.evaluate(() => localStorage.getItem("neobox.newsSeen"));
  const [day, lines] = seen.split(" ");
  check(day === days[0] && Number(lines) > 0, `seen is stored as ${seen}`);
  for (const [stored, lit] of [[seen, false], [`${day} ${lines - 1}`, true], [`${days[1]} ${lines}`, true], ["40", true], [null, true]]) {
    await page.evaluate((v) => (v === null ? localStorage.removeItem("neobox.newsSeen") : localStorage.setItem("neobox.newsSeen", v)), stored);
    await page.reload();
    await menuName(page).waitFor();
    check((await page.locator(".home-unread").isVisible()) === lit, `News is ${lit ? "not " : ""}lit after ${stored} was seen`);
  }
  return `players online; the arrows work in Update news ${Object.keys(starts).join(", ")}, and at its end`;
}

/** /record in a match saves a clip of the match so far that names its players and plays behind the main menu. */
async function clips(s) {
  const m = await matchWithGuest(s, { clipboard: false });
  const { host, hostName, guestName } = m;
  await waitForPixels(host, "match canvas");
  await sleep(7000);
  await host.page.keyboard.press("Enter");
  await host.page.keyboard.type("/record");
  await host.page.keyboard.press("Enter");
  await host.page.getByText("Clip saved", { exact: false }).first().waitFor({ timeout: 15_000 });
  const [saved] = await (await fetch(`${s.base}/api/clips`)).json();
  const clip = await (await fetch(`${s.base}/api/clips/${saved.id}`)).json();
  const named = clip.names.map(([, name]) => name).sort().join(", ");
  check(named === [hostName, guestName].sort().join(", "), `the clip names ${named}, not ${hostName} and ${guestName}`);
  // the match is younger than 15 s, so the clip is all of it
  const end = clipEnd(clip);
  check(clip.first_tick === 0 && end >= 6 * clip.start.tick_hz, `the clip runs from tick ${clip.first_tick} to ${end}`);
  const viewer = await s.open("clip-viewer", { name: uniqueName("cv") });
  await viewer.page.goto(s.base);
  await menuName(viewer.page).waitFor();
  await viewer.page.locator(".menu-square.is-live").waitFor({ timeout: 20_000 });
  await waitForPixels(viewer, "menu clip canvas");
  return `clip of ticks 0 to ${end}, played behind the menu`;
}

/** The tick a replay ends at: its first one and the count its ticks start with (LEB128). */
function clipEnd(replay) {
  const bytes = Buffer.from(replay.ticks, "base64");
  let count = 0;
  for (let i = 0; ; i++) {
    count += (bytes[i] & 127) * 2 ** (7 * i);
    if (bytes[i] < 128) return replay.first_tick + count;
  }
}

/** The menu plays a clip to its last tick, which is the moment it was recorded for: the 15 s demo, then the next one. */
async function clipsPlayWhole(s) {
  const end = clipEnd(JSON.parse(readFileSync(path.join(import.meta.dirname, "../public/clips/demo.json"), "utf8")));
  const { page } = await s.open("clip-whole");
  await page.goto(s.base);
  await page.locator(".menu-square.is-live").waitFor({ timeout: 20_000 });
  const reached = await page.evaluate(
    () =>
      new Promise((done) => {
        let last = 0;
        const look = () => {
          const { tick } = globalThis.__qaClip;
          if (tick < last) return done(last);
          last = tick;
          requestAnimationFrame(look);
        };
        look();
      }),
  );
  // a frame advances a clip by 1.5 ticks at most
  check(reached >= end - 2, `the menu left the clip at tick ${reached.toFixed(1)} of ${end}`);
  return `the demo played to tick ${reached.toFixed(1)} of ${end}`;
}

/**
 * The menu mounts after the page began to leave: it starts no clip list request. WebKit cancels a request still in flight at
 * navigation commit and reports it as a page error, so the request is not sent at all once the page is leaving.
 */
async function clipsLeaveQuietly(s) {
  const h = await s.open("clip-leaver");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Settings");
  let requests = 0;
  const count = (req) => {
    if (new URL(req.url()).pathname === "/api/clips") requests += 1;
  };
  page.on("request", count);
  await page.evaluate(() => window.dispatchEvent(new Event("beforeunload")));
  // a DOM click, not a pointer or key press: those count as the user acting and end the leave
  await back(page).evaluate((el) => el.click());
  await menuName(page).waitFor();
  await sleep(500);
  page.off("request", count);
  check(requests === 0, `the menu sent ${requests} clip list request(s) after the page began to leave`);
  return "no clip request once the page began to leave";
}

/** Waits until the stub YouTube player reports `state` (1 playing, 2 paused) and checks that none of it is on screen. */
async function jukeboxReaches(page, state, where) {
  const frame = page.locator(`.jukebox-player iframe[data-state="${state}"]`);
  await frame.waitFor({ state: "attached", timeout: 15_000 });
  const host = await page.locator(".jukebox-player").evaluate((node) => {
    const box = node.getBoundingClientRect();
    return { area: box.width * box.height, clipped: getComputedStyle(node).overflow === "hidden" };
  });
  check(host.area === 0 && host.clipped, `${where}: the YouTube player covers ${host.area}px² of the page`);
}

const jukeboxDialog = (page) => page.getByRole("dialog", { name: "Jukebox", exact: true });

/** Jukebox: a pasted YouTube link becomes a suggestion; the host plays it and everyone hears it with nothing opening on
 *  either page. The dialog behind the Jukebox button pauses, resumes and stops it. */
async function jukebox(s) {
  const roomName = uniqueName("jb");
  const host = await s.open("jb-host", { name: uniqueName("jh") });
  await allowYouTube(host, s.base);
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  const guestName = uniqueName("jg");
  const guest = await s.open("jb-guest", { name: guestName });
  await allowYouTube(guest, s.base);
  await joinByInvite(guest, s.base, code, roomName);
  const chat = guest.page.getByLabel("Chat message", { exact: true });
  await chat.fill("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  await chat.press("Enter");
  const play = host.page.getByRole("button", { name: "Play on jukebox" });
  await play.waitFor({ timeout: 15_000 });
  await play.click();
  for (const [h, who] of [[host, "host"], [guest, "guest"]]) {
    await jukeboxReaches(h.page, 1, who);
    check((await h.page.locator("dialog[open]").count()) === 0, `${who}: a dialog opened by itself`);
  }
  await button(guest.page, "Jukebox").click();
  const heard = jukeboxDialog(guest.page);
  await heard.getByText(`Suggested by ${guestName}`, { exact: true }).waitFor();
  check((await heard.getByRole("button", { name: "Pause", exact: true }).count()) === 0, "a guest can pause the room's song");
  await button(host.page, "Jukebox").click();
  const controls = jukeboxDialog(host.page);
  await controls.getByRole("button", { name: "Pause", exact: true }).click();
  await jukeboxReaches(guest.page, 2, "guest, paused");
  await controls.getByRole("button", { name: "Resume", exact: true }).click();
  await jukeboxReaches(guest.page, 1, "guest, resumed");
  await controls.getByRole("button", { name: "Stop", exact: true }).click();
  await jukeboxReaches(guest.page, 2, "guest, stopped");
  await heard.getByText("Nothing is playing.", { exact: true }).waitFor();
  return "suggestion line, host play, heard on both pages with nothing opening; the dialog pauses, resumes and stops it";
}

/** The song plays on through a match with nothing over the game, on desktop and both phone shapes, and the match menu's
 *  dialog controls it and fits the screen. */
async function jukeboxInMatch(s) {
  const viewports = [
    { label: "desktop", phone: false, viewport: { width: 1280, height: 800 } },
    { label: "portrait", phone: true, viewport: { width: 390, height: 844 } },
    { label: "landscape", phone: true, viewport: { width: 844, height: 390 } },
  ];
  for (const { label, phone, viewport } of viewports) {
    const h = await s.open(`jbp-${label}`, { phone, viewport, name: uniqueName("jp") });
    const { page } = h;
    await allowYouTube(h, s.base);
    await createRoom(h, s.base, uniqueName("jbp"), { isPublic: true });
    await button(page, "Jukebox").click();
    const link = page.getByLabel("YouTube link", { exact: true });
    await link.fill("https://youtu.be/dQw4w9WgXcQ");
    await link.press("Enter");
    await jukeboxReaches(page, 1, `${label} lobby`);
    await jukeboxDialog(page).getByRole("button", { name: "Close", exact: true }).click();

    await startMatch(h, []);
    await jukeboxReaches(page, 1, `${label} match`);
    check((await page.locator("dialog[open]").count()) === 0, `${label}: a dialog lies over the match`);
    await page.locator(".hud-menu-btn").click();
    await page.locator("#hud-menu").getByRole("button", { name: "Jukebox", exact: true }).click();
    const dialog = jukeboxDialog(page);
    const box = await dialog.boundingBox();
    check(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height, `${label}: the dialog leaves the screen (${JSON.stringify(box)})`);
    await dialog.getByRole("button", { name: "Pause", exact: true }).click();
    await jukeboxReaches(page, 2, `${label} match, paused`);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await jukeboxReaches(page, 2, `${label} match, closed`);
  }
  return "heard in lobby and match with nothing over the game on 3 viewports; the match menu's dialog fits and pauses it";
}

/** The host plays a song from the Jukebox dialog. */
async function playSong(host) {
  await button(host.page, "Jukebox").click();
  const dialog = jukeboxDialog(host.page);
  const link = dialog.getByLabel("YouTube link", { exact: true });
  await link.fill("https://youtu.be/dQw4w9WgXcQ");
  await link.press("Enter");
  await dialog.getByText("Playing", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
}

/** The host ends the match; every page is back in the lobby. */
async function endMatch(host, others, roomName) {
  await host.page.locator(".hud-end").click();
  await host.page.getByRole("alertdialog").getByRole("button", { name: "End match", exact: true }).click();
  for (const h of [host, ...others]) await roomTitle(h.page, roomName).waitFor();
}

/** The song plays on from the lobby into a match and back, twice: neither page's player is loaded, moved, paused or
 *  replaced, though both pages hung for 3 seconds, so the room's updates came late, and both players are 8 seconds behind
 *  the room. */
async function jukeboxPlaysOn(s) {
  const roomName = uniqueName("jbo");
  const host = await s.open("jbo-host", { name: uniqueName("jh") });
  await allowYouTube(host, s.base);
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  const guest = await s.open("jbo-guest", { name: uniqueName("jg") });
  await allowYouTube(guest, s.base);
  await joinByInvite(guest, s.base, code, roomName);
  await playSong(host);
  const pages = [[host, "host"], [guest, "guest"]];
  for (const [h, who] of pages) {
    await jukeboxReaches(h.page, 1, who);
    await h.page.evaluate(() => {
      window.__songBehind = 8;
      window.__songFrame = document.querySelector(".jukebox-player iframe");
      for (const until = performance.now() + 3000; performance.now() < until; );
    });
  }
  const untouched = async (where) => {
    // a lobby hears from its room every second
    await sleep(1500);
    for (const [h, who] of pages) {
      const { same, state, calls } = await h.page.evaluate(() => {
        const frame = document.querySelector(".jukebox-player iframe");
        return { same: frame === window.__songFrame, ...frame.dataset };
      });
      check(same && state === "1" && calls === "load", `${who}, ${where}: the song was touched (same player ${same}, state ${state}, calls "${calls}")`);
    }
  };
  await untouched("lobby after a hang");
  for (const round of ["first", "second"]) {
    await startMatch(host, [guest]);
    await untouched(`${round} match`);
    await endMatch(host, [guest], roomName);
    await untouched(`lobby after the ${round} match`);
  }
  return "one player on each page, never touched after its load through two matches and back";
}

/** A song that is over starts again by itself, in the lobby and in a match, and for a player who joins after its end; it
 *  loops until the host stops it. */
async function jukeboxLoops(s) {
  const roomName = uniqueName("jbl");
  const open = async (label) => {
    const h = await s.open(label, { name: uniqueName("jl") });
    await h.page.addInitScript(() => (window.__songSeconds = 2));
    await allowYouTube(h, s.base);
    return h;
  };
  const host = await open("jbl-host");
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  await playSong(host);
  const rounds = (h) => h.page.evaluate(() => document.querySelector(".jukebox-player iframe").dataset.calls.split("seek play").length - 1);
  const loopsOn = async (h, where) => {
    const before = await rounds(h);
    for (const deadline = Date.now() + 15_000; (await rounds(h)) < before + 2; await sleep(100)) {
      check(Date.now() < deadline, `${where}: the song does not start again`);
    }
  };
  await loopsOn(host, "host, lobby");
  const guest = await open("jbl-guest");
  await joinByInvite(guest, s.base, code, roomName);
  await jukeboxReaches(guest.page, 1, "guest, joined after the end");
  await loopsOn(guest, "guest, lobby");
  await startMatch(host, [guest]);
  await loopsOn(host, "host, match");
  await loopsOn(guest, "guest, match");
  await endMatch(host, [guest], roomName);
  await button(host.page, "Jukebox").click();
  await jukeboxDialog(host.page).getByRole("button", { name: "Stop", exact: true }).click();
  for (const [h, who] of [[host, "host"], [guest, "guest"]]) {
    await jukeboxReaches(h.page, 2, `${who}, stopped`);
    const before = await rounds(h);
    await sleep(2500);
    check((await rounds(h)) === before, `${who}: the song started again after Stop`);
  }
  return "starts again in the lobby, in a match and for a late joiner, until the host stops it";
}

/** Without Allow YouTube nothing loads: the lobby says once that music is playing, and allowing it in the dialog starts it. */
async function jukeboxConsent(s) {
  const h = await s.open("jb-consent", { name: uniqueName("jc") });
  const { page } = h;
  await createRoom(h, s.base, uniqueName("jbc"), { isPublic: true });
  await button(page, "Jukebox").click();
  const dialog = jukeboxDialog(page);
  const link = dialog.getByLabel("YouTube link", { exact: true });
  await link.fill("https://youtu.be/dQw4w9WgXcQ");
  await link.press("Enter");
  await page.locator(".toast").filter({ hasText: "The host is playing music. Open Jukebox to hear it." }).waitFor();
  await dialog.getByText("Off for you", { exact: true }).waitFor();
  check((await page.locator(".jukebox-player iframe, script[src*='youtube']").count()) === 0, "YouTube loaded before it was allowed");
  await dialog.getByRole("button", { name: "Allow YouTube", exact: true }).click();
  await jukeboxReaches(page, 1, "allowed");
  await dialog.getByText("Playing", { exact: true }).waitFor();
  return "nothing from YouTube loads until Allow YouTube, a toast says music is playing, and allowing it starts the song";
}

/** The work-in-progress line: one thin band across the top, reserved in layout, hiding no control and moving nothing. The
 *  main menu has its own Bug and Suggest instead, and game views have no line at all. */
const WIP_VIEWPORTS = [
  { label: "desktop", phone: false, viewport: { width: 1440, height: 900 } },
  { label: "phone", phone: true, viewport: { width: 390, height: 844 } },
  { label: "landscape phone", phone: true, viewport: { width: 844, height: 390 } },
];
/** Each screen, the drum label that opens it, and whether it shows the line. The lobby and the match are made by creating a room. */
const WIP_SCREENS = [
  ["menu", null, false],
  ["settings", "Settings", true],
  ["replay", "Replay", true],
  ["training", "Training", false],
  ["editor", "Map editor", false],
  ["lobby", null, true],
  ["hud", null, false],
];

/** Layout facts for the WIP strip: its box, the visible text, controls and canvases that touch it, and a layout signature. Null when the page has no strip. */
function wipProbe() {
  const strip = document.querySelector("[data-wip]");
  if (!strip) return null;
  const span = strip.firstElementChild;
  const sr = strip.querySelector(".wip-mark-sr");
  const r = strip.getBoundingClientRect();
  const visible = (el) => (el.checkVisibility ? el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) : true);
  const touches = (rc) =>
    rc.width > 0.5 && rc.height > 0.5 && rc.left < r.right - 0.5 && rc.right > r.left + 0.5 && rc.top < r.bottom - 0.5 && rc.bottom > r.top + 0.5;
  const hits = new Set();
  const layout = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = n.nodeValue.trim();
    const el = n.parentElement;
    if (!text || !el || el.closest("[data-wip], script, style, template") || !visible(el)) continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    // The text's content area can overhang its element box by a few px of font metrics; a hit needs both the content area and the element box under the strip.
    const box = el.getBoundingClientRect();
    if (!touches(box)) continue;
    for (const rc of range.getClientRects()) {
      // Live text (the match timer, the kill feed) changes every second, so only text overlap is checked here; the controls and canvases below show any shift.
      if (touches(rc)) hits.add(`text "${text.slice(0, 30)}"`);
    }
  }
  const CONTROL = "button,a[href],input,select,textarea,canvas:not(#snow),[role=button],[role=link],[role=tab],[role=option],[role=checkbox],[role=switch],[role=slider],[role=menuitem]";
  for (const el of document.querySelectorAll(CONTROL)) {
    if (el.closest("[data-wip]") || !visible(el)) continue;
    const rc = el.getBoundingClientRect();
    layout.push(`${el.className || el.tagName.toLowerCase()} ${[rc.left, rc.top, rc.width, rc.height].map(Math.round)}`);
    if (touches(rc)) hits.add(`${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 30)}"`);
  }
  const srRect = sr.getBoundingClientRect();
  return {
    shown: visible(strip),
    strip: { left: r.left, top: r.top, width: r.width, height: r.height },
    want: parseFloat(getComputedStyle(document.querySelector(".screen-box")).getPropertyValue("--wip-h")),
    vw: document.documentElement.clientWidth,
    lines: span.getClientRects().length,
    fits: strip.scrollWidth <= strip.clientWidth + 0.5,
    srText: sr.textContent.trim().length,
    srHidden: srRect.width <= 1.5 && srRect.height <= 1.5,
    pointerEvents: getComputedStyle(strip).pointerEvents,
    ariaHidden: span.getAttribute("aria-hidden"),
    hits: [...hits],
    layout,
  };
}

/**
 * What was on the page at the first probe and is somewhere else, or gone, at the second: "" when all of it stayed. A
 * control that only arrives moved nothing (the game canvas comes when the graphics device is ready).
 */
function wipMoved(first, second) {
  if (!second) return "the strip went away";
  const gone = first.layout.filter((l) => !second.layout.includes(l));
  const come = second.layout.filter((l) => !first.layout.includes(l));
  return gone.length === 0 ? "" : `${gone.join("; ")} became ${come.join("; ") || "nothing"}`;
}

/** Opens one screen from a fresh load of the app. */
async function openWipScreen(h, s, screen, label) {
  const { page } = h;
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  if (screen === "lobby" || screen === "hud") await createRoom(h, s.base, uniqueName("wip"));
  else if (label) await navTo(page, label);
  if (screen === "hud") await startMatch(h, []);
  await page.waitForFunction(() => !document.querySelector(".screen-out")); // the screen before it, still fading out
  await sleep(700);
}

/** The line is a thin full-width band at the top, reserved in layout: no visible text, control or canvas under it, and
 *  nothing moves after load. On a phone, a screen with its own page head takes the line into it: no height, Bug and
 *  Suggest at the head's end. On the menu and in game views it is gone and takes no height; the menu keeps Bug and
 *  Suggest as finger-sized buttons. */
async function wipMark(s, vp) {
  const need = (ok, message) => {
    if (!ok) throw new Error(message);
  };
  const problems = [];
  const h = await s.open(`wip-${vp.label}`, { phone: vp.phone, viewport: vp.viewport, name: uniqueName("wip") });
  for (const theme of ["light", "dark"]) {
    await h.page.emulateMedia({ colorScheme: theme });
    for (const [screen, label, lined] of WIP_SCREENS) {
      const where = `${vp.label} ${theme} ${screen}`;
      await openWipScreen(h, s, screen, label);
      const first = await h.page.evaluate(wipProbe);
      await sleep(1000);
      const second = await h.page.evaluate(wipProbe);
      const bad = [];
      const moved = first ? wipMoved(first, second) : "";
      if (moved) bad.push(`layout moved within 1s after load: ${moved}`);
      if (!first) bad.push("the page has no WIP strip ([data-wip] is absent)");
      else if (!lined) {
        if (first.shown || first.want !== 0) bad.push(`the line shows, or takes ${first.want}px`);
        if (screen === "menu") {
          for (const name of ["Report a bug", "Suggest an idea"]) {
            const box = await h.page.locator("header.home-top").getByRole("button", { name, exact: true }).boundingBox();
            if (!box || box.width < 44 || box.height < 44) bad.push(`${name} is ${box?.width}x${box?.height}, under 44px`);
          }
        }
      } else {
        const { strip } = first;
        if (!first.shown) bad.push("the line is hidden");
        if (vp.phone && screen !== "lobby") {
          if (first.want !== 0) bad.push(`folded into the page head, yet takes ${first.want}px`);
          if (Math.abs(strip.top) > 0.5 || strip.left + strip.width > first.vw + 0.5) bad.push(`folded buttons at ${strip.left},${strip.top}, off the head`);
          for (const name of ["Report a bug", "Suggest an idea"]) {
            const box = await h.page.locator("[data-wip]").getByRole("button", { name, exact: true }).boundingBox();
            if (!box || box.width < 44 || box.height < 44) bad.push(`${name} is ${box?.width}x${box?.height}, under 44px`);
          }
        } else {
          const tall = vp.phone ? 44 : 24;
          if (strip.height > tall || (vp.phone && strip.height < tall)) bad.push(`line ${strip.height}px tall, want ${vp.phone ? "44px for touch" : "24px or less"}`);
          if (Math.abs(strip.top) > 0.5 || Math.abs(strip.left) > 0.5) bad.push(`strip at ${strip.left},${strip.top}, not the top-left corner`);
          if (Math.abs(strip.width - first.vw) > 0.5) bad.push(`strip ${strip.width}px wide on a ${first.vw}px viewport`);
          if (Math.abs(strip.height - first.want) > 0.5) bad.push(`strip ${strip.height}px tall, --wip-h is ${first.want}px`);
          if (first.lines !== 1 || !first.fits) bad.push("strip text wraps or overflows");
        }
        if (first.srText === 0 || !first.srHidden) bad.push("no visually hidden status text");
        if (first.pointerEvents !== "none") bad.push("strip takes pointer events");
        if (first.ariaHidden !== "true") bad.push("visual strip text is not aria-hidden");
        if (first.hits.length) bad.push(`strip covers ${first.hits.slice(0, 6).join(", ")}`);
        if (second && (second.strip.top !== strip.top || second.strip.height !== strip.height)) bad.push("the strip moved within 1s after load");
      }
      if (bad.length) problems.push(`${where}: ${bad.join("; ")}`);
    }
  }
  need(problems.length === 0, `WIP strip problems (${problems.length}):\n${problems.join("\n")}`);
  return "a thin top line on settings, replay and lobby covering nothing, taken into the page head on phones; none on menu, training, editor and match; menu Bug and Suggest 44px; 7 screens x 2 themes";
}

/** Every sound and music file the page requests exists, and a UI click fetches a sound effect. */
async function sounds(s) {
  const h = await s.open("desktop");
  const { page } = h;
  const fetched = [];
  const missing = [];
  page.on("response", (res) => {
    const { pathname } = new URL(res.url());
    if (!/^\/(sfx|music)\//.test(pathname)) return;
    if (res.status() >= 400) missing.push(`${res.status()} ${pathname}`);
    else if (pathname.startsWith("/sfx/")) fetched.push(pathname);
  });
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Settings");
  await back(page).click();
  await menuName(page).waitFor();
  await sleep(300);
  check(missing.length === 0, `sound or music files missing: ${missing.join(", ")}`);
  // Without Web Audio the page creates no audio context, so it never requests a sound effect.
  if (!s.env.browser.webAudio) {
    check(fetched.length === 0, `${fetched.length} sound effects fetched with no Web Audio in this engine`);
    return "no Web Audio in this engine: no sound effects requested";
  }
  check(fetched.length > 0, "a click fetched no sound effect");
  return `${fetched.length} sound effects fetched, none missing`;
}

/**
 * What used to pass in silence now asks audio.ts for a sound (its __qaSounds record): a player joining the lobby, the host
 * starting, the end of the countdown, a dash, running out of push stamina (heard by that player only), a refused chat
 * line and a player leaving. Kinds are the sound kinds of client/src/sfx-levels.ts.
 */
async function matchSounds(s) {
  const [go, dash, pushEmpty] = [31, 26, 5];
  const roomName = uniqueName("room");
  const host = await s.open("host", { name: uniqueName("host") });
  const code = await createRoom(host, s.base, roomName);
  const guest = await s.open("guest", { name: uniqueName("guest") });
  await joinByInvite(guest, s.base, code, roomName);
  const asked = (h, record, value) => h.page.waitForFunction(([r, v]) => window.__qaSounds[r].has(v), [record, value]);
  await asked(host, "ui", "join");
  const lobbyChat = host.page.getByLabel("Chat message", { exact: true });
  await lobbyChat.fill("/set dashEnabled true");
  await lobbyChat.press("Enter");
  await host.page.locator("div.room-chat-log").getByText("dashEnabled: true").waitFor();
  await startMatch(host, [guest]);
  await asked(guest, "ui", "starting");
  await asked(guest, "emitted", go);
  // with dash enabled the rocket key dashes; everyone hears it
  await guest.page.keyboard.down("KeyZ");
  await asked(host, "emitted", dash);
  await guest.page.keyboard.up("KeyZ");
  // Held long on a slow machine, the dash key spends the stamina a push needs to start, and none comes back while push is held.
  const released = await guest.page.evaluate(() => globalThis.__qaTick.tick);
  await guest.page.waitForFunction((tick) => globalThis.__qaTick.tick >= tick + 20, released);
  await guest.page.keyboard.down("KeyX");
  await asked(guest, "emitted", pushEmpty);
  await guest.page.keyboard.up("KeyX");
  check(!(await host.page.evaluate((k) => window.__qaSounds.emitted.has(k), pushEmpty)), "the host heard the guest run out of stamina");
  // the server takes the same line twice, not a third time: the refusal is a toast, and it sounds
  const chat = guest.page.getByLabel("Chat message", { exact: true });
  for (let i = 0; i < 3; i++) {
    await guest.page.keyboard.press("Enter");
    await chat.fill("same");
    await chat.press("Enter");
  }
  await asked(guest, "ui", "error");
  await guest.page.locator(".hud-leave").click();
  await asked(host, "ui", "leave");
  return "join, start, go, dash, out of stamina (own player only), refused chat line, leave";
}

async function replay(s) {
  const m = await matchWithGuest(s, { clipboard: false });
  const { host, guest, guestName } = m;
  await waitForPixels(host, "match canvas");
  // the replay shows the guest too, who is gone by the time it is saved
  await guest.page.locator(".hud-leave").click();
  await host.page.waitForFunction((name) => !document.querySelector(".hud")?.textContent.includes(name), guestName);
    await host.page.locator(".hud-end").click();
    // a closed dialog stays in the DOM while it animates out, so only an open one counts
    const endDialog = host.page.getByRole("alertdialog", { name: "End the match?", exact: true }).and(host.page.locator("dialog[open]"));
    await endDialog.waitFor();
    // Escape cancels: the match goes on, and the HUD stays live behind the dialog.
    await host.page.keyboard.press("Escape");
    await endDialog.waitFor({ state: "hidden" });
    await host.page.locator(".hud-end").waitFor();
    await host.page.locator(".hud-end").click();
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
  await host.page.locator("input[type=file]").first().setInputFiles(file);
  await host.page.locator(".offline.playing").waitFor();
  await waitForPixels(host, "replay canvas");
  await host.page.getByLabel("Follow player", { exact: true }).selectOption({ label: `Follow ${guestName}` }, { timeout: 5000 });
  await button(host.page, "Play").click();
  await button(host.page, "Pause").waitFor();
  await button(host.page, "Pause").click();
  const seek = host.page.getByLabel("Seek", { exact: true });
  await seek.fill(String(await seek.getAttribute("min")));
  await waitQuiet(host.page, 500, 8000).catch(() => {});
  return "saved after the guest left, reopened with the guest's name, rendered, play/pause/seek";
}

async function practice(s) {
  const h = await s.open("desktop");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Practice");
  // a built-in map from the list (it loads after the presets render)
  await page.locator(".offline-list .offline-choice").first().click();
  await button(page, "Start").click();
  await page.locator(".offline.playing").waitFor();
  await waitForPixels(h, "practice canvas");
  await button(page, "Leave").click();
  await button(page, "Start").waitFor();
  await back(page).click();
  await menuName(page).waitFor();
  return "built-in map renders, Leave returns to setup";
}

async function phone(s) {
  const h = await s.open("phone", { phone: true, name: uniqueName("ph") });
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await expectNoOverflow(page, "menu");
  await navTo(page, "Practice");
  await expectNoOverflow(page, "practice setup");
  await page.locator(".offline-list .offline-choice").first().click();
  await button(page, "Start").click();
  await page.locator(".offline.playing").waitFor();
  // The phone is portrait here: the turn-sideways gate shows; play on anyway.
  const anyway = page.getByRole("button", { name: "Play in portrait anyway", exact: true });
  if (await anyway.isVisible()) await anyway.click();
  check(await page.locator(".hud-touch-layer").isVisible(), "touch controls are not visible on the phone");
  await waitForPixels(h, "phone practice canvas");
  await button(page, "Leave").click();
  await button(page, "Start").waitFor();
  await back(page).click();
  const host = await s.open("phone-host", { name: uniqueName("pho") });
  await createRoom(host, s.base, uniqueName("pr"), { isPublic: true });
  const code = await roomCode(host.page);
  await page.goto(`${s.base}/${code}`);
  await answerInvite(page);
  await page.locator("h1.room-title").waitFor();
  await expectNoOverflow(page, "room");
  return "menu, practice touch layer, room: no overflow";
}

/**
 * Sends touch points as `{ type, points }` with `touchStart` / `touchMove` / `touchEnd`. Chromium
 * gets real touch events over CDP. Firefox and WebKit have no CDP, so the same pointer handlers
 * (the HUD listens to pointer events, not touch-specific ones) get a mouse press instead.
 */
async function touchDriver(page, browser) {
  if (browser.browserType().name() === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    return (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  }
  return async (type, points) => {
    if (type === "touchStart") {
      await page.mouse.move(points[0].x, points[0].y);
      await page.mouse.down();
    } else if (type === "touchMove") {
      await page.mouse.move(points[0].x, points[0].y);
    } else {
      await page.mouse.up();
    }
  };
}

/** The local player's y (screen down) and whether its air jump is ready (flag 256), from the frame buffer; null before a frame. */
async function localPlayer(page) {
  return page.evaluate(() => {
    const fb = globalThis.__qaEngine?.framebuffer?.();
    if (!fb || fb.u32[3] === 0) return null;
    const base = fb.u32[4];
    for (let i = 0; i < fb.u32[3]; i++) {
      const o = base + i * 14;
      const flags = fb.u32[o + 6];
      if ((flags & 1) !== 0) return { y: fb.f32[o + 2], ready: (flags & 256) !== 0 };
    }
    return null;
  });
}

/** Centre and radius of the element at `selector`. */
async function centre(page, selector) {
  const box = await page.locator(selector).boundingBox();
  check(box && box.width > 0, `${selector} has no size`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, r: box.width / 2, box };
}

/** The local player's first reading that satisfies `pred` within `ms`; the last reading otherwise. */
async function awaitPlayer(page, pred, ms) {
  const end = Date.now() + ms;
  let p = null;
  do {
    p = await localPlayer(page);
    if (p && pred(p)) return p;
    await sleep(50);
  } while (Date.now() < end);
  return p;
}

/** Waits for the local player's apex: at least a unit above `y0`, then no longer rising. */
async function awaitApex(page, y0, ms) {
  const end = Date.now() + ms;
  let prev = null;
  let stalls = 0;
  while (Date.now() < end) {
    const p = await localPlayer(page);
    if (p && prev && p.y <= y0 - 1 && p.y >= prev.y) {
      if (++stalls >= 2) return p;
    } else stalls = 0;
    if (p) prev = p;
    await sleep(30);
  }
  return null;
}

/** Presses Jump with a real touch for 120 ms. */
async function tapJump(send, jump) {
  await send("touchStart", [{ x: jump.x, y: jump.y }]);
  await sleep(120);
  await send("touchEnd", []);
}

/** Two spawns over a flat floor with nothing above them: the hold steps do not depend on the spawn height or a ceiling. */
const FLAT_MAP = '{"b":[{"1":20,"2":8,"3":21,"s":[{"7":3754574,"p":[-20,-0.5,20,-0.5,20,0.5,-20,0.5]}]}],"j":[],"s":[{"1":15,"2":9.5},{"1":25,"2":9.5}],"p":[],"tu":[],"tc":[],"gp":[],"c":[],"set":{"3":40,"15":40,"16":25}}';

/** A landscape phone in a started match, touching with real touch events: its page, touch driver and Jump button. A map code, when given, replaces the room's map. */
async function touchMatch(s, map) {
  const roomName = uniqueName("touch room");
  const host = await s.open("host", { name: uniqueName("host") });
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  // Opened at landscape size: resizing a live WebGL page hangs headless Firefox's viewport.
  const guest = await s.open("guest", { phone: true, viewport: { width: 844, height: 390 }, name: uniqueName("touch") });
  const { page } = guest;
  await joinByInvite(guest, s.base, code, roomName);
  await roomTitle(page, roomName).waitFor();
  if (map) {
    await button(host.page, "Change map").click();
    await host.page.getByLabel("Map code or JSON", { exact: true }).fill(map);
    await button(host.page, "Use code").click();
  }
  await startMatch(host, [guest]);
  await page.locator(".hud-touch-layer").waitFor({ state: "visible" });
  await waitForPixels(guest, "landscape canvas");
  // Frames freeze during the start countdown; wait it out before touching the controls. The first match on a phone
  // opens the welcome sheet over the bottom right (the Jump button), so it goes after the countdown.
  await sleep(4000);
  await ensureProbe(page);
  const send = await touchDriver(page, s.env.browser);
  return { page, send, jump: await centre(page, '.hud-touch[data-action="up"]') };
}

/** A touch the system takes away (a notification, a gesture) leaves no button or stick held. */
async function touchCancel(s) {
  const { page, send, jump } = await touchMatch(s);
  const stick = await centre(page, ".hud-stick");
  const held = page.locator(".hud-touch-layer .hud-on");
  const points = [
    { x: jump.x, y: jump.y, id: 1 },
    { x: stick.x + stick.r * 0.8, y: stick.y, id: 2 },
  ];
  // Chromium holds both thumbs at once; the mouse the other engines drive has one.
  const thumbs = s.env.browser.browserType().name() === "chromium" ? [points] : points.map((p) => [p]);
  for (const down of thumbs) {
    await send("touchStart", down);
    await held.nth(down.length - 1).waitFor();
    await send("touchCancel", []);
    await page.waitForFunction(() => document.querySelectorAll(".hud-touch-layer .hud-on").length === 0);
  }
  if (s.env.browser.browserType().name() === "chromium") {
    // Two fingers on Grab: the grab holds while either stays down.
    const grab = await centre(page, '.hud-touch[data-action="grab"]');
    const [first, second] = [-8, 8].map((dx, i) => ({ x: grab.x + dx, y: grab.y, id: i + 3 }));
    const pressed = page.locator('.hud-touch[data-action="grab"].hud-on');
    await send("touchStart", [first]);
    await send("touchStart", [first, second]);
    // CDP lifts the points a move no longer lists
    await send("touchMove", [first]);
    await sleep(100);
    check((await pressed.count()) === 1, "lifting the second finger let go of Grab");
    await send("touchEnd", []);
    await pressed.waitFor({ state: "detached" });
  }
  return "cancelled touches release Jump and the stick; two fingers hold Grab";
}

/** A landscape phone joins a match and drives the touch stick and Jump with real touch events. */
async function phoneLandscapeTouch(s) {
  const { page, send, jump } = await touchMatch(s);
  const stick = await centre(page, ".hud-stick");
  const actions = await centre(page, ".hud-actions");
  const geom = (c) => `${Math.round(c.box.x)},${Math.round(c.box.y)} ${Math.round(c.box.width)}x${Math.round(c.box.height)}`;
  // Live size, not the emulated one: entering fullscreen makes headless Firefox use the screen size.
  const vp = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  check(stick.box.x + stick.box.width <= actions.box.x, "touch stick and action buttons overlap");
  check(
    stick.box.y + stick.box.height <= vp.height && actions.box.y + actions.box.height <= vp.height,
    `touch controls run off the landscape screen (viewport ${vp.width}x${vp.height}, stick ${geom(stick)}, actions ${geom(actions)})`,
  );

  // Holds a touch input until the frames show the move and the sim has advanced, for up to 10 s (see roomMatch):
  // a loaded host paints fewer frames in a fixed window while the sim keeps ticking.
  const holdUntilMoved = async (press) => {
    const tick = () => page.evaluate(() => globalThis.__qaTick?.tick ?? -1);
    const before = await probeChanges(page);
    const ticks0 = await tick();
    await press();
    const end = Date.now() + 10_000;
    let moved = 0;
    let ticks = 0;
    for (;;) {
      moved = (await probeChanges(page)) - before;
      ticks = (await tick()) - ticks0;
      if ((moved > 5 && ticks >= 10) || Date.now() > end) break;
      await sleep(100);
    }
    await send("touchEnd", []);
    return { moved, ticks };
  };

  // Thumb on the stick, slid right: the player moves, so the canvas keeps changing.
  const stickHold = await holdUntilMoved(async () => {
    await send("touchStart", [{ x: stick.x, y: stick.y }]);
    await send("touchMove", [{ x: stick.x + stick.r * 0.8, y: stick.y }]);
  });
  check(stickHold.ticks >= 10, `the simulation did not advance while holding the touch stick (${stickHold.ticks} ticks)`);
  check(stickHold.moved > 5, `guest frames barely changed while holding the touch stick right (${stickHold.moved} changes over ${stickHold.ticks} sim ticks)`);

  // Jump is a touch button of its own: holding it makes the player leap.
  const jumpHold = await holdUntilMoved(() => send("touchStart", [{ x: jump.x, y: jump.y }]));
  check(jumpHold.ticks >= 10, `the simulation did not advance while holding Jump (${jumpHold.ticks} ticks)`);
  check(jumpHold.moved > 5, `guest frames barely changed while holding Jump (${jumpHold.moved} changes over ${jumpHold.ticks} sim ticks)`);
  return `stick right: ${stickHold.moved} frame changes; Jump: ${jumpHold.moved} frame changes`;
}

/** Holding Jump from the ground: the ground jump, then the air jump at its apex (the held thumb must not wait for a re-press). */
async function touchJumpHoldGround(s) {
  const { page, send, jump } = await touchMatch(s, FLAT_MAP);
  check((await awaitPlayer(page, (p) => p.ready, 5000))?.ready, "the local player never showed the air jump as ready");
  await sleep(500);
  const ground = await localPlayer(page);
  await send("touchStart", [{ x: jump.x, y: jump.y }]);
  let top = ground.y;
  let spent = null;
  const end = Date.now() + 4000;
  while (Date.now() < end && !spent) {
    const p = await localPlayer(page);
    if (p) {
      top = Math.min(top, p.y);
      if (!p.ready) spent = p;
    }
    await sleep(30);
  }
  check(top <= ground.y - 1, `holding Jump from the ground did not jump (y ${ground.y.toFixed(1)} -> ${top.toFixed(1)})`);
  check(spent !== null, "holding Jump from the ground never spent the air jump at the apex");
  let highest = spent.y;
  const endAir = Date.now() + 1500;
  while (Date.now() < endAir) {
    const p = await localPlayer(page);
    if (p) highest = Math.min(highest, p.y);
    await sleep(30);
  }
  await send("touchEnd", []);
  check(highest <= spent.y - 1, `the air jump at the apex gave no height (y ${spent.y.toFixed(1)} -> ${highest.toFixed(1)})`);
  return `held Jump from the ground: y ${ground.y.toFixed(1)} -> ${top.toFixed(1)} (ground jump), air jump at the apex -> ${highest.toFixed(1)}`;
}

/** Holding Jump through a landing: after the air jump is spent in the air, the held thumb must jump again once the air jump is ready on landing. */
async function touchJumpHoldLanding(s) {
  const { page, send, jump } = await touchMatch(s);
  check((await awaitPlayer(page, (p) => p.ready, 5000))?.ready, "the local player never showed the air jump as ready");
  await sleep(500);
  const ground = await localPlayer(page);
  // The sim refuses an air jump while the player still rises fast, so the spending tap waits for the apex.
  await tapJump(send, jump);
  check(await awaitApex(page, ground.y, 4000), "the Jump tap never lifted the player to an apex");
  await tapJump(send, jump);
  check((await awaitPlayer(page, (p) => !p.ready, 3000))?.ready === false, "tapping Jump at the apex did not spend the air jump");
  // The thumb stays down through the fall; the air jump is ready again on landing.
  await send("touchStart", [{ x: jump.x, y: jump.y }]);
  const landed = await awaitPlayer(page, (p) => p.ready, 6000);
  check(landed?.ready, "the air jump never became ready again while Jump was held");
  let yMin = landed.y;
  const endAt = Date.now() + 2500;
  while (Date.now() < endAt && yMin > landed.y - 1) {
    const p = await localPlayer(page);
    if (p) yMin = Math.min(yMin, p.y);
    await sleep(50);
  }
  await send("touchEnd", []);
  check(yMin <= landed.y - 1, `holding Jump through a landing gave no second jump once ready (y ${landed.y.toFixed(1)} -> ${yMin.toFixed(1)})`);
  return `held Jump through a landing: second jump once ready (y ${landed.y.toFixed(1)} -> ${yMin.toFixed(1)})`;
}

async function latency(s) {
  const h = await s.open("latency", { name: uniqueName("lat") });
  const { page } = h;
  await createRoom(h, s.base, uniqueName("lt"), { isPublic: false });
  await ensureRoomMap(page);
  await button(page, "Start").click();
  await page.locator(".hud-leave").waitFor({ state: "visible" });
  await waitForPixels(h, "match canvas");
  await ensureProbe(page);
  // Frames freeze during the start countdown; wait it out before measuring.
  await sleep(4000);
  const ms = await measureFirstChange(page, 1500);
  check(ms !== null, "no frame changed after ArrowRight keydown");
  check(ms <= 250, `input latency ${ms.toFixed(0)} ms exceeds 250 ms`);
  return `keydown to first moved frame: ${ms.toFixed(0)} ms`;
}

async function editor(s) {
  const user = await signedIn(s, "mapper");
  const { page } = user;
  await navTo(page, "Map editor");
  const canvas = page.locator("canvas.editor-canvas");
  await canvas.waitFor({ state: "visible" });
  await page.locator(".editor-loading").waitFor({ state: "hidden" });
  // The screen transition moves the canvas for a few frames: measure once its rect stops changing.
  let box = await canvas.boundingBox();
  for (let settled = 0; settled < 3; ) {
    await sleep(100);
    const next = await canvas.boundingBox();
    settled = next && box && next.x === box.x && next.y === box.y && next.width === box.width && next.height === box.height ? settled + 1 : 0;
    box = next;
  }
  check(box && box.width > 100 && box.height > 100, "editor canvas has no size");
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await button(page, "Box").click();
  await page.mouse.move(cx - 80, cy - 50);
  await page.mouse.down();
  await page.mouse.move(cx, cy, { steps: 8 });
  await page.mouse.move(cx + 80, cy + 50, { steps: 8 });
  await page.mouse.up();
  check(await button(page, "Undo").isEnabled(), "box drawn does not enable Undo");
  await button(page, "Select").click();
  await page.mouse.click(cx, cy);
  check(await button(page, "Delete").first().isEnabled(), "selecting does not enable Delete");
  await button(page, "Delete").first().click();
  await button(page, "Undo").click();
  check(await button(page, "Redo").isEnabled(), "redo not enabled after undo");
  await button(page, "Redo").click();
  check(await button(page, "Undo").isEnabled(), "undo not enabled after redo");

  // Inside a body (the original's double-click): a circle drawn there joins the box's body.
  // (the redo above deleted the first box again: draw a fresh one)
  await button(page, "Box").click();
  await page.mouse.move(cx - 80, cy - 50);
  await page.mouse.down();
  await page.mouse.move(cx + 80, cy + 50, { steps: 8 });
  await page.mouse.up();
  await button(page, "Select").click();
  await page.mouse.dblclick(cx, cy);
  await page.locator(".editor-scope").waitFor({ state: "visible" });
  await button(page, "Circle").click();
  await page.mouse.move(cx + 20, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 40, cy, { steps: 6 });
  await page.mouse.up();
  await draftWhere(page, (d) => d.doc.b.some((b) => (b.s ?? []).length === 2), "with two shapes in one body");
  await page.keyboard.press("Escape");
  await page.locator(".editor-scope").waitFor({ state: "hidden" });

  // Drag-free routes (WCAG 2.5.7): two taps make a box, Enter drops one at the view centre, Shift+arrow moves the selection.
  const bodiesBefore = (await savedDraft(page)).doc.b.length;
  await button(page, "Box").click();
  await page.mouse.click(cx - box.width * 0.3, cy - box.height * 0.3);
  await page.waitForFunction(() => document.querySelector(".editor-hint")?.textContent.includes("opposite corner"));
  await page.mouse.click(cx - box.width * 0.1, cy - box.height * 0.1);
  await draftWhere(page, (d) => d.doc.b.length === bodiesBefore + 1, "with the two-tap box");
  await page.keyboard.press("Enter");
  const placed = await draftWhere(page, (d) => d.doc.b.length === bodiesBefore + 2, "with the box Enter placed");
  const x0 = placed.doc.b.at(-1)["2"];
  await page.keyboard.press("Shift+ArrowRight");
  await draftWhere(page, (d) => Math.abs(d.doc.b.at(-1)["2"] - (x0 + 10)) < 1e-3, "with the box moved ten units");

  // Built-in maps from the menu (the map has content now: confirm replacing it).
  await button(page, "Menu").click();
  await page.locator(".editor-menu").waitFor({ state: "visible" });
  await page.locator(".editor-list .editor-item").first().click();
  const replaceDialog = page.getByRole("alertdialog", { name: "Replace the current map?", exact: true });
  await replaceDialog.getByRole("button", { name: "Replace map", exact: true }).click();
  await page.locator(".editor-menu").waitFor({ state: "hidden" });

  // Share code, then test play.
  await button(page, "Menu").click();
  const code = await page.locator("textarea.editor-code").inputValue();
  check(code.length > 0, "share code is empty");
  await button(page, "Close").click();
  await button(page, "Test play").click();
  await page.locator(".offline.playing .offline-title").waitFor();
  await waitForPixels(user, "editor test play canvas");
  await button(page, "Edit").click();
  await canvas.waitFor({ state: "visible" });

  // The shared code loads in Practice...
  await button(page, "Back").click();
  await menuName(page).waitFor();
  await navTo(page, "Practice");
  await page.getByLabel("Map code", { exact: true }).fill(code);
  await button(page, "Use code").click();
  await button(page, "Start").click();
  await page.locator(".offline.playing").waitFor();
  await waitForPixels(user, "practice canvas with editor map");
  await button(page, "Leave").click();
  await back(page).click();
  await menuName(page).waitFor();

  // ...and as a room map.
  await createRoom(user, s.base, uniqueName("edroom"), { isPublic: false });
  await button(page, "Change map").click();
  await page.getByLabel("Map code or JSON", { exact: true }).fill(code);
  await button(page, "Use code").click();
  await page.locator(".room-map-name").filter({ hasText: /\S/ }).waitFor();
  await button(page, "Leave").click();
  await button(page, "Back").click();
  await menuName(page).waitFor();

  // Save to library (signed in).
  await navTo(page, "Map editor");
  await editorReady(page);
  const name = uniqueName("edsave");
  await button(page, "Menu").click();
  await page.getByRole("button", { name: "Save to library", exact: true }).click();
  await page.getByRole("dialog").getByLabel("Map name", { exact: true }).fill(name);
  await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("Saved to your library").waitFor();
  return `drew/undo/delete, built-in, test play, share code in Practice and room (${name})`;
}

async function editorPhone(s) {
  const h = await s.open("editor-phone", { phone: true });
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Map editor");
  const canvas = page.locator("canvas.editor-canvas");
  await canvas.waitFor({ state: "visible" });
  await expectNoOverflow(page, "editor");
  await page.locator(".editor-loading").waitFor({ state: "hidden" });
  // Test play needs a spawn: a new map has none.
  const box = await waitStable(canvas);
  await button(page, "Spawn").click();
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await button(page, "Test play").click();
  await page.locator(".offline.playing").waitFor();
  await button(page, "Edit").click();
  await canvas.waitFor({ state: "visible" });
  return "editor and test play fit the phone";
}

/** The editor's side panel: joints onto the ground, the object list, Arrange, and capture zones past G. */
async function editorPanel(s) {
  const h = await s.open("editor-panel");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Map editor");
  const box = await editorReady(page);
  const at = (x, y) => ({ x: box.x + box.width * x, y: box.y + box.height * y });
  const tap = async (p) => page.mouse.click(p.x, p.y);
  const drag = async (from, to) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await page.mouse.up();
  };
  const panel = page.locator(".editor-side");
  const tab = (name) => panel.getByRole("tab", { name, exact: true });
  const inPanel = (name) => button(panel, name);
  const select = (label, option) => panel.getByLabel(label, { exact: true }).selectOption({ label: option });

  // Two boxes, the second lower and to the right, joined by a pivot; a second pivot holds the second to the ground.
  await button(page, "Box").click();
  await drag(at(0.15, 0.2), at(0.3, 0.3));
  await drag(at(0.45, 0.45), at(0.55, 0.52));
  await draftWhere(page, (d) => d.doc.b?.length === 2, "with two boxes");
  const first = at(0.225, 0.25);
  const second = at(0.5, 0.485);
  await button(page, "Joint").click();
  await tap(first);
  await tap(second);
  // Away from the first joint's anchor there: the joint tool would take that instead of the body.
  await tap(at(0.535, 0.505));
  await tap(at(0.7, 0.2));
  await draftWhere(page, (d) => d.doc.j?.length === 2 && d.doc.j[1]["7"] === -1, "with a joint to the ground");

  // "Connected to: Ground" must be written as -1: a missing key means body 0 to the game.
  await button(page, "Select").click();
  await tab("Objects").click();
  await inPanel("Pivot joint 1").click();
  await tab("Selection").click();
  await select("Connected to", "Ground");
  await draftWhere(page, (d) => d.doc.j[0]["7"] === -1 && d.doc.j[0]["8"] === 1, "with the first joint moved to the ground");

  // The object list: rename, search, hide, lock and reorder.
  await tab("Objects").click();
  await inPanel("Box 1").click();
  await tab("Selection").click();
  await panel.getByLabel("Name", { exact: true }).fill("Floor");
  await panel.getByLabel("Name", { exact: true }).press("Enter");
  await draftWhere(page, (d) => d.doc.b[0].name === "Floor", "with a named body");
  await tab("Objects").click();
  await panel.getByRole("searchbox", { name: "Search objects" }).fill("flo");
  await inPanel("Box 2").waitFor({ state: "detached" });
  check((await panel.locator(".object-row").count()) === 1, "searching the objects keeps more than the match");
  await panel.getByRole("searchbox", { name: "Search objects" }).fill("");
  await inPanel("Hide Box 2").click();
  await inPanel("Show Box 2").click();
  await inPanel("Lock Floor").click();
  await draftWhere(page, (d) => d.doc.b[0].lock === true, "with a locked body");
  await tap(at(0.85, 0.15));
  // Inside the floor, away from the joint anchored on it: a locked body is not picked.
  await tap(at(0.17, 0.22));
  await tab("Map settings").waitFor();
  await inPanel("Unlock Floor").click();
  // The list runs front to back: dragging the floor above the other box puts it in front.
  const grip = await waitStable(panel.locator(".object-row").filter({ hasText: "Floor" }).locator(".object-grip"));
  const top = await panel.locator(".object-row").first().boundingBox();
  await drag({ x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 }, { x: grip.x + grip.width / 2, y: top.y + 4 });
  await draftWhere(page, (d) => (d.doc.b[0]["24"] ?? 0) > (d.doc.b[1]["24"] ?? 0), "with the floor drawn in front");

  // Arrange: align, turn, group and duplicate the two boxes.
  const left = (b) => (b["2"] ?? 0) + Math.min(...b.s.flatMap((shape) => shape.p.filter((_, i) => i % 2 === 0).map((x) => x + (shape["2"] ?? 0))));
  await panel.getByRole("switch", { name: "Select several" }).check();
  await tap(at(0.85, 0.15));
  await inPanel("Floor").click();
  await inPanel("Box 2").click();
  await tab("Selection").click();
  await inPanel("Align left edges").click();
  await draftWhere(page, (d) => Math.abs(left(d.doc.b[0]) - left(d.doc.b[1])) < 0.01, "with the boxes aligned");
  await inPanel("Group").click();
  await draftWhere(page, (d) => d.doc.b[0].group > 0 && d.doc.b[0].group === d.doc.b[1].group, "with a group");
  await inPanel("Turn right 15 degrees").click();
  await draftWhere(page, (d) => d.doc.b.every((b) => Math.abs((b["4"] ?? 0) - Math.PI / 12) < 1e-3), "with both boxes turned");
  await inPanel("Duplicate (Ctrl+D)").click();
  await draftWhere(page, (d) => d.doc.b.length === 4, "with the boxes duplicated");

  // Capture zones and the spawns they activate go past G.
  await button(page, "Capture").click();
  await tap(at(0.75, 0.6));
  await button(page, "Spawn").click();
  await tap(at(0.2, 0.6));
  await button(page, "Select").click();
  await tab("Objects").click();
  await panel.getByRole("switch", { name: "Select several" }).uncheck();
  await inPanel("Capture zone 1").click();
  await tab("Selection").click();
  await select("Sequence", "J");
  await draftWhere(page, (d) => d.doc.c[0]?.["4"] === 9, "with capture zone J");
  await tab("Objects").click();
  await inPanel("Capture zone 1 (J)").waitFor();
  await inPanel("Spawn 1").click();
  await tab("Selection").click();
  await select("Activated by capture zone", "J");
  await draftWhere(page, (d) => d.doc.s[0]?.["8"] === 9, "with a spawn activated by J");
  return "ground joints, object list, arrange and zone J";
}

/** Back and a reload leave unsaved map edits without a question: the draft brings them back. */
async function editorLeave(s) {
  const h = await s.open("editor-leave");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Map editor");
  const canvas = page.locator("canvas.editor-canvas");
  await canvas.waitFor({ state: "visible" });
  await page.locator(".editor-loading").waitFor({ state: "hidden" });
  const box = await waitStable(canvas);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await button(page, "Box").click();
  await page.mouse.move(cx - 80, cy - 50);
  await page.mouse.down();
  await page.mouse.move(cx + 80, cy + 50, { steps: 8 });
  await page.mouse.up();
  // Leaving at once, before the draft's delayed write, still keeps the box.
  await back(page).click();
  await menuName(page).waitFor();
  await navTo(page, "Map editor");
  await page.locator(".editor-loading").waitFor({ state: "hidden" });
  await page.locator(".editor-empty").waitFor({ state: "hidden" });
  // So does a reload; an unexpected beforeunload dialog fails the scenario.
  await page.reload();
  await menuName(page).waitFor();
  await navTo(page, "Map editor");
  await canvas.waitFor({ state: "visible" });
  await page.locator(".editor-loading").waitFor({ state: "hidden" });
  await page.locator(".editor-empty").waitFor({ state: "hidden" });
  const draft = await draftWhere(page, (d) => d.doc.b.length === 1, "with the drawn box");
  check(draft.dirty, "the restored draft counts as saved");
  return "Back and reload keep the unsaved box, without a prompt";
}

/** A guest name typed on the menu is kept for the next visit before any play action. */
async function quickPlayName(s) {
  const h = await s.open("quick-name");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await menuName(page).fill("QuickKept7");
  await page.reload();
  await menuName(page).waitFor();
  const after = await menuName(page).inputValue();
  check(after === "QuickKept7", `name after reload is "${after}", not the typed name`);
  return "typed name kept across reload without a play action";
}

/** Quick play starts with the name the menu shows, and says why Play is off when the name cannot play. */
async function quickPlayShowsName(s) {
  const h = await s.open("quick-shows-name");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  const shown = await menuName(page).inputValue();
  check(/^Box\d{4}$/.test(shown), `menu name "${shown}" is not a guest name`);
  await navTo(page, "Quick play");
  const field = page.getByLabel("Name", { exact: true });
  await field.waitFor();
  check((await field.inputValue()) === shown, `Quick play name is "${await field.inputValue()}", not "${shown}"`);
  await field.fill("");
  await page.getByRole("alert").filter({ hasText: "Names are 1 to 15" }).waitFor();
  check(await page.locator("button.quick-choose").first().isDisabled(), "Play is enabled with an empty name");
  return "Quick play shows the menu name; an empty name disables Play and says why";
}

/** Home drum: after a click on another home control, the arrows still roll the drum and Enter opens the front option. */
async function drumAfterButton(s) {
  const h = await s.open("drum-button");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  const mute = page.getByRole("button", { name: /^(Mute|Unmute) music$/ });
  await mute.click();
  await page.keyboard.press("ArrowDown");
  const browse = drumOption(page, "Browse rooms");
  check((await browse.getAttribute("aria-selected")) === "true", "ArrowDown after a button click did not roll the drum to Browse rooms");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Quick play", exact: true }).waitFor();
  return "arrows roll the drum from a focused button; Enter opens the front option";
}

/** The drum's settled state, and the selected option's label. */
function drumOf(page) {
  const drum = page.getByRole("listbox", { name: "Destinations", exact: true });
  return {
    drum,
    settled: () => drum.and(page.locator('[data-settled="true"]')).waitFor(),
    selected: () => drum.locator('[role="option"][aria-selected="true"] .drum-label').textContent(),
  };
}

/** Settings Back: scrolled to the bottom of Settings, Back is still on screen (the page head stays pinned). */
async function settingsBackStays(s) {
  const h = await s.open("settings-back");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Settings");
  const back = page.locator(".page-head .page-back");
  await back.waitFor({ state: "visible" });
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(300);
  const box = await back.boundingBox();
  const vh = page.viewportSize().height;
  check(box !== null && box.y >= 0 && box.y + box.height <= vh, `Back is off screen after scrolling Settings (box ${JSON.stringify(box)})`);
  await back.click();
  await menuName(page).waitFor();
  return "Back stays on screen at the bottom of Settings and returns to the menu";
}

/** Escape on a page goes Back one step: every page returns to the menu; with a dialog open, Escape closes only the dialog. */
async function escapeGoesBack(s) {
  const h = await s.open("escape-back");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  for (const link of ["Library", "Friends", "Replay", "Settings", "About"]) {
    await navTo(page, link);
    await page.locator(".page-head .page-back").waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await menuName(page).waitFor({ timeout: 3000 }).catch(() => check(false, `Escape on ${link} did not go back to the menu`));
  }
  await playFromMenu(page, null);
  await button(page, "New room").click();
  const create = page.getByRole("heading", { name: "Create a room", exact: true });
  await create.waitFor();
  await page.keyboard.press("Escape");
  await create.waitFor({ state: "hidden" });
  check(await button(page, "New room").isVisible(), "Escape on the Create a room dialog left Browse rooms too");
  await page.keyboard.press("Escape");
  await menuName(page).waitFor({ timeout: 3000 }).catch(() => check(false, "a second Escape on Browse rooms did not go back to the menu"));
  return "Escape goes back from Library, Friends, Replay, Settings, About; on Browse rooms it closes Create a room first";
}

/**
 * Pinned parts hold still: a sticky part that pins within 48 px of where it starts must start there. Otherwise it moves a
 * few pixels with the page and then stops (Settings' section list did, 16 px under the pinned page head).
 */
async function pinnedPartsHoldStill(s) {
  const h = await s.open("pinned", { viewport: { width: 1433, height: 640 } });
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  const sticky = () =>
    page.evaluate(() => {
      // The page's box is the scrollport, inset by the WIP strip: pinning is measured from its top edge.
      const ui = document.querySelector(".screen-box").getBoundingClientRect().top;
      return [...document.querySelectorAll("#ui *")]
        .filter((el) => getComputedStyle(el).position === "sticky" && el.getClientRects().length > 0)
        .map((el) => ({ cls: el.className, top: Math.round(el.getBoundingClientRect().top - ui), pin: Math.round(parseFloat(getComputedStyle(el).top) || 0) }));
    });
  const checked = [];
  for (const link of ["Settings", "Library", "Friends", "About", "Replay"]) {
    await navTo(page, link);
    await page.locator(".page-head .page-back").waitFor({ state: "visible" });
    await page.waitForTimeout(400);
    const before = await sticky();
    await page.mouse.move(1000, 500);
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(400);
    const after = await sticky();
    for (const [i, a] of after.entries()) {
      const b = before[i];
      if (!b || b.cls !== a.cls || a.top !== a.pin) continue;
      const travel = b.top - a.top;
      check(travel === 0 || travel >= 48, `${link}: "${a.cls}" moves ${travel}px when the page scrolls, then pins (starts at ${b.top}, pins at ${a.pin})`);
      checked.push(`${link} ${a.cls}`);
    }
    await page.locator(".page-head .page-back").click();
    await menuName(page).waitFor();
  }
  check(checked.some((c) => c.startsWith("Settings settings-nav")), `Settings' section list was not pinned after scrolling (checked: ${checked.join(", ")})`);
  return `pinned parts hold still: ${checked.join(", ")}`;
}

/**
 * The game view uses the window: in the replay viewer and in practice, the arena's rect (#gl-host) covers at least 60%
 * of the window at 1920x1080 and 1433x1013 (with the bar and the dock, a 16:10 view tops out near 65-80%). A panel
 * open by default that the arena must clear shrank the replay to 35%.
 */
async function gameViewFillsWindow(s) {
  // Passed as a buffer: WebKit on Windows could not read the picked file by path ("The object can not be found here").
  const demo = { name: "demo.json", mimeType: "application/json", buffer: readFileSync(path.join(import.meta.dirname, "../public/clips/demo.json")) };
  const shares = [];
  for (const viewport of [{ width: 1920, height: 1080 }, { width: 1433, height: 1013 }]) {
    const h = await s.open(`view-${viewport.width}`, { viewport });
    const { page } = h;
    const share = () =>
      page.evaluate(() => {
        const r = document.getElementById("gl-host").getBoundingClientRect();
        return (r.width * r.height) / (window.innerWidth * window.innerHeight);
      });
    await page.goto(s.base);
    await menuName(page).waitFor();
    await navTo(page, "Replay");
    await page.locator("input[type=file]").first().setInputFiles(demo);
    await page.locator(".replay-dock").waitFor();
    await sleep(800);
    const replay = await share();
    await page.goto(s.base);
    await menuName(page).waitFor();
    await navTo(page, "Practice");
    await page.locator(".offline-list .offline-choice").first().click();
    await button(page, "Start").click();
    await page.locator(".offline.playing").waitFor();
    await sleep(800);
    const play = await share();
    for (const [where, v] of [["replay", replay], ["practice", play]]) {
      check(v >= 0.6, `${where} at ${viewport.width}x${viewport.height}: the game view covers ${Math.round(v * 100)}% of the window (want 60% or more)`);
      shares.push(`${where} ${viewport.width}: ${Math.round(v * 100)}%`);
    }
  }
  return shares.join(", ");
}

/** Home drum Enter: with nothing focused (fresh load, no arrow key yet), Enter opens the selected option, Quick play. */
async function drumEnterOnLoad(s) {
  const h = await s.open("drum-enter");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  const { drum, settled } = drumOf(page);
  await drum.waitFor();
  await settled();
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Quick play", exact: true }).waitFor({ timeout: 3000 });
  return "Enter on a fresh menu opens Quick play";
}

/** Home drum ends: rolling past the first or last option stops there (no wrap); Home and End and the wheel go to the ends. */
async function drumEnds(s) {
  const h = await s.open("drum-ends");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  const { drum, settled, selected } = drumOf(page);
  await drum.waitFor();
  await settled();
  const labels = await drum.locator(".drum-label").allTextContents();
  const first = labels[0];
  const last = labels[labels.length - 1];
  await drum.focus();
  for (let i = 0; i <= labels.length; i += 1) await page.keyboard.press("ArrowUp");
  await settled();
  check((await selected()) === first, `ArrowUp past the first option selected "${await selected()}", not "${first}"`);
  await page.keyboard.press("End");
  await settled();
  check((await selected()) === last, `End did not select the last option "${last}"`);
  for (let i = 0; i < 3; i += 1) await page.keyboard.press("ArrowDown");
  await settled();
  check((await selected()) === last, `ArrowDown past the last option selected "${await selected()}", not "${last}"`);
  await page.keyboard.press("Home");
  await settled();
  check((await selected()) === first, `Home did not select the first option "${first}"`);
  const box = await drum.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 3000);
  await settled();
  check((await selected()) === last, `wheel past the last option selected "${await selected()}", not "${last}"`);
  await page.mouse.wheel(0, -3000);
  await settled();
  check((await selected()) === first, `wheel past the first option selected "${await selected()}", not "${first}"`);
  return "rolling past either end stops there; Home, End and the wheel reach the ends";
}

/** Home drum visible rows: the drum shows a window of options, not a list of five: 9 on desktop, 7 on phone portrait, 5 on phone landscape. */
async function drumRows(s) {
  const h = await s.open("drum-rows");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  const { drum, settled } = drumOf(page);
  await drum.waitFor();
  // The middle of the list: options on both sides fill the window.
  await rollDrum(page, "Training");
  const count = () =>
    drum.evaluate((box) => {
      const r = box.getBoundingClientRect();
      return [...box.querySelectorAll('[role="option"]')].filter((o) => {
        const b = o.getBoundingClientRect();
        return o.style.opacity !== "0" && b.top >= r.top && b.bottom <= r.bottom;
      }).length;
    });
  // A viewport change re-lays the drum out a frame later, so poll for the count instead of reading it at once.
  const visible = async (min) => {
    const end = Date.now() + 2000;
    let n = await count();
    while (n < min && Date.now() < end) {
      await page.waitForTimeout(50);
      n = await count();
    }
    return n;
  };
  const desk = await visible(9);
  check(desk >= 9, `desktop drum shows ${desk} options, want at least 9`);
  await page.setViewportSize({ width: 390, height: 844 });
  await settled();
  const portrait = await visible(7);
  check(portrait >= 7, `phone portrait drum shows ${portrait} options, want at least 7`);
  await page.setViewportSize({ width: 844, height: 390 });
  await settled();
  const landscape = await visible(5);
  check(landscape >= 5, `phone landscape drum shows ${landscape} options, want at least 5`);
  return `visible options: desktop ${desk}, phone portrait ${portrait}, phone landscape ${landscape}`;
}

/**
 * Home drum fast wheel: 30 wheel steps of 25 px (7.5 options) in a burst, then the drum settles on the option nearest
 * where the travel ends. With `load`, the page runs under CPU load (Chromium: CDP 4x throttle; the other engines: a
 * main-thread hog), so the steps arrive slower than a frame and every one of them must still count.
 */
async function drumFastWheel(s, { load = false } = {}) {
  const h = await s.open(load ? "drum-wheel-load" : "drum-wheel");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  const { drum, settled, selected } = drumOf(page);
  await drum.waitFor();
  await settled();
  const startIndex = (await drum.locator(".drum-label").allTextContents()).indexOf(await selected());
  const box = await drum.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  if (load) await loadPage(s, page);
  // Records until the drum has settled after the last wheel step it received and no wheel has come for QUIET_MS: a slow
  // engine can deliver its last steps after the burst call returns, so the travel is read only once the input is quiet.
  // Capped at 15 s after the burst, so a drum that never settles fails.
  const recording = page.evaluate(
    () =>
      new Promise((resolve) => {
        const QUIET_MS = 1500;
        const listbox = document.querySelector('[role="listbox"][aria-label="Destinations"]');
        const rec = { frames: [], wheels: [], deltaY: 0, settledAt: null };
        const sig = () => [...listbox.querySelectorAll('[role="option"]')].map((o) => o.style.transform).join("|");
        const observer = new MutationObserver(() => {
          if (listbox.dataset.settled === "true") rec.settledAt = performance.now();
        });
        observer.observe(listbox, { attributes: true, attributeFilter: ["data-settled"] });
        listbox.addEventListener(
          "wheel",
          (e) => {
            rec.wheels.push(performance.now());
            rec.deltaY += e.deltaY;
          },
          { passive: true },
        );
        const tick = () => {
          rec.frames.push({ t: performance.now(), sig: sig(), front: listbox.getAttribute("aria-activedescendant"), settled: listbox.dataset.settled });
          const now = performance.now();
          const lastWheel = rec.wheels[rec.wheels.length - 1];
          const burstEnd = window.__wheelBurstEnded;
          const ended = typeof burstEnd === "number";
          const done =
            ended && lastWheel !== undefined && rec.settledAt !== null && rec.settledAt > lastWheel && now - lastWheel >= QUIET_MS;
          if (done || (ended && now - burstEnd > 15000)) {
            observer.disconnect();
            resolve(rec);
          } else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );
  await page.waitForTimeout(50);
  for (let i = 0; i < 30; i += 1) {
    await page.mouse.wheel(0, 25);
    await page.waitForTimeout(8);
  }
  await page.evaluate(() => {
    window.__wheelBurstEnded = performance.now();
  });
  const rec = await recording;
  const lastWheel = Math.max(...rec.wheels);
  // Chromium may coalesce wheel events that land within one frame (fewer listener calls), summing their travel. Under
  // load another engine may drop some before the page sees them: the drum must then settle on the travel it did get.
  const travel = rec.deltaY;
  check(travel > 0, "the drum got no wheel travel");
  if (!load) check(travel === 750, `the drum got ${travel} px of wheel travel, want 750 (30 steps of 25)`);
  // A step owes a move only when it changes the option the drum points at (round(raw)): the drum must move in the frame
  // that shows the change or the next one. Steps that leave the front where it is owe nothing, so the share measures how
  // the drum handles the input, not how often the browser paints a frame.
  let owed = 0;
  let moved = 0;
  for (let i = 1; i + 1 < rec.frames.length; i += 1) {
    const prev = rec.frames[i - 1];
    const cur = rec.frames[i];
    const next = rec.frames[i + 1];
    if (cur.front === prev.front) continue;
    owed += 1;
    if (cur.sig !== prev.sig || next.sig !== cur.sig) moved += 1;
  }
  check(owed >= 3, `the drum changed its front option only ${owed} times during the burst`);
  const share = moved / owed;
  check(share >= 0.9, `the drum moved on ${Math.round(share * 100)}% of ${owed} front changes, want 90%`);
  check(rec.settledAt !== null, "the drum never settled");
  const settleMs = rec.settledAt - lastWheel;
  // The drum settles on a model (menu-drum.ts): once the input is still for SETTLE_MS (50) it eases to REST (0.02) with time
  // constant EASE_MS (45), so from a lag of up to two options it lands within 50 + 45 ln(2 / 0.02) ms, about 257 ms. A browser
  // paints in frames, so the bound adds two median frame gaps of paint quantization: about 290 ms on a 60 Hz engine, about
  // 460 ms where frames take 100 ms. One rule for every engine and under load; a drum slower than its model fails everywhere.
  // Update the bound if the constants change.
  const gaps = rec.frames.slice(1).map((f, i) => f.t - rec.frames[i].t).sort((a, b) => a - b);
  const frameGap = gaps[Math.floor(gaps.length / 2)];
  const modelMs = 50 + 45 * Math.log(2 / 0.02);
  const bound = modelMs + 2 * frameGap;
  check(
    settleMs <= bound,
    `the drum settled ${Math.round(settleMs)} ms after the last wheel event, want ${Math.round(bound)} or less (model ${Math.round(modelMs)} ms + 2 frames of ${Math.round(frameGap)} ms)`,
  );
  // Each 100 px is one option: the drum settles on the option nearest where the travel ends.
  const labels = await drum.locator(".drum-label").allTextContents();
  const at = Math.min(labels.length - 1, Math.max(0, Math.round(startIndex + travel / 100)));
  const want = labels[at];
  check((await selected()) === want, `the drum settled on "${await selected()}", not "${want}"`);
  return `${load ? "under load" : "unloaded"}: settled ${Math.round(settleMs)} ms after the last wheel event on "${want}"`;
}

/** Loads the page's main thread: Chromium throttles its CPU over CDP; the other engines run a busy loop between tasks. */
async function loadPage(s, page) {
  if (s.env.browser.browserType().name() === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    return;
  }
  await page.evaluate(() => {
    const hog = () => {
      const t = performance.now();
      while (performance.now() - t < 40) {
        /* busy */
      }
      setTimeout(hog, 0);
    };
    hog();
  });
}

/**
 * A pad whose stick reads -1 from the start (a pedal or wheel axis, mapping ""): the drum does not roll on its own.
 * Once the axis has been seen at rest it counts: moved to +1 it rolls and repeats while held.
 */
async function drumIgnoresUnarmedPad(s) {
  const h = await s.open("drum-pad");
  const { page } = h;
  await page.addInitScript(() => {
    window.__axes = [0, -1, 0, 0];
    const pad = { id: "Fake pedal", index: 0, mapping: "", connected: true, buttons: [], get axes() { return window.__axes; } };
    Object.defineProperty(navigator, "getGamepads", { value: () => [pad], configurable: true });
  });
  await page.goto(s.base);
  await menuName(page).waitFor();
  const { drum, settled, selected } = drumOf(page);
  await drum.waitFor();
  await settled();
  const start = await selected();
  await page.waitForTimeout(1500);
  check((await selected()) === start, `a pad axis that never rested rolled the drum to "${await selected()}"`);
  await page.evaluate(() => {
    window.__axes = [0, 0, 0, 0];
  });
  await page.waitForTimeout(100);
  await page.evaluate(() => {
    window.__axes = [0, 1, 0, 0];
  });
  await page.waitForTimeout(700);
  await page.evaluate(() => {
    window.__axes = [0, 0, 0, 0];
  });
  await settled();
  const after = await selected();
  check(after !== start, "a stick held down after rest did not roll the drum");
  return `pad axis at -1 from the start: drum still on "${start}"; held stick rolled it to "${after}"`;
}

/** Map editor title: opening a built-in map shows its name, and so does Test play -> Edit. */
async function editorKeepsMapName(s) {
  const h = await s.open("editor-title");
  const { page } = h;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Map editor");
  const title = page.locator("input.editor-name");
  await title.waitFor({ state: "visible" });
  await button(page, "Menu").click();
  await page.locator(".editor-menu").waitFor({ state: "visible" });
  const item = page.locator(".editor-list .editor-item").first();
  const mapName = ((await item.textContent()) ?? "").trim();
  await item.click();
  await page.locator(".editor-menu").waitFor({ state: "hidden" });
  check((await title.inputValue()) === mapName, `title after opening "${mapName}" is "${await title.inputValue()}"`);
  await button(page, "Test play").click();
  await page.locator(".offline.playing .offline-title").waitFor();
  await button(page, "Edit").click();
  await title.waitFor({ state: "visible" });
  check((await title.inputValue()) === mapName, `title after Test play -> Edit is "${await title.inputValue()}", not "${mapName}"`);
  return `editor title keeps "${mapName}" after opening it and after Test play -> Edit`;
}

/** Leave out of a Quick play match, ten times: the Leave chip and Menu -> Show lobby -> Leave each reach the menu without a timeout. */
async function quickLeaveRepeat(s) {
  const h = await s.open("quick-leave");
  const { page } = h;
  const times = [];
  for (let i = 0; i < 10; i++) {
    await page.goto(s.base);
    await menuName(page).waitFor();
    await navTo(page, "Quick play");
    const field = page.getByLabel("Name", { exact: true });
    await field.waitFor();
    await field.fill(`Leaver${i}`);
    await page.locator("button.quick-choose").first().click();
    const chip = page.locator(".hud-leave");
    await chip.waitFor({ state: "visible", timeout: 30_000 });
    const t0 = Date.now();
    if (i % 3 === 0) {
      await chip.click();
    } else if (i % 3 === 1) {
      await button(page, "Menu").click();
      await page.getByRole("button", { name: "Show lobby", exact: true }).click();
      await page.getByRole("button", { name: "Leave", exact: true }).click();
    } else {
      // The Menu panel is open while Leave is clicked: the chip must stay clickable under it.
      await button(page, "Menu").click();
      await page.locator("#hud-menu").waitFor({ state: "visible" });
      await chip.click({ timeout: 10_000 });
    }
    await chip.waitFor({ state: "hidden", timeout: 15_000 });
    times.push(Date.now() - t0);
  }
  return `10 Quick play leaves, each back to the menu; ms: ${times.join(", ")}`;
}

/** The room-list row of `roomName` on the room list (`ul[aria-label="rooms"]`). */
const roomRow = (page, roomName) =>
  page.locator('ul[aria-label="rooms"] li.room-item').filter({ hasText: roomName }).locator("button.room-row");

/** Opens the room list from the menu (Play) and returns the row of `roomName`. */
async function openRoomList(h, base, roomName) {
  await h.page.goto(base);
  await menuName(h.page).waitFor();
  await playFromMenu(h.page, null);
  await h.page.locator('ul[aria-label="rooms"]').waitFor();
  const row = roomRow(h.page, roomName);
  await row.waitFor();
  return row;
}

/** A room row's distance: the number and its unit ("km" or "mi"); empty when unknown. */
async function rowDistance(row) {
  const text = ((await row.locator("span.room-distance").textContent()) ?? "").trim();
  const m = /^(\d+) (km|mi)$/.exec(text);
  return { text, value: m ? Number(m[1]) : null, unit: m ? m[2] : null };
}

const rowRegion = async (row) => ((await row.locator("span.room-region").textContent()) ?? "").trim();

/** Geo: the room list shows the host's flag and the distance from the viewer to the room's server, in the viewer's unit. */
async function geoRoomList(s) {
  const roomName = uniqueName("geo");
  const host = await s.open("london", { name: uniqueName("lon"), ip: ipIn("192.0.2") });
  await createRoom(host, s.base, roomName, { isPublic: true });

  const ny = await s.open("newyork", { name: uniqueName("nyv"), ip: ipIn("203.0.113") });
  const nyRow = await openRoomList(ny, s.base, roomName);
  const flag = nyRow.locator("img.room-flag");
  const src = (await flag.getAttribute("src")) ?? "";
  check(src.endsWith("flags/de.svg"), `the Frankfurt server's row shows flag "${src}", expected DE (server country, commit 2119017)`);
  const alt = await flag.getAttribute("alt");
  check(alt === "Germany", `flag alt is "${alt}", expected "Germany"`);
  const nyDist = await rowDistance(nyRow);
  check(
    nyDist.unit === "mi" && nyDist.value >= 3000 && nyDist.value <= 4500,
    `New York viewer sees "${nyDist.text}", expected about 3860 mi`,
  );

  const fra = await s.open("frankfurt", { name: uniqueName("fra"), ip: ipIn("198.51.100") });
  const fraDist = await rowDistance(await openRoomList(fra, s.base, roomName));
  check(fraDist.unit === "km" && fraDist.value <= 50, `Frankfurt viewer sees "${fraDist.text}", expected 0-50 km`);

  const unknown = await s.open("unknown", { name: uniqueName("unk") });
  const unkDist = await rowDistance(await openRoomList(unknown, s.base, roomName));
  check(unkDist.text === "", `viewer of unknown location sees "${unkDist.text}", expected nothing`);
  return `DE server-country flag; New York ${nyDist.text}; Frankfurt ${fraDist.text}; unknown "${unkDist.text}"`;
}

/** Regions: a room opened on the New York node is listed on the Frankfurt main server and joins from there. */
async function regionRooms(s) {
  const roomName = uniqueName("nyc");
  const guestName = uniqueName("frg");
  const host = await s.open("nyhost", { name: uniqueName("nyh"), ip: ipIn("203.0.113") });
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  check((await adminRoom(s.base, code)).region === "New York", "the room is not on the New York node"); // main's admin lists every node's rooms

  const guest = await s.open("frguest", { name: guestName, ip: ipIn("198.51.100") });
  const row = await openRoomList(guest, s.base, roomName);
  const region = await rowRegion(row);
  check(region === "New York", `room region is "${region}", expected "New York"`);
  const dist = await rowDistance(row);
  check(
    dist.unit === "km" && dist.value >= 5500 && dist.value <= 7000,
    `Frankfurt viewer sees "${dist.text}" to New York, expected about 6200 km`,
  );
  await row.click();
  await roomTitle(guest.page, roomName).waitFor();
  await playerRow(host.page, guestName).waitFor();
  await startMatch(host, [guest]);
  await waitForPixels(host, "host canvas");
  await waitForPixels(guest, "guest canvas");

  await guest.page.locator(".hud-leave").click();
  await guest.page.locator('ul[aria-label="rooms"]').waitFor();
  await button(guest.page, "Refresh").click();
  const after = roomRow(guest.page, roomName);
  await after.waitFor();
  check((await rowRegion(after)) === "New York", "the main list no longer shows the New York region after the guest left");
  return `hosted on New York, joined from the Frankfurt list at ${dist.text}; guest back on the main list`;
}

/** Regions with an account: a signed-in New Yorker's room lands on the node and the roster shows their level. */
async function regionAccount(s) {
  const name = uniqueName("nyacc");
  const acct = await signedIn(s, "nyacct", name, { ip: ipIn("203.0.113") });
  const code = await createRoom(acct, s.base, uniqueName("acct"), { isPublic: true });
  check((await adminRoom(s.base, code)).region === "New York", "the room is not on the New York node");
  const level = acct.page.locator("li.room-player").filter({ hasText: name }).locator("span.room-level");
  await level.waitFor();
  const text = ((await level.textContent()) ?? "").trim();
  check(text === "Lv 1", `roster shows "${text}" for the signed-in player, expected "Lv 1"`);
  return "room on the New York node; roster shows Lv 1";
}

/** An invite link opened by a signed-in player with no saved guest name joins the room once the account loads. */
async function inviteSignedIn(s) {
  const host = await s.open("ihost", { name: uniqueName("ih") });
  const roomName = uniqueName("inv");
  const code = await createRoom(host, s.base, roomName, { isPublic: false });
  const name = uniqueName("iacc");
  const acct = await s.open("iacct");
  await signUp(acct, s.base, name);
  await joinByInvite(acct, s.base, code, roomName);
  await playerRow(host.page, name).waitFor();
  return "a signed-in player without a saved guest name joined from the invite link";
}

/**
 * The page opens its socket ahead of the click: pointing at Browse rooms opens one, which counts nobody as online, and the
 * click uses it and asks for the rooms without waiting for the welcome. After signing in from an invite's prompt, the
 * socket opened there as a guest is not used: the player joins as the account.
 */
async function socketAhead(s) {
  const online = async () => (await (await fetch(`${s.base}/api/stats`)).json()).online;
  const h = await s.open("ahead", { name: uniqueName("ah") });
  const { page } = h;
  const sockets = [];
  page.on("websocket", (ws) => {
    const told = [];
    sockets.push(told);
    for (const [event, dir] of [["framesent", ">"], ["framereceived", "<"]]) {
      ws.on(event, ({ payload }) => typeof payload === "string" && told.push(`${dir} ${JSON.parse(payload).t}`));
    }
  });
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  await rollDrum(page, "Browse rooms");
  check(sockets.length === 0, "a socket is open before the player points at anything online");
  const before = await online();
  await page.mouse.move(5, 5);
  await drumOption(page, "Browse rooms").hover();
  for (let i = 0; i < 40 && sockets.length === 0; i++) await sleep(50);
  check(sockets.length === 1, `pointing at Browse rooms opened ${sockets.length} sockets`);
  await sleep(1200); // the stats are kept for a second
  check((await online()) === before, "a socket that has not said hello counts as a player online");
  await drumOption(page, "Browse rooms").click();
  await button(page, "New room").waitFor();
  for (let i = 0; i < 40 && !sockets[0].includes("< rooms"); i++) await sleep(50);
  check(sockets.length === 1, `the click opened another socket (${sockets.length})`);
  check(sockets[0].slice(0, 3).join(", ") === "> hello, > list_rooms, < welcome", `the page said: ${sockets[0].join(", ")}`);

  const host = await s.open("ahead-host", { name: uniqueName("ahh") });
  const roomName = uniqueName("ahead");
  const code = await createRoom(host, s.base, roomName, { isPublic: false });
  const name = uniqueName("aacc");
  await signUp(await s.open("ahead-account"), s.base, name);
  const guest = await s.open("ahead-guest");
  await gotoApp(guest.page, `${s.base}/${code}`);
  const prompt = guest.page.getByRole("dialog", { name: /^Join room / });
  await button(prompt, "Sign in").click();
  await guest.page.locator(".account-form").getByLabel("name", { exact: true }).fill(name);
  await guest.page.getByLabel("password", { exact: true }).fill(PASSWORD);
  await button(guest.page, "Sign in").click();
  await roomTitle(guest.page, roomName).waitFor();
  const row = playerRow(host.page, name);
  await row.waitFor();
  check(!/guest/i.test(await row.innerText()), "the player who signed in from the invite is in the room as a guest");
  return "one socket from pointing to the room list, uncounted until its hello; a sign-in from an invite joins as the account";
}

/** Waits until both players of room `code` have their game data on `transport` (`udp`: the data channel). */
async function waitForTransports(s, code, transport) {
  const end = Date.now() + 15_000;
  let transports = [];
  for (;;) {
    transports = (await adminRoom(s.base, code)).players.map((p) => p.transport);
    if (transports.length === 2 && transports.every((t) => t === transport)) return;
    if (Date.now() > end) throw new Error(`transports stayed ${JSON.stringify(transports)}, expected ${transport} for both`);
    await sleep(250);
  }
}

const waitForUdp = (s, code) => waitForTransports(s, code, "udp");

/** WebRTC: with UDP offered, both players' game data moves to the data channel and the match runs. Engines without RTCPeerConnection stay on the WebSocket. */
async function rtcMatch(s) {
  const m = await matchWithGuest(s, { clipboard: false });
  const transport = s.env.browser.webrtc ? "udp" : "ws";
  if (transport === "udp") await waitForUdp(s, m.code);
  else await waitForTransports(s, m.code, "ws");
  await waitForPixels(m.guest, "guest canvas");
  // the start countdown freezes frames; then holding Right moves the guest
  await sleep(4000);
  const before = await probeChanges(m.guest.page);
  await m.guest.page.keyboard.down("ArrowRight");
  await sleep(1000);
  await m.guest.page.keyboard.up("ArrowRight");
  const moved = (await probeChanges(m.guest.page)) - before;
  check(moved > 5, `guest frames barely changed over ${transport} (${moved} changes)`);
  return `both players on ${transport}${transport === "ws" ? " (no RTCPeerConnection in this engine)" : ""}; ${moved} frame changes while holding Right`;
}

/**
 * A guest page stalls for seconds (no animation frames, no acks): over UDP the
 * server resends a snapshot, the restored match must show the same map as before.
 */
async function resyncKeepsMap(s) {
  const m = await matchWithGuest(s, { clipboard: false });
  const { host, guest, code } = m;
  await waitForUdp(s, code);
  await waitForPixels(host, "host canvas");
  await waitForPixels(guest, "guest canvas");
  await sleep(4000); // the start countdown freezes frames
  await waitQuiet(guest.page, 800);
  const before = await guest.page.evaluate(() => window.__e2eProbe.hash);
  const resyncs = () => (s.env.output?.() ?? "").split("\n").filter((l) => l.includes("sending a snapshot") && l.includes(`room=${code}`)).length;
  const start = resyncs();
  for (let round = 1; round <= 2; round++) {
    await guest.page.evaluate(() => {
      const end = performance.now() + 4000;
      while (performance.now() < end) {
        // busy: the page processes no frames and sends no acks
      }
    });
    await sleep(4000);
    await waitQuiet(guest.page, 800);
    const after = await guest.page.evaluate(() => window.__e2eProbe.hash);
    check(after === before, `the map changed after snapshot resync ${round}`);
  }
  const sent = resyncs() - start;
  check(sent >= 2, `the server resent a snapshot ${sent} time(s) to the stalled guest, expected 2`);
  await sleep(3000);
  const more = resyncs() - start - sent;
  check(more === 0, `the guest kept falling behind after it recovered (${more} more snapshots)`);
  return `${sent} snapshot resyncs; map unchanged; no resyncs after recovery`;
}

/**
 * A phone browser without Promise.withResolvers (before Safari 17.4 and Chrome 119): the page used to stay blank. The
 * menu draws, a room opens, a match runs and its confirm dialog answers.
 */
async function olderBrowser(s) {
  const context = await s.env.browser.newContext(phoneOptions(s.env.browser));
  try {
    await context.addInitScript(() => {
      delete Promise.withResolvers;
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await gotoApp(page, s.base);
    await menuName(page).waitFor();
    const h = { page };
    await createRoom(h, s.base, uniqueName("old"), { isPublic: true });
    await button(page, "Start").click();
    await page.getByRole("button", { name: "Play in portrait anyway" }).click();
    await page.locator(".hud-menu-btn").click();
    await page.locator("#hud-menu").getByRole("button", { name: "End match", exact: true }).click();
    const confirm = page.getByRole("alertdialog");
    await confirm.getByRole("button", { name: "End match" }).click();
    await button(page, "Start").waitFor();
    check(errors.length === 0, `page errors: ${errors.join("; ")}`);
    return "menu, room, match and its confirm dialog work without Promise.withResolvers";
  } finally {
    await context.close();
  }
}

/** The training hall opens while the engine's wasm is still downloading: it waits for the engine, then shows the lesson. */
async function trainingSlowEngine(s) {
  const h = await s.open("training slow", { name: uniqueName("tr") });
  const { page } = h;
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/neobox*.wasm", async (route) => {
    await gate;
    await route.continue();
  });
  await page.goto(s.base);
  await menuName(page).waitFor();
  await navTo(page, "Training");
  await page.getByText("Loading the training hall…", { exact: true }).waitFor();
  release();
  await page.locator(".training-text").waitFor();
  // Visible text only: the app keeps hidden notes mounted (a closed panel's text) that are not about the hall.
  check((await page.getByText("could not load", { exact: false }).filter({ visible: true }).count()) === 0, "the hall reported a load failure");
  await button(page, "Leave").click();
  await menuName(page).waitFor();
  return "training opened before the engine; lesson shown once it loaded";
}

/** A room's Choose a map -> Library -> pick: Back then leaves the room, not a dead modal entry. */
async function libraryPickBack(s) {
  const user = await signedIn(s, "picker");
  const maps = await builtinMaps(s.base);
  const name = uniqueName("pb");
  const { page } = user;
  await navTo(page, "Library");
  await page.getByRole("tab", { name: "Mine", exact: true }).or(button(page, "Mine")).first().click();
  await page.getByRole("button", { name: "Upload a map", exact: true }).click();
  await page.getByPlaceholder("Map name", { exact: true }).fill(name);
  await page.getByLabel("map code", { exact: true }).fill(maps[0].code);
  await pressUpload(page);
  await page.locator("ul[aria-label=maps] li").filter({ hasText: name }).waitFor();
  await back(page).click();
  const roomName = uniqueName("pickback");
  await createRoom(user, s.base, roomName, { isPublic: true });
  await button(page, "Change map").click();
  await button(page, "Library").click();
  const picker = page.getByRole("dialog", { name: "Pick a map" });
  await picker.waitFor();
  await picker.getByRole("tab", { name: "Mine", exact: true }).or(picker.getByRole("button", { name: "Mine", exact: true })).first().click();
  await picker.locator(".map-card").filter({ hasText: name }).first().click();
  await page.locator(".room-map-name").filter({ hasText: name }).waitFor();
  await page.goBack();
  await roomTitle(page, roomName).waitFor({ state: "detached" });
  return `picked ${name} from Library in the room; Back left the room`;
}

/**
 * What happens under a held mouse button: text selected with the release outside a dialog leaves it open, and so does a
 * button that moves away; a roster that changes meanwhile keeps the button under the press, also when that press closes
 * another player's menu, with the mouse and with a finger.
 */
async function heldPresses(s) {
  const host = await signedIn(s, "presser");
  const { page } = host;
  const [map] = await builtinMaps(s.base);
  await navTo(page, "Library");
  await page.getByRole("tab", { name: "Mine", exact: true }).click();
  await button(page, "Upload a map").click();
  const form = page.getByRole("dialog", { name: "Upload a map", exact: true });
  const nameField = form.getByPlaceholder("Map name", { exact: true });
  await nameField.fill("half typed name");
  const middle = async (el) => {
    const box = await el.boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  const [x, y] = await middle(nameField);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(20, y, { steps: 5 });
  await page.mouse.up();
  check(await form.isVisible(), "selecting text with the release outside closed the dialog");
  check((await nameField.inputValue()) === "half typed name", "the typed name is gone");
  await form.getByLabel("map code", { exact: true }).fill(map.code);
  await page.mouse.move(...(await middle(button(form, "Upload map"))));
  await page.mouse.down();
  await page.waitForTimeout(600);
  check(await form.locator(".map-preview").isHidden(), "the preview moved the button under the press");
  await page.mouse.up();
  await form.waitFor({ state: "detached" });
  await page.locator("ul[aria-label=maps] li").filter({ hasText: "half typed name" }).waitFor();
  await back(page).click();

  const roomName = uniqueName("press");
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  const names = [uniqueName("pa"), uniqueName("pb")];
  const guests = [];
  for (const name of names) {
    const guest = await s.open(name, { name, phone: guests.length > 0 });
    await joinByInvite(guest, s.base, code, roomName);
    guests.push(guest);
  }
  // the phone taps from the menu of the row below to the row above
  const phone = guests[1].page;
  await button(phone, `Actions for ${names[0]}`).tap();
  await phone.getByRole("menu", { name: `Actions for ${names[0]}`, exact: true }).waitFor();
  await button(phone, `Actions for ${host.userName}`).tap();
  await phone.getByRole("menu", { name: `Actions for ${host.userName}`, exact: true }).waitFor({ timeout: 3000 });
  const actions = (name) => button(page, `Actions for ${name}`);
  const menu = (name) => page.getByRole("menu", { name: `Actions for ${name}`, exact: true });
  // the lower row's menu: it opens downwards and leaves the upper row's button free
  await actions(names[1]).click();
  await menu(names[1]).waitFor();
  await page.mouse.move(...(await middle(actions(names[0]))));
  await page.mouse.down();
  await page.mouse.up();
  await menu(names[0]).waitFor({ timeout: 3000 });
  await page.keyboard.press("Escape");
  await menu(names[0]).waitFor({ state: "detached" });
  await page.mouse.move(...(await middle(actions(names[1]))));
  await page.mouse.down();
  await guests[0].page.locator(".room-team-pick").getByText("Spectate", { exact: true }).click();
  await guests[0].page.getByRole("heading", { name: "Spectating (1)", exact: true }).waitFor();
  await sleep(300);
  await page.mouse.up();
  await menu(names[1]).waitFor({ timeout: 3000 });
  await page.getByRole("heading", { name: "Spectating (1)", exact: true }).waitFor();
  return "dialog kept through a text selection and a moved button; roster menus open through a roster change, by mouse and by finger";
}

/** No WebGL 2: the first game screen gets the dialog, a later one gets a toast instead of a silent empty arena. */
async function rendererGone(s) {
  const h = await s.open("no graphics", { name: uniqueName("ng") });
  const { page } = h;
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      return /webgl/.test(String(type)) ? null : getContext.call(this, type, ...rest);
    };
  });
  await page.goto(s.base);
  await menuName(page).waitFor();
  // the renderer is tried at boot: the dialog covers the menu before any game screen is entered
  const dialog = page.getByRole("dialog", { name: "This browser cannot draw the game", exact: true });
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "Back", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await navTo(page, "Practice");
  await button(page, "Start").click();
  await page.getByText("WebGL 2 is unavailable", { exact: false }).waitFor();
  await button(page, "Leave").click();
  await back(page).click();
  await menuName(page).waitFor();
  return "graphics dialog once; practice entered again says so";
}

export const scenarios = [
  { name: "training slow engine", run: trainingSlowEngine },
  { name: "library pick back", run: libraryPickBack },
  { name: "renderer lost", run: rendererGone },
  { name: "menu", run: menu },
  { name: "drum after a button", run: drumAfterButton },
  { name: "drum ends", run: drumEnds },
  { name: "drum rows", run: drumRows },
  { name: "drum fast wheel", run: drumFastWheel, serial: true },
  { name: "drum fast wheel under load", run: (s) => drumFastWheel(s, { load: true }), serial: true },
  { name: "drum ignores an unarmed pad", run: drumIgnoresUnarmedPad },
  { name: "drum enter on load", run: drumEnterOnLoad },
  { name: "settings back stays", run: settingsBackStays },
  { name: "escape goes back", run: escapeGoesBack },
  { name: "room settings", run: roomSettingsFromLobby },
  { name: "pinned parts hold still", run: pinnedPartsHoldStill },
  { name: "game view fills window", run: gameViewFillsWindow },
  { name: "quick play shows name", run: quickPlayShowsName },
  { name: "editor keeps map name", run: editorKeepsMapName },
  { name: "quick leave repeat", run: quickLeaveRepeat },
  { name: "settings", run: settings },
  { name: "accessibility prefs", run: accessibilityPrefs },
  { name: "accounts", run: accounts },
  { name: "friends", run: friends },
  { name: "library", run: library },
  { name: "map link", run: mapLink },
  { name: "room lobby", run: roomLobby },
  { name: "room match", run: roomMatch },
  { name: "match menu", run: matchMenu },
  { name: "keyboard focus", run: keyboardFocus },
  { name: "keyboard edges", run: keyboardEdges },
  { name: "keyboard pages", run: keyboardPages },
  { name: "touch cancel", run: touchCancel },
  { name: "reconnect", run: reconnect },
  { name: "reconnect slow engine", run: reconnectSlowEngine },
  { name: "quick play", run: quickPlay },
  { name: "quick play name", run: quickPlayName },
  { name: "levels", run: levels },
  { name: "jukebox", run: jukebox },
  { name: "jukebox in match", run: jukeboxInMatch },
  { name: "jukebox plays on", run: jukeboxPlaysOn },
  { name: "jukebox loops", run: jukeboxLoops },
  { name: "jukebox consent", run: jukeboxConsent },
  ...WIP_VIEWPORTS.map((vp) => ({ name: `wip mark ${vp.label}`, run: (s) => wipMark(s, vp) })),
  { name: "lobby signals", run: lobbySignals },
  { name: "training", run: training },
  { name: "training knockout", run: trainingKnockout, serial: true },
  { name: "training camera", run: trainingCamera, serial: true },
  { name: "opponent stamina", run: opponentStamina },
  { name: "news", run: news },
  { name: "clips", run: clips },
  { name: "clips play whole", run: clipsPlayWhole },
  { name: "clips leave quietly", run: clipsLeaveQuietly },
  { name: "replay", run: replay },
  { name: "practice", run: practice },
  { name: "phone", run: phone },
  { name: "phone older browser", run: olderBrowser },
  { name: "phone landscape touch", run: phoneLandscapeTouch },
  { name: "phone landscape touch jump hold ground", run: touchJumpHoldGround },
  { name: "phone landscape touch jump hold landing", run: touchJumpHoldLanding, serial: true },
  { name: "input latency", run: latency, serial: true },
  { name: "map editor", run: editor },
  { name: "map editor phone", run: editorPhone },
  { name: "map editor panel", run: editorPanel },
  { name: "map editor leave", run: editorLeave },
  { name: "geo room list", run: geoRoomList, topology: geoServer },
  { name: "regions", run: regionRooms, topology: regionServers },
  { name: "regions account", run: regionAccount, topology: regionServers },
  { name: "invite signed in", run: inviteSignedIn },
  { name: "socket ahead", run: socketAhead },
  { name: "webrtc match", run: rtcMatch, topology: rtcServer },
  { name: "resync keeps map", run: resyncKeepsMap, topology: rtcServer, webrtc: true },
  { name: "held presses", run: heldPresses },
  { name: "sounds", run: sounds },
  { name: "sounds in a match", run: matchSounds },
  ...editorScenarios,
  ...editorCanvasScenarios,
  ...matchInvScenarios,
  ...accountsInvScenarios,
  ...roomsInvScenarios,
  ...serverInvScenarios,
  ...transitionScenarios,
  ...steadyScenarios,
  ...mapAspectScenarios,
  ...livenessScenarios,
  ...versionScenarios,
  ...updateScenarios,
];
