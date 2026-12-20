// Every run of a project belongs to an item (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §1).
//
// The delegate engine calls `bindRun` at every place a record is made, after the record is saved and before the first network call. The
// binder applies one deterministic resolution order (no model, never the launching message) and commits the run's row, its link, its
// events and the item's state in ONE transaction of the request store. Nothing here ever blocks a launch: a failure is the caller's to
// mark `itemPending`, and the sweep binds it later.
//
// Load rule: every statement below starts from an index and is bounded (a primary key, a unique key, `item_run_item`, `item_run_branch`,
// `item_run_session`, the partial `item_run_live`). `SQL` lists them all so the query-plan test covers exactly what runs.
import { jobModelOf } from "../jobModel.mjs";

export const SQL = Object.freeze({
  dispatchOfJob: "SELECT item_id FROM dispatch WHERE job_id=?",
  runOfJob: "SELECT * FROM item_run WHERE job_id=?",
  runItemOfSession: "SELECT item_id FROM item_run WHERE session_id=? AND item_id IS NOT NULL LIMIT 1",
  codeVersionRunItem: "SELECT r.item_id AS item_id FROM evidence ev JOIN attempt a ON a.id=ev.attempt_id JOIN operation o ON o.id=a.operation_id JOIN item_run r ON r.job_id=o.job_id WHERE ev.id=? AND ev.kind='code-version' AND r.item_id IS NOT NULL LIMIT 1",
  runItemOfBranch: "SELECT item_id FROM item_run WHERE project_slug=? AND branch=? AND item_id IS NOT NULL ORDER BY rowid DESC LIMIT 1",
  itemByDedupe: "SELECT * FROM item WHERE COALESCE(project_slug,'')=COALESCE(?,'') AND dedupe_key=? AND state_category IN ('open','active')",
  insertRun: "INSERT OR IGNORE INTO item_run(job_id,item_id,project_slug,kind,how,continues,agent,agent_name,model,title,branch,from_branch,directory,session_id,parent_session_id,routine_id,run_id,status,created_at,started_at,auto_routed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  linkJob: "INSERT OR IGNORE INTO item_link(item_id,kind,ref) VALUES (?,'job',?)",
  linkRequest: "INSERT OR IGNORE INTO item_link(item_id,kind,ref) VALUES (?,'request',?)",
  activate: "UPDATE item SET state_category='active' WHERE id=? AND state_category='open'",
  seenAgain: "UPDATE item SET seen_again=seen_again+1 WHERE id=?",
  refreshRun: "UPDATE item_run SET status=?, started_at=COALESCE(started_at,?), model=COALESCE(?,model), session_id=COALESCE(?,session_id), branch=COALESCE(?,branch) WHERE job_id=? AND status IN ('queued','running')",
  // the model a live run first turns out to run on (the activity poller stamps it on the record once the child has answered): only a row that has none yet
  learnModel: "UPDATE item_run SET model=? WHERE job_id=? AND model IS NULL AND status IN ('queued','running')",
  // a row the sweep marked lost only because its record was gone, for a record that is live again (a rolled-back launch the same id retried; a crash between the rollback and the unbind)
  reviveRun: "UPDATE item_run SET status=?, ended_at=NULL, end_reason=NULL, started_at=COALESCE(started_at,?), model=COALESCE(?,model), session_id=COALESCE(?,session_id), branch=COALESCE(?,branch) WHERE job_id=? AND status='lost' AND end_reason='record-gone'",
  // a launch the box took back (rolled back, cancelled while queued) was never a run: only a live row goes
  deleteLiveRun: "DELETE FROM item_run WHERE job_id=? AND status IN ('queued','running')",
  unlinkJob: "DELETE FROM item_link WHERE item_id=? AND kind='job' AND ref=?",
  endRun: "UPDATE item_run SET status=?, ended_at=?, end_reason=?, model=COALESCE(?,model), code_version=? WHERE job_id=? AND status IN ('queued','running')",
  liveRuns: "SELECT job_id, status, project_slug, model FROM item_run WHERE status IN ('queued','running')",
  liveRunOnItem: "SELECT 1 AS x FROM item_run WHERE item_id=? AND status IN ('queued','running') LIMIT 1",
  openLabelOnItem: "SELECT 1 AS x FROM item_label WHERE item_id=? AND removed_at IS NULL LIMIT 1",
  waitingDispatchOnItem: "SELECT 1 AS x FROM dispatch WHERE item_id=? AND state IN ('waiting','claimed') LIMIT 1",
  setOpen: "UPDATE item SET state_category='open' WHERE id=? AND state_category='active'",
  itemById: "SELECT * FROM item WHERE id=?",
  endedRunsWithCommits: "SELECT job_id, session_id, branch, code_version, directory, ended_at, agent, agent_name FROM item_run WHERE ended_at>=? AND branch IS NOT NULL AND code_version IS NOT NULL ORDER BY ended_at DESC LIMIT 200",
  metaOf: "SELECT value FROM work_meta WHERE key=?",
  setMeta: "INSERT OR REPLACE INTO work_meta(key,value,at) VALUES (?,?,?)",
});

/** Statements that read a whole table by design, once, at boot (the backfill). They are not part of the query-plan check. */
export const BACKFILL_SQL = Object.freeze({
  dispatches: "SELECT job_id, item_id, state, handler, next_at FROM dispatch WHERE state IN ('launched','ended')",
  jobLinks: "SELECT item_id, ref AS job_id FROM item_link WHERE kind='job'",
  itemEvents: "SELECT kind, data, at FROM item_event WHERE item_id=? AND kind IN ('work-started','work-ended') ORDER BY seq",
  insertRun: "INSERT OR IGNORE INTO item_run(job_id,item_id,project_slug,kind,how,agent,agent_name,model,title,branch,directory,session_id,parent_session_id,routine_id,run_id,status,created_at,started_at,ended_at,end_reason) VALUES (?,?,?,?,'backfill',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
});

/** The one-time repair of what the first backfill wrote (tracker #149): whole-table reads of the run table, once at boot, like the backfill's own. */
export const REPAIR_SQL = Object.freeze({
  phantoms: "SELECT job_id, item_id FROM item_run WHERE how='backfill' AND status='lost' AND started_at IS NULL AND ended_at IS NULL",
  deletePhantom: "DELETE FROM item_run WHERE job_id=? AND how='backfill' AND status='lost' AND started_at IS NULL AND ended_at IS NULL",
  lostGone: "SELECT job_id, item_id FROM item_run WHERE status='lost' AND end_reason='record-gone'",
  endLost: "UPDATE item_run SET status=?, ended_at=?, end_reason=NULL WHERE job_id=? AND status='lost' AND end_reason='record-gone'",
});

export const BACKFILL_MARKER = "item_run_backfill";
export const REPAIR_MARKER = "item_run_repair_1";
export const PENDING_LOG_AFTER_MS = 10 * 60_000;
const SWEEP_BIND_MAX = 20;
const ACTOR = Object.freeze({ kind: "system", id: "runs" });
const LAUNCH_ACTOR = Object.freeze({ kind: "system", id: "launch" });
const ENDED = new Set(["done", "failed", "stopped"]);

const oneLine = (text, max) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** What a record's status is as a run's: queued stays queued; running and paused (a parked run is not over) are running; the rest end. */
const liveStatusOf = (job) => (job?.status === "queued" ? "queued" : "running");

/**
 * Did Auto choose this run's model? `1`: the launch named none (a hint is only a suggestion), so the box's routing or its default decided; `0`: the caller named it;
 * `null`: a record that isn't a delegate launch says nothing. (A named model is `requestedModel`, set only by a caller that named one.)
 */
const autoRoutedOf = (job) => (job?.origin !== "delegate" ? null : typeof job.requestedModel === "string" && job.requestedModel.includes("/") ? 0 : 1);

/**
 * The record a request-bound launch saves before it has a session, a worktree or a title: `request-reserved` and `running`. (A queued launch of
 * a request keeps `request-reserved` too, but it is a real run waiting for a slot.)
 */
const isReservation = (job) => job?.launchState === "request-reserved" && job.status !== "queued";

/** Is this the record of a delegate job the box owns (the only kind that is a run)? Adopted sessions and observed ones are not. */
const isDelegateRun = (job) => job?.origin === "delegate" && (job.completionOwner ?? "manta") === "manta" && !job.architect;

/**
 * @param {object} deps
 * @param {object} deps.seam the tracker engine's `workSeam` (its row, event and filing helpers over the request store's connection)
 * @param {(directory: string) => Promise<{slug?: string}|null>} deps.identify the project a folder belongs to (the registry)
 * @param {(directory: string) => Promise<string|null>} [deps.branchOf] the branch checked out in a folder (one cheap git call); null for a detached HEAD, no repository
 * @param {(directory: string, branch: string) => Promise<boolean>} [deps.isDefaultBranch] is it the repository's default branch (the expensive git read: asked only when an earlier run has that branch)
 */
export function createRunBinder({ seam, identify = async () => null, branchOf = async () => null, isDefaultBranch = async () => false, now = Date.now, log = console } = {}) {
  if (!seam?.tx) throw new Error("createRunBinder: the tracker's workSeam is required");
  const { get, all, run } = seam;

  /** The project a run belongs to, from the facts on its record; null for work in no project (Manta's own folders, a plain folder). */
  async function projectOf(job) {
    const known = job.tracker?.project ?? job.projectKey ?? job.project?.slug;
    if (typeof known === "string" && known) return known;
    if (!job.parentDirectory) return null;
    return (await identify(job.parentDirectory))?.slug ?? null;
  }

  const itemOfJob = (jobId) => get(SQL.runOfJob, jobId)?.item_id ?? null;

  /** R0–R4 (reads only): `{ project, itemId, how, kind }`, `{ project, file, how:"filed", kind }` or `{ skip }`. */
  async function plan(job, ctx) {
    const adopted = ctx.adopted === true;
    if (job.origin === "observed" || (!adopted && !isDelegateRun(job))) return { skip: "not-a-run" };
    const project = await projectOf(job);
    if (!project) return { skip: "no-project" };
    const kind = job.routine ? "routine" : "task";
    const dispatch = get(SQL.dispatchOfJob, job.id);
    if (dispatch) return { project, itemId: dispatch.item_id, how: "dispatch", kind: "tracker" };
    const hit = (itemId, how) => ({ project, itemId, how, kind });
    // R1: the item the launch names (a routine's own item too)
    const ref = typeof ctx.named?.item === "string" ? ctx.named.item.trim() : "";
    if (ref) {
      const row = seam.itemNamed(project, ref);
      if (row) return hit(row.id, "named");
      log.warn?.(`[work] ${job.id} names item ${ref}, which isn't in ${project}; the box picks the item`);
    }
    if (!job.routine) {
      // R2: the run it continues (an adopted session: the run whose session started it)
      const prior = job.continues ? itemOfJob(job.continues) : null;
      if (prior) return hit(prior, "continues");
      const parent = adopted && job.sessionParentID ? get(SQL.runItemOfSession, job.sessionParentID)?.item_id : null;
      if (parent) return hit(parent, "continues");
      // an adopted session with no run behind it is opencode's own subagent or command, not a launch: it gets no item of its own
      if (adopted) return { skip: "not-a-run" };
      // R3a: the code version it starts from was recorded by another run
      for (const evidenceId of (job.requestTracking?.inputEvidenceIds ?? []).slice(0, 10)) {
        const versioned = get(SQL.codeVersionRunItem, evidenceId)?.item_id;
        if (versioned) return hit(versioned, "code-version");
      }
    }
    // R3b: the branch of the folder it starts from belongs to an earlier run (a lead chat sitting in a finished task's worktree)
    // (the database answers first: git is asked for the default branch only when an earlier run really has this branch)
    let fromBranch = null;
    if (!job.routine && job.parentDirectory) {
      fromBranch = (await branchOf(job.parentDirectory)) ?? null;
      const same = fromBranch ? get(SQL.runItemOfBranch, project, fromBranch)?.item_id : null;
      if (same && !(await isDefaultBranch(job.parentDirectory, fromBranch))) return { ...hit(same, "branch"), fromBranch };
    }
    // R4: file one from the run's own title
    // Only a title the launch gave names the work. A first sentence of the prompt, a name slug or no title at all ("Untitled task", "you-are-…")
    // says nothing about it, so two such launches are never taken for one piece of work: each gets its own item.
    const given = job.titleSource === "given";
    const title = oneLine(job.title || job.name, 120) || "Untitled task";
    const who = job.agentName || (typeof job.agent === "string" ? job.agent.replace(/^agent[-:]/, "") : "") || "agent";
    const file = job.routine
      ? { title: oneLine(job.title || job.name, 120) || "Routine run", key: `routine:${job.routine.routineId}`, why: `Filed for a routine run (${who})` }
      : { title, key: given ? `run:${seam.normalise(title)}`.slice(0, 200) : `run:${job.id}`, why: `Filed for a task started without an item (${who})` };
    return { project, file, how: "filed", kind, fromBranch };
  }

  /** The `item_run` values of a record that starts now. */
  function runValues(job, p, itemId) {
    const status = liveStatusOf(job);
    return [job.id, itemId, p.project, p.kind, p.how, job.continues ?? null, job.agent ?? null, job.agentName ?? null, jobModelOf(job), oneLine(job.title || job.name, 200) || "Untitled task",
      job.branch ?? null, p.fromBranch ?? null, job.parentDirectory ?? null, job.childSessionID ?? null, job.parentSessionID ?? null, job.routine?.routineId ?? null, job.routine?.runId ?? null,
      status, Number(job.createdAt) || now(), status === "running" ? Number(job.startedAt) || now() : null, autoRoutedOf(job)];
  }

  /** The commit (one transaction): file or reuse the item, the run's row and link, the request link, open → active, `work-started`. */
  function commit(job, p) {
    const requestId = job.requestTracking?.request?.requestId;
    return seam.tx(() => {
      let itemId = p.itemId;
      if (p.file) {
        const existing = get(SQL.itemByDedupe, p.project, p.file.key);
        if (existing) {
          itemId = existing.id;
          run(SQL.seenAgain, itemId);
          seam.event(itemId, "seen-again", LAUNCH_ACTOR, { title: p.file.title });
        } else {
          const filed = seam.insertItem({ project: p.project, title: p.file.title, why: p.file.why, filerKind: "box", filerId: "launch", key: p.file.key, suggested: { labels: [], priority: null } });
          itemId = filed.id;
          seam.event(itemId, "created", LAUNCH_ACTOR, { title: filed.title, why: filed.why, suggested: { labels: [], priority: null }, parent: null, notBefore: null });
        }
      }
      const inserted = run(SQL.insertRun, ...runValues(job, p, itemId));
      if (Number(inserted.changes) === 0) return { fresh: false, itemId };
      run(SQL.linkJob, itemId, job.id);
      if (requestId) run(SQL.linkRequest, itemId, requestId);
      run(SQL.activate, itemId);
      // (`handoff`: the tracker keeps its own queued launches of an item apart from a task a chat or routine started on it while that runs)
      if (p.how !== "dispatch") seam.event(itemId, "work-started", ACTOR, { jobId: job.id, agent: job.agent ?? null, model: jobModelOf(job), how: p.how, handoff: true, ...(requestId ? { requestId } : {}) });
      return { fresh: true, itemId };
    }, { projects: [p.project] });
  }

  const stampOf = (itemId, how) => {
    const row = get(SQL.itemById, itemId);
    return { id: itemId, number: row.number, project: row.project_slug, how };
  };

  /**
   * Binds a record that was just made (or is starting, resuming or being retried) to its item.
   * `ctx`: `named` (`{ item }`, what this launch names), `adopted` (an adopted session: only R2 applies).
   * Returns `{ item: {id, number, project, how} }`, or `{ skip }` for work that is not a run of a project. Throws when the store can't be used:
   * the caller marks the record pending and the sweep binds it later.
   */
  async function bindRun(job, ctx = {}) {
    // a request's reservation only holds the launch's ids until the real launch is made: it is no run, and the launch binds its own record
    if (isReservation(job)) return { skip: "not-started" };
    const row = get(SQL.runOfJob, job.id);
    if (row?.item_id) {
      // already bound (a queued run that starts, a resume, a second call): only its facts move
      const status = liveStatusOf(job);
      const startedAt = status === "running" ? Number(job.startedAt) || now() : null;
      seam.tx(() => {
        // (a row lost only because its record was gone, for a record that is live again: the run is real after all; an ended or otherwise lost row is history)
        if (row.status === "lost" && row.end_reason === "record-gone" && !ENDED.has(job.status)) {
          const revived = run(SQL.reviveRun, status, startedAt, jobModelOf(job), job.childSessionID ?? null, job.branch ?? null, job.id);
          if (Number(revived.changes) > 0) run(SQL.activate, row.item_id);
        } else run(SQL.refreshRun, status, startedAt, jobModelOf(job), job.childSessionID ?? null, job.branch ?? null, job.id);
      }, { projects: [row.project_slug] });
      return { item: stampOf(row.item_id, row.how) };
    }
    const p = await plan(job, ctx);
    if (p.skip) return { skip: p.skip };
    if (p.file) {
      try { await seam.ensureProject(p.project); } catch (e) { log.warn?.(`[work] couldn't set up the tracker for ${p.project}: ${e?.message ?? e}`); }
    }
    const done = commit(job, p);
    const how = done.fresh ? p.how : get(SQL.runOfJob, job.id)?.how ?? p.how;
    return { item: stampOf(done.itemId, how) };
  }

  /** R6, inside a transaction: an item a run made active goes back to open when nothing is left that keeps it going. */
  function settleItem(itemId) {
    const item = seam.itemRow(itemId);
    if (!item || item.state_category !== "active") return;
    if (get(SQL.liveRunOnItem, itemId) || get(SQL.openLabelOnItem, itemId) || get(SQL.waitingDispatchOnItem, itemId)) return;
    run(SQL.setOpen, itemId);
    seam.event(itemId, "state-set", ACTOR, { state: "open", reason: "nothing running" });
  }

  /** A run ended: its row says how, `work-ended` is written for runs the tracker doesn't already record, and R6 applies. Idempotent. */
  function runEnded(job) {
    if (!ENDED.has(job?.status)) return { ended: false };
    const row = get(SQL.runOfJob, job.id);
    if (!row || !(row.status === "queued" || row.status === "running")) return { ended: false };
    const model = jobModelOf(job);
    const moved = job.endHead && job.endHead !== job.baseSha ? job.endHead : null;
    return seam.tx(() => {
      const changed = run(SQL.endRun, job.status, Number(job.finishedAt) || now(), oneLine(job.endReason || job.error || "", 160) || null, model, moved, job.id);
      if (Number(changed.changes) === 0) return { ended: false };
      if (row.item_id) {
        if (row.kind !== "tracker") seam.event(row.item_id, "work-ended", ACTOR, { jobId: job.id, status: job.status, agent: row.agent, model: model ?? row.model });
        settleItem(row.item_id);
      }
      return { ended: true };
    }, { projects: [row.project_slug] });
  }

  /**
   * The 60 s sweep over the job store's records: live rows whose record is over (or gone) are settled, and records that never got an item
   * (a store that was down, a restart between the save and the bind) are bound. Returns the stamps to write on the records.
   */
  async function sweep(records) {
    const byId = new Map(records.map((j) => [j.id, j]));
    const stamps = [];
    for (const live of all(SQL.liveRuns)) {
      const job = byId.get(live.job_id);
      if (!job) { settleGone(live.job_id); continue; }
      if (ENDED.has(job.status)) { runEnded(job); continue; }
      if (liveStatusOf(job) !== live.status) seam.tx(() => run(SQL.refreshRun, liveStatusOf(job), Number(job.startedAt) || now(), jobModelOf(job), job.childSessionID ?? null, job.branch ?? null, job.id), { projects: [live.project_slug] });
      else if (live.model == null && jobModelOf(job)) seam.tx(() => run(SQL.learnModel, jobModelOf(job), job.id), { projects: [live.project_slug] }); // Auto's run turned out to run on this
    }
    let bound = 0;
    for (const job of records) {
      if (bound >= SWEEP_BIND_MAX) break;
      if (job.item || job.itemSkip || ENDED.has(job.status) || job.status === "paused" || !isDelegateRun(job) || isReservation(job)) continue;
      if (!job.itemPending && !(Number(job.createdAt) > backfilledAt())) continue;
      if (job.itemPending && now() - (job.itemPendingAt ?? now()) > PENDING_LOG_AFTER_MS && !loggedPending.has(job.id)) {
        loggedPending.add(job.id);
        log.warn?.(`[work] ${job.id} has had no item for ${Math.round((now() - job.itemPendingAt) / 60_000)} min`);
      }
      bound += 1;
      try {
        const out = await bindRun(job, { named: job.itemRef });
        stamps.push({ id: job.id, patch: out.item ? { item: out.item, itemPending: undefined, itemPendingAt: undefined } : { itemSkip: true, itemPending: undefined, itemPendingAt: undefined } });
      } catch (e) {
        log.warn?.(`[work] binding ${job.id} to an item failed again: ${e?.message ?? e}`);
      }
    }
    return { stamps };
  }
  const loggedPending = new Set();
  let backfillTime = null;
  /** When the backfill ran: only records made after it are bound by the sweep without a `pending` mark (older ones were not runs of this table). */
  function backfilledAt() {
    if (backfillTime == null) backfillTime = Number(get(SQL.metaOf, BACKFILL_MARKER)?.value) || Infinity;
    return backfillTime;
  }

  /** A live row whose record is gone: the run is lost (nothing says how it ended). */
  function settleGone(jobId) {
    const row = get(SQL.runOfJob, jobId);
    if (!row || !(row.status === "queued" || row.status === "running")) return;
    seam.tx(() => {
      run(SQL.endRun, "lost", now(), "record-gone", null, null, jobId);
      if (row.item_id) settleItem(row.item_id);
    }, { projects: [row.project_slug] });
  }

  /**
   * A launch the box took back (proven not admitted and rolled back, or a queued one cancelled) was never a run: its live row and job link go and R6
   * applies to its item. An ended row is history and stays. The run that is retried under the same job id binds a fresh row.
   */
  function unbindRun(jobId) {
    const row = get(SQL.runOfJob, jobId);
    if (!row || !(row.status === "queued" || row.status === "running")) return { removed: false };
    return seam.tx(() => {
      if (Number(run(SQL.deleteLiveRun, jobId).changes) === 0) return { removed: false };
      if (row.item_id) {
        run(SQL.unlinkJob, row.item_id, jobId);
        settleItem(row.item_id);
      }
      return { removed: true };
    }, { projects: [row.project_slug] });
  }

  /**
   * Once (marker `work_meta.item_run_backfill`): one row, `how = backfill`, for every launched or ended dispatch and every job link that is PROVEN to
   * have started: its record is still kept, or its item has a `work-started` event naming the job. Facts come from the record, else from the item's
   * own `work-started` / `work-ended` events, and times are only ones they carry (never a dispatch's scheduling time, never the backfill's own
   * clock). A job with no item is not backfilled, and neither is a dispatch that has not launched (it is not a run yet).
   */
  function backfill(records) {
    if (get(SQL.metaOf, BACKFILL_MARKER)) return { rows: 0, already: true };
    const byId = new Map(records.map((j) => [j.id, j]));
    const candidates = new Map(); // job id → { itemId, tracker, dispatch }
    for (const d of all(BACKFILL_SQL.dispatches)) candidates.set(d.job_id, { itemId: d.item_id, kind: "tracker", dispatch: d });
    for (const l of all(BACKFILL_SQL.jobLinks)) if (!candidates.has(l.job_id)) candidates.set(l.job_id, { itemId: l.item_id, kind: "task", dispatch: null });
    const eventsOf = new Map();
    const events = (itemId) => {
      if (!eventsOf.has(itemId)) eventsOf.set(itemId, workEventsOf(itemId));
      return eventsOf.get(itemId);
    };
    const at = now();
    let rows = 0;
    seam.tx(() => {
      for (const [jobId, c] of candidates) {
        const item = get(SQL.itemById, c.itemId);
        if (!item?.project_slug) continue;
        const job = byId.get(jobId) ?? null;
        const own = events(c.itemId).filter((e) => e.data?.jobId === jobId);
        const started = own.find((e) => e.kind === "work-started");
        const ended = own.find((e) => e.kind === "work-ended");
        const createdAt = Number(job?.createdAt) || Number(job?.startedAt) || started?.at || null;
        if (!createdAt) continue; // nothing says it ever started
        let status;
        if (job) status = ENDED.has(job.status) ? job.status : job.status === "queued" ? "queued" : "running";
        else if (ended && ENDED.has(ended.data.status)) status = ended.data.status;
        else status = "lost";
        const doneAt = job ? (ENDED.has(job.status) ? Number(job.finishedAt) || null : null) : ended?.at ?? null;
        const result = run(BACKFILL_SQL.insertRun, jobId, c.itemId, item.project_slug, job?.routine ? "routine" : c.kind,
          job?.agent ?? c.dispatch?.handler ?? started?.data.agent ?? null, job?.agentName ?? null, job ? jobModelOf(job) : started?.data.model ?? ended?.data.model ?? null,
          oneLine(job?.title || job?.name || item.title, 200), job?.branch ?? null, job?.parentDirectory ?? null, job?.childSessionID ?? null, job?.parentSessionID ?? null, job?.routine?.routineId ?? null, job?.routine?.runId ?? null,
          status, createdAt, Number(job?.startedAt) || started?.at || null, doneAt, job ? oneLine(job.endReason || job.error || "", 160) || null : null);
        rows += Number(result.changes);
      }
      run(SQL.setMeta, BACKFILL_MARKER, String(at), at);
    });
    backfillTime = at;
    return { rows, already: false };
  }

  /**
   * Once (marker `work_meta.item_run_repair_1`), for a box whose first backfill wrote what it could not prove (tracker #149): the rows of launches that
   * never started go (`phantom`; the job links and item events they were built from stay), and a lost row whose item has a `work-ended` event for its
   * job id takes the status and end time of that event (`ended`). R6 applies to every item touched. A second boot does nothing.
   */
  function repair() {
    if (get(SQL.metaOf, REPAIR_MARKER)) return { phantom: 0, ended: 0, already: true };
    const at = now();
    let phantom = 0;
    let ended = 0;
    seam.tx(() => {
      const touched = new Set();
      for (const r of all(REPAIR_SQL.phantoms)) {
        phantom += Number(run(REPAIR_SQL.deletePhantom, r.job_id).changes);
        touched.add(r.item_id);
      }
      for (const r of all(REPAIR_SQL.lostGone)) {
        const end = workEventsOf(r.item_id).find((e) => e.kind === "work-ended" && e.data?.jobId === r.job_id && ENDED.has(e.data.status));
        if (!end) continue;
        ended += Number(run(REPAIR_SQL.endLost, end.data.status, end.at, r.job_id).changes);
        touched.add(r.item_id);
      }
      for (const itemId of touched) if (itemId) settleItem(itemId);
      run(SQL.setMeta, REPAIR_MARKER, String(at), at);
    });
    return { phantom, ended, already: false };
  }

  /** An item's `work-started` / `work-ended` events, parsed. */
  const workEventsOf = (itemId) => all(BACKFILL_SQL.itemEvents, itemId).map((e) => ({ kind: e.kind, at: e.at, data: JSON.parse(e.data) }));

  /**
   * The runs that ended since `since` and left commits on their own branch, as the PR artifacts read them (`pullArtifacts.endedRuns`): one bounded
   * read of `item_run_ended_at`, never the job store. `code_version` is only set when the head moved off its base, so it stands for both.
   */
  function endedRuns({ since }) {
    return all(SQL.endedRunsWithCommits, since).map((r) => ({
      jobId: r.job_id, sessionId: r.session_id, branch: r.branch, endHead: r.code_version, baseSha: null, directory: r.directory,
      finishedAt: r.ended_at, agent: r.agent, agentName: r.agent_name,
    }));
  }

  return { bindRun, unbindRun, runEnded, sweep, backfill, repair, plan, endedRuns };
}
