//! Christmas on what the server writes itself: the preview image of shared links, the 404 page and the status page, from
//! December 1 to January 6 (UTC). The game dresses itself (`client/src/ui/season.ts`). Everything else stays in its place,
//! so the usual look is back by itself on January 7.

use crate::{rotation, ticket};
use std::borrow::Cow;

/// The stylesheet the server's own pages get at Christmas (`client/public/season/pages.css`).
const STYLES: &str = "<link rel=\"stylesheet\" href=\"/season/pages.css\">\n</head>";

fn is_christmas(unix: i64) -> bool {
    let date = rotation::datetime(unix);
    let day = &date[5..10];
    day >= "12-01" || day <= "01-06"
}

fn now() -> bool {
    is_christmas(ticket::now() as i64)
}

/// The image link previews show, a file of the client.
pub fn preview_image() -> &'static str {
    if now() { "/og-christmas.png" } else { "/og.png" }
}

/// A page of the server's own, dressed for the season.
pub fn page(html: &'static str) -> Cow<'static, str> {
    if now() { Cow::Owned(html.replacen("</head>", STYLES, 1)) } else { Cow::Borrowed(html) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn christmas_lasts_from_december_1_to_january_6() {
        // 2026-11-30 23:59:59, 2026-12-01, 2026-12-25, 2027-01-06 23:59:59, 2027-01-07 (UTC)
        let days = [1_796_083_199, 1_796_083_200, 1_798_156_800, 1_799_279_999, 1_799_280_000];
        assert_eq!(days.map(is_christmas), [false, true, true, true, false]);
    }
}
