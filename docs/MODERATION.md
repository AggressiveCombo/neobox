# Moderation runbook

How the operator handles reports, illegal content and appeals. The player-facing rules are the
Terms screen (`client/src/terms.ts`); what is stored and for how long is the Privacy screen
(`client/src/privacy.ts`). Keep all three in step.

## What happens automatically

| Where | Rule | Code |
|---|---|---|
| Chat | Words are not filtered on the server. The swear filter is per player and off by default: a player who turns it on in Settings sees rude words masked on their own screen only | `client/src/profanity.ts`, `client/src/prefs.ts` |
| Chat | The same message 3 times in 30 s is refused; 3 messages burst, then 1 per 3 s | `room.rs` |
| Room | 3 different players (distinct IP and account) reporting the same player within 10 minutes mute that player in the room | `room.rs` |
| Public library maps | New maps wait for approval before they are listed. A change to an approved map's name, code or description also waits, and the approved version stays up meanwhile | `crates/store/src/library.rs` |

## Daily routine (admin page, `/admin`)

1. **Reports**, sorted with "Illegal content" first. Each report carries the room's last chat lines
   and both players' names, accounts and IP addresses.
2. **Map approvals**: new public maps and updates to public maps. Read the description too. For an
   update, the inspector switches between the new and the public version. Approve, or reject with a
   reason. If the owner
   saved again since you looked, the decision is refused: look again.
3. **Feedback**.

## Actions and when to use them

| Problem | Action |
|---|---|
| One offensive chat line | Mute, kick or ban the player by the host; suspend the account by the admin |
| A player spoiling a room, also with several seats | The host bans one of the seats: every seat of that account or browser goes, and the address, account and browser stay out until the host lifts the ban or the room closes. Others at the same address keep playing |
| Offensive name | Rename the account |
| A map or update that should not be public | Reject it |
| A map that must go (copied without permission, illegal) | Delete it. Rejecting leaves it, and its history, with the owner |
| Repeated harassment, hate or cheating | Suspend the account (days, with a reason); permanent for repeat offenders |
| Ban evasion with new guest names | IP ban, at most 365 days (IPs are shared by schools and mobile networks, so keep it short). An IPv6 ban covers the whole /64 of the address, which one connection gets to itself |
| Illegal content | Remove it at once (delete the map or clip), suspend the account, then see below |

## Statements of reasons (DSA Art. 17)

Every rejection, deletion of a map or clip, rename and suspension needs a reason. The admin page
asks for it. The player gets it in a notification (a suspension or IP ban: in the message that
disconnects them, and whenever they try to sign in or connect), with how to appeal and whether it
followed a report or your own check. Open in-game reports are recognised by themselves; tick
"Someone reported it to us outside the game" for notices that came
another way, such as email. Write the reason so the player understands which rule they broke.

## Deleting accounts

A deleted account cannot be told anything, and its maps and clips go with it. So deletion is not a
sanction: to punish, suspend the account permanently. Delete an account only when its owner asks
(for example a suspended player, who cannot sign in to do it) or when the law requires it.

## Illegal content

- **Threat to life or safety** (threats of violence, suicide risk, a child in danger): inform the
  police without delay, as the DSA requires (Art. 18). Give the room code, time (UTC), names and
  what was said.
- **Child sexual abuse material or links to it**: never open, download or forward it. Remove it,
  suspend the account and report it to the police and to a national hotline (list at
  https://www.inhope.org).
- **Everything else** (copyright, defamation, other illegal content): remove it once you have
  confirmed the notice is credible, and reply to the person who reported it if they gave an email.
- **Keep evidence**: a report keeps the chat lines and IP addresses for 180 days (IPs 30 days). If
  the police ask for data, give only what they ask for, and note the request.

## Appeals and notices by email

Appeals, illegal-content notices, copyright notices and data-protection requests arrive at
neobox@aggressivecombo.com.
- **Acknowledgement**: reply to each one.
- **Appeals**: decide within a reasonable time; undo the action if it was wrong.
- **Data-protection requests (GDPR)**: answer within one month.
