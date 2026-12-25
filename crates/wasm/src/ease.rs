//! Rollback corrections, drawn as a short glide instead of a jump.
//!
//! Another player's key press takes effect at its tick but arrives some ticks later: the rollback then moves that player,
//! and whatever it touched, to where they should have been. The simulation takes the new positions at once; only the drawn
//! ones start from where they were on screen and close the gap within a few frames. The local player is left out: it is
//! drawn where it is simulated, always, because its keys must show at once and touch Jump reads its drawn height.

use neobox_net::ClientSession;
use neobox_sim::map::BODY_STATIC;
use neobox_sim::state::{Body, Player, State};

use crate::frame::{lerp, lerp_angle, wrap_angle};

/// Time in which a drawn gap shrinks to about a third, in ms. Shorter, and the correction of a short key press still shows
/// as a jump at 100 ms of ping; longer, and players are drawn away from where they can be hit for no visible gain.
const FADE_MS: f64 = 40.0;
/// A gap above this many metres is no late key press but another place (a portal, a respawn): drawn at once.
const LONGEST: f64 = 4.0;
/// A gap below this, in metres and radians, is over: less than a tenth of a pixel.
const OVER: f64 = 0.002;

/// x, y and angle.
pub type Pose = (f64, f64, f64);

/// What a pose belongs to. A body goes by its definition's address too: after a map change the same number is another body.
#[derive(Clone, Copy, PartialEq)]
enum Who {
    Player(u32),
    Body(u32, usize),
}

fn body(id: u32, b: &Body) -> Who {
    Who::Body(id, std::sync::Arc::as_ptr(&b.def) as usize)
}

#[derive(Default)]
pub struct Ease {
    /// the moment the last frame drew, as a fractional tick
    drawn: f64,
    /// where everything was at that moment before the server's message being applied
    before: Vec<(Who, Pose)>,
    /// drawn pose minus simulated pose, for what a rollback moved
    gaps: Vec<(Who, Pose)>,
}

impl Ease {
    pub fn clear(&mut self) {
        self.gaps.clear();
    }

    /// A frame at tick `tick_f`, `dt` seconds after the last: the gaps shrink.
    pub fn frame(&mut self, tick_f: f64, dt: f64) {
        self.drawn = tick_f;
        if self.gaps.is_empty() {
            return;
        }
        let k = (-dt.max(0.0) * 1000.0 / FADE_MS).exp();
        self.gaps.retain_mut(|(_, g)| {
            *g = (g.0 * k, g.1 * k, g.2 * k);
            g.0.abs().max(g.1.abs()).max(g.2.abs()) > OVER
        });
    }

    /// Apply a server message to the session; what a rollback in it moves on screen starts to glide.
    pub fn apply(&mut self, s: &mut ClientSession, message: impl FnOnce(&mut ClientSession)) {
        let at = self.drawn.min(s.head() as f64);
        let rollbacks = s.rollbacks;
        let (prev, cur, t) = s.pair_at(at);
        self.before.clear();
        self.before.extend(poses(prev, cur, t, s.local));
        message(s);
        // a moment no longer held has been final for a while: nothing moved there
        if s.rollbacks == rollbacks || at < s.base as f64 {
            return;
        }
        let (prev, cur, t) = s.pair_at(at);
        // both lists run in the same order
        let mut from = 0;
        for (who, new) in poses(prev, cur, t, s.local) {
            let Some(i) = self.before[from..].iter().position(|e| e.0 == who) else { continue };
            let old = self.before[from + i].1;
            from += i + 1;
            let moved = (old.0 - new.0, old.1 - new.1, wrap_angle(old.2 - new.2));
            if moved == (0.0, 0.0, 0.0) {
                continue;
            }
            let i = self.gaps.iter().position(|e| e.0 == who).unwrap_or_else(|| {
                self.gaps.push((who, (0.0, 0.0, 0.0)));
                self.gaps.len() - 1
            });
            let g = &mut self.gaps[i].1;
            *g = (g.0 + moved.0, g.1 + moved.1, wrap_angle(g.2 + moved.2));
            if g.0.hypot(g.1) > LONGEST {
                self.gaps.swap_remove(i);
            }
        }
    }

    fn gap(&self, who: Who) -> Pose {
        self.gaps.iter().find(|e| e.0 == who).map_or((0.0, 0.0, 0.0), |e| e.1)
    }

    /// How far from its simulated place player `id` is drawn.
    pub fn player_gap(&self, id: u32) -> (f64, f64) {
        let g = self.gap(Who::Player(id));
        (g.0, g.1)
    }

    /// Where player `id` is drawn at `t` between two ticks.
    pub fn player(&self, id: u32, prev: Option<&Player>, cur: &Player, t: f64) -> Pose {
        add(player_pose(prev, cur, t), self.gap(Who::Player(id)))
    }

    /// Where body `id` is drawn at `t` between two ticks.
    pub fn body(&self, id: u32, prev: Option<&Body>, cur: &Body, t: f64) -> Pose {
        let pose = body_pose(prev, cur, t);
        if self.gaps.is_empty() { pose } else { add(pose, self.gap(body(id, cur))) }
    }
}

fn add(a: Pose, b: Pose) -> Pose {
    (a.0 + b.0, a.1 + b.1, a.2 + b.2)
}

/// Every player but `local` and every body that can move, at `t` between two ticks.
fn poses<'a>(prev: &'a State, cur: &'a State, t: f64, local: Option<u32>) -> impl Iterator<Item = (Who, Pose)> + 'a {
    let others = cur.players.iter().filter(move |&(id, _)| local != Some(id));
    let players = others.map(move |(id, p)| (Who::Player(id), player_pose(prev.players.get(id), p, t)));
    let moving = cur.bodies.iter().filter(|(_, b)| b.def.motion != BODY_STATIC);
    players.chain(moving.map(move |(id, b)| (body(id, b), body_pose(prev.bodies.get(id), b, t))))
}

/// A teleported player snaps.
fn player_pose(prev: Option<&Player>, cur: &Player, t: f64) -> Pose {
    match prev {
        Some(p) if !cur.teleported => (lerp(p.x, cur.x, t), lerp(p.y, cur.y, t), lerp_angle(p.angle, cur.angle, t)),
        _ => (cur.x, cur.y, cur.angle),
    }
}

fn body_pose(prev: Option<&Body>, cur: &Body, t: f64) -> Pose {
    match prev {
        Some(p) if !cur.teleported && std::sync::Arc::ptr_eq(&p.def, &cur.def) => {
            (lerp(p.x, cur.x, t), lerp(p.y, cur.y, t), lerp_angle(p.angle, cur.angle, t))
        }
        _ => (cur.x, cur.y, cur.angle),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::{Feed, FrameBuilder, Meta, PLAYER_WORDS};
    use neobox_net::{MatchStart, TickData};
    use neobox_sim::input::{LEFT, RIGHT};
    use neobox_sim::{GameSettings, MapData};

    /// Ticks a remote key press is late, about 100 ms.
    const LATE: u32 = 3;
    const PRESS: u32 = 20;
    /// Frames per tick.
    const FRAMES: u32 = 4;

    /// Player 0 is local, player 1 remote; a loose box lies against player 1's right side.
    fn session() -> ClientSession {
        let map = serde_json::json!({
            "b": [
                { "1": 0, "14": 0, "s": [{ "p": [-30.0, 10.0, 30.0, 10.0, 30.0, 12.0, -30.0, 12.0] }] },
                { "1": 1, "14": 2, "s": [{ "p": [10.5, 9.0, 11.5, 9.0, 11.5, 10.0, 10.5, 10.0] }] }
            ],
            "j": [],
            "s": [{ "1": 0.0, "2": 9.6, "5": true }, { "1": 10.0, "2": 9.6, "5": true }],
            "set": { "15": 60.0, "16": 30.0, "18": 15.0 }
        });
        let start = MatchStart {
            seed: 3,
            start_tick: 0,
            tick_hz: 30.0,
            players: vec![(0, 1.0), (1, 1.0)],
            settings: GameSettings::default(),
            maps: vec![MapData::from_json(&map).unwrap().to_code()],
            intro: false,
            rotation: false,
        };
        ClientSession::new(start, Some(0)).unwrap()
    }

    /// Per frame, where a player is drawn and where the session has it.
    type Track = Vec<((f64, f64), (f64, f64))>;

    /// Player 1 presses `remote` from tick PRESS on and the client hears of it LATE ticks later; player 0 presses `own`
    /// from PRESS on. Returns the tracks of both players.
    fn play(remote: u8, own: u8, glide: bool) -> [Track; 2] {
        let mut s = session();
        let mut f = FrameBuilder::default();
        let mut tracks = [Vec::new(), Vec::new()];
        for tick in 0..PRESS + 40 {
            if tick > LATE {
                let t = tick - LATE - 1;
                let mut changes = Vec::new();
                if t == PRESS {
                    changes.extend([(0, own), (1, remote)]);
                }
                let batch = [TickData { tick: t, changes, ..TickData::default() }];
                if glide { f.ease.apply(&mut s, |s| s.on_ticks(&batch)) } else { s.on_ticks(&batch) }
            }
            s.local_input(tick, if tick >= PRESS { own } else { 0 });
            s.advance_to(tick + 1);
            for i in 0..FRAMES {
                let at = f64::from(tick) + f64::from(i) / f64::from(FRAMES);
                f.ease.frame(at, 1.0 / 30.0 / f64::from(FRAMES));
                let (prev, cur, t) = s.pair_at(at);
                f.build(prev, cur, t, &GameSettings::default(), Meta::default(), &Feed::default());
                let first = f.words[4] as usize;
                for (p, track) in tracks.iter_mut().enumerate() {
                    let q = &f.words[first + p * PLAYER_WORDS..];
                    let (x, y, _) = player_pose(prev.players.get(p as u32), cur.players.get(p as u32).unwrap(), t);
                    track.push(((f64::from(f32::from_bits(q[1])), f64::from(f32::from_bits(q[2]))), (x, y)));
                }
            }
        }
        tracks
    }

    fn longest_step(t: &Track) -> f64 {
        t.windows(2).map(|w| (w[1].0 .0 - w[0].0 .0).hypot(w[1].0 .1 - w[0].0 .1)).fold(0.0, f64::max)
    }

    #[test]
    fn a_late_key_press_glides_and_ends_where_the_session_has_the_player() {
        let jump = longest_step(&play(LEFT, 0, false)[1]);
        let track = &play(LEFT, 0, true)[1];
        // the step that running alone makes from one frame to the next
        let running = track.windows(2).map(|w| (w[1].1 .0 - w[0].1 .0).abs()).rev().take(8).fold(0.0, f64::max);
        assert!(jump > 1.5 * running, "nothing to smooth: jump {jump}, running {running}");
        assert!(longest_step(track) < jump * 0.6, "step {} of a jump of {jump}", longest_step(track));
        let ((x, y), (sx, sy)) = track[((PRESS + LATE + 10) * FRAMES) as usize];
        assert!((x - sx).hypot(y - sy) < 0.01, "still {} off a third of a second later", (x - sx).hypot(y - sy));
    }

    #[test]
    fn the_local_player_is_always_drawn_where_it_is_simulated() {
        for ((x, y), (sx, sy)) in &play(LEFT, RIGHT, true)[0] {
            assert!((x - sx).hypot(y - sy) < 1e-4, "drawn {} from its simulated place", (x - sx).hypot(y - sy));
        }
    }

    #[test]
    fn what_a_late_player_pushed_glides_with_it() {
        let mut s = session();
        let mut ease = Ease::default();
        s.advance_to(PRESS + 12);
        let at = f64::from(PRESS + 11);
        ease.frame(at, 0.0);
        let shown = |s: &ClientSession, e: &Ease| {
            let (prev, cur, t) = s.pair_at(at);
            (e.body(1, prev.bodies.get(1), cur.bodies.get(1).unwrap(), t).0, e.player(1, prev.players.get(1), cur.players.get(1).unwrap(), t).0)
        };
        let before = shown(&s, &ease);
        ease.apply(&mut s, |s| s.on_hint(1, 2, RIGHT));
        let after = shown(&s, &ease);
        let (moved, _) = shown(&s, &Ease::default());
        assert!(moved - before.0 > 0.1, "the box was not pushed: {} to {moved}", before.0);
        assert!((after.0 - before.0).abs() < 1e-9 && (after.1 - before.1).abs() < 1e-9, "{before:?} to {after:?} in one moment");
    }
}
