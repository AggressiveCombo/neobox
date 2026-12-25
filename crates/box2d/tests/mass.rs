//! A body whose fixtures are weighed once, after the last one with a density, is the body box2dweb makes, which weighs
//! it after each of them.

use neobox_box2d::collision::shapes::{CircleShape, PolygonShape, Shape};
use neobox_box2d::common::math::Vec2;
use neobox_box2d::dynamics::body::{BodyDef, BodyType};
use neobox_box2d::dynamics::fixture::FixtureDef;
use neobox_box2d::dynamics::world::World;

fn v2(x: f64, y: f64) -> Vec2 {
    Vec2 { x, y }
}

/// Mass, inertia and centre of a spinning body with fixtures of `densities`, each a different shape.
fn weigh(densities: &[f64], once: bool) -> [u64; 4] {
    let mut world = World::new(v2(0.0, 10.0), true);
    let body = world.create_body(&BodyDef {
        body_type: BodyType::Dynamic,
        position: v2(3.1, -2.7),
        angle: 0.4,
        angular_velocity: 1.3,
        ..BodyDef::default()
    });
    let last = densities.iter().rposition(|d| *d > 0.0);
    for (i, &density) in densities.iter().enumerate() {
        let k = i as f64;
        let shape: Shape = if i % 2 == 0 {
            let mut c = CircleShape::new(0.3 + k * 0.1);
            c.set_local_position(v2(k * 0.7, 0.2 - k));
            Shape::Circle(c)
        } else {
            let mut p = PolygonShape::new();
            p.set_as_array(&[v2(k, 0.0), v2(k + 1.1, 0.1), v2(k + 0.4, 0.9)], 3);
            p.into()
        };
        let mut def = FixtureDef::new(shape);
        def.density = density;
        if !once || last == Some(i) {
            world.create_fixture(body, &def);
        } else {
            world.add_fixture(body, &def);
        }
    }
    let b = world.store().body(body);
    [b.get_mass(), b.get_inertia(), b.get_world_center().x, b.get_world_center().y].map(f64::to_bits)
}

#[test]
fn weighing_once_gives_the_same_body() {
    // a density of 0 or below does not weigh the body, but a negative one counts when a later fixture does
    for densities in [&[1.0, 2.0, 0.5][..], &[1.0, 0.0, 3.0, 0.0], &[2.0, -0.5, 1.5, -1.0], &[-1.0, -2.0], &[0.0], &[0.1; 9]] {
        assert_eq!(weigh(densities, true), weigh(densities, false), "{densities:?}");
    }
}
