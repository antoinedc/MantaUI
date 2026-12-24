# Job file for fs-run.sh: node_modules and Node come from the repo's prepare hook.
set -u; touch /tmp/THROWAWAY_VM; mkdir -p /work/out /var/tmp/pace; df -h / /var/tmp | tail -2; nproc; free -m | sed -n 2p
which tmux python3 >/dev/null || (apt-get update -qq; apt-get install -y -qq tmux python3) >/dev/null 2>&1; ulimit -n 65535
export RIOPS="$(cat docs/reviews/2026-12-24-history-retention/.riops 2>/dev/null)"; [ -n "$RIOPS" ] || unset RIOPS
node docs/reviews/2026-12-24-history-retention/pace.mjs 2>&1; echo "rc=$?"; tail -5 /work/out/opencode.log /work/out/manta.log | cut -c1-300; gzip -9 /work/out/*.log 2>/dev/null; true
