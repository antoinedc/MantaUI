#!/usr/bin/env bash
# `~/.local/bin/fs-run.sh better-ui <worktree> 'bash docs/reviews/evidence/own-servers-2026-12-25-tasks/round2.sh ubuntu:24.04'`
# (and debian:12). It CHANGES the machine: only on a throwaway one.
image=${1:?image}
cd /work && [ -f /root/src.tgz ] || exit 1
echo '127.0.0.1 gateway.mantaui.com' >> /etc/hosts # nothing here may reach the real gateway
ip link add mbox type dummy && ip addr add 100.64.0.1/32 dev mbox && ip link set mbox up
mkdir -p /root/img && printf 'FROM %s\nRUN apt-get update -qq && apt-get install -y -qq systemd systemd-sysv sudo git tar xz-utils util-linux procps curl ca-certificates libatomic1\nSTOPSIGNAL SIGRTMIN+3\nCMD ["/sbin/init"]\n' "$image" > /root/img/Dockerfile
docker build -q -t srv /root/img > /root/build.log 2>&1 || { tail -5 /root/build.log; exit 1; }
docker run -d --name srv --privileged --cgroupns=private --tmpfs /run --tmpfs /tmp:exec \
  --add-host api.anthropic.com:127.0.0.1 --add-host gateway.mantaui.com:127.0.0.1 srv >/dev/null && sleep 6
docker exec srv sh -c '. /etc/os-release; echo "## server: $PRETTY_NAME, $(systemctl --version | head -1)"'
git config --global --add safe.directory '*'
timeout 1500 node docs/reviews/evidence/own-servers-2026-12-25-tasks/round2.mjs
