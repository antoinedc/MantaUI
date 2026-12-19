#!/usr/bin/env node
// Read-only replay of the last 7 days against the S3 ping rules (docs/superpowers/specs/2026-12-19-work-modes-ui-build.md S3, round 9 §3): how many pings each rule would have sent per day,
// next to what the router sent (the box's own `[push] route kind=…` lines, one per ping).
//
//   sqlite3 -readonly ~/.manta/requests/state.sqlite ".backup /tmp/opencode/s3-state-copy.sqlite"
//   cp ~/.manta/delegate-jobs.json /tmp/opencode/s3-jobs-copy.json ; cp ~/.manta/agents/.questions.json /tmp/opencode/s3-questions-copy.json
//   journalctl --user -u manta-server --since "7 days ago" -o short-iso | grep '\[push\] route' > /tmp/opencode/s3-route-log.txt
//   node scripts/work-modes/ping-replay.mjs --state <copy> --jobs <copy> --questions <copy> --route-log <file> [--days 7]
//
// Nothing live is written: every input is a copy (the state copy is opened through the request store, which may add its own empty tables to the COPY), and the pings are the real `createPings` engine
// on a fake clock, so the windows are the rule's own. What it can't know offline, and says so in the output:
//  - the founder's screen (no presence history): the counts are BEFORE "never while you're looking at that project";
//  - whether a decision was answered before it was listed again, for a task that ended on a decision (counted as a ping: an upper bound);
//  - the pickup of a failure at that moment: it is judged from the item's own events in the 10 minutes after (a newer run, a hold, a label, a nudge, the item closing), the same facts the live rule reads;
//  - artifacts: the live store has no artifact table yet (W2 is not deployed on the box), so they come from the outbox and the page registry as the W2 backfill reads them.
import { readFileSync, existsSync } from "node:fs";
import { createRequestStore } from "../../src/server/requests/store.mjs";
import { createPings, FAILURE_WAIT_MS } from "../../src/server/work/pings.mjs";
import { holdIsForUser } from "../../src/server/tracker/batch.mjs";
import { isOpenDecision } from "../../src/server/openDecision.mjs";
import { createRunLookup } from "../../src/server/work/runLookup.mjs";
import { backfillArtifacts } from "../../src/server/work/artifactBackfill.mjs";
import { listOutbox } from "../../src/server/outbox.mjs";
import { loadPages } from "../../src/server/servePage.mjs";

const arg = (name, fallback = null) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; };
const statePath = arg("state"), jobsPath = arg("jobs"), questionsPath = arg("questions"), routeLog = arg("route-log");
const days = Number(arg("days", 7));
if (!statePath || !jobsPath || !questionsPath) { console.error("usage: ping-replay.mjs --state <copy> --jobs <copy> --questions <copy> [--route-log <file>] [--days 7] [--json]"); process.exit(2); }
const MIN = 60_000, DAY = 86_400_000;
const now = Date.now();
const since = now - days * DAY;
const dayOf = (ms) => new Date(ms).toLocaleDateString("en-CA");
const store = createRequestStore({ path: statePath });
const h = store.trackerHandle();

// ---- the clock and the engine: events are applied in time order, and every timer that falls due before the next event fires first
function simulate() {
  let clock = since;
  const timers = [], sent = [], events = [];
  const pings = createPings({
    send: (p) => { sent.push({ at: clock, kind: p.kind, title: p.title, project: p.project }); },
    now: () => clock,
    setTimer: (fn, ms) => { const t = { fn, at: clock + ms, cancelled: false, unref() {} }; timers.push(t); return t; },
    clearTimer: (t) => { t.cancelled = true; },
    requestTitle: () => null,
    warn: () => {},
  });
  const fireDue = async (until) => {
    for (;;) {
      const due = timers.filter((t) => !t.cancelled && t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) return;
      due.cancelled = true; clock = due.at; await due.fn();
    }
  };
  return {
    pings, sent,
    when: (at, run) => events.push({ at, run }),
    async run() {
      events.sort((a, b) => a.at - b.at);
      for (const e of events) { await fireDue(e.at); clock = Math.max(clock, e.at); await e.run(pings); }
      await fireDue(Infinity);
      return sent;
    },
  };
}
const main = simulate();
const when = (at, run) => main.when(at, run);

// ---- decisions
const projectOfQuestion = (q) => q.project ?? null;
let decisionEvents = { questions: 0, holds: 0, reviews: 0 };
const questions = JSON.parse(readFileSync(questionsPath, "utf8")).questions ?? [];
for (const q of questions) {
  if (!(q.askedAt >= since)) continue;
  const id = `question:${q.id}`;
  const end = q.state === "open" ? null : (q.answeredAt ?? q.settled?.at ?? q.lapsedAt ?? null);
  decisionEvents.questions++;
  when(q.askedAt, (pings) => pings.decision({ id, project: projectOfQuestion(q), projectName: projectOfQuestion(q) ?? "Manta", text: q.questions?.[0]?.question ?? "A question" }));
  if (end != null) when(end, (pings) => pings.withdraw(id));
}
const heldRows = h.all("SELECT e.seq, e.item_id, e.data, e.at, i.project_slug FROM item_event e LEFT JOIN item i ON i.id=e.item_id WHERE e.kind='held' AND e.at>=? ORDER BY e.at", since);
for (const e of heldRows) {
  let held; try { held = JSON.parse(e.data); } catch { continue; }
  if (!holdIsForUser(held)) continue;
  const id = `hold:${e.item_id}:${e.seq}`;
  const answered = h.get("SELECT at FROM item_event WHERE item_id=? AND seq>? AND kind IN ('answered','state-set') ORDER BY seq LIMIT 1", e.item_id, e.seq);
  decisionEvents.holds++;
  when(e.at, (pings) => pings.decision({ id, project: e.project_slug ?? null, projectName: e.project_slug ?? "Manta", text: held.question ?? held.text ?? "A hold" }));
  if (answered) when(answered.at, (pings) => pings.withdraw(id));
}
const jobs = (() => { const p = JSON.parse(readFileSync(jobsPath, "utf8")); return Array.isArray(p) ? p : p.jobs ?? []; })();
const notReviewed = { has: () => false };
for (const j of jobs) {
  if (!(j.finishedAt >= since) || !isOpenDecision(j, notReviewed)) continue;
  decisionEvents.reviews++;
  when(j.finishedAt, (pings) => pings.decision({ id: `review:${j.id}`, project: j.projectKey ?? null, projectName: j.projectKey ?? "Manta", text: j.decision?.questions?.[0]?.question ?? "A decision" }));
}

// ---- failures: a run that failed and, 10 minutes later, had nothing picked up
const itemOfJob = new Map(h.all("SELECT ref, item_id FROM item_link WHERE kind='job'").map((r) => [r.ref, r.item_id]));
for (const r of h.all("SELECT job_id, item_id FROM dispatch")) if (r.job_id && !itemOfJob.has(r.job_id)) itemOfJob.set(r.job_id, r.item_id);
const runsOfItem = new Map();
const runs = jobs.filter((j) => j?.origin === "delegate" && (j.completionOwner ?? "manta") === "manta" && !j.architect);
for (const j of runs) { const it = itemOfJob.get(j.id); if (it) runsOfItem.set(it, [...(runsOfItem.get(it) ?? []), j]); }
const PICKUP_KINDS = ["held", "label-added", "work-started", "work-retried", "handler-nudged", "handler-owed", "state-set", "chased"];
let failedRuns = 0, pickedUp = 0;
const failures = [];
for (const j of runs) {
  if (j.status !== "failed" || !(j.finishedAt >= since)) continue;
  failedRuns++;
  const itemId = itemOfJob.get(j.id) ?? null;
  const end = j.finishedAt;
  const horizon = end + FAILURE_WAIT_MS;
  let picked = false;
  if (itemId) {
    if ((runsOfItem.get(itemId) ?? []).some((n) => n.id !== j.id && n.createdAt > end && n.createdAt <= horizon)) picked = true;
    else if (h.get(`SELECT 1 AS x FROM item_event WHERE item_id=? AND at>? AND at<=? AND kind IN (${PICKUP_KINDS.map(() => "?").join(",")}) LIMIT 1`, itemId, end, horizon, ...PICKUP_KINDS)) picked = true;
  }
  if (picked) { pickedUp++; continue; }
  const project = j.projectKey ?? (itemId ? h.get("SELECT project_slug FROM item WHERE id=?", itemId)?.project_slug : null) ?? null;
  failures.push({ at: horizon, run: j.id, project });
}
// the scan runs every minute: a project's failures that fall due in the same minute are one scan's, and one ping
const scans = new Map();
for (const f of failures) { const k = `${f.project}|${Math.ceil(f.at / 60_000)}`; scans.set(k, [...(scans.get(k) ?? []), f]); }
for (const [, list] of scans) when(Math.ceil(list[0].at / 60_000) * 60_000, (pings) => pings.failures({ project: list[0].project, projectName: list[0].project ?? "Manta", runs: list.map((f) => ({ runId: f.run, title: "A task" })) }));

// ---- artifacts as the W2 backfill reads them (floor: only sessions the store knows; ceiling: every other session placed too)
async function artifactInputs(placeAll) {
  const out = [];
  const book = { meta: { get: () => null, set() {} }, record: (input) => { out.push(input); return { created: true, row: {} }; } };
  await backfillArtifacts({ book, runs: createRunLookup({ handle: h }), listFiles: () => listOutbox(), loadPages: () => loadPages(), pageUrl: (sub) => `https://box.example/pages/${sub}/`,
    projectOfSession: async () => (placeAll ? "registry-placed" : null), now: () => now, warn: () => {} });
  return out.filter((i) => i.forUser && i.createdAt >= since);
}
async function artifactPings(inputs) {
  const sim = simulate();
  for (const i of inputs) sim.when(i.createdAt, (pings) => pings.artifact({ id: i.sourceKey, project: i.project, projectName: i.project, requestKey: i.requestId ?? i.itemId ?? i.sessionId ?? i.sourceKey, title: i.title, kind: i.kind }));
  return sim.run();
}
const artifactsFloor = await artifactInputs(false);
const artifactsCeiling = await artifactInputs(true);
const artifactPingsFloor = await artifactPings(artifactsFloor);
const artifactPingsCeiling = await artifactPings(artifactsCeiling);
const sent = await main.run();

// ---- before: what the router sent (one `[push] route` line per ping)
const before = {};
if (routeLog && existsSync(routeLog)) {
  for (const line of readFileSync(routeLog, "utf8").split("\n")) {
    const m = /^(\d{4}-\d{2}-\d{2})T\S+ .*\[push\] route kind=(\S+)/.exec(line);
    if (!m) continue;
    before[m[1]] ??= {};
    before[m[1]][m[2]] = (before[m[1]][m[2]] ?? 0) + 1;
  }
}

const perDay = {};
const bump = (d, k, n = 1) => { perDay[d] ??= { before: 0, beforeByKind: {}, decision: 0, artifactFloor: 0, artifactCeiling: 0, failure: 0 }; perDay[d][k] += n; };
for (const p of sent) bump(dayOf(p.at), p.kind);
for (const p of artifactPingsFloor) bump(dayOf(p.at), "artifactFloor");
for (const p of artifactPingsCeiling) bump(dayOf(p.at), "artifactCeiling");
for (const [d, kinds] of Object.entries(before)) { for (const [k, n] of Object.entries(kinds)) { bump(d, "before", n); perDay[d].beforeByKind[k] = n; } }
const days7 = Object.keys(perDay).filter((d) => d >= dayOf(since)).sort();
const table = days7.map((d) => ({ day: d, ...perDay[d], afterFloor: perDay[d].decision + perDay[d].failure + perDay[d].artifactFloor, afterCeiling: perDay[d].decision + perDay[d].failure + perDay[d].artifactCeiling }));
const sum = (k) => table.reduce((n, r) => n + (r[k] ?? 0), 0);
const out = {
  window: { days, from: new Date(since).toISOString(), to: new Date(now).toISOString(), note: "the first and last day are partial" },
  inputs: { taskQuestionsAsked: decisionEvents.questions, userHolds: decisionEvents.holds, tasksEndedOnADecision: decisionEvents.reviews, failedRuns, failedRunsPickedUpWithin10Min: pickedUp, failuresPinged: failures.length, artifactsForPersonFloor: artifactsFloor.length, artifactsForPersonCeiling: artifactsCeiling.length },
  perDay: table,
  totals: { before: sum("before"), decision: sum("decision"), failure: sum("failure"), artifactFloor: sum("artifactFloor"), artifactCeiling: sum("artifactCeiling"), afterFloor: sum("afterFloor"), afterCeiling: sum("afterCeiling") },
  beforeByKind: Object.fromEntries(Object.entries(before).flatMap(([, ks]) => Object.entries(ks)).reduce((m, [k, n]) => m.set(k, (m.get(k) ?? 0) + n), new Map())),
  notIncluded: ["the founder's screen (no presence history): every count is before 'never while you're looking at that project'", "chat questions the box does not store and a change the Architect proposes", "'notify' tool pings (unchanged by S3)"],
};
console.log(JSON.stringify(out, null, 2));
store.close();
