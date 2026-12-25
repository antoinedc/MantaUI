// Has the work an item was filed for finished? (#464)
//
// An item the box filed for a launch is that task, so it closes by facts: its newest run ended done, nothing is open or running on it, and what
// EVERY run left is known and is either nothing or commits (which the caller then asks to be on the default branch). Unknown is never "nothing":
// a row with no commit means nothing only when the task's request record says the work ended and names no commit and no uncommitted change.
// Synchronous reads only, so the closing transaction can ask again.

export const SQL = Object.freeze({
  runs: "SELECT job_id, kind, status, code_version, directory, branch, ended_at FROM item_run WHERE item_id=? ORDER BY created_at, rowid",
  mergedInto: "SELECT id FROM item WHERE project_slug=? AND state_category='dropped' AND merged_into=?",
  versions: "SELECT data FROM item_event INDEXED BY item_event_item_kind WHERE item_id=? AND kind='code-version' ORDER BY seq",
  records: "SELECT kind, json_extract(data,'$.payload.endedBlocked') AS blocked FROM evidence WHERE source_key IN (?,?,?)",
  touched: "SELECT 1 AS x FROM item_event INDEXED BY item_event_item_kind WHERE item_id=? AND kind IN ('state-set','commented') AND at>=? AND json_extract(actor,'$.kind')<>'system' LIMIT 1",
  openLabels: "SELECT label_id FROM item_label WHERE item_id=? AND removed_at IS NULL",
  launch: "SELECT 1 AS x FROM dispatch WHERE item_id=? AND state IN ('waiting','claimed','launched') LIMIT 1",
});

/** Why an item stays open: the words the coverage check counts by. */
export const WHY = Object.freeze({
  ROUTINE: "routine", HELD: "held", STEP: "step open", RUNNING: "running or waiting to launch", FAILED: "failed or stopped", TOUCHED: "touched since",
  CARD: "open question card", NO_CARDS: "question cards unreadable", UNCOMMITTED: "uncommitted", UNKNOWN: "unknown", BLOCKED: "needs a decision", UNLANDED: "commits not landed",
});

/** The box filed it for a launch (a routine's item is one too: `judge` leaves those). */
export const isLaunchItem = (i) => i.filer_kind === "box" && i.filer_id === "launch";

/** What the request record keeps about one task. */
const recordKeys = (jobId) => [`work-ended:${jobId}`, `code-version:${jobId}`, `ended-uncommitted:${jobId}`];

const parsed = (text) => JSON.parse(text);

export function createFinishedRule({ get, all }) {
  const isRoutine = (i) => all(SQL.runs, i.id).some((r) => r.kind === "routine");

  /**
   * `cards`: the question cards still open (`{ itemId, jobId, rootJobId, project, numbers }`), null when they can't be read. `mantaOnly`: the labels only
   * Manta handles: one asks someone to act on the landing, so it doesn't count as an open step of work that left commits.
   * → `{ why, versions? }`: `why` null closes the item, once every version is on the default branch.
   */
  function judge(i, { cards, mantaOnly }) {
    const runs = all(SQL.runs, i.id);
    if (runs.some((r) => r.kind === "routine")) return { why: WHY.ROUTINE };
    if (!runs.length) return { why: WHY.UNKNOWN };
    if (i.held) return { why: WHY.HELD };
    // the items merged into this one are the same work: what their runs left is part of it
    const ids = [i.id];
    for (let n = 0; n < ids.length; n++) for (const m of all(SQL.mergedInto, i.project_slug, ids[n])) if (!ids.includes(m.id)) ids.push(m.id);
    const allRuns = [...runs, ...ids.slice(1).flatMap((id) => all(SQL.runs, id))];
    const events = ids.flatMap((id) => all(SQL.versions, id).map((r) => parsed(r.data))).filter((v) => v.commitSha);
    const versions = new Map(events.map((v) => [v.commitSha, { commitSha: v.commitSha, branch: v.branch ?? null, directory: v.directory ?? null }]));
    let uncommitted = false;
    let unknown = false;
    for (const r of allRuns) {
      // A task the tracker started has no request record. Once the item has a code version, those are what such tasks left (as the landed rule reads it).
      if (r.kind === "tracker" && events.length) continue;
      if (r.code_version) versions.set(r.code_version, { commitSha: r.code_version, branch: r.branch ?? null, directory: r.directory ?? null });
      const left = new Set(all(SQL.records, ...recordKeys(r.job_id)).map((e) => e.kind));
      const committed = !!r.code_version || events.some((v) => v.jobId === r.job_id);
      if (left.has("ended-uncommitted")) uncommitted = true;
      // A task the tracker started has no request record: its commit is the fact. Any other run needs the record, or nobody knows what was left uncommitted.
      else if (!left.has("work-ended") && !(committed && r.kind === "tracker")) unknown = true;
      else if (left.has("code-version") && !committed) unknown = true;
    }
    const stays = (why) => ({ why, versions: [...versions.values()] });
    const steps = all(SQL.openLabels, i.id).filter((l) => !(versions.size && mantaOnly.includes(l.label_id)));
    if (steps.length) return stays(WHY.STEP);
    if (get(SQL.launch, i.id) || allRuns.some((r) => r.status === "queued" || r.status === "running")) return stays(WHY.RUNNING);
    const newest = runs.at(-1);
    if (newest.status === "lost") return stays(WHY.UNKNOWN);
    if (newest.status !== "done") return stays(WHY.FAILED);
    if (all(SQL.records, ...recordKeys(newest.job_id)).some((e) => e.blocked)) return stays(WHY.BLOCKED);
    if (get(SQL.touched, i.id, newest.ended_at)) return stays(WHY.TOUCHED);
    if (!cards) return stays(WHY.NO_CARDS);
    const jobs = new Set(allRuns.map((r) => r.job_id));
    if (cards.some((c) => ids.includes(c.itemId) || jobs.has(c.jobId) || jobs.has(c.rootJobId) || (c.project === i.project_slug && c.numbers?.includes(i.number)))) return stays(WHY.CARD);
    if (uncommitted) return stays(WHY.UNCOMMITTED);
    if (unknown) return stays(WHY.UNKNOWN);
    return stays(null);
  }

  return { judge, isRoutine };
}
