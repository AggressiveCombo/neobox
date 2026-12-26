//! Shared server state: configuration, room registry, connection stats.

use crate::api::{Held, Shares};
use crate::award::HourlyStats;
use crate::room::{RoomCmd, RoomSummary};
use crate::rtc::RtcHub;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::hash::Hash;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use neobox_store::{limit_key, wide_key, MatchStats, Store, WIDE_ALLOWANCE};
use crate::backend::{Backend, Remote};
use tokio::sync::{mpsc, Semaphore, SemaphorePermit};

#[derive(Clone, Debug)]
pub struct Config {
    /// Address to listen on (put a TLS reverse proxy such as Caddy in front).
    pub bind: String,
    /// Built web client (`dist-server/client`, built from `client/dist`).
    pub static_dir: PathBuf,
    /// Built-in maps (`maps/*.json` compact map JSON or `*.txt` map codes).
    pub maps_dir: PathBuf,
    /// SQLite file for accounts, friends, the map library and preferences; its directory is created.
    pub data: PathBuf,
    /// Admin password; the admin interface is disabled when empty.
    pub admin_password: String,
    pub max_rooms: usize,
    pub max_players: u8,
    pub max_conns_per_ip: usize,
    /// Honour `X-Forwarded-For` / `X-Forwarded-Host` / `X-Forwarded-Proto`, but only
    /// from a peer that is a trusted proxy (see `trusted_proxies`). Off by default.
    pub trust_proxy: bool,
    /// Peers whose forwarded headers are believed when `trust_proxy` is on, besides
    /// loopback (`NEOBOX_TRUSTED_PROXIES`, comma separated IPs).
    pub trusted_proxies: Vec<IpAddr>,
    pub default_tick_hz: f64,
    /// UDP addresses for WebRTC data channels, of which the server takes the first free one; none disables them.
    pub rtc_bind: Vec<SocketAddr>,
    /// Address browsers reach `rtc_bind` at (the server's public IP).
    pub rtc_public: Option<SocketAddr>,
    /// MaxMind-format city database for distances and flags (`NEOBOX_GEOIP`); `None`: off.
    pub geoip: Option<PathBuf>,
    /// This server's region name shown in the room list (`NEOBOX_REGION`; empty: single server).
    pub region: String,
    /// This server's ISO 3166-1 alpha-2 country code (`NEOBOX_COUNTRY`; optional override).
    pub country: Option<String>,
    /// This server's latitude and longitude (`NEOBOX_LOCATION`, `"lat,lon"`).
    pub location: Option<(f64, f64)>,
    /// Base URL browsers reach this server at (`NEOBOX_PUBLIC_URL`, e.g. `https://eu.example.org`).
    pub public_url: String,
    /// Base URL of the main server (`NEOBOX_MAIN`). Set only on regional game
    /// nodes; without it this server is the main server.
    pub main_url: Option<String>,
    /// Shared secret of the main server and its game nodes (`NEOBOX_CLUSTER_SECRET`;
    /// empty on the main server: no nodes accepted).
    pub cluster_secret: String,
    /// Origins besides this server's own that may use its game socket and API
    /// (`NEOBOX_ALLOWED_ORIGINS`, comma separated). The public and main URLs are always included.
    pub allowed_origins: Vec<String>,
    /// The build this server runs: the client build's `build-id.txt` in the static dir. A client on another build
    /// is refused (see `close::OUTDATED`); `None` (no file, as in tests and dev runs): no check.
    pub build_id: Option<String>,
    /// Base URL for the Hitbox.io map search proxy (`NEOBOX_HITBOX_URL`; defaults to `https://hitbox.io`, empty disables).
    pub hitbox_url: String,
    /// Where the versions of this server that run side by side keep their sockets (`NEOBOX_RUN_DIR`; see
    /// [`crate::handover`]); `None`: one version on the TCP address `bind`.
    pub run_dir: Option<PathBuf>,
    /// The directory of the version that is to run (`NEOBOX_CURRENT`): a server of another build does not start.
    pub current: Option<PathBuf>,
}

/// The addresses `NEOBOX_RTC_BIND` stands for: `ip:port`, or `ip:first-last` for a range of ports.
fn rtc_addresses(text: &str) -> Option<Vec<SocketAddr>> {
    let (first, last) = match text.rsplit_once('-') {
        Some((first, last)) => (first.parse::<SocketAddr>().ok()?, last.parse().ok()?),
        None => text.parse().map(|a: SocketAddr| (a, a.port())).ok()?,
    };
    let all: Vec<SocketAddr> = (first.port()..=last).map(|port| SocketAddr::new(first.ip(), port)).collect();
    (!all.is_empty()).then_some(all)
}

/// Origins that may open the game socket and post to this server: the
/// configured list plus the public and main URLs (lowercase, no trailing slash).
fn allowed_origins(list: &str, public_url: &str, main_url: Option<&str>) -> Vec<String> {
    list.split(',')
        .chain([public_url, main_url.unwrap_or("")])
        .map(|o| o.trim().trim_end_matches('/').to_ascii_lowercase())
        .filter(|o| !o.is_empty())
        .collect()
}

/// The proxy addresses listed in `NEOBOX_TRUSTED_PROXIES`. Entries that are not IP addresses are logged and skipped.
fn trusted_proxies(list: &str) -> Vec<IpAddr> {
    list.split(',')
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .filter_map(|e| match e.parse() {
            Ok(ip) => Some(ip),
            Err(_) => {
                tracing::warn!("NEOBOX_TRUSTED_PROXIES entry {e} is not an IP address; ignored");
                None
            }
        })
        .collect()
}

/// The build id the client build in `static_dir` was made with (its `build-id.txt`). `None` when the file is absent.
pub fn read_build_id(static_dir: &std::path::Path) -> Option<String> {
    let id = std::fs::read_to_string(static_dir.join("build-id.txt")).ok()?;
    let id = id.trim().to_string();
    (!id.is_empty()).then_some(id)
}

impl Config {
    pub fn from_env() -> Config {
        let var = |k: &str, d: &str| std::env::var(k).unwrap_or_else(|_| d.to_string());
        let public_url = var("NEOBOX_PUBLIC_URL", "").trim().trim_end_matches('/').to_string();
        let dir = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
        let main_url = std::env::var("NEOBOX_MAIN").ok().map(|v| v.trim().trim_end_matches('/').to_string()).filter(|v| !v.is_empty());
        let allowed_origins = allowed_origins(&var("NEOBOX_ALLOWED_ORIGINS", ""), &public_url, main_url.as_deref());
        let static_dir = PathBuf::from(var("NEOBOX_STATIC", "client"));
        let build_id = read_build_id(&static_dir);
        Config {
            bind: var("NEOBOX_BIND", "127.0.0.1:8080"),
            static_dir,
            maps_dir: var("NEOBOX_MAPS", "maps").into(),
            data: var("NEOBOX_DATA", "data/neobox.db").into(),
            admin_password: var("NEOBOX_ADMIN_PASSWORD", ""),
            max_rooms: var("NEOBOX_MAX_ROOMS", "200").parse().unwrap_or(200),
            max_players: var("NEOBOX_MAX_PLAYERS", "32").parse().unwrap_or(32).clamp(1, 64),
            // a household or a school shares one address; `room::MAX_ROOMS_PER_IP` and the message budgets bound abuse
            max_conns_per_ip: var("NEOBOX_MAX_CONNS_PER_IP", "32").parse().unwrap_or(32),
            trust_proxy: var("NEOBOX_TRUST_PROXY", "false") == "true",
            trusted_proxies: trusted_proxies(&var("NEOBOX_TRUSTED_PROXIES", "")),
            default_tick_hz: 30.0,
            rtc_bind: match var("NEOBOX_RTC_BIND", "0.0.0.0:3478").as_str() {
                "off" | "" => Vec::new(),
                v => rtc_addresses(v).unwrap_or_else(|| {
                    tracing::warn!("NEOBOX_RTC_BIND={v} is not ip:port or ip:first-last; WebRTC is off");
                    Vec::new()
                }),
            },
            rtc_public: std::env::var("NEOBOX_RTC_PUBLIC").ok().and_then(|v| match v.parse() {
                Ok(addr) => Some(addr),
                Err(_) => {
                    tracing::warn!("NEOBOX_RTC_PUBLIC={v} is not ip:port; the public address is detected");
                    None
                }
            }),
            geoip: std::env::var("NEOBOX_GEOIP").ok().filter(|v| !v.is_empty()).map(PathBuf::from),
            region: var("NEOBOX_REGION", "").trim().to_string(),
            country: std::env::var("NEOBOX_COUNTRY")
                .ok()
                .map(|v| v.trim().to_ascii_uppercase())
                .filter(|v| v.len() == 2 && v.bytes().all(|b| b.is_ascii_alphabetic())),
            location: std::env::var("NEOBOX_LOCATION").ok().and_then(|v| crate::geo::parse_location(&v)),
            public_url,
            main_url,
            cluster_secret: var("NEOBOX_CLUSTER_SECRET", ""),
            allowed_origins,
            build_id,
            hitbox_url: var("NEOBOX_HITBOX_URL", "https://hitbox.io").trim().trim_end_matches('/').to_string(),
            run_dir: dir("NEOBOX_RUN_DIR"),
            current: dir("NEOBOX_CURRENT"),
        }
    }
}

/// Message to a connection's writer.
#[derive(Debug)]
pub enum Out {
    Text(String),
    /// A binary frame that may go over the WebRTC data channel when the client has one.
    Binary(Vec<u8>),
    /// A binary frame that always goes over the WebSocket: liveness answers, which the client
    /// reads on the socket it pinged on, so they must not travel the unreliable channel.
    WsBinary(Vec<u8>),
    /// The data channel stopped delivering: close it and tell the client, which falls back to the WebSocket and
    /// offers a new one later.
    DropUdp,
    Close(Close),
}

impl Out {
    /// Payload bytes waiting for the writer.
    pub fn bytes(&self) -> usize {
        match self {
            Out::Text(t) => t.len(),
            Out::Binary(b) | Out::WsBinary(b) => b.len(),
            Out::DropUdp | Out::Close(_) => 0,
        }
    }

    /// Memory it takes in the queue: the payload and its place there, which is more than a small payload.
    fn held(&self) -> usize {
        self.bytes() + 64
    }
}

/// Memory that may wait for one connection's writer; past this the client is not reading and is dropped.
const MAX_QUEUED: usize = 16 * 1024 * 1024;
/// Memory that may wait for all writers together. Past this, whoever has more than [`FAIR_QUEUED`] waiting is dropped.
const MAX_ALL_QUEUED: usize = 256 * 1024 * 1024;
const FAIR_QUEUED: usize = 1024 * 1024;
static ALL_QUEUED: AtomicUsize = AtomicUsize::new(0);

/// How a connection is closed: a WebSocket close code and the reason the
/// client reads (machine-readable; the client picks its message from it).
#[derive(Debug, Clone, Copy)]
pub struct Close {
    pub code: u16,
    pub reason: &'static str,
}

pub mod close {
    use super::Close;
    /// WebSocket close codes (RFC 6455 and the IANA registry).
    mod close_code {
        pub const AWAY: u16 = 1001;
        pub const POLICY: u16 = 1008;
        pub const SIZE: u16 = 1009;
        pub const AGAIN: u16 = 1013;
    }
    /// Another socket took over this player's seat.
    pub const REPLACED: Close = Close { code: close_code::POLICY, reason: "replaced" };
    /// Removed by the room's host (kick) or a ban.
    pub const KICKED: Close = Close { code: close_code::POLICY, reason: "kicked" };
    pub const BANNED: Close = Close { code: close_code::POLICY, reason: "banned" };
    /// The address holds as many connections as it may.
    pub const TOO_MANY: Close = Close { code: close_code::POLICY, reason: "too_many" };
    /// Sat idle past the room's limit.
    pub const IDLE: Close = Close { code: close_code::POLICY, reason: "idle" };
    /// Sent too many messages per second.
    pub const FLOOD: Close = Close { code: close_code::POLICY, reason: "flood" };
    /// Sent nothing for too long, not even a pong: the network is gone or the client is frozen.
    pub const SILENT: Close = Close { code: close_code::POLICY, reason: "silent" };
    /// A message exceeded the size limit.
    pub const TOO_BIG: Close = Close { code: close_code::SIZE, reason: "too_big" };
    /// Too much of other large messages is on its way to take this one in (see `wire`): the client comes back.
    pub const BUSY: Close = Close { code: close_code::AGAIN, reason: "busy" };
    /// The server is restarting.
    pub const SHUTDOWN: Close = Close { code: close_code::AWAY, reason: "shutdown" };
    /// The client runs another build than this server (see `Config::build_id`).
    pub const OUTDATED: Close = Close { code: close_code::POLICY, reason: "outdated" };
}

/// Live per-connection statistics.
#[derive(Default, Debug)]
pub struct ConnStats {
    pub bytes_in: AtomicU64,
    pub bytes_out: AtomicU64,
    pub msgs_in: AtomicU64,
    pub msgs_out: AtomicU64,
    pub rtt_ms: AtomicU32,
    /// Binary frames travel over the WebRTC data channel.
    pub udp: AtomicBool,
    /// Memory handed to the writer and not yet taken by it: a client that stops reading lets it pile up.
    queued: AtomicUsize,
}

impl Drop for ConnStats {
    fn drop(&mut self) {
        // the queue goes with the connection
        ALL_QUEUED.fetch_sub(*self.queued.get_mut(), Ordering::Relaxed);
    }
}

impl ConnStats {
    pub fn rtt(&self) -> u32 {
        self.rtt_ms.load(Ordering::Relaxed)
    }

    /// Counts `o` in and hands it to the connection's writer `out`.
    pub fn send(&self, out: &mpsc::UnboundedSender<Out>, o: Out) {
        let n = o.bytes();
        self.bytes_out.fetch_add(n as u64, Ordering::Relaxed);
        self.msgs_out.fetch_add(1, Ordering::Relaxed);
        self.queued.fetch_add(o.held(), Ordering::Relaxed);
        ALL_QUEUED.fetch_add(o.held(), Ordering::Relaxed);
        let _ = out.send(o);
    }

    /// The writer took `o` from the queue.
    pub fn taken(&self, o: &Out) {
        self.queued.fetch_sub(o.held(), Ordering::Relaxed);
        ALL_QUEUED.fetch_sub(o.held(), Ordering::Relaxed);
    }

    /// Whether so much waits for the writer that the connection has to go.
    pub fn backed_up(&self) -> bool {
        let queued = self.queued.load(Ordering::Relaxed);
        queued > MAX_QUEUED || (queued > FAIR_QUEUED && ALL_QUEUED.load(Ordering::Relaxed) > MAX_ALL_QUEUED)
    }
}

/// Everything a room needs to talk to a connection.
#[derive(Clone, Debug)]
pub struct ConnInfo {
    pub name: String,
    pub out: mpsc::UnboundedSender<Out>,
    pub stats: Arc<ConnStats>,
    pub ip: IpAddr,
    pub connected: Instant,
    /// The signed-in account of this connection (`None` for guests).
    pub account: Option<AccountRef>,
    /// Appearance colour the player chose (`None`: the room assigns one).
    pub color: Option<u32>,
    /// The account's XP as the ticket or main server gave it (`None`: guest or unknown).
    pub xp: Option<u64>,
    /// The browser behind the connection (`None`: its client sent no key).
    pub browser: Option<BrowserKey>,
}

/// What a room knows a browser by: the digest of the random key the browser keeps (`hello.key`). The key itself is
/// not kept, and neither is logged or sent to anyone.
pub type BrowserKey = u128;

/// The digest of `key`, which the client writes as 32 hex digits (128 random bits); anything else counts as no key.
pub fn browser_key(key: &str) -> Option<BrowserKey> {
    if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Sha256::digest(key).first_chunk().map(|head| u128::from_be_bytes(*head))
}

/// A signed-in account as rooms see it.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct AccountRef {
    pub id: i64,
    /// Account name (also the player name while signed in).
    pub name: String,
}

impl ConnInfo {
    pub fn send(&self, o: Out) {
        self.stats.send(&self.out, o);
    }
}

#[derive(Clone)]
pub struct RoomHandle {
    pub tx: mpsc::UnboundedSender<RoomCmd>,
    pub summary: Arc<Mutex<RoomSummary>>,
    /// The address that opened the room: each may hold only so many.
    pub owner: IpAddr,
}

/// Whom an eviction removes: a suspended or deleted account, or a banned address.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Evict {
    Account(i64),
    Ip(IpAddr),
}

impl Evict {
    pub fn matches(&self, ip: IpAddr, account: Option<i64>) -> bool {
        match *self {
            Evict::Account(id) => account == Some(id),
            Evict::Ip(banned) => limit_key(ip) == limit_key(banned),
        }
    }
}

/// An address of the server's own machine or network. It can stand for any number of players, so seats and opponents
/// are not counted by it.
pub fn local_address(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(a) => a.is_loopback() || a.is_private() || a.is_link_local(),
        IpAddr::V6(a) => a.is_loopback() || a.is_unique_local() || a.is_unicast_link_local(),
    }
}

/// How long an eviction is remembered for sockets that were on their way in: far longer than an upgrade's checks take.
const EVICTION_MEMORY: Duration = Duration::from_secs(60);

/// An open game socket, as eviction finds it.
struct Socket {
    ip: IpAddr,
    account: Option<i64>,
    /// Tells the socket's task to close, with what to tell the player.
    evict: mpsc::UnboundedSender<Option<String>>,
}

/// The decodes of maps players send.
struct Decodes {
    /// One at a time: a small code grows to many times its size while it is parsed.
    turn: Semaphore,
    /// Those that run or wait, 8 in all and 3 of one address, so that no address keeps everyone else out. Each holds its
    /// code, up to 2 MB.
    queue: Shares,
}

static DECODES: Decodes = Decodes::new();
/// The server's own decodes (rotation, map review) take turns apart from the players', so nobody's maps hold them up.
static OWN_DECODE: Semaphore = Semaphore::const_new(1);

/// What a player hears when too many maps are waiting.
pub const BUSY: &str = "The server is busy. Try again in a moment.";
/// What a player hears past [`Hub::joins`].
pub const TOO_MANY_JOINS: &str = "Too many joins from your network. Wait a minute, then try again.";

/// A turn to decode a map a player sent. Move it to the blocking thread that decodes, so a dropped request does not
/// let the next decode start early.
pub struct DecodeTurn {
    _turn: SemaphorePermit<'static>,
    _place: Held<'static>,
}

impl Decodes {
    const fn new() -> Decodes {
        Decodes { turn: Semaphore::const_new(1), queue: Shares::new(8, 3) }
    }

    async fn turn_for(&'static self, ip: IpAddr) -> Option<DecodeTurn> {
        let place = if local_address(ip) { self.queue.take_any(1) } else { self.queue.take(limit_key(ip), 1) }?;
        let turn = self.turn.acquire().await.expect("the semaphore is never closed");
        Some(DecodeTurn { _turn: turn, _place: place })
    }
}

/// Waits for a turn to decode a map a player at `ip` sent; `None` at once when too many wait already, of everyone or of
/// that address. A local address (see [`local_address`]) has no share of its own.
pub async fn decode_turn_for(ip: IpAddr) -> Option<DecodeTurn> {
    DECODES.turn_for(ip).await
}

/// Runs `f`, the decode of a map a player at `ip` sent, on a blocking thread in its turn. The error says why it did not
/// run.
pub async fn decoding<T: Send + 'static>(ip: IpAddr, f: impl FnOnce() -> T + Send + 'static) -> Result<T, &'static str> {
    let turn = decode_turn_for(ip).await.ok_or(BUSY)?;
    let run = tokio::task::spawn_blocking(move || {
        let _turn = turn;
        f()
    });
    run.await.map_err(|_| "it could not be read")
}

/// Runs `f`, a map decode of the server's own, on a blocking thread once no other of them runs. `None` if it panicked.
pub async fn decoding_own<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let turn = OWN_DECODE.acquire().await.expect("the semaphore is never closed");
    tokio::task::spawn_blocking(move || {
        let _turn = turn;
        f()
    })
    .await
    .ok()
}

/// Share of a processor core one address's matches may use for long. The heaviest public map takes about a tenth of one.
/// All of one [`wide_key`] block get [`WIDE_ALLOWANCE`] times that together.
const LOAD_SHARE: f64 = 0.5;
/// The same while all matches together use more than [`ALL_SHARE`] of every core: a few addresses at the full share
/// would hold up everyone else's matches.
const CROWDED_SHARE: f64 = 0.15;
const ALL_SHARE: f64 = 0.7;
/// Computing time past its share, in microseconds, after which a match is stopped. One slow tick is a hiccup; seconds
/// of them mean the map cannot run in real time or crowds out everyone else's matches.
const LOAD_LIMIT_US: f64 = 3e6;
/// Seconds over which what a match computed fades, where the server looks for its heaviest one.
const HEAT_SPAN: f64 = 3.0;
/// A match that has not ticked for this long is not running.
const HEAT_STALE: Duration = Duration::from_secs(2);

/// The computing time of one address's matches, or of all: a bucket that drains at a share of real time.
pub struct Load {
    us: f64,
    at: Instant,
}

impl Load {
    pub fn new() -> Load {
        Load { us: 0.0, at: Instant::now() }
    }

    /// Adds a tick that took `us` microseconds and ended at `now` to a bucket that drains at `share` of real time.
    /// True, leaving it half full, when that was too much.
    fn add(&mut self, us: f64, now: Instant, share: f64) -> bool {
        self.us = self.left(now, share) + us;
        self.at = now;
        let over = self.us > LOAD_LIMIT_US;
        if over {
            self.us = LOAD_LIMIT_US / 2.0;
        }
        over
    }

    /// Adds what another process on this machine computed. It fills the bucket at most to its brim: whether that is too
    /// much shows at the next tick here, which is the one that can stop a match.
    fn add_foreign(&mut self, us: f64, now: Instant, share: f64) {
        self.us = (self.left(now, share) + us).min(LOAD_LIMIT_US);
        self.at = now;
    }

    fn left(&self, now: Instant, share: f64) -> f64 {
        (self.us - now.saturating_duration_since(self.at).as_secs_f64() * 1e6 * share).max(0.0)
    }
}

/// What one custom room's match computed lately.
struct Heat {
    us: f64,
    at: Instant,
    /// Picked to make way for the others: its next tick stops it.
    out: bool,
}

impl Heat {
    fn new() -> Heat {
        Heat { us: 0.0, at: Instant::now(), out: false }
    }

    fn left(&self, now: Instant) -> f64 {
        self.us * (-now.saturating_duration_since(self.at).as_secs_f64() / HEAT_SPAN).exp()
    }

    fn add(&mut self, us: f64, now: Instant) {
        self.us = self.left(now) + us;
        self.at = now;
    }
}

/// What a room's ticks count against (see [`Hub::too_heavy`]).
pub struct Meter {
    /// The computing time of the address that opened the room (a quick-play room counts its own).
    own: Arc<Mutex<Load>>,
    /// That of the address's [`wide_key`] block.
    wide: Option<Arc<Mutex<Load>>>,
    /// What this room alone computed lately. `None` for quick play: its maps are the server's own and it is never
    /// stopped to make room for others.
    heat: Option<Arc<Mutex<Heat>>>,
}

impl Meter {
    /// A quick-play room's.
    pub fn quick() -> Meter {
        Meter { own: Arc::new(Mutex::new(Load::new())), wide: None, heat: None }
    }

    /// A match starts: what the one before computed does not count towards picking this one.
    pub fn restart(&self) {
        if let Some(heat) = &self.heat {
            *heat.lock().unwrap() = Heat::new();
        }
    }
}

/// Why a match has to stop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// Its address, or that address's wider block, is past its share of the processor.
    TooComplex,
    /// All matches together are past theirs, and this custom one computed the most.
    ServerFull,
}

/// A built-in map shipped with the server.
#[derive(Clone, Debug)]
pub struct BuiltinMap {
    pub name: String,
    pub code: String,
}

/// Characters of a room code (see `Hub::new_code`).
pub const ROOM_CODE_CHARS: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

pub struct Hub {
    pub cfg: Config,
    pub maps: Vec<BuiltinMap>,
    pub rooms: Mutex<HashMap<String, RoomHandle>>,
    pub next_conn: AtomicU64,
    pub started: Instant,
    /// Open sockets, whoever holds them: what the limits count.
    pub conns: AtomicUsize,
    /// Sockets that have said hello: the players online. A page opens its socket before the click it is for.
    pub greeted: AtomicUsize,
    pub ip_conns: Mutex<HashMap<IpAddr, usize>>,
    pub admin_sessions: Mutex<HashMap<String, Instant>>,
    /// Admin sign-in attempts per IP.
    pub admin_login: IpLimiter,
    /// Per IP: registrations, and password attempts that did not turn out right.
    pub account_login: IpLimiter,
    /// Map uploads per account.
    pub uploads: Limiter<i64>,
    /// Report submissions per address.
    pub reports: IpLimiter,
    /// Bug reports and suggestions per address.
    pub feedback: Limiter<IpAddr>,
    /// Counted plays per library map and address, so reopening rooms cannot farm a map's play count.
    pub plays: Limiter<(i64, IpAddr)>,
    /// Matches stopped as too heavy, per address that opened the room.
    pub heavy: IpLimiter,
    /// The hour's ceiling on each account's profile numbers (see [`Hub::record_stats`]).
    pub hourly: HourlyStats,
    /// Joins of rooms per address (a reconnect to one's own seat is not counted): far above a school class behind one
    /// address, far below what joining in a loop or guessing room codes needs.
    pub joins: Limiter<IpAddr>,
    /// Computing time per address that opened a room (`false`) and per wider block (`true`), and of all matches (see
    /// [`Load`]).
    loads: Mutex<HashMap<(bool, IpAddr), Arc<Mutex<Load>>>>,
    all_load: Mutex<Load>,
    /// Microseconds all matches here have computed since the start.
    pub busy_us: AtomicU64,
    /// What each custom room computed lately (see [`Meter`]).
    heats: Mutex<Vec<Weak<Mutex<Heat>>>>,
    cores: f64,
    /// Open game sockets by connection id.
    sockets: Mutex<HashMap<u64, Socket>>,
    /// The evictions of the last [`EVICTION_MEMORY`], oldest first: a socket on its way in is held to them too.
    evictions: Mutex<VecDeque<(Instant, Evict, Option<String>)>>,
    /// Admin dashboard summary counts, reused for a few seconds (see `admin::admin_counts`).
    pub counts: Mutex<Option<(Instant, neobox_store::AdminCounts)>>,
    /// Signed-in accounts with an open WebSocket, with the number of sockets.
    pub online: Mutex<HashMap<i64, usize>>,
    /// Regional game nodes that beat at this (main) server, by public URL, and older versions of it, by build.
    pub nodes: Mutex<HashMap<String, crate::cluster::NodeInfo>>,
    /// The build of the version that took over from this one, once there is one (see [`crate::handover`]).
    pub retired: tokio::sync::watch::Sender<Option<String>>,
    /// Wakes the heartbeat early: a room was created or closed.
    pub beat: tokio::sync::Notify,
    pub backend: Backend,
    pub rtc: Option<RtcHub>,
    pub geo: crate::geo::Geo,
    /// Fixed quick-play rotation (`maps/rotation/maps2.json`).
    pub rotation: crate::rotation::Rotation,
    /// The full rotation as last built (see `rotation::current`).
    pub rotation_cache: tokio::sync::Mutex<Option<(Instant, Arc<crate::rotation::Rotation>)>>,
    /// Set to true when the server shuts down: each connection sends a close frame.
    pub shutdown: tokio::sync::watch::Sender<bool>,
}

impl Hub {
    pub fn new(
        cfg: Config,
        maps: Vec<BuiltinMap>,
        rotation: crate::rotation::Rotation,
        rtc: Option<RtcHub>,
        store: Option<Store>,
    ) -> Arc<Hub> {
        let cfg_geoip = cfg.geoip.clone();
        let backend = match (&cfg.main_url, store) {
            (Some(main), _) => Backend::Remote(Remote::new(main.clone(), cfg.cluster_secret.clone())),
            (None, Some(store)) => Backend::Local(Arc::new(store)),
            (None, None) => panic!("the main server needs a store"),
        };
        Arc::new(Hub {
            cfg,
            maps,
            rooms: Mutex::new(HashMap::new()),
            next_conn: AtomicU64::new(1),
            started: Instant::now(),
            conns: AtomicUsize::new(0),
            greeted: AtomicUsize::new(0),
            ip_conns: Mutex::new(HashMap::new()),
            admin_sessions: Mutex::new(HashMap::new()),
            admin_login: IpLimiter::new(5, Duration::from_secs(60)),
            account_login: IpLimiter::new(30, Duration::from_secs(60)),
            uploads: Limiter::new(10, Duration::from_secs(3600)),
            reports: IpLimiter::new(10, Duration::from_secs(3600)),
            feedback: Limiter::new(12, Duration::from_secs(600)),
            plays: Limiter::new(1, Duration::from_secs(3600)),
            heavy: IpLimiter::new(3, Duration::from_secs(600)),
            hourly: HourlyStats::default(),
            joins: Limiter::new(60, Duration::from_secs(60)),
            loads: Mutex::new(HashMap::new()),
            all_load: Mutex::new(Load::new()),
            busy_us: AtomicU64::new(0),
            heats: Mutex::new(Vec::new()),
            cores: std::thread::available_parallelism().map_or(1.0, |n| n.get() as f64),
            sockets: Mutex::new(HashMap::new()),
            evictions: Mutex::new(VecDeque::new()),
            counts: Mutex::new(None),
            online: Mutex::new(HashMap::new()),
            nodes: Mutex::new(HashMap::new()),
            retired: tokio::sync::watch::channel(None).0,
            beat: tokio::sync::Notify::new(),
            backend,
            rtc,
            geo: crate::geo::Geo::open(cfg_geoip),
            rotation,
            rotation_cache: tokio::sync::Mutex::new(None),
            shutdown: tokio::sync::watch::channel(false).0,
        })
    }

    pub fn room(&self, code: &str) -> Option<RoomHandle> {
        self.rooms.lock().unwrap().get(&code.to_ascii_uppercase()).cloned()
    }

    pub fn store(&self) -> Option<&Arc<Store>> {
        self.backend.store()
    }

    /// Whether a newer version has taken over: this one only sees its rooms to their end.
    pub fn is_retired(&self) -> bool {
        self.retired.borrow().is_some()
    }

    /// Another version on this machine has computed `now` microseconds in all, `before` when it last said so.
    pub fn add_load(&self, before: Option<u64>, now: u64) {
        // the first word covers its whole life, and a smaller number a new process
        let Some(us) = before.and_then(|b| now.checked_sub(b)) else { return };
        self.all_load.lock().unwrap().add_foreign(us as f64, Instant::now(), ALL_SHARE * self.cores);
    }

    /// Lists socket `conn_id` for eviction; `evict` receives the reason. `forget_socket` removes it.
    pub fn add_socket(&self, conn_id: u64, ip: IpAddr, account: Option<i64>, evict: mpsc::UnboundedSender<Option<String>>) {
        self.sockets.lock().unwrap().insert(conn_id, Socket { ip, account, evict });
    }

    /// A hello names the account a game node's socket plays as.
    pub fn set_socket_account(&self, conn_id: u64, account: Option<i64>) {
        if let Some(s) = self.sockets.lock().unwrap().get_mut(&conn_id) {
            s.account = account;
        }
    }

    pub fn forget_socket(&self, conn_id: u64) {
        self.sockets.lock().unwrap().remove(&conn_id);
    }

    /// Closes this server's sockets of `who`, telling them `reason` (`None`: the player did it, nothing to tell),
    /// and frees the seats rooms hold for them.
    pub fn evict(&self, who: Evict, reason: Option<&str>) {
        // remembered before the listed sockets are told, so one being listed now is in one or the other
        {
            let mut past = self.evictions.lock().unwrap();
            let now = Instant::now();
            while past.front().is_some_and(|(at, ..)| now.duration_since(*at) > EVICTION_MEMORY) {
                past.pop_front();
            }
            past.push_back((now, who, reason.map(str::to_string)));
        }
        for s in self.sockets.lock().unwrap().values().filter(|s| who.matches(s.ip, s.account)) {
            let _ = s.evict.send(reason.map(str::to_string));
        }
        for room in self.rooms.lock().unwrap().values() {
            let _ = room.tx.send(RoomCmd::Evict(who));
        }
    }

    /// Adds one finished game to a signed-in player's profile, as far as its hour still takes (see [`HourlyStats`]).
    /// A game node's own count is checked again by the main server.
    pub async fn record_stats(&self, account: i64, stats: MatchStats) -> Result<(), String> {
        let Some(stats) = self.hourly.fit(account, &stats, Instant::now()) else { return Ok(()) };
        self.backend.record_stats(account, stats).await
    }

    /// The reason of an eviction made since `arrived` that takes in `ip` and `account`, if there was one. A socket
    /// asks once it is listed: what was made while it was being checked and upgraded found nothing to close.
    pub fn evicted_since(&self, arrived: Instant, ip: IpAddr, account: Option<i64>) -> Option<Option<String>> {
        let past = self.evictions.lock().unwrap();
        let mut since = past.iter().rev().take_while(|(at, ..)| *at >= arrived);
        since.find(|(_, who, _)| who.matches(ip, account)).map(|(.., reason)| reason.clone())
    }

    /// ISO 3166-1 alpha-2 country code of this server's region (explicit `NEOBOX_COUNTRY`, inferred from
    /// `NEOBOX_REGION`, or looked up from `NEOBOX_RTC_PUBLIC`).
    pub fn server_country(&self) -> Option<String> {
        self.cfg
            .country
            .clone()
            .or_else(|| crate::geo::region_country(&self.cfg.region))
            .or_else(|| self.cfg.rtc_public.and_then(|a| self.geo.country(a.ip())))
    }

    pub fn summaries(&self) -> Vec<RoomSummary> {
        let rooms: Vec<RoomHandle> = self.rooms.lock().unwrap().values().cloned().collect();
        let mut v: Vec<RoomSummary> = rooms.iter().map(|r| r.summary.lock().unwrap().clone()).collect();
        v.sort_by(|a, b| a.created_ms.cmp(&b.created_ms));
        v
    }

    /// The meter of a custom room opened from `owner`. The computing time of the address and of its wider block
    /// outlives the room: closing a room does not reset it.
    pub fn meter(&self, owner: IpAddr) -> Meter {
        let heat = Arc::new(Mutex::new(Heat::new()));
        self.heats.lock().unwrap().push(Arc::downgrade(&heat));
        let mut loads = self.loads.lock().unwrap();
        let mut load = |wide, key| loads.entry((wide, key)).or_insert_with(|| Arc::new(Mutex::new(Load::new()))).clone();
        Meter { own: load(false, owner), wide: wide_key(owner).map(|w| load(true, w)), heat: Some(heat) }
    }

    /// Counts a tick that took `us` microseconds and ended at `now`; `Some` when its match has to stop.
    pub fn too_heavy(&self, meter: &Meter, us: f64, now: Instant) -> Option<Stop> {
        self.busy_us.fetch_add(us as u64, Ordering::Relaxed);
        if let Some(heat) = &meter.heat {
            heat.lock().unwrap().add(us, now);
        }
        let (over, crowded) = {
            let mut all = self.all_load.lock().unwrap();
            // past the limit it stays half full, which still reads as crowded
            let over = all.add(us, now, ALL_SHARE * self.cores);
            (over, all.us >= LOAD_LIMIT_US / 2.0)
        };
        // shares alone do not hold when enough addresses each keep within theirs
        if over {
            self.pick_heaviest(now);
        }
        let share = if crowded { CROWDED_SHARE } else { LOAD_SHARE };
        let own = meter.own.lock().unwrap().add(us, now, share);
        let wide = meter.wide.as_ref().is_some_and(|w| w.lock().unwrap().add(us, now, share * WIDE_ALLOWANCE as f64));
        if own || wide {
            return Some(Stop::TooComplex);
        }
        meter.heat.as_ref().filter(|h| h.lock().unwrap().out).map(|_| Stop::ServerFull)
    }

    /// Picks the running custom match that computed the most lately, to stop at its next tick. Quick play has no
    /// [`Heat`]: the server chose its maps.
    fn pick_heaviest(&self, now: Instant) {
        let running = |heat: Arc<Mutex<Heat>>| {
            let h = heat.lock().unwrap();
            let us = (!h.out && now.saturating_duration_since(h.at) < HEAT_STALE).then(|| h.left(now))?;
            drop(h);
            Some((us, heat))
        };
        let heaviest = self.heats.lock().unwrap().iter().filter_map(Weak::upgrade).filter_map(running).max_by(|a, b| a.0.total_cmp(&b.0));
        if let Some((_, heat)) = heaviest {
            heat.lock().unwrap().out = true;
        }
    }

    /// Forgets the loads of addresses without a room once they have drained, the heat of closed rooms, and the joins
    /// that no longer count.
    pub fn prune_loads(&self) {
        self.joins.prune();
        let now = Instant::now();
        self.loads.lock().unwrap().retain(|_, load| Arc::strong_count(load) > 1 || load.lock().unwrap().left(now, LOAD_SHARE) > 0.0);
        self.heats.lock().unwrap().retain(|heat| heat.strong_count() > 0);
    }

    /// A fresh 6-character room code.
    pub fn new_code(&self) -> String {
        use rand::RngExt;
        let rooms = self.rooms.lock().unwrap();
        loop {
            let mut r = rand::rng();
            let code: String = (0..6).map(|_| ROOM_CODE_CHARS[r.random_range(0..ROOM_CODE_CHARS.len())] as char).collect();
            if crate::share::is_code(&code)
                && !rooms.contains_key(&code)
                && !self.nodes.lock().unwrap().values().any(|n| n.rooms.iter().any(|r| r.code == code))
            {
                return code;
            }
        }
    }

    /// Count a socket among the players online while the returned guard lives.
    pub fn greet(self: &Arc<Self>) -> Greeted {
        self.greeted.fetch_add(1, Ordering::Relaxed);
        Greeted { hub: self.clone() }
    }

    /// Mark an account online while the returned guard lives.
    pub fn presence(self: &Arc<Self>, id: i64) -> Presence {
        *self.online.lock().unwrap().entry(id).or_insert(0) += 1;
        Presence { hub: self.clone(), id }
    }

    pub fn is_online(&self, id: i64) -> bool {
        self.online.lock().unwrap().contains_key(&id)
    }
}

/// Keeps a socket that has said hello among the players online.
pub struct Greeted {
    hub: Arc<Hub>,
}

impl Drop for Greeted {
    fn drop(&mut self) {
        self.hub.greeted.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Keeps an account online while one of its WebSockets that has said hello is open.
pub struct Presence {
    hub: Arc<Hub>,
    id: i64,
}

impl Drop for Presence {
    fn drop(&mut self) {
        let mut online = self.hub.online.lock().unwrap();
        if let Some(n) = online.get_mut(&self.id) {
            *n -= 1;
            if *n == 0 {
                online.remove(&self.id);
            }
        }
    }
}

/// Sliding-window attempt counter: at most `max` attempts per key in `window`.
pub struct Limiter<K> {
    window: Duration,
    max: usize,
    hits: Mutex<HashMap<K, Vec<Instant>>>,
}

impl<K: Hash + Eq> Limiter<K> {
    pub fn new(max: usize, window: Duration) -> Limiter<K> {
        Limiter { window, max, hits: Mutex::new(HashMap::new()) }
    }

    /// Record an attempt. False when the key is already at its limit (the
    /// refused attempt is not recorded).
    pub fn allow(&self, key: K) -> bool {
        let now = Instant::now();
        let mut hits = self.hits.lock().unwrap();
        let list = hits.entry(key).or_default();
        list.retain(|t| now.duration_since(*t) < self.window);
        if list.len() >= self.max {
            return false;
        }
        list.push(now);
        true
    }

    /// Whether `key` is at its limit, without recording an attempt.
    pub fn full(&self, key: &K) -> bool {
        let now = Instant::now();
        let hits = self.hits.lock().unwrap();
        hits.get(key).is_some_and(|list| list.iter().filter(|t| now.duration_since(**t) < self.window).count() >= self.max)
    }

    /// Take back the latest attempt recorded for `key`: it turned out not to count.
    pub fn forgive(&self, key: &K) {
        if let Some(list) = self.hits.lock().unwrap().get_mut(key) {
            list.pop();
        }
    }

    /// Forget keys with no attempt inside the window.
    pub fn prune(&self) {
        let now = Instant::now();
        self.hits.lock().unwrap().retain(|_, list| {
            list.retain(|t| now.duration_since(*t) < self.window);
            !list.is_empty()
        });
    }
}

/// A [`Limiter`] by address: `max` attempts in `window` for each [`limit_key`], and [`WIDE_ALLOWANCE`] times as many
/// for all of one [`wide_key`] block together.
pub struct IpLimiter {
    own: Limiter<IpAddr>,
    wide: Limiter<IpAddr>,
}

impl IpLimiter {
    pub fn new(max: usize, window: Duration) -> IpLimiter {
        IpLimiter { own: Limiter::new(max, window), wide: Limiter::new(max * WIDE_ALLOWANCE, window) }
    }

    /// Record an attempt from `ip`. False when either allowance is used up (the refused attempt is not recorded).
    pub fn allow(&self, ip: IpAddr) -> bool {
        let own = limit_key(ip);
        if !self.own.allow(own) {
            return false;
        }
        let allowed = wide_key(ip).is_none_or(|wide| self.wide.allow(wide));
        if !allowed {
            self.own.forgive(&own);
        }
        allowed
    }

    /// Whether `ip` is at either limit, without recording an attempt.
    pub fn full(&self, ip: IpAddr) -> bool {
        self.own.full(&limit_key(ip)) || wide_key(ip).is_some_and(|wide| self.wide.full(&wide))
    }

    /// Take back the latest attempt recorded for `ip`.
    pub fn forgive(&self, ip: IpAddr) {
        self.own.forgive(&limit_key(ip));
        if let Some(wide) = wide_key(ip) {
            self.wide.forgive(&wide);
        }
    }

    /// Forget addresses with no attempt inside the window.
    pub fn prune(&self) {
        self.own.prune();
        self.wide.prune();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webrtc_takes_one_port_or_a_range() {
        let ports = |text: &str| rtc_addresses(text).map(|all| all.iter().map(|a| a.port()).collect::<Vec<_>>());
        assert_eq!(ports("0.0.0.0:3478"), Some(vec![3478]));
        assert_eq!(ports("0.0.0.0:3478-3481"), Some(vec![3478, 3479, 3480, 3481]));
        assert_eq!(ports("[::]:3478-3479"), Some(vec![3478, 3479]));
        for wrong in ["3478", "0.0.0.0", "0.0.0.0:3480-3478", "0.0.0.0:3478-", "0.0.0.0:3478-x"] {
            assert_eq!(ports(wrong), None, "{wrong}");
        }
    }

    /// Whether ticks of `us[i % len]` microseconds at 30 a second stop the match within a minute.
    fn stopped(us: &[f64]) -> bool {
        let start = Instant::now();
        let mut load = Load::new();
        (0..1800).any(|i| load.add(us[i % us.len()], start + Duration::from_secs_f64(i as f64 / 30.0), LOAD_SHARE))
    }

    /// A hub on `cores` processor cores.
    fn hub_of(cores: f64) -> Arc<Hub> {
        let store = Store::open_in_memory().unwrap();
        let mut hub = Hub::new(Config::from_env(), Vec::new(), crate::rotation::Rotation::default(), None, Some(store));
        Arc::get_mut(&mut hub).unwrap().cores = cores;
        hub
    }

    /// Feeds each meter a tick of `us[i]` microseconds 30 times a second for a minute, a stopped one no more. The stops
    /// in order, each with the meter's place.
    fn minute(hub: &Hub, meters: &[Meter], us: &[f64]) -> Vec<(usize, Stop)> {
        let start = Instant::now();
        let mut running = vec![true; meters.len()];
        let mut stops = Vec::new();
        for tick in 0..1800 {
            let now = start + Duration::from_secs_f64(tick as f64 / 30.0);
            for (i, meter) in meters.iter().enumerate() {
                if running[i] {
                    if let Some(stop) = hub.too_heavy(meter, us[i], now) {
                        running[i] = false;
                        stops.push((i, stop));
                    }
                }
            }
        }
        stops
    }

    #[test]
    fn a_crowded_server_stops_the_matches_that_crowd_it() {
        let hub = hub_of(4.0);
        // on every core three addresses at 40% of one, each within its own share, and one light match
        let meters: Vec<_> = (0..13).map(|i| hub.meter(IpAddr::from([192, 0, 2, i]))).collect();
        let mut us = vec![13_300.0; 12];
        us.push(1_000.0);
        let stops = minute(&hub, &meters, &us);
        assert!(stops.len() >= 6, "4.8 cores of 4 is far past what everyone may use: {stops:?}");
        assert!(stops.iter().all(|&(i, _)| i != 12), "the light match was stopped: {stops:?}");
    }

    #[test]
    fn the_addresses_of_one_ipv6_block_share_a_wider_load() {
        // 40% of a core each, within an address's own half, on a server far from crowded
        let stops = |ips: &[String]| {
            let hub = hub_of(64.0);
            let meters: Vec<_> = ips.iter().map(|ip| hub.meter(limit_key(ip.parse().unwrap()))).collect();
            minute(&hub, &meters, &vec![13_300.0; ips.len()])
        };
        let addresses = |n: u32, address: fn(u32) -> String| (0..n).map(address).collect::<Vec<_>>();
        let one_block = stops(&addresses(8, |i| format!("2001:db8:1:{i}::1")));
        assert!(one_block.len() >= 3 && one_block.iter().all(|s| s.1 == Stop::TooComplex), "3.2 cores of its 2: {one_block:?}");
        assert_eq!(stops(&addresses(4, |i| format!("2001:db8:1:{i}::1"))), [], "four households of one block");
        assert_eq!(stops(&addresses(8, |i| format!("2001:db8:{i}::1"))), [], "eight blocks");
        assert_eq!(stops(&addresses(8, |i| format!("192.0.2.{i}"))), [], "IPv4 neighbours");
    }

    #[test]
    fn a_full_server_stops_its_heaviest_custom_match_and_never_quick_play() {
        // all matches together may use 1.4 of the two cores; every address keeps within the crowded share of 0.15
        let hub = hub_of(2.0);
        let mut meters: Vec<_> = (0..11).map(|i| hub.meter(IpAddr::from([192, 0, 2, i]))).collect();
        meters.push(Meter::quick());
        let mut us = vec![4_300.0; 11];
        us[3] = 4_700.0;
        us.push(4_950.0);
        let stops = minute(&hub, &meters, &us);
        assert_eq!(stops.first(), Some(&(3, Stop::ServerFull)), "{stops:?}");
        assert!(stops.iter().all(|&(i, stop)| i < 11 && stop == Stop::ServerFull), "{stops:?}");
        // the same custom matches on a server they fit in: nothing stops
        let hub = hub_of(2.2);
        let meters: Vec<_> = (0..11).map(|i| hub.meter(IpAddr::from([192, 0, 2, i]))).collect();
        assert_eq!(minute(&hub, &meters, &us[..11]), []);
    }

    #[tokio::test]
    async fn an_accounts_hour_takes_only_so_many_games_and_kills() {
        let hub = hub_of(1.0);
        let store = hub.store().unwrap();
        let id = store.register("Keen", "correct horse").unwrap().id;
        let stats = || store.profile("Keen").unwrap().unwrap().stats;
        // a keen hour, a game every half minute with ten kills, is kept whole
        let game = MatchStats { games: 1, wins: 1, rounds_won: 2, kills: 10, deaths: 5, play_seconds: 30 };
        for _ in 0..120 {
            hub.record_stats(id, game).await.unwrap();
        }
        let keen = MatchStats { games: 120, wins: 120, rounds_won: 240, kills: 1200, deaths: 600, play_seconds: 3600 };
        assert_eq!(stats(), keen);
        // staged games stop at the ceiling
        for _ in 0..200 {
            hub.record_stats(id, game).await.unwrap();
        }
        assert_eq!(stats(), MatchStats { games: 180, wins: 180, rounds_won: 360, kills: 1500, deaths: 900, play_seconds: 5400 });
        // and the next hour has room again
        let next = Instant::now() + Duration::from_secs(3601);
        assert_eq!(hub.hourly.fit(id, &game, next), Some(game));
    }

    #[test]
    fn a_wider_block_has_an_allowance_of_its_own() {
        let limiter = IpLimiter::new(3, Duration::from_secs(60));
        let address = |block: u32, i: u32| format!("2001:db8:{block}:{i}::1").parse::<IpAddr>().unwrap();
        let taken = (0..20).flat_map(|i| [address(1, i); 3]).filter(|ip| limiter.allow(*ip)).count();
        assert_eq!(taken, 12, "four times one address's, for all of a /48");
        assert!(limiter.full(address(1, 99)) && limiter.allow(address(2, 0)), "the next block is its own");
        assert_eq!((0..30).filter(|i| limiter.allow(IpAddr::from([192, 0, 2, *i]))).count(), 30, "IPv4 neighbours");
    }

    #[test]
    fn a_match_that_takes_most_of_a_core_is_stopped() {
        assert!(!stopped(&[5_000.0]), "a heavy map that leaves room for others");
        assert!(stopped(&[30_000.0]), "just under real time, all the time");
        assert!(stopped(&[200_000.0, 1_000.0]), "a light tick after each heavy one");
        let mut hiccup = vec![1_000.0; 1800];
        hiccup[50] = 2_000_000.0;
        assert!(!stopped(&hiccup), "one long stall of the machine");
    }

    #[test]
    fn tiny_messages_nobody_reads_count_for_what_they_take() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let stats = ConnStats::default();
        for _ in 0..300_000 {
            stats.send(&tx, Out::Binary(vec![0; 6]));
        }
        assert!(stats.backed_up(), "1.8 MB of payload, ten times that in memory");
    }

    // one test for both: the places are one set for the whole process
    #[tokio::test]
    async fn maps_past_the_queue_are_refused_at_once() {
        use std::task::{Context, Poll, Waker};
        // not the server's, which the tests beside this one decode their maps with
        static DECODES: Decodes = Decodes::new();
        let address = |n: u8| IpAddr::from([192, 0, 2, n]);
        {
            // polled once, a turn has its place or has been refused, without any waiting
            let mut cx = Context::from_waker(Waker::noop());
            let mut mine: Vec<_> = (0..4).map(|_| Box::pin(DECODES.turn_for(address(91)))).collect();
            let asked: Vec<_> = mine.iter_mut().map(|turn| turn.as_mut().poll(&mut cx)).collect();
            assert!(matches!(asked[3], Poll::Ready(None)), "a fourth of one address is refused");
            assert!(asked[..3].iter().all(|turn| !matches!(turn, Poll::Ready(None))));
            let mut theirs = Box::pin(DECODES.turn_for(address(92)));
            assert!(!matches!(theirs.as_mut().poll(&mut cx), Poll::Ready(None)), "another address is still let in");
        }
        let ip = address(90);
        let local = "127.0.0.1".parse().unwrap();
        let mut turns = vec![DECODES.turn_for(local).await.unwrap()];
        let waiting: Vec<_> = (0..7).map(|_| tokio::spawn(DECODES.turn_for(local))).collect();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(DECODES.turn_for(ip).await.is_none());
        turns.clear();
        for w in waiting {
            assert!(w.await.unwrap().is_some());
        }
        assert!(DECODES.turn_for(ip).await.is_some());
    }
}
