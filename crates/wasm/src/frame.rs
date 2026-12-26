//! Builds the per-frame render buffer (see docs/CLIENT-API.md) from two
//! consecutive simulation states.

use crate::ease::Ease;
use neobox_net::FedKeys;
use neobox_sim::map::{BodyDef, MapCap, MapJoint, MapShape, BODY_STATIC, SHAPE_CIRCLE};
use neobox_sim::state::{Body, Effect, Player, Projectile, Round, State, ATTACH_ON};
use neobox_sim::step::kind;
use neobox_sim::{GameSettings, JOINT_DISTANCE, JOINT_PRISMATIC};
use std::cell::Cell;
use std::collections::{HashMap, HashSet};

pub const LAYOUT_VERSION: u32 = 13;
pub const HEADER_WORDS: usize = 55;
pub const PLAYER_WORDS: usize = 14;
pub const SOUND_WORDS: usize = 5;
pub const SCORE_WORDS: usize = 15;
pub const BAR_WORDS: usize = 4;
/// Turret records: x, y, range, health fraction, colour (TURRET_WORDS each).
pub const TURRET_WORDS: usize = 5;
/// Parallax spans of the world block: first vertex, vertex count, factor.
pub const PARALLAX_WORDS: usize = 3;
/// Projectile records: x, y, owner id, team.
pub const SHOT_WORDS: usize = 4;
/// Client-only sound cues (the sim emits kinds 1-4 and 6-19): push stamina ran out, game over.
pub const SOUND_PUSH_CLICK: u32 = 5;
pub const SOUND_FANFARE: u32 = 20;
/// Client-only cues read off two states (`state_cues`); `player` is who it happened to, -1 for no one.
pub const SOUND_HURT: u32 = 21;
pub const SOUND_GRAB: u32 = 22;
pub const SOUND_THROW: u32 = 23;
pub const SOUND_TURRET: u32 = 24;
pub const SOUND_BOUNCE: u32 = 25;
pub const SOUND_DASH: u32 = 26;
pub const SOUND_CHECKPOINT: u32 = 27;
pub const SOUND_FINISH: u32 = 28;
pub const SOUND_CAPTURE: u32 = 29;
pub const SOUND_CAPTURED: u32 = 30;
/// A held push renews the attacker credit on every tick: a hit counts again only after this long without one.
const HURT_QUIET_TICKS: f64 = 15.0;
/// The owner the sim gives turret shots.
const TURRET_SHOT_OWNER: f64 = 999.0;
/// Damage bar colours (0xRRGGBB): yellow while the dynamic threshold is the next one, red towards removal.
pub const DAMAGE_DYNAMIC_RGB: u32 = 0xd4cd47;
pub const DAMAGE_REMOVAL_RGB: u32 = 0xc43543;

/// The colours player-owned parts are drawn in, as the client draws players (`playerColourWords` in
/// client/src/render/geometry.ts): team colours, the FFA palette by player id, and the room's own colour
/// per FFA player id. Team parts without a player (projectiles, capture points, turrets) use the team colours.
#[derive(Clone, Debug, PartialEq)]
pub struct PlayerColours {
    red: u32,
    blue: u32,
    ffa: Vec<u32>,
    room: Vec<(u32, u32)>,
}

impl Default for PlayerColours {
    /// The client's default palette; the client sends its own before the first frame (`nb_set_colours`).
    fn default() -> Self {
        Self {
            red: 0xd44234,
            blue: 0x347bd4,
            ffa: vec![0xf9fc91, 0x33658a, 0xe34a6f, 0x3acf60, 0xbc56d5, 0xeea210],
            room: Vec::new(),
        }
    }
}

impl PlayerColours {
    /// Decode the words of `nb_set_colours`: red, blue, FFA count, FFA colours, room count, then (id, colour) pairs.
    pub fn from_words(w: &[u32]) -> Option<Self> {
        let [red, blue, n, rest @ ..] = w else { return None };
        let n = *n as usize;
        if n == 0 || rest.len() < n {
            return None;
        }
        let (ffa, rest) = rest.split_at(n);
        let [m, pairs @ ..] = rest else { return None };
        if pairs.len() != 2 * *m as usize {
            return None;
        }
        Some(Self { red: *red, blue: *blue, ffa: ffa.to_vec(), room: pairs.chunks_exact(2).map(|p| (p[0], p[1])).collect() })
    }

    /// Team colour of `team` (red 2, blue 3), if it is a team.
    pub fn team(&self, team: f64) -> Option<u32> {
        if team == 2.0 {
            return Some(self.red);
        }
        if team == 3.0 {
            return Some(self.blue);
        }
        None
    }

    /// Colour of a player of `team` with id `id`: the same mapping as `playerRgb` in the client.
    pub fn of(&self, id: f64, team: f64) -> u32 {
        if let Some(rgb) = self.team(team) {
            return rgb;
        }
        if team == 1.0 {
            if let Some(&(_, rgb)) = self.room.iter().find(|(rid, _)| f64::from(*rid) == id) {
                return rgb;
            }
        }
        self.ffa[(id.max(0.0) as usize) % self.ffa.len()]
    }
}

#[inline]
fn rgba(rgb: u32, alpha: f32) -> u32 {
    let a = (alpha.clamp(0.0, 1.0) * 255.0).round() as u32;
    let r = (rgb >> 16) & 0xff;
    let g = (rgb >> 8) & 0xff;
    let b = rgb & 0xff;
    r | (g << 8) | (b << 16) | (a << 24)
}

/// `rgb` multiplied channel by channel by `by` (a tint, as the original's Pixi tint): white keeps `rgb`.
fn tint(rgb: u32, by: u32) -> u32 {
    let ch = |shift: u32| {
        let (a, b) = ((rgb >> shift) & 0xff, (by >> shift) & 0xff);
        ((a * b + 127) / 255) << shift
    };
    ch(16) | ch(8) | ch(0)
}

/// Sound emitted this frame.
#[derive(Clone, Copy, Debug)]
pub struct SoundOut {
    pub kind: u32,
    pub x: f32,
    pub y: f32,
    pub volume: f32,
    pub player: i32,
}

/// Network/meta values shown in the header.
#[derive(Clone, Copy, Debug, Default)]
pub struct Meta {
    pub tick: u32,
    pub local: i32,
    pub prediction: f32,
    pub rollbacks_per_s: f32,
    /// simulation ticks per second; a projectile's trail spans `TRAIL_MS` of it
    pub tick_hz: f64,
    /// the map thumbnail being drawn: outlines are left out, as the original draws none on thumbnails
    pub thumbnail: bool,
    /// `local` is a player being watched (a replay or clip), not the viewer's own
    pub watching: bool,
}

#[derive(Default)]
pub struct FrameBuilder {
    /// The built frame: the header, the vertices, then the other sections. `build` places the vertices right here.
    pub words: Vec<u32>,
    /// what each body definition draws, keyed by its address and the reference-pixel width it was built at
    cache: HashMap<(usize, u64), Drawn>,
    /// metres per reference pixel of the frame being built: the unit of outline and line widths
    px: f64,
    /// the frame being built is a map thumbnail
    thumbnail: bool,
    tmp: Vec<[f32; 2]>,
    /// Damage bars of the built frame: x, y, fraction, colour (BAR_WORDS each).
    bars: Vec<u32>,
    /// Turret records of the built frame: x, y, range, health fraction, colour (TURRET_WORDS each).
    turrets: Vec<u32>,
    /// Parallax spans of the built frame (PARALLAX_WORDS each): the client moves their vertices with its camera.
    parallax: Vec<u32>,
    /// Projectile records of the built frame (SHOT_WORDS each).
    shots: Vec<u32>,
    /// Player colours the frames are drawn with (set by `nb_set_colours`).
    colours: PlayerColours,
    /// Players holding a fire key, for the countdown outline: the caller fills it, `build` empties it.
    pub fire_held: Vec<u32>,
    /// Recent positions of each projectile, oldest first: `(tick, x, y)`. Its trail is drawn from them.
    trails: HashMap<u32, Vec<(u32, f64, f64)>>,
    /// What rollbacks moved and is still gliding there. Empty outside online matches.
    pub ease: Ease,
}

impl FrameBuilder {
    /// Set the player colours of the next frames. Cached meshes keep the colours they were built with, so they go too.
    pub fn set_colours(&mut self, colours: PlayerColours) {
        if colours != self.colours {
            self.colours = colours;
            self.cache.clear();
        }
    }
}

/// Local-space geometry of one shape and its colour.
struct Mesh {
    tris: Vec<[f32; 2]>,
    color: u32,
    z: f64,
    /// the outline: a stroke centred on the shape's edge, drawn over the fill
    outline: Vec<[f32; 2]>,
    outline_color: u32,
    /// set for a piece of a split outline: its look (see `part_look`)
    part: Option<Look>,
}

/// The geometry of a body definition.
struct Drawn {
    /// Held so that no other definition can get the address the entry is keyed by.
    _def: std::sync::Arc<BodyDef>,
    meshes: Vec<Mesh>,
    /// Where the last frame drew it: x, y, angle.
    pose: (f64, f64, f64),
    /// Its vertices at `pose` and their extent, once two frames in a row drew it there: most bodies never move.
    still: Vec<u32>,
    extent: [f32; 4],
}

impl Drawn {
    fn place(meshes: &[Mesh], (x, y, a): (f64, f64, f64), outlines: bool, out: &mut Vec<u32>) {
        for m in meshes {
            push_tris(out, &m.tris, x, y, a, rgba(m.color, 1.0));
            if outlines {
                push_tris(out, &m.outline, x, y, a, rgba(m.outline_color, 1.0));
            }
        }
    }
}

/// Extent of nothing: min x, min y, max x, max y.
const NO_EXTENT: [f32; 4] = [f32::INFINITY, f32::INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY];

/// The extent that covers `e` and `f`.
fn cover(e: [f32; 4], f: [f32; 4]) -> [f32; 4] {
    [e[0].min(f[0]), e[1].min(f[1]), e[2].max(f[2]), e[3].max(f[3])]
}

/// Extent of the vertices `verts`.
fn extent(verts: &[u32]) -> [f32; 4] {
    verts.chunks_exact(3).fold(NO_EXTENT, |e, v| {
        let (x, y) = (f32::from_bits(v[0]), f32::from_bits(v[1]));
        cover(e, [x, y, x, y])
    })
}

/// What the pieces of one split outline have in common: colour, outline width and outline colour.
type Look = [u64; 3];

/// A corner of a shape, offset applied, to 1e-4: two pieces meeting along a seam name it the same way.
type Corner = [i64; 2];

/// The editor splits a concave outline into convex pieces and marks each with neobox's own shape key `"part": true`.
/// The edges two pieces of one look share are seams inside the outline, not part of it.
fn part_look(s: &MapShape) -> Option<Look> {
    if s.extra.is_empty() || s.extra.to_map().get("part") != Some(&serde_json::Value::Bool(true)) {
        return None;
    }
    Some([s.color.to_bits(), s.outline_width.to_bits(), s.outline_color.to_bits()])
}

/// The edges of polygon `s`, each from one corner to the next, in order.
fn edges(s: &MapShape) -> impl Iterator<Item = (Corner, Corner)> + '_ {
    let corner = |p: &[f64; 2]| [((p[0] + s.x) * 1e4).round() as i64, ((p[1] + s.y) * 1e4).round() as i64];
    (0..s.points.len()).map(move |i| (corner(&s.points[i]), corner(&s.points[(i + 1) % s.points.len()])))
}

/// Whether the polygon `s` is drawn: three points or more, and closed or scenery (`scenery`: the whole body is).
fn polygon_drawn(s: &MapShape, scenery: bool) -> bool {
    s.kind != SHAPE_CIRCLE && s.points.len() > 2 && (s.closed || s.no_physics || scenery)
}

/// Stroke the ring `pts` without the edges marked in `hidden` (edge `i` runs from point `i` to the next): each run of
/// edges left is an open polyline.
fn stroke_ring(pts: &[[f32; 2]], hidden: &[bool], w: f32, out: &mut Vec<[f32; 2]>) {
    let Some(first) = hidden.iter().position(|&h| h) else { return stroke_tris(pts, true, w, out) };
    let n = pts.len();
    let mut run = Vec::new();
    // ends on the edge `first` again, which closes the last run
    for k in 1..=n {
        let i = (first + k) % n;
        if !hidden[i] {
            if run.is_empty() {
                run.push(pts[i]);
            }
            run.push(pts[(i + 1) % n]);
        } else if !run.is_empty() {
            stroke_tris(&run, false, w, out);
            run.clear();
        }
    }
}

/// Projectile bodies are drawn grey whatever their owner (the original's `beginFill(0xBBBBBB)`); the trail carries the owner's colour.
const PROJECTILE_RGB: u32 = 0xbbbbbb;
/// Joint lines: 1.5 px, grey for a spring and a slider's axis, red at half alpha for a pivot and, 1 px wide, a slider's
/// line to anchor B.
const SLIDER_LINE_PX: f64 = 1.0;
const JOINT_LINE_PX: f64 = 1.5;
const JOINT_GREY: u32 = 0xaaaaaa;
const JOINT_RED: u32 = 0xcc1111;
/// Width in pixels of the original's reference canvas, which spans the map's screen width; outline widths are in its pixels.
const REFERENCE_PX: f64 = 919.0;

/// How long a projectile's trail lasts, in milliseconds (the original's trail-lifetime constant).
const TRAIL_MS: f64 = 140.0;

/// How fresh the position recorded at tick `at` is: 1 now, 0 once it is `TRAIL_MS` old.
fn trail_fresh(meta: Meta, at: u32) -> f64 {
    1.0 - meta.tick.saturating_sub(at) as f64 * 1000.0 / meta.tick_hz / TRAIL_MS
}

/// Push a quad of width `w` along the segment from `(x1, y1)` to `(x2, y2)`.
fn push_quad(verts: &mut Vec<u32>, x1: f64, y1: f64, x2: f64, y2: f64, w: f64, color: u32) {
    let (dx, dy) = (x2 - x1, y2 - y1);
    let len = (dx * dx + dy * dy).sqrt();
    if !(len > 1e-9) {
        return;
    }
    let (nx, ny) = (-dy / len * w * 0.5, dx / len * w * 0.5);
    let p = [
        [(x1 + nx) as f32, (y1 + ny) as f32],
        [(x2 + nx) as f32, (y2 + ny) as f32],
        [(x2 - nx) as f32, (y2 - ny) as f32],
        [(x1 - nx) as f32, (y1 - ny) as f32],
    ];
    for i in [0, 1, 2, 0, 2, 3] {
        verts.extend([p[i][0].to_bits(), p[i][1].to_bits(), color]);
    }
}

/// Segments a circle of radius `r` is drawn with.
fn circle_segments(r: f64) -> usize {
    ((r * 24.0).ceil() as usize).clamp(12, 64)
}

/// Point `i` of the `n`-gon inscribed in the circle of radius `r` about (cx, cy).
fn circle_point(cx: f64, cy: f64, r: f64, n: usize, i: usize) -> [f32; 2] {
    let a = i as f64 / n as f64 * std::f64::consts::TAU;
    [(cx + r * a.cos()) as f32, (cy + r * a.sin()) as f32]
}

fn circle_points(cx: f64, cy: f64, r: f64, out: &mut Vec<[f32; 2]>) {
    let n = circle_segments(r);
    let c = [cx as f32, cy as f32];
    for i in 0..n {
        out.extend([c, circle_point(cx, cy, r, n, i), circle_point(cx, cy, r, n, (i + 1) % n)]);
    }
}

/// Triangles of a stroke `w` wide centred on the polyline `pts` (closed: back to its first point), with round joins.
fn stroke_tris(pts: &[[f32; 2]], closed: bool, w: f32, out: &mut Vec<[f32; 2]>) {
    let n = pts.len();
    if !(w > 0.0) || n < 2 {
        return;
    }
    let segs = if closed { n } else { n - 1 };
    for i in 0..segs {
        let (a, b) = (pts[i], pts[(i + 1) % n]);
        let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
        let len = (dx * dx + dy * dy).sqrt();
        if !(len > 1e-9) {
            continue;
        }
        let (nx, ny) = (-dy / len * w * 0.5, dx / len * w * 0.5);
        let p = [[a[0] + nx, a[1] + ny], [b[0] + nx, b[1] + ny], [b[0] - nx, b[1] - ny], [a[0] - nx, a[1] - ny]];
        out.extend([p[0], p[1], p[2], p[0], p[2], p[3]]);
    }
    for v in pts {
        circle_points(f64::from(v[0]), f64::from(v[1]), f64::from(w) * 0.5, out);
    }
}

/// The colour of a capture point's owner or capturer: team modes hold points by team, the other modes by player id,
/// drawn in that player's colour. None: nobody.
fn cap_colour(colours: &PlayerColours, team_mode: bool, round: &Round, id: f64) -> Option<u32> {
    if team_mode {
        return colours.team(id);
    }
    (id >= 0.0 && round.players.contains(id as u32)).then(|| colours.of(id, 1.0))
}

/// Triangulates a ring exactly as PIXI fills it (legacy-654's triangulate): reverse to earcut's winding, then
/// earcut. Triangles are appended three points each; self-intersecting rings fill the way earcut fills them.
fn triangulate(pts: &[[f32; 2]], out: &mut Vec<[f32; 2]>) {
    let ring: Vec<[f64; 2]> = pts.iter().map(|p| [f64::from(p[0]), f64::from(p[1])]).collect();
    let mut tris = Vec::new();
    fill_ring(&ring, &mut tris);
    out.extend(tris.iter().map(|p| [p[0] as f32, p[1] as f32]));
}

/// Earcut 2.2 as bundled in PIXI legacy-654, for one ring without holes. Its hashed ear test only skips candidates,
/// so the brute-force test here picks the same ears.
const NIL: usize = usize::MAX;

#[derive(Clone, Copy)]
struct Node {
    i: usize,
    x: f64,
    y: f64,
    prev: usize,
    next: usize,
}

/// Most points looked at to fill a ring, per square of its number of points. The polygons of the public maps need up to
/// 1.8; one made to cross itself needs up to its cube, and everyone who sees the map would wait for it.
const MAX_WORK: usize = 4;

struct Earcut {
    v: Vec<Node>,
    tris: Vec<[[f64; 2]; 3]>,
    /// Points that may still be looked at. A ring that uses them up stays partly unfilled.
    work: Cell<usize>,
}

impl Earcut {
    /// Counts one point looked at; false once the ring has used up its share.
    fn look(&self) -> bool {
        let left = self.work.get();
        self.work.set(left.saturating_sub(1));
        left > 0
    }

    fn prev(&self, p: usize) -> usize {
        self.v[p].prev
    }

    fn next(&self, p: usize) -> usize {
        self.v[p].next
    }

    /// earcut's signed-area helper: twice the signed area of p, q, r.
    fn st(&self, p: usize, q: usize, r: usize) -> f64 {
        let (p, q, r) = (self.v[p], self.v[q], self.v[r]);
        (q.y - p.y) * (r.x - q.x) - (q.x - p.x) * (r.y - q.y)
    }

    fn equals(&self, p: usize, q: usize) -> bool {
        self.v[p].x == self.v[q].x && self.v[p].y == self.v[q].y
    }

    fn copy(&mut self, p: usize) -> usize {
        let n = self.v[p];
        self.v.push(Node { prev: NIL, next: NIL, ..n });
        self.v.len() - 1
    }

    /// earcut's unlink helper: unlinks p (its own links are kept).
    fn remove(&mut self, p: usize) {
        let (a, b) = (self.v[p].prev, self.v[p].next);
        self.v[b].prev = a;
        self.v[a].next = b;
    }

    /// earcut's link-insert helper: appends a node for point `i` after `last` (or starts the ring when `last` is NIL).
    fn insert(&mut self, i: usize, pt: [f64; 2], last: usize) -> usize {
        let n = self.v.len();
        self.v.push(Node { i, x: pt[0], y: pt[1], prev: NIL, next: NIL });
        if last == NIL {
            self.v[n].prev = n;
            self.v[n].next = n;
        } else {
            let nx = self.v[last].next;
            self.v[n].next = nx;
            self.v[n].prev = last;
            self.v[nx].prev = n;
            self.v[last].next = n;
        }
        n
    }

    /// earcut's linked-list builder (clockwise = true, no holes). Returns the last node built.
    fn linked_list(&mut self, pts: &[[f64; 2]]) -> usize {
        let n = pts.len();
        let mut sum = 0.0;
        let mut s = n - 1;
        for o in 0..n {
            sum += (pts[s][0] - pts[o][0]) * (pts[o][1] + pts[s][1]);
            s = o;
        }
        let mut last = NIL;
        if sum > 0.0 {
            for o in 0..n {
                last = self.insert(o, pts[o], last);
            }
        } else {
            for o in (0..n).rev() {
                last = self.insert(o, pts[o], last);
            }
        }
        if last != NIL && self.equals(last, self.next(last)) {
            self.remove(last);
            last = self.next(last);
        }
        last
    }

    /// earcut's filter helper: drops duplicate and zero-area vertices, starting at `start`.
    fn filter(&mut self, start: usize, end: usize) -> usize {
        if start == NIL {
            return NIL;
        }
        let mut end = if end == NIL { start } else { end };
        let mut p = start;
        loop {
            let mut again = false;
            let n = self.next(p);
            if self.equals(p, n) || self.st(self.prev(p), p, n) == 0.0 {
                self.remove(p);
                p = self.prev(p);
                end = p;
                if p == self.next(p) {
                    break;
                }
                again = true;
            } else {
                p = n;
            }
            if !again && p == end {
                break;
            }
        }
        end
    }

    /// earcut's pt: clips ears from the ring. Pass 0 is the plain clip; a stall moves to pass 1 (cure crossings) and
    /// then pass 2 (split along a valid diagonal).
    fn clip(&mut self, start: usize, pass: u8) {
        if start == NIL {
            return;
        }
        let mut ear = start;
        let mut stop = start;
        while self.prev(ear) != self.next(ear) && self.work.get() > 0 {
            let (a, h) = (self.prev(ear), self.next(ear));
            if self.is_ear(ear) {
                self.tris.push([self.coords(a), self.coords(ear), self.coords(h)]);
                self.remove(ear);
                ear = self.next(h);
                stop = ear;
            } else {
                ear = h;
                if ear == stop {
                    match pass {
                        0 => {
                            let f = self.filter(ear, NIL);
                            self.clip(f, 1);
                        }
                        1 => {
                            let f = self.filter(ear, NIL);
                            let c = self.cure(f);
                            self.clip(c, 2);
                        }
                        _ => self.split(ear),
                    }
                    break;
                }
            }
        }
    }

    fn coords(&self, p: usize) -> [f64; 2] {
        [self.v[p].x, self.v[p].y]
    }

    /// earcut's _t: a convex corner with no other ring vertex inside its triangle.
    fn is_ear(&self, ear: usize) -> bool {
        let (a, b, c) = (self.prev(ear), ear, self.next(ear));
        if self.st(a, b, c) >= 0.0 {
            return false;
        }
        let (pa, pb, pc) = (self.v[a], self.v[b], self.v[c]);
        let (l, r) = (pa.x.min(pb.x).min(pc.x), pa.x.max(pb.x).max(pc.x));
        let (d, f) = (pa.y.min(pb.y).min(pc.y), pa.y.max(pb.y).max(pc.y));
        let mut p = self.next(c);
        while p != a && self.look() {
            let q = self.v[p];
            if q.x >= l
                && q.x <= r
                && q.y >= d
                && q.y <= f
                && in_triangle(pa, pb, pc, q)
                && self.st(self.prev(p), p, self.next(p)) >= 0.0
            {
                return false;
            }
            p = self.next(p);
        }
        true
    }

    /// earcut's mt: removes a self-crossing a-p, p-n, n-b when the diagonal lies inside the ring.
    fn cure(&mut self, start: usize) -> usize {
        let mut anchor = start;
        let mut i = start;
        loop {
            let (n, o) = (self.prev(i), self.next(self.next(i)));
            if !self.equals(n, o) && self.intersects(n, i, self.next(i), o) && self.inside(n, o) && self.inside(o, n) {
                let nx = self.next(i);
                self.tris.push([self.coords(n), self.coords(i), self.coords(o)]);
                self.remove(i);
                self.remove(nx);
                i = o;
                anchor = o;
            }
            i = self.next(i);
            if i == anchor {
                break;
            }
        }
        self.filter(i, NIL)
    }

    /// earcut's Et: splits the ring at the first valid diagonal and clips both halves.
    fn split(&mut self, start: usize) {
        let mut s = start;
        loop {
            let mut a = self.next(self.next(s));
            while a != self.prev(s) {
                if !self.look() {
                    return;
                }
                if self.v[s].i != self.v[a].i && self.valid_diagonal(s, a) {
                    let h = self.split_at(s, a);
                    let s2 = self.filter(s, self.next(s));
                    let h2 = self.filter(h, self.next(h));
                    self.clip(s2, 0);
                    self.clip(h2, 0);
                    return;
                }
                a = self.next(a);
            }
            s = self.next(s);
            if s == start {
                break;
            }
        }
    }

    /// earcut's At.
    fn valid_diagonal(&self, a: usize, b: usize) -> bool {
        if self.v[self.next(a)].i == self.v[b].i || self.v[self.prev(a)].i == self.v[b].i {
            return false;
        }
        if self.crosses_ring(a, b) {
            return false;
        }
        (self.inside(a, b)
            && self.inside(b, a)
            && self.middle_inside(a, b)
            && (self.st(self.prev(a), a, self.prev(b)) != 0.0 || self.st(a, self.prev(b), b) != 0.0))
            || (self.equals(a, b) && self.st(self.prev(a), a, self.next(a)) > 0.0 && self.st(self.prev(b), b, self.next(b)) > 0.0)
    }

    fn crosses_ring(&self, a: usize, b: usize) -> bool {
        let mut r = a;
        loop {
            let rn = self.next(r);
            let (ri, ni) = (self.v[r].i, self.v[rn].i);
            if ri != self.v[a].i
                && ni != self.v[a].i
                && ri != self.v[b].i
                && ni != self.v[b].i
                && self.intersects(r, rn, a, b)
            {
                return true;
            }
            r = rn;
            if r == a || !self.look() {
                return false;
            }
        }
    }

    /// earcut's Dt: whether the diagonal from a toward b starts inside the ring.
    fn inside(&self, a: usize, b: usize) -> bool {
        let (pa, na) = (self.prev(a), self.next(a));
        if self.st(pa, a, na) < 0.0 {
            self.st(a, b, na) >= 0.0 && self.st(a, pa, b) >= 0.0
        } else {
            self.st(a, b, pa) < 0.0 || self.st(a, na, b) < 0.0
        }
    }

    fn middle_inside(&self, a: usize, b: usize) -> bool {
        let (mx, my) = ((self.v[a].x + self.v[b].x) / 2.0, (self.v[a].y + self.v[b].y) / 2.0);
        let mut inside = false;
        let mut r = a;
        loop {
            let rn = self.next(r);
            let (r0, r1) = (self.v[r], self.v[rn]);
            if (r0.y > my) != (r1.y > my) && r1.y != r0.y && mx < (r1.x - r0.x) * (my - r0.y) / (r1.y - r0.y) + r0.x {
                inside = !inside;
            }
            r = rn;
            if r == a {
                return inside;
            }
        }
    }

    /// earcut's It: whether segment p1-q1 meets segment p2-q2 (touching counts).
    fn intersects(&self, p1: usize, q1: usize, p2: usize, q2: usize) -> bool {
        let n = sign(self.st(p1, q1, p2));
        let o = sign(self.st(p1, q1, q2));
        let s = sign(self.st(p2, q2, p1));
        let a = sign(self.st(p2, q2, q1));
        if n != o && s != a {
            return true;
        }
        (n == 0 && self.on_segment(p1, p2, q1))
            || (o == 0 && self.on_segment(p1, q2, q1))
            || (s == 0 && self.on_segment(p2, p1, q2))
            || (a == 0 && self.on_segment(p2, q1, q2))
    }

    /// earcut's Mt: whether q lies in the bounding box of p-r (collinear by the caller's check).
    fn on_segment(&self, p: usize, q: usize, r: usize) -> bool {
        let (p, q, r) = (self.v[p], self.v[q], self.v[r]);
        q.x <= p.x.max(r.x) && q.x >= p.x.min(r.x) && q.y <= p.y.max(r.y) && q.y >= p.y.min(r.y)
    }

    /// earcut's Nt: splits at a-b. Returns the copy of b that starts the second ring.
    fn split_at(&mut self, a: usize, b: usize) -> usize {
        let r = self.copy(a);
        let i = self.copy(b);
        let (n, o) = (self.next(a), self.prev(b));
        self.v[a].next = b;
        self.v[b].prev = a;
        self.v[r].next = n;
        self.v[n].prev = r;
        self.v[i].next = r;
        self.v[r].prev = i;
        self.v[o].next = i;
        self.v[i].prev = o;
        i
    }
}

fn sign(x: f64) -> i32 {
    if x > 0.0 {
        1
    } else if x < 0.0 {
        -1
    } else {
        0
    }
}

/// earcut's point-in-triangle helper: point p inside (boundary included) triangle a, b, c.
fn in_triangle(a: Node, b: Node, c: Node, p: Node) -> bool {
    (c.x - p.x) * (a.y - p.y) >= (a.x - p.x) * (c.y - p.y)
        && (a.x - p.x) * (b.y - p.y) >= (b.x - p.x) * (a.y - p.y)
        && (b.x - p.x) * (c.y - p.y) >= (c.x - p.x) * (b.y - p.y)
}

/// Fills one ring the way PIXI does: reverse when the shoelace sum is positive, then earcut. Triangles go to
/// `out`, three points each.
fn fill_ring(pts: &[[f64; 2]], out: &mut Vec<[f64; 2]>) {
    let n = pts.len();
    if n < 3 {
        return;
    }
    let mut pts = pts.to_vec();
    let mut o = 0.0;
    let mut prev = pts[n - 1];
    for p in &pts {
        o += (p[0] - prev[0]) * (p[1] + prev[1]);
        prev = *p;
    }
    if o > 0.0 {
        pts.reverse();
    }
    let mut e = Earcut { v: Vec::with_capacity(n), tris: Vec::new(), work: Cell::new(MAX_WORK * n * n) };
    let last = e.linked_list(&pts);
    if last == NIL || e.next(last) == e.prev(last) {
        return;
    }
    e.clip(last, 0);
    for t in &e.tris {
        out.extend_from_slice(t);
    }
}

/// One shape's local geometry: its fill and its outline (`outline_width` reference pixels wide). As in the original, an
/// open shape ("closed" off) is not drawn and a polygon needs three points; unlike it, open polygons that are scenery
/// (`scenery`: the whole body is) are filled, so backdrops made untouchable that way stay visible (DEVIATIONS.md P7).
fn shape_mesh(s: &MapShape, color: u32, px: f64, scenery: bool, seams: &HashSet<(Look, Corner, Corner)>) -> Mesh {
    let mut m = Mesh {
        tris: Vec::new(),
        color,
        z: s.z_index,
        outline: Vec::new(),
        outline_color: s.outline_color as u32 & 0xffffff,
        part: part_look(s),
    };
    let outline_w = (s.outline_width * px) as f32;
    if s.kind == SHAPE_CIRCLE {
        if s.closed {
            circle_points(s.x, s.y, s.radius, &mut m.tris);
            let n = circle_segments(s.radius);
            let rim: Vec<[f32; 2]> = (0..n).map(|i| circle_point(s.x, s.y, s.radius, n, i)).collect();
            stroke_tris(&rim, true, outline_w, &mut m.outline);
        }
    } else if polygon_drawn(s, scenery) {
        let pts: Vec<[f32; 2]> = s.points.iter().map(|p| [(p[0] + s.x) as f32, (p[1] + s.y) as f32]).collect();
        if pts.iter().all(|p| p[0].is_finite() && p[1].is_finite()) {
            triangulate(&pts, &mut m.tris);
            match m.part {
                // a seam is an edge another piece runs the other way
                Some(look) => {
                    let hidden: Vec<bool> = edges(s).map(|(a, b)| seams.contains(&(look, b, a))).collect();
                    stroke_ring(&pts, &hidden, outline_w, &mut m.outline);
                }
                None => stroke_tris(&pts, true, outline_w, &mut m.outline),
            }
        }
    }
    m
}

pub(crate) fn lerp(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

pub(crate) fn lerp_angle(a: f64, b: f64, t: f64) -> f64 {
    a + wrap_angle(b - a) * t
}

/// The turn `d` taken the short way round.
pub(crate) fn wrap_angle(d: f64) -> f64 {
    let d = d % std::f64::consts::TAU;
    if d > std::f64::consts::PI {
        d - std::f64::consts::TAU
    } else if d < -std::f64::consts::PI {
        d + std::f64::consts::TAU
    } else {
        d
    }
}

/// An aim angle at `t`: the atan2 of the lerped sine and cosine (the original's launcher
/// update), so a turn across ±π takes the short way.
fn lerp_aim(a: f64, b: f64, t: f64) -> f64 {
    let ((s0, c0), (s1, c1)) = (a.sin_cos(), b.sin_cos());
    lerp(s0, s1, t).atan2(lerp(c0, c1, t))
}

impl FrameBuilder {
    /// The geometry of `def`, and the vertices it goes to.
    fn drawn(&mut self, def: &std::sync::Arc<BodyDef>) -> (&mut Drawn, &mut Vec<u32>) {
        let key = (std::sync::Arc::as_ptr(def) as usize, self.px.to_bits());
        if self.cache.len() > 4096 {
            self.cache.clear();
        }
        let px = self.px;
        let drawn = self.cache.entry(key).or_insert_with(|| {
            let seams: HashSet<(Look, Corner, Corner)> = def
                .shapes
                .iter()
                .filter(|s| polygon_drawn(s, def.no_physics))
                .filter_map(|s| part_look(s).map(|look| edges(s).map(move |(a, b)| (look, a, b))))
                .flatten()
                .collect();
            let mut v: Vec<Mesh> = def
                .shapes
                .iter()
                .map(|s| {
                    let c = if def.source_player > -1.0 { self.colours.of(def.source_player, s.color) } else { s.color as u32 & 0xffffff };
                    shape_mesh(s, c, px, def.no_physics, &seams)
                })
                .collect();
            v.sort_by(|a, b| a.z.partial_cmp(&b.z).unwrap_or(std::cmp::Ordering::Equal));
            // pieces of one outline drawn one after another are outlined after the last fill, so no fill covers the
            // outline beside a seam
            for i in 1..v.len() {
                if v[i].part.is_some() && v[i].part == v[i - 1].part {
                    let mut outline = std::mem::take(&mut v[i - 1].outline);
                    outline.append(&mut v[i].outline);
                    v[i].outline = outline;
                }
            }
            Drawn { _def: def.clone(), meshes: v, pose: (f64::NAN, f64::NAN, f64::NAN), still: Vec::new(), extent: NO_EXTENT }
        });
        (drawn, &mut self.words)
    }

    fn push_tri_list(&mut self, local: &[[f32; 2]], x: f64, y: f64, angle: f64, color: u32) {
        push_tris(&mut self.words, local, x, y, angle, color);
    }

    fn quad_line(&mut self, x1: f64, y1: f64, x2: f64, y2: f64, w: f64, color: u32) {
        push_quad(&mut self.words, x1, y1, x2, y2, w, color);
    }

    /// Record each projectile of `cur` at `meta.tick`. A rollback recomputes ticks from `meta.tick` on, so entries
    /// from that tick on go; so do entries older than the trail, and projectiles that are gone.
    fn trail_record(&mut self, cur: &State, meta: Meta) {
        if !(meta.tick_hz > 0.0) {
            self.trails.clear();
            return;
        }
        self.trails.retain(|id, _| cur.projectiles.get(*id).is_some());
        for (id, q) in cur.projectiles.iter() {
            let pts = self.trails.entry(id).or_default();
            pts.retain(|&(at, _, _)| at < meta.tick && trail_fresh(meta, at) > 0.0);
            pts.push((meta.tick, q.x, q.y));
        }
    }

    fn ring(&mut self, x: f64, y: f64, r: f64, width: f64, color: u32) {
        let n = ((r * 16.0).ceil() as usize).clamp(12, 48);
        let (ri, ro) = ((r - width * 0.5).max(0.0), r + width * 0.5);
        for i in 0..n {
            let a0 = i as f64 / n as f64 * std::f64::consts::TAU;
            let a1 = (i + 1) as f64 / n as f64 * std::f64::consts::TAU;
            let p = |a: f64, rr: f64| [(x + rr * a.cos()) as f32, (y + rr * a.sin()) as f32];
            let q = [p(a0, ri), p(a0, ro), p(a1, ro), p(a1, ri)];
            for k in [0, 1, 2, 0, 2, 3] {
                self.words.extend([q[k][0].to_bits(), q[k][1].to_bits(), color]);
            }
        }
    }

    fn disc(&mut self, x: f64, y: f64, r: f64, color: u32) {
        self.tmp.clear();
        let mut tmp = std::mem::take(&mut self.tmp);
        circle_points(0.0, 0.0, r, &mut tmp);
        self.push_tri_list(&tmp, x, y, 0.0, color);
        self.tmp = tmp;
    }

    /// Draw a body. Returns the extent of its vertices when it stands still.
    fn body(&mut self, id: u32, prev: Option<&Body>, cur: &Body, t: f64) -> Option<[f32; 4]> {
        if cur.def.invisible {
            return None;
        }
        let pose = self.ease.body(id, prev, cur, t);
        let thumbnail = self.thumbnail;
        let (drawn, verts) = self.drawn(&cur.def);
        if thumbnail {
            Drawn::place(&drawn.meshes, pose, false, verts);
            return None;
        }
        if drawn.pose != pose {
            drawn.pose = pose;
            drawn.still.clear();
            Drawn::place(&drawn.meshes, pose, true, verts);
            return None;
        }
        if drawn.still.is_empty() {
            Drawn::place(&drawn.meshes, pose, true, &mut drawn.still);
            drawn.extent = extent(&drawn.still);
        }
        verts.extend_from_slice(&drawn.still);
        Some(drawn.extent)
    }

    /// Draw body `id` of `cur` and record what goes with it: its parallax span, its part of the fixed extent and its
    /// damage bar.
    // inlined into `build`: out of line, the whole frame build measured slower
    #[inline(always)]
    fn place_body(&mut self, prev: &State, cur: &State, id: u32, t: f64, fixed: &mut [f32; 4]) {
        let b = cur.bodies.get(id).expect("body");
        let pb = prev.bodies.get(id);
        let from = self.words.len();
        let still = self.body(id, pb, b, t);
        let p = b.def.parallax;
        // scenery with a parallax factor moves with the camera, so it is no part of the fixed geometry
        if b.def.no_physics && p != 0.0 {
            if self.words.len() > from {
                self.parallax.extend([((from - HEADER_WORDS) / 3) as u32, ((self.words.len() - from) / 3) as u32, (p as f32).to_bits()]);
            }
        } else if b.def.motion == BODY_STATIC {
            *fixed = cover(*fixed, still.unwrap_or_else(|| extent(&self.words[from..])));
        }
        let bar = if b.def.invisible { None } else { damage_bar(b.damage, b.def.dynamic_threshold, b.def.removal_threshold) };
        if let Some((frac, colour)) = bar {
            let (x, y, _) = self.ease.body(id, pb, b, t);
            self.bars.extend([(x as f32).to_bits(), (y as f32).to_bits(), (frac as f32).to_bits(), colour]);
        }
    }

    /// The original's joint line, drawn when the joint has `draw_line`, over the bodies below z 0 and under the others:
    /// a spring or pivot joins its anchors, grey for a spring, red at half alpha for a pivot. A slider draws its axis in
    /// grey and a thin red line from anchor B to the nearest point of the axis, clamped to its ends. Thumbnails have none.
    fn joint_line(&mut self, prev: &State, cur: &State, t: f64, j: &MapJoint) {
        if j.kind == JOINT_PRISMATIC {
            let (ax, ay, ex, ey) = (j.ax, j.ay, j.axis_x, j.axis_y);
            self.quad_line(ax, ay, ex, ey, JOINT_LINE_PX * self.px, rgba(JOINT_GREY, 1.0));
            let Some((bx, by)) = joint_point(&self.ease, prev, cur, j.body_b, j.bx, j.by, t) else { return };
            let (dx, dy) = (ex - ax, ey - ay);
            let len2 = dx * dx + dy * dy;
            if len2 > 0.0 {
                let s = (((bx - ax) * dx + (by - ay) * dy) / len2).clamp(0.0, 1.0);
                self.quad_line(bx, by, ax + s * dx, ay + s * dy, SLIDER_LINE_PX * self.px, rgba(JOINT_RED, 0.5));
            }
            return;
        }
        let a = joint_anchor_a(&self.ease, prev, cur, j, t);
        let (Some((ax, ay)), Some((bx, by))) = (a, joint_point(&self.ease, prev, cur, j.body_b, j.bx, j.by, t)) else {
            return;
        };
        let (rgb, alpha) = if j.kind == JOINT_DISTANCE { (JOINT_GREY, 1.0) } else { (JOINT_RED, 0.5) };
        self.quad_line(ax, ay, bx, by, JOINT_LINE_PX * self.px, rgba(rgb, alpha));
    }

    /// Trail of projectile `id`: the polyline through its recent positions, each segment as wide as twice the projectile size
    /// times how fresh its newer end is and in the owner's colour, drawn under the body as the original does.
    fn trail(&mut self, id: u32, q: &Projectile, head: (f64, f64), meta: Meta) {
        if !(meta.tick_hz > 0.0) {
            return;
        }
        let Some(pts) = self.trails.get(&id) else { return };
        let rgb = self.colours.of(q.owner, q.team);
        let mut prev: Option<(f64, f64)> = None;
        for (x, y, fresh) in pts.iter().map(|&(at, x, y)| (x, y, trail_fresh(meta, at))).chain(std::iter::once((head.0, head.1, 1.0))) {
            if fresh <= 0.0 {
                continue;
            }
            if let Some((px, py)) = prev {
                if fresh > 0.2 {
                    push_quad(&mut self.words, px, py, x, y, 2.0 * q.size * fresh, rgba(rgb, (fresh - 0.2) as f32));
                }
            }
            prev = Some((x, y));
        }
    }

    fn projectile(&mut self, prev: Option<&Projectile>, q: &Projectile, id: u32, t: f64, meta: Meta) {
        let (x, y) = match prev {
            Some(p) => (lerp(p.x, q.x, t), lerp(p.y, q.y, t)),
            None => (q.x, q.y),
        };
        self.trail(id, q, (x, y), meta);
        self.shots.extend([(x as f32).to_bits(), (y as f32).to_bits(), q.owner as i32 as u32, q.team.max(0.0) as u32]);
        let angle = if q.align { q.vy.atan2(q.vx) } else { prev.map_or(q.angle, |p| lerp_angle(p.angle, q.angle, t)) };
        let u = q.size;
        // the original's rocket is grey all over, whoever fired it: the owner's colour is in the trail alone
        let color = match q.team {
            _ if q.shape == 1.0 => PROJECTILE_RGB,
            2.0 => self.colours.red,
            3.0 => self.colours.blue,
            _ => 0xf2f2f2,
        };
        let mut tris = Vec::new();
        if q.shape == 0.0 {
            circle_points(0.0, 0.0, u, &mut tris);
        } else if q.shape == 1.0 {
            // the original's rocket: a body from 2.5u behind the centre to 1.5u ahead and a round nose of radius u
            let (x0, x1, h) = ((-2.5 * u) as f32, (1.5 * u) as f32, u as f32);
            tris.extend([[x0, -h], [x1, -h], [x1, h], [x0, -h], [x1, h], [x0, h]]);
            circle_points(1.5 * u, 0.0, u, &mut tris);
        } else {
            let (w, h) = ((1.5 * u) as f32, u as f32);
            tris.extend([[-w, -h], [w, -h], [w, h], [-w, -h], [w, h], [-w, h]]);
            circle_points(-1.5 * u, 0.0, u, &mut tris);
            circle_points(1.5 * u, 0.0, u, &mut tris);
        }
        self.push_tri_list(&tris, x, y, angle, rgba(color, 1.0));
    }

    /// `t` is the part of the current tick that has passed, in [0, 1].
    fn effect(&mut self, e: &Effect, t: f64) {
        let fade = (e.ttl / 15.0).clamp(0.15, 1.0) as f32;
        match e.kind as i64 {
            33 => {
                let c = rgba(self.colours.of(e.player, e.team), 0.55 * fade);
                self.quad_line(e.x, e.y, e.x2, e.y2, 0.12, c);
            }
            43 => {
                let r = 0.6 + (4.0 - e.ttl).max(0.0) * 0.5;
                self.ring(e.x, e.y, r, 0.08, rgba(self.colours.of(e.player, e.team), 0.5 * fade));
            }
            18 => self.ring(e.x, e.y, 0.25 + (15.0 - e.ttl).max(0.0) * 0.03, 0.06, rgba(0xffffff, 0.6 * fade)),
            // an explosion: a white blast at its full radius from the first frame, with an orange rim that shows it on
            // light maps, and a core that shrinks. Maps may set radii of a whole screen: those flash more faintly.
            0 => {
                const TICKS: f64 = 5.0;
                let r = e.volume;
                let left = (1.0 - (TICKS - e.ttl + t) / TICKS).clamp(0.0, 1.0);
                let strength = (3.0 / r).min(1.0);
                self.disc(e.x, e.y, r, rgba(0xffffff, (0.7 * left * strength) as f32));
                self.disc(e.x, e.y, r * (0.35 + 0.4 * left), rgba(0xffffff, (0.9 * left * strength) as f32));
                let width = r * 0.14 * left;
                self.ring(e.x, e.y, r - width * 0.5, width, rgba(0xffa030, (0.95 * left.sqrt() * strength) as f32));
            }
            _ => {}
        }
    }

    /// The bat head (the original's bat-head drawing routine): a brown wedge and head swung at the aim. It starts
    /// behind the player during the windup, and a dashed trail shows while it winds up.
    fn bat_head(&mut self, prev: Option<&Player>, p: &Player, t: f64, gs: &GameSettings, px: f64, py: f64) {
        if p.bat_frame < 0.0 || !gs.bat_enabled || p.ghost {
            return;
        }
        let (prev_frame, prev_aim) = prev.map_or((p.bat_frame, p.bat_aim), |pp| (pp.bat_frame, pp.bat_aim));
        // the original interpolates the frame counter and runs one frame ahead of it
        let frame = lerp(prev_frame, p.bat_frame, t) + 1.0;
        let (fire, hold, hide) = (gs.bat_fire_on, gs.bat_hold_until, gs.bat_hide_after);
        if !(frame > -1.0 && frame < fire + hide) {
            return;
        }
        let rotation = lerp_aim(prev_aim, p.bat_aim, t) + if frame < fire { std::f64::consts::PI } else { 0.0 };
        // the head grows from 0.4 to 1 over the hold window (the original's ease-out curve)
        let o = 1.0 - 0.6 * (frame.min(hold) / hold * std::f64::consts::FRAC_PI_2).cos();
        let flip = if (std::f64::consts::FRAC_PI_2..=1.5 * std::f64::consts::PI).contains(&rotation) { -1.0 } else { 1.0 };
        let d = (gs.bat_range - 0.125) * o;
        let r = 0.25 * o;
        let g = 0.12 * o;
        let at = |x: f64, y: f64| {
            let (rx, ry) = rotate(x, y, rotation);
            (px + rx, py + ry)
        };
        let (a, b, c, e) = ([0.0, -g / 2.0], [d, -r / 2.0], [d, r / 2.0], [0.0, g / 2.0]);
        let head = [a, b, c, a, c, e].map(|v| [v[0] as f32, v[1] as f32]);
        self.push_tri_list(&head, px, py, rotation, rgba(0x683d14, 1.0));
        let (hx, hy) = at(d, 0.0);
        self.disc(hx, hy, r / 2.0, rgba(0x683d14, 1.0));
        if frame >= hold && frame < fire {
            for f in (0..10).step_by(2) {
                let f = f as f64;
                let (ax, ay) = at(-0.15 * f, 0.0);
                let (bx, by) = at(-0.15 * (f + 1.0), 0.0);
                self.quad_line(ax, ay, bx, by, 0.03, rgba(0xdddddd, 0.5));
            }
        }
        let (ex, ey) = at(d + r / 5.0, -r / 3.0 * flip);
        self.quad_line(px, py, ex, ey, 0.08 * o, rgba(0xffffff, 0.07));
    }

    /// Build the frame for `cur`, interpolating from `prev` by `t` in [0, 1].
    pub fn build(&mut self, prev: &State, cur: &State, t: f64, gs: &GameSettings, meta: Meta, feed: &Feed) {
        self.words.clear();
        self.words.resize(HEADER_WORDS, 0);
        self.px = cur.settings.screen_width / REFERENCE_PX;
        self.thumbnail = meta.thumbnail;
        // Extent of the static bodies' drawn triangles (min x, min y, max x, max y): the map's fixed geometry, which the
        // camera frames. Moving bodies, projectiles, effects and aim lines are left out, so they never move a fixed view.
        let mut fixed = NO_EXTENT;
        self.bars.clear();
        self.turrets.clear();
        self.parallax.clear();
        self.shots.clear();
        // bodies, back to front by z-index (stable); joint lines go over the bodies below z 0 and under the rest
        let mut order: Vec<(f64, u32)> = cur.bodies.iter().map(|(k, b)| (b.def.z_index, k)).collect();
        order.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        let (below, above) = order.split_at(order.partition_point(|&(z, _)| z < 0.0));
        for &(_, id) in below {
            self.place_body(prev, cur, id, t, &mut fixed);
        }
        if !self.thumbnail {
            for (_, j) in cur.joints.iter() {
                if j.draw_line {
                    self.joint_line(prev, cur, t, j);
                }
            }
        }
        for &(_, id) in above {
            self.place_body(prev, cur, id, t, &mut fixed);
        }
        // grapple points: the original's marker and range circle
        if !self.thumbnail {
            for (_, g) in cur.grapples.iter() {
                let Some((x, y)) = joint_point(&self.ease, prev, cur, g.body, g.x, g.y, t) else { continue };
                self.ring(x, y, g.range, self.px, rgba(0xffffff, 0.2));
                self.ring(x, y, g.range - self.px, self.px, rgba(0, 0.15));
                self.disc(x, y, 0.35, rgba(0x0a0a0a, 0.6));
                self.ring(x, y, 0.18, 0.07, rgba(0xffffff, 0.9));
            }
        }
        // capture points
        for c in &cur.caps {
            let h = c.width / 2.0;
            let pts = [[-h - 0.5, 0.0], [-h, -0.5], [h, -0.5], [h + 0.5, 0.0]];
            let mut tris = Vec::new();
            triangulate(&pts.map(|p| [p[0] as f32, p[1] as f32]), &mut tris);
            let team_mode = gs.is_team_mode();
            let owner = tint(0xbbbbbb, cap_colour(&self.colours, team_mode, &cur.round, c.owner).unwrap_or(0xffffff));
            self.push_tri_list(&tris, c.x, c.y, 0.0, rgba(owner, 0.9));
            if c.progress > 0.0 && c.capture_time > 0.0 {
                let f = (c.progress / c.capture_time).clamp(0.0, 1.0);
                let col = cap_colour(&self.colours, team_mode, &cur.round, c.capturer).unwrap_or(0xffffff);
                self.quad_line(c.x - h, c.y - 0.9, c.x - h + 2.0 * h * f, c.y - 0.9, 0.18, rgba(col, 0.9));
            }
        }
        // turrets
        for (_, tu) in cur.turrets.iter() {
            let mut tris = Vec::new();
            let pts: Vec<[f32; 2]> = (0..8)
                .map(|g| {
                    let a = g as f64 * std::f64::consts::PI / 4.0 + std::f64::consts::PI / 8.0;
                    [(0.7 * a.cos()) as f32, (0.7 * a.sin()) as f32]
                })
                .collect();
            triangulate(&pts, &mut tris);
            let col = self.colours.team(tu.team).unwrap_or(0xcccccc);
            self.push_tri_list(&tris, tu.x, tu.y, 0.0, rgba(col, 1.0));
            if tu.max_health > 0.0 {
                let f = (tu.health / tu.max_health).clamp(0.0, 1.0);
                self.turrets.extend([(tu.x as f32).to_bits(), (tu.y as f32).to_bits(), (tu.range as f32).to_bits(), (f as f32).to_bits(), col]);
            }
        }
        // parachutes and ability indicators
        for (id, p) in cur.players.iter() {
            let pp = prev.players.get(id);
            let (px, py, pa) = self.ease.player(id, pp, p, t);
            if let Some(c) = &p.parachute {
                let w = gs.player_width;
                let h = 0.5 * gs.player_height / 2.0;
                let tris = [[-w, -h], [w, -h], [w, h], [-w, -h], [w, h], [-w, h]].map(|v| [v[0] as f32, v[1] as f32]);
                let col = rgba(self.colours.of(p.id, p.team), 0.85);
                // interpolated like its player; a teleport snaps both
                let (cx, cy, ca) = match pp.and_then(|pp| pp.parachute.as_ref()) {
                    Some(a) if !p.teleported => (lerp(a.x, c.x, t), lerp(a.y, c.y, t), lerp_angle(a.angle, c.angle, t)),
                    _ => (c.x, c.y, c.angle),
                };
                let (gx, gy) = self.ease.player_gap(id);
                let (cx, cy) = (cx + gx, cy + gy);
                self.push_tri_list(&tris, cx, cy, ca, col);
                self.quad_line(px, py, cx - w * ca.cos(), cy - w * ca.sin(), 0.04, rgba(0xdddddd, 0.7));
                self.quad_line(px, py, cx + w * ca.cos(), cy + w * ca.sin(), 0.04, rgba(0xdddddd, 0.7));
            }
            // grab lines (the original's grab-line routine): from each held grab point on the player to the
            // grabbed body's anchor, 2 reference pixels wide with a dot of radius 0.02 at the anchor
            let line = 2.0 * self.px;
            let (hu, eu) = (gs.player_width / 2.0, gs.player_height / 2.0);
            for (dir, a) in p.grabs.iter().enumerate() {
                if a.state != ATTACH_ON || a.kind != kind::BODY as f64 || a.target < 0.0 {
                    continue;
                }
                // a body that just wrapped keeps its attach until the next tick: no line across the arena
                let Some(body) = cur.bodies.get(a.target as u32).filter(|b| !b.teleported) else { continue };
                let (bx, by, ba) = self.ease.body(a.target as u32, prev.bodies.get(a.target as u32), body, t);
                let (sx, sy) = GRAB_DIR[dir];
                let (ox, oy) = rotate(sx * hu, sy * eu, pa);
                let (tx, ty) = rotate(a.ax, a.ay, ba);
                let (ex, ey) = (bx + tx, by + ty);
                self.quad_line(px + ox, py + oy, ex, ey, line, rgba(0xbbbbbb, 0.7));
                self.ring(ex, ey, 0.02, line, rgba(0xbbbbbb, 0.7));
            }
            self.bat_head(pp, p, t, gs, px, py);
            if p.bat_frame >= 0.0 && p.bat_frame < gs.bat_fire_on + gs.bat_fire_frames {
                let a = pp.map_or(p.bat_aim, |pp| lerp_aim(pp.bat_aim, p.bat_aim, t));
                let firing = p.bat_frame >= gs.bat_fire_on;
                let r = gs.bat_range;
                let span = gs.bat_angle.to_radians();
                let n = 10;
                let alpha = if firing { 0.55 } else { 0.18 };
                for i in 0..n {
                    let a0 = a - span + 2.0 * span * i as f64 / n as f64;
                    let a1 = a - span + 2.0 * span * (i + 1) as f64 / n as f64;
                    let tri = [[px, py], [px + r * a0.cos(), py + r * a0.sin()], [px + r * a1.cos(), py + r * a1.sin()]];
                    let c = rgba(0xffffff, alpha);
                    for v in tri {
                        self.words.extend([(v[0] as f32).to_bits(), (v[1] as f32).to_bits(), c]);
                    }
                }
            }
        }
        self.trail_record(cur, meta);
        // everything from here is drawn over the players, as the original draws its later objects
        let over_players = ((self.words.len() - HEADER_WORDS) / 3) as u32;
        for (id, q) in cur.projectiles.iter() {
            self.projectile(prev.projectiles.get(id), q, id, t, meta);
        }
        for (_, e) in cur.effects.iter() {
            self.effect(e, t);
        }

        // ---- the vertices are placed: the header and the other sections
        let w = &mut self.words;
        let f = |v: f64| (v as f32).to_bits();
        w[0] = LAYOUT_VERSION;
        w[1] = ((w.len() - HEADER_WORDS) / 3) as u32;
        w[2] = HEADER_WORDS as u32;
        w[51] = over_players;
        // players
        w[3] = cur.players.len() as u32;
        w[4] = w.len() as u32;
        for (id, p) in cur.players.iter() {
            let (x, y, angle) = self.ease.player(id, prev.players.get(id), p, t);
            let mut flags = 0u32;
            if meta.local >= 0 && id == meta.local as u32 {
                flags |= 1;
            }
            if p.ghost {
                flags |= 2;
            }
            if p.frozen > 0.0 {
                flags |= 4;
            }
            if p.bat_frame >= 0.0 {
                flags |= 16;
            }
            if p.push_frames > 0.0 {
                flags |= 32;
            }
            if p.dash_frame >= 0.0 {
                flags |= 64;
            }
            if p.teleported {
                flags |= 128;
            }
            if p.air_jump {
                flags |= 256;
            }
            if self.fire_held.contains(&id) {
                flags |= 512;
            }
            let (rocket, rocket_rot) = interp_rocket(prev.players.get(id), p, t);
            let rocket = if p.rocket_frame == -1.0 { -1.0 } else { rocket };
            let egg = egg_charge(p.egg_frame, gs.egg_delay1, gs.egg_delay2);
            w.extend([
                id,
                f(x),
                f(y),
                f(angle),
                p.team.max(0.0) as u32,
                f(p.stamina),
                flags,
                if p.attacker >= 0.0 { p.attacker as u32 } else { u32::MAX },
                f(gs.player_width),
                f(p.health),
                f(rocket),
                f(rocket_rot),
                f(egg),
                f(interp_egg_aim(prev.players.get(id), p, t)),
            ]);
        }
        self.fire_held.clear();
        w[5] = feed.sounds.len() as u32;
        w[6] = w.len() as u32;
        for s in &feed.sounds {
            w.extend([s.kind, s.x.to_bits(), s.y.to_bits(), s.volume.to_bits(), s.player as u32]);
        }
        w[7] = cur.round.players.len() as u32;
        w[8] = w.len() as u32;
        // scores and lives can go negative in the original rules (kept for
        // identical gameplay); they are shown clamped at 0 (DEVIATIONS.md S5)
        let shown = |v: f64| f(v.max(0.0));
        for (id, r) in cur.round.players.iter() {
            let killed_by = if r.killed_by >= 0.0 { r.killed_by as u32 } else { u32::MAX };
            let spawn = if r.spawn >= 0.0 { cur.spawns.get(r.spawn as u32) } else { None };
            let (spawn_x, spawn_y) = spawn.map_or((f64::NAN, f64::NAN), |s| (s.x, s.y));
            let last_victim = if r.last_victim >= 0.0 { r.last_victim as u32 } else { u32::MAX };
            w.extend([
                id,
                r.team.max(0.0) as u32,
                shown(r.kills),
                shown(r.wins),
                shown(r.lives),
                r.alive as u32,
                f(r.respawn),
                f(r.eliminated),
                killed_by,
                last_victim,
                f(r.kill_timer),
                f(r.death_timer),
                f(r.suicide_timer),
                f(spawn_x),
                f(spawn_y),
            ]);
        }
        w[30] = (feed.kills.len() / 3) as u32;
        w[31] = w.len() as u32;
        w.extend_from_slice(&feed.kills);
        w[32] = (self.bars.len() / BAR_WORDS) as u32;
        w[33] = w.len() as u32;
        w.extend_from_slice(&self.bars);
        w[34] = (feed.hits.len() / 3) as u32;
        w[35] = w.len() as u32;
        w.extend_from_slice(&feed.hits);
        w[36] = (feed.log_hits.len() / 4) as u32;
        w[37] = w.len() as u32;
        w.extend_from_slice(&feed.log_hits);
        w[43] = (self.turrets.len() / TURRET_WORDS) as u32;
        w[44] = w.len() as u32;
        w.extend_from_slice(&self.turrets);
        w[45] = (self.parallax.len() / PARALLAX_WORDS) as u32;
        w[46] = w.len() as u32;
        w.extend_from_slice(&self.parallax);
        w[49] = (self.shots.len() / SHOT_WORDS) as u32;
        w[50] = w.len() as u32;
        w.extend_from_slice(&self.shots);
        let st = &cur.settings;
        w[47] = f(st.parallax);
        w[48] = f(gs.player_width);
        w[9] = f(st.screen_width);
        w[10] = f(st.width);
        w[11] = f(st.height);
        w[12] = st.color_top as u32 & 0xffffff;
        w[13] = st.color_bottom as u32 & 0xffffff;
        w[42] = f(st.view_aspect());
        w[14] = meta.tick;
        w[15] = meta.local as u32;
        w[16] = f(cur.round.intro);
        w[17] = f(cur.round.round_over);
        w[18] = f(cur.round.game_over);
        w[19] = f(cur.round.winner);
        w[20] = f(cur.round.objective_team);
        w[21] = shown(cur.round.red);
        w[22] = shown(cur.round.blue);
        w[23] = gs.game_mode as u32;
        w[24] = f(gs.objective_limit);
        w[25] = f(gs.max_stamina);
        w[26] = f(cur.round.round_number);
        let has_objectives = cur.bodies.values().any(|b| b.def.objective != 0.0);
        w[27] = (st.wrap as u32) | ((has_objectives as u32) << 1) | ((meta.watching as u32) << 2);
        w[28] = meta.prediction.to_bits();
        w[29] = meta.rollbacks_per_s.to_bits();
        if let Some(zone) = take_first(cur, gs, meta.local) {
            w[52] = (zone.sequence as u32).saturating_add(1);
            w[53] = f(zone.x);
            w[54] = f(zone.y);
        }
        // static geometry extent (all infinite when the map has no visible static body)
        for (i, v) in fixed.iter().enumerate() {
            w[38 + i] = v.to_bits();
        }
    }
}

/// The zone the local player's team has to take first, while they stand on one it cannot take yet.
fn take_first<'a>(cur: &'a State, gs: &GameSettings, local: i32) -> Option<&'a MapCap> {
    if !gs.is_team_mode() || local < 0 {
        return None;
    }
    let p = cur.players.get(local as u32)?;
    let half = gs.player_width / 2.0;
    let on = |z: &&MapCap| {
        let above = z.y - p.y;
        z.owner != p.team && (p.x - z.x).abs() <= z.width / 2.0 + 0.5 + half && above > -half && above <= half + 0.6
    };
    let zones = || cur.caps.iter();
    let here = zones().find(on)?.sequence;
    let mut first = here;
    // An imported map can number zones so high that one more is the same number: no more steps than zones.
    for _ in zones() {
        let Some(before) = MapCap::before(zones(), first, p.team) else { break };
        first = before;
    }
    zones().find(|z| z.sequence == first && first != here)
}

/// World point of the local point `(lx, ly)` on body `id` at the frame's pose. Ground (-1) has no body, so its points are
/// already world. None when the body is gone.
fn joint_point(ease: &Ease, prev: &State, cur: &State, id: f64, lx: f64, ly: f64, t: f64) -> Option<(f64, f64)> {
    if id == -1.0 {
        return Some((lx, ly));
    }
    if !(id >= 0.0) {
        return None;
    }
    let body = cur.bodies.get(id as u32)?;
    let (x, y, a) = ease.body(id as u32, prev.bodies.get(id as u32), body, t);
    let (rx, ry) = rotate(lx, ly, a);
    Some((x + rx, y + ry))
}

/// Anchor A of joint `j` in world space. A joint with an overriding player (key 14) is joined to that player's body, as the sim joins it.
fn joint_anchor_a(ease: &Ease, prev: &State, cur: &State, j: &MapJoint, t: f64) -> Option<(f64, f64)> {
    if j.body_a != -1.0 && j.player_a > -1.0 {
        if let Some(p) = cur.players.get(j.player_a as u32) {
            let (x, y, a) = ease.player(j.player_a as u32, prev.players.get(j.player_a as u32), p, t);
            let (rx, ry) = rotate(j.ax, j.ay, a);
            return Some((x + rx, y + ry));
        }
    }
    joint_point(ease, prev, cur, j.body_a, j.ax, j.ay, t)
}

/// The original's damage bar routine: the fraction shown (0..1) and its colour, or None while
/// hidden. The nearer threshold ahead sets the colour: yellow for dynamic, red for removal.
/// A body with neither threshold has no bar.
fn damage_bar(damage: f64, dynamic: f64, removal: f64) -> Option<(f64, u32)> {
    if !(dynamic > 0.0 || removal > 0.0) {
        return None;
    }
    let to_dynamic = dynamic - damage;
    let to_removal = removal - damage;
    let (frac, colour) = if to_dynamic > 0.0 && (to_dynamic < to_removal || to_removal <= 0.0) {
        (1.0 - damage / dynamic, DAMAGE_DYNAMIC_RGB)
    } else if to_removal > 0.0 {
        let frac = if dynamic > 0.0 && dynamic < removal {
            1.0 - (damage - dynamic) / (removal - dynamic)
        } else {
            1.0 - damage / removal
        };
        (frac, DAMAGE_REMOVAL_RGB)
    } else {
        return None;
    };
    let frac = frac.max(0.0);
    (frac != 0.0).then_some((frac, colour))
}

fn push_tris(verts: &mut Vec<u32>, local: &[[f32; 2]], x: f64, y: f64, angle: f64, color: u32) {
    let (s, c) = (angle.sin() as f32, angle.cos() as f32);
    let (x, y) = (x as f32, y as f32);
    for p in local {
        let wx = x + p[0] * c - p[1] * s;
        let wy = y + p[0] * s + p[1] * c;
        verts.extend([wx.to_bits(), wy.to_bits(), color]);
    }
}

/// Rocket charge and aim of `p` at `t` (the original's launcher update): the charge is lerped and
/// floored at 0, the aim follows `lerp_aim`. The caller maps idle (-1) to hidden.
fn interp_rocket(prev: Option<&Player>, p: &Player, t: f64) -> (f64, f64) {
    let (pf, pa) = prev.map_or((p.rocket_frame, p.rocket_aim), |pp| (pp.rocket_frame, pp.rocket_aim));
    (lerp(pf, p.rocket_frame, t).max(0.0), lerp_aim(pa, p.rocket_aim, t))
}

/// Egg aim of `p` at `t`, like the rocket's.
fn interp_egg_aim(prev: Option<&Player>, p: &Player, t: f64) -> f64 {
    prev.map_or(p.egg_aim, |pp| lerp_aim(pp.egg_aim, p.egg_aim, t))
}

/// Length fraction of the egg aim line (0 until the charge passes `delay1`, full after `delay1 + delay2`).
fn egg_charge(frame: f64, delay1: f64, delay2: f64) -> f64 {
    let c = ((frame - delay1) / delay2).min(1.0);
    if c > 0.0 { c } else { 0.0 }
}

/// Grab directions as signs of the player box corners and edge midpoints; mirrors the sim's
/// `grab_anchor` for `outer == false`.
const GRAB_DIR: [(f64, f64); 8] = [(1.0, -1.0), (1.0, 1.0), (-1.0, 1.0), (-1.0, -1.0), (1.0, 0.0), (-1.0, 0.0), (0.0, 1.0), (0.0, -1.0)];

fn rotate(x: f64, y: f64, angle: f64) -> (f64, f64) {
    let (s, c) = angle.sin_cos();
    (x * c - y * s, x * s + y * c)
}

/// Events of the ticks a frame covers. Two streams: predicted ticks (sounds and bat hits, which
/// drive the presentation at once; a rollback may undo them) and confirmed ticks (kills and bat
/// hits, the event log that every client agrees on).
#[derive(Default)]
pub struct Feed {
    /// sounds of predicted ticks
    pub sounds: Vec<SoundOut>,
    /// (swinger, victim kind, victim index) triples of bat hits of predicted ticks: the hit visuals
    pub hits: Vec<u32>,
    /// (killer, victim, tick) triples of confirmed ticks
    pub kills: Vec<u32>,
    /// (swinger, victim kind, victim index, tick) quadruples of bat hits of confirmed ticks: the event log
    pub log_hits: Vec<u32>,
    /// predicted sounds already fed, per tick: a rollback feeds the recomputed ticks again
    fed_sounds: FedKeys<(u32, i32, i32, i32)>,
    /// predicted bat hits already fed, per tick
    fed_hits: FedKeys<(u32, u32, u32)>,
}

impl Feed {
    pub fn clear(&mut self) {
        self.sounds.clear();
        self.hits.clear();
        self.kills.clear();
        self.log_hits.clear();
    }
    /// Forget the dedupe keys of the ticks before `tick` (rollbacks never reach below it).
    pub fn forget_before(&mut self, tick: u32) {
        self.fed_sounds.forget_before(tick);
        self.fed_hits.forget_before(tick);
    }
    /// Add the sounds and bat hits of predicted tick `tick`, `prev` to `cur`; a record fed before
    /// (the tick was recomputed by a rollback) is not fed again.
    pub fn add_predicted(&mut self, tick: u32, prev: &State, cur: &State) {
        let mut sounds = Vec::new();
        new_sounds(prev, cur, &mut sounds);
        for s in sounds {
            // a player's sound is one per kind per tick; a world sound is placed to the nearest 16 units. A rollback
            // recomputes positions, so the exact bits of x and y do not identify a sound
            let cell = |v: f32| (v / 16.0).round() as i32;
            let key = if s.player >= 0 { (s.kind, s.player, 0, 0) } else { (s.kind, s.player, cell(s.x), cell(s.y)) };
            if self.fed_sounds.first(tick, key) {
                self.sounds.push(s);
            }
        }
        let mut hits = Vec::new();
        new_hits(prev, cur, None, &mut hits);
        for h in hits.chunks_exact(3) {
            if self.fed_hits.first(tick, (h[0], h[1], h[2])) {
                self.hits.extend_from_slice(h);
            }
        }
    }
    /// Add the kills and bat hits of one confirmed tick `tick` (`cur`'s tick), `prev` to `cur`.
    pub fn add_confirmed(&mut self, tick: u32, prev: &State, cur: &State) {
        new_kills(tick, prev, cur, &mut self.kills);
        new_hits(prev, cur, Some(tick), &mut self.log_hits);
    }
    /// Add the events of one tick that is final (replays, offline games): both streams, each once.
    pub fn add(&mut self, tick: u32, prev: &State, cur: &State) {
        new_sounds(prev, cur, &mut self.sounds);
        new_hits(prev, cur, None, &mut self.hits);
        self.add_confirmed(tick, prev, cur);
    }
}

/// New sounds of `cur` relative to `prev` (sounds append after survivors), then the client-only
/// cues the sim does not emit: a push click when a push runs out of stamina, and the fanfare
/// when the game ends.
pub fn new_sounds(prev: &State, cur: &State, out: &mut Vec<SoundOut>) {
    let survivors = prev.sounds.iter().filter(|s| s.ttl - 1.0 > 0.0).count();
    for s in cur.sounds.iter().skip(survivors) {
        out.push(SoundOut { kind: s.kind as u32, x: s.x as f32, y: s.y as f32, volume: s.volume as f32, player: s.player as i32 });
    }
    for (id, p) in cur.players.iter() {
        let Some(pp) = prev.players.get(id) else { continue };
        if pp.stamina > 0.0 && p.stamina <= 0.0 && p.push_frames > 0.0 {
            out.push(SoundOut { kind: SOUND_PUSH_CLICK, x: p.x as f32, y: p.y as f32, volume: 0.6, player: id as i32 });
        }
    }
    state_cues(prev, cur, out);
    if prev.round.game_over < 0.0 && cur.round.game_over >= 0.0 {
        out.push(SoundOut { kind: SOUND_FANFARE, x: 0.0, y: 0.0, volume: 1.0, player: -1 });
    }
}

/// Cues for what the sim does without emitting a sound: being hit, grabbing, dashing, race
/// checkpoints, throws, turret fire, bounces and capture points, each where it happens. A racer's finish is at (0, 0),
/// which plays centred: only that player hears it.
fn state_cues(prev: &State, cur: &State, out: &mut Vec<SoundOut>) {
    let mut cue = |kind: u32, player: i32, x: f64, y: f64| out.push(SoundOut { kind, x: x as f32, y: y as f32, volume: 1.0, player });
    let attached = |p: &Player| p.grabs.iter().chain([&p.rope]).any(|a| a.state == ATTACH_ON);
    for (id, p) in cur.players.iter() {
        let Some(pp) = prev.players.get(id) else { continue };
        let me = id as i32;
        if p.attacker_timer > pp.attacker_timer + HURT_QUIET_TICKS && p.attacker != f64::from(id) {
            cue(SOUND_HURT, me, p.x, p.y);
        }
        if attached(p) && !attached(pp) {
            cue(SOUND_GRAB, me, p.x, p.y);
        }
        if p.dash_frame >= 0.0 && pp.dash_frame < 0.0 {
            cue(SOUND_DASH, me, p.x, p.y);
        }
        if p.checkpoint > pp.checkpoint {
            cue(SOUND_CHECKPOINT, me, p.x, p.y);
        }
    }
    // a racer who reaches the finish leaves the players on the same tick: read it off the round record
    for (id, r) in cur.round.players.iter() {
        if r.last_finish_time > 0.0 && prev.round.players.get(id).is_some_and(|pr| pr.last_finish_time != r.last_finish_time) {
            cue(SOUND_FINISH, id as i32, 0.0, 0.0);
        }
    }
    for (id, q) in cur.projectiles.iter() {
        match prev.projectiles.get(id) {
            None if q.owner == TURRET_SHOT_OWNER => cue(SOUND_TURRET, -1, q.x, q.y),
            // rockets fly aligned and have their sound from the sim; a thrown egg tumbles
            None if !q.align => cue(SOUND_THROW, q.owner as i32, q.x, q.y),
            Some(pq) if q.bounce_count > pq.bounce_count => cue(SOUND_BOUNCE, -1, q.x, q.y),
            _ => {}
        }
    }
    let quarter = |c: &MapCap| if c.capture_time > 0.0 { (4.0 * c.progress / c.capture_time) as u32 } else { 0 };
    for (pc, c) in prev.caps.iter().zip(&cur.caps) {
        // a new round also changes owners; only the side that was capturing takes a point
        if c.owner != pc.owner && c.owner >= 0.0 && c.owner == pc.capturer {
            cue(SOUND_CAPTURED, -1, c.x, c.y);
        } else if c.capturer >= 0.0 && (c.capturer != pc.capturer || quarter(c) > quarter(pc)) {
            cue(SOUND_CAPTURE, -1, c.x, c.y);
        }
    }
}

/// (killer, victim, tick) triples of the kills `cur` has over `prev`; `tick` is `cur`'s tick.
pub fn new_kills(tick: u32, prev: &State, cur: &State, out: &mut Vec<u32>) {
    for (id, r) in cur.round.players.iter() {
        let before = prev.round.players.get(id).map_or(0.0, |pr| pr.kills);
        if r.kills > before && r.last_victim >= 0.0 {
            out.extend([id as u32, r.last_victim as u32, tick]);
        }
    }
}

/// (swinger, victim kind, victim index) triples of the bat hits that landed on `cur` after `prev`,
/// each followed by `tick` when given (confirmed hits). `bat_hits` grows during a swing and is
/// cleared when the swing resets.
pub fn new_hits(prev: &State, cur: &State, tick: Option<u32>, out: &mut Vec<u32>) {
    for (id, p) in cur.players.iter() {
        let before = prev.players.get(id).map_or(0, |pp| pp.bat_hits.len());
        let from = if p.bat_hits.len() >= before { before } else { 0 };
        for pair in p.bat_hits[from..].chunks_exact(2) {
            out.extend([id as u32, pair[0] as u32, pair[1] as u32]);
            out.extend(tick);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The vertices of the built frame, found as the client finds them.
    fn vertices(f: &FrameBuilder) -> std::slice::ChunksExact<'_, u32> {
        f.words[f.words[2] as usize..][..f.words[1] as usize * 3].chunks_exact(3)
    }

    #[test]
    fn concave_polygon_triangulates_to_its_area() {
        // an L shape with area 3
        let l = [[0.0, 0.0], [2.0, 0.0], [2.0, 1.0], [1.0, 1.0], [1.0, 2.0], [0.0, 2.0]];
        let mut out = Vec::new();
        triangulate(&l, &mut out);
        assert_eq!(out.len(), 12);
        let total: f32 = out.chunks(3).map(|t| area2(t).abs() / 2.0).sum();
        assert!((total - 3.0).abs() < 1e-5);
    }

    /// A star that crosses itself at every edge has no ears: earcut looks for a diagonal from every point to every other.
    #[test]
    fn a_ring_made_to_take_long_is_given_up() {
        let n = 1024;
        let star: Vec<[f64; 2]> = (0..n)
            .map(|i| {
                let a = (i * (n / 2 - 1)) as f64 * std::f64::consts::TAU / n as f64;
                [a.cos(), a.sin()]
            })
            .collect();
        let started = std::time::Instant::now();
        fill_ring(&star, &mut Vec::new());
        // 1.7 s without the limit, 0.05 s with it
        assert!(started.elapsed().as_secs_f64() < 0.6, "took {:?}", started.elapsed());
    }

    fn area2(p: &[[f32; 2]]) -> f32 {
        let mut a = 0.0;
        for i in 0..p.len() {
            let j = (i + 1) % p.len();
            a += p[i][0] * p[j][1] - p[j][0] * p[i][1];
        }
        a
    }

    /// Ray-casting point-in-polygon test.
    fn inside_ring(ring: &[[f32; 2]], p: [f32; 2]) -> bool {
        let mut inside = false;
        for i in 0..ring.len() {
            let (a, b) = (ring[i], ring[(i + 1) % ring.len()]);
            if (a[1] > p[1]) != (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0] {
                inside = !inside;
            }
        }
        inside
    }

    /// The non-degenerate triangles cover the ring's area, and each one lies inside the ring.
    fn assert_fills(ring: &[[f32; 2]]) {
        let mut out = Vec::new();
        triangulate(ring, &mut out);
        let total: f32 = out.chunks(3).map(|t| area2(t).abs() / 2.0).sum();
        let area = area2(ring).abs() / 2.0;
        assert!((total - area).abs() < 1e-3 * area, "triangles cover {total}, polygon has {area}");
        for t in out.chunks(3).filter(|t| area2(t) != 0.0) {
            let c = [(t[0][0] + t[1][0] + t[2][0]) / 3.0, (t[0][1] + t[1][1] + t[2][1]) / 3.0];
            assert!(inside_ring(ring, c), "triangle centroid {c:?} outside the polygon");
        }
    }

    #[test]
    fn concave_shapes_fill_their_area_without_spilling() {
        let u = [[0.0, 0.0], [3.0, 0.0], [3.0, 2.0], [2.0, 2.0], [2.0, 1.0], [1.0, 1.0], [1.0, 2.0], [0.0, 2.0]];
        let comb = [
            [0.0, 0.0],
            [5.0, 0.0],
            [5.0, 2.0],
            [4.0, 2.0],
            [4.0, 1.0],
            [3.0, 1.0],
            [3.0, 2.0],
            [2.0, 2.0],
            [2.0, 1.0],
            [1.0, 1.0],
            [1.0, 2.0],
            [0.0, 2.0],
        ];
        let mut clockwise = u;
        clockwise.reverse();
        for ring in [&u[..], &comb[..], &clockwise[..]] {
            assert_fills(ring);
        }
    }

    fn farthest(pts: &[[f32; 2]]) -> f32 {
        pts.iter().map(|p| (p[0] * p[0] + p[1] * p[1]).sqrt()).fold(0.0, f32::max)
    }

    #[test]
    fn circle_outline_reaches_half_its_width_past_the_rim() {
        // radius 1 outlined 2 wide: the stroke's outer edge is at radius 2, which the rim's round joins reach exactly
        let s = MapShape { kind: SHAPE_CIRCLE, radius: 1.0, outline_width: 2.0, outline_color: 16711680.0, ..MapShape::default() };
        let m = shape_mesh(&s, 0, 1.0, false, &HashSet::new());
        assert_eq!(m.outline_color, 0xff0000);
        assert!((farthest(&m.outline) - 2.0).abs() < 1e-3);
    }

    #[test]
    fn outline_width_scales_with_the_screen_in_reference_pixels() {
        // 3 reference pixels on a screen 30 metres wide: a 3 * 30 / 919 metre stroke, half of it outside the rim
        let px = 30.0 / REFERENCE_PX;
        let s = MapShape { kind: SHAPE_CIRCLE, radius: 5.0, outline_width: 3.0, ..MapShape::default() };
        let m = shape_mesh(&s, 0, px, false, &HashSet::new());
        assert!((f64::from(farthest(&m.outline)) - (5.0 + 1.5 * px)).abs() < 2e-3);
    }

    #[test]
    fn open_shapes_are_drawn_only_as_scenery_polygons() {
        let polygon = |closed: bool, no_physics: bool, points: &[[f64; 2]]| MapShape {
            kind: 0.0,
            closed,
            no_physics,
            points: points.to_vec(),
            outline_width: 4.0,
            ..MapShape::default()
        };
        let drawn = |s: &MapShape, scenery: bool| {
            let m = shape_mesh(s, 0, 0.5, scenery, &HashSet::new());
            assert_eq!(m.tris.is_empty(), m.outline.is_empty(), "outlined exactly when filled");
            !m.tris.is_empty()
        };
        let triangle = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0]];
        assert!(drawn(&polygon(true, false, &triangle), false));
        assert!(!drawn(&polygon(false, false, &triangle), false), "an open polygon is not drawn");
        assert!(drawn(&polygon(false, true, &triangle), false), "unless the shape is scenery");
        assert!(drawn(&polygon(false, false, &triangle), true), "or its body is");
        assert!(!drawn(&polygon(true, false, &triangle[..2]), false), "two points are no polygon");
        let circle = |closed: bool| MapShape { kind: SHAPE_CIRCLE, radius: 1.0, closed, ..MapShape::default() };
        assert!(shape_mesh(&circle(false), 0, 0.5, true, &HashSet::new()).tris.is_empty(), "an open circle is never drawn");
        assert!(!shape_mesh(&circle(true), 0, 0.5, false, &HashSet::new()).tris.is_empty());
    }

    #[test]
    fn pieces_of_a_split_outline_leave_their_seam_unstroked() {
        // two unit squares side by side, meeting along x = 1
        let square = |x: f64, part: bool| MapShape {
            x,
            points: vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]],
            outline_width: 4.0,
            extra: neobox_sim::map::Extra::from_map([("part".to_owned(), part.into())].into_iter().collect()),
            ..MapShape::default()
        };
        let stroked = |part: bool, p: [f32; 2]| {
            let mut def = BodyDef::default();
            def.shapes = vec![square(0.0, part), square(1.0, part)];
            let mut f = FrameBuilder { px: 0.01, ..FrameBuilder::default() };
            let meshes = f.meshes(&std::sync::Arc::new(def));
            meshes.iter().any(|m| m.outline.chunks(3).any(|t| area2(t) != 0.0 && inside_ring(t, p)))
        };
        // a point just off each edge's middle, inside its stroke
        let (seam, top) = ([1.01, 0.5], [0.5, 0.01]);
        assert!(stroked(false, seam), "separate shapes are outlined all round");
        assert!(!stroked(true, seam), "a seam between two pieces is not");
        assert!(stroked(true, top));
    }

    #[test]
    fn scenery_with_parallax_is_a_span_outside_the_fixed_extent() {
        let body = |x: f64, no_physics: bool, parallax: f64| {
            let mut def = square_def().as_ref().clone();
            def.no_physics = no_physics;
            def.parallax = parallax;
            Body {
                x,
                y: 0.0,
                angle: 0.0,
                angular_velocity: 0.0,
                vx: 0.0,
                vy: 0.0,
                teleported: false,
                damage: 0.0,
                lifetime: -1.0,
                sound_limiter: 1.0,
                push_from: Default::default(),
                def: std::sync::Arc::new(def),
            }
        };
        let mut s = State::default();
        // a solid body with the factor, scenery without one, scenery with one
        s.bodies.insert(0, body(0.0, false, 0.5));
        s.bodies.insert(1, body(10.0, true, 0.0));
        s.bodies.insert(2, body(100.0, true, 0.5));
        let mut f = FrameBuilder::default();
        f.build(&s, &s, 0.0, &GameSettings::default(), Meta::default(), &Feed::default());
        let w = &f.words;
        assert_eq!(w[45], 1);
        let span = &w[w[46] as usize..][..PARALLAX_WORDS];
        let (first, count, factor) = (span[0] as usize, span[1] as usize, f32::from_bits(span[2]));
        assert_eq!(factor, 0.5);
        let spanned: Vec<f32> = vertices(&f).skip(first).take(count).map(|v| f32::from_bits(v[0])).collect();
        assert!(!spanned.is_empty() && spanned.iter().all(|&x| x >= 100.0), "the span is body 2's vertices");
        assert_eq!(f32::from_bits(w[40]), 11.0, "the fixed extent stops at body 1");
    }

    #[test]
    fn capture_points_outside_team_modes_take_the_owners_player_colour() {
        use neobox_sim::map::MapCap;
        use neobox_sim::state::PlayerRecord;
        // player 3 owns the point; its id is also the blue team's number
        let mut s = State::default();
        s.round.players.insert(3, PlayerRecord::default());
        s.caps.push(MapCap { owner: 3.0, width: 4.0, ..MapCap::default() });
        let gs = GameSettings { game_mode: 0, ..GameSettings::default() };
        let mut f = FrameBuilder::default();
        f.build(&s, &s, 0.5, &gs, Meta::default(), &Feed::default());
        let owner = rgba(tint(0xbbbbbb, PlayerColours::default().of(3.0, 1.0)), 0.9);
        assert!(vertices(&f).any(|v| v[2] == owner));
    }

    #[test]
    fn db20xx_timer_glyph_fills_its_area() {
        // one ring that touches itself (db20xx body 99, shape 10): earcut joins its pieces with bridges
        let glyph = [
            [10.4000, -9.3750], [10.4000, -8.0250], [11.9500, -8.0250], [11.9500, -9.3750], [11.7500, -9.3750], [11.7500, -9.2750],
            [11.8500, -9.1750], [11.8500, -8.7750], [11.8000, -8.7250], [11.8500, -8.6750], [11.8500, -8.2250], [11.7500, -8.1250],
            [11.3500, -8.1250], [11.2500, -8.2250], [11.7500, -8.2250], [11.7500, -8.6750], [11.3500, -8.6750], [11.3500, -8.2250],
            [11.2500, -8.2250], [11.2500, -8.6750], [11.3000, -8.7250], [11.2500, -8.7750], [11.7500, -8.7750], [11.7500, -9.1750],
            [11.3500, -9.1750], [11.3500, -8.7750], [11.2500, -8.7750], [11.2500, -9.1750], [11.3500, -9.2750], [11.7500, -9.2750],
            [11.7500, -9.3750], [11.0000, -9.3750], [11.0000, -9.2750], [11.1000, -9.1750], [11.1000, -8.7750], [11.0500, -8.7250],
            [11.1000, -8.6750], [11.1000, -8.2250], [11.0000, -8.1250], [10.6000, -8.1250], [10.5000, -8.2250], [11.0000, -8.2250],
            [11.0000, -8.6750], [10.6000, -8.6750], [10.6000, -8.2250], [10.5000, -8.2250], [10.5000, -8.6750], [10.5500, -8.7250],
            [10.5000, -8.7750], [11.0000, -8.7750], [11.0000, -9.1750], [10.6000, -9.1750], [10.6000, -8.7750], [10.5000, -8.7750],
            [10.5000, -9.1750], [10.6000, -9.2750], [11.0000, -9.2750], [11.0000, -9.3750],
        ];
        assert_fills(&glyph);
    }

    #[test]
    fn damage_bar_follows_the_original() {
        // 10 to become dynamic, 20 to be removed
        assert_eq!(damage_bar(5.0, 10.0, 20.0), Some((0.5, DAMAGE_DYNAMIC_RGB)));
        assert_eq!(damage_bar(15.0, 10.0, 20.0), Some((0.5, DAMAGE_REMOVAL_RGB)));
        assert_eq!(damage_bar(25.0, 10.0, 20.0), None);
        assert_eq!(damage_bar(5.0, 0.0, 0.0), None);
    }

    fn square_def() -> std::sync::Arc<BodyDef> {
        let points = vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        let shape = MapShape { kind: 0.0, color: 0x00ff00 as f64, points, ..MapShape::default() };
        let mut def = BodyDef::default();
        def.shapes = vec![shape];
        std::sync::Arc::new(def)
    }

    fn triangle_def() -> std::sync::Arc<BodyDef> {
        let points = vec![[0.0, 0.0], [2.0, 0.0], [0.0, 2.0]];
        let shape = MapShape { kind: 0.0, color: 0xff0000 as f64, points, ..MapShape::default() };
        let mut def = BodyDef::default();
        def.shapes = vec![shape];
        std::sync::Arc::new(def)
    }

    impl FrameBuilder {
        fn meshes(&mut self, def: &std::sync::Arc<BodyDef>) -> &[Mesh] {
            &self.drawn(def).0.meshes
        }
    }

    fn mesh_summary(ms: &[Mesh]) -> Vec<(Vec<[f32; 2]>, u32)> {
        ms.iter().map(|m| (m.tris.clone(), m.color)).collect()
    }

    #[test]
    fn freed_definition_does_not_leak_its_geometry_to_a_new_one() {
        // Each square is freed right after being cached; the allocator tends to
        // hand its address to the next definition, which must still get its own
        // triangles, never the square's.
        let mut warm = FrameBuilder::default();
        for _ in 0..64 {
            let old = square_def();
            warm.meshes(&old);
            drop(old);
            let new = triangle_def();
            let cold = mesh_summary(FrameBuilder::default().meshes(&new));
            assert_eq!(mesh_summary(warm.meshes(&new)), cold);
        }
    }

    #[test]
    fn a_body_that_stood_still_is_drawn_where_it_is() {
        let def = square_def();
        let at = |poses: &[(f64, f64)]| {
            let mut s = State::default();
            for (id, &(x, angle)) in poses.iter().enumerate() {
                let body = Body {
                    x,
                    y: 0.0,
                    angle,
                    angular_velocity: 0.0,
                    vx: 0.0,
                    vy: 0.0,
                    teleported: false,
                    damage: 0.0,
                    lifetime: -1.0,
                    sound_limiter: 1.0,
                    push_from: Default::default(),
                    def: def.clone(),
                };
                s.bodies.insert(id as u32, body);
            }
            s
        };
        let (one, moved) = (at(&[(5.0, 0.3)]), at(&[(7.0, 0.3)]));
        // two bodies of one definition, one of them where the lone body stood
        let pair = at(&[(5.0, 0.3), (-4.0, 1.0)]);
        let mut f = FrameBuilder::default();
        let steps = [(&one, &one, 1.0), (&one, &one, 1.0), (&one, &one, 1.0), (&one, &moved, 0.5), (&moved, &moved, 1.0), (&pair, &pair, 1.0), (&one, &one, 1.0), (&one, &one, 1.0)];
        for (i, (prev, cur, t)) in steps.into_iter().enumerate() {
            // a builder that has drawn nothing yet keeps nothing
            let mut fresh = FrameBuilder::default();
            for f in [&mut f, &mut fresh] {
                f.build(prev, cur, t, &GameSettings::default(), Meta::default(), &Feed::default());
            }
            assert!(f.words[1] > 0 && f.words == fresh.words, "frame {i} differs");
        }
        // a thumbnail has no outlines, also of a body the builder has kept with its own
        let thumbnail = Meta { thumbnail: true, ..Meta::default() };
        f.build(&one, &one, 1.0, &GameSettings::default(), thumbnail, &Feed::default());
        assert_eq!(f.words[1], 6);
    }

    #[test]
    fn player_owned_shapes_take_the_client_colour_of_their_player() {
        // a dead player's debris: the shape carries the team, the body the player id
        let debris = |id: f64, team: f64| {
            let mut def = BodyDef::default();
            def.source_player = id;
            def.shapes = vec![MapShape { kind: 0.0, color: team, points: vec![[0.0, 0.0], [1.0, 0.0], [0.0, 1.0]], ..MapShape::default() }];
            std::sync::Arc::new(def)
        };
        let colour = |f: &mut FrameBuilder, def: &std::sync::Arc<BodyDef>| f.meshes(def)[0].color;
        let mut f = FrameBuilder::default();
        // the room gave player 40 its own FFA colour; other FFA ids cycle the palette
        f.set_colours(PlayerColours::from_words(&[0xff5252, 0x4d9bff, 2, 0x111111, 0x222222, 1, 40, 0xabcdef]).expect("valid colours"));
        assert_eq!(colour(&mut f, &debris(40.0, 1.0)), 0xabcdef);
        assert_eq!(colour(&mut f, &debris(41.0, 1.0)), 0x222222);
        assert_eq!(colour(&mut f, &debris(40.0, 2.0)), 0xff5252);
        assert_eq!(colour(&mut f, &debris(40.0, 3.0)), 0x4d9bff);
        // a new palette replaces the colours of meshes already cached
        f.set_colours(PlayerColours::from_words(&[0x010101, 0x020202, 1, 0x030303, 0]).expect("valid colours"));
        assert_eq!(colour(&mut f, &debris(40.0, 1.0)), 0x030303);
        assert_eq!(colour(&mut f, &debris(40.0, 2.0)), 0x010101);
    }

    #[test]
    fn capture_points_and_turrets_take_the_original_colours() {
        use neobox_sim::map::{MapCap, MapTurret};
        // neutral point 0xbbbbbb tinted by the owner's team colour (0xbbbbbb x 0xd44234 = 0x9b3026); progress bar in the
        // capturer's team colour; neutral turret 0xcccccc
        let mut s = State::default();
        s.caps.push(MapCap { owner: -1.0, width: 4.0, ..MapCap::default() });
        s.caps.push(MapCap { owner: 2.0, capturer: 3.0, progress: 60.0, capture_time: 120.0, width: 4.0, ..MapCap::default() });
        s.turrets.insert(1, MapTurret { team: -1.0, ..MapTurret::default() });
        let mut f = FrameBuilder::default();
        let gs = GameSettings { game_mode: 3, ..GameSettings::default() };
        f.build(&s, &s, 0.5, &gs, Meta::default(), &Feed::default());
        let has = |rgb: u32| vertices(&f).any(|v| v[2] & 0xffffff == rgba(rgb, 1.0) & 0xffffff);
        assert!(has(0xbbbbbb));
        assert!(has(0x9b3026));
        assert!(has(0x347bd4));
        assert!(has(0xcccccc));
        assert!(!has(0x777777) && !has(0x9a9a9a) && !has(0xffd440));
    }

    #[test]
    fn a_player_on_a_zone_the_team_cannot_take_yet_reads_which_comes_first() {
        let mut s = State::default();
        let zone = |sequence: f64, owner: f64| MapCap { x: 100.0 * sequence, y: 10.0, width: 4.0, sequence, owner, ..MapCap::default() };
        s.caps.extend([zone(0.0, -1.0), zone(1.0, -1.0), zone(2.0, -1.0)]);
        let gs = GameSettings { game_mode: 4, ..GameSettings::default() };
        let half = gs.player_width / 2.0;
        let told = |s: &mut State, team: f64, x: f64, y: f64| {
            s.players.insert(7, Player { id: 7.0, team, x, y, ..Player::default() });
            let mut f = FrameBuilder::default();
            f.build(s, s, 0.5, &gs, Meta { local: 7, ..Meta::default() }, &Feed::default());
            (f.words[52] > 0).then(|| (f.words[52] - 1, f32::from_bits(f.words[53]), f32::from_bits(f.words[54])))
        };
        let stand = 9.5 - half;
        // blue goes from the last zone down, red from the first up
        assert_eq!(told(&mut s, 3.0, 0.0, stand), Some((2, 200.0, 10.0)));
        assert_eq!(told(&mut s, 2.0, 0.0, stand), None);
        assert_eq!(told(&mut s, 2.0, 200.0, stand), Some((0, 0.0, 10.0)));
        assert_eq!(told(&mut s, 3.0, 200.0, stand), None);
        // beside or above it nothing is said
        assert_eq!(told(&mut s, 3.0, 0.0, stand - 2.0), None);
        assert_eq!(told(&mut s, 3.0, 50.0, stand), None);
        // with the last one held, the middle one comes first
        s.caps[2].owner = 3.0;
        assert_eq!(told(&mut s, 3.0, 0.0, stand), Some((1, 100.0, 10.0)));
        // numbers too large to count on
        s.caps[0].sequence = 1e300;
        assert_eq!(told(&mut s, 3.0, 0.0, stand), None);
    }

    #[test]
    fn a_charging_launcher_is_drawn_once_by_the_client() {
        // the client draws the launcher and the egg aim line (geometry.ts): the frame adds no player-coloured line for them
        let mut s = State::default();
        s.players.insert(2, Player { id: 2.0, team: 1.0, rocket_frame: 4.0, rocket_aim: 0.5, egg_frame: 3.0, egg_aim: 0.5, ..Player::default() });
        let mut f = FrameBuilder::default();
        f.build(&s, &s, 0.5, &GameSettings::default(), Meta::default(), &Feed::default());
        let line = rgba(PlayerColours::default().of(2.0, 1.0), 0.75);
        assert!(vertices(&f).all(|v| v[2] != line));
    }

    #[test]
    fn projectiles_are_drawn_between_ticks() {
        let at = |x: f64| {
            let mut s = State::default();
            s.projectiles.insert(3, Projectile { x, y: 0.0, size: 1.0, shape: 0.0, ..Projectile::default() });
            s
        };
        let (prev, cur) = (at(0.0), at(10.0));
        let mut f = FrameBuilder::default();
        f.build(&prev, &cur, 0.5, &GameSettings::default(), Meta::default(), &Feed::default());
        let xs: Vec<f32> = vertices(&f).map(|v| f32::from_bits(v[0])).collect();
        assert!(!xs.is_empty());
        let mid = xs.iter().sum::<f32>() / xs.len() as f32;
        assert!((mid - 5.0).abs() < 0.01, "projectile centre {mid}, expected 5");
    }

    #[test]
    fn rollback_that_moves_a_sound_does_not_feed_it_again() {
        let sound = |x: f64, player: f64| {
            let mut s = State::default();
            s.sounds.push(neobox_sim::state::Sound { x, y: 0.0, kind: 3.0, ttl: 5.0, volume: 0.5, player, effect_row: false });
            s
        };
        let mut feed = Feed::default();
        // a player's sound: recomputed by a rollback at a moved position, it is not fed again
        feed.add_predicted(7, &State::default(), &sound(100.0, 2.0));
        assert_eq!(feed.sounds.len(), 1);
        feed.clear();
        feed.add_predicted(7, &State::default(), &sound(101.0, 2.0));
        assert!(feed.sounds.is_empty());
        // a world sound keeps its cell: a move inside the same 16-unit cell is not fed again
        feed.add_predicted(8, &State::default(), &sound(100.0, -1.0));
        assert_eq!(feed.sounds.len(), 1);
        feed.clear();
        feed.add_predicted(8, &State::default(), &sound(102.0, -1.0));
        assert!(feed.sounds.is_empty());
        // another tick is a new sound
        feed.add_predicted(9, &State::default(), &sound(101.0, 2.0));
        assert_eq!(feed.sounds.len(), 1);
    }

    #[test]
    fn a_cue_sounds_where_it_happens() {
        let at = |dash_frame: f64| {
            let mut s = State::default();
            s.players.insert(1, Player { id: 1.0, x: 120.0, y: 40.0, dash_frame, ..Player::default() });
            s
        };
        let mut out = Vec::new();
        new_sounds(&at(-1.0), &at(0.0), &mut out);
        assert_eq!(out.iter().map(|s| (s.kind, s.x, s.y)).collect::<Vec<_>>(), [(SOUND_DASH, 120.0, 40.0)]);
    }

    #[test]
    fn cues_do_not_repeat_or_fire_on_a_reset() {
        let cues = |prev: &State, cur: &State| {
            let mut out = Vec::new();
            new_sounds(prev, cur, &mut out);
            out.iter().map(|s| (s.kind, s.player)).collect::<Vec<_>>()
        };
        // a held push renews the credit every tick: one cue for the hit, none while it is held
        let hit = |timer: f64| {
            let mut s = State::default();
            s.players.insert(1, Player { id: 1.0, attacker: 0.0, attacker_timer: timer, ..Player::default() });
            s
        };
        assert_eq!(cues(&hit(0.0), &hit(150.0)), [(SOUND_HURT, 1)]);
        assert_eq!(cues(&hit(149.0), &hit(150.0)), []);
        // a capture point cues its start, each quarter and the take; a new round resetting it does not
        let cap = |owner: f64, capturer: f64, progress: f64| {
            let mut s = State::default();
            s.caps.push(MapCap { owner, capturer, progress, capture_time: 100.0, ..MapCap::default() });
            s
        };
        assert_eq!(cues(&cap(-1.0, -1.0, 0.0), &cap(-1.0, 2.0, 0.0)), [(SOUND_CAPTURE, -1)]);
        assert_eq!(cues(&cap(-1.0, 2.0, 10.0), &cap(-1.0, 2.0, 11.0)), []);
        assert_eq!(cues(&cap(-1.0, 2.0, 24.0), &cap(-1.0, 2.0, 25.0)), [(SOUND_CAPTURE, -1)]);
        assert_eq!(cues(&cap(-1.0, 2.0, 99.0), &cap(2.0, -1.0, 0.0)), [(SOUND_CAPTURED, -1)]);
        assert_eq!(cues(&cap(2.0, -1.0, 0.0), &cap(-1.0, -1.0, 0.0)), []);
    }
}
