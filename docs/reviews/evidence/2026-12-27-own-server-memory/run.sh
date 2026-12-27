#!/usr/bin/env bash
# From the dev box: run.sh <worktree> <out dir> [cases|checks|e2e]...   (none named: all three)
#   cases   case.sh with the change and then at the base commit, each on a fresh 2 CPU / 4 GB machine
#   checks  update while a task runs, the user's service growing, a reboot, removal (checks.sh), on one such machine
#   e2e     vm.e2e.mjs, both phases with a real reboot (own-servers-2026-12-25/reboot-steps.sh), on a 16 GB machine
# Every VM is named dev-better-ui-mem-… and deleted on exit, also after a failure.
set -uo pipefail
[ $# -ge 2 ] || { sed -n '2,6p' "$0"; exit 2; }
tree=$(cd "$1" && pwd); out=$2; shift 2
what=${*:-cases checks e2e}
BASE=ff056c0b
E=/work/docs/reviews/evidence
export PATH="$HOME/.local/bin:$PATH"
FREESTYLE_API_KEY="$(tr -d '\n\r' < "$HOME/.manta-secrets/FREESTYLE_API_TOKEN")" || exit 1
export FREESTYLE_API_KEY
mkdir -p "$out"; tmp=$(mktemp -d); slug=""
delete() { [ -n "$slug" ] || return 0; for i in 1 2 3; do freestyle vm delete "$slug" >/dev/null 2>&1 && { echo "deleted $slug"; slug=""; return; }; sleep 3; done; echo "WARN: delete $slug failed" >&2; }
trap 'delete; rm -rf "$tmp"' EXIT; trap 'exit 1' INT TERM HUP

(cd "$tree" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -czf "$tmp/change.tgz") || exit 1
git -C "$tree" archive --format=tar.gz -o "$tmp/base.tgz" "$BASE" || exit 1
printf 'cd /work; export ELECTRON_SKIP_BINARY_DOWNLOAD=1; . scripts/fs-run-prepare.sh || exit 1; bash "$@"\n' > "$tmp/run.sh"

on() { freestyle vm exec "$slug" --linux-user root --timeout-ms 7200000 -- bash -lc "$1"; }
# vm <name> <snapshot>: a machine with the change in /root/change, the base in /root/base and the change in /work
vm() {
  delete
  slug=dev-better-ui-mem-$1-$(date +%s)
  freestyle vm create --snapshot-id "$2" --slug "$slug" --no-ssh --idle-timeout-seconds 900 --metadata purpose=dev-build --metadata project=better-ui >/dev/null || exit 1
  # joining needs 20 GB free; the small image has 8 (the large one has enough, and a disk only grows)
  [ "$2" != freestyle/ubuntu-sm ] || freestyle vm resize "$slug" --storage 40960 >/dev/null || exit 1
  for f in change.tgz base.tgz run.sh; do freestyle vm scp "$tmp/$f" "$slug:/root/$f" >/dev/null || exit 1; done
  on 'for t in change base; do mkdir -p /root/$t && tar -xzf /root/$t.tgz -C /root/$t; done; cp -a /root/change /work && chmod -R a+rwX /work' || exit 1
}
reboot() {
  local was now i; was=$(on 'cat /proc/sys/kernel/random/boot_id'); on 'sync; systemd-run --on-active=2 systemctl reboot' >/dev/null 2>&1
  for i in $(seq 60); do sleep 5; now=$(on 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null); [ -n "$now" ] && [ "$now" != "$was" ] && { echo "[rebooted]"; return; }; done
  echo "[NO REBOOT SEEN]"; exit 1
}
fetch() { freestyle vm scp "$slug:$1" "$2" >/dev/null || echo "[no $1 to fetch]"; }
# the base code with this folder's scripts
to_base() { on 'rm -rf /work && cp -a /root/base /work && mkdir -p /work/docs/reviews/evidence && cp -a /root/change/docs/reviews/evidence/2026-12-27-own-server-memory /work/docs/reviews/evidence/ && chmod -R a+rwX /work'; }

status=0
for w in $what; do
  case $w in
    cases)
      vm change freestyle/ubuntu-sm
      on "bash /root/run.sh $E/2026-12-27-own-server-memory/case.sh" || status=1
      fetch /work/out "$out/change"
      target=$(on 'cat /work/out/c-target 2>/dev/null')
      vm base freestyle/ubuntu-sm
      to_base || exit 1
      on "LABEL=base C_TARGET=$target CASES=a,b${target:+,c} bash /root/run.sh $E/2026-12-27-own-server-memory/case.sh"   # the base is expected to fail
      fetch /work/out "$out/base" ;;
    checks)
      vm checks freestyle/ubuntu-sm
      to_base || exit 1
      on "bash /root/run.sh $E/2026-12-27-own-server-memory/checks.sh 1" || status=1
      reboot
      on "bash /root/run.sh $E/2026-12-27-own-server-memory/checks.sh 2" || status=1
      fetch /root/out "$out/checks" ;;
    e2e)
      vm e2e freestyle/ubuntu-lg
      for step in 1 2 3; do
        on "bash /root/run.sh $E/own-servers-2026-12-25/reboot-steps.sh $step" | tee -a "$out/e2e.txt"
        [ "$step" = 3 ] || reboot
      done
      grep -E 'FAIL|LEFT|NEVER' "$out/e2e.txt" && status=1
      [ "$(grep -c 'RESULT .*all passed' "$out/e2e.txt")" = 2 ] || status=1 ;;
    *) echo "unknown: $w"; exit 2 ;;
  esac
  delete
done
echo "[end] status=$status, results in $out"
exit $status
