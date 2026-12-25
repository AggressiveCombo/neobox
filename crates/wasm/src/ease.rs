//! Rollback corrections, drawn without a jump.
//!
//! Another player's key press takes effect at its tick but arrives some ticks later: the rollback then moves that player,
//! and whatever it touched, to where they should have been. The simulation takes the new positions at once; only the drawn
//! ones do not. A corrected player goes on from where they were on screen: their corrected movement is played from the
//! moment that was nearest to there, so it is shown a little late, and once their keys rest it catches up. That way a small
//! step to one side and back looks as it was made, not as a run too far and a pull back. What is left between the two
//! places, and every body, glides over within a few frames. The local player is left out: it is drawn where it is
//! simulated, always, because its keys must show at once and touch Jump reads its drawn height.

use neobox_net::ClientSession;
use neobox_sim::map::BODY_STATIC;
use neobox_sim::state::{Body, Player, State};

use crate::frame::{lerp, lerp_angle, wrap_angle};

/// Time in which a drawn gap shrinks to about a third, in ms.
const FADE_MS: f64 = 40.0;
/// A player shown late starts to catch up this long after the last correction of their movement, in ms: the next key of
/// somebody who steps from side to side comes sooner, and finds them late enough to be shown right.
const HOLD_MS: f64 = 250.0;
/// How much faster than it was made the movement is played to catch up.
const CATCH_UP: f64 = 0.2;
/// Farthest a player is drawn from their simulated place, in metres across and up; beyond it the catching up does not wait.
/// Across it has to be wide: until the key of somebody who turned around arrives, their simulated place runs on the wrong
/// way, and a player held close to it is drawn running there and back. A jump goes on as predicted, so there the place
/// where they can be hit is worth more.
const BEHIND: (f64, f64) = (2.0, 0.6);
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
    /// where everything was before the server's message being applied: at that moment, and at the moment it was shown at
    before: Vec<(Who, Pose, Pose)>,
    /// what still glides: its drawn pose minus its pose at the moment it is shown at
    gaps: Vec<(Who, Pose)>,
    late: Vec<Late>,
}

/// A player whose movement is shown late.
struct Late {
    id: u32,
    /// how late, in ticks
    ticks: f64,
    /// ms left until it starts to catch up
    hold: f64,
    /// its pose at the moment it is shown at minus its pose at the frame's
    off: Pose,
}

impl Ease {
    pub fn clear(&mut self) {
        self.gaps.clear();
        self.late.clear();
    }

    /// A frame of `s` at tick `tick_f`, `dt` seconds after the last: the gaps shrink and who is shown late catches up.
    pub fn frame(&mut self, s: &ClientSession, tick_f: f64, dt: f64) {
        self.drawn = tick_f;
        // while the prediction is held back, the newest state is on screen
        let at = tick_f.min(s.head() as f64);
        let dt = dt.max(0.0);
        self.late.retain_mut(|l| {
            if l.hold <= 0.0 || too_far(l.off) {
                l.ticks -= dt * s.start.tick_hz * CATCH_UP;
            }
            l.hold -= dt * 1000.0;
            let (Some(shown), Some(now)) = (pose_at(s, l.id, at - l.ticks), pose_at(s, l.id, at)) else { return false };
            l.off = sub(shown, now);
            l.ticks > 0.0
        });
        if self.gaps.is_empty() {
            return;
        }
        let k = (-dt * 1000.0 / FADE_MS).exp();
        self.gaps.retain_mut(|(_, g)| {
            *g = (g.0 * k, g.1 * k, g.2 * k);
            g.0.abs().max(g.1.abs()).max(g.2.abs()) > OVER
        });
    }

    /// Apply a server message to the session; what a rollback in it moves goes on from where it is on screen.
    pub fn apply(&mut self, s: &mut ClientSession, message: impl FnOnce(&mut ClientSession)) {
        let at = self.drawn.min(s.head() as f64);
        let rollbacks = s.rollbacks;
        let (prev, cur, t) = s.pair_at(at);
        self.before.clear();
        let late = &self.late;
        self.before.extend(poses(prev, cur, t, s.local).map(|(who, now)| {
            let l = late.iter().find(|l| who == Who::Player(l.id));
            (who, now, l.and_then(|l| pose_at(s, l.id, at - l.ticks)).unwrap_or(now))
        }));
        message(s);
        // a moment no longer held has been final for a while: nothing moved there
        if s.rollbacks == rollbacks || at < s.base as f64 {
            return;
        }
        let (prev, cur, t) = s.pair_at(at);
        // both lists run in the same order
        let mut from = 0;
        for (who, now) in poses(prev, cur, t, s.local) {
            let Some(i) = self.before[from..].iter().position(|e| e.0 == who) else { continue };
            let (_, was, old) = self.before[from + i];
            from += i + 1;
            // the rollback was about somebody else
            if was == now {
                continue;
            }
            let g = self.gaps.iter().position(|e| e.0 == who);
            let mut new = now;
            if let Who::Player(id) = who {
                let j = self.late.iter().position(|l| l.id == id).unwrap_or_else(|| {
                    self.late.push(Late { id, ticks: 0.0, hold: 0.0, off: (0.0, 0.0, 0.0) });
                    self.late.len() - 1
                });
                let l = &mut self.late[j];
                l.hold = HOLD_MS;
                let shown = at - l.ticks;
                // corrected from a moment on that is not on screen yet
                if shown <= f64::from(s.rolled_to) {
                    continue;
                }
                let drawn = g.map_or(old, |g| add(old, self.gaps[g].1));
                let moment = nearest(s, id, f64::from(s.rolled_to), shown, at, drawn);
                l.ticks = at - moment;
                new = pose_at(s, id, moment).unwrap_or(now);
            }
            let moved = sub(old, new);
            if moved == (0.0, 0.0, 0.0) {
                continue;
            }
            let g = g.unwrap_or_else(|| {
                self.gaps.push((who, (0.0, 0.0, 0.0)));
                self.gaps.len() - 1
            });
            let gap = &mut self.gaps[g].1;
            *gap = (gap.0 + moved.0, gap.1 + moved.1, wrap_angle(gap.2 + moved.2));
            if gap.0.hypot(gap.1) > LONGEST {
                self.gaps.swap_remove(g);
            }
        }
    }

    fn gap(&self, who: Who) -> Pose {
        let glide = self.gaps.iter().find(|e| e.0 == who).map_or((0.0, 0.0, 0.0), |e| e.1);
        self.late.iter().find(|l| who == Who::Player(l.id)).map_or(glide, |l| add(glide, l.off))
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

/// Whether a player drawn `off` from their simulated place is beyond [`BEHIND`].
fn too_far(off: Pose) -> bool {
    (off.0 / BEHIND.0).hypot(off.1 / BEHIND.1) > 1.0
}

fn add(a: Pose, b: Pose) -> Pose {
    (a.0 + b.0, a.1 + b.1, a.2 + b.2)
}

fn sub(a: Pose, b: Pose) -> Pose {
    (a.0 - b.0, a.1 - b.1, wrap_angle(a.2 - b.2))
}

/// Pose of player `id` at tick `at` of the session.
fn pose_at(s: &ClientSession, id: u32, at: f64) -> Option<Pose> {
    let (prev, cur, t) = s.pair_at(at);
    cur.players.get(id).map(|p| player_pose(prev.players.get(id), p, t))
}

/// The moment from tick `from` to `to` at which player `id` was nearest to `place`, the latest of equals, and not
/// [`too_far`] from where it is at `now`.
fn nearest(s: &ClientSession, id: u32, from: f64, to: f64, now: f64, place: Pose) -> f64 {
    let Some(here) = pose_at(s, id, now) else { return to };
    let (mut best, mut moment) = (f64::INFINITY, to);
    let mut a = from;
    while a < to {
        let b = (a.floor() + 1.0).min(to);
        if let (Some(p), Some(q)) = (pose_at(s, id, a), pose_at(s, id, b)) {
            let (dx, dy) = (q.0 - p.0, q.1 - p.1);
            let len2 = dx * dx + dy * dy;
            let k = if len2 > 0.0 { (((place.0 - p.0) * dx + (place.1 - p.1) * dy) / len2).clamp(0.0, 1.0) } else { 1.0 };
            let (x, y) = (p.0 + dx * k, p.1 + dy * k);
            let d = (x - place.0).hypot(y - place.1);
            if d <= best + OVER && !too_far((x - here.0, y - here.1, 0.0)) {
                (best, moment) = (d.min(best), a + (b - a) * k);
            }
        }
        a = b;
    }
    moment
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

    /// Player 0 is local, player 1 remote; a loose box lies against player 1's right side. A third player, if any,
    /// stands far away.
    fn session(players: usize) -> ClientSession {
        let spawns = [0.0, 10.0, -20.0].map(|x| serde_json::json!({ "1": x, "2": 9.6, "5": true }));
        let map = serde_json::json!({
            "b": [
                { "1": 0, "14": 0, "s": [{ "p": [-30.0, 10.0, 30.0, 10.0, 30.0, 12.0, -30.0, 12.0] }] },
                { "1": 1, "14": 2, "s": [{ "p": [10.5, 9.0, 11.5, 9.0, 11.5, 10.0, 10.5, 10.0] }] }
            ],
            "j": [],
            "s": spawns[..players],
            "set": { "15": 60.0, "16": 30.0, "18": 15.0 }
        });
        let start = MatchStart {
            seed: 3,
            start_tick: 0,
            tick_hz: 30.0,
            players: (0..players as u32).map(|p| (p, 1.0)).collect(),
            settings: GameSettings::default(),
            maps: vec![MapData::from_json(&map).unwrap().to_code()],
            intro: false,
            rotation: false,
        };
        ClientSession::new(start, Some(0)).unwrap()
    }

    /// Per frame, where a player is drawn and where the session has it.
    type Track = Vec<((f64, f64), (f64, f64))>;

    /// `keys`: (tick, player, mask), ascending. The client hears of them LATE ticks later, but of player 0's at once.
    /// Returns the players' tracks over `ticks` ticks, `smooth` or with every correction drawn at once.
    fn play(keys: &[(u32, u32, u8)], ticks: u32, smooth: bool) -> [Track; 3] {
        play_late(LATE, keys, ticks, smooth)
    }

    fn play_late(late: u32, keys: &[(u32, u32, u8)], ticks: u32, smooth: bool) -> [Track; 3] {
        let mut s = session(3);
        let mut f = FrameBuilder::default();
        let mut tracks = [Vec::new(), Vec::new(), Vec::new()];
        let mut own = 0;
        for tick in 0..ticks {
            if tick > late {
                let t = tick - late - 1;
                let changes = keys.iter().filter(|k| k.0 == t).map(|k| (k.1, k.2)).collect();
                let batch = [TickData { tick: t, changes, ..TickData::default() }];
                if smooth { f.ease.apply(&mut s, |s| s.on_ticks(&batch)) } else { s.on_ticks(&batch) }
            }
            own = keys.iter().find(|k| k.0 == tick && k.1 == 0).map_or(own, |k| k.2);
            s.local_input(tick, own);
            s.advance_to(tick + 1);
            for i in 0..FRAMES {
                let at = f64::from(tick) + f64::from(i) / f64::from(FRAMES);
                f.ease.frame(&s, at, 1.0 / 30.0 / f64::from(FRAMES));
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

    fn steps(t: &Track) -> impl Iterator<Item = f64> + '_ {
        t.windows(2).map(|w| (w[1].0 .0 - w[0].0 .0).hypot(w[1].0 .1 - w[0].0 .1))
    }

    fn longest_step(t: &Track) -> f64 {
        steps(t).fold(0.0, f64::max)
    }

    /// How far from its simulated place the player is drawn at `tick`.
    fn off(t: &Track, tick: u32) -> f64 {
        let ((x, y), (sx, sy)) = t[(tick * FRAMES) as usize];
        (x - sx).hypot(y - sy)
    }

    #[test]
    fn a_late_key_press_is_played_from_the_start_and_catches_up() {
        let keys = [(PRESS, 1, LEFT)];
        let jump = longest_step(&play(&keys, PRESS + 40, false)[1]);
        let track = &play(&keys, PRESS + 40, true)[1];
        // the longest step the running player makes from one frame to the next
        let running = track.windows(2).map(|w| (w[1].1 .0 - w[0].1 .0).abs()).rev().take(8).fold(0.0, f64::max);
        assert!(jump > 1.5 * running, "nothing to smooth: jump {jump}, running {running}");
        assert!(longest_step(track) < running * 1.3, "step {}, running {running}", longest_step(track));
        assert!(off(track, PRESS + LATE + 32) < 0.01, "still {} off a second later", off(track, PRESS + LATE + 32));
    }

    #[test]
    fn short_steps_from_side_to_side_are_drawn_as_they_were_made() {
        let sides = |tick: u32| if (tick - PRESS) / 5 % 2 == 0 { LEFT } else { RIGHT };
        let keys: Vec<_> = (0..12).map(|i| (PRESS + i * 5, 1, sides(PRESS + i * 5))).chain([(PRESS + 60, 1, 0)]).collect();
        // what the player itself saw: its own keys are never late
        let own: Vec<_> = keys.iter().map(|&(t, _, m)| (t, 0, m)).collect();
        let own = &play(&own, PRESS + 90, true)[0];
        let made: f64 = steps(own).sum();
        // up to about 200 ms, where the simulated place runs on far beyond a player's width
        for late in [LATE, 5, 6] {
            let track = &play_late(late, &keys, PRESS + 90, true)[1];
            let drawn: f64 = steps(track).sum();
            let jumped: f64 = steps(&play_late(late, &keys, PRESS + 90, false)[1]).sum();
            assert!(jumped > 1.5 * made, "{late} ticks: nothing to smooth: {jumped} drawn for {made}");
            assert!((drawn / made - 1.0).abs() < 0.2, "{late} ticks: {drawn} drawn for a way of {made}");
            let (step, fastest) = (longest_step(track), longest_step(own));
            assert!(step < 1.3 * fastest, "{late} ticks: a step of {step}, the player's longest was {fastest}");
        }
    }

    #[test]
    fn the_keys_of_others_do_not_hold_a_player_back() {
        let busy = (0..30).map(|i| (PRESS + 1 + i, 2, if i % 2 == 0 { LEFT } else { RIGHT }));
        let keys: Vec<_> = [(PRESS, 1, LEFT)].into_iter().chain(busy).collect();
        let track = &play(&keys, PRESS + 40, true)[1];
        assert!(off(track, PRESS + LATE + 5) > 0.05, "never late");
        assert!(off(track, PRESS + LATE + 32) < 0.01, "still {} off a second later", off(track, PRESS + LATE + 32));
    }

    #[test]
    fn the_local_player_is_always_drawn_where_it_is_simulated() {
        for ((x, y), (sx, sy)) in &play(&[(PRESS, 0, RIGHT), (PRESS, 1, LEFT)], PRESS + 40, true)[0] {
            assert!((x - sx).hypot(y - sy) < 1e-4, "drawn {} from its simulated place", (x - sx).hypot(y - sy));
        }
    }

    #[test]
    fn what_a_late_player_pushed_glides_with_it() {
        let mut s = session(2);
        let mut ease = Ease::default();
        s.advance_to(PRESS + 12);
        let at = f64::from(PRESS + 11);
        ease.frame(&s, at, 0.0);
        let shown = |s: &ClientSession, e: &Ease| {
            let (prev, cur, t) = s.pair_at(at);
            (e.body(1, prev.bodies.get(1), cur.bodies.get(1).unwrap(), t).0, e.player(1, prev.players.get(1), cur.players.get(1).unwrap(), t).0)
        };
        let before = shown(&s, &ease);
        ease.apply(&mut s, |s| s.on_hint(1, 2, RIGHT));
        ease.frame(&s, at, 0.0);
        let after = shown(&s, &ease);
        let (moved, _) = shown(&s, &Ease::default());
        assert!(moved - before.0 > 0.1, "the box was not pushed: {} to {moved}", before.0);
        assert!((after.0 - before.0).abs() < OVER && (after.1 - before.1).abs() < OVER, "{before:?} to {after:?} in one moment");
    }
}
