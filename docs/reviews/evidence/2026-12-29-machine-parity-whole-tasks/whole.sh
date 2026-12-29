#!/usr/bin/env bash
# One whole task, the same brief on the box side and on a machine. Step 3's setup (2026-12-28-machine-parity-step-3) with this
# folder's scenario (tail.mjs.txt); only the model is scripted.
#   whole.sh server    a real join of a systemd container standing for the user's server (on a throwaway machine: detached.sh)
#   whole.sh sandbox   on a sandbox started from the product's own image, whose service is the worker (sandbox.mjs); the
#                      Freestyle account is the fake, and the box beside it is this test's
cd /work && [ -f /root/run.sh ] || exit 1
export KIND=$1
command -v tmux >/dev/null || { apt-get update -qq && apt-get install -y -qq tmux >/dev/null; }
echo '127.0.0.1 gateway.mantaui.com' >> /etc/hosts
ip link add mbox type dummy && ip addr add 100.64.0.1/32 dev mbox && ip link set mbox up
git config --global --add safe.directory '*'
python3 - <<'P'
s = open("/work/docs/reviews/evidence/own-servers-2026-12-26/pr3.mjs").read().split('say("== with no server");')[0]
def rep(a, b):
    global s
    assert a in s, a
    s = s.replace(a, b)
rep("ownServer: true", 'ownServer: process.env.KIND !== "sandbox"')
rep("const PORT = 8787;", 'const SANDBOX = process.env.KIND === "sandbox";\nconst PORT = SANDBOX ? 18787 : 8787; // 8787 is the worker\'s own on a sandbox')
rep('const home = join(dir, "home");', 'const home = "/home/maria";')
rep('const repo = join(dir, "project");', 'const repo = join(home, "projects", "sample");\nmkdirSync(repo, { recursive: true });')
# the box's own tasks get Manta's tools, the same home as the server and the same scripted model
rep('env: { ANTHROPIC_API_KEY: "placeholder" },', 'env: { ANTHROPIC_API_KEY: "placeholder", HOME: home, PATH: `${home}/.local/bin:${process.env.PATH}`, MANTA_SERVER_URL: `http://127.0.0.1:${PORT}` },\n  plugins: ["/work/docs/opencode-plugins-v2/manta"],')
rep("baseURL: `${mock.url}/v1`", 'baseURL: "http://127.0.0.1:9999/v1"')
rep("until(() => ready, 60)", "until(() => ready, 240)")
open("/work/whole.mjs", "w").write(s + open("/work/docs/reviews/evidence/2026-12-29-machine-parity-whole-tasks/tail.mjs.txt").read())
P
if [ "$KIND" = server ]; then
  mkdir -p /root/img && printf 'FROM ubuntu:24.04\nRUN apt-get update -qq && apt-get install -y -qq systemd systemd-sysv sudo git tar xz-utils util-linux procps curl ca-certificates libatomic1\nSTOPSIGNAL SIGRTMIN+3\nCMD ["/sbin/init"]\n' > /root/img/Dockerfile
  docker build -q -t srv /root/img > /root/build.log 2>&1 || { tail -5 /root/build.log; exit 1; }
  # an address in a tailnet's range, as a real server of the user's reaches the box: secrets are only sent over such a link
  docker network create --subnet 100.100.0.0/24 tailnet >/dev/null
  docker run -d --name srv --network tailnet --privileged --cgroupns=private --tmpfs /run --tmpfs /tmp:exec --add-host api.anthropic.com:127.0.0.1 --add-host gateway.mantaui.com:127.0.0.1 srv >/dev/null && sleep 6
fi
echo "kernel $(uname -r), $(free -m | awk '/Mem/{print $2}') MiB, $(nproc) CPU"
if [ "$KIND" = sandbox ]; then
  # The image links the box's home (/home/maria) to the worker's home. The test's box runs on this same machine, so it gets its
  # own view of /home: a real /home/maria for the box, the link for the worker's service, as with a box elsewhere.
  ls -ld /home/maria
  unshare -m --propagation private bash -c 'mkdir -p /mnt/mw && mount --bind /home/manta-worker /mnt/mw && mount -t tmpfs tmpfs /home && mkdir /home/maria /home/manta-worker && mount --move /mnt/mw /home/manta-worker && timeout 2700 node whole.mjs'
else
  timeout 2700 node whole.mjs
fi
echo "ended with $?"
