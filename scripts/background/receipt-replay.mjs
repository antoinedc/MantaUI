#!/usr/bin/env node
// receipt-replay.mjs — bounded, READ-ONLY extraction of this box's real background history, then an offline replay of the
// candidate (the real background engine, in memory) and the owner gate of spec
// docs/specs/consolidated-work/2026-12-13-fix-design-background.md §5.
//
//   node --no-warnings scripts/background/receipt-replay.mjs --read-only --cutoff 1797123706262 --include-recent [--out <dir>]
//
// Exit code: 0 when every gate check passes, 1 when any fails (the report is still printed and written), 2/3 on bad usage / missing input.
// Nothing is written to the box's stores and nothing leaves it; private text is only compared in memory. What is printed and written
// carries ordinals and numbers (no text, no ids, no timestamps): see src/server/background/replay.mjs.

import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : d;
};
if (!flag("read-only")) {
  console.error("refusing to run: pass --read-only (this tool never writes to the box's stores)");
  process.exit(2);
}
const CUTOFF = Number(opt("cutoff", "1797123706262"));
const INCLUDE_RECENT = flag("include-recent");
const OUT = opt("out", null);
const BUDGET_MS = Number(opt("budget-ms", String(8 * 60_000)));

const { resolveDbPath } = await import(join(root, "src/server/opencodeDb.mjs"));
const { statePath } = await import(join(root, "src/shared/paths.mjs"));
const { extractHistory } = await import(join(root, "scripts/background/replayExtract.mjs"));
const { analyze, evaluateGate, buildReport, eventsCsv, recoveryCsv } = await import(join(root, "src/server/background/replay.mjs"));

const dbPath = resolveDbPath();
const originsPath = statePath("knowledge", "state.sqlite");
for (const [what, p] of [["V2 history", dbPath], ["prompt origins", originsPath]]) {
  if (!p || !existsSync(p)) {
    console.error(`cannot replay: ${what} not found at ${p}`);
    process.exit(3);
  }
}

const x = await extractHistory({ cutoff: CUTOFF, includeRecent: INCLUDE_RECENT, budgetMs: BUDGET_MS, dbPath, originsPath, jobsPath: statePath("delegate-jobs.json"), routinesPath: statePath("routines.json"), agentsRoot: join(homedir(), ".manta", "agents") });
const analysis = await analyze(x);
const report = buildReport(x, analysis, { cutoff: CUTOFF, includeRecent: INCLUDE_RECENT });
const gate = evaluateGate(analysis, { coverage: report.coverage, partial: x.partial });
report.gate = gate;

// ---------------------------------------------------------------- print
const fmt = (v) => (typeof v === "number" ? Number(v.toFixed(7)) : v);
const line = (label, o) => `${label.padEnd(10)} events ${String(o.events).padStart(4)}  delivered ${String(o.delivered).padStart(4)}  cost ${fmt(o.beforeCost)} -> ${fmt(o.afterCost)}  turns ${o.beforeTurns} -> ${o.afterTurns}  changed ${o.changed}  credited ${o.credited}  examples ${o.examples}  net credited saving ${fmt(o.creditedSaving)}  missing ${o.missing}`;
console.log(`replay: cutoff ${CUTOFF}; extracted in ${x.extractedMs} ms${x.partial ? " (PARTIAL: budget reached)" : ""}`);
console.log("coverage:", JSON.stringify(report.coverage));
console.log("--- pinned window (<= cutoff)");
console.log(line("overall", analysis.pinned.overall));
for (const [o, v] of Object.entries(analysis.pinned.byOrigin)) console.log(line(o, v));
if (INCLUDE_RECENT) {
  console.log("--- latest window (> cutoff)");
  console.log(line("overall", analysis.recent.overall));
  for (const [o, v] of Object.entries(analysis.recent.byOrigin)) console.log(line(o, v));
}
console.log("--- every changed event (ordinals only)");
for (const r of analysis.rows.filter((x) => x.changed)) console.log(`e${String(r.n).padStart(4, "0")} s${String(r.sessionOrd).padStart(2, "0")} ${r.origin} ${r.window} cost ${fmt(r.beforeCost)} engine ${r.variantsCancelled}/${r.variants} cancelled, after-cancel ${r.cancelAfterS}s, owed ${r.trace?.verdict} -> ${r.credited ? (r.example ? "CREDITED (example)" : "CREDITED (net of its cache re-write)") : `not credited: ${r.notCreditedBecause.join(", ")}`}`);
console.log("--- recovery under injected faults (extra model admissions are charged at the recorded price; none unpriced allowed)");
for (const [name, s] of Object.entries(analysis.recovery)) console.log(`${name.padEnd(10)} accepted ${s.accepted} sends ${s.sends} distinct ids ${s.distinctMessageIds} retries ${s.retries} extra admissions ${s.extraAdmissions} charge ${s.charge} dangling ${s.dangling} failed-visible ${s.failedVisible} max settle ${s.maxSettleS}s restarts ${s.restarts}`);
console.log("--- admission ledger: every posted leader is one model turn, reconciled per historical delivery (worst run per delivery)");
const adm = analysis.admissions;
console.log("totals:", JSON.stringify(adm.totals), `unresolved ${adm.unresolved.length}`);
for (const [name, s] of Object.entries(adm.runs)) console.log(`${name.padEnd(10)} posted leaders ${s.postedLeaders} folded ${s.foldedMembers} sends ${s.sends} distinct ids ${s.distinctMessageIds} retries ${s.retries} extra admissions ${s.extraAdmissions} charge ${fmt(s.extraCharge)} unresolved ${s.unresolved}`);
for (const m of adm.multiPostRows) console.log(`e${String(m.n).padStart(4, "0")} ${m.window} ${m.session} firings ${m.firingsExplainingIt} posts ${m.postsBase} (worst run ${m.postsWorstRun}) folded ${m.foldedMembers}: historical 1, coalesced by the old path ${m.explained.coalescedByOldPathNowSeparate}, unexplained idle ${m.explained.unexplainedIdleFiring}, retries 0 -> extra ${m.extraAdmissions}, charged ${fmt(m.charged)}`);
for (const r of adm.replacement) for (const f of r.effects) console.log(`e${String(r.n).padStart(4, "0")} replacement ${f.job}: ${f.bound}, ${f.firings} firings (+${f.tail} after the cutoff) at ${f.perFiring ?? "NO PRICE"}`);
console.log(`cache: ${analysis.cache.provenSkips} proven skips, ${analysis.cache.coldSteps5m} cold step(s) at a 5 min TTL (charge ${analysis.cache.charge5m}), at a 1 h TTL charge ${analysis.cache.charge60m}`);
console.log("--- gate");
for (const c of gate.checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.id}: ${c.detail}`);
console.log(`GATE ${gate.pass ? "PASS" : "FAIL"}`);

if (OUT) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "background-replay.report.json"), JSON.stringify(report, null, 1) + "\n");
  writeFileSync(join(OUT, "background-replay.events.csv"), eventsCsv(analysis));
  writeFileSync(join(OUT, "background-replay.recovery.csv"), recoveryCsv(analysis));
}
process.exit(gate.pass ? 0 : 1);
