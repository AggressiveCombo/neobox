//! One WebSocket connection: identification, room routing, I/O.

use crate::api::Shares;
use crate::backend::NAME_TAKEN;
use crate::geo::distance_km;
use crate::cluster::{self, Site};
use crate::hub::{browser_key, close, AccountRef, Close, ConnInfo, ConnStats, Greeted, Hub, Out, Presence, RoomHandle, BUSY, TOO_MANY_JOINS};
use crate::room::{json, quick_seats_taken, RoomCmd};
use crate::wire::{self, Socket, PIECE};
use futures_util::{Sink, SinkExt, StreamExt};
use neobox_net::*;
use neobox_store::{limit_key, reserved_name, wide_key, FriendState, WIDE_ALLOWANCE};
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::protocol::frame::coding::{Data, OpCode};
use tokio_tungstenite::tungstenite::protocol::frame::{CloseFrame, Frame, Utf8Bytes};
use tokio_tungstenite::tungstenite::{Bytes, Message};
use tracing::{debug, info};

/// Largest accepted text message (bytes): map codes travel this way.
const MAX_TEXT: usize = crate::room::MAX_MAP_CODE + 4096;
/// Largest text message that carries no map (bytes). The largest one, a WebRTC offer, stays under 16 KiB.
pub(crate) const MAX_PLAIN_TEXT: usize = 32 * 1024;
/// A message longer than this waits for its room against [`TO_ROOMS`].
const QUEUED_FREE: usize = 4 * 1024;
/// Bytes of long messages waiting in rooms' queues, 64 MiB in all and 8 MiB of one address: a room busy decoding a map
/// must not collect them without end.
static TO_ROOMS: Shares = Shares::new(64 << 20, 8 << 20);
/// A message the client's network does not take for this long means nobody reads at the other end.
const WRITE_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_BINARY: usize = 4096;
/// Messages per second before a connection is dropped.
const MAX_MSG_RATE: u32 = 400;
/// Close code a page sends when the user leaves it (tab closed or navigated away; client `leavePage`). It is the only
/// close that is a deliberate leave: any other close, and any dropped socket, holds the player's slot for a reconnect.
pub const LEAVE_CODE: u16 = 4000;
/// Message tokens a connection may spend at once, and how many it gets back a second (see [`cost`]). Setting up a room
/// (hello, list, create, map, start and the map previews) takes about 50 within seconds.
const BUDGET_BURST: f64 = 80.0;
const BUDGET_REFILL: f64 = 10.0;
/// Rooms one address may hold open. A dropped player's seat keeps a room for a minute, so without a cap one address
/// could fill the server with rooms nobody is in.
const MAX_ROOMS_PER_IP: usize = 8;
/// Places of the room table kept for quick play (a tenth of a small table): custom rooms cannot keep everyone else out.
const QUICK_RESERVE: usize = 20;
/// A custom room without a match, a chat line or a join for this long, holding one player or none, may be closed when
/// a new room has no place.
const QUIET_ROOM: Duration = Duration::from_secs(10 * 60);
/// Data-channel messages that may wait for their connection's task, seconds of input frames: past it they are dropped,
/// and the client sends what they held again.
const RTC_IN_QUEUE: usize = 256;

/// What a message costs: more when the answer is large or the work heavy. Chat has its own budget in the room.
fn cost(msg: &ClientMsg) -> f64 {
    match msg {
        ClientMsg::Hello { .. }
        | ClientMsg::ListRooms
        | ClientMsg::JoinRoom { .. }
        | ClientMsg::CreateRoom { .. }
        | ClientMsg::QuickPlay { .. }
        | ClientMsg::SetMap { .. }
        | ClientMsg::SetLibraryMap { .. }
        | ClientMsg::SuggestMap { .. }
        | ClientMsg::SuggestCode { .. }
        | ClientMsg::UseOffer { .. }
        | ClientMsg::Start => 8.0,
        // every player's page asks for it whenever the host changes the map
        ClientMsg::GetMap => 4.0,
        ClientMsg::SetTeam { .. }
        | ClientMsg::MovePlayer { .. }
        | ClientMsg::SetLock { .. }
        | ClientMsg::SetSetting { .. }
        | ClientMsg::ResetSettings
        | ClientMsg::SetMode { .. }
        | ClientMsg::EditRoom { .. }
        | ClientMsg::AbortStart
        | ClientMsg::EndMatch
        | ClientMsg::Kick { .. }
        | ClientMsg::Mute { .. }
        | ClientMsg::Unban { .. }
        | ClientMsg::GiveHost { .. }
        | ClientMsg::Jukebox { .. }
        // answered with the whole state of the match
        | ClientMsg::Resync { .. } => 2.0,
        // the rest is cheap: a new colour or an opened editor reaches the others with the next paced lobby state
        _ => 0.0,
    }
}

/// The token bucket of one connection.
struct Budget {
    tokens: f64,
    at: Instant,
}

impl Budget {
    fn new() -> Budget {
        Budget { tokens: BUDGET_BURST, at: Instant::now() }
    }

    /// Takes `cost` tokens at `now`; false, taking none, when too few are left.
    fn spend(&mut self, cost: f64, now: Instant) -> bool {
        self.tokens = (self.tokens + now.duration_since(self.at).as_secs_f64() * BUDGET_REFILL).min(BUDGET_BURST);
        self.at = now;
        if self.tokens < cost {
            return false;
        }
        self.tokens -= cost;
        true
    }
}

/// One of an address's connection slots; released when dropped.
pub struct IpSlot {
    hub: Arc<Hub>,
    ip: IpAddr,
}

impl Drop for IpSlot {
    fn drop(&mut self) {
        let mut per_ip = self.hub.ip_conns.lock().unwrap();
        if let Some(n) = per_ip.get_mut(&self.ip) {
            *n -= 1;
            if *n == 0 {
                per_ip.remove(&self.ip);
            }
        }
    }
}

/// Claim one of `ip`'s slots, or `None` when it, or its wider block, is at the cap.
pub fn take_ip_slot(hub: &Arc<Hub>, ip: IpAddr) -> Option<IpSlot> {
    let (ip, wide) = (limit_key(ip), wide_key(ip));
    let max = hub.cfg.max_conns_per_ip;
    let mut per_ip = hub.ip_conns.lock().unwrap();
    if per_ip.get(&ip).copied().unwrap_or(0) >= max {
        return None;
    }
    // the block's count is summed from its addresses: the table holds no more than the connections there are
    let block = || per_ip.iter().filter(|(a, _)| wide_key(**a) == wide).map(|(_, n)| n).sum::<usize>();
    if wide.is_some() && block() >= max.saturating_mul(WIDE_ALLOWANCE) {
        return None;
    }
    *per_ip.entry(ip).or_insert(0) += 1;
    Some(IpSlot { hub: hub.clone(), ip })
}

/// Answers a connection that is not let in: why, as a `kicked` message, then the close frame. A browser cannot read
/// an HTTP refusal of the upgrade, so it is told on the socket.
pub async fn refuse(mut socket: Socket, reason: String, close: Close) {
    let kicked = Message::Text(json(&ServerMsg::Kicked { reason }).into());
    if socket.send(kicked).await.is_ok() && socket.send(close_message(close)).await.is_ok() {
        // as in `run`: dropping the socket before the client's answer can reset it and lose both frames
        let _ = tokio::time::timeout(Duration::from_secs(2), async { while socket.next().await.is_some() {} }).await;
    }
}

fn close_message(c: Close) -> Message {
    Message::Close(Some(CloseFrame { code: c.code.into(), reason: Utf8Bytes::from_static(c.reason) }))
}

/// Sends `msg`, a large one as fragments: the library's write buffer grows to the largest frame it has sent and never
/// shrinks.
async fn send_whole<S: Sink<Message> + Unpin>(sink: &mut S, msg: Message) -> Result<(), S::Error> {
    let (mut kind, mut rest): (Data, Bytes) = match msg {
        Message::Text(t) if t.len() > PIECE => (Data::Text, t.into()),
        Message::Binary(b) if b.len() > PIECE => (Data::Binary, b),
        msg => return sink.send(msg).await,
    };
    while !rest.is_empty() {
        let piece = rest.split_to(rest.len().min(PIECE));
        sink.send(Message::Frame(Frame::message(piece, OpCode::Data(kind), rest.is_empty()))).await?;
        kind = Data::Continue;
    }
    Ok(())
}

/// Serve one WebSocket. `account`: the signed-in account of the request's
/// session cookie, if any. `_slot` holds the address's slot until this returns.
/// `arrived`: when the request came in, before its ban and session were checked.
pub async fn serve(hub: Arc<Hub>, socket: Socket, ip: IpAddr, _slot: IpSlot, account: Option<AccountRef>, arrived: Instant) {
    hub.conns.fetch_add(1, Ordering::Relaxed);
    let conn_id = hub.next_conn.fetch_add(1, Ordering::Relaxed);
    run(&hub, socket, ip, conn_id, account, arrived).await;
    hub.conns.fetch_sub(1, Ordering::Relaxed);
}

/// Whether the room table takes another room (`quick`: a quick-play one) opened from `owner` at `now`: `Ok` with the
/// code of the quiet room that has to close to make place, if one must; `Err` with why not, as an error code and message.
fn room_for(
    rooms: &HashMap<String, RoomHandle>,
    max_rooms: usize,
    owner: IpAddr,
    quick: bool,
    now: Instant,
) -> Result<Option<String>, (&'static str, &'static str)> {
    let block = wide_key(owner);
    let in_block = || rooms.values().filter(|r| wide_key(r.owner) == block).count();
    if rooms.values().filter(|r| r.owner == owner).count() >= MAX_ROOMS_PER_IP
        || (block.is_some() && in_block() >= MAX_ROOMS_PER_IP * WIDE_ALLOWANCE)
    {
        return Err(("too_many_rooms", "Too many rooms are open from your network. Try again in a minute."));
    }
    let customs = || rooms.values().filter(|r| r.summary.lock().unwrap().quick.is_none()).count();
    if rooms.len() < max_rooms && (quick || customs() < max_rooms - QUICK_RESERVE.min(max_rooms / 10)) {
        return Ok(None);
    }
    let quiet = rooms.iter().filter_map(|(code, r)| {
        let s = r.summary.lock().unwrap();
        let since = s.active.filter(|at| now.saturating_duration_since(*at) >= QUIET_ROOM)?;
        (s.quick.is_none() && !s.in_match && s.players.len() <= 1).then_some((since, code))
    });
    quiet.min().map(|(_, code)| Some(code.clone())).ok_or(("server_full", "Too many rooms right now, try again later"))
}

struct Session {
    hub: Arc<Hub>,
    info: Option<ConnInfo>,
    room: Option<(RoomHandle, u32)>,
    out: mpsc::UnboundedSender<Out>,
    stats: Arc<ConnStats>,
    ip: IpAddr,
    conn_id: u64,
    account: Option<AccountRef>,
    /// Since its hello: counts this socket among the players online, and shows its account to friends as online.
    greeted: Option<Greeted>,
    presence: Option<Presence>,
    /// data received on the WebRTC channel
    rtc_in: mpsc::Sender<Vec<u8>>,
    /// When this connection last sent a WebRTC offer (offers are rate-limited).
    rtc_offered: Option<Instant>,
    budget: Budget,
}

impl Session {
    fn send(&self, m: &ServerMsg) {
        self.stats.send(&self.out, Out::Text(json(m)));
    }

    fn error(&self, code: &str, message: &str) {
        self.send(&ServerMsg::Error { code: code.into(), message: message.into() });
    }

    /// The client has to load the version that runs now: it is told so and disconnected.
    fn outdated(&self) {
        self.error("outdated", NEW_VERSION);
        self.stats.send(&self.out, Out::Close(close::OUTDATED));
    }

    /// How the connection ends when this server does: the client tries again, unless a newer version has taken over and
    /// nothing here is left to come back to.
    fn stopping(&self) -> Close {
        if !self.stranded() {
            return close::SHUTDOWN;
        }
        self.error("outdated", NEW_VERSION);
        close::OUTDATED
    }

    /// On a retired version (see [`crate::handover`]) without a room, so with nothing left to do here.
    fn stranded(&self) -> bool {
        self.hub.is_retired() && self.room.as_ref().is_none_or(|(r, _)| r.tx.is_closed())
    }

    fn leave_room(&mut self) {
        if let Some((r, id)) = self.room.take() {
            let _ = r.tx.send(RoomCmd::Leave { player: id, out: self.out.clone() });
        }
    }

    /// The socket closed or dropped: a page leave (`LEAVE_CODE`) leaves the lobby at once; any other drop holds the
    /// slot for a reconnect.
    fn drop_room(&mut self, leaving: bool) {
        if let Some((r, id)) = self.room.take() {
            let _ = r.tx.send(RoomCmd::Lost { player: id, out: self.out.clone(), leaving });
        }
    }

    async fn enter(&mut self, room: RoomHandle, password: Option<String>, resume: Option<String>) {
        let Some(info) = self.info.clone() else { return };
        self.leave_room();
        let (tx, rx) = oneshot::channel();
        if room.tx.send(RoomCmd::Join { conn: info, password, resume, reply: tx }).is_err() {
            return self.error("room_not_found", "Room not found");
        }
        match rx.await {
            // the room sends `joined` (with the resume token) itself
            Ok(Ok((id, _))) => self.room = Some((room, id)),
            Ok(Err((code, msg))) => self.error(&code, &msg),
            Err(_) => self.error("room_not_found", "Room not found"),
        }
    }

    /// The room runs on the older version `node`: the player goes to that version's page, if the room would take them in.
    async fn move_to(&self, node: &cluster::NodeInfo, room: String, password: Option<String>, resume: Option<String>) {
        let (Some(info), Some(build)) = (&self.info, node.build.clone()) else { return };
        let ask = cluster::Ask { room, who: info.into(), password, resume };
        match cluster::ask(&self.hub, node, &ask).await {
            Ok(()) => self.send(&ServerMsg::Moved { build, room: ask.room }),
            Err((code, message)) => self.error(&code, &message),
        }
    }

    /// See [`room_for`]. A retired version opens no room: asked under the room table's lock, so none slips in once
    /// `handover::emptied` has seen the last one go.
    fn place_for(&self, rooms: &HashMap<String, RoomHandle>, quick: bool) -> Result<Option<String>, (&'static str, &'static str)> {
        if self.hub.is_retired() {
            return Err(("outdated", NEW_VERSION));
        }
        room_for(rooms, self.hub.cfg.max_rooms, limit_key(self.ip), quick, Instant::now())
    }

    /// Tells the client when no room can be opened now: checked before the maps for one are loaded.
    fn refused_room(&self, quick: bool) -> bool {
        let refused = self.place_for(&self.hub.rooms.lock().unwrap(), quick).err();
        if let Some((code, message)) = refused {
            self.error(code, message);
        }
        refused.is_some()
    }

    async fn create_room(&mut self, name: String, password: Option<String>, max_players: u8, public: bool) {
        if self.refused_room(false) {
            return;
        }
        let rotation = crate::rotation::current(&self.hub).await;
        let map = rotation.maps_of("custom").into_iter().next().or_else(|| self.hub.maps.first().cloned());
        let map = crate::room::load(map.into_iter().collect()).await.pop();
        let setup = crate::room::RoomSetup::Custom { map, defaults: rotation.custom() };
        self.open_room(name, password, max_players, public, setup).await;
    }

    async fn open_room(&mut self, name: String, password: Option<String>, max_players: u8, public: bool, setup: crate::room::RoomSetup) {
        let password = password.filter(|p| !p.is_empty());
        if password.as_ref().is_some_and(|p| p.chars().count() > crate::room::MAX_PASSWORD_LEN) {
            return self.error("bad_password", &format!("Passwords are at most {} characters", crate::room::MAX_PASSWORD_LEN));
        }
        let name: String = clean_label(&name).trim().chars().take(MAX_ROOM_NAME_LEN).collect();
        let name = if name.is_empty() { format!("{}'s game", self.info.as_ref().unwrap().name) } else { name };
        let code = self.hub.new_code();
        let owner = limit_key(self.ip);
        let quick = matches!(setup, crate::room::RoomSetup::Quick { .. });
        // checked and inserted under one lock: connections of one address create rooms side by side
        let opened = {
            let mut rooms = self.hub.rooms.lock().unwrap();
            self.place_for(&rooms, quick).map(|quiet| {
                if let Some(old) = quiet.and_then(|code| rooms.remove(&code)) {
                    let _ = old.tx.send(RoomCmd::MakeWay);
                }
                let room = crate::room::spawn(self.hub.clone(), code.clone(), owner, name, password.clone(), max_players, public, setup);
                rooms.insert(code, room.clone());
                room
            })
        };
        let room = match opened {
            Ok(room) => room,
            Err((code, message)) => return self.error(code, message),
        };
        // the creator knows the password
        self.enter(room, password, None).await;
        // tell the main server once the room has its host (players, host country)
        self.hub.beat.notify_one();
    }

    /// Names of this account's friends by account id (empty for guests).
    async fn friend_names(&self) -> HashMap<i64, String> {
        let (Some(a), Some(store)) = (&self.account, self.hub.store()) else { return HashMap::new() };
        let (id, store) = (a.id, store.clone());
        let friends = tokio::task::spawn_blocking(move || store.friends(id)).await;
        match friends.map_err(|e| e.to_string()).and_then(|r| r.map_err(|e| e.to_string())) {
            Ok(list) => {
                list.into_iter().filter(|f| f.state == FriendState::Friend).map(|f| (f.account.id, f.account.name)).collect()
            }
            Err(e) => {
                debug!(conn = self.conn_id, "friends lookup failed: {e}");
                HashMap::new()
            }
        }
    }

    /// The viewer's coordinates, when geolocation knows them.
    fn viewer_coords(&self) -> Option<(f64, f64)> {
        self.hub.geo.lookup(self.ip).and_then(|v| v.coords)
    }

    /// Join the fullest open quick-play room of mode `queue` on any server,
    /// skipping the rooms in `exclude` (the oldest on a tie), or open a new
    /// one on the nearest server.
    async fn quick_play(&mut self, queue: Option<String>, exclude: Vec<String>) {
        let rotation = crate::rotation::current(&self.hub).await;
        let mode = match queue {
            Some(q) => rotation.mode(&q),
            None => rotation.modes().into_iter().next(),
        };
        let Some(mode) = mode else {
            return self.error("bad_queue", "Unknown quick-play mode");
        };
        // each room with the node that runs it (`None`: this server)
        let mut rooms: Vec<(crate::room::RoomSummary, Option<cluster::NodeInfo>)> =
            self.hub.summaries().into_iter().map(|r| (r, None)).collect();
        // the rooms of an older version fill up no more
        for node in cluster::live_nodes(&self.hub).into_iter().filter(|n| n.build.is_none()) {
            rooms.extend(node.rooms.iter().map(|r| (r.clone(), Some(node.clone()))));
        }
        let best = rooms
            .into_iter()
            .filter(|(r, _)| {
                r.quick.as_deref() == Some(mode.id.as_str())
                    && r.players.len() < r.max_players as usize
                    && !quick_seats_taken(r.players.iter().filter_map(|p| p.ip.parse().ok()), self.ip)
                    && !exclude.iter().any(|c| c.eq_ignore_ascii_case(&r.code))
            })
            .max_by_key(|(r, _)| (r.players.len(), std::cmp::Reverse(r.created_ms)));
        match best {
            Some((r, Some(node))) => {
                let then = ClientMsg::JoinRoom { room: r.code, password: None, resume: None };
                return self.send(&ServerMsg::Redirect { url: node.url, then: Box::new(then) });
            }
            Some((r, None)) => {
                if let Some(room) = self.hub.room(&r.code) {
                    return self.enter(room, None, None).await;
                }
            }
            None => {}
        }
        match cluster::nearest_site(&self.hub, self.viewer_coords()) {
            Site::Node(node) => {
                let then = ClientMsg::QuickPlay { queue: Some(mode.id), exclude };
                self.send(&ServerMsg::Redirect { url: node.url, then: Box::new(then) });
            }
            Site::Local => {
                if self.refused_room(true) {
                    return;
                }
                // a room counts the joins of everyone but its creator
                if !self.hub.joins.allow(limit_key(self.ip)) {
                    return self.error("rate_limited", TOO_MANY_JOINS);
                }
                let maps = crate::room::load(rotation.maps_of(&mode.id)).await;
                let (title, max) = (mode.meta.title.clone(), mode.meta.max_players.max(1));
                self.open_room(title, None, max, true, crate::room::RoomSetup::Quick { mode, maps }).await
            }
        }
    }

    async fn text(&mut self, text: &str) {
        let msg: ClientMsg = match serde_json::from_str(text) {
            Ok(m) => m,
            Err(_) => return self.error("bad_message", "Malformed message"),
        };
        if text.len() > MAX_PLAIN_TEXT && !matches!(msg, ClientMsg::SetMap { .. } | ClientMsg::SuggestCode { .. }) {
            return self.error("bad_message", "That message is too long");
        }
        if !self.budget.spend(cost(&msg), Instant::now()) {
            return self.error("rate_limited", "You're doing that too much!");
        }
        let for_a_room = matches!(
            msg,
            ClientMsg::Hello { .. } | ClientMsg::JoinRoom { .. } | ClientMsg::RtcOffer { .. } | ClientMsg::LeaveRoom
        );
        if !for_a_room && self.stranded() {
            return self.outdated();
        }
        match msg {
            ClientMsg::Hello { version, name, color, ticket, build, key } => {
                if self.hub.cfg.build_id.as_ref().is_some_and(|id| build.as_ref() != Some(id)) {
                    return self.outdated();
                }
                let (account, xp) = match self.hello_account(ticket.as_deref()).await {
                    Ok(found) => found,
                    Err(()) => return self.error("bad_ticket", "Sign in again"),
                };
                self.account = account;
                self.hub.set_socket_account(self.conn_id, self.account.as_ref().map(|a| a.id));
                self.presence = self.account.as_ref().map(|a| self.hub.presence(a.id));
                // signed in: the account name is the player name
                let name = match &self.account {
                    Some(a) => a.name.trim().to_string(),
                    // spaces in a row show as one, so a guest gets the one: "Jo  Do" must not pass for "Jo Do"
                    None => name.split_whitespace().collect::<Vec<_>>().join(" "),
                };
                if version != PROTOCOL_VERSION {
                    return self.error("version", "Please reload the page: the game was updated");
                }
                // an account keeps the name it has, even one that could not be chosen now
                let fits = if self.account.is_some() { name_shape(&name) } else { valid_name(&name) };
                if !fits {
                    return self.error("invalid_playername", "Names are 1-15 letters, digits, spaces or underscores");
                }
                // nor as the people running the server
                if self.account.is_none() && reserved_name(&name) {
                    return self.error("bad_name", "That name is reserved. Choose another one");
                }
                // a guest must not pose as an account; when nobody can say, the name is let through
                if self.account.is_none() && self.hub.backend.name_registered(&name).await == Ok(true) {
                    return self.error("bad_name", NAME_TAKEN);
                }
                self.greeted.get_or_insert_with(|| self.hub.greet());
                self.info = Some(ConnInfo {
                    xp,
                    name: name.clone(),
                    out: self.out.clone(),
                    stats: self.stats.clone(),
                    ip: self.ip,
                    connected: Instant::now(),
                    account: self.account.clone(),
                    color: color.map(|c| c & 0xffffff),
                    browser: key.as_deref().and_then(browser_key),
                });
                debug!(conn = self.conn_id, %name, "hello");
                self.send(&ServerMsg::Welcome {
                    version: PROTOCOL_VERSION,
                    server: format!("neobox {}", env!("CARGO_PKG_VERSION")),
                    rtc: self.hub.rtc.is_some(),
                    region: self.hub.cfg.region.clone(),
                });
            }
            _ if self.info.is_none() => self.error("no_hello", "Say hello first"),
            ClientMsg::ListRooms => {
                let friends = self.friend_names().await;
                let coords = self.viewer_coords();
                let viewer = self.hub.geo.lookup(self.ip);
                let local_distance = coords.zip(self.hub.cfg.location).map(|(a, b)| distance_km(a, b));
                let local_country = self.hub.server_country();
                let mut found: Vec<(crate::room::RoomSummary, String, Option<String>, Option<u32>)> = self
                    .hub
                    .summaries()
                    .into_iter()
                    .map(|r| (r, self.hub.cfg.region.clone(), local_country.clone(), local_distance))
                    .collect();
                for node in cluster::live_nodes(&self.hub) {
                    let d = coords.zip(node.location).map(|(a, b)| distance_km(a, b));
                    let region = node.region;
                    let country = node.country;
                    found.extend(node.rooms.into_iter().map(|r| (r, region.clone(), country.clone(), d)));
                }
                let rooms = found
                    .into_iter()
                    .filter(|(r, _, _, _)| r.public)
                    .map(|(r, region, server_country, distance)| {
                        // Show the server's country beside its city name so flags never contradict the region
                        // (e.g. a host in Turkey on a Chicago server still shows the US flag next to Chicago).
                        let country = if region.is_empty() {
                            r.host_country.or(server_country)
                        } else {
                            server_country.or(r.host_country)
                        };
                        RoomInfo {
                            friends: r.players.iter().filter_map(|p| p.account.and_then(|a| friends.get(&a).cloned())).collect(),
                            code: r.code,
                            name: r.name,
                            players: r.players.len() as u8,
                            max_players: r.max_players,
                            password: r.password,
                            in_match: r.in_match,
                            map: r.map_name,
                            mode: r.game_mode,
                            quick: r.quick,
                            jukebox: r.jukebox,
                            region,
                            distance,
                            country,
                        }
                    })
                    .collect();
                self.send(&ServerMsg::Rooms { rooms, country: viewer.and_then(|v| v.country) });
            }
            ClientMsg::CreateRoom { name, password, max_players, public } => {
                match cluster::nearest_site(&self.hub, self.viewer_coords()) {
                    Site::Node(node) => {
                        let then = ClientMsg::CreateRoom { name, password, max_players, public };
                        self.send(&ServerMsg::Redirect { url: node.url, then: Box::new(then) });
                    }
                    Site::Local => self.create_room(name, password, max_players, public).await,
                }
            }
            ClientMsg::JoinRoom { room, password, resume } => match self.hub.room(&room) {
                // the room counts this join, unless it gives a held seat back
                Some(r) => self.enter(r, password, resume).await,
                // the version that runs now knows every room there is
                None if self.hub.is_retired() => self.outdated(),
                None => match cluster::node_with_room(&self.hub, &room) {
                    Some(node) if node.build.is_some() => self.move_to(&node, room, password, resume).await,
                    Some(node) => {
                        let then = ClientMsg::JoinRoom { room, password, resume };
                        self.send(&ServerMsg::Redirect { url: node.url, then: Box::new(then) });
                    }
                    // guessing room codes is joining too
                    None if !self.hub.joins.allow(limit_key(self.ip)) => self.error("rate_limited", TOO_MANY_JOINS),
                    None if resume.as_deref().is_some_and(crate::room::is_stale_token) => {
                        self.error("server_restarted", "The server restarted, so that room is gone")
                    }
                    None => self.error("room_not_found", "Room not found"),
                },
            },
            ClientMsg::QuickPlay { queue, exclude } => self.quick_play(queue, exclude).await,
            ClientMsg::LeaveRoom => {
                self.leave_room();
                self.send(&ServerMsg::Left);
            }
            ClientMsg::RtcOffer { sdp } => {
                let Some(rtc) = &self.hub.rtc else { return self.error("rtc_unavailable", "WebRTC is disabled") };
                if sdp.len() > 16 * 1024 {
                    return self.error("bad_message", "Offer too large");
                }
                // each offer builds a peer on the RTC task: one every few seconds per connection
                if self.rtc_offered.is_some_and(|t| t.elapsed() < RTC_OFFER_GAP) {
                    return self.error("rtc_failed", "Too many WebRTC offers, wait a few seconds");
                }
                self.rtc_offered = Some(Instant::now());
                match rtc.offer(self.conn_id, sdp, self.stats.clone(), self.rtc_in.clone()).await {
                    Ok(sdp) => self.send(&ServerMsg::RtcAnswer { sdp }),
                    Err(e) => {
                        debug!(conn = self.conn_id, "rtc offer failed: {e}");
                        self.error("rtc_failed", "WebRTC negotiation failed");
                    }
                }
            }
            other => {
                // the colour also applies to rooms joined later on this connection
                if let (ClientMsg::SetColor { color }, Some(info)) = (&other, self.info.as_mut()) {
                    info.color = Some(color & 0xffffff);
                }
                match &self.room {
                    Some((r, id)) => {
                        let mut waiting = None;
                        if text.len() > QUEUED_FREE {
                            waiting = TO_ROOMS.take(limit_key(self.ip), text.len() as u32);
                            if waiting.is_none() {
                                return self.error("busy", BUSY);
                            }
                        }
                        if r.tx.send(RoomCmd::Msg { player: *id, msg: other, out: self.out.clone() }).is_err() {
                            self.room = None;
                            self.error("not_in_room", "Room closed");
                        } else if let Some(waiting) = waiting {
                            let _ = r.tx.send(RoomCmd::Taken(waiting));
                        }
                    }
                    None => self.error("not_in_room", "Join a room first"),
                }
            }
        }
    }

    /// A binary frame; `udp`: it came over the data channel.
    fn binary(&mut self, b: &[u8], udp: bool) {
        let Ok(frame) = ClientFrame::decode(b) else { return };
        match frame {
            // answered here, never by the room actor: a busy room must not make a healthy link look silent
            ClientFrame::Ping { client_time } => {
                let pong = ServerFrame::Pong { client_time, server_tick: 0, tick_phase: 0.0 }.encode();
                self.stats.send(&self.out, Out::WsBinary(pong));
            }
            frame => {
                if let Some((r, id)) = &self.room {
                    if r.tx.send(RoomCmd::Frame { player: *id, frame, udp, out: self.out.clone() }).is_err() {
                        self.room = None;
                    }
                }
            }
        }
    }

    /// Who a hello claims to be. On a game node the ticket names the
    /// signed-in account (a bad or expired ticket is refused; no ticket is a
    /// guest). On the main server the session cookie does, and XP comes from the store.
    async fn hello_account(&self, ticket: Option<&str>) -> Result<(Option<AccountRef>, Option<u64>), ()> {
        if self.hub.cfg.main_url.is_some() {
            let Some(t) = ticket else { return Ok((None, None)) };
            let (account, xp) = crate::ticket::verify(&self.hub.cfg.cluster_secret, t, crate::ticket::now()).ok_or(())?;
            return Ok((Some(account), Some(xp)));
        }
        let xp = match &self.account {
            Some(a) => self.hub.backend.account_xp(a.id).await.ok(),
            None => None,
        };
        Ok((self.account.clone(), xp))
    }
}

/// Told to a client of another version than this server's.
const NEW_VERSION: &str = "A new version of neobox is out. Reload to play.";

/// A client that sends nothing for this long, not even a pong to our ping, is dropped: its network is gone or it is frozen.
const SILENT_AFTER: Duration = Duration::from_secs(10);

/// How many checks in a row, one every 2 s, find a socket stranded before it is closed: a client that has just come back
/// gets the time to ask for its seat.
const STRANDED_CHECKS: u32 = 5;

/// Minimum gap between WebRTC offers from one connection; a legitimate client retries after 15 s.
const RTC_OFFER_GAP: Duration = Duration::from_secs(3);

async fn run(hub: &Arc<Hub>, socket: Socket, ip: IpAddr, conn_id: u64, account: Option<AccountRef>, arrived: Instant) {
    let (mut sink, mut stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Out>();
    let (rtc_tx, mut rtc_rx) = mpsc::channel::<Vec<u8>>(RTC_IN_QUEUE);
    let stats = Arc::new(ConnStats::default());
    let (evict_tx, mut evicted) = mpsc::unbounded_channel::<Option<String>>();
    let account_id = account.as_ref().map(|a| a.id);
    hub.add_socket(conn_id, ip, account_id, evict_tx);
    let mut s = Session {
        hub: hub.clone(),
        info: None,
        room: None,
        out: out_tx,
        stats: stats.clone(),
        ip,
        conn_id,
        account,
        greeted: None,
        presence: None,
        rtc_in: rtc_tx,
        rtc_offered: None,
        budget: Budget::new(),
    };
    let started = Instant::now();
    let writer_stats = stats.clone();
    let writer_hub = hub.clone();
    let mut writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval(Duration::from_secs(2));
        loop {
            tokio::select! {
                o = out_rx.recv() => {
                    if let Some(o) = &o {
                        writer_stats.taken(o);
                    }
                    let msg = match o {
                        Some(Out::Text(t)) => Message::Text(Utf8Bytes::from(t)),
                        Some(Out::Binary(b)) => match &writer_hub.rtc {
                            Some(rtc) if writer_stats.udp.load(Ordering::Relaxed) => {
                                rtc.send(conn_id, b);
                                continue;
                            }
                            _ => Message::Binary(b.into()),
                        },
                        Some(Out::WsBinary(b)) => Message::Binary(b.into()),
                        Some(Out::DropUdp) => {
                            if let Some(rtc) = &writer_hub.rtc {
                                rtc.close(conn_id);
                            }
                            // every `rtc_` error sends the client back to the socket (client/src/net.ts)
                            let stalled = ServerMsg::Error { code: "rtc_stalled".into(), message: "The data channel stopped".into() };
                            Message::Text(json(&stalled).into())
                        }
                        Some(Out::Close(c)) => {
                            let _ = sink.send(close_message(c)).await;
                            break;
                        }
                        None => {
                            let _ = sink.send(Message::Close(None)).await;
                            break;
                        }
                    };
                    if !matches!(tokio::time::timeout(WRITE_TIMEOUT, send_whole(&mut sink, msg)).await, Ok(Ok(()))) {
                        break;
                    }
                }
                _ = ping.tick() => {
                    let t = started.elapsed().as_micros() as u64;
                    let ping = sink.send(Message::Ping(t.to_le_bytes().to_vec().into()));
                    if !matches!(tokio::time::timeout(WRITE_TIMEOUT, ping).await, Ok(Ok(()))) {
                        break;
                    }
                }
            }
        }
    });
    let mut window = Instant::now();
    let mut last_seen = Instant::now();
    let mut idle = tokio::time::interval(Duration::from_secs(2));
    let mut stranded = 0;
    let mut count = 0u32;
    let mut stop = hub.shutdown.subscribe();
    // why the server closes this socket, if it does: sent as the close frame. subscribe() marks the current value as
    // seen, so a shutdown that began before this socket subscribed is read here, not awaited by changed().
    let mut closing: Option<Close> = if *stop.borrow_and_update() { Some(s.stopping()) } else { None };
    // a ban or suspension made while the request was being checked and upgraded found no socket to close
    if let Some(reason) = hub.evicted_since(arrived, ip, account_id) {
        if let Some(reason) = reason {
            s.send(&ServerMsg::Kicked { reason });
        }
        closing = Some(close::BANNED);
    }
    let mut leaving = false;
    // the writer sent a close frame, or the socket failed under it: nothing more goes out
    let mut writer_done = false;
    while closing.is_none() {
        if stats.backed_up() {
            // no close frame: it would wait behind what the client does not read
            info!(conn = conn_id, %ip, "client stopped reading: disconnecting");
            break;
        }
        let mut udp = false;
        let msg = tokio::select! {
            m = stream.next() => match m {
                Some(Ok(m)) => m,
                Some(Err(e)) => {
                    closing = wire::close_for(&e);
                    if closing.is_some_and(|c| c.reason == close::BUSY.reason) {
                        s.error("busy", BUSY);
                    }
                    break;
                }
                None => break,
            },
            Some(b) = rtc_rx.recv() => {
                udp = true;
                Message::Binary(b.into())
            }
            Some(reason) = evicted.recv() => {
                if let Some(reason) = reason {
                    s.send(&ServerMsg::Kicked { reason });
                }
                s.leave_room();
                closing = Some(close::BANNED);
                break;
            }
            _ = &mut writer => {
                writer_done = true;
                break;
            }
            _ = stop.changed() => {
                closing = Some(s.stopping());
                break;
            }
            _ = idle.tick() => {
                if last_seen.elapsed() >= SILENT_AFTER {
                    closing = Some(close::SILENT);
                    break;
                }
                stranded = if s.stranded() { stranded + 1 } else { 0 };
                if stranded == STRANDED_CHECKS {
                    s.outdated();
                }
                continue;
            }
        };
        last_seen = Instant::now();
        count += 1;
        if window.elapsed() >= Duration::from_secs(1) {
            window = Instant::now();
            count = 0;
        } else if count > MAX_MSG_RATE {
            info!(conn = conn_id, %ip, "message flood: disconnecting");
            closing = Some(close::FLOOD);
            break;
        }
        match msg {
            Message::Text(t) => {
                stats.bytes_in.fetch_add(t.len() as u64, Ordering::Relaxed);
                stats.msgs_in.fetch_add(1, Ordering::Relaxed);
                if t.len() > MAX_TEXT {
                    closing = Some(close::TOO_BIG);
                    break;
                }
                s.text(t.as_str()).await;
            }
            Message::Binary(b) => {
                stats.bytes_in.fetch_add(b.len() as u64, Ordering::Relaxed);
                stats.msgs_in.fetch_add(1, Ordering::Relaxed);
                if b.len() > MAX_BINARY {
                    closing = Some(close::TOO_BIG);
                    break;
                }
                s.binary(&b, udp);
            }
            Message::Pong(p) => {
                if p.len() == 8 {
                    let sent = u64::from_le_bytes(p[..8].try_into().unwrap());
                    let now = started.elapsed().as_micros() as u64;
                    let rtt = now.saturating_sub(sent) / 1000;
                    let old = stats.rtt_ms.load(Ordering::Relaxed) as u64;
                    let smoothed = if old == 0 { rtt } else { (old * 3 + rtt) / 4 };
                    stats.rtt_ms.store(smoothed as u32, Ordering::Relaxed);
                }
            }
            // reading never yields a bare frame
            Message::Ping(_) | Message::Frame(_) => {}
            Message::Close(frame) => {
                leaving = frame.is_some_and(|f| u16::from(f.code) == LEAVE_CODE);
                break;
            }
        }
    }
    hub.forget_socket(conn_id);
    if let Some(rtc) = &hub.rtc {
        rtc.close(conn_id);
    }
    if let Some(c) = closing {
        // queued behind everything sent so far; the writer sends it and exits
        s.stats.send(&s.out, Out::Close(c));
    }
    s.drop_room(leaving);
    drop(s);
    if closing.is_some() || writer_done {
        // keep reading until the writer has sent the close frame and the client has answered it: dropping the socket
        // with a pong still unread resets the connection, and the client can lose the close frame with it
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            // a finished task must not be polled again
            if !writer_done {
                let _ = (&mut writer).await;
            }
            while stream.next().await.is_some() {}
        })
        .await;
    }
    writer.abort();
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::hub::Config;
    use futures_util::StreamExt;
    use std::net::SocketAddr;
    use crate::room::RoomSummary;
    use std::sync::Mutex;
    use tokio_tungstenite::tungstenite::Message as ClientMsg;

    /// A hub with an empty store and the real `/ws` route on a free local port.
    pub(crate) async fn start() -> (Arc<Hub>, String) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let dir = std::env::temp_dir().join(format!("neobox-conn-test-{}-{port}", std::process::id()));
        let mut cfg = Config::from_env();
        cfg.data = dir.join("neobox.db");
        cfg.max_conns_per_ip = 32;
        // tests give a socket an address of its own with `X-Forwarded-For`
        cfg.trust_proxy = true;
        let store = crate::open_store(&cfg.data);
        let hub = Hub::new(cfg, Vec::new(), crate::rotation::Rotation::default(), None, Some(store));
        let app = axum::Router::new().route("/ws", axum::routing::get(crate::ws)).with_state(hub.clone());
        tokio::spawn(async move {
            axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap();
        });
        (hub, format!("ws://127.0.0.1:{port}/ws"))
    }

    /// Reads until the server closes the socket; returns the close code and reason it sent.
    async fn read_close<S>(ws: &mut S) -> Option<(u16, String)>
    where
        S: futures_util::Stream<Item = Result<ClientMsg, tokio_tungstenite::tungstenite::Error>> + Unpin,
    {
        // an overall deadline: the server pings every 2 s, so a per-frame timeout would never fire
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match ws.next().await {
                    Some(Ok(ClientMsg::Close(Some(f)))) => return Some((u16::from(f.code), f.reason.to_string())),
                    Some(Ok(ClientMsg::Close(None))) | Some(Err(_)) | None => return None,
                    Some(Ok(_)) => continue,
                }
            }
        })
        .await
        .expect("no close frame within 5 s")
    }

    #[tokio::test]
    async fn socket_accepted_during_shutdown_gets_the_shutdown_frame() {
        let (hub, url) = start().await;
        hub.shutdown.send_replace(true);
        let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        assert_eq!(read_close(&mut ws).await, Some((close::SHUTDOWN.code, close::SHUTDOWN.reason.to_string())));
    }

    #[tokio::test]
    async fn open_socket_gets_the_shutdown_frame_when_shutdown_begins() {
        let (hub, url) = start().await;
        let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        hub.shutdown.send_replace(true);
        assert_eq!(read_close(&mut ws).await, Some((close::SHUTDOWN.code, close::SHUTDOWN.reason.to_string())));
    }

    #[tokio::test]
    async fn an_idle_socket_of_a_version_that_ends_is_sent_to_the_new_one() {
        let (hub, url) = start().await;
        let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        hub.retired.send_replace(Some("bbbbbbbbbbbbbbbb".into()));
        hub.shutdown.send_replace(true);
        assert_eq!(read_close(&mut ws).await, Some((close::OUTDATED.code, close::OUTDATED.reason.to_string())));
    }

    #[tokio::test]
    async fn evicted_socket_is_told_why_and_closed() {
        let (hub, url) = start().await;
        let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        hub.evict(crate::hub::Evict::Ip("127.0.0.1".parse().unwrap()), Some("gone"));
        let told = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(Ok(ClientMsg::Text(t))) = ws.next().await {
                    return t.to_string();
                }
            }
        });
        assert_eq!(told.await.unwrap(), json(&ServerMsg::Kicked { reason: "gone".into() }));
        assert_eq!(read_close(&mut ws).await, Some((close::BANNED.code, close::BANNED.reason.to_string())));
    }

    #[test]
    fn message_budget_allows_a_burst_then_refills() {
        let mut b = Budget::new();
        let now = b.at;
        assert!(b.spend(BUDGET_BURST, now));
        assert!(!b.spend(8.0, now));
        // cheap messages still pass, and time brings the tokens back
        assert!(b.spend(0.0, now));
        assert!(b.spend(8.0, now + Duration::from_secs(1)));
    }

    /// A connection from this machine as `account`, and what is sent to it.
    fn session(hub: Arc<Hub>, account: Option<AccountRef>) -> (Session, mpsc::UnboundedReceiver<Out>) {
        let (out, out_rx) = mpsc::unbounded_channel();
        let (rtc_in, _) = mpsc::channel(1);
        let s = Session {
            hub,
            info: None,
            room: None,
            out,
            stats: Arc::new(ConnStats::default()),
            ip: "127.0.0.1".parse().unwrap(),
            conn_id: 1,
            account,
            greeted: None,
            presence: None,
            rtc_in,
            rtc_offered: None,
            budget: Budget::new(),
        };
        (s, out_rx)
    }

    /// A guest who has said hello to `hub`, with the client it wants.
    async fn guest(hub: &Arc<Hub>, name: &str) -> (Session, mpsc::UnboundedReceiver<Out>) {
        let (mut s, mut rx) = session(hub.clone(), None);
        let (build, key) = (hub.cfg.build_id.clone(), Some("0123456789abcdef0123456789abcdef".into()));
        s.text(&json(&neobox_net::ClientMsg::Hello { version: PROTOCOL_VERSION, name: name.into(), color: None, ticket: None, build, key })).await;
        assert_eq!(told(&mut rx), ["welcome"]);
        (s, rx)
    }

    /// What a session was told since the last look: the kinds of message, the code of an error, the version of a move.
    fn told(rx: &mut mpsc::UnboundedReceiver<Out>) -> Vec<String> {
        let mut all = Vec::new();
        while let Ok(out) = rx.try_recv() {
            match out {
                Out::Text(text) => {
                    let v: serde_json::Value = serde_json::from_str(&text).unwrap();
                    let more = v["code"].as_str().or(v["build"].as_str()).map(|m| format!(" {m}")).unwrap_or_default();
                    all.push(format!("{}{more}", v["t"].as_str().unwrap()));
                }
                Out::Close(why) => all.push(format!("closed {}", why.reason)),
                _ => {}
            }
        }
        all
    }

    fn create(password: Option<&str>) -> String {
        json(&neobox_net::ClientMsg::CreateRoom { name: "Room".into(), password: password.map(Into::into), max_players: 8, public: true })
    }

    fn join(room: &str, password: Option<&str>) -> String {
        json(&neobox_net::ClientMsg::JoinRoom { room: room.into(), password: password.map(Into::into), resume: None })
    }

    fn only_room(hub: &Hub) -> String {
        let rooms = hub.rooms.lock().unwrap();
        assert_eq!(rooms.len(), 1);
        rooms.keys().next().unwrap().clone()
    }

    const OUTDATED: [&str; 2] = ["error outdated", "closed outdated"];

    #[tokio::test]
    async fn a_retired_version_serves_its_rooms_and_nobody_else() {
        let (hub, _) = start().await;
        let (mut host, mut host_rx) = guest(&hub, "Ann").await;
        host.text(&create(None)).await;
        let room = only_room(&hub);
        let (mut waiting, mut waiting_rx) = guest(&hub, "Bob").await;
        hub.retired.send_replace(Some("bbbbbbbbbbbbbbbb".into()));

        let list = json(&neobox_net::ClientMsg::ListRooms);
        told(&mut host_rx);
        host.text(&list).await;
        assert!(!told(&mut host_rx).iter().any(|t| t.contains("outdated")), "a player in a room stays");
        waiting.text(&list).await;
        assert_eq!(told(&mut waiting_rx), OUTDATED);
        let (mut late, mut late_rx) = guest(&hub, "Cy").await;
        late.text(&join(&room, None)).await;
        assert!(told(&mut late_rx).iter().any(|t| t == "joined"), "its rooms take players in");
        let (mut lost, mut lost_rx) = guest(&hub, "Dee").await;
        lost.text(&join("ZZZZZZ", None)).await;
        assert_eq!(told(&mut lost_rx), OUTDATED);
        let (mut maker, mut maker_rx) = guest(&hub, "Eve").await;
        maker.text(&create(None)).await;
        assert_eq!(told(&mut maker_rx), OUTDATED);
        assert_eq!(only_room(&hub), room);
    }

    /// The version `build` of a server whose versions meet in `dir`, as main.rs runs it, and its end.
    #[cfg(unix)]
    fn version(dir: &std::path::Path, build: &str) -> (Arc<Hub>, tokio::task::JoinHandle<std::io::Result<()>>) {
        let mut cfg = Config::from_env();
        cfg.data = dir.join("neobox.db");
        cfg.build_id = Some(build.into());
        cfg.run_dir = Some(dir.into());
        let store = crate::open_store(&cfg.data);
        let hub = Hub::new(cfg, Vec::new(), crate::rotation::Rotation::default(), None, Some(store));
        let stop = {
            let hub = hub.clone();
            async move { crate::handover::emptied(&hub).await }
        };
        let served = crate::handover::serve(hub.clone(), axum::Router::new(), dir.into(), build.into(), stop);
        (hub, tokio::spawn(served))
    }

    #[cfg(unix)]
    async fn until(what: &str, ok: impl Fn() -> bool) {
        let waited = tokio::time::timeout(Duration::from_secs(15), async {
            while !ok() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });
        assert!(waited.await.is_ok(), "{what}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_older_version_goes_on_until_its_last_room_has_closed() {
        const OLD: &str = "aaaaaaaaaaaaaaaa";
        const NEW: &str = "bbbbbbbbbbbbbbbb";
        const CRASHED: &str = "cccccccccccccccc";
        let dir = std::env::temp_dir().join(format!("neobox-versions-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let has = |build: &str| ["up", "sock", "ctl"].map(|kind| dir.join(format!("{build}.{kind}")).exists());
        for kind in ["up", "sock", "ctl"] {
            std::fs::write(dir.join(format!("{CRASHED}.{kind}")), "").unwrap();
        }

        let (old, ended) = version(&dir, OLD);
        until("the first version runs", || has(OLD) == [true; 3]).await;
        // Caddy reaches the first two through its group, and must not reach the third
        let mode = |kind: &str| {
            use std::os::unix::fs::PermissionsExt;
            std::fs::metadata(dir.join(format!("{OLD}.{kind}"))).unwrap().permissions().mode() & 0o777
        };
        until("the marker can be read", || mode("up") == 0o640).await;
        assert_eq!([mode("sock"), mode("ctl")], [0o660, 0o600]);
        until("a crashed version is cleared away", || has(CRASHED) == [false; 3]).await;
        let (mut host, _host_rx) = guest(&old, "Ann").await;
        host.text(&create(Some("sesame"))).await;
        let room = only_room(&old);

        let (new, _running) = version(&dir, NEW);
        until("the new version knows the room", || cluster::node_with_room(&new, &room).is_some()).await;
        assert!(old.is_retired() && !new.is_retired());
        // the room says who gets in, before anybody leaves the new version's page
        let (mut late, mut late_rx) = guest(&new, "Cy").await;
        late.text(&join(&room, Some("guess"))).await;
        assert_eq!(told(&mut late_rx), ["error wrong_password"]);
        late.text(&join(&room, Some("sesame"))).await;
        assert_eq!(told(&mut late_rx), [format!("moved {OLD}")]);
        let (mut late, mut late_rx) = guest(&old, "Cy").await;
        late.text(&join(&room, Some("sesame"))).await;
        assert!(told(&mut late_rx).iter().any(|t| t == "joined"));

        host.leave_room();
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert!(!ended.is_finished(), "it ended under a player");
        late.leave_room();
        tokio::time::timeout(Duration::from_secs(15), ended).await.expect("it ends by itself").unwrap().unwrap();
        assert_eq!(has(OLD), [false; 3]);
        assert_eq!(has(NEW), [true; 3]);
        assert!(dir.join("current.sock").exists(), "the old version took the new one's place with it");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_account_keeps_a_name_with_two_spaces_and_a_guest_gets_one() {
        let (hub, _) = start().await;
        let account = AccountRef { id: 7, name: "a  b".into() };
        for (account, asked, welcomed) in [(Some(account), "x", "a  b"), (None, " a   b ", "a b")] {
            let (mut s, _rx) = session(hub.clone(), account);
            let hello = neobox_net::ClientMsg::Hello { version: PROTOCOL_VERSION, name: asked.into(), color: None, ticket: None, build: None, key: None };
            s.text(&json(&hello)).await;
            assert_eq!(s.info.map(|i| i.name).as_deref(), Some(welcomed));
        }
    }

    #[tokio::test]
    async fn a_socket_counts_as_a_player_online_from_its_hello_on() {
        let (hub, _) = start().await;
        let al = AccountRef { id: 7, name: "Al".into() };
        let (mut s, _rx) = session(hub.clone(), Some(al));
        let seen = || (hub.greeted.load(Ordering::Relaxed), hub.is_online(7));
        assert_eq!(seen(), (0, false), "it is only open");
        // a second hello (a new name) is the same player
        for name in ["Al", "Al"] {
            let hello = neobox_net::ClientMsg::Hello { version: PROTOCOL_VERSION, name: name.into(), color: None, ticket: None, build: None, key: None };
            s.text(&json(&hello)).await;
        }
        assert_eq!(seen(), (1, true));
        drop(s);
        assert_eq!(seen(), (0, false));
    }

    #[tokio::test]
    async fn hello_knows_a_browser_by_a_well_formed_key_alone() {
        let (hub, _) = start().await;
        let mut known = Vec::new();
        let (key, other) = ("0123456789abcdef0123456789abcdef", "f123456789abcdef0123456789abcdef");
        for sent in [Some(key), Some(key), Some(other), Some(&key[1..]), Some("g123456789abcdef0123456789abcdef"), None] {
            let (mut s, _rx) = session(hub.clone(), None);
            let sent = sent.map(String::from);
            let hello = neobox_net::ClientMsg::Hello { version: PROTOCOL_VERSION, name: "x".into(), color: None, ticket: None, build: None, key: sent };
            s.text(&json(&hello)).await;
            known.push(s.info.expect("welcomed").browser);
        }
        assert!(known[0].is_some() && known[0] == known[1] && known[0] != known[2], "{known:?}");
        assert_eq!(known[3..], [None, None, None]);
    }

    /// A room as the table sees it.
    fn listed(owner: u8, seats: usize, in_match: bool, active: Instant) -> RoomHandle {
        let (tx, _) = mpsc::unbounded_channel();
        let summary = RoomSummary { players: vec![Default::default(); seats], in_match, active: Some(active), ..Default::default() };
        RoomHandle { tx, summary: Arc::new(Mutex::new(summary)), owner: IpAddr::from([203, 0, 113, owner]) }
    }

    #[test]
    fn custom_rooms_leave_place_for_quick_play_and_a_quiet_one_makes_way() {
        let t0 = Instant::now();
        let owner = "198.51.100.1".parse().unwrap();
        // a table of 10 keeps one place for quick play
        let mut rooms: HashMap<String, RoomHandle> = (0..9).map(|i| (format!("R{i}"), listed(i, 2, false, t0))).collect();
        let later = t0 + QUIET_ROOM + Duration::from_secs(1);
        assert_eq!(room_for(&rooms, 10, owner, false, later).map_err(|e| e.0), Err("server_full"));
        assert_eq!(room_for(&rooms, 10, owner, true, later), Ok(None));
        // of the rooms with one player or none and no match, the one quiet longest makes way
        rooms.insert("R0".into(), listed(0, 1, false, t0 + Duration::from_secs(1)));
        rooms.insert("R1".into(), listed(1, 1, false, t0));
        rooms.insert("R2".into(), listed(2, 0, true, t0));
        assert_eq!(room_for(&rooms, 10, owner, false, later), Ok(Some("R1".into())));
        // but not before it has been quiet long enough
        let soon = t0 + QUIET_ROOM - Duration::from_secs(1);
        assert_eq!(room_for(&rooms, 10, owner, false, soon).map_err(|e| e.0), Err("server_full"));
    }

    #[tokio::test]
    async fn a_block_of_ipv6_addresses_shares_a_wider_number_of_connections() {
        let (hub, _) = start().await;
        let slot = |ip: String| take_ip_slot(&hub, ip.parse().unwrap());
        let _held: Vec<_> = (0..128).map(|i| slot(format!("2001:db8:1:{}::1", i / 32)).unwrap()).collect();
        assert!(slot("2001:db8:1:9::1".into()).is_none(), "four times one address's 32 from a /48");
        assert!(slot("2001:db8:2::1".into()).is_some(), "the next block");
        // thirty players behind one IPv4 address, at each of several neighbours
        let behind: Vec<_> = (0..180).filter_map(|i| slot(format!("192.0.2.{}", i / 30))).collect();
        assert_eq!(behind.len(), 180);
    }

    #[test]
    fn a_block_of_ipv6_addresses_shares_a_wider_number_of_rooms() {
        let t0 = Instant::now();
        let of = |ip: &str| limit_key(ip.parse().unwrap());
        let mut rooms: HashMap<String, RoomHandle> = (0..32)
            .map(|i| (format!("R{i}"), RoomHandle { owner: of(&format!("2001:db8:1:{}::1", i / 8)), ..listed(0, 2, false, t0) }))
            .collect();
        let place = |rooms: &HashMap<String, RoomHandle>, ip: &str| room_for(rooms, 200, of(ip), false, t0).map_err(|e| e.0);
        assert_eq!(place(&rooms, "2001:db8:1:9::1"), Err("too_many_rooms"));
        assert_eq!(place(&rooms, "2001:db8:2::1"), Ok(None), "the next block");
        rooms.remove("R0");
        assert_eq!(place(&rooms, "2001:db8:1:9::1"), Ok(None));
        // IPv4 neighbours each have their own eight
        let neighbours = (0..48).map(|i| (format!("N{i}"), RoomHandle { owner: of(&format!("192.0.2.{}", i / 8)), ..listed(0, 2, false, t0) }));
        rooms.extend(neighbours);
        assert_eq!(place(&rooms, "192.0.2.6"), Ok(None));
    }

    #[tokio::test]
    async fn an_eviction_made_while_a_socket_upgrades_reaches_it() {
        let (hub, url) = start().await;
        // one made before a socket arrives was checked at the door
        hub.evict(crate::hub::Evict::Ip("127.0.0.1".parse().unwrap()), Some("over"));
        let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        let told = tokio::time::timeout(Duration::from_millis(500), async {
            loop {
                match ws.next().await {
                    Some(Ok(ClientMsg::Ping(_))) => {}
                    other => return other,
                }
            }
        });
        assert!(told.await.is_err(), "a socket that came later stays");
        // here the suspension lands after the upgrade's checks and before the socket is listed
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let upgrade = |axum::extract::State(hub): axum::extract::State<Arc<Hub>>, upgrade: wire::Upgrade| async move {
            let (arrived, ip): (_, IpAddr) = (Instant::now(), "127.0.0.1".parse().unwrap());
            hub.evict(crate::hub::Evict::Account(7), Some("suspended"));
            let slot = take_ip_slot(&hub, ip).unwrap();
            let account = AccountRef { id: 7, name: "Ann".into() };
            upgrade.on_upgrade(ip, 1 << 16, move |socket| serve(hub, socket, ip, slot, Some(account), arrived))
        };
        let app = axum::Router::new().route("/ws", axum::routing::get(upgrade)).with_state(hub.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        let first = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(Ok(ClientMsg::Text(t))) = ws.next().await {
                    return t.to_string();
                }
            }
        });
        assert_eq!(first.await.expect("told why"), json(&ServerMsg::Kicked { reason: "suspended".into() }));
        assert_eq!(read_close(&mut ws).await, Some((close::BANNED.code, close::BANNED.reason.to_string())));
    }

    #[tokio::test]
    async fn long_messages_waiting_for_a_busy_room_are_limited_per_address() {
        let (hub, _) = start().await;
        // a room actor whose queue is not read
        let (room_tx, room_rx) = mpsc::unbounded_channel::<RoomCmd>();
        let room = RoomHandle { tx: room_tx, summary: Arc::new(Mutex::new(RoomSummary::default())), owner: "127.0.0.1".parse().unwrap() };
        let seated = |ip: &str| {
            let (mut s, rx) = session(hub.clone(), None);
            s.ip = ip.parse().unwrap();
            s.room = Some((room.clone(), 1));
            s.info = Some(ConnInfo {
                name: "Sender".into(),
                out: s.out.clone(),
                stats: s.stats.clone(),
                ip: s.ip,
                connected: Instant::now(),
                account: None,
                color: None,
                xp: None,
                browser: None,
            });
            (s, rx)
        };
        let refused = |rx: &mut mpsc::UnboundedReceiver<Out>| {
            std::iter::from_fn(|| rx.try_recv().ok()).any(|o| matches!(o, Out::Text(t) if t.contains("\"busy\"")))
        };
        let map = json(&neobox_net::ClientMsg::SetMap { code: "x".repeat(2 << 20), name: None });
        let (mut s, mut rx) = seated("198.51.100.90");
        let ip: IpAddr = "198.51.100.90".parse().unwrap();
        // the first four come to just over 8 MiB, the address's share
        for _ in 0..3 {
            s.text(&map).await;
        }
        assert!(!refused(&mut rx));
        s.text(&map).await;
        assert!(refused(&mut rx), "the address has its share waiting");
        assert_eq!(TO_ROOMS.held_by(ip) as usize, 3 * map.len());
        // what is short still goes through, and so does another address
        s.text(&json(&neobox_net::ClientMsg::Chat { text: "hello".into() })).await;
        assert!(!refused(&mut rx));
        let (mut other, mut other_rx) = seated("198.51.100.91");
        other.text(&map).await;
        assert!(!refused(&mut other_rx));
        // the room takes what waited (or is gone): the bytes are free again
        drop((room_rx, room, s, other));
        assert_eq!(TO_ROOMS.held_by(ip), 0);
    }

    #[tokio::test]
    async fn large_messages_go_out_in_pieces() {
        let text = "é€😀x".repeat(50_000);
        let mut sent: Vec<Message> = Vec::new();
        send_whole(&mut sent, Message::text(text.clone())).await.unwrap();
        send_whole(&mut sent, Message::text("small")).await.unwrap();
        assert_eq!(sent.pop(), Some(Message::text("small")));
        let mut joined = Vec::new();
        for (i, msg) in sent.iter().enumerate() {
            let Message::Frame(frame) = msg else { panic!("not a fragment: {msg:?}") };
            assert!(frame.payload().len() <= PIECE);
            assert_eq!(frame.header().opcode, OpCode::Data(if i == 0 { Data::Text } else { Data::Continue }));
            assert_eq!(frame.header().is_final, i == sent.len() - 1);
            joined.extend_from_slice(frame.payload());
        }
        assert_eq!(joined, text.as_bytes());
    }

    #[tokio::test]
    async fn a_map_of_the_largest_size_travels_there_and_back() {
        let (_, url) = start().await;
        let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        // a valid code grown large: the decoder skips blanks inside it
        let code = neobox_sim::MapData::default().to_code();
        let code = format!("{}{}{}", &code[..1], " ".repeat(crate::room::MAX_MAP_CODE - code.len()), &code[1..]);
        for msg in [
            neobox_net::ClientMsg::Hello { version: PROTOCOL_VERSION, name: "Painter".into(), color: None, ticket: None, build: None, key: None },
            neobox_net::ClientMsg::CreateRoom { name: "r".into(), password: None, max_players: 4, public: false },
            neobox_net::ClientMsg::SetMap { code: code.clone(), name: None },
            neobox_net::ClientMsg::GetMap,
        ] {
            ws.send(ClientMsg::text(json(&msg))).await.unwrap();
        }
        let back = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if let Some(Ok(ClientMsg::Text(t))) = ws.next().await {
                    let m: serde_json::Value = serde_json::from_str(&t).unwrap();
                    assert_ne!(m["t"], "error", "{m}");
                    if m["t"] == "map_code" {
                        return m["code"].as_str().unwrap().to_owned();
                    }
                }
            }
        });
        // the room keeps the code trimmed, blanks inside and all
        assert_eq!(back.await.expect("the map comes back"), code);
    }

    #[tokio::test]
    async fn liveness_pong_goes_out_on_the_websocket() {
        // a pong must never travel the unreliable WebRTC channel: the client reads it on the socket it pinged on
        let (hub, _) = start().await;
        let (mut s, mut out_rx) = session(hub, None);
        s.binary(&ClientFrame::Ping { client_time: 1.5 }.encode(), false);
        match out_rx.try_recv() {
            Ok(Out::WsBinary(b)) => {
                assert_eq!(ServerFrame::decode(&b).unwrap(), ServerFrame::Pong { client_time: 1.5, server_tick: 0, tick_phase: 0.0 });
            }
            other => panic!("expected a WebSocket pong, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn liveness_pong_does_not_wait_for_a_busy_room() {
        // a room actor whose queue is never read: the pong still goes out at once, so a busy room cannot starve liveness
        let (hub, _) = start().await;
        let (room_tx, _room_rx) = mpsc::unbounded_channel::<RoomCmd>();
        let room = RoomHandle { tx: room_tx, summary: Arc::new(Mutex::new(RoomSummary::default())), owner: "127.0.0.1".parse().unwrap() };
        let (mut s, mut out_rx) = session(hub, None);
        s.room = Some((room, 1));
        s.binary(&ClientFrame::Ping { client_time: 2.5 }.encode(), false);
        match out_rx.try_recv() {
            Ok(Out::WsBinary(b)) => {
                assert_eq!(ServerFrame::decode(&b).unwrap(), ServerFrame::Pong { client_time: 2.5, server_tick: 0, tick_phase: 0.0 });
            }
            other => panic!("expected a pong while the room is busy, got {other:?}"),
        }
    }
}
