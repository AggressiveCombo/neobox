# Deploying neobox

This guide puts neobox online at `https://neobox.aggressivecombo.com` on a
small Linux server. No prior server experience is assumed: every command is
given. Expect about an hour the first time.

## What runs where (and why)

```mermaid
flowchart LR
  B[Browser] -- "HTTPS + WebSocket (TCP 443)" --> C[Caddy]
  C -- "HTTP (/run/neobox/current.sock)" --> S[neobox-server]
  C -. "rooms of the version before an update" .-> O[older neobox-server]
  B -- "WebRTC game data (UDP 3478-3485)" --> S
```

* **One program, `neobox-server`**, does everything: it serves the web page,
  runs the game rooms, relays player inputs, and hosts the admin page. It is
  written in Rust, uses very little memory (a few MB per room) and keeps
  accounts, levels, the map library and recorded menu clips in one SQLite
  file (no database server to run).
* **Caddy** sits in front of it and handles HTTPS. It obtains and renews the
  certificate from Let's Encrypt automatically.
* **Updates interrupt nobody.** The new version starts next to the old one and
  takes every new visitor and every new room; the old one keeps its rooms and
  ends by itself after the last (see [Updating](#updating)).
* **Game traffic** uses a WebRTC data channel over UDP when possible
  (lowest latency: a lost packet never holds up the next one) and falls back
  to the WebSocket automatically when UDP is blocked (some office or school
  networks). Nothing to configure in the browser.
* **Jukebox:** players' browsers load YouTube's embedded player directly; the
  server only makes outbound HTTPS requests to `www.youtube.com/oembed` to
  read video titles. If outbound HTTPS is blocked, suggestions show the
  video id instead of the title.

Why these choices: a single binary is the simplest thing to run and update;
Caddy is the simplest way to get HTTPS right; UDP is what fast-paced games
need, but WebSocket fallback keeps the game reachable everywhere.

## Requirements

| Item | Minimum | Notes |
| --- | --- | --- |
| VPS | 1 vCPU, 1 GB RAM, 10 GB disk | 2 vCPU / 2 GB is comfortable for hundreds of players. Any provider works (Hetzner, OVH, DigitalOcean, Vultr…). Pick a region close to your players. |
| OS | Debian 12 or Ubuntu 24.04 (64-bit) | Commands below assume one of these. |
| Public IPv4 | 1 | Included with every VPS. |
| Domain | `neobox.aggressivecombo.com` | You need access to the DNS settings of `aggressivecombo.com`. |
| Open ports | TCP 22, TCP 80, TCP 443, UDP 3478-3485 | 22 = SSH (your access), 80/443 = web, 3478-3485 = game data (one port for each version that still has rooms). |
| Bandwidth | ~5 KB/s per player | 1 TB/month (typical included traffic) is plenty. |

## 1. Create the server

1. Create a VPS with Debian 12 or Ubuntu 24.04 at your provider. Add your SSH
   key when asked (or note the root password).
2. Note its **public IPv4 address**, below written `203.0.113.10`.
3. If the provider has a cloud firewall, allow inbound TCP 22, 80, 443 and
   UDP 3478-3485.

## 2. Point the domain at it

In the DNS settings of `aggressivecombo.com`, add a record:

| Type | Name | Value | TTL |
| --- | --- | --- | --- |
| A | `neobox` | `203.0.113.10` | Auto / 300 |

If the DNS is on Cloudflare, set the record to **DNS only** (grey cloud).
Wait a few minutes, then check from your PC: `nslookup neobox.aggressivecombo.com`
must print the server's IP.

## 3. Prepare the server

Connect: `ssh root@203.0.113.10`, then run:

```sh
apt update && apt upgrade -y
apt install -y curl git unzip gnupg build-essential ufw sqlite3 debian-keyring debian-archive-keyring apt-transport-https

# firewall
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 3478:3485/udp
ufw --force enable

# a user without privileges for the game server
useradd --system --home /opt/neobox --shell /usr/sbin/nologin neobox
mkdir -p /opt/neobox

# Caddy (HTTPS)
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
apt update && apt install -y caddy

# build tools: Bun, and rustup, which gets the Rust version neobox names at the first build
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain none
curl -fsSL https://bun.sh/install | bash -s bun-v1.5.0
source ~/.cargo/env && export PATH="$HOME/.bun/bin:$PATH"
```

## 4. Build neobox

Get the source onto the server. Once the repository is published on GitHub:

```sh
git clone https://github.com/AggressiveCombo/neobox.git ~/neobox
cd ~/neobox && git checkout rewrite
```

(Before it is published, copy it from your PC instead. `scp -r` would also copy
the large `target` and `node_modules` folders, so pack the source first. In
PowerShell on your PC:

```
tar --exclude=target --exclude=node_modules --exclude=dist-server -czf neobox.tgz -C C:\Users\aggressivecombo neobox-rewrite
scp neobox.tgz root@203.0.113.10:
```

then on the server: `mkdir -p ~/neobox && tar -xzf ~/neobox.tgz -C ~/neobox --strip-components=1`.)

If the server has only 1 GB of RAM, add swap first: the release build can run
out of memory without it.

```sh
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
```

Then build (5–15 minutes the first time):

```sh
cd ~/neobox
bash deploy/build.sh
```

This produces `dist-server/` with the server binary, the web client and the
built-in maps.

As the AGPL asks, the About screen and the main menu link the source of the
commit the client was built from, in the public repository. So push a commit
before you deploy it. Built without a git checkout (a tarball or
`git archive`), set `NEOBOX_COMMIT=<sha>` for the build; if you run a changed
copy, set `NEOBOX_SOURCE_URL` to where your source is published.

## 5. Install

```sh
cd ~/neobox
cp deploy/neobox.env.example /etc/neobox.env
chmod 600 /etc/neobox.env
nano /etc/neobox.env      # set NEOBOX_ADMIN_PASSWORD (long and random); Ctrl+O, Enter, Ctrl+X

# the page Caddy shows while the game server is down
install -D -m 644 deploy/maintenance.html /opt/neobox/maint/maintenance.html

# the game server: one service for each version, and the directory of their sockets
cp deploy/neobox@.service deploy/neobox.slice /etc/systemd/system/
cp deploy/neobox-tmpfiles.conf /etc/tmpfiles.d/neobox.conf
systemd-tmpfiles --create neobox.conf
systemctl daemon-reload
sh deploy/release.sh dist-server    # copies the build to /opt/neobox/releases and starts it

# room list distances and flags: DB-IP's free city database, checked daily
cp deploy/neobox-geoip.service deploy/neobox-geoip.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now neobox-geoip.timer
systemctl start neobox-geoip.service    # first download now (about 60 MB)

# Caddy with fewer rights, a restart after a crash and an admin socket only it can use
mkdir -p /etc/systemd/system/caddy.service.d
cp deploy/caddy-hardening.conf /etc/systemd/system/caddy.service.d/neobox.conf
cp deploy/Caddyfile /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl restart caddy

# packet limits per address, next to ufw
cp deploy/neobox-guard.nft /etc/neobox-guard.nft
cp deploy/neobox-guard.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now neobox-guard

# shorter pauses for players on bad connections
cp deploy/neobox-sysctl.conf /etc/sysctl.d/60-neobox.conf
sysctl -p /etc/sysctl.d/60-neobox.conf

# a quicker first visit for players far away. For a server that gets its address by DHCP; its network is gone for a
# moment, so do it while nobody plays
dev=$(ip -4 route show default | sed -E 's/.* dev ([^ ]+).*/\1/;q')
file=$(networkctl status "$dev" | sed -n 's/.*Network File: //p')
install -D -m 644 deploy/neobox-network.conf "/etc/systemd/network/$(basename "$file").d/neobox.conf"
networkctl reload
ip -4 route show default    # says initcwnd 48

# restart for kernel updates by itself, only while nobody is online (needs jq)
install -m 755 deploy/neobox-reboot.sh /usr/local/sbin/neobox-reboot
cp deploy/neobox-reboot.service deploy/neobox-reboot.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now neobox-reboot.timer
```

After a change to `deploy/Caddyfile`, `systemctl reload caddy` is enough, and the players' connections stay open.
`nft list table inet neobox` shows how many packets the limits have dropped. If you change `NEOBOX_RTC_BIND`, change
the ports in `neobox-guard.nft` too.

Set `NEOBOX_LOCATION` in `/etc/neobox.env` to the server's latitude and
longitude (your provider's data centre city is close enough, e.g.
`50.11,8.68` for Frankfurt) so the room list can show distances.

Caddy appends each client's address to `X-Forwarded-For`, and the server believes
that entry only from a proxy on this host. Keep `NEOBOX_TRUST_PROXY=true` in
`/etc/neobox.env` (the example file sets it), or every player shares Caddy's
address for the connection and login limits. Forwarded headers from any other
address are ignored, so nobody can spoof one.

## 6. Check

* `systemctl status 'neobox@*'` shows `active (running)`; the log line
  `WebRTC transport listening (UDP)` confirms UDP is enabled and shows the
  address it advertises to players (`public=`), and
  `geolocation database loaded` (within a minute of the first download)
  confirms distances and flags.
* Open `https://neobox.aggressivecombo.com`: the menu appears.
* Open `https://neobox.aggressivecombo.com/admin` and log in with the
  admin password. Join a game from another tab: the room and player appear
  live; the player's ping column shows `udp` when WebRTC works, `ws` when it
  fell back to the WebSocket.

If players always show `ws`: check that UDP 3478-3485 is open (both `ufw` and
the provider's firewall). The advertised address in that log line must be the
server's **public** IPv4: some providers put a private address on the network
interface, and the server then advertises that. In that case set
`NEOBOX_RTC_PUBLIC=<public IPv4>:3478` in `/etc/neobox.env` (the port is
required; a value without it is ignored), then restart (see
[Everyday operations](#everyday-operations)).

## Updating

```sh
cd ~/neobox && git pull && bash deploy/build.sh && sh deploy/release.sh dist-server
```

This can be done at any time: nobody's match is interrupted.

* Every build has an id (`client/build-id.txt`), and each version runs from its own directory
  `/opt/neobox/releases/<id>` as the service `neobox@<id>`. `/opt/neobox/current` names the one that is live.
* The new version takes the place of the old one in a moment: every new visitor, room and quick-play search is on it.
* The old version keeps the rooms it has. They stay in the room list, friends can still join them, and the admin page
  reaches them; a page that joins one loads the old version's client (`/CODE?b=<id>`). Whoever leaves such a room gets
  the new version. After its last room the old version ends: `systemctl list-units 'neobox@*'` shows what still runs.
* A player on an old page outside a room sees "A new version of neobox is out. Reload to play."; the page reloads itself
  once it is on the menu, never in a match or the editor.
* If the new version does not answer within a minute, the old one simply stays live. If it turns out to be bad later,
  `sh deploy/release.sh --back` brings the version before it back. The three newest versions are kept on the disk.
* Accounts, friends and the map library are in `/var/lib/neobox`, which all versions share. An update that changes the
  database adds to it in a way the version before can live with. One that cannot do that has to end the old rooms: run
  `systemctl stop 'neobox@*'` just before `release.sh`, when few people play. `--back` does not undo a change of the
  database: a version from before it does not start, so restore the backup from before the update instead.

The built-in maps and the quick-play rotation belong to the build: change them in `maps/` of your checkout.

## Backups

Everything players create is in one SQLite database,
`/var/lib/neobox/neobox.db`. The server keeps it in WAL mode, so copying the
file while the server runs can give a broken copy; use SQLite's online backup
instead. A daily backup that keeps the last 14 days (copies made by hand before a
deploy go in the same directory, so they expire with it):

```sh
install -d -m 700 /var/backups/neobox
cat > /etc/cron.daily/neobox-backup <<'EOF'
#!/bin/sh
sqlite3 /var/lib/neobox/neobox.db ".backup '/var/backups/neobox/neobox-$(date +%F).db'"
find /var/backups/neobox -name '*.db*' -mtime +14 -delete
EOF
chmod 755 /etc/cron.daily/neobox-backup
```

The map library grows to at most 2 GiB (the admin page shows how full it is), and every
backup is a full copy of the database: keep an eye on the free space as it grows.

The PC that deploys keeps an off-server copy: the scheduled task `neobox-backup-pull`
(`tools/ops/backup-pull.ps1` in the operator's scratch tools) copies the database and mail
backups every 6 hours and keeps the newest 30 of each.
To restore: `systemctl stop 'neobox@*'`, copy a backup to
`/var/lib/neobox/neobox.db`, delete `neobox.db-wal` and `neobox.db-shm` next to
it, `chown neobox:neobox /var/lib/neobox/neobox.db`, then
`systemctl start neobox@$(basename $(readlink /opt/neobox/current))`.

## Log retention

Server logs include player IP addresses, so they are kept for 14 days (the privacy notice
says so). Install `deploy/journald-retention.conf` as
`/etc/systemd/journald.conf.d/neobox-retention.conf`, then
`systemctl restart systemd-journald && journalctl --vacuum-time=14d`.

## Regional game servers (optional)

Players far from the server get more lag. Like the original game, neobox
can run extra game servers in other regions: the main server keeps the
website, accounts, the map library, the admin page and the room list, and
each **game node** only runs rooms. The room list shows every server's rooms
with their region and distance; new rooms and quick play go to the server
nearest to the player; joining a room connects the browser to that room's
server.

```mermaid
flowchart LR
  B[Browser] -- "website, room list, accounts" --> M[main server]
  B -- "game socket + UDP for a room on the node" --> N[game node]
  N -- "rooms every 2 s, experience, votes (HTTPS + secret)" --> M
  M -- "admin actions" --> N
```

On the **main server**, in `/etc/neobox.env`:

```sh
NEOBOX_REGION=Frankfurt
NEOBOX_LOCATION=50.11,8.68
NEOBOX_PUBLIC_URL=https://neobox.aggressivecombo.com
NEOBOX_CLUSTER_SECRET=<a long random secret: openssl rand -hex 32>
```

then restart (see [Everyday operations](#everyday-operations)).

For **each node**: a second small VPS in the other region, with its own DNS
name (for example an `A` record `us.neobox` → the node's IP). On it, follow
steps 1 to 5 above with two differences: copy
`deploy/neobox-node.env.example` (instead of `neobox.env.example`) to
`/etc/neobox.env` and fill in the main server's URL, the same secret, the
node's own URL, region and location; and use the node block of
`deploy/Caddyfile` with the node's name. The node needs no backups: it keeps
no data.

Within a few seconds the main server logs the node joining, and its admin
page lists the node's rooms with their region. A node that stops sending
drops out of the room list after 10 seconds. A node runs one version at a
time: updating or restarting it ends its matches, and its players return to
the main server's room list, so update nodes when few people play.

## Everyday operations

| Task | Command / place |
| --- | --- |
| Live rooms, players, tick rate, latency, bandwidth, logs, kick/ban, close rooms | `https://neobox.aggressivecombo.com/admin` |
| Approve or reject new public maps and updates to them; find and delete any map (rejections and deletions need a reason, see docs/MODERATION.md) | `https://neobox.aggressivecombo.com/admin`, "Map approvals" and "Map library" |
| Review player and map reports (open, resolve, dismiss, delete), search accounts and set a new password | `https://neobox.aggressivecombo.com/admin`, "Reports" and "Accounts" |
| Server log | `journalctl -u 'neobox@*' -f` |
| Restart (ends running matches) | `systemctl restart 'neobox@*'` |
| Add built-in maps | put map files in `maps/` of your checkout (`.txt` with a Hitbox map code, or `.json` compact map JSON), then update |
| Change quick play | edit `maps/rotation/maps2.json` in your checkout (hitbox.io's `rotationmaps/maps2.json` format: `meta.qp_1`..`qp_10` are the modes with `title`, `description`, `maxPlayers`, `teams`, `gameMode`, `limit`; `meta.custom` sets the game mode and limit of new custom rooms; each map lists its `modes`, and the first `custom` map is a new custom room's map), then update. The main server adds the four best-rated public library maps of the past week to every mode without teams; regional nodes use the main server's rotation |
| Change limits | edit `/etc/neobox.env` (see comments there), then restart |

## Configuration reference

All settings are environment variables (in `/etc/neobox.env`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `NEOBOX_ADMIN_PASSWORD` | (empty: admin page disabled) | Admin page password, 12 characters or more. A shorter one, or the example one, leaves the admin page off. |
| `NEOBOX_BIND` | `127.0.0.1:8080` | HTTP address. Not used with `NEOBOX_RUN_DIR`. |
| `NEOBOX_RUN_DIR` | (empty; the service sets `/run/neobox`) | Linux, main server only: the directory of sockets in which versions of the server run side by side. Caddy forwards to `current.sock` in it. Leave it empty on a game node. |
| `NEOBOX_CURRENT` | (empty; the service sets `/opt/neobox/current`) | The directory of the version that is live. A server of another version does not start: one that crashed after an update stays down. |
| `NEOBOX_STATIC` | `client` | Web client directory. |
| `NEOBOX_MAPS` | `maps` | Built-in maps directory. |
| `NEOBOX_DATA` | `data/neobox.db` (the service sets `/var/lib/neobox/neobox.db`) | SQLite database: accounts, friends, map library. Created on first start. |
| `NEOBOX_RTC_BIND` | `0.0.0.0:3478` | UDP address for WebRTC game data, or a range of ports (`0.0.0.0:3478-3485`), of which each version takes the first free one; `off` disables WebRTC. |
| `NEOBOX_RTC_PUBLIC` | auto-detected | Public `IP:port` browsers use to reach the UDP port. |
| `NEOBOX_MAX_ROOMS` | `200` | Room limit. |
| `NEOBOX_MAX_PLAYERS` | `32` | Players per room limit (rooms choose 1..this). |
| `NEOBOX_MAX_CONNS_PER_IP` | `32` | Simultaneous connections per IP address (a household or school shares one). Besides this, one address can hold at most 8 rooms open. An IPv6 address counts as its /64; all of one /48 together get four times each of these (and of the sign-in, registration and report limits). |
| `NEOBOX_TRUST_PROXY` | `false` | Believe the `X-Forwarded-For` and `X-Forwarded-Host` headers, but only from a proxy: a loopback peer (Caddy on this host) or one listed in `NEOBOX_TRUSTED_PROXIES`. The client IP is the rightmost `X-Forwarded-For` address that is not a proxy (the one Caddy appended), never the leftmost, which a client can set. **Set `true` when Caddy runs on this host** (the example env file does). With it off, every player behind Caddy shares Caddy's address for the per-IP connection and login limits. |
| `NEOBOX_TRUSTED_PROXIES` | (empty) | Comma-separated IP addresses of proxies other than loopback (for example a load balancer on another machine). Used only when `NEOBOX_TRUST_PROXY=true`. |
| `NEOBOX_GEOIP` | (empty: no distances or flags; the service sets `/var/lib/neobox/dbip-city-lite.mmdb`) | MaxMind-format city database for the room list (`neobox-geoip.timer` keeps DB-IP's free one current). |
| `NEOBOX_LOCATION` | (empty) | This server's `latitude,longitude`; room list distances are measured to it. |
| `NEOBOX_REGION` | (empty) | Region name shown in the room list when there are game nodes. |
| `NEOBOX_PUBLIC_URL` | (empty) | Base URL browsers reach this server at. Required on game nodes. |
| `NEOBOX_CLUSTER_SECRET` | (empty: no nodes) | Secret shared by the main server and its game nodes, 32 characters or more (`openssl rand -hex 32`). With a shorter one the server does not start. |
| `NEOBOX_MAIN` | (empty: this is the main server) | On a game node: the main server's base URL. |
| `NEOBOX_ALLOWED_ORIGINS` | (empty) | Extra origins (`https://host`, comma separated) allowed to open the game socket and call the API from a browser. The server's own host, `NEOBOX_PUBLIC_URL` and `NEOBOX_MAIN` are always allowed; a request with another `Origin` gets 403. Requests without an `Origin` (scripts, bots) are not checked. |
| `RUST_LOG` | `info` | Log detail (`debug` for more). |

## Running locally (development)

On your PC (Windows, macOS or Linux) with Rust and Bun installed:

```sh
bash deploy/build.sh
cd dist-server
NEOBOX_ADMIN_PASSWORD=local-development ./neobox-server      # Windows PowerShell: $env:NEOBOX_ADMIN_PASSWORD="local-development"; .\neobox-server.exe
```

Open `http://127.0.0.1:8080` (game) and `http://127.0.0.1:8080/admin`.
