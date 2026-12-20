#!/usr/bin/env node
// Live parity gate for "open the project's chat in under 2 s" (docs/superpowers/specs/2026-12-20-fix-design-open-project-chat.md §5.6). READ-ONLY.
//
// The chat windows' pass reads each window's session record either from opencode's own database in ONE query (`sessionsById`, a worker thread) or, when that
// can't be read, from opencode over HTTP, one request per window. This compares the two sources on the box as it is now:
//   1. every chat window's session (tmux `list-windows`, the windows that carry a session id) is read through both, the HTTP one four at a time, once;
//   2. per session, any difference in parentID, directory, agent, metadata.manta, time.created, time.updated (a `time.updated` difference is re-read once from both: a
//      write that landed between the two reads is a race, not a mismatch);
//   3. per registered project, the chat each source would open (newest first, as the pass sorts), and whether they are the same;
//   4. the time each source took.
// Only reads: tmux list-windows, the opencode database opened read-only, `GET` session reads through the box's own opencode client (its credential is read by that
// client, never printed here), and ~/.manta/knowledge/projects.json. Nothing is written.
//
// Stand-in for "the chat Manta leads": `classify` needs the task list, the routine store and the lead's identity, so the choice here applies ONE rule to both sources'
// records — a top-level, non-internal session (`isMarkedInternal`), newest first, in a folder under one of the project's registered paths. The comparison is of the
// SOURCES (same rule, same windows), which is what could differ; it does not re-test `classify`.
//
//   node scripts/led-chats-parity.mjs        (with the box's Node: /home/dev/manta/runtime/node/bin/node; needs node_modules next to the checkout)
// Exit 0 when there is no mismatch, no unreadable session and every project's choice is identical; 1 otherwise.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { run as tmuxRun } from "../src/server/tmux.mjs";
import { runDbTask, _shutdownOffload } from "../src/server/dbOffload.mjs";
import { readSession } from "../src/server/opencode.mjs";
import { isMarkedInternal } from "../src/server/internalSessionMarker.mjs";

const CAP = 4; // CHAT_WINDOW_READS
const DB_BUDGET_MS = 200;
const ms = (t) => `${Math.round(t)} ms`;
const norm = (v) => (v === undefined || v === "" ? null : v);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

async function listWindows() {
  const FS = "\t";
  const { stdout } = await tmuxRun("tmux", ["list-windows", "-a", "-F", ["#{session_name}", "#{window_index}", "#{@manta-session-id}", "#{@manta-owner}"].join(FS)]);
  return stdout.split("\n").filter(Boolean).map((l) => {
    const [tmuxSession, index, sessionId, owner] = l.split(FS);
    return { tmuxSession, windowIndex: Number(index) || 0, sessionId: (sessionId ?? "").trim(), owner: (owner ?? "").trim() };
  }).filter((w) => w.sessionId);
}

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

const httpRead = async (id) => { const rs = await readSession(id); return rs.state === "found" ? { state: "found", session: rs.session } : { state: rs.state }; };
const fieldsOf = (s) => ({ parentID: norm(s.parentID), directory: norm(s.directory), agent: norm(s.agent), manta: s.metadata?.manta ?? null, created: s.time?.created ?? null, updated: s.time?.updated ?? null });

function diffFields(db, http) {
  const a = fieldsOf(db), b = fieldsOf(http);
  return Object.keys(a).filter((k) => !same(a[k], b[k])).map((k) => ({ field: k, db: a[k], http: b[k] }));
}

function projectsFile() {
  try {
    const raw = JSON.parse(readFileSync(join(homedir(), ".manta", "knowledge", "projects.json"), "utf8")).projects ?? [];
    return (Array.isArray(raw) ? raw : Object.values(raw)).filter((p) => p && typeof p.slug === "string" && Array.isArray(p.paths) && p.paths.length);
  } catch (e) {
    throw new Error(`couldn't read the project registry (${e.message})`);
  }
}
const under = (dir, root) => typeof dir === "string" && (dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep));
const projectOf = (projects, dir) => {
  let best = null, len = -1;
  for (const p of projects) for (const root of p.paths) if (under(dir, root) && root.length > len) { best = p.slug; len = root.length; }
  return best;
};
function chosen(windows, records, projects) {
  const rows = windows.map((w) => ({ ...w, s: records.get(w.sessionId) })).filter((w) => w.s)
    .map((w) => ({ ...w, at: Number(w.s.time?.updated ?? w.s.time?.created) || 0 }))
    .sort((a, b) => b.at - a.at || b.windowIndex - a.windowIndex);
  const out = {};
  for (const w of rows) {
    if (w.s.parentID || isMarkedInternal(w.s)) continue;
    const slug = projectOf(projects, w.s.directory);
    if (slug && !out[slug]) out[slug] = w;
  }
  return out;
}

const lines = [];
const say = (s = "") => { lines.push(s); console.log(s); };

const windows = await listWindows();
const ids = [...new Set(windows.map((w) => w.sessionId))];
const owners = windows.reduce((m, w) => ((m[w.owner || "user"] = (m[w.owner || "user"] ?? 0) + 1), m), {});
say("# Open-project-chat parity gate (DB path vs HTTP path)");
say();
say(`- when: ${new Date().toISOString()}; node ${process.version}`);
say(`- chat windows with a session id: ${windows.length} (${ids.length} distinct sessions); by owner: ${Object.entries(owners).map(([k, v]) => `${k} ${v}`).join(", ")}`);

// 1. the database, one query (a worker thread, the way the box runs it). The first call of a process also starts the worker and opens the database, once: a
// one-id call pays that, so the 186-id query after it is the cost a click pays on a running server. A second call shows the warm time.
let dbRecords, dbStart, dbQuery, dbWarm;
try {
  const t0 = performance.now();
  await runDbTask("sessionsById", { ids: ids.slice(0, 1) }, { timeoutMs: 5_000 });
  dbStart = performance.now() - t0;
  const t1 = performance.now();
  dbRecords = await runDbTask("sessionsById", { ids }, { timeoutMs: 5_000 });
  dbQuery = performance.now() - t1;
  const t2 = performance.now();
  await runDbTask("sessionsById", { ids }, { timeoutMs: 5_000 });
  dbWarm = performance.now() - t2;
} catch (e) {
  say(`- DB read FAILED (${e?.code ?? e?.message ?? e}): the box would use the per-window path`);
  await _shutdownOffload();
  process.exit(1);
}

// 2. HTTP, four at a time, once
const tH = performance.now();
const httpResults = await pool(ids, CAP, async (id) => { try { return await httpRead(id); } catch (e) { return { state: "error", error: String(e?.message ?? e) }; } });
const httpTime = performance.now() - tH;
const http = new Map(ids.map((id, i) => [id, httpResults[i]]));

// 3. per-session comparison
const mismatches = [];
let found = 0, bothAbsent = 0, races = 0, raceSettled = 0;
const unreadable = [];
for (const id of ids) {
  let h = http.get(id);
  let d = dbRecords[id];
  if (h.state === "unknown" || h.state === "error") { unreadable.push({ id, state: h.state, error: h.error }); continue; }
  if (h.state === "missing" && !d) { bothAbsent++; continue; }
  if (h.state === "missing" || !d) { mismatches.push({ id, why: h.state === "missing" ? "absent over HTTP, present in the database" : "present over HTTP, absent from the database" }); continue; }
  found++;
  let diffs = diffFields(d, h.session);
  if (diffs.some((x) => x.field === "updated")) {
    races++;
    try {
      const rereadDb = (await runDbTask("sessionsById", { ids: [id] }, { timeoutMs: 5_000 }))[id];
      const rereadHttp = await httpRead(id);
      if (rereadDb && rereadHttp.state === "found") {
        diffs = diffFields(rereadDb, rereadHttp.session);
        if (!diffs.some((x) => x.field === "updated")) raceSettled++;
        d = rereadDb; h = rereadHttp; dbRecords[id] = rereadDb; http.set(id, rereadHttp);
      }
    } catch (e) {
      diffs.push({ field: "reread", db: null, http: String(e?.message ?? e) });
    }
  }
  if (diffs.length) mismatches.push({ id, diffs });
}

say();
say("## Records");
say();
say(`- sessions found in both: ${found}; absent from both: ${bothAbsent}`);
say(`- unreadable over HTTP (unknown / error; not counted as a mismatch, counted as a failure of the gate): ${unreadable.length}${unreadable.length ? ` — ${unreadable.map((u) => `${u.id} ${u.state}`).join(", ")}` : ""}`);
say(`- \`time.updated\` differed on the first read: ${races}; settled to equal on the re-read: ${raceSettled}`);
say(`- **field mismatches: ${mismatches.length}**`);
for (const m of mismatches.slice(0, 40)) say(`  - ${m.id}: ${m.why ?? m.diffs.map((x) => `${x.field} db=${JSON.stringify(x.db)} http=${JSON.stringify(x.http)}`).join("; ")}`);

// 4. the chosen chat per project from both
const projects = projectsFile();
const dbMap = new Map(Object.entries(dbRecords));
const httpMap = new Map([...http].filter(([, r]) => r.state === "found").map(([id, r]) => [id, r.session]));
const fromDb = chosen(windows, dbMap, projects);
const fromHttp = chosen(windows, httpMap, projects);
const slugs = [...new Set([...Object.keys(fromDb), ...Object.keys(fromHttp)])].sort();
const label = (w) => (w ? `${w.sessionId} (${w.tmuxSession}:${w.windowIndex})` : "none");
const differing = slugs.filter((s) => fromDb[s]?.sessionId !== fromHttp[s]?.sessionId);
say();
say("## Chosen chat per registered project (newest non-internal top-level chat in the project's folders; same rule on both sources)");
say();
say("| project | DB path | HTTP path | same |");
say("|---|---|---|---|");
for (const s of slugs) say(`| ${s} | ${label(fromDb[s])} | ${label(fromHttp[s])} | ${fromDb[s]?.sessionId === fromHttp[s]?.sessionId ? "yes" : "**NO**"} |`);
say();
say(`- projects with a chat: ${slugs.length}; **different choices: ${differing.length}**`);

say();
say("## Timing");
say();
say(`- DB, one query for ${ids.length} ids: **${ms(dbQuery)}** (budget ${DB_BUDGET_MS} ms); the same query again: ${ms(dbWarm)}`);
say(`- DB, one-time cost of the process's first call (starting the worker thread and opening the database; a one-id call): ${ms(dbStart)}`);
say(`- HTTP, ${ids.length} reads, ${CAP} at a time: ${ms(httpTime)}`);

const ok = mismatches.length === 0 && unreadable.length === 0 && differing.length === 0 && dbQuery <= DB_BUDGET_MS;
say();
say(`## Result: ${ok ? "PASS" : "FAIL"}`);
await _shutdownOffload();
process.exit(ok ? 0 : 1);
