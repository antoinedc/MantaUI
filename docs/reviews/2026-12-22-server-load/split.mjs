// node split.mjs <file.cpuprofile[.gz]> [topN]: busy main-thread time of one capture, by self time, by inclusive function, and by activity (the first matching rule on the stack, from the leaf up).
import { readFileSync } from "node:fs"; import { gunzipSync } from "node:zlib";
const raw = readFileSync(process.argv[2]), p = JSON.parse(process.argv[2].endsWith(".gz") ? gunzipSync(raw) : raw), K = +(process.argv[3] ?? 40);
const N = new Map(p.nodes.map((x) => [x.id, x])), par = new Map(); for (const x of p.nodes) for (const c of x.children ?? []) par.set(c, x.id);
const name = (id) => { const c = N.get(id).callFrame; return `${c.functionName || "(anon)"} ${c.url.split("/src/").pop().replace(/^.*node_modules\//, "nm:")}:${c.lineNumber + 1}`; };
const self = new Map(), incl = new Map(), stacks = []; let busy = 0, idle = 0; const add = (m, k, d) => m.set(k, (m.get(k) ?? 0) + d);
p.samples.forEach((s, i) => { const d = (p.timeDeltas[i + 1] ?? 0) / 1000; if (N.get(s).callFrame.functionName === "(idle)") { idle += d; return; } busy += d; add(self, name(s), d); const seen = new Set(); for (let x = s; x; x = par.get(x)) { const k = name(x); if (!seen.has(k)) { seen.add(k); add(incl, k, d); } } stacks.push([[...seen], d]); });
const tot = busy + idle, show = (m, k) => [...m].sort((a, b) => b[1] - a[1]).slice(0, k).forEach(([a, b]) => console.log(`${(100 * b / tot).toFixed(1).padStart(5)}%  ${a}`));
console.log(`window ${(tot / 1000).toFixed(1)} s, busy ${(100 * busy / tot).toFixed(1)}% of a core (percentages below are of one core)`); console.log("SELF"); show(self, K); console.log("INCLUSIVE"); show(incl, K * 2);
if (process.argv[4]) { const re = new RegExp(process.argv[4]), m = new Map(); for (const [st, d] of stacks) if (st.some((x) => re.test(x))) add(m, st.slice(0, 14).reverse().join("\n      > "), d); console.log("STACKS"); show(m, 12); }
