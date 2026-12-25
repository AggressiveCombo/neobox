#!/bin/sh
# Restarts the machine when an installed update asks for it and nobody is playing (neobox-reboot.timer runs this).
# Any doubt means no restart: the next run looks again.
set -eu
[ -e /var/run/reboot-required ] || exit 0
# an update that keeps asking must not restart the machine over and over
[ "$(cut -d. -f1 /proc/uptime)" -gt 21600 ] || exit 0

empty() {
    curl -fsS -m 5 http://127.0.0.1:8080/api/status | jq -e '.status == "operational" and .online == 0 and .players_in_rooms == 0' >/dev/null
}

for wait in 60 60 0; do
    empty || exit 0
    sleep "$wait"
done
# dpkg must be done, or the machine could come up with half an update
flock -n /var/lib/dpkg/lock-frontend true || exit 0
echo "restarting for: $(tr '\n' ' ' < /var/run/reboot-required.pkgs 2>/dev/null || echo unknown)"
systemctl reboot
