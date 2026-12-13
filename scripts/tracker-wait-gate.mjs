#!/usr/bin/env node
// Real-data check for "labelled tracker work is not starved by the background share cap, and a task that dies with its label open is not silent"
// (docs/reviews/2026-12-13-fix-design-tracker-labelled-work-never-picked-up.md).
//
// READ-ONLY on live state: it copies the request store (+ -wal, -shm), reads the background-budget evidence log and (optionally) the task store
// into a scratch folder / memory and works on the COPIES. Nothing live is opened for writing, nothing is launched (the launch is a stub), and
// the scratch folder is removed at the end. Only COUNTS are printed: no item titles, no text.
//
//   node scripts/tracker-wait-gate.mjs [--store ~/.manta/requests/state.sqlite] [--log ~/.manta/background-budget.jsonl]
//                                      [--jobs ~/.manta/delegate-jobs.json] [--scratch <dir>]
//
// 1. Budget replay: every refusal in the log for the work types the tracker's launches and its sorter/chaser asked as (`agent-trial` before: it
//    also covers a real Architect trial, so this over-counts the tracker's own; `tracker-triage`) is replayed through the REAL budget gate
//    twice: as the old work type and as the new one (`tracker-task` / `tracker-triage`), against a window built from the record itself.
// 2. Waiting rows: the copy's queued launches are run through the engine with the gate's answer for the log's latest windows, old vs new.
// 3. Silent deaths: rows an older build ended failed with their label open are judged by one pass of the new engine (the task store copy supplies
//    the records; one it has dropped stays as it was).
// Exit 0 when every `level-cap` refusal the plan itself allows is admitted and every `exhausted` one stays refused; 1 otherwise.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createBackgroundBudget } from "../src/server/backgroundBudget.mjs";
import { createRequestStore } from "../src/server/requests/store.mjs";
import { createTrackerEngine, retryableEnd as retryableEndOf } from "../src/server/tracker/engine.mjs";

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const storePath = arg("--store", join(homedir(), ".manta", "requests", "state.sqlite"));
const logPath = arg("--log", join(homedir(), ".manta", "background-budget.jsonl"));
const jobsPath = arg("--jobs", join(homedir(), ".manta", "delegate-jobs.json"));
const scratchRoot = arg("--scratch", "/mnt/HC_Volume_105783934/dev-cache/opencode-tmp");
if (!existsSync(storePath) || !existsSync(logPath)) { console.error("Need the request store and the background-budget log"); process.exit(2); }

const HOUR = 3_600_000, DAY = 24 * HOUR;
const ADAPTER = { claude: "anthropic", codex: "openai" };
const MODEL = { claude: { providerID: "anthropic", modelID: "claude-opus-5-5" }, codex: { providerID: "openai", modelID: "gpt-5-codex" } };
const NEW_TYPE = { "agent-trial": "tracker-task", "tracker-triage": "tracker-triage" };

/** A real budget gate over one window, as the log record described it. */
function gateFor({ key, pct, projectedPct, bgPct, cap }, at) {
  const [provider, kind] = String(key).split(":");
  // the log records the plan's own window kind: a 7-day window that the plan calls "session" has the weekly cap (5 %), a 5-hour one the short cap (10 %)
  const weekly = kind.startsWith("weekly") || cap <= 5;
  const span = weekly ? 7 * DAY : 5 * HOUR;
  // a window with a projection: elapsed share chosen so that pct / elapsed = projectedPct; without one, a young window (projection unknown)
  const elapsed = weekly && projectedPct != null && projectedPct > 0 && pct > 0 ? Math.min(1, pct / projectedPct) : weekly ? 0.1 : 0.5;
  const startedAt = at - elapsed * span;
  const window = { kind, label: kind, pct, resetsAt: startedAt + span, startedAt, spanMs: span };
  let saved = { v: 1, windows: { [key]: { resetsAt: window.resetsAt, windowStart: startedAt, bgPct, batchPct: 0, bgTokensSinceTick: 0, batchTokensSinceTick: 0, bgNotInLedgerSinceTick: 0, lastTick: { at, pct }, tokensPerPct: null, hit100At: null, seenAt: at } }, days: {}, fallbackTokens: {} };
  const level = "normal"; // the box's level (the log's caps, 5 % of a week and 10 % of 5 h, are the normal level's)
  return createBackgroundBudget({
    store: { load: async () => structuredClone(saved), save: async (d) => { saved = structuredClone(d); } },
    log: { append: () => {} },
    configGet: async () => ({ backgroundWork: { level, dailyCapUsd: 5 } }),
    listSnapshots: () => [{ provider, providerIDs: [ADAPTER[provider]], kind: "subscription", planLabel: "plan", windows: [window], fetchedAt: at }],
    providerTokenTotals: async () => ({ byProvider: { [ADAPTER[provider]]: 0 } }),
    getPrices: async () => ({ models: {} }),
    bandOf: () => "deep",
    adapterForProviderID: (p) => (p === ADAPTER.claude ? "claude" : p === ADAPTER.codex ? "codex" : null),
    resolveDefaultModel: async () => MODEL[provider],
    desktopState: () => "present", lastUserPromptAt: () => 0,
    listConnectedProviders: async () => [],
    now: () => at,
  });
}

const records = readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
  .filter((r) => r && r.type === "refused" && r.key && NEW_TYPE[r.workType]);
const tally = {}; // before-reason → after-outcome → refusals
const bump = (a, b, n) => { ((tally[a] ??= {})[b] ??= 0); tally[a][b] += n; };
let levelCapSeen = 0, levelCapAdmitted = 0, exhaustedSeen = 0, exhaustedStillRefused = 0;
for (const r of records) {
  const n = r.count ?? 1;
  const at = r.ts + HOUR / 2;
  const model = MODEL[String(r.key).split(":")[0]];
  const before = await gateFor(r, at).check({ workType: r.workType, model, quiet: true });
  const after = await gateFor(r, at).check({ workType: NEW_TYPE[r.workType], model, quiet: true });
  if (before.ok) { bump(`replay of the log row was admitted already`, after.ok ? "admitted" : `refused (${after.reason})`, n); continue; }
  bump(before.reason, after.ok ? "admitted" : `refused (${after.reason})`, n);
  if (before.reason === "level-cap") { levelCapSeen += n; if (after.ok) levelCapAdmitted += n; }
  if (before.reason === "exhausted") { exhaustedSeen += n; if (!after.ok && after.reason === "exhausted") exhaustedStillRefused += n; }
}
console.log("1. Budget replay (the log's refusals for the tracker's work types, through the real gate; counts are refusals)");
for (const [b, outs] of Object.entries(tally)) console.log(`   was refused for "${b}": ${Object.entries(outs).map(([a, n]) => `${a} ${n}`).join("; ")}`);
const blockedByPlan = levelCapSeen - levelCapAdmitted;
console.log(`   level-cap refusals ${levelCapSeen}: admitted now ${levelCapAdmitted}; still refused ${blockedByPlan} (the plan's own busy / projected-high rule, which level-cap used to hide)`);
console.log(`   exhausted refusals ${exhaustedSeen}: still refused ${exhaustedStillRefused}`);

mkdirSync(scratchRoot, { recursive: true });
const dir = mkdtempSync(join(scratchRoot, "tracker-wait-gate-"));
let jobs = [];
try { jobs = JSON.parse(readFileSync(jobsPath, "utf8")); jobs = Array.isArray(jobs) ? jobs : jobs.jobs ?? []; } catch { jobs = []; }
const jobById = async (id) => jobs.find((j) => j.id === id) ?? null;

async function withCopy(name, fn) {
  const copy = join(dir, `${name}.sqlite`);
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(storePath + suffix)) copyFileSync(storePath + suffix, copy + suffix);
  const clock = { now: Date.now() + 11 * 60_000 };
  const store = createRequestStore({ path: copy, now: () => clock.now });
  try { return await fn({ store, clock, h: store.trackerHandle() }); } finally { store.close(); }
}
const engineOn = ({ store, clock }, launch) => createTrackerEngine({
  requestStore: store, now: () => clock.now, autoKick: false, setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn() {} },
  ask: async () => ({ ok: false, code: "budget" }), launch, jobById,
  ensureTrackerSession: async (project, existing) => existing ?? `ses_gate_${project}`, // the copy's own table; nothing is created
});

// the latest hour of the log, per window: what the gate says NOW
const latestTs = Math.max(...records.map((r) => r.ts));
const latest = new Map();
for (const r of records) if (r.ts === latestTs && r.reason === "level-cap") latest.set(r.key, r);

console.log("\n2. Queued launches on a copy of the store, with the gate's answer for the log's latest windows (before = as an Architect trial, after = as a tracker task)");
const waitingByProject = await withCopy("count", ({ h }) => h.all("SELECT i.project_slug AS p, COUNT(*) AS n FROM dispatch d JOIN item i ON i.id=d.item_id WHERE d.state='waiting' AND d.handler<>'manta' GROUP BY p ORDER BY p"));
console.log(`   queued launches per project: ${waitingByProject.map((r) => `${r.p ?? "none"} ${r.n}`).join(", ") || "none"}`);
for (const [key, rec] of latest) {
  const provider = key.split(":")[0];
  const run = async (workType) => withCopy(`${provider}-${workType}`, async (c) => {
    const gate = gateFor(rec, Date.now());
    const engine = engineOn(c, async () => {
      const d = await gate.check({ workType, model: MODEL[provider], quiet: true });
      return d.ok ? { ok: true } : { ok: false, code: "BUDGET", error: `budget ${d.reason}` };
    });
    for (let n = 0; n < 40; n += 1) { const r = await engine.dispatchDue(); if (!r.length) break; } // a pass launches at most 20 rows
    return c.h.all("SELECT i.project_slug AS p, d.state AS s, COUNT(*) AS n FROM dispatch d JOIN item i ON i.id=d.item_id WHERE d.handler<>'manta' AND d.state IN ('waiting','launched') AND d.attempts>0 GROUP BY p, s");
  });
  const fmt = (rows) => rows.filter((r) => r.s === "launched").map((r) => `${r.p ?? "none"} ${r.n}`).join(", ") || "none";
  console.log(`   ${key} (bg ${rec.bgPct}% of cap ${rec.cap}%): would start under the old work type: ${fmt(await run("agent-trial"))}; under the new: ${fmt(await run("tracker-task"))}`);
}

console.log("\n3. Silent deaths (a row an older build ended failed with its label open, nothing running) on a copy, one pass of the new engine");
await withCopy("deaths", async (c) => {
  const open = `d.state='ended' AND d.handler<>'manta' AND i.held IS NULL AND i.state_category IN ('open','active') AND EXISTS (SELECT 1 FROM item_label il WHERE il.item_id=d.item_id AND il.label_id=d.label_id AND il.round=d.round AND il.removed_at IS NULL)
    AND EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='work-ended' AND json_extract(e.data,'$.jobId')=d.job_id AND json_extract(e.data,'$.status')='failed')`;
  const count = (extra = "") => c.h.all(`SELECT i.project_slug AS p, COUNT(*) AS n FROM dispatch d JOIN item i ON i.id=d.item_id WHERE ${open} ${extra} GROUP BY p ORDER BY p`);
  const fmt = (rows) => rows.map((r) => `${r.p ?? "none"} ${r.n}`).join(", ") || "none";
  console.log(`   ended failed, label open, nothing running: ${fmt(count())}  (task records available in the copy: ${jobs.length})`);
  // what the history says about each row BEFORE the pass: a retry needs its record to prove the task did nothing; with the record gone nothing does
  const kinds = {};
  for (const r of c.h.all(`SELECT d.job_id AS jobId FROM dispatch d JOIN item i ON i.id=d.item_id WHERE ${open}`)) {
    const j = await jobById(r.jobId);
    const k = !j ? "unknown (task record gone)" : retryableEndOf(j) ? "verified (record shows it did nothing)" : `worked or ended another way (status ${j.status}, end reason ${j.endReason ?? "none"}, tokens ${j.jobProgress?.usage?.tokens ?? "unknown"}${j.result ? ", has a result" : ""})`;
    kinds[k] = (kinds[k] ?? 0) + 1;
  }
  console.log(`   by what the history proves: ${Object.entries(kinds).map(([k, n]) => `${k}: ${n}`).join("; ") || "none"}`);
  const engine = engineOn(c, async () => ({ ok: false, code: "BUDGET", error: "stub" }));
  await engine.tick();
  const retried = c.h.all("SELECT i.project_slug AS p, COUNT(*) AS n FROM dispatch d JOIN item i ON i.id=d.item_id WHERE d.state='waiting' AND d.relaunched>0 AND EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='work-retried') GROUP BY p ORDER BY p");
  const heldNow = c.h.all("SELECT i.project_slug AS p, COUNT(*) AS n FROM item i WHERE i.held IS NOT NULL AND json_extract(i.held,'$.reason')='user-visible' AND EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=i.id AND e.kind='end-checked') GROUP BY p ORDER BY p");
  const checked = c.h.all("SELECT COUNT(*) AS n FROM item_event WHERE kind='end-checked'")[0].n;
  const noted = c.h.all("SELECT project_slug AS p, COUNT(*) AS n FROM tracker_note WHERE kind='unverified-end' GROUP BY p ORDER BY p");
  console.log(`   history unknown, not launched again, Manta told once each: ${fmt(noted)}`);
  console.log(`   after one pass: looked at ${checked}; retried (waiting again with a delay) ${fmt(retried)}; put to the user ${fmt(heldNow)}; the rest were not a failure a retry helps (or their task record is gone)`);
});

rmSync(dir, { recursive: true, force: true });
const ok = levelCapSeen > 0 && exhaustedSeen === exhaustedStillRefused;
console.log(`\n${ok ? "GATE PASSED" : "GATE FAILED"}: every exhausted refusal stays refused${levelCapSeen ? `; ${levelCapAdmitted} of ${levelCapSeen} level-cap refusals are admitted` : ""}`);
process.exit(ok ? 0 : 1);
