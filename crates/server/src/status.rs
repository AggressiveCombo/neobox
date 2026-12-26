//! Public server status page (`/status`, `/status/status.js`) and JSON feed
//! (`/api/status`). Read-only and unauthenticated: exposes only aggregate
//! operational health, never player names, room codes or IP addresses.

use crate::api::{db, Kept};
use crate::cluster;
use crate::hub::Hub;
use crate::season;
use axum::extract::State;
use axum::http::header;
use axum::response::{Html, IntoResponse};
use axum::routing::get;
use axum::{Json, Router};
use serde::Serialize;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

pub fn router() -> Router<Arc<Hub>> {
    Router::new()
        .route("/status", get(page))
        .route("/status/", get(page))
        .route("/status/status.js", get(script))
        .route("/api/status", get(api_status))
}

async fn page() -> impl IntoResponse {
    ([(header::CACHE_CONTROL, "no-store")], Html(season::page(include_str!("status.html"))))
}

async fn script() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/javascript; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")], include_str!("status.js"))
}

#[derive(Serialize, Clone)]
struct ServiceStatus {
    name: &'static str,
    status: &'static str,
    detail: String,
}

#[derive(Serialize, Clone)]
struct NodeStatus {
    name: String,
    region: String,
    country: Option<String>,
    online: usize,
    rooms: usize,
    matches: usize,
    status: &'static str,
}

#[derive(Serialize, Clone)]
struct StatusJson {
    ok: bool,
    status: &'static str,
    build: Option<String>,
    uptime_secs: u64,
    online: usize,
    players_in_rooms: usize,
    rooms: usize,
    matches: usize,
    services: Vec<ServiceStatus>,
    nodes: Vec<NodeStatus>,
}

async fn api_status(State(hub): State<Arc<Hub>>) -> impl IntoResponse {
    // it copies every room and asks the database: once a second is enough for however many look
    static KEPT: Kept<StatusJson> = Kept::new();
    if let Some(body) = KEPT.get(Duration::from_secs(1)) {
        return ([(header::CACHE_CONTROL, "no-store")], Json(body));
    }
    let local_rooms = hub.summaries();
    let local_online = hub.greeted.load(Ordering::Relaxed);
    let local_matches = local_rooms.iter().filter(|r| r.in_match).count();
    let local_in_rooms: usize = local_rooms.iter().map(|r| r.players.len()).sum();

    let mut online = local_online;
    let mut rooms = local_rooms.len();
    let mut matches = local_matches;
    let mut players_in_rooms = local_in_rooms;

    let mut nodes = vec![NodeStatus {
        name: if hub.cfg.region.is_empty() { "Main server".into() } else { format!("{}, main server", hub.cfg.region) },
        region: if hub.cfg.region.is_empty() { "Primary".into() } else { hub.cfg.region.clone() },
        country: hub.server_country(),
        online: local_online,
        rooms: local_rooms.len(),
        matches: local_matches,
        status: "operational",
    }];

    for node in cluster::live_nodes(&hub) {
        let node_matches = node.rooms.iter().filter(|r| r.in_match).count();
        let node_in_rooms: usize = node.rooms.iter().map(|r| r.players.len()).sum();
        online += node.conns;
        rooms += node.rooms.len();
        matches += node_matches;
        players_in_rooms += node_in_rooms;
        if node.build.is_some() {
            // an older version is this server too, not a region of its own
            nodes[0].online += node.conns;
            nodes[0].rooms += node.rooms.len();
            nodes[0].matches += node_matches;
            continue;
        }
        nodes.push(NodeStatus {
            name: if node.region.is_empty() { "Regional node".into() } else { node.region.clone() },
            region: node.region,
            country: node.country,
            online: node.conns,
            rooms: node.rooms.len(),
            matches: node_matches,
            status: "operational",
        });
    }

    let db_ok = db(&hub, |s| s.ping()).await.is_ok();
    let shutting_down = *hub.shutdown.borrow();
    let webrtc_on = hub.rtc.is_some();
    let hitbox_on = !hub.cfg.hitbox_url.is_empty();

    let ok = db_ok && !shutting_down;
    let services = vec![
        ServiceStatus {
            name: "Game server",
            status: if shutting_down { "degraded" } else { "operational" },
            detail: if shutting_down { "Restarting".into() } else { "Accepting players".into() },
        },
        ServiceStatus {
            name: "Accounts and map library",
            status: if db_ok { "operational" } else { "down" },
            detail: if db_ok { "Working normally".into() } else { "Unavailable".into() },
        },
        // a feature this server does not run is off, not a fault
        ServiceStatus {
            name: "Low-latency connection",
            status: if webrtc_on { "operational" } else { "off" },
            detail: if webrtc_on { "Matches use WebRTC when the network allows".into() } else { "Matches use WebSocket".into() },
        },
        ServiceStatus {
            name: "Hitbox.io map search",
            status: if hitbox_on { "operational" } else { "off" },
            detail: if hitbox_on { "Search for Hitbox.io maps".into() } else { "Not offered on this server".into() },
        },
    ];

    let body = StatusJson {
        ok,
        status: if ok { "operational" } else { "degraded" },
        build: hub.cfg.build_id.clone(),
        uptime_secs: hub.started.elapsed().as_secs(),
        online,
        players_in_rooms,
        rooms,
        matches,
        services,
        nodes,
    };
    KEPT.put(body.clone());
    ([(header::CACHE_CONTROL, "no-store")], Json(body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;

    #[tokio::test]
    async fn status_html_and_script_have_no_inline_script() {
        let html = include_str!("status.html");
        assert!(html.contains("/status/status.js"));
        // CSP `script-src 'self'` rejects inline scripts; only external script tags are allowed.
        assert_eq!(html.matches("<script").count(), html.matches("<script defer src=\"/").count());
        assert!(html.contains("<script defer src=\"/status/status.js\"></script>"));
        assert!(html.contains("src=\"/logo.svg\""));

        let not_found = include_str!("not_found.html");
        assert_eq!(not_found.matches("<script").count(), not_found.matches("<script defer src=\"/").count());
        assert!(not_found.contains("Page not found"));
        assert!(not_found.contains("href=\"/status\""));
        assert!(not_found.contains("src=\"/logo.svg\""));

        let res = page().await.into_response();
        assert_eq!(res.status(), StatusCode::OK);
        let js = script().await.into_response();
        assert_eq!(js.status(), StatusCode::OK);
    }
}
