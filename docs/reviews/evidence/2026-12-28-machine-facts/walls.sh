#!/usr/bin/env bash
# Run by fs-run.sh on a throwaway machine. The shipped reader (src/worker/health.mjs) in two services side by side, each with the
# wall settings of units/walls.conf that concern what it reads, in one slice with a memory limit. In `a` a program takes all memory;
# then a plain kill -9. Then the related tests. NOT covered: manta-workspace itself, the link, a whole task.
cd /work
NODE=$(readlink -f "$(command -v node)"); install -m 755 "$NODE" /usr/local/bin/node-facts; chmod 755 /work
echo "kernel $(uname -r), $(systemctl --version | head -1), $(free -m | awk '/Mem/{print $2}') MiB"
cat > /work/probe.mjs <<'E'
import { spawn } from "node:child_process";
import { addReading, createHealthReader } from "/work/src/worker/health.mjs";
import { resultLine } from "/work/src/shared/machineHealth.mjs";
const name = process.argv[2];
const read = createHealthReader({ shared: true, home: "/work" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let kept = null, last;
const take = async (what) => { const r = addReading(kept, await read(), ["c1"], Date.now()); kept = r.kept; last = r.health; if (what) console.log(name, what, resultLine(last)); };
const run = (cmd, args) => new Promise((r) => spawn(cmd, args, { stdio: "ignore" }).on("exit", (c, s) => r(s ?? c)));
await take("start |");
const ticks = setInterval(() => void take(), 5000);
await sleep(6000);
if (name === "a") {
  const p = spawn("sleep", ["60"]); p.kill("SIGKILL");
  await sleep(500); await take("after a plain kill -9 |");
  console.log("a hog ended:", await run("/usr/local/bin/node-facts", ["-e", "const h=[];for(;;)h.push(Buffer.alloc(16*1048576,1))"]));
  await take("after the hog |");
} else await sleep(25000);
clearInterval(ticks);
await take("end |");
E
printf '[Slice]\nMemoryMax=3G\nMemorySwapMax=0\n' > /etc/systemd/system/factstest.slice
for n in a b; do useradd -M "facts-$n"; cat > "/etc/systemd/system/facts-$n.service" <<E
[Service]
User=facts-$n
ExecStart=/usr/local/bin/node-facts /work/probe.mjs $n
StandardOutput=append:/root/$n.log
StandardError=append:/root/$n.log
ProtectSystem=strict
ProtectHome=tmpfs
PrivateDevices=true
ProtectProc=invisible
ProtectKernelTunables=true
ProtectControlGroups=true
NoNewPrivileges=true
CapabilityBoundingSet=
Slice=factstest.slice
OOMScoreAdjust=800
OOMPolicy=continue
E
done
systemctl daemon-reload; systemctl start --no-block facts-b facts-a; sleep 45
cat /root/a.log /root/b.log | cut -c1-330
echo "kernel says: $(journalctl -k -o cat | grep -c 'oom-kill:') kill(s); $(journalctl -k -o cat | grep 'oom-kill:' | grep -o 'task_memcg=[^,]*' | tail -1)"
echo "whole machine counter: $(grep '^oom_kill ' /proc/vmstat)"
node --import ./scripts/testSandbox.mjs --test src/worker/health.test.mjs src/shared/machineHealth.test.mjs src/worker/runner.test.mjs src/worker/daemon.test.mjs src/server/delegateRemote.test.mjs src/server/delegateV2Jobs.test.mjs src/coordinator/runs/remoteJobs.test.mjs src/coordinator/link/link.test.mjs src/shared/workerProtocol/*.test.mjs 2>&1 | grep -E '^(ℹ|#) (tests|pass|fail) |^not ok|^✖' | head -12
