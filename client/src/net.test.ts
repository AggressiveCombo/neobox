// Run: bun test client/src/net.test.ts
import { beforeEach, expect, test } from "bun:test";
import { browserKey, Net, type NetStatus } from "./net";

/** A socket the test opens and reads by hand. */
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  binaryType = "blob";
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { reason: string; wasClean: boolean }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: unknown[] = [];
  constructor(readonly url: string) {}
  send(data: unknown): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = FakeSocket.CLOSED;
  }
}

/** The fake clock (performance.now) and the liveness interval, which the test fires itself. */
let clock = 0;
let fire: (() => void) | null = null;
let socket: FakeSocket | null = null;

beforeEach(() => {
  clock = 0;
  fire = null;
  socket = null;
  Object.defineProperty(globalThis, "performance", { value: { now: () => clock }, configurable: true });
  Object.assign(globalThis, {
    WebSocket: class extends FakeSocket {
      constructor(url: string) {
        super(url);
        socket = this;
      }
    },
    window: {
      addEventListener() {},
      setInterval: (fn: () => void) => {
        fire = fn;
        return 1;
      },
      clearInterval() {
        fire = null;
      },
    },
  });
});

/** A connected socket, opened at t=0. `at(t)` runs the liveness tick at time t. */
function link() {
  const statuses: NetStatus[] = [];
  const net = new Net({
    onMessage() {},
    onBinary() {},
    onStatus: (status) => statuses.push(status),
  });
  net.connect("ws://test/ws");
  const ws = socket as FakeSocket;
  ws.readyState = FakeSocket.OPEN;
  ws.onopen?.();
  return {
    statuses,
    at(t: number) {
      clock = t;
      fire?.();
    },
  };
}

test("a page stall shorter than the silence limit does not drop a healthy socket", () => {
  // the tab's ticks run every 250 ms, then the page stalls for 1.49 s: the server's pong is queued behind the stall,
  // so the socket looks silent for 2.74 s on the first tick after it
  const l = link();
  for (let t = 250; t <= 1250; t += 250) l.at(t);
  l.at(2740);
  expect(l.statuses).not.toContain("closed");
  // a real silence after the stall still drops the socket: 2.5 s from the last frame the page could have seen
  for (let t = 2990; t <= 3740; t += 250) l.at(t);
  expect(l.statuses.at(-1)).toBe("closed");
});

test("a socket silent for the full limit is dropped", () => {
  const l = link();
  for (let t = 250; t <= 2500; t += 250) l.at(t);
  expect(l.statuses.at(-1)).toBe("closed");
});

test("a background tab throttled to one tick a minute is not dropped when it runs again", () => {
  const l = link();
  l.at(60_000);
  expect(l.statuses).not.toContain("closed");
});

/** A connected socket with an open data channel, opened at t=0. */
function channel() {
  const dc = {
    readyState: "open",
    sent: 0,
    onopen: null as (() => void) | null,
    onmessage: null as ((ev: { data: unknown }) => void) | null,
    send: () => void dc.sent++,
    close: () => void (dc.readyState = "closed"),
  };
  Object.assign(globalThis, {
    RTCPeerConnection: class {
      createDataChannel = () => dc;
      createOffer = () => new Promise(() => {});
      close() {}
    },
  });
  const net = new Net({ onMessage() {}, onBinary() {}, onStatus() {} });
  net.connect("ws://test/ws");
  const ws = socket as FakeSocket;
  ws.readyState = FakeSocket.OPEN;
  ws.onopen?.();
  ws.onmessage?.({ data: JSON.stringify({ t: "welcome", version: 1, server: "test", rtc: true, region: "" }) });
  dc.onopen?.();
  const tick = new Uint8Array([0x81]).buffer;
  return {
    net,
    /** The server's tick arrives at time `t` over the channel, the socket or both. */
    tick(t: number, ...ways: ("udp" | "ws")[]) {
      clock = t;
      for (const way of ways) (way === "udp" ? dc : ws).onmessage?.({ data: tick });
    },
    /** Sends one frame at time `t` and says over what it went. */
    send(t: number): string {
      clock = t;
      const before = [dc.sent, ws.sent.length];
      net.sendBinary(new Uint8Array([1]));
      return [dc.sent > before[0] && "udp", ws.sent.length > before[1] && "ws"].filter(Boolean).join("+");
    },
  };
}

test("game data goes over the socket as well while the data channel is quiet, and only then", () => {
  const c = channel();
  c.tick(1000, "udp");
  expect(c.send(1010)).toBe("udp");
  expect(c.send(1200)).toBe("udp+ws");
  // the channel is back
  c.tick(1210, "udp");
  expect(c.send(1220)).toBe("udp");
  // it brings the server's ticks, but the server hears nothing on it and uses the socket too
  c.tick(1300, "udp", "ws");
  expect(c.send(1310)).toBe("udp+ws");
  c.tick(1780, "udp");
  c.tick(1880, "udp");
  expect(c.send(1890)).toBe("udp");
});

test("a data channel that stays silent while the socket brings every tick is given up", () => {
  const c = channel();
  c.tick(1000, "udp");
  for (let t = 1033; t < 3900; t += 33) c.tick(t, "ws");
  expect(c.net.transport).toBe("udp");
  for (let t = 3900; t < 4200; t += 33) c.tick(t, "ws");
  expect(c.net.transport).toBe("ws");
});

test("the first ticks of a match, which come over the socket, do not cost the data channel after a long lobby", () => {
  const c = channel();
  c.tick(1000, "ws");
  // that match ended at once; the next one starts a minute later
  c.tick(61_000, "ws");
  c.tick(61_033, "ws");
  c.tick(61_066, "udp");
  expect(c.net.transport).toBe("udp");
});

test("the browser key is 128 random bits that stay the same where nothing can be stored", () => {
  const key = browserKey();
  expect(key).toMatch(/^[0-9a-f]{32}$/);
  expect(browserKey()).toBe(key);
});
