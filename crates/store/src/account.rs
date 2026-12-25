//! Accounts: the name a player signs in with, its argon2id password hash, and
//! the per-account player preferences.

use crate::notifications::notify_decision;
use crate::sanctions::{active_suspension, reason_text};
use crate::session::{forget_browsers, insert_session};
use crate::{Error, NEXT_ACCOUNT_ID, Result, Store, is_constraint, now};
use argon2::Argon2;
use argon2::password_hash::phc::PasswordHash;
use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use rusqlite::{OptionalExtension, Row, params};
use std::sync::LazyLock;

/// Largest saved preferences document, in bytes.
pub const MAX_PREFS_BYTES: usize = 16 * 1024;
/// Longest custom profile role label, in Unicode scalar values.
pub const MAX_ROLE_CHARS: usize = 24;
const PASSWORD_MIN_CHARS: usize = 8;
const PASSWORD_MAX_CHARS: usize = 128;

/// Names that would pass for the people running the server, or for a deleted account.
/// Compared ignoring case, spaces and underscores.
const RESERVED_NAMES: &[&str] = &[
    "admin", "administrator", "moderator", "mod", "neobox", "server", "system", "official", "support", "staff", "host",
    "deletedplayer",
];

/// The most common passwords that are long enough to be allowed: the first ones a guesser tries.
#[rustfmt::skip]
const COMMON_PASSWORDS: &[&str] = &[
    "password", "12345678", "123456789", "1234567890", "1q2w3e4r", "sunshine", "iloveyou", "princess", "football",
    "1qaz2wsx", "qwerty123", "password1", "trustno1", "superman", "asdfghjk", "baseball", "welcome1", "computer", "michelle",
    "jennifer", "11111111", "00000000", "88888888", "987654321", "123123123", "1q2w3e4r5t", "q1w2e3r4", "qwertyuiop",
    "1234qwer", "abcd1234", "password123", "passw0rd", "p@ssw0rd", "starwars", "whatever", "1234abcd", "corvette",
    "mercedes", "samantha", "victoria", "123qwe123", "asdfasdf", "asdf1234", "zxcvbnm1", "12341234", "123456789a",
    "a1234567", "a12345678", "12345678a", "abc123456", "123456abc", "qwerty12", "qwerty1234", "iloveyou1", "football1",
    "baseball1", "liverpool", "liverpool1", "chocolate", "elephant", "internet", "midnight", "butterfly", "jordan23",
    "michael1", "charlie1", "anthony1", "sunshine1", "princess1", "superman1", "monkey123", "dragon123", "shadow123",
    "master123", "welcome123", "letmein1", "letmein123", "changeme", "changeme1", "admin123", "admin1234", "administrator",
    "minecraft", "minecraft1", "pokemon1", "pokemon123", "fortnite", "fortnite1", "roblox123", "gamer123", "playstation",
    "nintendo", "12121212", "11223344", "1122334455", "55555555", "66666666", "77777777", "99999999", "22222222", "33333333",
    "44444444", "12344321", "87654321", "0987654321", "147258369", "159753456", "123654789", "741852963", "789456123",
    "456789123", "qazwsxedc", "qazwsx123", "1qazxsw2", "zaq12wsx", "!qaz2wsx", "q1w2e3r4t5", "1a2b3c4d", "aaaaaaaa",
    "abcdefgh", "abcdefg1", "abc12345", "123abc456", "qwertyui", "qweasdzxc", "asdfghjkl", "zxcvbnm123", "alexander",
    "alexandra", "jonathan", "christian", "elizabeth", "nicholas", "benjamin", "danielle", "patricia", "jessica1",
    "matthew1", "jasmine1", "arsenal1", "barcelona", "chelsea1", "manchester", "juventus", "realmadrid", "ronaldo7",
    "cristiano", "metallica", "slipknot", "nirvana1", "eminem123", "blink182", "greenday", "snickers", "cocacola",
    "chocolate1", "strawberry", "pineapple", "banana123", "cheese123", "computer1", "internet1", "samsung1", "samsung123",
    "iphone123", "google123", "facebook", "facebook1", "linkedin", "myspace1", "hello123", "hellohello", "killer123",
    "ninja123", "swordfish", "maverick", "midnight1", "scorpion", "dolphins", "tigger123", "buster123", "ginger123",
    "hunter12", "hunter123", "batman123", "spiderman", "starwars1", "matrix123", "thunder1", "freedom1", "whatever1",
    "qwert123", "qwerty123456", "1234567891", "123456789q", "123456789123", "12345qwert", "passpass", "password12",
    "password!", "password1!", "secret123", "test1234", "testtest", "guest123", "root1234", "default1", "login123",
    "access14", "mustang1",
];

/// Optional admin-assigned role badge shown on a player's public profile.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct AccountRole {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

pub(crate) fn role_from_columns(label: String, color: String) -> Option<AccountRole> {
    if label.is_empty() {
        None
    } else {
        Some(AccountRole {
            label,
            color: if color.is_empty() { None } else { Some(color) },
        })
    }
}

/// A registered account. `name` is the player name as registered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Account {
    pub id: i64,
    pub name: String,
}

/// An account as the admin account search lists it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct AccountSummary {
    pub id: i64,
    pub name: String,
    /// Experience total.
    pub xp: u64,
    /// Unix seconds.
    pub created: i64,
    /// Optional admin-assigned profile role badge.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<AccountRole>,
}

/// Reads `id, name` (in that order).
pub(crate) fn account_row(r: &Row<'_>) -> rusqlite::Result<Account> {
    Ok(Account { id: r.get(0)?, name: r.get(1)? })
}

/// Names are unique ignoring ASCII case; names are ASCII, so this is the key.
pub(crate) fn name_key(name: &str) -> String {
    name.to_ascii_lowercase()
}

fn check_name(name: &str) -> Result<()> {
    if neobox_net::valid_name(name) {
        Ok(())
    } else {
        Err(Error::Invalid("Names are 1 to 15 letters, digits, spaces or underscores"))
    }
}

/// Whether `name` would pass for one of the people running the server, or for a deleted account.
pub fn reserved_name(name: &str) -> bool {
    let letters = || name.chars().filter(|c| !matches!(c, ' ' | '_')).map(|c| c.to_ascii_lowercase());
    RESERVED_NAMES.iter().any(|reserved| letters().eq(reserved.chars()))
}

/// A new account's name, beyond the format rule.
fn check_new_name(name: &str) -> Result<()> {
    // the page shows a run of spaces as one, so such a name looks like another
    if name.contains("  ") {
        return Err(Error::Invalid("Use one space at a time in your name"));
    }
    check_name(name)?;
    if reserved_name(name) {
        return Err(Error::Invalid("That name is reserved. Choose another one"));
    }
    Ok(())
}

/// A new password. Ones already in use are never checked against this, so nobody is locked out.
fn check_password(password: &str) -> Result<()> {
    let n = password.chars().count();
    if !(PASSWORD_MIN_CHARS..=PASSWORD_MAX_CHARS).contains(&n) {
        return Err(Error::Invalid("Passwords are 8 to 128 characters"));
    }
    if COMMON_PASSWORDS.iter().any(|common| common.eq_ignore_ascii_case(password)) {
        return Err(Error::Invalid("That password is too common. Choose another one"));
    }
    Ok(())
}

fn hash_password(password: &str) -> Result<String> {
    Argon2::default()
        .hash_password(password.as_bytes())
        .map(|h| h.to_string())
        .map_err(|e| Error::Internal(e.to_string()))
}

fn verify(hash: &str, password: &str) -> bool {
    PasswordHash::new(hash).is_ok_and(|h| Argon2::default().verify_password(password.as_bytes(), &h).is_ok())
}

/// Verified against when a name is unknown, so an unknown name costs as much as a wrong password.
static DUMMY_HASH: LazyLock<String> =
    LazyLock::new(|| hash_password("neobox-dummy-password").expect("argon2 with default parameters"));

impl Store {
    /// Create an account. Hashing runs outside the lock: argon2 takes tens of
    /// milliseconds and must not stall other requests.
    pub fn register(&self, name: &str, password: &str) -> Result<Account> {
        check_new_name(name)?;
        check_password(password)?;
        let hash = hash_password(password)?;
        let db = self.db();
        match db.execute(
            &format!("INSERT INTO accounts (id, name, name_key, password_hash, created) VALUES ({NEXT_ACCOUNT_ID}, ?1, ?2, ?3, ?4)"),
            params![name, name_key(name), hash, now()],
        ) {
            Ok(_) => Ok(Account { id: db.last_insert_rowid(), name: name.to_owned() }),
            Err(e) if is_constraint(&e) => Err(Error::Conflict("That name is taken")),
            Err(e) => Err(e.into()),
        }
    }

    /// Check a name and password and start a session, returning its token for the cookie.
    pub fn login(&self, name: &str, password: &str) -> Result<(Account, String)> {
        let (account, hash) = self.verify_login(name, password)?;
        let token = self.start_session(account.id, &hash)?;
        Ok((account, token))
    }

    /// The account and its password hash, if the password fits. An unknown name takes the same
    /// time and gets the same error as a wrong password, so the name cannot be probed.
    fn verify_login(&self, name: &str, password: &str) -> Result<(Account, String)> {
        let row = self
            .db()
            .query_row(
                "SELECT id, name, password_hash FROM accounts WHERE name_key = ?1",
                params![name_key(name)],
                |r| Ok((account_row(r)?, r.get::<_, String>(2)?)),
            )
            .optional()?;
        match row {
            Some((account, hash)) if verify(&hash, password) => Ok((account, hash)),
            Some(_) => Err(Error::BadLogin),
            None => {
                verify(&DUMMY_HASH, password);
                Err(Error::BadLogin)
            }
        }
    }

    /// The session for a password that fit `hash`. Argon2 takes a while and runs outside the lock,
    /// so the password may have been changed or reset, or the account suspended, since: look again
    /// in the transaction that writes the session.
    fn start_session(&self, id: i64, hash: &str) -> Result<String> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let current: Option<String> =
            tx.query_row("SELECT password_hash FROM accounts WHERE id = ?1", [id], |r| r.get(0)).optional()?;
        if current.as_deref() != Some(hash) {
            return Err(Error::BadLogin);
        }
        if let Some(sanction) = active_suspension(&tx, id, now())? {
            return Err(Error::Suspended(sanction));
        }
        let token = insert_session(&tx, id)?;
        tx.commit()?;
        Ok(token)
    }

    /// The account with this name (ignoring case), if any.
    pub fn find_account(&self, name: &str) -> Result<Option<Account>> {
        Ok(self
            .db()
            .query_row("SELECT id, name FROM accounts WHERE name_key = ?1", params![name_key(name)], account_row)
            .optional()?)
    }

    /// Set a new password, checked against the old one. Every session of the
    /// account is signed out; returns the token of the one new session.
    pub fn change_password(&self, id: i64, old: &str, new: &str) -> Result<String> {
        check_password(new)?;
        let current = self.password_hash_of(id)?;
        if !verify(&current, old) {
            return Err(Error::Forbidden("Your current password is wrong"));
        }
        let next = hash_password(new)?;
        let mut db = self.db();
        let tx = db.transaction()?;
        // compare-and-set: a concurrent password change is not silently overwritten
        let changed = tx.execute(
            "UPDATE accounts SET password_hash = ?1 WHERE id = ?2 AND password_hash = ?3",
            params![next, id, current],
        )?;
        if changed == 0 {
            return Err(Error::Conflict("The password changed; try again"));
        }
        tx.execute("DELETE FROM sessions WHERE account_id = ?1", params![id])?;
        forget_browsers(&tx, id)?;
        // made here, so that an admin's reset which follows signs this one out as well
        let token = insert_session(&tx, id)?;
        tx.commit()?;
        Ok(token)
    }

    /// Delete the account and everything it owns. Needs the password, so a
    /// stolen session alone cannot delete it.
    pub fn delete_account(&self, id: i64, password: &str) -> Result<()> {
        let current = self.password_hash_of(id)?;
        if !verify(&current, password) {
            return Err(Error::Forbidden("Your password is wrong"));
        }
        self.remove_account(id)
    }

    /// Delete an account without a password check. Admin action only.
    pub fn admin_delete_account(&self, id: i64) -> Result<()> {
        self.remove_account(id)
    }

    /// Delete the account and its clips. Cascades remove its sessions, friendships, blocks made
    /// by and of it, votes, favourites, preferences, maps, suspensions and notifications. Feedback it wrote and
    /// reports it filed keep their text, but lose the name, IP and account link; its name in
    /// those reports' chat lines and room name, and in clips others recorded, is replaced.
    fn remove_account(&self, id: i64) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        crate::clips::forget_player(&tx, id)?;
        tx.execute("UPDATE feedback SET author_account = NULL, author_name = '', author_ip = '' WHERE author_account = ?1", [id])?;
        crate::reports::forget_reporter(&tx, id)?;
        tx.execute(
            "UPDATE reports SET reporter_account = NULL, reporter_name = '', reporter_ip = '' WHERE reporter_account = ?1",
            [id],
        )?;
        let n = tx.execute("DELETE FROM accounts WHERE id = ?1", [id])?;
        if n == 0 {
            return Err(Error::NotFound);
        }
        tx.commit()?;
        Ok(())
    }

    /// Change an account's name and tell the player why. Admin action only. The
    /// name must pass the same format rule as sign-up; the caller checks content.
    pub fn admin_rename_account(&self, id: i64, name: &str, reason: &str, reported: bool) -> Result<()> {
        check_name(name)?;
        let reason = reason_text(reason)?;
        let mut db = self.db();
        let tx = db.transaction()?;
        let old: String = tx
            .query_row("SELECT name FROM accounts WHERE id = ?1", [id], |r| r.get(0))
            .optional()?
            .ok_or(Error::NotFound)?;
        let reported: bool = reported
            || tx.query_row(
                "SELECT EXISTS (SELECT 1 FROM reports WHERE kind = 'player' AND player_account = ?1 AND status <> 'dismissed')",
                [id],
                |r| r.get(0),
            )?;
        tx.execute("UPDATE accounts SET name = ?1, name_key = ?2 WHERE id = ?3", params![name, name_key(name), id])
            .map_err(|e| if is_constraint(&e) { Error::Conflict("That name is taken") } else { e.into() })?;
        crate::clips::rename_player(&tx, id, &old, name)?;
        let what = format!("Your name was changed from \"{old}\" to \"{name}\". Sign in with the new name.");
        notify_decision(&tx, id, &what, reason, reported)?;
        tx.commit()?;
        Ok(())
    }

    /// Set or clear an account's profile role badge. Admin action only.
    /// Passing an empty/whitespace-only label clears the role and its colour.
    pub fn admin_set_role(&self, id: i64, label: &str, color: Option<&str>) -> Result<Option<AccountRole>> {
        let label = label.trim();
        let (stored_label, stored_color) = if label.is_empty() {
            (String::new(), String::new())
        } else {
            if label.chars().count() > MAX_ROLE_CHARS {
                return Err(Error::Invalid("Roles are at most 24 characters"));
            }
            if label.chars().any(char::is_control) {
                return Err(Error::Invalid("Roles cannot contain control characters"));
            }
            let c = match color.map(str::trim).filter(|s| !s.is_empty()) {
                None => String::new(),
                Some(raw) => {
                    let b = raw.as_bytes();
                    if b.len() != 7 || b[0] != b'#' || !b[1..].iter().all(u8::is_ascii_hexdigit) {
                        return Err(Error::Invalid("Role colour must be a hex colour like #5cc8ff"));
                    }
                    raw.to_ascii_lowercase()
                }
            };
            (label.to_owned(), c)
        };
        let n = self.db().execute(
            "UPDATE accounts SET role = ?1, role_color = ?2 WHERE id = ?3",
            params![stored_label, stored_color, id],
        )?;
        if n == 0 {
            return Err(Error::NotFound);
        }
        Ok(role_from_columns(stored_label, stored_color))
    }

    fn password_hash_of(&self, id: i64) -> Result<String> {
        self.db()
            .query_row("SELECT password_hash FROM accounts WHERE id = ?1", [id], |r| r.get::<_, String>(0))
            .optional()?
            .ok_or(Error::NotFound)
    }

    /// Set an account's password without the old one. Admin action only. Every
    /// session of the account is signed out, so the player must sign in again.
    pub fn admin_set_password(&self, id: i64, password: &str) -> Result<()> {
        check_password(password)?;
        let hash = hash_password(password)?;
        let mut db = self.db();
        let tx = db.transaction()?;
        let n = tx.execute("UPDATE accounts SET password_hash = ?1 WHERE id = ?2", params![hash, id])?;
        if n == 0 {
            return Err(Error::NotFound);
        }
        tx.execute("DELETE FROM sessions WHERE account_id = ?1", params![id])?;
        forget_browsers(&tx, id)?;
        tx.commit()?;
        Ok(())
    }

    /// Accounts whose name contains `query` (ignoring case), newest first; every
    /// account when `query` is empty. Admin search only.
    pub fn find_accounts(&self, query: &str, limit: usize) -> Result<Vec<AccountSummary>> {
        let escaped = query.chars().take(40).collect::<String>().to_ascii_lowercase();
        let escaped = escaped.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
        let db = self.db();
        let mut stmt = db.prepare(
            "SELECT id, name, xp, created, role, role_color FROM accounts WHERE name_key LIKE ?1 ESCAPE '\\' \
             ORDER BY created DESC, id DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![format!("%{escaped}%"), limit as i64], |r| {
            Ok(AccountSummary {
                id: r.get(0)?,
                name: r.get(1)?,
                xp: r.get::<_, i64>(2)?.max(0) as u64,
                created: r.get(3)?,
                role: role_from_columns(r.get(4)?, r.get(5)?),
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// The saved preferences document, or `{}` if none was saved.
    pub fn get_prefs(&self, id: i64) -> Result<String> {
        Ok(self
            .db()
            .prepare_cached("SELECT json FROM prefs WHERE account_id = ?1")?
            .query_row([id], |r| r.get::<_, String>(0))
            .optional()?
            .unwrap_or_else(|| "{}".to_owned()))
    }

    /// Replace the preferences document. It must be a JSON object of at most 16 KiB.
    pub fn set_prefs(&self, id: i64, json: &str) -> Result<()> {
        if json.len() > MAX_PREFS_BYTES {
            return Err(Error::Invalid("Preferences are too large"));
        }
        match serde_json::from_str::<serde_json::Value>(json) {
            Ok(v) if v.is_object() => {}
            _ => return Err(Error::Invalid("Preferences must be a JSON object")),
        }
        self.db()
            .execute(
                "INSERT INTO prefs (account_id, json) VALUES (?1, ?2) \
                 ON CONFLICT (account_id) DO UPDATE SET json = excluded.json",
                params![id, json],
            )
            .map_err(|e| if is_constraint(&e) { Error::NotFound } else { e.into() })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{raw_account, store};
    use crate::{Pass, Visibility};

    const PASSWORD: &str = "correct horse";

    #[test]
    fn names_follow_player_rules() {
        let s = store();
        let long = "a".repeat(16);
        for bad in ["", "bob!", "a-b", "é", "a.b", long.as_str()] {
            assert!(matches!(s.register(bad, PASSWORD), Err(Error::Invalid(_))), "{bad:?}");
        }
        s.register(&"a".repeat(15), PASSWORD).unwrap();
        s.register("a b_c 9", PASSWORD).unwrap();
    }

    #[test]
    fn names_are_unique_ignoring_case() {
        let s = store();
        s.register("Bob", PASSWORD).unwrap();
        assert_eq!(s.register("bOB", PASSWORD), Err(Error::Conflict("That name is taken")));
        assert!(s.login("BOB", PASSWORD).is_ok());
    }

    #[test]
    fn suspended_accounts_cannot_log_in_until_the_suspension_ends() {
        let s = store();
        let id = s.register("Fay", PASSWORD).unwrap().id;
        s.suspend(id, Some(3), "harassment", false).unwrap();
        let err = s.login("Fay", PASSWORD).unwrap_err();
        assert!(matches!(err, Error::Suspended(_)));
        assert!(err.to_string().starts_with("This account is suspended until 2"));
        assert!(err.to_string().ends_with(
            ": harassment. This followed our own check. To appeal, write to neobox@aggressivecombo.com; you can also go to court."
        ));
        s.lift_suspension(id).unwrap();
        assert_eq!(s.login("Fay", PASSWORD).unwrap().0.id, id);
    }

    #[test]
    fn an_expired_suspension_allows_login() {
        let s = store();
        let id = s.register("Gus", PASSWORD).unwrap().id;
        s.db()
            .execute("INSERT INTO suspensions (account_id, reason, created, until) VALUES (?1, 'old', 0, ?2)", params![id, now() - 1])
            .unwrap();
        assert_eq!(s.login("Gus", PASSWORD).unwrap().0.id, id);
    }

    #[test]
    fn permanent_suspension_says_permanently() {
        let s = store();
        let id = s.register("Hal", PASSWORD).unwrap().id;
        s.suspend(id, None, "cheating", false).unwrap();
        let msg = s.login("Hal", PASSWORD).unwrap_err().to_string();
        assert_eq!(
            msg,
            "This account is suspended permanently: cheating. This followed our own check. \
             To appeal, write to neobox@aggressivecombo.com; you can also go to court."
        );
    }

    #[test]
    fn password_length_counts_characters() {
        let s = store();
        assert!(matches!(s.register("a1", "1234567"), Err(Error::Invalid(_))));
        s.register("ok1", "k7#mQ2xv").unwrap();
        s.register("ok2", &"é".repeat(8)).unwrap(); // 8 characters, 16 bytes
        assert!(matches!(s.register("ok3", &"é".repeat(7)), Err(Error::Invalid(_))));
        s.register("ok4", &"x".repeat(128)).unwrap();
        assert!(matches!(s.register("ok5", &"x".repeat(129)), Err(Error::Invalid(_))));
    }

    #[test]
    fn failed_logins_look_the_same() {
        let s = store();
        s.register("Carol", PASSWORD).unwrap();
        let wrong = s.login("Carol", "wrong password").unwrap_err();
        let unknown = s.login("Nobody", PASSWORD).unwrap_err();
        assert_eq!(wrong, Error::BadLogin);
        assert_eq!(unknown, Error::BadLogin);
        assert_eq!(wrong.to_string(), "Wrong name or password");
    }

    #[test]
    fn passwords_are_stored_as_argon2_hashes() {
        let s = store();
        s.register("Dan", PASSWORD).unwrap();
        let hash: String = s
            .db()
            .query_row("SELECT password_hash FROM accounts WHERE name_key = 'dan'", [], |r| r.get(0))
            .unwrap();
        assert!(hash.starts_with("$argon2id$"));
        assert!(!hash.contains(PASSWORD));
    }

    #[test]
    fn change_password_checks_the_old_one_and_signs_out_everywhere() {
        let s = store();
        let a = s.register("Eve", PASSWORD).unwrap();
        let token = s.create_session(a.id).unwrap();
        assert_eq!(
            s.change_password(a.id, "not the password", "new password"),
            Err(Error::Forbidden("Your current password is wrong"))
        );
        assert!(matches!(s.change_password(a.id, PASSWORD, "short"), Err(Error::Invalid(_))));
        s.change_password(a.id, PASSWORD, "new password").unwrap();
        assert_eq!(s.login("Eve", PASSWORD), Err(Error::BadLogin));
        assert_eq!(s.login("Eve", "new password").unwrap().0, a);
        assert_eq!(s.session_account(&token).unwrap(), None);
    }

    #[test]
    fn a_new_session_needs_the_password_and_standing_of_that_moment() {
        let s = store();
        let id = s.register("Eve", PASSWORD).unwrap().id;
        let (_, hash) = s.verify_login("Eve", PASSWORD).unwrap();
        s.admin_set_password(id, "reset by admin").unwrap();
        assert_eq!(s.start_session(id, &hash), Err(Error::BadLogin), "reset while the old password was checked");
        let (_, hash) = s.verify_login("Eve", "reset by admin").unwrap();
        s.suspend(id, None, "cheating", false).unwrap();
        assert!(matches!(s.start_session(id, &hash), Err(Error::Suspended(_))));
        let sessions: i64 = s.db().query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0)).unwrap();
        assert_eq!(sessions, 0);
    }

    #[test]
    fn common_passwords_and_reserved_names_are_refused_for_new_accounts() {
        let s = store();
        assert!(matches!(s.register("Ann", "PassWord123"), Err(Error::Invalid(_))));
        let a = s.register("Ann", PASSWORD).unwrap();
        assert!(matches!(s.change_password(a.id, PASSWORD, "qwertyuiop"), Err(Error::Invalid(_))));
        for name in ["Admin", "a d_min", "Deleted player", "Neo  Fan"] {
            assert!(matches!(s.register(name, PASSWORD), Err(Error::Invalid(_))), "{name}");
        }
        s.register("Modest", PASSWORD).unwrap();
    }

    #[test]
    fn delete_account_needs_the_password_and_removes_everything() {
        let s = store();
        let a = s.register("Fay", PASSWORD).unwrap();
        let b = s.register("Gus", PASSWORD).unwrap();
        let token = s.create_session(a.id).unwrap();
        let map = s.upload(a.id, "Mine", &neobox_sim::MapData::default().to_code(), Visibility::Unlisted, "").unwrap();
        s.vote(b.id, map, 1, Pass::Room).unwrap();
        s.favourite(b.id, map, true, Pass::Room).unwrap();
        s.set_prefs(a.id, "{}").unwrap();
        s.request(a.id, "Gus").unwrap();
        s.register("Hal", PASSWORD).unwrap();
        s.block(a.id, "Hal").unwrap();
        let hal = s.find_account("Hal").unwrap().unwrap().id;
        s.block(hal, "Fay").unwrap();
        s.add_clip(Some(a.id), "Fay", "Arena", b"{}").unwrap();
        let other_clip = s.add_clip(Some(b.id), "Gus", "Arena", b"{}").unwrap();
        s.add_clip(None, "guest", "Arena", b"{}").unwrap();

        assert_eq!(s.delete_account(a.id, "wrong password"), Err(Error::Forbidden("Your password is wrong")));
        assert!(s.login("Fay", PASSWORD).is_ok());

        s.delete_account(a.id, PASSWORD).unwrap();
        assert_eq!(s.session_account(&token).unwrap(), None);
        assert_eq!(s.login("Fay", PASSWORD), Err(Error::BadLogin));
        assert!(matches!(s.get(map, Some(b.id), false, Pass::Id), Err(Error::NotFound)));
        assert!(s.friends(b.id).unwrap().is_empty());
        assert_eq!(s.delete_account(a.id, PASSWORD), Err(Error::NotFound));
        for table in ["maps", "map_votes", "favourites", "prefs", "sessions", "friendships", "blocks"] {
            let n: i64 = s.db().query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).unwrap();
            assert_eq!(n, 0, "{table}");
        }
        let kept: Vec<String> = s.clips(None, 10).unwrap().into_iter().map(|c| c.recorder).collect();
        assert_eq!(kept, ["guest", "Gus"], "only the deleted account's clips go");
        assert!(s.clip_data(other_clip).is_ok());
        // the name is free again
        s.register("Fay", PASSWORD).unwrap();
    }

    #[test]
    fn delete_account_keeps_text_but_drops_identity_from_feedback_and_reports() {
        use crate::feedback::{FeedbackKind, NewFeedback};
        use crate::reports::{NewReport, ReportCategory, ReportChat, ReportKind, ReportedPlayer, Reporter};
        let s = store();
        let a = s.register("Ivy", PASSWORD).unwrap();
        s.create_feedback(&NewFeedback {
            kind: FeedbackKind::Bug,
            message: "the lag is bad".into(),
            screen: "match".into(),
            context: String::new(),
            author_account: Some(a.id),
            author_name: "Ivy".into(),
            author_ip: "203.0.113.5".into(),
        })
        .unwrap();
        s.create_report(&NewReport {
            kind: ReportKind::Player,
            category: ReportCategory::Harassment,
            reason: "keeps shouting".into(),
            reporter: Reporter { account: Some(a.id), name: "Ivy".into(), ip: "203.0.113.5".into() },
            room_code: "ABCD".into(),
            room_name: "Room".into(),
            player: Some(ReportedPlayer { id: 3, name: "loud".into(), account: None, ip: String::new() }),
            map: None,
            chat: Vec::new(),
        })
        .unwrap();
        let line = |name: &str| ReportChat { name: name.into(), text: "stop".into(), at: 1 };
        s.create_report(&NewReport {
            kind: ReportKind::Player,
            category: ReportCategory::Harassment,
            reason: "again".into(),
            reporter: Reporter { account: Some(a.id), name: "Ivy".into(), ip: "203.0.113.5".into() },
            room_code: "ABCD".into(),
            room_name: "Ivy's game".into(),
            player: Some(ReportedPlayer { id: 4, name: "shouty".into(), account: None, ip: String::new() }),
            map: None,
            chat: vec![line("Ivy"), line("loud")],
        })
        .unwrap();

        s.delete_account(a.id, PASSWORD).unwrap();

        let newest = s.reports(None, 0, 1).unwrap().remove(0);
        assert_eq!(newest.room_name, "Deleted player's game");
        assert_eq!(newest.chat, [line("Deleted player"), line("loud")]);

        let feedback = s.list_feedback(None, None, None, 10).unwrap();
        assert_eq!(feedback.len(), 1);
        assert_eq!(feedback[0].message, "the lag is bad");
        assert_eq!(feedback[0].author_account, None);
        assert_eq!(feedback[0].author_name, "");
        assert_eq!(feedback[0].author_ip, "");
        let reports = s.reports(None, 0, 10).unwrap();
        assert_eq!(reports.len(), 2);
        assert!(reports.iter().all(|r| r.reporter.account.is_none() && r.reporter.name.is_empty() && r.reporter.ip.is_empty()));
    }

    #[test]
    fn a_renamed_player_is_told_why() {
        let s = store();
        let id = raw_account(&s, "Rude");
        raw_account(&s, "Taken");
        assert!(matches!(s.admin_rename_account(id, "Polite", " ", false), Err(Error::Invalid(_))));
        assert_eq!(s.admin_rename_account(id, "taken", "x", false), Err(Error::Conflict("That name is taken")));
        assert_eq!(s.unread_notification_count(id).unwrap(), 0, "a refused rename says nothing");
        s.admin_rename_account(id, "Polite", "Offensive name", false).unwrap();
        assert_eq!(s.find_account("polite").unwrap().unwrap().id, id);
        assert_eq!(
            s.list_notifications(id).unwrap()[0].body,
            "Your name was changed from \"Rude\" to \"Polite\". Sign in with the new name. Reason: Offensive name. \
             This followed our own check. To appeal, write to neobox@aggressivecombo.com; you can also go to court."
        );
        assert_eq!(s.admin_rename_account(id + 99, "Ghost", "x", false), Err(Error::NotFound));
    }

    #[test]
    fn deleted_ids_are_not_reused() {
        let s = store();
        let first = s.register("First", PASSWORD).unwrap().id;
        let last = s.register("Last", PASSWORD).unwrap().id;
        let code = neobox_sim::MapData::default().to_code();
        let kept = s.upload(first, "a", &code, Visibility::Private, "").unwrap();
        let gone = s.upload(first, "b", &code, Visibility::Private, "").unwrap();
        s.delete_map(first, gone).unwrap();
        assert!(s.upload(first, "c", &code, Visibility::Private, "").unwrap() > gone);
        // a cascade counts too: the maps of a deleted account
        let theirs = s.upload(last, "d", &code, Visibility::Private, "").unwrap();
        s.admin_delete_account(last).unwrap();
        assert!(s.register("Next", PASSWORD).unwrap().id > last);
        let after = s.upload(first, "e", &code, Visibility::Private, "").unwrap();
        assert!(after > theirs && theirs > kept);
    }

    #[test]
    fn admin_delete_needs_an_existing_account() {
        let s = store();
        let id = raw_account(&s, "Hal");
        s.admin_delete_account(id).unwrap();
        assert_eq!(s.admin_delete_account(id), Err(Error::NotFound));
    }

    #[test]
    fn prefs_are_an_object_of_at_most_16_kib() {
        let s = store();
        let a = s.register("Ivy", PASSWORD).unwrap();
        assert_eq!(s.get_prefs(a.id).unwrap(), "{}");
        s.set_prefs(a.id, r#"{"volume":0.5}"#).unwrap();
        assert_eq!(s.get_prefs(a.id).unwrap(), r#"{"volume":0.5}"#);
        for bad in ["[]", "3", "{", "\"x\""] {
            assert!(matches!(s.set_prefs(a.id, bad), Err(Error::Invalid(_))), "{bad}");
        }
        let pad = "a".repeat(MAX_PREFS_BYTES - r#"{"x":""}"#.len());
        let exact = format!(r#"{{"x":"{pad}"}}"#);
        assert_eq!(exact.len(), MAX_PREFS_BYTES);
        s.set_prefs(a.id, &exact).unwrap();
        let over = format!(r#"{{"x":"{pad}a"}}"#);
        assert!(matches!(s.set_prefs(a.id, &over), Err(Error::Invalid(_))));
        assert_eq!(s.set_prefs(999, "{}"), Err(Error::NotFound));
    }

    #[test]
    fn admin_password_reset_signs_every_session_out() {
        let s = store();
        let id = s.register("forgetful", PASSWORD).unwrap().id;
        let token = s.create_session(id).unwrap();
        let other = s.create_session(id).unwrap();
        assert!(s.session_account(&token).unwrap().is_some());
        s.admin_set_password(id, "new password").unwrap();
        assert!(s.session_account(&token).unwrap().is_none());
        assert!(s.session_account(&other).unwrap().is_none());
        assert!(s.login("forgetful", "new password").is_ok());
        assert_eq!(s.login("forgetful", PASSWORD), Err(Error::BadLogin));
    }

    #[test]
    fn admin_password_reset_checks_length_and_account() {
        let s = store();
        let id = raw_account(&s, "ghost");
        assert!(matches!(s.admin_set_password(id, "short"), Err(Error::Invalid(_))));
        assert_eq!(s.admin_set_password(id + 99, "long enough"), Err(Error::NotFound));
    }

    #[test]
    fn account_search_matches_names_literally() {
        let s = store();
        raw_account(&s, "Ada_1");
        raw_account(&s, "adam");
        raw_account(&s, "Bob");
        let names = |q: &str| s.find_accounts(q, 10).unwrap().into_iter().map(|a| a.name).collect::<Vec<_>>();
        assert_eq!(names("ad"), vec!["adam", "Ada_1"]);
        assert_eq!(names("_"), vec!["Ada_1"]);
        assert_eq!(names("%"), Vec::<String>::new());
        assert_eq!(names(""), vec!["Bob", "adam", "Ada_1"]);
    }

    #[test]
    fn admin_role_validates_sets_and_clears() {
        let s = store();
        let id = raw_account(&s, "Ada");
        assert_eq!(s.find_accounts("ada", 5).unwrap()[0].role, None);

        let set = s.admin_set_role(id, "  Mapper  ", Some("#5CC8FF")).unwrap();
        assert_eq!(set, Some(AccountRole { label: "Mapper".into(), color: Some("#5cc8ff".into()) }));
        assert_eq!(s.find_accounts("ada", 5).unwrap()[0].role, set);

        // default colour when omitted
        let plain = s.admin_set_role(id, "Staff", None).unwrap();
        assert_eq!(plain, Some(AccountRole { label: "Staff".into(), color: None }));

        // invalid colour or label rejected
        assert!(matches!(s.admin_set_role(id, "Staff", Some("blue")), Err(Error::Invalid(_))));
        assert!(matches!(s.admin_set_role(id, "Staff", Some("#12345g")), Err(Error::Invalid(_))));
        assert!(matches!(s.admin_set_role(id, &"x".repeat(MAX_ROLE_CHARS + 1), None), Err(Error::Invalid(_))));
        assert!(matches!(s.admin_set_role(id, "bad\nline", None), Err(Error::Invalid(_))));
        assert_eq!(s.admin_set_role(id + 99, "Staff", None), Err(Error::NotFound));

        // empty label clears both label and colour
        assert_eq!(s.admin_set_role(id, "   ", Some("#5cc8ff")).unwrap(), None);
        assert_eq!(s.find_accounts("ada", 5).unwrap()[0].role, None);
    }
}
