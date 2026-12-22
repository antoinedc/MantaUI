// Freezes by cause: every logged freeze's profile, each sample given to the first matching cause on its stack, scaled to the freeze's length.
// usage: node causes.mjs <log of "[cpu-profile]" lines, journalctl -o short-iso> <since ISO> <hours>
import fs from "node:fs";
const [log, since, h] = process.argv.slice(2), hrs = +h;
const line = /^(\S+) .*main thread frozen ([\d.]+)s(?: \(starting the profiler cost (\d+)ms)?.*file=(\S+)/;
// [cause, stack test, share of it the proposed fix leaves]
const C = [
  ["tracking: finished answers rebuilt", /^attribute server\/requests\/engine/, 0.06],
  ["tracking: all launch records parsed", /^(rows|reconcile|settledNeverStarted) server\/requests\/delivery/, 0.13],
  ["usage summary rebuilt every minute", /^buildOptimizerSummary /, 0.1],
  ["model matching for routing", /shared\/modelCatalog/, 0.05],
  ["other usage aggregation", /server\/(modelLedger|optimizer\/)/, 1],
  ["job and json stores", /loadJobs|jsonStore|sendJson|toWireRecord/, 1],
];
let n = 0, tot = 0, start = 0; const sum = {}, all = [];
for (const l of fs.readFileSync(log, "utf8").split("\n")) {
  const m = l.match(line); if (!m || m[1] < since) continue;
  let p; try { p = JSON.parse(fs.readFileSync(m[4])); } catch { continue; }
  const by = new Map(p.nodes.map((x) => [x.id, x])); for (const x of p.nodes) for (const c of x.children ?? []) by.get(c).parent = x;
  const loc = {}; let T = 0;
  p.samples.forEach((id, i) => { const d = Math.max(0, p.timeDeltas[i]); T += d; const st = []; for (let x = by.get(id); x; x = x.parent) st.push(`${x.callFrame.functionName} ${x.callFrame.url.replace(/.*src\//, "")}`);
    const c = C.find(([, r]) => st.some((f) => r.test(f)))?.[0] ?? (st[0].startsWith("(garbage") ? "garbage collection" : "everything else"); loc[c] = (loc[c] ?? 0) + d; });
  const s = +m[2]; n++; tot += s; start += (+m[3] || 0) / 1000; for (const k in loc) sum[k] = (sum[k] ?? 0) + (s * loc[k]) / T; all.push({ s, loc, T });
}
console.log(`${n} freezes in ${hrs} h: ${(n / hrs).toFixed(1)}/h, ${(tot / hrs).toFixed(0)} s/h; profiler start on top: ${(start / hrs).toFixed(0)} s/h`);
for (const [k, v] of Object.entries(sum).sort((a, b) => b[1] - a[1])) console.log(k.padEnd(40), `${(v / hrs).toFixed(1).padStart(5)} s/h`, `${((100 * v) / tot).toFixed(0)}%`.padStart(5));
for (let i = 1; i <= 4; i++) { const f = C.slice(0, i); const left = all.map((a) => a.s * (1 - f.reduce((q, [k, , keep]) => q + ((a.loc[k] ?? 0) * (1 - keep)) / a.T, 0))); console.log(`after fixes 1-${i}: ${(left.filter((x) => x >= 2).length / hrs).toFixed(1)} freezes/h, ${(left.reduce((a, b) => a + b, 0) / hrs).toFixed(0)} s/h`); }
