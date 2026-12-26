//! Arena storage shared by the world, contacts, islands and joints.
//!
//! Callbacks (listener, ray cast, query) receive `&Store`/`&mut Store`, so
//! game code can look up any body/fixture/contact by handle without `RefCell`.

use crate::arena::Arena;
use crate::dynamics::body::{Body, BodyDef, BodyLists};
use crate::dynamics::contact::Contact;
use crate::dynamics::fixture::Fixture;
use crate::dynamics::joints::Joint;
use crate::ids::{BodyId, ContactId, FixtureId, JointId};

#[derive(Debug, Default)]
pub struct Store {
    pub bodies: Arena<Body>,
    pub fixtures: Arena<Fixture>,
    pub contacts: Arena<Contact>,
    pub joints: Arena<Joint>,
    /// `b2ContactFactory` register pools (circle-circle, polygon-circle,
    /// polygon-polygon): destroyed contacts are reused newest-first and keep
    /// their stale manifold data, exactly like box2dweb.
    pub(crate) contact_pool: [Vec<Contact>; 3],
    /// Lists of cleared bodies, the first body's last.
    spare_lists: Vec<BodyLists>,
    /// What the step has worked out so far (see [`MAX_WORK`]).
    pub(crate) work: u64,
}

/// Most work of one step, in units of about a nanosecond on a desktop PC of 2024: a corner looked at, a shape turned. Not in
/// the original: contacts alone do not bound a step, as every pass of the time-of-impact loop works them out again. The
/// step leaves out what is past it, the same on every peer, and reports the overload.
pub(crate) const MAX_WORK: u64 = 400_000_000;
/// For passing a node of the broad phase's tree. In a pile of shapes every one inserted goes past all the others.
pub(crate) const STEP_WORK: u64 = 12;
/// For a pair of overlapping boxes from the broad phase.
pub(crate) const PAIR_WORK: u64 = 20;
/// For a contact from its creation to its solving.
pub(crate) const CONTACT_WORK: u64 = 800;
/// For bringing a contact up to date, without the corners.
pub(crate) const UPDATE_WORK: u64 = 100;

impl Store {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn insert_body(&mut self, def: &BodyDef) -> BodyId {
        let lists = self.spare_lists.pop().unwrap_or_default();
        BodyId(self.bodies.insert(Body::new(def, lists)))
    }

    /// Drops every body but keeps their lists for the next ones.
    pub(crate) fn clear_bodies(&mut self) {
        self.spare_lists.extend(self.bodies.iter_mut().rev().map(Body::take_lists));
        self.bodies.clear();
    }

    #[inline]
    pub fn body(&self, id: BodyId) -> &Body {
        self.bodies.get(id.0)
    }

    #[inline]
    pub fn body_mut(&mut self, id: BodyId) -> &mut Body {
        self.bodies.get_mut(id.0)
    }

    #[inline]
    pub fn fixture(&self, id: FixtureId) -> &Fixture {
        self.fixtures.get(id.0)
    }

    #[inline]
    pub fn fixture_mut(&mut self, id: FixtureId) -> &mut Fixture {
        self.fixtures.get_mut(id.0)
    }

    #[inline]
    pub fn contact(&self, id: ContactId) -> &Contact {
        self.contacts.get(id.0)
    }

    #[inline]
    pub fn contact_mut(&mut self, id: ContactId) -> &mut Contact {
        self.contacts.get_mut(id.0)
    }

    #[inline]
    pub fn joint(&self, id: JointId) -> &Joint {
        self.joints.get(id.0)
    }

    #[inline]
    pub fn joint_mut(&mut self, id: JointId) -> &mut Joint {
        self.joints.get_mut(id.0)
    }
}
