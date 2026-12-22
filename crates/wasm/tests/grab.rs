//! Neobox's `"grab": false` body key: the grab ray passes the body by, also in a state read from a snapshot.

use neobox_net::{decode_state, encode_state};
use neobox_sim::input::GRAB;
use neobox_sim::settings::mode;
use neobox_sim::state::ATTACH_ON;
use neobox_sim::{advance, match_start, GameSettings, MapData, Sim, State};
use serde_json::{json, Value};

/// One player resting on a floor beside a dynamic box within grab reach; `extra` is merged into the box.
fn lobby(extra: Value) -> State {
    let floor = json!({ "1": 0, "2": 10, "3": 8, "s": [{ "p": [-8, -0.25, 8, -0.25, 8, 0.25, -8, 0.25] }] });
    let mut crate_body = json!({ "1": 1, "2": 11.1, "3": 7.25, "14": 2, "s": [{ "p": [-0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5] }] });
    crate_body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    let map = json!({ "b": [floor, crate_body], "j": [], "s": [{ "1": 10, "2": 7.3 }], "set": { "15": 20, "16": 12 } });
    State::from_map(&MapData::from_json(&map).expect("map"))
}

/// Whether holding grab attaches the player to a body; with `decoded`, the match goes through a snapshot on the way,
/// as for a client that joins it.
fn grabs(extra: Value, decoded: bool) -> bool {
    let lobby = lobby(extra);
    let gs = GameSettings { game_mode: mode::KILLS, ..GameSettings::default() };
    let mut sim = Sim::new();
    let mut state = match_start(&lobby, 1, &[(0, 1.0)], &gs, false, false);
    for tick in 0..90 {
        if decoded && tick == 45 {
            state = decode_state(&encode_state(&state)).expect("snapshot");
        }
        let mask = if tick < 60 { 0 } else { GRAB };
        state = advance(&mut sim, &state, &[mask], None, &gs, std::slice::from_ref(&lobby)).0;
    }
    state.players.get(0).expect("player").grabs.iter().any(|a| a.state == ATTACH_ON)
}

#[test]
fn grab_false_makes_a_body_ungrabbable() {
    assert!(grabs(json!({}), false), "the box is within reach");
    assert!(!grabs(json!({ "grab": false }), false));
    assert!(!grabs(json!({ "grab": false }), true), "still ungrabbable after a snapshot");
}
