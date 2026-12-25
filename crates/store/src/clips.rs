//! Clips: short replays of recorded matches, played behind the main menu.
//! At most [`MAX_CLIPS`] are kept. When the list is full, an upload drops the oldest
//! clip of whoever holds the most, all guests counting as one.

use crate::notifications::notify_decision;
use crate::reports::DELETED;
use crate::sanctions::reason_text;
use crate::{Error, Result, Store, now};
use neobox_net::Replay;
use rusqlite::{Connection, OptionalExtension, params};

/// Largest accepted clip (bytes of replay JSON).
pub const MAX_CLIP_BYTES: usize = 256 * 1024;
/// Clips kept.
pub const MAX_CLIPS: usize = 500;

/// A clip without its data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipSummary {
    pub id: i64,
    pub recorder: String,
    pub map_name: String,
    /// Unix seconds.
    pub created: i64,
    /// Bytes of replay JSON.
    pub size: i64,
}

/// Replace the name of everyone in the recording but the recorder with
/// "Player N". Uploads were stored like this until they kept the names.
fn anonymise_replay(replay: &mut Replay, recorder: &str) {
    for (i, (_, name)) in replay.names.iter_mut().enumerate() {
        if name != recorder {
            *name = format!("Player {}", i + 1);
        }
    }
}

/// Run `edit` over the recording of each clip in `ids`, with the clip's
/// recorder. A clip that no longer parses cannot be played, so it goes.
fn rewrite_replays(db: &Connection, ids: Vec<i64>, mut edit: impl FnMut(&mut Replay, &str)) -> Result<()> {
    // one at a time: together they can be more than a small server's memory wants
    for id in ids {
        let (recorder, data) = db.query_row("SELECT recorder, data FROM clips WHERE id = ?1", [id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
        })?;
        match Replay::from_json(&data) {
            Ok(mut replay) => {
                edit(&mut replay, &recorder);
                db.execute("UPDATE clips SET data = ?1 WHERE id = ?2", params![replay.to_json().into_bytes(), id])?;
            }
            Err(_) => {
                db.execute("DELETE FROM clips WHERE id = ?1", [id])?;
            }
        }
    }
    Ok(())
}

/// Migration of that time: the clips stored before it, in the same form.
pub(crate) fn anonymise_stored_clips(db: &Connection) -> Result<()> {
    let ids = db
        .prepare("SELECT id FROM clips")?
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rewrite_replays(db, ids, anonymise_replay)
}

/// Give a renamed account its new name in the list of clips and in every
/// recording it plays in: the menu shows the names while it plays them.
pub(crate) fn rename_player(db: &Connection, account: i64, old: &str, new: &str) -> Result<()> {
    db.execute("UPDATE clips SET recorder = ?1 WHERE account_id = ?2", params![new, account])?;
    let since = db.query_row("SELECT created FROM accounts WHERE id = ?1", [account], |r| r.get(0))?;
    replace_name(db, old, new, since)
}

/// Before an account is deleted: its clips go, and its name goes from the clips others recorded.
pub(crate) fn forget_player(db: &Connection, account: i64) -> Result<()> {
    db.execute("DELETE FROM clips WHERE account_id = ?1", [account])?;
    let found: Option<(String, i64)> = db
        .query_row("SELECT name, created FROM accounts WHERE id = ?1", [account], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    found.map_or(Ok(()), |(name, since)| replace_name(db, &name, DELETED, since))
}

/// Nobody else can play under an account's name, so the name alone finds its player in a recording,
/// but only since the account was made (`since`): before, a guest may have played under it.
fn replace_name(db: &Connection, old: &str, new: &str, since: i64) -> Result<()> {
    // only the clips that hold the name are decoded; names need no JSON escapes
    let ids = db
        .prepare("SELECT id FROM clips WHERE created >= ?2 AND instr(data, ?1) > 0")?
        .query_map(params![format!("\"{old}\"").into_bytes(), since], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rewrite_replays(db, ids, |replay, _| {
        for (_, name) in replay.names.iter_mut().filter(|(_, name)| name == old) {
            new.clone_into(name);
        }
    })
}

impl Store {
    /// Store a clip, making room for it when [`MAX_CLIPS`] are kept already. Returns
    /// the new clip's id.
    pub fn add_clip(&self, account: Option<i64>, recorder: &str, map_name: &str, data: &[u8]) -> Result<i64> {
        if data.len() > MAX_CLIP_BYTES {
            return Err(Error::Limit("Clip is too large"));
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO clips (account_id, recorder, map_name, data, created) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![account, recorder, map_name, data, now()],
        )?;
        let id = tx.last_insert_rowid();
        // The oldest of whoever holds the most (guests are one group; on a tie, whoever has the oldest), so that
        // nobody can push out the clips of those who hold fewer.
        tx.execute(
            "DELETE FROM clips WHERE (SELECT COUNT(*) FROM clips) > ?1 AND id = \
             (SELECT MIN(id) FROM clips GROUP BY account_id ORDER BY COUNT(*) DESC, MIN(id) LIMIT 1)",
            params![MAX_CLIPS as i64],
        )?;
        tx.commit()?;
        Ok(id)
    }

    /// Up to `limit` clips, newest first, with ids below `before` (all when
    /// `None`).
    pub fn clips(&self, before: Option<i64>, limit: usize) -> Result<Vec<ClipSummary>> {
        let db = self.db();
        let mut stmt = db.prepare_cached(
            "SELECT id, recorder, map_name, created, length(data) FROM clips WHERE id < ?1 ORDER BY id DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![before.unwrap_or(i64::MAX), limit as i64], |r| {
            Ok(ClipSummary {
                id: r.get(0)?,
                recorder: r.get(1)?,
                map_name: r.get(2)?,
                created: r.get(3)?,
                size: r.get(4)?,
            })
        })?;
        let clips = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(clips)
    }

    /// The replay JSON of a clip.
    pub fn clip_data(&self, id: i64) -> Result<Vec<u8>> {
        let data: Option<Vec<u8>> =
            self.db().prepare_cached("SELECT data FROM clips WHERE id = ?1")?.query_row([id], |r| r.get(0)).optional()?;
        data.ok_or(Error::NotFound)
    }

    /// Admin removal of a clip. A recorder with an account is told why.
    pub fn remove_clip(&self, id: i64, reason: &str, reported: bool) -> Result<()> {
        let reason = reason_text(reason)?;
        let mut db = self.db();
        let tx = db.transaction()?;
        let (account, map) = tx
            .query_row("SELECT account_id, map_name FROM clips WHERE id = ?1", [id], |r| {
                Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, String>(1)?))
            })
            .optional()?
            .ok_or(Error::NotFound)?;
        tx.execute("DELETE FROM clips WHERE id = ?1", [id])?;
        if let Some(account) = account {
            let what = format!("Your clip on the map \"{map}\" was removed.");
            notify_decision(&tx, account, &what, reason, reported)?;
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{raw_account, store};

    #[test]
    fn clips_list_newest_first_in_pages() {
        let s = store();
        let a = raw_account(&s, "rec");
        let ids: Vec<i64> = (0..5).map(|i| s.add_clip(Some(a), "rec", &format!("map {i}"), b"{}").unwrap()).collect();
        let first = s.clips(None, 3).unwrap();
        assert_eq!(first.iter().map(|c| c.id).collect::<Vec<_>>(), vec![ids[4], ids[3], ids[2]]);
        assert_eq!((first[0].recorder.as_str(), first[0].map_name.as_str(), first[0].size), ("rec", "map 4", 2));
        let rest = s.clips(Some(ids[2]), 3).unwrap();
        assert_eq!(rest.iter().map(|c| c.id).collect::<Vec<_>>(), vec![ids[1], ids[0]]);
    }

    #[test]
    fn clip_data_round_trips_and_guests_may_upload() {
        let s = store();
        let id = s.add_clip(None, "guest", "Arena", b"replay json").unwrap();
        assert_eq!(s.clip_data(id).unwrap(), b"replay json");
        assert!(matches!(s.clip_data(id + 1), Err(Error::NotFound)));
    }

    #[test]
    fn removing_a_clip_tells_its_recorder_why() {
        let s = store();
        let a = raw_account(&s, "rec");
        let mine = s.add_clip(Some(a), "rec", "Arena", b"{}").unwrap();
        let guests = s.add_clip(None, "x", "m", b"{}").unwrap();
        assert!(matches!(s.remove_clip(mine, "  ", false), Err(Error::Invalid(_))));
        s.remove_clip(mine, "Shows cheating.", true).unwrap();
        s.remove_clip(guests, "Spam", false).unwrap();
        assert!(s.clips(None, 10).unwrap().is_empty());
        let told: Vec<String> = s.list_notifications(a).unwrap().into_iter().map(|n| n.body).collect();
        assert_eq!(
            told,
            ["Your clip on the map \"Arena\" was removed. Reason: Shows cheating. This followed a report. \
              To appeal, write to neobox@aggressivecombo.com; you can also go to court."]
        );
        assert!(matches!(s.remove_clip(mine, "again", false), Err(Error::NotFound)));
    }

    fn recording(names: &[(u32, &str)]) -> Replay {
        Replay {
            version: neobox_net::REPLAY_VERSION,
            start: neobox_net::MatchStart {
                seed: 1,
                start_tick: 0,
                tick_hz: 30.0,
                players: Vec::new(),
                settings: neobox_sim::GameSettings::default(),
                maps: Vec::new(),
                intro: false,
                rotation: false,
            },
            names: names.iter().map(|&(id, name)| (id, name.into())).collect(),
            first_tick: 0,
            snapshot: None,
            held: Vec::new(),
            ticks: String::new(),
            checkpoints: Vec::new(),
        }
    }

    #[test]
    fn a_rename_and_a_deletion_reach_every_clip_the_account_plays_in() {
        let s = store();
        let a = raw_account(&s, "Rude");
        let data = recording(&[(0, "Ann"), (1, "Rude"), (2, "Rude2")]).to_json().into_bytes();
        let own = s.add_clip(Some(a), "Rude", "Arena", &data).unwrap();
        let other = s.add_clip(None, "Ann", "Arena", &data).unwrap();
        let names = |id: i64| -> Vec<String> {
            Replay::from_json(&s.clip_data(id).unwrap()).unwrap().names.into_iter().map(|(_, name)| name).collect()
        };
        s.admin_rename_account(a, "Polite", "Offensive name", false).unwrap();
        let recorders: Vec<String> = s.clips(None, 2).unwrap().into_iter().map(|c| c.recorder).collect();
        assert_eq!(recorders, ["Ann", "Polite"]);
        assert_eq!(names(own), ["Ann", "Polite", "Rude2"]);
        assert_eq!(names(other), ["Ann", "Polite", "Rude2"]);
        s.admin_delete_account(a).unwrap();
        assert!(matches!(s.clip_data(own), Err(Error::NotFound)));
        assert_eq!(names(other), ["Ann", "Deleted player", "Rude2"]);
    }

    #[test]
    fn a_clip_from_before_the_account_keeps_the_guests_name() {
        let s = store();
        let data = recording(&[(0, "Ann"), (1, "Zed")]).to_json().into_bytes();
        let old = s.add_clip(None, "Ann", "Arena", &data).unwrap();
        let zed = raw_account(&s, "Zed");
        s.db().execute("UPDATE accounts SET created = ?1 WHERE id = ?2", params![now() + 60, zed]).unwrap();
        s.admin_rename_account(zed, "Polite", "Offensive name", false).unwrap();
        s.admin_delete_account(zed).unwrap();
        assert_eq!(s.clip_data(old).unwrap(), data);
    }

    #[test]
    fn oversized_clips_are_refused() {
        let s = store();
        let big = vec![b'x'; MAX_CLIP_BYTES + 1];
        assert!(matches!(s.add_clip(None, "x", "m", &big), Err(Error::Limit(_))));
        assert!(s.clips(None, 10).unwrap().is_empty());
    }

    #[test]
    fn only_the_newest_clips_are_kept() {
        let s = store();
        let first = s.add_clip(None, "x", "m", b"{}").unwrap();
        for _ in 0..MAX_CLIPS {
            s.add_clip(None, "x", "m", b"{}").unwrap();
        }
        assert_eq!(s.clips(None, usize::MAX).unwrap().len(), MAX_CLIPS);
        assert!(matches!(s.clip_data(first), Err(Error::NotFound)));
    }

    #[test]
    fn a_flood_of_clips_pushes_out_only_its_own() {
        let s = store();
        let add = |account: Option<i64>| s.add_clip(account, "x", "m", b"{}").unwrap();
        let bo = add(Some(raw_account(&s, "Bo")));
        let guest = add(None);
        let flooder = Some(raw_account(&s, "rec"));
        let first = add(flooder);
        for _ in 3..MAX_CLIPS {
            add(flooder);
        }
        assert!(s.clip_data(first).is_ok(), "nothing is dropped while there is room");
        let last = add(flooder);
        assert!(matches!(s.clip_data(first), Err(Error::NotFound)));
        assert!(s.clip_data(bo).is_ok() && s.clip_data(guest).is_ok() && s.clip_data(last).is_ok());
    }

    #[test]
    fn guests_count_as_one_holder_and_a_tie_costs_the_oldest_clip() {
        let s = store();
        let mut accounts = 0;
        let mut of_a_new_account = || {
            accounts += 1;
            s.add_clip(Some(raw_account(&s, &format!("rec{accounts}"))), "rec", "m", b"{}").unwrap()
        };
        let oldest = of_a_new_account();
        let guest = s.add_clip(None, "x", "m", b"{}").unwrap();
        s.add_clip(None, "y", "m", b"{}").unwrap();
        for _ in 3..=MAX_CLIPS {
            of_a_new_account();
        }
        assert!(matches!(s.clip_data(guest), Err(Error::NotFound)), "two of guests are more than one of an account");
        assert!(s.clip_data(oldest).is_ok());
        of_a_new_account();
        assert!(matches!(s.clip_data(oldest), Err(Error::NotFound)), "all hold one now");
    }
}
