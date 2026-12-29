// Loaded into the server and its coordinator: every stop of the main thread over 20 ms, with when and in which process.
import { appendFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();
setInterval(() => {
  if (delay.max > 20e6) appendFileSync("/tmp/stall.log", JSON.stringify({ t: Date.now(), ms: Math.round(delay.max / 1e6), p: process.argv[1] ?? "" }) + "\n");
  delay.reset();
}, 100).unref();
