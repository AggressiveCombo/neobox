// An update while people play (crates/server/src/handover.rs): the version before goes on until its last room closes, next
// to the new one, behind Caddy with the shipped configuration (deploy/Caddyfile). The "new version" is deployCopy's. Runs on
// Linux with Caddy: `caddy` in PATH, or NEOBOX_CADDY.

import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  adminPost,
  adminRoom,
  answerInvite,
  button,
  CLIENT_DIR,
  createRoom,
  DIST_DIR,
  freePort,
  gotoApp,
  matchWithGuest,
  menuName,
  navTo,
  onCleanup,
  playFromMenu,
  sleep,
  startServer,
  uniqueName,
} from "./lib.mjs";
import { deployCopy, HASHED_FILE } from "./version.mjs";

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};

/** Waits until `ok` returns something truthy, and returns that. */
async function until(what, ok, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await ok();
    if (got) return got;
    if (Date.now() > end) throw new Error(`${what}: not within ${ms / 1000} s`);
    await sleep(100);
  }
}

const CADDY = process.env.NEOBOX_CADDY || "caddy";

/** Why the scenarios cannot run on this machine, if they cannot. */
function missing() {
  if (process.platform !== "linux") return "versions side by side need Linux";
  return spawnSync(CADDY, ["version"]).status === 0 ? undefined : "no caddy (put it in PATH, or name it in NEOBOX_CADDY)";
}

/** The worlds of this run, by base URL. */
const worlds = new Map();

/** The shipped Caddyfile for `port` on this machine and the run directory `run`. */
function caddyfile(port, run) {
  let text = readFileSync(path.join(CLIENT_DIR, "..", "deploy", "Caddyfile"), "utf8");
  for (const [from, to] of [
    ["admin unix//run/caddy/admin.sock", "admin off"],
    ["\nneobox.aggressivecombo.com {", `\nhttp://127.0.0.1:${port} {`],
    ["/run/neobox", run],
  ]) {
    check(text.includes(from), `deploy/Caddyfile has no "${from.trim()}" any more`);
    text = text.replaceAll(from, to);
  }
  return text;
}

/** Caddy with the version of the dist behind it. */
async function updateTopology() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "neobox-update-"));
  onCleanup(() => rmSync(dir, { recursive: true, force: true }));
  for (const sub of ["run", "data", "current"]) mkdirSync(path.join(dir, sub));
  const port = await freePort();
  const run = path.join(dir, "run");
  writeFileSync(path.join(dir, "Caddyfile"), caddyfile(port, run));
  const caddy = spawn(CADDY, ["run", "--config", path.join(dir, "Caddyfile"), "--adapter", "caddyfile"], {
    env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  caddy.stderr.on("data", (chunk) => (log = (log + chunk).slice(-4000)));
  onCleanup(() => caddy.kill());
  const versions = [];
  const base = `http://127.0.0.1:${port}`;
  const world = {
    base,
    dir,
    run,
    versions,
    output: () => [...versions.map((v) => `--- ${v.build}\n${v.output()}`), `--- caddy\n${log}`].join("\n"),
    stop: async () => {
      for (const v of versions) await v.stop();
      caddy.kill();
    },
  };
  worlds.set(base, world);
  await release(world, path.join(DIST_DIR, "client"));
  return world;
}

/** What a release does: the version in `client` becomes the current one and starts. Returns it once it has taken over. */
async function release(world, client) {
  // pages of the versions that still run load their bundles from the new one
  const before = path.join(world.dir, "current", "client");
  if (existsSync(before)) {
    for (const name of readdirSync(before)) {
      if (HASHED_FILE.test(name) && !existsSync(path.join(client, name))) copyFileSync(path.join(before, name), path.join(client, name));
    }
  }
  symlinkSync(client, path.join(world.dir, "next"));
  renameSync(path.join(world.dir, "next"), before);
  const version = await startServer({
    staticDir: client,
    behind: world.base,
    sharedData: path.join(world.dir, "data"),
    extraEnv: { NEOBOX_RUN_DIR: world.run, NEOBOX_CURRENT: path.join(world.dir, "current") },
  });
  world.versions.push(version);
  return version;
}

/** Runs in the page: its newest game socket, so that a test can cut it. */
const KEEP_SOCKET = () => {
  window.WebSocket = class extends window.WebSocket {
    constructor(...args) {
      super(...args);
      window.__socket = this;
    }
  };
};

/**
 * Runs in the page: it draws four times a second. Without a graphics card five games share some 24 frames a second, and
 * a page that opens its canvas waits for all of them, for 20 s and more.
 */
const DRAW_RARELY = () => {
  window.requestAnimationFrame = (draw) => setTimeout(() => draw(performance.now()), 250);
  window.cancelAnimationFrame = (id) => clearTimeout(id);
};

/**
 * Pages of `s` as players have them, with the service worker and `scripts` run in them first, and `sockets` on their
 * handles: every game socket so far with the version it names, whether it closed, and the longest silence on it since
 * `gap` was last set to 0.
 */
function watchSockets(s, ...scripts) {
  const open = s.open.bind(s);
  s.open = async (label, opts) => {
    const h = await open(label, { ...opts, serviceWorkers: "allow", route: false });
    h.sockets = [];
    for (const script of [KEEP_SOCKET, ...scripts]) await h.context.addInitScript(script);
    h.page.on("websocket", (ws) => {
      const url = new URL(ws.url());
      if (url.pathname !== "/ws") return;
      const seen = { build: url.searchParams.get("b"), closed: false, at: Date.now(), gap: 0 };
      h.sockets.push(seen);
      ws.on("framereceived", () => {
        const now = Date.now();
        seen.gap = Math.max(seen.gap, now - seen.at);
        seen.at = now;
      });
      ws.on("close", () => (seen.closed = true));
    });
    return h;
  };
}

/** Long, as up to five game pages draw in software beside each other here. */
const inMatch = (h) => h.page.locator(".hud-leave").waitFor({ state: "visible", timeout: 40_000 });
const buildOf = (h) => h.sockets.at(-1)?.build;

/** Waits until `h` has a game socket to the version `build`. */
const onVersion = (h, build, ms) => until(`${h.label} on the version ${build}`, () => buildOf(h) === build && !h.sockets.at(-1).closed, ms);

/** Waits until `h` shows the page that the address of the site gives now. */
async function onNewestPage(h, base, ms) {
  const newest = await (await fetch(base)).text();
  await until(`${h.label} on the new version's page`, async () => {
    const script = await h.page.evaluate(() => document.querySelector("script[src]")?.getAttribute("src")).catch(() => null);
    return script && newest.includes(script);
  }, ms);
}

/** The names of the players connected to room `code`, as the admin page of the current version shows them. */
const connected = async (base, code) => (await adminRoom(base, code)).players.filter((p) => p.connected).map((p) => p.name).sort();

async function updateMidMatch(s) {
  const world = worlds.get(s.base);
  watchSockets(s, DRAW_RARELY);
  const { host, guest, code, roomName, hostName, guestName } = await matchWithGuest(s, { objectiveLimit: 50 });
  const [first] = world.versions;
  const old = first.build;
  const playing = [host, guest].map((h) => ({ h, count: h.sockets.length, socket: h.sockets.at(-1) }));
  await host.page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 30_000 });
  await sleep(500);
  for (const { socket } of playing) socket.gap = 0;

  const second = await release(world, deployCopy(old));
  check(second.build !== old, "the new version has the build id of the old one");
  // the browser finds the new version by itself within a minute, or when the window gets the focus
  await host.page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await until("the new version's service worker", () => host.page.evaluate((shell) => caches.has(shell), `neobox-shell-${second.build}`));
  await sleep(3_000);
  for (const { h, count, socket } of playing) {
    check(!socket.closed && h.sockets.length === count, `${h.label} lost the connection to the match in the update`);
    check(socket.gap < 1_000, `${h.label} heard nothing from the match for ${socket.gap} ms in the update`);
    check(await h.page.locator(".hud-leave").isVisible(), `${h.label} is no longer in the match after the update`);
    check((await h.page.locator("#update-ready").count()) === 0, `${h.label} is asked to reload in the match`);
  }
  const longest = Math.max(...playing.map((p) => p.socket.gap));

  // a new visitor plays the new version, and opens rooms there
  const fresh = await s.open("fresh", { name: uniqueName("fresh") });
  const newRoom = uniqueName("room");
  const newCode = await createRoom(fresh, s.base, newRoom, { isPublic: true });
  check(buildOf(fresh) === second.build, `a new room is on the version ${buildOf(fresh)}`);

  // the running match is in their list, and takes them in: on its own version's page
  const listed = await s.open("listed", { name: uniqueName("listed") });
  await gotoApp(listed.page, s.base);
  await menuName(listed.page).waitFor();
  await playFromMenu(listed.page, null);
  await onVersion(listed, second.build);
  await listed.page.locator('ul[aria-label="rooms"] li.room-item').filter({ hasText: roomName }).locator("button.room-row").click();
  await inMatch(listed);
  check(buildOf(listed) === old, "a player from the list is not on the version of the match");

  // so does its link, and the name is asked for once
  const lateName = uniqueName("late");
  const late = await s.open("late");
  await gotoApp(late.page, `${s.base}/${code}`);
  await answerInvite(late.page, lateName);
  await inMatch(late);
  check(buildOf(late) === old, "a player from the link is not on the version of the match");
  check(late.page.url() === `${s.base}/${code}`, `the address after the join is ${late.page.url()}`);
  const all = [hostName, guestName, await listed.page.evaluate(() => localStorage.getItem("neobox.name")), lateName].sort();
  const seated = async () => String(await connected(s.base, code)) === String(all);
  await until(`${all} in the room`, seated);

  // a reload and a lost connection lead back to the seat
  await guest.page.reload();
  await inMatch(guest);
  check(buildOf(guest) === old, "a reload left the version of the match");
  await until("the seat after a reload", seated);
  const before = guest.sockets.length;
  await guest.page.evaluate(() => window.__socket.close());
  await until("a new connection", () => guest.sockets.length > before);
  await inMatch(guest);
  check(buildOf(guest) === old, "a new connection left the version of the match");
  await until("the seat after a lost connection", seated);

  // the admin page of the new version reaches the room
  const { id } = (await adminRoom(s.base, code)).players.find((p) => p.name === lateName);
  const kicked = await adminPost(s.base, `/admin/api/rooms/${code}`, { action: "kick", player: id, ban: true });
  check(kicked.status < 300, `kick on the old version: HTTP ${kicked.status} ${kicked.text}`);
  await late.page.locator(".hud-leave").waitFor({ state: "hidden" });

  // whoever leaves is on the new version, and the old one ends with its last room
  check(first.output().includes("taken over"), "the old version does not know that it is retired");
  for (const h of [listed, guest, host]) {
    // the last one's match is over: they leave from the room
    await h.page.locator(".hud-leave").or(button(h.page, "Leave")).first().click();
    await onNewestPage(h, s.base);
  }
  const code0 = await Promise.race([first.exited, sleep(30_000).then(() => "nothing")]);
  check(code0 === 0, `the old version ended with ${code0}, after its last room closed`);
  const left = readdirSync(world.run).filter((name) => name.startsWith(old));
  check(left.length === 0, `the old version left ${left}`);
  check(buildOf(fresh) === second.build && !fresh.sockets.at(-1).closed, "the end of the old version cut a room of the new one");
  check((await adminRoom(s.base, newCode)).players.length === 1, "the new version lost its room");

  // its link says that the room is gone, with no loop between the versions
  await gotoApp(listed.page, `${s.base}/${code}?b=${old}`);
  await listed.page.getByText(code).first().waitFor();
  check(!listed.page.url().includes("?b="), `the address keeps the version: ${listed.page.url()}`);
  // the browser logs the answer that there is no such room
  listed.problems = listed.problems.filter((p) => !p.includes(`/api/rooms/${code}`));
  return `longest silence in the match ${longest} ms; ${all.length} players from 2 versions in it; the old version ended by itself`;
}

/** The browser's Back from the room list keeps the connection. The old version closes it, which must not end a practice. */
async function updateMidPractice(s) {
  const world = worlds.get(s.base);
  watchSockets(s);
  const h = await s.open("alone", { name: uniqueName("alone") });
  const { page } = h;
  await gotoApp(page, s.base);
  await menuName(page).waitFor();
  await playFromMenu(page, null);
  await onVersion(h, world.versions[0].build);
  // Back while the list is still loading gives up the connection
  await page.locator("button:enabled", { hasText: "Refresh" }).waitFor();
  await page.goBack();
  await menuName(page).waitFor();
  await navTo(page, "Practice");
  await page.locator(".offline-list .offline-choice").first().click();
  await button(page, "Start").click();
  const playing = page.locator(".offline.playing");
  await playing.waitFor();
  check(!h.sockets.at(-1).closed, "practice has no idle connection any more: this scenario tests nothing");

  await release(world, deployCopy(world.versions[0].build));
  await until("the old version closes the idle connection", () => h.sockets.at(-1).closed);
  await sleep(2_000);
  check(await playing.isVisible(), "the update ended the practice");
  await button(page, "Leave").click();
  await page.locator(".page-back").or(button(page, "Back")).first().click();
  // the menu reloads itself, but no page younger than half a minute does
  await onNewestPage(h, s.base, 45_000);
  await menuName(page).waitFor();
  return "the practice went on; the menu opened the new version";
}

const skip = missing();

export const updateScenarios = [
  { name: "update while a match runs", run: updateMidMatch, topology: updateTopology, skip },
  { name: "update in practice", run: updateMidPractice, topology: updateTopology, skip },
];
