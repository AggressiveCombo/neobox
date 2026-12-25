//! The repeat-spam guard for chat.

use std::collections::{HashMap, VecDeque};
use std::hash::Hash;
use std::time::{Duration, Instant};

/// Window in which a repeated line from the same sender counts as spam.
const REPEAT_WINDOW: Duration = Duration::from_secs(30);
/// Repeats of one line each person behind a sender may make inside [`REPEAT_WINDOW`]; the next one is refused.
const REPEAT_MAX: usize = 2;

/// Spam guard: refuses the third repeat of a line from one sender within
/// [`REPEAT_WINDOW`]. A repeat is the same line up to case, spacing, punctuation and
/// stretched letters ("mango", "Mangooo!"), or one edit away per five characters
/// ("mango1", "mango2"). Refused lines are not recorded.
pub struct RepeatGuard<K> {
    recent: HashMap<K, VecDeque<(Vec<char>, Instant)>>,
}

impl<K: Eq + Hash + Clone> RepeatGuard<K> {
    pub fn new() -> Self {
        Self { recent: HashMap::new() }
    }

    /// `false` when `text` is refused; `true` when it is allowed and recorded. `people`: how many write as `who`.
    pub fn allow(&mut self, who: &K, text: &str, now: Instant, people: usize) -> bool {
        // a sender quiet for the window is the same as an unknown one
        if self.recent.len() > 256 {
            self.recent.retain(|_, q| q.back().is_some_and(|(_, t)| now.duration_since(*t) <= REPEAT_WINDOW));
        }
        let key = repeat_key(text);
        let q = self.recent.entry(who.clone()).or_default();
        while q.front().is_some_and(|(_, t)| now.duration_since(*t) > REPEAT_WINDOW) {
            q.pop_front();
        }
        if q.iter().filter(|(m, _)| similar(m, &key)).count() >= REPEAT_MAX * people.max(1) {
            return false;
        }
        q.push_back((key, now));
        true
    }
}

impl<K: Eq + Hash + Clone> Default for RepeatGuard<K> {
    fn default() -> Self {
        Self::new()
    }
}

/// The line reduced to what a reader sees as its content: lower case, without spaces and
/// ASCII punctuation, with runs of one character collapsed. A line of only those (":)")
/// keys on itself, so punctuation spam is still caught.
fn repeat_key(text: &str) -> Vec<char> {
    let mut key: Vec<char> = Vec::new();
    for c in text.chars().filter(|c| !c.is_whitespace() && !c.is_ascii_punctuation()).flat_map(char::to_lowercase) {
        if key.last() != Some(&c) {
            key.push(c);
        }
    }
    if key.is_empty() {
        key = text.chars().filter(|c| !c.is_whitespace()).collect();
    }
    key
}

/// Equal keys, or keys of five or more characters within one edit per five characters.
fn similar(a: &[char], b: &[char]) -> bool {
    if a == b {
        return true;
    }
    let budget = a.len().max(b.len()) / 5;
    budget > 0 && a.len().abs_diff(b.len()) <= budget && edit_distance(a, b) <= budget
}

/// Levenshtein distance (insert, delete, substitute), one row at a time.
fn edit_distance(a: &[char], b: &[char]) -> usize {
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.iter().enumerate() {
        let mut diag = row[0];
        row[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let next = (row[j + 1] + 1).min(row[j] + 1).min(diag + usize::from(ca != cb));
            diag = row[j + 1];
            row[j + 1] = next;
        }
    }
    row[b.len()]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn third_repeat_is_refused_and_window_resets() {
        let mut g = RepeatGuard::new();
        let t0 = Instant::now();
        assert!(g.allow(&1, "hello", t0, 1));
        assert!(g.allow(&1, "Hello  ", t0, 1));
        assert!(!g.allow(&1, "hello", t0 + Duration::from_secs(5), 1));
        assert!(g.allow(&2, "hello", t0, 1), "another sender is not affected");
        assert!(g.allow(&1, "hello", t0 + Duration::from_secs(31), 1));
        // two people behind one sender have two allowances
        assert!(g.allow(&2, "hello", t0, 2) && g.allow(&2, "hello", t0, 2) && g.allow(&2, "hello", t0, 2));
        assert!(!g.allow(&2, "hello", t0, 2));
    }

    #[test]
    fn quiet_senders_are_forgotten() {
        let mut g = RepeatGuard::new();
        let t0 = Instant::now();
        for who in 0..300 {
            g.allow(&who, "hello", t0, 1);
        }
        g.allow(&1000, "hello", t0 + Duration::from_secs(31), 1);
        assert_eq!(g.recent.len(), 1);
    }

    #[test]
    fn variations_of_one_line_count_as_repeats() {
        let t0 = Instant::now();
        for (a, b, c) in [
            ("mango", "mangoo", "mangooo"),
            ("mango", "Mango!", "m a n g o"),
            ("mango1", "mango2", "mango3"),
            ("buy my map", "buy my map!!", "buy  my mapp"),
            (":)", ":)", ": )"),
        ] {
            let mut g = RepeatGuard::new();
            assert!(g.allow(&1, a, t0, 1));
            assert!(g.allow(&1, b, t0, 1));
            assert!(!g.allow(&1, c, t0, 1), "{a} / {b} / {c}");
        }
    }

    #[test]
    fn different_lines_are_not_repeats() {
        let t0 = Instant::now();
        let mut g = RepeatGuard::new();
        for line in ["gg", "gl", "go", "go left", "go right", "ok", "no", "yes", "mango", "banana", "mangos are good"] {
            assert!(g.allow(&1, line, t0, 1), "{line}");
        }
    }
}
