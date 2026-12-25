#!/usr/bin/env bash
# From the dev box: reboot-run.sh <worktree>. One throwaway VM (fs-run.sh's are deleted when they stop, so they can't reboot).
set -uo pipefail
tree=$1; E=/work/docs/reviews/evidence/own-servers-2026-12-25
export PATH="$HOME/.local/bin:$PATH" FREESTYLE_API_KEY="$(tr -d '\n\r' < "$HOME/.manta-secrets/FREESTYLE_API_TOKEN")"
slug=dev-better-ui-reboot-$(date +%s); tmp=$(mktemp -d)
cleanup() { for i in 1 2 3; do freestyle vm delete "$slug" >/dev/null 2>&1 && echo "deleted $slug" && break; sleep 3; done; rm -rf "$tmp"; }
trap cleanup EXIT; trap 'exit 1' INT TERM HUP
(cd "$tree" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -czf "$tmp/src.tgz")
freestyle vm create --snapshot-id dev-manta-base --slug "$slug" --no-ssh --idle-timeout-seconds 900 --metadata purpose=dev-build --metadata project=better-ui >/dev/null || exit 1
on() { freestyle vm exec "$slug" --linux-user root --timeout-ms 3600000 -- bash -lc "$1"; }
freestyle vm scp "$tmp/src.tgz" "$slug:/root/src.tgz" >/dev/null
printf 'cd /work; . scripts/fs-run-prepare.sh; bash "$@"\n' > "$tmp/run.sh"; freestyle vm scp "$tmp/run.sh" "$slug:/root/run.sh" >/dev/null
on 'mkdir -p /work && tar -xzf /root/src.tgz -C /work && chmod -R a+rwX /work'
reboot() {
  local was now i; was=$(on 'cat /proc/sys/kernel/random/boot_id'); on 'sync; systemd-run --on-active=2 systemctl reboot' >/dev/null 2>&1
  for i in $(seq 60); do sleep 5; now=$(on 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null); [ -n "$now" ] && [ "$now" != "$was" ] && { echo "[rebooted: $was -> $now]"; return; }; done
  echo "[NO REBOOT SEEN]"; exit 1
}
on "bash /root/run.sh $E/reboot-steps.sh 1"; reboot; on "bash /root/run.sh $E/reboot-steps.sh 2"; reboot; on "bash /root/run.sh $E/reboot-steps.sh 3"
echo "[end]"
