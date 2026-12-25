//! Time per call of the store's queries that players wait for, on a database of a given size.
//!
//! `cargo run --release -p neobox-store --example store-perf [accounts [filter]]`
//!
//! The database is a file, as on the server. The time is the fastest of several rounds.

use neobox_store::{Pass, Sort, Store, Visibility};
use std::hint::black_box;
use std::time::Instant;

const ROUNDS: usize = 15;
const CALLS: usize = 200;

fn main() {
    let mut args = std::env::args().skip(1);
    let accounts: i64 = args.next().and_then(|n| n.parse().ok()).unwrap_or(50);
    let filter = args.next().unwrap_or_default();
    let dir = std::env::temp_dir().join(format!("neobox-store-perf-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("directory");
    let store = Store::open(&dir.join("neobox.db")).expect("store");

    // Passwords are slow on purpose: one real account, the rest take its hash.
    let me = store.register("Player0", "correct horse battery").expect("account").id;
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../maps/rotation/maps2.json");
    let rotation: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).expect(path)).expect(path);
    let codes: Vec<&str> = rotation["maps"].as_array().expect("maps").iter().filter_map(|m| m["leveldata"].as_str()).collect();
    fill(&dir.join("neobox.db"), accounts);
    for i in 0..accounts {
        store.upload(1 + i, &format!("Map {i}"), codes[i as usize % codes.len()], Visibility::Public, "A map").expect("upload");
    }
    publish(&dir.join("neobox.db"), accounts);
    let token = store.create_session(me).expect("session");
    let since = Store::activity_since();

    println!("{accounts} accounts, one map each");
    let bench = |name: &str, run: &dyn Fn()| {
        if !name.contains(&filter) {
            return;
        }
        let best = (0..ROUNDS)
            .map(|_| {
                let at = Instant::now();
                (0..CALLS).for_each(|_| run());
                at.elapsed().as_nanos() as f64 / CALLS as f64
            })
            .fold(f64::INFINITY, f64::min);
        println!("{name:<24} {:>9.1} us", best / 1000.0);
    };
    bench("session", &|| drop(black_box(store.session_account(&token))));
    bench("xp", &|| drop(black_box(store.account_xp(me))));
    bench("prefs", &|| drop(black_box(store.get_prefs(me))));
    bench("friends", &|| drop(black_box(store.friends(me))));
    bench("notifications", &|| drop(black_box(store.list_notifications(me))));
    bench("unread", &|| drop(black_box(store.unread_notification_count(me))));
    bench("ip ban", &|| drop(black_box(store.ip_ban("203.0.113.9"))));
    bench("clips", &|| drop(black_box(store.clips(None, 10))));
    bench("makers", &|| drop(black_box(store.top_makers(since, 5))));
    bench("library new", &|| drop(black_box(store.list(Sort::New, "", 0, 24))));
    bench("library top", &|| drop(black_box(store.list(Sort::Top, "", 0, 24))));
    bench("library hot", &|| drop(black_box(store.list(Sort::Hot, "", 0, 24))));
    bench("library search", &|| drop(black_box(store.list(Sort::New, "map 1", 0, 24))));
    bench("library mine", &|| drop(black_box(store.mine(me))));
    bench("library favourites", &|| drop(black_box(store.favourites(me))));
    bench("map", &|| drop(black_box(store.get(1, Some(me), false, Pass::Id))));
    bench("map for a room", &|| drop(black_box(store.map_meta(1, Some(me), Pass::Id))));
    bench("map times", &|| drop(black_box(store.records(1, Some(me), false, Pass::Id))));
    bench("profile", &|| drop(black_box(store.profile("Player0"))));
    bench("rotation picks", &|| drop(black_box(store.rotation_picks(since, 4))));
    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}

fn sql(path: &std::path::Path, text: &str) {
    rusqlite::Connection::open(path).expect("open").execute_batch(text).expect(text);
}

/// Accounts 2 to `n`, twenty of them friends of the first.
fn fill(path: &std::path::Path, n: i64) {
    sql(
        path,
        &format!(
            "WITH RECURSIVE i(x) AS (SELECT 2 UNION ALL SELECT x + 1 FROM i WHERE x < {n})
             INSERT INTO accounts (name, name_key, password_hash, created) SELECT 'Player' || x, 'player' || x, 'none', 0 FROM i;
             INSERT INTO friendships (from_id, to_id, accepted, created) SELECT 1, id, 1, 0 FROM accounts WHERE id BETWEEN 2 AND 21;"
        ),
    );
}

/// Every map public, with votes, plays, favourites and times.
fn publish(path: &std::path::Path, n: i64) {
    sql(
        path,
        &format!(
            "UPDATE maps SET status = 'approved', visibility = 'public', plays = id * 7 % 100;
             INSERT INTO map_votes (map_id, account_id, value, at)
               SELECT m.id, a.id, 1, unixepoch() - m.id FROM maps m JOIN accounts a ON a.id <= 10 AND (m.id + a.id) % 3 = 0;
             INSERT INTO map_plays (map_id, at) SELECT m.id, unixepoch() - a.id FROM maps m JOIN accounts a ON a.id <= 10;
             INSERT INTO favourites (account_id, map_id, created) SELECT 1, id, 0 FROM maps WHERE id <= {n} / 5 + 1 LIMIT 100;"
        ),
    );
}
