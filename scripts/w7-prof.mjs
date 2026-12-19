import { DatabaseSync } from "node:sqlite";
const stat = new Map(); let on = false;
const origPrepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql) {
  const st = origPrepare.call(this, sql);
  for (const m of ["get", "all", "run"]) { const o = st[m].bind(st); st[m] = (...a) => { if (!on) return o(...a); const t = process.hrtime.bigint(); try { return o(...a); } finally { const d = Number(process.hrtime.bigint() - t) / 1e6; const k = sql.replace(/\s+/g, " ").slice(0, 130); const s = stat.get(k) ?? { n: 0, ms: 0, max: 0 }; s.n++; s.ms += d; s.max = Math.max(s.max, d); stat.set(k, s); } }; }
  return st;
};
const { buildLoadWorld } = await import("../src/server/work/loadWorld.mjs");
const { projectOfIndex } = await import("../src/server/work/scaleFixture.mjs");
const NOW = 1_800_000_000_000;
const w = buildLoadWorld({ now: NOW, runsInWindow: 20_000 });
const med = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1].toFixed(2);
const show = (title) => { console.log(`--- ${title}`); for (const [k, s] of [...stat].sort((a, b) => b[1].ms - a[1].ms).slice(0, 9)) console.log(`${(s.ms / 60).toFixed(2).padStart(7)} ms/read ${String(s.n / 60).padStart(5)}x  ${k}`); stat.clear(); };
for (let i = 0; i < 20; i++) { w.versions.touch([projectOfIndex(i)]); w.needsStamp.n++; await w.handlers["work:project"]({ project: projectOfIndex(i) }); }
for (const [name, warmSnapshot] of [["work:project, snapshot cold", false], ["work:project, snapshot warm", true], ["work:home alone", null]]) {
  on = true; const xs = [];
  for (let i = 20; i < 80; i++) {
    w.versions.touch([projectOfIndex(i)]); w.needsStamp.n++;
    if (warmSnapshot) await w.reads.snapshot();
    const t = performance.now();
    if (warmSnapshot === null) await w.handlers["work:home"]({}); else await w.handlers["work:project"]({ project: projectOfIndex(i) });
    xs.push(performance.now() - t);
  }
  on = false; console.log(`${name}: median ${med(xs)} ms`); show(name);
}
w.close();
