//! Match recordings. The simulation is deterministic, so a match is fully
//! described by its start parameters and the confirmed inputs and events of
//! every tick: a few bytes per tick instead of video. Players record on
//! their own client (they receive every confirmed tick anyway) and watch
//! recordings with [`ReplayPlayer`].

use crate::protocol::{name_shape, valid_tick_hz, DecodeError, MatchStart, Reader, TickData, TickEvent, Writer};
use crate::timeline::{checksum, decode_state, encode_state, load_maps, to_events, InputLog, MatchError};
use base64::Engine;
use neobox_sim::map::{MAX_MAP_SHAPES, MAX_MAP_VERTICES};
use neobox_sim::{advance, match_start, GameSettings, MapData, Sim, State};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

/// 2: map bodies carry the race fields (snapshots of version 1 no longer
/// decode; version-1 recordings from a match start still play).
pub const REPLAY_VERSION: u32 = 2;
/// Ticks between the states a recording keeps for seeking: recordings checkpoint them as the match runs, and [`ReplayPlayer`] builds the rest.
pub const KEYFRAME_INTERVAL: u32 = 150;
/// Longest accepted recording (ticks): 10 hours at 30 Hz.
pub const MAX_REPLAY_TICKS: usize = 30 * 60 * 60 * 10;

// Limits on an uploaded recording (see `verify_clip`).

/// Player ids stay below this: the input log keeps a row per id.
const MAX_CLIP_PLAYER_ID: u32 = 1 << 16;
/// Most players a recording may start with and add (a room holds at most 64).
const MAX_CLIP_JOINS: usize = 256;
/// Most maps a recording may carry (a quick-play rotation lists a few dozen).
const MAX_CLIP_MAPS: usize = 64;
/// A recording's maps together may hold this many times what one map may.
const CLIP_MAP_BUDGET: usize = 4;
/// Largest inflated state snapshot of a recording (bytes).
const MAX_CLIP_SNAPSHOT: usize = 16 * 1024 * 1024;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// A recorded match (serialised as JSON; files are usually gzip-compressed).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Replay {
    pub version: u32,
    pub start: MatchStart,
    /// Player names at recording time (id, name), for display.
    pub names: Vec<(u32, String)>,
    /// Tick of the first recorded state.
    pub first_tick: u32,
    /// When recording began mid-match (late join): the compressed state at
    /// `first_tick` (base64). `None`: the match's start state.
    pub snapshot: Option<String>,
    /// With `snapshot`: input masks players held at `first_tick` (player, mask).
    #[serde(default)]
    pub held: Vec<(u32, u8)>,
    /// Confirmed ticks from `first_tick` on ([`encode_ticks`], base64).
    pub ticks: String,
    /// Seek checkpoints the match captured as it ran (ascending by tick). Unverified: each is checked when playback or the background build reaches its tick; see [`ReplayPlayer`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checkpoints: Vec<Checkpoint>,
}

/// A state captured at a keyframe tick of a recording.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Checkpoint {
    pub tick: u32,
    /// [`checksum`] of the state.
    pub hash: u64,
    /// [`encode_state`] of the state, base64.
    pub state: String,
}

impl Replay {
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    pub fn from_json(text: &[u8]) -> Result<Replay, ReplayError> {
        let r: Replay = serde_json::from_slice(text).map_err(|e| ReplayError::Format(e.to_string()))?;
        // a version-1 recording without a snapshot holds no encoded state
        if r.version != REPLAY_VERSION && !(r.version == 1 && r.snapshot.is_none()) {
            return Err(ReplayError::Version(r.version));
        }
        Ok(r)
    }

    /// The recorded ticks.
    pub fn decode_ticks(&self) -> Result<Vec<TickData>, ReplayError> {
        let bytes = B64.decode(&self.ticks).map_err(|_| ReplayError::Format("ticks are not base64".into()))?;
        decode_ticks(&bytes, self.first_tick).map_err(|_| ReplayError::Format("bad tick data".into()))
    }
}

#[derive(Debug)]
pub enum ReplayError {
    Format(String),
    Version(u32),
    Match(MatchError),
}

impl std::fmt::Display for ReplayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ReplayError::Format(e) => write!(f, "not a neobox replay: {e}"),
            ReplayError::Version(v) => write!(f, "replay format {v} is not supported by this version of neobox"),
            ReplayError::Match(e) => write!(f, "replay cannot be played: {e}"),
        }
    }
}
impl std::error::Error for ReplayError {}

/// Consecutive ticks in a compact binary form (count, then per tick the
/// input changes and join/leave events, as in a server batch).
pub fn encode_ticks(ticks: &[TickData]) -> Vec<u8> {
    let mut w = Writer::default();
    w.var(ticks.len() as u64);
    for t in ticks {
        w.var(t.changes.len() as u64);
        for (p, m) in &t.changes {
            w.var(*p as u64);
            w.u8(*m);
        }
        w.var(t.events.len() as u64);
        for e in &t.events {
            match e {
                TickEvent::Leave(p) => {
                    w.u8(0);
                    w.var(*p as u64);
                }
                TickEvent::Join(p, team) => {
                    w.u8(1);
                    w.var(*p as u64);
                    w.f64(*team);
                }
            }
        }
    }
    w.buf
}

pub fn decode_ticks(b: &[u8], first: u32) -> Result<Vec<TickData>, DecodeError> {
    let mut r = Reader::new(b);
    let n = r.var()? as usize;
    if n > MAX_REPLAY_TICKS {
        return Err(DecodeError);
    }
    let mut ticks = Vec::with_capacity(n);
    for i in 0..n {
        let nc = r.var()? as usize;
        if nc > 4096 {
            return Err(DecodeError);
        }
        let mut changes = Vec::with_capacity(nc);
        for _ in 0..nc {
            changes.push((r.var32()?, r.u8()?));
        }
        let ne = r.var()? as usize;
        if ne > 4096 {
            return Err(DecodeError);
        }
        let mut events = Vec::with_capacity(ne);
        for _ in 0..ne {
            events.push(match r.u8()? {
                0 => TickEvent::Leave(r.var32()?),
                1 => TickEvent::Join(r.var32()?, r.f64()?),
                _ => return Err(DecodeError),
            });
        }
        ticks.push(TickData { tick: first + i as u32, changes, events });
    }
    if !r.done() {
        return Err(DecodeError);
    }
    Ok(ticks)
}

/// Collects a match's confirmed ticks as they arrive (in order, duplicates
/// and anything after a gap ignored).
#[derive(Clone, Debug)]
pub struct ReplayRecorder {
    start: MatchStart,
    first_tick: u32,
    snapshot: Option<Vec<u8>>,
    held: Vec<(u32, u8)>,
    ticks: Vec<TickData>,
    checkpoints: Vec<Checkpoint>,
}

impl ReplayRecorder {
    /// Recording from the match start, or from a late-join snapshot
    /// (tick, compressed state, held masks).
    pub fn new(start: MatchStart, snapshot: Option<(u32, Vec<u8>, Vec<(u32, u8)>)>) -> ReplayRecorder {
        let (first_tick, snapshot, held) = match snapshot {
            Some((t, s, h)) => (t, Some(s), h),
            None => (start.start_tick, None, Vec::new()),
        };
        ReplayRecorder { start, first_tick, snapshot, held, ticks: Vec::new(), checkpoints: Vec::new() }
    }

    /// The match this recording belongs to.
    pub fn start(&self) -> &MatchStart {
        &self.start
    }

    /// Tick of the next confirmed tick the recording expects.
    pub fn next_tick(&self) -> u32 {
        self.first_tick + self.ticks.len() as u32
    }

    pub fn push(&mut self, ticks: &[TickData]) {
        for t in ticks {
            let next = self.first_tick + self.ticks.len() as u32;
            if t.tick == next && self.ticks.len() < MAX_REPLAY_TICKS {
                self.ticks.push(t.clone());
            }
        }
    }

    /// Keeps `state`, the match's confirmed state at `tick`, as a seek checkpoint once [`KEYFRAME_INTERVAL`] ticks
    /// have passed since the last one (or since the start). Needs the recording to hold every tick before `tick`
    /// (the match may already be past it, so `tick` can be behind the match's head).
    pub fn capture(&mut self, tick: u32, state: &State) {
        let last = self.checkpoints.last().map_or(self.first_tick, |c| c.tick);
        if tick >= last + KEYFRAME_INTERVAL && tick <= self.next_tick() {
            self.checkpoints.push(Checkpoint { tick, hash: checksum(state), state: B64.encode(encode_state(state)) });
        }
    }

    /// Number of recorded ticks.
    pub fn len(&self) -> usize {
        self.ticks.len()
    }

    pub fn is_empty(&self) -> bool {
        self.ticks.is_empty()
    }

    pub fn finish(&self, names: Vec<(u32, String)>) -> Replay {
        Replay {
            version: REPLAY_VERSION,
            start: self.start.clone(),
            names,
            first_tick: self.first_tick,
            snapshot: self.snapshot.as_ref().map(|s| B64.encode(s)),
            held: self.held.clone(),
            ticks: B64.encode(encode_ticks(&self.ticks)),
            checkpoints: self.checkpoints.iter().filter(|c| c.tick < self.next_tick()).cloned().collect(),
        }
    }
}

/// A seek checkpoint of the file (see [`ReplayPlayer`]).
struct Pending {
    /// position in `Replay::checkpoints`
    index: usize,
    tick: u32,
    hash: u64,
    /// the state, decoded and checked by a seek (the build checks the others as it passes them)
    state: Option<State>,
}

/// Where a seek starts from (see [`ReplayPlayer::restore_point`]). `Checkpoint` indexes `ReplayPlayer::checkpoints`.
#[derive(Clone, Copy)]
enum Restore {
    Checkpoint(usize),
    Keyframe(usize),
}

/// The checkpoints of a recording: ascending ticks inside the recording. Their states are decoded on use. `None` when the ticks are not.
fn pending_checkpoints(list: &[Checkpoint], first: u32, end: u32) -> Option<VecDeque<Pending>> {
    let mut out = VecDeque::with_capacity(list.len());
    let mut last = first;
    for (index, c) in list.iter().enumerate() {
        if c.tick <= last || c.tick >= end {
            return None;
        }
        last = c.tick;
        out.push_back(Pending { index, tick: c.tick, hash: c.hash, state: None });
    }
    Some(out)
}

/// Plays a recording: steps forward tick by tick and seeks anywhere.
///
/// A seek starts from the nearest earlier state it has: a checkpoint from the file, else a keyframe.
/// A checkpoint is decoded and checked the first time a seek starts from it.
/// [`ReplayPlayer::build_keyframes`] simulates the keyframes from the start (every [`KEYFRAME_INTERVAL`] ticks)
/// and checks each checkpoint against the simulation as it passes it. A checkpoint whose state matches its hash can still
/// be wrong, which only the build sees: a seek may show a wrong frame until then. A failed check drops every checkpoint.
pub struct ReplayPlayer {
    pub replay: Replay,
    sim: Sim,
    gs: GameSettings,
    maps: Vec<State>,
    inputs: InputLog,
    /// events per tick, index = tick - first
    events: Vec<Vec<TickEvent>>,
    first: u32,
    end: u32,
    /// verified states, ascending: `first`, then every KEYFRAME_INTERVAL ticks as the build reaches them
    keyframes: Vec<(u32, State)>,
    /// checkpoints not yet checked, ascending; all past the last keyframe
    checkpoints: VecDeque<Pending>,
    /// a checkpoint failed its check (see [`ReplayPlayer::checkpoints_failed`])
    failed: bool,
    /// where [`ReplayPlayer::build_keyframes`] stopped: (tick, state), kept between slices
    build: Option<(u32, State)>,
    tick: u32,
    prev: State,
    state: State,
    scratch: Vec<u8>,
}

impl ReplayPlayer {
    pub fn new(replay: Replay) -> Result<ReplayPlayer, ReplayError> {
        let maps = load_maps(&replay.start).map_err(ReplayError::Match)?;
        ReplayPlayer::with_maps(replay, maps)
    }

    /// A player on the lobby states `maps` (at least one; `replay.start.maps` is not read).
    fn with_maps(replay: Replay, maps: Vec<State>) -> Result<ReplayPlayer, ReplayError> {
        let ticks = replay.decode_ticks()?;
        let gs = replay.start.settings.clone();
        let state = match &replay.snapshot {
            Some(s) => {
                let bytes = B64.decode(s).map_err(|_| ReplayError::Format("snapshot is not base64".into()))?;
                decode_state(&bytes).map_err(ReplayError::Match)?
            }
            None => match_start(&maps[0], replay.start.seed, &replay.start.players, &gs, replay.start.intro, replay.start.rotation),
        };
        let first = replay.first_tick;
        let mut inputs = InputLog::default();
        for &(p, m) in &replay.held {
            inputs.record(p, first.saturating_sub(1), m);
        }
        let count = ticks.len() as u32;
        let mut events = Vec::with_capacity(ticks.len());
        for t in ticks {
            for &(p, m) in &t.changes {
                inputs.record(p, t.tick, m);
            }
            events.push(t.events);
        }
        let end = first + count;
        // a checkpoint set with ticks out of order or outside the recording is dropped whole
        let (checkpoints, failed) = match pending_checkpoints(&replay.checkpoints, first, end) {
            Some(c) => (c, false),
            None => (VecDeque::new(), !replay.checkpoints.is_empty()),
        };
        Ok(ReplayPlayer {
            end,
            replay,
            sim: Sim::new(),
            gs,
            maps,
            inputs,
            events,
            first,
            keyframes: vec![(first, state.clone())],
            checkpoints,
            failed,
            build: None,
            tick: first,
            prev: state.clone(),
            state,
            scratch: Vec::new(),
        })
    }

    /// First and one-past-last playable tick (the state at `end_tick` is the last one).
    pub fn first_tick(&self) -> u32 {
        self.first
    }

    pub fn end_tick(&self) -> u32 {
        self.end
    }

    /// Tick of the current state.
    pub fn tick(&self) -> u32 {
        self.tick
    }

    /// The previous and the current state (for interpolation).
    pub fn states(&self) -> (&State, &State) {
        (&self.prev, &self.state)
    }

    pub fn settings(&self) -> &GameSettings {
        &self.gs
    }

    /// Whether a checkpoint failed its check: the file's seek data was dropped and seeks step from keyframes.
    pub fn checkpoints_failed(&self) -> bool {
        self.failed
    }

    /// Advance one tick; false at the end of the recording.
    pub fn step(&mut self) -> bool {
        if self.tick >= self.end {
            return false;
        }
        let i = (self.tick - self.first) as usize;
        self.inputs.masks_at(self.tick, &mut self.scratch);
        let evs = to_events(&self.events[i]);
        let (next, _) = advance(&mut self.sim, &self.state, &self.scratch, evs.as_ref(), &self.gs, &self.maps);
        self.prev = std::mem::replace(&mut self.state, next);
        self.tick += 1;
        true
    }

    /// Move to the state at `tick` (clamped to the recording). Restores the nearest earlier state
    /// ([`ReplayPlayer::restore_point`]) when that saves stepping, then steps; afterwards `states()`
    /// holds the states at `tick - 1` and `tick` (the interpolation pair).
    pub fn seek(&mut self, tick: u32) {
        let tick = tick.clamp(self.first, self.end);
        let (rt, from) = self.restore_point(tick);
        if tick < self.tick || rt > self.tick {
            let s = self.restore_state(from).clone();
            self.tick = rt;
            self.prev = s.clone();
            self.state = s;
        }
        while self.tick < tick {
            self.step();
        }
    }

    /// Whether a seek to `tick` must wait for the build: it would step more than two intervals from where it starts, and the build has work left.
    pub fn seek_waits(&mut self, tick: u32) -> bool {
        let tick = tick.clamp(self.first, self.end);
        let (rt, _) = self.restore_point(tick);
        let from = if tick < self.tick || rt > self.tick { rt } else { self.tick };
        self.work() && tick - from > 2 * KEYFRAME_INTERVAL
    }

    /// The state a seek to `tick` starts from, at or before `tick - 1`: the last checkpoint, else the last keyframe.
    /// A checkpoint is decoded and checked here on first use (see [`ReplayPlayer::verify_checkpoint`]).
    fn restore_point(&mut self, tick: u32) -> (u32, Restore) {
        let before = tick.saturating_sub(1).max(self.first);
        let n = self.checkpoints.partition_point(|c| c.tick <= before);
        if n > 0 && self.verify_checkpoint(n - 1) {
            return (self.checkpoints[n - 1].tick, Restore::Checkpoint(n - 1));
        }
        let k = self.keyframes.partition_point(|k| k.0 <= before) - 1;
        (self.keyframes[k].0, Restore::Keyframe(k))
    }

    fn restore_state(&self, from: Restore) -> &State {
        match from {
            Restore::Checkpoint(i) => self.checkpoints[i].state.as_ref().expect("verified by restore_point"),
            Restore::Keyframe(k) => &self.keyframes[k].1,
        }
    }

    /// Decodes checkpoint `i` (once) and checks its state against its hash. A bad encoding or a mismatch
    /// drops every checkpoint and sets `failed`. Returns whether checkpoint `i` is usable.
    fn verify_checkpoint(&mut self, i: usize) -> bool {
        if self.checkpoints[i].state.is_some() {
            return true;
        }
        let hash = self.checkpoints[i].hash;
        let c = &self.replay.checkpoints[self.checkpoints[i].index];
        let state = B64.decode(&c.state).ok().and_then(|b| decode_state(&b).ok()).filter(|s| checksum(s) == hash);
        match state {
            Some(s) => {
                self.checkpoints[i].state = Some(s);
                true
            }
            None => {
                self.checkpoints.clear();
                self.failed = true;
                false
            }
        }
    }

    /// Whether the build has work left: checkpoints to check, or keyframes still to keep.
    fn work(&self) -> bool {
        !self.checkpoints.is_empty() || self.keyframes.last().is_some_and(|k| k.0 + KEYFRAME_INTERVAL < self.end)
    }

    /// Simulate up to `max_ticks` more ticks past the last keyframe, keeping one every [`KEYFRAME_INTERVAL`]
    /// and checking each checkpoint the simulation reaches (a mismatch drops them all and sets
    /// [`ReplayPlayer::checkpoints_failed`]). The position is kept between calls, so a slice may be shorter
    /// than an interval. Returns true once there is nothing left to build or check.
    /// Meant for idle time after loading, so seeks step at most one interval.
    pub fn build_keyframes(&mut self, max_ticks: u32) -> bool {
        let last = self.keyframes.len() - 1;
        let (mut tick, mut state) = match self.build.take() {
            Some(c) if c.0 >= self.keyframes[last].0 => c,
            _ => (self.keyframes[last].0, self.keyframes[last].1.clone()),
        };
        let mut budget = max_ticks;
        while tick < self.end && budget > 0 && self.work() {
            let i = (tick - self.first) as usize;
            self.inputs.masks_at(tick, &mut self.scratch);
            let evs = to_events(&self.events[i]);
            let (next, _) = advance(&mut self.sim, &state, &self.scratch, evs.as_ref(), &self.gs, &self.maps);
            state = next;
            tick += 1;
            budget -= 1;
            if self.checkpoints.front().is_some_and(|c| c.tick == tick) {
                let c = self.checkpoints.pop_front().expect("checkpoint at the front");
                if checksum(&state) != c.hash {
                    self.checkpoints.clear();
                    self.failed = true;
                }
            }
            if (tick - self.first) % KEYFRAME_INTERVAL == 0 && tick < self.end {
                self.keyframes.push((tick, state.clone()));
            }
        }
        let done = !self.work();
        self.build = (!done).then_some((tick, state));
        done
    }
}

/// Checks a recording someone uploaded, which other players' engines then run: settings, player ids, names, maps and
/// snapshot within limits, and every tick simulated. `on_time` is asked between steps; `false` ends the check.
/// A recording crafted to crash the simulation panics here, so call it where a panic is caught.
/// Returns the ids of those who play in it: everyone who started the match and everyone the recording shows.
pub fn verify_clip(replay: &Replay, mut on_time: impl FnMut() -> bool) -> Result<BTreeSet<u32>, ReplayError> {
    let bad = |what: &str| Err(ReplayError::Format(what.into()));
    let slow = || ReplayError::Format("takes too long to play".into());
    let start = &replay.start;
    if let Err(setting) = start.settings.validate() {
        return bad(setting);
    }
    // tick numbers are 32-bit: a start this late cannot overflow them
    if !valid_tick_hz(start.tick_hz) || replay.first_tick > u32::MAX / 2 || start.start_tick > u32::MAX / 2 {
        return bad("bad timing");
    }
    // recordings cut into clips carry no seek checkpoints: nothing to check them against
    if !replay.checkpoints.is_empty() {
        return bad("unexpected checkpoints");
    }
    // recordings hold the names players have, old ones too
    if replay.names.len() > MAX_CLIP_JOINS || !replay.names.iter().all(|(_, name)| name_shape(name)) {
        return bad("bad player names");
    }
    let ticks = replay.decode_ticks()?;
    let joined = ticks.iter().flat_map(|t| &t.events).filter_map(|e| match e {
        TickEvent::Join(p, _) => Some(*p),
        TickEvent::Leave(_) => None,
    });
    let players = start.players.iter().map(|p| p.0).chain(joined);
    if players.clone().count() > MAX_CLIP_JOINS {
        return bad("too many players");
    }
    let pressing = replay.held.iter().map(|h| h.0).chain(ticks.iter().flat_map(|t| &t.changes).map(|c| c.0));
    if players.chain(pressing).any(|p| p >= MAX_CLIP_PLAYER_ID) {
        return bad("bad player id");
    }
    if start.maps.is_empty() || start.maps.len() > MAX_CLIP_MAPS {
        return bad("bad map count");
    }
    let (mut shapes, mut vertices) = (0, 0);
    let mut maps = Vec::with_capacity(start.maps.len());
    for code in &start.maps {
        let state = State::from_map(&MapData::from_code(code).map_err(|e| ReplayError::Match(MatchError::Map(e)))?);
        for body in state.bodies.values() {
            shapes += body.def.shapes.len();
            vertices += body.def.shapes.iter().map(|s| s.points.len()).sum::<usize>();
        }
        if shapes > CLIP_MAP_BUDGET * MAX_MAP_SHAPES || vertices > CLIP_MAP_BUDGET * MAX_MAP_VERTICES {
            return bad("maps are too large");
        }
        if !on_time() {
            return Err(slow());
        }
        maps.push(state);
    }
    if let Some(snapshot) = &replay.snapshot {
        let packed = B64.decode(snapshot).map_err(|_| ReplayError::Format("snapshot is not base64".into()))?;
        if miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(&packed, MAX_CLIP_SNAPSHOT).is_err() {
            return bad("bad snapshot");
        }
    }
    let mut player = ReplayPlayer::with_maps(replay.clone(), maps)?;
    // the snapshot does not come from the maps: it could hold anything
    player.states().1.check_limits().map_err(|e| ReplayError::Match(MatchError::Map(e)))?;
    let mut played: BTreeSet<u32> = start.players.iter().map(|p| p.0).chain(player.states().1.players.ids()).collect();
    while player.step() {
        if player.sim.overloaded() {
            return bad("the map is too complex to simulate");
        }
        if !on_time() {
            return Err(slow());
        }
        played.extend(player.states().1.players.ids());
    }
    Ok(played)
}

/// The last `max_ticks` ticks of `source` as a recording that starts from a
/// state snapshot, so it plays back exactly as the match did over that span.
pub fn clip(source: &Replay, max_ticks: u32) -> Result<Replay, ReplayError> {
    let mut player = ReplayPlayer::new(source.clone())?;
    let from = player.end_tick().saturating_sub(max_ticks).max(player.first_tick());
    player.seek(from);
    let snapshot = encode_state(player.states().1);
    // the masks in effect just before `from`: the source's held masks, then
    // every change made before it, in order
    let mut held: BTreeMap<u32, u8> = source.held.iter().copied().collect();
    let ticks = source.decode_ticks()?;
    for t in ticks.iter().take_while(|t| t.tick < from) {
        for &(p, m) in &t.changes {
            held.insert(p, m);
        }
    }
    let held: Vec<(u32, u8)> = held.into_iter().filter(|e| e.1 != 0).collect();
    let mut recorder = ReplayRecorder::new(source.start.clone(), Some((from, snapshot, held)));
    recorder.push(&ticks);
    Ok(recorder.finish(source.names.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::InputFrame;
    use crate::timeline::{ServerMatch, checksum};
    use neobox_sim::MapData;

    fn start() -> MatchStart {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../maps/01-proving-grounds.json");
        let json: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let code = MapData::from_json(&json["map"]).unwrap().to_code();
        MatchStart {
            seed: 9,
            start_tick: 0,
            tick_hz: 30.0,
            players: vec![(0, 1.0), (1, 1.0)],
            settings: GameSettings::default(),
            maps: vec![code],
            intro: false,
            rotation: false,
        }
    }

    /// The menu plays this clip on a server with no clips. Its snapshot was encoded by an older build, so it fails as soon
    /// as a change to the state's binary layout stops old recordings (clips, saved replays) decoding.
    #[test]
    fn bundled_demo_clip_still_plays() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../client/public/clips/demo.json");
        let replay = Replay::from_json(&std::fs::read(path).unwrap()).unwrap();
        assert!(replay.snapshot.is_some(), "the demo must keep a snapshot to cover old encoded states");
        // the upload limits must let a real clip through
        verify_clip(&replay, || true).unwrap();
        let player = ReplayPlayer::new(replay).unwrap();
        assert!(player.end_tick() > player.first_tick());
    }

    #[test]
    fn an_uploaded_clip_that_could_exhaust_a_viewer_is_refused() {
        let start = start();
        let mut server = ServerMatch::new(start.clone()).unwrap();
        let mut recorder = ReplayRecorder::new(start, None);
        for _ in 0..60 {
            recorder.push(&[server.step()]);
        }
        let good = clip(&recorder.finish(vec![(0, "a".to_string())]), 30).unwrap();
        verify_clip(&good, || true).unwrap();
        assert!(verify_clip(&good, || false).is_err(), "the deadline must end the check");
        // an input of player 4 000 000 000 would ask the input log for as many rows
        let mut huge = good.clone();
        huge.held = vec![(4_000_000_000, 1)];
        assert!(verify_clip(&huge, || true).is_err());
        let mut broken = good.clone();
        broken.start.maps = vec!["AAAA".into()];
        assert!(verify_clip(&broken, || true).is_err());

        // the snapshot is a state of its own, which no map vouches for
        let refused = |change: &dyn Fn(&mut State)| {
            let mut state = decode_state(&B64.decode(good.snapshot.as_ref().unwrap()).unwrap()).unwrap();
            change(&mut state);
            let mut crafted = good.clone();
            crafted.snapshot = Some(B64.encode(encode_state(&state)));
            verify_clip(&crafted, || true).is_err()
        };
        assert!(!refused(&|_| {}));
        assert!(refused(&|s| s.sounds = vec![neobox_sim::state::Sound { ttl: 1e9, ..Default::default() }; 10_000]));
        assert!(refused(&|s| s.caps = vec![neobox_sim::map::MapCap::default(); 100]));
    }

    /// A wide map's view survives a snapshot (a late join, a clip that starts mid-match) though `wide` is not encoded.
    #[test]
    fn snapshot_keeps_a_wide_view() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../maps/01-proving-grounds.json");
        let mut json: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        json["map"]["set"]["aspect"] = "wide".into();
        let map = MapData::from_json(&json["map"]).unwrap();
        let state = State::from_map(&map);
        assert!(state.settings.wide);
        let back = decode_state(&encode_state(&state)).unwrap();
        assert_eq!(back.settings.view_aspect(), state.settings.view_aspect());
    }

    #[test]
    fn clip_plays_back_like_the_source_match() {
        let start = start();
        let mut server = ServerMatch::new(start.clone()).unwrap();
        let mut recorder = ReplayRecorder::new(start, None);
        let mut hashes = vec![checksum(&server.state)];
        let mut rng = 0x9e37_79b9_7f4a_7c15u64;
        for _ in 0..600 {
            for p in 0..2u32 {
                rng ^= rng << 13;
                rng ^= rng >> 7;
                rng ^= rng << 17;
                if rng % 5 == 0 {
                    let frame = InputFrame { ack: 0, now: server.tick, frame: 0, changes: vec![(server.input_ack(p) + 1, server.tick, (rng >> 8) as u8)] };
                    server.submit(p, &frame);
                }
            }
            recorder.push(&[server.step()]);
            hashes.push(checksum(&server.state));
        }
        let source = Replay::from_json(recorder.finish(vec![(0, "a".to_string())]).to_json().as_bytes()).unwrap();

        // the last 150 ticks: they start from a snapshot with the held masks
        let c = Replay::from_json(clip(&source, 150).unwrap().to_json().as_bytes()).unwrap();
        let mut player = ReplayPlayer::new(c).unwrap();
        assert_eq!((player.first_tick(), player.end_tick()), (450, 600));
        assert_eq!(checksum(player.states().1), hashes[450]);
        while player.step() {
            assert_eq!(checksum(player.states().1), hashes[player.tick() as usize], "tick {}", player.tick());
        }
        player.seek(455);
        assert_eq!(checksum(player.states().1), hashes[455]);

        // longer than the recording: the whole match
        let c = clip(&source, 10_000).unwrap();
        let mut player = ReplayPlayer::new(c).unwrap();
        assert_eq!((player.first_tick(), player.end_tick()), (0, 600));
        player.seek(600);
        assert_eq!(checksum(player.states().1), hashes[600]);
    }

    #[test]
    fn seek_lands_on_the_stepped_state() {
        let start = start();
        let mut server = ServerMatch::new(start.clone()).unwrap();
        let mut recorder = ReplayRecorder::new(start, None);
        let mut hashes = vec![checksum(&server.state)];
        let mut rng = 0x2545_f491_4f6c_dd1du64;
        for _ in 0..900 {
            for p in 0..2u32 {
                rng ^= rng << 13;
                rng ^= rng >> 7;
                rng ^= rng << 17;
                if rng % 5 == 0 {
                    let frame = InputFrame { ack: 0, now: server.tick, frame: 0, changes: vec![(server.input_ack(p) + 1, server.tick, (rng >> 8) as u8)] };
                    server.submit(p, &frame);
                }
            }
            recorder.push(&[server.step()]);
            hashes.push(checksum(&server.state));
        }
        let source = Replay::from_json(recorder.finish(vec![(0, "a".to_string())]).to_json().as_bytes()).unwrap();

        // forward, backward, onto a keyframe, the end, and the first tick; keyframes built in the background before the third
        let mut player = ReplayPlayer::new(source.clone()).unwrap();
        for (n, target) in [430u32, 61, 300, 899, 1].into_iter().enumerate() {
            if n == 2 {
                while !player.build_keyframes(100) {}
            }
            player.seek(target);
            let seeked = checksum(player.states().1);
            let seeked_prev = checksum(player.states().0);
            let mut stepped = ReplayPlayer::new(source.clone()).unwrap();
            while stepped.tick() < target {
                stepped.step();
            }
            let stepped_now = checksum(stepped.states().1);
            eprintln!("seek tick {target}: seek {seeked:016x} stepped-from-zero {stepped_now:016x}");
            assert_eq!(seeked, stepped_now, "tick {target}");
            assert_eq!(seeked, hashes[target as usize], "tick {target} vs server");
            assert_eq!(seeked_prev, checksum(stepped.states().0), "prev of tick {target}");
        }
    }

    /// A recording of `ticks` random inputs, and the server's state hash at every tick (index = tick).
    /// With `capture`, the recording keeps its checkpoints.
    fn recording(ticks: u32, seed: u64, capture: bool) -> (Vec<u64>, Replay) {
        let start = start();
        let mut server = ServerMatch::new(start.clone()).unwrap();
        let mut recorder = ReplayRecorder::new(start, None);
        let mut hashes = vec![checksum(&server.state)];
        let mut states = vec![server.state.clone()];
        let mut rng = seed;
        for _ in 0..ticks {
            for p in 0..2u32 {
                rng ^= rng << 13;
                rng ^= rng >> 7;
                rng ^= rng << 17;
                if rng % 5 == 0 {
                    let frame = InputFrame { ack: 0, now: server.tick, frame: 0, changes: vec![(server.input_ack(p) + 1, server.tick, (rng >> 8) as u8)] };
                    server.submit(p, &frame);
                }
            }
            recorder.push(&[server.step()]);
            states.push(server.state.clone());
            if capture {
                // as the match does: a checkpoint is taken some ticks after its tick is recorded
                const LAG: u32 = 7;
                let t = recorder.next_tick().saturating_sub(LAG);
                recorder.capture(t, &states[t as usize]);
            }
            hashes.push(checksum(&server.state));
        }
        let replay = Replay::from_json(recorder.finish(vec![(0, "a".to_string())]).to_json().as_bytes()).unwrap();
        (hashes, replay)
    }

    /// Seeks to each target and checks the state (and the one before) against the server's.
    fn check_seeks(player: &mut ReplayPlayer, hashes: &[u64], targets: &[u32]) {
        for &target in targets {
            player.seek(target);
            assert_eq!(checksum(player.states().1), hashes[target as usize], "tick {target}");
            if target > 0 {
                assert_eq!(checksum(player.states().0), hashes[target as usize - 1], "tick {} before {target}", target - 1);
            }
        }
    }

    #[test]
    fn checkpoints_seek_like_the_server() {
        let (hashes, source) = recording(900, 0x2545_f491_4f6c_dd1du64, true);
        assert_eq!(source.checkpoints.iter().map(|c| c.tick).collect::<Vec<_>>(), vec![150, 300, 450, 600, 750]);
        let mut player = ReplayPlayer::new(source).unwrap();
        assert!(!player.checkpoints_failed());
        // before any build, seeks restore from the checkpoints
        for target in [430u32, 61, 300, 899, 1, 0, 600] {
            assert!(!player.seek_waits(target), "tick {target}");
        }
        check_seeks(&mut player, &hashes, &[430, 61, 300, 899, 1, 0, 600]);
        while !player.build_keyframes(100) {}
        assert!(!player.checkpoints_failed());
        check_seeks(&mut player, &hashes, &[899, 1, 430, 300, 600]);
    }

    #[test]
    fn a_recording_without_checkpoints_waits_for_the_build() {
        let (hashes, source) = recording(900, 0x2545_f491_4f6c_dd1du64, false);
        assert!(source.checkpoints.is_empty());
        let mut player = ReplayPlayer::new(source).unwrap();
        assert!(!player.checkpoints_failed());
        assert!(player.seek_waits(430));
        while !player.build_keyframes(100) {}
        for target in [430u32, 61, 300, 899, 1, 0, 600] {
            assert!(!player.seek_waits(target), "tick {target}");
        }
        check_seeks(&mut player, &hashes, &[430, 61, 300, 899, 1, 0, 600]);
    }

    #[test]
    fn a_checkpoint_that_does_not_match_its_hash_is_dropped_when_a_seek_reaches_it() {
        let (hashes, mut source) = recording(900, 0x9e37_79b9_7f4a_7c15u64, true);
        source.checkpoints[1].hash ^= 1;
        let mut player = ReplayPlayer::new(source).unwrap();
        assert!(!player.checkpoints_failed(), "a checkpoint is checked when a seek starts from it");
        assert!(player.seek_waits(430), "seeks step from the keyframes again");
        assert!(player.checkpoints_failed(), "the whole set is dropped");
        while !player.build_keyframes(100) {}
        check_seeks(&mut player, &hashes, &[430, 61, 300, 899, 1, 0, 600]);
    }

    #[test]
    fn a_checkpoint_with_a_consistent_hash_but_a_wrong_state_is_dropped_by_the_build() {
        let (hashes, mut source) = recording(900, 0x2545_f491_4f6c_dd1du64, true);
        // a state that passes the decode check (its hash matches) but is not the state at tick 300
        assert_ne!(hashes[0], hashes[300]);
        let wrong = ReplayPlayer::new(source.clone()).unwrap();
        source.checkpoints[1] = Checkpoint { tick: 300, hash: hashes[0], state: B64.encode(encode_state(wrong.states().1)) };
        let mut player = ReplayPlayer::new(source).unwrap();
        assert!(!player.checkpoints_failed(), "only the build can see this one");
        while !player.build_keyframes(100) {}
        assert!(player.checkpoints_failed());
        check_seeks(&mut player, &hashes, &[430, 300, 61, 899, 1, 0, 600]);
    }
}
