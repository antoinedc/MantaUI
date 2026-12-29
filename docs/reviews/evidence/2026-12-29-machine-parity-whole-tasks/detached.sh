#!/usr/bin/env bash
# whole.sh on a throwaway Freestyle machine, started detached and watched with short commands: a long attached one was cut off
# ("unknown exec id"). detached.sh <worktree> <server|sandbox> <log>. The machine is always deleted.
set -uo pipefail
TREE=$1 KIND=$2 LOG=$3
export PATH="$HOME/.local/bin:$PATH"; FREESTYLE_API_KEY="$(tr -d '\n\r' < "$HOME/.manta-secrets/FREESTYLE_API_TOKEN")"; export FREESTYLE_API_KEY
VM=dev-mantaui-whole-$(date +%s); T=$(mktemp -d)
cleanup() { for i in 1 2 3 4; do freestyle vm delete "$VM" >/dev/null 2>&1; freestyle vm get "$VM" 2>&1 | grep -q NOT_FOUND && { echo "deleted $VM"; break; }; sleep 3; done; rm -rf "$T"; }
trap cleanup EXIT; trap 'exit 1' INT TERM
(cd "$TREE" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -czf "$T/src.tgz")
freestyle vm create --snapshot-id freestyle/ubuntu --slug "$VM" --no-ssh --idle-timeout-seconds 900 --ephemeral --metadata purpose=dev-build --metadata project=mantaui >/dev/null || exit 1
echo "started $VM"
x() { timeout 60 freestyle vm exec "$VM" --linux-user root --timeout-ms 50000 -- bash -c "$1"; }
freestyle vm scp "$T/src.tgz" "$VM:/root/src.tgz" >/dev/null
printf 'cd /work && . scripts/fs-run-prepare.sh && touch /root/run.sh && bash docs/reviews/evidence/2026-12-29-machine-parity-whole-tasks/whole.sh %s\necho JOB-ENDED\n' "$KIND" > "$T/job.sh"
freestyle vm scp "$T/job.sh" "$VM:/root/job.sh" >/dev/null
x 'mkdir -p /work && tar -xzf /root/src.tgz -C /work && (setsid nohup bash /root/job.sh > /root/job.log 2>&1 < /dev/null &) ; echo launched'
for i in $(seq 90); do sleep 15; x 'cat /root/job.log' > "$T/log" 2>/dev/null && [ -s "$T/log" ] && cp "$T/log" "$LOG"; grep -q JOB-ENDED "$LOG" 2>/dev/null && break; done
