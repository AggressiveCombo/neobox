// Doctor (/doctor): what this browser and device do that can change how the game plays: how it draws (WebGPU, the
// WebGL 2 fallback, software rendering), how game data travels (WebRTC or the WebSocket fallback), the distance to
// the server, the display's frame rate, storage and sound. Copy report puts the lines on the clipboard for a bug report.

import type { AppCtx, ScreenFactory } from "../../ctx";
import { prefs } from "../../prefs";
import { gpuApi } from "../../render/webgpu";
import { buildId } from "../../version";
import { h } from "../dom";
import { icon } from "../icons";
import { loading, page, pageHead } from "../kit";
import "./info.css";

type Level = "ok" | "note" | "warn";

interface Finding {
  label: string;
  value: string;
  level: Level;
  /** What it means for play; empty when there is nothing to say. */
  note: string;
}

const SOFTWARE_GPU = /swiftshader|llvmpipe|softpipe|software|basic render/i;
/** Round trips to the server above this are far enough to feel. */
const FAR_MS = 150;

async function graphics(): Promise<Finding> {
  let kind = document.documentElement.dataset.renderer;
  if (kind === undefined) {
    const adapter = await gpuApi()?.requestAdapter().catch(() => null);
    kind = adapter ? "webgpu" : document.createElement("canvas").getContext("webgl2") ? "webgl2" : "none";
  }
  if (kind === "webgpu") return { label: "Graphics", value: "WebGPU", level: "ok", note: "" };
  if (kind === "webgl2") {
    return {
      label: "Graphics",
      value: "WebGL 2 (fallback)",
      level: "note",
      note: "WebGPU is not available in this browser, so the game draws with WebGL 2. The picture is the same.",
    };
  }
  return {
    label: "Graphics",
    value: "Unavailable",
    level: "warn",
    note: "This browser cannot draw the game. Update it, or turn on hardware acceleration in its settings.",
  };
}

function gpuName(): Finding | null {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) return null;
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  if (SOFTWARE_GPU.test(name)) {
    return {
      label: "Graphics card",
      value: `Software (${name})`,
      level: "warn",
      note: "The browser draws without a graphics card, using processor time the game also needs. Turn on hardware acceleration in the browser's settings and restart it.",
    };
  }
  return { label: "Graphics card", value: name, level: "ok", note: "" };
}

function connection(ctx: AppCtx): Finding {
  if (typeof RTCPeerConnection === "undefined") {
    return {
      label: "Game data",
      value: "WebSocket (fallback)",
      level: "warn",
      note: "This browser has no WebRTC, so game data goes over WebSocket, which stutters more when the network drops packets.",
    };
  }
  const s = ctx.store.state;
  if (s.room === null || s.connection !== "open") {
    return { label: "Game data", value: "WebRTC available", level: "ok", note: "What a match uses is shown here while you are in a room." };
  }
  if (s.stats.transport === "udp") return { label: "Game data", value: "WebRTC (UDP)", level: "ok", note: "" };
  return {
    label: "Game data",
    value: "WebSocket (fallback)",
    level: "warn",
    note: "WebRTC could not connect, often because of a firewall, VPN or network setting. Game data goes over WebSocket, which stutters more when the network drops packets.",
  };
}

async function latency(): Promise<Finding> {
  if (!navigator.onLine) return { label: "Server", value: "Offline", level: "warn", note: "This device has no network connection." };
  let best = Infinity;
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    try {
      const res = await fetch("/api/stats", { cache: "no-store" });
      await res.arrayBuffer();
      if (res.ok) best = Math.min(best, performance.now() - t);
    } catch {
      // counted as no answer
    }
  }
  if (best === Infinity) return { label: "Server", value: "No answer", level: "warn", note: "The server did not answer. See Server status in About." };
  const ms = Math.round(best);
  const value = `${ms} ms round trip`;
  if (ms > FAR_MS) {
    return { label: "Server", value, level: "warn", note: "The server is far away or the network is slow: your moves reach other players later." };
  }
  return { label: "Server", value, level: "ok", note: "" };
}

/** Frames the display shows a second: the median gap between animation frames over 1.5 s. The median ignores the
 *  stalls of a page still loading, which an average over the same time counts as a slow display. */
function frameRate(): Promise<Finding> {
  const { promise, resolve } = Promise.withResolvers<Finding>();
  const gaps: number[] = [];
  let start = 0;
  let last = 0;
  const step = (t: number): void => {
    if (start === 0) start = t;
    else gaps.push(t - last);
    last = t;
    if (t - start < 1500) {
      requestAnimationFrame(step);
      return;
    }
    gaps.sort((a, b) => a - b);
    const hz = Math.round(1000 / gaps[gaps.length >> 1]);
    const value = `${hz} Hz`;
    resolve(
      hz < 50
        ? {
            label: "Frame rate",
            value,
            level: "warn",
            note: "Fewer than 50 frames a second, so movement looks choppy. Battery saver, a busy device or a window in the background can cause this.",
          }
        : { label: "Frame rate", value, level: "ok", note: "" },
    );
  };
  requestAnimationFrame(step);
  return promise;
}

function renderScale(): Finding {
  const pct = Math.round(prefs.value.renderScale * 100);
  if (pct === 100) return { label: "Render scale", value: "100%", level: "ok", note: "" };
  return { label: "Render scale", value: `${pct}%`, level: "note", note: "The picture is softer but cheaper to draw. Change it in Settings, Display." };
}

function storage(): Finding {
  try {
    const key = "storage-check";
    window.localStorage.setItem(key, "1");
    const ok = window.localStorage.getItem(key) === "1";
    window.localStorage.removeItem(key);
    if (ok) return { label: "Storage", value: "Working", level: "ok", note: "" };
  } catch {
    // blocked, below
  }
  return { label: "Storage", value: "Blocked", level: "warn", note: "Settings, your name and sign-in last only until the page closes." };
}

function sound(): Finding {
  return typeof AudioContext === "undefined"
    ? { label: "Sound", value: "Unavailable", level: "warn", note: "This browser cannot play the game's sound." }
    : { label: "Sound", value: "Available", level: "ok", note: "" };
}

function device(): Finding {
  const cores = navigator.hardwareConcurrency;
  const parts = [
    cores ? `${cores} processor threads` : "",
    `${window.innerWidth} x ${window.innerHeight} window`,
    `${window.devicePixelRatio} pixel ratio`,
  ];
  return { label: "Device", value: parts.filter(Boolean).join(", "), level: "ok", note: "" };
}

function version(): Finding {
  return { label: "Version", value: `${buildId ? buildId.slice(0, 12) : "development"}, ${navigator.userAgent}`, level: "ok", note: "" };
}

async function examine(ctx: AppCtx): Promise<Finding[]> {
  const [gfx, server, fps] = await Promise.all([graphics(), latency(), frameRate()]);
  const card = gpuName();
  return [gfx, ...(card ? [card] : []), connection(ctx), server, fps, renderScale(), storage(), sound(), device(), version()];
}

const LEVEL_ICON = { ok: "circle-check", note: "info", warn: "triangle-alert" } as const;

function row(f: Finding): HTMLElement {
  return h(
    "li",
    { class: `doctor-row is-${f.level}` },
    h("span", { class: "doctor-icon", "aria-hidden": "true" }, icon(LEVEL_ICON[f.level], 20)),
    h("span", { class: "doctor-label" }, f.label),
    h("span", { class: "doctor-value" }, f.value),
    f.note ? h("p", { class: "doctor-note" }, f.note) : null,
  );
}

function report(findings: Finding[]): string {
  return findings.map((f) => `${f.label}: ${f.value}${f.note ? ` (${f.note})` : ""}`).join("\n");
}

export const doctorScreen: ScreenFactory = (ctx) => {
  const head = pageHead({ title: "Doctor", back: () => ctx.store.set({ screen: "about" }) });
  const summary = h("p", { class: "info-lead" }, "What this browser and device do that can change how neobox plays.");
  const list = h("ul", { class: "doctor-list", "aria-live": "polite" }, loading("Checking this device…"));
  let findings: Finding[] = [];
  let run = 0;
  const copyBtn = h(
    "button",
    {
      type: "button",
      disabled: true,
      onclick: () =>
        navigator.clipboard.writeText(report(findings)).then(
          () => ctx.toast("Report copied.", "info"),
          () => ctx.toast("The browser did not allow copying.", "error"),
        ),
    },
    icon("copy", 18),
    "Copy report",
  );
  const againBtn = h("button", { type: "button", disabled: true, onclick: () => void check() }, icon("refresh-cw", 18), "Check again");

  async function check(): Promise<void> {
    const mine = ++run;
    copyBtn.disabled = true;
    againBtn.disabled = true;
    list.replaceChildren(loading("Checking this device…"));
    const found = await examine(ctx);
    if (mine !== run) return;
    findings = found;
    list.replaceChildren(...found.map(row));
    const warnings = found.filter((f) => f.level === "warn").length;
    summary.textContent =
      warnings === 0 ? "Nothing here should hold the game back." : `${warnings} ${warnings === 1 ? "thing" : "things"} here can make the game worse; each says what to do.`;
    copyBtn.disabled = false;
    againBtn.disabled = false;
  }

  const el = page("about", head, h("section", { class: "doc" }, summary, list, h("div", { class: "info-actions" }, againBtn, copyBtn)));
  void check();

  return {
    el,
    update() {},
    destroy() {
      run++;
      el.remove();
    },
  };
};
