//! Player looks as the stored preferences hold them, and what a moderator may take away from an account's drawing.

use crate::notifications::notify_decision;
use crate::sanctions::reason_text;
use crate::{Error, Result, Store};
use neobox_net::{level_of, valid_cells, DrawingRule, Look, CUSTOM, PLAIN};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

/// The main colour (`None`: never chosen) and look others see of an account at `xp` with `prefs` saved.
pub(crate) fn shown(prefs: Option<&str>, xp: i64, rule: &DrawingRule) -> (Option<u32>, Look) {
    let v: Value = prefs.and_then(|p| serde_json::from_str(p).ok()).unwrap_or_default();
    let color = v["color"].as_u64().and_then(|c| u32::try_from(c).ok()).filter(|c| *c <= 0xff_ffff);
    let look: Look = serde_json::from_value(v["look"].clone()).unwrap_or_default();
    (color, look.allowed(level_of(xp.max(0) as u64), rule))
}

/// The account's experience, drawing rule and saved preferences.
fn standing(db: &Connection, account: i64) -> Result<(i64, DrawingRule, Option<String>)> {
    db.query_row(
        "SELECT xp, drawing_blocked, drawing_removed, (SELECT json FROM prefs WHERE account_id = a.id) \
         FROM accounts a WHERE id = ?1",
        [account],
        |r| Ok((r.get(0)?, DrawingRule { blocked: r.get(1)?, removed: r.get(2)? }, r.get(3)?)),
    )
    .optional()?
    .ok_or(Error::NotFound)
}

impl Store {
    /// What a moderator has taken away from the account's drawing.
    pub fn drawing_rule(&self, account: i64) -> Result<DrawingRule> {
        Ok(standing(&self.db(), account)?.1)
    }

    /// The account's main colour and look as others see them.
    pub fn appearance(&self, account: i64) -> Result<(Option<u32>, Look)> {
        let (xp, rule, prefs) = standing(&self.db(), account)?;
        Ok(shown(prefs.as_deref(), xp, &rule))
    }

    /// Take down an account's drawing: `cells` (say a report's evidence), else the one its preferences hold. It is
    /// not shown again; with `block`, no drawing of the account is. The player is told why. Admin action only.
    pub fn admin_remove_drawing(&self, account: i64, cells: Option<&str>, block: bool, reason: &str, reported: bool) -> Result<DrawingRule> {
        let reason = reason_text(reason)?;
        if cells.is_some_and(|c| !valid_cells(c)) {
            return Err(Error::Invalid("That is not a drawing"));
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        let (_, mut rule, prefs) = standing(&tx, account)?;
        let mut doc: Value = prefs.as_deref().and_then(|p| serde_json::from_str(p).ok()).unwrap_or_default();
        let stored = doc["look"]["cells"].as_str().filter(|c| valid_cells(c)).map(str::to_ascii_lowercase);
        let removed = cells.map(str::to_ascii_lowercase).or_else(|| stored.clone());
        let what = match (&removed, block) {
            (Some(_), false) => "Your drawing was removed.",
            (Some(_), true) => "Your drawing was removed and your account can no longer draw its block.",
            (None, true) => "Your account can no longer draw its block.",
            (None, false) => return Err(Error::Invalid("There is no drawing to remove")),
        };
        // the drawing leaves the saved preferences too, so signing in elsewhere does not bring it back
        if stored.is_some() && (block || stored == removed) {
            doc["look"]["cells"] = Value::Null;
            if doc["look"]["pattern"] == CUSTOM {
                doc["look"]["pattern"] = PLAIN.into();
            }
            tx.execute("UPDATE prefs SET json = ?1 WHERE account_id = ?2", params![doc.to_string(), account])?;
        }
        if let Some(removed) = removed {
            rule.removed = removed;
        }
        rule.blocked |= block;
        tx.execute(
            "UPDATE accounts SET drawing_blocked = ?1, drawing_removed = ?2 WHERE id = ?3",
            params![rule.blocked, rule.removed, account],
        )?;
        let reported: bool = reported
            || tx.query_row(
                "SELECT EXISTS (SELECT 1 FROM reports WHERE kind = 'player' AND player_account = ?1 AND status <> 'dismissed')",
                [account],
                |r| r.get(0),
            )?;
        notify_decision(&tx, account, what, reason, reported)?;
        tx.commit()?;
        Ok(rule)
    }

    /// Let a blocked account draw again; a removed drawing stays removed. Admin action only.
    pub fn admin_allow_drawing(&self, account: i64) -> Result<DrawingRule> {
        let db = self.db();
        db.execute("UPDATE accounts SET drawing_blocked = 0 WHERE id = ?1", [account])?;
        Ok(standing(&db, account)?.1)
    }
}

#[cfg(test)]
mod tests {
    use crate::test_support::{raw_account, store};
    use crate::{Error, Store};
    use neobox_net::{CUSTOM, PLAIN};

    const A: &str = "0123456789abcdef0123456789abcdef";
    const B: &str = "ffffffffffffffffffffffffffffffff";

    fn save(s: &Store, id: i64, cells: &str) {
        s.set_prefs(id, &format!(r#"{{"color":255,"volume":0.5,"look":{{"pattern":"custom","cells":"{cells}"}}}}"#)).unwrap();
    }

    /// An account at level 5, which may draw.
    fn artist(s: &Store) -> i64 {
        let id = raw_account(s, "ann");
        s.grant_xp(id, 1600).unwrap();
        save(s, id, A);
        id
    }

    fn drawing(s: &Store, id: i64) -> Option<String> {
        s.appearance(id).unwrap().1.cells
    }

    #[test]
    fn a_removed_drawing_stays_down_and_its_owner_is_told_why() {
        let s = store();
        let id = artist(&s);
        assert_eq!((s.appearance(id).unwrap().0, drawing(&s, id)), (Some(255), Some(A.to_owned())));

        let rule = s.admin_remove_drawing(id, None, false, "rude", false).unwrap();
        assert_eq!((rule.blocked, rule.removed.as_str()), (false, A));
        assert_eq!(drawing(&s, id), None);
        let prefs: serde_json::Value = serde_json::from_str(&s.get_prefs(id).unwrap()).unwrap();
        assert_eq!(prefs["look"]["pattern"], PLAIN);
        assert_eq!(prefs["volume"], 0.5, "the other preferences stay");
        let note = &s.list_notifications(id).unwrap()[0].body;
        assert!(note.starts_with("Your drawing was removed. Reason: rude."), "{note}");

        // the player's device saves the old drawing again: still hidden; a new one shows
        save(&s, id, A);
        assert_eq!(drawing(&s, id), None);
        save(&s, id, B);
        assert_eq!(drawing(&s, id), Some(B.to_owned()));
    }

    #[test]
    fn a_blocked_account_shows_no_drawing_until_allowed() {
        let s = store();
        let id = artist(&s);
        // evidence of an older drawing: the current one is blocked anyway
        let rule = s.admin_remove_drawing(id, Some(B), true, "again", true).unwrap();
        assert_eq!((rule.blocked, rule.removed.as_str()), (true, B));
        assert_eq!(drawing(&s, id), None);
        save(&s, id, A);
        assert_eq!(drawing(&s, id), None);
        assert_eq!(s.find_accounts("ann", 5).unwrap()[0].drawing, None);
        assert!(s.find_accounts("ann", 5).unwrap()[0].drawing_blocked);

        assert!(!s.admin_allow_drawing(id).unwrap().blocked);
        assert_eq!(drawing(&s, id), Some(A.to_owned()));
        assert_eq!(s.find_accounts("ann", 5).unwrap()[0].drawing.as_ref().map(|d| d.cells.as_str()), Some(A));
        assert_eq!(s.appearance(id).unwrap().1.pattern, CUSTOM);
    }

    #[test]
    fn there_is_nothing_to_remove_without_a_drawing() {
        let s = store();
        let id = raw_account(&s, "bo");
        assert!(matches!(s.admin_remove_drawing(id, None, false, "x", false), Err(Error::Invalid(_))));
        assert!(matches!(s.admin_remove_drawing(id, Some("zz"), false, "x", false), Err(Error::Invalid(_))));
        assert!(matches!(s.admin_remove_drawing(id + 1, None, true, "x", false), Err(Error::NotFound)));
        assert!(s.admin_remove_drawing(id, None, true, "x", false).unwrap().blocked);
    }
}
