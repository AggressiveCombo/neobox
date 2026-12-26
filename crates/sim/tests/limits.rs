//! Maps far beyond what the original can run must not take the process down:
//! the physics engine's pair limit is hit deterministically and reported.

use neobox_sim::input::{LEFT, RIGHT, UP};
use neobox_sim::map::{encode_code, MapError, MAX_JSON_LEN, MAX_JSON_VALUES};
use neobox_sim::{advance, match_start, GameSettings, MapData, Sim, State};
use serde_json::json;

#[test]
fn a_small_code_that_expands_into_too_many_values_is_refused_before_parsing() {
    // 2 bytes of "0," cost 32 in memory once parsed: a few KB of code could hold gigabytes of them
    let zeros = "0,".repeat(MAX_JSON_VALUES);
    let code = encode_code(&format!(r#"{{"b":[],"j":[],"s":[],"set":{{}},"zz":[{zeros}0]}}"#));
    assert!(code.len() < 64 * 1024, "the bomb is {} bytes", code.len());
    assert!(matches!(MapData::from_code(&code), Err(MapError::TooLarge)));
    // and so is one that inflates past the size limit, which the host is told the same way
    let long = encode_code(&format!(r#"{{"b":[],"j":[],"s":[],"set":{{}},"zz":"{}"}}"#, "a".repeat(MAX_JSON_LEN)));
    assert!(matches!(MapData::from_code(&long), Err(MapError::TooLarge)));
}

#[test]
fn more_objects_than_a_tick_can_handle_are_refused() {
    let refused = |key: &str, count: usize, row: serde_json::Value| {
        let mut map = json!({ "b": [], "j": [], "s": [], "set": {} });
        map[key] = json!(vec![row; count]);
        matches!(MapData::from_json(&map), Err(MapError::TooComplex { .. }))
    };
    for key in ["tu", "c", "s", "j", "gp"] {
        assert!(!refused(key, 60, json!({})), "{key}");
        assert!(refused(key, 10_000, json!({})), "{key}");
    }
    let polygon = |points: usize| json!({ "s": [{ "p": vec![1; points * 2], "13": true }] });
    assert!(!refused("b", 1, polygon(1000)));
    assert!(refused("b", 1, polygon(100_000)));
    // many that are each within the limit
    assert!(refused("b", 1, json!({ "s": vec![json!({ "p": vec![1; 2000], "13": true }); 100] })));
}

#[test]
fn bodies_in_any_order_load_as_fast_and_the_last_of_one_id_counts() {
    let body = |id: usize, x: usize| json!({ "1": id, "2": x, "s": [] });
    let map = |bodies: Vec<serde_json::Value>| json!({ "b": bodies, "j": [], "s": [], "set": {} });
    let started = std::time::Instant::now();
    let down = MapData::from_json(&map((0..65_536).rev().map(|id| body(id, id)).collect())).unwrap();
    // each used to be moved past all the ones before it: tens of seconds
    assert!(started.elapsed().as_secs() < 5, "took {:?}", started.elapsed());
    assert!(down.bodies.iter().enumerate().all(|(i, b)| b.0 as usize == i && b.1.x == i as f64));
    let twice = MapData::from_json(&map(vec![body(3, 1), body(1, 5), body(3, 2), body(3, 7)])).unwrap();
    assert_eq!(twice.bodies.iter().map(|b| (b.0, b.1.x)).collect::<Vec<_>>(), [(1, 5.0), (3, 7.0)]);
}

#[test]
fn stacked_shapes_hit_the_pair_limit_instead_of_exhausting_memory() {
    // one dynamic body of 1100 identical overlapping squares: ~1.2 million
    // proxy pairs per step, over the broadphase limit, but within the
    // import limits (a Hitbox "lag map" in miniature). Dynamic ("14": 2): the
    // pairs of a static body's shapes are skipped (see the next test)
    let square = json!({ "p": [-0.25, -0.25, 0.25, -0.25, 0.25, 0.25, -0.25, 0.25] });
    let map = json!({ "b": [{ "2": 20, "3": 12, "14": 2, "s": vec![square; 1100] }], "j": [], "s": [], "set": {} });
    let map = MapData::from_json(&map).expect("within the import limits");
    let lobby = State::from_map(&map);
    let gs = GameSettings::default();
    let state = match_start(&lobby, 1, &[(0, 1.0)], &gs, false, false);
    let mut sim = Sim::new();
    let (next, _) = advance(&mut sim, &state, &[0], None, &gs, &[lobby.clone()]);
    assert!(sim.overloaded());

    // deterministic: a second simulation of the same tick agrees exactly
    let mut again = Sim::new();
    let (other, _) = advance(&mut again, &state, &[0], None, &gs, &[lobby]);
    assert!(again.overloaded());
    // states hold NaN fields like the original's, so compare their printed form
    assert_eq!(format!("{next:?}"), format!("{other:?}"));
}

#[test]
fn no_map_holds_up_one_tick_for_long() {
    let square = json!({ "p": [-0.25, -0.25, 0.25, -0.25, 0.25, 0.25, -0.25, 0.25] });
    let first_tick = |count: usize, body: &dyn Fn(usize) -> serde_json::Value| {
        let map = json!({ "b": (0..count).map(body).collect::<Vec<_>>(), "j": [], "s": [], "set": {} });
        let lobby = State::from_map(&MapData::from_json(&map).expect("within the import limits"));
        let gs = GameSettings::default();
        let state = match_start(&lobby, 1, &[(0, 1.0)], &gs, false, false);
        let mut sim = Sim::new();
        let started = std::time::Instant::now();
        let (next, _) = advance(&mut sim, &state, &[0], None, &gs, &[lobby.clone()]);
        assert!(started.elapsed().as_secs() < 10, "{count} bodies took {:?}", started.elapsed());
        assert!(sim.overloaded(), "{count} bodies");
        // a sim that has stepped before keeps the start of its tree, and still counts the same
        let (again, _) = advance(&mut sim, &state, &[0], None, &gs, &[lobby]);
        assert!(sim.overloaded());
        assert_eq!(format!("{next:?}"), format!("{again:?}"));
    };
    // places that are no number: every two bodies meet, and each time of impact went round 1000 times (minutes)
    first_tick(1200, &|i| json!({ "1": i, "2": 5, "3": [], "14": if i % 2 == 0 { 0 } else { 2 }, "s": [square] }));
    // a pile: every shape put into the tree went past all the others (half a minute)
    first_tick(60_000, &|i| json!({ "1": i, "2": 20.0 + i as f64 * 1e-3, "3": 12, "14": 2, "s": [square] }));
    first_tick(60_000, &|i| json!({ "1": i, "2": 20.0 + i as f64 * 1e-3, "3": 12, "14": 0, "s": [square] }));
}

#[test]
fn stacked_static_shapes_cost_no_pairs() {
    // the same stack, static: no two of its shapes can collide, so the broadphase skips their pairs and the step
    // stays far below the limit (it used to report ~1.2 million pairs and overload)
    let square = json!({ "p": [-0.25, -0.25, 0.25, -0.25, 0.25, 0.25, -0.25, 0.25] });
    let map = json!({ "b": [{ "2": 20, "3": 12, "s": vec![square; 1100] }], "j": [], "s": [], "set": {} });
    let map = MapData::from_json(&map).expect("within the import limits");
    let lobby = State::from_map(&map);
    let gs = GameSettings::default();
    let state = match_start(&lobby, 1, &[(0, 1.0)], &gs, false, false);
    let mut sim = Sim::new();
    advance(&mut sim, &state, &[0], None, &gs, &[lobby]);
    assert!(!sim.overloaded());
}

#[test]
fn a_reused_sim_steps_static_piles_like_a_fresh_one() {
    // The physics keeps the tree of each step's first static shapes for the next step (BroadPhase::create_proxy). A sim
    // reused tick after tick must give the states of a fresh one each tick: piles away from and under the player, a
    // kinematic body between them (the shapes differ from there every tick), a dynamic body falling on a pile, and a
    // static body moved mid-match (the kept start no longer matches)
    let square = json!({ "p": [-0.25, -0.25, 0.25, -0.25, 0.25, 0.25, -0.25, 0.25] });
    let cube = |id: u32, x: f64, y: f64, motion: u8, vx: f64| json!({ "1": id, "2": x, "3": y, "14": motion, "6": vx, "s": [square] });
    let mut bodies = vec![json!({ "1": 0, "14": 0, "s": [{ "p": [-30.0, 10.0, 30.0, 10.0, 30.0, 12.0, -30.0, 12.0] }] })];
    bodies.extend((1..=100).map(|id| cube(id, 20.0, 5.0, 0, 0.0)));
    bodies.push(cube(101, 0.0, 4.0, 1, 1.0));
    bodies.extend((102..=201).map(|id| cube(id, 12.0, 9.75, 0, 0.0)));
    bodies.push(cube(202, 20.0, 2.0, 2, 0.0));
    let map = json!({ "b": bodies, "j": [], "s": [{ "1": 12.0, "2": 9.0, "5": true }], "set": { "15": 60.0, "16": 30.0, "18": 15.0 } });
    let lobby = State::from_map(&MapData::from_json(&map).expect("valid map"));
    let gs = GameSettings::default();
    let lobbies = [lobby.clone()];
    let mut state = match_start(&lobby, 1, &[(0, 1.0)], &gs, false, false);
    let mut reused = Sim::new();
    let mut played = 0;
    for tick in 0..240 {
        if tick == 150 {
            state.bodies.get_mut(80).expect("body 80").x += 0.5;
        }
        let input = [if tick % 40 < 20 { RIGHT } else { LEFT | UP }];
        let (next, _) = advance(&mut reused, &state, &input, None, &gs, &lobbies);
        let (fresh, _) = advance(&mut Sim::new(), &state, &input, None, &gs, &lobbies);
        // states hold NaN fields like the original's, so compare their printed form
        assert_eq!(format!("{next:?}"), format!("{fresh:?}"), "tick {tick}");
        played += usize::from(!next.players.is_empty());
        state = next;
    }
    assert!(played > 100, "the player was in the world for {played} ticks");
}
