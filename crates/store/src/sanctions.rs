//! Sanctions: account suspensions and global IP bans. A suspension ends at a
//! time or never (permanent); an IP ban ends within a year. Suspending an
//! account also signs it out everywhere.

use crate::{DAY, Error, Result, Store, now};
use rusqlite::{Connection, OptionalExtension, Row, params};
use std::net::{IpAddr, Ipv6Addr};

/// `until` stored for a permanent sanction.
const PERMANENT: i64 = i64::MAX;
/// Longest timed suspension, in days.
pub const MAX_SANCTION_DAYS: i64 = 3650;
/// Longest IP ban, in days.
const MAX_IP_BAN_DAYS: i64 = 365;
/// Longest sanction reason, in characters.
const MAX_REASON_CHARS: usize = 500;

/// A sanction in force. `until` is `None` when it is permanent.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Sanction {
    pub until: Option<i64>,
    pub reason: String,
    /// It followed someone's report, rather than the operator's own check.
    pub reported: bool,
}

/// An active account suspension, for the admin page.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct SuspensionEntry {
    pub id: i64,
    pub account_id: i64,
    pub name: String,
    pub reason: String,
    pub created: i64,
    pub until: Option<i64>,
}

/// An active IP ban, for the admin page.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct IpBanEntry {
    pub id: i64,
    pub ip: String,
    pub reason: String,
    pub created: i64,
    pub until: Option<i64>,
}

/// Every sanction in force.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct Sanctions {
    pub suspensions: Vec<SuspensionEntry>,
    pub ip_bans: Vec<IpBanEntry>,
}

/// "permanently", or "until" the end time as UTC, for the player-facing messages.
pub fn until_text(until: Option<i64>) -> String {
    match until {
        None => "permanently".to_owned(),
        Some(t) => format!("until {}", utc_text(t)),
    }
}

/// `YYYY-MM-DD HH:MM UTC` for a unix time (proleptic Gregorian calendar).
fn utc_text(t: i64) -> String {
    let days = t.div_euclid(DAY) + 719_468;
    let secs = t.rem_euclid(DAY);
    let era = days.div_euclid(146_097);
    let doe = days - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02} {:02}:{:02} UTC", secs / 3600, secs % 3600 / 60)
}

fn end_time(days: Option<i64>, from: i64) -> Result<i64> {
    match days {
        None => Ok(PERMANENT),
        Some(d) if (1..=MAX_SANCTION_DAYS).contains(&d) => Ok(from + d * DAY),
        Some(_) => Err(Error::Invalid("Timed suspensions last 1 to 3650 days")),
    }
}

/// The reason an admin must give for acting against a player.
pub(crate) fn reason_text(reason: &str) -> Result<&str> {
    let reason = reason.trim();
    if (1..=MAX_REASON_CHARS).contains(&reason.chars().count()) {
        Ok(reason)
    } else {
        Err(Error::Invalid("Reasons are 1 to 500 characters"))
    }
}

fn to_option(until: i64) -> Option<i64> {
    (until != PERMANENT).then_some(until)
}

/// The canonical text of an IP address, so `2001:DB8::1`, `2001:db8::1`, and `::ffff:a.b.c.d` match.
fn canonical_ip(ip: &str) -> Option<String> {
    ip.trim().parse::<IpAddr>().ok().map(|a| a.to_canonical().to_string())
}

/// What limits and bans count an address as: IPv4 as it is, IPv6 cut to its /64,
/// which one connection gets whole and can take any address of.
pub fn limit_key(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V6(a) => IpAddr::V6(Ipv6Addr::from_bits(a.to_bits() & (!0 << 64))),
        v4 => v4,
    }
}

/// The wider block an address is counted in beside its [`limit_key`], with [`WIDE_ALLOWANCE`] times the allowance:
/// IPv6 cut to its /48, which one customer may hold whole, 65536 /64s of it. IPv4 has none: behind a carrier's NAT many
/// players sit at neighbouring addresses.
pub fn wide_key(ip: IpAddr) -> Option<IpAddr> {
    match ip.to_canonical() {
        IpAddr::V6(a) => Some(IpAddr::V6(Ipv6Addr::from_bits(a.to_bits() & (!0 << 80)))),
        IpAddr::V4(_) => None,
    }
}

/// How many times the allowance of one [`limit_key`] all of one [`wide_key`] block gets together.
pub const WIDE_ALLOWANCE: usize = 4;

fn ban_key(ip: &str) -> Option<IpAddr> {
    ip.trim().parse().ok().map(limit_key)
}

/// The ids and terms of the bans in force at `t` that cover `key`, the longest first.
fn bans_on(db: &Connection, key: IpAddr, t: i64) -> Result<Vec<(i64, Sanction)>> {
    let mut stmt = db.prepare_cached("SELECT until, reason, reported, id, ip FROM ip_bans WHERE until > ?1 ORDER BY until DESC")?;
    let mut rows = stmt.query([t])?;
    let mut found = Vec::new();
    while let Some(r) = rows.next()? {
        if ban_key(&r.get::<_, String>(4)?) == Some(key) {
            found.push((r.get(3)?, sanction_row(r)?));
        }
    }
    Ok(found)
}

/// Whether an open in-game report is against a player at `key`'s address.
fn reported_address(db: &Connection, key: IpAddr) -> Result<bool> {
    let mut stmt = db.prepare("SELECT player_ip FROM reports WHERE kind = 'player' AND status = 'open'")?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        if r.get::<_, Option<String>>(0)?.as_deref().and_then(ban_key) == Some(key) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn sanction_row(r: &Row<'_>) -> rusqlite::Result<Sanction> {
    Ok(Sanction { until: to_option(r.get(0)?), reason: r.get(1)?, reported: r.get(2)? })
}

/// The suspension in force for the account that lasts longest, if any.
pub(crate) fn active_suspension(db: &Connection, account: i64, t: i64) -> Result<Option<Sanction>> {
    Ok(db
        .prepare_cached(
            "SELECT until, reason, reported FROM suspensions WHERE account_id = ?1 AND until > ?2 ORDER BY until DESC LIMIT 1",
        )?
        .query_row(params![account, t], sanction_row)
        .optional()?)
}

impl Store {
    /// Suspend an account for `days` days, or for good when `days` is `None`.
    /// Its sessions are signed out at once. `reported`: it followed a notice
    /// from outside the game; an open in-game report counts by itself.
    pub fn suspend(&self, account: i64, days: Option<i64>, reason: &str, reported: bool) -> Result<()> {
        let reason = reason_text(reason)?;
        let t = now();
        let until = end_time(days, t)?;
        let mut db = self.db();
        let tx = db.transaction()?;
        let exists = tx
            .query_row("SELECT 1 FROM accounts WHERE id = ?1", [account], |_| Ok(()))
            .optional()?
            .is_some();
        if !exists {
            return Err(Error::NotFound);
        }
        let reported: bool = reported
            || tx.query_row(
                "SELECT EXISTS (SELECT 1 FROM reports WHERE kind = 'player' AND player_account = ?1 AND status = 'open')",
                [account],
                |r| r.get(0),
            )?;
        tx.execute(
            "INSERT INTO suspensions (account_id, reason, created, until, reported) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![account, reason, t, until, reported],
        )?;
        tx.execute("DELETE FROM sessions WHERE account_id = ?1", [account])?;
        tx.commit()?;
        Ok(())
    }

    /// End every suspension in force for the account now.
    pub fn lift_suspension(&self, account: i64) -> Result<()> {
        let t = now();
        let n = self
            .db()
            .execute("UPDATE suspensions SET until = ?1 WHERE account_id = ?2 AND until > ?1", params![t, account])?;
        if n == 0 { Err(Error::NotFound) } else { Ok(()) }
    }

    /// The suspension in force for the account, if any.
    pub fn active_suspension(&self, account: i64) -> Result<Option<Sanction>> {
        active_suspension(&self.db(), account, now())
    }

    /// Ban an IP address for `days` days, at most [`MAX_IP_BAN_DAYS`].
    /// `reported` as for [`Store::suspend`].
    pub fn ban_ip(&self, ip: &str, days: i64, reason: &str, reported: bool) -> Result<()> {
        let ip = canonical_ip(ip).ok_or(Error::Invalid("That is not an IP address"))?;
        let reason = reason_text(reason)?;
        if !(1..=MAX_IP_BAN_DAYS).contains(&days) {
            return Err(Error::Invalid("IP bans last 1 to 365 days"));
        }
        let t = now();
        let db = self.db();
        let reported = match ban_key(&ip) {
            Some(key) => reported || reported_address(&db, key)?,
            None => reported,
        };
        db.execute(
            "INSERT INTO ip_bans (ip, reason, created, until, reported) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![ip, reason, t, t + days * DAY, reported],
        )?;
        Ok(())
    }

    /// End every ban in force on the IP address now (see [`limit_key`]).
    pub fn lift_ip_ban(&self, ip: &str) -> Result<()> {
        let key = ban_key(ip).ok_or(Error::NotFound)?;
        let t = now();
        let db = self.db();
        let bans = bans_on(&db, key, t)?;
        for (id, _) in &bans {
            db.execute("UPDATE ip_bans SET until = ?1 WHERE id = ?2", params![t, id])?;
        }
        if bans.is_empty() { Err(Error::NotFound) } else { Ok(()) }
    }

    /// The ban in force on the IP address (see [`limit_key`]), if any.
    pub fn ip_ban(&self, ip: &str) -> Result<Option<Sanction>> {
        let Some(key) = ban_key(ip) else { return Ok(None) };
        Ok(bans_on(&self.db(), key, now())?.into_iter().next().map(|(_, ban)| ban))
    }

    /// Every suspension and IP ban in force, newest first. Admin page only.
    pub fn sanctions(&self) -> Result<Sanctions> {
        let t = now();
        let db = self.db();
        let mut stmt = db.prepare(
            "SELECT s.id, s.account_id, a.name, s.reason, s.created, s.until FROM suspensions s \
             JOIN accounts a ON a.id = s.account_id WHERE s.until > ?1 ORDER BY s.created DESC, s.id DESC",
        )?;
        let suspensions = stmt
            .query_map([t], |r| {
                Ok(SuspensionEntry {
                    id: r.get(0)?,
                    account_id: r.get(1)?,
                    name: r.get(2)?,
                    reason: r.get(3)?,
                    created: r.get(4)?,
                    until: to_option(r.get(5)?),
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut stmt = db.prepare(
            "SELECT id, ip, reason, created, until FROM ip_bans WHERE until > ?1 ORDER BY created DESC, id DESC",
        )?;
        let ip_bans = stmt
            .query_map([t], |r| {
                Ok(IpBanEntry {
                    id: r.get(0)?,
                    ip: r.get(1)?,
                    reason: r.get(2)?,
                    created: r.get(3)?,
                    until: to_option(r.get(4)?),
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(Sanctions { suspensions, ip_bans })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{raw_account, store};

    #[test]
    fn until_text_is_utc_calendar_time() {
        assert_eq!(until_text(None), "permanently");
        assert_eq!(until_text(Some(0)), "until 1970-01-01 00:00 UTC");
        assert_eq!(until_text(Some(951_782_400)), "until 2000-02-29 00:00 UTC");
        assert_eq!(until_text(Some(1_767_225_599)), "until 2025-12-31 23:59 UTC");
    }

    #[test]
    fn suspension_revokes_sessions_and_blocks_until_it_ends() {
        let s = store();
        let id = raw_account(&s, "Sam");
        let token = s.create_session(id).unwrap();
        s.suspend(id, Some(2), "  spamming  ", false).unwrap();
        assert_eq!(s.session_account(&token).unwrap(), None);
        let sanction = s.active_suspension(id).unwrap().unwrap();
        assert_eq!(sanction.reason, "spamming");
        assert!(sanction.until.unwrap() > now() + DAY);
        s.lift_suspension(id).unwrap();
        assert_eq!(s.active_suspension(id).unwrap(), None);
        assert_eq!(s.lift_suspension(id), Err(Error::NotFound));
    }

    #[test]
    fn expired_suspensions_do_not_apply() {
        let s = store();
        let id = raw_account(&s, "Old");
        s.db()
            .execute(
                "INSERT INTO suspensions (account_id, reason, created, until) VALUES (?1, 'x', 0, ?2)",
                params![id, now() - 1],
            )
            .unwrap();
        assert_eq!(s.active_suspension(id).unwrap(), None);
        assert!(s.sanctions().unwrap().suspensions.is_empty());
    }

    #[test]
    fn permanent_suspensions_have_no_end() {
        let s = store();
        let id = raw_account(&s, "Gone");
        s.suspend(id, None, "cheating", false).unwrap();
        assert_eq!(s.active_suspension(id).unwrap().unwrap().until, None);
        assert_eq!(s.sanctions().unwrap().suspensions[0].until, None);
    }

    #[test]
    fn suspension_needs_an_account_a_reason_and_a_sane_length() {
        let s = store();
        let id = raw_account(&s, "Pat");
        assert_eq!(s.suspend(999, Some(1), "x", false), Err(Error::NotFound));
        assert!(matches!(s.suspend(id, Some(1), "  ", false), Err(Error::Invalid(_))));
        assert!(matches!(s.suspend(id, Some(0), "x", false), Err(Error::Invalid(_))));
        assert!(matches!(s.suspend(id, Some(MAX_SANCTION_DAYS + 1), "x", false), Err(Error::Invalid(_))));
    }

    #[test]
    fn a_sanction_says_whether_a_report_led_to_it() {
        use crate::reports::{NewReport, ReportCategory, ReportKind, ReportedPlayer, Reporter};
        let s = store();
        let id = raw_account(&s, "Sam");
        s.suspend(id, None, "cheating.", false).unwrap();
        let text = crate::Error::Suspended(s.active_suspension(id).unwrap().unwrap()).to_string();
        assert_eq!(
            text,
            "This account is suspended permanently: cheating. This followed our own check. \
             To appeal, write to neobox@aggressivecombo.com; you can also go to court."
        );
        s.create_report(&NewReport {
            kind: ReportKind::Player,
            category: ReportCategory::Harassment,
            reason: "spams".into(),
            reporter: Reporter { account: None, name: "Ann".into(), ip: "10.0.0.1".into() },
            room_code: "ABCD".into(),
            room_name: "Room".into(),
            player: Some(ReportedPlayer { id: 1, name: "Sam".into(), account: Some(id), ip: "2001:db8::2".into() }),
            map: None,
            chat: Vec::new(),
        })
        .unwrap();
        s.suspend(id, None, "spam", false).unwrap();
        s.ban_ip("2001:db8::1", 1, "spam", false).unwrap();
        s.ban_ip("10.0.0.9", 1, "spam", false).unwrap();
        assert!(s.ip_ban("2001:db8::1").unwrap().unwrap().reported);
        assert!(!s.ip_ban("10.0.0.9").unwrap().unwrap().reported);
        let followed: Vec<bool> = s
            .db()
            .prepare("SELECT reported FROM suspensions ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(followed, [false, true]);
    }

    #[test]
    fn ip_bans_match_the_canonical_address() {
        let s = store();
        s.ban_ip("2001:DB8:0::1", 1, "abuse", false).unwrap();
        assert!(matches!(s.ban_ip("10.0.0.1", 366, "x", false), Err(Error::Invalid(_))));
        assert!(matches!(s.ban_ip("10.0.0.1", 0, "x", false), Err(Error::Invalid(_))));
        let ban = s.ip_ban("2001:db8::1").unwrap().unwrap();
        assert_eq!(ban.reason, "abuse");
        assert!(s.ip_ban("10.0.0.1").unwrap().is_none());
        assert!(s.ip_ban("2001:db8::ffff:2").unwrap().is_some(), "the rest of its /64 is the same connection");
        assert!(s.ip_ban("2001:db8:0:1::1").unwrap().is_none(), "the next /64 is not");
        assert_eq!(s.sanctions().unwrap().ip_bans[0].ip, "2001:db8::1");
        s.lift_ip_ban("2001:db8::2").unwrap();
        assert!(s.ip_ban("2001:db8::1").unwrap().is_none());
        assert_eq!(s.lift_ip_ban("2001:db8::1"), Err(Error::NotFound));
        assert!(matches!(s.ban_ip("not an ip", 1, "x", false), Err(Error::Invalid(_))));
    }
}
