// The database-worker side of the sandbox time report (spec 2026-12-28-sandbox-time-report.md, §1, §4): reads the coordinator's store
// (read-only, `openStoreReader(path, { abandoned: true })`) and keeps a small summary per task in a file, so only what changed is read
// again. The file holds no title and no command text. Run through `runDbTask(…, { store: "only" })`, never on the main thread.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { slicesOf, splitOf, stepsOf } from "./slices.mjs";

/** Goes up when a label or time rule changes: the file is then built again. */
export const VERSION = 1;
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

const NOT_SANDBOX = new Set(["local", "byo"]); // this box, and the user's own servers

/** The workers whose records count → their provider id. A provider added later counts with no change here. */
function sandboxWorkers(db) {
  const rows = db.prepare("SELECT id, json_extract(data, '$.link.kind') AS kind FROM main.worker").all();
  return new Map(rows.filter((r) => r.kind && !NOT_SANDBOX.has(r.kind)).map((r) => [r.id, r.kind.replace(/-task$/, "")]));
}

/** The tasks of the store: job id → its conversations, oldest first. A task is a job: a run key without its attempt. */
function jobsOf(db, only, until = Infinity) {
  const rows = db
    .prepare(`SELECT c.id, c.run_key AS runKey, c.parent, c.project_id AS project, c.title, c.time_created AS created, c.time_updated AS updated
      FROM main.conv c JOIN temp.shown s ON s.conv_id = c.id WHERE c.run_key IS NOT NULL ${only === undefined ? "" : "AND c.run_key >= ? AND c.run_key < ?"}
      ORDER BY c.time_created, c.rowid`)
    .all(...(only === undefined ? [] : [`${only}:`, `${only};`])); // (";" is the character after ":")
  const jobs = new Map();
  for (const r of rows) {
    if (r.created > until) continue;
    const id = r.runKey.slice(0, r.runKey.lastIndexOf(":"));
    if (!jobs.has(id)) jobs.set(id, []);
    jobs.get(id).push(r);
  }
  return jobs;
}

/** The jobs with a run that isn't over. */
function liveJobs(db) {
  const rows = db.prepare("SELECT key FROM main.run WHERE status <> 'terminal'").all();
  return new Set(rows.map((r) => r.key.slice(0, r.key.lastIndexOf(":"))));
}

// Only what the time rules use is taken out of a record: no output, no error text.
const FIELDS = (from) => `json_extract(${from}, '$.type') AS type, json_extract(${from}, '$.name') AS name,
  json_extract(${from}, '$.state.input.command') AS command, json_extract(${from}, '$.time.created') AS created,
  json_extract(${from}, '$.time.ran') AS ran, json_extract(${from}, '$.time.streamed') AS streamed,
  json_extract(${from}, '$.time.completed') AS completed`;
const RECORDS = `SELECT p.writer_worker AS writer, m.type AS message, p.ordinal,
    ${FIELDS("p.payload")},
    coalesce(json_extract(p.payload, '$.state.metadata.shellID'), json_extract(p.payload, '$.metadata.shellID')) AS shellID,
    CASE WHEN p.ordinal = 0 AND json_type(p.payload, '$.content') = 'array' THEN json_extract(p.payload, '$.content') END AS content
  FROM main.part p JOIN main.message m ON m.conv_id = p.conv_id AND m.message_id = p.message_id
  WHERE p.conv_id = ? AND m.type IN ('assistant', 'synthetic') AND json_valid(p.payload)
  ORDER BY m.seq, p.ordinal`;

/** A tool call written inside its message's first part, as the columns of RECORDS. */
const inline = (t) => ({
  type: t.type, name: t.name, command: t.state?.input?.command, created: t.time?.created, ran: t.time?.ran,
  completed: t.time?.completed, shellID: t.state?.metadata?.shellID,
});

/** One conversation's records, for the time rules, and the provider of the sandbox that wrote them (null: none did). */
function recordsOf(statement, convId, workers) {
  const records = [];
  let provider = null;
  for (const row of statement.all(convId)) {
    const writer = workers.get(row.writer);
    const items = row.message === "synthetic" ? [{ ...row, type: "synthetic" }] : row.ordinal === 0 ? [{ ...row, type: "assistant" }, ...(row.content ? JSON.parse(row.content).map(inline) : [])] : [row];
    for (const item of items) {
      if (item.type === "synthetic") {
        if (item.shellID) records.push({ type: "synthetic", shellID: item.shellID, created: item.created }); // (only an end)
        continue;
      }
      if (!writer || (item.type !== "assistant" && item.type !== "tool")) continue;
      provider = writer;
      const at = (v) => v ?? undefined;
      records.push({ type: item.type, name: item.name, command: at(item.command), shellID: at(item.shellID), created: at(item.created), ran: at(item.ran), streamed: at(item.streamed), completed: at(item.completed) });
    }
  }
  return { records, provider };
}

function readSummary(file) {
  if (file) {
    try {
      const kept = JSON.parse(readFileSync(file, "utf8"));
      if (kept?.v === VERSION && kept.tasks && kept.names) return kept;
    } catch (e) {
      if (e?.code !== "ENOENT") console.warn("[sandboxTime] the summary file can't be read: it is built again");
    }
  }
  return { v: VERSION, names: {}, tasks: {} };
}

function writeSummary(file, summary) {
  writeFileSync(`${file}.tmp`, JSON.stringify(summary), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/** The task's entry, read from the store. `spent()`: the time for this call is used up; null then. */
function readTask(statement, convs, workers, { now, live, until, spent }) {
  const records = [];
  let provider = null;
  for (const conv of convs) {
    if (spent()) return null;
    const read = recordsOf(statement, conv.id, workers);
    records.push(...read.records);
    provider = read.provider ?? provider;
  }
  const { slices, now: running } = slicesOf(records, { now, live, until });
  const counted = slices.length ? { from: slices[0].from, to: slices.at(-1).to } : { from: null, to: null };
  return { entry: { sig: sigOf(convs), live, ...counted, provider, ms: splitOf(slices) }, running };
}

const sigOf = (convs) => `${convs.length}:${Math.max(...convs.map((c) => c.updated))}`;

/**
 * Bring the summary up to date and answer with every task in it. `names`: the projects' names as the registry has them now (slug → name);
 * the file keeps the last one of each. `budgetMs`: what isn't read in it waits for the next call (`reading`); one task is always read.
 * `keepMs: null` and `file: null`: every task, nothing written (the real-data check). `until`: as the store stood then.
 * → `{ reading, older, tasks: [{ id, title, project, name, provider, from, ms, rev, running, now }] }`.
 */
export function sandboxTimeSummary(db, { file, now, names = {}, budgetMs = 8_000, keepMs = KEEP_MS, until }) {
  const deadline = Date.now() + budgetMs;
  const kept = readSummary(file);
  const workers = sandboxWorkers(db);
  const live = until === undefined ? liveJobs(db) : new Set();
  const statement = db.prepare(RECORDS);
  const all = [...jobsOf(db, undefined, until)];
  const cutoff = keepMs === null ? -Infinity : now - keepMs;
  const jobs = all.filter(([, convs]) => convs[0].created >= cutoff).sort((a, b) => b[1][0].created - a[1][0].created);
  const next = { v: VERSION, names: { ...kept.names, ...names }, tasks: {} };
  const running = new Map();
  let reading = false;
  let fresh = 0;
  let changed = false;
  for (const [id, convs] of jobs) {
    const old = kept.tasks[id];
    const current = old && old.sig === sigOf(convs) && !old.live && !live.has(id);
    if (current) {
      next.tasks[id] = old;
      continue;
    }
    // (read as of `until`, a task still running today counts up to then)
    const isLive = until === undefined ? live.has(id) : true;
    const missing = !old || old.sig !== sigOf(convs);
    const spent = () => Date.now() >= deadline && !(missing && fresh === 0);
    const read = readTask(statement, convs, workers, { now, live: isLive, until, spent });
    if (!read) {
      if (old) next.tasks[id] = old;
      reading ||= missing;
      continue;
    }
    if (missing) fresh++;
    changed = true;
    next.tasks[id] = read.entry;
    if (read.running) running.set(id, read.running);
  }
  changed ||= Object.keys(kept.tasks).length !== Object.keys(next.tasks).length || JSON.stringify(kept.names) !== JSON.stringify(next.names);
  if (file && changed) writeSummary(file, next);

  const tasks = [];
  for (const [id, convs] of jobs) {
    const entry = next.tasks[id];
    if (!entry?.provider) continue; // nothing of it was written in a sandbox
    const newest = convs.findLast((c) => c.parent === null) ?? convs.at(-1);
    tasks.push({
      id,
      title: newest.title ?? "",
      project: newest.project ?? "",
      name: next.names[newest.project] ?? String(newest.project ?? "").replace(/-[0-9a-f]{10}$/, ""),
      provider: entry.provider,
      from: entry.from ?? convs[0].created,
      ms: entry.ms,
      rev: entry.sig,
      running: live.has(id),
      now: running.get(id),
    });
  }
  // is there a sandbox task older than what is kept?
  const wrote = db.prepare("SELECT writer_worker AS writer FROM main.part WHERE conv_id = ? LIMIT 1");
  const older = all.some(([, convs]) => convs[0].created < cutoff && convs.some((c) => workers.has(wrote.get(c.id)?.writer)));
  return { reading, older, tasks };
}

/** One task step by step → `{ from, to, steps }`; null: there is no such task. */
export function sandboxTimeSteps(db, { id, now, keepMs = KEEP_MS }) {
  const convs = jobsOf(db, id).get(id);
  if (!convs || convs[0].created < now - keepMs) return null;
  const workers = sandboxWorkers(db);
  const statement = db.prepare(RECORDS);
  const records = [];
  let provider = null;
  for (const conv of convs) {
    const read = recordsOf(statement, conv.id, workers);
    records.push(...read.records);
    provider = read.provider ?? provider;
  }
  if (!provider) return null;
  const { slices } = slicesOf(records, { now, live: liveJobs(db).has(id) });
  return { from: slices[0]?.from ?? convs[0].created, to: slices.at(-1)?.to ?? convs[0].created, steps: stepsOf(slices) };
}
