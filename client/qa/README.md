# client/qa instruments

Headless browser instruments for the neobox client. Each one drives the built client (`NEOBOX_DIST`) against a fresh server and writes JSON + markdown records. Run from `client/`.

## Common rules

- Browsers start only through `launchEngine(name)` in `client/e2e/lib.mjs`. It mutes every context (firefox gets a null audio device). Do not call `chromium.launch` / `firefox.launch` / `webkit.launch` directly.
- Headless only. Port 8080 is never used (`startServer` picks a free port with a fresh DB).
- Capabilities differ by engine. CDP-only features (network/CPU throttling, heap, raw WebSocket where noted, long tasks, CLS) run on chromium only. Elsewhere they record `N/A` with the probe value.
- Reaching a home destination is part of the drum (`navTo` in `client/e2e/lib.mjs`). When the drum cannot reach or open a destination, the helper throws `NavError`, and `Results.case` records the case as `nav-error`, not `fail`. A `nav-error` is not a product verdict: the case never reached the feature under test. Investigate every one before the run counts. `writeIndex` counts them apart from failing cases.

### Environment variables

| Variable | Default | Used by |
| --- | --- | --- |
| `NEOBOX_DIST` | none, required (or `--dist <build dir>`); the path and its `BUILT_FROM` are printed at start | all (`lib-qa.mjs`, `sweep.mjs`, `e2e/lib.mjs`) |
| `QA_OUT` | `neobox-scratch/qa/round0-perf` (lib-qa); per-instrument defaults noted below | all record instruments |
| `QA_ENGINES` | `chromium,firefox,webkit` | every instrument that runs in browsers (`selectedEngines()`) |
| `QA_SELF_TEST` | unset | instruments with a self-test: see each section |
| `QA_ONLY` | all keys | `audit.mjs` |
| `QA_INVENTORY` | session `local/INVENTORY.md` | `audit.mjs` |
| `QA_FPS_MS`, `QA_SOAK_MS`, `QA_SOAK_RUNS`, `QA_ACTION_N`, `QA_CASES` | 30000, 600000, 3, 20, all cases | `perf.mjs` |

### Output layout

- `<QA_OUT>/<instrument>-<engine>.json` and `.md`: one record per case (`pass`, `fail`, `nav-error`, `info`, metrics, detail, evidence paths).
- `<QA_OUT>/evidence/<instrument>-<engine>/`: screenshots and JSON dumps referenced by the records.
- Self-test runs overwrite the same files, so use a separate `QA_OUT` for them.

## perf.mjs

Rubric D12. Load time, LCP, CLS, frame pacing and a heap soak.

- Command: `cd client && QA_OUT=<dir> bun qa/perf.mjs`
- Engines: all three. Banded (9-level gates) on chromium only; firefox and webkit are measured and reported as info. CDP-only cases are N/A off chromium.
- Cases: `probe`, `load.none.{webgpu,webgl2}` (3 cold loads each, worst run), `load.fast3g`, `load.slow3g`, `fps.{practice,match}.{webgpu,webgl2}` and the `.cpu4x` variants (chromium), `soak.t1m.run{1..3}` and `soak.t3t4x.run{1..3}` (chromium, default 10 min each), and the action-latency cases `ui.<name>.{t1m,t3t4x}` (chromium, `ui.actionMs.p95.<action>`, n = `QA_ACTION_N` per action, gate p95 < 300 ms).
- Heavy surfaces (RUBRIC rev8b): `ui.replay` (openReplay, seekReplay on `fixtures/active-4min.nbreplay`, a 4-minute two-player match with both players active), `ui.stressEditor` (openEditorMap, editorSelect, editorDrag, testPlayStart on `fixtures/stress-map.json`, 1500 bodies, loaded as the editor draft), `ui.libraryMore` (More maps on pages of 24 served by the instrument, so only the client's cost is timed). A surface a player can fill with large content is measured with large content.
- Soak metric: `perf.heapMB.endMinusStartPct` compares the median of 3 heap samples after a 60 s warm-up with the median of the last 3, so JIT warm-up is not counted as retention; the slope and the 15 % band are unchanged. The soak runs with no e2e pixel probe (`startPractice` `pixels: false`). Details in `PERF.md`.
- Renderer: `webgl2` hides `navigator.gpu` before the app boots; the case fails if the app reports another renderer. `webgpu` is N/A when the probe finds no `navigator.gpu`.
- Self-test: `QA_SELF_TEST=jank` (busy main thread during the fps cases; must fail the fps gates), `QA_SELF_TEST=leak` (retained heap during soak; must fail the soak gates) or `QA_SELF_TEST=action` (busy time inside every action window; must fail every `ui.*` case). `QA_CASES` limits the run to matching case ids, e.g. `QA_CASES='^ui\.(replay|stressEditor|libraryMore)\.' QA_ENGINES=chromium`.
- Known limits: LCP and CLS support is read from the probe (`probe.lcpSupported`, `probe.clsSupported`); where an engine does not report the entry the case records the miss rather than inventing a value. Soak uses the practice mode only.
- Full details and gates: `PERF.md`.

## pwa.mjs

Installed-app manifest, the home menu in display-mode standalone, and audio before the first gesture.

- Command: `cd client && bun qa/pwa.mjs`
- Engines: all three. `menu-standalone` runs on chromium (real `matchMedia` override); other engines record info.
- Outputs: `pwa-<engine>.{json,md}`.
- Self-test: `QA_SELF_TEST=manifest` (display, theme colour and maskable icon broken; must fail `pwa.manifest.ok`), `standalone` (manifest `start_url` points at a missing page; must fail), `audio` (`play()` faked to resolve and an element plays at load; must fail `audio.startedBeforeGesture`).
- Known limit: standalone display-mode is probed through a `matchMedia` override because CDP display-mode emulation has no effect in this build.

## security.mjs

XSS payload injection, server name limit, WebSocket origin check, chat rate limit and the per-player profanity filter (RUBRIC D24, section 9.1).

- Command: `cd client && QA_OUT=<dir> node qa/security.mjs`
- Engines: XSS, chat rate-limit and profanity cases on every selected engine; raw origin, name and moderation cases on chromium only (others get an info row).
- Keys: `sec.xss.hits` (0 passes), `sec.server.nameLimit`, `sec.ws.originRejected`, `sec.chat.rateLimited`, `sec.profanity.viewerMasked`, `sec.mod.muteBlocked`, `sec.mod.kickVisible`, `sec.chat.dupDelivered` (0 passes), `sec.typing.relayed` (0 passes). The moderation case (`mod`) is raw WebSocket: a host, a guest and a watcher share a room; a control typing signal must reach the host; one chat line must reach the watcher once; the host mutes the guest (its chat must be refused with `muted` and not reach the host, its typing must not reach the host); the host kicks the guest (the guest must get a `kicked` reason).
- Self-test (`QA_SELF_TEST`): `xss` (unsafe `innerHTML` into `h1.room-title`), `namelimit` (valid 15-char name sent where a 16-char refusal is expected), `origin` (allowed origin sent where a refusal is expected), `ratelimit` (3 chats where 20 are expected), `profanity` (the raw host sends a clean line where a masked profane word is expected), `mute` (the host skips the mute frame where the guest is expected to be refused). Only that key's case runs and it must FAIL.
- Known limit: each case opens its own page and server. `xss` hits are read from `window.__xssHits` and `window.__xss`, which an init script defines before page code (`openPage`). `profanity` checks the filter: a raw-WebSocket host (client bypassed) creates a room, a browser viewer joins it and sees `fuck` as typed (default prefs; the server does not mask words); the viewer then leaves, turns "Filter profanity" on under Settings > Chat, rejoins, and must see `shit` as `****`. It runs on every engine. Firefox and WebKit ignore `Navigated away from page` errors in the xss and profanity cases: the viewer navigates on purpose, and those engines report the app's in-flight calls as that error. The raw origin and name cases run on chromium only.

## social.mjs

Two-client and multi-client room flows, HUD ping badge, Browse room count, presence latency (RUBRIC D17).

- Command: `cd client && QA_OUT=<dir> node qa/social.mjs`
- Engines: every case runs on every engine (chromium, firefox, webkit), twice: desktop (1280x800 mouse) and phone (touch, landscape 844x390, `social.phone` = 1). Chromium also copies the invite through the clipboard; firefox and webkit open the invite URL.
- Keys: `social.twoClient.pass`, `social.multi.pass` (N = min(4, room capacity)), `social.ping.error.ms` (<= 10), `social.ping.updateMs`, `social.roomList.counts.ok`, `social.presence.latencyMs` (<= 1000). Case ids carry a `.phone` suffix for the phone variant.
- Each case starts a fresh server and drives the real UI. After the match ends the host sees the postgame modal; the flow clicks "Back to room" on every client before the leave buttons.
- Ping: `social.ping.error.ms` compares the HUD badge with the stats-overlay RTT row. Both read `state.stats.rttMs` (game.ts `engine.rtt()`), so a gap means a stale or mid-update read. Chromium judge round 4 (28 ms vs 0 ms) did not reproduce on HEAD: desktop and phone both 1 ms vs 1 ms, max diff 0.
- Self-test (`QA_SELF_TEST`): `twoclient` (guest never joins; `twoClient.pass` must be 0), `multi` (last client never joins; `multi.pass` must be 0), `ping` (badge pinned to "250 ms"; `ping.error.ms` > 10), `presence` (host inbound messages delayed 1500 ms; latency > 1000), `roomcount` (phantom room card; `roomList.counts.ok` 0). Only that key's desktop case runs.
- Known limit: multi needs N clients on distinct IPs; capacity is the room `max_players` clamped to `NEOBOX_MAX_PLAYERS` (default 32).

## motion.mjs

Transition settle time (RUBRIC D20 `motion.transition.ms`): menu modal open and close, and scene transitions (menu to browse, browse to room, room to match).

- Command: `cd client && QA_OUT=<dir> node qa/motion.mjs`
- Engines: all three, desktop only (1280x800).
- Method: two idle screenshots 250 ms apart find the pixels that animate with no trigger (canvas arenas, match playfield); they are masked from every frame of that case, and `motion.masked.px` is their count. Then the trigger, then viewport screenshots until two consecutive sample pairs each change < 0.5% of unmasked pixels (per-pixel sum of channel deltas > 24, the image.mjs test). The settle time is the sample from which the region stayed stable, measured from just before the trigger. A case fails when more than half the screenshot animates while idle (nothing left to measure).
- Cases and limits: `ui.modal.open.news`, `ui.modal.close.news`, `ui.modal.open.createRoom` (300 ms); `scene.menu.browse`, `scene.browse.room`, `scene.room.match` (400 ms). A case also fails when no change follows the trigger, when the region is not stable within 3000 ms, or when the destination screen is not reached.
- Resolution: a Playwright screenshot takes tens of ms, so the RUBRIC's 16 ms sample period is not reachable. Read `motion.sample.ms` (median interval between samples) next to every value; the settle time is only as fine as that period. Timing on a busy host is provisional.
- Keys: `motion.transition.ms`, `motion.transition.limit`, `motion.samples`, `motion.sample.ms`, `motion.cssEnd.ms` (in-page cross-check: longest remaining finite CSS animation or transition at the trigger, from `document.getAnimations`), `motion.masked.px`.
- Self-test (`QA_SELF_TEST=janky`): every CSS animation and transition is stretched to 1500 ms with `!important`, so every case must FAIL. Use a separate `QA_OUT`.
- Not covered here: `motion.cls` (layout shift; CDP-only, chromium) and `reducedMotion.pixelDiff` (D08).

## layout.mjs (layout shift from content growth and scrollbar appearance)

- Command: `cd client && QA_OUT=<dir> bun qa/layout.mjs` (`QA_ENGINES=chromium` to limit; `QA_CASES=chat,scroll.settings` narrows by prefix). Self-test: `QA_SELF_TEST=shift` adds a 40 px margin under the chat panel after the messages, so `chat.desktop` must FAIL on every engine (separate `QA_OUT`).
- Why it exists: `motion.mjs`, `temporal.mjs`, `escapes.mjs` and the dead-control scans watch pixels, element state or clickability. None of them compares where regions sit before and after content grows or a scrollbar appears, so those shifts passed every one of them.
- Method: the bounding boxes (x, y, width, height) of the layout regions are recorded before and after the action. A region that moves or resizes by more than 0.5 px fails the case; the detail names each region with its before and after box.
- Cases: `chat.desktop` (1280x800) and `chat.phone` (390x844, Chat tab) send 10 messages in the room lobby. The server allows 3 messages in a burst and one more every 3 s, so the sends are paced; the roster, match and chat panels, chat log, dock and tabs must not move. A case that drops a message fails with the count that reached the log. The lobby scrolls its own content (`.room-content`), and the chat input sits below the fold at 1280x800 (the lobby is 965 px tall in an 800 px viewport). The first send reveals the input, which scrolls the lobby once (0 to 186 px at HEAD). The case therefore reveals the input before the baseline is taken, then fails if the lobby's scrollable height or scroll offset changes while the messages arrive (`lobby content H→H px tall`, `lobby scrolled Y→Y px`). The log keeps a fixed height and scrolls inside, so at HEAD nothing else moves; at the pre-fix build (`dist-r48`) the phone lobby grew 850→934 px and the desktop lobby scrolled 130 px.
- `scroll.<screen>.<native|nogutter>` for Settings, Friends, Library, About, Privacy and Account at 1280 wide: the menu is measured first with no scrollbar; the screen is then opened and the viewport is shortened (900, 700, 540 px) until its page scrolls. Every heading, panel, page block, button and input must keep its x and width. Chromium runs with classic scrollbars (`launchEngine(..., { scrollbars: true })`), because Playwright's default `--hide-scrollbars` makes a scrollbar take no width. `nogutter` serves the stylesheet with `scrollbar-gutter` renamed, which is what an engine without that rule (older Safari) does; the layout must hold there too. Friends has no seeded data and does not scroll: it is `info`, not a pass.
- Keys: `layout.moved` (regions that moved or resized), `layout.regions` (regions compared), `layout.scrolls` (scroll cases: the page really scrolled after the resize), `layout.moved.px` (largest move), `lobby.height` (chat cases: the lobby's scrollable height after the messages).
- Not covered here: pixel animation (`motion.mjs`) and the content of each screen.

## shift.mjs (things that move without the user asking, on every screen)

- Command: `cd client && QA_OUT=<dir> bun qa/shift.mjs` (`QA_ENGINES=chromium` to limit; `QA_CASES=tour.1366` narrows by prefix; cases are `tour.`, `guest.` and `match.` at 1920x1080, 1366x768, 1280x720, 390x844 phone and 844x390 phone landscape). Self-test: `QA_SELF_TEST=shift-inject` puts a 24 px margin over the Library page head one second in, so `tour.1920x1080` must FAIL (separate `QA_OUT`).
- Why it exists: `layout.mjs` checks a few named regions around one action with local-server timing. Real servers answer later, and pages that centre their content by its own height move it as soon as anything grows. Neither shows up that way.
- Method: API calls are held 600 ms and fonts 1200 ms. Each surface is sampled every 200 ms for 3 s after it appears: any element present in two samples whose box moved fails it, and layout-shift entries with no user input are blamed. Hub pages must share their anchors (title, Back, content column top, x and width). Actions: hover and focus on the first three buttons in view (`none`: nothing visible may move); the first collapsed control (`fold`: nothing above it moves, its row keeps its y, content outside its box keeps its x and width). Animated and transformed elements are skipped while they move; canvases and fixed overlays are not sampled.
- Surfaces: the tour (every hub page, Privacy, Terms, Doctor, the editor, the create-room dialog, a room lobby with More settings and Invite, practice play, offline Browse), the guest name field (refused and accepted names), and the in-match Menu.
- Keys: `shift.surfaces.failing`, `shift.moves`, `shift.shifts`, `shift.anchors`. The case detail names the first two movers of each failing surface; failing surfaces get a screenshot in `evidence/shift-<engine>`.


## playfield.mjs (RUBRIC D16; play-field HUD, sprite contrast, camera, hit feedback)

- Command: `cd client && QA_OUT=<dir> bun qa/playfield.mjs` (`QA_ENGINES=chromium` to limit; `PALETTES=default` to limit palettes). Env: `QA_CAM_MS` (15000), `QA_PLAY_MS` (30000).
- Engines: chromium (webgpu and webgl2), firefox and webkit (webgl2), both palettes (default and deuteranopia) at every tier viewport (T1-M to T11-T).
- Ground truth is engine state, not screenshots: a read-only init-script hook on the wasm frame exports (`window.__qaPF`) and the camera's published view (`globalThis.__qaCam`, src/camera.ts). The sprite contrast sample (T1-M, T5-T) reads the match canvas.
- Cases: `tier.<palette>.<renderer>` (HUD overlap, spawn points, contrast); `camera.<map>` (every live player in view on the four reference maps); `feedback.hit.frames` (hit feedback latency in engine ticks).
- Phone tiers: a touch-only phone welcome is dismissed after load (`dismissPhoneSplash`), since it covers the Start button.
- Outputs: `playfield-<engine>.{json,md}`; screenshots under `evidence/playfield-<engine>/`.
- Self-tests (`QA_SELF_TEST`, use a separate `QA_OUT`; each must FAIL): `hud` (a fixed box over the local sprite before each HUD sample), `contrast` (sprite fill replaced by its background before the ratio), `camera` (a fake live player in the far corner of the in-view check), `feedback` (synthetic 5-tick delay, no browser).

## robust.mjs

Console and network health, slow network, disconnect and reconnect, offline window, reload, back navigation, resize, phone rotation, tab switch, two tabs of one account, and a bad room code.

- Command: `cd client && bun qa/robust.mjs`
- Engines: all three; CDP-only parts (network profiles) on chromium.
- Fails on uncaught page errors, unexpected console errors, and unexpected failed or >= 400 requests. Deliberate faults (offline windows, the bad room) are recorded as `netExpected`, not failed.
- Outputs: `robust-<engine>.{json,md}`.
- Self-test (`QA_SELF_TEST`): `console` (console error at load), `request` (failed cross-origin request at load), `badroom` (a real room code where the unknown one is expected). Each runs only its own case (`boot.clean.webgl2` or `badroom`) and must FAIL.
- Offline (`net.offline20s.match`): the page's WebSockets go through `routeWebSocket` (`gateSocket`), which refuses every socket while the 20 s window is open. The live socket is dropped first, while the page is still online (taking the network down before the close leaves the close handshake without a reply, so no close event fires). Then the network is cut (CDP `Network.emulateNetworkConditions` offline on chromium, `setOffline` on other engines) and held for 20 s. Pass: the reconnect banner appears within 10 s, stays up for the whole window (sampled every 500 ms and checked at the end, `offline.heldToEnd`), clears after recovery, and the HUD is back.
- Tab switch (`tab.switch.match`): a second page is brought to front and the match page stays hidden for 60 s. When headless reports the page as visible, the case hides it by overriding `document.visibilityState`/`hidden` and dispatching `visibilitychange` (`tab.hiddenMethod: synthetic`). If the page still is not hidden, the case is `info` with `not exercised: the page could not be hidden`, never a pass. Pass: hidden for the whole window, visible again and HUD back on return.
- Two tabs (`two.tabs.sameAccount.match`): a guest joins the room, then the host account opens a second tab in the same context. The room must list two entries, one of them for the host account.
- Phone pages (`rotate.phone.practice`) open through `openPhoneAt`: an exact viewport, and a browserType shim so firefox and webkit resolve their device profile.

## input.mjs (QaInput-owned; CLI only)

Keyboard bindings, reserved keys, on-screen touch controls and gamepads.

- Command: `cd client && bun qa/input.mjs` (`QA_ENGINES` to narrow; `input.latency` alone via the case argument; `QA_LATENCY_SAMPLES` sets the latency sample count, default 30)
- Outputs: `input-<engine>.{json,md}`, evidence under `evidence/input-<engine>/` (`latency-samples.json` holds per-sample latency, state and control-flip values, plus rAF intervals).
- Cases: `keys.default`, `keys.reserved`, `keys.chatLeak`, `touch.buttons`, `touch.stick` (CDP touch on chromium, mouse events elsewhere), `gamepad.buttons`, `gamepad.stick` (injected standard-mapping pad), `input.latency` (all three engines).
- Signal: frame change of the practice canvas (hash per frame), idle window against held-input window. `input.latency` reads full-resolution canvas pixels in-page (`PIXEL_PROBE`, rAF readback) and the engine state (`window.__qa`), timed against a trusted ArrowRight keydown (`HOOK`, first init script).
- `keys.chatLeak`: with chat focused, each default game key is held in turn. The engine's input mask (`window1` over `window.__qa`) must stay 0 for every key and focus must stay in the chat field; after closing chat, ArrowRight must set the right bit. Pass: zero leaked keys (exact, threshold 0; the control is not canvas pixels), and the control sets the bit.
- `input.latency`: each sample walks the player to the left wall, waits until the canvas has been still 500 ms, then presses ArrowRight. `input.latency.ms` is the p95 of keydown to the first presented frame whose pixels differ from rest; `input.latency.stateMs` is the same to the first engine frame with a changed local state. Pass: p95 <= 250 ms, no sample without a presented change, no change in a frame before the keydown. `input.rafMs.off|on` are rAF intervals without and with the readback running, so the probe's own cost is visible. Runs on chromium, firefox and webkit.
- Known limits: inputs with no visible effect in the current state (rocket with no ammo, grab with no target) read as silent; the detail names them. Latency numbers measured on a loaded host are not comparable to quiet-host numbers.
- Self-test: `QA_SELF_TEST=delay-input` (ArrowRight delivered 300 ms late) must FAIL `input.latency`; `QA_SELF_TEST=chat-leak` (game keys reach the engine from the chat field) must FAIL `keys.chatLeak`. Other faults are listed in `input.mjs`.

## netgame.mjs (RUBRIC D22; netcode under impairment)

Two clients play one match while a relay on the WebSocket path delays, jitters and loses messages. Reports desync, rollback depth and whether the match survives impairment.

- Command: `cd client && node qa/netgame.mjs <chromium|firefox|webkit>` (one engine per process). `JN_CONDS` picks conditions from `rtt0,rtt100,impair,jit,loss,lat` (default `rtt0,rtt100,impair`); `JN_DUR` is the play window in ms (default 30000). Chromium runs webgpu and webgl2; firefox and webkit run webgl2.
- Outputs: `netgame-<engine>.jsonl` (one record per renderer and condition), `evidence/netgame-<engine>-<renderer>-<cond>-{host,guest}.png`, and `evidence/netgame-<engine>-<renderer>-<cond>-samples.json` (every HUD sample of the play window: the time series behind the record), under `QA_OUT`.
- Metrics: `net.desync.count` (clients whose Snapshot row showed `gap a-b` or `hash t`; threshold 0), `net.rollback.depth.p95` (last HUD `Rollback p95` sample of each client, worst of the two, at rtt100; threshold <= 8; the per-run max is kept as `rollbackP95.hostMax`/`guestMax`), `net.impair.pass` (impair condition: 1 when the match runs the full play window (`fullWindow`: each client's last sample is past `JN_DUR` and still has HUD rows; the match is set to `objectiveLimit` 99 so it cannot end early), no resync, no desync, both canvases still change and the scoreboards agree).
- Host load: the record carries `fps` (median HUD FPS per client) and `starved`: true when either FPS median is under 20 or the FPS row is missing. With no jitter and no loss, it is also true when the measured RTT median is more than 100 ms above the injected RTT (page timers slip under host load). Under jitter or loss the measured RTT follows the relay's own model, so only FPS counts there. A starved engine inflates rollback depth and can blank the scoreboard read. Such runs are provisional; rerun the condition alone before reading a failure.
- Relay is FIFO only. A WebSocket is an ordered TCP stream: each direction has one queue released strictly in order, and a lost message stalls every later one (head-of-line), as TCP does. A relay that let a later message overtake an earlier one would model a transport the game never runs on, so there is no reorder mode.

## gameplay.mjs (RUBRIC D23; hit registration and replay fidelity)

Two cases on a fixture map (one flat 12-unit platform with a pit below): a bat hit pushes a player off the platform, and the last hitter gets the KO.

- Command: `cd client && NEOBOX_DIST=<build dir> QA_OUT=<dir> node qa/gameplay.mjs`. `QA_ENGINES` and `QA_RENDERERS` narrow the cells; `QA_REPLAY_MATCHES` (default 3) and `QA_REPLAY_MS` (default 60000) size the replay case. Self-tests: `QA_SELF_TEST=hitbox|replay`.
- `gameplay.hitbox.agree` (1 = pass): both clients, no relay, each player swings point-blank `HITBOX_SWINGS` (10) times, the first presser alternating by round (a fixed order credits one direction only: the first key lands the hit before the victim's bat fires, `crates/net/tests/bat_hits.rs`). Pass: no resync, equal non-empty hit logs on both clients, scoreboards agree, at least 5 checksum frames. `gameplay.hitbox.hits.hostToGuest` and `guestToHost` report each direction; they are not passed or failed on their own.
- `replay.fidelity` (1 = pass): a match recorded with objectiveLimit 2 is replayed without seeking; its KO order and scoreboard equal the live host's, the live clients agree, and at least one KO happened. `replay.log.match` reports whether the full event log equals live.
- Hit and KO truth comes from the client logs (the `.hud-events` rows), compared client to client. No server-side hit record is read here.

## audit.mjs

Inventory coverage, copy placeholders, design token spread, dead controls and preference persistence (RUBRIC D13, D14, D18, D19).

- Command: `cd client && QA_OUT=C:/Users/aggressivecombo/neobox-scratch/qa/round0-extra node qa/audit.mjs`
- Engines: `QA_ENGINES` (default all three).
- Cases: `QA_ONLY=copy,coverage,dead,tokens,persist,accountSync` (default all). Keys: `coverage.inventory.missing`, `copy.placeholderHits`, `tokens.distinct.<fontSize|radius|padding|color>.<role>`, `tokens.distinct.fontSize.body`, `deadControl.count`, `persist.roundTrip`, `persist.accountSync` (info).
- Pass rules: coverage and copy pass at 0; tokens pass when every role/property has one value and body font sizes are <= 6; dead controls pass at 0; persist passes at 1.0.
- Self-test (`QA_SELF_TEST`): `placeholder` (copy), `inventory` (coverage), `dead` (dead controls: a control whose click only flips an attribute), `tokens` (stray button with its own radius/size), `persist` (wipes `neobox.prefs` before reload). Each runs only its own case and must FAIL.
- Phone states open with `neobox.phoneSplashSeen` set (`phoneOf`): the welcome's Play requests fullscreen, which resizes headless Firefox away from the phone viewport. The welcome keeps its own coverage in `e2e` "inv match phone splash".
- Persist selectors (radiogroups by aria-label, `label.check` switches, `.settings-nav-item`) are checked against `src/ui/screens/settings.ts`. `accountSync` is info only.
- Dead controls (`deadControl.count`, RUBRIC D14): a click is alive only when a player can see, hear or use the result within 1 s: a visible change of the viewport (changed pixels after the screen's own motion is masked out, read from screenshots at 340 to 1000 ms), a navigation, a request the click causes (a fetch, an XHR send, or a text WebSocket send made while that click's event dispatch runs, or in the promise jobs it queues; timers, pings, presence polls and binary input frames never credit a click), a download, a sound, or a focus move to a focus-visible control. A DOM, attribute or state change with nothing on screen is dead. Each state runs desktop and phone. Before the first click the screen is warmed up: reduced motion (emulated) holds the menu's recorded clip on one still frame so its motion is not read as an effect. A click runs only on a screen at rest (two frames 250 ms apart, no change outside the idle mask); a screen that is moving or was changed by the previous click is reopened first, so a toggle such as Pause clip / Play clip cannot leave the next control clicked on a moving screen. Skipped controls name their reason; a control whose effect is invisible by design goes in `INVISIBLE` with a reason and is reported as invisible, not dead.

## capture.mjs (library) and sweep.mjs (CLI)

One capture is a page state at one (engine, theme, row, axis, renderer). `measureState()` in `capture.mjs` takes a row object (`{id, W, H, dsf, input, zoom?, textSpacing?, rootScale?, notch?, pseudo?}`, from `presets.mjs`), an axis (settings media: `none`, `reduce`, `forced`, `more`, `palette-*`) and `expectTheme`, and returns the metrics named in `thresholds.json`. `captureOne()` writes `<out>/<engine>/<theme>/<row.id>[-axis][-renderer]/<state>.{png,json}`.

- Command: `cd client && bun qa/sweep.mjs --dist <build dir> [--plan] [--tiers P,F,A,S] [--states a,b] [--rows T1-M,...] [--engines chromium,firefox,webkit] [--themes light,dark] [--jobs 3] [--out DIR]`
- `--dist` (or `NEOBOX_DIST`) is required; there is no default build. Default out: `neobox-scratch/qa/capture/<dist basename>`. Writes `summary.json` and `summary.md`.
- The cells come from `plan.mjs`, the rubric RUBRIC rev7 section 2.2 plan: tier P (14 page states, 18 rows plus T3-notch on chromium), F (5 fit states on four engine/renderer combos, plus the gamepad mock on gameplay), A (appearance axes), S (canvas and other states). 2572 cells; `--plan` prints the per-tier states, rows, combos and counts against the rubric and runs nothing. Cells that name the same physical run (postgame) capture once.
- Themes are `light` and `dark`. `--states` and `--rows` narrow the plan; the per-tier summary reports planned cells, runs and passes.
- C07 expected entries (rubric rev7f). A state that injects a failure lists what it breaks: `handle.expected` (URL patterns: the dropped socket `SOCKET_URL` in `states.mjs`, the sound files, the stubbed `/api/maps`) and `handle.expectedWarnings` (anchored text for app log lines the fault produces). Console errors match by the URL the browser names (`msg.location()` or any URL in the text), never by loose text. Matches land in `details.induced` and are not counted in `console.errors`.
- Browser-generated warnings (`BROWSER_WARNINGS` in `capture.mjs`) are matched on the whole text, not by substring: Firefox's `[JavaScript Warning: "WebGPU is disabled by blocklist." {file: ... line: N}]`, Firefox's `[JavaScript Warning: "The execution of microtasks on this page was reordered to avoid unsafe execution." {file: ... line: N}]`, Firefox's `[JavaScript Warning: "Request for fullscreen was denied because requesting element is not in the currently focused tab." {file: ... line: N}]` (headless capture tabs are never focused), and Playwright's `Service Worker registration blocked by Playwright`. Those are listed under `console.warnings` with the `browser |` prefix and not counted.
- Browser-generated console errors (`BROWSER_ERRORS` in `capture.mjs`, exact text): Firefox's `The connection to ws://<host>/ws was interrupted while the page was loading.` (a page navigated while its socket was still connecting). Listed in `details.browserErrors`, not counted.
- Summary: `details.induced`, `details.browserErrors` and `browser |` warnings are the exempt entries; every app-class entry counts toward `console.errors`, `console.warnings` or `page.errors`.

## states.mjs (data)

Page states the sweep captures. Each entry has `prepare(s)` that builds the state on a scenario and returns the handle to measure, plus flags: `fit` (no vertical scroll), `dialog` (modal open, focus-trap audit), `splash` (keep the phone splash). Ids include `menu-anon`, `menu-user`, `menu-news`, `menu-quick`, `browse`, `create-room`, `password-prompt-list`, `password-prompt-invite`, `error-toast`, `room-host` and others (see the file).

## presets.mjs (data)

Viewport rows of the rubric (section 2.2): `T1-M` 1280x800 dsf 1 (with text spacing), touch rows `T3-T` through `T11-T` at dsf 2-3, `T3-notch` (chromium only, safe-area insets), zoom rows `Z200-M` (640x400, zoom 200) and `Z400-M` (320x256, zoom 400), `TS200-M` (root font doubled), and pseudo-locale rows `PL-*`. Each row's `id` names its output directory. Input: M = mouse + keyboard, K = keyboard only, T = touch, G = gamepad mock.

## metrics.mjs, focus.mjs, image.mjs (libraries)

- `metrics.mjs`: `domMeasure()` (layout, overflow, overlap, obscuring, targets, SR names, balance, runs in the page), reduced-motion check, axe-core, reflow issues.
- `edges.coveredByFixed` hit-tests each content element's centre; a `pointer-events: none` element (and its descendants, the property is inherited) is skipped, since no hit test can see what covers it. Test that a real cover still counts: a `pointer-events: auto` board under a fixed bar.
- `targets.small` skips a `pointer-events: none` control (a drum row kept as a peek is not a click target). Test that a real small control still counts: the 12px `targets.small` fixture; the inert twin (`targets.small.inert`) must stay clean.
- `focus.mjs`: Tab-walk focus audit: `focus.invisible` (T1-K only), `focus.obscured` (every Tab stop, centre covered by a fixed or sticky element), `focus.order.jumps` (scroll-aware), `focus.trapBroken`.
- `image.mjs`: screenshot pixel metrics: void cells, text-over-media contrast, control border contrast.

## lib-qa.mjs (library)

Shared helpers for every instrument: `launchEngine` and `muteAudio` re-exports, `startPractice`, `outDir`, `selectedEngines`, `selfTestMode`, network profiles and `setNetwork`, `setCpu`, `cdpOf`, `heapSample`, `slope`, `percentile`, `median`, `watchPage` (page error and console tracking), `shot`, `Results` (per-case records and markdown), `writeIndex`.

## thresholds.mjs and thresholds.json (data)

Per-metric `max` / `min` for capture records; `validateRecord()` returns the failures for one record. `skipFit` rules skip a metric on screens that fit.

## validate.mjs

Detector self-test for the capture metrics. Every threshold in `thresholds.json` must fire on the fixture that injects its problem, and clean fixtures must produce zero failures.

- Command: `cd client && bun qa/validate.mjs [--engines chromium,firefox,webkit]`
- Exit code 1 when a detector misses its fixture, a clean fixture fails, or a threshold has no fixture.
- Fixtures: one or more per threshold key in `FIXTURES`; `clean` and `clean-dialog` must report zero failures. Each fixture names its row and axis (zoom, text spacing, notch, forced colours, more contrast).

## summarize.mjs

Reads every capture record under a root and writes `summary.md` (failures by metric, then by engine, theme, size and state, with example screenshots).

- Command: `bun qa/summarize.mjs [root]` (default `neobox-scratch/qa/round0`). `sweep.mjs` and `width-sweep.mjs` call the same writer.

## width-sweep.mjs

Layout-only width sweep: CSS widths 280 to 3840 in steps of 20 at heights 480, 800 and 1200, mouse profile at dsf 1, separate from the preset matrix.

- Command: `cd client && bun qa/width-sweep.mjs --dist <build dir> [--engines chromium] [--themes light] [--states menu-anon,room-host] [--jobs 16] [--out DIR]`
- Default out: `neobox-scratch/qa/width-sweep`. Chromium only by default; 540 sizes per state and theme, so narrow `--states` for quick runs.

## temporal.mjs and escapes.mjs (escape detectors)

Detectors for the escape classes that need a time series or a frame sequence: E01 camera and tick jitter at the menu clip and replay start, E02 camera drift at fixed zoom while the player plays a map that fits both axes (walks into both walls, jumps, aims and fires the rocket across the floor and walls, bats, pushes), E03 full-screen flash on replay close, E04 HUD overlap over the game view (void past the arena is recorded too), E05 readable-font metric change, E06 label over the followed marker, E07 unsourced copy claims (no browser), E08 missing transition, E09 settings scroll target, E10 nav and toast layout shift (the toast trigger is the editor copy), E11 prompted input reaction, E12 editor drag p95 at 1x (in 60 Hz vsync frames, gate 1) and at 4x CPU (ms, Chromium only; N/A elsewhere).

Rule: a detector must perform the player actions of its class, not watch an idle scene. An idle scene cannot show a camera that follows moving bodies, aim lines or effects; E02 plays for that reason.

The menu backdrop (E04, `overlay.backdrop.players.out.count`) asks the camera to keep the live players in the card: the card's centre (the players' centroid) inside it in >= 95% of frames, and at least 3 of 4 players (all when fewer) inside in >= 80%. This is the geometry limit: the card is ~15 world units across and must stay inside the arena, whose short side caps it at ~22; the players of a recorded clip can spread ~23 units, so the rule is a bound on the card's follow, not a guarantee for every frame.

- `temporal.mjs` exports `DETECTORS` and `runOne`. Keys are in `thresholds.json` with `"runner": true`; `validate.mjs` does not require fixtures for them.
- `escapes.mjs --dist <build dir> [--src <src dir>]` runs every detector twice per engine and writes `escapes/escapes.md` and `escapes/escapes.json` (one row per escape: run1, run2, stable, verdict). Stable: both runs give the same verdict, and a PASS also reproduces its value (counts exact, timings within 0.5 ms or 10%). A FAIL need not reproduce its value, since a broken build's count varies run to run. The subfolder keeps `writeIndex` from reading the table. Default out: `QA_OUT`.
- Commands: `cd client && QA_ENGINES=chromium QA_OUT=<dir> node qa/escapes.mjs --dist <dist>`; `node qa/temporal.mjs --dist <dist>` runs each detector once.
- Self-test `QA_SELF_TEST=dragstall` (E12 only): a 40 ms main-thread stall on every frame of each editor drag; the 1x and 4x E12 cases must FAIL.
- E05 rule: the readable font keeps the normal text size. Gate 1, `font.pref.metricDelta`: the x-height of the About paragraphs (1000 px canvas measure, scaled to the font size) changes <= 6%. Gate 2, `font.pref.layout.problems`: with the readable font on, About and Settings > Accessibility show no reflow problems (overflow, clipped text, overlap, off-screen) and no button that was visible with the default font has gone. Info only: `font.pref.heightDelta`, the About paragraph block height change. The font is wider by design (the dyslexia face sets wider), so the block grows and lines wrap; that is not gated. Why the layout gate: the earlier block-height gate passed on 2.22% because it measured the menu (the reload landed on the menu before About was reopened), and it could not tell a wrap from a clip. Self-tests: `QA_SELF_TEST=fontbig` (readable paragraphs at 200% font size) and `QA_SELF_TEST=fontclip` (one About paragraph clipped to 1 em); both must FAIL on every engine.
- E08 presence comes from the browser: `animationstart`/`transitionrun` on the training lesson, and a settings scroll that moves after the click rather than during it. Per-frame samples are secondary, so host load does not decide the result. Self-test `QA_SELF_TEST=notransition` (E08 only): transitions and animations are off and the settings scroll is instant; must FAIL on every engine.

## actionparity.mjs (action visuals vs the original)

- Drives player actions in our game and checks the wasm frame the client draws them from (`globalThis.__qaEngine.framebuffer()`, engine.ts hook). Vertex colours are counted per RGB. Rows (`actions` in `<QA_OUT>/actionparity.json`):
  - `rocket-charge` (idle, then KeyZ held): while charging, a player-coloured vertex added on top of the idle frame fails. The launcher's own colours (rail `0xdddddd`, hub `0x8c2020`) are allowed. Pin: fails on 02f3b72 (+hook), and on 10d3fd9 (+hook) once the solid aim line of frame.rs is in the build (the stale-wasm build cache hid it before); passes on HEAD.
  - `rocket-flight` (KeyZ held 1 s, then released; the frame is sampled in the page for 480 ms from the release): the rocket's nose is opaque grey `#bbbbbb` over the idle count (+6 px), and the owner's colour grows over the first frames (max >= 6 px and above the first sample). Fails on HEAD (no nose or trail), passes with the projectile colour fix in frame.rs.
  - `corpse-colour` (walk left off the practice platform until the player's record is gone): the debris colour must be the client's colour for the player (`globalThis.__qaPlayerRgb`, geometry.ts `playerRgb`, a QA hook). Fails on 02f3b72 (wasm colour table), passes on 10d3fd9 and HEAD.
  - `stamina-bar`, `label-box`, `label-marker` (the local label, at DPR1 and DPR3): the box is black at 60%, 18 CSS px tall. Its top row is the stamina bar: one CSS px, the box's width, green over a black track, nothing green above the box. The followed player's yellow marker (`#ffd440`) tip sits 4 CSS px above the box top. Probes the overlay canvas; box and marker rects come from the `__qaDraw` hook (overlay.ts drawNames).
  - `marker-air-jump`: the marker's fill follows the air jump. After a ground jump and an air jump, samples taken while the air jump bit (`FLAG_AIR_JUMP`, 256) is set show yellow `#ffd440` and no grey; samples taken while it is spent show grey `#bbbbbb` and no yellow. The original's marker fill (client bundle, marker draw): frozen blue, ready yellow, spent grey.
- Command: `cd client && QA_OUT=<dir> node qa/actionparity.mjs --dist <dist>`. Writes `<QA_OUT>/actionparity.json`; exit 1 on FAIL. Needs a build with the `__qaEngine` and `__qaPlayerRgb` hooks.
- Not yet covered: the other actions (jump, push, bat, egg, grab, parachute, freeze, ghost, damage, spawn, teleport, countdown, team and FFA palettes) and the oracle side of each comparison. Their rows are in neobox-scratch/actionparity/report.md.

## sfx-loudness.mjs (sound-effect and music loudness, no browser)

Measures every sound effect as heard in game: clip file (K-weighted, BS.1770 short-term loudness and sample peak) x bus master (prefs defaults) x caller volume x the clip's mastering gain (`CLIP_GAIN_DB` in `client/src/sfx-levels.ts`). Each usage must sit within its class tolerance of the class target, and no usage may peak above -1 dBFS.

Measures every background music track as heard in game: integrated file loudness (ffmpeg ebur128) x master x music volume x the track level (`MUSIC_LEVEL` in `client/src/sfx-levels.ts`, the same values music.ts plays). All tracks sit within +-1 dB of the shared music target (-35 dB).

- Command: `cd client && bun qa/sfx-loudness.mjs` (needs `ffmpeg` on PATH; exit 1 on any failure). Prints one row per usage and track and, on failure, a suggested gain per key.
- Classes: `game` -34 dB (gameplay effects), `jingle` -30 (fanfares, win/lose), `interface` -38 (clicks, tabs, dialogs), `tick` -43 (hover, post-game tally), `music` -35 (background tracks). Tolerance +-3 dB, music +-1 dB.
- Shared keys: one clip, one gain. Key 10 (countdown and post-game tick) and key 20 (fanfare and level up) are checked against both classes; key 16 (rocket fire, both players' copies) too.
- Metric: `audio.loudness.failing` (usages and tracks out of class tolerance, or sound effects over the peak ceiling; must be 0). Kind 5 (push click) has no clip and is silent; it is not a usage here.
- Adding an effect: add its usage to `USAGES` in `qa/sfx-loudness.mjs` with the sim or caller volume, then set its gain in `CLIP_GAIN_DB`. Adding a track: add it to `TRACKS` with its `MUSIC_LEVEL` key.
