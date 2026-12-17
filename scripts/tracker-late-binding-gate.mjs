#!/usr/bin/env node
// Real-data check for "a tracker handler keeps its right to close its own step after its task record is gone from the task list"
// (docs/reviews/2026-12-16-fix-design-tracker-handler-loses-connection.md, acceptance 3).
//
// It replays every tracker tool call that was refused with "This session isn't connected to the tracker" AFTER the box had recorded the end of the
// task of that session, through the binding the box uses now (the tracker's launch row of the session: `roundOfSession`, then the same agent and
// round checks `trackerCaller` makes), and counts how many would bind as the late handler.
//
// READ-ONLY on live state: the tracker store is COPIED (+ -wal, -shm) into a scratch folder and the engine runs on the copy; OpenCode's history
// (13 GB: too big to copy) is opened read-only in place and read by session id only. Nothing live is written, nothing is launched. Only COUNTS
// are printed: no item titles, no text.
//
//   node scripts/tracker-late-binding-gate.mjs [--store ~/.manta/requests/state.sqlite] [--history ~/.local/share/opencode/opencode-v2.db]
//                                              [--from 2026-12-08] [--to 2026-12-17] [--scratch <dir>]
//
// A call is found through the session of a launch row, so a session a retry has retired (its row names a newer one) is not seen here: that is
// the rule (only the row's current session counts), and those calls are not in the totals.
// Exit 0 when every `tracker_label` call from the round's own handler, while its round was still open at the call's time, would bind; 1 otherwise.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../src/server/requests/store.mjs";
import { createTrackerEngine } from "../src/server/tracker/engine.mjs";

const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const storePath = arg("--store", join(homedir(), ".manta", "requests", "state.sqlite"));
const historyPath = arg("--history", join(homedir(), ".local", "share", "opencode", "opencode-v2.db"));
const scratchRoot = arg("--scratch", "/mnt/HC_Volume_105783934/dev-cache/opencode-tmp");
const from = Date.parse(`${arg("--from", "2026-12-08")}T00:00:00Z`), to = Date.parse(`${arg("--to", "2026-12-17")}T00:00:00Z`);
if (!existsSync(storePath) || !existsSync(historyPath)) { console.error("Need the tracker store and OpenCode's history"); process.exit(2); }
if (!(from < to)) { console.error("--from must be before --to"); process.exit(2); }

mkdirSync(scratchRoot, { recursive: true });
const dir = mkdtempSync(join(scratchRoot, "tracker-late-binding-gate-"));
// The copy is over 100 MB: remove it however the process ends (normal end, a throw, process.exit, Ctrl-C / kill). Only SIGKILL can leave it behind.
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) process.on(signal, () => process.exit(code));
const copy = join(dir, "store.sqlite");
for (const suffix of ["", "-wal", "-shm"]) if (existsSync(storePath + suffix)) copyFileSync(storePath + suffix, copy + suffix);
const store = createRequestStore({ path: copy, now: () => Date.now() });
const engine = createTrackerEngine({
  requestStore: store, now: () => Date.now(), autoKick: false, setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn() {} },
  ask: async () => ({ ok: false, code: "budget" }), launch: async () => ({ ok: false, code: "BUDGET", error: "stub" }), jobById: async () => null,
  ensureTrackerSession: async (project, existing) => existing ?? `ses_gate_${project}`, // nothing is created
});
const h = store.trackerHandle();
const history = new DatabaseSync(historyPath, { readOnly: true });

const rows = h.all("SELECT d.session_id AS sid, d.job_id AS jobId, d.item_id AS itemId, d.label_id AS labelId, d.round AS round FROM dispatch d WHERE d.state<>'waiting' AND d.handler<>'manta'");
const endedAt = (jobId) => h.get("SELECT MIN(at) AS at FROM item_event WHERE kind='work-ended' AND json_extract(data,'$.jobId')=?", jobId)?.at ?? null;
/** Was this label's round open at time `t`? (added before, not yet removed) */
const openAt = (r, t) => !!h.get("SELECT 1 AS x FROM item_label WHERE item_id=? AND label_id=? AND round=? AND added_at<=? AND (removed_at IS NULL OR removed_at>?)", r.itemId, r.labelId, r.round, t, t);
const find = history.prepare("SELECT data FROM session_message WHERE session_id=? AND type='assistant' AND data LIKE '%isn''t connected to the tracker%'");

const tally = {}; // outcome → { calls, sessions: Set }
const bump = (outcome, sid) => { const t = (tally[outcome] ??= { calls: 0, sessions: new Set() }); t.calls += 1; t.sessions.add(sid); };
let refusedAll = 0, beforeEnd = 0, outsideWindow = 0, unreadable = 0, labelAfterEnd = 0, labelAfterEndBound = 0, unbindable = 0, noRow = 0;
for (const r of rows) {
  let found;
  try { found = find.all(r.sid); } catch (e) { console.error(`couldn't read the history of a session: ${e?.message ?? e}`); process.exit(2); }
  for (const m of found) {
    let data;
    try { data = JSON.parse(m.data); } catch { unreadable += 1; continue; }
    for (const part of Array.isArray(data.content) ? data.content : []) {
      if (part?.type !== "tool" || !/^tracker_/.test(part.name ?? "") || !String(part.state?.error?.message ?? "").includes("isn't connected to the tracker")) continue;
      const at = part.time?.created ?? data.time?.created ?? 0;
      if (at < from || at >= to) { outsideWindow += 1; continue; }
      refusedAll += 1;
      const ended = endedAt(r.jobId);
      if (ended == null || at < ended) { beforeEnd += 1; continue; }
      const op = part.name.slice("tracker_".length);
      const round = engine.roundOfSession(r.sid);
      if (!round) { noRow += 1; bump("no launch row names this session (should not happen: the session came from a row)", r.sid); continue; }
      const usable = !!round.handler && round.handler !== "manta"; // a row Manta handled (or with no handler) binds nothing here
      const agentOk = usable && data.agent === `agent-${round.handler}`;
      const open = openAt(r, at);
      let outcome;
      if (op === "label") {
        labelAfterEnd += 1;
        if (!usable) { outcome = "tracker_label: the row has no handler the box can bind"; unbindable += 1; }
        else if (!agentOk) outcome = "tracker_label: another agent than the handler — refused (as designed)";
        else if (!open) outcome = "tracker_label: the round was already closed at that time — falls through (as designed)";
        else { outcome = "tracker_label: BINDS as the late handler"; labelAfterEndBound += 1; }
      } else outcome = agentOk && open ? `tracker_${["file", "comment", "set", "ask"].includes(op) ? op : "other"}: refused with the "task has ended" sentence (late handlers close their step only)` : `tracker_${op}: falls through / another agent`;
      bump(outcome, r.sid);
    }
  }
}

console.log(`Window ${new Date(from).toISOString().slice(0, 10)} … ${new Date(to).toISOString().slice(0, 10)}; ${rows.length} launch rows with a session; history read-only, store copied.`);
console.log(`"isn't connected" refusals in those sessions: ${refusedAll} (${beforeEnd} before the box recorded the task's end, left out; ${outsideWindow} outside the window${unreadable ? `; ${unreadable} messages unreadable` : ""})`);
console.log(`after the recorded end: ${refusedAll - beforeEnd}, in ${new Set(Object.values(tally).flatMap((v) => [...v.sessions])).size} sessions`);
for (const [k, v] of Object.entries(tally).sort((a, b) => b[1].calls - a[1].calls)) console.log(`   ${String(v.calls).padStart(4)} calls, ${String(v.sessions.size).padStart(3)} sessions: ${k}`);
console.log(`tracker_label after the end: ${labelAfterEnd}; would bind: ${labelAfterEndBound}`);

store.close();
const ok = noRow === 0 && unbindable === 0 && labelAfterEndBound > 0;
console.log(`\n${ok ? "GATE PASSED" : "GATE FAILED"}: every tracker_label from the round's own handler, with its round open at the call's time, binds`);
process.exit(ok ? 0 : 1);
