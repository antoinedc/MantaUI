// Every statement of the project feed (work:project, work:activity, work:item), by name, so `feedPlans.test.mjs` can run EXPLAIN QUERY PLAN on
// each and fail the build on a table scan of a busy table (spec §8 A9.1, §9).
//
// Load rules every statement here keeps:
//  - it starts from one index: `item_run_live` (the partial index of live runs), `item_run_ended`, `item_run_started`, `item_run_item`,
//    `item_event_kind` (kind, at) for the rare kinds, `item_event_item`, `artifact_project`, `request_project`, `dispatch_state`, a primary key;
//  - it has a LIMIT or a COUNT over a bounded time range (a window of at most 7 days);
//  - the busy event kinds (label-added, work-started, …) are never read by a feed query: only shipped, answered, held, created and state-set.
// Statements that name an index (`INDEXED BY`) do so because without statistics the planner may prefer an index that walks a whole history.
import { LEAD_HOLD_REASONS } from "../tracker/batch.mjs";
import { STANDING_FAILURE } from "./failureRule.mjs";

const list = (values) => values.map((v) => `'${v}'`).join(","); // constants of this repo only, never input

// A hold the user is asked about: not a bookkeeping hold of the box, not one the settle check has yet to look at (`holdIsForUser`, batch.mjs).
const HOLD_FOR_USER = `json_extract(e.data,'$.reason') NOT IN (${list(LEAD_HOLD_REASONS)}) AND json_extract(e.data,'$.settle.pending') IS NULL`;
const ANSWERED_BY_YOU = "json_extract(e.actor,'$.kind')='you'";
// The landing writes `shipped` and `state-set done` back to back; the shipped row says it, so the closing row would be a second line for one thing. A closing
// event with a `shipped` event of its item at most this many sequence numbers before it is that second line (the task panel applies the same rule, `followsShipped`).
export const SHIPPED_ADJACENT_SEQS = 2;
/** Is the event with this `seq` the closing half of a landing: does a shipped event of the same item sit directly before it? (`shippedSeqs`: the item's shipped events' seqs) */
export const followsShipped = (seq, shippedSeqs) => { for (let d = 1; d <= SHIPPED_ADJACENT_SEQS; d++) if (shippedSeqs.has(seq - d)) return true; return false; };
const CLOSED = `json_extract(e.data,'$.state') IN ('done','dropped') AND NOT EXISTS (SELECT 1 FROM item_event s WHERE s.item_id=e.item_id AND s.kind='shipped' AND s.seq<e.seq AND s.seq>=e.seq-${SHIPPED_ADJACENT_SEQS})`;

/** The kinds of item event the task panel's history shows (one `kind IN` over one item's own events). */
export const HISTORY_EVENT_KINDS = Object.freeze(["created", "handler-report", "held", "answered", "state-set", "shipped", "code-version"]);

// The events are read by their own project (`item_event.project_slug`, written with the event and kept for the feed's kinds by `backfillEventProjects`): one
// range of `item_event_feed (project, kind, at)` per kind, never a walk of every project's events. The item is joined only for the rows a page returns.
const EV = "item_event e INDEXED BY item_event_feed";
const EV_FROM = `${EV} JOIN item i ON i.id=e.item_id`;
const evWhere = (kind, extra) => `e.project_slug=? AND e.kind='${kind}' AND e.at>=? AND e.at<=?${extra ? ` AND ${extra}` : ""}`;
const RUN_COLS = "r.job_id AS job_id, r.item_id AS item_id, r.kind AS run_kind, r.agent AS agent, r.agent_name AS agent_name, r.model AS model, r.auto_routed AS auto_routed, r.title AS run_title, r.status AS status, r.end_reason AS end_reason, r.started_at AS started_at, i.number AS number, i.title AS item_title";

export const SQL = Object.freeze({
  // Now and Next
  liveRuns: `SELECT r.job_id AS job_id, r.item_id AS item_id, r.kind AS run_kind, r.agent AS agent, r.agent_name AS agent_name, r.model AS model, r.auto_routed AS auto_routed, r.title AS run_title, r.session_id AS session_id, r.status AS status, r.created_at AS created_at, r.started_at AS started_at, i.number AS number, i.title AS item_title
    FROM item_run r LEFT JOIN item i ON i.id=r.item_id WHERE r.project_slug=? AND r.status IN ('queued','running') ORDER BY r.created_at LIMIT ?`,
  waitingDispatches: `SELECT d.id AS id, d.item_id AS item_id, d.handler AS handler, i.number AS number, i.title AS title, w.kind AS wait_kind, tl.provider AS provider, tl.provider_label AS provider_label, tl.resets_at AS resets_at
    FROM dispatch d INDEXED BY dispatch_state JOIN item i ON i.id=d.item_id LEFT JOIN tracker_wait w ON w.dispatch_id=d.id LEFT JOIN tracker_limit tl ON tl.dispatch_id=d.id
    WHERE d.state='waiting' AND i.project_slug=? AND i.state_category IN ('open','active') ORDER BY d.next_at LIMIT ?`,
  openLabelOf: "SELECT l.name AS name FROM item_label il JOIN label l ON l.id=il.label_id WHERE il.item_id=? AND il.removed_at IS NULL ORDER BY il.added_at DESC LIMIT 1",

  // Earlier: counts by kind since the boundary (each starts from a kind-and-time or project-and-time index), and the items to name
  shippedCount: `SELECT COUNT(*) AS n FROM ${EV} WHERE ${evWhere("shipped")}`,
  shippedNames: `SELECT e.item_id AS item_id, i.number AS number, i.title AS title FROM ${EV_FROM} WHERE ${evWhere("shipped")} ORDER BY e.at DESC, e.seq DESC LIMIT ?`,
  decisionsCount: `SELECT COUNT(*) AS n FROM ${EV} WHERE ${evWhere("answered", ANSWERED_BY_YOU)}`,
  decisionsNames: `SELECT e.item_id AS item_id, i.number AS number, i.title AS title FROM ${EV_FROM} WHERE ${evWhere("answered", ANSWERED_BY_YOU)} ORDER BY e.at DESC, e.seq DESC LIMIT ?`,
  // how many TASKS each kind touched (a task that failed three times is one task): what "and N more" counts
  shippedItems: `SELECT COUNT(DISTINCT e.item_id) AS n FROM ${EV} WHERE ${evWhere("shipped")}`,
  decisionsItems: `SELECT COUNT(DISTINCT e.item_id) AS n FROM ${EV} WHERE ${evWhere("answered", ANSWERED_BY_YOU)}`,
  checksItems: "SELECT COUNT(DISTINCT item_id) AS n FROM item_run INDEXED BY item_run_ended WHERE project_slug=? AND ended_at>=? AND ended_at<=? AND kind='routine' AND status='done'",
  failedItems: "SELECT COUNT(DISTINCT item_id) AS n FROM item_run INDEXED BY item_run_ended WHERE project_slug=? AND ended_at>=? AND ended_at<=? AND status='failed'",
  checksCount: "SELECT COUNT(*) AS n FROM item_run INDEXED BY item_run_ended WHERE project_slug=? AND ended_at>=? AND ended_at<=? AND kind='routine' AND status='done'",
  checksNames: `SELECT r.item_id AS item_id, i.number AS number, i.title AS title FROM item_run r INDEXED BY item_run_ended LEFT JOIN item i ON i.id=r.item_id WHERE r.project_slug=? AND r.ended_at>=? AND r.ended_at<=? AND r.kind='routine' AND r.status='done' ORDER BY r.ended_at DESC LIMIT ?`,
  failedCount: "SELECT COUNT(*) AS n FROM item_run INDEXED BY item_run_ended WHERE project_slug=? AND ended_at>=? AND ended_at<=? AND status='failed'",
  failedNames: `SELECT r.item_id AS item_id, i.number AS number, i.title AS title FROM item_run r INDEXED BY item_run_ended LEFT JOIN item i ON i.id=r.item_id WHERE r.project_slug=? AND r.ended_at>=? AND r.ended_at<=? AND r.status='failed' ORDER BY r.ended_at DESC LIMIT ?`,
  // a failed run counts as "then passed" when a later run of the same item ended done (the status rule's "newer run": created after the failure ended)
  failedThenPassedCount: "SELECT COUNT(*) AS n FROM item_run f INDEXED BY item_run_ended WHERE f.project_slug=? AND f.ended_at>=? AND f.ended_at<=? AND f.status='failed' AND f.item_id IS NOT NULL AND EXISTS (SELECT 1 FROM item_run n WHERE n.item_id=f.item_id AND n.created_at>f.ended_at AND n.status='done')",
  // a failed run counts as "started again" when a later run of the same item is going or queued, or a row of the item waits to launch, and none ended done (the status
  // rule's "picked up": the failure no longer stands, but nothing has passed yet). The same two probes as the status rule's `failed` statement (statusReads.mjs).
  failedRetriedCount: `SELECT COUNT(*) AS n FROM item_run f INDEXED BY item_run_ended WHERE f.project_slug=? AND f.ended_at>=? AND f.ended_at<=? AND f.status='failed' AND f.item_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM item_run n WHERE n.item_id=f.item_id AND n.created_at>f.ended_at AND n.status='done')
    AND (EXISTS (SELECT 1 FROM item_run n WHERE n.item_id=f.item_id AND n.created_at>f.ended_at AND n.status IN ('queued','running'))
      OR EXISTS (SELECT 1 FROM dispatch d WHERE d.item_id=f.item_id AND d.state IN ('waiting','claimed')))`,

  // the actions of a failed run (Run again, Drop): offered only while the failure STANDS (the status rule's own predicate, `failureRule.mjs`), by the run's primary key; Run again only when the run was launched by the
  // tracker (its launch row is the run's `job_id`, ended, and its step is still open: the same test the tracker's `rerun` makes)
  failureStanding: `SELECT 1 AS x FROM item_run r WHERE r.job_id=? AND r.item_id IS NOT NULL AND ${STANDING_FAILURE}`,
  // a run the tracker launched has a launch row whose job is the run's; a task a conversation handed over has none
  failureLaunchRow: "SELECT 1 AS x FROM dispatch WHERE job_id=?",
  // a task moved to another project since the run: its runs keep the project they ran in, the item has the new one
  failureMoved: "SELECT 1 AS x FROM item_run r JOIN item i ON i.id=r.item_id WHERE r.job_id=? AND r.project_slug<>i.project_slug",
  // the standing failures no tracker launched and no move took elsewhere, newest first: what the box judges for Resume in the background (`handedActions.mjs`); `?` = the failure window's start
  handedCandidates: `SELECT r.job_id AS job_id, r.project_slug AS project FROM item_run r INDEXED BY item_run_ended_at WHERE ${STANDING_FAILURE}
    AND NOT EXISTS (SELECT 1 FROM dispatch d WHERE d.job_id=r.job_id) AND EXISTS (SELECT 1 FROM item i WHERE i.id=r.item_id AND i.project_slug=r.project_slug) ORDER BY r.ended_at DESC LIMIT 50`,
  failureRerunnable: "SELECT 1 AS x FROM dispatch d WHERE d.job_id=? AND d.state='ended' AND d.handler<>'manta' AND EXISTS (SELECT 1 FROM item_label il WHERE il.item_id=d.item_id AND il.label_id=d.label_id AND il.round=d.round AND il.removed_at IS NULL)",

  // the task panel
  itemById: "SELECT * FROM item WHERE id=?",
  itemByNumber: "SELECT * FROM item WHERE project_slug=? AND number=?",
  itemRuns: "SELECT job_id, session_id, kind AS run_kind, agent, agent_name, model, auto_routed, title, status, created_at, started_at, ended_at, end_reason, result_text FROM item_run WHERE item_id=? ORDER BY created_at DESC LIMIT ?",
  itemEvents: `SELECT seq, kind, actor, data, at FROM item_event INDEXED BY item_event_item WHERE item_id=? AND kind IN (${list(HISTORY_EVENT_KINDS)}) ORDER BY seq DESC LIMIT ?`,
  itemWaiting: "SELECT d.id AS id, w.kind AS wait_kind FROM dispatch d LEFT JOIN tracker_wait w ON w.dispatch_id=d.id WHERE d.item_id=? AND d.state='waiting' LIMIT 5",
  itemRequest: "SELECT q.id AS id, q.source_session AS session, q.source_span AS span FROM item_link l JOIN request q ON q.id=l.ref WHERE l.item_id=? AND l.kind='request' ORDER BY q.created_at LIMIT 1",
});

// ---- the activity merge: one bounded, ordered statement per source -------------------------------------------------------------------------------------
// Total order of the merged feed: newest first by (at, rank, key). Every source returns its own rows in (at DESC, key DESC) from one index, and the
// keyset cursor `<at>:<tag><key>` names the last row returned, so a page is a range of each source and nothing is skipped or repeated.

/**
 * @typedef {{ name: string, tag: string, rank: number, numeric: boolean, atCol: string, keyCol: string, cols: string, from: string, where: string,
 *   params: (project: string, from: number, until: number) => any[] }} Source
 */
const event = (name, kind, extra) => ({
  name, tag: "e", rank: 5, numeric: true, atCol: "e.at", keyCol: "e.seq",
  cols: "e.seq AS key, e.at AS at, e.item_id AS item_id, e.data AS data, i.number AS number, i.title AS title",
  from: EV_FROM, countFrom: EV, where: evWhere(kind, extra), params: (project, from, until) => [project, from, until],
});
const byProject = (cols, from, where) => ({ cols, from, where, params: (project, from, until) => [project, from, until] });

/** @type {Source[]} (the in-memory capability source, rank 0 tag `c`, is merged in code) */
export const SOURCES = Object.freeze([
  { ...event("shipped", "shipped") },
  { ...event("answered", "answered", ANSWERED_BY_YOU) },
  { ...event("asked", "held", HOLD_FOR_USER) },
  { ...event("created", "created") },
  { ...event("closed", "state-set", CLOSED) },
  { name: "runStarted", tag: "s", rank: 4, numeric: true, atCol: "r.started_at", keyCol: "r.rowid",
    ...byProject(`r.rowid AS key, r.started_at AS at, ${RUN_COLS}`, "item_run r INDEXED BY item_run_started LEFT JOIN item i ON i.id=r.item_id", "r.project_slug=? AND r.started_at>=? AND r.started_at<=?") },
  { name: "runEnded", tag: "x", rank: 3, numeric: true, atCol: "r.ended_at", keyCol: "r.rowid",
    ...byProject(`r.rowid AS key, r.ended_at AS at, ${RUN_COLS}`, "item_run r INDEXED BY item_run_ended LEFT JOIN item i ON i.id=r.item_id", "r.project_slug=? AND r.ended_at>=? AND r.ended_at<=?") },
  { name: "artifact", tag: "a", rank: 2, numeric: false, atCol: "a.created_at", keyCol: "a.id",
    ...byProject("a.id AS key, a.created_at AS at, a.item_id AS item_id, a.title AS art_title, a.agent AS agent, a.agent_name AS agent_name, a.model AS model, i.number AS number, i.title AS item_title",
      "artifact a INDEXED BY artifact_project LEFT JOIN item i ON i.id=a.item_id", "a.project_slug=? AND a.created_at>=? AND a.created_at<=? AND a.superseded_by IS NULL") },
  { name: "request", tag: "q", rank: 1, numeric: true, atCol: "q.created_at", keyCol: "q.rowid",
    ...byProject("q.rowid AS key, q.created_at AS at, q.id AS request_id, q.title AS title", "request q INDEXED BY request_project", "q.project_slug=? AND q.created_at>=? AND q.created_at<=?") },
]);
export const CAPABILITY = Object.freeze({ tag: "c", rank: 0, numeric: false });
export const TAGS = Object.freeze({ ...Object.fromEntries(SOURCES.map((s) => [s.tag, s.rank])), c: CAPABILITY.rank });

/** How a source's rows relate to the cursor row: `none` (first page), `above` (higher rank: ties already returned), `below` (lower rank: ties come after), `same` (compare keys). */
export function relationOf(rank, cursor) {
  if (!cursor) return "none";
  if (rank === TAGS[cursor.tag]) return "same";
  return rank > TAGS[cursor.tag] ? "above" : "below";
}

/** The page statement of one source for one cursor relation; params: `source.params(project, from, until)`, then the cursor's (`cursorParams`), then the limit. */
export function pageSql(source, relation) {
  const cursor = relation === "above" ? ` AND ${source.atCol}<?` : relation === "below" ? ` AND ${source.atCol}<=?` : relation === "same" ? ` AND (${source.atCol}<? OR (${source.atCol}=? AND ${source.keyCol}<?))` : "";
  return `SELECT ${source.cols} FROM ${source.from} WHERE ${source.where}${cursor} ORDER BY ${source.atCol} DESC, ${source.keyCol} DESC LIMIT ?`;
}
export const cursorParams = (relation, cursor, numeric) => (relation === "none" ? [] : relation === "same" ? [cursor.at, cursor.at, numeric ? Number(cursor.key) : cursor.key] : [cursor.at]);
export const countSql = (source) => `SELECT COUNT(*) AS n FROM ${source.countFrom ?? source.from} WHERE ${source.where}`;

/** Every activity statement in every shape it can take, by name (`feedPlans.test.mjs` plans them all). */
export function activityStatements() {
  const out = {};
  for (const s of SOURCES) {
    out[`${s.name}:count`] = countSql(s);
    for (const relation of ["none", "above", "below", "same"]) out[`${s.name}:${relation}`] = pageSql(s, relation);
  }
  return out;
}
