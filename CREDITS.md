# Credits

Third-party assets shipped with neobox, with their authors, licences and source pages. The About screen (`client/src/ui/screens/about.ts`, `THIRD_PARTY`) lists the same entries, except the maps and libraries. Add a section per asset group and keep both places in step.

## Music

### Menu music: `client/public/music/menu.mp3`

- Title: "Electronic music / chiptune 3"
- Author: 2D_PlatformerGuy
- Licence: CC0 1.0 Universal (public domain dedication), https://creativecommons.org/publicdomain/zero/1.0/
- Source: https://opengameart.org/content/electronic-music-chiptune-3
- Changes: decoded from the WAV, a 2 s equal-power crossfade joins the end of the track into its start so it loops seamlessly, loudness-normalised to -18 LUFS integrated, transcoded to 44.1 kHz stereo MP3 at 96 kb/s.

### Match music: `client/public/music/match-1.mp3`, `client/public/music/match-2.mp3`

- Titles: "Action2 - Army Approaching" (match-1), "Action3 - Preparing For Battle" (match-2)
- Author: Juhani Junkala (packaged by SubspaceAudio)
- Licence: CC0 1.0 Universal (public domain dedication), https://creativecommons.org/publicdomain/zero/1.0/
- Source: https://opengameart.org/content/jrpg-pack-5-action (JRPG Music Pack #5 [Action])
- Changes: decoded from the OGG, loudness-normalised to -20 LUFS integrated, transcoded to 44.1 kHz stereo MP3 at 96 kb/s. Played in order as the in-match playlist.

## Sound effects

### Every sound effect: `client/public/sfx/*.mp3`

- Recordings shared on Freesound, https://freesound.org, listed below with the clips made from each.
- Licence: CC0 1.0 Universal (public domain dedication), https://creativecommons.org/publicdomain/zero/1.0/
- Changes: cut to one hit, layered, filtered, tuned and transcoded to MP3. `client/src/sfx-levels.ts` maps clips to events.

- "Crate Break 4.wav" by kevinkace, https://freesound.org/people/kevinkace/sounds/66780/ (death)
- "Wood_Knocks_Muffled_1.aif" by RutgerMuller, https://freesound.org/people/RutgerMuller/sounds/104002/ (impact-body)
- "Water Drop Sound.wav" by metaepitome, https://freesound.org/people/metaepitome/sounds/165206/ (chat)
- "Pop sound" by deraj, https://freesound.org/people/deraj/sounds/202230/ (jump, air-jump)
- "Mute Guitar Bass Kick Hit Percussion.wav" by afleetingspeck, https://freesound.org/people/afleetingspeck/sounds/246286/ (death)
- "BOOMING PUNCHY EXPLOSION - close, big SCHOEPS MK41.wav" by misosound, https://freesound.org/people/misosound/sounds/251759/ (explosion)
- "Body fall_01.wav" by deleted_user_2104797, https://freesound.org/people/deleted_user_2104797/sounds/346695/ (hurt)
- "Umbrella Open, fast" by Kinoton, https://freesound.org/people/Kinoton/sounds/351411/ (parachute)
- "Claves_Oneshot_Smartphone_Recording_02" by cabled_mess, https://freesound.org/people/cabled_mess/sounds/368521/ (tick, go)
- "Marimba - F#5 (Marimba_hit_Outrigger_G4_loud_01.wav)" by sgossner, https://freesound.org/people/sgossner/sounds/373586/ (go, kill, checkpoint, capture, captured, last-life, round-win, round-lose, round-draw, finish, fanfare, victory, defeat, join, leave, starting, notify)
- "mechanical key hard.wav" by bigmonmulgrew, https://freesound.org/people/bigmonmulgrew/sounds/378085/ (click)
- "20170101 Light Switch ON" by kijjaz, https://freesound.org/people/kijjaz/sounds/378872/ (toggle)
- "Swing Woosh" by Jofae, https://freesound.org/people/Jofae/sounds/389590/ (air-jump, push-miss)
- "Swinging staff whoosh (strong) 04.wav" by Nightflame, https://freesound.org/people/Nightflame/sounds/422513/ (bat-swing)
- "Breaking ice - small 1" by Aurelon, https://freesound.org/people/Aurelon/sounds/422618/ (freeze)
- "Whoosh #1" by Kinoton, https://freesound.org/people/Kinoton/sounds/427823/ (throw)
- "Burner Gas Flame Sound (24Bit/48kHz)" by neilraouf, https://freesound.org/people/neilraouf/sounds/435643/ (ghost, rocket-charge)
- "Hit a ball" by Breviceps, https://freesound.org/people/Breviceps/sounds/457039/ (bat-hit)
- "BasketballBounce.wav" by Blankened, https://freesound.org/people/Blankened/sounds/505628/ (bounce)
- "Air Rifle Shot.wav" by aidansamuel, https://freesound.org/people/aidansamuel/sounds/540127/ (rocket-fire, turret)
- "two door knock.m4a" by melakoma, https://freesound.org/people/melakoma/sounds/541271/ (kill, error)
- "CDOG_small_box_thud.wav" by CANADIAN_DOG, https://freesound.org/people/CANADIAN_DOG/sounds/575290/ (impact)
- "Cannon explosion sound 4" by SamsterBirdies, https://freesound.org/people/SamsterBirdies/sounds/621003/ (explosion)
- "Putting a pencil on paper to write" by ani_music, https://freesound.org/people/ani_music/sounds/632474/ (scroll)
- "hollow plastic box, dropped" by Lemato, https://freesound.org/people/Lemato/sounds/697092/ (impact-plate)
- "Grab Item" by Err0rC0de, https://freesound.org/people/Err0rC0de/sounds/704749/ (grab)
- "WD-40 quarter Full - Finger tapping 6 (mono contact mic)" by Sadiquecat, https://freesound.org/people/Sadiquecat/sounds/739932/ (push-empty, hover)
- "Page turned" by Beussa, https://freesound.org/people/Beussa/sounds/749880/ (open, close)
- "BubblePopping" by Sess8it, https://freesound.org/people/Sess8it/sounds/762781/ (spawn)
- "Keyboard_Tactile_8" by StavSounds, https://freesound.org/people/StavSounds/sounds/766639/ (tab, slider)
- "OBJPBag-Int_FourHitPunchingBag_Zus_OwSFX_Hard" by ZusIsKing, https://freesound.org/people/ZusIsKing/sounds/766864/ (push-hit)
- "Sports Tennis Ball Bouncing" by amsaenz03, https://freesound.org/people/amsaenz03/sounds/788264/ (bounce)
- "Rocket Launch" by qubodup, https://freesound.org/people/qubodup/sounds/840511/ (rocket-fire)
- "Whoosh - Long Bamboo stick - OS ST 13" by Sadiquecat, https://freesound.org/people/Sadiquecat/sounds/855844/ (dash, ghost)

## Fonts

### Typeface: `client/public/fonts/hanken-grotesk-*.woff2`

- Typeface: Hanken Grotesk (variable, weights 300-800), Copyright 2021 The Hanken Grotesk Project Authors
- Licence: SIL Open Font License 1.1, https://openfontlicense.org (copy in `client/public/fonts/LICENSE-hanken-grotesk.txt`)
- Source: https://github.com/marcologous/hanken-grotesk (the latin and latin-ext WOFF2 subsets served by Google Fonts)

### Readable typeface: `client/public/fonts/opendyslexic-*.woff2`

- Typeface: OpenDyslexic, Copyright 2019 Abbie Gonzalez (Reserved Font Name OpenDyslexic)
- Licence: SIL Open Font License 1.1, https://openfontlicense.org (copy in `client/public/fonts/LICENSE-opendyslexic.txt`)
- Source: https://github.com/antijingoist/opendyslexic (regular and bold WOFF2)

## Images

### Country flags: `client/public/flags/`

- Artwork: flag-icons 7.2.3, 4x3 SVGs, Copyright (c) 2013 Panayiotis Lipiridis
- Licence: MIT, https://github.com/lipis/flag-icons/blob/main/LICENSE (copy in `client/public/flags/LICENSE-flag-icons.txt`)
- Source: https://github.com/lipis/flag-icons (generated by `tools/flags/fetch.mjs`)

### Interface icons: `client/src/ui/icons.ts`

- Artwork: Lucide 0.469.0 (`lucide-static`), Copyright (c) Lucide Contributors 2022; portions Copyright (c) Cole Bemis 2013-2022 (Feather, MIT)
- Licence: ISC, https://github.com/lucide-icons/lucide/blob/main/LICENSE
- Source: https://lucide.dev (SVG bodies from https://unpkg.com/lucide-static@0.469.0/icons/)
- Changes: drawn with square line caps and mitred joins.

## Data

### Emoji shortcodes: `crates/server/src/emoji.tsv`

- Dataset: gemoji (`db/emoji.json`), Copyright (c) GitHub, Inc.
- Licence: MIT, https://github.com/github/gemoji/blob/master/LICENSE
- Source: https://github.com/github/gemoji (generated by `tools/emoji/gen.mjs`)

### Profanity word list: `client/src/profanity-words.ts`

- Dataset: List of Dirty, Naughty, Obscene, and Otherwise Bad Words (English), LDNOOBW
- Licence: CC BY 4.0, https://creativecommons.org/licenses/by/4.0/
- Source: https://github.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words (generated by `tools/profanity/gen.mjs`)
- Changes: lower-cased, duplicates removed, entries the filter cannot match dropped.

### IP geolocation for room distances and flags (server)

- Dataset: DB-IP "IP to City Lite" (MaxMind format). Not bundled: the operator points `NEOBOX_GEOIP` at the database.
- Licence: CC BY 4.0, https://creativecommons.org/licenses/by/4.0/
- Source: https://db-ip.com/db_lite.php

## Physics

### Box2D: `crates/box2d`

- Box2D, Copyright (c) 2006-2007 Erin Catto, http://www.gphysics.com; JavaScript port box2dweb by Uli Hecht
- Licence: zlib License (`crates/box2d/LICENSE`)
- Changes: an altered Rust translation of the patched build the original game runs.

## Maps

### Quick-play rotation and the custom-room starting map: `maps/rotation/maps2.json`

The fixed part of Hitbox.io's quick-play rotation (`https://hitbox.io/scripts/rotationmaps/maps2.json`,
the maps that stayed in it in every capture from May 2024 to November 2026), with neobox's own
mode names and descriptions. The maps were made by Hitbox.io players and are credited to them
in-game; the id is the map's id on hitbox.io. A map's maker can have it removed by writing to
neobox@aggressivecombo.com.

| Map | Author | Mode | hitbox.io id |
| --- | --- | --- | --- |
| Golden Temple | NormalCanard | Last One Standing | 890 |
| The Grinder...s | TheGreenestWolf | Last One Standing | 1856 |
| Masters Broken Dojo | AreZHeavZ | Last One Standing | 1860 |
| Praise the PvP God!! | NormalCanard | Last One Standing | 2119 |
| The Watcher | panther234 | Last One Standing | 2224 |
| Cyberstrike Arena | NormalCanard | Last One Standing | 2503 |
| Blackboard | bour9 | Last One Standing | 2958 |
| Ascension Pillars (clean) | NormalCanard | Last One Standing | 3079 |
| King of the tree hill | kiIImeh | Last One Standing | 3145 |
| Ice factory | bour9 | Last One Standing | 3203 |
| Into Madness (clean) | NormalCanard | Last One Standing | 3288 |
| slopes swords | damielreal | Last One Standing | 3484 |
| Grinder | yturtly | Last One Standing | 3788 |
| Modified Simple Map | CJ THE CAT1 | Last One Standing | 11866 |
| Grinder 2.0 | yturtly | Team Battle | 3962 |
| Rooftops | NormalCanard | Team Battle | 7804 |
| King of the tree hill | kilImeh | Team Battle | 11482 |
| QP Teams Test Amazing Fun | scrimpypoops | Team Battle | 16241 |
| AQUARENA | BOINK_BOINK | Team Battle | 16700 |
| Simple Extended | scrimpypoops | Team Battle | 16999 |
| Simple Arena 1 | scrimpypoops | custom rooms | 632 |

## Libraries

The Rust crates compiled into the game module and the server, with their licences: `client/public/licenses/THIRD-PARTY-NOTICES.txt`
(written by `tools/licenses/generate.mjs` and linked from the About screen).
