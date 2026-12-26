//! Port of `b2DynamicTreeBroadPhase` (Box2D.Collision): a dynamic tree plus the move
//! buffer and pair buffer that drive `UpdatePairs`.

use crate::collision::aabb::{AABB, RayCastInput};
use crate::collision::dynamic_tree::DynamicTree;
use crate::common::math::Vec2;
use crate::dynamics::store::{MAX_WORK, STEP_WORK};
use crate::ids::FixtureId;

pub const NULL_PROXY: u32 = u32::MAX;

/// Most proxy pairs one `update_pairs` call collects. Box2D has no limit, so a
/// map of thousands of overlapping shapes asks for billions of pairs (the
/// original freezes the tab; a server would run out of memory). Every public
/// Hitbox map tested stays below a tenth of this. Hitting it is deterministic:
/// all peers drop the same pairs and report the overload.
pub const MAX_PAIRS: usize = 1 << 20;

/// `b2DynamicTreePair`. Entries are reused across calls like the JS pair buffer.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Pair {
    proxy_a: u32,
    proxy_b: u32,
}

/// Most mover proxies for which a non-mover's pair search scans them all instead of walking the tree. Both report the
/// same pairs in the same order (see [`DynamicTree::movers_in_order`]); the walk passes every node above a mover, which
/// in a pile of overlapping shapes is the whole pile.
const FLAT_MOVERS: usize = 32;

/// Fewest creations a cached run holds (see [`BroadPhase::create_proxy`]): copying a tree costs less than building it from
/// the first few shapes on.
const MIN_RUN: usize = 4;

/// One non-mover proxy creation of a run: its box, fixture and the proxy id the tree gave it, and the nodes the insert passed.
#[derive(Clone, Copy, Debug)]
struct Created {
    aabb: AABB,
    user: FixtureId,
    id: u32,
    steps: u64,
}

impl Created {
    /// The same creation: the same fixture and a bit-identical box.
    fn is(&self, aabb: &AABB, user: FixtureId) -> bool {
        let bits = |b: &AABB| [b.lower_bound.x, b.lower_bound.y, b.upper_bound.x, b.upper_bound.y].map(f64::to_bits);
        self.user == user && bits(&self.aabb) == bits(aabb)
    }
}

/// `b2DynamicTreeBroadPhase`.
#[derive(Debug)]
pub struct BroadPhase {
    tree: DynamicTree,
    move_buffer: Vec<u32>,
    pair_buffer: Vec<Pair>,
    pair_count: usize,
    proxy_count: usize,
    /// Nodes of the tree passed since `clear`, those of the inserts the cache spares too: peers whose caches differ count
    /// the same.
    steps: u64,
    stack: Vec<u32>,
    /// The tree's mover proxies in query order, gathered once per `update_pairs` (see [`FLAT_MOVERS`]).
    movers: Vec<u32>,
    /// The run: the non-mover creations since `clear`, while nothing else has used the broadphase.
    run: Vec<Created>,
    run_open: bool,
    /// Leading creations of the run taken from `cache` and not in `tree` yet; `settled` once they are.
    taken: usize,
    settled: bool,
    /// The run so far repeats `prev_run`, the previous one.
    repeating: bool,
    prev_run: Vec<Created>,
    /// The start of earlier runs that two runs in a row repeated, and the tree after it.
    cache: Vec<Created>,
    cache_tree: DynamicTree,
}

impl BroadPhase {
    pub fn new() -> Self {
        BroadPhase {
            tree: DynamicTree::new(),
            move_buffer: Vec::new(),
            pair_buffer: Vec::new(),
            pair_count: 0,
            proxy_count: 0,
            steps: 0,
            stack: Vec::new(),
            movers: Vec::new(),
            run: Vec::new(),
            run_open: true,
            taken: 0,
            settled: false,
            repeating: true,
            prev_run: Vec::new(),
            cache: Vec::new(),
            cache_tree: DynamicTree::new(),
        }
    }

    /// `b2DynamicTreeBroadPhase.prototype.CreateProxy`. `mover`: the proxy's body is dynamic.
    ///
    /// Not in the original: the world is rebuilt every step, and its static shapes come first in the same order with
    /// the same boxes, so the step's tree starts the same way each time. In a pile every insert walks the whole pile.
    /// A run of creations that repeats the cached start of earlier runs takes the cached ids and, when anything first
    /// needs the tree, the cached tree, which is the tree those inserts build (the tree depends only on the calls since
    /// `clear`). Ids, pairs and every query are the original's.
    pub fn create_proxy(&mut self, aabb: AABB, user: FixtureId, mover: bool) -> u32 {
        let proxy = if self.run_open && !mover {
            let k = self.run.len();
            let (id, steps) = match self.cache.get(k) {
                Some(c) if !self.settled && c.is(&aabb, user) => {
                    self.taken += 1;
                    (c.id, c.steps)
                }
                _ => {
                    self.settle();
                    if self.repeating && !self.prev_run.get(k).is_some_and(|p| p.is(&aabb, user)) {
                        self.repeating = false;
                        self.remember_run(k);
                    }
                    let before = self.tree.steps;
                    (self.tree.create_proxy(aabb, user, false), self.tree.steps - before)
                }
            };
            self.steps += steps;
            self.run.push(Created { aabb, user, id, steps });
            id
        } else {
            self.close_run();
            let before = self.tree.steps;
            let id = self.tree.create_proxy(aabb, user, mover);
            self.steps += self.tree.steps - before;
            id
        };
        self.proxy_count += 1;
        self.buffer_move(proxy);
        proxy
    }

    /// Puts the creations taken from the cache into the tree: the cached tree when the run took all of the cache,
    /// else by inserting them. Then the cache keeps only the part the run repeated.
    fn settle(&mut self) {
        if self.settled {
            return;
        }
        self.settled = true;
        let k = std::mem::take(&mut self.taken);
        if k > 0 && k == self.cache.len() {
            self.tree.clone_from(&self.cache_tree);
            return;
        }
        for c in &self.cache[..k] {
            let id = self.tree.create_proxy(c.aabb, c.user, false);
            debug_assert_eq!(id, c.id, "the tree depends only on the creations since clear");
        }
        if k >= MIN_RUN {
            self.cache.truncate(k);
            self.cache_tree.clone_from(&self.tree);
        } else {
            self.cache.clear();
        }
    }

    /// The run's first `len` creations, all in the tree, repeated the previous run: cache them with the tree after
    /// them, unless the cache already holds as many.
    fn remember_run(&mut self, len: usize) {
        if len >= MIN_RUN && len > self.cache.len() {
            self.cache.clear();
            self.cache.extend_from_slice(&self.run[..len]);
            self.cache_tree.clone_from(&self.tree);
        }
    }

    /// Ends the run: anything but a non-mover creation uses the tree.
    fn close_run(&mut self) {
        if !self.run_open {
            return;
        }
        self.settle();
        self.run_open = false;
        if self.repeating {
            self.remember_run(self.run.len());
        }
        std::mem::swap(&mut self.prev_run, &mut self.run);
        self.run.clear();
    }

    /// The tree the creations so far make, for reads while some taken from the cache are not in `tree` yet: the cached
    /// tree when they are all of it, else one built from them.
    fn with_tree<R>(&self, f: impl FnOnce(&DynamicTree) -> R) -> R {
        if self.settled || self.taken == 0 {
            return f(&self.tree);
        }
        if self.taken == self.cache.len() {
            return f(&self.cache_tree);
        }
        let mut tree = DynamicTree::new();
        for c in &self.cache[..self.taken] {
            tree.create_proxy(c.aabb, c.user, false);
        }
        f(&tree)
    }

    /// The proxy's body became dynamic, or stopped being dynamic.
    pub fn set_mover(&mut self, proxy: u32, mover: bool) {
        self.close_run();
        self.tree.set_mover(proxy, mover);
    }

    /// `b2DynamicTreeBroadPhase.prototype.DestroyProxy`.
    pub fn destroy_proxy(&mut self, proxy: u32) {
        self.close_run();
        self.unbuffer_move(proxy);
        self.proxy_count -= 1;
        let before = self.tree.steps;
        self.tree.destroy_proxy(proxy);
        self.steps += self.tree.steps - before;
    }

    /// `b2DynamicTreeBroadPhase.prototype.MoveProxy`.
    pub fn move_proxy(&mut self, proxy: u32, aabb: AABB, displacement: Vec2) {
        self.close_run();
        let before = self.tree.steps;
        if self.tree.move_proxy(proxy, aabb, displacement) {
            self.buffer_move(proxy);
        }
        self.steps += self.tree.steps - before;
    }

    /// `b2DynamicTreeBroadPhase.prototype.TestOverlap`: overlap of the two fat AABBs.
    pub fn test_overlap(&self, proxy_a: u32, proxy_b: u32) -> bool {
        self.with_tree(|t| t.get_fat_aabb(proxy_a).test_overlap(&t.get_fat_aabb(proxy_b)))
    }

    /// `b2DynamicTreeBroadPhase.prototype.GetUserData`.
    pub fn get_user_data(&self, proxy: u32) -> FixtureId {
        self.with_tree(|t| t.get_user_data(proxy))
    }

    /// `b2DynamicTreeBroadPhase.prototype.GetFatAABB`.
    pub fn get_fat_aabb(&self, proxy: u32) -> AABB {
        self.with_tree(|t| t.get_fat_aabb(proxy))
    }

    /// `b2DynamicTreeBroadPhase.prototype.GetProxyCount`.
    pub fn get_proxy_count(&self) -> usize {
        self.proxy_count
    }

    /// What going through the tree has cost since `clear` (see [`MAX_WORK`]).
    pub(crate) fn work(&self) -> u64 {
        self.steps * STEP_WORK
    }

    /// The pairs the last [`BroadPhase::update_pairs`] found, those that can never collide too.
    pub fn pair_count(&self) -> usize {
        self.pair_count
    }

    /// `b2DynamicTreeBroadPhase.prototype.UpdatePairs`. Each moved proxy queries the tree with
    /// its fat AABB; found pairs are recorded as `(moved, found)` (the JS object comparisons
    /// make `proxyA` always the moved proxy), then adjacent duplicates are collapsed and
    /// `callback(userA, userB)` is invoked once per distinct pair in buffer order.
    /// Collection stops at [`MAX_PAIRS`] or [`MAX_WORK`]; returns whether it did.
    ///
    /// Not in the original: a moved proxy whose body is not dynamic skips the tree's subtrees without a dynamic proxy, or
    /// with few dynamic proxies scans them in query order. Their pairs can never collide (two non-dynamic bodies), and
    /// the pairs it does report keep their order, so the contacts created are the original's. Overlapping static bodies
    /// made this the step's main cost.
    pub fn update_pairs(&mut self, callback: &mut dyn FnMut(FixtureId, FixtureId)) -> bool {
        self.close_run();
        self.pair_count = 0;
        let mut overflow = false;
        let mut movers_known = false;
        for i in 0..self.move_buffer.len() {
            if self.work() > MAX_WORK {
                overflow = true;
                break;
            }
            let moved = self.move_buffer[i];
            let fat = self.tree.get_fat_aabb(moved);
            let mover = self.tree.is_mover(moved);
            if !mover && !movers_known {
                self.tree.movers_in_order(&mut self.stack, &mut self.movers);
                movers_known = true;
            }
            let tree = &self.tree;
            let pair_buffer = &mut self.pair_buffer;
            let pair_count = &mut self.pair_count;
            let mut found_cb = |found: u32| {
                if found == moved {
                    return true;
                }
                if *pair_count == MAX_PAIRS {
                    overflow = true;
                    return false;
                }
                if *pair_count == pair_buffer.len() {
                    pair_buffer.push(Pair::default());
                }
                pair_buffer[*pair_count] = Pair {
                    proxy_a: moved,
                    proxy_b: found,
                };
                *pair_count += 1;
                true
            };
            self.steps += if mover {
                tree.query_with_stack(&mut self.stack, &mut found_cb, fat)
            } else if self.movers.len() <= FLAT_MOVERS {
                for &m in &self.movers {
                    if tree.get_fat_aabb(m).test_overlap(&fat) && !found_cb(m) {
                        break;
                    }
                }
                1
            } else {
                tree.query_movers_with_stack(&mut self.stack, &mut found_cb, fat)
            };
            drop(found_cb);
            if overflow {
                break;
            }
        }
        self.move_buffer.clear();

        let mut n = 0usize;
        while n < self.pair_count {
            let a = self.pair_buffer[n];
            let user_a = self.tree.get_user_data(a.proxy_a);
            callback(user_a, self.tree.get_user_data(a.proxy_b));
            n += 1;
            while n < self.pair_count {
                let m = self.pair_buffer[n];
                if m.proxy_a != a.proxy_a || m.proxy_b != a.proxy_b {
                    break;
                }
                n += 1;
            }
        }
        overflow
    }

    /// `b2DynamicTreeBroadPhase.prototype.Query`. `callback` returns `false` to stop early.
    pub fn query(&self, callback: &mut dyn FnMut(FixtureId) -> bool, aabb: AABB) {
        self.with_tree(|tree| tree.query(&mut |proxy: u32| callback(tree.get_user_data(proxy)), aabb));
    }

    /// `b2DynamicTreeBroadPhase.prototype.RayCast`. The callback receives the sub-input and the
    /// hit fixture's user data; its return value follows `DynamicTree::ray_cast`.
    pub fn ray_cast(
        &self,
        callback: &mut dyn FnMut(&RayCastInput, FixtureId) -> f64,
        input: RayCastInput,
    ) {
        self.with_tree(|tree| {
            tree.ray_cast(&mut |sub: &RayCastInput, proxy: u32| callback(sub, tree.get_user_data(proxy)), input)
        });
    }

    /// `b2DynamicTreeBroadPhase.prototype.Rebalance`.
    pub fn rebalance(&mut self, iterations: usize) {
        self.close_run();
        self.tree.rebalance(iterations);
    }

    /// Resets the broadphase to its freshly constructed state, but for the cached start of earlier runs (see
    /// [`BroadPhase::create_proxy`]), which only spares inserts.
    pub fn clear(&mut self) {
        self.tree.clear();
        self.move_buffer.clear();
        self.pair_buffer.clear();
        self.pair_count = 0;
        self.proxy_count = 0;
        self.steps = 0;
        self.run.clear();
        self.run_open = true;
        self.taken = 0;
        self.settled = false;
        self.repeating = true;
    }

    /// `b2DynamicTreeBroadPhase.prototype.BufferMove`.
    fn buffer_move(&mut self, proxy: u32) {
        self.move_buffer.push(proxy);
    }

    /// `b2DynamicTreeBroadPhase.prototype.UnBufferMove`. JS does `splice(indexOf(t), 1)`; when the
    /// proxy is absent `indexOf` is -1 and `splice(-1, 1)` removes the last element.
    fn unbuffer_move(&mut self, proxy: u32) {
        match self.move_buffer.iter().position(|&p| p == proxy) {
            Some(i) => {
                self.move_buffer.remove(i);
            }
            None => {
                self.move_buffer.pop();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What a step's calls give back: proxy ids, ray and query hits (reads end with `u32::MAX`), pairs.
    #[derive(Debug, Default, PartialEq)]
    struct Seen {
        ids: Vec<u32>,
        rays: Vec<u32>,
        queries: Vec<u32>,
        pairs: Vec<(u32, u32)>,
    }

    fn square(x: f64, y: f64) -> AABB {
        AABB { lower_bound: Vec2::new(x - 0.25, y - 0.25), upper_bound: Vec2::new(x + 0.25, y + 0.25) }
    }

    fn read(bp: &BroadPhase, seen: &mut Seen) {
        let input = RayCastInput { p1: Vec2::new(-5.0, 0.05), p2: Vec2::new(50.0, 0.05), max_fraction: 1.0 };
        bp.ray_cast(
            &mut |sub, f| {
                seen.rays.push(f.0);
                sub.max_fraction
            },
            input,
        );
        bp.query(
            &mut |f| {
                seen.queries.push(f.0);
                true
            },
            square(0.0, 0.0),
        );
        seen.rays.push(u32::MAX);
        seen.queries.push(u32::MAX);
    }

    /// One step: `statics` as non-mover proxies with a read before creation `read_at` and after the last, then a
    /// mover in the pile and the pairs.
    fn step(bp: &mut BroadPhase, statics: &[AABB], read_at: usize) -> Seen {
        bp.clear();
        let mut seen = Seen::default();
        for (i, b) in statics.iter().enumerate() {
            if i == read_at {
                read(bp, &mut seen);
            }
            seen.ids.push(bp.create_proxy(*b, FixtureId(i as u32), false));
        }
        read(bp, &mut seen);
        seen.ids.push(bp.create_proxy(square(0.0, 0.1), FixtureId(9999), true));
        bp.update_pairs(&mut |a, b| seen.pairs.push((a.0, b.0)));
        read(bp, &mut seen);
        seen
    }

    #[test]
    fn a_reused_broadphase_answers_like_a_fresh_one() {
        // a pile at the origin and a row through it, longer than MIN_RUN
        let base: Vec<AABB> =
            (0..150).map(|i| if i % 3 == 0 { square(f64::from(i) * 0.3, 0.0) } else { square(0.0, 0.0) }).collect();
        let moved = |at: usize| {
            let mut s = base.clone();
            s[at] = square(0.1, 0.0);
            s
        };
        let none = usize::MAX;
        // (statics, read before creation, cached creations after the step)
        let steps = [
            (base.clone(), none, 0),   // recorded
            (base.clone(), none, 150), // repeated: cached
            (base.clone(), 75, 150),   // read with half the cache taken
            (base.clone(), none, 150), // the cached tree
            (moved(100), none, 100),   // differs late: the cache keeps the repeated 100
            (moved(100), none, 150),   // past the cache: repeated whole, cached again
            (moved(100), 149, 150),
            (moved(20), none, 20), // differs early: the cache keeps the repeated 20
            (moved(2), none, 0),   // too early to keep any
            (moved(2), none, 150),
            (moved(2), 140, 150),
            (base[..120].to_vec(), none, 0), // shorter
            (base[..120].to_vec(), none, 120),
            (base[..120].to_vec(), 60, 120),
            (base.clone(), none, 120), // longer than the cache
            (base.clone(), none, 150),
        ];
        let mut reused = BroadPhase::new();
        for (n, (statics, read_at, cached)) in steps.iter().enumerate() {
            let got = step(&mut reused, statics, *read_at);
            let want = step(&mut BroadPhase::new(), statics, *read_at);
            assert_eq!(got, want, "step {n}");
            assert!(!want.pairs.is_empty() && want.rays.len() > 3, "step {n} saw nothing");
            assert_eq!(reused.cache.len(), *cached, "step {n} cache");
        }
    }
}
