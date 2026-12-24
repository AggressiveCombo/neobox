//! In-game notifications: short messages from the neobox team that a signed-in
//! player reads in the game. Admins send them to an account, and every removal
//! or rename by an admin sends one. The account's rows go with it when it is
//! deleted.

use crate::{APPEAL_ADDRESS, Error, Result, Store, is_constraint, now};
use rusqlite::{Connection, Row, params};

/// Longest notification text, in characters.
pub const MAX_NOTIFICATION_CHARS: usize = 2000;
/// Newest notifications returned by `list_notifications`.
const LIST_LIMIT: i64 = 50;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Notification {
    pub id: i64,
    pub body: String,
    /// Unix seconds.
    pub created: i64,
    pub read: bool,
}

/// The end of a statement of reasons (DSA Art. 17): the reason, what the
/// decision followed (`reported`: someone's report, rather than the operator's
/// own check) and how to appeal.
pub(crate) fn statement(reason: &str, reported: bool) -> String {
    let stop = if reason.ends_with(['.', '!', '?']) { "" } else { "." };
    let basis = if reported { "a report" } else { "our own check" };
    format!("{reason}{stop} This followed {basis}. To appeal, write to {APPEAL_ADDRESS}; you can also go to court.")
}

/// Tell a player what an admin did to their content or name, with the
/// [`statement`] of why. Call it in the action's transaction.
pub(crate) fn notify_decision(db: &Connection, account: i64, what: &str, reason: &str, reported: bool) -> Result<()> {
    let body = format!("{what} Reason: {}", statement(reason, reported));
    db.execute(
        "INSERT INTO notifications (account, body, created, read) VALUES (?1, ?2, ?3, 0)",
        params![account, body, now()],
    )?;
    Ok(())
}

fn read_row(r: &Row<'_>) -> rusqlite::Result<Notification> {
    Ok(Notification { id: r.get(0)?, body: r.get(1)?, created: r.get(2)?, read: r.get::<_, i64>(3)? != 0 })
}

impl Store {
    /// Send a notification to an account. Returns its id.
    pub fn create_notification(&self, account_id: i64, body: &str) -> Result<i64> {
        let body = body.trim();
        if body.is_empty() {
            return Err(Error::Invalid("The notification is empty"));
        }
        if body.chars().count() > MAX_NOTIFICATION_CHARS {
            return Err(Error::Invalid("The notification is too long (max 2000 characters)"));
        }
        let db = self.db();
        db.execute(
            "INSERT INTO notifications (account, body, created, read) VALUES (?1, ?2, ?3, 0)",
            params![account_id, body, now()],
        )
        .map_err(|e| if is_constraint(&e) { Error::NotFound } else { e.into() })?;
        Ok(db.last_insert_rowid())
    }

    /// The account's newest notifications, newest first, at most 50.
    pub fn list_notifications(&self, account_id: i64) -> Result<Vec<Notification>> {
        let db = self.db();
        let mut stmt = db.prepare_cached(
            "SELECT id, body, created, read FROM notifications WHERE account = ?1 ORDER BY id DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![account_id, LIST_LIMIT], read_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// How many of the account's notifications are unread, across all of them.
    pub fn unread_notification_count(&self, account_id: i64) -> Result<i64> {
        Ok(self
            .db()
            .prepare_cached("SELECT COUNT(*) FROM notifications WHERE account = ?1 AND read = 0")?
            .query_row([account_id], |r| r.get(0))?)
    }

    /// Mark all of the account's notifications read.
    pub fn mark_notifications_read(&self, account_id: i64) -> Result<()> {
        self.db().execute(
            "UPDATE notifications SET read = ?2 WHERE account = ?1 AND read = 0",
            params![account_id, now()],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{raw_account, store};

    #[test]
    fn send_list_count_and_read() {
        let s = store();
        let alice = raw_account(&s, "alice");
        let bob = raw_account(&s, "bob");
        assert!(matches!(s.create_notification(alice, "  \n "), Err(Error::Invalid(_))));
        assert!(matches!(
            s.create_notification(alice, &"x".repeat(MAX_NOTIFICATION_CHARS + 1)),
            Err(Error::Invalid(_))
        ));
        assert_eq!(s.create_notification(9999, "nobody"), Err(Error::NotFound));

        let first = s.create_notification(alice, "  What did you mean?  ").unwrap();
        let second = s.create_notification(alice, "Thanks for the feedback").unwrap();
        assert_eq!(s.unread_notification_count(alice).unwrap(), 2);

        let list = s.list_notifications(alice).unwrap();
        assert_eq!(list.iter().map(|n| n.id).collect::<Vec<_>>(), vec![second, first]);
        assert_eq!(list[1].body, "What did you mean?");
        assert!(list.iter().all(|n| !n.read));

        assert!(s.list_notifications(bob).unwrap().is_empty());
        assert_eq!(s.unread_notification_count(bob).unwrap(), 0);

        s.mark_notifications_read(alice).unwrap();
        assert_eq!(s.unread_notification_count(alice).unwrap(), 0);
        assert!(s.list_notifications(alice).unwrap().iter().all(|n| n.read));

        s.create_notification(alice, "one more").unwrap();
        assert_eq!(s.unread_notification_count(alice).unwrap(), 1);
    }

    #[test]
    fn list_is_capped_but_unread_counts_everything() {
        let s = store();
        let alice = raw_account(&s, "alice");
        for i in 0..(LIST_LIMIT + 5) {
            s.create_notification(alice, &format!("message {i}")).unwrap();
        }
        assert_eq!(s.list_notifications(alice).unwrap().len(), LIST_LIMIT as usize);
        assert_eq!(s.unread_notification_count(alice).unwrap(), LIST_LIMIT + 5);
    }

    #[test]
    fn deleted_account_takes_its_notifications() {
        let s = store();
        let alice = raw_account(&s, "alice");
        s.create_notification(alice, "hello").unwrap();
        s.admin_delete_account(alice).unwrap();
        let left: i64 = s.db().query_row("SELECT COUNT(*) FROM notifications", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
    }
}
