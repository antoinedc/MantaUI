#!/usr/bin/env bash
# Build and swap the prepared Freestyle snapshot this repo's VM checks start from (`fs-run.sh … dev-manta-base`).
# It holds: the .nvmrc Node major as the default `node`; node_modules for this checkout's lockfile in /root/repo (which
# scripts/fs-run-prepare.sh moves into the job's checkout); git, tmux, xvfb and Electron's libraries; the pinned OpenCode binary.
# It is built from a clean public base image and only package manifests and two fetch scripts are sent to it: no source, no secret.
#
#   scripts/fs-snapshot.sh build     → snapshot `dev-manta-base-next` (tasks are not affected)
#   fs-run.sh mantaui "$PWD" '<full check>' dev-manta-base-next    → prove it
#   scripts/fs-snapshot.sh promote   → `dev-manta-base-next` takes the slug `dev-manta-base`; the previous snapshot is kept as
#                                      `dev-manta-base-old` until no VM started from it is left, then deleted.
#
# Refresh when package-lock.json, .nvmrc or scripts/opencode-v2/version.mjs changes (a stale snapshot stays correct, only slower).
set -euo pipefail

SLUG=dev-manta-base
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.local/bin:$PATH"
if [ -z "${FREESTYLE_API_KEY:-}" ]; then
  FREESTYLE_API_KEY="$(tr -d '\n\r' < "$HOME/.manta-secrets/FREESTYLE_API_TOKEN")"
fi
export FREESTYLE_API_KEY

# The id of the snapshot holding slug $1 (empty when none does).
snapshot_id() {
  freestyle snapshot list --output json | python3 -c 'import json,sys
print("".join(s["id"] for s in json.load(sys.stdin)["snapshots"] if s.get("slug") == sys.argv[1]))' "$1"
}

build() {
  local major vm tmp replaced
  major="$(tr -d '[:space:]' < "$ROOT/.nvmrc")"
  vm="dev-mantaui-snapshot-$(date +%s)"
  tmp="$(mktemp -d)"
  trap "rm -rf '$tmp'; freestyle vm delete '$vm' >/dev/null || echo 'WARN: delete $vm failed' >&2" EXIT
  tar -C "$ROOT" -czf "$tmp/in.tgz" package.json package-lock.json scripts/postinstall.mjs \
    scripts/opencode-v2/fetch-binary.mjs scripts/opencode-v2/version.mjs

  freestyle vm create --snapshot-id freestyle/ubuntu-lg --slug "$vm" --no-ssh --ephemeral --idle-timeout-seconds 900 \
    --metadata purpose=dev-build --metadata project=mantaui >/dev/null
  freestyle vm scp "$tmp/in.tgz" "$vm:/root/in.tgz"
  cat > "$tmp/setup.sh" <<'SETUP'
set -euo pipefail
major="$1"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends git tmux build-essential python3-pil openssl xvfb xauth xdotool \
  libgtk-3-0t64 libnss3 libasound2t64 libgbm1 libxss1 libxtst6 libatk-bridge2.0-0t64 libcups2t64 >/dev/null
apt-get clean

# The runner's shell is not a login shell: it takes `node` from /usr/local/bin, so those links move too, not only nvm's default.
set +u
. /usr/local/nvm/nvm.sh
nvm install "$major" >/dev/null
nvm alias default "$major" >/dev/null
set -u
bin="$(dirname "$(nvm which "$major")")"
for tool in node npm npx corepack; do ln -sfn "$bin/$tool" "/usr/local/bin/$tool"; done
hash -r

deps=/root/repo
mkdir -p "$deps"
tar -xzf /root/in.tgz -C "$deps"
rm /root/in.tgz
cd "$deps"
npm ci --no-audit --no-fund
echo "$major" > node-major
opencode="$(node scripts/opencode-v2/fetch-binary.mjs)"
ln -sfn "$opencode" /usr/local/bin/opencode
rm -rf scripts/opencode-v2 /root/.npm/_logs
# /root/repo is where the previous snapshot had them, so a run from a branch without the prepare hook still finds them there.

found="$(ls -d /root/.npmrc /etc/npmrc /root/.netrc /root/.git-credentials /root/.ssh/* /root/.manta* /root/.claude/.credentials.json \
  /root/.codex/auth.json /root/.local/share/opencode/auth.json /root/.config/gh /root/.aws /root/.docker/config.json 2>/dev/null || true)"
if [ -n "$found" ] || env | grep -qiE '^[A-Z_]*(TOKEN|SECRET|PASSWORD|API_KEY)='; then
  echo "a credential is present, not snapshotting: ${found:-an environment variable}" >&2
  exit 1
fi
echo "node $(node --version), npm $(npm --version), opencode $(opencode --version), $(git --version), $(tmux -V), node_modules $(du -sh node_modules | cut -f1)"
SETUP
  freestyle vm scp "$tmp/setup.sh" "$vm:/root/setup.sh"
  freestyle vm exec "$vm" --linux-user root --timeout-ms 1800000 -- bash -c "bash /root/setup.sh '$major' && rm /root/setup.sh && sync"
  replaced="$(snapshot_id "$SLUG-next")"
  freestyle snapshot create "$vm" --slug "$SLUG-next" --replace-slug >/dev/null
  # An earlier build that was never promoted has just lost its slug: delete it now, while we still know it is ours.
  [ -z "$replaced" ] || freestyle snapshot delete "$replaced" >/dev/null
  echo "built $SLUG-next ($(snapshot_id "$SLUG-next")); prove it, then: scripts/fs-snapshot.sh promote"
}

# The VMs that were started from snapshot $1.
users_of() {
  freestyle vm list --output json | python3 -c 'import json,sys
print("\n".join(v.get("slug") or v["id"] for v in json.load(sys.stdin)["vms"] if v.get("snapshotId") == sys.argv[1]))' "$1"
}

promote() {
  local next current leftover users
  next="$(snapshot_id "$SLUG-next")"
  [ -n "$next" ] || { echo "no $SLUG-next snapshot: run 'scripts/fs-snapshot.sh build' first" >&2; exit 1; }
  current="$(snapshot_id "$SLUG")"
  leftover="$(snapshot_id "$SLUG-old")"
  if [ -n "$leftover" ]; then
    echo "$SLUG-old ($leftover) is left from an earlier swap: delete it once no run uses it, then promote again" >&2
    exit 1
  fi
  # One call moves the slug, so `dev-manta-base` always names a snapshot.
  freestyle snapshot update "$next" --slug "$SLUG" --replace-slug >/dev/null
  echo "$SLUG is now $next"
  [ -n "$current" ] || return 0
  freestyle snapshot update "$current" --slug "$SLUG-old" >/dev/null
  echo "previous snapshot $current is now $SLUG-old; waiting for the VMs started from it"
  while users="$(users_of "$current")"; [ -n "$users" ]; do
    echo "still using it: $(echo "$users" | tr '\n' ' ')"
    sleep 60
  done
  freestyle snapshot delete "$current" >/dev/null
  echo "deleted the previous snapshot $current"
}

case "${1:-}" in
  build) build ;;
  promote) promote ;;
  *) echo "usage: scripts/fs-snapshot.sh build|promote" >&2; exit 2 ;;
esac
