# Client ⇄ WASM ⇄ Server interfaces

The browser client is TypeScript (`client/`), bundled with Bun. All game
logic (simulation, rollback netcode, frame building) runs in one WASM module
built from `crates/wasm` (no wasm-bindgen; plain C-ABI exports). The server
speaks the protocol in `crates/net/src/protocol.rs`.

## Transport

One WebSocket per client: `wss://<host>/ws` (`ws://` locally), plus an
optional WebRTC data channel for the binary hot path.

* **Text frames** carry JSON control messages: `ClientMsg` / `ServerMsg`
  (serde `{"t": "<snake_case variant>", ...fields}`), see
  `crates/net/src/protocol.rs` for every variant and field.
* **Binary frames** carry the gameplay hot path. The client never decodes
  or encodes them itself: binary frames from the server are passed to
  `nb_server_frame`, and the bytes produced by `nb_frame` are sent as a
  binary frame.
* **WebRTC** (when `welcome.rtc` is true): the client opens a data channel
  `{ordered: false, maxRetransmits: 0}` (UDP-like: a lost packet never
  delays later ones), sends `rtc_offer` with its SDP over the WebSocket and
  applies the `rtc_answer`. While the channel is open, binary frames travel
  over it in both directions; otherwise over the WebSocket. Both directions
  tolerate loss: the client resends unacknowledged input changes and the
  server resends every tick the client has not confirmed.
  When the channel goes quiet for 120 ms in a match, both sides send over the
  WebSocket as well until it is back; what arrives twice counts once.

Typical flow: connect → send `hello` → `welcome` → `list_rooms`/`rooms` →
`create_room` or `join_room` → `joined` (your player id in the room) →
`room` updates (lobby) → host `start` →
`match_start` (or `snapshot` when joining a running match) → binary frames
both ways → `match_end` → back to lobby (`room`).

The client does not wait for `welcome`: what the connection is for (`list_rooms`, `join_room`, `quick_play`) follows
`hello` at once, which saves a round trip. When the server refuses the hello, its `error` comes first and each of these is
answered with `no_hello`, which the client ignores. The client may also open the socket before the player clicks: it counts
as a player online, and shows its account to friends as online, from its `hello` on.

`hello` carries `build`: the client's build id (the `build-id.txt` written next to its files; `null` in dev runs). A server with a build id (its static dir's `build-id.txt`) refuses a hello whose `build` is missing or differs: it sends `error` with code `outdated` (message "A new version of neobox is out. Reload to play.") and closes the socket with reason `outdated`. Every other message needs a hello first, so no game connection of another build gets in, and a client never shares a room with another build. A server without `build-id.txt` (dev runs, tests) checks nothing.

`hello` carries `key` (optional): 128 random bits as 32 hex digits, which the client makes once per browser and keeps in
localStorage (for the page only where storage refuses it). A guest who lost the connection and joins again without the
resume token gets the held seat back with the same `key` and name; the address does not matter. A seat that is still
connected is never given away this way. Without a `key`, only `resume` gives a seat back. The server ignores any other
value, keeps a digest of the key in memory only and never sends it to anyone.

A browser cannot read an HTTP refusal of a WebSocket, so a connection that is not let in (a banned address, or one
already holding its limit of connections) is accepted, sent `kicked` with the reason to show, and closed with reason
`banned` or `too_many`. The same `kicked` and `banned` close reach a player who is suspended, deleted or banned while
connected. Messages that cost the server work (joining, listing, maps, team and setting changes) spend from a budget
per connection; past it the server answers `error` with code `rate_limited` and drops the message.

## Rooms

A host message from anyone else is answered `error` `not_host`. The other refusals:

| Code | When |
| --- | --- |
| `in_match` | changing the map or the game mode while a match runs |
| `no_match` | `end_match` with no match running |
| `bad_target` | kicking or banning yourself; giving the host role to a player who is reconnecting |
| `bad_setting` | a refused `set_setting` (the client puts the real value back); `set_setting` keys and values are at most 64 bytes |
| `muted`, `rate_limited`, `repeat` | chat lines and `suggest_map` |

`kick` with `ban` (the host's, or the admin's) removes every seat of that player's account or browser `key`, held ones
included, with one chat line per seat; the host's own seat stays when the host did it. Until the host lifts the ban or
the room closes, the player's address, account and `key` are refused (`banned`). Other players at that address keep
their seats.

`set_mode` to another mode also sets that mode's usual `objective_limit` (kills 25, rounds 3, lives teams 50,
endless 99, the others 5); `/set` changes it afterwards.

`suggest_map {id}` proposes a library map in a hosted room and counts as a chat line. Everyone gets
`map_suggest {from, name, map, title, author}` if anyone may load the map by its id (approved and public);
otherwise only the sender is told. The host loads it with `set_library_map {id, key?}`; `key` is the key of an
unlisted map's link.

A player who joins while the teams are locked spectates. Chat lines starting with `/` are commands; `/help` lists
the player's commands, and the host's on a second line. `/record` in a running match makes a clip (see Replays and
clips); only its sender is told how it went.

## WASM exports

All pointers are offsets into the module's linear memory (`memory` export).
Strings are UTF-8. Every call is synchronous and cheap except where noted.

| Export | Signature | Meaning |
| --- | --- | --- |
| `nb_alloc` | `(len: u32) -> u32` | Allocate `len` bytes for passing input data. |
| `nb_free` | `(ptr: u32, len: u32)` | Free a buffer from `nb_alloc`. |
| `nb_error_ptr`/`nb_error_len` | `() -> u32` | Last error message (after a call returned `< 0`). |
| `nb_match_start` | `(json: u32, json_len: u32, local: i32, now_ms: f64) -> i32` | Start a session from the `start` object of a `match_start` message (JSON text). `local` = your player id, or `-1` to spectate: the match is then drawn a little behind the newest confirmed tick instead of predicted, and its sounds and events come with it. 0 = ok. |
| `nb_match_snapshot` | `(json: u32, json_len: u32, local: i32, tick: u32, snap: u32, snap_len: u32, now_ms: f64) -> i32` | Same, from a `snapshot` message (`state` is base64: decode it to bytes first). |
| `nb_match_end` | `()` | Drop the session. |
| `nb_server_frame` | `(ptr: u32, len: u32, now_ms: f64) -> i32` | Feed one binary server frame received at `now_ms` (`performance.now()`, the clock pings are stamped with). It is only noted: the next `nb_frame` computes once what all of them change. Returns 0, or 1 if a resync is needed (send `{"t":"resync"}`). |
| `nb_frame` | `(now_ms: f64, mask: u32) -> u32` | Once per animation frame: advance the tick clock, apply the local input mask (bits below), predict, and build the frame buffer. Returns the length of the outgoing binary frame at `nb_out_ptr()` (0 = nothing to send). |
| `nb_out_ptr` | `() -> u32` | Outgoing binary frame (valid until the next call). |
| `nb_frame_ptr`/`nb_frame_len` | `() -> u32` | Frame buffer (layout below; length in bytes). |
| `nb_ping` | `(now_ms: f64) -> u32` | Build a ping frame (send every ~1 s, stamped with `performance.now()`); returns its length at `nb_out_ptr()`. |
| `nb_map_preview` | `(code: u32, code_len: u32) -> i32` | Decode a Hitbox map code and build a frame buffer of its lobby layout (players absent). 0 = ok; errors set the message. |
| `nb_map_encode` | `(json: u32, json_len: u32) -> i32` | Compact map JSON → map code; result string at `nb_out_ptr()`, length returned. |

Input mask bits: 1 left, 2 right, 4 up/jump, 8 down, 16 force push (X),
32 rocket/special (Z), 64 bat (C), 128 grab/parachute (V).

A trap (a Rust panic, or running out of memory or stack) leaves an instance unusable. The client compiles the module
once and instantiates it again after any export throws (`Engine` in `engine.ts`); the call fails with `EngineCrash`, and
whatever the old instance held (session, replay, local game) is gone. A match stops with a message, the replay viewer
goes back to its picker, and the menu skips the clip that crashed it for the rest of the page's life.

## Frame buffer

Little-endian. Word = 4 bytes. View it as both `Uint32Array` and
`Float32Array` over `memory.buffer` at `nb_frame_ptr()` (re-create the views
if `memory.buffer` changed).

Header (words 0..54):

| Word | Type | Field |
| --- | --- | --- |
| 0 | u32 | layout version (13) |
| 1 | u32 | world vertex count |
| 2 | u32 | world vertex offset (words) |
| 3 | u32 | player count |
| 4 | u32 | player offset (words) |
| 5 | u32 | sound count (new sounds since the previous frame) |
| 6 | u32 | sound offset (words) |
| 7 | u32 | score row count |
| 8 | u32 | score row offset (words) |
| 9 | f32 | camera view width in world units (map "screen width") |
| 10 | f32 | arena width |
| 11 | f32 | arena height |
| 12 | u32 | background top colour 0xRRGGBB |
| 13 | u32 | background bottom colour 0xRRGGBB |
| 14 | u32 | current tick |
| 15 | i32 | local player id (-1 none) |
| 16 | f32 | intro countdown ticks left (-1 when running) |
| 17 | f32 | round-over countdown (-1) |
| 18 | f32 | game-over countdown (-1); slow motion while ≥ 0 |
| 19 | f32 | winner (player id; -1 draw; -2 nobody) |
| 20 | f32 | objective team (2 red / 3 blue / -1 / -2) |
| 21 | f32 | red score/lives |
| 22 | f32 | blue score/lives |
| 23 | i32 | game mode |
| 24 | f32 | objective limit |
| 25 | f32 | max stamina |
| 26 | f32 | round number |
| 27 | u32 | flags: bit0 map wraps, bit1 map has objective bodies, bit2 the local player id is a player being watched (replay or clip), not the viewer's |
| 28 | f32 | network: confirmed ticks behind head (prediction depth) |
| 29 | f32 | network: rollbacks per second |
| 30 | u32 | kill count (kills since the previous frame) |
| 31 | u32 | kill offset (words) |
| 32 | u32 | damage bar count |
| 33 | u32 | damage bar offset (words) |
| 34 | u32 | predicted bat hit count (hit visuals) |
| 35 | u32 | predicted bat hit offset (words) |
| 36 | u32 | confirmed bat hit count (event log) |
| 37 | u32 | confirmed bat hit offset (words) |
| 38-41 | f32 | static geometry extent: min x, min y, max x, max y of the static bodies' drawn triangles (world units; all infinite when there is none). Moving bodies, parallax scenery, projectiles, effects and aim lines are not in it. The camera frames the arena (as the original); the backdrop covers the arena united with this extent, so static ground in view past the arena edge never sits on page colour. |
| 42 | f32 | view aspect (see "Camera") |
| 43 | u32 | turret count |
| 44 | u32 | turret offset (words) |
| 45 | u32 | parallax span count |
| 46 | u32 | parallax span offset (words) |
| 47 | f32 | background parallax (map settings key 11) |
| 48 | f32 | side of a player's square (world units) |
| 49 | u32 | projectile count |
| 50 | u32 | projectile offset (words) |
| 51 | u32 | first world vertex drawn over the players (projectiles, their trails and effects); those before it are drawn under them |
| 52 | u32 | the local player stands on a capture zone its team cannot take yet: the number of the zone to take first, plus one (0 none) |
| 53, 54 | f32 | that zone's x and y |

World vertices: 3 words each `x f32, y f32, colour u32`; the colour's bytes
in memory are R, G, B, A (i.e. `r | g << 8 | b << 16 | a << 24`, ready for a
`unorm8x4` / normalized `UNSIGNED_BYTE` attribute), not premultiplied.
Positions are already interpolated, in world units (+y is down). Draw as a
triangle list in buffer order (back to front), the players between the two
parts word 51 marks: bodies by z-index, with the
joint lines over the bodies below z 0 and under the rest. A shape with
"closed" off is not drawn, except a scenery polygon, which is filled. Pieces
of one split outline (shape key `"part": true`, written by the editor) are not
outlined along the edges they share with a piece of the same colour and
outline.

Parallax spans: 3 words each, `first u32, count u32, factor f32`, in buffer
order: the world vertices of a scenery body with a parallax factor (body key
55). Before drawing, add the camera centre times the factor to their x and y
(a preview, with no camera, uses the arena centre).

Projectiles: 4 words each, `x f32, y f32, owner i32, team u32`: the
interpolated centre, the owner's player id (-1 none, 999 a turret) and the
team (0 none). The corner stage map marks them.

Players: 14 words each:
`id u32, x f32, y f32, angle f32, team u32, stamina f32, flags u32,
attacker u32, size f32, health f32, rocket f32, rocket_angle f32, egg f32,
egg_aim f32`. `rocket` is the rocket launcher's charge (-1 when idle) and
`rocket_angle` its interpolated aim; `egg` is the egg throw charge and
`egg_aim` its aim.
Flags: bit0 local, bit1 ghost, bit2 frozen, bit4 bat swinging, bit5
pushing, bit6 dashing, bit7 teleported (no interpolation), bit8 air jump
available.

Sounds: 5 words each `kind u32, x f32, y f32, volume f32, player i32`.
Kinds: 1 jump, 2 air jump, 3 push hit, 4 push miss, 5 push out of stamina,
6 impact, 7 impact on a no-jump body, 8 freeze, 9 spawn, 10 countdown, 11 death,
12 body impact, 13 bat swing, 14 bat hit, 15 rocket charge, 16 rocket fire,
17 explosion, 18 parachute, 19 ghost trail, 20 fanfare (game over). The sim
emits none of 5 and 20 to 30: the client reads them off the state. 21 to 30 are
at (0, 0): 21 a player was hit, 22 grab or rope attached, 23 egg thrown, 24
turret fired, 25 projectile bounced, 26 dash, 27 checkpoint passed, 28 race
finished, 29 capture point progress (start and each quarter), 30 capture point
taken. 31 and up are cues the TypeScript client plays by itself
(`client/src/sfx-levels.ts`, `SOUND`), never in the frame.

Score rows: 15 words each: `id u32, team u32, kills f32, wins f32, lives f32,
alive u32, respawn f32, eliminated f32, killed_by i32, last_victim i32,
kill_timer f32, death_timer f32, suicide_timer f32, spawn_x f32, spawn_y f32`.
`killed_by` and `last_victim` are player ids, -1 for none. `spawn_x`/`spawn_y`
are the claimed respawn point (NaN when none), where the camera of a dead
player goes and the spawn preview blinks.

Kill triples: 3 words each, `killer u32, victim u32, tick u32`, in order, for the
kills since the previous frame (confirmed ticks; `tick` is the tick the kill happened
on). Count in word 30, offset in word 31.

Bat hits: 3 words each, `swinger u32, kind u32, index u32` (kind 0 body, 1 player,
2 projectile; index is the body or projectile index, or the victim's player id for
kind 1). Words 34/35 hold the predicted ticks' hits (the hit visuals, which a
rollback may undo). Words 36/37 hold the confirmed ticks' hits: 4 words each, the
same three plus `tick u32` (the event log every client agrees on). Both are for the
ticks since the previous frame.

Damage bars: 4 words each, `x f32, y f32, fraction f32, colour u32`
(0xRRGGBB), one per body with a dynamic (field 21) or removal (field 22)
damage threshold, at the body's interpolated position.

Turrets: 5 words each, `x f32, y f32, range f32, fraction f32, colour u32`
(0xRRGGBB), one per turret: centre and range in world units, health fraction
0..1 and team colour.

## Camera

The original shows a view as wide as header word 9 world units, and as high as that width divided by the map's view aspect:
1.6 (16:10) for classic maps, 16/9 for wide maps. The sim decides it per map
(`MapSettings.wide`, the settings key `aspect` = `"wide"`; absent or `"classic"` is 16:10); the frame carries it as
header word 42 (`Scene.viewAspect` in `frame.ts`, `aspectFor` in `map-aspect.ts`). Imported Hitbox maps are classic;
new Neobox maps are wide. The game view is that rect, as large as the window
allows and centred: `fitView(winW, winH, aspect)` returns it. On a landscape window with touch
controls, it is instead the largest such rect between the two control clusters
(`fitViewBetween`, the band the clusters leave free), so the arena stays clear of them.
`publishView` sets
`--view-x/-y/-w/-h` (px) on `#stage`. The game canvases and the overlay in it
sit on that rect; the window around it is letterbox, painted by `#gl-host`. The
renderers and overlay draw only inside it. Centre on the followed player,
clamped per axis to `[view/2, arena - view/2]`, also while that player is outside
the arena, as the original does; when the arena is smaller than the view on an axis,
centre the arena on that axis. Maps that wrap get no off-screen indicators.

Whom the camera follows (`camera.ts`; the HUD's spectate bar shows the name):

* In a live match it is your own player. While you are dead and will respawn,
  the view holds the death point, jumps to the claimed spawn (marked by a
  blinking square) 30 ticks later and follows the new body from the respawn.
* Gone for 60 ticks (out of lives, eliminated, or the watched player left), it
  moves to the lowest-id player in the match, except once the match is over. A
  spectator starts on the first living player. Previous and next still work.
* Your own body takes the view back as soon as it is there. A ghost is a body.
* Replays, clips and local games follow the player they chose (the replay
  viewer's "Free view" frames everyone).

While your own player is out of the view, the overlay draws it as a bubble at
the nearest edge. With "Stage map when you are outside" on (off by default), a
map of the whole arena shows in the bottom corner on the other side while you
are outside the arena: the stage, every player and the projectiles that can hit
you. The renderers draw the stage into the corner with a second camera.

`present(names, hz, false)` (menu clips) draws names and damage bars only: no
objective bar, feed, banners or intro. The objective bar sits in the view's top row
(8 px in); when HUD chip rows (`AppCtx.reserveChrome`, `reserveTop`) cover that row, it
takes the widest free run between them, else it goes under them, centred.

## Replays and clips

`nb_replay_export(names, len)` takes a JSON array of `[player id, name]` pairs
and returns the whole recording as replay JSON text.

`nb_replay_load(json, len)` parses replay JSON (rejects unknown versions),
`nb_replay_frame(tick, follow)` builds the frame buffer for a tick and
`nb_replay_close()` releases the replay. The replay viewer loads files
(gunzipped first when needed) and clips (plain text) through the same path.

Clips are recorded by the server: nothing uploads one, and `POST /api/clips`
only answers 410 with an `error` asking for a reload. On `/record` the game
server cuts the running match, from the whole of it up to 20 seconds, else its
last 15 to 20, up to the command, under the room's map. A match shorter than 5
seconds makes none, and neither does one whose maps alone are larger than a clip
may be (256 KiB of replay JSON). The clip names the recorder and those who play in it, not
others who only watched; a player who was evicted is not named. Signed-in
players are named by their account, guests by the name they play under. One
address records 5 clips an hour and all guests together 60; suspended accounts
and banned addresses record none. Game nodes send their clips to the main
server, which keeps 500. Renaming an account changes its name in every clip,
and deleting it leaves `Deleted player` there.

Clips are listed with `GET /api/clips?before=<id>` (newest first, 10 per page).
`GET /api/clips/<id>` returns the replay JSON text. The main menu hands a clip
to the replay screen with `queueReplay(name, text)`; the screen opens it as soon
as it mounts.

## Map library

JSON over HTTP; errors are `{"error": text}`. Signed-in calls use the session cookie.
A map in an answer is `{id, name, author, votes, upvotes, downvotes, favourites, plays,
created, visibility, status, description, pick, rev}`, plus `my_vote` and `favourite` for
signed-in viewers. `rev` changes with every save and every review decision.

An approved public map stays as it is while a newer name, code or description waits for review.
Its author alone gets `update` (`"pending"`, or `"rejected"` with `reject_reason`) and sees
their newest `name` and `description` (and `code`); everyone else, and rooms, get the approved version.

Ids count up, so an unlisted map opens by its id alone only to its author, to accounts that have it as a
favourite and to rooms that already play it (their players vote, star and set times as on any map). Everyone
else sends the key of its link in the `x-neobox-map-key` header (`GET`, records, vote, favourite, report) or
in `set_library_map`; without it the map answers 404, like one that does not exist. The author alone gets `key`
in a map (unlisted and approved). The link is `https://<site>/#map=<id>&key=<key>`: the key stays behind the `#`, which
browsers send to no server and in no referrer. Making the map private ends the link; unlisted again is a new key.

The library as a whole holds at most 2 GiB of map codes (maps, earlier versions and updates waiting for
review). A full library refuses uploads and changes that add to it.

| Endpoint | Body | Answer |
| --- | --- | --- |
| `GET /api/library?sort=&q=&page=` | | listed maps, 24 per page |
| `GET /api/library/mine`, `GET /api/library/favourites` | | maps |
| `POST /api/library` | `{name, description, code, visibility}` | 201, the map |
| `GET /api/library/{id}` | | a map with its `code` |
| `PATCH /api/library/{id}` | any of `{name, description, code, visibility}`, and `rev` | the map (owner only) |
| `DELETE /api/library/{id}` | | 204 (owner only) |
| `POST /api/library/delete` | `{ids}`, at most 100 | `{deleted}`: the ids deleted; others are skipped |
| `GET /api/library/{id}/versions` | | `[{id, size, created}]`, newest first (owner only) |
| `GET /api/library/{id}/versions/{version}` | | `{id, size, created, code}` (owner only) |

A `PATCH` with `rev`, the revision the change was made from, is refused (409) when the map
has moved on since.

The server keeps the newest 10 earlier codes of a map, at most 4 MB per map. Changing a
map's public code clears its fastest times. Each account may upload 10 new maps and save a
map's code 60 times an hour; each address has its own limits (429).

## Local games

`nb_local_start(json, len, player)` starts an offline match. The JSON is a
match start (seed, start tick, tick rate, players as `[id, team]`, settings,
maps, intro, rotation) plus an optional `dummies` array of `{id, mode}` where
`mode` is `"idle"` or `"left_even"`. Dummies are ordinary players that take no
input. `nb_local_frame(dt_ms, mask)` advances the game and `nb_local_end()`
stops it.

## Training hall

The training hall loads `/training.json`, a map document in the same
`{name, map}` shape the editor saves, and encodes it with `nb_map_encode`. It
plays with two dummies and a fixed set of lesson texts. Finishing the lessons
sets `localStorage["neobox.trainingDone"]`.
