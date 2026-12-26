//! End-to-end checks against a real server process on a free local port:
//! room create/join, reconnect by token, quick-play rooms, password rooms,
//! the `/lock` `/unlock` `/ban` `/unban` chat commands, friends' presence,
//! lobby signals (presence lines, typing, colours, start countdown) and the
//! experience awarded when a match ends.

use futures_util::{SinkExt, StreamExt};
use neobox_net::*;
use serde_json::{json, Value};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

/// How long to wait for an expected server message.
const WAIT: Duration = Duration::from_secs(5);
const STARTUP: Duration = Duration::from_secs(30);

/// A free local port no other test of this run was given. The system can hand the same one out again until the server that
/// asked for it listens, and the two tests would then share a server.
fn free_port() -> u16 {
    static TAKEN: Mutex<Vec<u16>> = Mutex::new(Vec::new());
    let mut taken = TAKEN.lock().unwrap();
    loop {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        if !taken.contains(&port) {
            taken.push(port);
            return port;
        }
    }
}

/// A server process with its own port and data directory, killed on drop.
struct Server {
    child: Child,
    port: u16,
    dir: PathBuf,
}

impl Server {
    fn start() -> Server {
        Server::start_with_admin_password("")
    }

    /// `start`, with the admin interface enabled under `admin_password`.
    fn start_with_admin_password(admin_password: &str) -> Server {
        let port = free_port();
        let dir = std::env::temp_dir().join(format!("neobox-test-{}-{port}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let child = Command::new(env!("CARGO_BIN_EXE_neobox-server"))
            .env("NEOBOX_BIND", format!("127.0.0.1:{port}"))
            .env("NEOBOX_RTC_BIND", "off")
            .env("NEOBOX_DATA", dir.join("neobox.db"))
            .env("NEOBOX_MAPS", root.join("maps"))
            .env("NEOBOX_STATIC", &dir)
            .env("NEOBOX_MAX_CONNS_PER_IP", "32")
            .env("NEOBOX_TRUST_PROXY", "false")
            .env("NEOBOX_ADMIN_PASSWORD", admin_password)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start neobox-server");
        let server = Server { child, port, dir };
        let deadline = Instant::now() + STARTUP;
        while std::net::TcpStream::connect(("127.0.0.1", port)).is_err() {
            assert!(Instant::now() < deadline, "server did not start listening");
            std::thread::sleep(Duration::from_millis(50));
        }
        server
    }

    fn ws(&self) -> String {
        format!("ws://127.0.0.1:{}/ws", self.port)
    }

    /// One HTTP/1.1 request: (status, session cookie set by the answer, JSON body or Null).
    async fn http(&self, method: &str, path: &str, cookie: Option<&str>, body: Option<Value>) -> (u16, Option<String>, Value) {
        self.http_from(method, path, cookie, None, body).await
    }

    /// `http` with one more request header, such as the `Origin` a page on another site sends.
    async fn http_from(&self, method: &str, path: &str, cookie: Option<&str>, header: Option<(&str, &str)>, body: Option<Value>) -> (u16, Option<String>, Value) {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", self.port)).await.unwrap();
        let body = body.map(|b| b.to_string()).unwrap_or_default();
        let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: {}\r\n", body.len());
        if !body.is_empty() {
            req.push_str("Content-Type: application/json\r\n");
        }
        if let Some(c) = cookie {
            req.push_str(&format!("Cookie: {c}\r\n"));
        }
        if let Some((name, value)) = header {
            req.push_str(&format!("{name}: {value}\r\n"));
        }
        req.push_str("\r\n");
        req.push_str(&body);
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.unwrap();
        let raw = String::from_utf8(raw).unwrap();
        let (head, payload) = raw.split_once("\r\n\r\n").expect("http response head");
        let status = head.split(' ').nth(1).and_then(|s| s.parse().ok()).expect("http status");
        let mut set_cookie = None;
        for line in head.lines().skip(1) {
            let (k, v) = line.split_once(':').unwrap();
            let k = k.to_ascii_lowercase();
            assert!(!(k == "transfer-encoding" && v.contains("chunked")), "chunked bodies are not handled here");
            // the first one is the session's
            if k == "set-cookie" && set_cookie.is_none() {
                set_cookie = v.trim().split(';').next().map(str::to_string);
            }
        }
        let json = if payload.trim().is_empty() { Value::Null } else { serde_json::from_str(payload).unwrap_or(Value::String(payload.into())) };
        (status, set_cookie, json)
    }

    /// Register an account and return its session cookie.
    async fn register(&self, name: &str) -> String {
        let (status, cookie, body) = self.http("POST", "/api/account/register", None, Some(json!({ "name": name, "password": "correct horse" }))).await;
        assert_eq!(status, 200, "register {name}: {body}");
        cookie.expect("register sets the session cookie")
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// A room seat: the player id there and its resume token.
struct Seat {
    code: String,
    you: u32,
    token: String,
}

struct Client {
    ws: Socket,
}

impl Client {
    async fn connect(url: &str, name: &str) -> Client {
        Client::connect_as(url, name, None).await
    }

    /// Connect, optionally with an account's session cookie, and say hello.
    async fn connect_as(url: &str, name: &str, cookie: Option<&str>) -> Client {
        let mut req = url.into_client_request().unwrap();
        if let Some(c) = cookie {
            req.headers_mut().insert("Cookie", c.parse().unwrap());
        }
        let (ws, _) = tokio_tungstenite::connect_async(req).await.expect("connect");
        let mut c = Client { ws };
        c.send(&ClientMsg::Hello { version: PROTOCOL_VERSION, name: name.into(), color: None, ticket: None, build: None, key: None }).await;
        c.until("welcome", |m| matches!(m, ServerMsg::Welcome { .. }).then_some(Ok(()))).await.unwrap();
        c
    }

    async fn send(&mut self, m: &ClientMsg) {
        let text = serde_json::to_string(m).unwrap();
        self.ws.send(Message::Text(text.into())).await.expect("send");
    }

    /// Reads server messages until `f` decides on one; fails after `WAIT`.
    async fn until<T>(&mut self, what: &str, mut f: impl FnMut(&ServerMsg) -> Option<Result<T, String>>) -> Result<T, String> {
        let deadline = Instant::now() + WAIT;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let next = tokio::time::timeout(left, self.ws.next()).await.map_err(|_| format!("timed out waiting for {what}"))?;
            match next {
                Some(Ok(Message::Text(t))) => {
                    let m: ServerMsg = serde_json::from_str(t.as_str()).map_err(|e| format!("bad server message: {e}"))?;
                    if let Some(v) = f(&m) {
                        return v;
                    }
                }
                Some(Ok(_)) => {}
                Some(Err(e)) => return Err(format!("socket error waiting for {what}: {e}")),
                None => return Err(format!("connection closed waiting for {what}")),
            }
        }
    }

    /// The next room state that `f` accepts.
    async fn room_where(&mut self, what: &str, f: impl Fn(&RoomState) -> bool) -> RoomState {
        self.until(what, |m| match m {
            ServerMsg::Room { room } if f(room) => Some(Ok(room.clone())),
            _ => None,
        })
        .await
        .unwrap()
    }

    /// The seat after create or join, or the server's refusal as `code: message`.
    async fn seat(&mut self, what: &str) -> Result<(Seat, RoomState), String> {
        let (you, token) = self
            .until(what, |m| match m {
                ServerMsg::Joined { you, token } => Some(Ok((*you, token.clone()))),
                ServerMsg::Error { code, message } => Some(Err(format!("{code}: {message}"))),
                _ => None,
            })
            .await?;
        let room = self.room_where(what, |_| true).await;
        Ok((Seat { code: room.code.clone(), you, token }, room))
    }

    async fn create(&mut self, password: Option<&str>) -> Result<(Seat, RoomState), String> {
        self.send(&ClientMsg::CreateRoom { name: "test room".into(), password: password.map(Into::into), max_players: 8, public: true }).await;
        self.seat("create room").await
    }

    async fn join(&mut self, code: &str, password: Option<&str>, resume: Option<&str>) -> Result<(Seat, RoomState), String> {
        self.send(&ClientMsg::JoinRoom { room: code.into(), password: password.map(Into::into), resume: resume.map(Into::into) }).await;
        self.seat("join room").await
    }

    async fn chat(&mut self, text: &str) {
        self.send(&ClientMsg::Chat { text: text.into() }).await;
    }
}

#[tokio::test]
async fn rooms_reconnect_quick_play_and_host_commands() {
    let server = Server::start();
    let url = server.ws();

    let mut host = Client::connect(&url, "opener").await;
    let (h, room) = host.create(None).await.unwrap();
    assert_eq!(room.players.len(), 1);
    assert!(room.players[0].host, "the creator hosts the room");

    let mut guest = Client::connect(&url, "guest").await;
    let (g, _) = guest.join(&h.code, None, None).await.unwrap();
    host.room_where("guest in room", |r| r.players.len() == 2).await;
    assert_ne!(g.you, h.you);

    // a lost connection holds its slot; the resume token gives it back
    drop(guest);
    host.room_where("guest slot held", |r| r.players.iter().any(|p| p.name == "guest" && !p.connected)).await;
    let mut guest = Client::connect(&url, "guest").await;
    let (back, _) = guest.join(&h.code, None, Some(&g.token)).await.unwrap();
    assert_eq!((back.you, back.token.as_str()), (g.you, g.token.as_str()), "resume restores the same slot");
    host.room_where("guest reconnected", |r| r.players.iter().any(|p| p.name == "guest" && p.connected)).await;

    // quick play opens a host-less room of the mode (size, game mode and limit
    // from the rotation) that starts by itself; the next player of the same
    // mode lands in it unless they exclude it; leaving answers `left`
    let mut quick = Client::connect(&url, "quick").await;
    quick.send(&ClientMsg::QuickPlay { queue: Some("qp_1".into()), exclude: vec![] }).await;
    let (q, room) = quick.seat("quick play").await.unwrap();
    assert_ne!(q.code, h.code, "quick play never lands in a custom room");
    assert_eq!(room.quick.as_deref(), Some("qp_1"));
    assert_eq!((room.name.as_str(), room.max_players), ("Last One Standing", 4));
    assert_eq!((room.settings.game_mode, room.settings.objective_limit), (2, 2.0), "rounds, two to win");
    assert!(room.players.iter().all(|p| !p.host), "quick-play rooms have no host");
    quick.until("quick match start", |m| matches!(m, ServerMsg::MatchStart { .. } | ServerMsg::Snapshot { .. }).then_some(Ok(()))).await.unwrap();
    let mut second = Client::connect(&url, "second").await;
    second.send(&ClientMsg::QuickPlay { queue: Some("qp_1".into()), exclude: vec![] }).await;
    let (s, _) = second.seat("second quick play").await.unwrap();
    assert_eq!(s.code, q.code, "the same mode fills the open quick-play room");
    second.until("late join snapshot", |m| matches!(m, ServerMsg::Snapshot { .. }).then_some(Ok(()))).await.unwrap();
    let mut third = Client::connect(&url, "third").await;
    third.send(&ClientMsg::QuickPlay { queue: Some("qp_1".into()), exclude: vec![q.code.clone()] }).await;
    let (t, _) = third.seat("third quick play").await.unwrap();
    assert_ne!(t.code, q.code, "an excluded room is skipped");
    let mut teams = Client::connect(&url, "teams").await;
    teams.send(&ClientMsg::QuickPlay { queue: Some("qp_2".into()), exclude: vec![] }).await;
    let (_, room) = teams.seat("team quick play").await.unwrap();
    assert_eq!((room.name.as_str(), room.max_players, room.settings.game_mode), ("Team Battle", 8, 5));
    assert!(room.players.iter().all(|p| p.team == 2 || p.team == 3), "team quick play puts players in teams");
    quick.send(&ClientMsg::LeaveRoom).await;
    quick.until("left", |m| matches!(m, ServerMsg::Left).then_some(Ok(()))).await.unwrap();

    host.chat("/lock").await;
    host.room_where("/lock", |r| r.locked).await;
    host.chat("/unlock").await;
    host.room_where("/unlock", |r| !r.locked).await;

    // a ban removes the player, lists the name and refuses a rejoin
    host.chat("/ban guest").await;
    host.room_where("/ban", |r| r.bans.iter().any(|b| b == "guest") && !r.players.iter().any(|p| p.name == "guest")).await;
    let mut banned = Client::connect(&url, "guest").await;
    let refused = banned.join(&h.code, None, None).await.err().expect("a banned player must not join");
    assert!(refused.starts_with("banned:"), "{refused}");

    // commands spend the chat budget (3 at once, then one per 3 seconds)
    tokio::time::sleep(Duration::from_secs(4)).await;
    host.chat("/unban guest").await;
    host.room_where("/unban", |r| r.bans.is_empty()).await;
    banned.join(&h.code, None, None).await.expect("unbanned player rejoins");
}

#[tokio::test]
async fn commands_share_the_chat_budget() {
    let server = Server::start();
    let mut host = Client::connect(&server.ws(), "opener").await;
    host.create(None).await.unwrap();
    for _ in 0..4 {
        host.chat("/help").await;
    }
    host.until("command flood refused", |m| match m {
        ServerMsg::Error { code, .. } if code == "rate_limited" => Some(Ok(())),
        _ => None,
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn password_rooms() {
    let server = Server::start();
    let url = server.ws();

    let mut host = Client::connect(&url, "opener").await;
    let long = "x".repeat(65);
    let err = host.create(Some(&long)).await.err().expect("overlong password refused");
    assert!(err.starts_with("bad_password:"), "{err}");

    let (h, room) = host.create(Some("hunter2")).await.expect("the creator joins their own password room");
    assert!(room.password);

    let mut guest = Client::connect(&url, "guest").await;
    let err = guest.join(&h.code, None, None).await.err().expect("no password refused");
    assert!(err.starts_with("wrong_password:"), "{err}");
    let err = guest.join(&h.code, Some("hunter3"), None).await.err().expect("wrong password refused");
    assert!(err.starts_with("wrong_password:"), "{err}");
    guest.join(&h.code, Some("hunter2"), None).await.expect("right password joins");

    // quick play never lands in a password room
    let mut quick = Client::connect(&url, "quick").await;
    quick.send(&ClientMsg::QuickPlay { queue: None, exclude: vec![] }).await;
    let (q, room) = quick.seat("quick play").await.unwrap();
    assert_ne!(q.code, h.code);
    assert_eq!(room.quick.as_deref(), Some("qp_1"), "the first mode");
}

/// Browsers ask for compressed answers. A large one is sent in pieces, and the compressed body has to end properly.
#[tokio::test]
async fn a_large_map_reaches_a_browser_whole() {
    let server = Server::start();
    let alice = server.register("alice").await;
    // a valid code grown large: the decoder skips blanks inside it
    let code = neobox_sim::MapData::default().to_code();
    let code = format!("{}{}{}", &code[..1], " ".repeat(300 * 1024), &code[1..]);
    let body = json!({ "name": "Big", "description": "", "code": code, "visibility": "private" });
    let (status, _, map) = server.http("POST", "/api/library", Some(&alice), Some(body)).await;
    assert_eq!(status, 201, "{map}");
    for encoding in ["gzip", "br"] {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", server.port)).await.unwrap();
        let req = format!(
            "GET /api/library/{} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nAccept-Encoding: {encoding}\r\nCookie: {alice}\r\n\r\n",
            map["id"]
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.unwrap();
        let end = raw.windows(4).position(|w| w == b"\r\n\r\n").expect("http response head");
        let head = String::from_utf8_lossy(&raw[..end]).to_ascii_lowercase();
        assert!(head.contains(&format!("content-encoding: {encoding}")), "{head}");
        assert!(raw.ends_with(b"\r\n0\r\n\r\n"), "{encoding}: cut off after {} bytes", raw.len());
    }
}

#[tokio::test]
async fn friends_see_presence_and_room() {
    let server = Server::start();
    let alice = server.register("alice").await;
    let bob = server.register("bob").await;

    let (status, _, body) = server.http("POST", "/api/friends/request", Some(&alice), Some(json!({ "name": "bob" }))).await;
    assert!((200..300).contains(&status), "request: {status} {body}");
    let (status, _, body) = server.http("POST", "/api/friends/accept", Some(&bob), Some(json!({ "name": "alice" }))).await;
    assert!((200..300).contains(&status), "accept: {status} {body}");

    let bob_entry = |list: Value| -> Value {
        list.as_array().expect("friend list").iter().find(|f| f["name"] == "bob").cloned().expect("bob is listed")
    };
    let (_, _, list) = server.http("GET", "/api/friends", Some(&alice), None).await;
    let entry = bob_entry(list);
    assert_eq!(entry["state"], "friend");
    assert_eq!(entry["online"], false);

    let mut socket = Client::connect_as(&server.ws(), "bob", Some(&bob)).await;
    let (seat, _) = socket.create(None).await.unwrap();
    let (_, _, list) = server.http("GET", "/api/friends", Some(&alice), None).await;
    let entry = bob_entry(list);
    assert_eq!(entry["online"], true, "{entry}");
    assert_eq!(entry["room"]["code"], seat.code.as_str(), "{entry}");

    drop(socket);
    let deadline = Instant::now() + WAIT;
    loop {
        let (_, _, list) = server.http("GET", "/api/friends", Some(&alice), None).await;
        if bob_entry(list)["online"] == false {
            break;
        }
        assert!(Instant::now() < deadline, "bob still online after closing his socket");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The chat line `text` from the server (system lines have `from: None`).
fn is_chat(m: &ServerMsg, text: &str) -> bool {
    matches!(m, ServerMsg::Chat { text: t, .. } if t == text)
}

#[tokio::test]
async fn lobby_signals_and_start_countdown() {
    let server = Server::start();
    let url = server.ws();
    let mut host = Client::connect(&url, "opener").await;
    let (h, _) = host.create(None).await.unwrap();
    let mut guest = Client::connect(&url, "guest").await;
    let (g, _) = guest.join(&h.code, None, None).await.unwrap();
    host.until("join line", |m| is_chat(m, "guest has joined the game").then_some(Ok(()))).await.unwrap();

    // typing reaches the others, not the typist
    guest.send(&ClientMsg::Typing).await;
    let who = host.until("typing", |m| match m {
        ServerMsg::Typing { player } => Some(Ok(*player)),
        _ => None,
    });
    assert_eq!(who.await.unwrap(), g.you);

    // colours and editor presence show in the room state
    guest.send(&ClientMsg::SetColor { color: 0x123456 }).await;
    host.room_where("colour", |r| r.players.iter().any(|p| p.id == g.you && p.color == 0x123456)).await;
    guest.send(&ClientMsg::Editing { open: true }).await;
    host.room_where("editing", |r| r.players.iter().any(|p| p.id == g.you && p.editing)).await;

    // a player who picks no colour takes the first palette colour no one in the room uses (the host has the first)
    let mut third = Client::connect(&url, "third").await;
    let (t, _) = third.join(&h.code, None, None).await.unwrap();
    host.room_where("default colour", |r| {
        let colour = |id| r.players.iter().find(|p| p.id == id).map(|p| p.color);
        colour(h.you) == Some(0xf9fc91) && colour(t.you) == Some(0x33658a)
    })
    .await;

    // emoji shortcodes become emoji
    guest.chat("gg :fire:").await;
    host.until("emoji", |m| is_chat(m, "gg 🔥").then_some(Ok(()))).await.unwrap();

    // two players: start counts down and can be aborted; /settings lists the settings
    host.send(&ClientMsg::Start).await;
    host.room_where("countdown", |r| r.starting).await;
    host.send(&ClientMsg::AbortStart).await;
    host.room_where("aborted", |r| !r.starting && !r.in_match).await;
    host.chat("/settings").await;
    host.until("settings", |m| matches!(m, ServerMsg::Chat { text, .. } if text.contains("timeScale: ")).then_some(Ok(()))).await.unwrap();
    host.send(&ClientMsg::Start).await;
    host.until("countdown match start", |m| matches!(m, ServerMsg::MatchStart { .. }).then_some(Ok(()))).await.unwrap();

    // the room's map code is served for the editor
    host.send(&ClientMsg::GetMap).await;
    let code = host.until("map code", |m| match m {
        ServerMsg::MapCode { code, .. } => Some(Ok(code.clone())),
        _ => None,
    });
    assert!(!code.await.unwrap().is_empty());

    drop(guest);
    host.room_where("guest slot held", |r| r.players.iter().any(|p| p.id == g.you && !p.connected)).await;
}

#[tokio::test]
async fn match_end_awards_experience() {
    let server = Server::start();
    let alice = server.register("alice").await;
    let url = server.ws();
    let mut host = Client::connect_as(&url, "alice", Some(&alice)).await;
    host.create(None).await.unwrap();
    let mut guest = Client::connect(&url, "guest").await;
    let code = host.room_where("room", |_| true).await.code;
    guest.join(&code, None, None).await.unwrap();

    // a map with spawns and no ground: everyone falls; one life each ends the game
    let void = r#"{"b":[],"j":[],"s":[{"1":15,"2":10},{"1":25,"2":10}],"p":[],"tu":[],"tc":[],"gp":[],"c":[],"set":{"3":40,"15":40,"16":25}}"#;
    host.send(&ClientMsg::SetMap { code: neobox_sim::map::encode_code(void), name: Some("void".into()) }).await;
    host.send(&ClientMsg::SetMode { mode: 1 }).await;
    host.chat("/set objectiveLimit 1").await;
    host.room_where("lives, one life", |r| r.settings.game_mode == 1 && r.settings.objective_limit == 1.0 && r.map_name == "void").await;
    host.send(&ClientMsg::Start).await;

    let deadline = Instant::now() + Duration::from_secs(60);
    // the guest is read here too: the server pings every 2 s and drops a client that answers nothing for 10 s
    let mut guest_award = None;
    let mut guest_open = true;
    let award = loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let found = tokio::select! {
            next = host.ws.next() => match next {
                Some(Ok(Message::Text(t))) => match serde_json::from_str::<ServerMsg>(t.as_str()) {
                    Ok(ServerMsg::Xp(a)) => Some(a),
                    _ => None,
                },
                _ => None,
            },
            next = guest.ws.next(), if guest_open => {
                match next {
                    Some(Ok(Message::Text(t))) => {
                        if let Ok(ServerMsg::Xp(a)) = serde_json::from_str::<ServerMsg>(t.as_str()) {
                            guest_award = Some(a);
                        }
                    }
                    Some(Ok(_)) => {}
                    _ => guest_open = false,
                }
                None
            }
            _ = tokio::time::sleep(left) => panic!("no experience before the deadline"),
        };
        if let Some(a) = found {
            break a;
        }
    };
    assert!(!award.quick);
    assert_eq!(award.xp, Some(award.gained as u64), "a new account's total is its first award");
    assert_eq!(award.level, level_of(award.gained as u64));
    let (_, _, me) = server.http("GET", "/api/account/me", Some(&alice), None).await;
    assert_eq!(me["xp"], award.gained, "{me}");
    // guests get the same award message, without an account total
    let guest_award = match guest_award {
        Some(a) => a,
        None => guest
            .until("guest award", |m| match m {
                ServerMsg::Xp(a) => Some(Ok(a.clone())),
                _ => None,
            })
            .await
            .unwrap(),
    };
    assert_eq!((guest_award.xp, guest_award.level), (None, 0));
    host.until("match end", |m| matches!(m, ServerMsg::MatchEnd { .. }).then_some(Ok(()))).await.unwrap();
}

#[tokio::test]
async fn race_finish_sets_a_fastest_time() {
    let server = Server::start();
    let alice = server.register("alice").await;
    // checkpoint 1 above the finish (2), under the spawn: falling passes both
    let race = r#"{"b":[{"1":0,"2":15,"3":13,"31":1,"s":[{"p":[-3,-0.25,3,-0.25,3,0.25,-3,0.25]}]},
        {"1":1,"2":15,"3":19,"31":2,"s":[{"p":[-3,-0.25,3,-0.25,3,0.25,-3,0.25]}]}],
        "j":[],"s":[{"1":15,"2":10}],"p":[],"tu":[],"tc":[],"gp":[],"c":[],"set":{"3":40,"15":40,"16":25}}"#;
    let body = json!({ "name": "race", "description": "", "code": neobox_sim::map::encode_code(race), "visibility": "unlisted" });
    let (status, _, made) = server.http("POST", "/api/library", Some(&alice), Some(body)).await;
    assert_eq!(status, 201, "{made}");
    let map = made["id"].as_i64().unwrap();

    let mut host = Client::connect_as(&server.ws(), "alice", Some(&alice)).await;
    host.create(None).await.unwrap();
    host.send(&ClientMsg::SetLibraryMap { id: map, key: None }).await;
    host.send(&ClientMsg::SetMode { mode: 0 }).await;
    host.chat("/set recordMode true").await;
    host.room_where("race map, kills, record mode", |r| r.map.as_ref().is_some_and(|m| m.id == map) && r.settings.record_mode).await;
    host.send(&ClientMsg::Start).await;
    let line = host
        .until("personal best", |m| match m {
            ServerMsg::Chat { from: None, text, .. } if text.contains("personal best") => Some(Ok(text.clone())),
            _ => None,
        })
        .await
        .unwrap();
    assert!(line.starts_with("alice set a personal best: ") && line.ends_with('s'), "{line}");
    let (status, _, rows) = server.http("GET", &format!("/api/library/{map}/records"), Some(&alice), None).await;
    assert_eq!(status, 200, "{rows}");
    assert_eq!(rows.as_array().map(Vec::len), Some(1), "{rows}");
    assert_eq!((rows[0]["rank"].as_i64(), rows[0]["name"].as_str()), (Some(1), Some("alice")), "{rows}");
    assert!(rows[0]["ticks"].as_i64().is_some_and(|t| t > 0), "{rows}");
}

/// A system line a client got, such as the answer to a command.
async fn notice(client: &mut Client, text: &str) {
    client
        .until(text, |m| matches!(m, ServerMsg::Chat { from: None, text: t, .. } if t == text).then_some(Ok(())))
        .await
        .unwrap();
}

/// Ids count up, so an unlisted map answers a stranger like a map that does not exist, on every route and room command.
/// Its link's key opens it, a room that plays it knows it, and the key goes to its author alone.
#[tokio::test]
async fn an_unlisted_map_opens_only_with_its_link() {
    let server = Server::start_with_admin_password("admin-secret");
    let alice = server.register("alice").await;
    let bob = server.register("bob").await;
    let carol = server.register("carol").await;
    let dan = server.register("dan").await;
    let code = neobox_sim::MapData::default().to_code();
    let upload = json!({ "name": "hidden", "description": "", "code": code, "visibility": "unlisted" });
    let (status, _, made) = server.http("POST", "/api/library", Some(&alice), Some(upload)).await;
    assert_eq!(status, 201, "{made}");
    let map = made["id"].as_i64().unwrap();
    let key = made["key"].as_str().expect("the author gets the key").to_owned();
    assert_eq!(key.len(), 32, "{key}");
    let path = format!("/api/library/{map}");

    // (method, route below the map or whole path, body); `MAP` stands for the map's id
    let routes = [
        ("GET", path.clone(), None),
        ("GET", format!("{path}/records"), None),
        ("GET", format!("{path}/versions"), None),
        ("GET", format!("{path}/versions/1"), None),
        ("POST", format!("{path}/vote"), Some(json!({ "v": 1 }))),
        ("POST", format!("{path}/favourite"), Some(json!({ "on": true }))),
        ("POST", "/api/report".into(), Some(json!({ "kind": "map", "map": map, "reason": "probe" }))),
        ("PATCH", path.clone(), Some(json!({ "name": "mine now" }))),
        ("DELETE", path.clone(), None),
    ];
    let missing = server.http("GET", "/api/library/999999", Some(&bob), None).await;
    assert_eq!(missing.0, 404);
    let wrong = "0".repeat(32);
    for header in [None, Some(("x-neobox-map-key", wrong.as_str()))] {
        for (method, route, body) in &routes {
            let (status, _, answer) = server.http_from(method, route, Some(&bob), header, body.clone()).await;
            assert_eq!((status, &answer), (404, &missing.2), "{method} {route}");
        }
    }
    for route in [path.clone(), format!("{path}/records")] {
        assert_eq!(server.http("GET", &route, None, None).await.0, 404, "guest {route}");
    }
    let (status, _, body) = server.http("POST", "/api/library/delete", Some(&bob), Some(json!({ "ids": [map] }))).await;
    assert_eq!((status, &body["deleted"]), (200, &json!([])), "{body}");

    let link = Some(("x-neobox-map-key", key.as_str()));
    let mut to_strangers = Vec::new();
    for cookie in [None, Some(bob.as_str())] {
        for route in [path.clone(), format!("{path}/records")] {
            let (status, _, answer) = server.http_from("GET", &route, cookie, link, None).await;
            assert_eq!(status, 200, "{route}: {answer}");
            to_strangers.push(answer);
        }
    }
    let report = json!({ "kind": "map", "map": map, "reason": "probe" });
    assert_eq!(server.http_from("POST", "/api/report", None, link, Some(report)).await.0, 204);
    assert_eq!(server.http_from("POST", &format!("{path}/favourite"), Some(&bob), link, Some(json!({ "on": true }))).await.0, 204);
    assert_eq!(server.http_from("POST", &format!("{path}/vote"), Some(&bob), link, Some(json!({ "v": 1 }))).await.0, 204);
    // a favourite opens it without the link
    for route in [path.clone(), "/api/library/favourites".into(), "/api/account/export".into()] {
        let (status, _, answer) = server.http("GET", &route, Some(&bob), None).await;
        assert_eq!(status, 200, "{route}: {answer}");
        assert!(answer.to_string().contains("hidden") || route == "/api/account/export", "{route}: {answer}");
        to_strangers.push(answer);
    }
    to_strangers.push(server.http("GET", "/api/library", Some(&bob), None).await.2);
    to_strangers.push(server.http("GET", "/api/players/alice", Some(&bob), None).await.2);
    for answer in &to_strangers {
        assert!(!answer.to_string().contains(&key), "{answer}");
    }
    let (status, _, own) = server.http("GET", &path, Some(&alice), None).await;
    assert_eq!((status, own["key"].as_str()), (200, Some(key.as_str())), "{own}");
    let (_, admin, _) = server.http("POST", "/admin/api/login", None, Some(json!({ "password": "admin-secret" }))).await;
    let (status, _, body) = server.http("GET", &format!("/admin/api/maps/{map}/code"), admin.as_deref(), None).await;
    assert_eq!(status, 200, "{body}");

    // rooms: carol has neither the link nor a favourite
    let url = server.ws();
    let mut host = Client::connect_as(&url, "carol", Some(&carol)).await;
    let (room, _) = host.create(None).await.unwrap();
    host.send(&ClientMsg::SetLibraryMap { id: map, key: None }).await;
    host.until("refused", |m| matches!(m, ServerMsg::Error { .. }).then_some(Ok(()))).await.unwrap();
    host.send(&ClientMsg::SuggestMap { id: map }).await;
    notice(&mut host, "Only public maps can be suggested").await;
    host.send(&ClientMsg::SetLibraryMap { id: map, key: Some(key.clone()) }).await;
    let state = host.room_where("the linked map", |r| r.map.as_ref().is_some_and(|m| m.id == map)).await;
    assert!(!serde_json::to_string(&state).unwrap().contains(&key));

    // the room knows the map: everyone seated may vote for it and keep it
    let mut joiner = Client::connect_as(&url, "dan", Some(&dan)).await;
    joiner.join(&room.code, None, None).await.unwrap();
    joiner.chat("/upvote").await;
    notice(&mut joiner, "You voted for this map").await;
    // the vote offered after a match comes over HTTP; the server learns a room's map within a second
    let deadline = Instant::now() + WAIT;
    loop {
        let (status, _, body) = server.http("POST", &format!("{path}/vote"), Some(&carol), Some(json!({ "v": 1 }))).await;
        if status == 204 {
            break;
        }
        assert!(status == 404 && Instant::now() < deadline, "{status} {body}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    joiner.chat("/fav").await;
    notice(&mut joiner, "Map added to your favourites").await;
    assert_eq!(server.http("GET", &path, Some(&dan), None).await.0, 200);

    // private ends the link and what it gave; unlisted again is a new link
    let (status, _, body) = server.http("PATCH", &path, Some(&alice), Some(json!({ "visibility": "private" }))).await;
    assert_eq!((status, body.get("key")), (200, None), "{body}");
    assert_eq!(server.http_from("GET", &path, None, link, None).await.0, 404);
    assert_eq!(server.http("GET", &path, Some(&bob), None).await.0, 404);
    let (_, _, body) = server.http("PATCH", &path, Some(&alice), Some(json!({ "visibility": "unlisted" }))).await;
    let fresh = body["key"].as_str().expect("a new key").to_owned();
    assert_ne!(fresh, key);
    assert_eq!(server.http_from("GET", &path, None, link, None).await.0, 404);
    assert_eq!(server.http_from("GET", &path, None, Some(("x-neobox-map-key", &fresh)), None).await.0, 200);
}

/// A suggested map reaches everyone once anyone may load it; before that only the suggester hears why not.
#[tokio::test]
async fn map_suggestions_reach_the_room_for_loadable_maps_only() {
    let server = Server::start_with_admin_password("admin-secret");
    let alice = server.register("alice").await;
    let code = neobox_sim::MapData::default().to_code();
    let body = json!({ "name": "arena", "description": "", "code": code, "visibility": "public" });
    let (status, _, made) = server.http("POST", "/api/library", Some(&alice), Some(body)).await;
    assert_eq!(status, 201, "{made}");
    let map = made["id"].as_i64().unwrap();

    let url = server.ws();
    let mut host = Client::connect(&url, "opener").await;
    let (h, _) = host.create(None).await.unwrap();
    let mut guest = Client::connect(&url, "guest").await;
    guest.join(&h.code, None, None).await.unwrap();
    guest.send(&ClientMsg::SuggestMap { id: map }).await;
    guest
        .until("still in review", |m| match m {
            ServerMsg::Chat { from: None, text, .. } if text == "Only public maps can be suggested" => Some(Ok(())),
            _ => None,
        })
        .await
        .unwrap();

    let (_, admin, _) = server.http("POST", "/admin/api/login", None, Some(json!({ "password": "admin-secret" }))).await;
    let admin = Some(admin.as_deref().expect("login sets the admin cookie"));
    let (_, _, queue) = server.http("GET", "/admin/api/maps/pending", admin, None).await;
    let (status, _, body) = server.http("POST", &format!("/admin/api/maps/{map}/approve"), admin, Some(json!({ "rev": queue[0]["rev"] }))).await;
    assert_eq!(status, 204, "{body}");

    guest.send(&ClientMsg::SuggestMap { id: map }).await;
    let got = host
        .until("suggestion", |m| match m {
            ServerMsg::MapSuggest { name, map, title, author, .. } => Some(Ok((name.clone(), *map, title.clone(), author.clone()))),
            _ => None,
        })
        .await
        .unwrap();
    assert_eq!(got, ("guest".into(), Some(map), "arena".into(), "alice".into()));
}

/// An approved public map stays up while its update waits, a decision on a map
/// that changed since the admin looked is refused, and every removal says why.
#[tokio::test]
async fn map_review_keeps_the_public_version_and_tells_the_owner() {
    let server = Server::start_with_admin_password("admin-secret");
    let alice = server.register("alice").await;
    let (status, admin, body) = server.http("POST", "/admin/api/login", None, Some(json!({ "password": "admin-secret" }))).await;
    assert_eq!(status, 200, "{body}");
    let admin = admin.expect("login sets the admin cookie");
    let admin = Some(admin.as_str());

    let code = neobox_sim::MapData::default().to_code();
    // the same map written another way: the decoder skips blanks inside a code
    let edited = format!("{} {}", &code[..1], &code[1..]);
    let upload = |name: &str, visibility: &str| json!({ "name": name, "description": "", "code": code, "visibility": visibility });
    let (status, _, made) = server.http("POST", "/api/library", Some(&alice), Some(upload("arena", "public"))).await;
    assert_eq!(status, 201, "{made}");
    let map = made["id"].as_i64().unwrap();
    let (path, review) = (format!("/api/library/{map}"), format!("/admin/api/maps/{map}"));

    let (_, _, queue) = server.http("GET", "/admin/api/maps/pending", admin, None).await;
    let (status, _, body) = server.http("POST", &format!("{review}/approve"), admin, Some(json!({ "rev": queue[0]["rev"] }))).await;
    assert_eq!(status, 204, "{body}");

    let (status, _, saved) = server.http("PATCH", &path, Some(&alice), Some(json!({ "code": edited }))).await;
    assert_eq!((status, saved["status"].as_str(), saved["update"].as_str()), (200, Some("approved"), Some("pending")), "{saved}");
    let (_, _, seen_by_others) = server.http("GET", &path, None, None).await;
    assert_eq!(seen_by_others["code"], code.as_str());
    assert_eq!(seen_by_others.get("update"), None, "{seen_by_others}");

    let (_, _, queue) = server.http("GET", "/admin/api/maps/pending", admin, None).await;
    let seen = queue[0]["rev"].clone();
    let newer = format!("{}  {}", &code[..1], &code[1..]);
    server.http("PATCH", &path, Some(&alice), Some(json!({ "code": newer }))).await;
    let (status, _, body) = server.http("POST", &format!("{review}/approve"), admin, Some(json!({ "rev": seen }))).await;
    assert_eq!(status, 409, "{body}");

    let (_, _, queue) = server.http("GET", "/admin/api/maps/pending", admin, None).await;
    let rev = queue[0]["rev"].clone();
    let (status, _, _) = server.http("POST", &format!("{review}/reject"), admin, Some(json!({ "rev": rev }))).await;
    assert_eq!(status, 400, "a rejection needs a reason");
    let (status, _, body) =
        server.http("POST", &format!("{review}/reject"), admin, Some(json!({ "rev": rev, "reason": "No way to win" }))).await;
    assert_eq!(status, 204, "{body}");
    let (_, _, mine) = server.http("GET", &path, Some(&alice), None).await;
    assert_eq!((mine["update"].as_str(), mine["reject_reason"].as_str()), (Some("rejected"), Some("No way to win")), "{mine}");

    let (_, _, versions) = server.http("GET", &format!("{path}/versions"), Some(&alice), None).await;
    let newest = versions[0]["id"].as_i64().expect("the refused code is kept");
    let (_, _, version) = server.http("GET", &format!("{path}/versions/{newest}"), Some(&alice), None).await;
    assert_eq!(version["code"], newer.as_str(), "{version}");

    let (status, _, _) = server.http("POST", &format!("{review}/delete"), admin, Some(json!({}))).await;
    assert_eq!(status, 400, "a removal needs a reason");
    let (status, _, body) = server.http("POST", &format!("{review}/delete"), admin, Some(json!({ "reason": "Copied map" }))).await;
    assert_eq!(status, 204, "{body}");
    let (_, _, told) = server.http("GET", "/api/notifications", Some(&alice), None).await;
    assert_eq!(told["unread"], 2, "{told}");
    let removal = told["items"][0]["body"].as_str().unwrap();
    assert!(removal.starts_with("Your map \"arena\" was removed. Reason: Copied map."), "{removal}");

    let mut own = Vec::new();
    for name in ["one", "two"] {
        let (_, _, made) = server.http("POST", "/api/library", Some(&alice), Some(upload(name, "private"))).await;
        own.push(made["id"].as_i64().unwrap());
    }
    let (status, _, body) = server.http("POST", "/api/library/delete", Some(&alice), Some(json!({ "ids": [own[0], map, own[1]] }))).await;
    assert_eq!((status, &body["deleted"]), (200, &json!([own[0], own[1]])), "{body}");
}

/// An admin password that can be guessed, or the example one, leaves the admin interface off.
#[tokio::test]
async fn weak_admin_passwords_leave_the_admin_page_off() {
    for password in ["short-one", "change-me-to-a-long-random-password"] {
        let server = Server::start_with_admin_password(password);
        let (status, _, _) = server.http("POST", "/admin/api/login", None, Some(json!({ "password": password }))).await;
        assert_eq!(status, 503, "{password}");
    }
}

/// Wrong passwords are limited per name, whichever way they are tried; right ones do not count.
#[tokio::test]
async fn wrong_passwords_are_limited() {
    let server = Server::start();
    let alice = server.register("alice").await;
    server.register("bob").await;
    let change = json!({ "old": "wrong password", "new": "another password" });
    for attempt in 0..5 {
        let (status, _, body) = server.http("POST", "/api/account/password", Some(&alice), Some(change.clone())).await;
        assert_eq!(status, 403, "attempt {attempt}: {body}");
    }
    let right = json!({ "password": "correct horse" });
    let (status, _, body) = server.http("POST", "/api/account/delete", Some(&alice), Some(right)).await;
    assert_eq!(status, 429, "{body}");
    let (status, _, body) =
        server.http("POST", "/api/account/login", None, Some(json!({ "name": "ALICE", "password": "correct horse" }))).await;
    assert_eq!(status, 429, "{body}");
    for attempt in 0..8 {
        let sign_in = json!({ "name": "bob", "password": "correct horse" });
        let (status, _, body) = server.http("POST", "/api/account/login", None, Some(sign_in)).await;
        assert_eq!(status, 200, "attempt {attempt}: {body}");
    }
}

/// A page on another site must not use the visitor's cookie; the server's own origin and requests without one still work.
#[tokio::test]
async fn cross_site_requests_are_refused() {
    let server = Server::start();
    let alice = server.register("alice").await;
    let url = server.ws();

    let mut req = url.as_str().into_client_request().unwrap();
    req.headers_mut().insert("Origin", "https://evil.example".parse().unwrap());
    req.headers_mut().insert("Cookie", alice.parse().unwrap());
    match tokio_tungstenite::connect_async(req).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(res)) => assert_eq!(res.status(), 403),
        other => panic!("a foreign origin must be refused with 403, got {:?}", other.map(|_| ())),
    }

    let (status, _, body) = server.http_from("GET", "/api/friends", Some(&alice), Some(("Origin", "https://evil.example")), None).await;
    assert_eq!(status, 403, "{body}");

    // the test server's Host header is 127.0.0.1, so that is its own origin
    let (status, _, body) = server.http_from("GET", "/api/friends", Some(&alice), Some(("Origin", "http://127.0.0.1")), None).await;
    assert_eq!(status, 200, "{body}");
    let mut req = url.as_str().into_client_request().unwrap();
    req.headers_mut().insert("Origin", format!("http://127.0.0.1:{}", server.port).parse().unwrap());
    let (own, _) = tokio_tungstenite::connect_async(req).await.expect("the own origin connects");
    drop(own);
}

/// The same account in a second tab takes its seat over; the first tab is closed as replaced.
#[tokio::test]
async fn one_seat_per_account() {
    let server = Server::start();
    let alice = server.register("alice").await;
    let url = server.ws();

    let mut first = Client::connect_as(&url, "alice", Some(&alice)).await;
    let (seat, _) = first.create(None).await.unwrap();

    let mut second = Client::connect_as(&url, "alice", Some(&alice)).await;
    let (taken, room) = second.join(&seat.code, None, None).await.unwrap();
    assert_eq!(taken.you, seat.you, "the account keeps its seat");
    assert_eq!(room.players.len(), 1, "{:?}", room.players);

    let closed = tokio::time::timeout(WAIT, async {
        loop {
            match first.ws.next().await {
                Some(Ok(Message::Close(frame))) => return frame,
                Some(Ok(_)) => {}
                other => panic!("expected the first tab to be closed, got {other:?}"),
            }
        }
    })
    .await
    .expect("the first tab is closed");
    assert_eq!(closed.map(|f| f.reason.as_str().to_string()).as_deref(), Some("replaced"));
}

/// A guest cannot play under an account's name, however it is written; the account itself can.
#[tokio::test]
async fn guests_cannot_take_account_names() {
    let server = Server::start();
    let alice = server.register("Alice").await;
    let url = server.ws();

    let (ws, _) = tokio_tungstenite::connect_async(url.as_str()).await.expect("connect");
    let mut guest = Client { ws };
    guest.send(&ClientMsg::Hello { version: PROTOCOL_VERSION, name: "aLICE".into(), color: None, ticket: None, build: None, key: None }).await;
    let code = guest
        .until("refusal", |m| match m {
            ServerMsg::Error { code, .. } => Some(Ok(code.clone())),
            ServerMsg::Welcome { .. } => Some(Err("welcomed".into())),
            _ => None,
        })
        .await;
    assert_eq!(code.as_deref(), Ok("bad_name"));

    Client::connect_as(&url, "Alice", Some(&alice)).await;
}

/// Invisible-only lines are dropped; bidi controls and zero-width characters are
/// removed from the rest; emoji joined by zero-width joiners stay whole.
#[tokio::test]
async fn chat_drops_invisible_characters() {
    let server = Server::start();
    let mut host = Client::connect(&server.ws(), "opener").await;
    host.create(None).await.unwrap();

    host.chat("\u{200B}\u{202E}\u{FEFF}").await;
    host.chat("a\u{202E}bc\u{200B}").await;
    host.chat("\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467} hi").await;
    let mut lines = Vec::new();
    for _ in 0..2 {
        lines.push(
            host.until("chat line", |m| match m {
                ServerMsg::Chat { from: Some(_), text, .. } => Some(Ok(text.clone())),
                _ => None,
            })
            .await
            .unwrap(),
        );
    }
    assert_eq!(lines, ["abc", "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467} hi"]);
}

/// Admin notifications reach the named player (any case) and no one else. The
/// player reads them, marks them read, and guests and unknown names are refused.
#[tokio::test]
async fn notifications_reach_only_their_player() {
    let server = Server::start_with_admin_password("admin-secret");
    let alice = server.register("Alice").await;
    let bob = server.register("Bob").await;
    let (status, admin, body) = server.http("POST", "/admin/api/login", None, Some(json!({ "password": "admin-secret" }))).await;
    assert_eq!(status, 200, "{body}");
    let admin = admin.expect("login sets the admin cookie");

    let (status, _, body) = server.http("POST", "/admin/api/notifications", None, Some(json!({ "name": "alice", "body": "hi" }))).await;
    assert_eq!(status, 401, "{body}");
    let (status, _, body) =
        server.http("POST", "/admin/api/notifications", Some(&admin), Some(json!({ "name": "alice", "body": "What did you mean?" }))).await;
    assert_eq!(status, 200, "{body}");
    assert!(body["id"].is_i64());

    let (status, _, body) = server.http("GET", "/api/notifications", Some(&alice), None).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["unread"], 1);
    assert_eq!(body["items"].as_array().unwrap().len(), 1);
    assert_eq!(body["items"][0]["body"], "What did you mean?");
    assert_eq!(body["items"][0]["read"], false);

    let (status, _, _) = server.http("POST", "/api/notifications/read", Some(&alice), None).await;
    assert_eq!(status, 204);
    let (_, _, body) = server.http("GET", "/api/notifications", Some(&alice), None).await;
    assert_eq!(body["unread"], 0);
    assert_eq!(body["items"][0]["read"], true);

    let (_, _, body) = server.http("GET", "/api/notifications", Some(&bob), None).await;
    assert_eq!(body["unread"], 0);
    assert!(body["items"].as_array().unwrap().is_empty());

    let (status, _, _) = server.http("GET", "/api/notifications", None, None).await;
    assert_eq!(status, 401);
    let (status, _, _) = server.http("POST", "/api/notifications/read", None, None).await;
    assert_eq!(status, 401);

    let (status, _, _) = server.http("POST", "/admin/api/notifications", Some(&admin), Some(json!({ "name": "nobody", "body": "hi" }))).await;
    assert_eq!(status, 404);
    let (status, _, _) = server.http("POST", "/admin/api/notifications", Some(&admin), Some(json!({ "name": "bob", "body": "  " }))).await;
    assert_eq!(status, 400);
}
