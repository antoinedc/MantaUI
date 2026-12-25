#!/usr/bin/env bash
# Owner review of #486 joins and restarts: the independent case and the limits, with the real box routes and a real server.
# It CHANGES the machine: only through `~/.local/bin/fs-run.sh better-ui <worktree> <job> dev-manta-base`.
# /work/src/server/ownServers.base.mjs, when there: the routes before the fix, as a control of the independent case.
. /work/docs/reviews/evidence/own-servers-2026-12-25/lib.sh
# (from the store: a server that has not called yet is not in the list)
rows() { grep -o '"credentialHash"' /root/boxstate/own.json 2>/dev/null | wc -l; }
rm -f /root/clock; net; rel r1; box; about
R=/opt/manta-releases
state() {
  local h; h=$(sed -n 's/.*"credential":"\([^"]*\)".*/\1/p' $S/link.json 2>/dev/null | tr -d '\n' | sha256sum | cut -d' ' -f1)
  echo "  rows $(rows); listed $(adm /list | grep -o '"id":"[^"]*"\|"addId":[^,]*\|"contact":"[a-z]*"' | tr '\n' ' '); adding $(adm /adding)"
  echo "  the server holds $(grep -q "\"credentialHash\": *\"$h\"" /root/boxstate/own.json && echo "the newest credential" || { grep -q "\"earlierHash\": *\"$h\"" /root/boxstate/own.json && echo "the earlier credential" || echo "A CREDENTIAL THE BOX DOESN'T KNOW"; }); current $(readlink $R/current); link $(systemctl is-active manta-link)"
}
mark() { echo $(( $(wc -l < /root/box.log) + 1 )); }
polls() { sleep 35; echo "  the link's calls since then: $(tail -n +$1 /root/box.log | grep -a '/poll' | awk '{print $NF}' | sort | uniq -c | tr '\n' ' ')"; }
unblock() { sed '/registry.npmjs.org/d' /etc/hosts > /tmp/h; cat /tmp/h > /etc/hosts; }
# the registry goes away at the moment the OpenCode download starts: everything before it is real
block() { ( for i in $(seq 30000); do p=$(pgrep -f 'opencode-v2/fetch-binary.mjs' | head -1); if [ -n "$p" ]; then kill -STOP $p; echo '127.0.0.9 registry.npmjs.org' >> /etc/hosts; kill -CONT $p; echo "  (registry blocked as the OpenCode download starts)"; exit; fi; sleep 0.01; done ) & }
installing() { for i in $(seq 600); do [ -d $R/$1.new/app/node_modules ] && return; sleep 0.2; done; echo "  NEVER INSTALLING"; }
until_heard() { local t; t=$(date +%s); for i in $(seq 400); do adm /list | grep -q '"contact":"heard"' && break; sleep 0.25; done; echo "  heard after $(( $(date +%s) - t )) s"; }
same() { echo "  same row: $([ "$(id1)" = "$1" ] && echo yes || echo NO)"; }
take_away() { echo "  remove: $(adm "/remove?id=$(id1)")"; sleep 4; left; gone; }

first() {
  echo "# A A FIRST JOIN, WATCHED"
  rm -f /tmp/seen
  ( last=; for i in $(seq 1200); do now="adding $(adm /adding | sed 's/"addId":"[^"]*",//'), listed $(adm /list | grep -o '"contact":"[a-z]*"' | tr '\n' ' ')"; [ "$now" = "$last" ] || { echo "    $(date +%T) $now"; last=$now; }; [ -e /tmp/seen ] && exit; sleep 0.2; done ) &
  local w=$!
  join; echo "    $(date +%T) the command has ended"; waitup; touch /tmp/seen; wait $w; state
}

independent() {
  echo "# B REPAIR TO ANOTHER RELEASE, THE OPENCODE DOWNLOAD BLOCKED"
  local m id; id=$(id1)
  echo "## the server lost contact: its link is stopped"; systemctl stop manta-link; rel r2; box
  block; join; m=$(mark); systemctl start manta-link; polls $m; state; same $id
  echo "## run again, still blocked, the link running"; m=$(mark); join; polls $m; state; same $id
  echo "  a command: $(send readings | cut -c1-90)"
  unblock; echo "## run again, not blocked"; join; for i in $(seq 90); do [ "$(adm /adding)" = "[]" ] && break; sleep 1; done; waitup; m=$(mark); polls $m; state; same $id
}

running() {
  echo "# C THE SAME WITH THE LINK RUNNING THROUGHOUT"
  local m id; id=$(id1)
  touch /root/bad-release; rel r3; box; for i in $(seq 120); do grep -qa 'update to r3' /root/box.log && break; sleep 1; done; rm -f /root/bad-release
  grep -a 'update to r3' /root/box.log | head -1; echo "  (so the box does not try its own update again for 10 min)"
  m=$(mark); block; join; polls $m; state; unblock
  echo "## run again, not blocked"; m=$(mark); join; waitup; polls $m; state; same $id
}

restart() {
  echo "# D THE BOX RESTARTS"
  local id; id=$(id1)
  echo "## Remove at once"; box; echo "  $(adm "/remove?id=$id")"; until_heard; state
  echo "## down for 60 s, then Remove at once"; pkill -f box.mjs; sleep 60; box; echo "  $(adm "/remove?id=$id")"; until_heard; state
  echo "## a server that stays silent"; systemctl stop manta-link; box; sleep 83; echo "  85 s: $(adm /list | cut -c1-200)"; sleep 8; echo "  93 s: $(adm /list | cut -c1-200)"; echo "  stored: $(grep -o '"silentSince": *[0-9]*' /root/boxstate/own.json)"
  systemctl start manta-link; until_heard; echo "  stored: $(grep -o '"silentSince": *[0-9]*' /root/boxstate/own.json || echo none)"
  echo "## Remove, once it has called"; take_away
}

limit() {
  echo "# E PAST THE 30 MINUTES (the box's clock is moved)"
  echo "## a first join, during Installing..."; rel r1; box; ( installing r1; echo 31 > /root/clock; echo "  (31 min later)" ) & join; left; rm -f /root/clock; gone
  echo "## a first join, while Node downloads"; ( for i in $(seq 1200); do ls $R/r1.new/node-v* >/dev/null 2>&1 && break; sleep 0.05; done; echo 31 > /root/clock; echo "  (31 min later)" ) & join; left; rm -f /root/clock; gone
  echo "## a repair, during Installing..."; join; waitup; local id; id=$(id1); systemctl stop manta-link; rel r2; box
  ( installing r2; echo 31 > /root/clock; sleep 1; echo "  (31 min later) adding $(adm /adding)" ) & join; until_heard; waitup; state; same $id
  echo "## a repair refused at the wall proof"; wall_off; join; sleep 5; state; echo "  a command: $(send readings | cut -c1-120)"; wall_on
  rm -f /root/clock; box; until_heard; take_away
}

cut_answer() {
  echo "# F THE COMMAND CUT WHILE THE BOX PREPARES ITS ANSWER"
  rel r9; box; local c w m; c=$(adm /mint); m=$(mark)
  bash -c "$c" & w=$!
  for i in $(seq 500); do pgrep -f 'server/join$' >/dev/null && break; sleep 0.01; done; sleep 0.2; pkill -KILL -f 'server/join$'; wait $w
  echo "  cut; joins answered: $(tail -n +$m /root/box.log | grep -ac 'server/join 200')"; sleep 10; echo "  10 s later: rows $(rows), adding $(adm /adding)"
  echo "## the same command"; bash -c "$c" 2>&1 | sed 's/^/  | /'; until_heard; waitup; state
  take_away
}

control() {
  [ -f /work/src/server/ownServers.base.mjs ] || return
  echo "# G CONTROL: THE INDEPENDENT CASE WITH THE ROUTES BEFORE THE FIX"
  local m; export OWN=/work/src/server/ownServers.base.mjs; rel r1; box; join; waitup
  systemctl stop manta-link; rel r2; box; block; join; m=$(mark); systemctl start manta-link; polls $m; unblock; state
  echo "## run again"; join; sleep 5; echo "  rows $(rows)"; unset OWN; wipe
}

manta_starts() {
  echo "# H THE REAL manta-server CALLS start(): a server it never hears is stored as silent 90 s after it listens"
  local f=/root/mh/.manta/own-servers.json; mkdir -p /root/mh/.manta
  echo '{"codes":[],"removed":[],"servers":[{"id":"srv-1","hostname":"h","addedAt":1,"credentialHash":"x"}]}' > $f
  cd /work; HOME=/root/mh MANTA_STATE_HOME=/root/mh MANTA_MOBILE_PORT=8899 MANTA_MOBILE_HOST=127.0.0.1 setsid $NODE src/server/index.mjs > /root/manta.log 2>&1 < /dev/null &
  for i in $(seq 90); do grep -q 'manta listening' /root/manta.log && break; sleep 1; done; echo "  $(date +%s) $(grep -m1 'manta listening' /root/manta.log || tail -5 /root/manta.log)"
  sleep 80; echo "  80 s: $(grep -o '"silentSince": *[0-9]*' $f || echo 'nothing stored')"; sleep 15; echo "  95 s: $(grep -o '"silentSince": *[0-9]*' $f || echo 'nothing stored')"
  pkill -f src/server/index.mjs
}

for part in ${*:-first independent running restart limit cut_answer control manta_starts}; do $part; done
echo "# DONE"
