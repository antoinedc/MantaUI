#!/usr/bin/env bash
# smoke-packed.sh — prove a packed release tarball works, on the target it was built for (v3 plan, U13).
#
#   scripts/release/smoke-packed.sh <dist-dir> [--serve]
#
# <dist-dir> holds ONE manta-<version>-<arch>.tar.gz and its manta-<version>-<arch>.txt sidecar (what
# `pack.mjs --arch …` leaves in dist/). Extracts it to a temp dir and checks, with the release's own
# vendored Node:
#   * bin/manta is executable and its sha256 equals the manifest's sha256_bin_manta_<arch>;
#   * src/cli/manta.mjs, the server entry and the worker-unit renderer are in the tarball;
#   * `bin/manta --version`, `bin/manta coordinator --version`, `bin/manta worker --version` work;
#   * if tests/worker-conformance/run.mjs exists in this checkout: the reducers conformance smoke
#     (--adapter reducers --seeds 5) runs under the packed Node; else it says it is skipped;
#   * with --serve: `bin/manta coordinator` starts in a throwaway HOME, /api/version answers, it stops.
# Never installs anything and never touches the real HOME (the server runs in a temp HOME).
set -euo pipefail

dist="${1:?usage: smoke-packed.sh <dist-dir> [--serve]}"
serve=0
[ "${2:-}" = "--serve" ] && serve=1
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"

fail() { echo "✗ smoke-packed: $*" >&2; exit 1; }
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

shopt -s nullglob
tarballs=("$dist"/manta-*.tar.gz)
[ "${#tarballs[@]}" -eq 1 ] || fail "expected exactly one manta-*.tar.gz in $dist, found ${#tarballs[@]}"
tarball="${tarballs[0]}"
manifest="${tarball%.tar.gz}.txt"
[ -f "$manifest" ] || fail "missing manifest sidecar $manifest"
arch_key="$(basename "$tarball" .tar.gz | sed -E 's/^.*-(linux-x64|linux-arm64|darwin-arm64)$/\1/')"
case "$arch_key" in linux-x64|linux-arm64|darwin-arm64) ;; *) fail "cannot read the arch from $(basename "$tarball")" ;; esac
arch_key="${arch_key//-/_}"             # the manifest's key form: linux_x64 | linux_arm64 | darwin_arm64

work="$(mktemp -d)"
server_pid=""
cleanup() {
  [ -n "$server_pid" ] && kill "$server_pid" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

tar -xzf "$tarball" -C "$work"
root="$(echo "$work"/manta-*)"
[ -d "$root" ] || fail "tarball has no manta-<version>/ top directory"

for f in bin/manta src/cli/manta.mjs src/server/index.mjs scripts/install/render-worker-unit.mjs \
         scripts/install/captured-env.schema.json scripts/systemd/manta-worker.service \
         scripts/launchd/com.mantaui.worker.plist runtime/node/bin/node; do
  [ -f "$root/$f" ] || fail "tarball is missing $f"
done
[ -x "$root/bin/manta" ] || fail "bin/manta is not executable"

want="$(grep "^sha256_bin_manta_${arch_key}=" "$manifest" | head -n1 | cut -d= -f2-)"
[ -n "$want" ] || fail "manifest has no sha256_bin_manta_${arch_key}"
[ "$(sha256 "$root/bin/manta")" = "$want" ] || fail "bin/manta does not match the manifest's sha256_bin_manta_${arch_key}"
echo "✓ bin/manta sha256 matches the manifest"

for args in "--version" "coordinator --version" "worker --version"; do
  # shellcheck disable=SC2086
  out="$("$root/bin/manta" $args)" || fail "bin/manta $args failed"
  echo "$out" | grep -q '^manta ' || fail "bin/manta $args printed no version line"
  echo "$out" | grep -q '^protocol: ' || fail "bin/manta $args printed no protocol line"
  echo "✓ bin/manta $args → $(echo "$out" | head -n1)"
done

if [ -f "$repo/tests/worker-conformance/run.mjs" ]; then
  ( cd "$repo" && "$root/runtime/node/bin/node" tests/worker-conformance/run.mjs --adapter reducers --seeds 5 ) \
    || fail "worker conformance smoke failed under the packed Node"
  echo "✓ worker conformance smoke (reducers, 5 seeds)"
else
  echo "- worker conformance smoke skipped: tests/worker-conformance/run.mjs is not in this checkout"
fi

if [ "$serve" = "1" ]; then
  home="$work/home"; mkdir -p "$home"
  port="$(( 20000 + RANDOM % 20000 ))"
  # MANTA_GATEWAY_BASE=off: the throwaway server must not register itself on the real gateway.
  HOME="$home" MANTA_GATEWAY_BASE=off MANTA_MOBILE_HOST=127.0.0.1 MANTA_MOBILE_PORT="$port" "$root/bin/manta" coordinator >"$work/coordinator.log" 2>&1 &
  server_pid=$!
  token=""
  for _ in $(seq 1 60); do
    kill -0 "$server_pid" 2>/dev/null || { cat "$work/coordinator.log" >&2; fail "manta coordinator exited early"; }
    if [ -f "$home/.manta/auth.json" ]; then
      token="$("$root/runtime/node/bin/node" -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).box_token||"")}catch{}' "$home/.manta/auth.json")"
    fi
    if [ -n "$token" ] && curl -fsS --max-time 3 -H "Authorization: Bearer $token" "http://127.0.0.1:$port/api/version" >"$work/version.json" 2>/dev/null; then
      echo "✓ manta coordinator answers /api/version: $(cat "$work/version.json")"
      kill "$server_pid"; wait "$server_pid" 2>/dev/null || true; server_pid=""
      echo "✓ coordinator stopped"
      exit 0
    fi
    sleep 1
  done
  cat "$work/coordinator.log" >&2
  fail "manta coordinator did not answer /api/version within 60s"
fi
