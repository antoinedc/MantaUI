#!/usr/bin/env bash
# `~/.local/bin/fs-run.sh better-ui <worktree> docs/reviews/evidence/own-servers-2026-12-25-tasks/cases.sh`
# It CHANGES the machine: only on a throwaway one.
cd /work && [ -f /root/run.sh ] || exit 1
echo '127.0.0.1 gateway.mantaui.com' >> /etc/hosts # nothing here may reach the real gateway
ip link add mbox type dummy && ip addr add 100.64.0.1/32 dev mbox && ip link set mbox up
echo '{"git_sha":"r1"}' > RELEASE.json
. /etc/os-release; echo "## $PRETTY_NAME, kernel $(uname -r), $(systemctl --version | head -1)"
git config --global --add safe.directory '*'
timeout 2400 node docs/reviews/evidence/own-servers-2026-12-25-tasks/cases.mjs
