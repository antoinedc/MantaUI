#!/usr/bin/env bash
# Prepare hook for `~/.local/bin/fs-run.sh` (shared runner). NOT run directly: the runner SOURCES it in /work, inside a Freestyle
# VM, right before the job, so a VM "full check" runs on the same toolchain as CI (.github/workflows/ci.yml):
#   - Node: the major in .nvmrc (the single pin; CI's setup-node steps read the same file). The image's own Node is used only when
#     it already has that major; otherwise the latest v<major>.x linux tarball is downloaded from nodejs.org, checked against that
#     release's SHASUMS256.txt, unpacked outside the checkout and put first on PATH.
#   - Packages (skipped when the checkout already has node_modules): the prepared snapshot's (scripts/fs-snapshot.sh, in
#     /opt/mantaui-deps) are moved into the checkout. Same package.json and package-lock.json as the snapshot: nothing is
#     installed. Otherwise the lockfile is checked against package.json (as `npm ci` would) and only the difference is installed.
#     Without prepared packages for this Node major: `npm ci`, as CI runs it.
#   - Pillow: `npm test` runs scripts/build-og-image.py, which imports PIL (CI installs it too).
# Prints `[fs-prepare] node vX npm vY`. Returns 1 (the runner then does not run the job) on any failure or if the final Node major
# differs from .nvmrc. Sourced, so no `set` options and no `exit`.
# Test overrides: FSPREP_NODE_DIST (default https://nodejs.org/dist), FSPREP_NODE_DIR (default /opt/fs-node),
# FSPREP_DEPS_DIR (default /opt/mantaui-deps).

fs_run_prepare() {
  local dist="${FSPREP_NODE_DIST:-https://nodejs.org/dist}" dir="${FSPREP_NODE_DIR:-/opt/fs-node}"
  local deps="${FSPREP_DEPS_DIR:-/opt/mantaui-deps}"
  local want have arch tmp sums line sha file

  want="$(tr -d '[:space:]' < .nvmrc 2>/dev/null | sed -E 's/^v//; s/\..*$//')"
  case "$want" in
    ''|*[!0-9]*) echo "[fs-prepare] .nvmrc missing or has no Node major" >&2; return 1 ;;
  esac

  have="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
  if [ "$have" != "$want" ]; then
    case "$(uname -m)" in
      x86_64) arch=linux-x64 ;;
      aarch64|arm64) arch=linux-arm64 ;;
      *) echo "[fs-prepare] unsupported machine $(uname -m)" >&2; return 1 ;;
    esac
    tmp="$(mktemp -d)" || { echo "[fs-prepare] mktemp failed" >&2; return 1; }
    sums="$tmp/SHASUMS256.txt"
    curl -fsSL "$dist/latest-v$want.x/SHASUMS256.txt" -o "$sums" \
      || { echo "[fs-prepare] could not download $dist/latest-v$want.x/SHASUMS256.txt" >&2; rm -rf "$tmp"; return 1; }
    line="$(grep -E " node-v[0-9.]+-$arch\.tar\.gz\$" "$sums" | head -n 1)"
    sha="${line%% *}"; file="${line##* }"
    if [ -z "$line" ]; then echo "[fs-prepare] no $arch tarball in the v$want.x checksum list" >&2; rm -rf "$tmp"; return 1; fi
    curl -fsSL "$dist/latest-v$want.x/$file" -o "$tmp/$file" \
      || { echo "[fs-prepare] could not download $file" >&2; rm -rf "$tmp"; return 1; }
    if [ "$(sha256sum "$tmp/$file" | cut -d' ' -f1)" != "$sha" ]; then
      echo "[fs-prepare] checksum mismatch for $file" >&2; rm -rf "$tmp"; return 1
    fi
    mkdir -p "$dir" && tar -xzf "$tmp/$file" -C "$dir" --strip-components=1 \
      || { echo "[fs-prepare] could not unpack $file into $dir" >&2; rm -rf "$tmp"; return 1; }
    rm -rf "$tmp"
    PATH="$dir/bin:$PATH"; export PATH
    hash -r
  fi

  have="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
  if [ "$have" != "$want" ]; then
    echo "[fs-prepare] node major is '${have:-none}', .nvmrc wants $want" >&2
    return 1
  fi

  if [ -e node_modules ]; then
    echo "[fs-prepare] node_modules already in the checkout; leaving it" >&2
  elif [ -d "$deps/node_modules" ] && [ "$(cat "$deps/node-major" 2>/dev/null)" = "$want" ]; then
    mv "$deps/node_modules" node_modules || { echo "[fs-prepare] could not move the snapshot's node_modules in" >&2; return 1; }
    if cmp -s package.json "$deps/package.json" && cmp -s package-lock.json "$deps/package-lock.json"; then
      echo "[fs-prepare] packages from the snapshot; nothing to install"
    else
      echo "[fs-prepare] the snapshot's packages are for other manifests: installing the difference (refresh: scripts/fs-snapshot.sh)"
      npm ci --dry-run --ignore-scripts >/dev/null || { echo "[fs-prepare] package-lock.json does not match package.json" >&2; return 1; }
      npm install --no-save --no-audit --no-fund || { echo "[fs-prepare] npm install failed" >&2; return 1; }
    fi
  else
    npm ci || { echo "[fs-prepare] npm ci failed" >&2; return 1; }
  fi

  if ! python3 -c 'import PIL' >/dev/null 2>&1; then
    python3 -m pip install --quiet --disable-pip-version-check pillow \
      || { echo "[fs-prepare] pip install pillow failed" >&2; return 1; }
  fi

  echo "[fs-prepare] node $(node --version) npm v$(npm --version)"
}

fs_run_prepare
