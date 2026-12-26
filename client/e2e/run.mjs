// Browser end-to-end suite: drives the real UI of the built server (--dist or NEOBOX_DIST) in headless browsers and reports one
// line per scenario. Every scenario gets its own server (fresh database) unless it brings a topology of its own.
//
// Usage: `bun run e2e [--jobs N] [--engines chromium,firefox,webkit] [--shard K/N] [name-substring ...]`
//   --jobs N           run N scenarios at a time (env NEOBOX_E2E_JOBS, default 1)
//   --engines a,b,c    run every scenario on each engine, one browser per engine (env NEOBOX_ENGINE, default chromium)
//   --shard K/N        run the Kth of N equal shares of the work: shards 1/N to N/N cover the suite on N machines
// Scenarios that bind WebRTC to the LAN (rtcServer share one fixed executable path), assert timing budgets, steer a player in
// real time, watch every frame (on a busy machine they would see fewer, and miss a jump) or go fullscreen (Firefox refuses it
// beside other windows) are `serial`: they run alone, after the others. `wire` ones open no page and mostly wait on a socket:
// they start at once and run beside all of them.
// Exit status: 0 when every scenario passed or was skipped, 1 on any failure, 2 on bad usage.

import { existsSync } from "node:fs";
import path from "node:path";
import {
  DIST_DIR,
  launchEngine,
  PANIC_RE,
  rtcServer,
  runCleanups,
  Scenario,
  SHOTS_DIR,
  startServer,
  sleep,
} from "./lib.mjs";
import { scenarios } from "./scenarios.mjs";

const ENGINES = ["chromium", "firefox", "webkit"];
const USAGE = "usage: bun run e2e [--jobs N] [--engines chromium,firefox,webkit] [--shard K/N] [name-substring ...]";

function usage(message) {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

const flags = {};
const filters = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  const eq = arg.indexOf("=");
  const flag = arg.startsWith("--") ? (eq > 0 ? arg.slice(0, eq) : arg) : null;
  if (flag === "--jobs" || flag === "--engines" || flag === "--shard") {
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined) usage(`${flag} needs a value`);
    flags[flag.slice(2)] = value;
  } else if (arg.startsWith("--")) {
    usage(`unknown option ${arg}`);
  } else {
    filters.push(arg.toLowerCase());
  }
}

const jobsText = flags.jobs ?? process.env.NEOBOX_E2E_JOBS ?? "1";
const jobs = Number(jobsText);
if (!Number.isInteger(jobs) || jobs < 1) usage(`--jobs must be a whole number of at least 1, got "${jobsText}"`);

const engines = (flags.engines ?? process.env.NEOBOX_ENGINE ?? "chromium").split(",").map((e) => e.trim());
for (const engine of engines) {
  if (!ENGINES.includes(engine)) usage(`unknown engine "${engine}"`);
}
if (new Set(engines).size !== engines.length) usage(`--engines lists an engine twice: ${engines.join(",")}`);

const [shard, shards] = (flags.shard ?? "1/1").split("/").map(Number);
if (!Number.isInteger(shard) || !Number.isInteger(shards) || shard < 1 || shard > shards) {
  usage(`--shard must be K/N with K from 1 to N, got "${flags.shard}"`);
}

/**
 * Seconds the long scenarios take on GitHub's runners; any other takes about 4. They split the shards and start the long ones
 * first, nothing else: a stale number costs time, never a scenario.
 */
const SECS = {
  "version editor keeps unsaved work": 68,
  "update in practice": 50,
  "update while a match runs": 25,
  "version prompt and reload": 67,
  "inv match quick xp": 25,
  "wip mark desktop": 40,
  "wip mark phone": 40,
  "wip mark landscape phone": 40,
  "version mid-match restart": 36,
  "steady page entry": 29,
  "resync keeps map": 27,
  "inv rooms race pb": 25,
  "inv rooms chat teams": 24,
  "inv rooms map commands": 24,
  "editor room map refused": 24,
  "inv accounts modal escape then navigate": 23,
  "liveness blackhole": 22,
  "inv match gamepad actions": 21,
  "inv rooms kick leaves in place": 17,
  "inv match gamepad": 17,
  "inv rooms match record end": 16,
  "inv match defaults": 16,
  "inv match team change clock": 16,
  levels: 16,
  "inv rooms chat kick ban": 16,
  "steady screen changes": 16,
  "steady scrollbars": 14,
  "inv match postgame": 14,
  "inv match chat colours": 14,
  "inv match chat history": 10,
  "inv rooms chat notices": 14,
  "quick leave repeat": 13,
  "inv match round card": 13,
  "editor two tabs": 13,
};
const secs = (scenario) => SECS[scenario.name] ?? 4;

/** Scenarios that cannot share the machine with others: LAN WebRTC (one executable path), timing budgets, frame by frame checks. */
const isSerial = (scenario) => scenario.serial === true || scenario.topology === rtcServer || scenario.webrtc === true;

/** What a scenario takes from its shard: a serial one holds every job, a wire one next to nothing. */
const cost = (scenario) => (scenario.wire ? 1 : isSerial(scenario) ? secs(scenario) * jobs : secs(scenario));

/** This machine's share of `list`: the costliest first, each to the shard with the least to do. Every shard computes the same split. */
function share(list) {
  const load = new Array(shards).fill(0);
  const mine = new Set();
  for (const s of [...list].sort((a, b) => cost(b) - cost(a))) {
    const k = load.indexOf(Math.min(...load));
    load[k] += cost(s);
    if (k === shard - 1) mine.add(s);
  }
  return list.filter((s) => mine.has(s));
}

const selected = share(scenarios.filter((s) => filters.length === 0 || filters.some((f) => s.name.toLowerCase().includes(f))));

if (!existsSync(path.join(DIST_DIR, "client", "index.html"))) {
  console.error(`no server build at ${DIST_DIR}. Run \`bash deploy/build.sh\` first (or set NEOBOX_DIST).`);
  process.exit(2);
}
if (selected.length === 0) {
  console.error(`no scenario matches ${filters.join(", ")}`);
  process.exit(2);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    void runCleanups().finally(() => process.exit(130));
  });
}

const SCENARIO_TIMEOUT_MS = Number(process.env.NEOBOX_E2E_SCENARIO_TIMEOUT_MS) || 180_000;

/** Fails a scenario that runs past the limit, so one hung page cannot block the suite. */
function withDeadline(promise, limitMs) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${limitMs / 1000}s`)), limitMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** Where in the scenarios an error came from (" at file.mjs:61 < file.mjs:1290"): its stack without the shared helpers. */
function origin(err) {
  const frames = [...(err?.stack ?? "").matchAll(/[\\/]e2e[\\/]((?!lib\.mjs|run\.mjs)[\w.-]+\.mjs:\d+)/g)].map((m) => m[1]);
  return frames.length === 0 ? "" : ` at ${frames.join(" < ")}`;
}

/** Runs `items` through `limit` concurrent workers; each item's `run` records its own outcome and never throws. */
async function runPool(items, limit) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await items[next++].run();
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

const multi = engines.length > 1;
const started = Date.now();
console.log(`neobox e2e: ${selected.length} scenario(s) on ${engines.join(", ")}, jobs ${jobs} (dist ${DIST_DIR})`);

const browsers = new Map();
await Promise.all(engines.map(async (engine) => browsers.set(engine, await launchEngine(engine))));

/** One entry per (engine, scenario) in suite order; `status` is ok | fail | skip; `details` lines follow a failure. */
const outcomes = [];
const wire = [];
const parallel = [];
const serial = [];

for (const engine of engines) {
  const browser = browsers.get(engine);
  for (const scenario of selected) {
    const label = multi ? `${scenario.name} [${engine}]` : scenario.name;
    const outcome = { label, status: "ok", line: "", details: [] };
    outcomes.push(outcome);
    let reason = scenario.skip ?? null;
    if (scenario.webrtc && !browser.webrtc) reason = `${engine} has no RTCPeerConnection`;
    // Raw-socket and HTTP checks open no page: the first engine of the run covers them.
    if (scenario.wire && engine !== engines[0]) reason = `no browser page: ran on ${engines[0]}`;
    if (scenario.cdp && engine !== "chromium") reason = "raw touch input needs Chromium's DevTools protocol";
    if (reason) {
      outcome.status = "skip";
      outcome.line = `skip ${label}: ${reason}`;
      console.log(outcome.line);
      continue;
    }
    const task = { secs: secs(scenario), run: () => runTask(scenario, browser, label, outcome) };
    (scenario.wire ? wire : isSerial(scenario) ? serial : parallel).push(task);
  }
}

/**
 * Starts the scenario's own server (or its topology), runs it, and records the outcome in `outcome`. Never throws.
 * The live line is printed on completion; failure details (screenshots, server logs) are printed in suite order by
 * the summary, so the output stays readable whatever the completion order was.
 */
async function runTask(scenario, browser, label, outcome) {
  const s = new Scenario(label, { browser, base: null, output: null, nodeBase: null });
  const t0 = Date.now();
  let world = null;
  let error = null;
  let where = "";
  let detail = "";
  try {
    detail = (await withDeadline(
      (async () => {
        world = scenario.topology ? await scenario.topology() : await startServer();
        s.env.base = world.base;
        s.env.output = world.output;
        s.env.nodeBase = world.nodeBase ?? null;
        return scenario.run(s);
      })(),
      scenario.timeoutMs ?? SCENARIO_TIMEOUT_MS,
    )) ?? "";
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    where = origin(err);
  }
  const problems = s.problems();
  const panic = PANIC_RE.exec(world?.output() ?? "");
  if (panic) problems.push(`the server panicked: ${panic[0]}`);
  if (!error && problems.length > 0) error = problems.join("; ");
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  if (error) {
    const shots = await s.screenshot();
    outcome.status = "fail";
    outcome.line = `FAIL ${label} (${secs}s)${where}: ${error}`;
    outcome.details = [
      ...shots.map((file) => `     screenshot ${path.relative(SHOTS_DIR, file)}`),
      ...(world ? [`server logs:\n${world.output()}`] : []),
    ];
  } else {
    outcome.line = `ok   ${label} (${secs}s)${detail ? `: ${detail}` : ""}`;
  }
  console.log(outcome.line);
  await Promise.race([s.close(), sleep(10_000)]); // a hung page must not stall the suite
  await world?.stop().catch((err) => console.error(`stopping ${label}'s server failed: ${err.message}`));
}

parallel.sort((a, b) => b.secs - a.secs); // no long one is left to run by itself at the end
const waiting = runPool(wire, wire.length);
await runPool(parallel, jobs);
await runPool(serial, 1);
await waiting;

const failed = outcomes.filter((o) => o.status === "fail").length;
const skipped = outcomes.filter((o) => o.status === "skip").length;
console.log(`\nsummary:`);
for (const outcome of outcomes) {
  console.log(outcome.line);
  for (const line of outcome.details) console.log(line);
}
console.log(
  `${outcomes.length - failed - skipped}/${outcomes.length} scenarios passed${skipped ? `, ${skipped} skipped` : ""}, ${failed} failed in ${((Date.now() - started) / 1000).toFixed(1)}s`,
);
await runCleanups();
process.exit(failed > 0 ? 1 : 0);
