#!/usr/bin/env node
// receipt-replay.mjs — bounded, READ-ONLY extraction of this box's real background history, then an offline replay of the
// candidate (the real background engine, in memory). Spec docs/specs/consolidated-work/2026-12-13-fix-design-background.md §5.
//
//   node --no-warnings scripts/background/receipt-replay.mjs --read-only --cutoff 1797123706262 --include-recent [--out <dir>]
//
// Reads: the prompt-origin table (knowledge/state.sqlite), OpenCode's V2 history (path from the existing resolveDbPath),
// the delegate job store (completion message ids). Every database is opened read-only, rows are copied to memory by
// indexed lookups (message id, session+seq), handles are closed before the candidate runs, and the run touches no store, network,
// tool or model. Private text is only ever compared in memory: what is written out carries ordinals and numbers.

import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
void require;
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
const started = Date.now();
const overBudget = () => Date.now() - started > BUDGET_MS;

const { DatabaseSync } = await import("node:sqlite");
const { resolveDbPath } = await import(join(root, "src/server/opencodeDb.mjs"));
const { statePath } = await import(join(root, "src/shared/paths.mjs"));
const { verifyCancellations, runCandidate, summarize } = await import(join(root, "src/server/background/replay.mjs"));

const dbPath = resolveDbPath();
const originsPath = statePath("knowledge", "state.sqlite");
const jobsPath = statePath("delegate-jobs.json");
for (const [what, p] of [["V2 history", dbPath], ["prompt origins", originsPath]]) {
  if (!p || !existsSync(p)) {
    console.error(`cannot replay: ${what} not found at ${p}`);
    process.exit(3);
  }
}

// ---------------------------------------------------------------- extraction (read-only, bounded)
const hist = new DatabaseSync(dbPath, { readOnly: true });
const orig = new DatabaseSync(originsPath, { readOnly: true });
hist.exec("PRAGMA query_only = ON");

const BG_ORIGINS = ["schedule", "routine", "peer", "webhook", "plugin", "tracker"];
const originRows = orig
  .prepare(`SELECT message_id, session_id, origin, at, source_ref FROM prompt_origin WHERE origin IN (${BG_ORIGINS.map(() => "?").join(",")}) ORDER BY at`)
  .all(...BG_ORIGINS);

const msgStmt = hist.prepare("SELECT id, session_id, seq, type, time_created, json_extract(data,'$.text') AS text FROM session_message WHERE id = ?");
const spanStmt = hist.prepare(
  `SELECT seq, type, time_created, time_updated,
     json_extract(data,'$.cost') AS cost, json_extract(data,'$.tokens.input') AS ti, json_extract(data,'$.tokens.output') AS tout,
     json_extract(data,'$.tokens.reasoning') AS tr, json_extract(data,'$.tokens.cache.read') AS cr, json_extract(data,'$.tokens.cache.write') AS cw,
     json_extract(data,'$.model.id') AS model, json_extract(data,'$.time.completed') AS done,
     (SELECT group_concat(json_extract(c.value,'$.name'),',') FROM json_each(session_message.data,'$.content') c WHERE json_extract(c.value,'$.type')='tool') AS tools
   FROM session_message WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
);
const sessStmt = hist.prepare("SELECT parent_id, directory FROM session_v2 WHERE id = ?");

// Manta's own agents folder is led only for the lead (Manta's home); any other agent's folder is that agent's own chat (agents.mjs classify).
const inAgentFolderNotLead = (dir) => /\/\.manta\/agents\//.test(String(dir ?? "")) && !/\/\.manta\/agents\/manta(\/|$)/.test(String(dir));
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function readSpan(sessionId, seq) {
  const span = { cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, assistantTurns: 0, models: [], tools: [], complete: true, unpriced: false, endType: "none", endSeq: seq };
  let cursor = seq;
  for (let page = 0; page < 10; page++) {
    const rows = spanStmt.all(sessionId, cursor, 60);
    if (rows.length === 0) break;
    for (const r of rows) {
      cursor = r.seq;
      if (r.type !== "assistant") {
        span.endType = r.type;
        return span;
      }
      span.endSeq = r.seq;
      span.assistantTurns += 1;
      span.cost += num(r.cost);
      span.tokens.input += num(r.ti);
      span.tokens.output += num(r.tout);
      span.tokens.reasoning += num(r.tr);
      span.tokens.cacheRead += num(r.cr);
      span.tokens.cacheWrite += num(r.cw);
      if (r.model && !span.models.includes(r.model)) span.models.push(r.model);
      if (r.tools) for (const t of String(r.tools).split(",")) if (t && !span.tools.includes(t)) span.tools.push(t);
      if (r.done == null) span.complete = false;
      if (r.cost == null && (num(r.ti) + num(r.tout) > 0)) span.unpriced = true;
    }
  }
  if (span.endType === "none") span.complete = false; // ran into the end of what was read: partial, not a clean end
  return span;
}

const sessionOrd = new Map();
const ordOf = (s) => {
  if (!sessionOrd.has(s)) sessionOrd.set(s, sessionOrd.size + 1);
  return sessionOrd.get(s);
};

const events = [];
let n = 0;
for (const r of originRows) {
  if (overBudget()) break;
  if (r.at > CUTOFF && !INCLUDE_RECENT) continue;
  const m = msgStmt.get(r.message_id);
  const ev = { n: ++n, origin: r.origin, sessionId: r.session_id, sessionOrd: ordOf(r.session_id), messageId: r.message_id, at: r.at, sourceRef: r.source_ref ?? null, window: r.at <= CUTOFF ? "pinned" : "recent", found: !!m, text: m?.text ?? null, seq: m?.seq ?? null, span: null, led: "unverified" };
  if (m) ev.span = readSpan(r.session_id, m.seq);
  const s = sessStmt.get(r.session_id);
  ev.led = !s ? "unverified" : s.parent_id ? "not-led (a subagent's session)" : inAgentFolderNotLead(s.directory) ? "not-led (an agent's own folder)" : "plausibly led (heuristic)";
  events.push(ev);
}

// task results: not in prompt_origin (the box posts them as synthetic input); their ids are in the delegate job store
let jobsSeen = 0;
let jobsMissing = 0;
if (existsSync(jobsPath)) {
  const parsed = JSON.parse(readFileSync(jobsPath, "utf8"));
  const jobs = Array.isArray(parsed) ? parsed : (parsed.jobs ?? []);
  for (const j of jobs) {
    if (overBudget()) break;
    if (!j.completionMessageId || !j.parentSessionID) continue;
    jobsSeen++;
    const m = msgStmt.get(j.completionMessageId);
    if (!m) {
      jobsMissing++;
      continue;
    }
    const at = m.time_created;
    if (at > CUTOFF && !INCLUDE_RECENT) continue;
    const ev = { n: ++n, origin: "job", sessionId: m.session_id, sessionOrd: ordOf(m.session_id), messageId: m.id, at, sourceRef: j.id, window: at <= CUTOFF ? "pinned" : "recent", found: true, text: m.text ?? "", seq: m.seq, span: readSpan(m.session_id, m.seq), led: "unverified" };
    const s = sessStmt.get(m.session_id);
    ev.led = !s ? "unverified" : s.parent_id ? "not-led (a subagent's session)" : inAgentFolderNotLead(s.directory) ? "not-led (an agent's own folder)" : "plausibly led (heuristic)";
    events.push(ev);
  }
}
events.sort((a, b) => a.at - b.at);
events.forEach((e, i) => (e.n = i + 1));

// completed, affirmative schedule_cancel calls in the sessions that hold schedule prompts (range-bounded by those prompts)
const calls = [];
const bySession = new Map();
for (const e of events) if (e.origin === "schedule" && e.found) bySession.set(e.sessionId, [...(bySession.get(e.sessionId) ?? []), e]);
const cancelStmt = hist.prepare("SELECT seq, time_updated, data FROM session_message WHERE session_id = ? AND type = 'assistant' AND seq BETWEEN ? AND ? AND data LIKE '%schedule_cancel%' ORDER BY seq");
for (const [sid, evs] of bySession) {
  if (overBudget()) break;
  const lo = Math.min(...evs.map((e) => e.seq));
  const hi = Math.max(...evs.map((e) => e.span?.endSeq ?? e.seq));
  for (const row of cancelStmt.all(sid, lo, hi)) {
    let d;
    try {
      d = JSON.parse(row.data);
    } catch {
      continue;
    }
    for (const c of d.content ?? []) {
      if (c.type !== "tool" || c.name !== "schedule_cancel" || c.state?.status !== "completed") continue;
      const id = c.state?.input?.id;
      const said = (c.state?.content ?? []).map((x) => x?.text ?? "").join(" ");
      if (typeof id === "string" && said.includes(`Cancelled scheduled task ${id}`)) calls.push({ sessionId: sid, jobId: id, at: row.time_updated, seq: row.seq });
    }
  }
}
hist.close();
orig.close(); // every live reader is closed before the candidate runs

const extractedMs = Date.now() - started;

// ---------------------------------------------------------------- replay
const cancels = verifyCancellations(events, calls);
const notLed = new Set(events.filter((e) => e.led.startsWith("not-led")).map((e) => e.sessionId));
const run = await runCandidate(events, cancels, { notLedSessions: notLed });
const split = (win) => {
  const evs = events.filter((e) => win === "all" || e.window === win);
  return summarize(evs, cancels, run);
};
const all = summarize(events, cancels, run);
const pinned = split("pinned");
const recent = INCLUDE_RECENT ? split("recent") : null;

const distinctCancelled = new Set(cancels.filter((c) => c.valid).map((c) => `${c.sessionId}|${c.jobId}`)).size;
const report = {
  cutoff: CUTOFF,
  extractedMs,
  partial: overBudget(),
  coverage: {
    promptOriginRows: originRows.length,
    events: events.length,
    missingInHistory: events.filter((e) => !e.found).length,
    jobsInStore: jobsSeen,
    jobsMissingInHistory: jobsMissing,
    cancelCalls: calls.length,
    verifiedCancelCalls: cancels.filter((c) => c.valid).length,
    distinctCancelledPairs: distinctCancelled,
    ledHeuristic: Object.fromEntries([...new Set(events.map((e) => e.led))].map((k) => [k, events.filter((e) => e.led === k).length])),
  },
  candidate: { byState: run.byState, dangling: run.dangling, sends: run.sends, duplicateAdmittedIds: run.duplicateIds, accepted: [...run.outcome.values()].length },
  pinned: { overall: pinned.overall, byOrigin: pinned.byOrigin },
  recent: recent ? { overall: recent.overall, byOrigin: recent.byOrigin } : null,
  all: { overall: all.overall, byOrigin: all.byOrigin },
};

const fmt = (x) => (typeof x === "number" ? Number(x.toFixed(7)) : x);
const line = (label, o) => `${label.padEnd(10)} events ${String(o.events).padStart(4)}  delivered ${String(o.delivered).padStart(4)}  cost ${fmt(o.beforeCost)} -> ${fmt(o.afterCost)}  turns ${o.beforeTurns} -> ${o.afterTurns}  changed ${o.changed}  credited ${o.credited}  credited saving ${fmt(o.creditedSaving)}  missing ${o.missing}  unpriced ${o.unpriced}`;
console.log(`replay: cutoff ${CUTOFF}; extracted in ${extractedMs} ms${report.partial ? " (PARTIAL: budget reached)" : ""}`);
console.log("coverage:", JSON.stringify(report.coverage));
console.log("candidate:", JSON.stringify(report.candidate));
console.log("--- pinned window (<= cutoff)");
console.log(line("overall", pinned.overall));
for (const [o, v] of Object.entries(pinned.byOrigin)) console.log(line(o, v));
if (recent) {
  console.log("--- recent window (> cutoff)");
  console.log(line("overall", recent.overall));
  for (const [o, v] of Object.entries(recent.byOrigin)) console.log(line(o, v));
}
console.log("--- changed events");
for (const r of all.rows.filter((x) => x.reason)) console.log(`e${String(r.n).padStart(4, "0")} s${String(r.sessionOrd).padStart(2, "0")} ${r.origin} ${r.window} cost ${fmt(r.beforeCost)} after-cancel ${r.cancelAfterS}s endType ${r.endType} tools [${r.tools.join(",")}] -> ${r.reason}`);

const lower = pinned.overall.afterCost < pinned.overall.beforeCost && pinned.overall.afterTurns < pinned.overall.beforeTurns;
console.log(`GATE strictly lower cost and fewer lead turns over the pinned comparable corpus: ${lower ? "PASS" : "FAIL"}`);
console.log(`GATE every accepted input accounted for (no waiting/sending left, no duplicate admitted id): ${run.dangling === 0 && run.duplicateIds === 0 ? "PASS" : "FAIL"}`);

if (OUT) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "background-replay.report.json"), JSON.stringify(report, null, 1) + "\n"); // per-event rows live in the CSV
  const head = "n,origin,session,window,led,before,after,reason,credited,cancel_after_s,before_cost,after_cost,before_turns,after_turns,steps,input,output,reasoning,cache_read,cache_write,models,end,tools";
  const csv = all.rows.map((r) => [r.n, r.origin, `s${r.sessionOrd}`, r.window, JSON.stringify(r.led), r.beforeState, r.afterState, JSON.stringify(r.reason ?? ""), r.credited, r.cancelAfterS ?? "", r.beforeCost ?? "", r.afterCost ?? "", r.beforeTurns, r.afterTurns, r.assistantSteps ?? "", r.tokens.input, r.tokens.output, r.tokens.reasoning, r.tokens.cacheRead, r.tokens.cacheWrite, JSON.stringify(r.models.join("|")), r.endType ?? "", JSON.stringify(r.tools.join("|"))].join(","));
  writeFileSync(join(OUT, "background-replay.events.csv"), [head, ...csv].join("\n") + "\n");
}
