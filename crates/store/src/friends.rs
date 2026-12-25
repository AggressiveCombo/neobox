//! Friendships and blocks. A request is a row that becomes a friendship once
//! accepted. Lists and pending requests are capped, so no account can grow them
//! without bound or flood another player.
//!
//! A block is silent. The blocked player's requests are answered and stored like
//! any other, and are hidden from the blocker.

use crate::account::account_row;
use crate::{Account, Error, Result, Store, now};
use rusqlite::{Connection, OptionalExtension, params};

pub const MAX_FRIENDS: i64 = 200;
/// Pending requests one account may have sent.
pub const MAX_OUTGOING_REQUESTS: i64 = 50;
/// Pending requests one account may have waiting.
pub const MAX_INCOMING_REQUESTS: i64 = 100;
/// Players one account may have blocked.
pub const MAX_BLOCKS: i64 = 500;

/// SQL: the row of `friendships f` comes from a player the account `?1` has blocked, who must not learn of it
/// and whom that account must not see.
macro_rules! from_blocked {
    () => {
        "EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = ?1 AND b.blocked_id = f.from_id)"
    };
}
pub(crate) use from_blocked;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FriendState {
    Friend,
    /// The other player asked; waiting for you.
    Incoming,
    /// You asked; waiting for them.
    Outgoing,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Friend {
    pub account: Account,
    pub state: FriendState,
}

fn friend_count(db: &Connection, id: i64) -> Result<i64> {
    Ok(db.query_row(
        "SELECT COUNT(*) FROM friendships WHERE accepted = 1 AND (from_id = ?1 OR to_id = ?1)",
        [id],
        |r| r.get(0),
    )?)
}

fn has_blocked(db: &Connection, blocker: i64, blocked: i64) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = ?1 AND blocked_id = ?2)",
        [blocker, blocked],
        |r| r.get(0),
    )?)
}

/// Both players must have room for one more friend.
fn check_room(db: &Connection, a: i64, b: i64) -> Result<()> {
    if friend_count(db, a)? >= MAX_FRIENDS {
        return Err(Error::Limit("Your friend list is full"));
    }
    if friend_count(db, b)? >= MAX_FRIENDS {
        return Err(Error::Limit("That player's friend list is full"));
    }
    Ok(())
}

impl Store {
    /// Ask the player with this name to be friends. If they already asked you,
    /// this accepts their request. Repeats are no-ops. A player who blocked you
    /// gets the same answer as any other.
    pub fn request(&self, from: i64, to_name: &str) -> Result<()> {
        let to = self.find_account(to_name)?.ok_or(Error::Invalid("No player has that name"))?;
        if to.id == from {
            return Err(Error::Invalid("You cannot befriend yourself"));
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        if has_blocked(&tx, from, to.id)? {
            return Err(Error::Conflict("You blocked that player. Unblock them first"));
        }
        let existing: Option<(i64, bool)> = tx
            .query_row(
                "SELECT from_id, accepted FROM friendships \
                 WHERE (from_id = ?1 AND to_id = ?2) OR (from_id = ?2 AND to_id = ?1)",
                params![from, to.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        match existing {
            // already friends, or the same request again
            Some((_, true)) => {}
            Some((sender, false)) if sender == from => {}
            // they asked first, so asking back accepts their request
            Some((_, false)) => {
                check_room(&tx, from, to.id)?;
                tx.execute(
                    "UPDATE friendships SET accepted = 1 WHERE from_id = ?1 AND to_id = ?2",
                    params![to.id, from],
                )?;
            }
            None => {
                let outgoing: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM friendships WHERE from_id = ?1 AND accepted = 0",
                    [from],
                    |r| r.get(0),
                )?;
                if outgoing >= MAX_OUTGOING_REQUESTS {
                    return Err(Error::Limit("You have too many pending requests"));
                }
                let incoming: i64 = tx.query_row(
                    concat!("SELECT COUNT(*) FROM friendships f WHERE f.to_id = ?1 AND f.accepted = 0 AND NOT ", from_blocked!()),
                    [to.id],
                    |r| r.get(0),
                )?;
                if incoming >= MAX_INCOMING_REQUESTS {
                    return Err(Error::Limit("That player has too many pending requests"));
                }
                check_room(&tx, from, to.id)?;
                tx.execute(
                    "INSERT INTO friendships (from_id, to_id, accepted, created) VALUES (?1, ?2, 0, ?3)",
                    params![from, to.id, now()],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Accept a request the player `from_name` sent you.
    pub fn accept(&self, account: i64, from_name: &str) -> Result<()> {
        let other = self.find_account(from_name)?.ok_or(Error::Invalid("No player has that name"))?;
        let mut db = self.db();
        let tx = db.transaction()?;
        let pending = tx
            .query_row(
                concat!("SELECT 1 FROM friendships f WHERE f.to_id = ?1 AND f.from_id = ?2 AND f.accepted = 0 AND NOT ", from_blocked!()),
                params![account, other.id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if !pending {
            return Err(Error::Invalid("That player has not asked to be your friend"));
        }
        check_room(&tx, account, other.id)?;
        tx.execute(
            "UPDATE friendships SET accepted = 1 WHERE from_id = ?1 AND to_id = ?2",
            params![other.id, account],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// End a friendship, cancel a request you sent, or decline one you got.
    pub fn remove(&self, account: i64, other_name: &str) -> Result<()> {
        let other = self.find_account(other_name)?.ok_or(Error::Invalid("No player has that name"))?;
        self.db().execute(
            "DELETE FROM friendships WHERE (from_id = ?1 AND to_id = ?2) OR (from_id = ?2 AND to_id = ?1)",
            params![account, other.id],
        )?;
        Ok(())
    }

    /// Friends and requests in either direction, sorted by name. Requests from
    /// blocked players are left out.
    pub fn friends(&self, account: i64) -> Result<Vec<Friend>> {
        let db = self.db();
        let mut stmt = db.prepare_cached(concat!(
            "SELECT a.id, a.name, f.from_id = ?1, f.accepted FROM friendships f \
             JOIN accounts a ON a.id = (CASE WHEN f.from_id = ?1 THEN f.to_id ELSE f.from_id END) \
             WHERE (f.from_id = ?1 OR f.to_id = ?1) AND NOT ",
            from_blocked!(),
            " ORDER BY a.name_key",
        ))?;
        let rows = stmt.query_map([account], |r| {
            let from_me: bool = r.get(2)?;
            let accepted: bool = r.get(3)?;
            let state = if accepted {
                FriendState::Friend
            } else if from_me {
                FriendState::Outgoing
            } else {
                FriendState::Incoming
            };
            Ok(Friend { account: account_row(r)?, state })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<Friend>>>()?)
    }

    /// Block the player with this name: a friendship with them ends, and requests
    /// in either direction are removed. They are not told.
    pub fn block(&self, account: i64, name: &str) -> Result<()> {
        let other = self.find_account(name)?.ok_or(Error::Invalid("No player has that name"))?;
        if other.id == account {
            return Err(Error::Invalid("You cannot block yourself"));
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        // a repeat changes nothing, also on a full list
        if !has_blocked(&tx, account, other.id)? {
            let count: i64 = tx.query_row("SELECT COUNT(*) FROM blocks WHERE blocker_id = ?1", [account], |r| r.get(0))?;
            if count >= MAX_BLOCKS {
                return Err(Error::Limit("Your block list is full"));
            }
            tx.execute(
                "INSERT INTO blocks (blocker_id, blocked_id, created) VALUES (?1, ?2, ?3)",
                params![account, other.id, now()],
            )?;
            tx.execute(
                "DELETE FROM friendships WHERE (from_id = ?1 AND to_id = ?2) OR (from_id = ?2 AND to_id = ?1)",
                params![account, other.id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Take a player off the block list. Nothing comes back: a request they sent
    /// while blocked is removed with the block.
    pub fn unblock(&self, account: i64, name: &str) -> Result<()> {
        let other = self.find_account(name)?.ok_or(Error::Invalid("No player has that name"))?;
        let mut db = self.db();
        let tx = db.transaction()?;
        if tx.execute("DELETE FROM blocks WHERE blocker_id = ?1 AND blocked_id = ?2", params![account, other.id])? > 0 {
            // nobody sends a request to a player they block, so a row left between the two is that hidden request
            tx.execute("DELETE FROM friendships WHERE from_id = ?2 AND to_id = ?1", params![account, other.id])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Whether `account` has blocked `other`.
    pub fn has_blocked(&self, account: i64, other: i64) -> Result<bool> {
        has_blocked(&self.db(), account, other)
    }

    /// The names of the players `account` has blocked, sorted.
    pub fn blocked(&self, account: i64) -> Result<Vec<String>> {
        let db = self.db();
        let mut stmt = db.prepare_cached(
            "SELECT a.name FROM blocks b JOIN accounts a ON a.id = b.blocked_id WHERE b.blocker_id = ?1 ORDER BY a.name_key",
        )?;
        let rows = stmt.query_map([account], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<Vec<String>>>()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{raw_account, store};

    fn raw_friendship(s: &Store, from: i64, to: i64, accepted: bool) {
        s.db()
            .execute(
                "INSERT INTO friendships (from_id, to_id, accepted, created) VALUES (?1, ?2, ?3, 0)",
                params![from, to, accepted],
            )
            .unwrap();
    }

    fn state_of(s: &Store, me: i64, other: &str) -> Option<FriendState> {
        s.friends(me).unwrap().into_iter().find(|f| f.account.name == other).map(|f| f.state)
    }

    /// After an update two versions of the server share the file for a while. A block reads first and then writes: a write
    /// of the other version in between must not make it fail.
    #[test]
    fn two_servers_write_to_one_file() {
        let dir = std::env::temp_dir().join(format!("neobox-two-servers-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let servers = [(); 2].map(|_| Store::open(&dir.join("neobox.db")).unwrap());
        let players = ["Al", "Bea", "Cy"].map(|name| raw_account(&servers[0], name));
        std::thread::scope(|threads| {
            for (server, player) in servers.iter().zip(players) {
                threads.spawn(move || {
                    for _ in 0..300 {
                        server.block(player, "Cy").unwrap();
                        server.unblock(player, "Cy").unwrap();
                    }
                });
            }
        });
        drop(servers);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_request_shows_on_both_sides() {
        let s = store();
        let al = raw_account(&s, "Al");
        let bea = raw_account(&s, "Bea");
        s.request(al, "Bea").unwrap();
        assert_eq!(state_of(&s, al, "Bea"), Some(FriendState::Outgoing));
        assert_eq!(state_of(&s, bea, "Al"), Some(FriendState::Incoming));
    }

    #[test]
    fn bad_targets_are_refused() {
        let s = store();
        let al = raw_account(&s, "Al");
        assert!(matches!(s.request(al, "Nobody"), Err(Error::Invalid(_))));
        assert!(matches!(s.request(al, "al"), Err(Error::Invalid(_))), "yourself, ignoring case");
    }

    #[test]
    fn repeated_requests_are_no_ops() {
        let s = store();
        let al = raw_account(&s, "Al");
        let bea = raw_account(&s, "Bea");
        s.request(al, "Bea").unwrap();
        s.request(al, "Bea").unwrap();
        assert_eq!(s.friends(al).unwrap().len(), 1);
        assert_eq!(s.friends(bea).unwrap().len(), 1);
    }

    #[test]
    fn asking_back_makes_a_friendship() {
        let s = store();
        let al = raw_account(&s, "Al");
        let bea = raw_account(&s, "Bea");
        s.request(bea, "Al").unwrap();
        s.request(al, "Bea").unwrap();
        assert_eq!(state_of(&s, al, "Bea"), Some(FriendState::Friend));
        assert_eq!(state_of(&s, bea, "Al"), Some(FriendState::Friend));
        s.request(al, "Bea").unwrap(); // already friends
        s.request(bea, "Al").unwrap();
        assert_eq!(state_of(&s, bea, "Al"), Some(FriendState::Friend));
    }

    #[test]
    fn accepting_needs_a_request_from_that_player() {
        let s = store();
        let al = raw_account(&s, "Al");
        let bea = raw_account(&s, "Bea");
        assert!(matches!(s.accept(al, "Bea"), Err(Error::Invalid(_))));
        s.request(bea, "Al").unwrap();
        assert!(matches!(s.accept(bea, "Al"), Err(Error::Invalid(_))), "the sender cannot accept their own request");
        s.accept(al, "Bea").unwrap();
        assert_eq!(state_of(&s, al, "Bea"), Some(FriendState::Friend));
    }

    #[test]
    fn remove_cancels_declines_or_unfriends() {
        let s = store();
        let al = raw_account(&s, "Al");
        let bea = raw_account(&s, "Bea");
        s.request(al, "Bea").unwrap();
        s.remove(al, "Bea").unwrap(); // cancel
        assert!(s.friends(al).unwrap().is_empty());
        s.request(al, "Bea").unwrap();
        s.remove(bea, "Al").unwrap(); // decline
        assert!(s.friends(bea).unwrap().is_empty());
        s.request(bea, "Al").unwrap();
        s.accept(al, "Bea").unwrap();
        s.remove(bea, "Al").unwrap(); // unfriend
        assert!(s.friends(al).unwrap().is_empty());
        assert!(matches!(s.remove(al, "Nobody"), Err(Error::Invalid(_))));
    }

    #[test]
    fn outgoing_requests_are_capped() {
        let s = store();
        let al = raw_account(&s, "Al");
        for i in 0..=MAX_OUTGOING_REQUESTS {
            raw_account(&s, &format!("Target{i}"));
            let r = s.request(al, &format!("Target{i}"));
            if i < MAX_OUTGOING_REQUESTS {
                r.unwrap();
            } else {
                assert_eq!(r, Err(Error::Limit("You have too many pending requests")));
            }
        }
    }

    #[test]
    fn incoming_requests_are_capped() {
        let s = store();
        let hub = raw_account(&s, "Hub");
        for i in 0..=MAX_INCOMING_REQUESTS {
            let from = raw_account(&s, &format!("Sender{i}"));
            let r = s.request(from, "Hub");
            if i < MAX_INCOMING_REQUESTS {
                r.unwrap();
            } else {
                assert_eq!(r, Err(Error::Limit("That player has too many pending requests")));
            }
        }
        assert_eq!(s.friends(hub).unwrap().len() as i64, MAX_INCOMING_REQUESTS);
    }

    #[test]
    fn friend_lists_are_capped() {
        let s = store();
        let al = raw_account(&s, "Al");
        for i in 0..MAX_FRIENDS {
            let f = raw_account(&s, &format!("Friend{i}"));
            raw_friendship(&s, al, f, true);
        }
        raw_account(&s, "Newcomer");
        assert_eq!(s.request(s.find_account("Newcomer").unwrap().unwrap().id, "Al"), Err(Error::Limit("That player's friend list is full")));
        assert_eq!(s.request(al, "Newcomer"), Err(Error::Limit("Your friend list is full")));
    }

    #[test]
    fn accepting_respects_the_friend_cap() {
        let s = store();
        let al = raw_account(&s, "Al");
        for i in 0..MAX_FRIENDS {
            let f = raw_account(&s, &format!("Friend{i}"));
            raw_friendship(&s, al, f, true);
        }
        let carol = raw_account(&s, "Carol");
        raw_friendship(&s, carol, al, false);
        assert_eq!(s.accept(al, "Carol"), Err(Error::Limit("Your friend list is full")));
        assert_eq!(s.request(al, "Carol"), Err(Error::Limit("Your friend list is full")));
        assert_eq!(state_of(&s, al, "Carol"), Some(FriendState::Incoming));
    }

    #[test]
    fn blocking_ends_a_friendship_and_drops_requests_both_ways() {
        let s = store();
        let al = raw_account(&s, "Al");
        let bea = raw_account(&s, "Bea");
        let cy = raw_account(&s, "Cy");
        let dee = raw_account(&s, "Dee");
        raw_friendship(&s, al, bea, true);
        s.request(cy, "Al").unwrap();
        s.request(al, "Dee").unwrap();
        for name in ["bea", "Cy", "Dee"] {
            s.block(al, name).unwrap();
        }
        assert!(s.friends(al).unwrap().is_empty());
        for other in [bea, cy, dee] {
            assert!(s.friends(other).unwrap().is_empty());
        }
        assert_eq!(s.blocked(al).unwrap(), ["Bea", "Cy", "Dee"]);
        assert!(s.blocked(bea).unwrap().is_empty(), "a block is one-sided");
        assert!(matches!(s.block(al, "Al"), Err(Error::Invalid(_))));
        assert!(matches!(s.block(al, "Nobody"), Err(Error::Invalid(_))));
    }

    #[test]
    fn a_blocked_players_request_looks_sent_and_never_arrives() {
        let s = store();
        let al = raw_account(&s, "Al");
        let bea = raw_account(&s, "Bea");
        s.block(al, "Bea").unwrap();
        s.request(bea, "Al").unwrap();
        s.request(bea, "Al").unwrap();
        assert_eq!(state_of(&s, bea, "Al"), Some(FriendState::Outgoing));
        assert!(s.friends(al).unwrap().is_empty());
        assert!(matches!(s.accept(al, "Bea"), Err(Error::Invalid(_))), "nothing there to accept");
        assert_eq!(s.request(al, "Bea"), Err(Error::Conflict("You blocked that player. Unblock them first")));
        assert!(s.friends(al).unwrap().is_empty());
        assert_eq!(state_of(&s, bea, "Al"), Some(FriendState::Outgoing));
        // Cancelling works as for any request, and so does blocking back.
        s.remove(bea, "Al").unwrap();
        assert!(s.friends(bea).unwrap().is_empty());
        s.block(bea, "Al").unwrap();
        assert_eq!(s.blocked(al).unwrap(), ["Bea"]);
    }

    #[test]
    fn unblocking_brings_nothing_back() {
        let s = store();
        let al = raw_account(&s, "Al");
        let bea = raw_account(&s, "Bea");
        raw_friendship(&s, al, bea, true);
        s.block(al, "Bea").unwrap();
        s.request(bea, "Al").unwrap();
        s.unblock(al, "Bea").unwrap();
        assert!(s.blocked(al).unwrap().is_empty());
        assert!(s.friends(al).unwrap().is_empty());
        assert!(s.friends(bea).unwrap().is_empty());
        // a later request arrives as usual, and unblocking someone who is not blocked leaves it alone
        s.request(bea, "Al").unwrap();
        s.unblock(al, "Bea").unwrap();
        assert_eq!(state_of(&s, al, "Bea"), Some(FriendState::Incoming));
    }

    #[test]
    fn blocked_requests_take_no_place_among_the_waiting_ones() {
        let s = store();
        let hub = raw_account(&s, "Hub");
        let pest = raw_account(&s, "Pest");
        s.block(hub, "Pest").unwrap();
        s.request(pest, "Hub").unwrap();
        for i in 0..MAX_INCOMING_REQUESTS {
            let from = raw_account(&s, &format!("Sender{i}"));
            s.request(from, "Hub").unwrap();
        }
        // on a full list the blocked player is answered like everybody else
        s.remove(pest, "Hub").unwrap();
        let late = raw_account(&s, "Late");
        for from in [pest, late] {
            assert_eq!(s.request(from, "Hub"), Err(Error::Limit("That player has too many pending requests")));
        }
    }

    #[test]
    fn block_lists_are_capped() {
        let s = store();
        let al = raw_account(&s, "Al");
        for i in 0..MAX_BLOCKS {
            raw_account(&s, &format!("Pest{i}"));
            s.block(al, &format!("Pest{i}")).unwrap();
        }
        raw_account(&s, "Extra");
        assert_eq!(s.block(al, "Extra"), Err(Error::Limit("Your block list is full")));
        s.block(al, "Pest0").unwrap(); // a repeat is no new entry
        s.unblock(al, "Pest0").unwrap();
        s.block(al, "Extra").unwrap();
    }
}
