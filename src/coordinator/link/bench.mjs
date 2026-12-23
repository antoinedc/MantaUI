// Measurement, not a test: `node src/coordinator/link/bench.mjs <scratch dir> <seconds> [machines,…] [batch,…]`
// Machines (journals in memory, so only the coordinator writes to disk) stream parts as fast as they are acknowledged through the server
// stand-in; prints frames stored per second, and the longest either process's main thread was held. `paced` mode: 3 machines at 20/s.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { memFs } from "../../shared/workerProtocol/fs.mjs";
import { machine, sleep, startStack } from "./load.mjs";

const [root, seconds = "10", counts = "1,10,60", batches = "64,1", mode = "full"] = process.argv.slice(2);
const open = { framesPerSecond: 1e9, frameBurst: 1e9, bytesPerSecond: 1e12, byteBurst: 1e12 };

for (const n of counts.split(",").map(Number)) {
  for (const batch of batches.split(",").map(Number)) {
    const dir = join(root, `${n}-${batch}`);
    mkdirSync(dir, { recursive: true });
    const plugin = join(dir, "plugin.mjs");
    writeFileSync(plugin, `import { monitorEventLoopDelay } from "node:perf_hooks";
import { readJson } from ${JSON.stringify(new URL("./common.mjs", import.meta.url).href)};
const lag = monitorEventLoopDelay({ resolution: 1 });
lag.enable();
export const createPlugin = ({ core, gateway, store }) => ({
  async engine(req, res) {
    const { workerId, jobId } = await readJson(req);
    if (!workerId) {
      res.end(JSON.stringify({ maxMs: lag.max / 1e6 - 1, parts: store.db.prepare("SELECT count(*) AS n FROM part").get().n }));
      return lag.reset();
    }
    core.addWorker({ id: workerId, kind: "freestyle-task", jobId });
    res.end(JSON.stringify(gateway.mintEnrol({ workerId })));
  },
});
`);
    const stack = await startStack(dir, { pluginPath: plugin, limits: mode === "paced" ? undefined : { ...open, batchFrames: batch } });
    const machines = [];
    for (let i = 1; i <= n; i++) machines.push(await machine(stack, dir, i, { fs: memFs() }));
    const coordinator = () => stack.post("/enrol", {});
    let sending = true;
    const pumps = machines.map(async (m) => {
      while (sending) {
        if (mode === "paced") {
          await m.send();
          await sleep(50);
        } else if (m.journal.pending().length < 128) await m.send();
        else await sleep(2);
      }
    });
    await sleep(1000);
    const before = await coordinator();
    await stack.post("/lag", {});
    const started = Date.now();
    await sleep(Number(seconds) * 1000);
    const after = await coordinator();
    const server = await stack.post("/lag", {});
    const rate = (after.parts - before.parts) / ((Date.now() - started) / 1000);
    console.log(`${mode} machines=${n} batch<=${batch}: ${rate.toFixed(0)} frames/s stored; longest pause: coordinator ${after.maxMs.toFixed(0)} ms, server ${server.maxMs.toFixed(1)} ms`);
    sending = false;
    await Promise.all(pumps);
    machines.forEach((m) => m.close());
    stack.child.kill("SIGKILL");
    await sleep(500);
    rmSync(dir, { recursive: true, force: true });
  }
}
process.exit(0);
