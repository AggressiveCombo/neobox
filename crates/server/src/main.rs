//! neobox game server.
//!
//! One process serves the web client (static files), the game WebSocket
//! (`/ws`), the built-in map list (`/api/maps`) and the admin interface
//! (`/admin`). Configuration comes from environment variables (see
//! `hub::Config` and DEPLOY.md).

mod backend;
mod admin;
mod api;
mod clips;
mod cluster;
mod award;
mod conn;
mod emoji;
mod geo;
mod handover;
mod hitbox;
mod hub;
mod logbuf;
mod moderation;
mod maps;
mod origin;
mod qa_events;
mod room;
mod rotation;
mod rtc;
mod season;
mod share;
mod status;
mod ticket;
mod wire;
mod youtube;

use axum::body::{Body, HttpBody};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::middleware;
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{any, get};
use axum::serve::ListenerExt;
use axum::{Json, Router};
use futures_util::StreamExt;
use hub::{close, Config, Hub};
use neobox_store::Store;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tower_http::compression::predicate::{DefaultPredicate, NotForContentType, Predicate};
use tower_http::compression::CompressionLayer;
use tower_http::services::ServeDir;
use tower_http::set_header::SetResponseHeaderLayer;
use tracing::info;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

/// Content policy for every response: pages load only same-origin scripts
/// (plus the wasm module) and styles. The jukebox embeds YouTube's player
/// (its script and frame) and shows video thumbnails.
const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://www.youtube.com https://s.ytimg.com; \
    frame-src https://www.youtube.com https://www.youtube-nocookie.com; style-src 'self' 'unsafe-inline'; \
    img-src 'self' data: blob: https://i.ytimg.com; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; \
    form-action 'self'; frame-ancestors 'none'";

/// The service worker script and the HTML shell are never cached by the browser: a 304 on a stale
/// copy would keep an old worker, or an index.html naming old hashed bundles, after a deploy.
async fn no_store_entry(req: Request, next: middleware::Next) -> Response {
    let sw = req.uri().path() == "/sw.js";
    let mut res = next.run(req).await;
    let html = res.headers().get(header::CONTENT_TYPE).is_some_and(|ct| ct.as_bytes().starts_with(b"text/html"));
    if sw || html {
        res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    res
}

/// Cache headers of the static files. A content-hashed name never changes its bytes, so the browser keeps the bundles
/// and the engine for a year. `Vary` tells caches that the precompressed copies differ.
async fn static_headers(req: Request, next: middleware::Next) -> Response {
    let path = req.uri().path();
    let hashed = path.starts_with("/chunk-") || (path.starts_with("/neobox-") && path.ends_with(".wasm"));
    let cacheable = matches!(*req.method(), Method::GET | Method::HEAD);
    let mut res = next.run(req).await;
    res.headers_mut().insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    if hashed && cacheable && (res.status().is_success() || res.status() == StatusCode::NOT_MODIFIED) {
        res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"));
    }
    res
}

/// Extensions of the files the client ships: a path ending in one names an asset, not a page.
const ASSET_EXTS: &[&str] = &[
    "js", "mjs", "css", "wasm", "map", "json", "webmanifest", "svg", "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "woff", "woff2", "ttf", "otf",
    "mp3", "ogg", "wav", "mp4", "webm", "txt", "xml",
];

/// Serves the app shell for `/` and `/CODE` invite links; returns a real 404 for unknown paths.
/// Missing asset extensions (`.js`, `.png`, etc.) get an empty 404 so failed module loads never receive HTML.
async fn spa_fallback(uri: Uri, index: PathBuf) -> Response {
    let trimmed = uri.path().trim_matches('/');
    if trimmed.is_empty() || share::is_code(&trimmed.to_ascii_uppercase()) {
        return match tokio::fs::read(&index).await {
            Ok(bytes) => Html(bytes).into_response(),
            Err(e) => {
                tracing::error!(path = %index.display(), "cannot read app shell: {e}");
                StatusCode::INTERNAL_SERVER_ERROR.into_response()
            }
        };
    }
    let last = uri.path().rsplit('/').next().unwrap_or_default();
    if last.rsplit_once('.').is_some_and(|(_, ext)| ASSET_EXTS.iter().any(|known| known.eq_ignore_ascii_case(ext))) {
        return StatusCode::NOT_FOUND.into_response();
    }
    (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "no-store")], Html(season::page(include_str!("not_found.html")))).into_response()
}

/// Unknown `/api` paths answer 404 JSON, never the web shell.
async fn api_not_found() -> Response {
    (StatusCode::NOT_FOUND, Json(serde_json::json!({ "error": "not found" }))).into_response()
}

/// Most game connections at once: each can make the server hold a few megabytes for it.
const MAX_CONNS: usize = 1500;

/// A request body not complete this long after its request arrived fails, on every route: a sender who stops keeps
/// nothing for long. A map code, the largest body, has less time of its own (see `api::receive_map`).
const BODY_TIME: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 60 });

/// Gives the request's body [`BODY_TIME`] to arrive. Answers, streamed ones included, and sockets are not timed.
async fn bound_bodies(req: Request, next: middleware::Next) -> Response {
    if req.body().is_end_stream() {
        return next.run(req).await;
    }
    let deadline = tokio::time::Instant::now() + BODY_TIME;
    let req = req.map(|body| {
        let pieces = futures_util::stream::unfold(Some(body.into_data_stream()), move |body| async move {
            let mut body = body?;
            match tokio::time::timeout_at(deadline, body.next()).await {
                Ok(piece) => piece.map(|piece| (piece, Some(body))),
                Err(late) => Some((Err(axum::Error::new(late)), None)),
            }
        });
        // a body may be polled past its end, a bare `unfold` panics then
        Body::from_stream(pieces.fuse())
    });
    next.run(req).await
}

async fn ws(State(hub): State<Arc<Hub>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, upgrade: wire::Upgrade) -> Response {
    let arrived = std::time::Instant::now();
    let ip = admin::client_ip(&hub, &headers, peer);
    // nothing is read from a refused socket but its close frame
    let refuse = |upgrade: wire::Upgrade, why: String, close| upgrade.on_upgrade(ip, 1024, move |socket| conn::refuse(socket, why, close));
    match api::ip_ban_message(&hub, ip).await {
        Ok(None) => {}
        Ok(Some(ban)) => return refuse(upgrade, ban, close::BANNED),
        Err(f) => return f.into_response(),
    }
    if hub.conns.load(Ordering::Relaxed) >= MAX_CONNS {
        return refuse(upgrade, "The server is full. Try again in a few minutes.".into(), close::TOO_MANY);
    }
    let Some(slot) = conn::take_ip_slot(&hub, ip) else {
        return refuse(upgrade, "Too many connections from your network. Close some and try again.".into(), close::TOO_MANY);
    };
    let account = api::socket_account(&hub, &headers).await;
    upgrade.on_upgrade(ip, room::MAX_MAP_CODE + 8192, move |socket| conn::serve(hub, socket, ip, slot, account, arrived))
}

async fn map_list(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    let maps: Vec<_> = hub.maps.iter().map(|m| serde_json::json!({ "name": m.name, "code": m.code })).collect();
    ([(header::CACHE_CONTROL, "public, max-age=300")], Json(maps))
}

/// Colored log lines only on a terminal that renders them: not when logs go to
/// a file or journald, not with `NO_COLOR`, and on Windows only once the
/// console accepts escape codes (a classic console window shows them raw).
fn log_colors() -> bool {
    use std::io::IsTerminal;
    if std::env::var_os("NO_COLOR").is_some() || !std::io::stdout().is_terminal() {
        return false;
    }
    #[cfg(windows)]
    return nu_ansi_term::enable_ansi_support().is_ok();
    #[cfg(not(windows))]
    return true;
}

fn main() {
    // Matches run on these threads: with a single one, on a machine with one core, a slow tick in one room would hold up
    // every other connection. The system shares the core among them.
    let threads = std::thread::available_parallelism().map_or(1, usize::from).max(4);
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(threads).enable_all().build();
    runtime.expect("the runtime starts").block_on(run());
}

async fn run() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into());
    let console = tracing_subscriber::fmt::layer().with_ansi(log_colors());
    tracing_subscriber::registry().with(filter).with(console).with(logbuf::RingLayer).init();

    let mut cfg = Config::from_env();
    // a password that can be guessed opens everything: better no admin page than that
    if cfg.admin_password.is_empty() {
        tracing::warn!("NEOBOX_ADMIN_PASSWORD is not set: the admin interface is disabled");
    } else if cfg.admin_password.chars().count() < 12 || cfg.admin_password.starts_with("change-me") {
        tracing::error!("NEOBOX_ADMIN_PASSWORD is shorter than 12 characters or an example: the admin interface is disabled");
        cfg.admin_password.clear();
    }
    // whoever guesses it signs tickets for any account and speaks for a game node
    if !cfg.cluster_secret.is_empty() && cfg.cluster_secret.len() < 32 {
        tracing::error!("NEOBOX_CLUSTER_SECRET must be at least 32 characters (openssl rand -hex 32)");
        std::process::exit(1);
    }
    if cfg.run_dir.is_some() {
        let versioned = cfg.build_id.as_deref().is_some_and(handover::is_build);
        if !cfg!(unix) || cfg.main_url.is_some() || !versioned {
            tracing::error!("NEOBOX_RUN_DIR works on Linux, on the main server, with a built client (its build-id.txt)");
            std::process::exit(1);
        }
        // Before the database is touched: an older version that crashed and is started again has lost its rooms, and
        // must not take the place of the one that runs now.
        let current = cfg.current.as_ref().and_then(|dir| hub::read_build_id(&dir.join("client")));
        if current.is_some() && current != cfg.build_id {
            info!("another version is the current one: this one does not start");
            return;
        }
    }
    let maps = maps::load(&cfg.maps_dir);
    let rotation = rotation::Rotation::load(&cfg.maps_dir.join("rotation").join("maps2.json"));
    let static_dir = cfg.static_dir.clone();
    let bind = cfg.bind.clone();
    if cfg.main_url.is_some() && (cfg.cluster_secret.is_empty() || cfg.public_url.is_empty()) {
        tracing::error!("a regional node (NEOBOX_MAIN) needs NEOBOX_CLUSTER_SECRET and NEOBOX_PUBLIC_URL");
        std::process::exit(1);
    }
    let rtc = start_rtc(&cfg).await;
    let store = if cfg.main_url.is_some() { None } else { Some(open_store(&cfg.data)) };
    let hub = Hub::new(cfg, maps, rotation, rtc, store);
    spawn_housekeeping(hub.clone());
    spawn_retention(hub.clone());
    cluster::spawn_heartbeat(hub.clone());

    // Unknown paths get the app shell so the client can show its own not-found screen. A missing asset
    // (the last segment has an extension) is a real 404: serving HTML in its place breaks the module load.
    let index = static_dir.join("index.html");
    let spa = Router::new().fallback(move |uri: Uri| spa_fallback(uri, index.clone()));
    // the build writes `.br` and `.gz` copies, so large files are not compressed again for every request
    let files = ServeDir::new(&static_dir).precompressed_br().precompressed_gzip().fallback(spa);
    let files = Router::new().fallback_service(files).layer(middleware::from_fn(static_headers));
    // A regional node serves the game, `/healthz` and `/internal`; everything else goes to the main server.
    let routes = if hub.cfg.main_url.is_some() {
        Router::new()
            .route("/ws", get(ws))
            .route("/healthz", get(|| async { "ok" }))
            .merge(cluster::router(&hub))
            .fallback(cluster::to_main)
    } else {
        Router::new()
            .route("/ws", get(ws))
            .route("/api/maps", get(map_list))
            .route("/healthz", get(|| async { "ok" }))
            .route("/robots.txt", get(share::robots))
            .route("/sitemap.xml", get(share::sitemap))
            .merge(admin::router(&hub))
            .merge(status::router())
            .merge(api::routes(&hub))
            .merge(cluster::router(&hub))
            .route("/api/{*rest}", any(api_not_found))
            .fallback_service(files)
            .layer(middleware::from_fn_with_state(hub.clone(), share::preview))
    };
    let running = hub.clone();
    let app = routes
        .layer(middleware::from_fn(bound_bodies))
        .layer(SetResponseHeaderLayer::if_not_present(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")))
        // YouTube's player refuses to play without the origin as its referrer
        .layer(SetResponseHeaderLayer::if_not_present(header::REFERRER_POLICY, HeaderValue::from_static("strict-origin-when-cross-origin")))
        .layer(SetResponseHeaderLayer::if_not_present(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP)))
        .layer(middleware::from_fn(no_store_entry))
        // audio and fonts are compressed formats already
        .layer(CompressionLayer::new().compress_when(
            DefaultPredicate::new().and(NotForContentType::const_new("audio/")).and(NotForContentType::const_new("font/")),
        ))
        .layer(middleware::from_fn_with_state(hub.clone(), origin::guard))
        .with_state(hub);

    let stop_hub = running.clone();
    let stop = async move {
        tokio::select! {
            _ = stop_signal() => info!("shutting down"),
            _ = handover::emptied(&stop_hub) => {}
        }
        // open sockets send their close frame first; the listener stops after a moment
        stop_hub.shutdown.send_replace(true);
        tokio::time::sleep(Duration::from_secs(1)).await;
    };
    #[cfg(unix)]
    if let (Some(dir), Some(build)) = (running.cfg.run_dir.clone(), running.cfg.build_id.clone()) {
        return handover::serve(running, app, dir, build, stop).await.expect("server error");
    }

    // Every message goes out at once: by default the kernel holds a small one back until the one before it is confirmed.
    let listener = tokio::net::TcpListener::bind(&bind).await.unwrap_or_else(|e| panic!("cannot listen on {bind}: {e}")).tap_io(|socket| {
        if let Err(e) = socket.set_nodelay(true) {
            tracing::debug!("TCP_NODELAY: {e}");
        }
    });
    info!(%bind, static_dir = %static_dir.display(), "neobox server listening");
    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(stop)
        .await
        .expect("server error");
}

/// Resolves on Ctrl-C, and on Unix on SIGTERM too: systemd stops the service with it on every deploy.
async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut terminate = signal(SignalKind::terminate()).expect("a SIGTERM handler can be installed");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

/// The WebRTC transport, unless disabled or no UDP port is available
/// (clients then use the WebSocket only).
async fn start_rtc(cfg: &Config) -> Option<rtc::RtcHub> {
    let first = cfg.rtc_bind.first()?;
    let public = cfg.rtc_public.or_else(|| {
        // the address of the interface used for outgoing traffic (no packet
        // is sent); on a typical VPS that is the public address
        let probe = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
        probe.connect("1.1.1.1:80").ok()?;
        Some(SocketAddr::new(probe.local_addr().ok()?.ip(), first.port()))
    });
    let Some(public) = public else {
        tracing::warn!("cannot determine the public address: set NEOBOX_RTC_PUBLIC; WebRTC disabled");
        return None;
    };
    for bind in &cfg.rtc_bind {
        // browsers are told the port of a range that was free: older versions of this server still use the others
        let public = if cfg.rtc_bind.len() > 1 { SocketAddr::new(public.ip(), bind.port()) } else { public };
        match rtc::RtcHub::start(*bind, public).await {
            Ok(h) => return Some(h),
            Err(e) => info!(%bind, "cannot open this WebRTC UDP port: {e}"),
        }
    }
    tracing::warn!("no WebRTC UDP port is available; WebRTC disabled");
    None
}

/// Open the account database, creating its directory first. Without it the
/// server cannot serve accounts, so a failure stops startup.
fn open_store(path: &Path) -> Store {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).unwrap_or_else(|e| panic!("cannot create {}: {e}", dir.display()));
    }
    Store::open(path).unwrap_or_else(|e| panic!("cannot open {}: {e}", path.display()))
}

/// Once a minute: drop expired sessions and forget rate-limit entries that
/// have aged out, so none of these tables grows without bound.
fn spawn_housekeeping(hub: Arc<Hub>) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(60));
        loop {
            tick.tick().await;
            hub.admin_login.prune();
            hub.account_login.prune();
            hub.uploads.prune();
            hub.reports.prune();
            hub.feedback.prune();
            hub.plays.prune();
            hub.heavy.prune();
            hub.hourly.prune();
            hub.prune_loads();
            api::prune_limiters();
            clips::prune_limiters();
            youtube::prune();
            // a monthly database update replaces the file; pick it up within a minute
            hub.geo.refresh();
            let Some(store) = hub.store().cloned() else { continue };
            match tokio::task::spawn_blocking(move || store.prune_expired_sessions()).await {
                Ok(Ok(_)) => {}
                Ok(Err(e)) => tracing::warn!("cannot prune sessions: {e}"),
                Err(e) => tracing::warn!("session pruning stopped: {e}"),
            }
        }
    });
}

/// Once a day: delete what the retention rules expire (old reports and feedback,
/// finished suspensions and IP bans). Game nodes keep no store and skip it.
fn spawn_retention(hub: Arc<Hub>) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(24 * 60 * 60));
        loop {
            tick.tick().await;
            let Some(store) = hub.store().cloned() else { continue };
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_secs() as i64);
            match tokio::task::spawn_blocking(move || store.purge(now)).await {
                Ok(Ok(_)) => {}
                Ok(Err(e)) => tracing::warn!("cannot apply retention: {e}"),
                Err(e) => tracing::warn!("retention stopped: {e}"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn a_body_that_stops_coming_is_given_up() {
        let (hub, _) = conn::tests::start().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let app = admin::router(&hub).merge(api::routes(&hub)).layer(middleware::from_fn(bound_bodies)).with_state(hub);
        tokio::spawn(async move { axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap() });
        // the status line answering a POST of which only `body` of `length` bytes is ever sent
        let post = |path: &'static str, body: &'static str, length: usize| async move {
            let mut socket = tokio::net::TcpStream::connect(address).await.unwrap();
            let request = format!(
                "POST {path} HTTP/1.1\r\nhost: x\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: {length}\r\n\r\n{body}"
            );
            socket.write_all(request.as_bytes()).await.unwrap();
            let mut answer = String::new();
            let read = tokio::time::timeout(BODY_TIME * 3, socket.read_to_string(&mut answer)).await;
            read.expect("an answer, however much is missing").unwrap();
            answer.lines().next().unwrap_or_default().to_owned()
        };
        for path in ["/api/account/login", "/admin/api/login"] {
            assert_eq!(post(path, "{", 100).await, "HTTP/1.1 400 Bad Request", "{path}");
        }
        let whole = r#"{"name":"Nobody","password":"wrong horse"}"#;
        assert_eq!(post("/api/account/login", whole, whole.len()).await, "HTTP/1.1 401 Unauthorized");
    }
}
