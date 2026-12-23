#!/usr/bin/env bash
# box-update.sh <dist> — THROWAWAY machines only (CI runner or VM): it installs a box and edits /etc/hosts.
#
# A server release tested as the update it will be: install the published release the way a user does, update it with
# the box's own update action to the release packed in <dist> (pack.mjs, this platform), then use it (#251).
#
# Fails on: the server not running the packed Node, no chat answer (a fake model), no answer after a restart. The
# terminal is probed but not judged: terminal mode is being retired (#353).
# Only the AFTER checks decide; the published release's own failures are printed. Memory is printed, not judged.
# The updater's exit status is not read: it reports failure after a successful update (#261).
#
# Linux: run as root; the box is installed for a new user `box`. macOS: run as the logged-in user.
set -uo pipefail
DIST="$(cd "${1:?usage: box-update.sh <dist>}" && pwd)"
HERE="$(cd "$(dirname "$0")" && pwd)"
OS="$(uname -s)"
TOKEN=""
FAILED=0
fail() { echo "FAIL: $*"; FAILED=1; }
die() { echo "FAIL: $*"; exit 1; }

shopt -s nullglob
manifests=("$DIST"/manta-*-linux-x64.txt "$DIST"/manta-*-linux-arm64.txt "$DIST"/manta-*-darwin-arm64.txt)
tarballs=("$DIST"/manta-*.tar.gz)
[ "${#manifests[@]}" = 1 ] && [ "${#tarballs[@]}" = 1 ] || die "expected exactly one packed release in $DIST"
WORK="$(mktemp -d /tmp/box-update.XXXXXX)"
mkdir -p "$WORK/rel/releases"
cp "${tarballs[0]}" "$WORK/rel/releases/"
cp "${manifests[0]}" "$WORK/rel/releases/manta-latest.txt"
cp "$HERE/box-update-client.mjs" "$HERE/box-update-fakes.mjs" "$WORK/"
chmod -R a+rX "$WORK"
manifest() { sed -n "s/^$1=//p" "${manifests[0]}"; }
SHA="$(manifest git_sha)"
VERSION="$(manifest version)"
PACKED_NODE="v$(tar -xzOf "${tarballs[0]}" "manta-$VERSION/RELEASE.json" | sed -nE 's/.*"node": "([^"]+)".*/\1/p')"
[ -n "$SHA" ] && [ "$PACKED_NODE" != v ] || die "the packed release has no git_sha or node version"
echo "packed: $VERSION, commit $SHA, Node $PACKED_NODE"

# A throwaway box must never register in production DNS.
block_gateway() { printf '127.0.0.1 gateway.mantaui.com\n::1 gateway.mantaui.com\n'; }

# as <command> — run it as the box's user, in their home.
if [ "$OS" = Darwin ]; then
  [ ! -e "$HOME/.manta" ] || die "$HOME/.manta exists: this is not a throwaway machine"
  block_gateway | sudo tee -a /etc/hosts >/dev/null || die "could not block the production gateway"
  BOX_UID="$(id -u)"
  as() { env TOKEN="$TOKEN" bash -c "cd ~; $1"; }
  restart_server() { launchctl kickstart -k "gui/$BOX_UID/com.mantaui.server"; }
  running_node() { "$(ps -o comm= -p "$1")" -v; }
else
  ! id box >/dev/null 2>&1 || die "user 'box' exists: this is not a throwaway machine"
  block_gateway >>/etc/hosts || die "could not block the production gateway"
  # GitHub's runner image puts its own user's settings (XDG_CONFIG_HOME=/home/runner/.config, the session bus) in
  # /etc/environment, which the box user's services read too: opencode then cannot write its config and the server's
  # update cannot reach the box user's systemd.
  runner_env='^(XDG_[A-Z_]+|DBUS_SESSION_BUS_ADDRESS)='
  echo "removing from /etc/environment:"; grep -E "$runner_env" /etc/environment
  sed -E -i "/$runner_env/d" /etc/environment || die "could not remove the runner's session settings from /etc/environment"
  unset XDG_CONFIG_HOME XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS
  apt-get update -qq >/dev/null && apt-get install -y -qq tmux git curl python3 dbus-user-session sudo >/dev/null || die "apt-get failed"
  # A stub tailscale selects the ingress path that needs no DNS or certificate.
  ip addr add 100.64.0.5/32 dev lo
  printf '%s\n' '#!/bin/sh' "echo '{\"BackendState\":\"Running\",\"Self\":{\"TailscaleIPs\":[\"100.64.0.5\"],\"DNSName\":\"\",\"Online\":true},\"TailscaleIPs\":[\"100.64.0.5\"]}'" > /usr/local/bin/tailscale
  chmod +x /usr/local/bin/tailscale
  useradd -m -s /bin/bash box && loginctl enable-linger box || die "could not create the box user"
  sleep 3
  BOX_UID="$(id -u box)"
  as() { sudo -u box -H env XDG_RUNTIME_DIR="/run/user/$BOX_UID" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$BOX_UID/bus" PATH=/usr/local/bin:/usr/bin:/bin TOKEN="$TOKEN" bash -c "cd ~; $1"; }
  restart_server() { as 'systemctl --user restart manta-server'; }
  running_node() { "/proc/$1/exe" -v; }
fi

node "$WORK/box-update-fakes.mjs" "$WORK/rel" &
FAKES=$!
trap 'kill $FAKES 2>/dev/null' EXIT

diagnostics() {
  echo "--- self-update.log"
  as 'tail -60 ~/.manta/self-update.log'
  echo "--- server log"
  if [ "$OS" = Darwin ]; then tail -60 "$HOME/.manta/server.log"; else journalctl "_UID=$BOX_UID" --no-pager -o cat | tail -60; fi
}

# 1. the published release, installed as a user does, then pointed at the local release host.
if [ "$OS" != Darwin ]; then
  as 'mkdir -p ~/.config/systemd/user/manta-server.service.d; printf "[Service]\nEnvironment=MANTA_GATEWAY_BASE=off\nEnvironment=MANTA_RELEASE_HOST=http://127.0.0.1:9000\n" > ~/.config/systemd/user/manta-server.service.d/test.conf' \
    || die "could not configure the server unit"
fi
as 'curl -fsSL https://mantaui.com/install.sh | MANTA_GATEWAY_BASE=http://127.0.0.1:9 bash' > "$WORK/install.log" 2>&1 \
  || { tail -40 "$WORK/install.log"; die "the published release did not install"; }
if [ "$OS" = Darwin ]; then
  plist="$HOME/Library/LaunchAgents/com.mantaui.server.plist"
  for kv in MANTA_GATEWAY_BASE=off MANTA_RELEASE_HOST=http://127.0.0.1:9000; do
    /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:${kv%%=*} string ${kv#*=}" "$plist" || die "could not set ${kv%%=*} in $plist"
  done
  # launchd re-reads a plist only through bootout + bootstrap, and bootout is asynchronous.
  launchctl bootout "gui/$BOX_UID/com.mantaui.server"
  for _ in $(seq 50); do launchctl print "gui/$BOX_UID/com.mantaui.server" >/dev/null 2>&1 || break; sleep 0.2; done
  launchctl bootstrap "gui/$BOX_UID" "$plist" || die "could not reload the server LaunchAgent"
fi
MH="$(as 'cd ~/.local/share/manta && pwd')"
NODE="$MH/runtime/node/bin/node"

wait_server() { # any HTTP status: an unpaired caller gets 401
  for _ in $(seq 90); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/auth/status)" != 000 ] && return 0
    sleep 1
  done
  return 1
}
server_pid() { pgrep -U "$BOX_UID" -f 'node .*src/server/index\.mjs' | head -1; }
installed_sha() { sed -nE 's/.*"git_sha": "([^"]+)".*/\1/p' "$MH/RELEASE.json"; }
# use <label> — probes a terminal (not judged) and a chat answer; returns 1 if the chat answer is missing.
use() {
  local label="$1" out
  if ! out="$(as "'$NODE' '$WORK/box-update-client.mjs' pty" 2>&1)"; then
    case "$out" in
      *pty.node*) echo "[$label] [terminal] skipped: pty prebuild missing (pending #353)" ;;
      *) echo "[$label] [terminal] failed, not judged (pending #353)" ;;
    esac
  fi
  printf '%s\n' "$out" | sed "s/^/[$label] /"
  as "'$NODE' '$WORK/box-update-client.mjs' chat" 2>&1 | sed "s/^/[$label] /"
}
# memory <label> — server RSS 150 s after a fresh start.
memory() {
  restart_server && wait_server || return 1
  sleep 150
  echo "[$1] server RSS 150 s after a start: $(($(ps -o rss= -p "$(server_pid)") / 1024)) MB"
}

# pair like a device does
wait_server || { diagnostics; die "the published release does not answer"; }
code="$(as '~/.local/bin/manta pair' | sed -nE 's/^ *Pairing code: +([0-9]{6})$/\1/p' | head -1)"
TOKEN="$(curl -fsS -X POST http://127.0.0.1:8787/auth/claim -H 'content-type: application/json' --data "{\"pairing_code\":\"$code\"}" |
  python3 -c 'import json,sys; print(json.load(sys.stdin).get("box_token",""))')"
[ -n "$TOKEN" ] || die "could not pair with the published release"

echo "== before: published release $(installed_sha), Node $(running_node "$(server_pid)")"
sleep 15
use before || echo "(the published release failed a check above; only the after checks decide)"
memory before || die "the published release did not come back after a restart"

# 2. update through the server's own action, the one behind the app's button
OLD_PID="$(server_pid)"
as "'$NODE' '$WORK/box-update-client.mjs' rpc server:update-apply" || { diagnostics; die "the update action was refused"; }
finished=""
# On macOS the server restart also stops the updater before it can log "complete", so an updater that is gone counts too.
for _ in $(seq 200); do
  sleep 3
  as 'grep -qE "self-update: complete|✗" ~/.manta/self-update.log' && { finished=1; break; }
  pgrep -U "$BOX_UID" -f 'scripts/self-update\.sh' >/dev/null || { finished=1; break; }
done
[ -n "$finished" ] || { diagnostics; die "the update did not finish in 10 minutes"; }

# 3. use the updated box
wait_server || { diagnostics; die "no answer after the update"; }
NEW_PID="$(server_pid)"
echo "== after: release $(installed_sha), Node $(running_node "$NEW_PID")"
[ "$(installed_sha)" = "$SHA" ] || fail "installed release is $(installed_sha), packed $SHA"
[ "$NEW_PID" != "$OLD_PID" ] || fail "the server was not restarted by the update"
[ "$(running_node "$NEW_PID")" = "$PACKED_NODE" ] || fail "the server runs Node $(running_node "$NEW_PID"), packed $PACKED_NODE"
sleep 15
use after || fail "no chat answer after the update"
if memory after; then
  use after-restart || fail "no chat answer after a restart"
else
  fail "no answer after a restart"
fi

if [ "$FAILED" = 0 ]; then echo PASS; else diagnostics; fi
exit "$FAILED"
