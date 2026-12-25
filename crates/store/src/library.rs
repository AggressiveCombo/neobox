//! The map library: maps players upload, with visibility, a review queue for
//! public maps, votes, favourites, play counts, staff picks and a short-term
//! activity log for the "hot" listing and the weekly top makers.
//!
//! Who may open a map: its owner and admins always. Anyone else only when it is
//! approved: a public map by its id; an unlisted one with the key of its share
//! link, as a favourite of theirs, or from a room that plays it. A map hidden
//! from a viewer looks missing to them.
//!
//! A public, approved map stays up as approved while a newer save of it waits
//! for review; its owner and admins see the newer one. Codes that a save
//! replaces are kept as versions for the owner.

use crate::notifications::notify_decision;
use crate::sanctions::reason_text;
use crate::{Account, Error, NEXT_MAP_ID, Result, Store, is_constraint, now};
use rusqlite::{Connection, OptionalExtension, Row, params};
use std::collections::HashMap;

/// A map's share key in SQL: 128 random bits.
const NEW_KEY: &str = "lower(hex(randomblob(16)))";

pub const MAX_CODE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_MAP_NAME_CHARS: usize = 40;
/// Longest map description, in characters.
pub const MAX_DESCRIPTION_CHARS: usize = 300;
/// Maps per account, counting every visibility.
pub const MAX_MAPS_PER_ACCOUNT: i64 = 100;
/// Bytes of map code an account may keep, over all its maps and their versions.
const MAX_ACCOUNT_CODE_BYTES: i64 = 64 * 1024 * 1024;
/// Bytes of map code the whole library may keep: maps, waiting updates and earlier versions together. Accounts cost
/// nothing to make, so their own quotas do not keep the disk, which holds the database and its backups, from filling.
pub const MAX_LIBRARY_BYTES: i64 = 2 * 1024 * 1024 * 1024;
/// Favourites per account.
pub const MAX_FAVOURITES: i64 = 500;
/// New public maps of one account that may wait for review at once, so one account cannot fill the queue.
const MAX_PENDING_MAPS: i64 = 20;
/// Earlier codes kept per map.
const MAX_MAP_VERSIONS: i64 = 10;
/// Bytes of earlier codes kept per map.
const MAX_VERSION_BYTES: i64 = 4 * 1024 * 1024;
const MAX_PAGE_SIZE: usize = 50;
const MAX_SEARCH_CHARS: usize = 40;
/// Largest review queue returned at once.
const PENDING_LIMIT: i64 = 200;

const DAY: i64 = 24 * 60 * 60;
/// Votes cast and plays logged this long ago or later count towards "hot" and
/// the top makers.
const ACTIVITY_WINDOW: i64 = 7 * DAY;
/// Play log rows older than this are pruned as new plays arrive.
const PLAY_LOG_KEEP: i64 = 30 * DAY;
/// How old an account must be for its votes to count for the quick-play rotation, so that accounts made
/// for the purpose do not decide what everyone plays.
const ROTATION_VOTER_AGE: i64 = 3 * DAY;
/// The least vote score that brings a new map into the quick-play rotation: one account's vote is not enough.
const ROTATION_MIN_SCORE: i64 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Visibility {
    /// Listed for everyone once approved.
    Public,
    /// Not listed; open to whoever has its share link.
    Unlisted,
    /// Owner and admins only.
    Private,
}

impl Visibility {
    fn as_str(self) -> &'static str {
        match self {
            Visibility::Public => "public",
            Visibility::Unlisted => "unlisted",
            Visibility::Private => "private",
        }
    }

    /// The database value. The schema CHECK keeps stored values valid; the
    /// safest reading of anything else is private.
    fn parse(s: &str) -> Visibility {
        match s {
            "public" => Visibility::Public,
            "unlisted" => Visibility::Unlisted,
            _ => Visibility::Private,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    /// Public map waiting for an admin.
    Pending,
    Approved,
    /// Hidden from everyone but the owner. Stays rejected until the owner
    /// makes it public with a new edit, which sends it back to review.
    Rejected,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Status::Pending => "pending",
            Status::Approved => "approved",
            Status::Rejected => "rejected",
        }
    }

    /// Unknown values are read as rejected, the more hidden of the two.
    fn parse(s: &str) -> Status {
        match s {
            "pending" => Status::Pending,
            "approved" => Status::Approved,
            _ => Status::Rejected,
        }
    }
}

/// What a caller shows, besides who they are, to open an unlisted map.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Pass {
    /// Only its id.
    Id,
    /// The key of its share link.
    Key(String),
    /// A seat in a room that plays it: the room was let in when it loaded the map.
    Room,
}

impl From<Option<String>> for Pass {
    fn from(key: Option<String>) -> Pass {
        key.map_or(Pass::Id, Pass::Key)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sort {
    New,
    Top,
    Plays,
    /// Votes cast and plays in the last week, most first.
    Hot,
    /// Staff picks, newest pick first.
    Picks,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Approve,
    /// Rejected with the reason the author is told (the DSA statement of
    /// reasons). `reported`: it followed a notice that is not an in-game report.
    Reject { reason: String, reported: bool },
}

/// The state of a newer save of a public map, while everyone else sees the approved one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Update {
    /// Waiting for an admin.
    Pending,
    /// Refused; the reason is in `reject_reason`.
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MapSummary {
    pub id: i64,
    pub name: String,
    pub author: Account,
    pub visibility: Visibility,
    pub status: Status,
    /// Length of the map code in bytes.
    pub size: i64,
    pub plays: i64,
    /// Sum of all votes.
    pub score: i64,
    /// Separate upvote and downvote counts.
    pub upvotes: i64,
    pub downvotes: i64,
    /// Number of players who favourited (starred) the map.
    pub favourites: i64,
    pub created: i64,
    pub updated: i64,
    pub description: String,
    /// When an admin picked the map (unix seconds); 0 when it is not picked.
    pub pick: i64,
    /// Why an admin rejected the map or its update. Empty otherwise. Shown to the author only.
    pub reject_reason: String,
    /// A new name waiting for review.
    pub pending_name: Option<String>,
    /// Bytes of a new code waiting for review.
    pub pending_size: Option<i64>,
    /// A new description waiting for review.
    pub pending_description: Option<String>,
    /// Changes with every new name, code or description and every decision; an
    /// admin decides on the revision they looked at.
    pub rev: i64,
    /// The key of the map's share link. Shown to the author only.
    pub share_key: Option<String>,
}

impl MapSummary {
    /// The name as the author last saved it.
    pub fn latest_name(&self) -> &str {
        self.pending_name.as_deref().unwrap_or(&self.name)
    }

    /// Bytes of the code as the author last saved it.
    pub fn latest_size(&self) -> i64 {
        self.pending_size.unwrap_or(self.size)
    }

    /// The description as the author last saved it.
    pub fn latest_description(&self) -> &str {
        self.pending_description.as_deref().unwrap_or(&self.description)
    }

    pub fn update(&self) -> Option<Update> {
        if self.pending_name.is_some() || self.pending_size.is_some() || self.pending_description.is_some() {
            Some(Update::Pending)
        } else if self.status == Status::Approved && !self.reject_reason.is_empty() {
            Some(Update::Rejected)
        } else {
            None
        }
    }
}

/// An earlier code of a map.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MapVersion {
    pub id: i64,
    /// Bytes of the code.
    pub size: i64,
    /// When the code was saved (unix seconds).
    pub created: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MapDetail {
    pub map: MapSummary,
    pub code: String,
    /// The viewer's vote: -1, 0 or 1.
    pub vote: i64,
    pub favourite: bool,
}

/// What a room needs to play a map.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RoomMap {
    pub id: i64,
    pub name: String,
    pub author: String,
    pub description: String,
    pub created: i64,
    /// Upvotes and downvotes.
    pub up: i64,
    pub down: i64,
    pub code: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listing {
    pub maps: Vec<MapSummary>,
    /// Matching maps across all pages.
    pub total: i64,
}

/// Columns read by `summary_row`, for a query over `MAP_FROM` aliased `m`/`a`.
const SUMMARY: &str = "m.id, m.name, a.id, a.name, m.visibility, m.status, m.size, m.plays, \
     (SELECT COALESCE(SUM(v.value), 0) FROM map_votes v WHERE v.map_id = m.id), \
     (SELECT COUNT(*) FROM map_votes v WHERE v.map_id = m.id AND v.value = 1), \
     (SELECT COUNT(*) FROM map_votes v WHERE v.map_id = m.id AND v.value = -1), \
     (SELECT COUNT(*) FROM favourites f WHERE f.map_id = m.id), \
     m.created, m.updated, m.description, m.pick, m.reject_reason, \
     m.pending_name, LENGTH(CAST(m.pending_code AS BLOB)), m.rev, m.pending_description, m.share_key";
const MAP_FROM: &str = "maps m JOIN accounts a ON a.id = m.owner_id";
/// New public maps and updates waiting for an admin (aliased `m`).
pub(crate) const AWAITS_REVIEW: &str = "((m.status = 'pending' AND m.visibility = 'public') OR m.pending_name IS NOT NULL \
     OR m.pending_code IS NOT NULL OR m.pending_description IS NOT NULL)";
pub(crate) const SCORE: &str = "(SELECT COALESCE(SUM(v.value), 0) FROM map_votes v WHERE v.map_id = m.id)";
/// Public, approved maps: the ones anyone may list.
pub(crate) const LISTED: &str = "m.visibility = 'public' AND m.status = 'approved'";

fn summary_row(r: &Row<'_>) -> rusqlite::Result<MapSummary> {
    Ok(MapSummary {
        id: r.get(0)?,
        name: r.get(1)?,
        author: Account { id: r.get(2)?, name: r.get(3)? },
        visibility: Visibility::parse(&r.get::<_, String>(4)?),
        status: Status::parse(&r.get::<_, String>(5)?),
        size: r.get(6)?,
        plays: r.get(7)?,
        score: r.get(8)?,
        upvotes: r.get(9)?,
        downvotes: r.get(10)?,
        favourites: r.get(11)?,
        created: r.get(12)?,
        updated: r.get(13)?,
        description: r.get(14)?,
        pick: r.get(15)?,
        reject_reason: r.get(16)?,
        pending_name: r.get(17)?,
        pending_size: r.get(18)?,
        rev: r.get(19)?,
        pending_description: r.get(20)?,
        share_key: r.get(21)?,
    })
}

/// The owner of a map, if `viewer` may open it; `NotFound` otherwise, as for no map at all. See the module docs for who
/// may.
pub(crate) fn open(db: &Connection, id: i64, viewer: Option<i64>, admin: bool, pass: &Pass) -> Result<i64> {
    let (owner, status, visibility, key, favourite) = db
        .prepare_cached(
            "SELECT owner_id, status, visibility, share_key, \
             EXISTS (SELECT 1 FROM favourites f WHERE f.map_id = m.id AND f.account_id = ?2) FROM maps m WHERE m.id = ?1",
        )?
        .query_row(params![id, viewer], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                Status::parse(&r.get::<_, String>(1)?),
                Visibility::parse(&r.get::<_, String>(2)?),
                r.get::<_, Option<String>>(3)?,
                r.get::<_, bool>(4)?,
            ))
        })
        .optional()?
        .ok_or(Error::NotFound)?;
    let shared = match visibility {
        Visibility::Public => true,
        Visibility::Unlisted => {
            favourite
                || match pass {
                    Pass::Id => false,
                    Pass::Key(given) => key.as_ref() == Some(given),
                    Pass::Room => true,
                }
        }
        Visibility::Private => false,
    };
    if admin || viewer == Some(owner) || (status == Status::Approved && shared) { Ok(owner) } else { Err(Error::NotFound) }
}

fn summary(db: &Connection, id: i64) -> Result<MapSummary> {
    db.prepare_cached(&format!("SELECT {SUMMARY} FROM {MAP_FROM} WHERE m.id = ?1"))?
        .query_row([id], summary_row)
        .optional()?
        .ok_or(Error::NotFound)
}

/// A map with its code and the viewer's marks. `latest` gives the code waiting
/// for review, if there is one, rather than the public one.
fn detail(db: &Connection, id: i64, viewer: Option<i64>, latest: bool) -> Result<MapDetail> {
    let map = summary(db, id)?;
    let code: String = db
        .prepare_cached("SELECT CASE WHEN ?2 THEN COALESCE(pending_code, code) ELSE code END FROM maps WHERE id = ?1")?
        .query_row(params![id, latest], |r| r.get(0))?;
    let (vote, favourite) = match viewer {
        Some(v) => (
            db.prepare_cached("SELECT value FROM map_votes WHERE map_id = ?1 AND account_id = ?2")?
                .query_row([id, v], |r| r.get::<_, i64>(0))
                .optional()?
                .unwrap_or(0),
            db.prepare_cached("SELECT 1 FROM favourites WHERE map_id = ?1 AND account_id = ?2")?.exists([id, v])?,
        ),
        None => (0, false),
    };
    Ok(MapDetail { map, code, vote, favourite })
}

/// Only the owner may change a map. Anyone else gets `Forbidden` if they can open it, and `NotFound` if they cannot.
fn require_owner(db: &Connection, id: i64, by: i64) -> Result<()> {
    if open(db, id, Some(by), false, &Pass::Id)? == by {
        Ok(())
    } else {
        Err(Error::Forbidden("Only the owner can change this map"))
    }
}

/// Whether an in-game report about the map is open or was upheld.
fn map_reported(db: &Connection, id: i64) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS (SELECT 1 FROM reports WHERE kind = 'map' AND map_id = ?1 AND status <> 'dismissed')",
        [id],
        |r| r.get(0),
    )?)
}

/// Bytes of map code an account takes up: live, waiting for review and earlier versions together.
fn code_bytes(db: &Connection, owner: i64) -> Result<i64> {
    Ok(db.query_row(
        "SELECT (SELECT COALESCE(SUM(size + COALESCE(LENGTH(CAST(pending_code AS BLOB)), 0)), 0) FROM maps WHERE owner_id = ?1) \
         + (SELECT COALESCE(SUM(v.size), 0) FROM map_versions v JOIN maps m ON m.id = v.map_id WHERE m.owner_id = ?1)",
        [owner],
        |r| r.get(0),
    )?)
}

/// Refuses a write that left the account over its quota, unless it took no more room than `before`.
fn check_quota(db: &Connection, owner: i64, before: i64) -> Result<()> {
    let after = code_bytes(db, owner)?;
    if after > MAX_ACCOUNT_CODE_BYTES && after > before {
        return Err(Error::Limit("Your maps take up more than 64 MB together; delete some first"));
    }
    Ok(())
}

/// Bytes of map code in the whole library.
fn library_bytes(db: &Connection) -> Result<i64> {
    Ok(db.prepare_cached("SELECT bytes FROM library_size")?.query_row([], |r| r.get(0))?)
}

/// Refuses a write that left the library over its ceiling, unless it took no more room than `before`.
fn check_library(db: &Connection, before: i64) -> Result<()> {
    let after = library_bytes(db)?;
    if after > MAX_LIBRARY_BYTES && after > before {
        return Err(Error::Limit("The map library is full, so this cannot be saved for now"));
    }
    Ok(())
}

/// Add a replaced code to the map's history and drop what no longer fits.
fn keep_version(db: &Connection, map: i64, code: &str, saved: i64) -> Result<()> {
    db.execute(
        "INSERT INTO map_versions (map_id, code, size, created) VALUES (?1, ?2, ?3, ?4)",
        params![map, code, code.len() as i64, saved],
    )?;
    db.execute(
        "DELETE FROM map_versions WHERE map_id = ?1 AND id NOT IN (SELECT id FROM \
         (SELECT id, ROW_NUMBER() OVER newest AS n, SUM(size) OVER newest AS total FROM map_versions \
          WHERE map_id = ?1 WINDOW newest AS (ORDER BY id DESC)) WHERE n <= ?2 AND total <= ?3)",
        params![map, MAX_MAP_VERSIONS, MAX_VERSION_BYTES],
    )?;
    Ok(())
}

/// Invisible characters, which reorder or hide text so that one name passes for another, are dropped.
fn check_map_name(name: &str) -> Result<String> {
    if name.trim().chars().any(char::is_control) {
        return Err(Error::Invalid("Map names cannot contain control characters"));
    }
    let name = neobox_net::clean_text(name);
    let name = name.trim();
    let n = name.chars().count();
    if n == 0 || n > MAX_MAP_NAME_CHARS {
        return Err(Error::Invalid("Map names are 1 to 40 characters"));
    }
    Ok(name.to_owned())
}

/// Descriptions may be empty and are kept to one line.
fn check_description(text: &str) -> Result<String> {
    if text.trim().chars().any(char::is_control) {
        return Err(Error::Invalid("Descriptions cannot contain control characters"));
    }
    let text = neobox_net::clean_text(text);
    let text = text.trim();
    if text.chars().count() > MAX_DESCRIPTION_CHARS {
        return Err(Error::Invalid("Descriptions are at most 300 characters"));
    }
    Ok(text.to_owned())
}

/// Refuses one more new public map while the owner has too many waiting.
fn check_pending(db: &Connection, owner: i64) -> Result<()> {
    let waiting: i64 = db.query_row(
        "SELECT COUNT(*) FROM maps WHERE owner_id = ?1 AND status = 'pending' AND visibility = 'public'",
        [owner],
        |r| r.get(0),
    )?;
    if waiting >= MAX_PENDING_MAPS {
        return Err(Error::Limit("You have 20 maps waiting for review. Publish more once some are reviewed"));
    }
    Ok(())
}

fn check_code(code: &str) -> Result<()> {
    if code.is_empty() {
        Err(Error::Invalid("The map is empty"))
    } else if code.len() > MAX_CODE_BYTES {
        Err(Error::Invalid("The map is too large"))
    } else if neobox_sim::MapData::from_code(code).is_err() {
        Err(Error::Invalid("That is not a valid map code"))
    } else {
        Ok(())
    }
}

/// A LIKE pattern matching `search` anywhere, with `%`, `_` and `\` taken
/// literally. `None` for a blank search.
fn search_pattern(search: &str) -> Result<Option<String>> {
    let text = search.trim();
    if text.is_empty() {
        return Ok(None);
    }
    if text.chars().count() > MAX_SEARCH_CHARS {
        return Err(Error::Invalid("Search is too long"));
    }
    let mut pattern = String::with_capacity(text.len() + 2);
    pattern.push('%');
    for c in text.chars() {
        if matches!(c, '%' | '_' | '\\') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push('%');
    Ok(Some(pattern))
}

/// One page of the maps matching `filter` (SQL over `MAP_FROM`, aliases `m`
/// and `a`) and `search`, in `order`.
fn listing(db: &Connection, filter: &str, order: &str, search: &str, page: u32, page_size: usize) -> Result<Listing> {
    let page_size = page_size.clamp(1, MAX_PAGE_SIZE);
    let pattern = search_pattern(search)?;
    let filter = format!("{filter} AND (?1 IS NULL OR m.name LIKE ?1 ESCAPE '\\' OR a.name LIKE ?1 ESCAPE '\\')");
    let total: i64 = db
        .prepare_cached(&format!("SELECT COUNT(*) FROM {MAP_FROM} WHERE {filter}"))?
        .query_row(params![pattern], |r| r.get(0))?;
    let offset = i64::from(page) * page_size as i64;
    let mut stmt = db.prepare_cached(&format!(
        "SELECT {SUMMARY} FROM {MAP_FROM} WHERE {filter} ORDER BY {order} LIMIT ?2 OFFSET ?3"
    ))?;
    let maps = stmt
        .query_map(params![pattern, page_size as i64, offset], summary_row)?
        .collect::<rusqlite::Result<Vec<MapSummary>>>()?;
    Ok(Listing { maps, total })
}

impl Store {
    /// Add a map and return its id. Public maps wait for review; the others
    /// are live at once.
    pub fn upload(&self, owner: i64, name: &str, code: &str, visibility: Visibility, description: &str) -> Result<i64> {
        let name = check_map_name(name)?;
        let description = check_description(description)?;
        // blanks around a code mean nothing, and would count against the quota
        let code = code.trim();
        check_code(code)?;
        let status = if visibility == Visibility::Public { Status::Pending } else { Status::Approved };
        let now = now();
        let mut db = self.db();
        let tx = db.transaction()?;
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM maps WHERE owner_id = ?1", [owner], |r| r.get(0))?;
        if count >= MAX_MAPS_PER_ACCOUNT {
            return Err(Error::Limit("You have too many maps; delete one first"));
        }
        if status == Status::Pending {
            check_pending(&tx, owner)?;
        }
        let before = code_bytes(&tx, owner)?;
        let library_before = library_bytes(&tx)?;
        tx.execute(
            &format!(
                "INSERT INTO maps (id, owner_id, name, code, size, visibility, status, plays, created, updated, description, \
                 share_key) VALUES ({NEXT_MAP_ID}, ?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?7, ?8, {NEW_KEY})"
            ),
            params![owner, name, code, code.len() as i64, visibility.as_str(), status.as_str(), now, description],
        )
        .map_err(|e| if is_constraint(&e) { Error::NotFound } else { e.into() })?;
        let id = tx.last_insert_rowid();
        check_quota(&tx, owner, before)?;
        check_library(&tx, library_before)?;
        tx.commit()?;
        Ok(id)
    }

    /// Bytes of map code in the whole library, which [`MAX_LIBRARY_BYTES`] caps.
    pub fn library_bytes(&self) -> Result<i64> {
        library_bytes(&self.db())
    }

    /// Public, approved maps in the order of `sort`. `search` matches the map
    /// name or its author's, ignoring case. `page` starts at 0; `page_size` is
    /// clamped to 1..=50.
    pub fn list(&self, sort: Sort, search: &str, page: u32, page_size: usize) -> Result<Listing> {
        let (filter, order) = match sort {
            Sort::New => (LISTED.to_owned(), "m.created DESC, m.id DESC".to_owned()),
            Sort::Top => (LISTED.to_owned(), format!("{SCORE} DESC, m.created DESC, m.id DESC")),
            Sort::Plays => (LISTED.to_owned(), "m.plays DESC, m.created DESC, m.id DESC".to_owned()),
            // SQLite reads the clock once per query, and the text stays the same, so the statement is kept
            Sort::Hot => (
                LISTED.to_owned(),
                format!(
                    "((SELECT COUNT(*) FROM map_votes v WHERE v.map_id = m.id AND v.at > unixepoch() - {ACTIVITY_WINDOW}) \
                     + (SELECT COUNT(*) FROM map_plays p WHERE p.map_id = m.id AND p.at > unixepoch() - {ACTIVITY_WINDOW})) \
                     DESC, m.created DESC, m.id DESC"
                ),
            ),
            Sort::Picks => (format!("{LISTED} AND m.pick > 0"), "m.pick DESC, m.id DESC".to_owned()),
        };
        listing(&self.db(), &filter, &order, search, page, page_size)
    }

    /// Every map, whatever its status or visibility, newest first. `search`
    /// and paging work as in `list`.
    pub fn admin_list(&self, search: &str, page: u32, page_size: usize) -> Result<Listing> {
        listing(&self.db(), "1 = 1", "m.created DESC, m.id DESC", search, page, page_size)
    }

    /// Every map the owner has, all visibilities, most recently changed first.
    pub fn mine(&self, owner: i64) -> Result<Vec<MapSummary>> {
        let db = self.db();
        let mut stmt = db.prepare_cached(&format!(
            "SELECT {SUMMARY} FROM {MAP_FROM} WHERE m.owner_id = ?1 ORDER BY m.updated DESC, m.id DESC"
        ))?;
        Ok(stmt.query_map([owner], summary_row)?.collect::<rusqlite::Result<Vec<MapSummary>>>()?)
    }

    /// New public maps and updates waiting for review, longest waiting first.
    pub fn pending(&self) -> Result<Vec<MapSummary>> {
        let db = self.db();
        let mut stmt = db.prepare(&format!(
            "SELECT {SUMMARY} FROM {MAP_FROM} WHERE {AWAITS_REVIEW} \
             ORDER BY CASE WHEN m.status = 'pending' THEN m.created ELSE m.updated END, m.id LIMIT ?1"
        ))?;
        Ok(stmt.query_map([PENDING_LIMIT], summary_row)?.collect::<rusqlite::Result<Vec<MapSummary>>>()?)
    }

    /// One map with its code, if the viewer may open it. `admin` may open any
    /// map. The owner and admins get the latest save, others the public one.
    pub fn get(&self, id: i64, viewer: Option<i64>, admin: bool, pass: Pass) -> Result<MapDetail> {
        let db = self.db();
        let owner = open(&db, id, viewer, admin, &pass)?;
        detail(&db, id, viewer, admin || viewer == Some(owner))
    }

    /// The public version of any map, for admins comparing it with a waiting update.
    pub fn get_live(&self, id: i64) -> Result<MapDetail> {
        detail(&self.db(), id, None, false)
    }

    /// What a room needs to play a map, under the same visibility rules as
    /// `get` but without the admin override. Rooms use it for their own
    /// private maps too.
    pub fn map_meta(&self, id: i64, viewer: Option<i64>, pass: Pass) -> Result<RoomMap> {
        let db = self.db();
        open(&db, id, viewer, false, &pass)?;
        let mut stmt = db.prepare_cached(
            "SELECT m.id, m.name, a.name, m.description, m.created, m.code, \
             (SELECT COUNT(*) FROM map_votes v WHERE v.map_id = m.id AND v.value = 1), \
             (SELECT COUNT(*) FROM map_votes v WHERE v.map_id = m.id AND v.value = -1) \
             FROM maps m JOIN accounts a ON a.id = m.owner_id WHERE m.id = ?1",
        )?;
        Ok(stmt.query_row([id], |r| {
            Ok(RoomMap {
                id: r.get(0)?,
                name: r.get(1)?,
                author: r.get(2)?,
                description: r.get(3)?,
                created: r.get(4)?,
                code: r.get(5)?,
                up: r.get(6)?,
                down: r.get(7)?,
            })
        })?)
    }

    /// The best-rated public maps created at or after `since` (unix seconds),
    /// up to `limit`: highest vote score first, newer first on a tie. Only
    /// votes of accounts some days old count, and only maps with a score of at
    /// least [`ROTATION_MIN_SCORE`] qualify. The quick-play rotation adds them.
    pub fn rotation_picks(&self, since: i64, limit: usize) -> Result<Vec<RoomMap>> {
        let score = "(SELECT COALESCE(SUM(v.value), 0) FROM map_votes v JOIN accounts va ON va.id = v.account_id \
             WHERE v.map_id = m.id AND va.created <= ?3)";
        let db = self.db();
        let mut stmt = db.prepare_cached(&format!(
            "SELECT m.id, m.name, a.name, m.description, m.created, m.code, \
             (SELECT COUNT(*) FROM map_votes v WHERE v.map_id = m.id AND v.value = 1), \
             (SELECT COUNT(*) FROM map_votes v WHERE v.map_id = m.id AND v.value = -1) \
             FROM {MAP_FROM} WHERE {LISTED} AND m.created >= ?1 AND {score} >= {ROTATION_MIN_SCORE} \
             ORDER BY {score} DESC, m.created DESC, m.id DESC LIMIT ?2"
        ))?;
        let maps = stmt
            .query_map(params![since, limit as i64, now() - ROTATION_VOTER_AGE], |r| {
                Ok(RoomMap {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    author: r.get(2)?,
                    description: r.get(3)?,
                    created: r.get(4)?,
                    code: r.get(5)?,
                    up: r.get(6)?,
                    down: r.get(7)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<RoomMap>>>()?;
        Ok(maps)
    }

    /// Change a map its owner made; `code` of `None` keeps the latest one. A map
    /// that is public and approved stays up as it is, and a new name or code
    /// waits beside it for review. Otherwise the change takes effect at once,
    /// and a public map waits for review when its name, code or description
    /// changed or it has just been made public. Rejected maps stay rejected
    /// until they go public again. A replaced code is kept as a version, and a
    /// new public code clears the fastest times set on the old one. Returns the
    /// map as it is now.
    pub fn update(
        &self,
        owner: i64,
        id: i64,
        name: &str,
        code: Option<&str>,
        visibility: Visibility,
        description: &str,
    ) -> Result<MapSummary> {
        self.update_from(None, owner, id, name, code, visibility, description)
    }

    /// `update` for a change made from revision `seen`: `Conflict` when the map has moved on since, so a stale copy
    /// cannot write over a newer save unseen.
    #[allow(clippy::too_many_arguments)]
    pub fn update_from(
        &self,
        seen: Option<i64>,
        owner: i64,
        id: i64,
        name: &str,
        code: Option<&str>,
        visibility: Visibility,
        description: &str,
    ) -> Result<MapSummary> {
        let name = check_map_name(name)?;
        let description = check_description(description)?;
        let code = code.map(str::trim);
        if let Some(code) = code {
            check_code(code)?;
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        require_owner(&tx, id, owner)?;
        let (live_name, live_code, live_description, pending_name, pending_code, pending_description, saved, rev, reason, status, old_visibility) = tx.query_row(
            "SELECT name, code, description, pending_name, pending_code, pending_description, updated, rev, reject_reason, \
             status, visibility FROM maps WHERE id = ?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, i64>(6)?,
                    r.get::<_, i64>(7)?,
                    r.get::<_, String>(8)?,
                    Status::parse(&r.get::<_, String>(9)?),
                    Visibility::parse(&r.get::<_, String>(10)?),
                ))
            },
        )?;
        if seen.is_some_and(|seen| seen != rev) {
            return Err(Error::Conflict("This map was saved somewhere else since you opened it."));
        }
        let latest_name = pending_name.as_deref().unwrap_or(&live_name);
        let latest_code = pending_code.as_deref().unwrap_or(&live_code);
        let latest_description = pending_description.as_deref().unwrap_or(&live_description);
        // a code stored before codes were trimmed is the same code
        let code = code.filter(|&code| code != latest_code.trim()).unwrap_or(latest_code);
        let touched = name != latest_name || code != latest_code || description != latest_description;
        let before = code_bytes(&tx, owner)?;
        let library_before = library_bytes(&tx)?;
        if code != latest_code {
            keep_version(&tx, id, latest_code, saved)?;
        }
        let public = visibility == Visibility::Public;
        if public && old_visibility == Visibility::Public && status == Status::Approved {
            tx.execute(
                "UPDATE maps SET pending_name = ?1, pending_code = ?2, updated = ?3, pending_description = ?4, \
                 rev = rev + ?5, reject_reason = CASE WHEN ?5 THEN '' ELSE reject_reason END WHERE id = ?6",
                params![
                    (name != live_name).then_some(&name),
                    (code != live_code).then_some(code),
                    now(),
                    (description != live_description).then_some(&description),
                    touched,
                    id
                ],
            )?;
        } else {
            // rejected and not edited since (an edit clears the reason): switching the visibility is no new work
            let refused = status == Status::Rejected && !touched && !reason.is_empty();
            let waiting = status == Status::Pending && old_visibility == Visibility::Public;
            let status = if public && !refused {
                if touched || visibility != old_visibility { Status::Pending } else { status }
            } else if status == Status::Rejected {
                Status::Rejected
            } else {
                Status::Approved
            };
            if status == Status::Pending && !waiting {
                check_pending(&tx, owner)?;
            }
            if code != live_code {
                tx.execute("DELETE FROM records WHERE map_id = ?1", [id])?;
            }
            // the reason is kept only while the map stays rejected; a map made private gets a new key, so that no link
            // from before opens it when it is unlisted again
            tx.execute(
                &format!(
                    "UPDATE maps SET name = ?1, code = ?2, size = ?3, pending_name = NULL, pending_code = NULL, \
                     visibility = ?4, status = ?5, updated = ?6, description = ?7, pending_description = NULL, rev = rev + ?8, \
                     reject_reason = CASE WHEN ?5 = 'rejected' AND NOT ?8 THEN reject_reason ELSE '' END, \
                     share_key = CASE WHEN ?4 = 'private' AND visibility <> 'private' THEN {NEW_KEY} ELSE share_key END \
                     WHERE id = ?9"
                ),
                params![name, code, code.len() as i64, visibility.as_str(), status.as_str(), now(), description, touched, id],
            )?;
        }
        check_quota(&tx, owner, before)?;
        check_library(&tx, library_before)?;
        let map = summary(&tx, id)?;
        tx.commit()?;
        Ok(map)
    }

    /// Hard-delete one of the owner's maps with everything attached to it.
    pub fn delete_map(&self, owner: i64, id: i64) -> Result<()> {
        let db = self.db();
        require_owner(&db, id, owner)?;
        db.execute("DELETE FROM maps WHERE id = ?1", [id])?;
        Ok(())
    }

    /// Delete several of the owner's maps at once. Ids that are not theirs or
    /// are already gone are skipped. Returns the deleted ids.
    pub fn delete_maps(&self, owner: i64, ids: &[i64]) -> Result<Vec<i64>> {
        if ids.len() > MAX_MAPS_PER_ACCOUNT as usize {
            return Err(Error::Limit("Too many maps at once"));
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        let mut deleted = Vec::with_capacity(ids.len());
        {
            let mut stmt = tx.prepare("DELETE FROM maps WHERE id = ?1 AND owner_id = ?2")?;
            for &id in ids {
                if stmt.execute(params![id, owner])? > 0 {
                    deleted.push(id);
                }
            }
        }
        tx.commit()?;
        Ok(deleted)
    }

    /// Admin removal of any map; its owner is told why.
    pub fn remove_map(&self, id: i64, reason: &str, reported: bool) -> Result<()> {
        let reason = reason_text(reason)?;
        let mut db = self.db();
        let tx = db.transaction()?;
        let (owner, name) = tx
            .query_row("SELECT owner_id, COALESCE(pending_name, name) FROM maps WHERE id = ?1", [id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })
            .optional()?
            .ok_or(Error::NotFound)?;
        let reported = reported || map_reported(&tx, id)?;
        tx.execute("DELETE FROM maps WHERE id = ?1", [id])?;
        notify_decision(&tx, owner, &format!("Your map \"{name}\" was removed."), reason, reported)?;
        tx.commit()?;
        Ok(())
    }

    /// The owner's earlier codes of a map, newest first.
    pub fn versions(&self, owner: i64, id: i64) -> Result<Vec<MapVersion>> {
        let db = self.db();
        require_owner(&db, id, owner)?;
        let mut stmt = db.prepare("SELECT id, size, created FROM map_versions WHERE map_id = ?1 ORDER BY id DESC")?;
        let versions = stmt
            .query_map([id], |r| Ok(MapVersion { id: r.get(0)?, size: r.get(1)?, created: r.get(2)? }))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(versions)
    }

    /// One earlier code of the owner's map.
    pub fn version(&self, owner: i64, id: i64, version: i64) -> Result<(MapVersion, String)> {
        let db = self.db();
        require_owner(&db, id, owner)?;
        db.query_row(
            "SELECT id, size, created, code FROM map_versions WHERE map_id = ?1 AND id = ?2",
            params![id, version],
            |r| Ok((MapVersion { id: r.get(0)?, size: r.get(1)?, created: r.get(2)? }, r.get(3)?)),
        )
        .optional()?
        .ok_or(Error::NotFound)
    }

    /// Vote on a map the account may open and does not own: 1, -1, or 0 to
    /// take the vote back. One vote per account; a new vote replaces the old.
    pub fn vote(&self, account: i64, id: i64, value: i64, pass: Pass) -> Result<()> {
        if !(-1..=1).contains(&value) {
            return Err(Error::Invalid("Votes are 1, -1, or 0 to remove"));
        }
        let db = self.db();
        let owner = open(&db, id, Some(account), false, &pass)?;
        if owner == account {
            return Err(Error::Forbidden("You cannot vote on your own map"));
        }
        if value == 0 {
            db.execute("DELETE FROM map_votes WHERE map_id = ?1 AND account_id = ?2", params![id, account])?;
        } else {
            // `at` is the time of the latest vote, which the hot listing counts
            db.execute(
                "INSERT INTO map_votes (map_id, account_id, value, at) VALUES (?1, ?2, ?3, ?4) \
                 ON CONFLICT (map_id, account_id) DO UPDATE SET value = excluded.value, at = excluded.at",
                params![id, account, value, now()],
            )?;
        }
        Ok(())
    }

    /// Add or remove a favourite. Adding needs a map the account may open;
    /// removing works even after the map has become hidden.
    pub fn favourite(&self, account: i64, id: i64, on: bool, pass: Pass) -> Result<()> {
        let db = self.db();
        if !on {
            db.execute("DELETE FROM favourites WHERE account_id = ?1 AND map_id = ?2", params![account, id])?;
            return Ok(());
        }
        open(&db, id, Some(account), false, &pass)?;
        let already: bool = db.query_row(
            "SELECT EXISTS (SELECT 1 FROM favourites WHERE map_id = ?1 AND account_id = ?2)",
            params![id, account],
            |r| r.get(0),
        )?;
        if already {
            return Ok(());
        }
        let count: i64 =
            db.query_row("SELECT COUNT(*) FROM favourites WHERE account_id = ?1", [account], |r| r.get(0))?;
        if count >= MAX_FAVOURITES {
            return Err(Error::Limit("You have too many favourites"));
        }
        db.execute(
            "INSERT INTO favourites (account_id, map_id, created) VALUES (?1, ?2, ?3)",
            params![account, id, now()],
        )?;
        Ok(())
    }

    /// The account's favourites that it may still open, newest favourite first.
    pub fn favourites(&self, account: i64) -> Result<Vec<MapSummary>> {
        let db = self.db();
        let mut stmt = db.prepare_cached(&format!(
            "SELECT {SUMMARY} FROM {MAP_FROM} JOIN favourites f ON f.map_id = m.id \
             WHERE f.account_id = ?1 AND (m.owner_id = ?1 OR (m.status = 'approved' AND m.visibility <> 'private')) \
             ORDER BY f.created DESC, m.id DESC"
        ))?;
        Ok(stmt.query_map([account], summary_row)?.collect::<rusqlite::Result<Vec<MapSummary>>>()?)
    }

    /// The account's vote (-1, 0 or 1) and favourite flag on each of `ids`, for
    /// showing them in map lists. Maps the account never marked are left out.
    pub fn marks(&self, account: i64, ids: &[i64]) -> Result<HashMap<i64, (i64, bool)>> {
        let mut marks = HashMap::new();
        if ids.is_empty() {
            return Ok(marks);
        }
        // ids are integers, so listing them inline cannot inject SQL
        let list = ids.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
        let db = self.db();
        let mut votes = db.prepare(&format!("SELECT map_id, value FROM map_votes WHERE account_id = ?1 AND map_id IN ({list})"))?;
        for row in votes.query_map([account], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))? {
            let (id, vote) = row?;
            marks.entry(id).or_insert((0, false)).0 = vote;
        }
        let mut favs = db.prepare(&format!("SELECT map_id FROM favourites WHERE account_id = ?1 AND map_id IN ({list})"))?;
        for row in favs.query_map([account], |r| r.get::<_, i64>(0))? {
            marks.entry(row?).or_insert((0, false)).1 = true;
        }
        Ok(marks)
    }

    /// Count a play and log it for the hot listing. Only maps anyone may open
    /// count; for any other id this does nothing.
    pub fn record_play(&self, id: i64) -> Result<()> {
        let at = now();
        let mut db = self.db();
        let tx = db.transaction()?;
        let counted = tx.execute(
            "UPDATE maps SET plays = plays + 1 WHERE id = ?1 AND status = 'approved' AND visibility <> 'private'",
            [id],
        )?;
        if counted > 0 {
            tx.execute("DELETE FROM map_plays WHERE at <= ?1", [at - PLAY_LOG_KEEP])?;
            tx.execute("INSERT INTO map_plays (map_id, at) VALUES (?1, ?2)", params![id, at])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Admin staff pick or unpick, on any map. A map keeps the time it was
    /// first picked until it is unpicked.
    pub fn set_pick(&self, id: i64, on: bool) -> Result<()> {
        let n = self.db().execute(
            "UPDATE maps SET pick = CASE WHEN ?2 = 0 THEN 0 WHEN pick > 0 THEN pick ELSE ?3 END WHERE id = ?1",
            params![id, i64::from(on), now()],
        )?;
        if n == 0 { Err(Error::NotFound) } else { Ok(()) }
    }

    /// The makers with the most upvotes received and plays on their listed
    /// maps since `since`, best first, at most `limit`. Ties go to the lower
    /// account id.
    pub fn top_makers(&self, since: i64, limit: usize) -> Result<Vec<(String, i64)>> {
        let db = self.db();
        let mut stmt = db.prepare_cached(&format!(
            "SELECT a.name, COUNT(*) AS score FROM ( \
                 SELECT m.owner_id AS owner FROM map_votes v JOIN maps m ON m.id = v.map_id \
                 WHERE {LISTED} AND v.value = 1 AND v.at > ?1 \
                 UNION ALL \
                 SELECT m.owner_id FROM map_plays p JOIN maps m ON m.id = p.map_id \
                 WHERE {LISTED} AND p.at > ?1 \
             ) e JOIN accounts a ON a.id = e.owner \
             GROUP BY a.id ORDER BY score DESC, a.id ASC LIMIT ?2"
        ))?;
        let rows = stmt
            .query_map(params![since, limit as i64], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
            .collect::<rusqlite::Result<Vec<(String, i64)>>>()?;
        Ok(rows)
    }

    /// Start of the activity window the hot listing and top makers use.
    pub fn activity_since() -> i64 {
        now() - ACTIVITY_WINDOW
    }

    /// Admin decision on revision `rev` of a map: `Conflict` when it changed
    /// since. With an update waiting, the decision is about the update: approving
    /// puts it up, rejecting keeps the public version and moves the refused code
    /// into the history. A rejection needs a reason, which the author is told.
    pub fn moderate(&self, id: i64, rev: i64, verdict: Verdict) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let (owner, status, name, pending_name, pending_code, new_description, current, saved) = tx
            .query_row(
                "SELECT owner_id, status, name, pending_name, pending_code, pending_description IS NOT NULL, rev, updated \
                 FROM maps WHERE id = ?1",
                [id],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        Status::parse(&r.get::<_, String>(1)?),
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, bool>(5)?,
                        r.get::<_, i64>(6)?,
                        r.get::<_, i64>(7)?,
                    ))
                },
            )
            .optional()?
            .ok_or(Error::NotFound)?;
        if rev != current {
            return Err(Error::Conflict("The map changed since you looked at it. Check it again."));
        }
        let update = pending_name.is_some() || pending_code.is_some() || new_description;
        match verdict {
            Verdict::Approve => {
                if pending_code.is_some() {
                    tx.execute("DELETE FROM records WHERE map_id = ?1", [id])?;
                }
                tx.execute(
                    "UPDATE maps SET name = COALESCE(pending_name, name), code = COALESCE(pending_code, code), \
                     size = LENGTH(CAST(COALESCE(pending_code, code) AS BLOB)), pending_name = NULL, pending_code = NULL, \
                     description = COALESCE(pending_description, description), pending_description = NULL, \
                     status = 'approved', reject_reason = '', rev = rev + 1 WHERE id = ?1",
                    [id],
                )?;
            }
            Verdict::Reject { reason, reported } => {
                let reason = reason_text(&reason)?;
                let reported = reported || map_reported(&tx, id)?;
                let name = pending_name.unwrap_or(name);
                let what = if update {
                    if let Some(code) = &pending_code {
                        keep_version(&tx, id, code, saved)?;
                    }
                    tx.execute(
                        "UPDATE maps SET pending_name = NULL, pending_code = NULL, pending_description = NULL, \
                         reject_reason = ?2, rev = rev + 1 WHERE id = ?1",
                        params![id, reason],
                    )?;
                    format!("The update to your map \"{name}\" was not approved. The version already public stays up.")
                } else {
                    tx.execute(
                        "UPDATE maps SET status = 'rejected', reject_reason = ?2, rev = rev + 1 WHERE id = ?1",
                        params![id, reason],
                    )?;
                    if status == Status::Pending {
                        format!("Your map \"{name}\" was not approved for the public library.")
                    } else {
                        format!("Your map \"{name}\" was removed from the library. Only you can open it now.")
                    }
                };
                notify_decision(&tx, owner, &what, reason, reported)?;
            }
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{raw_account, store};

    fn valid_code() -> String {
        neobox_sim::MapData::default().to_code()
    }

    /// A different code for the same map, so that saving it counts as a change: the decoder skips blanks inside a code.
    fn padded(blanks: usize) -> String {
        let code = valid_code();
        format!("{}{}{}", &code[..1], " ".repeat(blanks), &code[1..])
    }

    fn edited_code() -> String {
        padded(1)
    }

    /// The admin's decision on the map as it is now.
    fn decide(s: &Store, id: i64, verdict: Verdict) -> Result<()> {
        let rev = s.get(id, None, true, Pass::Id)?.map.rev;
        s.moderate(id, rev, verdict)
    }

    fn reject(reason: &str) -> Verdict {
        Verdict::Reject { reason: reason.into(), reported: false }
    }

    fn live_public(s: &Store, owner: i64, name: &str) -> i64 {
        let id = s.upload(owner, name, &valid_code(), Visibility::Public, "").unwrap();
        decide(s, id, Verdict::Approve).unwrap();
        id
    }

    fn told(s: &Store, account: i64) -> Vec<String> {
        s.list_notifications(account).unwrap().into_iter().map(|n| n.body).collect()
    }

    fn status_of(s: &Store, id: i64) -> Status {
        s.get(id, None, true, Pass::Id).unwrap().map.status
    }

    fn score(s: &Store, id: i64) -> i64 {
        s.get(id, None, true, Pass::Id).unwrap().map.score
    }

    #[test]
    fn upload_checks_name_code_and_owner() {
        let s = store();
        let o = raw_account(&s, "Owner");
        assert!(matches!(s.upload(o, "  ", &valid_code(), Visibility::Unlisted, ""), Err(Error::Invalid(_))));
        let long = "n".repeat(MAX_MAP_NAME_CHARS + 1);
        assert!(matches!(s.upload(o, &long, &valid_code(), Visibility::Unlisted, ""), Err(Error::Invalid(_))));
        assert!(matches!(s.upload(o, "bad\u{7}name", &valid_code(), Visibility::Unlisted, ""), Err(Error::Invalid(_))));
        s.upload(o, &"n".repeat(MAX_MAP_NAME_CHARS), &valid_code(), Visibility::Unlisted, "").unwrap();
        assert!(matches!(s.upload(o, "x", "", Visibility::Unlisted, ""), Err(Error::Invalid(_))));
        assert!(matches!(
            s.upload(o, "x", &"c".repeat(MAX_CODE_BYTES + 1), Visibility::Unlisted, ""),
            Err(Error::Invalid(_))
        ));
        let code = valid_code();
        let padded = format!("{code}{}", " ".repeat(MAX_CODE_BYTES - code.len()));
        s.upload(o, "x", &padded, Visibility::Unlisted, "").unwrap();
        assert!(matches!(s.upload(999, "x", &valid_code(), Visibility::Unlisted, ""), Err(Error::NotFound)));
    }

    #[test]
    fn descriptions_are_short_single_line_and_editable() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let long = "d".repeat(MAX_DESCRIPTION_CHARS + 1);
        assert!(matches!(s.upload(o, "x", &valid_code(), Visibility::Unlisted, &long), Err(Error::Invalid(_))));
        assert!(matches!(s.upload(o, "x", &valid_code(), Visibility::Unlisted, "two\nlines"), Err(Error::Invalid(_))));
        let m = s.upload(o, "x", &valid_code(), Visibility::Unlisted, "  a race  ").unwrap();
        assert_eq!(s.get(m, Some(o), false, Pass::Id).unwrap().map.description, "a race", "trimmed and kept");
        s.update(o, m, "x", None, Visibility::Unlisted, "a new description").unwrap();
        assert_eq!(s.get(m, Some(o), false, Pass::Id).unwrap().map.description, "a new description");
        assert!(matches!(s.update(o, m, "x", None, Visibility::Unlisted, &long), Err(Error::Invalid(_))));
        assert_eq!(s.get(m, Some(o), false, Pass::Id).unwrap().map.description, "a new description", "a failed edit changes nothing");
    }

    #[test]
    fn rotation_picks_are_recent_well_rated_public_maps() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let voters: Vec<i64> = (0..3).map(|i| raw_account(&s, &format!("V{i}"))).collect();
        let vote = |id: i64, n: usize, value: i64| {
            for v in &voters[..n] {
                s.vote(*v, id, value, Pass::Room).unwrap();
            }
        };
        let best = live_public(&s, o, "Best");
        vote(best, 3, 1);
        let good = live_public(&s, o, "Good");
        vote(good, 2, 1);
        let one_vote = live_public(&s, o, "One vote");
        vote(one_vote, 1, 1);
        let disliked = live_public(&s, o, "Disliked");
        vote(disliked, 2, -1);
        live_public(&s, o, "Unrated");
        let old = live_public(&s, o, "Old");
        vote(old, 3, 1);
        s.db().execute("UPDATE maps SET created = 10 WHERE id = ?1", [old]).unwrap();
        let unlisted = s.upload(o, "Unlisted", &valid_code(), Visibility::Unlisted, "").unwrap();
        vote(unlisted, 3, 1);
        // votes of accounts made just now do not count
        let fresh = live_public(&s, o, "Fresh voters");
        for i in 0..3 {
            let id = raw_account(&s, &format!("New{i}"));
            s.db().execute("UPDATE accounts SET created = ?1 WHERE id = ?2", params![now(), id]).unwrap();
            s.vote(id, fresh, 1, Pass::Id).unwrap();
        }

        let picks: Vec<i64> = s.rotation_picks(100, 4).unwrap().iter().map(|m| m.id).collect();
        assert_eq!(picks, [best, good], "best first; no old, unlisted, unrated, disliked or one-vote maps");
        assert_eq!(s.rotation_picks(100, 1).unwrap().len(), 1, "limit");
        let picks = s.rotation_picks(100, 4).unwrap();
        assert_eq!((picks[0].name.as_str(), picks[0].author.as_str(), picks[0].code.as_str(), picks[0].up), ("Best", "Owner", valid_code().as_str(), 3));
    }

    #[test]
    fn public_maps_start_pending_and_others_are_live() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let p = s.upload(o, "Pub", &valid_code(), Visibility::Public, "").unwrap();
        let u = s.upload(o, "Unl", &valid_code(), Visibility::Unlisted, "").unwrap();
        let v = s.upload(o, "Priv", &valid_code(), Visibility::Private, "").unwrap();
        assert_eq!(status_of(&s, p), Status::Pending);
        assert_eq!(status_of(&s, u), Status::Approved);
        assert_eq!(status_of(&s, v), Status::Approved);
    }

    #[test]
    fn visibility_decides_who_can_open_a_map() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let other = raw_account(&s, "Other");
        let pending = s.upload(o, "Pending", &valid_code(), Visibility::Public, "").unwrap();
        let unlisted = s.upload(o, "Link", &valid_code(), Visibility::Unlisted, "").unwrap();
        let private = s.upload(o, "Mine", &valid_code(), Visibility::Private, "").unwrap();
        let public = live_public(&s, o, "Live");
        let rejected = s.upload(o, "Bad", &valid_code(), Visibility::Public, "").unwrap();
        decide(&s, rejected, reject("Off-topic")).unwrap();

        for hidden in [pending, private, rejected, unlisted] {
            assert!(matches!(s.get(hidden, Some(other), false, Pass::Id), Err(Error::NotFound)), "{hidden}");
            assert!(matches!(s.get(hidden, None, false, Pass::Id), Err(Error::NotFound)), "{hidden}");
        }
        for id in [pending, unlisted, private, public, rejected] {
            assert!(s.get(id, Some(o), false, Pass::Id).is_ok(), "owner sees {id}");
        }
        assert!(s.get(private, None, true, Pass::Id).is_ok());
        assert!(s.get(pending, None, true, Pass::Id).is_ok());
        assert!(s.get(public, Some(other), false, Pass::Id).is_ok());
        assert!(matches!(s.get(999, None, true, Pass::Id), Err(Error::NotFound)));
    }

    #[test]
    fn get_returns_the_code_and_the_viewers_vote() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let fan = raw_account(&s, "Fan");
        let m = live_public(&s, o, "Map");
        s.vote(fan, m, -1, Pass::Id).unwrap();
        s.favourite(fan, m, true, Pass::Id).unwrap();
        let d = s.get(m, Some(fan), false, Pass::Id).unwrap();
        assert_eq!(d.code, valid_code());
        assert_eq!(d.vote, -1);
        assert!(d.favourite);
        assert_eq!(d.map.score, -1);
        let anon = s.get(m, None, false, Pass::Id).unwrap();
        assert_eq!((anon.vote, anon.favourite), (0, false));
    }

    #[test]
    fn map_meta_follows_the_viewing_rules_and_counts_votes() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let other = raw_account(&s, "Other");
        let fan = raw_account(&s, "Fan");
        let fan2 = raw_account(&s, "Fan2");
        let public = s.upload(o, "Live", &valid_code(), Visibility::Public, "Nice").unwrap();
        decide(&s, public, Verdict::Approve).unwrap();
        s.vote(fan, public, 1, Pass::Id).unwrap();
        s.vote(fan2, public, -1, Pass::Id).unwrap();
        let meta = s.map_meta(public, None, Pass::Id).unwrap();
        assert_eq!((meta.name.as_str(), meta.author.as_str()), ("Live", "Owner"));
        assert_eq!((meta.description.as_str(), meta.code.as_str()), ("Nice", valid_code().as_str()));
        assert_eq!((meta.up, meta.down), (1, 1));

        let private = s.upload(o, "Mine", &valid_code(), Visibility::Private, "").unwrap();
        assert_eq!(s.map_meta(private, Some(o), Pass::Id).unwrap().code, valid_code());
        assert!(matches!(s.map_meta(private, Some(other), Pass::Id), Err(Error::NotFound)));
        assert!(matches!(s.map_meta(private, None, Pass::Id), Err(Error::NotFound)));
        let pending = s.upload(o, "Waiting", &valid_code(), Visibility::Public, "").unwrap();
        assert!(matches!(s.map_meta(pending, Some(other), Pass::Id), Err(Error::NotFound)));
        assert!(s.map_meta(pending, Some(o), Pass::Id).is_ok());
        // unlike `get`, an admin override does not exist here
        assert!(matches!(s.map_meta(999, None, Pass::Id), Err(Error::NotFound)));
    }

    #[test]
    fn listing_shows_only_public_approved_maps() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let live = live_public(&s, o, "Live");
        s.upload(o, "Pending", &valid_code(), Visibility::Public, "").unwrap();
        s.upload(o, "Unlisted", &valid_code(), Visibility::Unlisted, "").unwrap();
        s.upload(o, "Private", &valid_code(), Visibility::Private, "").unwrap();
        let listing = s.list(Sort::New, "", 0, 20).unwrap();
        assert_eq!(listing.total, 1);
        assert_eq!(listing.maps[0].id, live);
    }

    #[test]
    fn admin_listing_shows_every_map_newest_first() {
        let s = store();
        let ann = raw_account(&s, "Ann");
        let a = s.upload(ann, "Pending", &valid_code(), Visibility::Public, "").unwrap();
        let b = s.upload(ann, "Private", &valid_code(), Visibility::Private, "").unwrap();
        let c = s.upload(ann, "Rejected", &valid_code(), Visibility::Public, "").unwrap();
        decide(&s, c, reject("Off-topic")).unwrap();
        let bo = raw_account(&s, "Bo");
        let d = s.upload(bo, "Other", &valid_code(), Visibility::Unlisted, "").unwrap();
        let all = s.admin_list("", 0, 50).unwrap();
        assert_eq!(all.total, 4);
        assert_eq!(all.maps.iter().map(|m| m.id).collect::<Vec<_>>(), vec![d, c, b, a]);
        assert_eq!(all.maps.iter().find(|m| m.id == c).unwrap().status, Status::Rejected);
        let ids = |q: &str| -> Vec<i64> { s.admin_list(q, 0, 50).unwrap().maps.iter().map(|m| m.id).collect() };
        assert_eq!(ids("rejected"), vec![c]);
        assert_eq!(s.admin_list("ann", 0, 50).unwrap().total, 3, "author names are searched");
        assert_eq!(s.admin_list("", 1, 2).unwrap().maps.iter().map(|m| m.id).collect::<Vec<_>>(), vec![b, a]);
        assert!(matches!(s.admin_list(&"x".repeat(41), 0, 10), Err(Error::Invalid(_))));
    }

    #[test]
    fn search_matches_map_and_author_names_literally() {
        let s = store();
        let ann = raw_account(&s, "Ann");
        let bo = raw_account(&s, "Bo");
        live_public(&s, ann, "a_b");
        live_public(&s, ann, "axb");
        live_public(&s, bo, "Plain");
        let names = |q: &str| -> Vec<String> {
            s.list(Sort::New, q, 0, 50).unwrap().maps.into_iter().map(|m| m.name).collect()
        };
        assert_eq!(names("_"), vec!["a_b"]);
        assert!(names("%").is_empty());
        assert_eq!(names("plain"), vec!["Plain"]);
        assert_eq!(names("bo"), vec!["Plain"], "author names are searched");
        assert_eq!(names("ann").len(), 2);
        assert!(matches!(s.list(Sort::New, &"x".repeat(41), 0, 10), Err(Error::Invalid(_))));
    }

    #[test]
    fn sorts_and_pages() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let fan = raw_account(&s, "Fan");
        let fan2 = raw_account(&s, "Fan2");
        let a = live_public(&s, o, "A");
        let b = live_public(&s, o, "B");
        let c = live_public(&s, o, "C");
        s.vote(fan, b, 1, Pass::Id).unwrap();
        s.vote(fan2, b, 1, Pass::Id).unwrap();
        s.vote(fan, c, -1, Pass::Id).unwrap();
        s.record_play(c).unwrap();
        s.record_play(c).unwrap();
        s.record_play(a).unwrap();
        let ids = |sort: Sort| -> Vec<i64> {
            s.list(sort, "", 0, 50).unwrap().maps.iter().map(|m| m.id).collect()
        };
        assert_eq!(ids(Sort::New), vec![c, b, a]);
        assert_eq!(ids(Sort::Top), vec![b, a, c]);
        assert_eq!(ids(Sort::Plays), vec![c, a, b]);

        let page = s.list(Sort::New, "", 1, 2).unwrap();
        assert_eq!(page.total, 3);
        assert_eq!(page.maps.iter().map(|m| m.id).collect::<Vec<_>>(), vec![a]);
        assert_eq!(s.list(Sort::New, "", 0, 0).unwrap().maps.len(), 1, "page size is at least 1");
        assert_eq!(s.list(Sort::New, "", 0, 500).unwrap().maps.len(), 3, "page size is at most 50");
    }

    #[test]
    fn hot_counts_recent_votes_and_plays_only() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let fan = raw_account(&s, "Fan");
        let fan2 = raw_account(&s, "Fan2");
        let fan3 = raw_account(&s, "Fan3");
        let quiet = live_public(&s, o, "Quiet");
        let voted = live_public(&s, o, "Voted");
        let stale = live_public(&s, o, "Stale");
        let played = live_public(&s, o, "Played");
        s.vote(fan, voted, 1, Pass::Id).unwrap();
        s.vote(fan2, voted, -1, Pass::Id).unwrap();
        s.vote(fan3, stale, 1, Pass::Id).unwrap();
        for _ in 0..3 {
            s.record_play(played).unwrap();
        }
        let old = now() - 8 * DAY;
        s.db()
            .execute("UPDATE map_votes SET at = ?1 WHERE map_id = ?2 AND account_id = ?3", params![old, stale, fan3])
            .unwrap();
        for _ in 0..5 {
            s.db()
                .execute("INSERT INTO map_plays (map_id, at) VALUES (?1, ?2)", params![stale, old])
                .unwrap();
        }
        let ids = s.list(Sort::Hot, "", 0, 50).unwrap().maps.iter().map(|m| m.id).collect::<Vec<_>>();
        assert_eq!(ids, vec![played, voted, stale, quiet], "stale votes and plays do not count; ties go to the newer map");
    }

    #[test]
    fn plays_are_logged_and_old_log_rows_are_pruned() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let m = live_public(&s, o, "Map");
        let old = now() - PLAY_LOG_KEEP - DAY;
        s.db().execute("INSERT INTO map_plays (map_id, at) VALUES (?1, ?2)", params![m, old]).unwrap();
        s.record_play(m).unwrap();
        let rows: i64 = s.db().query_row("SELECT COUNT(*) FROM map_plays", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 1, "the play is logged and the old row is gone");
        assert_eq!(s.get(m, None, true, Pass::Id).unwrap().map.plays, 1);
        s.record_play(999).unwrap();
        let rows: i64 = s.db().query_row("SELECT COUNT(*) FROM map_plays", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 1, "plays that do not count are not logged");
    }

    #[test]
    fn picks_list_newest_pick_first_and_only_listed_maps() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let a = live_public(&s, o, "A");
        let b = live_public(&s, o, "B");
        let pending = s.upload(o, "P", &valid_code(), Visibility::Public, "").unwrap();
        s.set_pick(a, true).unwrap();
        s.set_pick(b, true).unwrap();
        s.set_pick(pending, true).unwrap();
        s.db().execute("UPDATE maps SET pick = 100 WHERE id = ?1", [a]).unwrap();
        s.db().execute("UPDATE maps SET pick = 200 WHERE id = ?1", [b]).unwrap();
        let picks = |s: &Store| s.list(Sort::Picks, "", 0, 50).unwrap().maps.iter().map(|m| m.id).collect::<Vec<_>>();
        assert_eq!(picks(&s), vec![b, a], "pending picks wait for approval");
        assert_eq!(s.get(b, None, false, Pass::Id).unwrap().map.pick, 200);

        s.set_pick(a, true).unwrap();
        assert_eq!(s.get(a, None, false, Pass::Id).unwrap().map.pick, 100, "a re-pick keeps the first pick time");
        s.set_pick(a, false).unwrap();
        assert_eq!(picks(&s), vec![b]);
        assert_eq!(s.get(a, None, false, Pass::Id).unwrap().map.pick, 0);
        assert!(matches!(s.set_pick(999, true), Err(Error::NotFound)));
    }

    #[test]
    fn top_makers_rank_recent_upvotes_and_plays() {
        let s = store();
        let ann = raw_account(&s, "Ann");
        let bo = raw_account(&s, "Bo");
        let cy = raw_account(&s, "Cy");
        let fan = raw_account(&s, "Fan");
        let fan2 = raw_account(&s, "Fan2");
        let a = live_public(&s, ann, "A");
        let b = live_public(&s, bo, "B");
        let c = live_public(&s, cy, "C");
        s.vote(fan, a, 1, Pass::Id).unwrap();
        s.vote(fan2, a, 1, Pass::Id).unwrap();
        s.record_play(a).unwrap();
        s.record_play(a).unwrap();
        s.vote(fan, b, 1, Pass::Id).unwrap();
        let old = now() - 8 * DAY;
        s.db().execute("INSERT INTO map_plays (map_id, at) VALUES (?1, ?2)", params![b, old]).unwrap();
        s.db().execute("UPDATE map_votes SET at = ?1 WHERE map_id = ?2 AND account_id = ?3", params![old, a, fan2]).unwrap();
        s.vote(fan2, c, 1, Pass::Id).unwrap();
        let since = now() - ACTIVITY_WINDOW;
        assert_eq!(s.top_makers(since, 5).unwrap(), vec![("Ann".to_owned(), 3), ("Bo".to_owned(), 1), ("Cy".to_owned(), 1)]);
        assert_eq!(s.top_makers(since, 1).unwrap(), vec![("Ann".to_owned(), 3)]);
        assert_eq!(Store::activity_since(), now() - ACTIVITY_WINDOW);
    }

    #[test]
    fn mine_lists_every_visibility_of_the_owners_maps() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let other = raw_account(&s, "Other");
        s.upload(o, "A", &valid_code(), Visibility::Public, "").unwrap();
        s.upload(o, "B", &valid_code(), Visibility::Private, "").unwrap();
        s.upload(other, "C", &valid_code(), Visibility::Unlisted, "").unwrap();
        assert_eq!(s.mine(o).unwrap().len(), 2);
    }

    #[test]
    fn a_public_map_stays_up_while_its_update_waits() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let fan = raw_account(&s, "Fan");
        let m = live_public(&s, o, "Map");
        s.record_time(fan, m, &crate::code_digest(&valid_code()), 100).unwrap();
        let updated = s.update(o, m, "Renamed", Some(edited_code().as_str()), Visibility::Public, "").unwrap();
        assert_eq!((updated.status, updated.update(), updated.latest_name()), (Status::Approved, Some(Update::Pending), "Renamed"));
        for public in [s.get(m, Some(fan), false, Pass::Id).unwrap(), s.get_live(m).unwrap()] {
            assert_eq!((public.map.name.as_str(), public.code.as_str()), ("Map", valid_code().as_str()));
        }
        assert_eq!(s.map_meta(m, Some(o), Pass::Id).unwrap().code, valid_code(), "rooms play the public version");
        assert_eq!(s.get(m, Some(o), false, Pass::Id).unwrap().code, edited_code(), "the owner sees the newer one");
        assert_eq!(s.list(Sort::New, "", 0, 10).unwrap().maps[0].name, "Map");
        assert_eq!(s.records(m, None, false, Pass::Id).unwrap().len(), 1, "the public code is unchanged");
        assert_eq!(s.pending().unwrap().iter().map(|p| p.id).collect::<Vec<_>>(), [m]);
        assert_eq!(s.admin_counts().unwrap().pending_maps, 1);

        // a save after the admin looked must not be approved unseen
        let seen = updated.rev;
        let newer = padded(2);
        s.update(o, m, "Renamed", Some(newer.as_str()), Visibility::Public, "").unwrap();
        assert!(matches!(s.moderate(m, seen, Verdict::Approve), Err(Error::Conflict(_))));
        assert_eq!(s.get(m, None, false, Pass::Id).unwrap().code, valid_code());

        decide(&s, m, Verdict::Approve).unwrap();
        let live = s.get(m, None, false, Pass::Id).unwrap();
        assert_eq!((live.map.name.as_str(), live.code.as_str(), live.map.update()), ("Renamed", newer.as_str(), None));
        assert_eq!(live.map.size, newer.len() as i64);
        assert!(s.records(m, None, false, Pass::Id).unwrap().is_empty(), "times on the old code are gone");
        assert!(s.pending().unwrap().is_empty());
        assert!(told(&s, o).is_empty(), "approvals send nothing");
    }

    #[test]
    fn a_refused_update_leaves_the_public_version_and_keeps_the_work() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let m = live_public(&s, o, "Map");
        s.update(o, m, "Map", Some(edited_code().as_str()), Visibility::Public, "").unwrap();
        let seen = s.get(m, None, true, Pass::Id).unwrap().map.rev;
        decide(&s, m, reject("Blocks the goal")).unwrap();
        let mine = s.get(m, Some(o), false, Pass::Id).unwrap();
        assert_eq!((mine.map.status, mine.map.update()), (Status::Approved, Some(Update::Rejected)));
        assert_eq!((mine.code.as_str(), mine.map.reject_reason.as_str()), (valid_code().as_str(), "Blocks the goal"));
        assert_eq!(
            told(&s, o),
            ["The update to your map \"Map\" was not approved. The version already public stays up. Reason: Blocks the goal. \
              This followed our own check. To appeal, write to neobox@aggressivecombo.com; you can also go to court."]
        );
        let history = s.versions(o, m).unwrap();
        assert_eq!(s.version(o, m, history[0].id).unwrap().1, edited_code());
        assert!(matches!(s.moderate(m, seen, reject("again")), Err(Error::Conflict(_))), "a second click must not take the map down");

        s.update(o, m, "Map", None, Visibility::Public, "").unwrap();
        assert_eq!(s.get(m, Some(o), false, Pass::Id).unwrap().map.update(), Some(Update::Rejected), "saving it unchanged says nothing new");
        s.update(o, m, "Map", Some(edited_code().as_str()), Visibility::Public, "").unwrap();
        let mine = s.get(m, Some(o), false, Pass::Id).unwrap().map;
        assert_eq!((mine.update(), mine.reject_reason.as_str()), (Some(Update::Pending), ""));
        // putting the public code back withdraws the update
        let back = s.update(o, m, "Map", Some(valid_code().as_str()), Visibility::Public, "").unwrap();
        assert_eq!((back.status, back.update()), (Status::Approved, None));
        assert!(s.pending().unwrap().is_empty());
    }

    #[test]
    fn a_waiting_update_takes_effect_when_the_map_stops_being_public() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let m = live_public(&s, o, "Map");
        s.update(o, m, "Map", Some(edited_code().as_str()), Visibility::Public, "").unwrap();
        let hidden = s.update(o, m, "Map", None, Visibility::Unlisted, "").unwrap();
        assert_eq!((hidden.status, hidden.update()), (Status::Approved, None));
        assert_eq!(s.get(m, None, false, Pass::Key(hidden.share_key.unwrap())).unwrap().code, edited_code());
        assert!(s.pending().unwrap().is_empty());
        s.update(o, m, "Map", None, Visibility::Public, "").unwrap();
        assert_eq!(status_of(&s, m), Status::Pending, "going public again is a review");
    }

    #[test]
    fn a_public_map_shows_a_new_description_only_once_approved() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let m = live_public(&s, o, "Map");
        let same = s.update(o, m, "Map", Some(valid_code().as_str()), Visibility::Public, "").unwrap();
        assert_eq!((same.status, same.update()), (Status::Approved, None));
        let seen = same.rev;
        let new = s.update(o, m, "Map", None, Visibility::Public, "a new blurb").unwrap();
        assert_eq!((new.update(), new.description.as_str(), new.latest_description()), (Some(Update::Pending), "", "a new blurb"));
        assert_eq!(s.pending().unwrap().iter().map(|p| p.id).collect::<Vec<_>>(), [m]);
        assert!(matches!(s.moderate(m, seen, Verdict::Approve), Err(Error::Conflict(_))), "not approved unseen");
        decide(&s, m, Verdict::Approve).unwrap();
        let live = s.get(m, None, false, Pass::Id).unwrap().map;
        assert_eq!((live.description.as_str(), live.update()), ("a new blurb", None));

        s.update(o, m, "Map", None, Visibility::Public, "worse").unwrap();
        decide(&s, m, reject("Rude")).unwrap();
        let kept = s.get(m, Some(o), false, Pass::Id).unwrap().map;
        assert_eq!((kept.latest_description(), kept.update()), ("a new blurb", Some(Update::Rejected)));
    }

    #[test]
    fn an_account_cannot_fill_the_disk_with_codes() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let big = padded(MAX_CODE_BYTES - valid_code().len());
        let ids: Vec<i64> = (0..MAX_ACCOUNT_CODE_BYTES as usize / MAX_CODE_BYTES)
            .map(|i| s.upload(o, &format!("Map {i}"), &big, Visibility::Private, "").unwrap())
            .collect();
        let one_more = || s.upload(o, "One more", &valid_code(), Visibility::Private, "");
        assert!(matches!(one_more(), Err(Error::Limit(_))));
        s.update(o, ids[0], "Renamed", None, Visibility::Private, "").unwrap();
        let saved = s.update(o, ids[0], "Renamed", Some(&valid_code()), Visibility::Private, "");
        assert!(matches!(saved, Err(Error::Limit(_))), "the replaced code would be kept beside the new one");
        assert_eq!(s.get(ids[0], Some(o), false, Pass::Id).unwrap().code.len(), MAX_CODE_BYTES, "a refused save changes nothing");
        s.delete_map(o, ids[1]).unwrap();
        one_more().unwrap();
    }

    #[test]
    fn a_change_made_from_an_older_revision_is_refused() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let m = s.upload(o, "Map", &valid_code(), Visibility::Private, "").unwrap();
        let newer = s.update_from(Some(0), o, m, "Map", Some(edited_code().as_str()), Visibility::Private, "").unwrap();
        let stale = s.update_from(Some(0), o, m, "Map", Some(valid_code().as_str()), Visibility::Private, "");
        assert!(matches!(stale, Err(Error::Conflict(_))));
        assert_eq!(s.get(m, Some(o), false, Pass::Id).unwrap().code, edited_code(), "the newer save stays");
        s.update_from(Some(newer.rev), o, m, "Map", Some(valid_code().as_str()), Visibility::Private, "").unwrap();
    }

    #[test]
    fn a_new_code_clears_the_fastest_times() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let m = s.upload(o, "Race", &valid_code(), Visibility::Unlisted, "").unwrap();
        s.record_time(o, m, &crate::code_digest(&valid_code()), 100).unwrap();
        s.update(o, m, "Renamed", None, Visibility::Unlisted, "a race").unwrap();
        assert_eq!(s.records(m, Some(o), false, Pass::Id).unwrap().len(), 1);
        s.update(o, m, "Renamed", Some(edited_code().as_str()), Visibility::Unlisted, "").unwrap();
        assert!(s.records(m, Some(o), false, Pass::Id).unwrap().is_empty());
    }

    #[test]
    fn versions_keep_the_newest_ten_within_four_megabytes() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let other = raw_account(&s, "Other");
        let m = s.upload(o, "Map", &padded(0), Visibility::Private, "").unwrap();
        for i in 1..=12 {
            s.update(o, m, "Map", Some(padded(i).as_str()), Visibility::Private, "").unwrap();
        }
        let history = s.versions(o, m).unwrap();
        assert_eq!(history.len() as i64, MAX_MAP_VERSIONS);
        let codes: Vec<String> = history.iter().map(|v| s.version(o, m, v.id).unwrap().1).collect();
        assert_eq!(codes, (2..=11).rev().map(padded).collect::<Vec<_>>(), "newest first; the current code is not a version");

        // 1.5 MB codes: two fit in 4 MB, a third does not
        let big = |i: usize| padded(1_500_000 + i);
        for i in 0..4 {
            s.update(o, m, "Map", Some(big(i).as_str()), Visibility::Private, "").unwrap();
        }
        let history = s.versions(o, m).unwrap();
        assert_eq!(history.iter().map(|v| v.size).collect::<Vec<_>>(), [big(2).len() as i64, big(1).len() as i64]);

        assert!(matches!(s.versions(other, m), Err(Error::NotFound)));
        assert!(matches!(s.version(other, m, history[0].id), Err(Error::NotFound)));
        let theirs = s.upload(other, "Theirs", &valid_code(), Visibility::Private, "").unwrap();
        assert!(matches!(s.version(other, theirs, history[0].id), Err(Error::NotFound)), "another map's version");
        s.delete_map(o, m).unwrap();
        let left: i64 = s.db().query_row("SELECT COUNT(*) FROM map_versions", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn admin_removals_and_rejections_tell_the_owner_why() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let fan = raw_account(&s, "Fan");
        let waiting = s.upload(o, "New", &valid_code(), Visibility::Public, "").unwrap();
        let listed = live_public(&s, o, "Listed");
        let gone = live_public(&s, o, "Gone");
        s.db()
            .execute(
                "INSERT INTO reports (kind, status, reason, reporter_name, reporter_ip, room_code, room_name, map_id, \
                 map_name, chat, created) VALUES ('map', 'open', 'x', 'g', '', '', '', ?1, 'Gone', '[]', 0)",
                [gone],
            )
            .unwrap();
        assert!(matches!(s.remove_map(gone, "", false), Err(Error::Invalid(_))));
        decide(&s, waiting, reject("Empty")).unwrap();
        decide(&s, listed, reject("Rude text")).unwrap();
        s.remove_map(gone, "Copied map!", false).unwrap();
        let appeal = "To appeal, write to neobox@aggressivecombo.com; you can also go to court.";
        assert_eq!(
            told(&s, o),
            [
                format!("Your map \"Gone\" was removed. Reason: Copied map! This followed a report. {appeal}"),
                format!("Your map \"Listed\" was removed from the library. Only you can open it now. Reason: Rude text. This followed our own check. {appeal}"),
                format!("Your map \"New\" was not approved for the public library. Reason: Empty. This followed our own check. {appeal}"),
            ]
        );
        assert!(told(&s, fan).is_empty());
        assert!(matches!(s.remove_map(gone, "again", false), Err(Error::NotFound)));
    }

    #[test]
    fn bulk_delete_takes_only_your_own_maps() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let other = raw_account(&s, "Other");
        let a = s.upload(o, "A", &valid_code(), Visibility::Private, "").unwrap();
        let b = s.upload(o, "B", &valid_code(), Visibility::Private, "").unwrap();
        let theirs = s.upload(other, "C", &valid_code(), Visibility::Unlisted, "").unwrap();
        assert_eq!(s.delete_maps(o, &[a, theirs, 999, a, b]).unwrap(), [a, b]);
        assert!(s.mine(o).unwrap().is_empty());
        assert!(s.get(theirs, Some(other), false, Pass::Id).is_ok());
        assert!(matches!(s.delete_maps(o, &vec![theirs; 101]), Err(Error::Limit(_))));
    }

    #[test]
    fn codes_are_stored_without_the_blanks_around_them() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let m = s.upload(o, "Map", &format!("  {}\n", valid_code()), Visibility::Private, "").unwrap();
        assert_eq!(s.get(m, Some(o), false, Pass::Id).unwrap().code, valid_code());
        s.update(o, m, "Map", Some(format!("{}  ", valid_code()).as_str()), Visibility::Private, "").unwrap();
        assert!(s.versions(o, m).unwrap().is_empty(), "the same code with blanks is no new version");
    }

    #[test]
    fn invisible_characters_are_dropped_from_names_and_descriptions() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let m = s.upload(o, "Ma\u{202e}p\u{200b}", &valid_code(), Visibility::Private, "a \u{2067}race").unwrap();
        let map = s.get(m, Some(o), false, Pass::Id).unwrap().map;
        assert_eq!((map.name.as_str(), map.description.as_str()), ("Map", "a race"));
        assert!(matches!(s.upload(o, "\u{200b}\u{200b}", &valid_code(), Visibility::Private, ""), Err(Error::Invalid(_))));
    }

    #[test]
    fn one_account_cannot_fill_the_review_queue() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let public = || s.upload(o, "Map", &valid_code(), Visibility::Public, "");
        let first = public().unwrap();
        for _ in 1..MAX_PENDING_MAPS {
            public().unwrap();
        }
        assert!(matches!(public(), Err(Error::Limit(_))));
        let hidden = s.upload(o, "Map", &valid_code(), Visibility::Private, "").unwrap();
        assert!(matches!(s.update(o, hidden, "Map", None, Visibility::Public, ""), Err(Error::Limit(_))));
        s.update(o, first, "Renamed", None, Visibility::Public, "").unwrap(); // already waiting
        decide(&s, first, Verdict::Approve).unwrap();
        public().unwrap();
    }

    #[test]
    fn rejected_maps_stay_rejected_until_they_go_public_again() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let m = s.upload(o, "Map", &valid_code(), Visibility::Public, "").unwrap();
        decide(&s, m, reject("Off-topic")).unwrap();
        s.update(o, m, "Map", None, Visibility::Public, "").unwrap();
        assert_eq!(status_of(&s, m), Status::Rejected);
        s.update(o, m, "Map", None, Visibility::Private, "").unwrap();
        s.update(o, m, "Map", None, Visibility::Public, "").unwrap();
        assert_eq!(status_of(&s, m), Status::Rejected, "hiding it and showing it again is no new edit");
        s.update(o, m, "Map", Some(edited_code().as_str()), Visibility::Unlisted, "").unwrap();
        assert_eq!(status_of(&s, m), Status::Rejected, "hiding it and editing does not clear the rejection");
        assert!(matches!(s.get(m, None, false, Pass::Room), Err(Error::NotFound)));
        s.update(o, m, "Map", Some(edited_code().as_str()), Visibility::Public, "").unwrap();
        assert_eq!(status_of(&s, m), Status::Pending);
    }

    #[test]
    fn only_the_owner_may_change_or_delete() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let other = raw_account(&s, "Other");
        let public = live_public(&s, o, "Map");
        let private = s.upload(o, "Hidden", &valid_code(), Visibility::Private, "").unwrap();
        assert!(matches!(s.update(other, public, "Map", None, Visibility::Unlisted, ""), Err(Error::Forbidden(_))));
        assert!(matches!(s.update(other, private, "Hidden", None, Visibility::Unlisted, ""), Err(Error::NotFound)));
        assert!(matches!(s.update(o, 999, "Map", None, Visibility::Unlisted, ""), Err(Error::NotFound)));
        assert!(matches!(s.delete_map(other, public), Err(Error::Forbidden(_))));
        assert!(matches!(s.delete_map(other, private), Err(Error::NotFound)));
        s.delete_map(o, public).unwrap();
        assert!(matches!(s.get(public, None, true, Pass::Id), Err(Error::NotFound)));
    }

    #[test]
    fn delete_removes_votes_favourites_and_plays_too() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let fan = raw_account(&s, "Fan");
        let m = live_public(&s, o, "Map");
        s.vote(fan, m, 1, Pass::Id).unwrap();
        s.favourite(fan, m, true, Pass::Id).unwrap();
        s.record_play(m).unwrap();
        s.delete_map(o, m).unwrap();
        for table in ["maps", "map_votes", "favourites", "map_plays"] {
            let n: i64 = s.db().query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).unwrap();
            assert_eq!(n, 0, "{table}");
        }
        assert!(s.favourites(fan).unwrap().is_empty());
    }

    #[test]
    fn votes_are_one_per_account_and_not_on_your_own_map() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let a = raw_account(&s, "A");
        let b = raw_account(&s, "B");
        let m = live_public(&s, o, "Map");
        assert!(matches!(s.vote(a, m, 2, Pass::Id), Err(Error::Invalid(_))));
        assert!(matches!(s.vote(o, m, 1, Pass::Id), Err(Error::Forbidden(_))));
        s.vote(a, m, 1, Pass::Id).unwrap();
        s.vote(a, m, -1, Pass::Id).unwrap();
        s.vote(b, m, 1, Pass::Id).unwrap();
        assert_eq!(score(&s, m), 0, "a changes its vote rather than adding one");
        s.vote(a, m, 0, Pass::Id).unwrap();
        assert_eq!(score(&s, m), 1);
        let at: i64 = s
            .db()
            .query_row("SELECT at FROM map_votes WHERE map_id = ?1 AND account_id = ?2", params![m, b], |r| r.get(0))
            .unwrap();
        assert!(at > 0, "votes are timestamped");
        let pending = s.upload(o, "P", &valid_code(), Visibility::Public, "").unwrap();
        let private = s.upload(o, "H", &valid_code(), Visibility::Private, "").unwrap();
        assert!(matches!(s.vote(a, pending, 1, Pass::Id), Err(Error::NotFound)));
        assert!(matches!(s.vote(a, private, 1, Pass::Id), Err(Error::NotFound)));
    }

    #[test]
    fn marks_report_only_this_accounts_votes_and_favourites() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let fan = raw_account(&s, "Fan");
        let other = raw_account(&s, "Other");
        let a = live_public(&s, o, "A");
        let b = live_public(&s, o, "B");
        let c = live_public(&s, o, "C");
        s.vote(fan, a, -1, Pass::Id).unwrap();
        s.favourite(fan, b, true, Pass::Id).unwrap();
        s.vote(other, c, 1, Pass::Id).unwrap();
        s.favourite(other, c, true, Pass::Id).unwrap();
        let marks = s.marks(fan, &[a, b, c]).unwrap();
        assert_eq!(marks.get(&a), Some(&(-1, false)));
        assert_eq!(marks.get(&b), Some(&(0, true)));
        assert_eq!(marks.get(&c), None, "another account's marks are not the fan's");
        assert!(s.marks(fan, &[]).unwrap().is_empty());
    }

    #[test]
    fn favourites_are_listed_only_while_visible_and_capped() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let fan = raw_account(&s, "Fan");
        let m = live_public(&s, o, "Map");
        s.favourite(fan, m, true, Pass::Id).unwrap();
        s.favourite(fan, m, true, Pass::Id).unwrap();
        assert_eq!(s.favourites(fan).unwrap().len(), 1);
        s.update(o, m, "Map", None, Visibility::Private, "").unwrap();
        assert!(s.favourites(fan).unwrap().is_empty(), "hidden maps drop out of favourites");
        assert!(matches!(s.favourite(fan, m, true, Pass::Id), Err(Error::NotFound)));
        s.favourite(fan, m, false, Pass::Id).unwrap();
        let n: i64 = s.db().query_row("SELECT COUNT(*) FROM favourites", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0);

        let mut ids = Vec::new();
        {
            let db = s.db();
            for _ in 0..=MAX_FAVOURITES {
                db.execute(
                    "INSERT INTO maps (owner_id, name, code, size, visibility, status, plays, created, updated) \
                     VALUES (?1, 'Raw', 'c', 1, 'public', 'approved', 0, 0, 0)",
                    [o],
                )
                .unwrap();
                ids.push(db.last_insert_rowid());
            }
        }
        for id in &ids[..MAX_FAVOURITES as usize] {
            s.favourite(fan, *id, true, Pass::Id).unwrap();
        }
        assert!(matches!(s.favourite(fan, ids[MAX_FAVOURITES as usize], true, Pass::Id), Err(Error::Limit(_))));
    }

    #[test]
    fn plays_count_only_for_maps_anyone_may_open() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let live = live_public(&s, o, "Live");
        let pending = s.upload(o, "P", &valid_code(), Visibility::Public, "").unwrap();
        let private = s.upload(o, "H", &valid_code(), Visibility::Private, "").unwrap();
        let unlisted = s.upload(o, "U", &valid_code(), Visibility::Unlisted, "").unwrap();
        for id in [live, pending, private, unlisted, 999] {
            s.record_play(id).unwrap();
        }
        let plays = |id: i64| s.get(id, None, true, Pass::Id).unwrap().map.plays;
        assert_eq!(plays(live), 1);
        assert_eq!(plays(unlisted), 1);
        assert_eq!(plays(pending), 0);
        assert_eq!(plays(private), 0);
    }

    #[test]
    fn moderators_work_the_review_queue() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let a = s.upload(o, "A", &valid_code(), Visibility::Public, "").unwrap();
        let b = s.upload(o, "B", &valid_code(), Visibility::Public, "").unwrap();
        assert_eq!(s.pending().unwrap().iter().map(|m| m.id).collect::<Vec<_>>(), vec![a, b]);
        decide(&s, a, Verdict::Approve).unwrap();
        assert!(matches!(decide(&s, b, reject(" ")), Err(Error::Invalid(_))));
        decide(&s, b, reject("Off-topic")).unwrap();
        assert!(s.pending().unwrap().is_empty());
        assert_eq!(s.list(Sort::New, "", 0, 10).unwrap().total, 1);
        assert!(matches!(s.get(b, None, false, Pass::Id), Err(Error::NotFound)));
        assert!(s.get(b, Some(o), false, Pass::Id).is_ok());
        assert!(matches!(s.moderate(999, 0, Verdict::Approve), Err(Error::NotFound)));
    }

    /// The key in the link to a map, as its owner gets it.
    fn key_of(s: &Store, id: i64) -> String {
        s.get(id, None, true, Pass::Id).unwrap().map.share_key.unwrap()
    }

    #[test]
    fn an_unlisted_map_opens_to_its_owner_admins_fans_rooms_and_key_only() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let other = raw_account(&s, "Other");
        let fan = raw_account(&s, "Fan");
        let m = s.upload(o, "Link", &valid_code(), Visibility::Unlisted, "").unwrap();
        let second = s.upload(o, "Second", &valid_code(), Visibility::Unlisted, "").unwrap();
        let key = key_of(&s, m);
        assert_eq!(key.len(), 32, "128 bits");
        assert_ne!(key, key_of(&s, second));
        s.favourite(fan, m, true, Pass::Key(key.clone())).unwrap();

        // a stranger with the id alone, with no key or with another map's
        for pass in [Pass::Id, Pass::Key(String::new()), Pass::Key(key_of(&s, second))] {
            for viewer in [Some(other), None] {
                assert!(matches!(s.get(m, viewer, false, pass.clone()), Err(Error::NotFound)), "{pass:?}");
                assert!(matches!(s.records(m, viewer, false, pass.clone()), Err(Error::NotFound)), "{pass:?}");
                assert!(matches!(s.map_meta(m, viewer, pass.clone()), Err(Error::NotFound)), "{pass:?}");
            }
            assert!(matches!(s.vote(other, m, 1, pass.clone()), Err(Error::NotFound)), "{pass:?}");
            assert!(matches!(s.vote(other, m, 0, pass.clone()), Err(Error::NotFound)), "{pass:?}");
            assert!(matches!(s.favourite(other, m, true, pass), Err(Error::NotFound)));
        }
        assert!(matches!(s.versions(other, m), Err(Error::NotFound)));
        assert!(matches!(s.update(other, m, "Mine", None, Visibility::Private, ""), Err(Error::NotFound)));
        assert!(matches!(s.delete_map(other, m), Err(Error::NotFound)));

        s.get(m, None, false, Pass::Key(key.clone())).unwrap();
        s.records(m, None, false, Pass::Key(key.clone())).unwrap();
        s.map_meta(m, None, Pass::Key(key.clone())).unwrap();
        s.vote(other, m, 1, Pass::Key(key)).unwrap();
        s.vote(other, m, -1, Pass::Room).unwrap();
        for viewer in [o, fan] {
            s.get(m, Some(viewer), false, Pass::Id).unwrap();
            s.records(m, Some(viewer), false, Pass::Id).unwrap();
            s.map_meta(m, Some(viewer), Pass::Id).unwrap();
        }
        s.vote(fan, m, 1, Pass::Id).unwrap();
        s.get(m, None, true, Pass::Id).unwrap();
        assert!(matches!(s.versions(fan, m), Err(Error::Forbidden(_))), "a fan may open it, not manage it");
    }

    #[test]
    fn a_map_made_private_gets_a_new_key() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let m = s.upload(o, "Link", &valid_code(), Visibility::Unlisted, "").unwrap();
        let old = key_of(&s, m);
        s.update(o, m, "Link", None, Visibility::Unlisted, "words").unwrap();
        assert_eq!(key_of(&s, m), old, "a save keeps the link");
        s.update(o, m, "Link", None, Visibility::Private, "").unwrap();
        assert!(matches!(s.get(m, None, false, Pass::Key(old.clone())), Err(Error::NotFound)));
        s.update(o, m, "Link", None, Visibility::Unlisted, "").unwrap();
        assert!(matches!(s.get(m, None, false, Pass::Key(old.clone())), Err(Error::NotFound)), "the old link stays dead");
        let new = key_of(&s, m);
        assert_ne!(new, old);
        s.get(m, None, false, Pass::Key(new)).unwrap();
    }

    #[test]
    fn the_library_size_follows_every_write() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let agrees = |step: &str| {
            let held: i64 = s
                .db()
                .query_row(
                    "SELECT (SELECT COALESCE(SUM(size + COALESCE(LENGTH(CAST(pending_code AS BLOB)), 0)), 0) FROM maps) \
                     + (SELECT COALESCE(SUM(size), 0) FROM map_versions)",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(s.library_bytes().unwrap(), held, "{step}");
        };
        let save = |m: i64, blanks: usize, visibility: Visibility| {
            s.update(o, m, "Map", Some(padded(blanks).as_str()), visibility, "").unwrap();
        };
        let m = live_public(&s, o, "Map");
        agrees("upload");
        save(m, 1, Visibility::Public);
        save(m, 2, Visibility::Public);
        agrees("an update waiting");
        decide(&s, m, reject("Off-topic")).unwrap();
        agrees("a refused update");
        save(m, 3, Visibility::Public);
        decide(&s, m, Verdict::Approve).unwrap();
        agrees("an approved update");
        for i in 4..20 {
            save(m, i, Visibility::Unlisted);
        }
        agrees("versions dropped");
        s.upload(o, "Other", &valid_code(), Visibility::Private, "").unwrap();
        s.delete_map(o, m).unwrap();
        agrees("a deleted map");
        s.db().execute("DELETE FROM accounts WHERE id = ?1", [o]).unwrap();
        assert_eq!(s.library_bytes().unwrap(), 0, "a deleted account's maps");
    }

    #[test]
    fn a_full_library_refuses_growth_and_allows_the_rest() {
        let s = store();
        let o = raw_account(&s, "Owner");
        let m = s.upload(o, "Map", &padded(2), Visibility::Unlisted, "").unwrap();
        let public = live_public(&s, o, "Public");
        s.db().execute("UPDATE library_size SET bytes = ?1", [MAX_LIBRARY_BYTES]).unwrap();
        let full = Error::Limit("The map library is full, so this cannot be saved for now");
        assert_eq!(s.upload(o, "More", &valid_code(), Visibility::Private, ""), Err(full.clone()));
        let save = s.update(o, m, "Map", Some(padded(3).as_str()), Visibility::Unlisted, "");
        assert_eq!(save.unwrap_err(), full);
        // an update waiting for review takes room too
        let waiting = s.update(o, public, "Public", Some(padded(5).as_str()), Visibility::Public, "");
        assert_eq!(waiting.unwrap_err(), full);
        assert_eq!(s.library_bytes().unwrap(), MAX_LIBRARY_BYTES, "refused saves leave nothing behind");
        s.update(o, m, "Renamed", None, Visibility::Private, "new words").unwrap();
        s.delete_map(o, m).unwrap();
        assert!(s.library_bytes().unwrap() < MAX_LIBRARY_BYTES);
    }

    #[test]
    fn accounts_have_a_map_limit() {
        let s = store();
        let o = raw_account(&s, "Owner");
        for i in 0..MAX_MAPS_PER_ACCOUNT {
            s.upload(o, &format!("Map {i}"), &valid_code(), Visibility::Unlisted, "").unwrap();
        }
        assert!(matches!(s.upload(o, "one more", &valid_code(), Visibility::Unlisted, ""), Err(Error::Limit(_))));
        let other = raw_account(&s, "Other");
        s.upload(other, "fine", &valid_code(), Visibility::Unlisted, "").unwrap();
    }
}
