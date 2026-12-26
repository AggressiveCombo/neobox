"use strict";
// Match the player's saved neobox theme, font and text size (same origin); "system" leaves it to prefers-color-scheme.
try {
  const p = JSON.parse(localStorage.getItem("neobox.prefs") || "null") ?? {};
  const root = document.documentElement;
  if (p.theme === "dark" || p.theme === "light") root.dataset.theme = p.theme;
  if (p.readableFont) root.dataset.font = "readable";
  if (p.textScale >= 1 && p.textScale <= 1.5) root.style.setProperty("--text-scale", String(p.textScale));
} catch {
  // storage unavailable or malformed: follow the system
}

const $ = (s) => document.querySelector(s);
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const hex6 = (n) => "#" + ((n >>> 0) & 0xffffff).toString(16).padStart(6, "0");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const modeNames = ["Kills", "Lives", "Rounds", "Team rounds", "Endless teams", "Lives teams", "Endless"];
const modeName = (m) => modeNames[m] ?? "Mode " + m;
const teamMode = (m) => m >= 3 && m <= 5;
const teamNames = ["Spectator", "Playing", "Red", "Blue"];
const levelRank = { TRACE: 0, DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };
const maskText = (m) => ["←", "→", "↑", "↓", "X", "Z", "C", "V"].filter((_, i) => m & (1 << i)).join(" ") || "none";
const fmtRate = (n) => n >= 1048576 ? (n / 1048576).toFixed(1) + " MB/s" : n >= 1024 ? (n / 1024).toFixed(1) + " kB/s" : n + " B/s";
const fmtSize = (n) => n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : n >= 1024 ? (n / 1024).toFixed(1) + " kB" : n + " B";
const fmtSpan = (s) => { s = Math.max(0, Math.floor(s)); const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60; return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : m ? `${m} min ${s % 60} s` : `${s} s`; };
const fmtClock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const fmtStep = (us) => (us >= 1000 ? (us / 1000).toFixed(1) + " ms" : Math.round(us) + " µs");
const stepTone = (us) => (us > 25000 ? "bad" : us > 12000 ? "warn" : "");

// ---- times: relative on screen, exact in the title ----
const toMs = (v) => (typeof v === "number" ? v * 1000 : Date.parse(v));
function rel(ms) {
  const s = (Date.now() - ms) / 1000, a = Math.abs(s);
  if (a < 45) return "just now";
  const [n, unit] = a < 3570 ? [Math.max(1, Math.round(a / 60)), "minute"] : a < 86400 ? [Math.round(a / 3600), "hour"] : [Math.round(a / 86400), "day"];
  if (unit === "day" && n >= 7) return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return s > 0 ? `${plural(n, unit)} ago` : `in ${plural(n, unit)}`;
}
function timeEl(v) {
  const ms = toMs(v);
  if (Number.isNaN(ms)) return h("span", {}, String(v));
  return h("time", { dateTime: new Date(ms).toISOString(), title: new Date(ms).toLocaleString(), "data-rel": "" }, rel(ms));
}
const timeHtml = (v) => timeEl(v).outerHTML;
setInterval(() => {
  for (const t of document.querySelectorAll("time[data-rel]")) setText(t, rel(Date.parse(t.dateTime)));
}, 15000);

// ---- DOM ----
/** A new element: `props` become properties (or attributes), strings among `kids` become text. */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids.filter((k) => k !== null && k !== undefined && k !== false && k !== ""));
  return el;
}
const button = (label, onclick, className = "") => h("button", { type: "button", className, onclick }, label);
const msgLine = () => h("p", { className: "msg", role: "status" });
const chip = (label, tone = "") => h("span", { className: "chip " + tone }, label);
const chipHtml = (label, tone = "") => `<span class="chip ${tone}">${esc(label)}</span>`;
function setText(el, text) {
  text = String(text);
  if (el.textContent !== text) el.textContent = text;
}
function setHtml(el, html) {
  if (el.dataset.html === html) return;
  el.dataset.html = html;
  el.innerHTML = html;
}
/** Writes what happened next to where it happened. */
function say(el, text, bad = false) {
  setText(el, text);
  el.classList.toggle("bad", bad);
}

// ---- server ----
async function api(path, body) {
  const r = await fetch(path, body === undefined ? { credentials: "same-origin" } : {
    method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (r.status === 401) { showLogin(); throw new Error("Your session ended. Log in again."); }
  return r;
}
/** The server's words for what went wrong, as a sentence. */
async function errorText(r) {
  const body = await r.text().catch(() => "");
  let text = body;
  try { text = JSON.parse(body).error || body; } catch { /* plain text */ }
  text = (text || "HTTP " + r.status).trim().replace(/\.$/, "");
  return text[0].toUpperCase() + text.slice(1) + ".";
}
async function getJson(path) {
  const r = await api(path);
  if (!r.ok) throw new Error(await errorText(r));
  return r.json();
}
/** POSTs; resolves to the error to show, or null. */
async function send(path, body = {}) {
  const r = await api(path, body);
  return r.ok ? null : errorText(r);
}
/** POSTs and writes `done` or `failed` into `el`; true when it worked. */
async function act(el, path, body, done, failed) {
  say(el, "");
  let error;
  try { error = await send(path, body); } catch (e) { error = e.message; }
  say(el, error ? `${failed} ${error}` : done, !!error);
  return !error;
}

/** Sends a notification to `to`, `{ account }` by id or `{ name }`, and writes what happened into `el`; true when it arrived. */
async function notify(el, to, body, done) {
  say(el, "");
  let error;
  try {
    const r = await api("/admin/api/notifications", { ...to, body });
    const gone = to.name ? `No account is called ${to.name}.` : "That account no longer exists.";
    error = r.ok ? null : r.status === 404 ? gone : "Not sent. " + (await errorText(r));
  } catch (e) {
    error = "Not sent. " + e.message;
  }
  say(el, error ?? done, !!error);
  return !error;
}

// ---- the page's own questions (no native dialogs) ----
const askDialog = $("#ask");
/**
 * A question with optional `fields`. `run(values)` does the work and returns an error to show in the dialog, or nothing.
 * Resolves true when done, false when cancelled.
 */
function ask({ title, note = "", action, danger = false, fields = [], run }) {
  setText($("#asktitle"), title);
  setText($("#asknote"), note);
  $("#asknote").hidden = !note;
  say($("#askerr"), "", true);
  const inputs = fields.map((f) => {
    const input = f.type === "textarea"
      ? h("textarea", { rows: 4 })
      : h("input", { type: f.type ?? "text" });
    if (f.type === "checkbox") return input;
    input.value = f.value ?? "";
    if (f.maxlength) input.maxLength = f.maxlength;
    if (f.placeholder) input.placeholder = f.placeholder;
    input.autocomplete = f.type === "password" ? "new-password" : "off";
    return input;
  });
  $("#askfields").replaceChildren(...fields.map((f, i) => (f.type === "checkbox"
    ? h("label", { className: "check" }, inputs[i], f.label)
    : h("label", { className: "field" }, f.label, inputs[i], f.hint ? h("span", { className: "hint" }, f.hint) : null))));
  $("#askfields").hidden = fields.length === 0;
  const ok = $("#askok");
  ok.textContent = action;
  ok.className = danger ? "danger" : "primary";
  ok.disabled = false;
  askDialog.showModal();
  // with nothing to type the focus starts on the safe choice: Enter on a checkbox would submit
  (inputs.find((input) => input.type !== "checkbox") ?? $("#askcancel")).focus();
  return new Promise((resolve) => {
    let done = false;
    askDialog.onclose = () => resolve(done);
    $("#askform").onsubmit = async (e) => {
      e.preventDefault();
      const values = {};
      for (const [i, f] of fields.entries()) {
        const value = f.type === "checkbox" ? inputs[i].checked : f.type === "password" ? inputs[i].value : inputs[i].value.trim();
        const problem = f.required && !value ? f.required : f.check?.(value);
        if (problem) { say($("#askerr"), problem, true); inputs[i].focus(); return; }
        values[f.name] = value;
      }
      ok.disabled = true;
      let error;
      try { error = await run(values); } catch (err) { error = err.message; }
      if (error) { say($("#askerr"), error, true); ok.disabled = false; return; }
      done = true;
      askDialog.close();
    };
  });
}
$("#askcancel").onclick = () => askDialog.close();

// Every removal, rejection and rename says why; the player gets the reason in a notification.
const NOTICE = "The player gets this reason in a notification, with how to appeal.";
// the player's statement of reasons says whether a notice from outside the game led to it
const REPORTED = { name: "reported", label: "Someone reported it to us outside the game", type: "checkbox" };
function askReason({ title, action, note = NOTICE, name, danger = true, run }) {
  return ask({
    title, action, note, danger, run,
    fields: [
      ...(name === undefined ? [] : [{ name: "name", label: "New name", value: name, maxlength: 15, required: "Write the new name." }]),
      { name: "reason", label: "Reason", type: "textarea", maxlength: 500, required: "Write a reason." },
      REPORTED,
    ],
  });
}

// ---- sections ----
const views = {
  overview: { title: "Overview", enter: () => { loadOverview(); if (lastState) renderNow(lastState); } },
  reports: { title: "Reports", enter: () => loadReports(true) },
  maps: { title: "Map approvals", enter: () => refreshMaps() },
  feedback: { title: "Feedback", enter: () => loadFeedback(true) },
  rooms: { title: "Rooms", enter: () => lastState && renderRooms() },
  accounts: { title: "Accounts", enter: () => loadAccounts() },
  bans: { title: "Bans", enter: () => loadSanctions() },
  library: { title: "Map library", enter: () => refreshLibrary() },
  clips: { title: "Clips", enter: () => loadClips(true) },
  health: { title: "Health", enter: () => lastState && renderHealth(lastState) },
  logs: { title: "Logs", enter: () => drawLogs() },
};
let view = "overview";
function showView(focus) {
  const name = location.hash.slice(1);
  view = Object.hasOwn(views, name) ? name : "overview";
  for (const el of document.querySelectorAll(".view[data-view]")) el.hidden = el.dataset.view !== view;
  for (const a of $("#nav").querySelectorAll("a")) {
    if (a.getAttribute("href") === "#" + view) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  setMenu(false);
  document.title = `${views[view].title} · neobox admin`;
  clearNotes();
  views[view].enter();
  if (focus) {
    window.scrollTo(0, 0);
    $(`.view[data-view="${view}"] h1`).focus({ preventScroll: true });
  }
}
window.addEventListener("hashchange", () => { if (!$("#app").hidden) showView(true); });

function setMenu(open) {
  $("#app").classList.toggle("nav-open", open);
  $("#menu").setAttribute("aria-expanded", String(open));
  // the list covers the page: nothing behind it takes focus
  $("main").inert = open;
}
matchMedia("(max-width: 899px)").addEventListener("change", () => setMenu(false));
$("#menu").onclick = () => {
  const open = !$("#app").classList.contains("nav-open");
  setMenu(open);
  if (open) ($("#nav a[aria-current]") ?? $("#nav a")).focus();
};
// picking the section already open changes no hash: close the list here too
$("#nav").addEventListener("click", (e) => { if (e.target.closest("a")) setMenu(false); });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && $("#app").classList.contains("nav-open")) { setMenu(false); $("#menu").focus(); }
});

// A table turns into cards when its box is narrower than its columns need. Cards change the size of the box itself,
// so a line across it is measured: only the width of the page changes that one.
const tableSizes = new ResizeObserver((entries) => {
  for (const { target, contentRect } of entries) {
    const box = target.parentElement;
    if (contentRect.width) box.classList.toggle("is-cards", contentRect.width < Number(box.dataset.cards));
  }
});
for (const box of document.querySelectorAll(".table[data-cards]")) {
  const ruler = h("div", { className: "ruler" });
  box.prepend(ruler);
  tableSizes.observe(ruler);
}

// ---- table rows ----
// Reconciles rows by key, so rows and focused controls survive the refreshes; a note keeps the place of a row that left.
const rowCaches = new WeakMap();
const c = (html, cls = "") => ({ html: String(html), cls });
function cacheOf(tb) {
  let cache = rowCaches.get(tb);
  if (!cache) rowCaches.set(tb, (cache = { rows: new Map(), notes: new Map() }));
  return cache;
}
function syncRows(tb, rows) {
  const { rows: cache, notes } = cacheOf(tb);
  const labels = [...tb.parentElement.tHead.rows[0].cells].map((th) => th.dataset.label ?? th.textContent);
  const keep = new Set();
  const trs = [];
  for (const { key, cls = "", cells, setup, sync } of rows) {
    if (notes.has(key)) continue;
    keep.add(key);
    let row = cache.get(key);
    const fresh = !row;
    if (fresh) {
      row = { tr: h("tr"), shown: [] };
      row.tr.append(...cells.map((_, i) => h("td", { "data-label": labels[i] })));
      cache.set(key, row);
    }
    if (row.tr.className !== cls) row.tr.className = cls;
    cells.forEach((cell, i) => {
      const td = row.tr.cells[i];
      if (td.className !== cell.cls) td.className = cell.cls;
      if (row.shown[i] !== cell.html) {
        row.shown[i] = cell.html;
        // an empty cell holds a control that setup put there
        if (cell.html) td.innerHTML = cell.html;
      }
    });
    if (fresh) setup?.(row.tr);
    sync?.(row.tr);
    trs.push(row.tr);
  }
  for (const note of [...notes.values()].sort((a, b) => a.index - b.index)) trs.splice(Math.min(note.index, trs.length), 0, note.tr);
  for (const key of cache.keys()) if (!keep.has(key)) cache.delete(key);
  const listed = new Set(trs);
  for (const el of [...tb.children]) if (!listed.has(el)) el.remove();
  trs.forEach((tr, i) => { if (tb.children[i] !== tr) tb.insertBefore(tr, tb.children[i] ?? null); });
  tb.closest(".table").hidden = trs.length === 0;
}
/** The row's last cell: its buttons, and what came of the last one. */
function actionsCell(tr, ...buttons) {
  const msg = msgLine();
  tr.append(h("td", { className: "full", "data-label": "" }, h("div", { className: "actions" }, ...buttons), msg));
  return msg;
}
const rowMsg = (tr) => tr.lastElementChild.querySelector(".msg");
/** Puts what happened in the place of row `key`, until the section changes. */
function leaveNote(tb, key, text) {
  const { rows, notes } = cacheOf(tb);
  const row = rows.get(key);
  if (!row) return;
  const tr = h("tr", { className: "note" }, h("td", { colSpan: row.tr.cells.length, "data-label": "", role: "status" }, text));
  notes.set(key, { tr, index: [...tb.children].indexOf(row.tr) });
  row.tr.replaceWith(tr);
  rows.delete(key);
}
function clearNotes() {
  for (const tb of document.querySelectorAll("tbody")) {
    const cache = rowCaches.get(tb);
    if (!cache) continue;
    for (const note of cache.notes.values()) note.tr.remove();
    cache.notes.clear();
  }
}

// ---- long text: three lines, the rest behind "Show all" ----
const clampSizes = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    if (target.classList.contains("clamp") && target.clientHeight) target.nextElementSibling.hidden = target.scrollHeight <= target.clientHeight + 1;
  }
});
function clampText(text) {
  const p = h("p", { className: "text clamp" }, text);
  const more = button("Show all", () => setText(more, p.classList.toggle("clamp") ? "Show all" : "Show less"), "link more");
  more.hidden = true;
  clampSizes.observe(p);
  return [p, more];
}

// ---- segmented filters ----
const segValue = (sel) => $(sel).querySelector('[aria-pressed="true"]').value;
function onSeg(sel, changed) {
  $(sel).onclick = (e) => {
    const picked = e.target.closest("button");
    if (!picked) return;
    for (const b of $(sel).querySelectorAll("button")) b.setAttribute("aria-pressed", String(b === picked));
    changed();
  };
}

// ---- canvas: live rooms and map previews ----
// Header layout (docs/CLIENT-API.md):
//   u[1]=worldVertCount, u[2]=worldVertOff (3 words/vert: x, y, abgr)
//   u[3]=playerCount, u[4]=playerOff (14 words/player!)
//   f[10]=arenaW, f[11]=arenaH, u[12]=bgTop, u[13]=bgBot, u[14]=tick
//   u[32]=barCount, u[33]=barOff (4 words: x, y, frac, rgb)
//   f[38..41]=fixedX0,fixedY0,fixedX1,fixedY1, f[42]=viewAspect
//   u[43]=turretCount, u[44]=turretOff (5 words: x, y, range, frac, rgb)
function drawFrameBuffer(canvas, buf, opts = {}) {
  const ctx = canvas.getContext("2d");
  if (!ctx || !buf || buf.byteLength < 180) return null;
  const u = new Uint32Array(buf), f = new Float32Array(buf);

  const dpr = Math.min(window.devicePixelRatio || 1, opts.dprMax || 2);
  const cssW = canvas.clientWidth || opts.fallbackW || 960;
  const cssH = canvas.clientHeight || opts.fallbackH || Math.round(cssW / 1.6);
  const W = Math.max(1, Math.round(cssW * dpr));
  const H = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }

  const n = u[1] || 0;
  const off = u[2] || 0;
  let aw = f[10] || 0;
  let ah = f[11] || 0;
  let minX = 0, minY = 0;
  const hasArena = aw > 0 && ah > 0;
  if (!hasArena) {
    // Unbounded map: fall back to static geometry bounds (f[38..41]) or triangle vertex bounds.
    const fx0 = f[38], fy0 = f[39], fx1 = f[40], fy1 = f[41];
    if (Number.isFinite(fx0) && Number.isFinite(fy0) && Number.isFinite(fx1) && Number.isFinite(fy1) && fx1 > fx0 && fy1 > fy0) {
      const padX = Math.max(2, (fx1 - fx0) * 0.08);
      const padY = Math.max(2, (fy1 - fy0) * 0.08);
      minX = fx0 - padX; minY = fy0 - padY;
      aw = (fx1 - fx0) + padX * 2;
      ah = (fy1 - fy0) + padY * 2;
    } else if (n > 0) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < n; i++) {
        const vx = f[off + i * 3], vy = f[off + i * 3 + 1];
        if (vx < x0) x0 = vx; if (vx > x1) x1 = vx;
        if (vy < y0) y0 = vy; if (vy > y1) y1 = vy;
      }
      if (x1 > x0 && y1 > y0) {
        minX = x0 - 2; minY = y0 - 2; aw = (x1 - x0) + 4; ah = (y1 - y0) + 4;
      } else {
        aw = 35; ah = 22;
      }
    } else {
      aw = 35; ah = 22;
    }
  }

  const pad = opts.thumb ? 0.98 : 0.96;
  const scale = Math.min((W * pad) / aw, (H * pad) / ah);
  const rw = aw * scale, rh = ah * scale;
  const ox = (W - rw) / 2 - minX * scale;
  const oy = (H - rh) / 2 - minY * scale;
  const ax = (W - rw) / 2, ay = (H - rh) / 2;

  ctx.fillStyle = "#0b0d12";
  ctx.fillRect(0, 0, W, H);

  ctx.save();
  ctx.beginPath();
  ctx.rect(ax, ay, rw, rh);
  ctx.clip();

  // Map background gradient
  const top = u[12] || 0, bot = u[13] || 0;
  const g = ctx.createLinearGradient(0, ay, 0, ay + rh);
  g.addColorStop(0, hex6(top));
  g.addColorStop(1, hex6(bot));
  ctx.fillStyle = g;
  ctx.fillRect(ax, ay, rw, rh);

  // World geometry triangles (3 words per vertex: x, y, packed ABGR)
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(0.5, 0.55 * dpr);
  for (let i = 0; i + 2 < n; i += 3) {
    const a = off + i * 3;
    const c0 = u[a + 2], c1 = u[a + 5], c2 = u[a + 8];
    const r = (((c0 & 255) + (c1 & 255) + (c2 & 255)) / 3) | 0;
    const gr = ((((c0 >>> 8) & 255) + ((c1 >>> 8) & 255) + ((c2 >>> 8) & 255)) / 3) | 0;
    const b = ((((c0 >>> 16) & 255) + ((c1 >>> 16) & 255) + ((c2 >>> 16) & 255)) / 3) | 0;
    const al = (((c0 >>> 24) & 255) + ((c1 >>> 24) & 255) + ((c2 >>> 24) & 255)) / (3 * 255);
    if (al <= 0.002) continue;
    const col = `rgba(${r},${gr},${b},${al.toFixed(3)})`;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.moveTo(ox + f[a] * scale, oy + f[a + 1] * scale);
    ctx.lineTo(ox + f[a + 3] * scale, oy + f[a + 4] * scale);
    ctx.lineTo(ox + f[a + 6] * scale, oy + f[a + 7] * scale);
    ctx.closePath();
    ctx.fill();
    if (al > 0.95 && !opts.thumb) {
      ctx.strokeStyle = col;
      ctx.stroke();
    }
  }

  // Turret range rings & health arcs (5 words each: x, y, range, frac, rgb)
  const tc = u[43] || 0, to = u[44] || 0;
  for (let i = 0; i < tc; i++) {
    const a = to + i * 5;
    const tx = ox + f[a] * scale, ty = oy + f[a + 1] * scale;
    const range = f[a + 2] * scale, frac = f[a + 3], rgb = u[a + 4];
    const col = hex6(rgb || 0xffffff);
    if (range > 2) {
      ctx.save();
      ctx.strokeStyle = col;
      ctx.globalAlpha = 0.28;
      ctx.lineWidth = Math.max(1, dpr);
      ctx.setLineDash([4 * dpr, 4 * dpr]);
      ctx.beginPath();
      ctx.arc(tx, ty, range, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    if (!opts.thumb && frac > 0 && frac < 0.999) {
      const bw = 24 * dpr, bh = 3.5 * dpr;
      ctx.fillStyle = "rgba(0,0,0,.6)";
      ctx.fillRect(tx - bw / 2, ty - 14 * dpr, bw, bh);
      ctx.fillStyle = col;
      ctx.fillRect(tx - bw / 2, ty - 14 * dpr, bw * Math.max(0, Math.min(1, frac)), bh);
    }
  }

  // Body damage bars (4 words each: x, y, frac, rgb)
  const bc = u[32] || 0, bo = u[33] || 0;
  if (!opts.thumb) {
    for (let i = 0; i < bc; i++) {
      const a = bo + i * 4;
      const bx = ox + f[a] * scale, by = oy + f[a + 1] * scale;
      const frac = Math.max(0, Math.min(1, f[a + 2]));
      const bw = 28 * dpr, bh = 4 * dpr;
      ctx.fillStyle = "rgba(0,0,0,.6)";
      ctx.fillRect(bx - bw / 2, by - bh / 2, bw, bh);
      ctx.fillStyle = hex6(u[a + 3] || 0x44cc66);
      ctx.fillRect(bx - bw / 2, by - bh / 2, bw * frac, bh);
    }
  }

  // Players (14 words each!)
  const pc = u[3] || 0, po = u[4] || 0;
  const names = opts.names || {};
  const colors = opts.colors || {};
  const showNames = opts.showNames !== false && !opts.thumb;
  for (let i = 0; i < pc; i++) {
    const a = po + i * 14;
    const id = u[a], x = f[a + 1], y = f[a + 2], ang = f[a + 3], team = u[a + 4];
    const flags = u[a + 6], size = f[a + 8] || 1, health = f[a + 9];
    const ghost = (flags & 2) !== 0;
    const px = ox + x * scale, py = oy + y * scale, s = Math.max(4 * dpr, size * scale);
    const fill = team === 2 ? "#d44234" : team === 3 ? "#347bd4" : (colors[id] ? hex6(colors[id]) : "#f9fc91");

    ctx.save();
    if (ghost) ctx.globalAlpha = 0.35;
    ctx.translate(px, py);
    ctx.rotate(ang);
    ctx.fillStyle = fill;
    ctx.fillRect(-s / 2, -s / 2, s, s);
    ctx.strokeStyle = "rgba(0,0,0,.65)";
    ctx.lineWidth = Math.max(1, dpr);
    ctx.strokeRect(-s / 2, -s / 2, s, s);
    ctx.restore();

    if (!opts.thumb && health > 0 && health < 0.99 && !ghost) {
      const bw = Math.max(s * 1.2, 20 * dpr), bh = 3 * dpr;
      ctx.fillStyle = "rgba(0,0,0,.65)";
      ctx.fillRect(px - bw / 2, py + s / 2 + 3 * dpr, bw, bh);
      ctx.fillStyle = health > 0.35 ? "#3acf60" : "#e34a6f";
      ctx.fillRect(px - bw / 2, py + s / 2 + 3 * dpr, bw * Math.max(0, Math.min(1, health)), bh);
    }

    if (showNames) {
      const label = names[id] || "#" + id;
      const fs = Math.max(10 * dpr, Math.min(14 * dpr, scale * 0.42));
      ctx.font = `600 ${fs}px "Hanken Grotesk", system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      const tw = ctx.measureText(label).width;
      const ly = py - s / 2 - 4 * dpr;
      ctx.fillStyle = "rgba(10,10,10,.72)";
      ctx.fillRect(px - tw / 2 - 4 * dpr, ly - fs - 2 * dpr, tw + 8 * dpr, fs + 3 * dpr);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(label, px, ly);
    }
  }

  // Optional spawn point overlay (used by Map Inspector)
  if (opts.showSpawns && Array.isArray(opts.spawns) && opts.spawns.length) {
    const r = Math.max(5 * dpr, Math.min(10 * dpr, scale * 0.42));
    for (const sp of opts.spawns) {
      const sx = ox + sp.x * scale, sy = oy + sp.y * scale;
      const col = sp.red && !sp.blue && !sp.ffa ? "#e53935"
        : sp.blue && !sp.red && !sp.ffa ? "#1e88e5"
        : sp.ffa && !sp.red && !sp.blue ? "#f59e0b"
        : "#a855f7";
      const tag = (sp.ffa ? "F" : "") + (sp.red ? "R" : "") + (sp.blue ? "B" : "") || "S";
      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.fillStyle = col;
      ctx.globalAlpha = 0.88;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.lineWidth = Math.max(1.5, 1.5 * dpr);
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.font = `700 ${Math.round(r * 1.15)}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(tag, sx, sy + 0.5 * dpr);
      ctx.restore();
    }
  }

  ctx.restore();
  // Crisp arena frame outline
  ctx.strokeStyle = "rgba(255,255,255,.18)";
  ctx.lineWidth = Math.max(1, dpr);
  ctx.strokeRect(ax + 0.5, ay + 0.5, rw - 1, rh - 1);

  return { tick: u[14] || 0, triangles: Math.floor(n / 3), players: pc, arenaW: f[10] || 0, arenaH: f[11] || 0, viewAspect: f[42] || 1.6 };
}

// ---- state: counts, overview, health ----
let lastState = null;
let selected = null;
let autoSelected = false;
// Rolling telemetry for the charts (about two minutes at one sample a second).
const HISTORY_MAX = 120;
const hist = { players: [], rooms: [], bwIn: [], bwOut: [], stepAvg: [], stepMax: [] };
function pushHist(key, val) {
  const arr = hist[key];
  arr.push(Number.isFinite(val) ? val : 0);
  if (arr.length > HISTORY_MAX) arr.shift();
}

function renderState(st) {
  lastState = st;
  const s = st.server, ins = st.insights;
  pushHist("players", s.players);
  pushHist("rooms", s.rooms);
  pushHist("bwIn", s.bytes_in_per_s);
  pushHist("bwOut", s.bytes_out_per_s);
  pushHist("stepAvg", ins.avg_step_us);
  pushHist("stepMax", ins.max_step_us);
  renderCounts(st);
  setText($("#version"), `Version ${s.version}, up ${fmtSpan(s.uptime_s)}`);
  if (view === "overview") renderNow(st);
  if (view === "rooms") renderRooms();
  if (view === "health") renderHealth(st);
}

function setCount(sel, n) {
  const el = $(sel);
  setText(el, n);
  el.hidden = !n;
}
function renderCounts(st) {
  const n = st.insights.counts;
  const feedback = n.open_bugs + n.open_suggestions;
  const todo = n.open_reports + n.pending_maps + feedback;
  setCount("#nav-reports", n.open_reports);
  setCount("#nav-maps", n.pending_maps);
  setCount("#nav-feedback", feedback);
  setCount("#nav-rooms", st.server.rooms);
  setCount("#menu-count", todo);
  setText($("#q-reports-n"), n.open_reports);
  setText($("#q-maps-n"), n.pending_maps);
  setText($("#q-feedback-n"), feedback);
  setText($("#todo-sub"), todo ? `${plural(todo, "item")} waiting for you.` : "Nothing is waiting for you.");
}

/** Figures in a grid: built once, then only their text changes (links keep focus). */
function setStats(box, items) {
  items.forEach((it, i) => {
    let el = box.children[i];
    if (!el) {
      el = h(it.href ? "a" : "div", it.href ? { href: it.href } : {},
        h("span", { className: "l" }, it.l), h("span", { className: "v" }),
        it.meter === undefined ? null : h("div", { className: "meter" }, h("i")),
        h("span", { className: "s" }));
      box.append(el);
    }
    const cls = `stat ${it.tone ?? ""}`;
    if (el.className !== cls) el.className = cls;
    setText(el.querySelector(".v"), it.v);
    setText(el.querySelector(".s"), it.s);
    if (it.meter !== undefined) el.querySelector(".meter i").style.width = `${it.meter.toFixed(1)}%`;
  });
}
function pingStat(st) {
  const { avg_ping_ms: avg, p95_ping_ms: p95 } = st.insights;
  // a player who just joined has no ping yet
  const without = st.server.players ? "No ping measured yet." : "No players in a room.";
  return {
    l: "Ping, slowest 1 in 20", v: p95 ? `${p95} ms` : "None", s: p95 ? `Average ${Math.round(avg)} ms` : without,
    tone: p95 >= 160 ? "bad" : p95 >= 80 ? "warn" : "",
  };
}
function stepStat(st) {
  const { avg_step_us: avg, max_step_us: max } = st.insights;
  return {
    l: "Longest simulation step", v: max ? fmtStep(max) : "None", s: max ? `Average ${fmtStep(avg)}. A step has 33.3 ms.` : "No match is running.",
    tone: stepTone(max), meter: Math.min(100, (max / 33333) * 100),
  };
}
function renderNow(st) {
  const s = st.server, ins = st.insights;
  setStats($("#now"), [
    { l: "Players online", v: s.players, s: `${ins.udp_players} on UDP, ${ins.ws_players} on WebSocket`, href: "#rooms" },
    { l: "Rooms", v: s.rooms, s: `${ins.in_match_rooms} in a match, ${ins.lobby_rooms} in the lobby`, href: "#rooms" },
    { ...pingStat(st), href: "#health" },
    { ...stepStat(st), href: "#health" },
  ]);
}

function renderHealth(st) {
  const s = st.server, ins = st.insights, n = ins.counts, nodes = ins.nodes;
  setText($("#nodes-sub"), nodes.length
    ? `The main server and ${plural(nodes.length, "game node")}: ${nodes.map((node) => node.region).join(", ")}.`
    : "One server runs every room.");
  const modes = ins.modes.map((m) => `${modeName(m.mode)} ${m.players}`).join(", ") || "No rooms";
  setStats($("#kpis"), [
    { l: "Players online", v: s.players, s: `${ins.udp_players} on UDP, ${ins.ws_players} on WebSocket` },
    { l: "Rooms", v: s.rooms, s: `Limit ${s.max_rooms}. ${ins.in_match_rooms} in a match, ${ins.lobby_rooms} in the lobby.` },
    { l: "Players by mode", v: ins.modes.reduce((a, m) => a + m.players, 0), s: modes },
    pingStat(st),
    stepStat(st),
    { l: "Connections", v: s.connections, s: "Open sockets" },
    { l: "Data sent", v: fmtRate(s.bytes_out_per_s), s: `Received ${fmtRate(s.bytes_in_per_s)}` },
    { l: "Uptime", v: fmtSpan(s.uptime_s), s: `Version ${s.version}` },
    { l: "Accounts", v: n.accounts, s: `Also ${plural(n.maps, "map")} and ${plural(n.clips, "clip")}` },
  ]);
  const key = (color) => `<span class="key" style="background:${color}"></span>`;
  const accent = cssVar("--accent-text"), muted = cssVar("--muted"), good = cssVar("--good"), bad = cssVar("--danger");
  const pop = drawSpark("#chart-pop", [{ data: hist.rooms, color: muted }, { data: hist.players, color: accent, fill: true }]);
  setHtml($("#chart-pop-lbl"), `${key(accent)}${plural(s.players, "player")} ${key(muted)}${plural(s.rooms, "room")} · peak ${Math.round(pop)}`);
  const bw = drawSpark("#chart-bw", [{ data: hist.bwIn, color: accent }, { data: hist.bwOut, color: good, fill: true }]);
  setHtml($("#chart-bw-lbl"), `${key(accent)}in ${esc(fmtRate(s.bytes_in_per_s))} ${key(good)}out ${esc(fmtRate(s.bytes_out_per_s))} · peak ${esc(fmtRate(Math.round(bw)))}`);
  const step = drawSpark("#chart-step", [{ data: hist.stepAvg, color: accent }, { data: hist.stepMax, color: bad, fill: true }]);
  setHtml($("#chart-step-lbl"), `${key(accent)}average ${esc(fmtStep(ins.avg_step_us))} ${key(bad)}longest ${esc(fmtStep(ins.max_step_us))} · peak ${esc(fmtStep(step))}`);
}

/** Draws the series against their common maximum and returns it. */
function drawSpark(id, series) {
  const canvas = $(id);
  const ctx = canvas.getContext("2d");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = Math.max(1, Math.round(canvas.clientWidth * dpr));
  const H = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  ctx.clearRect(0, 0, W, H);
  let maxV = 1;
  for (const s of series) for (const v of s.data) if (v > maxV) maxV = v;
  ctx.strokeStyle = cssVar("--line");
  ctx.lineWidth = Math.max(1, dpr);
  for (const frac of [0.25, 0.5, 0.75, 1]) {
    const y = Math.round((H - 4 * dpr) * frac) + 2 * dpr;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }
  const padY = 4 * dpr, plotH = H - padY * 2;
  const x = (i, len) => ((HISTORY_MAX - len + i) / (HISTORY_MAX - 1)) * W;
  for (const s of series) {
    const arr = s.data;
    if (arr.length < 2) continue;
    ctx.beginPath();
    for (let i = 0; i < arr.length; i++) {
      const y = H - padY - (arr[i] / maxV) * plotH;
      if (i === 0) ctx.moveTo(x(i, arr.length), y); else ctx.lineTo(x(i, arr.length), y);
    }
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 1.75 * dpr;
    ctx.stroke();
    if (s.fill) {
      ctx.lineTo(W, H - padY);
      ctx.lineTo(x(0, arr.length), H - padY);
      ctx.closePath();
      ctx.globalAlpha = 0.12;
      ctx.fillStyle = s.color;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  }
  return maxV;
}

// ---- overview ----
async function loadOverview() {
  try {
    const [reports, maps, feedback] = await Promise.all([
      getJson("/admin/api/reports?status=open"),
      getJson("/admin/api/maps/pending"),
      getJson("/admin/api/feedback?status=open"),
    ]);
    queueList("#q-reports-list", reports.map((r) => [`${subjectOf(r)}: ${REPORT_CATEGORY[r.category] ?? r.category}`, r.created]));
    queueList("#q-maps-list", maps.map((m) => [`${m.name} by ${m.author}`, m.created]));
    queueList("#q-feedback-list", feedback.map((f) => [f.message, f.created]));
  } catch (e) {
    say($("#todo-sub"), "Could not load the queues. " + e.message, true);
  }
}
/** The three newest of a queue. */
function queueList(sel, items) {
  const ul = $(sel);
  const top = items.slice(0, 3);
  const sig = JSON.stringify(top);
  if (ul.dataset.sig === sig) return;
  ul.dataset.sig = sig;
  ul.replaceChildren(...(top.length
    ? top.map(([text, at]) => h("li", {}, h("span", { title: text }, text), timeEl(at)))
    : [h("li", { className: "muted" }, "Nothing waiting.")]));
}

// ---- rooms ----
const roomUrl = (code) => "/admin/api/rooms/" + encodeURIComponent(code);
const currentRoom = () => lastState?.rooms.find((r) => r.code === selected);

function selectRoom(code) {
  selected = code;
  renderRooms();
  pollView();
}

function renderRooms() {
  const { rooms, server } = lastState;
  setText($("#rooms-sub"), rooms.length ? `${plural(rooms.length, "room")}, ${plural(server.players, "player")}. Choose a room to watch and run it.` : "");
  $("#norooms").hidden = rooms.length > 0;
  if (!selected && !autoSelected && rooms.length) { selected = rooms[0].code; autoSelected = true; }
  syncRows($("#rooms tbody"), rooms.map((r) => ({
    key: r.code,
    cls: r.code === selected ? "sel" : "",
    cells: [
      c(`<button type="button" class="pick-room">${esc(r.name)}</button><span class="sub num">${esc(r.code)}${r.region ? " · " + esc(r.region) : ""}</span>` +
        `<span class="chips">${r.password ? chipHtml("Password") : ""}${r.public ? "" : chipHtml("Private")}${r.quick ? chipHtml("Quick play") : ""}</span>`, "full wrap"),
      c(`${esc(modeName(r.game_mode))}<span class="sub">${esc(r.map_name || "No map")}</span>`),
      c(`${r.players.length} / ${r.max_players}`, "num"),
      c(r.in_match ? `<span class="chip good"><span class="sq"></span>Match ${fmtClock(r.match_seconds)}</span>` : chipHtml("Lobby", "accent")),
      c(`<span class="${stepTone(r.step_max_us) && stepTone(r.step_max_us) + " chip"}">${esc(fmtStep(r.step_avg_us))} / ${esc(fmtStep(r.step_max_us))}</span><span class="sub">tick ${r.tick} at ${r.tick_hz} Hz</span>`, "num"),
      c(`in ${esc(fmtRate(r.bytes_in_per_s))}<span class="sub">out ${esc(fmtRate(r.bytes_out_per_s))}</span>`, "num"),
    ],
    setup: (tr) => {
      tr.onclick = () => {
        selectRoom(r.code);
        // as cards the room's controls are far below the list
        if (tr.closest(".table").classList.contains("is-cards")) $("#room").scrollIntoView();
      };
    },
    sync: (tr) => tr.querySelector("button").setAttribute("aria-current", String(r.code === selected)),
  })));
  renderRoom(currentRoom());
}

function renderRoom(r) {
  const panel = $("#room");
  if (!r) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  if (panel.dataset.code !== r.code) {
    panel.dataset.code = r.code;
    $("#hz").value = r.tick_hz;
    $("#maxp").value = r.max_players;
    $("#say").value = "";
    for (const id of ["#roommsg", "#hzmsg", "#maxmsg", "#saymsg", "#playermsg", "#roomsmsg"]) say($(id), "");
    clearNotes();
  }
  setText($("#roomtitle"), r.name);
  setText($("#roomcode"), r.code);
  const limit = lastState.server.max_players;
  $("#maxp").max = limit;
  setText($("#maxlabel"), `Max players (1 to ${limit})`);
  $("#endmatch").disabled = !r.in_match;
  const info = [
    `${modeName(r.game_mode)} on ${r.map_name || "no map"}`,
    r.in_match ? `match running for ${fmtClock(r.match_seconds)}` : "in the lobby",
    r.round ? `${r.round.bodies} ${r.round.bodies === 1 ? "body" : "bodies"}, ${plural(r.round.projectiles, "projectile")}` : "",
    r.jukebox ? `playing ${r.jukebox.title || r.jukebox.video}` : "",
    r.bans.length ? `banned from this room: ${r.bans.join(", ")}` : "",
  ].filter(Boolean).join(" · ");
  setText($("#roominfo"), info);

  const chat = $("#roomchat");
  const atBottom = chat.scrollTop + chat.clientHeight >= chat.scrollHeight - 20;
  const before = chat.dataset.html;
  setHtml(chat, r.recent_chat.length
    ? r.recent_chat.map((m) => {
      const at = new Date(m.at * 1000);
      return `<p><time title="${esc(at.toLocaleString())}">${esc(at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}</time><b>${esc(m.name)}</b>${esc(m.text)}</p>`;
    }).join("")
    : `<p class="muted">No messages yet.</p>`);
  if (before !== chat.dataset.html && atBottom) chat.scrollTop = chat.scrollHeight;

  renderPlayers(r);
  renderScores(r);
}

function renderPlayers(r) {
  setText($("#players-title"), `Players, ${r.players.length} of ${r.max_players}`);
  const teams = teamMode(r.game_mode) ? [0, 2, 3] : [0, 1];
  syncRows($("#players tbody"), r.players.map((p) => ({
    key: `${r.code}:${p.id}`,
    cells: [
      c(`<span class="sq" style="color:${hex6(p.color || 0xf9fc91)};outline:1px solid var(--line-strong)"></span> <span class="name">${esc(p.name)}</span>` +
        `<span class="chips">${p.host ? chipHtml("Host", "ink") : ""}${p.account === null ? chipHtml("Guest") : ""}${p.connected ? "" : chipHtml("Reconnecting", "warn")}</span>` +
        `<span class="sub num">#${p.id} · ${esc(p.ip)}</span>`, "full"),
      c(""),
      c(`${p.ping_ms} ms<span class="sub">${p.transport === "udp" ? "UDP" : "WebSocket"}</span>`, "num"),
      c(`in ${esc(fmtRate(p.bytes_in_per_s))}, out ${esc(fmtRate(p.bytes_out_per_s))}<span class="sub">input buffer ${p.margin_ticks.toFixed(2)} ticks</span>`, "num"),
      c(esc(maskText(p.input_mask))),
      c(fmtSpan(p.connected_s), "num"),
    ],
    setup: (tr) => {
      const pick = h("select", { "aria-label": `Team of ${p.name}` });
      pick.onchange = () => {
        const team = Number(pick.value);
        act($("#playermsg"), roomUrl(r.code), { action: "set_team", player: p.id, team }, `Moved ${tr.item.name} to ${teamNames[team]}.`, "Not moved.");
      };
      tr.cells[1].append(pick);
      actionsCell(tr,
        button("Make host", () => act($("#playermsg"), roomUrl(r.code), { action: "set_host", player: p.id }, `${tr.item.name} is the host.`, "Host not changed.")),
        button("Kick", () => removePlayer(r.code, tr.item, false), "risk end"),
        button("Ban from room", () => removePlayer(r.code, tr.item, true), "risk"));
    },
    sync: (tr) => {
      tr.item = p;
      tr.querySelector("button").disabled = p.host;
      const pick = tr.querySelector("select");
      if (pick.dataset.teams !== teams.join()) {
        pick.dataset.teams = teams.join();
        pick.replaceChildren(...teams.map((t) => h("option", { value: t }, teamNames[t])));
      }
      if (document.activeElement !== pick && pick.value !== String(p.team)) pick.value = String(p.team);
    },
  })));
}

async function removePlayer(code, p, ban) {
  const done = await ask({
    title: ban ? `Ban ${p.name} from this room?` : `Kick ${p.name}?`,
    note: ban ? "They cannot come back until the room closes or the host unbans them." : "They leave the room and can join again.",
    action: ban ? "Ban from room" : "Kick",
    danger: true,
    run: () => send(roomUrl(code), { action: "kick", player: p.id, ban }),
  });
  if (done) say($("#playermsg"), `${ban ? "Banned" : "Kicked"} ${p.name}.`);
}

function renderScores(r) {
  const round = r.round;
  $("#scores").hidden = !round;
  if (!round) return;
  // the simulation counts rounds from zero
  setText($("#scores-title"), `Scores, round ${round.round + 1}` + (teamMode(r.game_mode) ? `: Red ${round.red}, Blue ${round.blue}` : ""));
  syncRows($("#scoretable tbody"), round.players.map((p) => {
    const name = r.players.find((q) => q.id === p.id)?.name ?? "#" + p.id;
    return {
      key: `${r.code}:${p.id}`,
      cells: [
        c(`<span class="name">${esc(name)}</span>`, "full"),
        c(esc(teamNames[p.team] ?? p.team), "t" + p.team),
        c(esc(p.kills), "num"),
        c(esc(p.wins), "num"),
        c(esc(p.lives), "num"),
        c(p.alive ? "Yes" : "No"),
      ],
    };
  }));
}

$("#endmatch").onclick = async () => {
  const r = currentRoom();
  if (!r) return;
  const done = await ask({
    title: `End the match in ${r.name}?`,
    note: "Everyone goes back to the lobby now.",
    action: "End match",
    danger: true,
    run: () => send(roomUrl(r.code), { action: "end_match" }),
  });
  if (done) say($("#roommsg"), "Match ended.");
};
$("#close").onclick = async () => {
  const r = currentRoom();
  if (!r) return;
  const done = await ask({
    title: `Close ${r.name}?`,
    note: `Everyone in room ${r.code} is sent back to the menu.`,
    action: "Close room",
    danger: true,
    run: () => send(roomUrl(r.code), { action: "close" }),
  });
  if (done) say($("#roomsmsg"), `Closed room ${r.name}.`);
};
$("#hzform").onsubmit = (e) => {
  e.preventDefault();
  const hz = Number($("#hz").value);
  const later = currentRoom()?.in_match ? " It applies from the next match." : "";
  act($("#hzmsg"), roomUrl(selected), { action: "set_tick_rate", hz }, `Tick rate set to ${hz} Hz.${later}`, "Not set.");
};
$("#maxform").onsubmit = (e) => {
  e.preventDefault();
  // the server clamps silently, so an empty or large number would set something else
  const max = Number($("#maxp").value), limit = lastState.server.max_players;
  if (!Number.isInteger(max) || max < 1 || max > limit) return say($("#maxmsg"), `Max players is 1 to ${limit}.`, true);
  act($("#maxmsg"), roomUrl(selected), { action: "set_max_players", max }, `Max players set to ${max}.`, "Not set.");
};
$("#sayform").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("#say").value.trim();
  if (!text) return say($("#saymsg"), "Write a message first.", true);
  if (await act($("#saymsg"), roomUrl(selected), { action: "say", text }, "Sent.", "Not sent.")) $("#say").value = "";
};
$("#sayallform").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("#sayall").value.trim();
  if (!text) return say($("#sayallmsg"), "Write a message first.", true);
  if (await act($("#sayallmsg"), "/admin/api/broadcast", { text }, "Sent to every room.", "Not every server got the message.")) $("#sayall").value = "";
};

// ---- live view ----
const viewCanvas = $("#view");
let viewPaused = false;
let viewBusy = false;
$("#viewpause").onclick = () => {
  viewPaused = !viewPaused;
  setText($("#viewpause"), viewPaused ? "Resume" : "Pause");
};
function viewStatus(badge, tone, info) {
  const el = $("#viewbadge");
  setText(el, badge);
  if (el.className !== "chip " + tone) el.className = "chip " + tone;
  setText($("#viewinfo"), info);
}
async function pollView() {
  if (view !== "rooms" || viewPaused || viewBusy || $("#app").hidden) return;
  const room = currentRoom();
  if (!room) return;
  viewBusy = true;
  try {
    const r = await api(roomUrl(room.code) + "/view");
    if (r.status !== 200) {
      viewStatus("No preview", "", "This room has no map to show.");
      return;
    }
    const mode = r.headers.get("x-neobox-mode") || (room.in_match ? "match" : "lobby");
    const buf = await r.arrayBuffer();
    const names = {}, colors = {};
    for (const p of room.players) { names[p.id] = p.name; colors[p.id] = p.color; }
    const info = drawFrameBuffer(viewCanvas, buf, { names, colors, showNames: $("#viewnames").checked });
    if (mode === "match") viewStatus("Live match", "good", info ? `tick ${info.tick}` : "");
    else viewStatus("Lobby map", "accent", room.map_name);
  } catch {
    // the next tick tries again
  } finally {
    viewBusy = false;
  }
}

// ---- map previews and inspector ----
// A map's revision changes with every save and decision, so it keys the cache.
const previewCache = new Map();
function fetchMapPreview(id, rev, live = false) {
  const key = `${id}:${rev}:${live}`;
  if (previewCache.has(key)) return previewCache.get(key);
  const p = api(`/admin/api/maps/${id}/preview?rev=${rev}&live=${live}`)
    .then((r) => (r.ok ? r.arrayBuffer() : null))
    .catch(() => null)
    .then((buf) => {
      if (!buf && previewCache.get(key) === p) previewCache.delete(key);
      return buf;
    });
  previewCache.set(key, p);
  if (previewCache.size > 120) previewCache.delete(previewCache.keys().next().value);
  return p;
}
function paintThumb(canvas, m) {
  const key = `${m.id}:${m.rev}`;
  if (canvas.dataset.painted === key) return;
  canvas.dataset.painted = key;
  fetchMapPreview(m.id, m.rev).then((buf) => {
    if (!buf || !canvas.isConnected) return;
    drawFrameBuffer(canvas, buf, { thumb: true, showNames: false, fallbackW: 112, fallbackH: 70, dprMax: 2 });
  });
}
const thumbHtml = () => `<canvas class="map-thumb" role="img" aria-label="Map preview"></canvas>`;
function setupThumb(tr) {
  tr.querySelector("canvas").onclick = () => openMapInspector(tr.item.id);
}
const syncThumb = (tr, m) => {
  tr.item = m;
  paintThumb(tr.querySelector("canvas"), m);
};
function mapCell(m, chips = "") {
  const desc = (label, text, cut = "whole") => `<span class="sub ${cut}" title="${esc(text)}">${label}${esc(text || "none")}</span>`;
  // live_description is set only while a waiting update rewrites the description; empty means there was none. Both are
  // shown whole: cut short, a change near the end would not show.
  const text = m.live_description != null ? desc("New description: ", m.description) + desc("Public description: ", m.live_description)
    : m.description ? desc("", m.description, "desc") : "";
  return `<span class="name">${esc(m.name)}</span>` + (chips ? `<span class="chips">${chips}</span>` : "") +
    (m.live_name ? `<span class="sub">Public name: ${esc(m.live_name)}</span>` : "") + text;
}

let modalState = null;
const mapModal = $("#mapmodal");
$("#modalclose").onclick = () => mapModal.close();
// a press that began on the map and ends outside clicks the dialog too: only one that began outside closes it
let modalPress = null;
mapModal.addEventListener("pointerdown", (e) => { modalPress = e.target; });
mapModal.addEventListener("click", (e) => { if (e.target === mapModal && modalPress === mapModal) mapModal.close(); });
$("#modalspawns").onchange = () => redrawModalCanvas();
mapModal.addEventListener("close", () => { modalState = null; });

function redrawModalCanvas() {
  if (!modalState?.buf) return;
  const a = modalState.analysis;
  const info = drawFrameBuffer($("#modalcanvas"), modalState.buf, {
    showNames: false,
    showSpawns: $("#modalspawns").checked,
    spawns: a.spawn_points || [],
    fallbackW: 560,
    fallbackH: 350,
  });
  if (info) {
    const shape = a.wide ? "16:9 wide" : "16:10 classic";
    const size = a.arena_w > 0 && a.arena_h > 0 ? `${a.arena_w} × ${a.arena_h}` : "No bounds";
    setText($("#modaldim"), `${size}, ${shape}`);
  }
}

// `live` shows the public version of a map whose update waits for review.
async function openMapInspector(id, live = false) {
  const state = { id, buf: null, analysis: {} };
  modalState = state;
  setText($("#modaltitle"), `Map ${id}`);
  setText($("#modaldim"), "Loading preview");
  $("#modalchips").replaceChildren();
  $("#modalversions").hidden = true;
  $("#modalwarns").replaceChildren();
  $("#modalstats").replaceChildren();
  $("#modaldesc").hidden = true;
  $("#modalwas").hidden = true;
  $("#modalactions").replaceChildren();
  say($("#modalmsg"), "");
  $("#modalcode").hidden = true;
  const ctx = $("#modalcanvas").getContext("2d");
  if (ctx) { ctx.fillStyle = "#0b0d12"; ctx.fillRect(0, 0, $("#modalcanvas").width, $("#modalcanvas").height); }
  if (!mapModal.open) mapModal.showModal();

  let inspect;
  try {
    inspect = await getJson(`/admin/api/maps/${id}/inspect?live=${live}`);
  } catch (e) {
    if (modalState === state) say($("#modalmsg"), "Could not load this map. " + e.message, true);
    return;
  }
  if (modalState !== state) return;
  const d = inspect.detail;
  const buf = await fetchMapPreview(id, d.rev, live);
  if (modalState !== state) return;
  const a = inspect.analysis || {};
  state.analysis = a;
  state.buf = buf;

  setText($("#modaltitle"), d.name);
  const waiting = d.update === "pending";
  $("#modalchips").replaceChildren(
    chip("by " + d.author), chip(cap(d.status), STATUS_TONE[d.status]),
    ...(d.update ? [chip("Update " + d.update, STATUS_TONE[d.update])] : []),
    chip(cap(d.visibility)), ...(d.pick ? [chip("Picked", "ink")] : []));
  $("#modalversions").hidden = !waiting;
  $("#modalnew").setAttribute("aria-pressed", String(!live));
  $("#modallive").setAttribute("aria-pressed", String(live));
  $("#modalnew").onclick = () => openMapInspector(id, false);
  $("#modallive").onclick = () => openMapInspector(id, true);

  // Warnings from the automated checks
  const warns = a.warnings || [];
  $("#modalwarns").replaceChildren(...(!a.ok
    ? [h("p", { className: "bad" }, "This map does not decode: " + (a.error || "invalid map"))]
    : warns.length ? warns.map((w) => h("p", {}, w)) : [h("p", { className: "ok" }, "No structural problems found.")]));

  const facts = [
    ...(a.ok ? [
      ["Spawns", `${a.spawns} (free ${a.spawns_ffa}, red ${a.spawns_red}, blue ${a.spawns_blue})`],
      ["Bodies", a.bodies],
      ["Shapes", a.shapes],
      ["Joints", a.joints],
      ["Turrets", a.turrets],
      ["Death bodies", a.death_bodies],
      ["Objective bodies", a.objective_bodies],
      ["Checkpoints", a.checkpoints],
      ["Grapples", a.grapples],
      ["Caps", a.caps],
      ["Gravity", a.gravity],
      ["Edges", a.wrap ? "Wrap around" : "Walled"],
    ] : []),
    ["Plays", d.plays],
    ["Favourites", d.favourites],
    ["Votes", `${d.upvotes} up, ${d.downvotes} down`],
    ["Code size", fmtSize(inspect.code_size || 0)],
  ];
  $("#modalstats").replaceChildren(...facts.flatMap(([k, v]) => [h("dt", {}, k), h("dd", { className: "num" }, String(v))]));

  const was = live ? null : d.live_description;
  setText($("#modaldesc"), was == null ? d.description || "" : `New description: ${d.description || "none"}`);
  $("#modaldesc").hidden = was == null && !d.description;
  setText($("#modalwas"), was == null ? "" : `Public description: ${was || "none"}`);
  $("#modalwas").hidden = was == null;

  // show what the server has now, then say what happened
  const reopen = async (msg, bad = false) => {
    refreshList();
    await openMapInspector(d.id);
    say($("#modalmsg"), msg, bad);
  };
  const approve = async () => {
    let error;
    try { error = await send(`/admin/api/maps/${d.id}/approve`, { rev: d.rev }); } catch (e) { error = e.message; }
    await reopen(error ? "Not approved. " + error : "Approved.", !!error);
  };
  const reject = async () => {
    if (await askRejection(d, waiting)) await reopen("Rejected.");
  };
  const pick = async () => {
    let error;
    try { error = await send(`/admin/api/maps/${d.id}/pick`, { pick: !d.pick }); } catch (e) { error = e.message; }
    await reopen(error ? "Pick not changed. " + error : d.pick ? "No longer picked." : "Picked.", !!error);
  };
  const remove = async () => {
    if (!await askDeletion(d)) return;
    mapModal.close();
    leaveNote($("#maps tbody"), "pending:" + d.id, `Deleted ${d.name}.`);
    leaveNote($("#library tbody"), "lib:" + d.id, `Deleted ${d.name}.`);
    refreshList();
  };
  $("#modalactions").replaceChildren(
    ...(waiting || d.status !== "approved" ? [button(waiting ? "Approve update" : "Approve", approve, "primary")] : []),
    ...(d.status !== "rejected" ? [button(waiting ? "Reject update" : "Reject", reject, "risk")] : []),
    button(d.pick ? "Unpick" : "Pick", pick),
    button("Copy code", () => copyCode(d.code, $("#modalmsg"), $("#modalcode"))),
    button("Delete map", remove, "risk end"),
  );
  // the canvas has its size only once the dialog is laid out
  requestAnimationFrame(() => redrawModalCanvas());
}

/** Refreshes whichever map list is on screen. */
const refreshList = () => { if (view === "maps") refreshMaps(); if (view === "library") refreshLibrary(); };

const askRejection = (m, update) => askReason({
  title: update ? `Reject the update to "${m.name}"?` : `Reject "${m.name}"?`,
  action: update ? "Reject update" : "Reject map",
  run: (values) => send(`/admin/api/maps/${m.id}/reject`, { rev: m.rev, ...values }),
});
const askDeletion = (m) => askReason({
  title: `Delete "${m.name}" for good?`,
  action: "Delete map",
  run: (values) => send(`/admin/api/maps/${m.id}/delete`, values),
});

/** Puts `code` on the clipboard, or into `box` to copy by hand where the clipboard is closed to the page. */
async function copyCode(code, msg, box) {
  box.hidden = true;
  try {
    await navigator.clipboard.writeText(code);
    say(msg, "Copied the map code.");
  } catch {
    box.value = code;
    box.hidden = false;
    box.select();
    say(msg, "The browser does not allow copying: the code is selected below.");
  }
}

// ---- map approvals ----
async function refreshMaps() {
  try {
    renderMaps(await getJson("/admin/api/maps/pending"));
  } catch (e) {
    say($("#mapmsg"), "Could not load the maps. " + e.message, true);
  }
}
function renderMaps(maps) {
  const tb = $("#maps tbody");
  $("#nomaps").hidden = maps.length > 0;
  syncRows(tb, maps.map((m) => ({
    key: "pending:" + m.id,
    cells: [
      c(thumbHtml()),
      c(mapCell(m, m.update ? chipHtml("Update to a public map", "warn") : chipHtml("New", "accent")), "full wrap"),
      c(esc(m.author), "nowrap"),
      c(timeHtml(m.created), "nowrap"),
      c(fmtSize(m.size), "num"),
    ],
    setup: (tr) => {
      setupThumb(tr);
      actionsCell(tr,
        button("Approve", () => approveRow(tr), "primary"),
        button("Inspect", () => openMapInspector(tr.item.id)),
        button("Copy code", () => copyRow(tr)),
        button("Reject", async () => {
          const m = tr.item;
          if (await askRejection(m, m.update === "pending")) leaveNote(tb, "pending:" + m.id, `Rejected ${m.name}.`);
        }, "risk end"));
      tr.lastElementChild.firstElementChild.classList.add("grid");
    },
    sync: (tr) => syncThumb(tr, m),
  })));
}
async function approveRow(tr) {
  const m = tr.item;
  if (await act(rowMsg(tr), `/admin/api/maps/${m.id}/approve`, { rev: m.rev }, "", `Not approved.`)) {
    leaveNote($("#maps tbody"), "pending:" + m.id, `Approved ${m.name}.`);
  }
}
async function copyRow(tr) {
  try {
    const { code } = await getJson(`/admin/api/maps/${tr.item.id}/code`);
    await copyCode(code, rowMsg(tr), $("#mapcode"));
  } catch (e) {
    say(rowMsg(tr), "Could not load the code. " + e.message, true);
  }
}

// ---- map library ----
const LIB_PAGE = 25;
let libPage = 0;
async function refreshLibrary() {
  const q = $("#libq").value, page = libPage;
  try {
    const list = await getJson(`/admin/api/maps?q=${encodeURIComponent(q)}&page=${page}`);
    if (q === $("#libq").value && page === libPage) renderLibrary(list);
  } catch (e) {
    say($("#libmsg"), "Could not load the library. " + e.message, true);
  }
}
function renderLibrary({ total, maps, bytes, limit }) {
  if (!maps.length && libPage > 0) { libPage--; refreshLibrary(); return; }
  const tb = $("#library tbody");
  syncRows(tb, maps.map((m) => ({
    key: "lib:" + m.id,
    cells: [
      c(thumbHtml()),
      c(mapCell(m), "full wrap"),
      c(esc(m.author), "nowrap"),
      c(`<span class="chips">${chipHtml(cap(m.status), STATUS_TONE[m.status])}${m.update ? chipHtml("Update " + m.update, STATUS_TONE[m.update]) : ""}${chipHtml(cap(m.visibility))}${m.pick ? chipHtml("Picked", "ink") : ""}</span>`),
      c(timeHtml(m.created), "nowrap"),
    ],
    setup: (tr) => {
      setupThumb(tr);
      actionsCell(tr,
        button("Inspect", () => openMapInspector(tr.item.id)),
        button("Pick", () => pickRow(tr)),
        button("Delete", async () => {
          const m = tr.item;
          if (await askDeletion(m)) leaveNote(tb, "lib:" + m.id, `Deleted ${m.name}.`);
        }, "risk end"));
      tr.lastElementChild.querySelectorAll("button")[1].className = "pick";
    },
    sync: (tr) => {
      syncThumb(tr, m);
      setText(tr.querySelector("button.pick"), m.pick ? "Unpick" : "Pick");
    },
  })));
  const pages = Math.max(1, Math.ceil(total / LIB_PAGE));
  const full = `The library holds ${fmtSize(bytes)} of ${limit / 1024 ** 3} GB.`;
  setText($("#libinfo"), pages > 1 ? `${plural(total, "map")}, page ${libPage + 1} of ${pages}. ${full}` : `${plural(total, "map")}. ${full}`);
  $("#libpager").hidden = pages === 1;
  $("#libprev").disabled = libPage === 0;
  $("#libnext").disabled = libPage + 1 >= pages;
  $("#nolib").hidden = maps.length > 0;
  setText($("#nolib"), $("#libq").value ? "No map or author matches." : "No maps yet.");
}
async function pickRow(tr) {
  const m = tr.item;
  if (await act(rowMsg(tr), `/admin/api/maps/${m.id}/pick`, { pick: !m.pick }, m.pick ? "No longer picked." : "Picked.", "Pick not changed.")) refreshLibrary();
}
const reloadLibrary = () => { clearNotes(); say($("#libmsg"), ""); refreshLibrary(); };
$("#libq").oninput = () => { libPage = 0; reloadLibrary(); };
$("#libprev").onclick = () => { if (libPage > 0) { libPage--; reloadLibrary(); } };
$("#libnext").onclick = () => { libPage++; reloadLibrary(); };

// ---- clips ----
const CLIP_PAGE = 25;
let clips = [];
async function loadClips(reset) {
  const before = reset ? null : clips.at(-1)?.id;
  try {
    const page = await getJson("/admin/api/clips" + (before == null ? "" : "?before=" + before));
    clips = reset ? page : [...clips, ...page];
    $("#clipmore").hidden = page.length < CLIP_PAGE;
    say($("#clipmsg"), "");
    renderClips();
  } catch (e) {
    say($("#clipmsg"), "Could not load clips. " + e.message, true);
  }
}
function renderClips() {
  const tb = $("#clips tbody");
  $("#noclips").hidden = clips.length > 0;
  syncRows(tb, clips.map((clip) => ({
    key: "clip:" + clip.id,
    cells: [
      c(`<span class="name">${esc(clip.recorder)}</span>`, "nowrap"),
      c(esc(clip.map_name), "wrap"),
      c(timeHtml(clip.created), "nowrap"),
      c(fmtSize(clip.size), "num"),
    ],
    setup: (tr) => actionsCell(tr, button("Delete", async () => {
      const done = await askReason({
        title: `Delete the clip ${clip.recorder} recorded on "${clip.map_name}"?`,
        action: "Delete clip",
        note: "A recorder with an account gets this reason in a notification, with how to appeal.",
        run: (values) => send(`/admin/api/clips/${clip.id}/delete`, values),
      });
      if (done) leaveNote(tb, "clip:" + clip.id, `Deleted the clip by ${clip.recorder}.`);
    }, "risk end")),
  })));
}
$("#clipmore").onclick = () => loadClips(false);

// ---- feedback ----
const FB_PAGE = 25;
const STATUS_TONE = { open: "warn", pending: "warn", resolved: "good", approved: "good", rejected: "bad" };
let fbCursor = null;
let fbLoad = 0;
async function loadFeedback(reset) {
  const load = ++fbLoad;
  const box = $("#feedback");
  if (reset) { fbCursor = null; box.replaceChildren(); say($("#fbmsg"), ""); $("#nofb").hidden = true; $("#fbmore").hidden = true; }
  const q = new URLSearchParams();
  const kind = segValue("#fbkind"), status = segValue("#fbstatus");
  if (kind) q.set("kind", kind);
  if (status) q.set("status", status);
  if (fbCursor !== null) q.set("before", fbCursor);
  try {
    const items = await getJson("/admin/api/feedback?" + q);
    if (load !== fbLoad) return;
    for (const item of items) {
      box.append(feedbackCard(item));
      fbCursor = item.id;
    }
    $("#nofb").hidden = box.children.length > 0;
    setText($("#nofb"), status || kind ? "No feedback matches this filter." : "No feedback yet.");
    $("#fbmore").hidden = items.length < FB_PAGE;
  } catch (e) {
    say($("#fbmsg"), "Could not load feedback. " + e.message, true);
  }
}
/** Details behind a button: the list of what is known. */
function disclosure(label, rows) {
  const facts = h("dl", { className: "facts" }, ...rows.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
  facts.hidden = true;
  const toggle = button(label, () => {
    facts.hidden = !facts.hidden;
    toggle.setAttribute("aria-expanded", String(!facts.hidden));
  });
  toggle.setAttribute("aria-expanded", "false");
  return [toggle, facts];
}
/** Resolve and dismiss while open, reopen after; `apply(status)` changes it and returns whether it did. */
function statusButtons(item, apply) {
  return item.status === "open"
    ? [button("Resolve", () => apply("resolved"), "primary"), button("Dismiss", () => apply("dismissed"))]
    : [button("Reopen", () => apply("open"))];
}

function feedbackCard(item) {
  const card = h("article", { className: "card" });
  const state = h("span");
  const actions = h("div", { className: "actions" });
  const msg = msgLine();
  const author = item.author_account === null && item.author_name !== "Guest" ? item.author_name + " (guest)" : item.author_name;
  const [details, facts] = disclosure("Details", [
    ["Number", String(item.id)],
    ["Author", `${item.author_name}, ${item.author_account === null ? "guest" : "account " + item.author_account}, ${item.author_ip}`],
    ["Screen", item.screen || "Not given"],
    ["Context", item.context || "Not given"],
    ["Sent", new Date(item.created * 1000).toLocaleString()],
  ]);
  const box = h("textarea", { rows: 3, maxLength: 2000, placeholder: "Shown in their notifications" });
  const replyMsg = msgLine();
  const composer = h("form", { className: "composer" },
    h("label", { className: "field" }, "Message to " + item.author_name, box),
    h("div", { className: "row" }, h("button", { className: "primary" }, "Send message"), replyMsg));
  composer.hidden = true;
  composer.onsubmit = async (e) => {
    e.preventDefault();
    const body = box.value.trim();
    if (!body) return say(replyMsg, "Write a message.", true);
    if (await notify(replyMsg, { account: item.author_account }, body, "Sent.")) box.value = "";
  };
  const reply = button("Reply", () => {
    composer.hidden = !composer.hidden;
    reply.setAttribute("aria-expanded", String(!composer.hidden));
    if (!composer.hidden) box.focus();
  });
  reply.setAttribute("aria-expanded", "false");

  const paint = () => {
    state.className = "chip " + (STATUS_TONE[item.status] ?? "");
    setText(state, cap(item.status));
    actions.replaceChildren(details, ...(item.author_account === null ? [] : [reply]), ...statusButtons(item, setStatus), button("Delete", remove, "risk end"));
  };
  const setStatus = async (status) => {
    if (!await act(msg, `/admin/api/feedback/${item.id}/status`, { status }, `Marked ${status}.`, "Not changed.")) return;
    item.status = status;
    paint();
    actions.querySelector("button.primary, button:not([aria-expanded])")?.focus();
  };
  const remove = async () => {
    const done = await ask({
      title: `Delete this feedback from ${item.author_name}?`, note: "It is gone for good.", action: "Delete feedback", danger: true,
      run: () => send(`/admin/api/feedback/${item.id}/delete`),
    });
    if (done) card.replaceWith(h("p", { className: "done", role: "status" }, `Deleted the feedback from ${item.author_name}.`));
  };
  paint();
  card.append(
    h("div", { className: "card-head" }, chip(item.kind === "bug" ? "Bug" : "Idea", item.kind === "bug" ? "bad" : "accent"),
      h("h2", {}, author), item.screen ? h("span", { className: "meta" }, `on the ${item.screen} screen`) : null, state, timeEl(item.created)),
    ...clampText(item.message), facts, actions, composer, msg);
  return card;
}
onSeg("#fbkind", () => loadFeedback(true));
onSeg("#fbstatus", () => loadFeedback(true));
$("#fbrefresh").onclick = () => loadFeedback(true);
$("#fbmore").onclick = () => loadFeedback(false);
$("#noteform").onsubmit = async (e) => {
  e.preventDefault();
  const name = $("#notename").value.trim(), body = $("#notebody").value.trim();
  if (!name || !body) return say($("#notemsg"), "Write a name and a message.", true);
  if (await notify($("#notemsg"), { name }, body, `Sent to ${name}.`)) $("#notebody").value = "";
};

// ---- reports ----
const REPORT_PAGE = 25;
const REPORT_CATEGORY = { illegal: "Illegal content", harassment: "Harassment or hate", cheating: "Cheating", spam: "Spam", inappropriate: "Offensive name or map", other: "Other" };
const subjectOf = (rep) => (rep.kind === "player" ? (rep.player ? rep.player.name : "Player who left") : `Map ${rep.map.name}`);
let repOffset = 0;
let repLoad = 0;
async function loadReports(reset) {
  const load = ++repLoad;
  const box = $("#reports");
  if (reset) { repOffset = 0; box.replaceChildren(); say($("#repmsg"), ""); $("#norep").hidden = true; $("#repmore").hidden = true; }
  const q = new URLSearchParams();
  const status = segValue("#repstatus");
  if (status) q.set("status", status);
  q.set("offset", repOffset);
  try {
    const reports = await getJson("/admin/api/reports?" + q);
    if (load !== repLoad) return;
    repOffset += reports.length;
    for (const rep of reports) box.append(reportCard(rep, status));
    $("#norep").hidden = box.children.length > 0;
    setText($("#norep"), status ? `No ${status} reports.` : "No reports.");
    $("#repmore").hidden = reports.length < REPORT_PAGE;
  } catch (e) {
    say($("#repmsg"), "Could not load reports. " + e.message, true);
  }
}
function reportCard(rep, filter) {
  const card = h("article", { className: "card" });
  const state = h("span");
  const actions = h("div", { className: "actions" });
  const msg = msgLine();
  const who = (p) => `${p.name}, ${p.account === null ? "guest" : "account " + p.account}, ${p.ip}`;
  const [evidence, facts] = disclosure("Evidence", [
    ["Reporter", who(rep.reporter)],
    ...(rep.player ? [["Reported player", who(rep.player)]] : []),
    ...(rep.map ? [["Map", `${rep.map.name} by ${rep.map.author} (${rep.map.id === null ? "built in" : "library " + rep.map.id})`]] : []),
    ["Room", rep.room_code ? `${rep.room_name} (${rep.room_code})` : "Reported from the library"],
    ["Chat", rep.chat.length
      ? rep.chat.map((m) => `${new Date(m.at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}  ${m.name}: ${m.text}`).join("\n")
      : "No chat"],
  ]);
  const paint = () => {
    state.className = "chip " + (STATUS_TONE[rep.status] ?? "");
    setText(state, cap(rep.status));
    actions.replaceChildren(evidence,
      ...(rep.map && rep.map.id != null ? [button("Inspect map", () => openMapInspector(rep.map.id))] : []),
      ...statusButtons(rep, setStatus), button("Delete", remove, "risk end"));
  };
  // a report that leaves the filtered list shifts the next page up by one
  const shown = () => !filter || rep.status === filter;
  const setStatus = async (status) => {
    if (!await act(msg, `/admin/api/reports/${rep.id}/status`, { status }, `Marked ${status}.`, "Not changed.")) return;
    const was = shown();
    rep.status = status;
    repOffset += Number(shown()) - Number(was);
    paint();
    actions.querySelector("button.primary, button:not([aria-expanded])")?.focus();
  };
  const remove = async () => {
    const done = await ask({
      title: `Delete the report about ${subjectOf(rep)}?`, note: "It is gone for good, with its evidence.", action: "Delete report", danger: true,
      run: () => send(`/admin/api/reports/${rep.id}/delete`),
    });
    if (!done) return;
    if (shown()) repOffset--;
    card.replaceWith(h("p", { className: "done", role: "status" }, `Deleted the report about ${subjectOf(rep)}.`));
  };
  paint();
  card.append(
    h("div", { className: "card-head" }, chip(REPORT_CATEGORY[rep.category] ?? rep.category, "bad"),
      h("h2", {}, subjectOf(rep)), state, timeEl(rep.created)),
    ...clampText(rep.reason),
    h("p", { className: "meta" }, `Reported by ${rep.reporter.name}` + (rep.room_code ? ` in ${rep.room_name} (${rep.room_code})` : " from the map library")),
    facts, actions, msg);
  return card;
}
onSeg("#repstatus", () => loadReports(true));
$("#reprefresh").onclick = () => loadReports(true);
$("#repmore").onclick = () => loadReports(false);

// ---- accounts ----
const ACCOUNT_PAGE = 25;
let accounts = [];
let suspended = new Set();
async function loadAccounts() {
  const q = $("#accq").value;
  try {
    const [found, { suspensions }] = await Promise.all([getJson("/admin/api/accounts?q=" + encodeURIComponent(q)), getJson("/admin/api/sanctions")]);
    if (q !== $("#accq").value) return;
    accounts = found;
    suspended = new Set(suspensions.map((x) => x.account_id));
    say($("#accmsg"), "");
    setText($("#accsub"), found.length >= ACCOUNT_PAGE ? `The newest ${ACCOUNT_PAGE} matches. Search to find others.` : `${plural(found.length, "account")}.`);
    renderAccounts();
  } catch (e) {
    say($("#accmsg"), "Could not load accounts. " + e.message, true);
  }
}
function roleInk(hex) {
  const n = parseInt(hex.slice(1), 16);
  const lin = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  const lum = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return lum > 0.18 ? "#0a0a0a" : "#ffffff";
}
function roleHtml(role) {
  if (!role?.label) return `<span class="muted">No role</span>`;
  const bg = /^#[0-9a-f]{6}$/i.test(role.color ?? "") ? role.color : "";
  return `<span class="chip role"${bg ? ` style="background:${bg};color:${roleInk(bg)}"` : ""}>${esc(role.label)}</span>`;
}
function renderAccounts() {
  const tb = $("#accounts tbody");
  $("#noacc").hidden = accounts.length > 0;
  setText($("#noacc"), $("#accq").value ? "No account has that name." : "No accounts yet.");
  syncRows(tb, accounts.map((a) => ({
    key: "acc:" + a.id,
    cells: [
      c(`<span class="name">${esc(a.name)}</span>${suspended.has(a.id) ? ` ${chipHtml("Suspended", "bad")}` : ""}`, "full nowrap"),
      c(roleHtml(a.role)),
      c(a.xp, "num"),
      c(timeHtml(a.created), "nowrap"),
    ],
    setup: (tr) => actionsCell(tr,
      button("Set role", () => setRole(tr)),
      button("Set password", () => setPassword(tr)),
      button("Rename", () => renameAccount(tr)),
      button("Suspend", () => suspendAccount(tr), "risk end"),
      button("Delete", () => deleteAccount(tr), "risk")),
    sync: (tr) => { tr.item = a; },
  })));
}
async function setRole(tr) {
  const a = tr.item;
  let role, color;
  const done = await ask({
    title: "Role of " + a.name,
    note: "Shown on their profile. An empty role removes it.",
    action: "Save role",
    fields: [
      { name: "role", label: "Role", value: a.role?.label, maxlength: 24 },
      { name: "color", label: "Colour", value: a.role?.color, maxlength: 7, placeholder: "#5cc8ff", hint: "A hex colour. Empty for the default.", check: (v) => (v && !/^#[0-9a-f]{6}$/i.test(v) ? "Write a colour like #5cc8ff, or leave it empty." : null) },
    ],
    run: (v) => {
      role = v.role;
      color = v.role && v.color ? v.color : null;
      return send(`/admin/api/accounts/${a.id}/role`, { role, color });
    },
  });
  if (!done) return;
  a.role = role ? { label: role, color } : undefined;
  renderAccounts();
  say(rowMsg(tr), role ? "Role saved." : "Role removed.");
}
async function setPassword(tr) {
  const a = tr.item;
  const done = await ask({
    title: "New password for " + a.name,
    note: "They are signed out everywhere.",
    action: "Set password",
    fields: [{ name: "password", label: "Password", type: "password", required: "Write a password." }],
    run: (v) => send(`/admin/api/accounts/${a.id}/password`, v),
  });
  if (done) say(rowMsg(tr), "Password set.");
}
async function renameAccount(tr) {
  const a = tr.item, old = a.name;
  let next;
  const done = await askReason({
    title: "Rename " + old, action: "Rename", name: old, danger: false,
    run: (v) => { next = v.name; return send(`/admin/api/accounts/${a.id}/rename`, v); },
  });
  if (!done) return;
  a.name = next;
  renderAccounts();
  say(rowMsg(tr), `Renamed from ${old}.`);
}
async function suspendAccount(tr) {
  const a = tr.item;
  let days;
  const done = await ask({
    title: `Suspend ${a.name}?`,
    note: "The player cannot sign in while suspended.",
    action: "Suspend",
    danger: true,
    fields: [
      { name: "days", label: "Days", type: "number", hint: "Empty suspends for good.", check: (v) => (v && !(Number.isInteger(Number(v)) && Number(v) >= 1) ? "Days is a whole number, 1 or more." : null) },
      { name: "reason", label: "Reason", type: "textarea", maxlength: 500, required: "Write a reason.", hint: "Shown to the player and in the list of bans." },
      REPORTED,
    ],
    run: (v) => {
      days = v.days ? Number(v.days) : null;
      return send(`/admin/api/accounts/${a.id}/suspend`, { reason: v.reason, reported: v.reported, ...(days ? { days } : {}) });
    },
  });
  if (!done) return;
  suspended.add(a.id);
  renderAccounts();
  say(rowMsg(tr), days ? `Suspended for ${plural(days, "day")}.` : "Suspended for good.");
}
async function deleteAccount(tr) {
  const a = tr.item;
  const done = await ask({
    title: `Delete the account ${a.name}?`,
    note: "This removes the account and everything it owns. Do it when the player asks; to punish, suspend instead. It cannot be undone.",
    action: "Delete account",
    danger: true,
    run: () => send(`/admin/api/accounts/${a.id}/delete`),
  });
  if (done) leaveNote($("#accounts tbody"), "acc:" + a.id, `Deleted ${a.name}.`);
}
$("#accq").oninput = () => { clearNotes(); loadAccounts(); };

// ---- bans ----
async function loadSanctions() {
  try {
    renderSanctions(await getJson("/admin/api/sanctions"));
    say($("#sancmsg"), "");
  } catch (e) {
    say($("#sancmsg"), "Could not load bans. " + e.message, true);
  }
}
function renderSanctions(s) {
  const tb = $("#sanctions tbody");
  const rows = [
    ...s.suspensions.map((x) => ({ kind: "Suspended account", subject: x.name, x, lift: { title: `Lift the suspension of ${x.name}?`, action: "Lift suspension", done: `Lifted the suspension of ${x.name}.`, path: `/admin/api/accounts/${x.account_id}/unsuspend`, body: {} } })),
    ...s.ip_bans.map((x) => ({ kind: "IP ban", subject: x.ip, x, lift: { title: `Lift the ban on ${x.ip}?`, action: "Lift ban", done: `Lifted the ban on ${x.ip}.`, path: "/admin/api/ip-bans/lift", body: { ip: x.ip } } })),
  ];
  $("#nosanc").hidden = rows.length > 0;
  syncRows(tb, rows.map(({ kind, subject, x, lift }) => ({
    key: `${kind}:${x.id}`,
    cells: [
      c(chipHtml(kind, "bad"), "nowrap"),
      c(`<span class="address">${esc(subject)}</span>`),
      c(esc(x.reason), "full wrap"),
      c(x.until == null ? "Never" : timeHtml(x.until), "nowrap"),
    ],
    setup: (tr) => actionsCell(tr, button(lift.action, async () => {
      const done = await ask({ title: lift.title, note: "They can play again at once.", action: lift.action, run: () => send(lift.path, lift.body) });
      if (done) leaveNote(tb, `${kind}:${x.id}`, lift.done);
    })),
  })));
}
$("#banform").onsubmit = async (e) => {
  e.preventDefault();
  const ip = $("#banip").value.trim(), reason = $("#banreason").value.trim(), days = Number($("#bandays").value);
  if (!ip || !reason) return say($("#banmsg"), "An IP ban needs an address and a reason.", true);
  if (!Number.isInteger(days) || days < 1 || days > 365) return say($("#banmsg"), "IP bans last 1 to 365 days.", true);
  say($("#banmsg"), "");
  const done = await ask({
    title: `Ban ${ip} for ${plural(days, "day")}?`,
    note: "Nobody at this address can connect while the ban lasts.",
    action: "Ban IP address",
    danger: true,
    fields: [REPORTED],
    run: (v) => send("/admin/api/ip-bans", { ip, reason, days, reported: v.reported }),
  });
  if (!done) return;
  say($("#banmsg"), `Banned ${ip}.`);
  $("#banform").reset();
  clearNotes();
  loadSanctions();
};

// ---- logs ----
let logSeq = 0;
const logLines = [];
async function pollLogs() {
  if ($("#app").hidden) return;
  try {
    const lines = await getJson("/admin/api/logs?since=" + logSeq);
    for (const l of lines) { logSeq = Math.max(logSeq, l.seq); logLines.push(l); }
    if (logLines.length > 2000) logLines.splice(0, logLines.length - 2000);
    if (lines.length && view === "logs") drawLogs();
  } catch {
    // the next poll tries again
  }
}
function drawLogs() {
  const f = $("#logfilter").value.toLowerCase();
  const minRank = Number(segValue("#loglevel"));
  const el = $("#logs");
  el.innerHTML = logLines
    .filter((l) => (levelRank[l.level] ?? 0) >= minRank && (!f || (l.text + " " + l.target + " " + l.level).toLowerCase().includes(f)))
    .slice(-500)
    .map((l) => `<div class="${l.level}"><span title="${esc(new Date(l.time_ms).toLocaleString())}">${new Date(l.time_ms).toLocaleTimeString([], { hour12: false })}</span><span>${l.level}</span><span>${esc(l.text)}</span></div>`)
    .join("") || `<p class="muted">No lines match.</p>`;
  if ($("#logfollow").checked) el.scrollTop = el.scrollHeight;
}
onSeg("#loglevel", drawLogs);
$("#logfilter").oninput = drawLogs;
$("#logfollow").onchange = drawLogs;
$("#logclear").onclick = () => { logLines.length = 0; drawLogs(); };

// ---- session ----
function showLogin() {
  for (const d of document.querySelectorAll("dialog[open]")) d.close();
  $("#app").hidden = true;
  $("#login").hidden = false;
  $("#pw").focus();
}
function showApp() {
  $("#login").hidden = true;
  $("#app").hidden = false;
  showView(false);
  refresh();
  pollLogs();
}
$("#loginform").onsubmit = async (e) => {
  e.preventDefault();
  if (!$("#pw").value) return say($("#loginerr"), "Write the password.", true);
  say($("#loginerr"), "", true);
  try {
    const r = await fetch("/admin/api/login", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: $("#pw").value }) });
    if (!r.ok) return say($("#loginerr"), await errorText(r), true);
    $("#pw").value = "";
    showApp();
  } catch {
    say($("#loginerr"), "The server does not answer.", true);
  }
};
$("#logout").onclick = async () => { await fetch("/admin/api/logout", { method: "POST", credentials: "same-origin" }); showLogin(); };

async function refresh() {
  if ($("#app").hidden) return;
  try {
    const r = await api("/admin/api/state");
    if (r.ok) renderState(await r.json());
    $("#offline").hidden = r.ok;
  } catch {
    $("#offline").hidden = false;
  }
}
setInterval(refresh, 1000);
setInterval(() => {
  if ($("#app").hidden) return;
  if (view === "overview") loadOverview();
  else refreshList();
}, 3000);
setInterval(pollLogs, 1500);
setInterval(pollView, 120);

fetch("/admin/api/session", { credentials: "same-origin" })
  .then((r) => r.json())
  .then((s) => (s.admin ? showApp() : showLogin()))
  .catch(showLogin);
