//! Regional game nodes. The main server keeps a registry of the nodes that
//! beat at it; a node reports every [`BEAT_EVERY`] (and at once when a room
//! is created or closes). Both sides talk over the `/internal` API, which
//! checks the cluster secret (bearer token).
//!
//! An older version of the main server that still has rooms (see
//! [`crate::handover`]) reports the same way, over a socket on this machine,
//! and is a node with a `build`: its rooms are listed and moderated like any
//! other, but nobody is sent there except by a room's code.

use crate::backend::{Backend, ClipBody, MapCommandBody, RecordBody, StatsBody, XpBody, MAP_KEY_HEADER};
use crate::geo::distance_km;
use crate::handover;
use crate::hub::{Evict, Hub};
use crate::room::{gather_evidence, AdminCmd, Caller, Evidence, Refusal, RoomCmd, RoomSummary, Voter};
use crate::ticket;
use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use neobox_store::Pass;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tracing::{debug, info, warn};

/// A node that has not beaten for this long is forgotten.
const NODE_TIMEOUT: Duration = Duration::from_secs(10);
/// How often a node reports to the main server.
pub const BEAT_EVERY: Duration = Duration::from_secs(2);

/// What a game node last reported to the main server.
#[derive(Clone, Debug)]
pub struct NodeInfo {
    pub region: String,
    pub country: Option<String>,
    pub url: String,
    pub location: Option<(f64, f64)>,
    pub conns: usize,
    pub rooms: Vec<RoomSummary>,
    pub online: Vec<i64>,
    /// Set for an older version of this server: the build it runs.
    pub build: Option<String>,
    /// Microseconds its matches have computed since it started.
    pub busy_us: u64,
    pub seen: Instant,
}

/// A node's heartbeat body. Its public URL identifies it.
#[derive(Serialize, Deserialize)]
pub struct Beat {
    pub region: String,
    #[serde(default)]
    pub country: Option<String>,
    pub url: String,
    pub location: Option<[f64; 2]>,
    pub conns: usize,
    pub rooms: Vec<RoomSummary>,
    pub online: Vec<i64>,
    #[serde(default)]
    pub build: Option<String>,
    #[serde(default)]
    pub busy_us: u64,
}

/// The answer to a heartbeat.
#[derive(Serialize, Deserialize)]
pub struct Beaten {
    /// Microseconds this server's matches have computed since it started.
    pub busy_us: u64,
}

#[derive(Deserialize)]
struct AdminBody {
    room: String,
    cmd: AdminCmd,
}

#[derive(Deserialize)]
struct ViewerQuery {
    viewer: Option<i64>,
    /// The node's room already plays the map.
    #[serde(default)]
    seated: bool,
}

#[derive(Serialize, Deserialize)]
struct EvictBody {
    who: Evict,
    reason: Option<String>,
    /// When the main server did it: a node refuses the account's tickets from before.
    at: u64,
}

/// Where a new room runs: this server or a live node.
pub enum Site {
    Local,
    Node(NodeInfo),
}

/// The nodes that beat within [`NODE_TIMEOUT`], copied out of the registry.
pub fn live_nodes(hub: &Hub) -> Vec<NodeInfo> {
    let mut nodes = hub.nodes.lock().unwrap();
    nodes.retain(|url, n| {
        let live = n.seen.elapsed() < NODE_TIMEOUT;
        if !live {
            info!(node = %url, region = %n.region, "game node left (no heartbeat)");
        }
        live
    });
    nodes.values().cloned().collect()
}

/// The live node that runs room `code`, if any.
pub fn node_with_room(hub: &Hub, code: &str) -> Option<NodeInfo> {
    let code = code.to_ascii_uppercase();
    live_nodes(hub).into_iter().find(|n| n.rooms.iter().any(|r| r.code == code))
}

/// The server nearest `viewer` among this one and the live nodes. This server
/// when the viewer or this server's location is unknown.
pub fn nearest_site(hub: &Hub, viewer: Option<(f64, f64)>) -> Site {
    let (Some(v), Some(here)) = (viewer, hub.cfg.location) else { return Site::Local };
    let mut best = (distance_km(v, here), Site::Local);
    for node in live_nodes(hub).into_iter().filter(|n| n.build.is_none()) {
        let Some(loc) = node.location else { continue };
        let d = distance_km(v, loc);
        if d < best.0 {
            best = (d, Site::Node(node));
        }
    }
    best.1
}

/// Constant-time bearer check. Refused outright when no cluster secret is set.
fn authorized(hub: &Hub, headers: &HeaderMap) -> bool {
    let secret = hub.cfg.cluster_secret.as_bytes();
    let Some(token) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "))
    else {
        return false;
    };
    !secret.is_empty() && same(token.as_bytes(), secret)
}

fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

/// Middleware: only callers with the cluster secret get further, before anything of the body is read.
async fn members_only(State(hub): State<Arc<Hub>>, req: Request, next: Next) -> Response {
    if authorized(&hub, req.headers()) { next.run(req).await } else { StatusCode::UNAUTHORIZED.into_response() }
}

fn failed(msg: String) -> Response {
    (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({ "error": msg }))).into_response()
}

fn done() -> Response {
    Json(serde_json::json!({})).into_response()
}

/// The `/internal` API, served by the main server and by game nodes.
pub fn router(hub: &Arc<Hub>) -> Router<Arc<Hub>> {
    routes().route_layer(middleware::from_fn_with_state(hub.clone(), members_only))
}

/// The same for whoever may open the socket it is served on (see [`crate::handover`]): it asks for no secret.
pub fn routes() -> Router<Arc<Hub>> {
    Router::new()
        .route("/internal/heartbeat", post(heartbeat))
        .route("/internal/xp", post(xp))
        .route("/internal/records", post(records))
        .route("/internal/clips", post(clip))
        .route("/internal/stats", post(stats))
        .route("/internal/map-command", post(map_command))
        .route("/internal/maps/{id}", get(room_map))
        .route("/internal/maps/{id}/play", post(record_play))
        .route("/internal/admin", post(admin))
        .route("/internal/evict", post(eviction))
        .route("/internal/evidence", post(evidence))
        .route("/internal/ask", post(asked))
        .route("/internal/ip-ban", get(ip_ban))
        .route("/internal/name-taken", get(name_taken))
}

/// The ban message for an address, or `null` when it may connect. Game nodes ask the main server.
async fn ip_ban(State(hub): State<Arc<Hub>>, Query(q): Query<IpQuery>) -> Response {
    match hub.backend.ip_ban(q.ip).await {
        Ok(msg) => Json(msg).into_response(),
        Err(e) => failed(e),
    }
}

#[derive(Deserialize)]
struct IpQuery {
    ip: IpAddr,
}

async fn name_taken(State(hub): State<Arc<Hub>>, Query(q): Query<NameQuery>) -> Response {
    match hub.backend.name_registered(&q.name).await {
        Ok(taken) => Json(taken).into_response(),
        Err(e) => failed(e),
    }
}

#[derive(Deserialize)]
struct NameQuery {
    name: String,
}

async fn heartbeat(State(hub): State<Arc<Hub>>, Json(b): Json<Beat>) -> Response {
    if b.build.as_deref().is_some_and(|build| !handover::is_build(build)) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let country = b.country.or_else(|| crate::geo::region_country(&b.region));
    let info = NodeInfo {
        region: b.region,
        country,
        location: b.location.map(|[lat, lon]| (lat, lon)),
        conns: b.conns,
        rooms: b.rooms,
        online: b.online,
        build: b.build.clone(),
        busy_us: b.busy_us,
        seen: Instant::now(),
        url: b.url.clone(),
    };
    // versions of this server share its public URL
    let (name, region) = (b.build.unwrap_or(b.url), info.region.clone());
    let (busy, same_cores) = (info.busy_us, info.build.is_some());
    let old = hub.nodes.lock().unwrap().insert(name.clone(), info);
    if same_cores {
        hub.add_load(old.as_ref().map(|o| o.busy_us), busy);
    }
    if old.is_none_or(|o| o.seen.elapsed() >= NODE_TIMEOUT) {
        info!(node = %name, region = %region, "game node joined");
    }
    Json(Beaten { busy_us: hub.busy_us.load(Ordering::Relaxed) }).into_response()
}

async fn xp(State(hub): State<Arc<Hub>>, Json(b): Json<XpBody>) -> Response {
    match hub.backend.grant_xp(b.account, b.amount).await {
        Ok(grant) => Json(grant).into_response(),
        Err(e) => failed(e),
    }
}

async fn records(State(hub): State<Arc<Hub>>, Json(b): Json<RecordBody>) -> Response {
    match hub.backend.save_record(b).await {
        Ok(new_best) => Json(new_best).into_response(),
        Err(e) => failed(e),
    }
}

async fn clip(State(hub): State<Arc<Hub>>, Json(b): Json<ClipBody>) -> Response {
    match hub.backend.save_clip(b).await {
        Ok(()) => done(),
        Err(e) => failed(e),
    }
}

async fn stats(State(hub): State<Arc<Hub>>, Json(b): Json<StatsBody>) -> Response {
    match hub.record_stats(b.account, b.stats).await {
        Ok(()) => Json(()).into_response(),
        Err(e) => failed(e),
    }
}

async fn map_command(State(hub): State<Arc<Hub>>, Json(b): Json<MapCommandBody>) -> Response {
    match hub.backend.map_command(b).await {
        Ok(()) => done(),
        Err(e) => failed(e),
    }
}

async fn room_map(State(hub): State<Arc<Hub>>, headers: HeaderMap, Path(id): Path<i64>, Query(q): Query<ViewerQuery>) -> Response {
    let pass = if q.seated {
        Pass::Room
    } else {
        Pass::from(headers.get(MAP_KEY_HEADER).and_then(|v| v.to_str().ok()).map(str::to_owned))
    };
    match hub.backend.room_map(id, q.viewer, pass).await {
        Ok(map) => Json(map).into_response(),
        Err(e) => failed(e),
    }
}

async fn record_play(State(hub): State<Arc<Hub>>, Path(id): Path<i64>) -> Response {
    match hub.backend.record_play(id).await {
        Ok(()) => done(),
        Err(e) => failed(e),
    }
}

async fn admin(State(hub): State<Arc<Hub>>, Json(b): Json<AdminBody>) -> Response {
    match hub.room(&b.room) {
        Some(r) => {
            let _ = r.tx.send(RoomCmd::Admin(b.cmd));
            done()
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn eviction(State(hub): State<Arc<Hub>>, Json(b): Json<EvictBody>) -> Response {
    if let Evict::Account(id) = b.who {
        ticket::revoke(id, b.at);
    }
    hub.evict(b.who, b.reason.as_deref());
    done()
}

/// Evicts `who` here and on every live game node: a suspended, deleted or banned player must not play on. The nodes
/// are told in the background, so a hung one does not hold up the caller.
pub fn evict(hub: &Hub, who: Evict, reason: Option<&str>) {
    let at = ticket::now();
    if let Evict::Account(id) = who {
        ticket::revoke(id, at);
    }
    hub.evict(who, reason);
    let body = serde_json::to_vec(&EvictBody { who, reason: reason.map(str::to_string), at }).unwrap_or_default();
    for node in live_nodes(hub) {
        let request = call(hub, &node, "/internal/evict", body.clone());
        tokio::spawn(async move {
            match request.send().await.and_then(reqwest::Response::error_for_status) {
                Ok(_) => {}
                Err(e) => warn!(node = %node.url, "could not evict on the game node: {e}"),
            }
        });
    }
}

/// A POST of the JSON `body` to `path` on `node`: with the cluster secret to a game node, over its own socket to an older
/// version on this machine.
fn call(hub: &Hub, node: &NodeInfo, path: &str, body: Vec<u8>) -> reqwest::RequestBuilder {
    static HTTP: std::sync::LazyLock<reqwest::Client> =
        std::sync::LazyLock::new(|| reqwest::Client::builder().timeout(Duration::from_secs(5)).build().unwrap_or_default());
    let request = match (&node.build, &hub.cfg.run_dir) {
        (Some(build), Some(dir)) => handover::client(dir, build).post(format!("http://neobox{path}")),
        _ => HTTP.post(format!("{}{path}", node.url)).bearer_auth(&hub.cfg.cluster_secret),
    };
    request.header(header::CONTENT_TYPE, "application/json").body(body)
}

/// The evidence of `room` for a report: from this server's room, or from the
/// node that runs it. `Ok(None)` when no live room has that code. `reporter` is
/// who filed the report about `player`, for the room's auto-mute.
pub async fn room_evidence(hub: &Hub, room: &str, player: Option<u32>, reporter: Option<Voter>) -> Result<Option<Evidence>, String> {
    if let Some(handle) = hub.room(room) {
        return Ok(gather_evidence(&handle, player, reporter).await);
    }
    let Some(node) = node_with_room(hub, room) else {
        return Ok(None);
    };
    let body = serde_json::to_vec(&serde_json::json!({ "room": room, "player": player, "reporter": reporter })).unwrap_or_default();
    let resp = call(hub, &node, "/internal/evidence", body).send().await.map_err(|e| e.to_string())?;
    match resp.status() {
        StatusCode::NOT_FOUND => Ok(None),
        s if s.is_success() => {
            let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
            serde_json::from_slice(&bytes).map(Some).map_err(|e| e.to_string())
        }
        s => Err(format!("node answered {s}")),
    }
}

#[derive(Deserialize)]
struct EvidenceBody {
    room: String,
    player: Option<u32>,
    #[serde(default)]
    reporter: Option<Voter>,
}

async fn evidence(State(hub): State<Arc<Hub>>, Json(b): Json<EvidenceBody>) -> Response {
    let Some(handle) = hub.room(&b.room) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match gather_evidence(&handle, b.player, b.reporter).await {
        Some(ev) => Json(ev).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Serialize, Deserialize)]
pub struct Ask {
    pub room: String,
    pub who: Caller,
    pub password: Option<String>,
    pub resume: Option<String>,
}

fn no_room() -> Refusal {
    ("room_not_found".into(), "Room not found".into())
}

/// Whether a room of the older version `node` would take somebody in: whoever is sent there leaves this version's page.
pub async fn ask(hub: &Hub, node: &NodeInfo, ask: &Ask) -> Result<(), Refusal> {
    let body = serde_json::to_vec(ask).unwrap_or_default();
    let answer = async { call(hub, node, "/internal/ask", body).send().await?.error_for_status()?.bytes().await }.await;
    // no answer: that version has just ended, and the room with it
    answer.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_else(|| Err(no_room()))
}

async fn asked(State(hub): State<Arc<Hub>>, Json(b): Json<Ask>) -> Json<Result<(), Refusal>> {
    let (reply, answer) = tokio::sync::oneshot::channel();
    if let Some(room) = hub.room(&b.room) {
        let _ = room.tx.send(RoomCmd::Ask { who: b.who, password: b.password, resume: b.resume, reply });
    }
    Json(answer.await.unwrap_or_else(|_| Err(no_room())))
}

/// Send an admin command to the node that runs `room`, with the cluster secret.
pub async fn forward_admin(hub: &Hub, node: &NodeInfo, room: &str, cmd: AdminCmd) -> Result<(), String> {
    let body = serde_json::to_vec(&serde_json::json!({ "room": room, "cmd": cmd })).unwrap_or_default();
    let resp = call(hub, node, "/internal/admin", body).send().await.map_err(|e| e.to_string())?;
    if resp.status().is_success() {
        Ok(())
    } else {
        Err(format!("node answered {}", resp.status()))
    }
}

/// What this server reports to the main one.
pub fn beat(hub: &Hub) -> Beat {
    Beat {
        region: hub.cfg.region.clone(),
        country: hub.server_country(),
        url: hub.cfg.public_url.clone(),
        location: hub.cfg.location.map(|(lat, lon)| [lat, lon]),
        conns: hub.greeted.load(Ordering::Relaxed),
        rooms: hub.summaries(),
        online: hub.online.lock().unwrap().iter().filter(|(_, n)| **n > 0).map(|(id, _)| *id).collect(),
        build: hub.cfg.run_dir.as_ref().and(hub.cfg.build_id.clone()),
        busy_us: hub.busy_us.load(Ordering::Relaxed),
    }
}

/// On a game node: report to the main server every [`BEAT_EVERY`], or at once
/// when a room is created or closes. A no-op on the main server.
pub fn spawn_heartbeat(hub: Arc<Hub>) {
    let Backend::Remote(remote) = &hub.backend else { return };
    let url = remote.url("/internal/heartbeat");
    let secret = remote.secret.clone();
    let http = remote.http.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(BEAT_EVERY);
        loop {
            tokio::select! {
                _ = tick.tick() => {}
                _ = hub.beat.notified() => {}
            }
            let sent = http
                .post(&url)
                .bearer_auth(&secret)
                .header(header::CONTENT_TYPE, "application/json")
                .body(serde_json::to_vec(&beat(&hub)).unwrap_or_default())
                .send()
                .await;
            match sent {
                Ok(resp) if resp.status().is_success() => {}
                Ok(resp) => warn!(status = %resp.status(), "the main server refused a heartbeat"),
                Err(e) => debug!("the main server cannot be reached: {e}"),
            }
        }
    });
}

/// A game node redirects every path it does not serve to the main server (303).
pub async fn to_main(State(hub): State<Arc<Hub>>, uri: Uri) -> Response {
    let main = hub.cfg.main_url.clone().unwrap_or_default();
    let path = uri.path_and_query().map_or("/", |p| p.as_str());
    Redirect::to(&format!("{main}{path}")).into_response()
}
