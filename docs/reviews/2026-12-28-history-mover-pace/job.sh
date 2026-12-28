# Usage: MODE=pace|large|bulk [SMALL=n] [MINUTES=n] bash job.sh, on a throwaway VM (fs-run.sh prepares Node and node_modules).
set -u; D=docs/reviews/2026-12-28-history-mover-pace; touch /tmp/THROWAWAY_VM; mkdir -p /work/out /var/tmp/pace; df -h / | tail -1; nproc; free -m | sed -n 2p
which tmux python3 >/dev/null || (apt-get update -qq; apt-get install -y -qq tmux python3) >/dev/null 2>&1; ulimit -n 65535
node $D/pace.mjs 2>&1; echo "rc=$?"; grep -v '^\[history-archive\] moved' /work/out/manta.log | tail -15 | cut -c1-250; tail -3 /work/out/opencode.log | cut -c1-250; gzip -9 /work/out/*.log 2>/dev/null; true
