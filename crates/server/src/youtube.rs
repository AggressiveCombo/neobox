//! YouTube links in chat: spotting a bare link (jukebox suggestions) and
//! fetching a video's title from YouTube's public oEmbed endpoint.

use crate::hub::Limiter;
use neobox_net::clean_label;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

const ID_LEN: usize = 11;
/// Largest oEmbed reply we read; a real one is a few hundred bytes.
const MAX_BODY: usize = 64 * 1024;
const TITLE_CHARS: usize = 100;
/// Answers kept in memory; the oldest makes way when the cache is full.
const CACHE_CAP: usize = 500;
/// How long a title is kept (YouTube's developer policies allow at most 30 days).
const CACHE_TTL: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// How long a failed lookup is not tried again: a pasted link must not send one request after another.
const FAILED_TTL: Duration = Duration::from_secs(60);

/// Video id to its title (`None`: it could not be fetched) and when it was asked for.
type Cache = HashMap<String, (Option<String>, Instant)>;
static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Mutex::default);
/// Titles asked of YouTube a minute by all rooms together: more and YouTube may stop answering the server. Past it a
/// video shows as its id.
static LOOKUPS: LazyLock<Limiter<()>> = LazyLock::new(|| Limiter::new(60, Duration::from_secs(60)));

static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .expect("HTTP client with rustls")
});

/// The video id when `text` is nothing but a YouTube link to one video:
/// `youtube.com/watch?v=ID` (other query parameters allowed), `youtu.be/ID`,
/// `youtube.com/embed/ID` or `youtube.com/shorts/ID`, on the www, m or music
/// hosts too, with or without `http(s)://`. Any other text in the line makes it
/// no link.
pub fn video_id(text: &str) -> Option<String> {
    let link = text.trim();
    if link.is_empty() || link.contains(char::is_whitespace) {
        return None;
    }
    let rest = strip_scheme(link);
    let (host, path) = match rest.find(['/', '?', '#']) {
        Some(at) => rest.split_at(at),
        None => (rest, ""),
    };
    let path = path.split_once('#').map_or(path, |(before, _)| before);
    let (route, query) = path.split_once('?').unwrap_or((path, ""));
    match host.to_ascii_lowercase().as_str() {
        "youtu.be" => to_id(route.strip_prefix('/')?),
        "youtube.com" | "www.youtube.com" | "m.youtube.com" | "music.youtube.com" => {
            if let Some(id) = route.strip_prefix("/embed/").or_else(|| route.strip_prefix("/shorts/")) {
                to_id(id)
            } else if route == "/watch" {
                query.split('&').find_map(|pair| pair.strip_prefix("v=")).and_then(to_id)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// The title of a YouTube video (`video` is the 11-character id), or None if
/// it cannot be fetched now. Titles are cached for [`CACHE_TTL`], a failure for
/// [`FAILED_TTL`]; a lookup past [`LOOKUPS`] is not cached.
pub async fn title(video: &str) -> Option<String> {
    let id = to_id(video)?;
    if let Some((cached, _)) = lock_cache().get(&id).filter(|e| fresh(e, Instant::now())) {
        return cached.clone();
    }
    if !LOOKUPS.allow(()) {
        return None;
    }
    let title = fetch(&id).await;
    remember(&mut lock_cache(), id, title.clone(), Instant::now());
    title
}

/// Asks YouTube for the title of video `id`.
async fn fetch(id: &str) -> Option<String> {
    let url = format!("https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={id}&format=json");
    let mut res = CLIENT.get(url.as_str()).send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if body.len() + chunk.len() > MAX_BODY {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    title_of(&body)
}

/// The title in an oEmbed reply, as others may see it: whoever uploads a video writes it.
fn title_of(body: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let title: String = clean_label(value["title"].as_str()?).trim().chars().take(TITLE_CHARS).collect();
    (!title.is_empty()).then_some(title)
}

/// Whether a cached answer still stands at `now`.
fn fresh((title, at): &(Option<String>, Instant), now: Instant) -> bool {
    now.saturating_duration_since(*at) < if title.is_some() { CACHE_TTL } else { FAILED_TTL }
}

/// Keeps an answer; when the cache is full, the oldest one makes way.
fn remember(cache: &mut Cache, id: String, title: Option<String>, now: Instant) {
    if cache.len() >= CACHE_CAP && !cache.contains_key(&id) {
        if let Some(oldest) = cache.iter().min_by_key(|(_, (_, at))| *at).map(|(id, _)| id.clone()) {
            cache.remove(&oldest);
        }
    }
    cache.insert(id, (title, now));
}

/// Forgets the answers past their time.
pub fn prune() {
    let now = Instant::now();
    lock_cache().retain(|_, e| fresh(e, now));
}

fn lock_cache() -> MutexGuard<'static, Cache> {
    // A panic while holding the lock leaves a valid map behind, so keep using it.
    CACHE.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Answers for video `id` without asking YouTube.
#[cfg(test)]
pub(crate) fn seed(id: &str, title: &str) {
    remember(&mut lock_cache(), id.into(), Some(title.into()), Instant::now());
}

/// `link` without a leading `https://` or `http://` (any letter case).
fn strip_scheme(link: &str) -> &str {
    for scheme in ["https://", "http://"] {
        if link.get(..scheme.len()).is_some_and(|head| head.eq_ignore_ascii_case(scheme)) {
            return &link[scheme.len()..];
        }
    }
    link
}

/// Whether `id` has the shape of a YouTube video id: exactly 11 characters of
/// `[A-Za-z0-9_-]`.
pub fn valid_id(id: &str) -> bool {
    id.len() == ID_LEN && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `id` as an owned string if it has the shape of a YouTube video id.
fn to_id(id: &str) -> Option<String> {
    valid_id(id).then(|| id.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "dQw4w9WgXcQ";

    #[test]
    fn a_title_reaches_the_room_without_invisible_characters_or_markup() {
        let body = serde_json::json!({ "title": " <b>\u{202E}Song\u{200B} " }).to_string();
        assert_eq!(title_of(body.as_bytes()).as_deref(), Some("bSong"));
    }

    #[tokio::test]
    async fn past_the_server_wide_limit_only_known_titles_are_given() {
        let spent = std::iter::from_fn(|| LOOKUPS.allow(()).then_some(())).count();
        assert!((1..=60).contains(&spent), "{spent}");
        seed("seededSong1", "A song");
        assert_eq!(title("seededSong1").await.as_deref(), Some("A song"));
        assert_eq!(title("unknownSong").await, None);
        assert!(!lock_cache().contains_key("unknownSong"), "asked for again once the limit allows");
        for _ in 0..spent {
            LOOKUPS.forgive(&());
        }
    }

    #[test]
    fn a_failed_lookup_stands_for_a_minute() {
        let t0 = Instant::now();
        assert!(fresh(&(None, t0), t0 + Duration::from_secs(59)));
        assert!(!fresh(&(None, t0), t0 + FAILED_TTL));
        assert!(fresh(&(Some("title".into()), t0), t0 + FAILED_TTL));
    }

    #[test]
    fn a_full_cache_drops_the_oldest_answer_only() {
        let mut cache = Cache::new();
        let t0 = Instant::now();
        for i in 0..=CACHE_CAP {
            remember(&mut cache, format!("{i:011}"), None, t0 + Duration::from_millis(i as u64));
        }
        assert_eq!(cache.len(), CACHE_CAP);
        assert!(!cache.contains_key("00000000000") && cache.contains_key("00000000001"));
    }

    #[test]
    fn finds_id_in_link_forms() {
        let cases = [
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "http://youtube.com/watch?v=dQw4w9WgXcQ",
            "youtube.com/watch?v=dQw4w9WgXcQ",
            "www.youtube.com/watch?v=dQw4w9WgXcQ",
            "HTTPS://WWW.YOUTUBE.COM/watch?v=dQw4w9WgXcQ",
            "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=43s",
            "https://www.youtube.com/watch?feature=share&v=dQw4w9WgXcQ",
            "youtube.com/watch?list=PL123&v=dQw4w9WgXcQ",
            "https://youtu.be/dQw4w9WgXcQ",
            "youtu.be/dQw4w9WgXcQ?si=abc_DEF-123",
            "https://youtu.be/dQw4w9WgXcQ#t=10",
            "https://www.youtube.com/embed/dQw4w9WgXcQ",
            "https://www.youtube.com/shorts/dQw4w9WgXcQ",
            "  https://youtu.be/dQw4w9WgXcQ  ",
        ];
        for case in cases {
            assert_eq!(video_id(case).as_deref(), Some(ID), "{case}");
        }
    }

    #[test]
    fn id_may_use_dash_and_underscore() {
        assert_eq!(video_id("youtu.be/-_-_-_-_-_-").as_deref(), Some("-_-_-_-_-_-"));
    }

    #[test]
    fn rejects_text_that_is_not_only_a_link() {
        let cases = [
            "",
            "   ",
            "check this https://youtu.be/dQw4w9WgXcQ",
            "https://youtu.be/dQw4w9WgXcQ thanks",
            "https://youtu.be/dQw4w9WgXcQ\nhi",
            "hello",
            "https://example.com/watch?v=dQw4w9WgXcQ",
            "https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ",
            "https://youtube.com@evil.com/watch?v=dQw4w9WgXcQ",
            "https://youtube.com:8443/watch?v=dQw4w9WgXcQ",
            "ftp://youtube.com/watch?v=dQw4w9WgXcQ",
            "https://youtube.com/watch",
            "https://youtube.com/watch?v=",
            "https://youtube.com/watch?v=short",
            "https://youtube.com/watch?v=dQw4w9WgXcQ!",
            "https://youtube.com/watch?v=dQw4w9WgXc!Q",
            "https://youtube.com/watch/?v=dQw4w9WgXcQ",
            "https://youtube.com/channel/dQw4w9WgXcQ",
            "https://youtube.com/playlist?list=PL123",
            "https://youtube.com/embed/dQw4w9WgXcQ/extra",
            "https://youtu.be/dQw4w9WgXcQ/extra",
            "https://youtu.be/",
            "https://youtu.be/dQw4w9WgXc",
            "https://youtu.be/dQw4w9WgXcQQ",
        ];
        for case in cases {
            assert_eq!(video_id(case), None, "{case}");
        }
    }

    #[tokio::test]
    async fn title_rejects_malformed_ids_without_fetching() {
        assert_eq!(title("").await, None);
        assert_eq!(title("../../etc/passwd").await, None);
        assert_eq!(title("dQw4w9WgXcQ&x=1").await, None);
    }

    #[tokio::test]
    async fn title_is_served_from_cache() {
        let id = "TESTCACHE01";
        seed(id, "Cached title");
        assert_eq!(title(id).await.as_deref(), Some("Cached title"));
    }
}
