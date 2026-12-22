//! Persistent state of the neobox server in one SQLite file: accounts with
//! argon2 password hashes, sign-in sessions, friends, the map library (votes,
//! favourites, moderation) and per-account player preferences.
//!
//! The API is synchronous: one connection behind a mutex, WAL journal. Async
//! callers run it on a blocking thread. Schema changes are numbered migrations
//! applied in order through `PRAGMA user_version`.

mod account;
mod clips;
mod export;
mod feedback;
mod friends;
mod library;
mod notifications;
mod records;
mod reports;
mod retention;
mod sanctions;
mod session;
mod stats;
mod xp;

pub use account::{Account, AccountRole, AccountSummary, MAX_PREFS_BYTES, MAX_ROLE_CHARS};
pub use clips::{anonymise_replay, ClipSummary, MAX_CLIPS, MAX_CLIP_BYTES};
pub use feedback::{Feedback, FeedbackKind, FeedbackStatus, NewFeedback, MAX_CONTEXT_CHARS, MAX_FEEDBACK_CHARS};
pub use notifications::{Notification, MAX_NOTIFICATION_CHARS};
pub use friends::{Friend, FriendState, MAX_FRIENDS, MAX_INCOMING_REQUESTS, MAX_OUTGOING_REQUESTS};
pub use library::{
    Listing, MapDetail, MapSummary, RoomMap, Sort, Status, Verdict, Visibility, MAX_CODE_BYTES, MAX_FAVOURITES,
    MAX_MAPS_PER_ACCOUNT, MAX_MAP_NAME_CHARS, MAX_REJECT_REASON_CHARS,
};
pub use session::{ADMIN_SESSION_TTL, MAX_SESSIONS_PER_ACCOUNT, SESSION_TTL};
pub use xp::{XP_PER_DAY, XP_PER_HOUR, XpGrant, XpLimit};
pub use records::{Record, MAX_RECORDS};
pub use reports::{
    NewReport, Report, ReportCategory, ReportChat, ReportKind, ReportStatus, ReportedMap, ReportedPlayer, Reporter,
    MAX_REASON_CHARS, MAX_REPORT_CHAT,
};
pub use stats::{MatchStats, Profile, ProfileMap};
pub use retention::Purged;
pub use sanctions::{IpBanEntry, Sanction, Sanctions, SuspensionEntry};

use rusqlite::{Connection, ErrorCode};
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

/// Why an operation failed. The text of the player-facing variants is shown
/// to players as is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// The input is not acceptable.
    Invalid(&'static str),
    /// Sign-in failed. Unknown names and wrong passwords get the same answer.
    BadLogin,
    /// No such item, or one the caller may not see (hidden items look missing).
    NotFound,
    /// The item is visible to the caller but may not be changed by them.
    Forbidden(&'static str),
    /// The request clashes with existing state (for example a taken name).
    Conflict(&'static str),
    /// A per-account limit is reached.
    Limit(&'static str),
    /// Database or hashing failure; not for players.
    Internal(String),
    /// The account is suspended. The text says until when and why.
    Suspended(Sanction),
    /// The IP address is banned. The text says until when and why.
    Banned(Sanction),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Invalid(m) | Error::Forbidden(m) | Error::Conflict(m) | Error::Limit(m) => f.write_str(m),
            Error::BadLogin => f.write_str("Wrong name or password"),
            Error::NotFound => f.write_str("Not found"),
            Error::Internal(e) => write!(f, "internal error: {e}"),
            Error::Suspended(s) => write!(
                f,
                "This account is suspended until {}: {}. To appeal, write to neobox@aggressivecombo.com.",
                sanctions::until_text(s.until),
                s.reason
            ),
            Error::Banned(s) => write!(
                f,
                "This IP address is banned until {}: {}. To appeal, write to neobox@aggressivecombo.com.",
                sanctions::until_text(s.until),
                s.reason
            ),
        }
    }
}

impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Error {
        Error::Internal(e.to_string())
    }
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// Seconds in a day.
pub(crate) const DAY: i64 = 24 * 60 * 60;

/// The database. Every method takes `&self`; the mutex serialises access, so
/// a method's read-check-write sequence is atomic with respect to others.
pub struct Store {
    conn: Mutex<Connection>,
}

/// Numbered schema migrations; `PRAGMA user_version` counts the applied ones.
/// Never edit an applied migration: append a new one.
const MIGRATIONS: &[&str] = &[r#"
CREATE TABLE accounts (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created INTEGER NOT NULL
);

-- Only a SHA-256 digest of each session token is stored.
CREATE TABLE sessions (
    token_digest BLOB PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    expires INTEGER NOT NULL
);
CREATE INDEX sessions_account ON sessions (account_id, expires);
CREATE INDEX sessions_expires ON sessions (expires);

-- One row per relation: a pending request (accepted = 0) or a friendship.
CREATE TABLE friendships (
    from_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    to_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    accepted INTEGER NOT NULL CHECK (accepted IN (0, 1)),
    created INTEGER NOT NULL,
    PRIMARY KEY (from_id, to_id),
    CHECK (from_id <> to_id)
);
CREATE INDEX friendships_to ON friendships (to_id);

CREATE TABLE maps (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    code TEXT NOT NULL,
    size INTEGER NOT NULL,
    visibility TEXT NOT NULL CHECK (visibility IN ('public', 'unlisted', 'private')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
    plays INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL
);
CREATE INDEX maps_owner ON maps (owner_id);
CREATE INDEX maps_listing ON maps (visibility, status, created);
CREATE INDEX maps_status ON maps (status, created);

CREATE TABLE map_votes (
    map_id INTEGER NOT NULL REFERENCES maps (id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    value INTEGER NOT NULL CHECK (value IN (-1, 1)),
    PRIMARY KEY (map_id, account_id)
);
CREATE INDEX map_votes_account ON map_votes (account_id);

CREATE TABLE favourites (
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    map_id INTEGER NOT NULL REFERENCES maps (id) ON DELETE CASCADE,
    created INTEGER NOT NULL,
    PRIMARY KEY (account_id, map_id)
);
CREATE INDEX favourites_map ON favourites (map_id);

CREATE TABLE prefs (
    account_id INTEGER PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
    json TEXT NOT NULL
);
"#, r#"
-- Experience: the account total, and recent grants for the farming limits.
ALTER TABLE accounts ADD COLUMN xp INTEGER NOT NULL DEFAULT 0;
CREATE TABLE xp_grants (
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    amount INTEGER NOT NULL,
    at INTEGER NOT NULL
);
CREATE INDEX xp_grants_account ON xp_grants (account_id, at);

-- Library: descriptions, staff picks (time picked, 0 = not picked), vote
-- times and a play log for the "hot" listing and the weekly top makers.
ALTER TABLE maps ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE maps ADD COLUMN pick INTEGER NOT NULL DEFAULT 0;
ALTER TABLE map_votes ADD COLUMN at INTEGER NOT NULL DEFAULT 0;
CREATE TABLE map_plays (
    map_id INTEGER NOT NULL REFERENCES maps (id) ON DELETE CASCADE,
    at INTEGER NOT NULL
);
CREATE INDEX map_plays_at ON map_plays (at);

-- Clips recorded with /record, played behind the main menu.
CREATE TABLE clips (
    id INTEGER PRIMARY KEY,
    account_id INTEGER REFERENCES accounts (id) ON DELETE SET NULL,
    recorder TEXT NOT NULL,
    map_name TEXT NOT NULL,
    data BLOB NOT NULL,
    created INTEGER NOT NULL
);
CREATE INDEX clips_created ON clips (created);
"#, r#"
-- Fastest Times: the best finish time (ticks) each account has on each map.
CREATE TABLE records (
    map_id INTEGER NOT NULL REFERENCES maps (id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    ticks INTEGER NOT NULL CHECK (ticks > 0),
    at INTEGER NOT NULL,
    PRIMARY KEY (map_id, account_id)
);
CREATE INDEX records_rank ON records (map_id, ticks, at);
"#, r#"
-- Reports from players about other players or maps, kept with the evidence
-- captured when they were filed. Admins resolve or dismiss them.
CREATE TABLE reports (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('player', 'map')),
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'dismissed')),
    reason TEXT NOT NULL,
    reporter_account INTEGER REFERENCES accounts (id) ON DELETE SET NULL,
    reporter_name TEXT NOT NULL,
    reporter_ip TEXT NOT NULL,
    room_code TEXT NOT NULL,
    room_name TEXT NOT NULL,
    player_id INTEGER,
    player_name TEXT,
    player_account INTEGER,
    player_ip TEXT,
    map_id INTEGER,
    map_name TEXT,
    map_author TEXT,
    chat TEXT NOT NULL,
    created INTEGER NOT NULL,
    resolved INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX reports_status ON reports (status, id);
"#, r#"
-- Player statistics: summed over each signed-in player's finished games.
ALTER TABLE accounts ADD COLUMN games INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN wins INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN rounds_won INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN kills INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN deaths INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN play_seconds INTEGER NOT NULL DEFAULT 0;
"#, r#"
-- Player-submitted bug reports and feature suggestions.
CREATE TABLE feedback (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('bug', 'suggestion')),
    status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'dismissed')),
    message TEXT NOT NULL,
    screen TEXT NOT NULL DEFAULT '',
    context TEXT NOT NULL DEFAULT '',
    author_account INTEGER REFERENCES accounts (id) ON DELETE SET NULL,
    author_name TEXT NOT NULL,
    author_ip TEXT NOT NULL,
    created INTEGER NOT NULL,
    resolved INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX feedback_status_id ON feedback (status, id DESC);
CREATE INDEX feedback_kind_id ON feedback (kind, id DESC);
"#, r#"
-- Persistent admin sessions (SHA-256 of password + token) so admin logins survive server restarts.
CREATE TABLE admin_sessions (
    token_digest BLOB PRIMARY KEY,
    expires INTEGER NOT NULL
);
CREATE INDEX admin_sessions_expires ON admin_sessions (expires);
"#, r#"
-- Account suspensions and global IP bans. `until` is unix seconds; a permanent sanction stores i64::MAX.
CREATE TABLE suspensions (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    reason TEXT NOT NULL,
    created INTEGER NOT NULL,
    until INTEGER NOT NULL
);
CREATE INDEX suspensions_account ON suspensions (account_id, until);
CREATE TABLE ip_bans (
    id INTEGER PRIMARY KEY,
    ip TEXT NOT NULL,
    reason TEXT NOT NULL,
    created INTEGER NOT NULL,
    until INTEGER NOT NULL
);
CREATE INDEX ip_bans_ip ON ip_bans (ip, until);

-- Report categories ('illegal', 'harassment', 'cheating', 'spam', 'inappropriate', 'other') and
-- the reason a map was rejected, which its author sees.
ALTER TABLE reports ADD COLUMN category TEXT NOT NULL DEFAULT 'other';
ALTER TABLE maps ADD COLUMN reject_reason TEXT NOT NULL DEFAULT '';
"#, r#"
-- Optional admin-assigned role badge shown on a player's public profile.
ALTER TABLE accounts ADD COLUMN role TEXT NOT NULL DEFAULT '';
ALTER TABLE accounts ADD COLUMN role_color TEXT NOT NULL DEFAULT '';
"#, r#"
-- In-game notifications from the neobox team. `read` is the unix time the
-- player read it, 0 while unread.
CREATE TABLE notifications (
    id INTEGER PRIMARY KEY,
    account INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created INTEGER NOT NULL,
    read INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX notifications_account ON notifications (account, id);
"#];

/// High-level database counts for the admin insights dashboard.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct AdminCounts {
    pub accounts: i64,
    pub maps: i64,
    pub pending_maps: i64,
    pub clips: i64,
    pub open_reports: i64,
    pub open_bugs: i64,
    pub open_suggestions: i64,
}

impl Store {
    /// Lightweight liveness probe for health/status checks (`SELECT 1`).
    pub fn ping(&self) -> Result<()> {
        let _: i64 = self.db().query_row("SELECT 1", [], |r| r.get(0))?;
        Ok(())
    }

    /// Summary counts across accounts, maps, approvals, clips, reports and feedback.
    pub fn admin_counts(&self) -> Result<AdminCounts> {
        let db = self.db();
        let count = |sql: &str| -> Result<i64> { Ok(db.query_row(sql, [], |r| r.get(0))?) };
        Ok(AdminCounts {
            accounts: count("SELECT COUNT(*) FROM accounts")?,
            maps: count("SELECT COUNT(*) FROM maps")?,
            pending_maps: count("SELECT COUNT(*) FROM maps WHERE visibility = 'public' AND status = 'pending'")?,
            clips: count("SELECT COUNT(*) FROM clips")?,
            open_reports: count("SELECT COUNT(*) FROM reports WHERE status = 'open'")?,
            open_bugs: count("SELECT COUNT(*) FROM feedback WHERE kind = 'bug' AND status = 'open'")?,
            open_suggestions: count("SELECT COUNT(*) FROM feedback WHERE kind = 'suggestion' AND status = 'open'")?,
        })
    }

    /// Open (creating if needed) the database file and migrate it.
    pub fn open(path: &Path) -> Result<Store> {
        Self::from_connection(Connection::open(path)?)
    }

    /// A fresh database in memory, for tests.
    pub fn open_in_memory() -> Result<Store> {
        Self::from_connection(Connection::open_in_memory()?)
    }

    fn from_connection(mut conn: Connection) -> Result<Store> {
        // foreign keys carry the cascades (deleting an account removes its maps,
        // sessions, friendships, votes, favourites and preferences)
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")?;
        migrate(&mut conn)?;
        Ok(Store { conn: Mutex::new(conn) })
    }

    /// The connection. A panic in another call cannot leave the database
    /// inconsistent (every multi-statement change runs in a transaction), so a
    /// poisoned lock is recovered rather than propagated.
    pub(crate) fn db(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn migrate(conn: &mut Connection) -> Result<()> {
    let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version > MIGRATIONS.len() as i64 {
        return Err(Error::Internal(format!("database schema version {version} is newer than this server")));
    }
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(version.max(0) as usize) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", (i + 1) as i64)?;
        tx.commit()?;
    }
    Ok(())
}

/// Unix time in seconds.
pub(crate) fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// A unique-key or foreign-key violation (a name taken, a missing account).
pub(crate) fn is_constraint(e: &rusqlite::Error) -> bool {
    matches!(e, rusqlite::Error::SqliteFailure(f, _) if f.code == ErrorCode::ConstraintViolation)
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use rusqlite::params;

    pub fn store() -> Store {
        Store::open_in_memory().expect("in-memory store")
    }

    /// An account inserted directly, with no password. For tests that only
    /// need ids, so they do not pay for argon2 on every account.
    pub fn raw_account(store: &Store, name: &str) -> i64 {
        let db = store.db();
        db.execute(
            "INSERT INTO accounts (name, name_key, password_hash, created) VALUES (?1, ?2, 'unusable', 0)",
            params![name, name.to_ascii_lowercase()],
        )
        .expect("insert account");
        db.last_insert_rowid()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn store_is_shared_across_threads() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<Store>();
    }

    #[test]
    fn migrations_are_applied_once() {
        let s = Store::open_in_memory().unwrap();
        let version: i64 = s.db().pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
        assert_eq!(version, MIGRATIONS.len() as i64);
        // reopening an already migrated database does nothing
        let mut conn = s.db();
        migrate(&mut conn).unwrap();
    }

    #[test]
    fn newer_schema_is_refused() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "user_version", (MIGRATIONS.len() + 1) as i64).unwrap();
        assert!(matches!(migrate(&mut conn), Err(Error::Internal(_))));
    }
}
