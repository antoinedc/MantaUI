#!/usr/bin/env bash
# check-bare-node.sh <linux tarball> — the packed Node and npm must start on stock distro images, which lack libraries
# that pack machines and CI runners have (libatomic, #240). Needs docker; runs the images of this machine's arch.
set -euo pipefail

[ "$#" -eq 1 ] || { echo "usage: check-bare-node.sh <tarball>" >&2; exit 2; }
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
tar -xzf "$1" -C "$dir" --strip-components=1
chmod 755 "$dir"

# The oldest of each family we expect boxes to run.
for image in ubuntu:20.04 debian:11; do
  echo "▸ $image"
  docker run --rm -v "$dir/runtime/node:/n:ro" "$image" sh -ec '
    if ldconfig -p | grep -q libatomic; then echo "this image has libatomic: the check proves nothing" >&2; exit 1; fi
    /n/bin/node -v
    PATH=/n/bin:$PATH npm -v'
done
echo "✓ the packed Node starts on stock distros"
