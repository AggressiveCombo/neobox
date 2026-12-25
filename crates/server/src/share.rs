//! Link previews: a link to `/` or `/CODE` answers with the page's title and
//! description filled in for that room, so chat and social cards show what
//! the link opens. Only live public rooms without a password get a room card,
//! and pages like `/terms` get their own; everything else is the generic page.
//! Every shell also gets an absolute `og:url`, canonical link and `og:image`,
//! which link scrapers require. Also the files search engines ask for.

use crate::hub::{Hub, ROOM_CODE_CHARS};
use crate::room::RoomSummary;
use crate::{admin, season};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, Uri};
use axum::middleware::Next;
use axum::response::{Html, IntoResponse, Response};
use std::net::SocketAddr;
use std::sync::Arc;

/// Brackets the preview tags of `client/index.html`, which are replaced.
const START: &str = "<!-- share:start -->";
const END: &str = "<!-- share:end -->";
/// The preview image as `client/index.html` names it (relative).
const IMAGE: &str = "content=\"/og.png\"";

/// Title and description of a link preview.
#[derive(Debug, PartialEq)]
struct Card {
    title: String,
    description: String,
}

/// Serves the app shell with absolute preview links and, for a page of its
/// own or a `/CODE` or `/?room=CODE` link to a live public room without a
/// password, that page's or room's title and description. Other requests go
/// to the static files unchanged.
pub async fn preview(State(hub): State<Arc<Hub>>, req: Request, next: Next) -> Response {
    let shell = match *req.method() {
        Method::GET | Method::HEAD => shell_request(req.uri()),
        _ => None,
    };
    let card = match shell {
        Some(Shell::Page(card)) => Some(card),
        Some(Shell::Room(code)) => code.and_then(|code| find_room(&hub, &code)).and_then(|room| card_for(&room)),
        None => return next.run(req).await,
    };
    let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|peer| peer.0);
    let origin = site_origin(&hub, peer, req.headers());
    let page = format!("{origin}{}", req.uri().path());
    let html = match tokio::fs::read_to_string(hub.cfg.static_dir.join("index.html")).await {
        Ok(template) => render(&template, card.as_ref(), &origin, &page, season::preview_image()),
        Err(_) => None,
    };
    match html {
        Some(html) => ([(header::CACHE_CONTROL, "no-cache")], Html(html)).into_response(),
        None => no_cache(next.run(req).await),
    }
}

fn site_origin(hub: &Hub, peer: Option<SocketAddr>, headers: &HeaderMap) -> String {
    origin(&hub.cfg.public_url, headers, peer.is_some_and(|p| admin::via_trusted_proxy(hub, p)))
}

/// The pages search engines should list.
const SITEMAP_PATHS: [&str; 4] = ["/", "/about", "/terms", "/privacy"];

/// Crawlers may read the pages; the admin interface, the API and the game socket are none.
pub async fn robots(State(hub): State<Arc<Hub>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap) -> String {
    let origin = site_origin(&hub, Some(peer), &headers);
    format!("User-agent: *\nDisallow: /admin\nDisallow: /api\nDisallow: /ws\n\nSitemap: {origin}/sitemap.xml\n")
}

pub async fn sitemap(State(hub): State<Arc<Hub>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap) -> Response {
    let origin = escape(&site_origin(&hub, Some(peer), &headers));
    let urls: String = SITEMAP_PATHS.iter().map(|path| format!("  <url><loc>{origin}{path}</loc></url>\n")).collect();
    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n{urls}</urlset>\n"
    );
    ([(header::CONTENT_TYPE, "application/xml")], xml).into_response()
}

/// The site's origin for absolute links: `NEOBOX_PUBLIC_URL` when set, else the
/// request's host with the scheme the proxy reports (https unless it says http).
fn origin(public_url: &str, headers: &HeaderMap, trust_proxy: bool) -> String {
    if !public_url.is_empty() {
        return public_url.to_string();
    }
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).map(str::trim).filter(|v| !v.is_empty());
    let host = (if trust_proxy { header("x-forwarded-host") } else { None }).or_else(|| header("host")).unwrap_or("localhost");
    let scheme = match (trust_proxy, header("x-forwarded-proto")) {
        (true, Some("http")) => "http",
        (true, Some(_)) => "https",
        // Without a proxy the server itself speaks plain HTTP.
        _ => "http",
    };
    // A host header is not escaped later; keep only characters a host may hold.
    let host: String = host.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']')).collect();
    format!("{scheme}://{host}")
}

/// What a request for the app shell asks to see.
#[derive(Debug, PartialEq)]
enum Shell {
    /// The game, maybe at a room's link (`/CODE` or `?room=`).
    Room(Option<String>),
    /// A screen of its own, with its preview.
    Page(Card),
}

/// What `uri` asks the app shell for (`/`, `/CODE` or one of [`SHELL_PAGES`],
/// with any query). Like the client, `?room=` wins over a room code in the
/// path. `None` for every other path.
fn shell_request(uri: &Uri) -> Option<Shell> {
    let path = uri.path().trim_matches('/').to_ascii_uppercase();
    if let Some((_, title, description)) = SHELL_PAGES.iter().find(|(page, _, _)| *page == path) {
        return Some(Shell::Page(Card { title: (*title).into(), description: (*description).into() }));
    }
    if !path.is_empty() && !is_code(&path) {
        return None;
    }
    let query = uri.query().unwrap_or("").split('&').find_map(|kv| kv.strip_prefix("room="));
    let named = query.map(str::to_ascii_uppercase).or_else(|| (!path.is_empty()).then_some(path));
    Some(Shell::Room(named.filter(|code| is_code(code))))
}

/// Top-level 6-letter routes that happen to use only `ROOM_CODE_CHARS` and must not be treated as room invites.
const RESERVED_CODES: &[&str] = &["STATUS"];

/// Top-level routes the game shell serves as screens of its own: path (upper case), title, description.
const SHELL_PAGES: &[(&str, &str, &str)] = &[
    ("ABOUT", "About · neobox", "neobox is an independent, open-source fan project inspired by Hitbox.io, not affiliated with its developer."),
    ("TERMS", "Terms · neobox", "The rules for playing on neobox: accounts, chat, maps, clips and moderation."),
    ("PRIVACY", "Privacy · neobox", "What neobox stores about you, why, for how long, and your rights."),
    ("DOCTOR", "Doctor · neobox", "Check whether your browser and connection can run neobox."),
];

pub(crate) fn is_code(s: &str) -> bool {
    s.len() == 6 && !RESERVED_CODES.contains(&s) && s.bytes().all(|b| ROOM_CODE_CHARS.contains(&b))
}

/// The room with `code`, on this server or on a live game node.
pub(crate) fn find_room(hub: &Hub, code: &str) -> Option<RoomSummary> {
    if let Some(handle) = hub.room(code) {
        return Some(handle.summary.lock().unwrap().clone());
    }
    crate::cluster::live_nodes(hub).into_iter().flat_map(|node| node.rooms).find(|room| room.code == code)
}

/// The preview of a room anyone may join by link: listed as public, no password.
fn card_for(room: &RoomSummary) -> Option<Card> {
    if !room.public || room.password {
        return None;
    }
    let name = if room.name.trim().is_empty() { &room.code } else { &room.name };
    let seats = format!("{}/{} players", room.players.len(), room.max_players);
    let description = if room.map_name.is_empty() { seats } else { format!("{seats} on {}", room.map_name) };
    Some(Card { title: format!("{name} · neobox"), description })
}

/// `template` with an absolute `og:image` (`image` at `origin`), an `og:url` and
/// canonical link (`page`) and, given a `card`, the text between its preview
/// markers replaced by it. Everything inserted is escaped. `None` if the markers
/// are missing.
fn render(template: &str, card: Option<&Card>, origin: &str, page: &str, image: &str) -> Option<String> {
    let start = template.find(START)? + START.len();
    let end = start + template[start..].find(END)?;
    let page = escape(page);
    let url = format!("\n    <meta property=\"og:url\" content=\"{page}\" />\n    <link rel=\"canonical\" href=\"{page}\" />");
    let block = match card {
        Some(card) => {
            let title = escape(&card.title);
            let description = escape(&card.description);
            format!(
                "\n    <title>{title}</title>\n    <meta name=\"description\" content=\"{description}\" />\n    \
                 <meta property=\"og:title\" content=\"{title}\" />\n    \
                 <meta property=\"og:description\" content=\"{description}\" />{url}\n    "
            )
        }
        None => format!("{}{url}\n    ", template[start..end].trim_end()),
    };
    let rest = template[end..].replacen(IMAGE, &format!("content=\"{}{image}\"", escape(origin)), 1);
    Some(format!("{}{block}{rest}", &template[..start]))
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

/// Room-specific pages change with the room, so browsers must revalidate them.
fn no_cache(mut res: Response) -> Response {
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    fn uri(s: &str) -> Uri {
        s.parse().unwrap()
    }

    fn room(public: bool, password: bool) -> RoomSummary {
        RoomSummary {
            code: "ABCDEF".into(),
            name: "Fun <b>".into(),
            public,
            password,
            max_players: 4,
            map_name: "Bridge".into(),
            players: vec![Default::default(), Default::default()],
            ..Default::default()
        }
    }

    #[test]
    fn shell_requests_name_rooms() {
        let room = |code: &str| Some(Shell::Room(Some(code.into())));
        assert_eq!(shell_request(&uri("/")), Some(Shell::Room(None)));
        assert_eq!(shell_request(&uri("/abcdef")), room("ABCDEF"));
        assert_eq!(shell_request(&uri("/?room=ab2cd3")), room("AB2CD3"));
        assert_eq!(shell_request(&uri("/abcdef?room=zzzzz")), Some(Shell::Room(None)));
        assert_eq!(shell_request(&uri("/?room=")), Some(Shell::Room(None)));
        assert_eq!(shell_request(&uri("/ws")), None);
        assert_eq!(shell_request(&uri("/api/maps")), None);
        assert_eq!(shell_request(&uri("/status")), None);
        assert!(matches!(shell_request(&uri("/Doctor/")), Some(Shell::Page(c)) if c.title == "Doctor · neobox"));
        assert!(matches!(shell_request(&uri("/terms?room=abcdef")), Some(Shell::Page(c)) if c.title == "Terms · neobox"));
        assert_eq!(shell_request(&uri("/og.png")), None);
        assert_eq!(shell_request(&uri("/ABCDEFG")), None);
        assert_eq!(shell_request(&uri("/ABC0EF")), None);
    }

    #[test]
    fn only_open_public_rooms_get_a_card() {
        assert!(card_for(&room(true, false)).is_some());
        assert!(card_for(&room(false, false)).is_none());
        assert!(card_for(&room(true, true)).is_none());
    }

    #[test]
    fn card_describes_the_room() {
        let card = card_for(&room(true, false)).unwrap();
        assert_eq!(card.title, "Fun <b> · neobox");
        assert_eq!(card.description, "2/4 players on Bridge");
        let lobby = RoomSummary { map_name: String::new(), name: " ".into(), code: "ABCDEF".into(), ..room(true, false) };
        let card = card_for(&lobby).unwrap();
        assert_eq!(card.title, "ABCDEF · neobox");
        assert_eq!(card.description, "2/4 players");
    }

    #[test]
    fn render_escapes_and_keeps_the_rest() {
        let template = "<head><title>neobox</title>\n<!-- share:start --><title>x</title><!-- share:end --><meta property=\"og:image\" content=\"/og.png\"></head>";
        let card = Card { title: "A & <b>".into(), description: "d \"q\"".into() };
        let out = render(template, Some(&card), "https://n.example", "https://n.example/ABCDEF", "/og.png").unwrap();
        assert!(out.starts_with("<head><title>neobox</title>\n<!-- share:start -->"));
        assert!(out.contains("<title>A &amp; &lt;b&gt;</title>"));
        assert!(out.contains("content=\"d &quot;q&quot;\""));
        assert!(!out.contains("<title>x</title>"));
        assert!(out.contains("<meta property=\"og:url\" content=\"https://n.example/ABCDEF\" />"));
        assert!(out.contains("<link rel=\"canonical\" href=\"https://n.example/ABCDEF\" />"));
        assert!(out.ends_with("<!-- share:end --><meta property=\"og:image\" content=\"https://n.example/og.png\"></head>"));
        assert_eq!(render("<head></head>", Some(&card), "o", "p", "/og.png"), None);
    }

    #[test]
    fn generic_shell_keeps_its_text_and_gets_absolute_links() {
        let template = "<!-- share:start --><title>neobox</title><!-- share:end --><meta property=\"og:image\" content=\"/og.png\">";
        let out = render(template, None, "http://localhost:8080", "http://localhost:8080/", "/og-christmas.png").unwrap();
        assert!(out.contains("<title>neobox</title>"));
        assert!(out.contains("og:url\" content=\"http://localhost:8080/\""));
        assert!(out.contains("og:image\" content=\"http://localhost:8080/og-christmas.png\""));
    }

    #[test]
    fn origin_prefers_the_public_url_then_the_proxy() {
        let mut headers = HeaderMap::new();
        headers.insert("host", HeaderValue::from_static("127.0.0.1:8080"));
        assert_eq!(origin("https://neobox.example", &headers, true), "https://neobox.example");
        assert_eq!(origin("", &headers, true), "http://127.0.0.1:8080");
        headers.insert("x-forwarded-proto", HeaderValue::from_static("https"));
        headers.insert("x-forwarded-host", HeaderValue::from_static("neobox.example\"><script>"));
        assert_eq!(origin("", &headers, true), "https://neobox.examplescript");
        assert_eq!(origin("", &headers, false), "http://127.0.0.1:8080");
    }
}
