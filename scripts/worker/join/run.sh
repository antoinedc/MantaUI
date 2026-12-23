#!/usr/bin/env bash
# The join's real run from a checkout: a throwaway folder with a fresh clone of the release, a fresh clone of the project at the base,
# Node 24 and the four packages the coordinator's process needs; then run.mjs. Nothing is deleted from the folder: that is the caller's.
#   FREESTYLE_API_KEY=… [OPENCODE_GO_KEY=…] [KEEP=1] scripts/worker/join/run.sh <folder> <probe|dry|real|down>…
set -euo pipefail
D=$1; shift
HERE=$(cd "$(dirname "$0")/../../.." && pwd)
mkdir -p "$D"
if [ ! -d "$D/node" ]; then
  v=$(curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt | grep -o 'node-v24[0-9.]*-linux-x64.tar.xz' | head -1)
  mkdir -p "$D/node" && curl -fsSL "https://nodejs.org/dist/latest-v24.x/$v" | tar -xJ -C "$D/node" --strip-components=1
fi
export PATH="$D/node/bin:$PATH"
if [ ! -d "$D/release" ]; then
  git clone -q --no-hardlinks "$HERE" "$D/release"
  (cd "$D/release" && npm install --no-save --ignore-scripts --no-audit --no-fund --omit=dev --prefix "$D/deps" ws@8 freestyle@0.2.26 @secretlint/core@14.0.1 >/dev/null && mv "$D/deps/node_modules" node_modules)
fi
git -C "$D/release" pull -q --ff-only
if [ ! -d "$D/project" ]; then
  git clone -q --no-hardlinks "$HERE" "$D/project"
  git -C "$D/project" checkout -q -B main 398c4ee000
  git -C "$D/project" remote remove origin
  git -C "$D/project" config user.name "$(git -C "$HERE" config user.name)"
  git -C "$D/project" config user.email "$(git -C "$HERE" config user.email)"
  git clone -q --no-hardlinks "$D/project" "$D/forge"
fi
# the brief of the trial, unchanged
git -C "$HERE" show freestyle-worker-trial-as-in-the:docs/reviews/2026-12-23-freestyle-worker-trial/driver/real-424.md >"$D/brief.md"
exec node "$D/release/scripts/worker/join/run.mjs" "$D" "$@"
