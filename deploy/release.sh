#!/bin/sh
# Puts a build live while people play: the new version gets every new visitor and every new room, the one before it keeps
# the rooms it has and ends by itself after the last one (crates/server/src/handover.rs).
# usage: release.sh <dist-server>   the directory deploy/build.sh made
#        release.sh --back          the version before the current one takes over again; rooms it still has end
# Run as root on the server, set up as in DEPLOY.md, step 5. A regional game node has one version at a time: there a
# release ends the matches.
set -eu
umask 022
root=/opt/neobox
run=/run/neobox
node=$(sed -n 's/^NEOBOX_MAIN=..*/yes/p' /etc/neobox.env)

# Whether version $1 is the one that new visitors get.
serves() {
    if [ -n "$node" ]; then
        systemctl is-active -q "neobox@$1" && curl -fsS -m 5 -o /dev/null http://127.0.0.1:8080/healthz 2>/dev/null
    else
        [ "$(curl -fsS -m 5 --unix-socket "$run/current.sock" http://neobox/build-id.txt 2>/dev/null)" = "$1" ]
    fi
}

# The link $1 to version $2, in one step.
point() {
    ln -sfn "releases/$2" "$root/$1.next"
    mv -T "$root/$1.next" "$root/$1"
}

version_at() {
    if [ -L "$root/$1" ]; then basename "$(readlink "$root/$1")"; fi
}

take_over() {
    new=$1
    old=$(version_at current)
    # released again because it does not run: nothing comes before it
    [ "$old" != "$new" ] || old=
    point current "$new"
    if [ -n "$node" ] && [ -n "$old" ]; then systemctl stop "neobox@$old"; fi
    systemctl restart "neobox@$new"
    tries=0
    until serves "$new"; do
        tries=$((tries + 1))
        if [ "$tries" -ge 60 ]; then
            echo "version $new does not answer; ${old:-nothing} stays live" >&2
            journalctl -u "neobox@$new" -n 20 --no-pager >&2
            systemctl stop "neobox@$new"
            if [ -n "$old" ]; then
                point current "$old"
                if [ -n "$node" ]; then systemctl start "neobox@$old"; fi
            fi
            exit 1
        fi
        sleep 1
    done
    # the one that starts with the machine
    systemctl enable -q "neobox@$new"
    if [ -n "$old" ]; then
        systemctl disable -q "neobox@$old"
        point previous "$old"
    fi
    echo "live: $new"
}

if [ "${1:-}" = --back ]; then
    back=$(version_at previous)
    [ -n "$back" ] || { echo "no version before the current one is left" >&2; exit 1; }
    take_over "$back"
    exit
fi

dist=${1:?usage: release.sh <dist-server> | --back}
[ -x "$dist/neobox-server" ] || { echo "$dist has no neobox-server" >&2; exit 1; }
build=$(cat "$dist/client/build-id.txt")
if [ "$build" = "$(version_at current)" ] && serves "$build"; then echo "$build is live already"; exit; fi

dir=$root/releases/$build
if [ ! -d "$dir" ]; then
    rm -rf "$dir.part"
    mkdir -p "$dir.part"
    cp -r "$dist/." "$dir.part/"
    # the game server only reads it, so a break-in cannot change the game
    chown -R root:root "$dir.part"
    # its files with a hash of their content in the name
    ls "$dir.part/client" | grep -E -- '-[0-9a-z]{8,16}\.(js|css|svg|png|webmanifest|wasm)(\.[a-z]+)?$' > "$dir.part/own-files"
    mv "$dir.part" "$dir"
fi

# A page of a version that still runs asks the new one for its files: they are there too, as links.
for up in "$run"/*.up; do
    from=$root/releases/$(basename "$up" .up)
    [ -f "$from/own-files" ] || continue
    while read -r file; do
        [ -e "$dir/client/$file" ] || cp -pl "$from/client/$file" "$dir/client/$file"
    done < "$from/own-files"
done

take_over "$build"

# The last three stay, and whatever still runs.
ls -t "$root/releases" | tail -n +4 | while read -r other; do
    [ "$other" != "$build" ] && [ "$other" != "$(version_at previous)" ] || continue
    systemctl is-active -q "neobox@$other" || rm -rf "${root:?}/releases/$other"
done
