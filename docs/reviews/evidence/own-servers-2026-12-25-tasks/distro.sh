#!/usr/bin/env bash
# `~/.local/bin/fs-run.sh better-ui <worktree> docs/reviews/evidence/own-servers-2026-12-25-tasks/distro.sh`
# It CHANGES the machine: only on a throwaway one.
cd /work && [ -f /root/run.sh ] || exit 1
echo '127.0.0.1 gateway.mantaui.com' >> /etc/hosts # nothing here may reach the real gateway
ip link add mbox type dummy && ip addr add 100.64.0.1/32 dev mbox && ip link set mbox up
echo '{"git_sha":"r1"}' > RELEASE.json
mkdir -p /root/img && printf 'FROM debian:12\nRUN apt-get update -qq && apt-get install -y -qq systemd systemd-sysv sudo git tar xz-utils util-linux procps curl libatomic1\nCMD ["/sbin/init"]\n' > /root/img/Dockerfile
docker build -q -t deb /root/img > /root/build.log 2>&1 || { tail -5 /root/build.log; exit 1; }
docker run -d --name deb --privileged --cgroupns=private --tmpfs /run --tmpfs /tmp:exec deb >/dev/null && sleep 6
docker exec deb sh -c 'echo "127.0.0.1 gateway.mantaui.com" >> /etc/hosts; . /etc/os-release; echo "## server: $PRETTY_NAME, $(systemctl --version | head -1)"'
. /etc/os-release; echo "## $PRETTY_NAME, kernel $(uname -r), $(systemctl --version | head -1)"
git config --global --add safe.directory '*'
timeout 1200 node docs/reviews/evidence/own-servers-2026-12-25-tasks/distro.mjs
