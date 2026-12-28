#!/usr/bin/env bash
# ~/.local/bin/fs-run.sh mantaui <worktree> 'bash docs/reviews/evidence/2026-12-28-machine-parity-step-2/whole.sh server|sandbox' freestyle/ubuntu
# A real manta-server, its real job engine, coordinator, worker and OpenCode; only the model is scripted. `server`: a real join of a
# systemd container standing for the user's server. `sandbox`: the worker as a sandbox's, on this machine; the Freestyle account is the fake.
cd /work && [ -f /root/run.sh ] || exit 1
export KIND=$1 E=docs/reviews/evidence
command -v tmux >/dev/null || { apt-get update -qq && apt-get install -y -qq tmux >/dev/null; }
echo '127.0.0.1 gateway.mantaui.com' >> /etc/hosts
ip link add mbox type dummy && ip addr add 100.64.0.1/32 dev mbox && ip link set mbox up
git config --global --add safe.directory '*'
python3 - <<'E'
import os
s = open("/work/docs/reviews/evidence/own-servers-2026-12-26/pr3.mjs").read().split('say("== with no server");')[0]
def rep(a, b):
    global s
    assert a in s, a
    s = s.replace(a, b)
rep("/RUN: ([^\"\\\\\\\\]+)/.exec(all)?.[1]", "(/RUN64:([A-Za-z0-9+/=]+)/.test(all) ? Buffer.from(/RUN64:([A-Za-z0-9+/=]+)/.exec(all)[1], \"base64\").toString() : null)")
rep("const command = names.length && !result ? asked : null;", 'const command = names.length && !result ? asked?.replaceAll("__SCRIPT__", /RUN-SCRIPT: ([a-z-]+)/.exec(raw)?.[1] ?? "no-instruction") : null;')
rep("ownServer: true", 'ownServer: process.env.KIND !== "sandbox"')
rep("const PORT = 8787;", 'const SANDBOX = process.env.KIND === "sandbox";\nconst PORT = SANDBOX ? 18787 : 8787; // 8787 is the worker\'s own on this machine')
rep('const home = join(dir, "home");', 'const home = "/home/maria";')
rep('const repo = join(dir, "project");', 'const repo = join(home, "projects", "sample");\nmkdirSync(repo, { recursive: true });')
rep(".slice(0, 600) : null", ".slice(0, 6000) : null, instruction: raw.includes(\"SAMPLE-INSTRUCTION-MARK\"), skill: raw.includes(\"SAMPLE-SKILL-MARK\")")
rep("until(() => ready, 60)", "until(() => ready, 240)")
open("/work/whole.mjs", "w").write(s + open("/work/docs/reviews/evidence/2026-12-28-machine-parity-step-2/whole-tail%s.mjs.txt" % ("-9" if os.path.isdir("/work/.old-worker") else "")).read())
E
if [ "$KIND" = server ]; then
  mkdir -p /root/img && printf 'FROM ubuntu:24.04\nRUN apt-get update -qq && apt-get install -y -qq systemd systemd-sysv sudo git tar xz-utils util-linux procps curl ca-certificates libatomic1\nSTOPSIGNAL SIGRTMIN+3\nCMD ["/sbin/init"]\n' > /root/img/Dockerfile
  docker build -q -t srv /root/img > /root/build.log 2>&1 || { tail -5 /root/build.log; exit 1; }
  docker run -d --name srv --privileged --cgroupns=private --tmpfs /run --tmpfs /tmp:exec --add-host api.anthropic.com:127.0.0.1 --add-host gateway.mantaui.com:127.0.0.1 srv >/dev/null && sleep 6
fi
echo "kernel $(uname -r), $(free -m | awk '/Mem/{print $2}') MiB, $(nproc) CPU"
timeout 2700 node whole.mjs
echo "ended with $?; kernel: $(journalctl -k -o cat 2>/dev/null | grep 'oom-kill:' | grep -o 'task_memcg=.*' | cut -c1-160)"
