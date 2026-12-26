// Liveness: a link that goes silent while its socket stays open shows the reconnect banner within about 3 s,
// and the match resumes when the link returns. A slow but live link shows no banner.
// The blackhole and slow-link cases route each page's socket through Playwright's relay (every engine), so the
// relay can drop traffic both ways. The offline case cuts the real socket on chromium (CDP emulation, no routing); the
// other engines hold the socket silent through the relay while context.setOffline is on, since setOffline leaves an open socket live.

import { adminPost, button, createRoom, joinByInvite, matchWithGuest, menuName, playFromMenu, setContextOffline, sleep, uniqueName } from "./lib.mjs";

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};

/** The reconnect banner element. */
const BANNER = ".reconnect-banner";
/**
 * The banner budget, from the client's liveness constants (client/src/net.ts). The silence limit counts from the last
 * inbound frame, which arrived no later than the hole, so the banner shows at SILENT_MS plus one watch tick. The second
 * tick absorbs one late tick under load; RENDER_MS covers the paint after the DOM change.
 */
const SILENT_MS = 2_500;
const LIVE_TICK_MS = 250;
const RENDER_MS = 500;
const BANNER_MS = SILENT_MS + 2 * LIVE_TICK_MS + RENDER_MS;
/** The browser's own refused reconnect while the emulated network is offline. */
const OFFLINE_CONSOLE_RE = /console error: .*net::ERR_INTERNET_DISCONNECTED/;
/** How long the blackhole holds: past the server's own 10 s silence limit, so the server drops its side too. */
const HOLD_MS = 12_000;
/** How long the match takes to resume once the link is back: the reconnect plus the resume handshake. */
const RECOVER_MS = 15_000;
function pipe(deliver, link, open) {
  const items = [];
  let timer = null;
  const pump = () => {
    clearTimeout(timer);
    timer = null;
    while (items.length && items[0].at <= Date.now()) {
      const { fn } = items.shift();
      if (!link.hole && open()) {
        try {
          fn();
        } catch {}
      }
    }
    if (items.length) timer = setTimeout(pump, Math.max(0, items[0].at - Date.now()));
  };
  return (msg) => {
    if (link.hole) return;
    const c = link.cond;
    const delay = c ? c.rtt / 2 + Math.random() * c.jitter + (Math.random() < c.loss ? c.rtt + 200 : 0) : 0;
    const last = items.length ? items[items.length - 1].at : 0;
    items.push({ at: Math.max(Date.now() + delay, last), fn: () => deliver(msg) });
    pump();
  };
}

/** The relay for one page's socket. A socket opened while the link is down is refused. */
function relay(link) {
  return (ws) => {
    if (link.hole) {
      ws.close();
      return;
    }
    const server = ws.connectToServer();
    const pageOpen = { v: true };
    const serverOpen = { v: true };
    const up = pipe((m) => server.send(m), link, () => serverOpen.v);
    const down = pipe((m) => ws.send(m), link, () => pageOpen.v);
    ws.onMessage((m) => up(m));
    server.onMessage((m) => down(m));
    // a close does not cross a dead link either: the far side only learns of it when the link returns
    ws.onClose(() => {
      pageOpen.v = false;
      if (!link.hole) server.close();
    });
    server.onClose(() => {
      serverOpen.v = false;
      if (!link.hole) ws.close();
    });
  };
}

/**
 * The page's own clock stamps the first moment the reconnect banner is visible. It is read from a DOM mutation (no
 * timer), so a loaded host or a slow CDP round trip cannot add to the measured time.
 */
const BANNER_WATCH = () => {
  window.__bannerAt = null;
  const mark = () => {
    if (window.__bannerAt !== null) return;
    const b = document.querySelector(".reconnect-banner");
    if (b && !b.hidden) window.__bannerAt = Date.now();
  };
  new MutationObserver(mark).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden"] });
};

/** Milliseconds from `since` (Node's clock, the same clock as the page's) to the first moment the banner showed. */
async function bannerMs(h, since) {
  const at = await h.page.evaluate(() => window.__bannerAt);
  check(typeof at === "number", "the banner never showed");
  return at - since;
}

/**
 * Page-side record for the offline case: every socket close with its time and code. A close from the browser's own
 * network failure (1006) before the banner would mean the socket was not the liveness path's to abandon; `abandon()`
 * closes with 1000.
 */
const SPY = () => {
  const Real = window.WebSocket;
  window.__closes = [];
  window.WebSocket = class extends Real {
    constructor(...args) {
      super(...args);
      this.addEventListener("close", (e) => window.__closes.push({ t: Date.now(), code: e.code }));
    }
  };
};

/**
 * Each page of the scenario gets a link. `route` puts the page's socket through the relay; the close spy is always on,
 * so the offline case checks closes on every engine.
 */
export function linked(s, { route = true } = {}) {
  const openOrig = s.open.bind(s);
  s.open = async (label, opts) => {
    const h = await openOrig(label, opts);
    h.link = { hole: false, cond: null };
    await h.context.addInitScript(BANNER_WATCH);
    await h.context.addInitScript(SPY);
    if (route) await h.page.routeWebSocket(/.*/, relay(h.link));
    return h;
  };
  return s;
}

async function blackhole(s) {
  const { host } = await matchWithGuest(s, { clipboard: false });
  const banner = host.page.locator(BANNER);
  const holeAt = Date.now();
  host.link.hole = true;
  await banner.waitFor({ state: "visible", timeout: BANNER_MS + 6_000 });
  const shownMs = await bannerMs(host, holeAt);
  check(shownMs <= BANNER_MS, `banner after ${shownMs} ms of silence (budget ${BANNER_MS} ms)`);
  check(await host.page.locator(".hud-leave").isVisible(), "the match left the screen as soon as its connection was lost");
  await sleep(Math.max(0, HOLD_MS - (Date.now() - holeAt)));
  check(await banner.isVisible(), "the banner hid while the link was still down");
  check(await host.page.locator(".room-dock-status").isVisible(), "a match that does not come back never gave way to the lobby");
  host.link.hole = false;
  const back = Date.now();
  await banner.waitFor({ state: "hidden", timeout: RECOVER_MS });
  const recoverMs = Date.now() - back;
  await host.page.locator(".hud-leave").waitFor({ state: "visible", timeout: RECOVER_MS });
  return `banner ${shownMs} ms after the link went silent; match back ${recoverMs} ms after the link returned`;
}

/** The match ends while a player's link is down: they come back to the lobby, not to the match's last picture. */
async function overMeanwhile(s) {
  const { host, guest, code } = await matchWithGuest(s, { clipboard: false });
  const banner = guest.page.locator(BANNER);
  guest.link.hole = true;
  await banner.waitFor({ state: "visible", timeout: BANNER_MS + 6_000 });
  const ended = await adminPost(s.base, `/admin/api/rooms/${code}`, { action: "end_match" });
  check(ended.status < 300, `end_match: HTTP ${ended.status}`);
  await host.page.locator(".room-dock").waitFor({ state: "visible" });
  guest.link.hole = false;
  await banner.waitFor({ state: "hidden", timeout: RECOVER_MS });
  await guest.page.locator(".room-dock").waitFor({ state: "visible" });
  await sleep(1_000);
  check((await guest.page.locator(".hud-leave").count()) === 0, "the ended match is still on screen");
  return "back in the lobby of a match that ended meanwhile";
}

async function slowLink(s) {
  const { host, guest } = await matchWithGuest(s, { clipboard: false });
  // 150 ms RTT, 50 ms jitter, 2% stalls of rtt+200 ms: the netcode's own impaired profile
  const cond = { rtt: 150, jitter: 50, loss: 0.02 };
  host.link.cond = cond;
  guest.link.cond = cond;
  const banner = host.page.locator(BANNER);
  const until = Date.now() + 8_000;
  while (Date.now() < until) {
    check(!(await banner.isVisible()), "the banner showed on a slow but live link");
    await sleep(250);
  }
  await host.page.locator(".hud-leave").waitFor({ state: "visible" });
  return "150 ms RTT, 50 ms jitter, 2% stalls: no banner over 8 s";
}

/**
 * Cuts and restores the link. Chromium uses CDP network emulation, which also cuts the open socket and refuses new ones.
 * The other engines' context.setOffline leaves an open WebSocket live (measured: no banner), so there the page's socket
 * is held silent and refused by the relay while the context is offline, as blackhole does, plus the offline flag.
 */
async function linkSetter(s, host) {
  if (s.env.browser.browserType().name() === "chromium") {
    const cdp = await host.context.newCDPSession(host.page);
    return (offline) =>
      cdp.send("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  }
  return async (offline) => {
    host.link.hole = offline;
    await setContextOffline(host.context, offline);
  };
}

async function offlineLink(s) {
  const { host } = await matchWithGuest(s, { clipboard: false });
  const banner = host.page.locator(BANNER);
  const setOffline = await linkSetter(s, host);
  const t0 = Date.now();
  await setOffline(true);
  await banner.waitFor({ state: "visible", timeout: BANNER_MS + 6_000 });
  const shownMs = await bannerMs(host, t0);
  check(shownMs <= BANNER_MS, `banner after ${shownMs} ms offline (budget ${BANNER_MS} ms)`);
  const { closes, bannerAt } = await host.page.evaluate(() => ({ closes: window.__closes, bannerAt: window.__bannerAt }));
  const early = closes.filter((c) => c.t < bannerAt);
  check(
    early.every((c) => c.code === 1000),
    `the browser closed the socket before liveness did (close codes ${early.map((c) => c.code).join(",")})`,
  );
  await sleep(Math.max(0, 4_000 - (Date.now() - t0)));
  check(await banner.isVisible(), "the banner hid while offline");
  await setOffline(false);
  const back = Date.now();
  await banner.waitFor({ state: "hidden", timeout: RECOVER_MS });
  const recoverMs = Date.now() - back;
  await host.page.locator(".hud-leave").waitFor({ state: "visible", timeout: RECOVER_MS });
  // Chromium logs each refused request and reconnect attempt on the cut link (sockets and fetches) as a console error while offline: expected, not a page fault.
  for (let i = host.problems.length - 1; i >= 0; i--) {
    if (OFFLINE_CONSOLE_RE.test(host.problems[i])) host.problems.splice(i, 1);
  }
  return `banner ${shownMs} ms after going offline (${early.length} liveness close before it); match back ${recoverMs} ms after online`;
}

/** A drop while Create room is open: the modal closes with a "Connection lost." toast, and the typed name is there again after reconnecting. */
async function dropClosesCreateRoom(s) {
  const h = await s.open("drop");
  const page = h.page;
  await page.goto(s.base);
  await menuName(page).waitFor();
  await playFromMenu(page, null);
  await button(page, "New room").click();
  const name = page.getByRole("textbox", { name: "Room name", exact: true });
  await name.waitFor();
  await name.fill("Drop draft");
  h.link.hole = true;
  await page.locator(".toast-error", { hasText: "Connection lost." }).waitFor({ timeout: BANNER_MS + 6_000 });
  await name.waitFor({ state: "hidden", timeout: 5_000 });
  h.link.hole = false;
  await playFromMenu(page, null);
  await button(page, "New room").click();
  const again = page.getByRole("textbox", { name: "Room name", exact: true });
  await again.waitFor();
  check((await again.inputValue()) === "Drop draft", "the typed room name did not survive the drop");
  return "the drop closed Create room with a Connection lost toast; the typed name is still there when Create room reopens";
}

/**
 * A screen reader reads a live region again whenever it is written, changed or not. In a lobby, through a dropped
 * link, no region is rewritten with the text it already holds.
 */
async function liveRegions(s) {
  const roomName = uniqueName("room");
  const host = await s.open("host", { name: uniqueName("host") });
  const code = await createRoom(host, s.base, roomName, { isPublic: true });
  const guest = await s.open("guest", { name: uniqueName("guest") });
  await joinByInvite(guest, s.base, code, roomName);
  const { page } = guest;
  await page.evaluate(() => {
    const LIVE = '[aria-live]:not([aria-live="off"]), [role="status"], [role="alert"], [role="log"]';
    const said = new Map([...document.querySelectorAll(LIVE)].map((el) => [el, el.textContent]));
    window.__repeats = [];
    new MutationObserver((records) => {
      const touched = new Set();
      for (const { target } of records) {
        const region = (target instanceof Element ? target : target.parentElement)?.closest(LIVE);
        if (region) touched.add(region);
      }
      for (const region of touched) {
        const text = region.textContent;
        if (text !== "" && said.get(region) === text && !region.closest("[hidden]")) window.__repeats.push(`${region.className}: ${text}`);
        said.set(region, text);
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  // Pings arrive every second or so and re-render the room.
  await sleep(3000);
  const setOffline = await linkSetter(s, guest);
  await setOffline(true);
  await page.locator(BANNER).waitFor({ state: "visible", timeout: BANNER_MS + 6_000 });
  await sleep(4000);
  const repeats = await page.evaluate(() => window.__repeats);
  await setOffline(false);
  await page.locator(BANNER).waitFor({ state: "hidden", timeout: RECOVER_MS });
  for (let i = guest.problems.length - 1; i >= 0; i--) {
    if (OFFLINE_CONSOLE_RE.test(guest.problems[i])) guest.problems.splice(i, 1);
  }
  check(repeats.length === 0, `${repeats.length} repeated announcements, first: ${repeats.slice(0, 3).join(" | ")}`);
  return "no live region repeats itself in a lobby or while reconnecting";
}

export const livenessScenarios = [
  { name: "live regions", run: (s) => liveRegions(linked(s, { route: s.env.browser.browserType().name() !== "chromium" })) },
  { name: "liveness blackhole", run: (s) => blackhole(linked(s)), serial: true },
  { name: "liveness match over meanwhile", run: (s) => overMeanwhile(linked(s)), serial: true },
  { name: "liveness slow link", run: (s) => slowLink(linked(s)) },
  { name: "liveness offline", run: (s) => offlineLink(linked(s, { route: s.env.browser.browserType().name() !== "chromium" })), serial: true },
  { name: "liveness drop closes create room", run: (s) => dropClosesCreateRoom(linked(s)) },
];
