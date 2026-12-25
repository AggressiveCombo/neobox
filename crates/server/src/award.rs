//! Experience awarded at the end of a game: the original's placement rule and
//! amounts. The server computes them from the authoritative final state, so a
//! client cannot claim more than it earned.

use crate::hub::local_address;
use neobox_sim::settings::mode;
use neobox_sim::state::Round;
use neobox_sim::GameSettings;
use neobox_store::{limit_key, MatchStats};
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const TEAM_RED: f64 = 2.0;
const TEAM_BLUE: f64 = 3.0;

/// Whether player `mine` is on the winning team for a team-mode round.
fn team_won(round: &Round, team: f64) -> bool {
    let decided = round.game_over > -1.0 && (round.objective_team == TEAM_RED || round.objective_team == TEAM_BLUE);
    if decided {
        team == round.objective_team
    } else {
        (team == TEAM_RED && round.red > round.blue) || (team == TEAM_BLUE && round.blue > round.red)
    }
}

/// Place of player `me` (1 = first; -1 when it has none), by game mode.
pub fn placement(round: &Round, game_mode: i32, me: u32) -> i32 {
    let Some(mine) = round.players.get(me) else { return -1 };
    if matches!(game_mode, mode::TEAM_ROUNDS | mode::ENDLESS_TEAMS | mode::LIVES_TEAMS) {
        return if team_won(round, mine.team) { 1 } else { 2 };
    }
    let others = || round.players.iter().filter(move |(id, _)| *id != me).map(|(_, r)| r);
    let ahead = match game_mode {
        mode::KILLS | mode::ENDLESS => others().filter(|r| r.kills > mine.kills).count(),
        mode::ROUNDS => others().filter(|r| r.wins > mine.wins).count(),
        mode::LIVES => {
            if mine.lives > 0.0 {
                0
            } else if mine.lives == 0.0 && mine.eliminated == 0.0 {
                return -1;
            } else {
                others().filter(|r| r.eliminated > mine.eliminated || r.lives > 0.0).count()
            }
        }
        _ => 0,
    };
    1 + ahead as i32
}

/// Award at the end of a custom-room match: `(placement, xp)`, or `None` for
/// a player without a record (a spectator). Team modes report placement 1
/// for a win and 2 otherwise. A match the sim decided names its winning team
/// (a capture, the other team out of lives, the round or score limit); only a
/// match ended early (by the host) falls back to the team ahead on `red`/`blue`.
/// That fallback is not the verdict of a decided Lives teams match: there
/// `red`/`blue` are lives left, often equal when a capture ends it.
pub fn match_award(round: &Round, gs: &GameSettings, me: u32) -> Option<(i32, u32)> {
    let mine = round.players.get(me)?;
    if gs.is_team_mode() {
        let won = team_won(round, mine.team);
        let mut xp: u32 = if won { 75 } else { 25 };
        if gs.game_mode == mode::LIVES_TEAMS {
            // the score to win is the host's to set: ten times is 750, well under what an hour allows
            xp *= 1 + (gs.objective_limit / 25.0).clamp(0.0, 9.0) as u32;
        }
        return Some((if won { 1 } else { 2 }, xp));
    }
    let place = placement(round, gs.game_mode, me);
    let players = round.players.len() as i64;
    let mut xp: i64 = match place {
        1 => 100,
        2 => 50,
        3 => 25,
        p if p >= 4 => 10,
        _ => 0,
    };
    if place > 0 && players > 4 {
        xp += 10 * (players - place as i64);
    }
    Some((place, xp.max(0) as u32))
}

/// Award of one game in a quick-play rotation: `(placement, xp)`.
pub fn quick_award(round: &Round, game_mode: i32, me: u32) -> Option<(i32, u32)> {
    round.players.get(me)?;
    let place = placement(round, game_mode, me);
    let xp = match place {
        1 => 50,
        2 => 25,
        3 => 10,
        p if p >= 4 => 5,
        _ => 0,
    };
    Some((place, xp))
}

/// What one account's profile may grow by in an hour, far above what keen play reaches: a second account of one's own
/// counts as an opponent, so games could otherwise be staged without end. Play time has room for a long game, which is
/// recorded whole at its end.
const HOURLY: MatchStats =
    MatchStats { games: 180, wins: 180, rounds_won: 600, kills: 1500, deaths: 1500, play_seconds: 4 * 3600 };
const HOUR: Duration = Duration::from_secs(3600);

/// When each account's hour began, and what its profile gained in it.
#[derive(Default)]
pub struct HourlyStats(Mutex<HashMap<i64, (Instant, MatchStats)>>);

impl HourlyStats {
    /// What of the game `s` still fits `account`'s hour at `now` (see [`HOURLY`]); `None` once its games are used up.
    pub fn fit(&self, account: i64, s: &MatchStats, now: Instant) -> Option<MatchStats> {
        let mut accounts = self.0.lock().unwrap();
        let (since, had) = accounts.entry(account).or_insert((now, MatchStats::default()));
        if now.duration_since(*since) >= HOUR {
            (*since, *had) = (now, MatchStats::default());
        }
        if had.games >= HOURLY.games {
            return None;
        }
        let fit = |had: &mut i64, more: i64, most: i64| {
            let n = more.min(most - *had).max(0);
            *had += n;
            n
        };
        Some(MatchStats {
            games: fit(&mut had.games, s.games, HOURLY.games),
            wins: fit(&mut had.wins, s.wins, HOURLY.wins),
            rounds_won: fit(&mut had.rounds_won, s.rounds_won, HOURLY.rounds_won),
            kills: fit(&mut had.kills, s.kills, HOURLY.kills),
            deaths: fit(&mut had.deaths, s.deaths, HOURLY.deaths),
            play_seconds: fit(&mut had.play_seconds, s.play_seconds, HOURLY.play_seconds),
        })
    }

    /// Forgets the hours that are over.
    pub fn prune(&self) {
        let now = Instant::now();
        self.0.lock().unwrap().retain(|_, (since, _)| now.duration_since(*since) < HOUR);
    }
}

/// What the sim's counters held for one player at the last tick.
#[derive(Clone, Copy, Default)]
struct Seen {
    kills: f64,
    wins: f64,
    death: f64,
    suicide: f64,
}

/// One player's game so far.
#[derive(Clone, Copy, Default)]
struct Totals {
    kills: i64,
    rounds_won: i64,
    deaths: i64,
    /// Seconds in play (not spectating).
    play_seconds: f64,
}

/// Per-player numbers of a game, counted from the authoritative state after
/// every tick. The sim resets kills and round wins when a round or game
/// starts, so their growth is counted as it happens and a fall means a reset.
#[derive(Default)]
pub struct Tallies {
    seen: HashMap<u32, Seen>,
    totals: HashMap<u32, Totals>,
    /// The address and account behind every seat that was in the match (see [`Tallies::contested`]).
    seats: HashMap<u32, (IpAddr, Option<i64>)>,
}

/// How much a counter grew since `before`. After a reset it holds what came since.
fn grown(before: f64, now: f64) -> i64 {
    if now >= before { (now - before) as i64 } else { now.max(0.0) as i64 }
}

impl Tallies {
    /// Count what happened during one tick of `tick_seconds`.
    pub fn observe(&mut self, round: &Round, tick_seconds: f64) {
        for (id, r) in round.players.iter() {
            let seen = self.seen.entry(id).or_insert(Seen { death: -1.0, suicide: -1.0, ..Seen::default() });
            let t = self.totals.entry(id).or_default();
            t.kills += grown(seen.kills, r.kills);
            t.rounds_won += grown(seen.wins, r.wins);
            // a death or suicide starts the death banner countdown: its timer rises to BANNER_TICKS
            if r.death_timer > seen.death {
                t.deaths += 1;
            }
            if r.suicide_timer > seen.suicide {
                t.deaths += 1;
            }
            // team 0 is a spectator
            if r.team != 0.0 {
                t.play_seconds += tick_seconds;
            }
            *seen = Seen { kills: r.kills, wins: r.wins, death: r.death_timer, suicide: r.suicide_timer };
        }
    }

    /// Seat `id` plays from `ip`, signed in as `account` (`None`: a guest).
    pub fn seat(&mut self, id: u32, ip: IpAddr, account: Option<i64>) {
        self.seats.insert(id, (ip, account));
    }

    /// Whether two who played this game can be two people: two signed-in accounts, or two addresses. A guest at the
    /// same address can be another tab of one person. An address of the server's own network says nothing about who is
    /// there.
    pub fn contested(&self) -> bool {
        let played: Vec<(IpAddr, Option<i64>)> = self
            .totals
            .iter()
            .filter(|(_, t)| t.play_seconds > 0.0)
            .filter_map(|(id, _)| self.seats.get(id).copied())
            .collect();
        played.iter().enumerate().any(|(i, &(ip, account))| {
            played[i + 1..].iter().any(|&(other_ip, other)| match (account, other) {
                (Some(a), Some(b)) => a != b,
                _ => local_address(ip) || limit_key(ip) != limit_key(other_ip),
            })
        })
    }

    /// One game's numbers for player `me`, who finished in `place` (1 = won).
    /// `None` when they never played it.
    pub fn game(&self, me: u32, place: i32) -> Option<MatchStats> {
        let t = self.totals.get(&me).filter(|t| t.play_seconds > 0.0)?;
        Some(MatchStats {
            games: 1,
            wins: i64::from(place == 1),
            rounds_won: t.rounds_won,
            kills: t.kills,
            deaths: t.deaths,
            play_seconds: t.play_seconds as i64,
        })
    }

    /// Start counting the next game of a rotation. The baselines carry on, so
    /// the sim's counters are not counted twice.
    pub fn reset(&mut self) {
        self.totals.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use neobox_sim::state::PlayerRecord;

    fn round(players: &[(u32, f64, f64, f64, f64, f64)]) -> Round {
        let mut r = Round::default();
        for &(id, team, kills, wins, lives, eliminated) in players {
            let rec = PlayerRecord { id: id as f64, team, kills, wins, lives, eliminated, ..PlayerRecord::default() };
            r.players.insert(id, rec);
        }
        r
    }

    fn settings(game_mode: i32) -> GameSettings {
        GameSettings { game_mode, ..GameSettings::default() }
    }

    #[test]
    fn kills_placement_counts_players_ahead() {
        let r = round(&[(0, 1.0, 5.0, 0.0, 0.0, 0.0), (1, 1.0, 3.0, 0.0, 0.0, 0.0), (2, 1.0, 3.0, 0.0, 0.0, 0.0), (3, 1.0, 1.0, 0.0, 0.0, 0.0)]);
        assert_eq!(placement(&r, mode::KILLS, 0), 1);
        // ties share the better place
        assert_eq!(placement(&r, mode::KILLS, 1), 2);
        assert_eq!(placement(&r, mode::KILLS, 2), 2);
        assert_eq!(placement(&r, mode::KILLS, 3), 4);
        assert_eq!(placement(&r, mode::KILLS, 9), -1);
    }

    #[test]
    fn lives_placement_follows_elimination_order() {
        // 0 survives; 1 was eliminated last (higher order), 2 first
        let r = round(&[(0, 1.0, 0.0, 0.0, 2.0, 0.0), (1, 1.0, 0.0, 0.0, 0.0, 2.0), (2, 1.0, 0.0, 0.0, 0.0, 1.0)]);
        assert_eq!(placement(&r, mode::LIVES, 0), 1);
        assert_eq!(placement(&r, mode::LIVES, 1), 2);
        assert_eq!(placement(&r, mode::LIVES, 2), 3);
        // out of lives without an elimination record: no place
        let r = round(&[(0, 1.0, 0.0, 0.0, 0.0, 0.0), (1, 1.0, 0.0, 0.0, 1.0, 0.0)]);
        assert_eq!(placement(&r, mode::LIVES, 0), -1);
    }

    #[test]
    fn rounds_placement_uses_round_wins() {
        let r = round(&[(0, 1.0, 9.0, 1.0, 0.0, 0.0), (1, 1.0, 0.0, 3.0, 0.0, 0.0)]);
        assert_eq!(placement(&r, mode::ROUNDS, 0), 2);
        assert_eq!(placement(&r, mode::ROUNDS, 1), 1);
    }

    #[test]
    fn ffa_amounts_and_large_room_bonus() {
        let small = round(&[(0, 1.0, 3.0, 0.0, 0.0, 0.0), (1, 1.0, 2.0, 0.0, 0.0, 0.0), (2, 1.0, 1.0, 0.0, 0.0, 0.0), (3, 1.0, 0.0, 0.0, 0.0, 0.0)]);
        let gs = settings(mode::KILLS);
        assert_eq!(match_award(&small, &gs, 0), Some((1, 100)));
        assert_eq!(match_award(&small, &gs, 1), Some((2, 50)));
        assert_eq!(match_award(&small, &gs, 2), Some((3, 25)));
        assert_eq!(match_award(&small, &gs, 3), Some((4, 10)));
        // six players: +10 per player behind
        let six: Vec<_> = (0..6).map(|i| (i, 1.0, 10.0 - i as f64, 0.0, 0.0, 0.0)).collect();
        let big = round(&six);
        assert_eq!(match_award(&big, &gs, 0), Some((1, 150)));
        assert_eq!(match_award(&big, &gs, 5), Some((6, 10)));
        assert_eq!(match_award(&big, &gs, 42), None);
    }

    #[test]
    fn team_awards_and_lives_teams_scaling() {
        let mut r = round(&[(0, TEAM_RED, 0.0, 0.0, 0.0, 0.0), (1, TEAM_BLUE, 0.0, 0.0, 0.0, 0.0)]);
        r.red = 3.0;
        r.blue = 1.0;
        let gs = settings(mode::TEAM_ROUNDS);
        assert_eq!(match_award(&r, &gs, 0), Some((1, 75)));
        assert_eq!(match_award(&r, &gs, 1), Some((2, 25)));
        // a draw is not a win
        r.blue = 3.0;
        assert_eq!(match_award(&r, &gs, 0), Some((2, 25)));
        let lives = GameSettings { game_mode: mode::LIVES_TEAMS, objective_limit: 50.0, ..GameSettings::default() };
        r.blue = 0.0;
        assert_eq!(match_award(&r, &lives, 0), Some((1, 225)));
    }

    #[test]
    fn a_huge_score_to_win_pays_no_more_than_ten_times() {
        let mut r = round(&[(0, TEAM_RED, 0.0, 0.0, 0.0, 0.0)]);
        r.red = 1.0;
        let gs = GameSettings { game_mode: mode::LIVES_TEAMS, objective_limit: 1e300, ..GameSettings::default() };
        assert_eq!(match_award(&r, &gs, 0), Some((1, 750)));
    }

    /// Profile numbers are for games between people: one person with two tabs or accounts plays against nobody.
    #[test]
    fn a_game_against_oneself_is_no_contest() {
        let contested = |a: (&str, Option<i64>), b: (&str, Option<i64>)| {
            let mut t = Tallies::default();
            t.observe(&round(&[(0, 1.0, 0.0, 0.0, 0.0, 0.0), (1, 1.0, 0.0, 0.0, 0.0, 0.0)]), 1.0);
            t.seat(0, a.0.parse().unwrap(), a.1);
            t.seat(1, b.0.parse().unwrap(), b.1);
            t.contested()
        };
        assert!(!contested(("203.0.113.1", Some(1)), ("203.0.113.1", None)));
        assert!(!contested(("2001:db8::1", None), ("2001:db8::2", None)));
        assert!(!contested(("203.0.113.1", Some(1)), ("198.51.100.1", Some(1))));
        assert!(contested(("203.0.113.1", Some(1)), ("198.51.100.1", None)));
        // siblings with their own accounts behind one address
        assert!(contested(("203.0.113.1", Some(1)), ("203.0.113.1", Some(2))));
        assert!(contested(("10.0.0.1", Some(1)), ("10.0.0.1", Some(2))));
        assert!(contested(("127.0.0.1", Some(1)), ("127.0.0.1", None)));
    }

    #[test]
    fn decided_team_match_goes_to_the_named_team() {
        // A lone red player captures the flag in Lives teams: the match ends with
        // red named the winner while both teams still hold their 3 lives.
        let mut r = round(&[(0, TEAM_RED, 0.0, 0.0, 0.0, 0.0)]);
        r.red = 3.0;
        r.blue = 3.0;
        r.objective_team = TEAM_RED;
        r.game_over = 0.0;
        let lives = settings(mode::LIVES_TEAMS);
        assert_eq!(match_award(&r, &lives, 0).map(|a| a.0), Some(1));
        // the same verdict for the other team's player
        let mut b = round(&[(0, TEAM_RED, 0.0, 0.0, 0.0, 0.0), (1, TEAM_BLUE, 0.0, 0.0, 0.0, 0.0)]);
        b.red = 3.0;
        b.blue = 3.0;
        b.objective_team = TEAM_BLUE;
        b.game_over = 0.0;
        assert_eq!(match_award(&b, &lives, 0).map(|a| a.0), Some(2));
        assert_eq!(match_award(&b, &lives, 1).map(|a| a.0), Some(1));
    }

    #[test]
    fn quick_amounts() {
        let r = round(&[(0, 1.0, 3.0, 0.0, 0.0, 0.0), (1, 1.0, 2.0, 0.0, 0.0, 0.0), (2, 1.0, 1.0, 0.0, 0.0, 0.0), (3, 1.0, 0.0, 0.0, 0.0, 0.0)]);
        assert_eq!(quick_award(&r, mode::KILLS, 0), Some((1, 50)));
        assert_eq!(quick_award(&r, mode::KILLS, 1), Some((2, 25)));
        assert_eq!(quick_award(&r, mode::KILLS, 2), Some((3, 10)));
        assert_eq!(quick_award(&r, mode::KILLS, 3), Some((4, 5)));

        // Team quick-play awards 1st/50 XP only to the winning team and 2nd/25 XP to losers.
        let mut team = round(&[(0, TEAM_RED, 0.0, 0.0, 0.0, 0.0), (1, TEAM_BLUE, 0.0, 0.0, 0.0, 0.0)]);
        team.red = 2.0;
        team.blue = 0.0;
        team.objective_team = TEAM_RED;
        team.game_over = 0.0;
        assert_eq!(quick_award(&team, mode::LIVES_TEAMS, 0), Some((1, 50)));
        assert_eq!(quick_award(&team, mode::LIVES_TEAMS, 1), Some((2, 25)));

        // Unplaced (-1) players in >4-player matches must not earn large-room bonus XP.
        let unplaced = round(&[
            (0, 1.0, 0.0, 0.0, 0.0, 0.0),
            (1, 1.0, 0.0, 0.0, 1.0, 0.0),
            (2, 1.0, 0.0, 0.0, 0.0, 3.0),
            (3, 1.0, 0.0, 0.0, 0.0, 2.0),
            (4, 1.0, 0.0, 0.0, 0.0, 1.0),
        ]);
        assert_eq!(match_award(&unplaced, &settings(mode::LIVES), 0), Some((-1, 0)));
    }
}
