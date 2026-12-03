#!/usr/bin/env node
// Summarise a V8 .cpuprofile (from session-churn-preload's /profile, or Chrome / `node --cpu-prof`):
//   node scripts/opencode-v2/cpuprofile-summary.mjs <file.cpuprofile> [--top 15] [--src src/server]
// Prints the busy share of the sampled thread, the top functions by SELF time, and the top functions under `--src` by INCLUSIVE time
// (a function counts once per sample, however deep it is in the stack).
import { readFileSync } from "node:fs";

/** @returns {{ totalMs: number, idleMs: number, self: Map<string, number>, inclusive: Map<string, number> }} */
export function summarize(profile, { src = "src/server" } = {}) {
  const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const keyOf = (n) => {
    const f = n.callFrame;
    const url = String(f.url ?? "").replace(/^file:\/\/.*?(\/src\/|\/scripts\/)/, "$1").replace(/^\//, "");
    return `${f.functionName || "(anonymous)"} ${url}:${(f.lineNumber ?? 0) + 1}`;
  };
  const self = new Map();
  const inclusive = new Map();
  let totalMs = 0;
  let idleMs = 0;
  profile.samples.forEach((id, i) => {
    const ms = (profile.timeDeltas[i] ?? 0) / 1000;
    totalMs += ms;
    const node = nodes.get(id);
    const name = node.callFrame.functionName;
    if (name === "(idle)") {
      idleMs += ms;
      return;
    }
    const k = keyOf(node);
    self.set(k, (self.get(k) ?? 0) + ms);
    const seen = new Set();
    for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
      const key = keyOf(nodes.get(cur));
      if (!key.includes(`${src}/`) || seen.has(key)) continue;
      seen.add(key);
      inclusive.set(key, (inclusive.get(key) ?? 0) + ms);
    }
  });
  return { totalMs, idleMs, self, inclusive };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--top" && args[args.indexOf(a) - 1] !== "--src");
  const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
  const top = Number(opt("top", 15));
  const { totalMs, idleMs, self, inclusive } = summarize(JSON.parse(readFileSync(file, "utf8")), { src: opt("src", "src/server") });
  const pct = (ms) => `${((100 * ms) / totalMs).toFixed(1)}%`;
  console.log(`sampled ${(totalMs / 1000).toFixed(1)} s, main thread busy ${pct(totalMs - idleMs)} (idle ${pct(idleMs)})`);
  const list = (m) => [...m].sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, ms]) => `  ${pct(ms).padStart(6)}  ${k}`).join("\n");
  console.log(`self time:\n${list(self)}\ninclusive (${opt("src", "src/server")}):\n${list(inclusive)}`);
}
