#!/usr/bin/env bash
# Servers as they come (no libatomic) are refused with nothing left; with it they join, prove their walls and are removed.
# systemd in containers with full rights. Only through fs-run.sh, as edges.sh.
. /work/docs/reviews/evidence/own-servers-2026-12-25/lib.sh
net; rel r1; box; about
try() { # name, image, package command
  echo "## $1"; mkdir -p /root/img/$1; printf 'FROM %s\nRUN %s\nCMD ["/sbin/init"]\n' "$2" "$3" > /root/img/$1/Dockerfile
  docker build -q -t t-$1 /root/img/$1 > /root/build.log 2>&1 || { echo "  BUILD FAILED"; tail -5 /root/build.log; return; }
  docker run -d --name $1 --privileged --cgroupns=private --tmpfs /run --tmpfs /tmp:exec t-$1 >/dev/null; sleep 6
  docker exec $1 sh -c '. /etc/os-release; echo "  $PRETTY_NAME, $(systemctl --version | head -1)"'
  C=$(adm /mint); docker exec $1 bash -c "${C/sudo /}" 2>&1 | tail -4 | sed 's/^/  | /'
  if [ "$(rows)" != 0 ]; then waitup; echo "  box sees: $(adm /list)"; echo "  removed: $(adm "/remove?id=$(id1)")"; sleep 4; fi
  docker exec $1 bash -c 'echo "  left: [$(find /etc/systemd/system -name "*manta*"; ls -d /opt/manta-releases /var/lib/manta-server /run/manta-login 2>/dev/null; getent passwd | grep -E "^(mw-|manta-)")]"'; echo "  rows: $(rows)"
  docker rm -f $1 >/dev/null
}
APT='apt-get update -qq && apt-get install -y -qq systemd systemd-sysv git tar xz-utils util-linux procps curl ca-certificates'
DNF='dnf install -y -q systemd git tar xz util-linux procps-ng shadow-utils findutils gawk'
try rocky9stock rockylinux:9 "$DNF"
try fedora41stock fedora:41 "$DNF curl"
try fedora41atomic fedora:41 "$DNF curl libatomic"
try debian13atomic debian:13 "$APT libatomic1"
try ubuntu2404stock ubuntu:24.04 "$APT"
try ubuntu2404atomic ubuntu:24.04 "$APT libatomic1"
echo "# DONE"
