#!/usr/bin/env bash
# The memory cases a, b and c on a 2 CPU / 4 GB machine without swap: a real join and link, a stand-in for the user's own service,
# and one workspace with a hungry program in it. It CHANGES the machine: only on a throwaway one.
#   fs-run.sh better-ui <worktree> 'bash docs/reviews/evidence/2026-12-27-own-server-memory/case.sh' freestyle/ubuntu-sm
# runs it on the code in <worktree>; run.sh (same folder) runs it at the base commit too. LABEL names the results, C_TARGET (bytes,
# from the change's run) is what case c grows to at the base, which has no limit to stop under.
export LABEL=${LABEL:-change}
here=/work/docs/reviews/evidence/2026-12-27-own-server-memory
. /work/docs/reviews/evidence/own-servers-2026-12-25/lib.sh
mkdir -p /work/out
exec > >(tee "/work/out/$LABEL.txt") 2>&1
# the stand-ins (box, coordinator, measurements) are not what is under test: they are not the ones to be killed
echo -900 >/proc/$$/oom_score_adj
swapoff -a
about; echo "nproc $(nproc)"; free -m
[ "$(nproc)" = 2 ] && [ "$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)" -lt 4300000 ] || { echo "NOT a 2 CPU / 4 GB machine: stopped"; exit 1; }
net; rel "$LABEL"; box; join; waitup
adm /list | grep -q '"walls":true' || { echo "the server never came up"; tail -n 30 /root/box.log; exit 1; }
MANTA_SERVER_ID=$(id1) timeout 3600 /opt/manta-releases/current/node/bin/node "$here/case.mjs"
