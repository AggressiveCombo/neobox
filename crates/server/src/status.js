(() => {
  // Match the player's saved neobox theme, font, text scale and reduced-motion preferences.
  try {
    const raw = localStorage.getItem("neobox.prefs");
    if (raw) {
      const p = JSON.parse(raw);
      const root = document.documentElement;
      if (p.theme === "dark" || p.theme === "light") root.dataset.theme = p.theme;
      if (p.readableFont) root.dataset.font = "readable";
      if (typeof p.textScale === "number" && p.textScale >= 1 && p.textScale <= 1.5) {
        root.style.setProperty("--text-scale", String(p.textScale));
      }
      if (p.motion === "reduce") root.dataset.motion = "reduce";
    }
  } catch {
    // Storage unavailable or malformed: fall back to system color-scheme.
  }

  const $ = (id) => document.getElementById(id);
  const banner = $("banner");
  const headline = $("headline");
  const meta = $("meta");
  const kOnline = $("k-online");
  const kRooms = $("k-rooms");
  const kMatches = $("k-matches");
  const kUptime = $("k-uptime");
  const servicesEl = $("services");
  const nodesEl = $("nodes");
  const buildEl = $("build");
  const refreshBtn = $("refresh");

  function fmtUptime(secs) {
    const s = Math.max(0, Math.floor(Number(secs) || 0));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s % 60}s`;
    return `${s}s`;
  }

  function makeRow(name, detail, stateClass, label) {
    const li = document.createElement("li");
    li.className = "row";

    const left = document.createElement("div");
    left.className = "row-text";
    const title = document.createElement("div");
    title.className = "row-name";
    title.textContent = name;
    left.append(title);
    if (detail) {
      const sub = document.createElement("div");
      sub.className = "row-detail";
      sub.textContent = detail;
      left.append(sub);
    }

    const pill = document.createElement("span");
    pill.className = `pill ${stateClass}`;
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.setAttribute("aria-hidden", "true");
    pill.append(dot, document.createTextNode(label));

    li.append(left, pill);
    return li;
  }

  function setBanner(cls, text, detail) {
    banner.className = `banner ${cls}`;
    headline.textContent = text;
    meta.textContent = detail;
  }

  let busy = false;
  async function load() {
    if (busy) return;
    busy = true;
    const t0 = performance.now();
    try {
      const res = await fetch("/api/status", { cache: "no-store", headers: { accept: "application/json" } });
      const ms = Math.max(1, Math.round(performance.now() - t0));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      const now = new Date().toLocaleTimeString();

      if (d.ok) {
        setBanner("is-ok", "All systems operational", `${ms} ms · checked ${now}`);
      } else {
        setBanner("is-warn", "Degraded performance", `${ms} ms · checked ${now}`);
      }

      kOnline.textContent = String(d.online ?? 0);
      kRooms.textContent = String(d.rooms ?? 0);
      kMatches.textContent = String(d.matches ?? 0);
      kUptime.textContent = fmtUptime(d.uptime_secs);
      buildEl.textContent = d.build ? `Build: ${d.build}` : "Build: dev";

      const svcRows = (d.services || []).map((s) =>
        makeRow(
          s.name,
          s.detail,
          s.status === "operational" ? "is-ok" : s.status === "degraded" ? "is-warn" : "is-bad",
          s.status === "operational" ? "Operational" : s.status === "degraded" ? "Degraded" : "Down",
        ),
      );
      servicesEl.replaceChildren(...svcRows);

      const nodeRows = (d.nodes || []).map((n) => {
        const region = n.region || n.country || "Default";
        const detail = `${region} · ${n.online} online · ${n.rooms} rooms · ${n.matches} live`;
        return makeRow(n.name, detail, "is-ok", "Operational");
      });
      nodesEl.replaceChildren(...nodeRows);
    } catch {
      const now = new Date().toLocaleTimeString();
      setBanner("is-bad", "Server unreachable", `checked ${now}`);
    } finally {
      busy = false;
    }
  }

  refreshBtn.addEventListener("click", () => void load());
  void load();
  setInterval(() => {
    if (!document.hidden) void load();
  }, 10000);
})();
