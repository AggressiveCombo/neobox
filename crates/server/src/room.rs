//! A room: lobby (players, teams, chat, host settings, map) and, while a
//! match runs, the authoritative input timeline ticking at the room's rate.

use crate::api::{Held, Shares};
use crate::hub::{
    close, local_address, AccountRef, BrowserKey, BuiltinMap, ConnInfo, Evict, Hub, Limiter, Meter, Out, RoomHandle, Stop, BUSY, TOO_MANY_JOINS,
};
use crate::{award, clips, emoji, moderation, qa_events, youtube};
use base64::Engine;
use neobox_net::*;
use neobox_sim::settings::mode;
use neobox_sim::start::Outcome;
use neobox_sim::state::Round;
use neobox_sim::{GameSettings, MapData, State};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};
use tracing::{error, info, warn};
use crate::backend::{MapAction, MapCommandBody, RecordBody};
use neobox_store::{limit_key, Pass, ReportChat, ReportedMap, ReportedPlayer, RoomMap, XpGrant, MAX_REPORT_CHAT};

/// Longest map code accepted from clients (characters).
pub const MAX_MAP_CODE: usize = 2 * 1024 * 1024;
/// Longest room password (characters).
pub const MAX_PASSWORD_LEN: usize = 64;
/// Confirmed ticks kept for resending.
const HISTORY: usize = 256;
/// Clients further behind than this get a snapshot instead of batches.
const MAX_CATCHUP: u32 = 90;
/// Least time between two snapshots to one player: each encodes and compresses the whole state.
const SNAPSHOT_GAP: Duration = Duration::from_millis(500);
/// A client confirms every tick, so a data channel that confirms nothing for this long has lost several in a row: the
/// socket carries the ticks as well from then on.
const UDP_QUIET: Duration = Duration::from_millis(120);
/// How long the socket goes on carrying them after the channel was last quiet.
const UDP_BOTH: Duration = Duration::from_secs(2);
/// A client that sends both ways and has this many frames in a row (a second of them) come over the socket alone has a data
/// channel that stopped delivering.
const UDP_DEAD: u32 = 30;
/// Nothing confirmed on either way for this long: the page starts over on the socket. It may only be loading the map.
const UDP_SILENT: Duration = Duration::from_secs(4);
/// A player whose connection dropped unexpectedly keeps their slot this long.
const LOST_LIMIT: Duration = Duration::from_secs(60);
/// Reports on one player within this window count towards an auto-mute.
const REPORT_WINDOW: Duration = Duration::from_secs(10 * 60);
/// Distinct reporters that mute a player (see `count_report`).
const REPORTS_TO_MUTE: usize = 3;
/// A reporter counts once they have been in the room this long: a seat taken just to report counts for nothing.
const REPORTER_SEATED: Duration = Duration::from_secs(2 * 60);
/// How long a mute from reports lasts.
const AUTO_MUTE: Duration = Duration::from_secs(10 * 60);
/// Most seats one address holds in a quick-play room, held ones included: a few addresses could otherwise fill every room.
const QUICK_SEATS_PER_IP: usize = 4;
/// Most lost seats a custom room holds for one address among those dropped within [`SHORT_STAY`] of being taken: joining
/// and pulling the plug. Live seats and longer stays are not counted: a class behind one address plays.
const HELD_PER_IP: usize = 2;
const SHORT_STAY: Duration = Duration::from_secs(60);
/// Wrong room passwords a minute from one address.
const GUESSES_PER_IP: usize = 10;

/// A page left during a match (`conn::LEAVE_CODE`) keeps the slot briefly so F5 reloads resume, without leaving a
/// closed tab stuck on "Reconnecting" for a minute.
const LEAVING_LIMIT: Duration = Duration::from_secs(5);
/// A host whose connection has been gone this long hands the role to a connected player until they are back.
const HOST_AWAY: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 15 });
/// Maps of players' own a room keeps on offer to the host (each up to [`MAX_MAP_CODE`]); the oldest goes first.
const MAX_OFFERS: usize = 4;
/// Bytes of the maps all rooms hold on offer, 128 MiB in all and 16 MiB of those offered from one address.
static OFFERED: Shares = Shares::new(128 << 20, 16 << 20);
/// Countdown between the host's start and the match (two or more players).
const START_DELAY: Duration = Duration::from_secs(1);
/// Least time between two match starts while others are in the room: each start sends every one of them the whole map.
const RESTART_GAP: Duration = Duration::from_secs(3);
/// The longest a page that keeps asking for snapshots waits for one. Under [`UDP_SILENT`]: it gets nothing while it
/// waits.
const RESYNC_GAP_MAX: Duration = Duration::from_secs(3);
/// Without a snapshot it asked for this long, a page's next one comes as soon as the first.
const RESYNC_CALM: Duration = Duration::from_secs(30);
/// Least time between two team changes a player makes during a match.
const TEAM_GAP: Duration = Duration::from_secs(5);
/// The same in Lives teams, where joining again brings new lives. A player who leaves such a match and comes back
/// watches until this much time has passed.
const LIVES_TEAM_GAP: Duration = Duration::from_secs(30);
/// Quick-play players who change no input and say nothing this long are removed.
const IDLE_LIMIT: Duration = Duration::from_secs(120);
/// Minimum elapsed match duration before an unfinished match counts as a map play.
const PLAY_MIN_ELAPSED: Duration = Duration::from_secs(10);
/// The lobby state goes to everyone at most this often; the newest one always does.
const ROOM_GAP: Duration = Duration::from_millis(100);
/// Typing signals relayed per player at most this often.
const TYPING_GAP: Duration = Duration::from_millis(800);
/// The quick-play rotation awards experience when the game-over countdown
/// reaches this tick (the original's countdown-finished check).
const QUICK_AWARD_TICK: f64 = 10.0;
/// Ticks run at 30 per second in the original, whatever rate the room simulates at.
const RECORD_TICKS_PER_SECOND: f64 = 30.0;
/// Appearance colours (the original's FFA palette) for players who have not picked one. Each joiner takes the first
/// one no current player uses, so colours stay distinct in a room until more than six players are in it.
const DEFAULT_COLORS: [u32; 6] = [0xf9fc91, 0x33658a, 0xe34a6f, 0x3acf60, 0xbc56d5, 0xeea210];
const HELP: &str = "Commands: /join <ffa|red|blue|spec>, /settings, /upvote, /downvote, /fav, /unfav, /record";
/// The second `/help` line, for the host.
const HOST_HELP: &str = "Host commands: /start, /end, /mode <name>, /set <key> <value>, /reset, /lock, /unlock, \
    /team <name> <ffa|red|blue|spec>, /host <name>, /kick <name>, /ban <name>, /unban <name>, /mute <name>, \
    /unmute <name>, /play <youtube>, /pause, /resume, /stop";
const HOST_HINT: &str = "You are the host. Type /help for the host commands.";
/// Every command word, for the typo hint.
const COMMANDS: [&str; 26] = [
    "help", "settings", "set", "reset", "mode", "start", "end", "lock", "unlock", "kick", "ban", "unban", "mute",
    "unmute", "host", "team", "join", "play", "pause", "resume", "stop", "upvote", "downvote", "fav", "unfav", "record",
];
/// What `/mode` takes, by mode number.
const MODE_NAMES: [&str; 7] = ["kills", "lives", "rounds", "teamrounds", "endlessteams", "livesteams", "endless"];
/// Longest `/set` key or value (bytes); every real one is far shorter.
const MAX_SETTING_LEN: usize = 64;

/// Why somebody stays out of a room: the error's code and its text.
pub type Refusal = (String, String);
/// (player id, resume token) on success.
type JoinReply = Result<(u32, String), Refusal>;

/// Whoever wants to enter a room, as its rules of entry see them.
#[derive(Serialize, Deserialize)]
pub struct Caller {
    name: String,
    ip: IpAddr,
    account: Option<AccountRef>,
    browser: Option<BrowserKey>,
}

impl From<&ConnInfo> for Caller {
    fn from(conn: &ConnInfo) -> Caller {
        Caller { name: conn.name.clone(), ip: conn.ip, account: conn.account.clone(), browser: conn.browser }
    }
}

/// Whether `ip` holds every seat one address may hold in a quick-play room with seats at `seats`.
pub fn quick_seats_taken(seats: impl Iterator<Item = IpAddr>, ip: IpAddr) -> bool {
    !local_address(ip) && seats.filter(|s| limit_key(*s) == limit_key(ip)).count() >= QUICK_SEATS_PER_IP
}

pub enum RoomCmd {
    /// `resume`: the token of an earlier slot, which gives that slot back.
    Join { conn: ConnInfo, password: Option<String>, resume: Option<String>, reply: oneshot::Sender<JoinReply> },
    /// Whether `who` would get in, joining like that. Nobody enters by it.
    Ask { who: Caller, password: Option<String>, resume: Option<String>, reply: oneshot::Sender<Result<(), Refusal>> },
    /// The connection left on purpose. `out` identifies the connection, so a
    /// stale command from a replaced connection changes nothing.
    Leave { player: u32, out: mpsc::UnboundedSender<Out> },
    /// The connection dropped or closed: its slot is held for a reconnect (`leaving` = the page was left on purpose).
    Lost { player: u32, out: mpsc::UnboundedSender<Out>, leaving: bool },
    /// Chat or a game command. `out` identifies the connection; a stale one changes nothing (see `Leave`).
    Msg { player: u32, msg: ClientMsg, out: mpsc::UnboundedSender<Out> },
    /// `udp`: it came over the data channel.
    Frame { player: u32, frame: ClientFrame, udp: bool, out: mpsc::UnboundedSender<Out> },
    Admin(AdminCmd),
    View { reply: oneshot::Sender<Option<(Vec<u8>, bool)>> },
    /// What a report keeps of the room; `player` is the one reported, `reporter` who filed it.
    Evidence { player: Option<u32>, reporter: Option<Voter>, reply: oneshot::Sender<Evidence> },
    /// The title of a suggested video arrived (fetched off the room task).
    Suggested { from: u32, name: String, video: String, title: String },
    /// The title of the jukebox video arrived.
    JukeboxTitle { video: String, title: String },
    /// A map a player suggested was looked up (`result`: as anyone may see it).
    MapSuggested { from: u32, name: String, result: Result<RoomMap, String> },
    /// A player's own map was read (`result`: its code, if it decodes).
    MapOffered { from: u32, name: String, title: String, result: Result<String, String> },
    /// A clip `player` recorded was saved, or why it was not.
    ClipSaved { player: u32, result: Result<(), String> },
    /// An award's store answer arrived.
    XpGranted { player: u32, award: PendingAward, result: Result<XpGrant, String> },
    /// A map vote or favourite change was applied; `done` is the notice on success.
    MapCommandDone { player: u32, done: &'static str, refresh: bool, result: Result<(), String> },
    /// The current map's library entry was reloaded.
    MapMetaLoaded { result: Result<RoomMap, String> },
    /// A map the host asked for arrived from the library, decoded. `pick`: the `map_pick` it answers.
    LibraryMapLoaded { player: u32, pick: u64, result: Result<(RoomMap, State), String> },
    /// A finish time was saved for a signed-in player (`result`: whether it is their new best).
    RecordSaved { name: String, ticks: i64, result: Result<bool, String> },
    /// Free the seats of an evicted account or address.
    Evict(Evict),
    /// The room table is full and this room has been quiet long: close it (see `conn::room_for`).
    MakeWay,
    /// Sent right behind a large message, and dropped once the room has come that far: the memory it counted for is free
    /// again (see `conn::TO_ROOMS`).
    Taken(Held<'static>),
    #[cfg(test)]
    Panic,
}

/// An award waiting for the store's answer.
pub struct PendingAward {
    pub placement: i32,
    pub quick: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum AdminCmd {
    Close,
    Kick { player: u32, ban: bool },
    EndMatch,
    SetTickRate { hz: f64 },
    Say { text: String },
    SetHost { player: u32 },
    SetMaxPlayers { max: u8 },
    SetTeam { player: u32, team: u8 },
    /// Lift a ban by the banned player's name.
    Unban { name: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct PlayerSummary {
    pub id: u32,
    pub name: String,
    pub team: u8,
    pub host: bool,
    pub ping_ms: u32,
    pub ip: String,
    pub bytes_in_per_s: u64,
    pub bytes_out_per_s: u64,
    pub margin_ticks: f64,
    /// "udp" (WebRTC data channel) or "ws"
    pub transport: String,
    pub input_mask: u8,
    /// False while the slot is held for a reconnect.
    pub connected: bool,
    pub connected_s: u64,
    pub in_match: bool,
    /// Signed-in account id (`None` for guests).
    pub account: Option<i64>,
    /// Player appearance colour (0xRRGGBB).
    #[serde(default)]
    pub color: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct RoomSummary {
    pub code: String,
    pub name: String,
    pub password: bool,
    pub public: bool,
    pub max_players: u8,
    pub players: Vec<PlayerSummary>,
    pub in_match: bool,
    pub tick: u32,
    pub tick_hz: f64,
    pub map_name: String,
    /// The current map's id in the library, when it comes from there.
    #[serde(default)]
    pub map_id: Option<i64>,
    pub game_mode: i32,
    pub step_avg_us: f64,
    pub step_max_us: f64,
    pub created_ms: u64,
    pub match_seconds: f64,
    pub bytes_in_per_s: u64,
    pub bytes_out_per_s: u64,
    pub settings: Option<GameSettings>,
    pub round: Option<serde_json::Value>,
    /// Names of banned players.
    pub bans: Vec<String>,
    /// Queue of a quick-play room.
    pub quick: Option<String>,
    /// The jukebox video, if any.
    pub jukebox: Option<JukeboxInfo>,
    /// Country of the host's address (ISO alpha-2), when geolocation knows it.
    pub host_country: Option<String>,
    /// Recent room chat lines for admin inspection.
    #[serde(default)]
    pub recent_chat: Vec<ReportChat>,
    /// The last match, chat line or join: a custom room quiet for long may close to make place (see `conn::room_for`).
    #[serde(skip)]
    pub active: Option<Instant>,
}

/// A banned player: the name listed in the room and the keys that block
/// them (see [`conn_keys`]).
#[derive(Clone, Debug)]
struct Ban {
    name: String,
    keys: Vec<String>,
}

enum Link {
    Live(ConnInfo),
    /// Connection dropped at `at`; the slot waits up to `limit` for a resume.
    Lost { at: Instant, limit: Duration },
}

/// What a chat line is throttled by: the player, its address and its account.
/// Sockets of one player share all three, so extra tabs add no budget.
#[derive(Clone, Copy, Hash, PartialEq, Eq)]
enum ChatKey {
    Player(u32),
    Address(IpAddr),
    Account(i64),
    /// The "joined" and "left" lines of an address.
    Arrivals(IpAddr),
}

/// Tokens of one [`ChatKey`]: 3 lines at once, then one line every 3 seconds.
#[derive(Clone, Copy)]
struct ChatBucket {
    tokens: f64,
    at: Instant,
}

const CHAT_BURST: f64 = 3.0;
const CHAT_REFILL_SECS: f64 = 3.0;

impl ChatKey {
    /// Lines at once, and seconds for each further one.
    fn limits(self) -> (f64, f64) {
        match self {
            // a household or a school shares one address: room for several people talking
            ChatKey::Address(_) | ChatKey::Arrivals(_) => (3.0 * CHAT_BURST, CHAT_REFILL_SECS / 3.0),
            ChatKey::Player(_) | ChatKey::Account(_) => (CHAT_BURST, CHAT_REFILL_SECS),
        }
    }
}

impl ChatBucket {
    fn tokens_at(&self, key: ChatKey, now: Instant) -> f64 {
        let (burst, refill) = key.limits();
        (self.tokens + now.duration_since(self.at).as_secs_f64() / refill).min(burst)
    }
}

/// Spends one token from each bucket in `keys`. False, spending nothing, when one of them is empty.
fn spend_chat(buckets: &mut HashMap<ChatKey, ChatBucket>, keys: &[ChatKey], now: Instant) -> bool {
    let held: Vec<f64> = keys.iter().map(|k| buckets.get(k).map_or(k.limits().0, |b| b.tokens_at(*k, now))).collect();
    if held.iter().any(|t| *t < 1.0) {
        return false;
    }
    if buckets.len() > 256 {
        // a bucket that has refilled is the same as no bucket
        buckets.retain(|k, b| b.tokens_at(*k, now) < k.limits().0);
    }
    for (key, tokens) in keys.iter().zip(held) {
        buckets.insert(*key, ChatBucket { tokens: tokens - 1.0, at: now });
    }
    true
}

struct RPlayer {
    id: u32,
    name: String,
    account: Option<AccountRef>,
    /// Account experience (`None` for guests).
    xp: Option<u64>,
    ip: IpAddr,
    /// The browser that holds the seat, when its client sent a key.
    browser: Option<BrowserKey>,
    token: String,
    link: Link,
    team: u8,
    in_match: bool,
    /// Appearance colour (0xRRGGBB).
    color: u32,
    /// In the map editor.
    editing: bool,
    /// Last input change or chat line (quick-play idle check).
    active: Instant,
    /// Last relayed typing signal.
    typing_at: Option<Instant>,
    /// next tick the client needs (its confirmed tick)
    ack: u32,
    /// When `ack` last advanced; `None` until the client confirms its first tick since `ack_from`.
    acked_at: Option<Instant>,
    /// When this player was last started from a known tick (match start, join or snapshot).
    ack_from: Instant,
    /// Newest tick sent over the WebSocket since then (it arrives, in order). Ticks sent over the data channel may be
    /// lost, so they never count.
    ws_sent: Option<u32>,
    /// Input frames that came over the WebSocket since the last one over the data channel.
    socket_alone: u32,
    /// The data channel was quiet lately: until then ticks go out both ways.
    both_until: Option<Instant>,
    /// The client sent an input frame since its last snapshot. A frozen page sends none, and gets no second snapshot.
    heard: bool,
    /// A snapshot owed for another reason than lagging; it goes out once [`SNAPSHOT_GAP`] allows.
    wanted: Option<Wanted>,
    snapshot_at: Option<Instant>,
    /// Snapshots sent because the page asked, each within [`RESYNC_CALM`] of the one before, and when the last went.
    resyncs: u32,
    resynced_at: Option<Instant>,
    margin16: i32,
    /// The client frame number `margin16` was measured from.
    margin_frame: u32,
    last_bytes: (u64, u64),
    rate: (u64, u64),
    /// The best (map, ticks) already announced for this player; a finish counts only when it beats it.
    record_seen: Option<(i64, i64)>,
    /// When this player last changed team themselves during a match, or left it (see [`LIVES_TEAM_GAP`]).
    team_changed: Option<Instant>,
    /// Muted by the host or by reports: chat lines and typing signals are refused.
    muted: bool,
    /// A map they proposed from the editor is being read.
    offering: bool,
    /// When they took the seat.
    joined: Instant,
    /// The name they joined with, when another seat had it and they were given a numbered one.
    asked: Option<String>,
}

impl RPlayer {
    /// The name their page joins with.
    fn asked(&self) -> &str {
        self.asked.as_deref().unwrap_or(&self.name)
    }

    /// Whether this is a guest's seat of the browser `browser`, taken under `name`: what gives a guest their seat
    /// back without its token. Without a key there is only the token.
    fn is_guest_of(&self, browser: Option<BrowserKey>, name: &str) -> bool {
        self.account.is_none() && browser.is_some() && self.browser == browser && self.asked() == name
    }

    /// What a ban, a mute and the Lives teams wait know this player by (see [`conn_keys`]).
    fn keys(&self) -> Vec<String> {
        conn_keys(&self.ip, self.account.as_ref(), self.browser)
    }

    fn live(&self) -> Option<&ConnInfo> {
        match &self.link {
            Link::Live(c) => Some(c),
            Link::Lost { .. } => None,
        }
    }

    /// Sends to the player's connection; nothing while the slot is held.
    fn send(&self, o: Out) {
        if let Some(c) = self.live() {
            c.send(o);
        }
    }

    fn text(&self, m: &ServerMsg) {
        self.send(Out::Text(json(m)));
    }

    /// Whether a snapshot asked for at `now` is another in a row.
    fn resyncing(&self, now: Instant) -> bool {
        self.resynced_at.is_some_and(|at| now.duration_since(at) < RESYNC_CALM)
    }

    /// How long after the last snapshot one the page asks for waits: the usual gap, twice as long for each it was given
    /// in a row.
    fn resync_gap(&self, now: Instant) -> Duration {
        if !self.resyncing(now) {
            return SNAPSHOT_GAP;
        }
        (SNAPSHOT_GAP * (1 << self.resyncs.min(3))).min(RESYNC_GAP_MAX)
    }

    /// The client continues from `tick`: at a match start, or after a snapshot of that tick.
    fn restart_feed(&mut self, tick: u32, now: Instant) {
        self.ack = tick;
        self.acked_at = None;
        self.ack_from = now;
        self.ws_sent = None;
        self.heard = false;
        self.wanted = None;
        // a reloaded page numbers its frames from 1 again: the old number would make its clock ignore them
        self.margin16 = 0;
        self.margin_frame = 0;
    }

    /// The data channel is open, but only the socket brings anything (the client answers on it once ticks go out both
    /// ways). ICE does not see this: after a network blip SCTP retries on a timer that doubles up to a minute. Frames
    /// are counted, not time: a page that was busy for a second sent nothing on either way, and its channel is fine.
    fn udp_stalled(&self, now: Instant) -> bool {
        self.socket_alone >= UDP_DEAD || now.duration_since(self.acked_at.unwrap_or(self.ack_from)) > UDP_SILENT
    }
}

/// Why a client needs a snapshot; the log tells a desync from a player who went to spectate and back.
enum Wanted {
    /// Its seat changed.
    Team,
    /// It asked, saying what went wrong.
    Resync(Option<String>),
}

struct Game {
    m: ServerMatch,
    /// The newest [`HISTORY`] confirmed ticks, or more: all from where a clip would start.
    history: VecDeque<TickData>,
    tape: clips::Tape,
    next_tick: Instant,
    started: Instant,
    step_total_us: f64,
    step_count: u64,
    step_max_us: f64,
    /// per-player numbers of this game, for the signed-in players' stats
    tallies: award::Tallies,
    /// the server's own record of the match, when NEOBOX_QA_EVENTS is set
    qa: Option<qa_events::EventLog>,
    /// whether this match has already been judged for a library map play
    play_counted: bool,
    /// whether finish times count (see [`standard_physics`])
    records: bool,
    /// the round as it stood when its result was decided, until the next one starts
    verdict: Option<Round>,
}

/// The room's jukebox video, which loops until the host stops it. The position
/// is kept as a base plus the time it has been playing since; the server does
/// not know the video's length, so it counts on past the end.
struct Jukebox {
    video: String,
    title: String,
    playing: bool,
    /// Seconds the song has played at `since`.
    base: f64,
    since: Instant,
    /// `JukeboxState::play`.
    play: u32,
}

impl Jukebox {
    fn position(&self) -> f64 {
        if self.playing { self.base + self.since.elapsed().as_secs_f64() } else { self.base }
    }

    fn state(&self) -> JukeboxState {
        JukeboxState {
            video: self.video.clone(),
            title: self.title.clone(),
            playing: self.playing,
            position: self.position(),
            play: self.play,
        }
    }
}

/// A map a player proposed from the editor (`ClientMsg::SuggestCode`).
struct Offer {
    id: u32,
    /// The player who proposed it: the offer goes when they do.
    from: u32,
    code: String,
    title: String,
    /// The bytes of `code` in [`OFFERED`].
    _held: Held<'static>,
}

pub struct Room {
    hub: Arc<Hub>,
    /// The room's own command channel (for work finished off the room task).
    tx: mpsc::UnboundedSender<RoomCmd>,
    code: String,
    name: String,
    password: Option<String>,
    public: bool,
    max_players: u8,
    players: Vec<RPlayer>,
    host: Option<u32>,
    /// The host who handed the role over by losing the connection (see [`HOST_AWAY`]).
    away_host: Option<u32>,
    settings: GameSettings,
    map_code: String,
    /// `map_code` decoded, so starting a match does not decode it again.
    map_state: Option<State>,
    map_name: String,
    /// The current map's library entry, when it comes from the library.
    map_meta: Option<MapMeta>,
    /// Counts the host's map picks: a library map that arrives after a newer pick is dropped.
    map_pick: u64,
    /// Maps of players' own on offer to the host, oldest first.
    offers: VecDeque<Offer>,
    next_offer: u32,
    /// Quick-play mode (`qp_N`): no host, the rotation plays by itself.
    quick: Option<String>,
    /// Maps the quick-play rotation plays, in order.
    rotation: Vec<LoadedMap>,
    /// When the start countdown ends.
    starting: Option<Instant>,
    /// When the last match started (see [`RESTART_GAP`]).
    started: Option<Instant>,
    jukebox: Option<Jukebox>,
    /// Songs the host started so far (`JukeboxState::play`).
    jukebox_plays: u32,
    tick_hz: f64,
    /// Tick rate set during a match; applied when the next match starts.
    next_tick_hz: Option<f64>,
    next_id: u32,
    locked: bool,
    bans: Vec<Ban>,
    /// Keys (`conn_keys`) of the muted players, and when a mute from reports ends (`None`: the host's, which stays). A
    /// rejoin under one of them starts muted.
    mutes: Vec<(Vec<String>, Option<Instant>)>,
    /// Keys (`conn_keys`) of the players who left the running Lives teams match, and when.
    left: Vec<(Vec<String>, Instant)>,
    game: Option<Game>,
    /// Account grants still in flight: the match's end waits for them.
    pending_xp: usize,
    /// Why the match ended, held until its experience is in.
    finishing: Option<String>,
    summary: Arc<Mutex<RoomSummary>>,
    created: u64,
    closed: bool,
    /// The last chat lines, kept for reports.
    chat_log: VecDeque<ReportChat>,
    /// Refuses a sender's third identical line within 30 seconds (see [`Room::allow_line`]).
    repeats: moderation::RepeatGuard<ChatKey>,
    /// Wrong passwords, by address.
    guesses: Limiter<IpAddr>,
    /// The last match, chat line or join (see [`RoomSummary::active`]).
    active: Instant,
    /// Reports on players in this room, for the auto-mute (see `count_report`).
    report_votes: Vec<ReportVote>,
    /// Chat budgets (see [`ChatKey`]).
    chat_buckets: HashMap<ChatKey, ChatBucket>,
    /// The lobby state changed since everyone was last sent it (see [`ROOM_GAP`]).
    room_dirty: bool,
    room_sent: Instant,
    /// The address that opened the room, and what the ticks of its matches count against.
    owner: IpAddr,
    load: Meter,
    /// The map and settings of the last match stopped as too heavy: they do not start again.
    too_heavy: Option<([u8; 32], GameSettings)>,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// What a report keeps of a room. Nodes send it to the main server as JSON.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Evidence {
    pub room_code: String,
    pub room_name: String,
    pub player: Option<ReportedPlayer>,
    pub map: ReportedMap,
    pub chat: Vec<ReportChat>,
}

/// Who filed a report: the address and the signed-in account, if any.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Voter {
    pub ip: String,
    pub account: Option<i64>,
}

impl Voter {
    /// The account, or for a guest the address: two reports count as different reporters only if both differ.
    fn who(&self) -> String {
        match self.account {
            Some(a) => format!("account:{a}"),
            None => format!("guest:{}", self.ip),
        }
    }
}

/// A report on a player in the room, kept for the auto-mute.
struct ReportVote {
    at: Instant,
    player: u32,
    voter: Voter,
}

/// Ask a room task for its evidence, with the reporter when a player is reported. `None` once the room has closed.
pub async fn gather_evidence(room: &RoomHandle, player: Option<u32>, reporter: Option<Voter>) -> Option<Evidence> {
    let (reply, rx) = oneshot::channel();
    room.tx.send(RoomCmd::Evidence { player, reporter, reply }).ok()?;
    rx.await.ok()
}

/// How many of `voters` count as different reporters: each one's address and account-or-guest must differ from every
/// counted one. Greedy, so it can undercount.
fn distinct_reporters(voters: &[&Voter]) -> usize {
    let mut kept: Vec<&Voter> = Vec::new();
    for v in voters {
        if kept.iter().all(|k| k.ip != v.ip && k.who() != v.who()) {
            kept.push(v);
        }
    }
    kept.len()
}

/// How a new room starts.
pub enum RoomSetup {
    /// A custom room: its first map and game-mode defaults (the rotation's
    /// `custom` entry, like the original's server).
    Custom { map: Option<LoadedMap>, defaults: Option<crate::rotation::ModeMeta> },
    /// A quick-play room of `mode`, playing `maps` in order.
    Quick { mode: crate::rotation::QuickMode, maps: Vec<LoadedMap> },
}

/// A map ready to play: its code and the lobby state decoded from it.
#[derive(Clone)]
pub struct LoadedMap {
    name: String,
    code: String,
    state: State,
}

/// The decoded maps of the rotation by the digest of their code: every new room needs some of them.
static LOADED: LazyLock<Mutex<HashMap<[u8; 32], State>>> = LazyLock::new(Mutex::default);
/// Most maps kept decoded. The rotation has fewer; replaced fresh maps go when this many have come together.
const MAX_LOADED: usize = 128;

/// Decodes `maps`, the server's own, off the runtime (see `hub::decoding_own`). One that does not decode is left out.
pub async fn load(maps: Vec<BuiltinMap>) -> Vec<LoadedMap> {
    let state = |m: &BuiltinMap| {
        let key = neobox_store::code_digest(&m.code);
        if let Some(state) = LOADED.lock().unwrap().get(&key) {
            return Some(state.clone());
        }
        let state = MapData::from_code(&m.code).map(|data| State::from_map(&data)).map_err(|e| warn!(map = %m.name, "map left out: {e}")).ok()?;
        let mut loaded = LOADED.lock().unwrap();
        if loaded.len() >= MAX_LOADED {
            loaded.clear();
        }
        loaded.insert(key, state.clone());
        Some(state)
    };
    let decode = move || maps.into_iter().filter_map(|m| Some(LoadedMap { state: state(&m)?, name: m.name, code: m.code })).collect();
    crate::hub::decoding_own(decode).await.unwrap_or_default()
}

/// The lobby state of map code `code`, asked for by the player at `ip`, decoded off the runtime, with the code given back.
async fn load_state(ip: IpAddr, code: String) -> Result<(String, State), String> {
    let decode = move || MapData::from_code(&code).map(|data| (code, State::from_map(&data)));
    crate::hub::decoding(ip, decode).await?.map_err(|e| e.to_string())
}

/// Whether finish times set with `s` count: besides the mode, the goal and these switches, every setting that shapes a
/// run (time scale, gravity, player size, abilities) must be the standard one.
fn standard_physics(s: &GameSettings) -> bool {
    *s == GameSettings {
        game_mode: s.game_mode,
        objective_limit: s.objective_limit,
        record_mode: s.record_mode,
        bat_enabled: s.bat_enabled,
        push_players: s.push_players,
        fighters_collide: s.fighters_collide,
        ..GameSettings::default()
    }
}

/// Create a room opened from address `owner` and start its task.
pub fn spawn(
    hub: Arc<Hub>,
    code: String,
    owner: IpAddr,
    name: String,
    password: Option<String>,
    max_players: u8,
    public: bool,
    setup: RoomSetup,
) -> RoomHandle {
    let (room, rx, handle) = build(hub, code, owner, name, password, max_players, public, setup);
    tokio::spawn(room.run(rx));
    handle
}

/// A new room, the commands it will read and the handle others send them by.
fn build(
    hub: Arc<Hub>,
    code: String,
    owner: IpAddr,
    name: String,
    password: Option<String>,
    max_players: u8,
    public: bool,
    setup: RoomSetup,
) -> (Room, mpsc::UnboundedReceiver<RoomCmd>, RoomHandle) {
    let (tx, rx) = mpsc::unbounded_channel();
    let quick = match &setup {
        RoomSetup::Quick { mode, .. } => Some(mode.id.clone()),
        RoomSetup::Custom { .. } => None,
    };
    // Filled in completely once a second; the room list (and a node's
    // "room created" heartbeat) must see whether it is public right away.
    let summary = Arc::new(Mutex::new(RoomSummary {
        code: code.clone(),
        name: name.clone(),
        public,
        password: password.is_some(),
        max_players: max_players.clamp(1, hub.cfg.max_players),
        quick: quick.clone(),
        created_ms: now_ms(),
        active: Some(Instant::now()),
        ..RoomSummary::default()
    }));
    let mut settings = GameSettings::default();
    let (map, rotation) = match setup {
        RoomSetup::Custom { map, defaults } => {
            if let Some(d) = defaults {
                settings.game_mode = d.game_mode;
                settings.objective_limit = d.limit;
            }
            (map, Vec::new())
        }
        RoomSetup::Quick { mode, mut maps } => {
            settings.game_mode = mode.meta.game_mode;
            settings.objective_limit = mode.meta.limit;
            // every quick-play room starts somewhere else in the rotation
            if !maps.is_empty() {
                let k = rand::random_range(0..maps.len());
                maps.rotate_left(k);
            }
            (maps.first().cloned(), maps)
        }
    };
    let (map_code, map_name, map_state) = match map {
        Some(m) => (m.code, m.name, Some(m.state)),
        None => Default::default(),
    };
    let load = if quick.is_some() { Meter::quick() } else { hub.meter(owner) };
    let room = Room {
        tick_hz: hub.cfg.default_tick_hz,
        hub: hub.clone(),
        tx: tx.clone(),
        code: code.clone(),
        name,
        password: password.filter(|p| !p.is_empty()),
        public,
        max_players: max_players.clamp(1, hub.cfg.max_players),
        players: Vec::new(),
        host: None,
        away_host: None,
        settings,
        map_code,
        map_state,
        map_name,
        map_meta: None,
        map_pick: 0,
        offers: VecDeque::new(),
        next_offer: 1,
        quick,
        rotation,
        starting: None,
        started: None,
        jukebox: None,
        jukebox_plays: 0,
        next_tick_hz: None,
        next_id: 0,
        locked: false,
        bans: Vec::new(),
        mutes: Vec::new(),
        left: Vec::new(),
        game: None,
        pending_xp: 0,
        finishing: None,
        summary: summary.clone(),
        created: now_ms(),
        closed: false,
        chat_log: VecDeque::new(),
        repeats: moderation::RepeatGuard::new(),
        guesses: Limiter::new(GUESSES_PER_IP, Duration::from_secs(60)),
        active: Instant::now(),
        report_votes: Vec::new(),
        chat_buckets: HashMap::new(),
        room_dirty: false,
        room_sent: Instant::now(),
        owner,
        load,
        too_heavy: None,
    };
    let handle = RoomHandle { tx, summary, owner };
    (room, rx, handle)
}

/// Keys a ban matches: the player's address, their account if signed in, and their browser if its client sent a key.
/// Mutes and the wait after leaving a Lives teams match go by the same keys.
fn conn_keys(ip: &IpAddr, account: Option<&AccountRef>, browser: Option<BrowserKey>) -> Vec<String> {
    let mut keys = vec![format!("ip:{}", limit_key(*ip))];
    if let Some(a) = account {
        keys.push(format!("acct:{}", a.id));
    }
    if let Some(b) = browser {
        keys.push(format!("browser:{b:032x}"));
    }
    keys
}

/// Compares secrets without stopping at the first differing byte.
fn ct_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// This process's part of every resume token. A token from an earlier process names a room that no longer exists.
fn boot_id() -> &'static str {
    static BOOT: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| format!("{:08x}", rand::random::<u32>()));
    &BOOT
}

fn new_token() -> String {
    format!("{}{:016x}{:016x}", boot_id(), rand::random::<u64>(), rand::random::<u64>())
}

/// True for a resume token issued by an earlier server process (the server restarted since).
pub fn is_stale_token(token: &str) -> bool {
    !token.starts_with(boot_id())
}

/// Edit distance between `a` and `b`, ignoring ASCII case.
fn distance(a: &str, b: &str) -> usize {
    let b = b.as_bytes();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, x) in a.bytes().enumerate() {
        let mut diagonal = row[0];
        row[0] = i + 1;
        for (j, y) in b.iter().enumerate() {
            let changed = diagonal + usize::from(!x.eq_ignore_ascii_case(y));
            diagonal = row[j + 1];
            row[j + 1] = changed.min(row[j] + 1).min(diagonal + 1);
        }
    }
    row[b.len()]
}

/// The word of `words` that `typed` is most likely a typo of.
fn closest<'a>(typed: &str, words: impl IntoIterator<Item = &'a str>) -> Option<&'a str> {
    let near = words.into_iter().map(|w| (distance(typed, w), w)).filter(|&(d, w)| d <= 2.min(w.len() / 2));
    near.min_by_key(|&(d, _)| d).map(|(_, w)| w)
}

/// Splits a leading player name off `text`: a quoted name, or else the
/// longest of `names` that `text` starts with, followed by a space or the end.
/// Returns the matched name and the rest of the text.
fn take_name(text: &str, names: &[&str]) -> Option<(String, String)> {
    if let Some(quoted) = text.strip_prefix('"') {
        let (name, rest) = quoted.split_once('"')?;
        let hit = names.iter().find(|n| n.eq_ignore_ascii_case(name))?;
        return Some(((*hit).to_string(), rest.trim().to_string()));
    }
    let mut best: Option<&str> = None;
    for &n in names {
        let starts = text.get(..n.len()).is_some_and(|s| s.eq_ignore_ascii_case(n));
        let ends_word = text.get(n.len()..).is_some_and(|r| r.chars().next().is_none_or(|c| c == ' '));
        if starts && ends_word && best.is_none_or(|b| n.len() > b.len()) {
            best = Some(n);
        }
    }
    best.and_then(|n| text.get(n.len()..).map(|rest| (n.to_string(), rest.trim().to_string())))
}

/// Full state for a player at the current tick (see `ServerMsg::Snapshot`). `you` is set only
/// while `playing`: a spectator has no seat in the engine, so the client must not treat it as one.
/// `state`: [`ServerMatch::snapshot`] of the current tick (encoded once, however many players need it).
fn snapshot_msg(g: &Game, id: u32, playing: bool, state: impl AsRef<[u8]>) -> ServerMsg {
    ServerMsg::Snapshot {
        start: g.m.start.clone(),
        tick: g.m.tick,
        state: base64::engine::general_purpose::STANDARD.encode(state),
        you: playing.then_some(id),
        held: g.m.held_masks(),
    }
}

/// What the room shows of a library map.
fn map_meta_of(m: &neobox_store::RoomMap) -> MapMeta {
    MapMeta {
        id: m.id,
        name: m.name.clone(),
        author: m.author.clone(),
        description: m.description.clone(),
        created: m.created,
        up: m.up,
        down: m.down,
    }
}

/// Whole seconds, rounded up, until `gap` has passed since `at`; `None` once it has.
fn seconds_left(at: Instant, gap: Duration) -> Option<u64> {
    let left = gap.checked_sub(at.elapsed()).filter(|d| !d.is_zero())?;
    Some(left.as_millis().div_ceil(1000) as u64)
}

fn seconds(n: u64) -> String {
    if n == 1 { "1 second".into() } else { format!("{n} seconds") }
}

/// The system chat line for a new personal best.
fn personal_best_line(name: &str, ticks: i64) -> String {
    format!("{name} set a personal best: {:.2}s", ticks as f64 / RECORD_TICKS_PER_SECOND)
}

/// A room that ends, by closing or by a panic in its task, leaves the list of rooms.
impl Drop for Room {
    fn drop(&mut self) {
        if std::thread::panicking() {
            error!(room = %self.code, "the room task panicked: room closed");
            for p in &self.players {
                p.send(Out::Text(json(&ServerMsg::Left)));
            }
        }
        self.hub.rooms.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.code);
        self.hub.beat.notify_one();
    }
}

impl Room {
    async fn run(mut self, mut rx: mpsc::UnboundedReceiver<RoomCmd>) {
        info!(room = %self.code, name = %self.name, "room created");
        // The first tick is a second out: an immediate tick would run before the creator's Join is handled and close the
        // room as empty (the loop ends on an empty player list after every branch).
        let mut stats = tokio::time::interval_at(tokio::time::Instant::now() + Duration::from_secs(1), Duration::from_secs(1));
        stats.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        self.update_summary();
        loop {
            let deadline = self.game.as_ref().map(|g| g.next_tick);
            let start_at = self.starting;
            let room_at = self.room_dirty.then(|| self.room_sent + ROOM_GAP);
            tokio::select! {
                cmd = rx.recv() => match cmd {
                    Some(c) => self.handle(c).await,
                    None => break,
                },
                _ = async { tokio::time::sleep_until(deadline.unwrap().into()).await }, if deadline.is_some() => {
                    self.run_ticks();
                }
                _ = async { tokio::time::sleep_until(room_at.unwrap().into()).await }, if room_at.is_some() => {
                    self.send_room();
                }
                _ = async { tokio::time::sleep_until(start_at.unwrap().into()).await }, if start_at.is_some() => {
                    self.starting = None;
                    self.start_match();
                }
                _ = stats.tick() => {
                    self.expire_lost();
                    self.expire_mutes(Instant::now());
                    self.hand_over();
                    self.kick_idle();
                    self.quick_start();
                    self.maybe_count_play(false);
                    self.update_summary();
                    if self.game.is_none() {
                        self.room_changed();
                    }
                }
            }
            if self.closed || self.players.is_empty() {
                break;
            }
        }
        for p in &self.players {
            p.send(Out::Text(json(&ServerMsg::Left)));
        }
        info!(room = %self.code, "room closed");
    }

    async fn handle(&mut self, cmd: RoomCmd) {
        match cmd {
            RoomCmd::Join { conn, password, resume, reply } => {
                let r = self.join(conn, password, resume);
                let _ = reply.send(r);
            }
            RoomCmd::Ask { who, password, resume, reply } => {
                let r = self.admit(&who, password.as_deref(), resume.as_deref(), false);
                let _ = reply.send(r.map(|_| ()));
            }
            RoomCmd::Leave { player, out } => {
                if self.is_live_as(player, &out) {
                    self.remove(player, "left");
                }
            }
            RoomCmd::Lost { player, out, leaving } => self.lost(player, &out, leaving),
            RoomCmd::Msg { player, msg, out } => {
                if self.is_live_as(player, &out) {
                    match msg {
                        ClientMsg::SetMap { code, name } => self.set_map(player, code, name).await,
                        ClientMsg::UseOffer { offer } => self.use_offer(player, offer).await,
                        msg => self.message(player, msg),
                    }
                }
            }
            RoomCmd::Frame { player, frame, udp, out } => {
                if self.is_live_as(player, &out) {
                    self.frame(player, frame, udp);
                }
            }
            RoomCmd::Admin(a) => self.admin(a),
            RoomCmd::Evidence { player, reporter, reply } => {
                if let (Some(id), Some(voter)) = (player, reporter) {
                    self.count_report(id, voter, Instant::now());
                }
                let _ = reply.send(self.evidence(player));
            }
            RoomCmd::View { reply } => {
                let frame = if let Some(g) = self.game.as_ref() {
                    let mut fb = neobox_wasm::frame::FrameBuilder::default();
                    let meta = neobox_wasm::frame::Meta { tick: g.m.tick, local: -1, ..Default::default() };
                    fb.build(&g.m.state, &g.m.state, 1.0, &g.m.start.settings, meta, &neobox_wasm::frame::Feed::default());
                    Some((fb.words.iter().flat_map(|w| w.to_le_bytes()).collect(), true))
                } else {
                    // In the lobby, render the selected map's arena so admins can inspect the room before the match starts.
                    self.map_state.as_ref().map(|st| {
                        let mut fb = neobox_wasm::frame::FrameBuilder::default();
                        let meta = neobox_wasm::frame::Meta { tick: 0, local: -1, ..Default::default() };
                        fb.build(st, st, 1.0, &self.settings, meta, &neobox_wasm::frame::Feed::default());
                        (fb.words.iter().flat_map(|w| w.to_le_bytes()).collect(), false)
                    })
                };
                let _ = reply.send(frame);
            }
            RoomCmd::XpGranted { player, award, result } => self.xp_granted(player, award, result),
            RoomCmd::ClipSaved { player, result } => match result {
                Ok(()) => self.notice(player, "Clip saved. It can play on the main menu."),
                Err(e) => self.notice(player, &format!("Could not save the clip: {e}")),
            },
            RoomCmd::MapCommandDone { player, done, refresh, result } => match result {
                Ok(()) => {
                    self.notice(player, done);
                    if refresh {
                        self.refresh_map_meta();
                    }
                }
                Err(e) => self.notice(player, &e),
            },
            RoomCmd::MapMetaLoaded { result } => {
                // the map may have changed while its entry was read
                if let Some(m) = result.ok().filter(|m| self.map_meta.as_ref().is_some_and(|cur| cur.id == m.id)) {
                    self.map_meta = Some(map_meta_of(&m));
                    self.room_changed();
                }
            }
            RoomCmd::LibraryMapLoaded { player, pick, result } => {
                if pick == self.map_pick {
                    self.library_map_loaded(player, result);
                }
            }
            #[cfg(test)]
            RoomCmd::Panic => panic!("the test asked for it"),
            RoomCmd::Evict(who) => {
                // the hub closes and tells the matching sockets; a seat whose socket has since said it is someone else
                // goes too
                let seats: Vec<u32> = self
                    .players
                    .iter()
                    .filter(|p| who.matches(p.ip, p.account.as_ref().map(|a| a.id)))
                    .map(|p| p.id)
                    .collect();
                for id in seats {
                    self.remove(id, "evicted");
                }
            }
            RoomCmd::Taken(waiting) => drop(waiting),
            RoomCmd::MakeWay => {
                let reason = "This room was closed to make space, because nobody had played or chatted in it for a while. Create a new room to play on";
                self.broadcast(&ServerMsg::Kicked { reason: reason.into() });
                self.closed = true;
            }
            RoomCmd::RecordSaved { name, ticks, result } => match result {
                Ok(true) => self.system_chat(&personal_best_line(&name, ticks)),
                Ok(false) => {}
                Err(e) => warn!(room = %self.code, "could not save a record: {e}"),
            },
            RoomCmd::Suggested { from, name, video, title } => {
                let m = json(&ServerMsg::Suggest { from, name, video, title });
                for p in &self.players {
                    p.send(Out::Text(m.clone()));
                }
            }
            RoomCmd::JukeboxTitle { video, title } => {
                if let Some(j) = self.jukebox.as_mut().filter(|j| j.video == video) {
                    j.title = title;
                    self.broadcast_jukebox();
                }
            }
            RoomCmd::MapSuggested { from, name, result } => match result {
                Ok(m) => {
                    let title = map_label(Some(&m.name));
                    self.broadcast(&ServerMsg::MapSuggest { from, name, map: Some(m.id), offer: None, title, author: m.author });
                }
                Err(_) => self.notice(from, "Only public maps can be suggested"),
            },
            RoomCmd::MapOffered { from, name, title, result } => {
                // left while the map was being read
                let Some(p) = self.player_mut(from) else { return };
                p.offering = false;
                let ip = limit_key(p.ip);
                match result {
                    Ok(code) => {
                        // a refused offer pushes no other out
                        let Some(held) = OFFERED.take(ip, code.len() as u32) else { return self.error(from, "busy", BUSY) };
                        if self.offers.len() == MAX_OFFERS {
                            self.offers.pop_front();
                        }
                        let id = self.next_offer;
                        self.next_offer += 1;
                        self.offers.push_back(Offer { id, from, code, title: title.clone(), _held: held });
                        self.keep_chat(&name, &format!("suggests {title}"));
                        self.broadcast(&ServerMsg::MapSuggest { from, name: name.clone(), map: None, offer: Some(id), title, author: name });
                    }
                    Err(e) => self.error(from, "bad_map", &format!("Could not read the map: {e}")),
                }
            }
        }
    }

    fn player(&self, id: u32) -> Option<&RPlayer> {
        self.players.iter().find(|p| p.id == id)
    }

    fn broadcast(&self, msg: &ServerMsg) {
        let line = json(msg);
        for p in &self.players {
            p.send(Out::Text(line.clone()));
        }
    }

    fn player_mut(&mut self, id: u32) -> Option<&mut RPlayer> {
        self.players.iter_mut().find(|p| p.id == id)
    }

    /// What a report keeps of this room: the reported player (if still here), the map and the recent chat.
    fn evidence(&self, player: Option<u32>) -> Evidence {
        let player = player.and_then(|id| self.player(id)).map(|p| ReportedPlayer {
            id: p.id as i64,
            name: p.name.clone(),
            account: p.account.as_ref().map(|a| a.id),
            ip: p.ip.to_string(),
        });
        let map = ReportedMap {
            id: self.map_meta.as_ref().map(|m| m.id),
            name: self.map_name.clone(),
            author: self.map_meta.as_ref().map(|m| m.author.clone()).unwrap_or_default(),
        };
        Evidence { room_code: self.code.clone(), room_name: self.name.clone(), player, map, chat: self.chat_log.iter().cloned().collect() }
    }

    /// Keep a chat line for the reports that may cite it.
    fn keep_chat(&mut self, name: &str, text: &str) {
        if self.chat_log.len() >= MAX_REPORT_CHAT {
            self.chat_log.pop_front();
        }
        self.chat_log.push_back(ReportChat { name: name.into(), text: text.into(), at: (now_ms() / 1000) as i64 });
    }

    /// Records a report on `player` by `voter` at `now`. Reports from different addresses by different accounts or
    /// guests within 10 minutes mute the player for [`AUTO_MUTE`].
    fn count_report(&mut self, player: u32, mut voter: Voter, now: Instant) {
        // one connection's many addresses are one reporter
        if let Ok(ip) = voter.ip.parse() {
            voter.ip = limit_key(ip).to_string();
        }
        if self.player(player).is_none() {
            return;
        }
        self.report_votes.retain(|v| now.duration_since(v.at) <= REPORT_WINDOW);
        self.report_votes.push(ReportVote { at: now, player, voter });
        // only reporters at an address that has held a seat for a while count, so outsiders cannot mute anyone
        let seated = |v: &Voter| {
            v.ip.parse::<IpAddr>().is_ok_and(|ip| {
                self.players.iter().any(|p| limit_key(p.ip) == ip && now.duration_since(p.joined) >= REPORTER_SEATED)
            })
        };
        let voters: Vec<&Voter> = self.report_votes.iter().filter(|v| v.player == player && seated(&v.voter)).map(|v| &v.voter).collect();
        if distinct_reporters(&voters) < REPORTS_TO_MUTE || self.player(player).is_some_and(|p| p.muted) {
            return;
        }
        self.report_votes.retain(|v| v.player != player);
        self.auto_mute(player, now);
    }

    /// Mutes `player` after reports from several players, and tells the player and the host.
    fn auto_mute(&mut self, player: u32, now: Instant) {
        let Some(name) = self.set_muted(player, true, Some(now + AUTO_MUTE)) else { return };
        let line = format!("{name} was muted after reports from several players.");
        self.notice(player, &line);
        if let Some(host) = self.host.filter(|h| *h != player) {
            self.notice(host, &line);
        }
    }

    /// Sets a player's mute for this room, until `until` when reports set it; the mute keys keep it across a rejoin.
    /// Returns the player's name.
    fn set_muted(&mut self, player: u32, muted: bool, until: Option<Instant>) -> Option<String> {
        let p = self.player_mut(player)?;
        p.muted = muted;
        let keys = p.keys();
        let name = p.name.clone();
        // a mute from reports leaves the host's own in place
        self.mutes.retain(|(m, end)| (until.is_some() && end.is_none()) || !m.iter().any(|k| keys.contains(k)));
        if muted {
            self.mutes.push((keys, until));
        }
        self.room_changed();
        Some(name)
    }

    /// Whether a mute is kept under one of `keys` (see [`conn_keys`]).
    fn muted_keys(&self, keys: &[String]) -> bool {
        self.mutes.iter().any(|(m, _)| m.iter().any(|k| keys.contains(k)))
    }

    /// Ends the mutes from reports that have run their time at `now`.
    fn expire_mutes(&mut self, now: Instant) {
        let before = self.mutes.len();
        self.mutes.retain(|(_, end)| end.is_none_or(|end| now < end));
        if self.mutes.len() == before {
            return;
        }
        let free: Vec<u32> = self
            .players
            .iter()
            .filter(|p| p.muted && !self.muted_keys(&p.keys()))
            .map(|p| p.id)
            .collect();
        for id in free {
            if let Some(p) = self.player_mut(id) {
                p.muted = false;
            }
            self.notice(id, "You can chat again");
        }
        self.room_changed();
    }

    fn is_host(&self, id: u32) -> bool {
        self.host == Some(id)
    }

    /// True if `id` is currently connected through the connection `out`.
    fn is_live_as(&self, id: u32, out: &mpsc::UnboundedSender<Out>) -> bool {
        self.player(id).and_then(|p| p.live()).is_some_and(|c| c.out.same_channel(out))
    }

    fn to(&self, id: u32, m: &ServerMsg) {
        if let Some(p) = self.player(id) {
            p.text(m);
        }
    }

    fn error(&self, id: u32, code: &str, message: &str) {
        self.to(id, &ServerMsg::Error { code: code.into(), message: message.into() });
    }

    /// A line only `id` sees.
    fn notice(&self, id: u32, text: &str) {
        self.to(id, &ServerMsg::Chat { from: None, name: String::new(), text: text.into() });
    }

    fn system_chat(&self, text: &str) {
        let m = json(&ServerMsg::Chat { from: None, name: String::new(), text: text.into() });
        for p in &self.players {
            p.send(Out::Text(m.clone()));
        }
    }

    /// Team for a new player: FFA, or the smaller team in team modes.
    fn default_team(&self) -> u8 {
        if self.settings.is_team_mode() {
            let red = self.players.iter().filter(|p| p.team == TEAM_RED).count();
            let blue = self.players.iter().filter(|p| p.team == TEAM_BLUE).count();
            if red <= blue { TEAM_RED } else { TEAM_BLUE }
        } else {
            TEAM_FFA
        }
    }

    /// The rules of entry: the place in `players` of the seat `who` gets back, `None` for a new seat, or why they stay
    /// out. `joining`: they enter now, which counts as a join.
    fn admit(&mut self, who: &Caller, password: Option<&str>, resume: Option<&str>, joining: bool) -> Result<Option<usize>, Refusal> {
        let account = who.account.as_ref().map(|a| a.id);
        // a token gives back the seat it was issued for, and only to who held it: the same account, or a guest a guest's
        if let Some(t) = resume {
            let mine = |p: &RPlayer| p.token == t && p.account.as_ref().map(|a| a.id) == account;
            if let Some(i) = self.players.iter().position(mine) {
                return Ok(Some(i));
            }
        }
        let keys = conn_keys(&who.ip, who.account.as_ref(), who.browser);
        if self.bans.iter().any(|b| b.keys.iter().any(|k| keys.contains(k))) {
            return Err(("banned".into(), "You are banned from this room".into()));
        }
        // coming and going costs everyone in the room; the join that creates it is not counted
        if joining && !self.players.is_empty() && !self.hub.joins.allow(limit_key(who.ip)) {
            return Err(("rate_limited".into(), TOO_MANY_JOINS.into()));
        }
        // one seat per signed-in account: another connection of the same account takes the seat over
        if account.is_some() {
            if let Some(i) = self.players.iter().position(|p| p.account.as_ref().map(|a| a.id) == account) {
                return Ok(Some(i));
            }
        }
        self.check_password(who.ip, password)?;
        // a guest whose connection died before it learned its token (or whose tab closed) comes back without one: the
        // same name from the same browser takes the held seat, or the room would show the player twice until it
        // expires. The address is no proof: a school or a family shares one, and a phone changes its own.
        if account.is_none() {
            let held = |p: &RPlayer| p.live().is_none() && p.is_guest_of(who.browser, &who.name);
            if let Some(i) = self.players.iter().position(held) {
                return Ok(Some(i));
            }
        }
        // quick play has no host to remove anyone, so one network cannot take a whole room
        if self.quick.is_some() && quick_seats_taken(self.players.iter().map(|p| p.ip), who.ip) {
            let message = format!("Your network already has {QUICK_SEATS_PER_IP} players in this room. Join another room.");
            return Err(("room_full".into(), message));
        }
        if self.players.len() >= self.max_players as usize {
            return Err(("room_full".into(), "The room is full".into()));
        }
        Ok(None)
    }

    fn join(&mut self, conn: ConnInfo, password: Option<String>, resume: Option<String>) -> JoinReply {
        if let Some(i) = self.admit(&Caller::from(&conn), password.as_deref(), resume.as_deref(), true)? {
            return Ok(self.resume(i, conn));
        }
        let account = conn.account.as_ref().map(|a| a.id);
        let keys = conn_keys(&conn.ip, conn.account.as_ref(), conn.browser);
        // a guest's name is free to take, so a second one gets a number; an account's name is its own
        let name = if account.is_some() { conn.name.clone() } else { self.free_name(&conn.name) };
        let asked = (name != conn.name).then(|| conn.name.clone());
        let id = self.next_id;
        self.next_id += 1;
        // leaving a Lives teams match and coming back must not buy new lives
        let left = self.game.as_ref().and_then(|_| {
            let mine = |k: &Vec<String>| k.iter().any(|k| keys.contains(k));
            self.left.iter().rfind(|(k, at)| at.elapsed() < LIVES_TEAM_GAP && mine(k)).map(|&(_, at)| at)
        });
        // behind a team lock a newcomer watches: the host decides who plays
        let team = if self.locked || left.is_some() { TEAM_SPECTATOR } else { self.default_team() };
        // late join: a running match takes the player in at the current tick
        let in_match = match self.game.as_mut() {
            Some(g) if team != TEAM_SPECTATOR => {
                g.m.join(id, team as f64);
                g.tallies.seat(id, conn.ip, account);
                true
            }
            _ => false,
        };
        let token = new_token();
        info!(room = %self.code, player = id, name = %name, ip = %conn.ip, "join");
        let xp = conn.xp;
        let taken: Vec<u32> = self.players.iter().map(|p| p.color).collect();
        let color = conn.color.unwrap_or_else(|| {
            DEFAULT_COLORS.iter().copied().find(|c| !taken.contains(c)).unwrap_or(DEFAULT_COLORS[id as usize % DEFAULT_COLORS.len()])
        });
        let (ip, muted) = (conn.ip, self.muted_keys(&keys));
        self.players.push(RPlayer {
            id,
            name: name.clone(),
            account: conn.account.clone(),
            xp,
            ip,
            browser: conn.browser,
            token: token.clone(),
            link: Link::Live(conn),
            team,
            in_match,
            color,
            editing: false,
            active: Instant::now(),
            typing_at: None,
            ack: 0,
            acked_at: None,
            ack_from: Instant::now(),
            ws_sent: None,
            socket_alone: 0,
            both_until: None,
            heard: false,
            wanted: None,
            snapshot_at: None,
            resyncs: 0,
            resynced_at: None,
            margin16: 0,
            margin_frame: 0,
            last_bytes: (0, 0),
            rate: (0, 0),
            record_seen: None,
            team_changed: left,
            muted,
            offering: false,
            joined: Instant::now(),
            asked,
        });
        // quick-play rooms have no host
        if self.host.is_none() && self.quick.is_none() {
            self.host = Some(id);
        }
        self.active = Instant::now();
        let i = self.players.len() - 1;
        self.catch_up(i);
        if !muted {
            self.announce(ip, &format!("{name} has joined the game"));
        }
        if self.is_host(id) {
            self.notice(id, HOST_HINT);
        } else if self.locked {
            self.notice(id, "Teams are locked, so you are watching. The host can move you into the game.");
        } else if let Some(wait) = left.and_then(|at| seconds_left(at, LIVES_TEAM_GAP)) {
            let text = format!("You left this match a moment ago, so you are watching. You can join a team in {}.", seconds(wait));
            self.notice(id, &text);
        } else if in_match {
            self.late_join_notice(id, team);
        }
        self.room_changed();
        self.publish_players();
        self.quick_start();
        Ok((id, token))
    }

    /// Refuses a wrong password. After too many of them from one address, every password from it is refused for a
    /// minute, the right one too, or the guessing would go on.
    fn check_password(&mut self, ip: IpAddr, given: Option<&str>) -> Result<(), (String, String)> {
        let Some(password) = &self.password else { return Ok(()) };
        let wrong = || ("wrong_password".to_string(), "Wrong password".to_string());
        // a join without a password is the client asking whether one is needed, not a guess
        let Some(given) = given.filter(|p| !p.is_empty()) else { return Err(wrong()) };
        let from = limit_key(ip);
        if self.guesses.full(&from) {
            let message = "Too many wrong passwords. Wait a minute, then try again.";
            return Err(("rate_limited".into(), message.into()));
        }
        if ct_eq(given, password) {
            return Ok(());
        }
        self.guesses.prune();
        self.guesses.allow(from);
        Err(wrong())
    }

    /// `name`, or the first of "name 2", "name 3" and so on that no seat has, ignoring case: two players of one name
    /// pass for each other.
    fn free_name(&self, name: &str) -> String {
        let taken = |n: &str| self.players.iter().any(|p| p.name.eq_ignore_ascii_case(n));
        let mut free = name.to_string();
        let mut n = 1;
        while taken(&free) {
            n += 1;
            let tail = format!(" {n}");
            // names are ASCII (see `name_shape`), so any byte is a place to cut
            free = format!("{}{tail}", name[..name.len().min(MAX_NAME_LEN - tail.len())].trim_end());
        }
        free
    }

    /// The "joined" and "left" lines, paced like chat: a seat that comes and goes must not fill it.
    fn announce(&mut self, ip: IpAddr, text: &str) {
        if spend_chat(&mut self.chat_buckets, &[ChatKey::Arrivals(limit_key(ip))], Instant::now()) {
            self.system_chat(text);
        }
    }

    /// Tells a player who joined the running match why they do not play yet, when the mode makes them wait.
    fn late_join_notice(&self, id: u32, team: u8) {
        let Some(g) = self.game.as_ref() else { return };
        let round = &g.m.state.round;
        let why = match g.m.start.settings.game_mode {
            mode::ROUNDS | mode::TEAM_ROUNDS => "A round is under way: you play from the next one.",
            mode::LIVES if round.intro <= -1.0 && round.min_lives < 2.0 => {
                "Everyone is on their last life, so you play from the next match."
            }
            mode::LIVES_TEAMS if (if team == TEAM_RED { round.red } else { round.blue }) <= 0.0 => {
                "Your team has no lives left, so you watch this match."
            }
            _ => return,
        };
        self.notice(id, why);
    }

    /// Hands the host role to `id`: everyone hears it, and the new host is told where the commands are.
    fn make_host(&mut self, id: u32) {
        let Some(name) = self.player(id).map(|p| p.name.clone()) else { return };
        self.host = Some(id);
        self.system_chat(&format!("{name} is now the host"));
        self.notice(id, HOST_HINT);
        self.room_changed();
        self.publish_players();
    }

    /// Takes a held slot back on a new connection.
    fn resume(&mut self, i: usize, conn: ConnInfo) -> (u32, String) {
        if let Link::Live(old) = &self.players[i].link {
            // the replaced connection's later commands are ignored (see `is_live_as`)
            old.send(Out::Close(close::REPLACED));
        }
        let p = &mut self.players[i];
        p.ip = conn.ip;
        p.browser = conn.browser;
        p.link = Link::Live(conn);
        let (id, token) = (p.id, p.token.clone());
        info!(room = %self.code, player = id, name = %p.name, "resumed");
        self.active = Instant::now();
        self.catch_up(i);
        if self.away_host == Some(id) {
            self.away_host = None;
            self.make_host(id);
        }
        self.room_changed();
        self.publish_players();
        (id, token)
    }

    /// Brings a joined or resumed player up to date: their id and token,
    /// the lobby state, and inside a running match a snapshot to continue from.
    fn catch_up(&mut self, i: usize) {
        let id = self.players[i].id;
        let joined = ServerMsg::Joined { you: id, token: self.players[i].token.clone() };
        let room = ServerMsg::Room { room: self.room_state() };
        if let Some(g) = self.game.as_mut() {
            // a reloaded page numbers its input changes from 1 again
            g.m.reset_input_seq(id);
        }
        let p = &mut self.players[i];
        p.send(Out::Text(json(&joined)));
        p.send(Out::Text(json(&room)));
        if let Some(g) = self.game.as_ref() {
            let now = Instant::now();
            p.restart_feed(g.m.tick, now);
            p.snapshot_at = Some(now);
            p.send(Out::Text(json(&snapshot_msg(g, id, p.in_match, g.m.snapshot()))));
        }
    }

    /// The connection closed or dropped. A page leave in the lobby removes the player at once (no stuck
    /// "Reconnecting"); a page leave in-match holds briefly for F5 reloads; any other drop holds the full grace period.
    fn lost(&mut self, id: u32, out: &mpsc::UnboundedSender<Out>, leaving: bool) {
        if !self.is_live_as(id, out) {
            return;
        }
        if leaving && self.game.is_none() {
            self.remove(id, "left");
            return;
        }
        // a guest back on a new connection before this one was known dead has a second seat by now: that one (the
        // newer) stays
        let back = self.player(id).filter(|p| p.account.is_none()).and_then(|old| {
            let same = |p: &&RPlayer| p.id > id && p.live().is_some() && p.is_guest_of(old.browser, old.asked());
            self.players.iter().find(same).map(|p| p.id)
        });
        if let Some(new) = back {
            if self.host == Some(id) {
                self.host = Some(new);
            }
            self.remove(id, "reconnected");
            return;
        }
        let Some(p) = self.player_mut(id) else { return };
        let limit = if leaving { LEAVING_LIMIT } else { LOST_LIMIT };
        p.link = Link::Lost { at: Instant::now(), limit };
        let (in_match, ip) = (p.in_match, p.ip);
        info!(room = %self.code, player = id, leaving, "connection lost");
        if in_match {
            if let Some(g) = self.game.as_mut() {
                g.m.neutralize(id);
            }
        }
        self.trim_held(ip);
        self.room_changed();
    }

    /// A custom room holds at most [`HELD_PER_IP`] seats of one address that dropped soon after joining, or joining and
    /// dropping fills it: the oldest one goes, never the host's. Seats of players who had stayed are all held, so a router
    /// restart costs a household nothing. Quick play counts every seat instead (see [`quick_seats_taken`]).
    fn trim_held(&mut self, ip: IpAddr) {
        if self.quick.is_some() || local_address(ip) {
            return;
        }
        let from = limit_key(ip);
        let held: Vec<(Instant, u32)> = self
            .players
            .iter()
            .filter(|p| limit_key(p.ip) == from)
            .filter_map(|p| match p.link {
                Link::Lost { at, .. } if at.duration_since(p.joined) < SHORT_STAY => Some((at, p.id)),
                _ => None,
            })
            .collect();
        if held.len() <= HELD_PER_IP {
            return;
        }
        let spare = |id: u32| self.host == Some(id) || self.away_host == Some(id);
        if let Some(&(_, id)) = held.iter().filter(|(_, id)| !spare(*id)).min_by_key(|(at, _)| *at) {
            self.remove(id, "seat given up");
        }
    }

    /// Gives the host role to a connected player while the host's connection has been gone for [`HOST_AWAY`]: a room
    /// can start, change map and moderate only through its host. `resume` gives it back.
    fn hand_over(&mut self) {
        let Some(id) = self.host else { return };
        let away = |p: &RPlayer| matches!(&p.link, Link::Lost { at, .. } if at.elapsed() >= HOST_AWAY);
        if !self.player(id).is_some_and(away) {
            return;
        }
        let Some(next) = self.players.iter().filter(|p| p.live().is_some()).map(|p| p.id).min() else { return };
        self.make_host(next);
        // a stand-in who drops too does not take the claim of the host before them
        self.away_host.get_or_insert(id);
    }

    /// Frees the slots of players who have not come back in time.
    fn expire_lost(&mut self) {
        let now = Instant::now();
        let gone: Vec<u32> = self
            .players
            .iter()
            .filter(|p| matches!(&p.link, Link::Lost { at, limit } if now.duration_since(*at) > *limit))
            .map(|p| p.id)
            .collect();
        for id in gone {
            self.remove(id, "connection timed out");
        }
    }

    /// Removes a player for good (left, kicked, banned, timed out, idle).
    fn remove(&mut self, id: u32, why: &str) {
        let Some(i) = self.players.iter().position(|p| p.id == id) else { return };
        let p = self.players.remove(i);
        info!(room = %self.code, player = id, name = %p.name, reason = why, "leave");
        if self.away_host == Some(id) {
            self.away_host = None;
        }
        self.offers.retain(|o| o.from != id);
        // a player who is in the match, or just stepped out of it, could come back for new lives
        let played = p.in_match || p.team_changed.is_some_and(|at| at.elapsed() < LIVES_TEAM_GAP);
        if played && why != "reconnected" && self.game.is_some() && self.settings.game_mode == mode::LIVES_TEAMS {
            self.left.retain(|(_, at)| at.elapsed() < LIVES_TEAM_GAP);
            self.left.push((p.keys(), Instant::now()));
        }
        if p.in_match {
            if let Some(g) = self.game.as_mut() {
                g.m.leave(id);
            }
        }
        // a clip may still show them; an evicted player is not named again
        if why != "evicted" && let Some(g) = self.game.as_mut() {
            g.tape.left(g.m.tick, id, &p.name);
        }
        // kicks and bans announce themselves, and a player who reconnected has not left
        if why != "kicked" && why != "banned" && why != "reconnected" && !p.muted {
            self.announce(p.ip, &format!("{} has left the game", p.name));
        }
        if self.host == Some(id) {
            // prefer a connected player as the new host
            let next = self
                .players
                .iter()
                .filter(|q| q.live().is_some())
                .map(|q| q.id)
                .min()
                .or_else(|| self.players.iter().map(|q| q.id).min());
            self.host = None;
            if let Some(next) = next {
                self.make_host(next);
            }
        }
        self.room_changed();
        self.publish_players();
    }

    fn room_state(&self) -> RoomState {
        RoomState {
            code: self.code.clone(),
            name: self.name.clone(),
            max_players: self.max_players,
            password: self.password.is_some(),
            public: self.public,
            players: self
                .players
                .iter()
                .map(|p| PlayerInfo {
                    id: p.id,
                    name: p.name.clone(),
                    team: p.team,
                    ping_ms: p.live().map_or(0, |c| c.stats.rtt()),
                    host: self.host == Some(p.id),
                    account: p.account.is_some(),
                    connected: p.live().is_some(),
                    level: p.xp.map_or(0, level_of),
                    color: p.color,
                    editing: p.editing,
                    muted: p.muted,
                })
                .collect(),
            settings: self.settings.clone(),
            map_name: self.map_name.clone(),
            in_match: self.game.is_some(),
            tick_hz: self.tick_hz,
            locked: self.locked,
            bans: self.bans.iter().map(|b| b.name.clone()).collect(),
            quick: self.quick.clone(),
            starting: self.starting.is_some(),
            map: self.map_meta.clone(),
            jukebox: self.jukebox.as_ref().map(Jukebox::state),
        }
    }

    fn broadcast_jukebox(&self) {
        let m = json(&ServerMsg::Jukebox { jukebox: self.jukebox.as_ref().map(Jukebox::state) });
        for p in &self.players {
            p.send(Out::Text(m.clone()));
        }
    }

    /// Everyone hears the new lobby state within [`ROOM_GAP`]: however fast it changes, it is sent at that pace.
    fn room_changed(&mut self) {
        self.room_dirty = true;
    }

    fn send_room(&mut self) {
        self.room_dirty = false;
        self.room_sent = Instant::now();
        let m = json(&ServerMsg::Room { room: self.room_state() });
        for p in &self.players {
            p.send(Out::Text(m.clone()));
        }
    }

    /// Spends one chat token from each budget the player is throttled by (see [`ChatKey`]).
    /// False, spending nothing, when one of them is empty.
    fn take_chat_token(&mut self, id: u32) -> bool {
        let Some(p) = self.player(id) else { return false };
        let mut keys = vec![ChatKey::Player(id), ChatKey::Address(limit_key(p.ip))];
        keys.extend(p.account.as_ref().map(|a| ChatKey::Account(a.id)));
        spend_chat(&mut self.chat_buckets, &keys, Instant::now())
    }

    /// The player whose name starts `text`, and the rest of `text`. Refused, with what to tell the asker, when
    /// nobody or more than one player has that name.
    fn named_player(&self, text: &str) -> Result<(u32, String), String> {
        const NOBODY: &str = "No player with that name";
        let names: Vec<&str> = self.players.iter().map(|p| p.name.as_str()).collect();
        let (name, rest) = take_name(text, &names).ok_or(NOBODY)?;
        let mut found = self.players.iter().filter(|p| p.name.eq_ignore_ascii_case(&name));
        let id = found.next().ok_or(NOBODY)?.id;
        if found.next().is_some() {
            return Err(format!("Several players are called {name}. Use the menu next to their name in the player list."));
        }
        Ok((id, rest))
    }

    /// `/command` chat lines. Each maps onto the client message the UI sends,
    /// so the permission checks are shared.
    fn command(&mut self, id: u32, cmd: &str) {
        let (word, rest) = cmd.split_once(' ').map_or((cmd, ""), |(w, r)| (w, r.trim()));
        let word = word.to_ascii_lowercase();
        // the original's spellings of the teams
        let team_word = |w: &str| match w.to_ascii_lowercase().as_str() {
            "spec" | "spectate" | "0" => Some(TEAM_SPECTATOR),
            "ffa" | "free for all" | "1" => Some(TEAM_FFA),
            "red" | "2" => Some(TEAM_RED),
            "blue" | "3" => Some(TEAM_BLUE),
            _ => None,
        };
        let msg = match word.as_str() {
            "help" => {
                self.notice(id, HELP);
                if self.is_host(id) {
                    self.notice(id, HOST_HELP);
                }
                return;
            }
            "settings" => return self.notice(id, &self.settings.listing().join(", ")),
            "set" => match rest.split_once(' ') {
                Some((key, value)) => ClientMsg::SetSetting { key: key.into(), value: value.trim().into() },
                None => return self.notice(id, "Usage: /set <key> <value>"),
            },
            "reset" | "resetsettings" => ClientMsg::ResetSettings,
            "mode" => {
                let name = rest.split_whitespace().collect::<String>().to_ascii_lowercase();
                let named = MODE_NAMES.iter().position(|m| *m == name).map(|m| m as i32);
                match named.or_else(|| name.parse().ok()) {
                    Some(mode) => ClientMsg::SetMode { mode },
                    None => return self.notice(id, &format!("Usage: /mode <{}>", MODE_NAMES.join("|"))),
                }
            }
            "start" if self.game.is_some() && self.is_host(id) => return self.notice(id, "A match is already running"),
            "start" => ClientMsg::Start,
            "end" => ClientMsg::EndMatch,
            "lock" => ClientMsg::SetLock { locked: true },
            "unlock" => ClientMsg::SetLock { locked: false },
            "kick" | "ban" => match self.named_player(rest) {
                Ok((player, _)) => ClientMsg::Kick { player, ban: word == "ban" },
                Err(e) => return self.notice(id, &e),
            },
            "host" => match self.named_player(rest) {
                Ok((player, _)) => ClientMsg::GiveHost { player },
                Err(e) => return self.notice(id, &e),
            },
            // your own team (the original's /team and /join); `/team <name> <team>` moves another player (host)
            "join" | "team" => {
                if let Some(team) = team_word(rest) {
                    ClientMsg::SetTeam { team }
                } else if word == "join" || rest.is_empty() {
                    return self.notice(id, "Usage: /join <ffa|red|blue|spec>");
                } else {
                    let (player, tail) = match self.named_player(rest) {
                        Ok(found) => found,
                        Err(e) => return self.notice(id, &e),
                    };
                    match team_word(&tail) {
                        Some(team) => ClientMsg::MovePlayer { player, team },
                        None => return self.notice(id, "Usage: /team <name> <ffa|red|blue|spec>"),
                    }
                }
            }
            "unban" => {
                let names: Vec<&str> = self.bans.iter().map(|b| b.name.as_str()).collect();
                match take_name(rest, &names) {
                    Some((name, _)) => ClientMsg::Unban { name },
                    None => return self.notice(id, "No banned player with that name"),
                }
            }
            "mute" | "unmute" => match self.named_player(rest) {
                Ok((player, _)) => ClientMsg::Mute { player, muted: word == "mute" },
                Err(e) => return self.notice(id, &e),
            },
            "play" | "jukebox" => {
                let Some(video) = youtube::video_id(rest) else {
                    return self.notice(id, "Usage: /play <YouTube link or video id>");
                };
                ClientMsg::Jukebox { action: "play".into(), video: Some(video) }
            }
            "pause" => ClientMsg::Jukebox { action: "pause".into(), video: None },
            "resume" => ClientMsg::Jukebox { action: "resume".into(), video: None },
            "stop" => ClientMsg::Jukebox { action: "stop".into(), video: None },
            "upvote" | "downvote" | "fav" | "fave" | "unfav" | "unfave" => return self.map_command(id, &word),
            "record" => return self.record(id),
            _ => {
                return match closest(&word, COMMANDS) {
                    Some(c) => self.notice(id, &format!("Unknown command /{word}. Did you mean /{c}?")),
                    None => self.notice(id, "Unknown command, try /help"),
                };
            }
        };
        self.message(id, msg);
    }

    /// `/record`: the end of the running match becomes a clip for the main menu. Only `id` hears how it went.
    fn record(&mut self, id: u32) {
        let Some(g) = self.game.as_ref() else {
            return self.notice(id, "Type /record in a running match to send its last 15 to 20 seconds to the main menu");
        };
        let Some(p) = self.player(id) else { return };
        let by = clips::Recorder { id, name: p.name.clone(), account: p.account.as_ref().map(|a| a.id), ip: p.ip };
        let present = self.players.iter().map(|p| (p.id, p.name.as_str()));
        match clips::cut(&g.tape, &g.m, &g.history, present, by, self.map_name.clone()) {
            Ok(clip) => {
                let (hub, tx) = (self.hub.clone(), self.tx.clone());
                tokio::spawn(async move {
                    let result = clips::save(&hub, clip).await;
                    let _ = tx.send(RoomCmd::ClipSaved { player: id, result });
                });
            }
            Err(why) => self.notice(id, &why),
        }
    }

    /// `error` from a refused `/set` of `key`, with the setting the player likely meant.
    fn setting_hint(&self, key: &str, error: String) -> String {
        let listing = self.settings.listing();
        let names = || listing.iter().filter_map(|line| line.split_once(':')).map(|(name, _)| name);
        if names().any(|n| n.eq_ignore_ascii_case(key)) {
            return error;
        }
        match closest(key, names()) {
            Some(n) => format!("{error}. Did you mean {n}?"),
            None => error,
        }
    }

    /// `/upvote`, `/downvote`, `/fav`, `/unfav` on the room's library map.
    fn map_command(&mut self, id: u32, word: &str) {
        let Some(account) = self.player(id).and_then(|p| p.account.as_ref()).map(|a| a.id) else {
            return self.notice(id, "Sign in to vote for maps and keep favourites");
        };
        let Some(map) = self.map_meta.as_ref().map(|m| m.id) else {
            return self.notice(id, "This map is not in the map library");
        };
        let action = match word {
            "upvote" => MapAction::Up,
            "downvote" => MapAction::Down,
            "fav" | "fave" => MapAction::Fav,
            _ => MapAction::Unfav,
        };
        let done = match action {
            MapAction::Up => "You voted for this map",
            MapAction::Down => "You voted against this map",
            MapAction::Fav => "Map added to your favourites",
            MapAction::Unfav => "Map removed from your favourites",
        };
        let hub = self.hub.clone();
        let tx = self.tx.clone();
        let refresh = word.ends_with("vote");
        tokio::spawn(async move {
            let result = hub.backend.map_command(MapCommandBody { account, map, action }).await;
            let _ = tx.send(RoomCmd::MapCommandDone { player: id, done, refresh, result });
        });
    }

    /// Reloads the library entry of the current map (vote counts changed).
    fn refresh_map_meta(&mut self) {
        let Some(id) = self.map_meta.as_ref().map(|m| m.id) else { return };
        let hub = self.hub.clone();
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let result = hub.backend.room_map(id, None, Pass::Room).await;
            let _ = tx.send(RoomCmd::MapMetaLoaded { result });
        });
    }

    fn message(&mut self, id: u32, msg: ClientMsg) {
        let host = self.is_host(id);
        let running = self.game.is_some();
        match msg {
            ClientMsg::Chat { text } => {
                // cut a huge line before cleaning it: cleaning is paid for before the chat budget is checked
                let raw = text.char_indices().nth(2 * MAX_CHAT_LEN).map_or(text.as_str(), |(end, _)| &text[..end]);
                let cleaned: String = clean_text(raw).chars().take(MAX_CHAT_LEN).collect();
                if cleaned.is_empty() {
                    return;
                }
                let trimmed = cleaned.trim();
                let text = if trimmed.is_empty() { " ".to_string() } else { trimmed.to_string() };
                // commands and chat lines spend one budget, across all of the player's
                // sockets: a flood of `/help` is throttled like a flood of chat
                if !self.take_chat_token(id) {
                    return self.error(id, "rate_limited", "You're doing that too much!");
                }
                if let Some(cmd) = text.strip_prefix('/') {
                    return self.command(id, cmd);
                }
                if self.player(id).is_some_and(|p| p.muted) {
                    return self.error(id, "muted", "The host has muted you");
                }
                if !self.allow_line(id, &text) {
                    return self.error(id, "repeat", "Don't repeat the same message.");
                }
                let Some(p) = self.player_mut(id) else { return };
                p.active = Instant::now();
                let name = p.name.clone();
                self.active = Instant::now();
                // a line that is only a YouTube link suggests it for the jukebox
                if let Some(video) = youtube::video_id(&text) {
                    // kept as sent: the title is someone else's words
                    self.keep_chat(&name, &text);
                    let tx = self.tx.clone();
                    tokio::spawn(async move {
                        let title = youtube::title(&video).await.unwrap_or_else(|| video.clone());
                        let _ = tx.send(RoomCmd::Suggested { from: id, name, video, title });
                    });
                    return;
                }
                let text = emoji::replace_shortcodes(&text);
                self.keep_chat(&name, &text);
                let m = json(&ServerMsg::Chat { from: Some(id), name, text });
                for q in &self.players {
                    q.send(Out::Text(m.clone()));
                }
            }
            ClientMsg::SetTeam { team } => {
                if self.locked && !host {
                    return self.error(id, "teams_locked", "Teams are locked by the host");
                }
                let Some(p) = self.player(id) else { return };
                // hopping between teams mid-match is limited; the host's "move player" is not
                let switches = running && p.team != team;
                let gap = if self.settings.game_mode == mode::LIVES_TEAMS { LIVES_TEAM_GAP } else { TEAM_GAP };
                if let Some(wait) = p.team_changed.filter(|_| switches).and_then(|at| seconds_left(at, gap)) {
                    return self.error(id, "bad_team", &format!("You can change team again in {}", seconds(wait)));
                }
                if let Err(e) = self.move_to_team(id, team) {
                    return self.error(id, "bad_team", &e);
                }
                if let Some(p) = self.player_mut(id).filter(|_| switches) {
                    p.team_changed = Some(Instant::now());
                }
            }
            ClientMsg::MovePlayer { player, team } => {
                if !host {
                    return self.error(id, "not_host", "Only the host can move players");
                }
                if self.player(player).is_none() {
                    return;
                }
                if let Err(e) = self.move_to_team(player, team) {
                    return self.error(id, "bad_team", &e);
                }
            }
            ClientMsg::SetLock { locked } => {
                if !host {
                    return self.error(id, "not_host", "Only the host can lock teams");
                }
                self.locked = locked;
                self.system_chat(if locked { "Teams are locked" } else { "Teams are unlocked" });
                self.room_changed();
            }
            ClientMsg::SetSetting { key, value } => {
                if !host {
                    return self.error(id, "not_host", "Only the host can change settings");
                }
                if key.len() > MAX_SETTING_LEN || value.len() > MAX_SETTING_LEN {
                    return self.error(id, "bad_setting", "That value is too long");
                }
                // the running match keeps its mode, and its teams must keep matching it
                if running && key.eq_ignore_ascii_case("gameMode") {
                    return self.error(id, "in_match", "Wait for the match to end");
                }
                let mut s = self.settings.clone();
                match s.set(&key, &value) {
                    Ok(confirm) => match s.validate() {
                        Ok(()) => {
                            let mode_changed = s.game_mode != self.settings.game_mode;
                            if mode_changed {
                                s.objective_limit = mode::default_limit(s.game_mode);
                            }
                            self.settings = s;
                            if mode_changed {
                                self.fit_teams();
                            }
                            self.system_chat(&confirm);
                            if running {
                                self.system_chat("Settings apply from the next match");
                            }
                            self.room_changed();
                        }
                        Err(what) => self.error(id, "bad_setting", &format!("Invalid value for {what}")),
                    },
                    Err(e) => self.error(id, "bad_setting", &self.setting_hint(&key, e)),
                }
            }
            ClientMsg::ResetSettings => {
                if !host {
                    return self.error(id, "not_host", "Only the host can reset settings");
                }
                let mode = self.settings.game_mode;
                self.settings = GameSettings { game_mode: mode, objective_limit: mode::default_limit(mode), ..GameSettings::default() };
                self.system_chat("Settings reset");
                if running {
                    self.system_chat("Settings apply from the next match");
                }
                self.room_changed();
            }
            ClientMsg::SetMode { mode } => {
                if !host {
                    return self.error(id, "not_host", "Only the host can change the mode");
                }
                if !(0..=6).contains(&mode) {
                    return self.error(id, "bad_setting", "Unknown game mode");
                }
                if running {
                    return self.error(id, "in_match", "Wait for the match to end");
                }
                if mode != self.settings.game_mode {
                    self.settings.game_mode = mode;
                    self.settings.objective_limit = mode::default_limit(mode);
                    self.fit_teams();
                    self.room_changed();
                }
            }
            ClientMsg::Start => {
                if !host {
                    return self.error(id, "not_host", "Only the host can start");
                }
                if running || self.starting.is_some() {
                    return;
                }
                // like the original: alone you start at once, together after a countdown. With others in the room a start
                // also waits out what is left of [`RESTART_GAP`]
                let now = Instant::now();
                let alone = self.players.iter().filter(|p| p.team != TEAM_SPECTATOR).count() < 2;
                let countdown = if alone { Duration::ZERO } else { START_DELAY };
                let last = self.started.filter(|_| self.players.len() > 1);
                let wait = countdown.max(last.map_or(Duration::ZERO, |at| RESTART_GAP.saturating_sub(now.duration_since(at))));
                if wait.is_zero() {
                    return self.start_match();
                }
                self.starting = Some(now + wait);
                self.system_chat("Game starting");
                self.room_changed();
            }
            ClientMsg::AbortStart => {
                if !host {
                    return self.error(id, "not_host", "Only the host can start");
                }
                if self.starting.take().is_some() {
                    self.room_changed();
                }
            }
            ClientMsg::SetLibraryMap { id: map, key } => {
                if !host {
                    return self.error(id, "not_host", "Only the host can change the map");
                }
                if running {
                    return self.error(id, "in_match", "Wait for the match to end");
                }
                let Some(asker) = self.player(id) else { return };
                let (viewer, ip) = (asker.account.as_ref().map(|a| a.id), asker.ip);
                let hub = self.hub.clone();
                let tx = self.tx.clone();
                self.map_pick += 1;
                let pick = self.map_pick;
                tokio::spawn(async move {
                    let result = match hub.backend.room_map(map, viewer, Pass::from(key)).await {
                        Ok(mut found) => load_state(ip, std::mem::take(&mut found.code)).await.map(|(code, state)| {
                            found.code = code;
                            (found, state)
                        }),
                        Err(e) => Err(e),
                    };
                    let _ = tx.send(RoomCmd::LibraryMapLoaded { player: id, pick, result });
                });
            }
            ClientMsg::GetMap => {
                self.to(id, &ServerMsg::MapCode { code: self.map_code.clone(), name: self.map_name.clone() });
            }
            ClientMsg::SetColor { color } => {
                let color = color & 0xffffff;
                if let Some(p) = self.player_mut(id).filter(|p| p.color != color) {
                    p.color = color;
                    self.room_changed();
                }
            }
            ClientMsg::Typing => {
                let Some(p) = self.player_mut(id) else { return };
                if p.muted {
                    return;
                }
                let now = Instant::now();
                if p.typing_at.is_some_and(|t| now.duration_since(t) < TYPING_GAP) {
                    return;
                }
                p.typing_at = Some(now);
                let m = json(&ServerMsg::Typing { player: id });
                for q in self.players.iter().filter(|q| q.id != id) {
                    q.send(Out::Text(m.clone()));
                }
            }
            ClientMsg::Editing { open } => {
                if let Some(p) = self.player_mut(id).filter(|p| p.editing != open) {
                    p.editing = open;
                    self.room_changed();
                }
            }
            ClientMsg::Jukebox { action, video } => {
                if !host {
                    return self.error(id, "not_host", "Only the host can control the jukebox");
                }
                self.jukebox_action(id, &action, video);
            }
            ClientMsg::EndMatch => {
                if !host {
                    return self.error(id, "not_host", "Only the host can stop the match");
                }
                if !running {
                    return self.error(id, "no_match", "No match is running");
                }
                let name = self.player(id).map_or_else(|| "The host".to_owned(), |p| p.name.clone());
                self.system_chat(&format!("{name} ended the match. No experience was awarded."));
                self.end_match("ended by the host");
            }
            ClientMsg::Kick { player, ban } => {
                if !host {
                    return self.error(id, "not_host", "Only the host can kick or ban players");
                }
                if player == id {
                    return self.error(id, "bad_target", "You cannot kick or ban yourself");
                }
                self.kick(player, ban, Some(id));
            }
            ClientMsg::Mute { player, muted } => {
                if !host {
                    return self.error(id, "not_host", "Only the host can mute players");
                }
                // a host may unmute themselves (a muted host keeps the seat); muting oneself is refused
                if player == id && muted {
                    return;
                }
                let Some(name) = self.set_muted(player, muted, None) else { return };
                if muted {
                    self.notice(player, "The host muted you: your chat lines are not sent");
                    self.system_chat(&format!("{name} was muted"));
                } else {
                    self.notice(player, "The host unmuted you");
                    self.system_chat(&format!("{name} was unmuted"));
                }
            }
            ClientMsg::Unban { name } => {
                if !host {
                    return self.error(id, "not_host", "Only the host can lift bans");
                }
                let before = self.bans.len();
                self.bans.retain(|b| !b.name.eq_ignore_ascii_case(&name));
                if self.bans.len() != before {
                    self.system_chat(&format!("{name} was unbanned"));
                    self.room_changed();
                }
            }
            ClientMsg::GiveHost { player } => {
                if !host {
                    return self.error(id, "not_host", "Only the host can give the host role");
                }
                let Some(p) = self.player(player) else { return };
                if p.live().is_none() {
                    // a room whose host is away can change nothing until they are back
                    return self.error(id, "bad_target", "That player is reconnecting");
                }
                if player != id {
                    self.away_host = None;
                    self.make_host(player);
                }
            }
            ClientMsg::EditRoom { name, password, max_players, public } => {
                if !host {
                    return self.error(id, "not_host", "Only the host can change the room");
                }
                if password.as_ref().is_some_and(|p| p.chars().count() > MAX_PASSWORD_LEN) {
                    return self.error(id, "bad_password", &format!("Passwords are at most {MAX_PASSWORD_LEN} characters"));
                }
                self.edit_room(&name, password, max_players, public);
            }
            ClientMsg::SuggestCode { code, name: title } => {
                if self.player(id).is_some_and(|p| p.offering) {
                    return self.error(id, "rate_limited", "You're doing that too much!");
                }
                let title = map_label(title.as_deref());
                let Some(name) = self.may_suggest(id, &title) else { return };
                if code.len() > MAX_MAP_CODE {
                    return self.error(id, "map_too_large", "Map is too large");
                }
                let Some(p) = self.player_mut(id) else { return };
                p.offering = true;
                let ip = p.ip;
                let tx = self.tx.clone();
                tokio::spawn(async move {
                    // decoded here, so the player hears that a map is broken, not the host who tries to load it
                    let result = load_state(ip, code.trim().to_string()).await.map(|(code, _)| code);
                    let _ = tx.send(RoomCmd::MapOffered { from: id, name, title, result });
                });
            }
            ClientMsg::SuggestMap { id: map } => {
                let Some(name) = self.may_suggest(id, &map.to_string()) else { return };
                let (hub, tx) = (self.hub.clone(), self.tx.clone());
                tokio::spawn(async move {
                    // no viewer and no key: only a map anyone may load by its id, so the host can load it too
                    let result = hub.backend.room_map(map, None, Pass::Id).await;
                    let _ = tx.send(RoomCmd::MapSuggested { from: id, name, result });
                });
            }
            ClientMsg::Resync { mut reason } => {
                // the next tick sends it (see `send_batches`)
                if self.game.is_none() {
                    return;
                }
                if let Some(r) = reason.as_mut() {
                    r.truncate(r.floor_char_boundary(40));
                }
                if let Some(p) = self.player_mut(id) {
                    p.wanted = Some(Wanted::Resync(reason));
                }
            }
            // `SetMap` and `UseOffer` are awaited by `handle` (see `set_map`); the rest never reach a room
            ClientMsg::SetMap { .. }
            | ClientMsg::UseOffer { .. }
            | ClientMsg::Hello { .. }
            | ClientMsg::ListRooms
            | ClientMsg::CreateRoom { .. }
            | ClientMsg::JoinRoom { .. }
            | ClientMsg::QuickPlay { .. }
            | ClientMsg::LeaveRoom
            | ClientMsg::RtcOffer { .. } => {}
        }
    }

    /// The player's name, when they may propose map `what` to the host now; otherwise they are told why not.
    fn may_suggest(&mut self, id: u32, what: &str) -> Option<String> {
        let player = self.player(id)?;
        let (name, muted) = (player.name.clone(), player.muted);
        if self.quick.is_some() {
            self.error(id, "no_host", "Quick play picks its own maps");
        } else if muted {
            self.error(id, "muted", "The host has muted you");
        } else if !self.take_chat_token(id) {
            self.error(id, "rate_limited", "You're doing that too much!");
        } else if !self.allow_line(id, &format!("suggest {what}")) {
            self.error(id, "repeat", "Don't repeat the same message.");
        } else {
            return Some(name);
        }
        None
    }

    /// Records `text` with the repeat guard (false: refused). Lines count by account, else by address, so leaving and
    /// coming back starts no new count; the guests of one address share an allowance for each of them.
    fn allow_line(&mut self, id: u32, text: &str) -> bool {
        let Some(p) = self.player(id) else { return false };
        let (who, people) = match &p.account {
            Some(a) => (ChatKey::Account(a.id), 1),
            None => {
                let from = limit_key(p.ip);
                let guests = self.players.iter().filter(|q| q.account.is_none() && limit_key(q.ip) == from).count();
                (ChatKey::Address(from), guests)
            }
        };
        self.repeats.allow(&who, text, Instant::now(), people)
    }

    /// The host's changes to the room itself; everyone hears what changed.
    fn edit_room(&mut self, name: &str, password: Option<String>, max_players: u8, public: bool) {
        let name: String = clean_label(name).trim().chars().take(MAX_ROOM_NAME_LEN).collect();
        let mut news = Vec::new();
        if !name.is_empty() && name != self.name {
            news.push(format!("The room is now called {name}"));
            self.name = name;
        }
        if let Some(p) = password {
            let p = Some(p).filter(|p| !p.is_empty());
            if p != self.password {
                news.push(match (&self.password, &p) {
                    (_, None) => "The room no longer has a password".into(),
                    (None, _) => "The room now has a password".into(),
                    _ => "The room's password changed".into(),
                });
                self.password = p;
            }
        }
        let max_players = max_players.clamp(1, self.hub.cfg.max_players).max(self.players.len() as u8);
        if max_players != self.max_players {
            news.push(format!("The room now holds {max_players} players"));
            self.max_players = max_players;
        }
        if public != self.public {
            news.push(if public { "The room is now public" } else { "The room is now private" }.into());
            self.public = public;
        }
        if news.is_empty() {
            return;
        }
        for line in news {
            self.system_chat(&line);
        }
        {
            // the room list reads this: a room made private leaves it now, not at the next second
            let mut s = self.summary.lock().unwrap();
            s.name = self.name.clone();
            s.password = self.password.is_some();
            s.max_players = self.max_players;
            s.public = self.public;
        }
        self.hub.beat.notify_one();
        self.room_changed();
    }

    /// Host: load a map a player proposed from the editor.
    async fn use_offer(&mut self, id: u32, offer: u32) {
        let Some((code, title)) = self.offers.iter().find(|o| o.id == offer).map(|o| (o.code.clone(), o.title.clone())) else {
            return self.error(id, "bad_map", "That map is no longer on offer. Ask for it again.");
        };
        self.set_map(id, code, Some(title)).await;
    }

    /// The host's pasted or built map. The room waits for the decode, so a start right behind it plays this map.
    async fn set_map(&mut self, id: u32, code: String, name: Option<String>) {
        if !self.is_host(id) {
            return self.error(id, "not_host", "Only the host can change the map");
        }
        if self.game.is_some() {
            return self.error(id, "in_match", "Wait for the match to end");
        }
        if code.len() > MAX_MAP_CODE {
            return self.error(id, "map_too_large", "Map is too large");
        }
        self.map_pick += 1;
        let Some(ip) = self.player(id).map(|p| p.ip) else { return };
        match load_state(ip, code.trim().to_string()).await {
            Ok((code, state)) => {
                self.map_code = code;
                self.map_state = Some(state);
                self.map_name = map_label(name.as_deref());
                self.map_meta = None;
                self.system_chat(&format!("Map changed to {}", self.map_name));
                self.room_changed();
            }
            Err(e) => self.error(id, "bad_map", &format!("Could not load the map: {e}")),
        }
    }

    /// Moves the players to teams that fit the mode: red and blue in team modes, everyone together otherwise.
    fn fit_teams(&mut self) {
        let team_mode = self.settings.is_team_mode();
        let mut red = 0;
        let mut blue = 0;
        for p in self.players.iter_mut() {
            if p.team == TEAM_SPECTATOR {
                continue;
            }
            if team_mode && p.team == TEAM_FFA {
                p.team = if red <= blue { TEAM_RED } else { TEAM_BLUE };
            } else if !team_mode {
                p.team = TEAM_FFA;
            }
            if p.team == TEAM_RED {
                red += 1;
            } else if p.team == TEAM_BLUE {
                blue += 1;
            }
        }
    }

    /// Host jukebox controls: play a video, pause, resume or stop.
    fn jukebox_action(&mut self, id: u32, action: &str, video: Option<String>) {
        match action {
            "play" => {
                let Some(video) = video.filter(|v| youtube::valid_id(v)) else {
                    return self.error(id, "bad_video", "That is not a YouTube video");
                };
                self.jukebox_plays += 1;
                self.jukebox = Some(Jukebox {
                    video: video.clone(),
                    title: video.clone(),
                    playing: true,
                    base: 0.0,
                    since: Instant::now(),
                    play: self.jukebox_plays,
                });
                let tx = self.tx.clone();
                tokio::spawn(async move {
                    if let Some(title) = youtube::title(&video).await {
                        let _ = tx.send(RoomCmd::JukeboxTitle { video, title });
                    }
                });
            }
            "pause" => {
                let Some(j) = self.jukebox.as_mut().filter(|j| j.playing) else { return };
                j.base = j.position();
                j.playing = false;
            }
            "resume" => {
                let Some(j) = self.jukebox.as_mut().filter(|j| !j.playing) else { return };
                j.since = Instant::now();
                j.playing = true;
            }
            "stop" => {
                if self.jukebox.take().is_none() {
                    return;
                }
            }
            _ => return self.error(id, "bad_message", "Unknown jukebox action"),
        }
        self.broadcast_jukebox();
    }

    /// Puts a player on a team, mid-match too. Errors name the rule broken.
    fn move_to_team(&mut self, id: u32, team: u8) -> Result<(), String> {
        if team > TEAM_BLUE {
            return Err("No such team".into());
        }
        let team_mode = self.settings.is_team_mode();
        match team {
            TEAM_FFA if team_mode => return Err("This mode uses red and blue teams".into()),
            TEAM_RED | TEAM_BLUE if !team_mode => return Err("Teams are only used in team modes".into()),
            _ => {}
        }
        let Some(i) = self.players.iter().position(|p| p.id == id) else { return Ok(()) };
        let p = &mut self.players[i];
        let was = p.team;
        p.team = team;
        let mut joined = false;
        if let Some(g) = self.game.as_mut() {
            if was != team {
                if p.in_match {
                    g.m.leave(id);
                }
                if team != TEAM_SPECTATOR {
                    g.m.join(id, team as f64);
                    g.tallies.seat(id, p.ip, p.account.as_ref().map(|a| a.id));
                    joined = true;
                }
                p.in_match = team != TEAM_SPECTATOR;
                // the client learns its seat from a snapshot (`you` is set only while playing), paced like any other
                p.wanted.get_or_insert(Wanted::Team);
            }
        }
        if joined {
            self.late_join_notice(id, team);
        }
        self.room_changed();
        Ok(())
    }

    /// Removes `player`'s seat. A ban also blocks their keys (see [`conn_keys`]) and removes every other seat of the
    /// same browser, held ones included (an account has only one, see `join`); others behind the same address keep
    /// playing. `by`: the host who did it, whose own seat stays even when it is in that browser.
    fn kick(&mut self, player: u32, ban: bool, by: Option<u32>) {
        let Some(target) = self.player(player) else { return };
        let browser = target.browser;
        if ban {
            self.bans.push(Ban { name: target.name.clone(), keys: target.keys() });
        }
        let theirs = |p: &RPlayer| ban && browser.is_some() && p.browser == browser && Some(p.id) != by;
        let mut gone: Vec<u32> = self.players.iter().filter(|p| p.id == player || theirs(p)).map(|p| p.id).collect();
        // the host's last, so that the role does not pass to a seat that goes too
        gone.sort_by_key(|id| self.host == Some(*id));
        let (reason, why, close) =
            if ban { ("You were banned", "banned", close::BANNED) } else { ("You were kicked", "kicked", close::KICKED) };
        for id in gone {
            let Some(p) = self.player(id) else { continue };
            let name = p.name.clone();
            p.send(Out::Text(json(&ServerMsg::Kicked { reason: reason.into() })));
            p.send(Out::Close(close));
            self.remove(id, why);
            self.system_chat(&format!("{name} was {why}"));
        }
    }

    fn start_match(&mut self) {
        self.starting = None;
        if self.finishing.is_some() {
            return;
        }
        if let Some(hz) = self.next_tick_hz.take() {
            self.tick_hz = hz;
        }
        let players: Vec<(u32, f64)> = self.players.iter().filter(|p| p.team != TEAM_SPECTATOR).map(|p| (p.id, p.team as f64)).collect();
        if players.is_empty() {
            // a quick-play room waits quietly for someone to stop spectating
            if self.quick.is_none() {
                self.system_chat("Nobody to play: everyone is spectating");
            }
            return self.room_changed();
        }
        // quick play plays its rotation in the room's order
        let (maps, states): (Vec<String>, Vec<State>) = if self.quick.is_some() {
            self.rotation.iter().map(|m| (m.code.clone(), m.state.clone())).unzip()
        } else {
            self.map_state.iter().map(|state| (self.map_code.clone(), state.clone())).unzip()
        };
        if states.is_empty() {
            return self.system_chat("No map selected");
        }
        if self.quick.is_none() {
            let heavy = self.too_heavy.as_ref();
            if heavy.is_some_and(|(map, settings)| *settings == self.settings && *map == neobox_store::code_digest(&self.map_code)) {
                self.system_chat("This map is too complex to simulate. Pick another one.");
                return self.room_changed();
            }
            if self.hub.heavy.full(self.owner) {
                self.system_chat("Several matches from your network were too complex to simulate. Try again in a few minutes.");
                return self.room_changed();
            }
        }
        let start = MatchStart {
            seed: rand::random::<u16>() as u32 + 1,
            start_tick: 0,
            tick_hz: self.tick_hz,
            players,
            settings: self.settings.clone(),
            maps,
            intro: true,
            rotation: self.quick.is_some(),
        };
        let m = ServerMatch::with_maps(start.clone(), states);
        self.left.clear();
        self.load.restart();
        info!(room = %self.code, players = start.players.len(), map = %self.map_name, mode = self.settings.game_mode, "match start");
        let records = self.settings.record_mode && standard_physics(&self.settings);
        if self.settings.record_mode && !records && self.map_meta.is_some() {
            self.system_chat("Times are not recorded with changed physics settings.");
        }
        let mut tallies = award::Tallies::default();
        for p in self.players.iter_mut() {
            p.in_match = p.team != TEAM_SPECTATOR;
            if p.in_match {
                tallies.seat(p.id, p.ip, p.account.as_ref().map(|a| a.id));
            }
            p.restart_feed(start.start_tick, Instant::now());
            p.snapshot_at = None;
            p.team_changed = None;
            p.text(&ServerMsg::MatchStart { start: start.clone(), you: p.in_match.then_some(p.id) });
        }
        let now = Instant::now();
        self.started = Some(now);
        self.game = Some(Game {
            m,
            history: VecDeque::with_capacity(HISTORY),
            tape: clips::Tape::new(&start),
            // give clients a moment to set up before the first tick
            next_tick: now + Duration::from_millis(100),
            started: now,
            step_total_us: 0.0,
            step_count: 0,
            step_max_us: 0.0,
            tallies,
            qa: qa_events::EventLog::open(self.players.iter().filter(|p| p.team != TEAM_SPECTATOR).map(|p| (p.id, p.name.clone())).collect()),
            play_counted: false,
            records,
            verdict: None,
        });
        self.room_changed();
    }

    /// Count a library map play once per real match (after `PLAY_MIN_ELAPSED` or on natural completion), if one of
    /// its players has not counted for this map in the last hour (`Hub::plays`): new rooms cannot farm plays.
    fn maybe_count_play(&mut self, natural_finish: bool) {
        let Some(g) = self.game.as_mut() else { return };
        if g.play_counted {
            return;
        }
        if !natural_finish && g.started.elapsed() < PLAY_MIN_ELAPSED {
            return;
        }
        let Some(map_id) = self.map_meta.as_ref().map(|m| m.id).filter(|&id| id > 0) else { return };
        g.play_counted = true;
        // every address in the match spends its hour, so none of them counts again from another room
        let plays = &self.hub.plays;
        let counted = self.players.iter().filter(|p| p.in_match).fold(false, |counted, p| plays.allow((map_id, limit_key(p.ip))) | counted);
        if !counted {
            return;
        }
        let hub = self.hub.clone();
        tokio::spawn(async move {
            if let Err(e) = hub.backend.record_play(map_id).await {
                warn!(map = map_id, "could not count the play: {e}");
            }
        });
    }

    fn end_match(&mut self, reason: &str) {
        if reason == "game over" {
            self.maybe_count_play(true);
        }
        let Some(mut game) = self.game.take() else { return };
        if let Some(log) = game.qa.as_mut() {
            log.finish(&game.m.state, reason);
        }
        info!(room = %self.code, reason, "match end");
        // the end waits for in-flight awards, so each player hears its experience before the match ends
        self.finishing = Some(reason.into());
        self.send_match_end();
    }

    /// Tell everyone the match ended, once no award is still in flight.
    fn send_match_end(&mut self) {
        if self.pending_xp > 0 {
            return;
        }
        let Some(reason) = self.finishing.take() else { return };
        let m = json(&ServerMsg::MatchEnd { reason });
        for p in self.players.iter_mut() {
            p.in_match = false;
            p.send(Out::Text(m.clone()));
        }
        self.room_changed();
    }

    fn frame(&mut self, id: u32, frame: ClientFrame, udp: bool) {
        match frame {
            // pings are answered by the connection (conn.rs binary), never queued behind the room
            ClientFrame::Ping { .. } => {}
            ClientFrame::Input(f) => {
                let Some(g) = self.game.as_mut() else { return };
                let Some(p) = self.players.iter_mut().find(|p| p.id == id) else { return };
                p.heard = true;
                let now = Instant::now();
                if f.ack > p.ack {
                    p.ack = f.ack;
                    p.acked_at = Some(now);
                }
                p.socket_alone = if udp { 0 } else { p.socket_alone + 1 };
                // a frame that came both ways, or after a newer one, has nothing new to say about the clock
                let newer = f.frame > p.margin_frame;
                let to_next = g.next_tick.saturating_duration_since(now).as_secs_f64() * self.tick_hz;
                let mut measured = |margin: i64| {
                    if newer {
                        // fraction of the current tick already elapsed counts against the margin
                        let precise = margin as f64 - (1.0 - to_next.clamp(0.0, 1.0));
                        p.margin16 = (precise * 16.0).round().clamp(-30000.0, 30000.0) as i32;
                        p.margin_frame = f.frame;
                    }
                };
                if !p.in_match {
                    // Spectators still need clock margin feedback so their TickClock tracks the server and interpolates smoothly.
                    measured(f.now as i64 - g.m.tick as i64);
                    return;
                }
                let receipt = g.m.submit(id, &f);
                measured(receipt.margin);
                if !f.changes.is_empty() {
                    p.active = now;
                }
                // the other players learn each accepted change now rather than with the next batch, as they predict;
                // spectators see only what is confirmed
                for &(tick, mask) in &receipt.taken {
                    for q in self.players.iter().filter(|q| q.id != id && q.in_match) {
                        q.send(Out::Binary(ServerFrame::Hint { player: id, tick, mask }.encode()));
                    }
                }
            }
        }
    }

    /// Quick-play rooms play whenever someone is in them.
    fn quick_start(&mut self) {
        if self.quick.is_some() && self.game.is_none() && self.players.iter().any(|p| p.team != TEAM_SPECTATOR) {
            self.start_match();
        }
    }

    /// Quick play: removes players who changed no input and said nothing
    /// for [`IDLE_LIMIT`], so idle players do not hold slots.
    fn kick_idle(&mut self) {
        if self.quick.is_none() {
            return;
        }
        let idle: Vec<u32> =
            self.players.iter().filter(|p| p.live().is_some() && p.active.elapsed() > IDLE_LIMIT).map(|p| p.id).collect();
        for id in idle {
            if let Some(p) = self.player(id) {
                p.text(&ServerMsg::Kicked { reason: "You were removed from the room for being idle too long".into() });
                p.send(Out::Close(close::IDLE));
            }
            self.remove(id, "idle");
        }
    }

    /// Experience for a finished game: custom matches at their end, the
    /// quick-play rotation at the end of each game.
    fn award(&mut self, quick: bool) {
        let Some(g) = self.game.as_ref() else { return };
        // whoever was in the match when the result was decided is paid for the team they had then: changing team after
        // that gains nothing, and who came later is not in that round
        let round = g.verdict.as_ref().unwrap_or(&g.m.state.round);
        let gs = &g.m.start.settings;
        // a game one player had to themselves says nothing about how they play
        let contested = g.tallies.contested();
        let mut games = Vec::new();
        let awards: Vec<(u32, i32, u32)> = self
            .players
            .iter()
            .filter_map(|p| {
                let r = if quick { award::quick_award(round, gs.game_mode, p.id) } else { award::match_award(round, gs, p.id) };
                let (place, xp) = r?;
                if let Some(a) = p.account.as_ref().filter(|_| contested) {
                    if let Some(stats) = g.tallies.game(p.id, place) {
                        games.push((a.id, stats));
                    }
                }
                Some((p.id, place, xp))
            })
            .collect();
        for (account, stats) in games {
            let hub = self.hub.clone();
            tokio::spawn(async move {
                if let Err(e) = hub.record_stats(account, stats).await {
                    warn!(account, error = %e, "could not record player stats");
                }
            });
        }
        if let Some(g) = self.game.as_mut() {
            g.tallies.reset();
        }
        for (id, placement, xp) in awards {
            let Some(p) = self.players.iter_mut().find(|p| p.id == id) else { continue };
            match &p.account {
                Some(a) => {
                    let (hub, tx, account) = (self.hub.clone(), self.tx.clone(), a.id);
                    self.pending_xp += 1;
                    let pending = PendingAward { placement, quick };
                    tokio::spawn(async move {
                        let result = hub.backend.grant_xp(account, xp).await;
                        let _ = tx.send(RoomCmd::XpGranted { player: id, award: pending, result });
                    });
                }
                // guests keep their (capped) experience in their browser
                None => p.text(&ServerMsg::Xp(XpAward { placement, gained: xp, xp: None, level: 0, limit: None, quick })),
            }
        }
    }

    /// The store answered an account's award: record it, then end the match if nothing is left in flight.
    fn xp_granted(&mut self, id: u32, award: PendingAward, result: Result<XpGrant, String>) {
        self.pending_xp -= 1;
        self.record_xp(id, award, result);
        self.send_match_end();
    }

    /// Record an account's new XP and tell the player.
    fn record_xp(&mut self, id: u32, award: PendingAward, result: Result<XpGrant, String>) {
        let Some(p) = self.players.iter_mut().find(|p| p.id == id) else { return };
        let grant = match result {
            Ok(g) => g,
            Err(e) => {
                warn!(room = %self.code, player = id, "could not grant experience: {e}");
                return;
            }
        };
        let levels_changed = p.xp.map(level_of) != Some(level_of(grant.total));
        p.xp = Some(grant.total);
        let msg = XpAward {
            placement: award.placement,
            gained: grant.granted,
            xp: Some(grant.total),
            level: level_of(grant.total),
            limit: grant.limit.map(|l| if l == neobox_store::XpLimit::Short { "short" } else { "long" }.to_string()),
            quick: award.quick,
        };
        p.text(&ServerMsg::Xp(msg));
        if levels_changed {
            self.room_changed();
        }
    }

    /// A library map the host asked for arrived: check the host may still change the map, then use it.
    fn library_map_loaded(&mut self, id: u32, result: Result<(RoomMap, State), String>) {
        if !self.is_host(id) {
            return self.error(id, "not_host", "Only the host can change the map");
        }
        if self.game.is_some() {
            return self.error(id, "in_match", "Wait for the match to end");
        }
        let (found, state) = match result {
            Ok(m) => m,
            Err(e) => return self.error(id, "bad_map", &format!("Could not load the map: {e}")),
        };
        self.map_meta = Some(map_meta_of(&found));
        self.map_name = map_label(Some(found.name.as_str()));
        self.map_code = found.code;
        self.map_state = Some(state);
        self.system_chat(&format!("Map changed to {}", self.map_name));
        self.room_changed();
    }

    /// Fastest Times: a finish that beats every time the room has announced for
    /// that player on this library map is a personal best. Signed-in players'
    /// bests are kept by the store, which says whether one is theirs; guests
    /// have nowhere to keep one, so the room announces it alone.
    fn check_records(&mut self) {
        let Some(map) = self.map_meta.as_ref().map(|m| m.id).filter(|&id| id > 0) else { return };
        let Some(g) = self.game.as_ref() else { return };
        if !g.records {
            return;
        }
        let finishes: Vec<(u32, i64)> =
            g.m.state.round.players.iter().filter(|(_, r)| r.best_finish_time > 0.0).map(|(id, r)| (id, r.best_finish_time as i64)).collect();
        let mut found = Vec::new();
        for (id, ticks) in finishes {
            let Some(p) = self.players.iter_mut().find(|p| p.id == id) else { continue };
            if p.record_seen.is_some_and(|(m, best)| m == map && best <= ticks) {
                continue;
            }
            p.record_seen = Some((map, ticks));
            found.push((p.name.clone(), p.account.as_ref().map(|a| a.id), ticks));
        }
        for (name, account, ticks) in found {
            match account {
                Some(account) => {
                    let (hub, tx) = (self.hub.clone(), self.tx.clone());
                    let code = neobox_store::code_digest(&self.map_code);
                    tokio::spawn(async move {
                        let result = hub.backend.save_record(RecordBody { account, map, code, ticks }).await;
                        let _ = tx.send(RoomCmd::RecordSaved { name, ticks, result });
                    });
                }
                None => self.system_chat(&personal_best_line(&name, ticks)),
            }
        }
    }

    fn run_ticks(&mut self) {
        let period = Duration::from_secs_f64(1.0 / self.tick_hz);
        let mut steps = 0;
        loop {
            let Some(g) = self.game.as_mut() else { return };
            let now = Instant::now();
            if now < g.next_tick {
                break;
            }
            if steps >= 5 {
                // far behind (machine stalled): drop the backlog instead of bursting
                g.next_tick = now + period;
                break;
            }
            let t0 = Instant::now();
            let before = g.qa.is_some().then(|| g.m.state.clone());
            let data = g.m.step();
            if let (Some(log), Some(prev)) = (g.qa.as_mut(), before) {
                log.record(g.m.tick, &prev, &g.m.state);
            }
            g.tallies.observe(&g.m.state.round, period.as_secs_f64());
            if g.m.state.round.game_over <= -1.0 {
                g.verdict = None;
            } else if g.verdict.is_none() {
                g.verdict = Some(g.m.state.round.clone());
            }
            let us = t0.elapsed().as_secs_f64() * 1e6;
            g.step_total_us += us;
            g.step_count += 1;
            g.step_max_us = g.step_max_us.max(us);
            let stop = self.hub.too_heavy(&self.load, us, Instant::now()).or(g.m.overloaded().then_some(Stop::TooComplex));
            g.history.push_back(data);
            let clip_from = g.tape.stepped(&g.m);
            while g.history.len() > HISTORY && g.history.front().is_some_and(|d| d.tick < clip_from) {
                g.history.pop_front();
            }
            g.next_tick += period;
            steps += 1;
            let checksum = (g.m.tick % CHECKSUM_INTERVAL == 0).then(|| g.m.checksum());
            let outcome = g.m.last_outcome;
            let quick_game_over = self.quick.is_some() && g.m.state.round.game_over == QUICK_AWARD_TICK;
            let rotation_index = g.m.state.round.map_index;
            self.check_records();
            self.send_batches(checksum);
            if let Some(stop) = stop {
                let (line, reason) = match stop {
                    Stop::TooComplex => ("This map is too complex to simulate, so the match was stopped.", "map too complex"),
                    Stop::ServerFull => ("The server is too busy to run this match, so it was stopped.", "server busy"),
                };
                warn!(room = %self.code, map = %self.map_name, ?stop, "match stopped");
                self.system_chat(line);
                if self.quick.is_none() {
                    self.hub.heavy.allow(self.owner);
                    // a busy server says nothing against the map
                    if stop == Stop::TooComplex {
                        self.too_heavy = Some((neobox_store::code_digest(&self.map_code), self.settings.clone()));
                    }
                }
                self.end_match(reason);
                return;
            }
            if quick_game_over {
                self.award(true);
            }
            if outcome == Outcome::NewRound && !self.rotation.is_empty() {
                let m = &self.rotation[rotation_index as usize % self.rotation.len()];
                if m.name != self.map_name || m.code != self.map_code {
                    self.map_name = m.name.clone();
                    self.map_code = m.code.clone();
                    self.map_state = Some(m.state.clone());
                    self.room_changed();
                }
            }
            if outcome == Outcome::MatchOver {
                self.award(false);
                self.end_match("game over");
                return;
            }
        }
    }

    /// Sends each player the confirmed ticks they lack, or a snapshot when they are too far behind for that.
    fn send_batches(&mut self, checksum: Option<u64>) {
        let Some(g) = self.game.as_ref() else { return };
        let now = Instant::now();
        let latest = g.m.tick; // ticks below are confirmed
        let first_kept = g.history.front().map_or(latest, |d| d.tick);
        let mut state = None;
        for p in self.players.iter_mut() {
            // held slots get nothing until their connection resumes
            let Some(c) = p.live() else { continue };
            let mut udp = c.stats.udp.load(Ordering::Relaxed);
            if !udp {
                // a channel that opens later starts its count afresh
                p.socket_alone = 0;
            } else if p.udp_stalled(now) {
                info!(room = %self.code, player = p.id, rtt = c.stats.rtt(), alone = p.socket_alone, "data channel stalled: back to the WebSocket");
                c.stats.udp.store(false, Ordering::Relaxed);
                c.send(Out::DropUdp);
                udp = false;
            }
            // until the first confirmed tick, batches follow the start or snapshot message on the socket: over the data
            // channel they would overtake it and read as a gap in the client's old session
            let udp = udp && p.acked_at.is_some();
            if udp && p.acked_at.is_some_and(|at| now.duration_since(at) > UDP_QUIET) {
                p.both_until = Some(now + UDP_BOTH);
            }
            let ws = !udp || p.both_until.is_some_and(|t| now < t);
            // over the unreliable data channel every unconfirmed tick is resent (a few bytes each), so a lost packet
            // costs nothing; the socket gets each tick once
            let from = p.ack;
            let ws_from = p.ws_sent.map_or(from, |s| (s + 1).max(from));
            // measured from what the client confirmed, on either path: a frozen page confirms nothing, and batches for
            // it would pile up on the socket
            let behind = from < first_kept || latest.saturating_sub(p.ack) > MAX_CATCHUP;
            if p.wanted.is_some() || behind {
                // a page that has not answered the last snapshot is frozen: another would only queue up behind it
                let answered = p.heard || p.snapshot_at.is_none();
                let asked = matches!(p.wanted, Some(Wanted::Resync(_)));
                let gap = if asked { p.resync_gap(now) } else { SNAPSHOT_GAP };
                if (p.wanted.is_some() || answered) && p.snapshot_at.is_none_or(|t| now.duration_since(t) >= gap) {
                    if asked {
                        p.resyncs = if p.resyncing(now) { p.resyncs.saturating_add(1) } else { 1 };
                        p.resynced_at = Some(now);
                    }
                    let (why, reason) = match &p.wanted {
                        Some(Wanted::Team) => ("team", None),
                        Some(Wanted::Resync(r)) => ("resync", r.as_deref()),
                        None => ("behind", None),
                    };
                    info!(room = %self.code, player = p.id, why, ?reason, "sending a snapshot");
                    let state = state.get_or_insert_with(|| g.m.snapshot());
                    p.text(&snapshot_msg(g, p.id, p.in_match, state));
                    p.restart_feed(latest, now);
                    p.snapshot_at = Some(now);
                }
                continue;
            }
            let check = checksum.map(|hash| ServerFrame::Checksum { tick: latest, hash }.encode());
            for (over, from, way) in [(udp, from, Out::Binary as fn(Vec<u8>) -> Out), (ws, ws_from, Out::WsBinary)] {
                if !over || from >= latest {
                    continue;
                }
                // the history holds consecutive ticks
                let ticks: Vec<TickData> = g.history.range((from - first_kept) as usize..).cloned().collect();
                let batch = ServerFrame::Batch { ticks, input_ack: g.m.input_ack(p.id), margin16: p.margin16, margin_frame: p.margin_frame };
                p.send(way(batch.encode()));
                if let Some(c) = &check {
                    p.send(way(c.clone()));
                }
            }
            p.ws_sent = ws.then_some(latest - 1);
        }
    }

    fn admin(&mut self, cmd: AdminCmd) {
        info!(room = %self.code, ?cmd, "admin command");
        match cmd {
            AdminCmd::Close => {
                self.system_chat("This room was closed by an administrator");
                for p in &self.players {
                    p.send(Out::Text(json(&ServerMsg::Kicked { reason: "Room closed by an administrator".into() })));
                }
                self.closed = true;
            }
            AdminCmd::Kick { player, ban } => self.kick(player, ban, None),
            AdminCmd::EndMatch => self.end_match("ended by an administrator"),
            AdminCmd::SetTickRate { hz } => {
                if valid_tick_hz(hz) {
                    if self.game.is_some() {
                        self.next_tick_hz = Some(hz);
                        self.system_chat(&format!("Tick rate set to {hz} Hz (applies from the next match)"));
                    } else {
                        self.tick_hz = hz;
                        for p in &self.players {
                            p.text(&ServerMsg::TickRate { tick_hz: hz });
                        }
                    }
                    self.room_changed();
                }
            }
            AdminCmd::Say { text } => {
                let text: String = text.chars().take(MAX_CHAT_LEN).collect();
                self.keep_chat("admin", &text);
                self.system_chat(&format!("[admin] {text}"));
            }
            AdminCmd::SetHost { player } => {
                // the administrator's choice stands when an away host comes back
                self.away_host = None;
                self.make_host(player);
            }
            AdminCmd::SetMaxPlayers { max } => {
                self.max_players = max.clamp(1, self.hub.cfg.max_players);
                self.room_changed();
            }
            AdminCmd::SetTeam { player, team } => {
                if let Err(e) = self.move_to_team(player, team) {
                    warn!(room = %self.code, player, "admin team change refused: {e}");
                }
            }
            AdminCmd::Unban { name } => {
                let before = self.bans.len();
                self.bans.retain(|b| !b.name.eq_ignore_ascii_case(&name));
                if self.bans.len() != before {
                    self.system_chat(&format!("{name} was unbanned"));
                    self.room_changed();
                }
            }
        }
    }

    fn update_summary(&mut self) {
        for p in self.players.iter_mut() {
            let (bi, bo) = p.live().map_or((0, 0), |c| {
                (c.stats.bytes_in.load(Ordering::Relaxed), c.stats.bytes_out.load(Ordering::Relaxed))
            });
            p.rate = (bi.saturating_sub(p.last_bytes.0), bo.saturating_sub(p.last_bytes.1));
            p.last_bytes = (bi, bo);
        }
        let mut s = self.summary.lock().unwrap();
        s.code = self.code.clone();
        s.name = self.name.clone();
        s.password = self.password.is_some();
        s.public = self.public;
        s.max_players = self.max_players;
        s.in_match = self.game.is_some();
        s.tick_hz = self.tick_hz;
        s.map_name = self.map_name.clone();
        s.map_id = self.map_meta.as_ref().map(|m| m.id);
        s.game_mode = self.settings.game_mode;
        s.created_ms = self.created;
        s.settings = Some(self.settings.clone());
        s.bans = self.bans.iter().map(|b| b.name.clone()).collect();
        s.quick = self.quick.clone();
        s.jukebox = self.jukebox.as_ref().map(|j| JukeboxInfo { video: j.video.clone(), title: j.title.clone() });
        s.bytes_in_per_s = self.players.iter().map(|p| p.rate.0).sum();
        s.bytes_out_per_s = self.players.iter().map(|p| p.rate.1).sum();
        s.recent_chat = self.chat_log.iter().cloned().collect();
        if self.game.is_some() {
            self.active = Instant::now();
        }
        match &mut self.game {
            Some(g) => {
                s.tick = g.m.tick;
                s.step_avg_us = if g.step_count > 0 { g.step_total_us / g.step_count as f64 } else { 0.0 };
                s.step_max_us = g.step_max_us;
                s.match_seconds = g.started.elapsed().as_secs_f64();
                let r = &g.m.state.round;
                s.round = Some(serde_json::json!({
                    "intro": r.intro, "round_over": r.round_over, "game_over": r.game_over,
                    "round": r.round_number, "winner": r.winner, "red": r.red, "blue": r.blue,
                    "players": r.players.iter().map(|(id, p)| serde_json::json!({
                        "id": id, "team": p.team, "kills": p.kills, "wins": p.wins, "lives": p.lives, "alive": p.alive
                    })).collect::<Vec<_>>(),
                    "bodies": g.m.state.bodies.len(), "projectiles": g.m.state.projectiles.len(),
                }));
                g.step_total_us = 0.0;
                g.step_count = 0;
                g.step_max_us = 0.0;
            }
            None => {
                s.tick = 0;
                s.step_avg_us = 0.0;
                s.step_max_us = 0.0;
                s.match_seconds = 0.0;
                s.round = None;
            }
        }
        drop(s);
        self.publish_players();
    }

    /// Copies the player list into the shared summary right away, so the
    /// room list, quick-play matching and friends' presence see joins and
    /// leaves before the next once-a-second refresh.
    fn publish_players(&self) {
        let mask = |id: u32| self.game.as_ref().map_or(0, |g| g.m.current_mask(id));
        let players = self
            .players
            .iter()
            .map(|p| PlayerSummary {
                id: p.id,
                name: p.name.clone(),
                team: p.team,
                host: self.host == Some(p.id),
                ping_ms: p.live().map_or(0, |c| c.stats.rtt()),
                ip: p.ip.to_string(),
                bytes_in_per_s: p.rate.0,
                bytes_out_per_s: p.rate.1,
                margin_ticks: p.margin16 as f64 / 16.0,
                transport: (if p.live().is_some_and(|c| c.stats.udp.load(Ordering::Relaxed)) { "udp" } else { "ws" }).to_string(),
                input_mask: mask(p.id),
                connected: p.live().is_some(),
                connected_s: p.live().map_or(0, |c| c.connected.elapsed().as_secs()),
                in_match: p.in_match,
                account: p.account.as_ref().map(|a| a.id),
                color: p.color,
            })
            .collect();
        let host_country = self.host.and_then(|h| self.players.iter().find(|p| p.id == h)).and_then(|p| self.hub.geo.country(p.ip));
        let mut s = self.summary.lock().unwrap();
        s.players = players;
        s.host_country = host_country;
        s.active = Some(self.active);
    }
}

pub fn json<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).unwrap_or_default()
}

/// The name of a map as others see it: invisible, bidi and angle-bracket characters removed, trimmed and at most
/// 60 characters. A name with nothing visible left reads as the default.
fn map_label(name: Option<&str>) -> String {
    let label: String = name.map(clean_label).unwrap_or_default().trim().chars().take(60).collect();
    if label.is_empty() { "Custom map".into() } else { label }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conn::tests::start;
    use crate::hub::ConnStats;
    use crate::rotation::{ModeMeta, QuickMode};

    /// A connection from `ip`; the test reads what the room sends it through the receiver.
    fn conn(name: &str, ip: &str) -> (ConnInfo, mpsc::UnboundedReceiver<Out>) {
        let (out, rx) = mpsc::unbounded_channel();
        let info = ConnInfo {
            name: name.into(),
            out,
            stats: Arc::new(ConnStats::default()),
            ip: ip.parse::<IpAddr>().unwrap(),
            connected: Instant::now(),
            account: None,
            color: None,
            xp: None,
            browser: None,
        };
        (info, rx)
    }

    fn new_room(hub: Arc<Hub>) -> RoomHandle {
        spawn(hub, "TEST01".into(), "127.0.0.1".parse().unwrap(), "test".into(), None, 8, false, RoomSetup::Custom { map: None, defaults: None })
    }

    async fn join(room: &RoomHandle, info: ConnInfo) -> u32 {
        let (reply, rx) = oneshot::channel();
        let _ = room.tx.send(RoomCmd::Join { conn: info, password: None, resume: None, reply });
        rx.await.unwrap().unwrap().0
    }

    /// Whether a connection's data channel is dropped, and the kinds of message (`t`) it got, in order.
    fn drain(rx: &mut mpsc::UnboundedReceiver<Out>) -> (bool, Vec<String>, usize, usize) {
        let (mut dropped, mut kinds, mut udp, mut ws) = (false, Vec::new(), 0, 0);
        while let Ok(o) = rx.try_recv() {
            match o {
                Out::DropUdp => dropped = true,
                Out::Text(t) => {
                    let v: serde_json::Value = serde_json::from_str(&t).unwrap();
                    kinds.push(v["t"].as_str().unwrap_or_default().to_string());
                }
                Out::Binary(_) => udp += 1,
                Out::WsBinary(_) => ws += 1,
                Out::Close(_) => {}
            }
        }
        (dropped, kinds, udp, ws)
    }

    const MAP: &str = include_str!("../../../maps/01-proving-grounds.json");

    /// A running one-player match on a built-in map; returns the room, the player and its connection.
    async fn running_match(hub: Arc<Hub>) -> (RoomHandle, u32, ConnInfo, mpsc::UnboundedReceiver<Out>) {
        let map: serde_json::Value = serde_json::from_str(MAP).unwrap();
        let code = MapData::from_json(&map["map"]).unwrap().to_code();
        let room = new_room(hub);
        let (host, mut rx) = conn("Host", "10.0.0.1");
        let id = join(&room, host.clone()).await;
        for msg in [ClientMsg::SetMap { code, name: None }, ClientMsg::Start] {
            let _ = room.tx.send(RoomCmd::Msg { player: id, msg, out: host.out.clone() });
        }
        settle(&room).await;
        assert!(drain(&mut rx).1.contains(&"match_start".to_string()));
        (room, id, host, rx)
    }

    /// The client confirms the ticks below `ack`, over the way its connection uses.
    fn confirm(room: &RoomHandle, player: u32, info: &ConnInfo, ack: u32) {
        confirm_over(room, player, info, ack, info.stats.udp.load(Ordering::Relaxed));
    }

    fn confirm_over(room: &RoomHandle, player: u32, info: &ConnInfo, ack: u32, udp: bool) {
        let frame = ClientFrame::Input(InputFrame { ack, now: ack, frame: ack.max(1), changes: Vec::new() });
        let _ = room.tx.send(RoomCmd::Frame { player, frame, udp, out: info.out.clone() });
    }

    /// What went out since the last look: the channel was given up, frames over it, and the ticks sent over the socket.
    fn sent(rx: &mut mpsc::UnboundedReceiver<Out>) -> (bool, usize, Vec<u32>) {
        let (mut dropped, mut udp, mut ws) = (false, 0, Vec::new());
        while let Ok(o) = rx.try_recv() {
            match o {
                Out::DropUdp => dropped = true,
                Out::Binary(_) => udp += 1,
                Out::WsBinary(b) => {
                    if let Ok(ServerFrame::Batch { ticks, .. }) = ServerFrame::decode(&b) {
                        ws.extend(ticks.iter().map(|t| t.tick));
                    }
                }
                _ => {}
            }
        }
        (dropped, udp, ws)
    }

    #[tokio::test]
    async fn stalled_data_channel_falls_back_to_the_socket() {
        let (hub, _) = start().await;
        let (room, id, info, mut rx) = running_match(hub).await;
        info.stats.udp.store(true, Ordering::Relaxed);
        // confirmed ticks move the feed to the data channel
        tokio::time::sleep(Duration::from_millis(300)).await;
        confirm(&room, id, &info, 3);
        // a tick may run before the room reads the confirmation: what it sent on the socket is not what follows it
        settle(&room).await;
        drain(&mut rx);
        // a client that keeps confirming is served over the channel alone
        for ack in 4..=8 {
            tokio::time::sleep(Duration::from_millis(40)).await;
            confirm(&room, id, &info, ack);
        }
        settle(&room).await;
        let (dropped, _, udp, ws) = drain(&mut rx);
        assert!(!dropped && udp > 0 && ws == 0, "dropped {dropped}, udp {udp}, ws {ws}");
        // then nothing is confirmed any more: the socket carries every unconfirmed tick as well, each once, and the channel stays
        tokio::time::sleep(Duration::from_millis(900)).await;
        let (dropped, udp, ws) = sent(&mut rx);
        assert!(!dropped && udp > 0, "dropped {dropped}, udp {udp}");
        assert_eq!(ws.first(), Some(&8), "the socket must start at the first unconfirmed tick");
        assert!(ws.windows(2).all(|w| w[1] == w[0] + 1), "each tick once: {ws:?}");
        // the client answers, but over the socket alone: it is the channel that is dead
        for ack in 9..9 + UDP_DEAD {
            confirm_over(&room, id, &info, ack, false);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        let (dropped, ..) = sent(&mut rx);
        assert!(dropped, "the stalled channel was kept");
        assert!(!info.stats.udp.load(Ordering::Relaxed));
    }

    #[tokio::test]
    async fn a_busy_page_keeps_its_data_channel() {
        let (hub, _) = start().await;
        let (room, id, info, mut rx) = running_match(hub).await;
        info.stats.udp.store(true, Ordering::Relaxed);
        tokio::time::sleep(Duration::from_millis(300)).await;
        confirm(&room, id, &info, 3);
        // two seconds without a word on either way, then it answers on both
        tokio::time::sleep(Duration::from_millis(2000)).await;
        confirm(&room, id, &info, 50);
        confirm_over(&room, id, &info, 50, false);
        tokio::time::sleep(Duration::from_millis(300)).await;
        let (dropped, udp, _) = sent(&mut rx);
        assert!(!dropped && udp > 0, "dropped {dropped}, udp {udp}");
    }

    /// Players predict, so a key change that reached them with its batch alone would be corrected later. Spectators do not.
    #[tokio::test]
    async fn a_key_change_goes_ahead_of_its_batch_to_the_other_players() {
        let (hub, _) = start().await;
        let (room, id, host, mut host_rx) = running_match(hub).await;
        let (guest, mut rx) = conn("Guest", "10.0.0.2");
        join(&room, guest).await;
        let (watcher, mut watcher_rx) = conn("Watcher", "10.0.0.3");
        let watching = join(&room, watcher.clone()).await;
        send(&room, watching, &watcher, ClientMsg::SetTeam { team: TEAM_SPECTATOR });
        settle(&room).await;
        let frame = ClientFrame::Input(InputFrame { ack: 0, now: 0, frame: 1, changes: vec![(1, 0, 5)] });
        let _ = room.tx.send(RoomCmd::Frame { player: id, frame, udp: false, out: host.out.clone() });
        settle(&room).await;
        let hints = |rx: &mut mpsc::UnboundedReceiver<Out>| -> Vec<(u32, u8)> {
            std::iter::from_fn(|| rx.try_recv().ok())
                .filter_map(|o| match o {
                    Out::Binary(b) => match ServerFrame::decode(&b) {
                        Ok(ServerFrame::Hint { player, mask, .. }) => Some((player, mask)),
                        _ => None,
                    },
                    _ => None,
                })
                .collect()
        };
        assert_eq!(hints(&mut rx), [(id, 5)]);
        assert_eq!(hints(&mut watcher_rx), []);
        assert_eq!(hints(&mut host_rx), [], "the sender knows its own keys");
    }

    #[tokio::test]
    async fn frozen_page_gets_one_snapshot_until_it_answers() {
        let (hub, _) = start().await;
        let (room, id, info, mut rx) = running_match(hub).await;
        let snapshots = |rx: &mut mpsc::UnboundedReceiver<Out>| drain(rx).1.iter().filter(|k| *k == "snapshot").count();
        // 3 s without an answer is one snapshot; 3 s more add none
        tokio::time::sleep(Duration::from_millis(7000)).await;
        assert_eq!(snapshots(&mut rx), 1);
        // the page runs again: it answers from the old tick and gets a fresh snapshot
        confirm(&room, id, &info, 1);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(snapshots(&mut rx), 1);
    }

    #[tokio::test]
    async fn snapshot_requests_are_spaced() {
        let (hub, _) = start().await;
        let (room, id, info, mut rx) = running_match(hub).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        for _ in 0..50 {
            let _ = room.tx.send(RoomCmd::Msg { player: id, msg: ClientMsg::Resync { reason: None }, out: info.out.clone() });
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let n = drain(&mut rx).1.iter().filter(|k| *k == "snapshot").count();
        assert!((1..=2).contains(&n), "{n} snapshots in half a second");
    }

    /// The connection, from the browser with key `key`.
    fn from_browser(mut info: ConnInfo, key: u128) -> ConnInfo {
        info.browser = Some(key);
        info
    }

    #[tokio::test]
    async fn a_page_that_keeps_asking_for_snapshots_waits_longer_each_time() {
        let (hub, _) = start().await;
        let (room, id, info, mut rx) = running_match(hub).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        drain(&mut rx);
        let ask = || send(&room, id, &info, ClientMsg::Resync { reason: None });
        let snapshots = |rx: &mut mpsc::UnboundedReceiver<Out>| drain(rx).1.iter().filter(|k| *k == "snapshot").count();
        // asked once, it comes at once
        ask();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(snapshots(&mut rx), 1);
        // asked all the time, one comes a second later and the next two seconds after that
        for _ in 0..35 {
            ask();
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let more = snapshots(&mut rx);
        assert!((1..=2).contains(&more), "{more} snapshots in three and a half seconds");
    }

    /// With others in the room, a start right after another waits out [`RESTART_GAP`]; a host alone, or one whose last
    /// start is a while ago, starts as before.
    #[tokio::test]
    async fn a_start_right_after_another_waits_when_others_are_in_the_room() {
        let (hub, _) = start().await;
        let (room, id, host, mut rx) = running_match(hub).await;
        let restart = || {
            send(&room, id, &host, ClientMsg::EndMatch);
            send(&room, id, &host, ClientMsg::Start);
        };
        let starts = |rx: &mut mpsc::UnboundedReceiver<Out>| drain(rx).1.iter().filter(|k| *k == "match_start").count();
        restart();
        settle(&room).await;
        assert_eq!(starts(&mut rx), 1, "alone");
        let (guest, _guest_rx) = conn("Guest", "10.0.0.2");
        let other = join(&room, guest.clone()).await;
        send(&room, other, &guest, ClientMsg::SetTeam { team: TEAM_SPECTATOR });
        settle(&room).await;
        starts(&mut rx);
        restart();
        settle(&room).await;
        assert_eq!(starts(&mut rx), 0, "no second map for the watcher right after the first");
        tokio::time::sleep(RESTART_GAP + Duration::from_millis(200)).await;
        assert_eq!(starts(&mut rx), 1, "it starts by itself");
        tokio::time::sleep(RESTART_GAP).await;
        restart();
        settle(&room).await;
        assert_eq!(starts(&mut rx), 1, "after a match of a few seconds a restart is immediate");
    }

    #[tokio::test]
    async fn a_guest_seat_and_its_host_role_stay_with_their_browser() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, _rx) = conn("Erol", "203.0.113.7");
        let host = from_browser(host, 1);
        let out = host.out.clone();
        let id = join(&room, host).await;
        // a stranger of the same name behind the same address, and the host's browser in a second tab
        let (stranger, _rx2) = conn("Erol", "203.0.113.7");
        let stranger = join(&room, from_browser(stranger, 2)).await;
        let (tab, _rx3) = conn("Erol", "203.0.113.7");
        let tab = from_browser(tab, 1);
        let tab_out = tab.out.clone();
        let tab = join(&room, tab).await;
        assert!(tab != id && stranger != id, "the key alone never takes a seat that is connected");
        let _ = room.tx.send(RoomCmd::Leave { player: tab, out: tab_out });
        // the host's socket dies: the stranger gets neither the role nor the held seat
        let _ = room.tx.send(RoomCmd::Lost { player: id, out, leaving: false });
        for other in [from_browser(conn("Erol", "203.0.113.7").0, 3), conn("Erol", "203.0.113.7").0] {
            assert_ne!(join(&room, other).await, id);
        }
        settle(&room).await;
        assert_eq!(host_of(&room), Some(id));
        // the host, on another network and without the token
        assert_eq!(join(&room, from_browser(conn("Erol", "198.51.100.4").0, 1)).await, id);
    }

    #[tokio::test]
    async fn guest_back_before_the_old_link_died_keeps_one_seat() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (guest, _rx) = conn("Erol", "10.0.0.2");
        let out = guest.out.clone();
        let old = join(&room, from_browser(guest, 1)).await;
        // the network changed: the new connection joins while the old one still looks alive, then the old one times out
        let (back, _rx2) = conn("Erol", "10.0.0.3");
        let new = join(&room, from_browser(back, 1)).await;
        let _ = room.tx.send(RoomCmd::Lost { player: old, out, leaving: false });
        settle(&room).await;
        let summary = room.summary.lock().unwrap().clone();
        let seats: Vec<(u32, bool)> = summary.players.iter().map(|p| (p.id, p.host)).collect();
        assert_eq!(seats, [(new, true)], "one seat, which is now the host");
    }

    #[tokio::test]
    async fn a_room_that_panics_leaves_the_list_and_lets_its_players_go() {
        let (hub, _) = start().await;
        let room = new_room(hub.clone());
        hub.rooms.lock().unwrap().insert("TEST01".into(), room.clone());
        let (info, mut rx) = conn("Ann", "10.0.0.1");
        join(&room, info).await;
        let _ = room.tx.send(RoomCmd::Panic);
        room.tx.closed().await;
        assert!(hub.room("TEST01").is_none());
        assert!(drain(&mut rx).1.iter().any(|kind| kind == "left"));
    }

    /// Own team changes mid-match are spaced; the host's moves are not; leaving Lives teams and coming back does not
    /// start the player over at once.
    #[tokio::test]
    async fn team_changes_mid_match_are_spaced_and_rejoining_waits() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut host_rx) = conn("Host", "10.0.0.1");
        let id = join(&room, host.clone()).await;
        send(&room, id, &host, ClientMsg::SetMode { mode: mode::LIVES_TEAMS });
        send(&room, id, &host, ClientMsg::SetMap { code: MapData::default().to_code(), name: None });
        send(&room, id, &host, ClientMsg::Start);
        let (guest, mut rx) = conn("Guest", "10.0.0.2");
        let guest = from_browser(guest, 1);
        let other = join(&room, guest.clone()).await;
        send(&room, other, &guest, ClientMsg::SetTeam { team: TEAM_SPECTATOR });
        send(&room, other, &guest, ClientMsg::SetTeam { team: TEAM_RED });
        assert!(told(&room, &mut rx, "You can change team again in 30 seconds").await);
        for team in [TEAM_RED, TEAM_BLUE, TEAM_RED] {
            send(&room, id, &host, ClientMsg::MovePlayer { player: other, team });
        }
        assert!(codes(&room, &mut host_rx).await.is_empty());

        let _ = room.tx.send(RoomCmd::Leave { player: other, out: guest.out.clone() });
        // another address does not end the wait of the same browser
        let (back, mut rx) = conn("Guest", "198.51.100.2");
        let again = join(&room, from_browser(back, 1)).await;
        assert!(told(&room, &mut rx, "so you are watching. You can join a team in 30 seconds").await);
        let summary = room.summary.lock().unwrap().clone();
        assert!(summary.players.iter().any(|p| p.id == again && p.team == TEAM_SPECTATOR && !p.in_match));
    }

    /// A name two players share picks neither: the host would not know whom the command hit.
    #[tokio::test]
    async fn commands_refuse_a_name_several_players_have() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut rx) = conn("Ann", "10.0.0.1");
        let id = join(&room, host.clone()).await;
        // a guest's name is numbered, but an account keeps its own
        join(&room, conn("Bo", "10.0.0.2").0).await;
        join(&room, signed_in(conn("bo", "10.0.0.3").0, 3)).await;
        say(&room, id, &host.out, "/kick Bo");
        assert!(told(&room, &mut rx, "Several players are called").await);
        assert_eq!(room.summary.lock().unwrap().players.len(), 3);
    }

    #[tokio::test]
    async fn eviction_frees_the_held_seat() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, _rx) = conn("Host", "10.0.0.1");
        join(&room, host).await;
        let (guest, _rx2) = conn("Guest", "10.0.0.2");
        let out = guest.out.clone();
        let id = join(&room, guest).await;
        let _ = room.tx.send(RoomCmd::Lost { player: id, out, leaving: false });
        let _ = room.tx.send(RoomCmd::Evict(Evict::Ip("::ffff:10.0.0.2".parse().unwrap())));
        settle(&room).await;
        assert_eq!(room.summary.lock().unwrap().players.len(), 1);
        // a seat still connected goes too: its socket may no longer say which account it holds
        join(&room, signed_in(conn("Ann", "10.0.0.3").0, 7)).await;
        let _ = room.tx.send(RoomCmd::Evict(Evict::Account(7)));
        settle(&room).await;
        assert_eq!(room.summary.lock().unwrap().players.len(), 1);
    }

    #[tokio::test]
    async fn team_flips_mid_match_send_paced_snapshots() {
        let (hub, _) = start().await;
        let (room, id, info, mut rx) = running_match(hub).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        drain(&mut rx);
        let began = Instant::now();
        for i in 0..50 {
            let msg = ClientMsg::SetTeam { team: if i % 2 == 0 { TEAM_SPECTATOR } else { TEAM_FFA } };
            let _ = room.tx.send(RoomCmd::Msg { player: id, msg, out: info.out.clone() });
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let kinds = drain(&mut rx).1;
        let count = |kind: &str| kinds.iter().filter(|k| *k == kind).count();
        // however long the flips took: one snapshot per gap, one lobby state per gap
        let gaps = |gap: Duration| (began.elapsed().as_secs_f64() / gap.as_secs_f64()) as usize + 1;
        assert!((1..=gaps(SNAPSHOT_GAP)).contains(&count("snapshot")), "{} snapshots", count("snapshot"));
        assert!(count("room") <= gaps(ROOM_GAP), "{} lobby states", count("room"));
    }

    #[test]
    fn times_count_only_with_standard_physics() {
        let standard = |change: &dyn Fn(&mut GameSettings)| {
            let mut s = GameSettings::default();
            change(&mut s);
            standard_physics(&s)
        };
        assert!(standard(&|s| {
            s.record_mode = true;
            s.bat_enabled = false;
            s.game_mode = 6;
        }));
        assert!(!standard(&|s| s.time_scale = 10.0));
        assert!(!standard(&|s| s.gravity_offset = -1.0));
    }

    fn say(room: &RoomHandle, player: u32, out: &mpsc::UnboundedSender<Out>, text: &str) {
        let msg = ClientMsg::Chat { text: text.into() };
        let _ = room.tx.send(RoomCmd::Msg { player, msg, out: out.clone() });
    }

    fn mute(room: &RoomHandle, host: u32, host_out: &mpsc::UnboundedSender<Out>, player: u32, muted: bool) {
        let msg = ClientMsg::Mute { player, muted };
        let _ = room.tx.send(RoomCmd::Msg { player: host, msg, out: host_out.clone() });
    }

    /// Waits until the room has handled every command sent before this call.
    async fn settle(room: &RoomHandle) {
        let (reply, rx) = oneshot::channel();
        let _ = room.tx.send(RoomCmd::View { reply });
        let _ = rx.await;
    }

    /// The text messages received so far.
    fn texts(rx: &mut mpsc::UnboundedReceiver<Out>) -> Vec<String> {
        std::iter::from_fn(|| rx.try_recv().ok())
            .filter_map(|o| match o {
                Out::Text(t) => Some(t),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn map_names_are_cleaned_and_capped() {
        assert_eq!(map_label(Some("a\u{202E}bc")), "abc");
        assert_eq!(map_label(Some("<b>hi</b>")), "bhi/b");
        assert_eq!(map_label(Some("\u{3164}")), "Custom map");
        assert_eq!(map_label(None), "Custom map");
        assert_eq!(map_label(Some(&"x".repeat(80))).chars().count(), 60);
    }

    #[test]
    fn chat_budget_is_shared_by_player_address_and_account() {
        let mut buckets = HashMap::new();
        let now = Instant::now();
        let addr = ChatKey::Address("10.0.0.1".parse().unwrap());
        // two tabs of one player share its budget
        let tab = [ChatKey::Player(1), addr];
        assert!(spend_chat(&mut buckets, &tab, now));
        assert!(spend_chat(&mut buckets, &tab, now));
        assert!(spend_chat(&mut buckets, &tab, now));
        assert!(!spend_chat(&mut buckets, &tab, now));
        // others behind the address have their own, up to three players' worth between them
        for player in [2, 3] {
            let keys = [ChatKey::Player(player), addr];
            assert!(spend_chat(&mut buckets, &keys, now));
            assert!(spend_chat(&mut buckets, &keys, now));
            assert!(spend_chat(&mut buckets, &keys, now));
        }
        assert!(!spend_chat(&mut buckets, &[ChatKey::Player(4), addr], now));
        // one line per 3 seconds after the burst
        let later = now + Duration::from_secs(3);
        assert!(spend_chat(&mut buckets, &tab, later));
        assert!(!spend_chat(&mut buckets, &tab, later));
        // the account budget holds across addresses too
        let acct = [ChatKey::Player(3), ChatKey::Address("10.0.0.2".parse().unwrap()), ChatKey::Account(7)];
        let acct_b = [ChatKey::Player(4), ChatKey::Address("10.0.0.3".parse().unwrap()), ChatKey::Account(7)];
        let much_later = later + Duration::from_secs(30);
        assert!(spend_chat(&mut buckets, &acct, much_later));
        assert!(spend_chat(&mut buckets, &acct, much_later));
        assert!(spend_chat(&mut buckets, &acct, much_later));
        assert!(!spend_chat(&mut buckets, &acct_b, much_later));
    }

    #[tokio::test]
    async fn muted_player_can_use_commands_but_not_chat() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut host_rx) = conn("Host", "10.0.0.1");
        let host_out = host.out.clone();
        let host_id = join(&room, host).await;
        let (guest, mut guest_rx) = conn("Guest", "10.0.0.2");
        let guest_out = guest.out.clone();
        let guest_id = join(&room, guest).await;
        mute(&room, host_id, &host_out, guest_id, true);
        say(&room, guest_id, &guest_out, "/help");
        say(&room, guest_id, &guest_out, "hello");
        // the roster shows the mute
        let state = lobby(&mut host_rx).await;
        let muted: Vec<bool> = state["players"].as_array().unwrap().iter().map(|p| p["muted"].as_bool().unwrap()).collect();
        assert_eq!(muted, [false, true]);
        let got = texts(&mut guest_rx);
        assert!(got.iter().any(|t| t.contains("Commands: /join")) && !got.iter().any(|t| t.contains("Host commands")), "{got:?}");
        assert!(got.iter().any(|t| t.contains("The host has muted you")), "{got:?}");
        assert!(!texts(&mut host_rx).iter().any(|t| t.contains("\"text\":\"hello\"")));
    }

    #[tokio::test]
    async fn mute_survives_leave_and_rejoin_until_lifted() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut host_rx) = conn("Host", "10.0.0.1");
        let host_out = host.out.clone();
        let host_id = join(&room, host).await;
        let (guest, _guest_rx) = conn("Guest", "10.0.0.2");
        let guest_out = guest.out.clone();
        let guest_id = join(&room, from_browser(guest, 1)).await;
        mute(&room, host_id, &host_out, guest_id, true);
        let _ = room.tx.send(RoomCmd::Leave { player: guest_id, out: guest_out });
        // a rejoin from the same browser starts muted, at another address too
        let (rejoin, mut rejoin_rx) = conn("Guest", "198.51.100.2");
        let rejoin_out = rejoin.out.clone();
        let rejoin_id = join(&room, from_browser(rejoin, 1)).await;
        say(&room, rejoin_id, &rejoin_out, "first");
        settle(&room).await;
        assert!(texts(&mut rejoin_rx).iter().any(|t| t.contains("The host has muted you")));
        // lifting the mute is kept: the next rejoin chats
        mute(&room, host_id, &host_out, rejoin_id, false);
        let _ = room.tx.send(RoomCmd::Leave { player: rejoin_id, out: rejoin_out });
        let (again, mut again_rx) = conn("Guest", "10.0.0.2");
        let again_out = again.out.clone();
        let again_id = join(&room, again).await;
        say(&room, again_id, &again_out, "second");
        settle(&room).await;
        assert!(!texts(&mut again_rx).iter().any(|t| t.contains("The host has muted you")));
        assert!(texts(&mut host_rx).iter().any(|t| t.contains("\"text\":\"second\"")));
    }

    #[tokio::test]
    async fn muted_host_can_unmute_themselves() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, _host_rx) = conn("Host", "10.0.0.1");
        let host_out = host.out.clone();
        let host_id = join(&room, host).await;
        let (guest, mut guest_rx) = conn("Guest", "10.0.0.2");
        let guest_out = guest.out.clone();
        let guest_id = join(&room, guest).await;
        mute(&room, host_id, &host_out, guest_id, true);
        // the muted guest takes the host seat; as host, they lift their own mute
        let msg = ClientMsg::GiveHost { player: guest_id };
        let _ = room.tx.send(RoomCmd::Msg { player: host_id, msg, out: host_out });
        mute(&room, guest_id, &guest_out, guest_id, false);
        say(&room, guest_id, &guest_out, "hi");
        settle(&room).await;
        assert!(texts(&mut guest_rx).iter().any(|t| t.contains("\"text\":\"hi\"")));
    }

    fn voter(ip: &str, account: Option<i64>) -> Voter {
        Voter { ip: ip.into(), account }
    }

    /// The server messages received so far, parsed; each has its tag in `t`.
    fn msgs(rx: &mut mpsc::UnboundedReceiver<Out>) -> Vec<serde_json::Value> {
        texts(rx).iter().filter_map(|t| serde_json::from_str(t).ok()).collect()
    }

    #[test]
    fn reports_count_distinct_reporters_only() {
        let a = voter("10.0.0.1", Some(1));
        let b = voter("10.0.0.2", Some(2));
        let c = voter("10.0.0.3", None);
        assert_eq!(distinct_reporters(&[&a, &b, &c]), 3);
        // one account from two addresses, and two guests behind one address, count once
        let a_elsewhere = voter("10.0.0.9", Some(1));
        assert_eq!(distinct_reporters(&[&a, &a_elsewhere]), 1);
        let g1 = voter("10.0.0.5", None);
        let g2 = voter("10.0.0.5", None);
        assert_eq!(distinct_reporters(&[&g1, &g2]), 1);
        // the same address with two accounts is one reporter
        let same_ip = voter("10.0.0.1", Some(7));
        assert_eq!(distinct_reporters(&[&a, &same_ip]), 1);
    }

    #[tokio::test]
    async fn third_identical_chat_line_is_refused() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut host_rx) = conn("Host", "10.0.0.1");
        let _host_id = join(&room, host).await;
        let (guest, mut guest_rx) = conn("Guest", "10.0.0.2");
        let guest_out = guest.out.clone();
        let guest_id = join(&room, guest).await;
        for _ in 0..3 {
            say(&room, guest_id, &guest_out, "same");
        }
        settle(&room).await;
        let delivered = msgs(&mut host_rx).iter().filter(|m| m["t"] == "chat" && m["text"] == "same").count();
        assert_eq!(delivered, 2);
        assert!(msgs(&mut guest_rx).iter().any(|m| m["t"] == "error" && m["message"] == "Don't repeat the same message."));
    }

    #[tokio::test]
    async fn three_reporters_mute_a_player_for_a_while_but_one_address_does_not() {
        let (hub, _) = start().await;
        let (mut room, _cmds, _) = idle_room(hub);
        let (host, mut host_rx) = conn("Host", "10.0.0.1");
        room.join(host, None, None).unwrap();
        let (guest, mut guest_rx) = conn("Guest", "10.0.0.2");
        let (guest_id, _) = room.join(guest, None, None).unwrap();

        // players at three more addresses, who can report once they have been in the room for a while
        for (name, ip) in [("One", "10.0.1.1"), ("Two", "10.0.2.1"), ("Three", "10.0.3.1")] {
            let (seated, _rx) = conn(name, ip);
            room.join(seated, None, None).unwrap();
        }
        let now = Instant::now();
        let seated = now + REPORTER_SEATED;
        let muted = |room: &Room| room.player(guest_id).unwrap().muted;
        for ip in ["10.0.1.1", "10.0.2.1", "10.0.3.1"] {
            room.count_report(guest_id, voter(ip, None), now);
        }
        assert!(!muted(&room), "seats taken a moment ago");
        room.report_votes.clear();

        // reports from addresses with no seat in the room count for nothing
        for (ip, account) in [("10.9.0.1", 1), ("10.9.0.2", 2), ("10.9.0.3", 3)] {
            room.count_report(guest_id, voter(ip, Some(account)), seated);
        }
        // three reports from one address are one reporter
        for account in [11, 12, 13] {
            room.count_report(guest_id, voter("10.0.1.1", Some(account)), seated);
        }
        assert!(!muted(&room));

        // a third distinct reporter mutes the player, and both are told
        room.count_report(guest_id, voter("10.0.2.1", Some(21)), seated);
        room.count_report(guest_id, voter("10.0.3.1", None), seated);
        let line = "Guest was muted after reports from several players.";
        assert!(msgs(&mut guest_rx).iter().any(|m| m["text"] == line));
        assert!(msgs(&mut host_rx).iter().any(|m| m["text"] == line));

        room.expire_mutes(seated + AUTO_MUTE - Duration::from_secs(1));
        assert!(muted(&room));
        room.expire_mutes(seated + AUTO_MUTE);
        assert!(!muted(&room));
        assert!(msgs(&mut guest_rx).iter().any(|m| m["text"] == "You can chat again"));

        // the host's own mute stays
        room.set_muted(guest_id, true, None);
        room.set_muted(guest_id, true, Some(seated));
        room.expire_mutes(seated + AUTO_MUTE);
        assert!(muted(&room));
    }

    /// A room the test drives by hand, without its task.
    fn idle_room(hub: Arc<Hub>) -> (Room, mpsc::UnboundedReceiver<RoomCmd>, RoomHandle) {
        build(hub, "TEST02".into(), "127.0.0.1".parse().unwrap(), "test".into(), None, 16, false, custom())
    }

    fn open_room(hub: Arc<Hub>, password: Option<&str>, public: bool, setup: RoomSetup) -> RoomHandle {
        spawn(hub, "TEST02".into(), "127.0.0.1".parse().unwrap(), "test".into(), password.map(Into::into), 16, public, setup)
    }

    fn custom() -> RoomSetup {
        RoomSetup::Custom { map: None, defaults: None }
    }

    fn quick() -> RoomSetup {
        let meta = ModeMeta {
            title: "Quick".into(),
            description: String::new(),
            max_players: 16,
            teams: false,
            game_mode: mode::KILLS,
            limit: 10.0,
        };
        RoomSetup::Quick { mode: QuickMode { id: "qp_0".into(), meta }, maps: Vec::new() }
    }

    /// The player's id and token, or the code the join was refused with.
    async fn try_join(room: &RoomHandle, info: ConnInfo, password: Option<&str>, resume: Option<&str>) -> Result<(u32, String), String> {
        let (reply, rx) = oneshot::channel();
        let (password, resume) = (password.map(String::from), resume.map(String::from));
        let _ = room.tx.send(RoomCmd::Join { conn: info, password, resume, reply });
        rx.await.unwrap().map_err(|(code, _)| code)
    }

    /// The connection, signed in as account `id`.
    fn signed_in(mut info: ConnInfo, id: i64) -> ConnInfo {
        info.account = Some(AccountRef { id, name: info.name.clone() });
        info
    }

    /// Joins and then drops the connection, which holds the seat.
    async fn join_and_drop(room: &RoomHandle, name: &str, ip: &str) -> u32 {
        let (info, _rx) = conn(name, ip);
        let out = info.out.clone();
        let id = join(room, info).await;
        let _ = room.tx.send(RoomCmd::Lost { player: id, out, leaving: false });
        settle(room).await;
        id
    }

    fn names(room: &RoomHandle) -> Vec<String> {
        room.summary.lock().unwrap().players.iter().map(|p| p.name.clone()).collect()
    }

    #[tokio::test]
    async fn one_network_cannot_fill_a_room() {
        let (hub, _) = start().await;
        let room = open_room(hub.clone(), None, true, quick());
        for i in 0..4 {
            join(&room, conn(&format!("P{i}"), "203.0.113.7").0).await;
        }
        assert_eq!(try_join(&room, conn("P4", "203.0.113.7").0, None, None).await, Err("room_full".into()));
        // a school's own network is not one player
        for i in 0..5 {
            join(&room, conn(&format!("L{i}"), "10.0.0.7").0).await;
        }

        // seats dropped right after joining pile up no further in a custom room; the host's stays
        let lobby = open_room(hub, None, true, custom());
        join_and_drop(&lobby, "Host", "203.0.113.7").await;
        for i in 0..5 {
            join_and_drop(&lobby, &format!("D{i}"), "203.0.113.7").await;
        }
        assert_eq!(names(&lobby), ["Host", "D4"]);
    }

    #[tokio::test]
    async fn a_household_that_drops_after_playing_keeps_every_seat() {
        let (hub, _) = start().await;
        let (mut room, _cmds, _) = idle_room(hub);
        room.join(conn("Host", "10.0.0.1").0, None, None).unwrap();
        let drop = |room: &mut Room, name: &str, stayed: Duration| {
            let (info, _rx) = conn(name, "203.0.113.7");
            let out = info.out.clone();
            let (id, _) = room.join(info, None, None).unwrap();
            room.player_mut(id).unwrap().joined -= stayed;
            room.lost(id, &out, false);
        };
        for i in 0..4 {
            drop(&mut room, &format!("K{i}"), SHORT_STAY);
        }
        assert_eq!(room.players.len(), 5);
        // newcomers who pull the plug count among themselves only
        for i in 0..3 {
            drop(&mut room, &format!("D{i}"), Duration::ZERO);
        }
        let names: Vec<&str> = room.players.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["Host", "K0", "K1", "K2", "K3", "D1", "D2"]);
    }

    #[tokio::test]
    async fn password_guesses_and_joins_are_limited() {
        let (hub, _) = start().await;
        let room = open_room(hub.clone(), Some("right"), false, custom());
        let guest = |ip: &str| conn("Guest", ip).0;
        try_join(&room, conn("Host", "198.51.100.1").0, Some("right"), None).await.unwrap();
        // asking whether there is a password is not a guess
        for _ in 0..20 {
            assert_eq!(try_join(&room, guest("203.0.113.1"), None, None).await, Err("wrong_password".into()));
        }
        for _ in 0..10 {
            assert_eq!(try_join(&room, guest("203.0.113.1"), Some("no"), None).await, Err("wrong_password".into()));
        }
        assert_eq!(try_join(&room, guest("203.0.113.1"), Some("right"), None).await, Err("rate_limited".into()));
        // another address is not held back by it
        let (_, token) = try_join(&room, guest("203.0.113.2"), Some("right"), None).await.unwrap();
        // a seat's token is never refused
        try_join(&room, guest("203.0.113.1"), None, Some(&token)).await.unwrap();

        let open = open_room(hub, None, false, custom());
        join(&open, conn("Host", "198.51.100.1").0).await;
        let mut codes = Vec::new();
        for _ in 0..61 {
            codes.push(try_join(&open, guest("198.51.100.2"), None, None).await.err());
        }
        assert_eq!(codes[59], Some("room_full".into()));
        assert_eq!(codes[60], Some("rate_limited".into()));
    }

    #[tokio::test]
    async fn coming_and_going_does_not_flood_the_chat() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut rx) = conn("Host", "10.0.0.1");
        let host_id = join(&room, host.clone()).await;
        let began = Instant::now();
        for _ in 0..40 {
            let (info, _rx) = conn("Spam", "203.0.113.7");
            let out = info.out.clone();
            let player = join(&room, info).await;
            let _ = room.tx.send(RoomCmd::Leave { player, out });
        }
        settle(&room).await;
        let lines = msgs(&mut rx).iter().filter(|m| m["text"].as_str().is_some_and(|t| t.ends_with("the game"))).count();
        // the burst, and one more for each second this took
        assert!(lines <= 10 + began.elapsed().as_secs() as usize, "{lines} lines");

        // a muted player is not announced, however often they come back
        let (loud, _rx) = conn("Loud", "203.0.113.9");
        let out = loud.out.clone();
        let player = join(&room, loud).await;
        mute(&room, host_id, &host.out, player, true);
        let _ = room.tx.send(RoomCmd::Leave { player, out });
        settle(&room).await;
        msgs(&mut rx);
        join(&room, conn("Loud", "203.0.113.9").0).await;
        assert!(!told(&room, &mut rx, "has joined").await);
    }

    #[tokio::test]
    async fn the_repeat_guard_outlives_the_seat() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        join(&room, conn("Host", "10.0.0.1").0).await;
        for round in 0..3 {
            let (info, mut rx) = conn("Ad", "203.0.113.7");
            let out = info.out.clone();
            let player = join(&room, info).await;
            say(&room, player, &out, "buy my maps");
            assert_eq!(codes(&room, &mut rx).await.contains(&"repeat".to_string()), round == 2);
            let _ = room.tx.send(RoomCmd::Leave { player, out });
        }
    }

    #[tokio::test]
    async fn links_are_chat_lines_too() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        youtube::seed("dQw4w9WgXcQ", "A song");
        let (info, mut rx) = conn("Dj", "10.0.0.1");
        let out = info.out.clone();
        let player = join(&room, info).await;
        for _ in 0..3 {
            say(&room, player, &out, "https://youtu.be/dQw4w9WgXcQ");
        }
        assert_eq!(codes(&room, &mut rx).await, ["repeat"]);
        let evidence = gather_evidence(&room, None, None).await.unwrap();
        assert!(evidence.chat.iter().any(|l| l.text == "https://youtu.be/dQw4w9WgXcQ" && l.name == "Dj"));
    }

    #[tokio::test]
    async fn the_team_at_the_decision_wins() {
        let (hub, _) = start().await;
        let (mut room, _cmds, _) = idle_room(hub);
        let map: serde_json::Value = serde_json::from_str(MAP).unwrap();
        let ip = IpAddr::from([10, 0, 0, 1]);
        let (code, state) = load_state(ip, MapData::from_json(&map["map"]).unwrap().to_code()).await.unwrap();
        (room.map_code, room.map_state) = (code, Some(state));
        room.settings.game_mode = mode::TEAM_ROUNDS;
        let mut seats = Vec::new();
        for (name, ip) in [("One", "10.0.0.1"), ("Two", "10.0.0.2")] {
            let (info, rx) = conn(name, ip);
            seats.push((room.join(info, None, None).unwrap().0, rx));
        }
        room.start_match();
        let team = |room: &Room, id| room.player(id).unwrap().team;
        seats.sort_by_key(|(id, _)| team(&room, *id));
        let [(red, red_rx), (blue, blue_rx)] = &mut seats[..] else { panic!("two seats") };
        assert_eq!((team(&room, *red), team(&room, *blue)), (TEAM_RED, TEAM_BLUE));
        let tick = |room: &mut Room, game_over: f64| {
            let g = room.game.as_mut().unwrap();
            g.m.state.round.objective_team = f64::from(TEAM_RED);
            g.m.state.round.game_over = game_over;
            g.next_tick = Instant::now();
            room.run_ticks();
        };
        tick(&mut room, 100.0);
        // while the result is on screen the loser crosses over, the winner steps out and someone new walks in
        room.move_to_team(*blue, TEAM_RED).unwrap();
        room.move_to_team(*red, TEAM_SPECTATOR).unwrap();
        let (late, mut late_rx) = conn("Late", "10.0.0.3");
        let (late, _) = room.join(late, None, None).unwrap();
        room.move_to_team(late, TEAM_RED).unwrap();
        tick(&mut room, 1.0);
        assert!(room.game.is_none());
        let award = |rx: &mut mpsc::UnboundedReceiver<Out>| {
            msgs(rx).into_iter().find(|m| m["t"] == "xp").and_then(|m| m["placement"].as_i64())
        };
        assert_eq!((award(red_rx), award(blue_rx), award(&mut late_rx)), (Some(1), Some(2), None));
    }

    #[tokio::test]
    async fn unchanged_colours_are_not_news() {
        let (hub, _) = start().await;
        let (mut room, _cmds, _) = idle_room(hub);
        let (player, _) = room.join(conn("One", "10.0.0.1").0, None, None).unwrap();
        room.room_dirty = false;
        let color = room.player(player).unwrap().color;
        room.message(player, ClientMsg::SetColor { color });
        assert!(!room.room_dirty);
        room.message(player, ClientMsg::SetColor { color: color ^ 1 });
        assert!(room.room_dirty);
    }

    #[tokio::test]
    async fn a_token_does_not_give_away_an_accounts_seat() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        join(&room, conn("Host", "10.0.0.1").0).await;
        let (id, token) = try_join(&room, signed_in(conn("Ann", "10.0.0.2").0, 7), None, None).await.unwrap();
        for info in [conn("Eve", "10.0.0.3").0, signed_in(conn("Eve", "10.0.0.3").0, 8)] {
            let (other, _) = try_join(&room, info, None, Some(&token)).await.unwrap();
            assert_ne!(other, id);
        }
        let (again, _) = try_join(&room, signed_in(conn("Ann", "10.0.0.4").0, 7), None, Some(&token)).await.unwrap();
        assert_eq!(again, id);
        // and a guest's seat only to a guest
        let (guest, token) = try_join(&room, conn("Gus", "10.0.0.5").0, None, None).await.unwrap();
        let (other, _) = try_join(&room, signed_in(conn("Gus", "10.0.0.5").0, 9), None, Some(&token)).await.unwrap();
        assert_ne!(other, guest);
    }

    #[tokio::test]
    async fn a_second_player_of_a_name_gets_a_number() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        join(&room, conn("abcdefghijklmno", "10.0.0.1").0).await;
        join(&room, conn("ABCDEFGHIJKLMNO", "10.0.0.2").0).await;
        join(&room, conn("Bo", "10.0.0.3").0).await;
        let (guest, _rx) = conn("bo", "10.0.0.4");
        let out = guest.out.clone();
        let numbered = join(&room, from_browser(guest, 1)).await;
        let _ = room.tx.send(RoomCmd::Lost { player: numbered, out, leaving: false });
        settle(&room).await;
        assert_eq!(names(&room), ["abcdefghijklmno", "ABCDEFGHIJKLM 2", "Bo", "bo 2"]);
        // their page asks for the name it has, and gets the held seat
        assert_eq!(join(&room, from_browser(conn("bo", "10.0.0.4").0, 1)).await, numbered);
    }

    #[tokio::test]
    async fn a_ban_removes_every_seat_of_the_browser_and_no_one_else() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut rx) = conn("Host", "203.0.113.7");
        let host = from_browser(host, 1);
        let host_id = join(&room, host.clone()).await;
        // one browser holds a seat whose connection is gone, a connected one and a signed-in one
        let (first, _first_rx) = conn("Troll", "203.0.113.7");
        let first = from_browser(first, 2);
        let out = first.out.clone();
        let first_id = join(&room, first).await;
        let _ = room.tx.send(RoomCmd::Lost { player: first_id, out, leaving: false });
        let (second, mut second_rx) = conn("Sneak", "198.51.100.4");
        let second_id = join(&room, from_browser(second, 2)).await;
        join(&room, signed_in(from_browser(conn("Ann", "203.0.113.7").0, 2), 7)).await;
        join(&room, from_browser(conn("Sibling", "203.0.113.7").0, 3)).await;
        msgs(&mut rx);
        send(&room, host_id, &host, ClientMsg::Kick { player: second_id, ban: true });
        settle(&room).await;
        assert_eq!(names(&room), ["Host", "Sibling"]);
        let lines: Vec<String> = msgs(&mut rx).iter().filter_map(|m| m["text"].as_str().map(String::from)).collect();
        assert_eq!(lines, ["Troll was banned", "Sneak was banned", "Ann was banned"]);
        assert!(msgs(&mut second_rx).iter().any(|m| m["t"] == "kicked" && m["reason"] == "You were banned"));
        // the browser is refused at another address too; another browser there is not
        let elsewhere = |key| from_browser(conn("New", "192.0.2.9").0, key);
        assert_eq!(try_join(&room, elsewhere(2), None, None).await, Err("banned".into()));
        try_join(&room, elsewhere(4), None, None).await.unwrap();

        // the host's own second tab takes nothing of the host's with it
        let tab = join(&room, from_browser(conn("Tab", "192.0.2.10").0, 1)).await;
        send(&room, host_id, &host, ClientMsg::Kick { player: tab, ban: true });
        settle(&room).await;
        assert_eq!(names(&room), ["Host", "Sibling", "New"]);
    }

    fn send(room: &RoomHandle, player: u32, info: &ConnInfo, msg: ClientMsg) {
        let _ = room.tx.send(RoomCmd::Msg { player, msg, out: info.out.clone() });
    }

    /// The codes of the errors received so far.
    async fn codes(room: &RoomHandle, rx: &mut mpsc::UnboundedReceiver<Out>) -> Vec<String> {
        settle(room).await;
        msgs(rx).iter().filter_map(|m| m["code"].as_str().map(String::from)).collect()
    }

    /// Whether a chat line or error containing `text` was received.
    async fn told(room: &RoomHandle, rx: &mut mpsc::UnboundedReceiver<Out>, text: &str) -> bool {
        settle(room).await;
        msgs(rx).iter().any(|m| [&m["text"], &m["message"]].iter().any(|v| v.as_str().is_some_and(|t| t.contains(text))))
    }

    /// The last lobby state sent to the player, once the room has pushed every change.
    async fn lobby(rx: &mut mpsc::UnboundedReceiver<Out>) -> serde_json::Value {
        tokio::time::sleep(ROOM_GAP * 3).await;
        msgs(rx).into_iter().rfind(|m| m["t"] == "room").expect("a lobby state")["room"].take()
    }

    fn team_of(lobby: &serde_json::Value, id: u32) -> u64 {
        lobby["players"].as_array().unwrap().iter().find(|p| p["id"] == id).unwrap()["team"].as_u64().unwrap()
    }

    /// A map answer that arrives after the host moved on changes nothing.
    #[tokio::test]
    async fn late_map_answers_do_not_undo_a_newer_pick() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut rx) = conn("Ann", "10.0.0.1");
        let out = host.out.clone();
        let id = join(&room, host).await;
        let entry = |map_id: i64, name: &str, up: i64| RoomMap {
            id: map_id,
            name: name.into(),
            author: "Bo".into(),
            description: String::new(),
            created: 0,
            code: String::new(),
            up,
            down: 0,
        };
        let loaded = |pick, map_id, name| {
            let result = Ok((entry(map_id, name, 0), State::from_map(&MapData::default())));
            RoomCmd::LibraryMapLoaded { player: id, pick, result }
        };
        // nothing picked yet: an answer to pick 0 is the current one
        let _ = room.tx.send(loaded(0, 1, "First"));
        let paste = ClientMsg::SetMap { code: MapData::default().to_code(), name: Some("Pasted".into()) };
        let _ = room.tx.send(RoomCmd::Msg { player: id, msg: paste, out });
        let _ = room.tx.send(loaded(0, 2, "Stale"));
        let _ = room.tx.send(RoomCmd::MapMetaLoaded { result: Ok(entry(1, "First", 9)) });
        let state = lobby(&mut rx).await;
        assert_eq!((state["map_name"].as_str(), state["map"].is_null()), (Some("Pasted"), true), "{state}");
        let _ = room.tx.send(loaded(1, 3, "Third"));
        let _ = room.tx.send(RoomCmd::MapMetaLoaded { result: Ok(entry(1, "First", 9)) });
        let state = lobby(&mut rx).await;
        assert_eq!((state["map"]["id"].as_i64(), state["map"]["up"].as_i64()), (Some(3), Some(0)), "{state}");
        let _ = room.tx.send(RoomCmd::MapMetaLoaded { result: Ok(entry(3, "Third", 5)) });
        assert_eq!(lobby(&mut rx).await["map"]["up"].as_i64(), Some(5));
    }

    #[tokio::test]
    async fn picking_a_mode_sets_its_score_and_waits_for_the_match_to_end() {
        let (hub, _) = start().await;
        let (room, id, host, mut rx) = running_match(hub).await;
        send(&room, id, &host, ClientMsg::SetMode { mode: mode::TEAM_ROUNDS });
        send(&room, id, &host, ClientMsg::SetSetting { key: "GameMode".into(), value: "3".into() });
        assert_eq!(codes(&room, &mut rx).await, ["in_match", "in_match"]);
        send(&room, id, &host, ClientMsg::EndMatch);
        send(&room, id, &host, ClientMsg::SetMode { mode: mode::KILLS });
        let settings = lobby(&mut rx).await["settings"].take();
        assert_eq!((settings["game_mode"].as_i64(), settings["objective_limit"].as_f64()), (Some(0), Some(25.0)));
        // picking the mode already set keeps the host's own score
        send(&room, id, &host, ClientMsg::SetSetting { key: "objectiveLimit".into(), value: "7".into() });
        send(&room, id, &host, ClientMsg::SetMode { mode: mode::KILLS });
        assert_eq!(lobby(&mut rx).await["settings"]["objective_limit"].as_f64(), Some(7.0));
        // a mode set by name of setting, and a reset, start from that mode's score too
        send(&room, id, &host, ClientMsg::SetSetting { key: "gameMode".into(), value: "2".into() });
        assert_eq!(lobby(&mut rx).await["settings"]["objective_limit"].as_f64(), Some(3.0));
        send(&room, id, &host, ClientMsg::SetSetting { key: "objectiveLimit".into(), value: "7".into() });
        send(&room, id, &host, ClientMsg::ResetSettings);
        assert_eq!(lobby(&mut rx).await["settings"]["objective_limit"].as_f64(), Some(3.0));
        send(&room, id, &host, ClientMsg::EndMatch);
        assert_eq!(codes(&room, &mut rx).await, ["no_match"]);
    }

    #[tokio::test]
    async fn team_words_move_yourself_and_the_host_moves_others() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut rx) = conn("Host", "10.0.0.1");
        let host_id = join(&room, host.clone()).await;
        let (guest, _guest_rx) = conn("Big Guest", "10.0.0.2");
        let guest_id = join(&room, guest.clone()).await;
        send(&room, host_id, &host, ClientMsg::SetMode { mode: mode::TEAM_ROUNDS });
        say(&room, guest_id, &guest.out, "/team spectate");
        assert_eq!(team_of(&lobby(&mut rx).await, guest_id), u64::from(TEAM_SPECTATOR));
        say(&room, host_id, &host.out, "/team Big Guest 3");
        assert_eq!(team_of(&lobby(&mut rx).await, guest_id), u64::from(TEAM_BLUE));
    }

    #[tokio::test]
    async fn refused_host_actions_say_why_and_a_new_host_is_told() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut host_rx) = conn("Host", "10.0.0.1");
        let host_id = join(&room, host.clone()).await;
        assert!(told(&room, &mut host_rx, HOST_HINT).await);
        let (guest, mut guest_rx) = conn("Guest", "10.0.0.2");
        let guest_id = join(&room, guest.clone()).await;
        send(&room, guest_id, &guest, ClientMsg::Kick { player: host_id, ban: true });
        assert_eq!(codes(&room, &mut guest_rx).await, ["not_host"]);
        let (away, _away_rx) = conn("Away", "10.0.0.3");
        let away_out = away.out.clone();
        let away_id = join(&room, away).await;
        let _ = room.tx.send(RoomCmd::Lost { player: away_id, out: away_out, leaving: false });
        send(&room, host_id, &host, ClientMsg::Kick { player: host_id, ban: false });
        send(&room, host_id, &host, ClientMsg::GiveHost { player: away_id });
        assert_eq!(codes(&room, &mut host_rx).await, ["bad_target", "bad_target"]);
        let _ = room.tx.send(RoomCmd::Leave { player: host_id, out: host.out.clone() });
        assert!(told(&room, &mut guest_rx, HOST_HINT).await);
    }

    #[tokio::test]
    async fn late_joiners_are_told_why_they_wait() {
        let map: serde_json::Value = serde_json::from_str(MAP).unwrap();
        let code = MapData::from_json(&map["map"]).unwrap().to_code();
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, _rx) = conn("Host", "10.0.0.1");
        let host_id = join(&room, host.clone()).await;
        for msg in [ClientMsg::SetMap { code, name: None }, ClientMsg::SetMode { mode: mode::ROUNDS }, ClientMsg::Start] {
            send(&room, host_id, &host, msg);
        }
        let (second, mut second_rx) = conn("Second", "10.0.0.2");
        join(&room, second).await;
        assert!(told(&room, &mut second_rx, "you play from the next one").await);
        say(&room, host_id, &host.out, "/lock");
        let (third, mut third_rx) = conn("Third", "10.0.0.3");
        let third_id = join(&room, third).await;
        settle(&room).await;
        let got = msgs(&mut third_rx);
        assert!(got.iter().any(|m| m["text"].as_str().is_some_and(|t| t.starts_with("Teams are locked"))));
        assert!(!got.iter().any(|m| m["text"].as_str().is_some_and(|t| t.contains("next one"))));
        assert!(room.summary.lock().unwrap().players.iter().any(|p| p.id == third_id && p.team == TEAM_SPECTATOR && !p.in_match));
    }

    fn host_of(room: &RoomHandle) -> Option<u32> {
        room.summary.lock().unwrap().players.iter().find(|p| p.host).map(|p| p.id)
    }

    #[tokio::test]
    async fn an_away_host_hands_over_and_gets_the_role_back() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, _rx) = conn("Host", "10.0.0.1");
        let host = from_browser(host, 1);
        let host_id = join(&room, host.clone()).await;
        let (first, _first_rx) = conn("First", "10.0.0.2");
        let first_id = join(&room, first).await;
        let (second, _rx2) = conn("Second", "10.0.0.3");
        join(&room, second).await;
        let _ = room.tx.send(RoomCmd::Lost { player: host_id, out: host.out.clone(), leaving: false });
        settle(&room).await;
        assert_eq!(host_of(&room), Some(host_id), "a short drop keeps the role");
        // noticed by the once-a-second check after `HOST_AWAY`
        tokio::time::sleep(HOST_AWAY + Duration::from_millis(1300)).await;
        assert_eq!(host_of(&room), Some(first_id), "the longest-present connected player stands in");
        let (back, _rx3) = conn("Host", "10.0.0.1");
        assert_eq!(join(&room, from_browser(back, 1)).await, host_id);
        settle(&room).await;
        assert_eq!(host_of(&room), Some(host_id));
    }

    #[tokio::test]
    async fn the_host_changes_the_room_and_everyone_hears_what() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut host_rx) = conn("Host", "10.0.0.1");
        let host_id = join(&room, host.clone()).await;
        let (guest, mut guest_rx) = conn("Guest", "10.0.0.2");
        let guest_id = join(&room, guest.clone()).await;
        let edit = |name: &str, password: Option<&str>, max_players, public| ClientMsg::EditRoom {
            name: name.into(),
            password: password.map(Into::into),
            max_players,
            public,
        };
        send(&room, guest_id, &guest, edit("Mine", None, 8, true));
        assert_eq!(codes(&room, &mut guest_rx).await, ["not_host"]);
        send(&room, host_id, &host, edit("  New <b> ", Some("sesame"), 1, true));
        let state = lobby(&mut host_rx).await;
        let shown = (state["name"].as_str(), state["password"].as_bool(), state["max_players"].as_u64(), state["public"].as_bool());
        assert_eq!(shown, (Some("New b"), Some(true), Some(2), Some(true)), "never under the players present");
        assert!(room.summary.lock().unwrap().public);
        let lines: Vec<String> = msgs(&mut guest_rx).iter().filter_map(|m| m["text"].as_str().map(String::from)).collect();
        assert_eq!(lines, ["The room is now called New b", "The room now has a password", "The room now holds 2 players", "The room is now public"]);
        let attempt = |password: Option<&str>| {
            let (info, _rx) = conn("Late", "10.0.0.3");
            let (reply, rx) = oneshot::channel();
            let _ = room.tx.send(RoomCmd::Join { conn: info, password: password.map(Into::into), resume: None, reply });
            async { rx.await.unwrap().unwrap_err().0 }
        };
        assert_eq!(attempt(None).await, "wrong_password");
        assert_eq!(attempt(Some("sesame")).await, "room_full");
        // an empty name and an absent password keep both; an empty password removes it
        send(&room, host_id, &host, edit("", None, 4, false));
        let state = lobby(&mut host_rx).await;
        let shown = (state["name"].as_str(), state["password"].as_bool(), state["max_players"].as_u64(), state["public"].as_bool());
        assert_eq!(shown, (Some("New b"), Some(true), Some(4), Some(false)));
        send(&room, host_id, &host, edit("", Some(""), 4, false));
        assert_eq!(lobby(&mut host_rx).await["password"].as_bool(), Some(false));
    }

    /// The next offer the host hears of; maps are read off the room task.
    async fn offered(rx: &mut mpsc::UnboundedReceiver<Out>) -> serde_json::Value {
        let next = async {
            loop {
                if let Some(Out::Text(t)) = rx.recv().await {
                    let m: serde_json::Value = serde_json::from_str(&t).unwrap();
                    if m["t"] == "map_suggest" {
                        return m;
                    }
                }
            }
        };
        // one deadline for all of it: the room says other things every second
        tokio::time::timeout(Duration::from_secs(5), next).await.expect("an offer")
    }

    #[tokio::test]
    async fn offered_maps_reach_the_host_and_leave_with_their_player() {
        let map: serde_json::Value = serde_json::from_str(MAP).unwrap();
        let code = MapData::from_json(&map["map"]).unwrap().to_code();
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut host_rx) = conn("Host", "10.0.0.1");
        let host_id = join(&room, host.clone()).await;
        let (one, mut one_rx) = conn("One", "10.0.0.2");
        let one_id = join(&room, one.clone()).await;
        let (two, _two_rx) = conn("Two", "10.0.0.3");
        let two_id = join(&room, two.clone()).await;
        let offer = |code: &str, name: &str| ClientMsg::SuggestCode { code: code.into(), name: Some(name.into()) };
        send(&room, one_id, &one, offer("garbage", "Broken"));
        // one map of a player's is read at a time
        let mut heard = Vec::new();
        while heard.is_empty() {
            heard = codes(&room, &mut one_rx).await;
        }
        assert_eq!(heard, ["bad_map"], "the sender hears that a map is broken");
        send(&room, one_id, &one, offer(&code, "First"));
        let got = offered(&mut host_rx).await;
        let shown = (got["title"].as_str(), got["author"].as_str(), got["map"].is_null(), got["offer"].as_u64());
        assert_eq!(shown, (Some("First"), Some("One"), true, Some(1)), "the host heard nothing of the broken one");
        for (id, info, name) in [(one_id, &one, "Second"), (two_id, &two, "Third"), (two_id, &two, "Fourth"), (two_id, &two, "Fifth")] {
            send(&room, id, info, offer(&code, name));
            assert_eq!(offered(&mut host_rx).await["title"], name);
        }
        // four are kept: the fifth dropped the first
        send(&room, host_id, &host, ClientMsg::UseOffer { offer: 1 });
        assert_eq!(codes(&room, &mut host_rx).await, ["bad_map"]);
        send(&room, host_id, &host, ClientMsg::UseOffer { offer: 2 });
        assert_eq!(lobby(&mut host_rx).await["map_name"], "Second");
        let _ = room.tx.send(RoomCmd::Leave { player: one_id, out: one.out.clone() });
        send(&room, host_id, &host, ClientMsg::UseOffer { offer: 2 });
        assert_eq!(codes(&room, &mut host_rx).await, ["bad_map"], "an offer goes with its player");
        send(&room, host_id, &host, ClientMsg::UseOffer { offer: 3 });
        assert_eq!(lobby(&mut host_rx).await["map_name"], "Third");
    }

    #[tokio::test]
    async fn offered_maps_give_their_bytes_back_however_they_go() {
        let code = MapData::default().to_code();
        let size = code.len();
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut host_rx) = conn("Host", "10.0.0.1");
        join(&room, host.clone()).await;
        // an address of their own: what it holds is counted apart from the other tests
        let ip: IpAddr = "198.51.100.80".parse().unwrap();
        let (one, mut one_rx) = conn("One", "198.51.100.80");
        let one_id = join(&room, one.clone()).await;
        let (two, _two_rx) = conn("Two", "198.51.100.80");
        let two_id = join(&room, two.clone()).await;
        let offer = |name: &str| ClientMsg::SuggestCode { code: code.clone(), name: Some(name.into()) };
        // titles unlike each other: chat's repeat guard counts near copies
        send(&room, one_id, &one, offer("Canyon"));
        assert_eq!(offered(&mut host_rx).await["title"], "Canyon");
        assert_eq!(OFFERED.held_by(ip) as usize, size);
        // with its share taken, the address's next offer is refused and holds nothing
        let full = OFFERED.take(ip, (16 << 20) - size as u32).unwrap();
        msgs(&mut one_rx);
        send(&room, one_id, &one, offer("Glacier"));
        let refused = async {
            loop {
                let heard = codes(&room, &mut one_rx).await;
                if !heard.is_empty() {
                    return heard;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        assert_eq!(tokio::time::timeout(Duration::from_secs(5), refused).await.expect("an answer"), ["busy"]);
        drop(full);
        assert_eq!(OFFERED.held_by(ip) as usize, size);
        // four are kept: the fifth takes the first's place and its bytes
        let more = [(one_id, &one, "Meadow", 2), (two_id, &two, "Volcano", 3), (two_id, &two, "Harbour", 4), (two_id, &two, "Tundra", 4)];
        for (id, info, name, kept) in more {
            send(&room, id, info, offer(name));
            assert_eq!(offered(&mut host_rx).await["title"], name);
            assert_eq!(OFFERED.held_by(ip) as usize, kept * size);
        }
        // offers leave with their player
        let _ = room.tx.send(RoomCmd::Leave { player: one_id, out: one.out.clone() });
        settle(&room).await;
        assert_eq!(OFFERED.held_by(ip) as usize, 3 * size);
        // and with their room
        let _ = room.tx.send(RoomCmd::MakeWay);
        let gone = async {
            while OFFERED.held_by(ip) != 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), gone).await.expect("a closed room holds nothing");
    }

    #[tokio::test]
    async fn typos_and_oversized_values_are_answered() {
        let (hub, _) = start().await;
        let room = new_room(hub);
        let (host, mut rx) = conn("Host", "10.0.0.1");
        let id = join(&room, host.clone()).await;
        say(&room, id, &host.out, "/strat");
        assert!(told(&room, &mut rx, "Did you mean /start?").await);
        say(&room, id, &host.out, "/mode Team Rounds");
        assert_eq!(lobby(&mut rx).await["settings"]["game_mode"].as_i64(), Some(3));
        send(&room, id, &host, ClientMsg::SetSetting { key: "pushRang".into(), value: "1".into() });
        assert!(told(&room, &mut rx, "Did you mean pushRange?").await);
        send(&room, id, &host, ClientMsg::SetSetting { key: "pushRange".into(), value: "9".repeat(65) });
        assert!(told(&room, &mut rx, "That value is too long").await);
        // a chat line far over the limit is cut, not refused
        say(&room, id, &host.out, &"é".repeat(100_000));
        settle(&room).await;
        let line = msgs(&mut rx).into_iter().find(|m| m["t"] == "chat").expect("the cut line");
        assert_eq!(line["text"].as_str().unwrap().chars().count(), MAX_CHAT_LEN);
    }

    /// A room on the built-in map, driven by hand.
    async fn map_room(hub: Arc<Hub>) -> (Room, mpsc::UnboundedReceiver<RoomCmd>) {
        let (mut room, cmds, _) = idle_room(hub);
        let map: serde_json::Value = serde_json::from_str(MAP).unwrap();
        let (code, state) = load_state("127.0.0.1".parse().unwrap(), MapData::from_json(&map["map"]).unwrap().to_code()).await.unwrap();
        (room.map_code, room.map_state, room.map_name) = (code, Some(state), "Proving Grounds".into());
        (room, cmds)
    }

    /// Seats `name` in the room, signed in when `account` is given.
    fn seat(room: &mut Room, name: &str, ip: &str, account: Option<i64>) -> (u32, mpsc::UnboundedReceiver<Out>) {
        let (info, rx) = conn(name, ip);
        let info = match account {
            Some(id) => signed_in(info, id),
            None => info,
        };
        (room.join(info, None, None).unwrap().0, rx)
    }

    /// Ticks the match up to tick `to` while everyone in it presses keys, keeping the state hash of every tick.
    fn play(room: &mut Room, to: u32, hashes: &mut Vec<u64>) {
        // the next tick is due long after this one, so a slow machine cannot run two in one call and skip a hash
        room.tick_hz = 0.001;
        while room.game.as_ref().unwrap().m.tick < to {
            let g = room.game.as_mut().unwrap();
            if g.m.tick % 8 == 0 {
                for p in room.players.iter().filter(|p| p.in_match) {
                    let mask = (g.m.tick / 8 * (p.id * 5 + 3)) as u8 & 0x0f;
                    let changes = vec![(g.m.input_ack(p.id) + 1, g.m.tick, mask)];
                    g.m.submit(p.id, &InputFrame { ack: 0, now: g.m.tick, frame: 0, changes });
                }
            }
            g.next_tick = Instant::now();
            room.run_ticks();
            hashes.push(room.game.as_ref().unwrap().m.checksum());
        }
    }

    /// Types `/record` as `id` and returns what the room answers.
    async fn record(room: &mut Room, cmds: &mut mpsc::UnboundedReceiver<RoomCmd>, rx: &mut mpsc::UnboundedReceiver<Out>, id: u32) -> String {
        let said = |rx: &mut mpsc::UnboundedReceiver<Out>| {
            msgs(rx).into_iter().rfind(|m| m["t"] == "chat").map(|m| m["text"].as_str().unwrap().to_string())
        };
        msgs(rx);
        room.command(id, "record");
        if let Some(refused) = said(rx) {
            return refused;
        }
        let saved = cmds.recv().await.expect("the clip is saved");
        room.handle(saved).await;
        said(rx).expect("an answer")
    }

    /// The newest stored clip and its recording.
    fn newest_clip(hub: &Hub) -> (neobox_store::ClipSummary, Replay) {
        let store = hub.store().unwrap();
        let clip = store.clips(None, 1).unwrap().remove(0);
        let replay = Replay::from_json(&store.clip_data(clip.id).unwrap()).unwrap();
        (clip, replay)
    }

    #[tokio::test]
    async fn a_recorded_clip_replays_the_servers_match() {
        let (hub, _) = start().await;
        let account = hub.store().unwrap().register("Watcher", "correct horse").unwrap().id;
        let (mut room, mut cmds) = map_room(hub.clone()).await;
        let (one, _one) = seat(&mut room, "One", "10.9.1.1", None);
        let (gone, _gone) = seat(&mut room, "Gone", "10.9.1.2", None);
        let (watcher, mut watching) = seat(&mut room, "Watcher", "10.9.1.3", Some(account));
        let (onlooker, _onlooker) = seat(&mut room, "Onlooker", "10.9.1.4", None);
        let (rude, _rude) = seat(&mut room, "Rude", "10.9.1.5", None);
        for spectator in [watcher, onlooker] {
            room.move_to_team(spectator, TEAM_SPECTATOR).unwrap();
        }
        room.start_match();
        let mut hashes = vec![room.game.as_ref().unwrap().m.checksum()];
        play(&mut room, 30, &mut hashes);
        room.remove(gone, "left");
        play(&mut room, 500, &mut hashes);
        let (late, _late) = seat(&mut room, "Late", "10.9.1.6", None);
        play(&mut room, 600, &mut hashes);
        room.handle(RoomCmd::Evict(Evict::Ip("10.9.1.5".parse().unwrap()))).await;
        play(&mut room, 700, &mut hashes);
        room.remove(late, "left");
        play(&mut room, 750, &mut hashes);
        let answer = record(&mut room, &mut cmds, &mut watching, watcher).await;
        assert_eq!(answer, "Clip saved. It can play on the main menu.");

        let (clip, replay) = newest_clip(&hub);
        assert_eq!((clip.recorder.as_str(), clip.map_name.as_str()), ("Watcher", "Proving Grounds"));
        // those who play in it, though one has left since, and the recorder; not who left before it, who only watched
        // or who was evicted
        let mut named = replay.names.clone();
        named.sort();
        assert_eq!(named, [(one, "One".to_string()), (watcher, "Watcher".to_string()), (late, "Late".to_string())]);
        assert!(![gone, onlooker, rude].iter().any(|id| named.iter().any(|n| n.0 == *id)));

        let mut player = ReplayPlayer::new(replay).unwrap();
        assert_eq!((player.first_tick(), player.end_tick()), (300, 750));
        loop {
            assert_eq!(checksum(player.states().1), hashes[player.tick() as usize], "tick {}", player.tick());
            if !player.step() {
                break;
            }
        }
    }

    #[tokio::test]
    async fn a_match_whose_maps_are_too_large_for_a_clip_keeps_nothing_for_one() {
        let (hub, _) = start().await;
        let account = hub.store().unwrap().register("Big", "correct horse").unwrap().id;
        let (mut room, mut cmds) = map_room(hub).await;
        let (id, mut rx) = seat(&mut room, "Big", "10.9.3.1", Some(account));
        room.map_code.push_str(&" ".repeat(neobox_store::MAX_CLIP_BYTES));
        room.start_match();
        play(&mut room, 700, &mut Vec::new());
        assert_eq!(room.game.as_ref().unwrap().history.len(), HISTORY);
        let answer = record(&mut room, &mut cmds, &mut rx, id).await;
        assert_eq!(answer, "Could not save the clip: Clip is too large");
    }

    #[tokio::test]
    async fn a_clip_is_the_whole_short_match_or_its_last_15_to_20_seconds() {
        let (hub, _) = start().await;
        let account = hub.store().unwrap().register("Recorder", "correct horse").unwrap().id;
        let (mut room, mut cmds) = map_room(hub.clone()).await;
        let (id, mut rx) = seat(&mut room, "Recorder", "10.9.2.1", Some(account));
        assert!(record(&mut room, &mut cmds, &mut rx, id).await.starts_with("Type /record in a running match"));
        room.start_match();
        let mut hashes = Vec::new();
        play(&mut room, 149, &mut hashes);
        let early = record(&mut room, &mut cmds, &mut rx, id).await;
        assert_eq!(early, "Nothing to clip yet: a clip needs at least 5 seconds of play.");
        // at 30 ticks a second: the whole match below 20 seconds, then 15 to 20 of them
        for (now, first) in [(150, 0), (599, 0), (600, 150), (749, 150), (750, 300)] {
            play(&mut room, now, &mut hashes);
            assert_eq!(record(&mut room, &mut cmds, &mut rx, id).await, "Clip saved. It can play on the main menu.");
            let player = ReplayPlayer::new(newest_clip(&hub).1).unwrap();
            assert_eq!((player.first_tick(), player.end_tick()), (first, now), "recorded at tick {now}");
        }
        let sixth = record(&mut room, &mut cmds, &mut rx, id).await;
        assert_eq!(sixth, "Could not save the clip: Too many clips, try again later");
    }
}
