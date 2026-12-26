// Transport: JSON text frames over the WebSocket for control; binary frames for
// gameplay, sent over an optional unreliable WebRTC data channel when available.

import type { ClientMsg, ServerMsg } from "./protocol";
import { checkServerMsg } from "./frame-check";
import { local } from "./storage";
import { BROWSER_KEY } from "./storage-keys";

export type NetStatus = "connecting" | "open" | "closed";
/** Active gameplay transport: "udp" = WebRTC data channel, "ws" = WebSocket. */
export type Transport = "udp" | "ws";

/** What a closed socket means to the player: status line, toast ("" = none), whether to resume. */
export interface CloseNotice {
  label: string;
  text: string;
  reconnect: boolean;
  /** The server refused this client's build (close reason "outdated"): the version prompt says so. */
  outdated?: boolean;
}

/**
 * This browser's key for `hello`: 128 random bits as 32 hex digits, made once and kept in localStorage, or for this
 * page only where storage refuses it. A room knows a guest's seat by it, so it is never shown to other players.
 */
export function browserKey(): string {
  let key = local.getItem(BROWSER_KEY);
  if (key === null) {
    key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    local.setItem(BROWSER_KEY, key);
  }
  return key;
}

/** Map the close reason the server sends (see `hub::close`) to a notice. */
export function closeNotice(reason: string, wasClean: boolean): CloseNotice {
  switch (reason) {
    // the kick, ban, idle or connection-limit message already told the player why
    case "kicked":
    case "banned":
    case "idle":
    case "too_many":
      return { label: "", text: "", reconnect: false };
    case "replaced":
      return { label: "Opened in another window", text: "This game opened in another window.", reconnect: false };
    case "flood":
      return { label: "Sending too fast", text: "Disconnected: sending messages too fast.", reconnect: false };
    case "too_big":
      return { label: "Message too large", text: "Disconnected: a message was too large.", reconnect: false };
    case "shutdown":
      return { label: "Server restarting", text: "The server is restarting.", reconnect: true };
    case "outdated":
      return { label: "", text: "", reconnect: false, outdated: true };
    default:
      return wasClean
        ? { label: "", text: "", reconnect: true }
        : { label: "Connection lost", text: "Connection lost.", reconnect: true };
  }
}

export interface NetHandlers {
  onMessage(msg: ServerMsg): void;
  /** `receivedAt`: the message event's time (on the `performance.now` clock), before any queueing on this thread. */
  onBinary(data: Uint8Array, receivedAt: number): void;
  /** `unexpected`: the socket closed without close() being called (network drop or server close). */
  onStatus(status: NetStatus, notice?: CloseNotice, unexpected?: boolean): void;
}

interface Rtc {
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
}

/** Delay before retrying WebRTC after a failure while the WebSocket stays open. */
const RTC_RETRY_MS = 15_000;
/** Delay before a new data channel after the server found the old one stalled; it doubles with every stall in a row. */
const RTC_STALL_RETRY_MS = 5_000;
const RTC_STALL_RETRY_MAX_MS = 60_000;
/** A channel that worked this long before it stalled starts the doubling afresh. */
const RTC_HEALTHY_MS = 60_000;
/** The server sends every tick, so a data channel quiet for this long has lost several in a row: we send both ways from then on. */
const RTC_QUIET_MS = 120;
/** How long we go on sending both ways after the server last did. */
const RTC_BOTH_MS = 500;
/** Game data that comes over the WebSocket alone for this long: the data channel has stopped delivering. */
const RTC_DEAD_MS = 3_000;
/** Max time to wait for ICE gathering before sending the offer with candidates gathered so far. */
const GATHER_TIMEOUT_MS = 3_000;
/** Grace period before tearing down a temporarily disconnected ICE/peer connection. */
const ICE_DISCONNECT_GRACE_MS = 6_000;
/** Liveness is checked every LIVE_TICK_MS (the browser never shows us a dead TCP link on its own): worst case the banner shows SILENT_MS + one tick after the last frame. */
const LIVE_TICK_MS = 250;
/** Silence before a ping goes out: a quiet link is tested, not assumed alive. */
const PING_AFTER_MS = 1_000;
/** Silence after which the socket is abandoned and reconnected: the banner shows about this long after the link dies. */
const SILENT_MS = 2_500;
/** A probe (the network changed) leaves this much of the silence limit to run out. */
const PROBE_GRACE_MS = 1_500;
/** How long a socket opened ahead (`warm`) waits for its connect(). */
const SPARE_MS = 20_000;
/** A socket still connecting after this long is abandoned. */
const CONNECT_MS = 8_000;
/** Tags of the app-level ping and its pong (crates/net protocol.rs). */
const C_PING = 2;
const S_BATCH = 0x81;
const S_PONG = 0x82;
/** Close code of a deliberate leave (tab closed, navigated away, or the player disconnected): the server removes a lobby seat at once on it (crates/server conn.rs LEAVE_CODE). Any other close holds the seat for a reconnect. */
const PAGE_LEAVE_CODE = 4000;

export class Net {
  private ws: WebSocket | null = null;
  /** A socket opened ahead (`warm`), until connect() takes it or its time is up. */
  private spare: { ws: WebSocket; url: string; timer: number } | null = null;
  private rtc: Rtc | null = null;
  private rtcEnabled = false;
  private rtcRetryAt = 0;
  /** Stalls in a row, and when the current channel opened. */
  private rtcStalls = 0;
  private rtcOpenedAt = 0;
  /** When the data channel last brought something, and since when the server's ticks have come over the socket instead. */
  private rtcHeard = 0;
  private socketTicksSince: number | null = null;
  /** Until then game data goes out over the socket as well. */
  private bothUntil = 0;
  private rtcRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private watch: number | null = null;
  private lastInbound = 0;
  private lastTick = 0;
  private connectStarted = 0;
  private lastPing = Number.NEGATIVE_INFINITY;
  /** Client times of our pings still unanswered: their pongs are liveness only, never the engine's. */
  private pings: number[] = [];
  status: NetStatus = "closed";

  constructor(private readonly handlers: NetHandlers) {
    // The page goes away with its socket open: close it as a page leave (the server removes a lobby seat at once,
    // holds an in-match seat briefly for a reload). No status is set. A bfcache freeze keeps the socket.
    window.addEventListener("pagehide", (ev) => {
      if (!ev.persisted) this.leavePage();
    });
  }

  /** Drop the socket without a status change: the page is unloading. */
  private leavePage(): void {
    this.dropSpare();
    const ws = this.ws;
    if (ws === null) return;
    this.ws = null;
    this.stopWatch();
    this.dropRtc();
    if (ws.readyState <= WebSocket.OPEN) ws.close(PAGE_LEAVE_CODE, "bye");
  }

  get transport(): Transport {
    return this.rtc?.dc.readyState === "open" ? "udp" : "ws";
  }

  /**
   * Opens a socket to `url` ahead of a connect() that is likely to come: that one then need not wait for the handshakes,
   * three round trips to the server. Asked again, it keeps the socket for longer.
   */
  warm(url: string): void {
    const spare = this.spare;
    // one that failed or was refused is not tried again before its time is up
    if (spare?.url === url && spare.ws.readyState > WebSocket.OPEN) return;
    const ws = this.takeSpare(url) ?? new WebSocket(url);
    this.spare = { ws, url, timer: window.setTimeout(() => this.dropSpare(), SPARE_MS) };
  }

  /** The socket opened ahead, if it goes to `url` and is still good. */
  private takeSpare(url: string): WebSocket | null {
    const spare = this.spare;
    if (spare === null) return null;
    if (spare.url !== url || spare.ws.readyState > WebSocket.OPEN) {
      this.dropSpare();
      return null;
    }
    clearTimeout(spare.timer);
    this.spare = null;
    return spare.ws;
  }

  /** Closes the socket opened ahead: it is no longer wanted, or was opened as somebody else (the cookie of its request counts). */
  dropSpare(): void {
    if (this.spare === null) return;
    clearTimeout(this.spare.timer);
    this.spare.ws.close();
    this.spare = null;
  }

  connect(url: string): void {
    this.close();
    // Fresh connection (including regional redirects and reconnects) gets an immediate WebRTC attempt.
    this.rtcRetryAt = 0;
    this.rtcEnabled = false;
    const ws = this.takeSpare(url) ?? new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.setStatus("connecting");
    const now = performance.now();
    this.lastInbound = now;
    this.lastTick = now;
    this.connectStarted = now;
    this.pings = [];
    this.lastPing = Number.NEGATIVE_INFINITY;
    this.watch = window.setInterval(() => this.tick(ws), LIVE_TICK_MS);
    const opened = (): void => {
      if (this.ws === ws) {
        this.lastInbound = performance.now();
        this.setStatus("open");
      }
    };
    ws.onopen = opened;
    // Opened ahead, its open event is over. The caller hears of it as of any other: after this call.
    if (ws.readyState === WebSocket.OPEN) queueMicrotask(opened);
    ws.onmessage = (ev: MessageEvent<unknown>) => {
      if (this.ws !== ws) return;
      this.lastInbound = performance.now();
      if (typeof ev.data === "string") {
        const msg = parseServerMsg(ev.data);
        if (msg === null) return;
        if (msg.t === "welcome") {
          this.rtcEnabled = msg.rtc;
          this.startRtc(msg.rtc);
        }
        if (msg.t === "rtc_answer") {
          this.applyAnswer(msg.sdp);
          return;
        }
        if (msg.t === "error" && msg.code.startsWith("rtc_")) {
          if (msg.code === "rtc_stalled") this.rtcStalled();
          // WebRTC is optional: stay on the WebSocket and retry later without bothering the player
          this.dropRtc(true);
          return;
        }
        this.handlers.onMessage(msg);
      } else if (ev.data instanceof ArrayBuffer) {
        const data = new Uint8Array(ev.data);
        if (data[0] === S_BATCH && this.transport === "udp") this.socketTick();
        this.inBinary(data, ev.timeStamp);
      }
    };
    ws.onclose = (ev: CloseEvent) => {
      if (this.ws !== ws) return;
      this.stopWatch();
      this.ws = null;
      this.dropRtc();
      this.setStatus("closed", closeNotice(ev.reason, ev.wasClean), true);
    };
    ws.onerror = () => {
      // onclose follows; it carries the reason.
    };
  }

  send(msg: ClientMsg): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /**
   * Send a binary frame over the data channel if open, else the WebSocket; over both while the channel is quiet or the
   * server uses both. What arrives twice counts once. Both copy synchronously.
   */
  sendBinary(data: Uint8Array): void {
    if (data.byteLength === 0) return;
    const dc = this.rtc?.dc;
    if (dc?.readyState === "open") {
      dc.send(data as Uint8Array<ArrayBuffer>); // WASM memory is never SharedArrayBuffer
      const now = performance.now();
      if (now >= this.bothUntil && now - this.rtcHeard <= RTC_QUIET_MS) return;
    }
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(data as Uint8Array<ArrayBuffer>); // WASM memory is never SharedArrayBuffer
    }
  }

  /** The server sent a tick over the socket although the data channel is open: it hears nothing from us there, or has not switched yet. */
  private socketTick(): void {
    const now = performance.now();
    // after a pause (another match, a page that was busy) the count of time starts afresh
    if (this.socketTicksSince === null || now >= this.bothUntil) this.socketTicksSince = now;
    this.bothUntil = now + RTC_BOTH_MS;
    if (now - this.socketTicksSince <= RTC_DEAD_MS) return;
    this.rtcStalled();
    this.dropRtc(true);
  }

  close(): void {
    const ws = this.ws;
    this.stopWatch();
    this.ws = null;
    this.dropRtc();
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close(PAGE_LEAVE_CODE, "bye");
    if (this.status !== "closed") this.setStatus("closed");
  }

  /** The network may have changed (window online or offline): check the socket now, not after the silence limit. */
  probe(): void {
    const ws = this.ws;
    if (ws === null || ws.readyState !== WebSocket.OPEN) return;
    this.lastInbound = Math.min(this.lastInbound, performance.now() - (SILENT_MS - PROBE_GRACE_MS));
    this.watchTick(ws);
  }

  /** Begin the WebRTC offer after `welcome`; silently does nothing when unsupported or rate-limited. */
  private startRtc(enabled: boolean): void {
    if (!enabled || typeof RTCPeerConnection === "undefined") return;
    if (this.ws === null || this.ws.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    if (now < this.rtcRetryAt || this.rtc) return;
    this.clearRtcRetry();
    this.rtcRetryAt = now + RTC_RETRY_MS;
    let rtc: Rtc | null = null;
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      const dc = pc.createDataChannel("g", { ordered: false, maxRetransmits: 0 });
      dc.binaryType = "arraybuffer";
      rtc = { pc, dc, disconnectTimer: null };
      const cur = rtc;
      this.rtc = cur;
      const clearDisconnectGrace = (): void => {
        if (cur.disconnectTimer !== null) {
          clearTimeout(cur.disconnectTimer);
          cur.disconnectTimer = null;
        }
      };
      const scheduleDisconnectGrace = (): void => {
        if (cur.disconnectTimer !== null) return;
        cur.disconnectTimer = setTimeout(() => {
          cur.disconnectTimer = null;
          if (this.rtc === cur && (pc.connectionState === "disconnected" || pc.iceConnectionState === "disconnected")) {
            this.dropRtc(true);
          }
        }, ICE_DISCONNECT_GRACE_MS);
      };
      dc.onopen = () => {
        if (this.rtc !== cur) return;
        this.rtcOpenedAt = this.rtcHeard = performance.now();
        this.socketTicksSince = null;
        clearDisconnectGrace();
      };
      dc.onmessage = (ev: MessageEvent<unknown>) => {
        if (this.rtc !== cur || !(ev.data instanceof ArrayBuffer)) return;
        this.rtcHeard = performance.now();
        this.socketTicksSince = null;
        this.inBinary(new Uint8Array(ev.data), ev.timeStamp);
      };
      dc.onclose = () => {
        if (this.rtc === cur) this.dropRtc(true);
      };
      dc.onerror = () => {
        if (this.rtc === cur) this.dropRtc(true);
      };
      const checkState = (): void => {
        if (this.rtc !== cur) return;
        const cState = pc.connectionState;
        const iState = pc.iceConnectionState;
        if (cState === "failed" || cState === "closed" || iState === "failed" || iState === "closed") {
          this.dropRtc(true);
        } else if (cState === "disconnected" || iState === "disconnected") {
          scheduleDisconnectGrace();
        } else if (cState === "connected" || iState === "connected" || iState === "completed") {
          clearDisconnectGrace();
        }
      };
      pc.onconnectionstatechange = checkState;
      pc.oniceconnectionstatechange = checkState;
      // The offer goes out once gathering finishes (or after GATHER_TIMEOUT_MS if a virtual interface stalls):
      // candidates are not trickled, and Firefox puts none in the local description until gathered.
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .then(() => whenGathered(pc, GATHER_TIMEOUT_MS))
        .then(() => {
          if (this.rtc === cur && pc.localDescription) this.send({ t: "rtc_offer", sdp: pc.localDescription.sdp });
        })
        .catch(() => {
          if (this.rtc === cur) this.dropRtc(true);
        });
    } catch {
      if (rtc) rtc.pc.close();
      this.rtc = null;
      this.scheduleRtcRetry();
    }
  }

  private applyAnswer(sdp: string): void {
    const cur = this.rtc;
    if (!cur) return;
    try {
      cur.pc.setRemoteDescription({ type: "answer", sdp }).catch(() => {
        if (this.rtc === cur) this.dropRtc(true);
      });
    } catch {
      if (this.rtc === cur) this.dropRtc(true);
    }
  }

  /** The server confirmed nothing over the channel for a while: the next offer waits, longer after each stall in a row. */
  private rtcStalled(): void {
    const now = performance.now();
    this.rtcStalls = now - this.rtcOpenedAt >= RTC_HEALTHY_MS ? 1 : this.rtcStalls + 1;
    this.rtcRetryAt = now + Math.min(RTC_STALL_RETRY_MS * 2 ** (this.rtcStalls - 1), RTC_STALL_RETRY_MAX_MS);
  }

  private clearRtcRetry(): void {
    if (this.rtcRetryTimer !== null) {
      clearTimeout(this.rtcRetryTimer);
      this.rtcRetryTimer = null;
    }
  }

  private scheduleRtcRetry(): void {
    if (!this.rtcEnabled || this.ws === null || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.rtcRetryTimer !== null) return;
    const delay = Math.max(250, this.rtcRetryAt - performance.now());
    this.rtcRetryTimer = setTimeout(() => {
      this.rtcRetryTimer = null;
      this.startRtc(this.rtcEnabled);
    }, delay);
  }

  /** Tear down the data channel; gameplay falls back to the WebSocket. */
  private dropRtc(retry = false): void {
    if (!retry) this.clearRtcRetry();
    const cur = this.rtc;
    if (cur) {
      this.rtc = null;
      if (cur.disconnectTimer !== null) {
        clearTimeout(cur.disconnectTimer);
        cur.disconnectTimer = null;
      }
      cur.dc.onopen = null;
      cur.dc.onmessage = null;
      cur.dc.onclose = null;
      cur.dc.onerror = null;
      cur.pc.onconnectionstatechange = null;
      cur.pc.oniceconnectionstatechange = null;
      cur.dc.close();
      cur.pc.close();
    }
    if (retry) this.scheduleRtcRetry();
  }

  /** One liveness tick of `ws`. A tick later than its interval means the page stalled (a busy main thread, throttled
   * timers), and a frame that arrived meanwhile may still be queued behind that stall: the stall is not the network's
   * silence, so only the lateness past the interval is taken back. */
  private tick(ws: WebSocket): void {
    const now = performance.now();
    const late = now - this.lastTick - LIVE_TICK_MS;
    if (late > 0) {
      this.lastInbound = Math.min(now, this.lastInbound + late);
      this.connectStarted = Math.min(now, this.connectStarted + late);
    }
    this.watchTick(ws);
  }

  /** One liveness check of `ws`: the connect deadline, the silence limit, and a ping on a quiet link. */
  private watchTick(ws: WebSocket): void {
    if (this.ws !== ws) {
      this.stopWatch();
      return;
    }
    const now = performance.now();
    this.lastTick = now;
    if (ws.readyState === WebSocket.CONNECTING) {
      if (now - this.connectStarted > CONNECT_MS) this.abandon(ws);
      return;
    }
    const silent = now - this.lastInbound;
    if (silent >= SILENT_MS) {
      this.abandon(ws);
    } else if (ws.readyState === WebSocket.OPEN && silent >= PING_AFTER_MS && now - this.lastPing >= PING_AFTER_MS) {
      this.lastPing = now;
      this.pings = [...this.pings.slice(-7), now];
      const frame = new Uint8Array(9);
      frame[0] = C_PING;
      new DataView(frame.buffer).setFloat64(1, now, true);
      ws.send(frame);
    }
  }

  /** A binary frame from the server, over the socket or the data channel. A pong to one of our pings stops here. */
  private inBinary(data: Uint8Array, receivedAt: number): void {
    this.lastInbound = performance.now();
    if (data.byteLength >= 9 && data[0] === S_PONG) {
      const sent = new DataView(data.buffer, data.byteOffset, data.byteLength).getFloat64(1, true);
      const i = this.pings.indexOf(sent);
      if (i >= 0) {
        this.pings = this.pings.slice(i + 1);
        return;
      }
    }
    this.handlers.onBinary(data, receivedAt);
  }

  /** Give up on a socket gone quiet: its close handshake may never finish, so its handlers go and the reconnect starts now. */
  private abandon(ws: WebSocket): void {
    this.stopWatch();
    this.ws = null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    if (ws.readyState <= WebSocket.OPEN) ws.close(1000, "bye");
    this.dropRtc();
    this.setStatus("closed", closeNotice("", false), true);
  }

  private stopWatch(): void {
    if (this.watch === null) return;
    window.clearInterval(this.watch);
    this.watch = null;
  }

  private setStatus(status: NetStatus, notice?: CloseNotice, unexpected = false): void {
    this.status = status;
    this.handlers.onStatus(status, notice, unexpected);
  }
}

/** Resolves once the connection has gathered all its candidates, or after `timeoutMs` so a stalled interface cannot hang offer setup. */
function whenGathered(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = (): void => {
    clearTimeout(timer);
    pc.removeEventListener("icegatheringstatechange", onChange);
    resolve();
  };
  const onChange = (): void => {
    if (pc.iceGatheringState === "complete") done();
  };
  const timer = setTimeout(done, timeoutMs);
  pc.addEventListener("icegatheringstatechange", onChange);
  return promise;
}

/** Parse one text frame: JSON whose fields the handlers read are checked (see frame-check.ts). */
function parseServerMsg(text: string): ServerMsg | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || !("t" in value) || typeof value.t !== "string") return null;
  return checkServerMsg(value);
}
