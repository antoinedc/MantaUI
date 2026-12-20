#!/usr/bin/env node
// Read-only replay of the last 7 days of routine runs against what S2 does (docs/superpowers/specs/2026-12-19-work-modes-ui-build.md, round 9 §2):
// how many `report` artifacts the box would create, and the `failedUnpicked` counts (now, per routine, and as it would have stood at the end of each day).
//   sqlite3 -readonly ~/.manta/requests/state.sqlite ".backup /tmp/opencode/s2-state-copy.sqlite"
//   cp ~/.manta/routines.json /tmp/opencode/s2-routines-copy.json
//   node scripts/work-modes/routine-delivery-replay.mjs /tmp/opencode/s2-routines-copy.json /tmp/opencode/s2-state-copy.sqlite [--days 7]
// It writes nothing: both files are copies, the artifact book is never opened, and the engine's own rules (`artifactVerdict`, `failedUnpickedOf`) decide.
// The "end of each day" series uses today's pickup answers for the work store (an item closed since then reads as closed back then): a close approximation, not a replay of the store.
import { readFileSync } from "node:fs";
import { createRequestStore } from "../../src/server/requests/store.mjs";
import { createRoutineFailures, failedUnpickedOf } from "../../src/server/work/routineFailures.mjs";
import { artifactVerdict } from "../../src/server/work/routineReports.mjs";


const [routinesPath, statePath] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const days = Number(process.argv[process.argv.indexOf("--days") + 1]) || 7;
if (!routinesPath || !statePath) { console.error("usage: routine-delivery-replay.mjs <copy of routines.json> <copy of state.sqlite> [--days N]"); process.exit(2); }
const DAY = 86_400_000;
const now = Date.now();
const store = JSON.parse(readFileSync(routinesPath, "utf8"));
const req = createRequestStore({ path: statePath });
const failures = createRoutineFailures({ handle: req.trackerHandle() });
const name = new Map(store.routines.map((r) => [r.id, r.name]));
const since = now - days * DAY;

// ---- artifacts: every run that ended in the window, by what the rule says
const recent = store.runs.filter((r) => (r.endedAt ?? 0) >= since);
const verdicts = {};
const wouldCreate = [];
for (const run of recent) {
  const v = artifactVerdict(run, store.routines.find((r) => r.id === run.routineId));
  const key = v.ok ? "artifact" : run.status === "done" ? v.reason : `not-done:${run.status}`;
  verdicts[key] = (verdicts[key] ?? 0) + 1;
  if (v.ok) wouldCreate.push(run);
}
const perRoutine = {};
for (const r of wouldCreate) perRoutine[name.get(r.routineId) ?? r.routineId] = (perRoutine[name.get(r.routineId) ?? r.routineId] ?? 0) + 1;
const perDay = {};
for (const r of wouldCreate) { const d = new Date(r.endedAt).toISOString().slice(0, 10); perDay[d] = (perDay[d] ?? 0) + 1; }

// ---- failedUnpicked: now, and at the end of each of the last days (runs the box knew of by then)
const pickedUp = (run) => failures.pickedUpReason(run.jobId);
const at = (t) => failedUnpickedOf({ routines: store.routines, runs: store.runs.filter((r) => (r.queuedAt ?? 0) <= t) }, t, { failurePickedUp: pickedUp, log: console.warn });
const nowCount = at(now);
const series = {};
for (let i = days; i >= 1; i--) { const t = now - (i - 1) * DAY; series[new Date(t).toISOString().slice(0, 10)] = at(t).total; }
const withoutWorkStore = failedUnpickedOf(store, now);

console.log(JSON.stringify({
  window: { days, from: new Date(since).toISOString(), to: new Date(now).toISOString() },
  runsEndedInWindow: recent.length,
  byOutcome: verdicts,
  artifacts: { wouldCreate: wouldCreate.length, perDay, perRoutine: Object.fromEntries(Object.entries(perRoutine).sort((a, b) => b[1] - a[1])), distinctRoutines: Object.keys(perRoutine).length },
  failedUnpicked: {
    now: nowCount.total,
    byRoutine: Object.fromEntries(Object.entries(nowCount.by).map(([id, n]) => [name.get(id) ?? id, n])),
    endOfEachDay: series,
    ifTheWorkStoreWereNotAsked: withoutWorkStore.total,
  },
}, null, 2));
req.close();
