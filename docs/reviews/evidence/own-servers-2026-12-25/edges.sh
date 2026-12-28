#!/usr/bin/env bash
# Owner review of #486 PR 1, round 4: joins, removals, repairs and re-adds that are cut or refused, on a real server.
# Only through `~/.local/bin/fs-run.sh better-ui <worktree> 'bash docs/reviews/evidence/own-servers-2026-12-25/edges.sh [part...]' dev-manta-base`.
. /work/docs/reviews/evidence/own-servers-2026-12-25/lib.sh
net; rel r1; box; about
useradd -m -s /bin/bash me; echo 'me ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/me; sudo -V | head -1
by_hand() { /opt/manta-releases/current/node/bin/node /opt/manta-releases/current/app/scripts/worker/server/manta-workspace uninstall 2>&1 | tail -2; }
image() { mkdir -p $S/images/p/project; echo x > $S/images/p/project/f; }
make_a() { image; send make+a+--image+p+--limit-ms+36000000+--keep-ms+36000000 | cut -c1-80; }
removed() { adm "/remove?id=$(id1)"; echo; sleep 4; left; gone; }

cuts() {
  echo "# 1 A JOIN CUT DURING Installing..."
  echo "## uncut, timed"; python3 $E/terminal.py none Installing 0 "$(adm /mint)"; waitup; removed
  local s
  for s in 0.1 1 3 5 7 8 9 10 11 12 13 14; do echo "## Ctrl-C after $s s"; python3 $E/terminal.py ctrlc Installing... $s "$(adm /mint)"; left; gone; done
  for s in 0.5 4 8 10 12; do echo "## the terminal is lost after $s s"; python3 $E/terminal.py hangup Installing... $s "$(adm /mint)"; sleep 4; left; gone; done
  for s in 1 6 10; do echo "## the setup alone is killed after $s s"; python3 $E/terminal.py killsetup Installing... $s "$(adm /mint)"; left; gone; done
  echo "## the same server joins after all that"; join; waitup; adm /list; echo; removed
}

removal() {
  echo "# 2 A REMOVAL CUT, THEN RUN AGAIN"
  local ms at i
  echo "## killed while it waits for an update; Remove again at once"
  rel r1; box; join; waitup; rel r2
  for i in $(seq 240); do [ -d /opt/manta-releases/r2.new/app/node_modules ] && break; sleep 0.25; done; ls /opt/manta-releases | tr '\n' ' '; echo
  adm "/remove?id=$(id1)" > /tmp/rm1 & sleep 1; echo "  uninstalls running: $(pgrep -fc 'manta-workspace uninstall')"; pkill -9 -f 'manta-workspace uninstall'; wait $!; echo "  first: $(cat /tmp/rm1)"
  echo "  update still going: $(ls -d /opt/manta-releases/r2.new 2>/dev/null)"; echo "  again:"; removed
  for ms in 0.1 0.25 0.4 0.6 0.8 1.0 1.2 1.4; do
    echo "## killed $ms s into its own work, with a workspace on the server"
    rel r1; box; join >/dev/null; waitup; make_a
    adm "/remove?id=$(id1)" > /tmp/rm1 &
    for i in $(seq 200); do pgrep -f 'manta-workspace uninstall' >/dev/null && break; sleep 0.02; done
    sleep $ms; pkill -9 -f 'manta-workspace uninstall' && at=cut || at="ended before the cut"
    wait $!; echo "  $at: $(cat /tmp/rm1); then: units $(ls /etc/systemd/system | grep -c manta), state $(ls -d $S 2>/dev/null), programs $(ls -d /opt/manta-releases/current 2>/dev/null), link $(systemctl is-active manta-link)"
    [ "$(rows)" = 0 ] || { echo "  again from the box: $(adm "/remove?id=$(id1)")"; sleep 4; }
    left; [ ! -e /opt/manta-releases/current ] || { echo "  by hand: $(by_hand)"; left; }
    gone
  done
}

repair() {
  echo "# 3 DISK: 20 GB for a first join, 2 GB for a repair"
  local f m
  free() { df -PB1M /opt | awk 'NR==2{print $4}'; }
  fill() { rm -f /filler; sync; fallocate -l $(( $(free) - $1 ))M /filler; echo "  free now: $(free) MiB"; }
  rel r1; box; fill 18000; echo "## a first join with 18000 MiB"; join; left
  rm -f /filler; join; waitup
  systemctl stop manta-link; fill 1700; echo "## a repair with 1700 MiB"; join; systemctl start manta-link; sleep 3; echo "  answers: $(send readings | cut -c1-120)"
  systemctl stop manta-link; rel r2; box; fill 1950
  echo "## a repair with 1950 MiB (2.04 GB) that has a new release to install"
  ( m=999999; while [ ! -e /tmp/stopm ]; do f=$(free); [ "$f" -lt "$m" ] && m=$f && echo $m > /tmp/minfree; sleep 0.2; done ) &
  join; touch /tmp/stopm; echo "  lowest free during it: $(cat /tmp/minfree) MiB"; waitup; adm /list; echo; rm -f /filler; removed
}

late() {
  echo "# 4 A REPAIR REFUSED LATE, THEN AN UPDATE THAT FAILS"
  local link ws
  rel r1; box; join; waitup; make_a
  send start+a --data-binary '{"url":"http://100.64.0.1:8787","code":"abc","kind":"byo"}' | cut -c1-80
  link=$(systemctl show -p MainPID --value manta-link); ws=$(systemctl show -p MainPID --value manta-ws@a)
  same() { echo "  link $(systemctl is-active manta-link), same process: $([ "$link" = "$(systemctl show -p MainPID --value manta-link)" ] && echo yes || echo no); workspace $(systemctl is-active manta-ws@a), same process: $([ "$ws" = "$(systemctl show -p MainPID --value manta-ws@a)" ] && echo yes || echo no); current $(readlink /opt/manta-releases/current)"; }
  wall_off; echo "## the repair, refused by the wall proof"; : > /root/box.log; join; same; echo "  a command: $(send readings)"
  echo "## an update whose download fails"; touch /root/bad-release; rel r2; box
  for i in $(seq 120); do grep -qa 'update to r2' /root/box.log && break; sleep 1; done; grep -a 'update to' /root/box.log; sleep 35; same; echo "  a command: $(send readings)"
  echo "## an update refused by the wall proof"; rm /root/bad-release; rel r3; box
  for i in $(seq 240); do grep -qa 'update to r3' /root/box.log && break; sleep 1; done; grep -a 'update to r3' /root/box.log; sleep 35; same; echo "  a command: $(send readings)"
  echo "  answers to the link's calls so far: $(grep -a /poll /root/box.log | awk '{print $NF}' | sort | uniq -c | tr '\n' ' ')"
  echo "## the wall works again: the next update goes through"; wall_on; box
  for i in $(seq 240); do adm /list | grep '"release":"r3"' | grep -q '"walls":true' && break; sleep 1; done; adm /list; echo; same; echo "  $(send list | cut -c1-300)"
  removed
}

readd() {
  echo "# 5 A REMOVED SERVER ADDED AGAIN, AND IT FAILS"
  rel r1; box; join; waitup; make_a
  echo "unsaved work" > $S/homes/a/project/WORK.txt; chown mw-a: $S/homes/a/project/WORK.txt
  systemctl stop manta-link; echo "## removed while silent"; sleep 42; adm "/remove?id=$(id1)"; echo; echo "  rows: $(rows)"
  kept() { quiet; echo "  rows: $(rows); work: $(cat $S/homes/a/project/WORK.txt 2>&1); record: $(ls $S/workspaces | tr '\n' ' '); user: $(id -un mw-a 2>&1); current: $(readlink /opt/manta-releases/current); link: $(systemctl is-active manta-link)"; }
  echo "## the download fails"; touch /root/bad-release; join; rm /root/bad-release; kept
  echo "## Ctrl-C during Installing..., with a new release"; rel r2; box; python3 $E/terminal.py ctrlc Installing... 4 "$(adm /mint)"; kept
  echo "## the setup is killed"; python3 $E/terminal.py killsetup Installing... 5 "$(adm /mint)"; kept
  echo "## the wall proof fails"; wall_off; join; kept; wall_on
  echo "## it works"; join; waitup; kept; echo "  $(send list)"
  removed
}

for part in ${*:-cuts removal repair late readd}; do $part; done
echo "# DONE"
