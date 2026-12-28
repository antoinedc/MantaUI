#!/usr/bin/env bash
# Adds this server to a Manta box: the script of the Add command, served by the box (src/server/ownServers.mjs).
#   join.sh <box address> <code>
# Everything that can refuse is checked before anything is changed. Run again on a server of the same box, it repairs it.
set -euo pipefail

die() {
  echo "$*" >&2
  exit 1
}
# (the box's answers are flat JSON with plain values)
field() { sed -n "s/.*\"$1\":\"\([A-Za-z0-9._-]*\)\".*/\1/p" <<<"$2"; }

main() {
  # a task's user must be able to read what is installed, however strict root's own setting is
  umask 022
  # url, releases, linked, row, server_id, credential and staging are not local: the clean-up reads them after main is gone
  url=${1:?the address of your Manta box is missing}
  local code=${2:?the code is missing}
  local box_id='@BOX_ID@' root=${MANTA_JOIN_ROOT:-} # tests only
  local state=$root/var/lib/manta-server
  releases=$root/opt/manta-releases
  url=${url%/}

  [ "$(id -u)" = 0 ] || die "Run the command as root (it starts with sudo)."
  [ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || die "Manta needs a Linux server with a 64-bit Intel or AMD processor (x86_64)."
  [ -d "$root/run/systemd/system" ] || die "Manta needs a server run by systemd."
  local memory
  memory=$(awk '/^MemTotal:/ {print $2}' "${MANTA_JOIN_MEMINFO:-/proc/meminfo}")
  [ "$memory" -ge 2441406 ] || die "Manta needs a server with at least 2.5 GB of memory."
  local dir=$releases
  until [ -d "$dir" ]; do dir=$(dirname "$dir"); done
  # a repair brings no more than a release, and a server in use can hold less than a first join asks
  local disk=20
  [ ! -f "$state/link.json" ] || disk=2
  [ "$(df -PB1 "$dir" | awk 'NR==2 {print $4}')" -ge "${disk}000000000" ] || die "Manta needs at least $disk GB of free disk space for $releases."
  local tool missing=""
  for tool in curl tar xz sha256sum flock git useradd userdel runuser pkill pgrep getent systemctl; do
    command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"
  done
  # the box's Node needs it, and stock Debian, Fedora and Rocky servers don't have it
  grep -q 'libatomic\.so\.1 (libc6,x86-64' <<<"$(ldconfig -p)" || missing="$missing libatomic1 (libatomic on Fedora and Rocky)"
  [ -z "$missing" ] || die "Install these first, then run the command again:$missing"
  local auth
  for auth in "$root"/root/.manta/auth.json "$root"/home/*/.manta/auth.json; do
    if [ -f "$auth" ] && grep -qF "\"$box_id\"" "$auth"; then die "This is your Manta box. It already runs tasks."; fi
  done
  # linked: this server was already added; row: the box's name for it then
  linked="" row=""
  local known=""
  if [ -f "$state/link.json" ]; then
    local old
    old=$(cat "$state/link.json")
    [ "$(field boxId "$old")" = "$box_id" ] || die "This server is already used by another Manta box."
    known=$(field credential "$old")
    row=$(field serverId "$old")
    linked=1
  fi

  local host answer
  host=$(uname -n | tr -cd 'A-Za-z0-9._-')
  # the code and the credential go on standard input and in headers from a pipe: not where other users can list them
  answer=$(printf '{"code":"%s","hostname":"%s","credential":"%s"}' "$code" "$host" "$known" |
    curl -sS --max-time 120 -H 'content-type: application/json' --data-binary @- "$url/worker/v1/server/join") ||
    die "Your Manta box could not be reached at $url."
  local release release_sum node node_sum why
  credential=$(field credential "$answer")
  if [ -z "$credential" ]; then
    why=$(sed -n 's/.*"error":"\([^"]*\)".*/\1/p' <<<"$answer")
    die "${why:-$url did not answer as a Manta box. Check the address, then copy a new command from Manta.}"
  fi
  server_id=$(field serverId "$answer")
  release=$(field releaseId "$answer")
  release_sum=$(field releaseSha256 "$answer")
  node=$(field nodeVersion "$answer")
  node_sum=$(field nodeSha256 "$answer")

  staging=$releases/$release.new
  # From here until the setup has ended well, a failure, Ctrl-C or a lost session ends here: the row the box made for this join
  # goes (a first join, or a server the box had removed), and a server that was not added before is left as it was.
  cleanup() {
    set +e
    trap '' HUP INT TERM PIPE # a second Ctrl-C, or a terminal that is gone, doesn't cut this short
    # the setup cleaned up itself, and said what it could not
    [ -d "$releases" ] || return
    rm -rf "$staging"
    if [ "$server_id" != "$row" ]; then
      curl -sS --max-time 20 -X POST -H @<(printf 'authorization: Server %s\n' "$credential") "$url/worker/v1/server/leave" >/dev/null ||
        echo "Your Manta box was not told; remove this server in Manta." >&2
    fi
    [ -z "$linked" ] || return
    local current=$releases/current
    if [ -e "$current" ]; then
      "$current/node/bin/node" "$current/app/scripts/worker/server/manta-workspace" uninstall >/dev/null ||
        { echo "Not everything could be cleaned up. To finish, run: sudo $current/node/bin/node $current/app/scripts/worker/server/manta-workspace uninstall" >&2; return; }
    fi
    rm -rf "$releases"
  }
  trap cleanup EXIT
  rm -rf "$staging"
  mkdir -p "$staging/app" "$staging/node"
  echo "Downloading Manta..."
  local archive=node-v$node-linux-x64.tar.xz
  curl -fsSL --retry 3 -o "$staging/$archive" "https://nodejs.org/dist/v$node/$archive"
  echo "$node_sum  $staging/$archive" | sha256sum -c --quiet - || die "The download of Node is damaged. Run the command again."
  # --no-same-owner: as root, tar would keep the archive's owners, and an ordinary user with that number could rewrite what root runs
  tar -xJf "$staging/$archive" --no-same-owner -C "$staging/node" --strip-components=1
  rm "$staging/$archive"
  # while the clean-up is still armed: a Node that can't start here would never clean up after itself
  local started
  started=$("$staging/node/bin/node" --version 2>&1) || die "Node does not start on this server: $started"
  curl -fsSL --retry 3 -o "$staging/release.tgz" -H @<(printf 'authorization: Server %s\n' "$credential") "$url/worker/v1/server/release"
  echo "$release_sum  $staging/release.tgz" | sha256sum -c --quiet - || die "The download from your box is damaged. Run the command again."
  tar -xzf "$staging/release.tgz" --no-same-owner -C "$staging/app"
  rm "$staging/release.tgz"

  echo "Installing..."
  printf '{"url":"%s","serverId":"%s","credential":"%s","boxId":"%s","releaseId":"%s","releaseSha256":"%s","nodeVersion":"%s","nodeSha256":"%s"}' \
    "$url" "$server_id" "$credential" "$box_id" "$release" "$release_sum" "$node" "$node_sum" |
    "$staging/node/bin/node" "$staging/app/scripts/worker/server/release.mjs" setup
  trap - EXIT
}

# (all in a function: a download cut short runs nothing)
main "$@"
