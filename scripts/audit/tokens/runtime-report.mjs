#!/usr/bin/env node
// Runtime token report over the output of runtime-scan.mjs (docs/specs/token-optimisation.md, "Runtime flows").
//   node scripts/audit/tokens/runtime-report.mjs scan.json [--fingerprints <request-fingerprints.jsonl>]
// Prints: spend by session kind, cache losses by idle gap and by cause, the 1-hour-TTL simulation, where mid-session
// losses break (system boundary or whole prefix), job-start reuse, OpenAI uncached input per model, job results and
// tool outputs with their carry cost (written once, then read by every later request until a compaction), and the cache losses
// counted per FIRST DIFFERING SECTION of the request (7., from the plugin's fingerprint log, default ~/.manta/request-fingerprints.jsonl),
// and what the 1-hour cache after a background session's first pause did (8., same log; sessions are told apart by their metadata in the scan, so scan the same days).
// Prices: Anthropic list prices per MTok [input, cache read, 5-minute write, output], checked 2026-12-10 against the
// store's own per-request cost (least squares, exact). A 1-hour write is 2x input (1.6x the 5-minute write).
import { readFileSync } from "node:fs";
import { renderShellCapArms, splitByShellCapArm } from "./shellCapArms.mjs";
import { backgroundOf, renderPauseCacheReport, summarizePauseCache } from "./pauseCacheReport.mjs";
import { attribute, causeOf, defaultFingerprintPaths, loadFingerprints, sectionOf, withEarlier } from "./fingerprint-join.mjs";

const d = JSON.parse(readFileSync(process.argv[2] || "scan.json", "utf8"));
const DAYS = (d.now - d.start) / 86400e3;
const P = {
  "claude-opus-5-5": [4, 0.2, 5, 20], "claude-opus-4-8": [5, 0.5, 6.25, 25], "claude-sonnet-5-5": [2, 0.1, 2.5, 10],
  "claude-fable-5-2": [8, 0.2, 10, 40], "claude-haiku-5-5": [0.5, 0.05, 0.625, 2.5],
};
const TTL5 = 5 * 60e3, TTL60 = 60 * 60e3;
const meta = (sid) => { try { return JSON.parse(d.sess[sid]?.meta || "{}"); } catch { return {}; } };
function kindOf(sid) {
  const s = d.sess[sid]; if (!s) return "unknown";
  const m = meta(sid);
  if (m.manta?.routineId) return "routine";
  if (m.manta?.internal) return "internal";
  if (!s.p) return "chat";
  return s.agent?.startsWith("agent-") ? "job" : "subagent";
}
const perDay = (x) => (x / DAYS).toFixed(1);
const M = (x) => `${Math.round(x / 1e6)}M`;
const reqs = d.reqs.slice().sort((a, b) => (a.s < b.s ? -1 : a.s > b.s ? 1 : a.seq - b.seq));
const anth = reqs.filter((r) => r.prov === "anthropic" && P[r.model]);
const inCost = (r, rd = r.rd, wr = r.wr, wmul = 1) => { const p = P[r.model]; return (r.in * p[0] + rd * p[1] + wr * p[2] * wmul) / 1e6; };

console.log(`window: ${DAYS.toFixed(1)} days, ${reqs.length} model requests\n`);

// 1. spend by kind
const spend = {};
for (const r of anth) { const k = kindOf(r.s); spend[k] ??= { n: 0, usd: 0, inUsd: 0 }; spend[k].n++; spend[k].usd += r.cost; spend[k].inUsd += inCost(r); }
console.log("1. Anthropic spend by session kind ($/day: all, input side)");
for (const [k, v] of Object.entries(spend)) console.log(`   ${k.padEnd(10)} ${String(v.n).padStart(6)} req  $${perDay(v.usd).padStart(7)}  $${perDay(v.inUsd).padStart(7)}`);

// 2. losses: a request that reads < 50% of the previous request's prompt, same session and model
const losses = [];
for (let i = 1; i < anth.length; i++) {
  const r = anth[i], p = anth[i - 1];
  if (p.s !== r.s || p.model !== r.model) continue;
  const pPrompt = p.in + p.rd + p.wr;
  if (pPrompt > 5000 && r.rd < 0.5 * pPrompt) losses.push({ r, p, gap: r.t - (p.done ?? p.t), pPrompt });
}
const ev = {}; const push = (s, x) => (ev[s] ??= []).push(x);
for (const x of d.synth) push(x.s, { seq: x.seq, k: "job result" });
for (const x of d.sys) push(x.s, { seq: x.seq, k: "instruction update" });
for (const x of d.comp) push(x.s, { seq: x.seq, k: "compaction" });
for (const x of d.users) if (!x.idle) push(x.s, { seq: x.seq, k: "user message" });
const sysFloor = {}; for (const r of anth) if (r.rd > 0) sysFloor[r.s] = Math.min(sysFloor[r.s] ?? Infinity, r.rd);
const tally = {};
for (const L of losses) {
  const g = L.gap < 60e3 ? "a <1m" : L.gap < TTL5 ? "b 1-5m" : L.gap < TTL60 ? "c 5-60m" : "d >1h";
  const mids = (ev[L.r.s] || []).filter((x) => x.seq > L.p.seq && x.seq < L.r.seq).map((x) => x.k);
  const cause = mids.includes("compaction") ? "compaction" : mids.includes("instruction update") ? "instruction update"
    : mids.includes("job result") ? "after job result" : mids.includes("user message") ? "after user message" : "nothing between";
  const where = L.r.rd === 0 ? "whole prefix" : L.r.rd <= (sysFloor[L.r.s] ?? 0) * 1.15 ? "after system" : "inside messages";
  const extra = Math.min(L.r.wr, L.pPrompt) * (P[L.r.model][2] - P[L.r.model][1]) / 1e6;
  const k = `${g} | ${kindOf(L.r.s).padEnd(8)} | ${cause.padEnd(18)} | ${where}`;
  tally[k] ??= { n: 0, wr: 0, usd: 0 }; tally[k].n++; tally[k].wr += L.r.wr; tally[k].usd += extra;
}
console.log("\n2. Cache losses (gap | kind | what came between | where the prefix broke): count, rewritten tokens, extra $/day");
for (const [k, v] of Object.entries(tally).sort((a, b) => b[1].usd - a[1].usd).slice(0, 25)) console.log(`   ${k.padEnd(72)} ${String(v.n).padStart(5)} ${M(v.wr).padStart(6)} $${perDay(v.usd)}`);

// 3. 1-hour TTL simulation per scope
console.log("\n3. Input-side $/day if the cache lifetime were 1 hour (writes 2x input instead of 1.25x)");
for (const scope of [null, ["chat"], ["chat", "routine"], ["chat", "routine", "job", "subagent", "internal", "unknown"]]) {
  const tot = {};
  for (let i = 0; i < anth.length; i++) {
    const r = anth[i], p = i > 0 && anth[i - 1].s === r.s && anth[i - 1].model === r.model ? anth[i - 1] : null;
    const k = kindOf(r.s), on = scope && scope.includes(k);
    let rd = r.rd, wr = r.wr;
    if (on && p) {
      const gap = r.t - (p.done ?? p.t), pPrompt = p.in + p.rd + p.wr;
      if (gap > TTL5 && gap <= TTL60 && pPrompt > 5000 && r.rd < 0.5 * pPrompt) {
        const prompt = r.in + r.rd + r.wr, keep = Math.min(pPrompt, prompt); rd = keep; wr = Math.max(0, prompt - r.in - keep);
      }
    }
    const c = inCost(r, rd, wr, on ? 2 / 1.25 : 1); tot[k] = (tot[k] || 0) + c; tot.ALL = (tot.ALL || 0) + c;
  }
  console.log(`   ${(scope ? scope.join("+") : "today (5m)").padEnd(40)} ${Object.entries(tot).map(([k, v]) => `${k} $${perDay(v)}`).join("  ")}`);
}

// 4. first request of each session: how much of the prefix it found already cached
const first = {}; for (const r of anth) if (!first[r.s] || r.seq < first[r.s].seq) first[r.s] = r;
const q = (a, f) => { a = a.slice().sort((x, y) => x - y); return a[Math.floor(f * (a.length - 1))] ?? 0; };
console.log("\n4. First request per session: cached read p50, written p50");
const fk = {}; for (const r of Object.values(first)) (fk[kindOf(r.s)] ??= []).push(r);
for (const [k, a] of Object.entries(fk)) console.log(`   ${k.padEnd(10)} ${String(a.length).padStart(5)} sessions  read p50 ${q(a.map((r) => r.rd), 0.5)}  write p50 ${q(a.map((r) => r.wr), 0.5)}`);

// 5. OpenAI: uncached input per request by model
console.log("\n5. OpenAI uncached input per request (p50) and total");
const om = {}; for (const r of reqs) if (r.prov === "openai") (om[r.model] ??= []).push(r);
for (const [m, a] of Object.entries(om)) console.log(`   ${m.padEnd(16)} ${String(a.length).padStart(6)} req  uncached p50 ${q(a.map((r) => r.in), 0.5)}  total uncached ${M(a.reduce((s, r) => s + r.in, 0))}  cached ${M(a.reduce((s, r) => s + r.rd, 0))}`);

// 6. carry cost of injected content
const byS = {}; for (const r of anth) (byS[r.s] ??= []).push(r);
const compBy = {}; for (const c of d.comp) (compBy[c.s] ??= []).push(c.seq);
function carry(s, seq, chars) {
  const cut = Math.min(...(compBy[s] || []).filter((x) => x > seq), Infinity); const tok = chars / 4;
  let usd = 0, firstHit = true;
  for (const r of byS[s] || []) { if (r.seq <= seq || r.seq >= cut) continue; const p = P[r.model]; usd += tok * (firstHit ? p[2] : p[1]) / 1e6; firstHit = false; }
  return usd;
}
const agg = {}; const add = (k, chars, usd) => { agg[k] ??= { n: 0, tok: 0, usd: 0 }; agg[k].n++; agg[k].tok += chars / 4; agg[k].usd += usd; };
for (const x of d.synth) add(`job result (${x.src || "other"}) -> ${kindOf(x.s)}`, x.len, carry(x.s, x.seq, x.len));
for (const t of d.tools) add(`tool ${t.name}`, t.out, carry(t.s, t.seq, t.out));
console.log("\n6. Injected text and its Anthropic carry cost (tokens = chars/4; attachments excluded)");
for (const [k, v] of Object.entries(agg).sort((a, b) => b[1].usd - a[1].usd).slice(0, 18)) console.log(`   ${k.padEnd(40)} ${String(v.n).padStart(6)} ${M(v.tok).padStart(6)} tok  $${perDay(v.usd)}/day`);

// 6b. the shell-output cap trial: job sessions split by the arm the box stamped on them (shellCapArms.mjs)
console.log("\n6b. Shell-output cap trial, per arm and per JOB (a job's resumed sessions, subagents and follow-up rounds count once; sessions with no stamp are not in the trial)");
for (const line of renderShellCapArms(splitByShellCapArm({ reqs: anth, tools: d.tools, metaOf: (sid) => d.sess[sid]?.meta, parentOf: (sid) => d.sess[sid]?.p, carry }))) console.log(line);

// 7. cache losses by the first section of the request that differed from the session's previous request (the plugin's fingerprint log)
{
  const at = process.argv.indexOf("--fingerprints");
  const paths = at > 0 && process.argv[at + 1] ? [process.argv[at + 1]] : defaultFingerprintPaths();
  const lines = loadFingerprints(paths);
  console.log("\n7. Cache losses by first differing section (gap | kind | section): count, rewritten tokens, extra $/day");
  if (lines.length === 0) {
    console.log(`   no fingerprint log found at ${paths.join(" or ")}: the manta-claude-max plugin writes one line per request there (docs/specs/token-optimisation.md, Brief R3)`);
  } else {
    const joined = attribute(losses, lines);
    const matched = joined.filter((x) => x.line).length;
    console.log(`   ${matched} of ${losses.length} losses matched a fingerprint line (${lines.length} lines, ${new Date(Math.min(...lines.map((l) => l.t))).toISOString().slice(0, 16)} to ${new Date(Math.max(...lines.map((l) => l.t))).toISOString().slice(0, 16)}); losses before the log began count as "no fingerprint"`);
    const bySection = {};
    for (const { loss: L, line } of joined) {
      const g = L.gap < 60e3 ? "a <1m" : L.gap < TTL5 ? "b 1-5m" : L.gap < TTL60 ? "c 5-60m" : "d >1h";
      const extra = Math.min(L.r.wr, L.pPrompt) * (P[L.r.model][2] - P[L.r.model][1]) / 1e6;
      const k = `${g} | ${kindOf(L.r.s).padEnd(8)} | ${sectionOf(line)}`;
      bySection[k] ??= { n: 0, wr: 0, usd: 0 };
      bySection[k].n++; bySection[k].wr += L.r.wr; bySection[k].usd += extra;
    }
    for (const [k, v] of Object.entries(bySection).sort((a, b) => b[1].usd - a[1].usd).slice(0, 30)) console.log(`   ${k.padEnd(52)} ${String(v.n).padStart(5)} ${M(v.wr).padStart(6)} $${perDay(v.usd)}`);
    // 7b. the losses with no idle gap (under a minute), by cause label: what is left is the part nobody can explain yet
    const earlier = withEarlier(lines);
    const noGap = joined.filter(({ loss: L }) => L.gap < 60e3).map(({ loss: L, line }) => ({ L, line, cause: causeOf(line, line ? earlier.get(line) : null), usd: Math.min(L.r.wr, L.pPrompt) * (P[L.r.model][2] - P[L.r.model][1]) / 1e6 }));
    const total = noGap.reduce((a, x) => a + x.usd, 0);
    console.log("\n7b. Cache losses under 1 minute apart, by cause (cause: count, extra $/day, share of $)");
    const byCause = {};
    for (const x of noGap) { byCause[x.cause] ??= { n: 0, usd: 0 }; byCause[x.cause].n++; byCause[x.cause].usd += x.usd; }
    for (const [k, v] of Object.entries(byCause).sort((a, b) => b[1].usd - a[1].usd)) console.log(`   ${k.padEnd(40)} ${String(v.n).padStart(5)} $${perDay(v.usd)} ${total ? Math.round(100 * v.usd / total) : 0}%`);
    const unexplained = noGap.filter((x) => x.cause === "none-explained" || x.cause === "no fingerprint");
    const share = total ? unexplained.reduce((a, x) => a + x.usd, 0) / total : 0;
    console.log(`   unexplained (none-explained + no fingerprint): ${Math.round(100 * share)}% of the $ (goal: under 25%)`);
    if (share >= 0.25) {
      console.log("   the 20 largest unexplained losses (for a manual look):");
      for (const x of unexplained.sort((a, b) => b.usd - a.usd).slice(0, 20)) console.log(`   $${x.usd.toFixed(2)} ${new Date(x.L.r.t).toISOString().slice(0, 19)} ${x.L.r.s} ${x.L.r.model} ${x.line ? JSON.stringify(x.line) : "(no line)"}`);
    }
    console.log('   sections: system[i] = a system block (the lead brief, tracker notes, running work, knowledge briefing, agent prompt …), tools, model, seat (another account), billing (the Claude Code version claim), messages (history rewritten: compaction, revert), none (prefix identical: expiry or the provider), start (first request seen since the plugin started)');
  }
}

// 8. background work and the 1-hour cache after its first pause (spec docs/superpowers/specs/2026-12-20-job-cache-1h-after-first-pause.md)
{
  const at = process.argv.indexOf("--fingerprints");
  const paths = at > 0 && process.argv[at + 1] ? [process.argv[at + 1]] : defaultFingerprintPaths();
  const lines = loadFingerprints(paths);
  console.log("\n8. Background work: pause rewrites, weighted cache cost and sessions switched to the 1-hour cache (fingerprint log)");
  if (lines.length === 0) console.log(`   no fingerprint log found at ${paths.join(" or ")}`);
  else for (const l of renderPauseCacheReport(summarizePauseCache(lines, { isBackground: (sid) => backgroundOf(d.sess[sid], meta(sid)) }))) console.log(l);
}
