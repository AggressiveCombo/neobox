//! JSON API: accounts, friends and the map library. Store calls run on
//! blocking threads: the store holds a mutex and hashes passwords.

use crate::admin::client_ip;
use crate::backend::MAP_KEY_HEADER;
use crate::clips;
use crate::cluster;
use crate::hitbox::{self, HitboxError, HitboxQuery};
use crate::hub::{decode_turn_for, AccountRef, Evict, Hub, IpLimiter, Limiter, BUSY};
use crate::room::{RoomSummary, Voter};
use axum::body::{Body, Bytes, HttpBody};
use axum::handler::Handler;
use axum::extract::{ConnectInfo, DefaultBodyLimit, FromRequest, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{AppendHeaders, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::StreamExt;
use neobox_net::level_of;
use neobox_store::{
    limit_key, Account, Error, FeedbackKind, FriendState, MapDetail, MapSummary, MapVersion, MatchStats, NewFeedback, NewReport, Notification,
    Pass, Profile, ProfileMap, Record,
    ReportCategory, ReportKind, ReportedMap, Reporter, Sort, Status, Store, Update, Visibility, MAX_CODE_BYTES, KNOWN_BROWSER_TTL, SESSION_TTL,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Semaphore, SemaphorePermit};
use tower_http::set_header::SetResponseHeaderLayer;
use tracing::error;

const COOKIE: &str = "nb_session";
/// The cookie that names a browser to the accounts it signed in to (see `Store::knows_browser`).
const KNOWN_COOKIE: &str = "nb_known";
/// Maps per library page.
const PAGE_SIZE: usize = 24;
/// Player profile lookups per address per minute.
static PLAYER_LOOKUPS: LazyLock<Limiter<IpAddr>> = LazyLock::new(|| Limiter::new(120, Duration::from_secs(60)));
/// Hitbox.io map searches per address per minute.
static HITBOX_LOOKUPS: LazyLock<Limiter<IpAddr>> = LazyLock::new(|| Limiter::new(60, Duration::from_secs(60)));
/// Invite code checks per address per minute: private rooms open to whoever knows their code.
static ROOM_LOOKUPS: LazyLock<Limiter<IpAddr>> = LazyLock::new(|| Limiter::new(60, Duration::from_secs(60)));
/// Wrong passwords per address and name per minute; `Hub::account_login` caps the address alone.
static PASSWORD_GUESSES: LazyLock<Limiter<(IpAddr, String)>> = LazyLock::new(|| Limiter::new(5, Duration::from_secs(60)));
/// Wrong sign-ins per name per hour over all addresses. Past it someone is guessing, and only a browser the account
/// signed in from before may go on trying.
static WRONG_BY_NAME: LazyLock<Limiter<String>> = LazyLock::new(|| Limiter::new(30, Duration::from_secs(3600)));
/// Library listings, top makers and fastest times per address per minute, all together.
static LIBRARY_LISTS: LazyLock<Limiter<IpAddr>> = LazyLock::new(|| Limiter::new(240, Duration::from_secs(60)));
/// Single library maps per address per minute.
static LIBRARY_MAPS: LazyLock<Limiter<IpAddr>> = LazyLock::new(|| Limiter::new(1200, Duration::from_secs(60)));
/// Friend requests per account per hour.
static FRIEND_REQUESTS: LazyLock<Limiter<i64>> = LazyLock::new(|| Limiter::new(40, Duration::from_secs(3600)));
/// Data downloads per account per hour.
static EXPORTS: LazyLock<Limiter<i64>> = LazyLock::new(|| Limiter::new(3, Duration::from_secs(3600)));
/// One data download is built at a time: an account's data can be tens of megabytes. It is sent like any other large
/// answer (see [`SENDING`]), so a slow reader keeps nobody else waiting.
static EXPORTING: Semaphore = Semaphore::const_new(1);
/// Longest a large answer may take to be read.
const SEND_TIME: Duration = Duration::from_secs(120);
/// Answers larger than this count against [`SENDING`] until they are read.
const LARGE_ANSWER: u64 = 256 * 1024;
/// KiB of large answers being sent at once, 128 MiB in all and 16 of one address: readers that take nothing must
/// not fill the memory with them, nor keep everyone else from a large map.
static SENDING: Shares = Shares::new(128 * 1024, 16 * 1024);
/// Reports, and feedback, per hour over all addresses, so that many addresses cannot fill the disk or bury the rest.
static REPORTS: LazyLock<ServerWide> = LazyLock::new(ServerWide::new);
static FEEDBACK: LazyLock<ServerWide> = LazyLock::new(ServerWide::new);
/// How long the top makers, and the first page of each listing for guests, are answered from memory.
const LIST_KEPT: Duration = Duration::from_secs(30);
static FIRST_PAGES: [Kept<Arc<Vec<MapSummary>>>; 5] = [const { Kept::new() }; 5];
static MAKERS: Kept<Vec<(String, i64)>> = Kept::new();
static STATS: Kept<StatsJson> = Kept::new();
/// New accounts per address per day: every account can vote and upload.
static REGISTRATIONS: LazyLock<IpLimiter> = LazyLock::new(|| IpLimiter::new(10, Duration::from_secs(86_400)));
/// Notices of illegal content one address may still give an hour once its general allowance, or the server's, is spent,
/// so that nobody's other reports shut them off; and the same from all addresses together.
static SPARE_NOTICES: LazyLock<IpLimiter> = LazyLock::new(|| IpLimiter::new(3, Duration::from_secs(3600)));
static ALL_SPARE_NOTICES: LazyLock<Limiter<()>> = LazyLock::new(|| Limiter::new(300, Duration::from_secs(3600)));
/// New maps per address per hour, whatever the account.
static UPLOADS_BY_IP: LazyLock<Limiter<IpAddr>> = LazyLock::new(|| Limiter::new(20, Duration::from_secs(3600)));
/// Saves of a map's code per account and per address per hour. The editor saves often.
static SAVES: LazyLock<Limiter<i64>> = LazyLock::new(|| Limiter::new(60, Duration::from_secs(3600)));
static SAVES_BY_IP: LazyLock<Limiter<IpAddr>> = LazyLock::new(|| Limiter::new(120, Duration::from_secs(3600)));
/// Changes to maps' names, descriptions and visibility, and saves, per account per hour.
static EDITS: LazyLock<Limiter<i64>> = LazyLock::new(|| Limiter::new(300, Duration::from_secs(3600)));
/// Map codes being received, 8 in all and 3 of one address; each may take 2 MB until it is stored.
static RECEIVING: Shares = Shares::new(8, 3);
/// Longest a map code may take to arrive.
const RECEIVE_TIME: Duration = Duration::from_secs(30);
/// Largest request body but for maps. Preferences, the largest one, are 16 KiB at most.
pub(crate) const MAX_BODY: usize = 32 * 1024;
/// argon2 takes 19 MB and a core for tens of milliseconds, so only this many run at once.
static HASHING: Semaphore = Semaphore::const_new(2);
/// Password hashes running or waiting: 18 in all, 8 of one address (a class signing in at once). A full queue
/// answers at once, so nobody waits for minutes behind a crowd of guesses.
static HASH_QUEUE: Shares = Shares::new(18, 8);

/// Prunes module-level rate limiters so they never grow without bound.
pub fn prune_limiters() {
    PLAYER_LOOKUPS.prune();
    HITBOX_LOOKUPS.prune();
    ROOM_LOOKUPS.prune();
    PASSWORD_GUESSES.prune();
    WRONG_BY_NAME.prune();
    LIBRARY_LISTS.prune();
    LIBRARY_MAPS.prune();
    FRIEND_REQUESTS.prune();
    EXPORTS.prune();
    REGISTRATIONS.prune();
    SPARE_NOTICES.prune();
    ALL_SPARE_NOTICES.prune();
    UPLOADS_BY_IP.prune();
    SAVES.prune();
    SAVES_BY_IP.prune();
    EDITS.prune();
}

/// Every `/api` route, with what they share: a banned address changes nothing, and no browser keeps an answer
/// unless its route says it may.
pub fn routes(hub: &Arc<Hub>) -> Router<Arc<Hub>> {
    router()
        .merge(clips::router())
        .route_layer(middleware::from_fn_with_state(hub.clone(), bound_large_answers))
        .route_layer(middleware::from_fn_with_state(hub.clone(), refuse_banned_writes))
        .route_layer(SetResponseHeaderLayer::if_not_present(header::CACHE_CONTROL, HeaderValue::from_static("no-store")))
}

fn router() -> Router<Arc<Hub>> {
    let map_body = || DefaultBodyLimit::max(MAX_CODE_BYTES + 64 * 1024);
    Router::new()
        .route("/api/stats", get(stats))
        .route("/api/rotation", get(rotation))
        .route("/api/rooms/{code}", get(room_exists))
        .route("/api/ticket", get(ticket))
        .route("/api/account/me", get(me))
        .route("/api/account/register", post(register))
        .route("/api/account/login", post(login))
        .route("/api/account/logout", post(logout))
        .route("/api/account/password", post(change_password))
        .route("/api/account/delete", post(delete_account))
        .route("/api/account/export", get(export_account))
        .route("/api/account/prefs", get(get_prefs).put(put_prefs))
        .route("/api/friends", get(friends))
        .route("/api/friends/request", post(friend_request))
        .route("/api/friends/accept", post(friend_accept))
        .route("/api/friends/remove", post(friend_remove))
        .route("/api/friends/block", post(friend_block))
        .route("/api/friends/unblock", post(friend_unblock))
        .route("/api/library", get(library_list).post(library_upload.layer(map_body())))
        .route("/api/library/mine", get(library_mine))
        .route("/api/library/makers", get(library_makers))
        .route("/api/library/favourites", get(library_favourites))
        .route("/api/library/delete", post(library_delete_many))
        .route("/api/library/{id}", get(library_get).patch(library_update.layer(map_body())).delete(library_delete))
        .route("/api/library/{id}/versions", get(library_versions))
        .route("/api/library/{id}/versions/{version}", get(library_version))
        .route("/api/library/{id}/vote", post(library_vote))
        .route("/api/library/{id}/favourite", post(library_favourite))
        .route("/api/library/{id}/records", get(library_records))
        .route("/api/hitbox/maps", get(hitbox_maps))
        .route("/api/report", post(report))
        .route("/api/feedback", post(submit_feedback))
        .route("/api/notifications", get(notifications))
        .route("/api/notifications/read", post(read_notifications))
        .route("/api/players/{name}", get(player))
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

/// Reads a JSON body that may hold a map code, sent from `ip`. The caller has checked who sends it: nobody else gets to
/// fill the server's memory with it.
async fn receive_map<T: serde::de::DeserializeOwned>(ip: IpAddr, req: Request) -> Result<(T, Held<'static>), Fail> {
    let place = RECEIVING.take(limit_key(ip), 1).ok_or_else(|| Fail::new(StatusCode::SERVICE_UNAVAILABLE, BUSY))?;
    match tokio::time::timeout(RECEIVE_TIME, Json::<T>::from_request(req, &())).await {
        Ok(Ok(Json(body))) => Ok((body, place)),
        Ok(Err(refused)) => Err(Fail(refused.into_response())),
        Err(_) => Err(Fail::new(StatusCode::REQUEST_TIMEOUT, "The map took too long to arrive. Try again.")),
    }
}

/// An error response: the store's error as a status and `{"error": text}`.
pub struct Fail(Response);

impl Fail {
    pub(crate) fn new(status: StatusCode, msg: &str) -> Fail {
        Fail((status, Json(serde_json::json!({ "error": msg }))).into_response())
    }
}

impl IntoResponse for Fail {
    fn into_response(self) -> Response {
        self.0
    }
}

impl From<Error> for Fail {
    fn from(e: Error) -> Fail {
        let status = match &e {
            Error::Invalid(_) | Error::Limit(_) => StatusCode::BAD_REQUEST,
            Error::BadLogin => StatusCode::UNAUTHORIZED,
            Error::NotFound => StatusCode::NOT_FOUND,
            Error::Forbidden(_) => StatusCode::FORBIDDEN,
            Error::Suspended(_) | Error::Banned(_) => StatusCode::FORBIDDEN,
            Error::Conflict(_) => StatusCode::CONFLICT,
            Error::Internal(m) => {
                error!(%m, "store failure");
                return Fail::new(StatusCode::INTERNAL_SERVER_ERROR, "Something went wrong");
            }
        };
        Fail::new(status, &e.to_string())
    }
}

/// Run a store call on a blocking thread.
pub(crate) async fn db<T: Send + 'static>(
    hub: &Hub,
    f: impl FnOnce(&Store) -> neobox_store::Result<T> + Send + 'static,
) -> Result<T, Fail> {
    let Some(store) = hub.store().cloned() else {
        return Err(Error::Internal("this server keeps no accounts".into()).into());
    };
    let r = tokio::task::spawn_blocking(move || f(&store)).await.map_err(|e| Error::Internal(e.to_string()))?;
    Ok(r?)
}

fn unauthorized() -> Fail {
    Fail::new(StatusCode::UNAUTHORIZED, "Sign in first")
}

fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    raw.split(';').map(str::trim).find_map(|c| c.strip_prefix(name)?.strip_prefix('=')).map(str::to_string)
}

fn session_token(headers: &HeaderMap) -> Option<String> {
    cookie_value(headers, COOKIE)
}

fn secure_request(hub: &Hub, headers: &HeaderMap) -> bool {
    hub.cfg.trust_proxy && headers.get("x-forwarded-proto").and_then(|v| v.to_str().ok()) == Some("https")
}

/// A cookie no script can read. `max_age`: seconds the browser keeps it; `None` keeps it only until
/// the browser closes (a sign-in without "Stay signed in").
fn cookie(hub: &Hub, headers: &HeaderMap, name: &str, value: &str, path: &str, max_age: Option<i64>) -> String {
    let secure = if secure_request(hub, headers) { "; Secure" } else { "" };
    let max_age = max_age.map(|s| format!("; Max-Age={s}")).unwrap_or_default();
    format!("{name}={value}; Path={path}; HttpOnly; SameSite=Lax{max_age}{secure}")
}

fn session_cookie(hub: &Hub, headers: &HeaderMap, value: &str, max_age: Option<i64>) -> String {
    cookie(hub, headers, COOKIE, value, "/", max_age)
}

/// Only the account requests ask for it, so only they are sent it.
fn known_cookie(hub: &Hub, headers: &HeaderMap, value: &str) -> String {
    cookie(hub, headers, KNOWN_COOKIE, value, "/api/account", Some(KNOWN_BROWSER_TTL))
}

/// The account of the request's session cookie; `None` for guests. A suspended account is an error.
async fn session_of(hub: &Hub, headers: &HeaderMap) -> Result<Option<Account>, Fail> {
    let Some(token) = session_token(headers) else { return Ok(None) };
    db(hub, move |s| s.session_account(&token)).await
}

/// `session_of`, with 401 for guests.
async fn signed_in(hub: &Hub, headers: &HeaderMap) -> Result<Account, Fail> {
    session_of(hub, headers).await?.ok_or_else(unauthorized)
}

/// The id of the request's signed-in account, if any.
async fn viewer(hub: &Hub, headers: &HeaderMap) -> Option<i64> {
    signed_in(hub, headers).await.ok().map(|a| a.id)
}

/// The account behind a WebSocket upgrade's session cookie, if any. Game nodes
/// keep no sessions (signed-in players bring a ticket), so they never look.
pub async fn socket_account(hub: &Hub, headers: &HeaderMap) -> Option<AccountRef> {
    hub.store()?;
    signed_in(hub, headers).await.ok().map(|a| AccountRef { id: a.id, name: a.name })
}

/// The refusal for a banned address: its ban's message, or `None` when it may
/// connect. A game node asks the main server, which keeps the bans.
pub(crate) async fn ip_ban_message(hub: &Hub, ip: IpAddr) -> Result<Option<String>, Fail> {
    Ok(hub.backend.ip_ban(ip).await.map_err(Error::Internal)?)
}

/// Refuse a banned address.
async fn refuse_banned(hub: &Hub, ip: IpAddr) -> Result<(), Fail> {
    match ip_ban_message(hub, ip).await? {
        Some(msg) => Err(Fail::new(StatusCode::FORBIDDEN, &msg)),
        None => Ok(()),
    }
}

/// Holds large answers (big maps, Hitbox pages) to a share of memory until their readers have taken them.
async fn bound_large_answers(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
    next: Next,
) -> Response {
    let ip = limit_key(client_ip(&hub, req.headers(), peer));
    let res = next.run(req).await;
    let Some(size) = res.body().size_hint().exact().filter(|&size| size > LARGE_ANSWER) else { return res };
    let Some(place) = SENDING.take(ip, (size / 1024) as u32) else {
        return Fail::new(StatusCode::SERVICE_UNAVAILABLE, BUSY).into_response();
    };
    let (mut head, body) = res.into_parts();
    let Ok(body) = axum::body::to_bytes(body, usize::MAX).await else {
        return Fail::new(StatusCode::INTERNAL_SERVER_ERROR, "Something went wrong").into_response();
    };
    head.headers.insert(header::CONTENT_LENGTH, HeaderValue::from(body.len()));
    Response::from_parts(head, send_slowly(body, place))
}

/// A banned address may not change anything. It may still sign out, delete its account, mark its notices read and
/// report (`report` refuses all but notices of illegal content). Reading, the data download included, stays open.
async fn refuse_banned_writes(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
    next: Next,
) -> Result<Response, Fail> {
    const OPEN: [&str; 4] = ["/api/account/logout", "/api/account/delete", "/api/notifications/read", "/api/report"];
    if !matches!(*req.method(), Method::GET | Method::HEAD) && !OPEN.contains(&req.uri().path()) {
        let ip = client_ip(&hub, req.headers(), peer);
        refuse_banned(&hub, ip).await?;
    }
    Ok(next.run(req).await)
}

fn too_many_attempts() -> Fail {
    Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many attempts, wait a minute")
}

/// Places in all, and how many of them one address may hold.
pub(crate) struct Shares {
    places: Semaphore,
    per_ip: u32,
    by_ip: Mutex<BTreeMap<IpAddr, u32>>,
}

/// The places one holder has, given back when dropped.
pub(crate) struct Held<'a> {
    shares: &'a Shares,
    /// `None`: counted against the total alone.
    ip: Option<IpAddr>,
    n: u32,
    places: SemaphorePermit<'a>,
}

impl Shares {
    pub(crate) const fn new(places: usize, per_ip: u32) -> Shares {
        Shares { places: Semaphore::const_new(places), per_ip, by_ip: Mutex::new(BTreeMap::new()) }
    }

    /// `n` places for `ip`; `None` when it, or everyone together, holds too many already. An address that holds
    /// nothing may take more than its share at once, or an answer that large would never go out.
    pub(crate) fn take(&self, ip: IpAddr, n: u32) -> Option<Held<'_>> {
        let places = self.places.try_acquire_many(n).ok()?;
        // built only when counted: dropping one gives back what it counts
        self.count(ip, n).then(|| Held { shares: self, ip: Some(ip), n, places })
    }

    /// `n` places that count against the total alone.
    pub(crate) fn take_any(&self, n: u32) -> Option<Held<'_>> {
        let places = self.places.try_acquire_many(n).ok()?;
        Some(Held { shares: self, ip: None, n, places })
    }

    /// Adds `n` to what `ip` holds, unless that would pass its share.
    fn count(&self, ip: IpAddr, n: u32) -> bool {
        let mut by_ip = self.by_ip.lock().unwrap();
        let held = by_ip.get(&ip).copied().unwrap_or(0);
        if held > 0 && held + n > self.per_ip {
            return false;
        }
        by_ip.insert(ip, held + n);
        true
    }

    /// Places `ip` holds now.
    #[cfg(test)]
    pub(crate) fn held_by(&self, ip: IpAddr) -> u32 {
        self.by_ip.lock().unwrap().get(&ip).copied().unwrap_or(0)
    }
}

impl Held<'_> {
    /// `n` more places for the same holder, under the same limits; `false` leaves it as it was.
    pub(crate) fn grow(&mut self, n: u32) -> bool {
        let Ok(places) = self.shares.places.try_acquire_many(n) else { return false };
        if self.ip.is_some_and(|ip| !self.shares.count(ip, n)) {
            return false;
        }
        self.places.merge(places);
        self.n += n;
        true
    }
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        let Some(ip) = self.ip else { return };
        let mut by_ip = self.shares.by_ip.lock().unwrap();
        if let Some(held) = by_ip.get_mut(&ip) {
            *held -= self.n;
            if *held == 0 {
                by_ip.remove(&ip);
            }
        }
    }
}

/// `db` for a call that hashes a password for `ip`. The permit moves to the blocking
/// thread, so a dropped request does not let the next hash start early.
pub(crate) async fn hashing<T: Send + 'static>(
    hub: &Hub,
    ip: IpAddr,
    f: impl FnOnce(&Store) -> neobox_store::Result<T> + Send + 'static,
) -> Result<T, Fail> {
    let place = HASH_QUEUE.take(limit_key(ip), 1).ok_or_else(|| Fail::new(StatusCode::SERVICE_UNAVAILABLE, BUSY))?;
    let permit = HASHING.acquire().await.map_err(|e| Error::Internal(e.to_string()))?;
    db(hub, move |s| {
        let _held = (place, permit);
        f(s)
    })
    .await
}

/// A store call that checks the password of the account `name`. Only a wrong one
/// counts against the address and the name. Attempts still running count too,
/// so parallel guesses cannot slip past.
///
/// `sign_in`: the headers of a sign-in, where anyone may send any name, so the name has a limit of its own.
/// `None` for a request with the account's own session: the name's limit neither stops it nor counts it.
async fn password_check<T: Send + 'static>(
    hub: &Hub,
    ip: IpAddr,
    name: &str,
    sign_in: Option<&HeaderMap>,
    f: impl FnOnce(&Store) -> neobox_store::Result<T> + Send + 'static,
) -> Result<T, Fail> {
    let ip = limit_key(ip);
    // names are at most 15 characters: cutting keeps the key small without merging real ones
    let name = name.chars().take(16).collect::<String>().to_ascii_lowercase();
    let key = (ip, name.clone());
    if !hub.account_login.allow(ip) {
        return Err(too_many_attempts());
    }
    if !PASSWORD_GUESSES.allow(key.clone()) {
        hub.account_login.forgive(ip);
        return Err(too_many_attempts());
    }
    let counted = sign_in.is_some() && WRONG_BY_NAME.allow(name.clone());
    let refund = || {
        hub.account_login.forgive(ip);
        PASSWORD_GUESSES.forgive(&key);
        if counted {
            WRONG_BY_NAME.forgive(&name);
        }
    };
    if let Some(headers) = sign_in.filter(|_| !counted) {
        let known = match cookie_value(headers, KNOWN_COOKIE) {
            Some(browser) => {
                let asked = name.clone();
                db(hub, move |s| s.knows_browser(&asked, &browser)).await?
            }
            None => false,
        };
        if !known {
            refund();
            return Err(Fail::new(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many wrong passwords for this name. Try again in an hour, or use a browser you signed in with before",
            ));
        }
    }
    let result = hashing(hub, ip, move |s| Ok(f(s))).await;
    if !matches!(result, Ok(Err(Error::BadLogin | Error::Forbidden(_)))) {
        refund();
    }
    Ok(result??)
}

/// Answers with the cookie of the new session `token` and its account, and marks the browser as known to it.
/// `remember`: the session cookie outlives the browser session.
async fn sign_in(hub: &Hub, headers: &HeaderMap, acc: Account, token: String, remember: bool) -> Result<Response, Fail> {
    let id = acc.id;
    let browser = cookie_value(headers, KNOWN_COOKIE);
    let (browser, xp) = db(hub, move |s| Ok((s.remember_browser(id, browser.as_deref())?, s.account_xp(id)?))).await?;
    let cookies = AppendHeaders([
        (header::SET_COOKIE, session_cookie(hub, headers, &token, remember.then_some(SESSION_TTL))),
        (header::SET_COOKIE, known_cookie(hub, headers, &browser)),
    ]);
    Ok((cookies, Json(AccountJson::new(acc, xp))).into_response())
}

/// Clear the session cookie.
fn signed_out(hub: &Hub, headers: &HeaderMap) -> Response {
    ([(header::SET_COOKIE, session_cookie(hub, headers, "", Some(0)))], StatusCode::NO_CONTENT).into_response()
}

#[derive(Serialize)]
pub struct AccountJson {
    pub id: i64,
    pub name: String,
    pub xp: u64,
    pub level: u32,
}

impl AccountJson {
    fn new(a: Account, xp: u64) -> AccountJson {
        AccountJson { id: a.id, name: a.name, xp, level: level_of(xp) }
    }
}

// Server

#[derive(Serialize, Clone)]
struct StatsJson {
    online: usize,
    rooms: usize,
    /// Players by kind of room, like the original's `playercount.json`:
    /// each quick-play mode (`qp_1`, ...), `qp` (all quick play), `custom`
    /// and `total`.
    counts: HashMap<String, usize>,
}

/// Players online, rooms and players per kind of room, for the menus.
async fn stats(State(hub): State<Arc<Hub>>) -> Json<StatsJson> {
    // it copies every room: once a second is enough for a crowd of menus
    if let Some(stats) = STATS.get(Duration::from_secs(1)) {
        return Json(stats);
    }
    let mut rooms = hub.summaries();
    let mut online = hub.greeted.load(Ordering::Relaxed);
    for node in cluster::live_nodes(&hub) {
        online += node.conns;
        rooms.extend(node.rooms);
    }
    let mut counts: HashMap<String, usize> = HashMap::new();
    for room in &rooms {
        let players = room.players.len();
        match &room.quick {
            Some(mode) => {
                *counts.entry(mode.clone()).or_default() += players;
                *counts.entry("qp".into()).or_default() += players;
            }
            None => *counts.entry("custom".into()).or_default() += players,
        }
        *counts.entry("total".into()).or_default() += players;
    }
    let stats = StatsJson { online, rooms: rooms.len(), counts };
    STATS.put(stats.clone());
    Json(stats)
}

/// The quick-play modes and their map rotation, in the format of the
/// original's `rotationmaps/maps2.json`.
async fn rotation(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    let r = crate::rotation::current(&hub).await;
    ([(header::CACHE_CONTROL, "public, max-age=60")], Json(r.as_ref().clone()))
}

// Accounts

/// The signed-in account, or `null` for guests: every page load asks, and a
/// guest is not an error. A signed-in browser without the `nb_known` cookie gets one.
async fn me(State(hub): State<Arc<Hub>>, headers: HeaderMap) -> Result<Response, Fail> {
    let Some(account) = session_of(&hub, &headers).await? else { return Ok(Json(None::<AccountJson>).into_response()) };
    let id = account.id;
    let unknown = cookie_value(&headers, KNOWN_COOKIE).is_none();
    let (browser, xp) =
        db(&hub, move |s| Ok((unknown.then(|| s.remember_browser(id, None)).transpose()?, s.account_xp(id)?))).await?;
    let known = browser.map(|b| [(header::SET_COOKIE, known_cookie(&hub, &headers, &b))]);
    Ok((known, Json(Some(AccountJson::new(account, xp)))).into_response())
}

#[derive(Deserialize)]
struct Credentials {
    name: String,
    password: String,
    /// "Stay signed in" (off unless asked, like the original).
    #[serde(default)]
    remember: bool,
}

/// A short-lived ticket naming the signed-in account, for regional game nodes.
async fn ticket(State(hub): State<Arc<Hub>>, headers: HeaderMap) -> Result<Json<serde_json::Value>, Fail> {
    if hub.cfg.cluster_secret.is_empty() {
        return Err(Error::NotFound.into());
    }
    let account = signed_in(&hub, &headers).await?;
    let id = account.id;
    let xp = db(&hub, move |s| s.account_xp(id)).await?;
    let who = AccountRef { id, name: account.name };
    let token = crate::ticket::issue(&hub.cfg.cluster_secret, &who, xp, crate::ticket::now());
    Ok(Json(serde_json::json!({ "ticket": token })))
}

async fn register(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<Credentials>,
) -> Result<Response, Fail> {
    let ip = client_ip(&hub, &headers, peer);
    // every try counts here: a taken name is only found after its password is hashed
    if !hub.account_login.allow(ip) {
        return Err(too_many_attempts());
    }
    if !REGISTRATIONS.allow(ip) {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many new accounts from this network, try again tomorrow"));
    }
    let remember = b.remember;
    let made = hashing(&hub, ip, move |s| {
        let acc = s.register(&b.name, &b.password)?;
        let token = s.create_session(acc.id)?;
        Ok((acc, token))
    })
    .await;
    if made.is_err() {
        REGISTRATIONS.forgive(ip);
    }
    let (acc, token) = made?;
    sign_in(&hub, &headers, acc, token, remember).await
}

async fn login(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<Credentials>,
) -> Result<Response, Fail> {
    let ip = client_ip(&hub, &headers, peer);
    let (name, remember) = (b.name.clone(), b.remember);
    let (acc, token) = password_check(&hub, ip, &name, Some(&headers), move |s| s.login(&b.name, &b.password)).await?;
    sign_in(&hub, &headers, acc, token, remember).await
}

async fn logout(State(hub): State<Arc<Hub>>, headers: HeaderMap) -> Result<Response, Fail> {
    if let Some(token) = session_token(&headers) {
        db(&hub, move |s| s.delete_session(&token)).await?;
    }
    Ok(signed_out(&hub, &headers))
}

#[derive(Deserialize)]
struct PasswordBody {
    old: String,
    new: String,
    /// Whether this browser's session was "Stay signed in" (the client remembers its choice).
    #[serde(default)]
    remember: bool,
}

/// Signing out every session on a password change, so this one is issued again.
async fn change_password(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<PasswordBody>,
) -> Result<Response, Fail> {
    let acc = signed_in(&hub, &headers).await?;
    let id = acc.id;
    let ip = client_ip(&hub, &headers, peer);
    let remember = b.remember;
    let token = password_check(&hub, ip, &acc.name, None, move |s| s.change_password(id, &b.old, &b.new)).await?;
    // whoever else holds the account would play on through the sockets they have open
    cluster::evict(&hub, Evict::Account(id), Some("Your password was changed. Press Play to join again."));
    sign_in(&hub, &headers, acc, token, remember).await
}

#[derive(Deserialize)]
struct PasswordOnly {
    password: String,
}

async fn delete_account(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<PasswordOnly>,
) -> Result<Response, Fail> {
    let acc = signed_in(&hub, &headers).await?;
    let id = acc.id;
    let ip = client_ip(&hub, &headers, peer);
    password_check(&hub, ip, &acc.name, None, move |s| s.delete_account(id, &b.password)).await?;
    library_changed();
    cluster::evict(&hub, Evict::Account(id), None);
    Ok(signed_out(&hub, &headers))
}

async fn get_prefs(State(hub): State<Arc<Hub>>, headers: HeaderMap) -> Result<Response, Fail> {
    let id = signed_in(&hub, &headers).await?.id;
    let json = db(&hub, move |s| s.get_prefs(id)).await?;
    Ok(([(header::CONTENT_TYPE, "application/json")], json).into_response())
}

/// The body is stored as sent once the store has checked it is a JSON object.
async fn put_prefs(State(hub): State<Arc<Hub>>, headers: HeaderMap, body: Bytes) -> Result<StatusCode, Fail> {
    let id = signed_in(&hub, &headers).await?.id;
    let json = String::from_utf8(body.to_vec()).map_err(|_| Error::Invalid("Preferences must be UTF-8"))?;
    db(&hub, move |s| s.set_prefs(id, &json)).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Everything stored about the signed-in account, as a JSON download.
async fn export_account(State(hub): State<Arc<Hub>>, headers: HeaderMap) -> Result<Response, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    let place = EXPORTING.try_acquire().map_err(|_| Fail::new(StatusCode::SERVICE_UNAVAILABLE, BUSY))?;
    if !EXPORTS.allow(me) {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "You downloaded your data a few times just now. Try again in an hour"));
    }
    let doc = db(&hub, move |s| {
        let _held = place;
        let doc = s.export_account(me)?;
        serde_json::to_vec(&doc).map_err(|e| Error::Internal(e.to_string()))
    })
    .await?;
    let headers = [
        (header::CONTENT_TYPE, HeaderValue::from_static("application/json")),
        (header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment; filename=\"neobox-export.json\"")),
    ];
    // a large one is held to its share of memory until it is read (see `bound_large_answers`)
    Ok((headers, doc).into_response())
}

/// `doc` as a body that keeps `place` until the reader has taken nearly all of it, or for [`SEND_TIME`] at most.
fn send_slowly(mut doc: Bytes, place: impl Send + 'static) -> Body {
    let len = doc.len();
    let (tx, rx) = mpsc::channel(1);
    tokio::spawn(async move {
        let _place = place;
        let send = async {
            while !doc.is_empty() {
                if tx.send(doc.split_to(doc.len().min(64 * 1024))).await.is_err() {
                    break;
                }
            }
        };
        let _ = tokio::time::timeout(SEND_TIME, send).await;
    });
    let pieces = futures_util::stream::unfold((rx, len), |(mut rx, left)| async move {
        match rx.recv().await {
            Some(piece) => {
                let left = left - piece.len();
                Some((Ok(piece), (rx, left)))
            }
            // given up on: an error, so that nobody takes half the data for all of it
            None if left > 0 => Some((Err(std::io::Error::from(std::io::ErrorKind::TimedOut)), (rx, 0))),
            None => None,
        }
    });
    // compressing asks for trailers after the last piece: a bare `unfold` panics when it is polled past its end
    Body::from_stream(pieces.fuse())
}

// Friends

#[derive(Serialize, Clone)]
struct RoomRef {
    code: String,
    name: String,
}

#[derive(Serialize)]
struct FriendJson {
    name: String,
    state: &'static str,
    online: bool,
    room: Option<RoomRef>,
}

async fn friends(State(hub): State<Arc<Hub>>, headers: HeaderMap) -> Result<Json<Vec<FriendJson>>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    friends_after(&hub, me, |_| Ok(())).await
}

/// Runs `change`, then answers with the friends of `me` and their presence, and the players `me` has blocked. Only friends
/// show presence or a room. Every change answers with the new list, so the page does not ask for it in a second trip.
async fn friends_after(
    hub: &Hub,
    me: i64,
    change: impl FnOnce(&Store) -> neobox_store::Result<()> + Send + 'static,
) -> Result<Json<Vec<FriendJson>>, Fail> {
    let (list, blocked) = db(hub, move |s| {
        change(s)?;
        Ok((s.friends(me)?, s.blocked(me)?))
    })
    .await?;
    let nodes = cluster::live_nodes(hub);
    let mut rooms: HashMap<i64, RoomRef> = HashMap::new();
    for r in hub.summaries().into_iter().chain(nodes.iter().flat_map(|n| n.rooms.iter().cloned())) {
        for p in r.players.iter().filter(|p| p.connected) {
            if let Some(id) = p.account {
                rooms.entry(id).or_insert_with(|| RoomRef { code: r.code.clone(), name: r.name.clone() });
            }
        }
    }
    let node_online: HashSet<i64> = nodes.iter().flat_map(|n| n.online.iter().copied()).collect();
    let out = list
        .into_iter()
        .map(|f| {
            let id = f.account.id;
            let is_friend = f.state == FriendState::Friend;
            FriendJson {
                name: f.account.name,
                state: match f.state {
                    FriendState::Friend => "friend",
                    FriendState::Incoming => "incoming",
                    FriendState::Outgoing => "outgoing",
                },
                online: is_friend && (hub.is_online(id) || node_online.contains(&id)),
                room: if is_friend { rooms.get(&id).cloned() } else { None },
            }
        })
        .chain(blocked.into_iter().map(|name| FriendJson { name, state: "blocked", online: false, room: None }))
        .collect();
    Ok(Json(out))
}

#[derive(Deserialize)]
struct NameBody {
    name: String,
}

async fn friend_request(State(hub): State<Arc<Hub>>, headers: HeaderMap, Json(b): Json<NameBody>) -> Result<Json<Vec<FriendJson>>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    if !FRIEND_REQUESTS.allow(me) {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "You sent many friend requests. Try again in an hour"));
    }
    friends_after(&hub, me, move |s| s.request(me, &b.name)).await
}

async fn friend_accept(State(hub): State<Arc<Hub>>, headers: HeaderMap, Json(b): Json<NameBody>) -> Result<Json<Vec<FriendJson>>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    friends_after(&hub, me, move |s| s.accept(me, &b.name)).await
}

async fn friend_remove(State(hub): State<Arc<Hub>>, headers: HeaderMap, Json(b): Json<NameBody>) -> Result<Json<Vec<FriendJson>>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    friends_after(&hub, me, move |s| s.remove(me, &b.name)).await
}

async fn friend_block(State(hub): State<Arc<Hub>>, headers: HeaderMap, Json(b): Json<NameBody>) -> Result<Json<Vec<FriendJson>>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    friends_after(&hub, me, move |s| s.block(me, &b.name)).await
}

async fn friend_unblock(State(hub): State<Arc<Hub>>, headers: HeaderMap, Json(b): Json<NameBody>) -> Result<Json<Vec<FriendJson>>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    friends_after(&hub, me, move |s| s.unblock(me, &b.name)).await
}

// Library

/// A map as the library lists it; `my_vote` and `favourite` only for signed-in viewers.
#[derive(Serialize)]
pub struct MapJson {
    pub id: i64,
    pub name: String,
    pub author: String,
    pub votes: i64,
    pub upvotes: i64,
    pub downvotes: i64,
    pub favourites: i64,
    pub plays: i64,
    pub created: String,
    pub visibility: &'static str,
    pub status: &'static str,
    pub description: String,
    pub pick: bool,
    /// Changes with every save and every decision, so a client knows when a code it has is out of date.
    pub rev: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub my_vote: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub favourite: Option<bool>,
    /// Why an admin rejected the map or its update; set for the map's author only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reject_reason: Option<String>,
    /// `pending` or `rejected`: the author's latest save of a public map is not
    /// what others see. Set for the author only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update: Option<&'static str>,
    /// The key of the share link of an unlisted map, which opens it to anyone. Set for the author only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

impl MapJson {
    pub fn of(m: &MapSummary) -> MapJson {
        MapJson {
            id: m.id,
            name: m.name.clone(),
            author: m.author.name.clone(),
            votes: m.score,
            upvotes: m.upvotes,
            downvotes: m.downvotes,
            favourites: m.favourites,
            plays: m.plays,
            created: iso_time(m.created),
            visibility: visibility_name(m.visibility),
            status: status_name(m.status),
            description: m.description.clone(),
            pick: m.pick > 0,
            rev: m.rev,
            my_vote: None,
            favourite: None,
            reject_reason: None,
            update: None,
            key: None,
        }
    }
}

/// A map with its code.
#[derive(Serialize)]
pub struct MapDetailJson {
    #[serde(flatten)]
    pub map: MapJson,
    pub code: String,
}

impl MapDetailJson {
    /// `viewer`: the signed-in viewer, if any. Their vote and star are shown; the author also sees
    /// the newest name and description (the code is already theirs) and where their latest save stands.
    pub fn of(d: MapDetail, viewer: Option<i64>) -> MapDetailJson {
        let mut map = MapJson::of(&d.map);
        if viewer.is_some() {
            map.my_vote = Some(d.vote);
            map.favourite = Some(d.favourite);
        }
        if viewer == Some(d.map.author.id) {
            show_latest(&mut map, &d.map);
        }
        show_to_author(&mut map, &d.map, viewer);
        MapDetailJson { map, code: d.code }
    }
}

pub(crate) fn update_name(u: Update) -> &'static str {
    match u {
        Update::Pending => "pending",
        Update::Rejected => "rejected",
    }
}

/// The reason for a refusal (the statement of reasons), the state of an update and the key of the share link go to the
/// map's author only.
fn show_to_author(j: &mut MapJson, m: &MapSummary, viewer: Option<i64>) {
    if viewer == Some(m.author.id) {
        j.update = m.update().map(update_name);
        j.reject_reason = (!m.reject_reason.is_empty()).then(|| m.reject_reason.clone());
        // a link opens an unlisted map only while it is approved
        let linked = m.visibility == Visibility::Unlisted && m.status == Status::Approved;
        j.key = m.share_key.clone().filter(|_| linked);
    }
}

/// The name and description the author saved last, which others may not see yet.
fn show_latest(j: &mut MapJson, m: &MapSummary) {
    m.latest_name().clone_into(&mut j.name);
    m.latest_description().clone_into(&mut j.description);
}

/// The signed-in author's maps, as they saved them last.
async fn own_json(hub: &Hub, me: i64, maps: Vec<MapSummary>) -> Result<Vec<MapJson>, Fail> {
    let mut out = maps_json(hub, Some(me), &maps).await?;
    for (j, m) in out.iter_mut().zip(&maps) {
        show_latest(j, m);
    }
    Ok(out)
}

/// Library maps as JSON, with the viewer's vote and star on each when signed in.
async fn maps_json(hub: &Hub, viewer: Option<i64>, maps: &[MapSummary]) -> Result<Vec<MapJson>, Fail> {
    let mut out: Vec<MapJson> = maps.iter().map(MapJson::of).collect();
    if let Some(me) = viewer {
        let ids: Vec<i64> = maps.iter().map(|m| m.id).collect();
        let marks = db(hub, move |s| s.marks(me, &ids)).await?;
        for m in &mut out {
            let (vote, favourite) = marks.get(&m.id).copied().unwrap_or((0, false));
            m.my_vote = Some(vote);
            m.favourite = Some(favourite);
        }
    }
    for (j, m) in out.iter_mut().zip(maps) {
        show_to_author(j, m, viewer);
    }
    Ok(out)
}

fn visibility_name(v: Visibility) -> &'static str {
    match v {
        Visibility::Public => "public",
        Visibility::Unlisted => "unlisted",
        Visibility::Private => "private",
    }
}

fn status_name(s: Status) -> &'static str {
    match s {
        Status::Pending => "pending",
        Status::Approved => "approved",
        Status::Rejected => "rejected",
    }
}

fn parse_visibility(s: &str) -> Result<Visibility, Fail> {
    Ok(match s {
        "public" => Visibility::Public,
        "unlisted" => Visibility::Unlisted,
        "private" => Visibility::Private,
        _ => return Err(Error::Invalid("Unknown visibility").into()),
    })
}

/// `2026-11-13T12:00:00Z` for unix seconds (UTC).
pub fn iso_time(secs: i64) -> String {
    let days = secs.div_euclid(86_400) + 719_468;
    let rem = secs.rem_euclid(86_400);
    // civil date from day count (Howard Hinnant's algorithm)
    let era = days.div_euclid(146_097);
    let doe = days - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn parse_sort(s: Option<&str>) -> Result<Sort, Fail> {
    match s {
        None | Some("new") => Ok(Sort::New),
        Some("top") => Ok(Sort::Top),
        Some("plays") => Ok(Sort::Plays),
        Some("hot") => Ok(Sort::Hot),
        Some("picks") => Ok(Sort::Picks),
        Some(_) => Err(Error::Invalid("Unknown sort").into()),
    }
}

#[derive(Deserialize)]
struct ListQuery {
    sort: Option<String>,
    q: Option<String>,
    page: Option<u32>,
}

/// An answer kept for a moment, so that a crowd asking the same costs one query.
pub(crate) struct Kept<T>(Mutex<Option<(Instant, T)>>);

impl<T: Clone> Kept<T> {
    pub(crate) const fn new() -> Kept<T> {
        Kept(Mutex::new(None))
    }

    /// The answer, if it is younger than `ttl`.
    pub(crate) fn get(&self, ttl: Duration) -> Option<T> {
        self.0.lock().unwrap().as_ref().filter(|(at, _)| at.elapsed() < ttl).map(|(_, kept)| kept.clone())
    }

    pub(crate) fn put(&self, answer: T) {
        *self.0.lock().unwrap() = Some((Instant::now(), answer));
    }

    fn clear(&self) {
        *self.0.lock().unwrap() = None;
    }
}

/// A map was listed, taken off the list or renamed, or its maker was: guests see it at once.
pub(crate) fn library_changed() {
    FIRST_PAGES.iter().for_each(Kept::clear);
    MAKERS.clear();
}

/// Refuses an address past its share of a kind of library read.
fn read_allowed(hub: &Hub, headers: &HeaderMap, peer: SocketAddr, limit: &Limiter<IpAddr>) -> Result<(), Fail> {
    if !limit.allow(limit_key(client_ip(hub, headers, peer))) {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many requests, wait a minute"));
    }
    Ok(())
}

async fn library_list(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<ListQuery>,
) -> Result<Json<Vec<MapJson>>, Fail> {
    read_allowed(&hub, &headers, peer, &LIBRARY_LISTS)?;
    let sort = parse_sort(q.sort.as_deref())?;
    let search = q.q.unwrap_or_default();
    let page = q.page.unwrap_or(0);
    let me = viewer(&hub, &headers).await;
    // guests share a kept first page; a signed-in player sees their own changes at once
    let kept = (me.is_none() && page == 0 && search.is_empty()).then(|| &FIRST_PAGES[sort as usize]);
    let maps = match kept.and_then(|kept| kept.get(LIST_KEPT)) {
        Some(maps) => maps,
        None => {
            let maps = Arc::new(db(&hub, move |s| s.list(sort, &search, page, PAGE_SIZE)).await?.maps);
            if let Some(kept) = kept {
                kept.put(maps.clone());
            }
            maps
        }
    };
    Ok(Json(maps_json(&hub, me, &maps).await?))
}

async fn library_mine(State(hub): State<Arc<Hub>>, headers: HeaderMap) -> Result<Json<Vec<MapJson>>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    let maps = db(&hub, move |s| s.mine(me)).await?;
    Ok(Json(own_json(&hub, me, maps).await?))
}

#[derive(Serialize)]
struct MakerJson {
    name: String,
    score: i64,
}

/// The makers with the most upvotes and plays this week.
async fn library_makers(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Json<Vec<MakerJson>>, Fail> {
    read_allowed(&hub, &headers, peer, &LIBRARY_LISTS)?;
    let makers = match MAKERS.get(LIST_KEPT) {
        Some(makers) => makers,
        None => {
            let makers = db(&hub, |s| s.top_makers(Store::activity_since(), 5)).await?;
            MAKERS.put(makers.clone());
            makers
        }
    };
    Ok(Json(makers.into_iter().map(|(name, score)| MakerJson { name, score }).collect()))
}

async fn library_favourites(State(hub): State<Arc<Hub>>, headers: HeaderMap) -> Result<Json<Vec<MapJson>>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    let maps = db(&hub, move |s| s.favourites(me)).await?;
    Ok(Json(maps_json(&hub, Some(me), &maps).await?))
}

#[derive(Deserialize)]
struct UploadBody {
    name: String,
    description: String,
    code: String,
    visibility: String,
}

async fn library_upload(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    req: Request,
) -> Result<Response, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    let ip = client_ip(&hub, &headers, peer);
    if !(hub.uploads.allow(me) && UPLOADS_BY_IP.allow(limit_key(ip))) {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many uploads, try again later"));
    }
    let (b, place) = receive_map::<UploadBody>(ip, req).await?;
    let visibility = parse_visibility(&b.visibility)?;
    // the store decodes the code to check it
    let turn = decode_turn_for(ip).await.ok_or_else(|| Fail::new(StatusCode::SERVICE_UNAVAILABLE, BUSY))?;
    let map = db(&hub, move |s| {
        let _held = (place, turn);
        let id = s.upload(me, &b.name, &b.code, visibility, &b.description)?;
        Ok(s.get(id, Some(me), false, Pass::Id)?.map)
    })
    .await?;
    Ok((StatusCode::CREATED, Json(own_json(&hub, me, vec![map]).await?.remove(0))).into_response())
}

async fn library_get(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Result<Json<MapDetailJson>, Fail> {
    read_allowed(&hub, &headers, peer, &LIBRARY_MAPS)?;
    let me = viewer(&hub, &headers).await;
    let pass = link_pass(&headers);
    let d = db(&hub, move |s| s.get(id, me, false, pass)).await?;
    Ok(Json(MapDetailJson::of(d, me)))
}

/// What the request shows to open an unlisted map: the key of its share link, if it sends one.
fn link_pass(headers: &HeaderMap) -> Pass {
    Pass::from(headers.get(MAP_KEY_HEADER).and_then(|v| v.to_str().ok()).map(str::to_owned))
}

/// Whether `account` has a seat in a room, here or on a game node, that plays library map `map`.
fn plays_map(hub: &Hub, account: i64, map: i64) -> bool {
    let plays = |r: &RoomSummary| r.map_id == Some(map) && r.players.iter().any(|p| p.account == Some(account));
    hub.summaries().iter().any(plays) || cluster::live_nodes(hub).iter().any(|n| n.rooms.iter().any(plays))
}

/// Fastest Times: a library map's best time per player, fastest first.
async fn library_records(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Result<Json<Vec<Record>>, Fail> {
    read_allowed(&hub, &headers, peer, &LIBRARY_LISTS)?;
    let me = viewer(&hub, &headers).await;
    let pass = link_pass(&headers);
    let rows = db(&hub, move |s| s.records(id, me, false, pass)).await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
struct PatchBody {
    name: Option<String>,
    description: Option<String>,
    visibility: Option<String>,
    code: Option<String>,
    /// The revision the change was made from: 409 when the map has moved on since.
    rev: Option<i64>,
}

/// Fields left out keep their current value. Answers with the map as it is now.
async fn library_update(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    req: Request,
) -> Result<Json<MapJson>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    if !EDITS.allow(me) {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many changes, try again later"));
    }
    let ip = client_ip(&hub, &headers, peer);
    let (b, place) = receive_map::<PatchBody>(ip, req).await?;
    if b.code.is_some() && !(SAVES.allow(me) && SAVES_BY_IP.allow(limit_key(ip))) {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many saves, try again later"));
    }
    let visibility = b.visibility.as_deref().map(parse_visibility).transpose()?;
    let turn = match b.code {
        Some(_) => Some(decode_turn_for(ip).await.ok_or_else(|| Fail::new(StatusCode::SERVICE_UNAVAILABLE, BUSY))?),
        None => None,
    };
    let map = db(&hub, move |s| {
        let _held = (place, turn);
        let cur = s.get(id, Some(me), false, Pass::Id)?.map;
        let name = b.name.as_deref().unwrap_or(cur.latest_name());
        let description = b.description.as_deref().unwrap_or(cur.latest_description());
        s.update_from(b.rev, me, id, name, b.code.as_deref(), visibility.unwrap_or(cur.visibility), description)
    })
    .await?;
    library_changed();
    Ok(Json(own_json(&hub, me, vec![map]).await?.remove(0)))
}

async fn library_delete(State(hub): State<Arc<Hub>>, headers: HeaderMap, Path(id): Path<i64>) -> Result<StatusCode, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    db(&hub, move |s| s.delete_map(me, id)).await?;
    library_changed();
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct DeleteManyBody {
    ids: Vec<i64>,
}

/// Delete several of your own maps at once; answers with the ids deleted.
async fn library_delete_many(
    State(hub): State<Arc<Hub>>,
    headers: HeaderMap,
    Json(b): Json<DeleteManyBody>,
) -> Result<Json<serde_json::Value>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    let deleted = db(&hub, move |s| s.delete_maps(me, &b.ids)).await?;
    library_changed();
    Ok(Json(serde_json::json!({ "deleted": deleted })))
}

/// An earlier code of a map; `code` only when one version is asked for.
#[derive(Serialize)]
struct VersionJson {
    id: i64,
    size: i64,
    created: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
}

impl VersionJson {
    fn of(v: MapVersion, code: Option<String>) -> VersionJson {
        VersionJson { id: v.id, size: v.size, created: iso_time(v.created), code }
    }
}

/// The earlier codes of your map, newest first.
async fn library_versions(State(hub): State<Arc<Hub>>, headers: HeaderMap, Path(id): Path<i64>) -> Result<Json<Vec<VersionJson>>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    let versions = db(&hub, move |s| s.versions(me, id)).await?;
    Ok(Json(versions.into_iter().map(|v| VersionJson::of(v, None)).collect()))
}

async fn library_version(
    State(hub): State<Arc<Hub>>,
    headers: HeaderMap,
    Path((id, version)): Path<(i64, i64)>,
) -> Result<Json<VersionJson>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    let (v, code) = db(&hub, move |s| s.version(me, id, version)).await?;
    Ok(Json(VersionJson::of(v, Some(code))))
}

#[derive(Deserialize)]
struct VoteBody {
    v: i64,
}

async fn library_vote(State(hub): State<Arc<Hub>>, headers: HeaderMap, Path(id): Path<i64>, Json(b): Json<VoteBody>) -> Result<StatusCode, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    // the vote offered at the end of a match comes this way, without a key
    let pass = if plays_map(&hub, me, id) { Pass::Room } else { link_pass(&headers) };
    db(&hub, move |s| s.vote(me, id, b.v, pass)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct FavouriteBody {
    on: bool,
}

async fn library_favourite(
    State(hub): State<Arc<Hub>>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Json(b): Json<FavouriteBody>,
) -> Result<StatusCode, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    let pass = link_pass(&headers);
    db(&hub, move |s| s.favourite(me, id, b.on, pass)).await?;
    Ok(StatusCode::NO_CONTENT)
}

// Players

#[derive(Serialize)]
struct PlayerJson {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<neobox_store::AccountRole>,
    level: u32,
    xp: u64,
    joined: String,
    /// The appearance colour (0xRRGGBB) the player shows in rooms; null when unset.
    color: Option<u32>,
    stats: MatchStats,
    friends: i64,
    published: i64,
    maps: Vec<ProfileMap>,
    records: i64,
    /// Whether the signed-in viewer has blocked this player; absent for guests and on one's own profile.
    #[serde(skip_serializing_if = "Option::is_none")]
    blocked: Option<bool>,
}

impl PlayerJson {
    fn new(p: Profile, color: Option<u32>, blocked: Option<bool>) -> PlayerJson {
        PlayerJson {
            blocked,
            name: p.name,
            role: p.role,
            level: level_of(p.xp),
            xp: p.xp,
            joined: iso_time(p.joined),
            color,
            stats: p.stats,
            friends: p.friends,
            published: p.published,
            maps: p.maps,
            records: p.records,
        }
    }
}

/// The appearance colour from a player's stored preferences (already public: rooms show it).
fn pref_color(prefs: &str) -> Option<u32> {
    let v: serde_json::Value = serde_json::from_str(prefs).ok()?;
    let c = v.get("color")?.as_u64()?;
    u32::try_from(c).ok().filter(|c| *c <= 0xff_ffff)
}

/// Whether an invite code names a live room, so a dead link says so before asking a guest for a name.
async fn room_exists(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<StatusCode, Fail> {
    if !ROOM_LOOKUPS.allow(limit_key(client_ip(&hub, &headers, peer))) {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many lookups, try again later"));
    }
    match crate::share::find_room(&hub, &code) {
        Some(_) => Ok(StatusCode::NO_CONTENT),
        None => Err(Fail::new(StatusCode::NOT_FOUND, "Room not found")),
    }
}

/// A player's public profile by name (ignoring case). Guests have none.
async fn player(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Json<PlayerJson>, Fail> {
    if !PLAYER_LOOKUPS.allow(limit_key(client_ip(&hub, &headers, peer))) {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many lookups, try again later"));
    }
    let me = viewer(&hub, &headers).await;
    let found = db(&hub, move |s| {
        let Some(p) = s.profile(&name)? else { return Ok(None) };
        let color = pref_color(&s.get_prefs(p.id)?);
        let blocked = match me {
            Some(me) if me != p.id => Some(s.has_blocked(me, p.id)?),
            _ => None,
        };
        Ok(Some((p, color, blocked)))
    })
    .await?;
    let Some((p, color, blocked)) = found else {
        return Err(Fail::new(StatusCode::NOT_FOUND, "No such player"));
    };
    Ok(Json(PlayerJson::new(p, color, blocked)))
}

// Reports

/// A report from the client: a player in a room, or a map. A map is named by
/// the room it is played in, or by its library id for a report made outside
/// any room.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum ReportBody {
    Player { room: String, player: u32, reason: String, category: Option<String> },
    Map { room: Option<String>, map: Option<i64>, reason: String, category: Option<String> },
}

impl ReportBody {
    fn category(&self) -> Option<&str> {
        match self {
            ReportBody::Player { category, .. } | ReportBody::Map { category, .. } => category.as_deref(),
        }
    }
}

/// An hour's cap on what all addresses together send, a third of it kept for signed-in players.
struct ServerWide {
    all: Limiter<()>,
    guests: Limiter<()>,
}

impl ServerWide {
    fn new() -> ServerWide {
        let hour = Duration::from_secs(3600);
        ServerWide { all: Limiter::new(300, hour), guests: Limiter::new(200, hour) }
    }

    /// Counts one. False when it is one too many.
    fn take(&self, guest: bool) -> bool {
        if guest && !self.guests.allow(()) {
            return false;
        }
        let room = self.all.allow(());
        if !room && guest {
            self.guests.forgive(&());
        }
        room
    }

    /// Takes back a count: nothing was stored.
    fn forgive(&self, guest: bool) {
        self.all.forgive(&());
        if guest {
            self.guests.forgive(&());
        }
    }
}

/// File a report on a player or a map, with the evidence the room's server keeps
/// or the library's record of the map. Guests may report; each address is limited
/// in how many it files.
async fn report(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<ReportBody>,
) -> Result<StatusCode, Fail> {
    let ip = client_ip(&hub, &headers, peer);
    let category = ReportCategory::parse(b.category().unwrap_or("")).unwrap_or(ReportCategory::Other);
    let illegal = category == ReportCategory::Illegal;
    let own = hub.reports.allow(ip);
    if !own && !illegal {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many reports, try again later"));
    }
    let raw_reason = match &b {
        ReportBody::Player { reason, .. } | ReportBody::Map { reason, .. } => reason.trim(),
    };
    if !(1..=neobox_store::MAX_REASON_CHARS).contains(&raw_reason.chars().count()) {
        return Err(Error::Invalid("Reasons are 1 to 500 characters").into());
    }
    // a banned address may still give notice of illegal content, and nothing else
    if !illegal {
        refuse_banned(&hub, ip).await?;
    }
    let reporter = match signed_in(&hub, &headers).await {
        Ok(acc) => Reporter { account: Some(acc.id), name: acc.name, ip: ip.to_string() },
        // without an account the address is who they are: one household, one reporter
        Err(_) => Reporter { account: None, name: "Guest".to_string(), ip: limit_key(ip).to_string() },
    };
    let guest = reporter.account.is_none();
    let report = match b {
        ReportBody::Player { room, player, reason, .. } => room_report(&hub, &room, Some(player), reason, reporter, category).await?,
        ReportBody::Map { room: Some(room), map: None, reason, .. } => room_report(&hub, &room, None, reason, reporter, category).await?,
        ReportBody::Map { room: None, map: Some(map), reason, .. } => {
            library_map_report(&hub, map, link_pass(&headers), reason, reporter, category).await?
        }
        ReportBody::Map { .. } => {
            return Err(Fail::new(StatusCode::BAD_REQUEST, "A map report names either a room or a library map"));
        }
    };
    let general = own && REPORTS.take(guest);
    if !general && !(illegal && SPARE_NOTICES.allow(ip) && ALL_SPARE_NOTICES.allow(())) {
        return Err(Fail::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many reports are coming in. Try again later, or write to neobox@aggressivecombo.com",
        ));
    }
    if let Err(fail) = db(&hub, move |s| s.create_report(&report)).await {
        if general {
            REPORTS.forgive(guest);
        }
        return Err(fail);
    }
    Ok(StatusCode::NO_CONTENT)
}

/// A report on a player or the map of a room, from the room's own evidence.
async fn room_report(
    hub: &Hub,
    room: &str,
    player: Option<u32>,
    reason: String,
    reporter: Reporter,
    category: ReportCategory,
) -> Result<NewReport, Fail> {
    let voter = Voter { ip: reporter.ip.clone(), account: reporter.account };
    let ev = cluster::room_evidence(hub, room, player, Some(voter))
        .await
        .map_err(|e| {
            error!("report evidence: {e}");
            Fail::new(StatusCode::BAD_GATEWAY, "The room's server did not answer")
        })?
        .ok_or_else(|| Fail::new(StatusCode::NOT_FOUND, "That room is closed"))?;
    let (kind, player) = match player {
        Some(_) => {
            let player = ev.player.ok_or_else(|| Fail::new(StatusCode::NOT_FOUND, "That player left the room"))?;
            (ReportKind::Player, Some(player))
        }
        None => (ReportKind::Map, None),
    };
    Ok(NewReport { kind, category, reason, reporter, room_code: ev.room_code, room_name: ev.room_name, player, map: Some(ev.map), chat: ev.chat })
}

/// A report on a library map, made from outside any room. The map is named as the library has it.
async fn library_map_report(
    hub: &Hub,
    id: i64,
    pass: Pass,
    reason: String,
    reporter: Reporter,
    category: ReportCategory,
) -> Result<NewReport, Fail> {
    let viewer = reporter.account;
    let map = db(hub, move |s| s.map_meta(id, viewer, pass)).await?;
    Ok(NewReport {
        kind: ReportKind::Map,
        category,
        reason,
        reporter,
        room_code: String::new(),
        room_name: String::new(),
        player: None,
        map: Some(ReportedMap { id: Some(map.id), name: map.name, author: map.author }),
        chat: Vec::new(),
    })
}

// Player feedback (bug reports & feature suggestions)

#[derive(Deserialize)]
struct FeedbackBody {
    kind: FeedbackKind,
    message: String,
    #[serde(default)]
    screen: String,
    #[serde(default)]
    context: String,
    #[serde(default)]
    name: String,
}

async fn submit_feedback(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<FeedbackBody>,
) -> Result<StatusCode, Fail> {
    let ip = client_ip(&hub, &headers, peer);
    if !hub.feedback.allow(limit_key(ip)) {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many submissions, please try again shortly"));
    }
    let (author_account, author_name) = match signed_in(&hub, &headers).await {
        Ok(acc) => (Some(acc.id), acc.name),
        Err(_) => {
            let clean = b.name.trim();
            (None, if clean.is_empty() { "Guest".to_string() } else { clean.chars().take(32).collect() })
        }
    };
    let guest = author_account.is_none();
    let entry = NewFeedback {
        kind: b.kind,
        message: b.message,
        screen: b.screen,
        context: b.context,
        author_account,
        author_name,
        author_ip: ip.to_string(),
    };
    if !FEEDBACK.take(guest) {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too much feedback is coming in. Please try again later"));
    }
    if let Err(fail) = db(&hub, move |s| s.create_feedback(&entry)).await {
        FEEDBACK.forgive(guest);
        return Err(fail);
    }
    Ok(StatusCode::NO_CONTENT)
}

// In-game notifications from the neobox team

#[derive(Serialize)]
struct NotificationsJson {
    items: Vec<Notification>,
    unread: i64,
}

async fn notifications(State(hub): State<Arc<Hub>>, headers: HeaderMap) -> Result<Json<NotificationsJson>, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    let (items, unread) = db(&hub, move |s| Ok((s.list_notifications(me)?, s.unread_notification_count(me)?))).await?;
    Ok(Json(NotificationsJson { items, unread }))
}

async fn read_notifications(State(hub): State<Arc<Hub>>, headers: HeaderMap) -> Result<StatusCode, Fail> {
    let me = signed_in(&hub, &headers).await?.id;
    db(&hub, move |s| s.mark_notifications_read(me)).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn hitbox_maps(
    State(hub): State<Arc<Hub>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<HitboxQuery>,
) -> Result<Json<hitbox::HitboxPage>, Fail> {
    let ip = client_ip(&hub, &headers, peer);
    if !HITBOX_LOOKUPS.allow(limit_key(ip)) {
        return Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many searches, try again in a moment"));
    }
    match hitbox::fetch_maps(&hub.cfg.hitbox_url, &query).await {
        Ok(page) => Ok(Json(page)),
        Err(HitboxError::Disabled) => Err(Fail::new(StatusCode::SERVICE_UNAVAILABLE, "Hitbox.io search is disabled on this server")),
        Err(HitboxError::Upstream(msg)) => Err(Fail::new(StatusCode::BAD_GATEWAY, &msg)),
        Err(HitboxError::Busy) => Err(Fail::new(StatusCode::TOO_MANY_REQUESTS, "Too many searches, try again in a moment")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hub::Config;
    use crate::rotation::Rotation;
    use serde_json::{json, Value};

    const PASSWORD: &str = "correct horse";

    /// A hub over an empty database, and its `/api` served with the client address taken from `X-Forwarded-For`.
    async fn serve() -> (Arc<Hub>, String) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let mut cfg = Config::from_env();
        cfg.trust_proxy = true;
        let hub = Hub::new(cfg, Vec::new(), Rotation::default(), None, Some(Store::open_in_memory().unwrap()));
        let app = routes(&hub).with_state(hub.clone());
        tokio::spawn(async move {
            axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap();
        });
        (hub, base)
    }

    /// One request from `ip`: its status, headers and JSON body (or `Null`).
    async fn call(method: Method, url: String, ip: &str, cookie: &str, body: Value) -> (StatusCode, HeaderMap, Value) {
        static HTTP: LazyLock<reqwest::Client> = LazyLock::new(reqwest::Client::new);
        let mut request = HTTP.request(method, url).header("x-forwarded-for", ip).header(header::COOKIE, cookie);
        if !body.is_null() {
            request = request.header(header::CONTENT_TYPE, "application/json").body(body.to_string());
        }
        let res = request.send().await.unwrap();
        let (status, headers) = (res.status(), res.headers().clone());
        let body = serde_json::from_slice(&res.bytes().await.unwrap()).unwrap_or(Value::Null);
        (status, headers, body)
    }

    /// An account, and the cookie of a session of it.
    fn account(hub: &Hub, name: &str) -> (i64, String) {
        let store = hub.store().unwrap();
        let id = store.register(name, PASSWORD).unwrap().id;
        (id, format!("{COOKIE}={}", store.create_session(id).unwrap()))
    }

    #[tokio::test]
    async fn a_banned_address_changes_nothing_but_may_give_notice_of_illegal_content() {
        let (hub, base) = serve().await;
        let (id, cookie) = account(&hub, "Banned");
        let store = hub.store().unwrap();
        let code = neobox_sim::MapData::default().to_code();
        let map = store.upload(id, "Map", &code, Visibility::Unlisted, "").unwrap();
        let ip = "203.0.113.9";
        store.ban_ip(ip, 1, "spam", false).unwrap();
        let post = |path: &str, body: Value| call(Method::POST, format!("{base}{path}"), ip, &cookie, body);
        for (path, body) in [
            ("/api/feedback", json!({ "kind": "bug", "message": "hello" })),
            ("/api/friends/request", json!({ "name": "Banned" })),
            ("/api/clips", json!({ "replay": "", "map_name": "m" })),
            ("/api/report", json!({ "kind": "map", "map": map, "reason": "x", "category": "spam" })),
        ] {
            assert_eq!(post(path, body).await.0, StatusCode::FORBIDDEN, "{path}");
        }
        let notice = json!({ "kind": "map", "map": map, "reason": "x", "category": "illegal" });
        assert_eq!(post("/api/report", notice).await.0, StatusCode::NO_CONTENT);
        let (status, headers, me) = call(Method::GET, format!("{base}/api/account/me"), ip, &cookie, Value::Null).await;
        assert_eq!((status, me["name"].as_str()), (StatusCode::OK, Some("Banned")));
        assert_eq!(headers[header::CACHE_CONTROL], "no-store", "an account's answers are not kept by the browser");
        assert_eq!(post("/api/account/logout", Value::Null).await.0, StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn nobody_can_upload_a_clip() {
        let (hub, base) = serve().await;
        let (_, cookie) = account(&hub, "Forger");
        // a recording that plays, with names of the sender's choosing
        let forged = include_str!("../../../client/public/clips/demo.json");
        for cookie in [cookie.as_str(), ""] {
            let body = json!({ "replay": forged, "map_name": "m", "name": "Somebody" });
            let url = format!("{base}/api/clips");
            let (status, _, answer) = call(Method::POST, url, "198.51.100.50", cookie, body).await;
            assert_eq!(status, StatusCode::GONE);
            assert_eq!(answer["error"], "Please reload the page: the game was updated");
        }
        assert!(hub.store().unwrap().clips(None, 1).unwrap().is_empty());
    }

    #[tokio::test]
    async fn large_answers_are_held_to_their_share_of_memory() {
        let (hub, base) = serve().await;
        let (id, cookie) = account(&hub, "Painter");
        // a valid code grown large: the decoder skips blanks inside it
        let code = neobox_sim::MapData::default().to_code();
        let code = format!("{}{}{}", &code[..1], " ".repeat(300 * 1024), &code[1..]);
        let map = hub.store().unwrap().upload(id, "Big", &code, Visibility::Private, "").unwrap();
        let get = |ip: &'static str| call(Method::GET, format!("{base}/api/library/{map}"), ip, &cookie, Value::Null);
        // all of them, waiting for what another test holds: given back later, it would let the request through
        let taken = SENDING.places.acquire_many(128 * 1024).await.unwrap();
        assert_eq!(get("198.51.100.40").await.0, StatusCode::SERVICE_UNAVAILABLE);
        drop(taken);
        // readers at one address hold all of its share: it gets no more, another address still does
        let share = SENDING.take("198.51.100.40".parse().unwrap(), 16 * 1024).unwrap();
        assert_eq!(get("198.51.100.40").await.0, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(get("198.51.100.41").await.0, StatusCode::OK);
        drop(share);
        let (status, headers, body) = get("198.51.100.40").await;
        assert_eq!((status, body["code"].as_str()), (StatusCode::OK, Some(code.as_str())));
        assert!(headers.contains_key(header::CONTENT_LENGTH));
    }

    #[tokio::test]
    async fn requests_past_an_addresses_or_accounts_share_are_refused() {
        let (hub, base) = serve().await;
        let (_, cookie) = account(&hub, "Eager");
        let ip = "198.51.100.20";
        let list = || call(Method::GET, format!("{base}/api/library"), ip, "", Value::Null);
        for _ in 0..240 {
            assert_eq!(list().await.0, StatusCode::OK);
        }
        assert_eq!(list().await.0, StatusCode::TOO_MANY_REQUESTS);
        let (status, ..) = call(Method::GET, format!("{base}/api/library/1"), ip, "", Value::Null).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "single maps have a share of their own");
        let ask = || call(Method::POST, format!("{base}/api/friends/request"), ip, &cookie, json!({ "name": "Nobody" }));
        for _ in 0..40 {
            assert_eq!(ask().await.0, StatusCode::BAD_REQUEST);
        }
        assert_eq!(ask().await.0, StatusCode::TOO_MANY_REQUESTS);
        // room codes: one IPv6 /64 is one household
        let look = |i: u32| {
            let (url, ip) = (format!("{base}/api/rooms/ABCDEF"), format!("2001:db8:7::{i:x}"));
            async move { call(Method::GET, url, &ip, "", Value::Null).await.0 }
        };
        for i in 0..60 {
            assert_eq!(look(i).await, StatusCode::NOT_FOUND);
        }
        assert_eq!(look(60).await, StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn a_name_under_guessing_opens_only_to_the_browsers_it_signed_in_from() {
        let (hub, base) = serve().await;
        let (_, session) = account(&hub, "Guessed");
        let login = |ip: String, cookie: String, password: &str| {
            let body = json!({ "name": "Guessed", "password": password });
            let url = format!("{base}/api/account/login");
            async move { call(Method::POST, url, &ip, &cookie, body).await }
        };
        let change = |ip: &'static str, old: &str| {
            let body = json!({ "old": old, "new": "another horse" });
            call(Method::POST, format!("{base}/api/account/password"), ip, &session, body)
        };
        let home = "198.51.100.30".to_owned();
        let (status, headers, _) = login(home.clone(), String::new(), PASSWORD).await;
        assert_eq!(status, StatusCode::OK);
        let mut cookies = headers.get_all(header::SET_COOKIE).iter().map(|c| c.to_str().unwrap());
        let known = cookies.find(|c| c.starts_with("nb_known=")).unwrap();
        assert!(known.ends_with("; Path=/api/account; HttpOnly; SameSite=Lax; Max-Age=15552000"), "{known}");
        let known = known.split(';').next().unwrap().to_owned();
        // a browser that has been signed in since before is remembered at its next visit, once
        let me = |cookie: String| {
            let url = format!("{base}/api/account/me");
            async move { call(Method::GET, url, "198.51.100.31", &cookie, Value::Null).await.1 }
        };
        let visited = me(session.clone()).await[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_owned();
        assert!(me(format!("{session}; {visited}")).await.get(header::SET_COOKIE).is_none());
        assert!(me(String::new()).await.get(header::SET_COOKIE).is_none(), "a guest");
        // a wrong old password with the account's own session does not count against the name
        assert_eq!(change("192.0.2.100", "wrong password").await.0, StatusCode::FORBIDDEN);
        for i in 0..30 {
            assert_eq!(login(format!("192.0.2.{i}"), String::new(), "wrong password").await.0, StatusCode::UNAUTHORIZED);
        }
        assert_eq!(login(home, String::new(), PASSWORD).await.0, StatusCode::TOO_MANY_REQUESTS, "another browser");
        assert_eq!(login("192.0.2.200".into(), known, PASSWORD).await.0, StatusCode::OK, "the browser, at a new address");
        assert_eq!(login("192.0.2.201".into(), visited, PASSWORD).await.0, StatusCode::OK, "the one signed in before");
        assert_eq!(change("192.0.2.101", PASSWORD).await.0, StatusCode::OK, "the name's limit does not stop a session");
    }

    #[tokio::test]
    async fn a_blocked_player_is_not_told_and_sees_nothing_of_the_blocker() {
        let (hub, base) = serve().await;
        let (al_id, al) = account(&hub, "Al");
        let (_, bea) = account(&hub, "Bea");
        let post = |cookie: &str, path: &str, name: &str| {
            let (url, cookie, body) = (format!("{base}/api/friends/{path}"), cookie.to_owned(), json!({ "name": name }));
            async move { call(Method::POST, url, "192.0.2.7", &cookie, body).await }
        };
        let get = |cookie: &str, path: &str| {
            let (url, cookie) = (format!("{base}{path}"), cookie.to_owned());
            async move { call(Method::GET, url, "192.0.2.7", &cookie, Value::Null).await }
        };
        let entry = |name: &str, state: &str| json!({ "name": name, "state": state, "online": false, "room": null });
        let _online = hub.presence(al_id);
        assert_eq!(post(&bea, "request", "Al").await.0, StatusCode::OK);
        assert_eq!(post(&al, "accept", "Bea").await.0, StatusCode::OK);
        assert_eq!(get(&bea, "/api/friends").await.2[0]["online"], true);
        let stranger = get(&bea, "/api/players/Al").await.2;

        assert_eq!(get("", "/api/players/Bea").await.2.get("blocked"), None, "a guest has no block list");
        assert_eq!(get(&al, "/api/players/Bea").await.2["blocked"], false);
        assert_eq!(post("", "block", "Bea").await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(post(&al, "block", "Bea").await.2, json!([entry("Bea", "blocked")]), "a change answers with the new list");
        assert_eq!(get(&al, "/api/players/Bea").await.2["blocked"], true);
        assert_eq!(get(&al, "/api/friends").await.2, json!([entry("Bea", "blocked")]));
        assert_eq!(get(&bea, "/api/friends").await.2, json!([]));

        let (status, _, body) = post(&bea, "request", "Al").await;
        assert_eq!((status, body), (StatusCode::OK, json!([entry("Al", "outgoing")])));
        assert_eq!(get(&bea, "/api/friends").await.2, json!([entry("Al", "outgoing")]), "no presence, and it looks sent");
        assert_eq!(get(&al, "/api/friends").await.2, json!([entry("Bea", "blocked")]));
        // the profile tells a viewer about their own block list only
        let seen = get(&bea, "/api/players/Al").await.2;
        assert_eq!(seen["blocked"], stranger["blocked"]);
        assert_eq!(seen["blocked"], false);

        assert_eq!(post(&al, "unblock", "Bea").await.0, StatusCode::OK);
        assert_eq!(get(&al, "/api/friends").await.2, json!([]));
        assert_eq!(get(&bea, "/api/friends").await.2, json!([]));
    }

    #[tokio::test]
    async fn a_password_change_closes_the_accounts_sockets() {
        let (hub, base) = serve().await;
        let (id, cookie) = account(&hub, "Changer");
        let (evict, mut evicted) = mpsc::unbounded_channel();
        hub.add_socket(1, "192.0.2.5".parse().unwrap(), Some(id), evict);
        let body = json!({ "old": PASSWORD, "new": "another horse" });
        let (status, ..) = call(Method::POST, format!("{base}/api/account/password"), "192.0.2.6", &cookie, body).await;
        assert_eq!(status, StatusCode::OK);
        assert!(evicted.try_recv().is_ok(), "whoever holds the old password plays no longer");
    }

    #[tokio::test]
    async fn an_unread_data_download_keeps_nobody_waiting_and_is_held_to_the_share() {
        let (hub, base) = serve().await;
        let (id, cookie) = account(&hub, "Exporter");
        // large enough to count as a large answer
        for _ in 0..200 {
            hub.store().unwrap().create_notification(id, &"x".repeat(2000)).unwrap();
        }
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, cookie.parse().unwrap());
        let export = || export_account(State(hub.clone()), headers.clone());
        let status = |res: Result<Response, Fail>| res.unwrap_or_else(IntoResponse::into_response).status();
        let unread = export().await;
        assert_eq!(status(export().await), StatusCode::OK, "a reader who takes nothing holds no export slot");
        // over HTTP it is sent under the large answers' shares
        let ip = "198.51.100.50";
        // another test may hold every place for a moment
        let share = loop {
            match SENDING.take(ip.parse().unwrap(), 16 * 1024) {
                Some(share) => break share,
                None => tokio::time::sleep(Duration::from_millis(5)).await,
            }
        };
        let get = || call(Method::GET, format!("{base}/api/account/export"), ip, &cookie, Value::Null);
        assert_eq!(get().await.0, StatusCode::SERVICE_UNAVAILABLE);
        drop(share);
        assert_eq!(status(export().await), StatusCode::TOO_MANY_REQUESTS, "a few an hour");
        drop(unread);
    }

    #[tokio::test]
    async fn map_codes_being_received_are_shared_between_addresses() {
        use tokio::io::AsyncWriteExt;
        let (hub, base) = serve().await;
        let (id, cookie) = account(&hub, "Saver");
        let code = neobox_sim::MapData::default().to_code();
        let map = hub.store().unwrap().upload(id, "Map", &code, Visibility::Private, "").unwrap();
        let address = base.trim_start_matches("http://");
        let ip: IpAddr = "198.51.100.70".parse().unwrap();
        // saves whose bodies never arrive
        let mut stalled = Vec::new();
        for _ in 0..3 {
            let mut socket = tokio::net::TcpStream::connect(address).await.unwrap();
            let head = format!(
                "PATCH /api/library/{map} HTTP/1.1\r\nhost: x\r\ncookie: {cookie}\r\nx-forwarded-for: {ip}\r\n\
                 content-type: application/json\r\ncontent-length: 1000\r\n\r\n{{"
            );
            socket.write_all(head.as_bytes()).await.unwrap();
            stalled.push(socket);
        }
        let held = |n| async move {
            while RECEIVING.held_by(ip) != n {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), held(3)).await.expect("three places are taken");
        let save = |from: &'static str| {
            let (url, cookie) = (format!("{base}/api/library/{map}"), cookie.clone());
            async move { call(Method::PATCH, url, from, &cookie, json!({ "name": "Map" })).await.0 }
        };
        assert_eq!(save("198.51.100.70").await, StatusCode::SERVICE_UNAVAILABLE, "one address has its share");
        assert_eq!(save("198.51.100.71").await, StatusCode::OK, "another still saves");
        // a sender who goes away gives the place back
        drop(stalled);
        tokio::time::timeout(Duration::from_secs(5), held(0)).await.expect("the places come back");
        assert_eq!(save("198.51.100.70").await, StatusCode::OK);
    }

    #[tokio::test]
    async fn a_block_of_ipv6_addresses_shares_a_wider_number_of_attempts_and_accounts() {
        let (hub, base) = serve().await;
        let register = |ip: String, name: String, password: &str| {
            let (url, body) = (format!("{base}/api/account/register"), json!({ "name": name, "password": password }));
            async move {
                let (status, _, answer) = call(Method::POST, url, &ip, "", body).await;
                (status, answer["error"].as_str().unwrap_or_default().to_owned())
            }
        };
        // attempts that make no account count towards signing in: thirty an address a minute, 120 a /48
        for i in 0..120 {
            let ip = format!("2001:db8:11:{}::1", i / 30);
            assert_eq!(register(ip, "Short".into(), "x").await.0, StatusCode::BAD_REQUEST);
        }
        let refused = register("2001:db8:11:9::1".into(), "Short".into(), "x").await;
        assert!(refused.0 == StatusCode::TOO_MANY_REQUESTS && refused.1.starts_with("Too many attempts"), "{refused:?}");
        assert_eq!(register("2001:db8:12::1".into(), "Short".into(), "x").await.0, StatusCode::BAD_REQUEST, "the next block");
        // ten new accounts an address a day, forty a /48
        for i in 0..40 {
            let ip = format!("2001:db8:13:{}::1", i / 10);
            assert_eq!(register(ip, format!("Block{i}"), PASSWORD).await.0, StatusCode::OK);
        }
        let refused = register("2001:db8:13:9::1".into(), "Block40".into(), PASSWORD).await;
        assert!(refused.0 == StatusCode::TOO_MANY_REQUESTS && refused.1.starts_with("Too many new accounts"), "{refused:?}");
        assert_eq!(register("192.0.2.77".into(), "Neighbour".into(), PASSWORD).await.0, StatusCode::OK);
        assert!(hub.store().unwrap().find_account("Block39").unwrap().is_some());
    }

    #[tokio::test]
    async fn reports_are_limited_but_notices_of_illegal_content_keep_an_allowance_of_their_own() {
        let (hub, base) = serve().await;
        let (id, _) = account(&hub, "Uploader");
        let code = neobox_sim::MapData::default().to_code();
        let store = hub.store().unwrap();
        let map = store.upload(id, "Map", &code, Visibility::Public, "").unwrap();
        let rev = store.get(map, None, true, Pass::Id).unwrap().map.rev;
        store.moderate(map, rev, neobox_store::Verdict::Approve).unwrap();
        let report = |ip: String, category: &str| {
            let body = json!({ "kind": "map", "map": map, "reason": "x", "category": category });
            let url = format!("{base}/api/report");
            async move { call(Method::POST, url, &ip, "", body).await.0 }
        };
        // ten an hour from an address, forty from a /48
        for i in 0..40 {
            assert_eq!(report(format!("2001:db8:21:{}::1", i / 10), "spam").await, StatusCode::NO_CONTENT);
        }
        assert_eq!(report("2001:db8:21:9::1".into(), "spam").await, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(report("2001:db8:22::1".into(), "spam").await, StatusCode::NO_CONTENT, "the next block");
        let ip = "198.51.100.50";
        for _ in 0..10 {
            assert_eq!(report(ip.into(), "spam").await, StatusCode::NO_CONTENT);
        }
        assert_eq!(report(ip.into(), "spam").await, StatusCode::TOO_MANY_REQUESTS);
        for _ in 0..3 {
            assert_eq!(report(ip.into(), "illegal").await, StatusCode::NO_CONTENT);
        }
        assert_eq!(report(ip.into(), "illegal").await, StatusCode::TOO_MANY_REQUESTS, "the spare one is small");
        // once others have used up what guests may send in all
        let taken = std::iter::from_fn(|| REPORTS.take(true).then_some(())).count();
        let other = "198.51.100.51";
        let (spam, notice) = (report(other.into(), "spam").await, report(other.into(), "illegal").await);
        for _ in 0..taken {
            REPORTS.forgive(true);
        }
        assert_eq!((spam, notice), (StatusCode::TOO_MANY_REQUESTS, StatusCode::NO_CONTENT));
    }

    #[test]
    fn shares_hold_so_many_of_one_address_and_so_many_in_all() {
        let shares = Shares::new(5, 3);
        let ip = |n: u8| IpAddr::from([192, 0, 2, n]);
        let first = shares.take(ip(1), 2).unwrap();
        let mut second = shares.take(ip(1), 1).unwrap();
        assert!(shares.take(ip(1), 1).is_none(), "one address has its share");
        assert!(!second.grow(1), "nor does what it holds grow past it");
        assert_eq!(shares.held_by(ip(1)), 3, "a refusal counts nothing");
        let _other = shares.take(ip(2), 2).unwrap();
        assert!(shares.take(ip(3), 1).is_none(), "all places are taken");
        drop(first);
        assert!(shares.take(ip(1), 2).is_some());
        assert!(Shares::new(5, 3).take(ip(1), 4).is_some(), "one large thing still goes out");
    }

    #[test]
    fn guests_cannot_use_up_the_room_kept_for_signed_in_players() {
        let room = ServerWide::new();
        let taken = |guest: bool| (0..400).take_while(|_| room.take(guest)).count();
        assert_eq!(taken(true), 200);
        assert_eq!(taken(false), 100);
        room.forgive(false);
        assert!(room.take(false));
    }
}
