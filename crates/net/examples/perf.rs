//! Time per tick of the simulation and the netcode, with a hash of every state it passes through.
//!
//! `cargo run --release -p neobox-net --example perf [filter [rounds]]`
//!
//! A change may only make a line faster: the hash beside it must stay the same, because the server and every client have to
//! reach the same state bit for bit. The time is the fastest of several rounds, which the rest of the machine disturbs least.

use neobox_net::{checksum, encode_state, ClientSession, InputFrame, MatchStart, ServerFrame, ServerMatch, TickData};
use neobox_sim::settings::mode;
use neobox_sim::{advance, match_start, GameSettings, MapData, Sim, State};
use serde_json::{json, Value};
use std::hint::black_box;
use std::time::Instant;

const TICKS: u32 = 900;
const ROUNDS: usize = 9;

/// The same keys on every run: each player holds a pseudo-random mask for eight ticks.
fn mask(player: u32, tick: u32) -> u8 {
    let mut h = (u64::from(tick / 8) << 8 | u64::from(player)).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    h ^= h >> 31;
    h = h.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    (h >> 40) as u8
}

struct Case {
    name: String,
    code: String,
    players: u32,
}

fn cases() -> Vec<Case> {
    let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../maps/");
    let read = |f: &str| -> Value { serde_json::from_str(&std::fs::read_to_string(format!("{root}{f}")).expect(f)).expect(f) };
    let mut out = Vec::new();
    for (file, players) in [("01-proving-grounds.json", 2), ("01-proving-grounds.json", 8), ("03-playground.json", 4), ("04-team-fort.json", 8)] {
        let code = MapData::from_json(&read(file)["map"]).expect(file).to_code();
        out.push(Case { name: format!("{}/{players}p", &file[3..file.len() - 5]), code, players });
    }
    let rotation = read("rotation/maps2.json");
    for m in rotation["maps"].as_array().expect("maps") {
        let name = m["name"].as_str().unwrap_or("").to_lowercase().replace(' ', "-");
        out.push(Case { name: format!("rotation/{name}/4p"), code: m["leveldata"].as_str().expect("leveldata").to_string(), players: 4 });
    }
    // Many moving bodies in one heap: the solver and the broadphase do nearly all the work.
    let mut bodies = vec![json!({ "1": 1, "14": 0, "s": [{ "p": [-30.0, 14.0, 30.0, 14.0, 30.0, 15.0, -30.0, 15.0] }] })];
    for i in 0..120 {
        let (x, y) = (f64::from(i % 12) * 1.5 - 8.0, 12.0 - f64::from(i / 12) * 1.5);
        bodies.push(json!({ "1": i + 2, "14": 2, "s": [{ "p": [x - 0.5, y - 0.5, x + 0.5, y - 0.5, x + 0.5, y + 0.5, x - 0.5, y + 0.5] }] }));
    }
    let heap = json!({ "b": bodies, "j": [], "s": [{ "1": -6.0, "2": 9.0, "5": true }, { "1": 6.0, "2": 9.0, "5": true }], "set": { "15": 60.0, "16": 30.0, "18": 15.0 } });
    out.push(Case { name: "heap-120/2p".into(), code: MapData::from_json(&heap).expect("heap").to_code(), players: 2 });
    out
}

fn settings() -> GameSettings {
    GameSettings { game_mode: mode::KILLS, objective_limit: 0.0, ..GameSettings::default() }
}

/// Rounds per line: the second argument, or [`ROUNDS`]. One is enough under a profiler that counts instructions.
fn rounds() -> usize {
    std::env::args().nth(2).and_then(|n| n.parse().ok()).unwrap_or(ROUNDS)
}

/// Fastest of [`rounds`] rounds, in ns per `n`; every round must return the same hash.
fn best(n: u32, mut round: impl FnMut() -> (u128, u64)) -> (f64, u64) {
    let (mut ns, hash) = round();
    for _ in 1..rounds() {
        let (t, h) = round();
        assert_eq!(h, hash, "two rounds of the same input disagree");
        ns = ns.min(t);
    }
    (ns as f64 / f64::from(n), hash)
}

fn fold(h: u64, v: u64) -> u64 {
    (h ^ v).wrapping_mul(0x100_0000_01b3)
}

fn line(kind: &str, name: &str, unit: &str, (ns, hash): (f64, u64)) {
    println!("{kind:<9} {name:<34} {ns:>10.0} {unit:<9} {hash:016x}");
}

fn main() {
    let filter = std::env::args().nth(1).unwrap_or_default();
    let mut total = 0.0;
    for c in cases() {
        let label = |kind: &str| format!("{kind} {}", c.name).contains(&filter);
        let players: Vec<(u32, f64)> = (0..c.players).map(|p| (p, if c.players == 8 { f64::from(p % 2) + 2.0 } else { 1.0 })).collect();
        let gs = settings();
        let lobby = State::from_map(&MapData::from_code(&c.code).expect("map"));
        let maps = [lobby.clone()];
        let start = MatchStart { seed: 7, start_tick: 0, tick_hz: 30.0, players: players.clone(), settings: gs.clone(), maps: vec![c.code.clone()], intro: false, rotation: false };

        if label("sim") {
            let r = best(TICKS, || {
                let mut sim = Sim::new();
                let mut state = match_start(&lobby, 7, &players, &gs, false, false);
                let mut masks = vec![0; c.players as usize];
                let (mut ns, mut hash) = (0, 0);
                for t in 0..TICKS {
                    for (p, m) in masks.iter_mut().enumerate() {
                        *m = mask(p as u32, t);
                    }
                    let at = Instant::now();
                    state = advance(&mut sim, &state, &masks, None, &gs, &maps).0;
                    ns += at.elapsed().as_nanos();
                    if t % 10 == 0 {
                        hash = fold(hash, checksum(&state));
                    }
                }
                (ns, fold(hash, checksum(&state)))
            });
            total += r.0;
            line("sim", &c.name, "ns/tick", r);
        }

        // One client six ticks ahead of a server whose batches come every third tick: what a phone does all match long.
        if label("client") {
            let (batches, server_hash) = record(&start, c.players);
            let r = best(TICKS, || {
                let mut s = ClientSession::new(start.clone(), Some(0)).expect("session");
                let (mut ns, mut hash) = (0, 0);
                for (i, b) in batches.iter().enumerate() {
                    let known = i as u32 * 3;
                    let at = Instant::now();
                    for t in known + 6..known + 9 {
                        s.local_input(t, mask(0, t));
                        s.advance_to(t);
                    }
                    s.on_ticks(b);
                    ns += at.elapsed().as_nanos();
                    hash = fold(hash, checksum(s.confirmed_state()));
                }
                assert!(s.desync.is_none(), "desync");
                (ns, hash)
            });
            line("client", &c.name, "ns/tick", (r.0, fold(r.1, server_hash)));
        }

        if label("encode") {
            let mut m = ServerMatch::new(start.clone()).expect("match");
            for _ in 0..120 {
                m.step();
            }
            let n = 200;
            line("encode", &format!("{} checksum", c.name), "ns", best(n, || timed(n, || checksum(black_box(&m.state)))));
            line("encode", &format!("{} snapshot", c.name), "ns", best(n, || timed(n, || encode_state(black_box(&m.state)).len() as u64)));
        }
    }
    if "frame".contains(&filter) || filter.is_empty() {
        let n = 20_000;
        let ticks: Vec<TickData> = (0..3).map(|t| TickData { tick: 9000 + t, changes: vec![(1, 5), (3, 0)], events: vec![] }).collect();
        let f = ServerFrame::Batch { ticks, input_ack: 812, margin16: 35, margin_frame: 9001 };
        let bytes = f.encode();
        line("frame", "batch encode", "ns", best(n, || timed(n, || black_box(&f).encode().len() as u64)));
        line("frame", "batch decode", "ns", best(n, || timed(n, || u64::from(ServerFrame::decode(black_box(&bytes)).is_ok()))));
    }
    println!("sim total {total:.0} ns over one tick of every map");
}

fn timed(n: u32, mut f: impl FnMut() -> u64) -> (u128, u64) {
    let at = Instant::now();
    let mut last = 0;
    for _ in 0..n {
        last = black_box(f());
    }
    (at.elapsed().as_nanos(), last)
}

/// The server's confirmed ticks in batches of three, and its final checksum.
fn record(start: &MatchStart, players: u32) -> (Vec<Vec<TickData>>, u64) {
    let mut m = ServerMatch::new(start.clone()).expect("match");
    let mut batches = Vec::new();
    for t in 0..TICKS {
        for p in 0..players {
            m.submit(p, &InputFrame { ack: 0, now: t, frame: t + 1, changes: vec![(t + 1, t, mask(p, t))] });
        }
        if t % 3 == 0 {
            batches.push(Vec::with_capacity(3));
        }
        batches.last_mut().expect("batch").push(m.step());
    }
    (batches, m.checksum())
}
