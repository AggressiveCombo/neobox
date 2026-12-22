//! A player's look beside the main colour: second colour, block pattern or own drawing, title and banner.
//!
//! Ids and unlock levels come from the one catalogue, `client/src/looks.json`. Clients send what they like; others are
//! shown only what [`Look::allowed`] keeps. The client mirrors these rules (`client/src/looks.ts`) for its previews.

use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

/// The second colour until a player picks one.
pub const DEFAULT_COLOR2: u32 = 0x1b1b1b;
/// The pattern of a plain block.
pub const PLAIN: &str = "plain";
/// The pattern that draws the player's own `cells`.
pub const CUSTOM: &str = "custom";
/// A drawing as text: 8 rows of 8 cells, 2 bits a cell, in hexadecimal.
pub const CELLS_LEN: usize = 32;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Look {
    pub color2: u32,
    pub pattern: String,
    /// The drawing of a `custom` pattern, row by row from the top left. Each cell is 2 bits: 0 main colour, 1 second
    /// colour, 2 near-black, 3 near-white.
    pub cells: Option<String>,
    /// Title id, or empty for none.
    pub title: String,
    /// Banner id, or empty for none.
    pub banner: String,
}

impl Default for Look {
    fn default() -> Look {
        Look { color2: DEFAULT_COLOR2, pattern: PLAIN.into(), cells: None, title: String::new(), banner: String::new() }
    }
}

/// What a moderator has taken away from an account's drawing.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct DrawingRule {
    /// The account may not show a drawing at all.
    pub blocked: bool,
    /// A removed drawing (its cells, lower case; empty: none), not shown again.
    pub removed: String,
}

#[derive(Deserialize)]
struct Item {
    id: String,
    level: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Catalogue {
    draw_level: u32,
    patterns: Vec<Item>,
    banners: Vec<Item>,
    titles: Vec<Item>,
}

static CATALOGUE: LazyLock<Catalogue> =
    LazyLock::new(|| serde_json::from_str(include_str!("../../../client/src/looks.json")).expect("client/src/looks.json"));

/// Whether `text` is a drawing: [`CELLS_LEN`] hexadecimal digits.
pub fn valid_cells(text: &str) -> bool {
    text.len() == CELLS_LEN && text.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Look {
    /// What an account of `level` (0: a guest) under `rule` shows of this look; the rest is the default. Guests have
    /// the second colour and the level 1 patterns; titles, banners and drawings need an account.
    pub fn allowed(&self, level: u32, rule: &DrawingRule) -> Look {
        let c = &*CATALOGUE;
        let has = |items: &[Item], id: &str, level: u32| items.iter().any(|i| i.id == id && i.level <= level);
        let cells = self.cells.as_deref().filter(|cells| {
            self.pattern == CUSTOM && level >= c.draw_level && !rule.blocked && valid_cells(cells) && !cells.eq_ignore_ascii_case(&rule.removed)
        });
        let pattern = if cells.is_some() {
            CUSTOM
        } else if has(&c.patterns, &self.pattern, level.max(1)) {
            &self.pattern
        } else {
            PLAIN
        };
        let keep = |items: &[Item], id: &String| if has(items, id, level) { id.clone() } else { String::new() };
        Look {
            color2: self.color2 & 0xffffff,
            pattern: pattern.into(),
            cells: cells.map(str::to_ascii_lowercase),
            title: keep(&c.titles, &self.title),
            banner: keep(&c.banners, &self.banner),
        }
    }

    /// This look without unknown ids or a malformed drawing: what a server keeps of what a client sends.
    pub fn known(&self) -> Look {
        self.allowed(u32::MAX, &DrawingRule::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DRAWING: &str = "0123456789abcdef0123456789abcdef";

    fn look(pattern: &str, cells: Option<&str>, title: &str, banner: &str) -> Look {
        Look { color2: 0x123456, pattern: pattern.into(), cells: cells.map(Into::into), title: title.into(), banner: banner.into() }
    }

    fn at(look: &Look, level: u32) -> Look {
        look.allowed(level, &DrawingRule::default())
    }

    #[test]
    fn unknown_ids_and_bad_drawings_fall_back_to_the_default() {
        let bad = look("nope", None, "nope", "nope");
        assert_eq!(bad.known(), Look { color2: 0x123456, ..Look::default() });
        for cells in ["", "0123", &DRAWING[1..], &format!("{DRAWING}0"), "g123456789abcdef0123456789abcdef"] {
            assert_eq!(look(CUSTOM, Some(cells), "", "").known().pattern, PLAIN, "{cells:?}");
        }
        assert_eq!(look(CUSTOM, None, "", "").known().pattern, PLAIN);
        assert_eq!(Look { color2: 0xff123456, ..Look::default() }.known().color2, 0x123456);
        // a preset keeps no drawing
        assert_eq!(look("halves", Some(DRAWING), "", "").known().cells, None);
        assert_eq!(look(CUSTOM, Some(&DRAWING.to_uppercase()), "", "").known().cells.as_deref(), Some(DRAWING));
    }

    #[test]
    fn locked_items_are_replaced_until_the_level_unlocks_them() {
        let wanted = look("stripes", None, "grappler", "lava");
        assert_eq!(at(&wanted, 5), Look { color2: 0x123456, ..Look::default() });
        assert_eq!(at(&wanted, 9), Look { pattern: "stripes".into(), ..at(&wanted, 5) });
        assert_eq!(at(&wanted, 10), look("stripes", None, "grappler", ""));
        assert_eq!(at(&wanted, 17), wanted);
        // drawing unlocks at level 3
        let drawn = look(CUSTOM, Some(DRAWING), "", "");
        assert_eq!(at(&drawn, 2).pattern, PLAIN);
        assert_eq!(at(&drawn, 3), drawn);
    }

    #[test]
    fn guests_get_the_second_colour_and_level_one_patterns_only() {
        assert_eq!(at(&look("halves", None, "newcomer", "sky"), 0), look("halves", None, "", ""));
        assert_eq!(at(&look("frame", None, "", ""), 0).pattern, PLAIN);
        assert_eq!(at(&look(CUSTOM, Some(DRAWING), "", ""), 0).cells, None);
        assert_eq!(at(&look("halves", None, "newcomer", "sky"), 1), look("halves", None, "newcomer", "sky"));
    }

    #[test]
    fn a_removed_or_blocked_drawing_is_not_shown() {
        let drawn = look(CUSTOM, Some(DRAWING), "", "");
        let removed = DrawingRule { blocked: false, removed: DRAWING.into() };
        assert_eq!(drawn.allowed(10, &removed).pattern, PLAIN);
        let upper = look(CUSTOM, Some(&DRAWING.to_uppercase()), "", "");
        assert_eq!(upper.allowed(10, &removed).pattern, PLAIN, "upper case is the same drawing");
        let other = look(CUSTOM, Some("ffffffffffffffffffffffffffffffff"), "", "");
        assert_eq!(other.allowed(10, &removed), other, "a new drawing may be shown");
        let blocked = DrawingRule { blocked: true, removed: String::new() };
        assert_eq!(other.allowed(10, &blocked).pattern, PLAIN);
        assert_eq!(look("halves", None, "", "").allowed(10, &blocked).pattern, "halves", "a preset is not a drawing");
    }

    #[test]
    fn the_catalogue_has_the_default_and_no_custom_entry() {
        assert!(CATALOGUE.patterns.iter().any(|p| p.id == PLAIN && p.level == 1));
        assert!(CATALOGUE.patterns.iter().all(|p| p.id != CUSTOM));
    }
}
