// Loaded into the coordinator's process by the join's stand-in (NODE_OPTIONS): the longest its main thread was held, per second.
import { appendFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";

if (process.argv[1]?.endsWith("coordinator/main.mjs")) {
  const lag = monitorEventLoopDelay({ resolution: 1 });
  lag.enable();
  setInterval(() => (appendFileSync(process.env.JOIN_STALL_FILE, `${Date.now()} ${(lag.max / 1e6).toFixed(1)}\n`), lag.reset()), 1000).unref();
}
