// UDP stall instrument: a match whose WebRTC data channel stops delivering while the WebSocket stays healthy.
//
// The browser reaches the server's UDP port through a relay in this process, which can drop every datagram (a blackout)
// for a while. ICE rides that out, but SCTP retries on a timer that doubles up to a minute, so a channel can stay
// silent long after the network is back. The game must move to the WebSocket instead of freezing.
//
// Cases (chromium; the guest is measured, from the engine's confirmed ticks):
//   blackout.<ms>   the relay drops everything for <ms>; `stall.longest.ms` is the longest time without a new
//                   confirmed tick from the blackout's start until 25 s after it. Limit: STALL_LIMIT_MS.
//   blackout.stays  UDP never comes back: the match plays on over the WebSocket.
//
// Usage: cd client && QA_OUT=<dir> node qa/udpstall.mjs --dist <dist>
import dgram from "node:dgram";
import os from "node:os";
import { launchEngine, matchWithGuest, sleep, startServer, adminRoom, Scenario, runCleanups } from "../e2e/lib.mjs";

/** A stall is seen after 0.5 s plus two round trips; the rest is one frame, one tick and a busy test host. */
const STALL_LIMIT_MS = 1600;
const WATCH_MS = 25_000;

const lan = Object.values(os.networkInterfaces()).flat().find((i) => i.family === "IPv4" && !i.internal)?.address ?? "127.0.0.1";

const bind = (port, host) =>
  new Promise((resolve, reject) => {
    const s = dgram.createSocket("udp4");
    s.once("error", reject);
    s.bind(port, host, () => resolve(s));
  });

/** A bindable UDP port on `host` (Windows reserves ranges, so one is tried before it is used). */
async function openPort(host) {
  for (let i = 0; i < 200; i++) {
    try {
      return await bind(20000 + Math.floor(Math.random() * 40000), host);
    } catch {
      // reserved or taken
    }
  }
  throw new Error("no UDP port");
}

/** Relays datagrams between browsers and `target`; `cut` drops them all. One upstream socket per browser address. */
async function relay(targetPort) {
  const front = await openPort(lan);
  const peers = new Map();
  const state = { port: front.address().port, cut: false, dropped: 0, passed: 0, close: () => { front.close(); for (const p of peers.values()) p.close(); } };
  front.on("message", async (msg, from) => {
    const key = `${from.address}:${from.port}`;
    let up = peers.get(key);
    if (!up) {
      up = dgram.createSocket("udp4");
      peers.set(key, up);
      up.on("message", (m) => {
        if (state.cut) state.dropped++;
        else front.send(m, from.port, from.address);
      });
    }
    if (state.cut) state.dropped++;
    else {
      state.passed++;
      up.send(msg, targetPort, lan);
    }
  });
  return state;
}

/** Longest time (ms) without a new confirmed tick on the guest while `during` runs. */
async function longestStall(page, during) {
  await page.evaluate(() => {
    const w = { tick: 0, at: performance.now(), longest: 0, on: true };
    window.__stall = w;
    // the confirmed tick: the shown tick runs ahead on prediction for up to 3 s of silence
    const step = () => {
      if (!w.on) return;
      const now = performance.now();
      // frame header words (client/src/frame.ts): 14 the newest tick, 28 how many of them are predicted
      const fb = window.__qaNet.engine?.framebuffer();
      const tick = fb ? fb.u32[14] - Math.round(fb.f32[28]) : 0;
      if (tick > w.tick) {
        w.longest = Math.max(w.longest, now - w.at);
        w.tick = tick;
        w.at = now;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  await during();
  return page.evaluate(() => {
    const w = window.__stall;
    w.on = false;
    return { longest: Math.max(w.longest, performance.now() - w.at), tick: w.tick };
  });
}

async function run(browser, name, blackoutMs) {
  const probe = await openPort(lan);
  const target = probe.address().port;
  probe.close();
  const link = await relay(target);
  const server = await startServer({ extraEnv: { NEOBOX_RTC_BIND: `${lan}:${target}`, NEOBOX_RTC_PUBLIC: `${lan}:${link.port}` } });
  const s = new Scenario(name, { browser, base: server.base, output: server.output, nodeBase: null });
  try {
    const m = await matchWithGuest(s, { clipboard: false, objectiveLimit: 99 });
    const transports = async () => (await adminRoom(server.base, m.code)).players.map((p) => p.transport).join(",");
    for (let i = 0; i < 60 && (await transports()) !== "udp,udp"; i++) await sleep(250);
    if ((await transports()) !== "udp,udp") throw new Error(`no UDP before the blackout: ${await transports()}`);
    await sleep(5000);
    const r = await longestStall(m.guest.page, async () => {
      link.cut = true;
      await sleep(Math.min(blackoutMs, WATCH_MS));
      if (blackoutMs < WATCH_MS) link.cut = false;
      await sleep(Math.max(0, WATCH_MS - Math.min(blackoutMs, WATCH_MS)));
    });
    const stall = Math.round(r.longest);
    if (!(r.tick > 0)) throw new Error("no confirmed tick was read");
    const snapshots = server.output().split("\n").filter((l) => /sending a snapshot/.test(l)).length;
    const pass = stall <= STALL_LIMIT_MS;
    console.log(`${pass ? "ok  " : "FAIL"} ${name}: longest stall ${stall} ms (limit ${STALL_LIMIT_MS}), snapshots ${snapshots}, transports after ${await transports()}, dropped ${link.dropped}`);
    return pass;
  } finally {
    await s.close();
    await server.stop();
    link.close();
  }
}

const browser = await launchEngine("chromium");
let ok = true;
for (const [name, ms] of [["blackout.1500", 1500], ["blackout.4000", 4000], ["blackout.stays", Infinity]]) {
  try {
    ok = (await run(browser, name, ms)) && ok;
  } catch (err) {
    ok = false;
    console.log(`FAIL ${name}: ${err.message}`);
  }
}
await runCleanups();
process.exit(ok ? 0 : 1);
