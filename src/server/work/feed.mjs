// The project feed (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §3, §3.4): what the project Overview and the task panel read.
//
//   project(input)  → work:project   Earlier (a summary built from counts, never a model), Now, Next (queued, waits, scheduled: never an item with no step)
//   activity(input) → work:activity  a keyset page of the merged feed, newest first, a window of at most 7 days
//   item(input)     → work:item      the task panel: header, now/result, history, artifacts, runs
//
// Everything reads the request store through its indexes (feedSql.mjs); nothing here opens the job store, the routines file, the opencode database or
// a transcript. The few facts that live only in memory elsewhere come in through seams: the activity line of a running job (`liveLine`), the project's
// routines (`scheduled`, cached 60 s), each agent's configured model (`agentModels`, cached 60 s), the capability jobs (`capabilityJobs`), the last-looked mark
// (`lastLooked`) and the status block (`statusBlock`). Every read is cached until the store changes (`versionOf`) and for at most a minute.
import { holdIsForUser } from "../tracker/batch.mjs";
import { AGENT_PACKAGE_PREFIX } from "../../shared/subagentSync.mjs";
import { WorkError, SLUG_RE } from "./statusRpc.mjs";
import { SQL, SOURCES, CAPABILITY, TAGS, relationOf, pageSql, cursorParams, countSql, followsShipped } from "./feedSql.mjs";
import { FAILED_WINDOW_MS } from "./failureRule.mjs";

const DAY = 86_400_000;
export const ACTIVITY_WINDOW_MS = 7 * DAY;
export const EARLIER_DEFAULT_MS = DAY;
export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 100;
export const NOW_MAX = 12;
export const NEXT_MAX = 12;
export const NAMES_MAX = 4;
export const HISTORY_MAX = 50;
export const ITEM_RUNS_MAX = 20;
export const ITEM_ARTIFACTS_MAX = 10;
export const CACHE_MS = 60_000;
export const CACHE_ENTRIES = 64;
const LIVE_RUNS_MAX = 200;
const WAITING_MAX = 500;
const NAMES_FETCH = 200;
const TEXT_MAX = 140;
const RESULT_TEXT_MAX = 300;
const CURSOR_RE = /^(\d{1,16}):([a-z])([\w.:-]{1,100})$/;
const KIND_ORDER = Object.freeze(["shipped", "checks", "decisions", "failed"]); // the template's order; also the tie-break of "the largest kind"

export { WorkError };
const bad = (message) => new WorkError("invalid_input", message, 400);

const parse = (s) => { try { return JSON.parse(s) ?? {}; } catch { return {}; } };
const oneLine = (text, max) => { const t = String(text ?? "").replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
/** An object without its undefined / null optional fields. */
/** How long a failed run went, for a failure that says "ran out of time after 4 h": null unless both times are known and in order. */
const durationOf = (startedAt, endedAt) => (startedAt != null && endedAt != null && endedAt >= startedAt ? endedAt - startedAt : null);
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));
/** A run's status as a person reads it: a lost run (the box lost its record) is shown as stopped. */
const statusOf = (s) => (s === "done" || s === "failed" ? s : "stopped");
/** History: `true` when the run's launch named no model (a column set at launch), else absent: a model the caller named, or one nobody recorded, says nothing. */
const autoOf = (r) => (r.auto_routed === 1 ? true : null);

function createMemo({ versionOf, now, ttl = CACHE_MS, max = CACHE_ENTRIES }) {
  const entries = new Map();
  return function memo(project, key, fn) {
    const v = versionOf(project);
    const hit = entries.get(key);
    if (hit && hit.v === v && now() - hit.at < ttl) { entries.delete(key); entries.set(key, hit); return hit.value; }
    entries.delete(key);
    const value = fn();
    const entry = { v, at: now(), value };
    entries.set(key, entry);
    if (value && typeof value.then === "function") value.catch(() => { if (entries.get(key) === entry) entries.delete(key); }); // a failure is not cached
    while (entries.size > max) entries.delete(entries.keys().next().value);
    return value;
  };
}

/** A value read through an async seam, refreshed at most once per `ttl` (concurrent readers share the one read; a failed read is not kept). */
function cached(read, { now, ttl = CACHE_MS }) {
  let entry = null;
  return () => {
    if (entry && now() - entry.at < ttl) return entry.value;
    const mine = { at: now(), value: Promise.resolve().then(read) };
    entry = mine;
    mine.value.catch(() => { if (entry === mine) entry = null; });
    return mine.value;
  };
}

/**
 * @param {object} deps
 * @param {{ get: Function, all: Function }} deps.handle  the request store's `trackerHandle()`
 * @param {(project: string) => number} deps.versionOf    changes when the project's data changes (W3's per-project hook, `versions.of`)
 * @param {{ ofItem: (itemId: string, limit?: number) => object[] }} [deps.artifacts]  the artifact book (the task panel's artifacts)
 * @param {(project: string) => number|null} [deps.lastLooked]  the project's last-looked mark (W3's `project_mark`); null = never
 * @param {(project: string) => Promise<{status: object, facts: object}|null>|{status: object, facts: object}|null} [deps.statusBlock]  W3's status rule
 * @param {(jobId: string) => string|null} [deps.liveLine]  the activity line of a running job, from memory
 * @param {() => Promise<Array<{project: string, id: string, name: string, nextAt: number|null}>>} [deps.scheduled]  every project's routines with their next run
 * @param {() => Promise<Record<string, string|null>>} [deps.agentModels]  agent slug → its configured `provider/model`
 * @param {(q: {project: string, from: number, until: number}) => Array<{id: string, at: number, title: string, status?: string}>} [deps.capabilityJobs]
 * @param {{ nowRows: (project: string) => object[], byItem: (itemId: string) => object|null }|null} [deps.recovery]  failure recovery, when it is on: recovering tasks are under Now,
 *   and no failure offers actions (its question's answers replace them)
 * @param {{ offered: (jobId: string) => Promise<{ resume: boolean, rerun: boolean }> }|null} [deps.handed]  what can be done about a failed run no tracker launched (a task a conversation handed over); null: Drop only
 */
export function createWorkFeed({ handle, versionOf, artifacts = null, lastLooked = () => null, statusBlock = null, liveLine = () => null, scheduled = async () => [],
  agentModels = async () => ({}), capabilityJobs = null, handed = null, recovery = null, now = Date.now }) {
  const memo = createMemo({ versionOf, now });
  const scheduledList = cached(() => scheduled(), { now });
  const modelsBySlug = cached(() => agentModels(), { now });
  const slugOf = (input) => {
    const p = input?.project;
    if (typeof p !== "string" || !SLUG_RE.test(p)) throw bad("Pass a project");
    return p;
  };

  // ---- Now and Next ----------------------------------------------------------------------------------------------------------------------------------
  const stepOf = (itemId) => (itemId ? handle.get(SQL.openLabelOf, itemId)?.name ?? null : null);

  /** One row per item: a second run on the same item adds to `runs`. The run that has been going longest speaks for the row. */
  function nowRows(running) {
    const byItem = new Map();
    for (const r of running) {
      const key = r.item_id ?? `job:${r.job_id}`;
      const group = byItem.get(key);
      if (group) group.push(r); else byItem.set(key, [r]);
    }
    return [...byItem.values()]
      .map((runs) => { const first = [...runs].sort((a, b) => (a.started_at ?? a.created_at) - (b.started_at ?? b.created_at))[0]; return { first, runs: runs.length }; })
      .sort((a, b) => (a.first.started_at ?? a.first.created_at) - (b.first.started_at ?? b.first.created_at))
      .slice(0, NOW_MAX)
      .map(({ first: r, runs }) => ({
        itemId: r.item_id, number: r.number ?? null, title: r.item_title ?? r.run_title, runs,
        agent: r.agent ?? null, agentName: r.agent_name ?? null, model: r.model ?? null, ...(autoOf(r) ? { auto: true } : {}), // the model that ran, once known; null = not known yet; `auto`: its launch named none (history)
        startedAt: r.started_at ?? r.created_at, line: null, step: stepOf(r.item_id), jobId: r.job_id, sessionId: r.session_id ?? null,
      }));
  }
  const withLines = (rows) => rows.map((r) => ({ ...r, line: r.recovery ? null : liveLine(r.jobId) ?? null }));

  const WAIT_KIND = Object.freeze({ limit: "plan", budget: "budget", slots: "slots" });
  /**
   * Queued, waits, scheduled, in that order (§3.2), at most 12. An item with a run going is never queued or waiting here (its next step starts when this one ends), and one with a run queued is listed once, by that run,
   * and an item with no step label and nothing scheduled to launch it is not here at all: it stays readable through `work:activity` and `work:item`.
   * `queuedFor` says what a queued row waits for: a free `slot` (its run is made and the box has no room) or the tracker's `start` (its step will be launched).
   * A wait row is this project's own count of tasks (`scope: "project"`): never a box-wide number.
   */
  async function nextRows(slug, liveRows) {
    const models = await modelsBySlug();
    // a run's `agent` is the opencode agent key ("agent-dev") when it was launched, the slug ("dev") when it was backfilled from a dispatch: the model is by slug
    const slugOfAgent = (agent) => (agent?.startsWith(AGENT_PACKAGE_PREFIX) ? agent.slice(AGENT_PACKAGE_PREFIX.length) : agent);
    const modelOf = (agent, requested) => requested ?? (agent ? models[slugOfAgent(agent)] ?? null : null);
    const running = new Set(liveRows.filter((x) => x.status === "running" && x.item_id).map((x) => x.item_id));
    const live = new Set(liveRows.filter((x) => x.item_id).map((x) => x.item_id)); // a run going or queued speaks for its item
    const queued = [];
    const queuedItems = new Set();
    for (const r of liveRows.filter((x) => x.status === "queued" && !running.has(x.item_id))) {
      queued.push({ kind: "queued", queuedFor: "slot", itemId: r.item_id, number: r.number ?? null, title: r.item_title ?? r.run_title, agent: r.agent ?? null, model: modelOf(r.agent, r.model) });
      if (r.item_id) queuedItems.add(r.item_id);
    }
    const waits = new Map();
    for (const d of handle.all(SQL.waitingDispatches, slug, WAITING_MAX)) {
      if (live.has(d.item_id)) continue;
      const kind = WAIT_KIND[d.wait_kind];
      if (kind) { // held by a plan limit, the background budget or a full box: counted in one row, not listed task by task
        const provider = kind === "plan" ? d.provider_label ?? d.provider ?? null : null;
        const key = `${kind}:${provider ?? ""}`;
        const w = waits.get(key) ?? { provider, count: 0, at: null, waitKind: kind };
        w.count += 1;
        if (kind === "plan" && d.resets_at != null) w.at = w.at == null ? d.resets_at : Math.min(w.at, d.resets_at);
        waits.set(key, w);
      } else if (!queuedItems.has(d.item_id)) {
        queuedItems.add(d.item_id);
        queued.push({ kind: "queued", queuedFor: "start", itemId: d.item_id, number: d.number, title: d.title, agent: d.handler ?? null, model: modelOf(d.handler, null) });
      }
    }
    const routines = (await scheduledList()).filter((r) => r.project === slug && r.nextAt != null).sort((a, b) => a.nextAt - b.nextAt)
      .map((r) => ({ kind: "scheduled", title: r.name, at: r.nextAt }));
    // a wait is facts only (what, which plan, how many, until when): the client words it; it has no title of its own
    const waitRows = [...waits.values()].map((w) => ({ kind: "wait", waitKind: w.waitKind, scope: "project", project: slug, title: null, ...(w.provider ? { provider: w.provider } : {}), count: w.count, ...(w.at != null ? { at: w.at } : {}) }));
    return [...queued, ...waitRows, ...routines].slice(0, NEXT_MAX);
  }

  // ---- Earlier ---------------------------------------------------------------------------------------------------------------------------------------
  /** The boundary: the last look, at most 7 days back; without one, the last 24 hours (§3.3). */
  const earlierSince = (t, lastLookedAt) => Math.max(lastLookedAt ?? t - EARLIER_DEFAULT_MS, t - ACTIVITY_WINDOW_MS);

  function earlierOf(slug, since, t) {
    const n = (sql, ...args) => Number(handle.get(sql, ...args)?.n ?? 0);
    const raw = {
      shipped: n(SQL.shippedCount, slug, since, t),
      checks: n(SQL.checksCount, slug, since, t),
      decisions: n(SQL.decisionsCount, slug, since, t),
      failed: n(SQL.failedCount, slug, since, t),
    };
    const counts = { ...Object.fromEntries(Object.entries(raw).filter(([, v]) => v > 0)) }; // a kind with nothing in it is absent
    if (raw.failed > 0) {
      const passed = n(SQL.failedThenPassedCount, slug, since, t); if (passed > 0) counts.failedThenPassed = passed;
      const again = n(SQL.failedRetriedCount, slug, since, t); if (again > 0) counts.failedRetried = again;
    }
    const total = SOURCES.reduce((sum, s) => sum + n(countSql(s), ...s.params(slug, since, t)), 0) + (capabilityJobs ? capabilityJobs({ project: slug, from: since, until: t }).length : 0);
    if (total === 0) return null; // nothing since the last look: the row isn't drawn
    // with recovery on no screen names failures: the line names the largest other group
    const largest = KIND_ORDER.filter((k) => raw[k] > 0 && !(recovery && k === "failed")).sort((a, b) => raw[b] - raw[a])[0] ?? null;
    let names = null;
    if (largest) {
      const [namesSql, itemsSql] = largest === "shipped" ? [SQL.shippedNames, SQL.shippedItems] : largest === "decisions" ? [SQL.decisionsNames, SQL.decisionsItems] : largest === "checks" ? [SQL.checksNames, SQL.checksItems] : [SQL.failedNames, SQL.failedItems];
      const rows = handle.all(namesSql, slug, since, t, NAMES_FETCH);
      const seen = new Set();
      const items = [];
      for (const r of rows) {
        if (!r.item_id || seen.has(r.item_id)) continue;
        seen.add(r.item_id);
        items.push({ itemId: r.item_id, number: r.number, title: r.title });
        if (items.length === NAMES_MAX) break;
      }
      // "and N more" counts tasks, never events or runs: a task that failed three times is one task
      const tasks = n(itemsSql, slug, since, t);
      names = { kind: largest, items, more: Math.max(0, tasks - items.length) };
    }
    return { since, counts, names, total };
  }

  // ---- the actions of a failure that stands ----------------------------------------------------------------------------------------------------------
  /**
   * What the person can do about a failed run whose failure still stands; null for any other run. A task the tracker launched: `run-again` where it can launch it again, else `drop`.
   * A task a conversation handed over (no launch row): `resume` where its session and working folder are still there, `run-again` where the brief it started from is kept, and `drop`.
   */
  async function actionsOf(jobId, t) {
    if (recovery || !jobId || !handle.get(SQL.failureStanding, jobId, t - FAILED_WINDOW_MS)) return null;
    if (handle.get(SQL.failureRerunnable, jobId)) return ["run-again", "drop"];
    if (!handed || handle.get(SQL.failureLaunchRow, jobId) || handle.get(SQL.failureMoved, jobId)) return ["drop"]; // (a task moved to another project was run as another project's: nothing is started again for it from here)
    const offer = await handed.offered(jobId);
    return [...(offer.resume ? ["resume"] : []), ...(offer.rerun ? ["run-again"] : []), "drop"];
  }

  // ---- work:project -------------------------------------------------------------------------------------------------------------------------------------
  async function buildProject(slug) {
    const t = now();
    const lastLookedAt = lastLooked(slug) ?? null;
    const liveRows = handle.all(SQL.liveRuns, slug, LIVE_RUNS_MAX);
    const nowList = [...nowRows(liveRows.filter((r) => r.status === "running")), ...(recovery?.nowRows(slug) ?? [])];
    const out = {
      project: slug, version: versionOf(slug),
      status: null, facts: null,
      lastLookedAt,
      earlier: earlierOf(slug, earlierSince(t, lastLookedAt), t),
      now: nowList,
      next: await nextRows(slug, liveRows),
    };
    const block = statusBlock ? await statusBlock(slug) : null;
    if (block) { out.status = block.status ?? null; out.facts = block.facts ?? null; }
    return out;
  }
  async function project(input) {
    const slug = slugOf(input);
    const base = await memo(slug, `project:${slug}`, () => buildProject(slug));
    return { ...base, now: withLines(base.now) }; // the line moves every few seconds, with no store write: it is read from memory on every call
  }

  // ---- work:activity ------------------------------------------------------------------------------------------------------------------------------------
  const finite = (v, name) => { if (v == null) return null; if (!Number.isFinite(v) || v < 0) throw bad(`${name} must be a time in milliseconds`); return Math.floor(v); };
  function parseActivity(input, t) {
    const slug = slugOf(input);
    const limit = input.limit == null ? PAGE_DEFAULT : input.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) throw bad(`limit must be a whole number from 1 to ${PAGE_MAX}`);
    let cursor = null;
    if (input.cursor != null) {
      const m = typeof input.cursor === "string" ? CURSOR_RE.exec(input.cursor) : null;
      if (!m || !(m[2] in TAGS)) throw bad("Invalid cursor");
      cursor = { at: Number(m[1]), tag: m[2], key: m[3] };
    }
    let until = Math.min(finite(input.before, "before") ?? t, t);
    if (cursor) until = Math.min(until, cursor.at);
    const from = Math.max(finite(input.after, "after") ?? 0, until - ACTIVITY_WINDOW_MS); // a window is at most 7 days
    return { slug, limit, cursor, from, until, ask: { after: finite(input.after, "after"), before: finite(input.before, "before") } };
  }

  const rowOf = {
    shipped: (r) => ({ kind: "shipped", itemId: r.item_id, number: r.number, title: r.title }),
    answered: (r) => { const d = parse(r.data); return compact({ kind: "answered", itemId: r.item_id, number: r.number, title: r.title, text: d.answer || d.choice ? oneLine(d.answer ?? d.choice, TEXT_MAX) : null }); },
    asked: (r) => compact({ kind: "asked", itemId: r.item_id, number: r.number, title: r.title, text: parse(r.data).text ? oneLine(parse(r.data).text, TEXT_MAX) : null }),
    created: (r) => ({ kind: "created", itemId: r.item_id, number: r.number, title: r.title }),
    closed: (r) => { const d = parse(r.data); return compact({ kind: "closed", itemId: r.item_id, number: r.number, title: r.title, status: d.state === "done" ? "done" : "stopped", text: d.reason ? oneLine(d.reason, TEXT_MAX) : null }); },
    runStarted: (r) => compact({ kind: "run-started", runKind: r.run_kind, jobId: r.job_id, itemId: r.item_id, number: r.number, title: r.item_title ?? r.run_title, agent: r.agent, agentName: r.agent_name, model: r.model, auto: autoOf(r) }),
    runEnded: (r) => compact({ kind: "run-ended", runKind: r.run_kind, jobId: r.job_id, itemId: r.item_id, number: r.number, title: r.item_title ?? r.run_title, agent: r.agent, agentName: r.agent_name, model: r.model, auto: autoOf(r), status: statusOf(r.status), text: r.end_reason ? oneLine(r.end_reason, TEXT_MAX) : null, durationMs: r.status === "failed" ? durationOf(r.started_at, r.at) : null }),
    artifact: (r) => compact({ kind: "artifact", itemId: r.item_id, number: r.number, title: r.art_title, artifactId: r.key, agent: r.agent, agentName: r.agent_name, model: r.model }),
    request: (r) => ({ kind: "request", requestId: r.request_id, title: r.title }),
  };
  const compareKeys = (numeric, a, b) => (numeric ? Number(a) - Number(b) : a < b ? -1 : a > b ? 1 : 0);
  /** Newest first: by time, then source rank, then key (the order the cursor names). */
  const newest = (a, b) => b.at - a.at || b.rank - a.rank || compareKeys(a.numeric, b.key, a.key);

  async function buildActivity({ slug, limit, cursor, from, until }) {
    if (from > until) return { rows: [], nextCursor: null };
    const candidates = [];
    for (const s of SOURCES) {
      const relation = relationOf(s.rank, cursor);
      const args = [...s.params(slug, from, until), ...cursorParams(relation, cursor, s.numeric), limit + 1];
      for (const r of handle.all(pageSql(s, relation), ...args)) candidates.push({ at: r.at, rank: s.rank, key: r.key, tag: s.tag, numeric: s.numeric, source: s.name, raw: r });
    }
    if (capabilityJobs) {
      for (const c of capabilityJobs({ project: slug, from, until })) {
        const after = !cursor || c.at < cursor.at || (c.at === cursor.at && (CAPABILITY.rank < TAGS[cursor.tag] || (CAPABILITY.rank === TAGS[cursor.tag] && String(c.id) < cursor.key)));
        if (c.at >= from && c.at <= until && after) candidates.push({ at: c.at, rank: CAPABILITY.rank, key: String(c.id), tag: CAPABILITY.tag, numeric: false, row: compact({ at: c.at, kind: "check", title: c.title, status: c.status ? statusOf(c.status) : null }) });
      }
    }
    candidates.sort(newest);
    const page = candidates.slice(0, limit);
    const last = page.at(-1);
    const t = now();
    const withActions = async (r) => { const actions = r.kind === "run-ended" && r.status === "failed" ? await actionsOf(r.jobId, t) : null; return actions ? { ...r, actions } : r; };
    return { rows: await Promise.all(page.map((c) => withActions(c.row ?? { at: c.at, ...rowOf[c.source](c.raw) }))), nextCursor: candidates.length > limit && last ? `${last.at}:${last.tag}${last.key}` : null };
  }
  async function activity(input) {
    const f = parseActivity(input && typeof input === "object" ? input : {}, now());
    // keyed by what was ASKED, not by the clock: an open-ended first page ("up to now") is one entry however often it is read, so it never crowds the project and
    // panel entries out of the cache. (`before` absent means now; the entry lives until the version moves or a minute has passed.)
    return memo(f.slug, `activity:${JSON.stringify([f.slug, f.limit, f.cursor, f.ask.after, f.ask.before])}`, () => buildActivity(f));
  }

  // ---- work:item ----------------------------------------------------------------------------------------------------------------------------------------
  function itemRowOf(input) {
    const ref = input?.item;
    if (typeof ref === "string" && /^itm_[\w-]{1,80}$/.test(ref)) {
      const row = handle.get(SQL.itemById, ref);
      if (row && (input.project == null || row.project_slug === input.project)) return row;
      throw new WorkError("not_found", "Task not found", 404);
    }
    const number = typeof ref === "number" ? ref : typeof ref === "string" && /^#?\d{1,9}$/.test(ref) ? Number(ref.replace("#", "")) : NaN;
    if (!Number.isInteger(number) || number < 1) throw bad("Pass a task: its id, or its number with the project");
    const slug = slugOf(input);
    const row = handle.get(SQL.itemByNumber, slug, number);
    if (!row) throw new WorkError("not_found", "Task not found", 404);
    return row;
  }

  function startedFromOf(itemId) {
    const q = handle.get(SQL.itemRequest, itemId);
    if (!q) return null;
    const messageId = parse(q.span).userMessageId;
    return typeof messageId === "string" ? { requestId: q.id, sessionId: q.session, messageId } : null;
  }

  /** The task's newest ended run: when and how it ended and what it said, whole (a check for secrets has to come before any cut). */
  function endOf(runs, events) {
    const run = runs.filter((r) => r.ended_at != null).sort((a, b) => b.ended_at - a.ended_at)[0];
    if (!run) return null;
    const report = events.find((e) => e.kind === "handler-report" && e.at >= (run.started_at ?? run.created_at));
    return { run, report, text: run.result_text ?? report?.data.note ?? run.end_reason ?? null };
  }
  const itemEventsOf = (itemId) => handle.all(SQL.itemEvents, itemId, HISTORY_MAX * 2).map((e) => ({ ...e, actor: parse(e.actor), data: parse(e.data) }));

  function taskResult(input) {
    const row = itemRowOf(input && typeof input === "object" ? input : {});
    const end = endOf(handle.all(SQL.itemRuns, row.id, ITEM_RUNS_MAX), itemEventsOf(row.id));
    return end ? { status: statusOf(end.run.status), at: end.run.ended_at, text: end.text } : null;
  }

  async function buildItem(row) {
    const runs = handle.all(SQL.itemRuns, row.id, ITEM_RUNS_MAX);
    const held = row.held ? parse(row.held) : null;
    const waiting = handle.all(SQL.itemWaiting, row.id).some((d) => WAIT_KIND[d.wait_kind]);
    const running = runs.some((r) => r.status === "running");
    const closed = row.state_category === "done" || row.state_category === "dropped";
    const pill = closed ? "done" : held && holdIsForUser(held) ? "needs-you" : running ? "running" : runs.some((r) => r.status === "queued") || waiting ? "waiting" : "next";

    const events = itemEventsOf(row.id);
    const history = [];
    for (const r of runs) {
      const who = { agent: r.agent, agentName: r.agent_name, model: r.model, auto: autoOf(r) };
      if (r.started_at != null) history.push(compact({ at: r.started_at, kind: "run-started", ...who, text: oneLine(r.title, TEXT_MAX) }));
      if (r.ended_at != null) history.push(compact({ at: r.ended_at, kind: "run-ended", ...who, status: statusOf(r.status), text: r.end_reason ? oneLine(r.end_reason, TEXT_MAX) : null, durationMs: r.status === "failed" ? durationOf(r.started_at, r.ended_at) : null }));
    }
    const shippedSeqs = new Set(events.filter((e) => e.kind === "shipped").map((e) => e.seq));
    for (const e of events) {
      const d = e.data;
      const text = (s) => (s ? oneLine(s, TEXT_MAX) : null);
      if (e.kind === "created") history.push({ at: e.at, kind: "created" });
      else if (e.kind === "handler-report") history.push(compact({ at: e.at, kind: "report", text: text(d.note) }));
      else if (e.kind === "held" && holdIsForUser(d)) history.push(compact({ at: e.at, kind: "asked", text: text(d.text) }));
      else if (e.kind === "answered" && e.actor.kind === "you") history.push(compact({ at: e.at, kind: "answered", text: text(d.answer ?? d.choice) }));
      else if (e.kind === "state-set" && (d.state === "done" || d.state === "dropped") && !followsShipped(e.seq, shippedSeqs)) history.push(compact({ at: e.at, kind: "closed", status: d.state === "done" ? "done" : "stopped", text: text(d.reason) }));
      else if (e.kind === "shipped") history.push({ at: e.at, kind: "shipped" });
      else if (e.kind === "code-version") history.push({ at: e.at, kind: "version" });
    }
    history.sort((a, b) => b.at - a.at);

    const liveRuns = runs.filter((r) => r.status === "running").map((r) => ({ ...r, item_id: row.id, number: row.number, item_title: row.title, run_title: r.title, session_id: r.session_id }));
    const end = endOf(runs, events);
    let result = null;
    if (end) {
      const { run: ended, report, text } = end;
      // a failure that has no report of its own: the run's end reason, raw, for the client to put in plain words (`workWords.failureReason`)
      const reason = !report?.data.note && ended.status === "failed" && ended.end_reason ? { endReason: oneLine(ended.end_reason, TEXT_MAX), durationMs: durationOf(ended.started_at, ended.ended_at) } : {};
      result = compact({ status: statusOf(ended.status), at: ended.ended_at, text: text ? oneLine(text, RESULT_TEXT_MAX) : null, ...reason });
    }
    // the newest run failed and its failure still stands: what the panel offers (the reason is raw, the client words it)
    const newest = runs[0];
    const failure = newest?.status === "failed" ? await actionsOf(newest.job_id, now()) : null;
    const recovering = recovery?.byItem(row.id) ?? null;
    return compact({
      recovery: recovering,
      // the project the task is in: the phone's failed-task alert opens its page
      project: row.project_slug || null,
      item: compact({ id: row.id, number: row.number, title: row.title, state: row.state_category, priority: row.priority, held: held ? compact({ reason: held.reason, text: held.text ? oneLine(held.text, 300) : null, since: held.since }) : null }),
      header: compact({ pill: recovering && recovering.state !== "asking" ? "running" : pill, startedFrom: startedFromOf(row.id) }),
      now: liveRuns.length ? nowRows(liveRuns)[0] : null,
      result,
      failure: failure ? compact({ actions: failure, model: newest.model, endReason: newest.end_reason ? oneLine(newest.end_reason, TEXT_MAX) : null, durationMs: durationOf(newest.started_at, newest.ended_at), at: newest.ended_at }) : null,
      history: history.slice(0, HISTORY_MAX),
      artifacts: artifacts ? artifacts.ofItem(row.id, ITEM_ARTIFACTS_MAX) : [],
      runs: runs.map((r) => ({ jobId: r.job_id, sessionId: r.session_id ?? null, status: r.status, live: r.status === "running" })),
    });
  }
  async function item(input) {
    const row = itemRowOf(input && typeof input === "object" ? input : {});
    const base = await memo(row.project_slug, `item:${row.id}`, () => buildItem(row));
    return base.now ? { ...base, now: withLines([base.now])[0] } : base;
  }

  return { project, activity, item, taskResult };
}
