//! Persistent state of the neobox server in one SQLite file: accounts with
//! argon2 password hashes, sign-in sessions, friends, the map library (votes,
//! favourites, moderation) and per-account player preferences.
//!
//! The API is synchronous: one connection behind a mutex, WAL journal. Async
//! callers run it on a blocking thread. Schema changes are numbered migrations
//! applied in order through `PRAGMA user_version`. Account and map ids are never
//! reused.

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

pub use account::{reserved_name, Account, AccountRole, AccountSummary, MAX_PREFS_BYTES, MAX_ROLE_CHARS};
pub use clips::{ClipSummary, MAX_CLIPS, MAX_CLIP_BYTES};
pub use feedback::{Feedback, FeedbackKind, FeedbackStatus, NewFeedback, MAX_CONTEXT_CHARS, MAX_FEEDBACK_CHARS};
pub use notifications::{Notification, MAX_NOTIFICATION_CHARS};
pub use friends::{Friend, FriendState, MAX_BLOCKS, MAX_FRIENDS, MAX_INCOMING_REQUESTS, MAX_OUTGOING_REQUESTS};
pub use library::{
    Listing, MapDetail, MapSummary, MapVersion, Pass, RoomMap, Sort, Status, Update, Verdict, Visibility, MAX_CODE_BYTES,
    MAX_FAVOURITES, MAX_LIBRARY_BYTES, MAX_MAPS_PER_ACCOUNT, MAX_MAP_NAME_CHARS,
};
pub use session::{ADMIN_SESSION_TTL, KNOWN_BROWSER_TTL, MAX_SESSIONS_PER_ACCOUNT, SESSION_TTL};
pub use xp::{XP_PER_DAY, XP_PER_HOUR, XpGrant, XpLimit};
pub use records::{code_digest, Record, MAX_RECORDS};
pub use reports::{
    NewReport, Report, ReportCategory, ReportChat, ReportKind, ReportStatus, ReportedMap, ReportedPlayer, Reporter,
    MAX_REASON_CHARS, MAX_REPORT_CHAT,
};
pub use stats::{MatchStats, Profile, ProfileMap};
pub use retention::Purged;
pub use sanctions::{limit_key, wide_key, IpBanEntry, Sanction, Sanctions, SuspensionEntry, WIDE_ALLOWANCE};

use rusqlite::config::DbConfig;
use rusqlite::{Connection, ErrorCode, TransactionBehavior};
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
                "This account is suspended {}: {}",
                sanctions::until_text(s.until),
                notifications::statement(&s.reason, s.reported)
            ),
            Error::Banned(s) => write!(
                f,
                "This IP address is banned {}: {}",
                sanctions::until_text(s.until),
                notifications::statement(&s.reason, s.reported)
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

/// Where a player appeals against an admin's decision.
pub(crate) const APPEAL_ADDRESS: &str = "neobox@aggressivecombo.com";

/// The id the next account gets: above every id an account has had.
pub(crate) const NEXT_ACCOUNT_ID: &str =
    "(SELECT MAX(last, COALESCE((SELECT MAX(id) FROM accounts), 0)) + 1 FROM id_floor WHERE name = 'accounts')";
/// The id the next map gets: above every id a map has had.
pub(crate) const NEXT_MAP_ID: &str =
    "(SELECT MAX(last, COALESCE((SELECT MAX(id) FROM maps), 0)) + 1 FROM id_floor WHERE name = 'maps')";

/// The database. Every method takes `&self`; the mutex serialises access, so
/// a method's read-check-write sequence is atomic with respect to others.
pub struct Store {
    conn: Mutex<Connection>,
}

/// One schema step, run in its own transaction.
enum Migration {
    Sql(&'static str),
    /// A change SQL cannot express.
    Code(fn(&Connection) -> Result<()>),
}

/// Numbered schema migrations; `PRAGMA user_version` counts the applied ones.
/// Never edit an applied migration: append a new one.
const MIGRATIONS: &[Migration] = &[Migration::Sql(r#"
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
"#), Migration::Sql(r#"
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
"#), Migration::Sql(r#"
-- Fastest Times: the best finish time (ticks) each account has on each map.
CREATE TABLE records (
    map_id INTEGER NOT NULL REFERENCES maps (id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    ticks INTEGER NOT NULL CHECK (ticks > 0),
    at INTEGER NOT NULL,
    PRIMARY KEY (map_id, account_id)
);
CREATE INDEX records_rank ON records (map_id, ticks, at);
"#), Migration::Sql(r#"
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
"#), Migration::Sql(r#"
-- Player statistics: summed over each signed-in player's finished games.
ALTER TABLE accounts ADD COLUMN games INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN wins INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN rounds_won INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN kills INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN deaths INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN play_seconds INTEGER NOT NULL DEFAULT 0;
"#), Migration::Sql(r#"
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
"#), Migration::Sql(r#"
-- Persistent admin sessions (SHA-256 of password + token) so admin logins survive server restarts.
CREATE TABLE admin_sessions (
    token_digest BLOB PRIMARY KEY,
    expires INTEGER NOT NULL
);
CREATE INDEX admin_sessions_expires ON admin_sessions (expires);
"#), Migration::Sql(r#"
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
"#), Migration::Sql(r#"
-- Optional admin-assigned role badge shown on a player's public profile.
ALTER TABLE accounts ADD COLUMN role TEXT NOT NULL DEFAULT '';
ALTER TABLE accounts ADD COLUMN role_color TEXT NOT NULL DEFAULT '';
"#), Migration::Sql(r#"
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
"#), Migration::Sql(r#"
-- The "hot" listing counts plays by map; profiles and account deletion find records by account.
CREATE INDEX map_plays_map ON map_plays (map_id, at);
CREATE INDEX records_account ON records (account_id);

-- An open connection, a report or a game node may still hold the id of something
-- deleted, so no id is handed out twice. `last` is the highest id deleted so far.
CREATE TABLE id_floor (name TEXT PRIMARY KEY, last INTEGER NOT NULL);
INSERT INTO id_floor VALUES
    ('accounts', (SELECT COALESCE(MAX(player_account), 0) FROM reports)),
    ('maps', (SELECT COALESCE(MAX(map_id), 0) FROM reports));
CREATE TRIGGER accounts_id_floor AFTER DELETE ON accounts BEGIN
    UPDATE id_floor SET last = MAX(last, OLD.id) WHERE name = 'accounts';
END;
CREATE TRIGGER maps_id_floor AFTER DELETE ON maps BEGIN
    UPDATE id_floor SET last = MAX(last, OLD.id) WHERE name = 'maps';
END;

-- An approved public map stays up while its author's update waits for review: the
-- update is kept beside it (NULL: unchanged). `rev` changes with every save and
-- decision, so an admin cannot decide on something they have not seen.
ALTER TABLE maps ADD COLUMN pending_name TEXT;
ALTER TABLE maps ADD COLUMN pending_code TEXT;
ALTER TABLE maps ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;

-- Earlier codes of a map, for its author. `created` is when that code was saved.
CREATE TABLE map_versions (
    id INTEGER PRIMARY KEY,
    map_id INTEGER NOT NULL REFERENCES maps (id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    size INTEGER NOT NULL,
    created INTEGER NOT NULL
);
CREATE INDEX map_versions_map ON map_versions (map_id, id);

-- IP addresses are not kept banned for more than a year.
UPDATE ip_bans SET until = created + 31536000 WHERE until - created > 31536000;
"#), Migration::Code(clips::anonymise_stored_clips), Migration::Sql(r#"
-- What a moderator took away from an account's drawing, and the drawing a report keeps as evidence.
ALTER TABLE accounts ADD COLUMN drawing_blocked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN drawing_removed TEXT NOT NULL DEFAULT '';
ALTER TABLE reports ADD COLUMN player_drawing TEXT;
"#), Migration::Sql(r#"
-- Player looks (patterns, drawings, titles, banners) are gone again: a player has one colour.
ALTER TABLE accounts DROP COLUMN drawing_blocked;
ALTER TABLE accounts DROP COLUMN drawing_removed;
ALTER TABLE reports DROP COLUMN player_drawing;
UPDATE prefs SET json = json_remove(json, '$.look') WHERE json_valid(json);
"#), Migration::Sql(r#"
-- A new description of a public map waits for review like a new name or code.
ALTER TABLE maps ADD COLUMN pending_description TEXT;
"#), Migration::Sql(r#"
-- Whether a sanction followed a report, which its statement of reasons says.
ALTER TABLE suspensions ADD COLUMN reported INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ip_bans ADD COLUMN reported INTEGER NOT NULL DEFAULT 0;
"#), Migration::Sql(r#"
-- The browsers each account signed in from lately, by the digest of their `nb_known` cookie. While someone
-- is guessing an account's password, only these may still try it.
CREATE TABLE sign_ins (
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    token_digest BLOB NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (account_id, token_digest)
);
CREATE INDEX sign_ins_at ON sign_ins (at);
"#), Migration::Sql(r#"
-- Players an account has blocked. They are not told: a request they send afterwards is stored like any other and
-- hidden from the blocker.
CREATE TABLE blocks (
    blocker_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    blocked_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    created INTEGER NOT NULL,
    PRIMARY KEY (blocker_id, blocked_id),
    CHECK (blocker_id <> blocked_id)
);
CREATE INDEX blocks_blocked ON blocks (blocked_id);
"#), Migration::Sql(r#"
-- The secret in the link to a map: an unlisted map opens to whoever has it.
ALTER TABLE maps ADD COLUMN share_key TEXT;
UPDATE maps SET share_key = lower(hex(randomblob(16)));

-- The bytes of map code in the whole library (maps, waiting updates and earlier versions), kept by the triggers so
-- that checking the library's ceiling reads no code.
CREATE TABLE library_size (bytes INTEGER NOT NULL);
INSERT INTO library_size
    SELECT COALESCE((SELECT SUM(size + COALESCE(LENGTH(CAST(pending_code AS BLOB)), 0)) FROM maps), 0)
         + COALESCE((SELECT SUM(size) FROM map_versions), 0);
CREATE TRIGGER maps_size_added AFTER INSERT ON maps BEGIN
    UPDATE library_size SET bytes = bytes + NEW.size + COALESCE(LENGTH(CAST(NEW.pending_code AS BLOB)), 0);
END;
CREATE TRIGGER maps_size_changed AFTER UPDATE OF size, pending_code ON maps BEGIN
    UPDATE library_size SET bytes = bytes + NEW.size + COALESCE(LENGTH(CAST(NEW.pending_code AS BLOB)), 0)
        - OLD.size - COALESCE(LENGTH(CAST(OLD.pending_code AS BLOB)), 0);
END;
CREATE TRIGGER maps_size_removed AFTER DELETE ON maps BEGIN
    UPDATE library_size SET bytes = bytes - OLD.size - COALESCE(LENGTH(CAST(OLD.pending_code AS BLOB)), 0);
END;
CREATE TRIGGER map_versions_size_added AFTER INSERT ON map_versions BEGIN
    UPDATE library_size SET bytes = bytes + NEW.size;
END;
CREATE TRIGGER map_versions_size_removed AFTER DELETE ON map_versions BEGIN
    UPDATE library_size SET bytes = bytes - OLD.size;
END;
"#)];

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
    /// Liveness probe for the status page. It reads the database file, which
    /// `SELECT 1` would not.
    pub fn ping(&self) -> Result<()> {
        let _: i64 = self.db().pragma_query_value(None, "user_version", |r| r.get(0))?;
        Ok(())
    }

    /// Summary counts across accounts, maps, approvals, clips, reports and feedback.
    pub fn admin_counts(&self) -> Result<AdminCounts> {
        let db = self.db();
        let count = |sql: &str| -> Result<i64> { Ok(db.query_row(sql, [], |r| r.get(0))?) };
        Ok(AdminCounts {
            accounts: count("SELECT COUNT(*) FROM accounts")?,
            maps: count("SELECT COUNT(*) FROM maps")?,
            pending_maps: count(&format!("SELECT COUNT(*) FROM maps m WHERE {}", library::AWAITS_REVIEW))?,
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
        // Room for every `prepare_cached` statement: compiling one takes longer than most of them run. SQLite would compile
        // most of them again for every new value (a LIMIT, an id), in case it asks for another plan, without this setting.
        conn.set_prepared_statement_cache_capacity(64);
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_QPSG, true)?;
        // Two versions of the server may share the file for a while. A transaction that begins by reading and then writes
        // fails at once when the other one wrote in between; one that asks for the write lock first waits for it.
        conn.set_transaction_behavior(TransactionBehavior::Immediate);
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
    for (i, step) in MIGRATIONS.iter().enumerate().skip(version.max(0) as usize) {
        let tx = conn.transaction()?;
        match step {
            Migration::Sql(sql) => tx.execute_batch(sql)?,
            Migration::Code(run) => run(&tx)?,
        }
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

    /// The number of migrations in the schema production runs today.
    const RELEASED: usize = 10;

    #[test]
    fn upgrading_a_used_database_keeps_its_rows() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        for step in &MIGRATIONS[..RELEASED] {
            let Migration::Sql(sql) = step else { panic!("the released schema is plain SQL") };
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", RELEASED as i64).unwrap();
        let clip = |names: &str| {
            format!(
                r#"{{"version":2,"start":{{"seed":1,"start_tick":0,"tick_hz":30.0,"players":[],"settings":{},"maps":[],"intro":false,"rotation":false}},"names":{names},"first_tick":0,"snapshot":null,"ticks":""}}"#,
                serde_json::to_string(&neobox_sim::GameSettings::default()).unwrap()
            )
        };
        let forever = i64::MAX;
        conn.execute_batch(&format!(
            "INSERT INTO accounts (id, name, name_key, password_hash, created) VALUES (1, 'Ann', 'ann', 'h', 1), (2, 'Bo', 'bo', 'h', 2);
             INSERT INTO sessions VALUES (x'01', 1, 10);
             INSERT INTO friendships VALUES (1, 2, 1, 1);
             INSERT INTO maps (id, owner_id, name, code, size, visibility, status, created, updated) VALUES (4, 1, 'M', 'code', 4, 'public', 'approved', 1, 1);
             INSERT INTO map_votes (map_id, account_id, value, at) VALUES (4, 2, 1, 1);
             INSERT INTO favourites VALUES (2, 4, 1);
             INSERT INTO prefs VALUES (1, '{{}}');
             INSERT INTO xp_grants VALUES (1, 5, 1);
             INSERT INTO map_plays VALUES (4, 1);
             INSERT INTO records VALUES (4, 2, 90, 1);
             INSERT INTO reports (kind, status, reason, reporter_name, reporter_ip, room_code, room_name, player_account, map_id, chat, created)
                 VALUES ('player', 'open', 'x', 'g', '', '', '', 7, 9, '[]', 1);
             INSERT INTO feedback (kind, status, message, author_name, author_ip, created) VALUES ('bug', 'open', 'm', 'g', '', 1);
             INSERT INTO admin_sessions VALUES (x'02', 10);
             INSERT INTO suspensions (account_id, reason, created, until) VALUES (2, 'x', 100, {forever});
             INSERT INTO ip_bans (ip, reason, created, until) VALUES ('10.0.0.1', 'for good', 100, {forever}), ('10.0.0.2', 'short', 100, 200);
             INSERT INTO notifications (account, body, created) VALUES (1, 'hi', 1);"
        ))
        .unwrap();
        let tables: Vec<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        let counts = |conn: &Connection| -> Vec<i64> {
            tables.iter().map(|t| conn.query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get(0)).unwrap()).collect()
        };
        conn.execute(
            "INSERT INTO clips (account_id, recorder, map_name, data, created) VALUES (1, 'Ann', 'M', ?1, 1)",
            [clip(r#"[[0,"Ann"],[1,"Zed"]]"#).into_bytes()],
        )
        .unwrap();
        let before = counts(&conn);
        assert!(before.iter().all(|&n| n > 0), "a row in every table: {tables:?} {before:?}");

        let s = Store::from_connection(conn).unwrap();
        assert_eq!(counts(&s.db()), before);
        let data: Vec<u8> = s.clips(None, 1).unwrap().first().map(|c| s.clip_data(c.id).unwrap()).unwrap();
        let names = neobox_net::Replay::from_json(&data).unwrap().names;
        assert_eq!(names, [(0, "Ann".to_owned()), (1, "Player 2".to_owned())]);
        let until = |ip: &str| s.ip_ban(ip).unwrap().map(|b| b.until);
        assert_eq!(until("10.0.0.1"), None, "a ban for good set in 1970 ends after a year");
        let ends: i64 = s.db().query_row("SELECT until FROM ip_bans WHERE ip = '10.0.0.1'", [], |r| r.get(0)).unwrap();
        assert_eq!(ends, 100 + 365 * DAY);
        assert_eq!(s.active_suspension(2).unwrap().unwrap().until, None, "suspensions may stay permanent");
        // ids a report still names are not handed out again
        assert_eq!(s.register("Cy", "correct horse").unwrap().id, 8);
        // the old rows got a key each, and their code counts towards the library's size
        let old = s.get(4, None, false, Pass::Id).unwrap();
        assert_eq!((old.code.as_str(), old.map.rev, old.map.update()), ("code", 0, None));
        assert!(old.map.share_key.as_ref().is_some_and(|k| k.len() == 32 && k.bytes().all(|b| b.is_ascii_hexdigit())));
        assert_eq!(s.library_bytes().unwrap(), 4);
        let map = s.upload(1, "N", &neobox_sim::MapData::default().to_code(), Visibility::Private, "").unwrap();
        assert_eq!(map, 10);
    }

    #[test]
    fn newer_schema_is_refused() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "user_version", (MIGRATIONS.len() + 1) as i64).unwrap();
        assert!(matches!(migrate(&mut conn), Err(Error::Internal(_))));
    }
}
