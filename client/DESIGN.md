# UI structure rules

Applies to every screen: room, browse, quick play, create room, settings, account/profile/friends, library, map dialog, editor panels, practice/training bars, postgame, about/news. Tokens live in `src/style.css`.

## Sections
- A group of related content is a section: a surface panel (`.panel`: background one step off the page, 1px `--line` border, radius and padding from tokens) or a section with a clear divider.
- Headings sit inside their section. Panel headings use one style: `--step-lead`, weight 500, `--ink`. Subheadings inside a panel use `--step-small`, weight 600, `--muted`.
- A side panel or dock is one column of cards. No loose text between cards.
- Helper text sits directly under the control it describes, with the same left edge.
- Destructive actions sit in their own row below a divider.

## Spacing
- Scale: 8 / 12 / 16 / 24 / 32 px.
- Within a group: 8 px. Between controls in a section: 12 px. Between sections in a column: 16 px. Between major page regions: 24 px or 32 px.
- Never use an off-scale value for gaps or padding.

## Page width
- Every page and the lobby share one column, `--page-column`: it grows with the window. No page sets a width of its own.
- Content fills that column. A page with little to show puts its groups side by side or makes its main thing larger (the map in Quick play); it does not leave half the window empty. Only running text keeps a line length (about 70 characters).

## Nothing moves by itself
- A box that can scroll keeps its scrollbar's room at all times (`scrollbar-gutter: stable`), and takes `--thin-scrollbar` off the padding or gap beside it, so its content lines up with and without the scrollbar.
- What a screen does not show is absent from its first frame. It is not shown and then taken away.
- What loads later has its place kept from the first frame (blank cards), so it pushes nothing.
- The screen being left stands still while the next one fades in over it.
- Look at a change of screen frame by frame, in a browser with real scrollbars, in a window as large as players have, signed in and as a guest. A finished screenshot shows none of this (e2e "steady ...").

## Names
- Profile and Account are two things. Profile is a player: your own page, opened from the menu, and the card of any other player. Account is what you sign in with: create it, sign in to it, change its password, download its data, delete it. A link to the page says Profile.

## Icons
- One icon, one meaning, in the whole app: a map is `map`, a fastest time is `timer`, a favourite is `star`, a round is `flag`, leaving is `arrow-left`, ending a match is `circle-stop`, a report is `octagon-alert`.
- The same icon does not repeat for the same thing within one group: a heading, its number and its empty list do not each carry one.
- An empty list inside a titled group is one sentence, without an icon. Only an empty page has a large one.

## Labels
- Players see names, never wire keys. Room settings show the `name` from `src/settings.ts`; `label` is only the key sent to the server.
- Sentence case for labels and headings.

## Keys and pinned parts
- Escape steps back one level: an open dialog closes; else an open question on the page is cancelled (mark its Cancel button `data-escape`); else the page's Back runs (app.ts `escapeBack`). A screen that uses Escape itself calls `preventDefault` in its own listener.
- Anything pinned under the sticky page head uses `top: calc(var(--page-head-h) + <gap>)`, so it pins exactly where it starts at any text size (e2e "pinned parts hold still").

## Both themes
- Check light and dark. Borders and surfaces must meet 3:1 against the page; text must meet 4.5:1 on its surface.
- Panels must not overflow at 200% text size or at 390 px width.
