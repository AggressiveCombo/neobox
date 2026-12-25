//! Clips: the last moments of a match, played behind the main menu. The server records them itself (`/record` in a
//! room), so a clip shows a match that was played, under the names its players had. Nobody can upload one.

use crate::api::{db, Fail};
use crate::backend::{ClipBody, NAME_TAKEN};
use crate::hub::{Hub, Limiter, BUSY};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use futures_util::StreamExt;
use neobox_net::{encode_state, MatchStart, ReplayRecorder, ServerMatch, TickData, TickEvent};
use neobox_store::{limit_key, Error, Store, MAX_CLIP_BYTES};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, VecDeque};
use std::net::IpAddr;
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tokio::sync::{Semaphore, SemaphorePermit};

/// A clip of a match long enough for it runs this many seconds, or up to [`MARK_SECS`] more: it starts at the newest
/// state the room kept that is at least this old.
const CLIP_SECS: f64 = 15.0;
/// Seconds between the states a room keeps of its running match.
const MARK_SECS: f64 = 5.0;
/// Shortest match worth a clip, seconds.
const MIN_CLIP_SECS: f64 = 5.0;
/// Clips per page of the listing (the menu's page size).
const PAGE_SIZE: usize = 10;
/// Refusal past the clips of an address or of the guests together.
const TOO_MANY: &str = "Too many clips, try again later";
/// Clips being saved or waiting for it; each holds its part of a match.
static SAVING: Semaphore = Semaphore::const_new(4);
/// Clips are encoded one at a time, so they never take more than one core from the matches.
static ENCODING: Semaphore = Semaphore::const_new(1);
/// Clips of one address per hour.
static BY_IP: LazyLock<Limiter<IpAddr>> = LazyLock::new(|| Limiter::new(5, Duration::from_secs(3600)));
/// Clips of guests per hour over all addresses: they need no account.
static GUESTS: LazyLock<Limiter<()>> = LazyLock::new(|| Limiter::new(60, Duration::from_secs(3600)));

/// Prunes the clip rate limiter so it never grows without bound.
pub fn prune_limiters() {
    BY_IP.prune();
}

pub fn router() -> Router<Arc<Hub>> {
    Router::new()
        .route("/api/clips", get(list).post(refuse_upload))
        .route("/api/clips/{id}", get(get_clip))
}

/// Clips are not uploaded. A page that still posts one is out of date; its body is read, and dropped, so the answer
/// reaches it.
async fn refuse_upload(body: Body) -> Fail {
    let mut chunks = body.into_data_stream();
    while let Some(Ok(_)) = chunks.next().await {}
    Fail::new(StatusCode::GONE, "Please reload the page: the game was updated")
}

/// A tick of the running match a clip may start at.
struct Mark {
    tick: u32,
    /// The state at `tick` and the input masks held then; `None` at the match's start.
    state: Option<(neobox_sim::State, Vec<(u32, u8)>)>,
}

/// What a room keeps of its running match for clips, besides its confirmed ticks (see [`Tape::stepped`]).
pub struct Tape {
    /// Ascending, at most four after a step; a clip recorded now starts at the first. None in a match that can have
    /// no clip.
    marks: VecDeque<Mark>,
    /// Who has left the room, by the tick: a clip may still show them.
    left: Vec<(u32, u32, String)>,
}

impl Tape {
    pub fn new(start: &MatchStart) -> Tape {
        // a recording holds its maps' codes: a match whose maps alone are too much for a clip keeps nothing
        let fits = start.maps.iter().map(String::len).sum::<usize>() <= MAX_CLIP_BYTES;
        let marks = fits.then_some(Mark { tick: start.start_tick, state: None }).into_iter().collect();
        Tape { marks, left: Vec::new() }
    }

    /// Call after every step of the match. Returns the tick from which its confirmed ticks are still needed.
    pub fn stepped(&mut self, m: &ServerMatch) -> u32 {
        if self.marks.is_empty() {
            return u32::MAX;
        }
        let ticks = |secs: f64| (secs * m.start.tick_hz).round() as u32;
        if (m.tick - m.start.start_tick) % ticks(MARK_SECS) == 0 {
            // a copy of what moves (the maps' shapes are shared); it is compressed only if a clip is recorded
            self.marks.push_back(Mark { tick: m.tick, state: Some((m.state.clone(), m.held_masks())) });
        }
        if self.marks.get(1).is_some_and(|next| m.tick - next.tick >= ticks(CLIP_SECS)) {
            self.marks.pop_front();
            let first = self.marks[0].tick;
            self.left.retain(|l| l.0 >= first);
        }
        self.marks[0].tick
    }

    /// Player `id` left the room at `tick`.
    pub fn left(&mut self, tick: u32, id: u32, name: &str) {
        if !self.marks.is_empty() {
            self.left.push((tick, id, name.to_owned()));
        }
    }
}

/// Who typed `/record`.
pub struct Recorder {
    /// Their player id in the room.
    pub id: u32,
    pub name: String,
    pub account: Option<i64>,
    pub ip: IpAddr,
}

/// A clip copied off a running match, to be encoded and stored off the match loop.
pub struct Clip {
    start: MatchStart,
    /// The tick, state and held input masks the clip starts at; `None`: the match's start.
    first: Option<(u32, neobox_sim::State, Vec<(u32, u8)>)>,
    ticks: Vec<TickData>,
    names: Vec<(u32, String)>,
    by: Recorder,
    map_name: String,
    place: SemaphorePermit<'static>,
}

/// The end of match `m` as `by`'s clip, or what to tell them when there is none. `history`: its confirmed ticks, from
/// the tick [`Tape::stepped`] asked for at least. `present`: the players in the room. Named are those who play in the
/// clip and the recorder; someone who only watched is not.
pub fn cut<'a>(
    tape: &'a Tape,
    m: &ServerMatch,
    history: &VecDeque<TickData>,
    present: impl Iterator<Item = (u32, &'a str)>,
    by: Recorder,
    map_name: String,
) -> Result<Clip, String> {
    if f64::from(m.tick - m.start.start_tick) < MIN_CLIP_SECS * m.start.tick_hz {
        return Err(format!("Nothing to clip yet: a clip needs at least {MIN_CLIP_SECS} seconds of play."));
    }
    let refused = |why: &str| format!("Could not save the clip: {why}");
    // refused before any work is spent on it; counted when it is stored (see `store`)
    if BY_IP.full(&limit_key(by.ip)) || by.account.is_none() && GUESTS.full(&()) {
        return Err(refused(TOO_MANY));
    }
    let Some(mark) = tape.marks.front() else { return Err(refused("Clip is too large")) };
    let place = SAVING.try_acquire().map_err(|_| refused(BUSY))?;
    let ticks: Vec<TickData> = history.iter().filter(|d| d.tick >= mark.tick).cloned().collect();
    // who plays in it: those with a seat in the match where it starts, and those who join after
    let mut played: BTreeSet<u32> = match &mark.state {
        Some((state, _)) => state.round.players.ids().chain(state.players.ids()).collect(),
        None => m.start.players.iter().map(|p| p.0).collect(),
    };
    played.extend(ticks.iter().flat_map(|d| &d.events).filter_map(|e| match e {
        TickEvent::Join(p, _) => Some(*p),
        TickEvent::Leave(_) => None,
    }));
    let left = tape.left.iter().map(|(_, id, name)| (*id, name.as_str()));
    let names = present
        .chain(left)
        .filter(|(id, _)| *id == by.id || played.contains(id))
        .map(|(id, name)| (id, name.to_owned()))
        .collect();
    let first = mark.state.clone().map(|(state, held)| (mark.tick, state, held));
    Ok(Clip { start: m.start.clone(), first, ticks, names, by, map_name, place })
}

/// Encodes `clip` and hands it to the server that keeps the clips. The error says why it was not saved.
pub async fn save(hub: &Hub, clip: Clip) -> Result<(), String> {
    let Clip { start, first, ticks, names, by, map_name, place: _place } = clip;
    let turn = ENCODING.acquire().await.expect("the semaphore is never closed");
    // compressing the state of a large map takes long
    let replay = tokio::task::spawn_blocking(move || {
        let _turn = turn;
        let snapshot = first.map(|(tick, state, held)| (tick, encode_state(&state), held));
        let mut recorder = ReplayRecorder::new(start, snapshot);
        recorder.push(&ticks);
        recorder.finish(names).to_json()
    })
    .await
    .map_err(|_| "Something went wrong")?;
    if replay.len() > MAX_CLIP_BYTES {
        return Err("Clip is too large".into());
    }
    hub.backend.save_clip(ClipBody { ip: by.ip, account: by.account, recorder: by.name, map_name, replay }).await
}

/// Stores a clip a room recorded, on the server that keeps them. Suspended accounts and banned addresses record
/// nothing, and the limits of an address and of the guests together hold over all game servers.
pub fn store(s: &Store, c: &ClipBody) -> neobox_store::Result<()> {
    if let Some(ban) = s.ip_ban(&c.ip.to_string())? {
        return Err(Error::Banned(ban));
    }
    match c.account {
        Some(account) => {
            if let Some(suspension) = s.active_suspension(account)? {
                return Err(Error::Suspended(suspension));
            }
        }
        // a guest's name may have become an account's since they joined
        None => {
            if s.find_account(&c.recorder)?.is_some() {
                return Err(Error::Invalid(NAME_TAKEN));
            }
        }
    }
    if !BY_IP.allow(limit_key(c.ip)) || c.account.is_none() && !GUESTS.allow(()) {
        return Err(Error::Limit(TOO_MANY));
    }
    s.add_clip(c.account, &c.recorder, &c.map_name, c.replay.as_bytes())?;
    Ok(())
}

#[derive(Deserialize)]
struct ListQuery {
    /// Only clips with ids below this (the last id of the previous page).
    before: Option<i64>,
}

#[derive(Serialize)]
struct ClipJson {
    id: i64,
    recorder: String,
    map_name: String,
    created: i64,
    size: i64,
}

async fn list(State(hub): State<Arc<Hub>>, Query(q): Query<ListQuery>) -> Result<Json<Vec<ClipJson>>, Fail> {
    let clips = db(&hub, move |s| s.clips(q.before, PAGE_SIZE)).await?;
    Ok(Json(
        clips
            .into_iter()
            .map(|c| ClipJson { id: c.id, recorder: c.recorder, map_name: c.map_name, created: c.created, size: c.size })
            .collect(),
    ))
}

async fn get_clip(State(hub): State<Arc<Hub>>, Path(id): Path<i64>) -> Result<Response, Fail> {
    let data = db(&hub, move |s| s.clip_data(id)).await?;
    Ok(([(header::CONTENT_TYPE, "application/json")], data).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::{Backend, Remote};
    use crate::hub::Config;
    use crate::rotation::Rotation;

    fn clip(ip: &str, account: Option<i64>, recorder: &str) -> ClipBody {
        let ip = ip.parse().unwrap();
        ClipBody { ip, account, recorder: recorder.into(), map_name: "Arena".into(), replay: "{}".into() }
    }

    #[test]
    fn banned_suspended_and_past_the_limits_record_nothing() {
        let s = Store::open_in_memory().unwrap();
        let ann = s.register("Ann", "correct horse").unwrap().id;
        let bob = s.register("Bob", "correct horse").unwrap().id;
        let refused = |c: ClipBody| store(&s, &c).unwrap_err().to_string();
        s.ban_ip("192.0.2.20", 1, "spam", false).unwrap();
        assert!(refused(clip("192.0.2.20", None, "Guest")).contains("banned"));
        s.suspend(bob, None, "cheating", false).unwrap();
        assert!(refused(clip("192.0.2.21", Some(bob), "Bob")).contains("suspended"));
        // a guest records, but not under an account's name
        store(&s, &clip("192.0.2.22", None, "Guest")).unwrap();
        assert_eq!(refused(clip("192.0.2.22", None, "Ann")), NAME_TAKEN);
        for _ in 0..5 {
            store(&s, &clip("192.0.2.23", Some(ann), "Ann")).unwrap();
        }
        assert_eq!(refused(clip("192.0.2.23", Some(ann), "Ann")), TOO_MANY);
        // guests share one allowance over all addresses; accounts do not spend it (no other test records as a guest)
        while GUESTS.allow(()) {}
        assert_eq!(refused(clip("192.0.2.24", None, "Guest")), TOO_MANY);
        store(&s, &clip("192.0.2.25", Some(ann), "Ann")).unwrap();
        assert_eq!(s.clips(None, 10).unwrap().len(), 7);
    }

    #[tokio::test]
    async fn a_game_nodes_clip_is_stored_by_the_main_server_under_its_rules() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let mut cfg = Config::from_env();
        cfg.cluster_secret = "secret".into();
        let hub = Hub::new(cfg, Vec::new(), Rotation::default(), None, Some(Store::open_in_memory().unwrap()));
        let app = crate::cluster::router(&hub).with_state(hub.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let store = hub.store().unwrap();
        let ann = store.register("Ann", "correct horse").unwrap().id;
        let node = Backend::Remote(Remote::new(base, "secret".into()));
        node.save_clip(clip("192.0.2.30", Some(ann), "Ann")).await.unwrap();
        assert_eq!(store.clips(None, 10).unwrap().len(), 1);
        store.ban_ip("192.0.2.30", 1, "spam", false).unwrap();
        assert!(node.save_clip(clip("192.0.2.30", Some(ann), "Ann")).await.unwrap_err().contains("banned"));
    }
}
