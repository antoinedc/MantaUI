#!/usr/bin/env bash
# `~/.local/bin/fs-run.sh better-ui <worktree> 'bash docs/reviews/evidence/own-servers-2026-12-25-tasks/round2.sh ubuntu:24.04'`
# (and debian:12; several images: one after the other). For the old code as a control, put `git diff <new> <old> -- <product files>`
# in an untracked control.patch first and add `control` before the images. It CHANGES the machine: only on a throwaway one.
cd /work && [ -f /root/run.sh ] || exit 1
command -v tmux >/dev/null || { apt-get update -qq && apt-get install -y -qq tmux >/dev/null; }
if [ "${1:-}" = control ]; then
  shift
  git apply control.patch || exit 1
  export CONTROL=1 # only the reboot under a running task, up to the journal check
  echo "## CONTROL: the old code ($(grep -c '^diff' control.patch) product files put back)"
fi
echo '127.0.0.1 gateway.mantaui.com' >> /etc/hosts # nothing here may reach the real gateway
ip link add mbox type dummy && ip addr add 100.64.0.1/32 dev mbox && ip link set mbox up
git config --global --add safe.directory '*'
for image in "${@:?image}"; do
  docker rm -f srv >/dev/null 2>&1
  rm -rf /root/img && mkdir -p /root/img && printf 'FROM %s\nRUN apt-get update -qq && apt-get install -y -qq systemd systemd-sysv sudo git tar xz-utils util-linux procps curl ca-certificates libatomic1\nSTOPSIGNAL SIGRTMIN+3\nCMD ["/sbin/init"]\n' "$image" > /root/img/Dockerfile
  docker build -q -t srv /root/img > /root/build.log 2>&1 || { tail -5 /root/build.log; exit 1; }
  docker run -d --name srv --privileged --cgroupns=private --tmpfs /run --tmpfs /tmp:exec \
    --add-host api.anthropic.com:127.0.0.1 --add-host gateway.mantaui.com:127.0.0.1 srv >/dev/null && sleep 6
  docker exec srv sh -c '. /etc/os-release; echo "## server: $PRETTY_NAME, $(systemctl --version | head -1)"'
  timeout 3600 node docs/reviews/evidence/own-servers-2026-12-25-tasks/round2.mjs
  echo "## $image ended with status $?"
done
