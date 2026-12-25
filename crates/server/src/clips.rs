//! Clips: short replays of recorded matches (cut on the client with /record),
//! uploaded here and played behind the main menu.

use crate::admin::client_ip;
use crate::api::{db, socket_account, Fail};
use crate::backend::NAME_TAKEN;
use crate::hub::{decode_turn, Hub, Limiter, BUSY};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use neobox_net::{clean_label, valid_name, verify_clip, Replay, ReplayError};
use neobox_store::{limit_key, reserved_name, Error, MAX_CLIP_BYTES, MAX_MAP_NAME_CHARS};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

/// Longest accepted clip, seconds. Clips are cut at 15 s; the slack covers
/// rounding of the cut on the client.
const MAX_CLIP_SECS: f64 = 20.0;
/// Clips per page of the listing (the menu's page size).
const PAGE_SIZE: usize = 10;
/// Longest a clip may take to check (every tick is simulated).
const CHECK_TIME: Duration = Duration::from_secs(2);
/// Clips are checked one at a time, so uploads never take more than one core.
static CHECK: Semaphore = Semaphore::const_new(1);
/// Uploads being checked or waiting for it; each holds its recording.
static CHECK_QUEUE: Semaphore = Semaphore::const_new(4);
/// Clip uploads per address per hour.
static UPLOADS: LazyLock<Limiter<IpAddr>> = LazyLock::new(|| Limiter::new(5, Duration::from_secs(3600)));
/// Clips of guests per hour over all addresses: they need no account.
static GUEST_UPLOADS: LazyLock<Limiter<()>> = LazyLock::new(|| Limiter::new(60, Duration::from_secs(3600)));

/// Prunes the clip upload rate limiter so it never grows without bound.
pub fn prune_limiters() {
    UPLOADS.prune();
}

pub fn router() -> Router<Arc<Hub>> {
    Router::new()
        .route("/api/clips", get(list).post(upload))
        .route("/api/clips/{id}", get(get_clip))
        .layer(DefaultBodyLimit::max(MAX_CLIP_BYTES + 64 * 1024))
}

#[derive(Deserialize)]
struct UploadBody {
    /// The replay's JSON text.
    replay: String,
    map_name: String,
    /// The recorder's name when signed out (signed-in players are named by
    /// their account).
    name: Option<String>,
}

async fn upload(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<UploadBody>,
) -> Result<Response, Response> {
    let too_many = || Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many clips, try again later").into_response();
    if !UPLOADS.allow(limit_key(client_ip(&hub, &headers, peer))) {
        return Err(too_many());
    }
    let (recorder, account) = match socket_account(&hub, &headers).await {
        Some(a) => (a.name, Some(a.id)),
        None => {
            // the name as the game shows it (see `Session::text`)
            let name = b.name.unwrap_or_default().split_whitespace().collect::<Vec<_>>().join(" ");
            if !valid_name(&name) || reserved_name(&name) {
                return Err(Fail::from(Error::Invalid("Pick a valid name to record under")).into_response());
            }
            let asked = name.clone();
            if db(&hub, move |s| s.find_account(&asked)).await.map_err(IntoResponse::into_response)?.is_some() {
                return Err(Fail::from(Error::Invalid(NAME_TAKEN)).into_response());
            }
            (name, None)
        }
    };
    // before the costly check; counted further down, only for a clip that is stored
    if account.is_none() && GUEST_UPLOADS.full(&()) {
        return Err(too_many());
    }
    let map_name = clean_label(&b.map_name).trim().to_string();
    if map_name.is_empty() || map_name.chars().count() > MAX_MAP_NAME_CHARS {
        return Err(Fail::from(Error::Invalid("Map name is missing or too long")).into_response());
    }
    let busy = || Fail::new(StatusCode::SERVICE_UNAVAILABLE, BUSY).into_response();
    let place = CHECK_QUEUE.try_acquire().map_err(|_| busy())?;
    // checks queue here, so only one of them at a time waits for the turn to decode maps
    let permit = CHECK.acquire().await.expect("the semaphore is never closed");
    // a recording brings its own maps, and keeps them decoded until the check ends
    let decode = decode_turn().await.ok_or_else(busy)?;
    let (text, name) = (b.replay, recorder.clone());
    // other players' engines run what is uploaded: play it through here first, off the runtime (a recording crafted
    // to crash the simulation only ends this task)
    let checked = tokio::task::spawn_blocking(move || {
        let _permits = (place, permit, decode);
        check(&text, &name)
    })
    .await
    .unwrap_or(Err("Bad replay"));
    let data = checked.map_err(|message| Fail::from(Error::Invalid(message)).into_response())?;
    if account.is_none() && !GUEST_UPLOADS.allow(()) {
        return Err(too_many());
    }
    let id = db(&hub, move |s| s.add_clip(account, &recorder, &map_name, &data)).await.map_err(IntoResponse::into_response)?;
    Ok((StatusCode::CREATED, Json(serde_json::json!({ "id": id }))).into_response())
}

/// The clip to store for upload `text` by `recorder`: checked to play, naming its players and the recorder. Someone who
/// only watched the match is not named.
fn check(text: &str, recorder: &str) -> Result<Vec<u8>, &'static str> {
    let mut replay = Replay::from_json(text.as_bytes()).map_err(|e| match e {
        ReplayError::Version(_) => "Unknown replay version",
        _ => "Bad replay",
    })?;
    let ticks = replay.decode_ticks().map_err(|_| "Bad replay")?;
    if ticks.len() as f64 > MAX_CLIP_SECS * replay.start.tick_hz {
        return Err("Clip is too long");
    }
    let deadline = Instant::now() + CHECK_TIME;
    let played = verify_clip(&replay, || Instant::now() < deadline).map_err(|e| {
        tracing::info!("clip refused: {e}");
        "Bad replay"
    })?;
    replay.names.retain(|(id, name)| played.contains(id) || name == recorder);
    Ok(replay.to_json().into_bytes())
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
    use crate::hub::Config;
    use crate::rotation::Rotation;

    #[tokio::test]
    async fn guests_past_their_share_are_refused_before_their_clip_is_checked() {
        let store = neobox_store::Store::open_in_memory().unwrap();
        let hub = Hub::new(Config::from_env(), Vec::new(), Rotation::default(), None, Some(store));
        for _ in 0..60 {
            GUEST_UPLOADS.allow(());
        }
        let body = UploadBody { replay: String::new(), map_name: "Arena".into(), name: Some("Guest".into()) };
        let peer = ConnectInfo(SocketAddr::from(([192, 0, 2, 1], 1)));
        let refused = upload(State(hub), peer, HeaderMap::new(), Json(body)).await.unwrap_err();
        assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    #[test]
    fn a_stored_clip_names_its_players_and_its_recorder_only() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../client/public/clips/demo.json");
        let mut clip = Replay::from_json(&std::fs::read(path).unwrap()).unwrap();
        let players = clip.names.clone();
        clip.names.extend([(20, "Recorder".to_owned()), (21, "Watcher".to_owned())]);
        let stored = Replay::from_json(&check(&clip.to_json(), "Recorder").unwrap()).unwrap();
        assert_eq!(stored.names[..players.len()], players);
        assert_eq!(stored.names[players.len()..], [(20, "Recorder".to_owned())]);
    }
}
