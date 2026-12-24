// Prints 120 synthetic minutes of journal with the server's own line formatters, to try speed-check.mjs without a live log:
//   node docs/reviews/evidence/speed-check/sample-log.mjs | node docs/reviews/evidence/speed-check/speed-check.mjs
// Expected: 2.0 h, 1 start, 4 freezes = 2.0/h, 4 minutes with a pause, list median 200 ms over 100 minutes (all with a call >= 5 s),
// 20 minutes not visible, 470 opencode requests in 10 minutes (most 47), pending-asks 1 + 1.
import { createLatencyRecorder } from "../../../../src/server/latencyStats.mjs";
import { formatMemoryGauge } from "../../../../src/server/memoryGauge.mjs";
import { formatProfileLine } from "../../../../src/server/cpuProfile.mjs";

console.log("manta listening on http://127.0.0.1:8787");
for (let m = 0; m < 120; m++) {
  const r = createLatencyRecorder();
  if (m < 100) for (const d of [100, m < 60 ? 200 : 400, 6000]) r.observe("rpc", "agents:conversations", d);
  else for (let i = 0; i < 25; i++) r.observe("rpc", `x${i}`, 5);
  if (m < 10) for (let i = 0; i < 47; i++) r.observe("oc-req", "rpc:agents:conversations", 9);
  r.flush(console.log);
  console.log(formatMemoryGauge({ mem: {}, heap: {}, loop: { p99Ms: 1, maxMs: m < 4 ? 2500 : 10 } }));
}
const summary = { totalMs: 2000, samples: 1000, top: [{ name: "attribute", where: "server/requests/engine.mjs:124", pct: 57 }] };
for (let i = 0; i < 4; i++) console.log(formatProfileLine({ blockedMs: 2500, startCostMs: 490, summary, file: null, why: "sample" }));
console.log("[pending-asks] couldn't read the asks of ses_1, keeping what is held: The operation was aborted");
console.log("[pending-asks] couldn't read opencode's open questions, keeping the index: The operation was aborted");
