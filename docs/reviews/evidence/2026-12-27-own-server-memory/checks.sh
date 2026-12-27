#!/usr/bin/env bash
# The update, independent-service and reboot checks, on one 2 CPU / 4 GB machine: checks.sh 1, a real reboot, checks.sh 2 (run.sh
# does both). /work holds the base commit's code and /root/change the change's. It CHANGES the machine: only on a throwaway one.
. /work/docs/reviews/evidence/own-servers-2026-12-25/lib.sh
mkdir -p /root/out
exec > >(tee -a /root/out/checks.txt) 2>&1
echo -900 >/proc/$$/oom_score_adj
swapoff -a
failed=0
check() { if eval "$2"; then echo "  ok  $1  [${3:-}]"; else echo "FAIL  $1  [${3:-}]"; failed=1; fi; }
max() { systemctl show --property=MemoryMax --value mantaworkspaces.slice; }
NODEBIN=/opt/manta-releases/current/node/bin/node
start_a() {
  printf 'stand-in-login\n' | curl -s -m 60 --data-binary @- "$A/send?id=$(id1)&w=login+a"; echo
}

if [ "$1" = 1 ]; then
  about; echo "nproc $(nproc)"; free -m
  net; rel base; box; join; waitup
  mkdir -p $S/images/proj/project
  send make+a+--image+proj+--limit-ms+14400000+--keep-ms+3600000
  start_a
  printf '{"url":"http://100.64.0.1:8787","code":"stand-in","kind":"byo"}' | curl -s -m 60 --data-binary @- "$A/send?id=$(id1)&w=start+a"; echo
  # a task holding 1 GB, as the workspace's user in the tasks' group (in a scope of its own: the worker has no box here, and the
  # group of its service comes and goes with its restarts)
  cd /
  systemd-run --quiet --scope --slice=mantaworkspaces.slice sh -c "echo 800 >/proc/self/oom_score_adj; exec setpriv --reuid=mw-a --regid=mw-a --clear-groups $NODEBIN -e 'const held = Buffer.alloc(1e9, 1); setInterval(() => held[0], 1000)'" >/dev/null 2>&1 &
  hog=$!
  cd /work
  sleep 10
  check "the task holds its 1 GB in the tasks' group" 'kill -0 $hog && [ "$(cat /sys/fs/cgroup/mantaworkspaces.slice/memory.current)" -ge 1000000000 ]'
  echo "## update while a task runs"
  check "at the base there is no limit" '[ "$(max)" = infinity ]' "$(max)"
  cp -a /root/change/. /work/
  rel change
  t=$(date +%s)
  for i in $(seq 300); do [ "$(max)" != infinity ] && break; sleep 1; done
  check "the update sets the limit with nobody's help" '[[ "$(max)" =~ ^[0-9]+$ ]]' "$(max) after $(($(date +%s) - t)) s; $(adm /list)"
  check "the tasks' group has no swap" '[ "$(cat /sys/fs/cgroup/mantaworkspaces.slice/memory.swap.max)" = 0 ]'
  check "the task's process goes on" 'kill -0 $hog'

  echo "## the user's service grows by 1.5 GB while a task runs"
  systemd-run --quiet --unit=users-own-service $NODEBIN -e 'const held = [Buffer.alloc(300 * 1048576, 1)]; require("node:http").createServer((q, s) => { if (q.url === "/grow") for (let i = 0; i < 15; i++) held.push(Buffer.alloc(1e8, 1)); s.end("ok"); }).listen(7000, "127.0.0.1")'
  sleep 40
  service=$(systemctl show -p MainPID --value users-own-service)
  was=$(max)
  curl -s -m 60 http://127.0.0.1:7000/grow; echo
  t=$(date +%s)
  # 1.5 GB less, give or take what else moved, or the floor
  for i in $(seq 60); do [ "$(max)" -le $((was - 1200000000)) ] || [ "$(max)" -le 500002816 ] && break; sleep 1; done
  took=$(($(date +%s) - t))
  check "the limit follows within 30 s" '[ $took -le 30 ] && [ "$(max)" -lt $was ]' "$was → $(max) after $took s"
  sleep 30
  check "the service lives and answers" '[ "$(systemctl show -p MainPID --value users-own-service)" = "$service" ] && [ "$(curl -s -m 1 http://127.0.0.1:7000/)" = ok ]'
  echo "  the task's 1 GB process: $(kill -0 $hog 2>/dev/null && echo running || echo ended, as the limit is below what it holds)"
  journalctl -k --no-pager -o cat | grep 'oom-kill:' | cut -c1-250
  systemctl stop users-own-service
  echo "RESULT checks 1: $([ $failed = 0 ] && echo all passed || echo FAILED)"
else
  echo "## after the reboot"
  net; box; waitup
  check "the limit is set before the task starts again" '[[ "$(max)" =~ ^[0-9]+$ ]] && ! systemctl -q is-active manta-ws@a' "$(max), task $(systemctl is-active manta-ws@a)"
  start_a
  sleep 5
  check "the login starts the task again" '[ -n "$(systemctl show -p ExecMainStartTimestamp --value manta-ws@a)" ]' "$(systemctl is-active manta-ws@a)"
  echo "## removed: nothing of the limit stays"
  adm "/remove?id=$(id1)"; echo
  sleep 30
  l=$(left); echo "$l"
  check "nothing of Manta is left" 'grep -q "  OK " <<<"$l"'
  check "no file of the limit in /run/systemd/system.control" '! ls -R /run/systemd/system.control 2>/dev/null | grep -q mantaworkspaces' "$(ls -R /run/systemd/system.control 2>/dev/null | tr '\n' ' ')"
  echo "RESULT checks 2: $([ $failed = 0 ] && echo all passed || echo FAILED)"
fi
exit $failed
