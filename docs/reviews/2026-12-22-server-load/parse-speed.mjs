// node parse-speed.mjs <json file>: CPU time of one JSON.parse, to compare the VM's core with the live box's.
import { readFileSync } from "node:fs";
const t = readFileSync(process.argv[2], "utf8"), o = [];
for (let i = 0; i < 15; i++) { const c = process.cpuUsage(); JSON.parse(t); const d = process.cpuUsage(c); o.push((d.user + d.system) / 1000); }
console.log("PARSE", (t.length / 1e6).toFixed(1), "MB", o.sort((a, b) => a - b)[7].toFixed(1), "ms");
