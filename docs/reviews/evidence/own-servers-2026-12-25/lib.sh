# Shared by edges.sh, reboot-*.sh and more-distributions.sh: the real box routes as a stand-in box, and what is left on the server.
# It CHANGES the machine: only on a throwaway one.
cd /work && [ -f /root/run.sh ] || exit 1
E=/work/docs/reviews/evidence/own-servers-2026-12-25
grep -q gateway.mantaui.com /etc/hosts || echo '127.0.0.1 gateway.mantaui.com' >> /etc/hosts # nothing here may reach the real gateway
NODE=$(command -v node); A=http://127.0.0.1:8788; S=/var/lib/manta-server
mkdir -p /root/boxstate
net() { ip link add mbox type dummy 2>/dev/null; ip addr add 100.64.0.1/32 dev mbox 2>/dev/null; ip link set mbox up; }
box() { pkill -f box.mjs; sleep 1; setsid $NODE $E/box.mjs >>/root/box.log 2>&1 </dev/null & sleep 2; }
rel() { echo "{\"git_sha\":\"$1\"}" > /work/RELEASE.json; }
adm() { curl -s -m "${2:-960}" "$A$1"; }
rows() { adm /list | grep -o '"id"' | wc -l; }
id1() { adm /list | sed -n 's/.*"id":"\([^"]*\)".*/\1/p'; }
send() { local w=$1; shift; curl -s -m 60 "$@" "$A/send?id=$(id1)&w=$w" || echo "NO ANSWER in 60 s"; echo; }
waitup() { for i in $(seq 90); do adm /list | grep -q '"walls":true' && return; sleep 1; done; echo "  NEVER SEEN WITH WALLS"; }
wall_off() { mkdir -p "/etc/systemd/system/manta-ws@.service.d"; printf '[Service]\nIPAddressDeny=\n' > "/etc/systemd/system/manta-ws@.service.d/zz-nowall.conf"; systemctl daemon-reload; }
wall_on() { rm -f "/etc/systemd/system/manta-ws@.service.d/zz-nowall.conf"; systemctl daemon-reload; }
join() { bash -c "$(adm /mint)" 2>&1 | sed 's/^/  | /'; echo "  exit ${PIPESTATUS[0]}"; }
quiet() { for i in $(seq 120); do pgrep -f 'release.mjs setup|bash -s -- http' >/dev/null || return; sleep 0.5; done; echo "  STILL RUNNING: $(pgrep -af 'release.mjs setup|bash -s -- http')"; }
left() {
  local u f d p r; quiet
  u=$(getent passwd | grep -E '^(mw-|manta-login)' | cut -d: -f1 | tr '\n' ' '); f=$(find /etc/systemd/system -name '*manta*' | tr '\n' ' ')
  d=$(ls -d $S /opt/manta-releases /run/manta-login /root/.manta-probe 2>/dev/null | tr '\n' ' ')
  p=$(pgrep -af '/opt/manta-releases|/var/lib/manta-server' | cut -c1-150 | head -3); r=$(rows)
  if [ -z "$u$f$d$p" ] && [ "$r" = 0 ]; then echo "  OK   nothing left, rows on the box: 0"; else echo "  LEFT users=[$u] units=[$f] dirs=[$d] procs=[$p] rows=$r"; fi
}
# between cases only: after a case left something, and it was printed
wipe() {
  systemctl stop manta-link manta-expire.timer manta-login.socket manta-login.service 2>/dev/null
  for u in $(getent passwd | grep -E '^(mw-|manta-login)' | cut -d: -f1); do pkill -9 -u $u; sleep 0.3; userdel $u; done
  find /etc/systemd/system -name '*manta*' -prune -exec rm -rf {} +
  rm -rf /opt/manta-releases $S /run/manta-login /root/.manta-probe; systemctl daemon-reload; systemctl reset-failed
  pkill -f box.mjs; rm -rf /root/boxstate/*; box; echo "  (wiped by hand)"
}
gone() { [ "$(rows)" = 0 ] && [ ! -e /opt/manta-releases ] && [ ! -e $S ] || wipe; }
about() { . /etc/os-release; echo "## $PRETTY_NAME, kernel $(uname -r), $(systemctl --version | head -1), virt $(systemd-detect-virt), disk $(df -h /opt | tail -1)"; }
