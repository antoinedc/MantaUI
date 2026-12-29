// Recover, then ask (failed-tasks spec §3, §7, §9). One pass over the ledger's active rows: each is `recovering` (the box has something to
// do or to wait for), `retrying` (a run of it is live), `asking` (it is in a question) or `acting` (the answer is being carried out).
//
// ONE ACTOR PER FAILURE. The tracker's retries, the restart Resume and the routines' resume stay the ones that act on their own work; each
// claims the row first (`mayStart`). This engine starts only what none of them does, and what the person answered. Every repeat the box
// starts by itself asks the check for what already went out first; the person's answer is not gated once they were told something may have.
// A fresh start of a task, by anyone here, also needs every earlier run of it known to have sent nothing (`freshStart`).
//
// Everything is in the request store, so a box killed at any step carries on: a question's answer is stored with its members before anything
// starts, and an action is skipped when a run made after the answer already exists.
import { randomUUID } from "node:crypto";
import { rootJobOf } from "../../delegate.mjs";
import { offBox } from "../../../shared/jobPlace.mjs";
import { resumePrompt } from "../handedActions.mjs";
import { RETRY_DELAYS_MS } from "../../tracker/engine.mjs";
import { RECOVERY_WINDOW_MS, ADOPT_WINDOW_MS, SQL as LEDGER } from "./ledger.mjs";
import { sentNote } from "./repeatGate.mjs";
import { CHECK_LIMIT_MS } from "./outsideCheck.mjs";
import { buildQuestion, wireOf } from "./questions.mjs";
import { contextOf } from "./context.mjs";

export const LEAD_MS = 60 * 60_000; // how long the project's lead has before the person is asked
export const PLUGIN_CACHE_MS = 30_000; // the account plugin keeps an answer this long: a same-session run waits it out
export const SAME_CAUSE_MS = 10 * 60_000; // a fix that fails again with the same cause this soon didn't hold
export const RESTART_GRACE_MS = 10 * 60_000; // how long the restart Resume has to start
export const ROUTINE_SOON_MS = 15 * 60_000;
const ON_AT = "recovery_engine_on_at";
const SIGN_IN = new Set(["signed-out", "sign-in-expired"]);
const BLOCKERS = new Set(["signed-out", "folder-missing"]); // the causes that can go away by themselves

const ACTIVE = "state IN ('recovering','retrying','asking','acting')";
export const SQL = Object.freeze({
  active: `SELECT * FROM recovery WHERE ${ACTIVE} ORDER BY first_failed_at`,
  row: "SELECT * FROM recovery WHERE id=?",
  ofRun: "SELECT * FROM item_run WHERE job_id=?",
  newestOfItem: "SELECT * FROM item_run WHERE item_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1",
  since: "SELECT 1 AS x FROM item_run WHERE item_id=? AND created_at>=? LIMIT 1",
  item: "SELECT id, number, title, held, state_category FROM item WHERE id=?",
  dispatch: "SELECT d.*, w.kind AS wait_kind FROM dispatch d LEFT JOIN tracker_wait w ON w.dispatch_id=d.id WHERE d.item_id=? AND d.handler<>'manta' AND d.state IN ('waiting','claimed','launched') LIMIT 1",
  // a retry the tracker still has to make of the step `jobId` ran
  sameStep: `SELECT 1 AS x FROM dispatch d JOIN label l ON l.id=d.label_id JOIN item_event e ON e.item_id=d.item_id AND e.kind='work-ended' AND json_extract(e.data,'$.label')=l.name AND json_extract(e.data,'$.round')=d.round
    WHERE d.item_id=? AND json_extract(e.data,'$.jobId')=? AND d.handler<>'manta' AND d.state IN ('waiting','claimed','launched') LIMIT 1`,
  launchedBy: "SELECT 1 AS x FROM dispatch WHERE job_id=? AND handler<>'manta'",
  workOfRun: "SELECT item_id FROM item_run WHERE job_id=?",
  openOfItem: `SELECT * FROM recovery WHERE ${ACTIVE} AND item_id=?`,
  openOfJob: `SELECT * FROM recovery WHERE ${ACTIVE} AND (latest_job_id=? OR root_job_id=?)`,
  rowsOfItem: "SELECT * FROM recovery WHERE item_id=? ORDER BY first_failed_at DESC, rowid DESC",
  // the runs of a task that could have sent something a fresh start wouldn't know of: a later success ends the memory. A routine's run counts
  // only once its own task was continued ("Send the rest"): its next run is not held back by it
  taskRuns: `SELECT r.* FROM item_run r WHERE r.item_id=? AND r.status IN ('failed','stopped','lost')
    AND (r.routine_id IS NULL OR EXISTS (SELECT 1 FROM item_run c WHERE c.item_id=r.item_id AND c.continues=r.job_id AND c.routine_id IS NULL))
    AND NOT EXISTS (SELECT 1 FROM item_run d WHERE d.item_id=r.item_id AND d.status='done' AND d.created_at>=COALESCE(r.ended_at, r.created_at)) ORDER BY r.created_at, r.rowid`,
  reopen: "UPDATE recovery SET state='recovering', settled_as=NULL, claimed_by=NULL, step=NULL, step_at=NULL WHERE id=? AND settled_as IN ('queued','superseded','history')",
  claim: "UPDATE recovery SET claimed_by=? WHERE id=? AND state IN ('recovering','retrying') AND (claimed_by IS NULL OR claimed_by=?)",
  set: "UPDATE recovery SET state=?, step=?, step_at=? WHERE id=?",
  step: "UPDATE recovery SET step=?, step_at=? WHERE id=?",
  settle: "UPDATE recovery SET state='settled', settled_as=?, question_id=NULL WHERE id=?",
  outside: "UPDATE recovery SET outside_effect=? WHERE id=?",
  deadline: "UPDATE recovery SET deadline_at=? WHERE id=?",
  join: "UPDATE recovery SET state='asking', question_id=?, step=NULL, step_at=NULL WHERE id=?",
  tried: "UPDATE recovery SET tried=? WHERE id=?",
  answered: "UPDATE recovery SET claimed_by='answer', tried=?, answered_at=?, answered_cause=? WHERE id=?",
  pinned: "UPDATE recovery SET pinned=1 WHERE id=?",
  questionById: "SELECT * FROM recovery_question WHERE id=?",
  openQuestion: "SELECT * FROM recovery_question WHERE group_key=? AND state='open'",
  openQuestions: "SELECT * FROM recovery_question WHERE state='open' ORDER BY rowid",
  // the failed runs of a task since its failure began, and earlier ones are found by what the check saved of them
  runsOfItem: "SELECT * FROM item_run WHERE item_id=? ORDER BY created_at, rowid",
  addQuestion: "INSERT INTO recovery_question(id,group_key,seq,options,tried_options,state) VALUES (?,?,1,?,?,'open')",
  editQuestion: "UPDATE recovery_question SET seq=?, options=?, tried_options=? WHERE id=?",
  closeQuestion: "UPDATE recovery_question SET state=?, answer=? WHERE id=? AND state='open'",
  members: "SELECT * FROM recovery WHERE question_id=? AND state IN ('asking','acting') ORDER BY first_failed_at",
  oldRows: `SELECT id FROM recovery WHERE ${ACTIVE} AND first_failed_at<?`,
  quieten: `UPDATE recovery SET quiet=1 WHERE ${ACTIVE}`,
  meta: "SELECT value FROM work_meta WHERE key=?",
  setMeta: "INSERT OR REPLACE INTO work_meta(key,value,at) VALUES (?,?,?)",
});

const parse = (s, or) => { try { return JSON.parse(s) ?? or; } catch { return or; } };

const sentIn = (f) => f.effect === "all" || f.effect === "some";
const quotesOf = (findings) => [...new Set(findings.filter(sentIn).flatMap((f) => f.evidence ?? []))];
const wholeRead = (run) => run.findings.some((f) => f.how !== "resume"); // of the finished steps too, not only the cut-off ones
const namesOf = (runs) => runs.map((r) => r.job_id).join(", ");

// the quotes can say how many went out without saying to whom, and a continued task can be a new conversation that doesn't know either
const CAREFULLY = "Carry out their answer, but never repeat what did go out. First find in the run's record exactly what was done and for whom. If you can't tell, repeat nothing and ask the user, unless their answer accepts repeats. Say the same to whoever does the work.";

/** What a message about a failed task says had gone out, and how its work goes on. `runs`: its runs, each with what was found of it. */
function beforeStartingAgain(row, runs) {
  const findings = runs.flatMap((r) => r.findings);
  const quotes = quotesOf(findings);
  const unknown = findings.some((f) => f.effect === "unknown");
  const current = runs.find((r) => r.job_id === row.latest_job_id);
  const earlier = runs.filter((r) => r !== current);
  const from = earlier.filter((r) => r.findings.some(sentIn));
  const unread = earlier.filter((r) => !wholeRead(r));
  const own = !findings.length || !current || wholeRead(current) ? "" : current.findings.length ? " Only the steps that were cut off were checked: the steps that had finished weren't checked." : " What this run sent wasn't checked.";
  let gone;
  if (quotes.length) {
    const counted = findings.find((f) => f.effect === "some" && f.done != null && f.total != null);
    const more = counted ? ` ${counted.done} of ${counted.total} are confirmed; the others may have gone out too.` : findings.some((f) => f.effect === "some") ? " More may have gone out." : "";
    gone = `Known to have already gone out, don't repeat it: ${quotes.join(" | ")}.${more}${unknown ? " The rest couldn't be checked." : ""}`;
  } else if (unknown) gone = "What had already gone out couldn't be checked.";
  else if (runs.length && runs.every(wholeRead)) gone = "The check of its record found nothing that had gone out.";
  else if (findings.length) gone = "The check found nothing had gone out.";
  else gone = "What had already gone out wasn't checked.";
  const included = from.length ? ` That includes what an earlier run of this task did (run ${namesOf(from)}).` : "";
  const missed = findings.length && unread.length ? ` What run ${namesOf(unread)} sent wasn't fully checked.` : "";
  return `${gone}${own}${included}${missed} Before any fresh start, continue the same task, or check its record (run ${row.latest_job_id}): a fresh start knows nothing of what was done.`;
}

/**
 * @param {object} deps
 * @param {{ get: Function, all: Function, run: Function, tx: Function }} deps.handle
 * @param {{ sweep: () => Promise<void> }} deps.ledger
 * @param {() => Promise<object[]>} deps.loadJobs
 * @param {{ mayRepeat: Function, resultOf: Function }} deps.gate the check for what already went out
 * @param {{ remediesFor: (job: object) => Promise<object|null> }} deps.refusals
 * @param {object} deps.facts `usableAccounts(provider)`, `limitResetsAt(job)`, `projectFolderExists(project)`, `folderExists(path)`, `hasAccounts(provider)`, `sessionExists(sessionId)`, `routineSchedule(routineId)` (`{ enabled, nextRunAt }`, null when deleted)
 * @param {object} deps.actions `resume(job, { prompt, model })`, `handOffAgain({ jobId, itemId })`, `rerunTracked({ itemId, project })`, `runRoutine(routineId)`,
 *   `routineRanSince(routineId, at)`, `pauseRoutine(routineId)`, `sayFailed(runId)`, `dropItem({ itemId, project })`, `chooseAccount(sessionId, { provider, seatId, byUser })`, `tellLead({ project, messageId, text })`
 * @param {() => void} [deps.onChange] the Needs-you entries or a count may have moved
 */
export function createRecoveryEngine({ handle, ledger, loadJobs, gate, refusals, facts, actions, onChange = () => {}, now = Date.now, log = console }) {
  const { get, all, run, tx } = handle;
  const passed = new Set(); // rows given one recovery pass since this process started: after the box was off, none asks before trying

  let switched = false;
  /** The first pass with the engine on: what failed more than a day ago is history, the rest recovers and asks without a notification. */
  function switchOn() {
    if (switched) return;
    switched = true;
    if (get(SQL.meta, ON_AT)) return;
    const t = now();
    tx(() => {
      for (const r of all(SQL.oldRows, t - ADOPT_WINDOW_MS)) run(SQL.settle, "history", r.id);
      run(SQL.quieten);
      run(SQL.setMeta, ON_AT, String(t), t);
    });
  }

  const itemOf = (row) => (row.item_id ? get(SQL.item, row.item_id) : null);
  const settle = (row, as) => run(SQL.settle, as, row.id);
  const setStep = (row, step, at = null) => { if (row.step !== step || (row.step_at ?? null) !== at) run(SQL.step, step, at, row.id); };
  const newestOf = (row, jobs) => {
    if (row.item_id) return get(SQL.newestOfItem, row.item_id);
    const last = jobs.filter((j) => rootJobOf(j) === row.root_job_id).sort((a, b) => b.createdAt - a.createdAt)[0];
    return get(SQL.ofRun, last?.id ?? row.latest_job_id);
  };
  const jobOf = (row, jobs) => jobs.find((j) => j.id === row.latest_job_id) ?? null;

  function claim(row, actor) {
    return run(SQL.claim, actor, row.id, actor).changes > 0;
  }

  /**
   * May `actor` start work for the task `jobId` belongs to? Claims the failure for it. False while the person is asked about it, while their
   * answer is being carried out by another, or once another actor has it.
   */
  function mayStart(jobId, actor) {
    const itemId = get(SQL.workOfRun, jobId)?.item_id;
    const row = itemId ? get(SQL.openOfItem, itemId) : get(SQL.openOfJob, jobId, jobId);
    if (!row) return true;
    if (row.state === "acting") return true; // the person's answer started it
    return row.state !== "asking" && claim(row, actor);
  }

  /**
   * The tracker's retry, a fresh session: "yes" | "checking" | "ask" | "done" | "hold". From the item's newest row in any state, so a row that
   * closed keeps what it knew. With no row, the task's earlier runs, then the gate; "hold": one of them may have sent something, and no row
   * here can ask, so the tracker tells.
   */
  async function mayRepeat(a) {
    const itemId = get(SQL.workOfRun, a.jobId)?.item_id;
    switchOn(); // first: a row marked here must not be closed as history by the first pass
    let row = itemId ? get(SQL.rowsOfItem, itemId) : get(SQL.openOfJob, a.jobId, a.jobId);
    if (!row && itemId) { await ledger.jobEnded({ id: a.jobId }); row = get(SQL.rowsOfItem, itemId); }
    if (!row) {
      for (const r of itemId ? foundOf({ item_id: itemId }) : []) {
        const finding = await readRun(r);
        if (!finding) return "checking";
        if (finding.effect !== "none") return "hold";
      }
      return gate.mayRepeat(a);
    }
    const told = (verdict) => { if (verdict !== "yes" && verdict !== "checking") run(SQL.reopen, row.id); return verdict; }; // never stopped with nobody told
    const sent = row.routine_id ? [] : foundOf(row).flatMap((r) => r.findings).filter((f) => f.effect !== "none");
    if (sent.length) {
      markAsk(row, sent);
      return told("ask");
    }
    if (!mayStart(a.jobId, "tracker")) return "checking";
    const may = await gate.mayRepeat(a);
    if (may === "checking") return may;
    keep(row, a.how, may, a.jobId);
    if (may !== "yes" || row.routine_id) return told(may);
    return told(await freshStart(row));
  }

  // ---- what went out ------------------------------------------------------------------------------------------------------------------------
  const savedOn = (id) => parse(get(SQL.row, id)?.outside_effect, {});

  /** The one writer of what a row knows. A run's findings are only ever added to; `question`: what the next question is worded from. */
  function save(row, { jobId, finding, question }) {
    const { runs = {}, ...asked } = savedOn(row.id);
    if (finding && !(runs[jobId] ?? []).some((f) => JSON.stringify(f) === JSON.stringify(finding))) runs[jobId] = [...(runs[jobId] ?? []), finding];
    run(SQL.outside, JSON.stringify({ ...(question ?? asked), runs }), row.id);
  }

  /** What the gate found of a run; null before it has, or when it refused without saying why. */
  function findingFrom(jobId, how) {
    const result = gate.resultOf(jobId, how);
    const found = result?.answer ?? (result?.verdict === "yes" ? { effect: "none" } : null);
    return found && { how, effect: found.effect, kind: found.kind, done: found.done, total: found.total, evidence: found.evidence, why: found.why };
  }

  /** The task's runs, each with what any of its rows found of it. A routine's next run is not held back by an earlier one: only its own. */
  function foundOf(row) {
    const ofTask = row.item_id && !row.routine_id;
    const runs = ofTask ? all(SQL.taskRuns, row.item_id).filter((r) => !get(LEDGER.stepClosed, row.item_id, r.job_id)) : [{ job_id: row.latest_job_id }];
    const saved = (ofTask ? all(SQL.rowsOfItem, row.item_id) : [get(SQL.row, row.id)]).map((r) => parse(r.outside_effect, {}).runs ?? {});
    return runs.map((r) => ({ ...r, findings: saved.flatMap((s) => s[r.job_id] ?? []) }));
  }

  /** What the whole record of a run holds; null while the check runs. */
  async function readRun(r) {
    // a session id that is missing never reads as "never started": only the box's own end reason does
    const ran = r.session_id ? { sessionId: r.session_id, started: true } : r.end_reason === "never-started" && !r.continues ? { sessionId: null, started: false } : null;
    if ((await gate.mayRepeat({ jobId: r.job_id, how: "record", ran })) === "checking") return null;
    return findingFrom(r.job_id, "record") ?? { how: "record", effect: "unknown" };
  }

  /** Reads the whole record of each run not read yet. "checking": not all yet. `enough`: stops at the first that sent or can't be told. */
  async function readRuns(row, { enough = false } = {}) {
    for (const r of foundOf(row)) {
      if (wholeRead(r)) continue;
      const finding = await readRun(r);
      if (!finding) return "checking";
      save(row, { jobId: r.job_id, finding });
      if (enough && finding.effect !== "none") break;
    }
    return "read";
  }

  /** Words the next question: something went out (`sent`: what was found), or couldn't be checked. */
  function markAsk(row, sent) {
    const known = sent.some(sentIn);
    save(row, { question: { verdict: "ask", kind: sent.find((f) => f.kind)?.kind ?? null, done: null, total: null, why: known ? undefined : "it couldn't be checked" } });
  }

  /** The guard of every fresh start: "yes" only when every run of the task is known to have sent nothing. "checking" | "ask". */
  async function freshStart(row) {
    const sent = () => foundOf(row).flatMap((r) => r.findings).filter((f) => f.effect !== "none");
    if (row.item_id) {
      if (!sent().length && (await readRuns(row, { enough: true })) === "checking") return "checking";
      if (!sent().length) return "yes";
    }
    markAsk(row, sent());
    return "ask";
  }

  // ---- questions -------------------------------------------------------------------------------------------------------------------------
  function memberOf(row, jobs) {
    const item = itemOf(row);
    const job = jobOf(row, jobs);
    return { itemId: row.item_id, number: item?.number ?? null, title: item?.title ?? job?.title ?? job?.name ?? "A task", project: row.project_slug, routine: !!row.routine_id };
  }

  /** The run of the work the provider refused last: what the options are read from, also after a later run failed another way. */
  function refusedJobsOf(row, jobs) {
    return jobs.filter((j) => (j.id === row.latest_job_id || rootJobOf(j) === row.root_job_id) && j.failure?.type === "provider.content-filter").sort((a, b) => b.createdAt - a.createdAt);
  }

  async function questionFacts(rows, jobs, cause, paused) {
    const row = rows[0];
    const job = jobOf(row, jobs);
    // (a paused routine is never offered "Pause": it is asked like any other work)
    const tasks = rows.map((r) => ({ ...memberOf(r, jobs), ...(paused ? { routine: false } : {}) }));
    const out = { cause, tasks, tries: row.failures, tried: [...new Set(rows.flatMap((r) => parse(r.tried, [])))] };
    if (cause === "signed-out") out.provider = row.subject;
    if (cause === "refused") {
      const refused = refusedJobsOf(row, jobs)[0] ?? null;
      out.provider = refused?.failure?.provider ?? null;
      out.refusals = refusedJobsOf(row, jobs).length;
      const remedies = refused && !row.routine_id ? await refusals.remediesFor(refused) : null; // (a routine's next run is a new session: nothing can be pinned to it)
      out.remedies = remedies?.options ?? [{ kind: "drop" }];
    }
    if (cause === "may-have-sent" || cause === "check-failed") {
      const seen = parse(row.outside_effect, {});
      out.sent = { done: seen.done ?? null, total: seen.total ?? null, kind: seen.kind ?? null };
      // a routine's session is looked at only when "the rest" could be offered: nothing else of its question depends on it.
      // From another computer it can't be: the continue may be a new conversation, which doesn't know who already got it
      const rest = !offBox(job) && (!row.routine_id || (Number.isInteger(seen.done) && seen.total > seen.done && !out.tried.includes("send-rest")));
      out.sent.canResume = rest && !!(await canResume(row, job, { ownSession: true }));
    }
    return out;
  }

  const storedOptions = (q) => parse(q.options, {});

  /** Is it known that something of the failed run may have gone out? */
  const inDoubt = (row) => ["ask", "done-unproven"].includes(parse(row.outside_effect, null)?.verdict);

  /** What already went out is looked at before a failure is handed on or asked. False: not looked at yet, or it all went out. */
  async function checked(row, jobs) {
    if (inDoubt(row)) return true;
    const job = jobOf(row, jobs);
    const there = await canResume(row, job);
    if (there === null) {
      couldNotCheck(row);
      return true;
    }
    const may = await allowed(row, job, there && !offBox(job) ? "resume" : "retry"); // a run on a machine: its whole record
    if (may === "done") settle(row, "already-done");
    return may === "yes" || may === "ask";
  }

  /**
   * Puts `row` into the open question of its group, or a new one. A task that joins changes the count, not the token.
   * `actionRefused`: the person was asked already, and what they chose couldn't be done.
   */
  async function ask(row, jobs, { cause = row.cause, tried = null, paused = false, actionRefused = false } = {}) {
    const asked = { cause, tried, paused, actionRefused };
    // a question that only asks to sign in, or to pause routines, can't start anything
    const startsNothing = (cause === "signed-out" && !(await causeGone(cause, row.subject))) || (cause === "folder-missing" && row.routine_id && !paused);
    if (!actionRefused && !startsNothing) {
      if (!(await checked(row, jobs))) return;
      row = get(SQL.row, row.id);
    }
    const seen = parse(row.outside_effect, null);
    if (seen && (seen.verdict === "ask" || seen.verdict === "done-unproven")) cause = seen.why ? "check-failed" : "may-have-sent";
    // the sign-in or folder may be back already: such a question doesn't wait for it, and never says "signed out" then
    const over = BLOCKERS.has(cause) && (await causeGone(cause, row.subject));
    if (over && cause === "signed-out") cause = "sign-in-expired";
    const waits = BLOCKERS.has(cause) && !over && !paused;
    const own = paused || cause === "may-have-sent" || cause === "check-failed" || cause === "refused" || cause === "unknown";
    const work = row.item_id ?? row.root_job_id;
    let key = own ? `${row.project_slug}|${cause}|${work}` : row.group_key ?? `${row.project_slug}|${cause}`;
    if (over) key = `${row.project_slug}|${cause}|fixed`; // never joins a question that still waits
    if (tried) key = `${key}|after|${tried.join(",")}`;
    const open = get(SQL.openQuestion, key);
    const rows = [...(open ? all(SQL.members, open.id) : []), tried ? { ...row, tried: JSON.stringify(tried) } : row];
    const built = buildQuestion(await questionFacts(rows, jobs, cause, paused));
    if (!built.options.length) return void settle(row, "nothing-left");
    // a shared question that offers "Try again": what had gone out is looked at for every task in it, also one that joined while the question
    // could start nothing. One that may have sent gets its own question
    if (!own && !actionRefused && built.options.some((o) => o.key === "retry")) {
      for (const member of rows) {
        if (!(await checked(member, jobs))) return;
        const now = get(SQL.row, member.id);
        if (!inDoubt(now)) continue;
        await ask(now, jobs);
        return member.id === row.id ? undefined : ask(row, jobs, asked);
      }
    }
    tx(() => {
      const fresh = get(SQL.row, row.id);
      if (!fresh || fresh.state === "settled" || fresh.latest_job_id !== row.latest_job_id) return;
      const q = get(SQL.openQuestion, key);
      if (tried) run(SQL.tried, JSON.stringify(tried), row.id);
      if (!q) {
        const id = `fq_${randomUUID()}`;
        run(SQL.addQuestion, id, key, JSON.stringify({ cause, waits, text: built.text, options: built.options, since: now(), quiet: !!row.quiet }), JSON.stringify(tried ?? []));
        return void run(SQL.join, id, row.id);
      }
      const before = storedOptions(q);
      const changed = before.options.map((o) => o.key).join() !== built.options.map((o) => o.key).join();
      run(SQL.editQuestion, q.seq + (changed ? 1 : 0), JSON.stringify({ ...before, text: built.text, options: built.options }), q.tried_options, q.id);
      run(SQL.join, q.id, row.id);
    });
    onChange();
  }

  /** The open failure questions, as Needs you lists them. */
  async function waits() {
    const jobs = await loadJobs();
    return all(SQL.openQuestions).flatMap((q) => {
      const members = all(SQL.members, q.id);
      if (!members.length) return [];
      const stored = storedOptions(q);
      return [wireOf({ id: q.id, seq: q.seq, ...stored }, members.map((r) => memberOf(r, jobs)), stored.since)];
    });
  }

  /** The runs that led to a question about `row`: the failed ones since its failure began, and any earlier one found to have sent something. */
  function historyOf(row, jobs) {
    const saved = (row.item_id ? all(SQL.rowsOfItem, row.item_id) : [row]).map((r) => parse(r.outside_effect, {}).runs ?? {});
    let runs;
    if (row.item_id) runs = all(SQL.runsOfItem, row.item_id);
    else {
      const ids = new Set([row.root_job_id, row.latest_job_id, ...jobs.filter((j) => rootJobOf(j) === row.root_job_id).map((j) => j.id)]);
      for (const id of ids) { const before = get(SQL.ofRun, id)?.continues; if (before) ids.add(before); } // (a Set visits what is added to it)
      runs = [...ids].map((id) => get(SQL.ofRun, id)).filter(Boolean).sort((a, b) => a.created_at - b.created_at);
    }
    return runs.filter((r) => ["failed", "stopped", "lost"].includes(r.status)).flatMap((r) => {
      const findings = saved.flatMap((s) => s[r.job_id] ?? []);
      const since = (r.ended_at ?? r.created_at) >= row.first_failed_at;
      return since || findings.some((f) => f.effect !== "none") ? [{ run: r, since, job: jobs.find((j) => j.id === r.job_id) ?? null, findings }] : [];
    });
  }

  /** Why an open question is asked, as `needs:context` answers it; null once it is settled, or when there is no such question. A read. */
  async function context(waitId) {
    const jobs = await loadJobs();
    const q = get(SQL.questionById, waitId);
    const rows = q?.state === "open" ? all(SQL.members, q.id) : [];
    if (!rows.length) return null;
    const members = [];
    for (const row of rows) {
      members.push({ ...memberOf(row, jobs), row, history: historyOf(row, jobs), schedule: row.routine_id ? await facts.routineSchedule(row.routine_id) : null });
    }
    return contextOf(storedOptions(q), members, now());
  }

  const refusal = (code, error) => ({ ok: false, code, error });

  /**
   * The person's answer (`choice`: an option, or `answer`: their own words) or their dismissal. One transaction freezes the members and stores
   * the answer; the actions run after it, and again after a restart until each has started.
   */
  async function answer({ waitId, holdSeq, choice = null, answer: typed = null }, { dismiss = false } = {}) {
    const out = tx(() => {
      const q = get(SQL.questionById, waitId);
      if (!q) return refusal("NOT_FOUND", "This question is gone");
      if (q.state !== "open") return refusal("STALE", "Already settled");
      if (q.seq !== holdSeq) return refusal("STALE", "The question changed while you were answering it");
      const members = all(SQL.members, q.id);
      const stored = storedOptions(q);
      if (dismiss) {
        run(SQL.closeQuestion, "dismissed", null, q.id);
        for (const m of members) settle(m, "dismissed");
        return { ok: true };
      }
      const words = typeof typed === "string" ? typed.trim() : "";
      const option = stored.options.find((o) => o.key === choice || o.label === choice);
      if (!words && !option) return refusal("INVALID", "That isn't one of the options");
      if (words.length > 1000) return refusal("INVALID", "An answer is 1 to 1000 characters");
      if (option?.key === "sign-in") return refusal("INVALID", "Sign in to the provider in Settings. The tasks start by themselves after that");
      const at = now();
      run(SQL.closeQuestion, "answered", JSON.stringify({ key: option?.key ?? null, value: option?.value ?? null, words: words || null, at }), q.id);
      for (const m of members) {
        run(SQL.set, "acting", "answer", at, m.id);
        const tried = option ? [...new Set([...parse(m.tried, []), option.key])] : parse(m.tried, []);
        run(SQL.answered, JSON.stringify(tried), at, stored.cause, m.id);
      }
      return { ok: true };
    });
    if (!out.ok) return out;
    onChange();
    if (!dismiss) {
      const jobs = await loadJobs();
      for (const row of all(SQL.members, waitId)) await safely(row, () => act(row, jobs));
      onChange();
    }
    return { ok: true, route: "apply" };
  }

  /** The action was refused, or its fix didn't hold: ask again, without what was tried. */
  async function askAgain(row, jobs, key, why) {
    log.warn?.(`[recovery] ${key} for ${row.id} didn't work: ${why}`);
    const tried = [...new Set([...parse(row.tried, []), key])];
    await ask(row, jobs, { tried, actionRefused: true });
  }

  /** `ownTask`: the answer continues the failed run's task, so for a routine too that task counts, not only a new run of it. */
  const startedSince = async (row, at, jobs, ownTask) => {
    if (row.routine_id) {
      if (await actions.routineRanSince(row.routine_id, at)) return true;
      if (!ownTask) return false;
    }
    if (row.item_id && get(SQL.since, row.item_id, at)) return true;
    return jobs.some((j) => rootJobOf(j) === row.root_job_id && j.createdAt >= at);
  };

  const unreadable = new Map(); // row id → when its session first couldn't be read
  /**
   * Can the failed run's own session go on? Else its work starts in a fresh one, which knows nothing of what was done. null: it still couldn't
   * be read after ten minutes (before that the read throws, and the next pass tries again).
   */
  async function canResume(row, job, { ownSession = false } = {}) {
    // `ownSession`: a routine's work goes on as a new run, except "Send the rest", which goes on in the session of the run that was cut off
    if ((row.routine_id && !ownSession) || !job?.childSessionID || job.submittedAt === null) return false;
    try {
      const there = await facts.sessionExists(job.childSessionID);
      unreadable.delete(row.id);
      return there;
    } catch (e) {
      const since = unreadable.get(row.id) ?? now();
      unreadable.set(row.id, since);
      if (now() - since < CHECK_LIMIT_MS) throw e;
      return null;
    }
  }

  const couldNotCheck = (row) => {
    const finding = { how: "resume", effect: "unknown", why: "its session can't be read" };
    save(row, { jobId: row.latest_job_id, finding, question: { verdict: "ask", ...finding } });
  };

  /**
   * Starts the failed work again, the way its kind is started: "started", or for a fresh session "checking" | "ask". Throws the refusal.
   * `note`: what a resumed session is told had gone out. `told`: the person answered after hearing that something may have.
   * `ownTask`: only the failed run's task may go on, also for a routine, which is then never run.
   */
  async function startAgain(row, jobs, { prompt, model, note = null, told = false, ownTask = false } = {}) {
    if (row.routine_id && !ownTask) { await actions.runRoutine(row.routine_id); return "started"; }
    const job = jobOf(row, jobs);
    const tracked = row.item_id && get(SQL.launchedBy, row.latest_job_id);
    if (await canResume(row, job, { ownSession: ownTask })) {
      // going on from a machine can be a new session that remembers little: behind the guard like a fresh start
      if (offBox(job) && !told) { const may = await freshStart(row); if (may !== "yes") return may; }
      await actions.resume(job, { prompt: note ? `${prompt ?? resumePrompt(job)}\n\n${note}` : prompt, model });
      return "started";
    }
    if (model || prompt) throw new Error("its session is gone");
    const may = told ? "yes" : await freshStart(row);
    if (may !== "yes") return may;
    if (tracked) await actions.rerunTracked({ itemId: row.item_id, project: row.project_slug });
    else await actions.handOffAgain({ jobId: row.latest_job_id, itemId: row.item_id });
    return "started";
  }

  const inFlight = new Set(); // rows being acted on: an answer and a pass never carry one out twice
  async function act(row, jobs) {
    if (inFlight.has(row.id)) return;
    inFlight.add(row.id);
    try {
      const fresh = get(SQL.row, row.id);
      if (fresh?.state === "acting") await carryOut(fresh, jobs);
    } finally {
      inFlight.delete(row.id);
    }
  }

  /** Carries the stored answer out for one member. */
  async function carryOut(row, jobs) {
    const q = get(SQL.questionById, row.question_id);
    const said = parse(q?.answer, null);
    if (!said) return;
    const key = said.key ?? "words";
    try {
      if (said.words) {
        const runs = foundOf(row);
        const wentOut = runs.some((r) => r.findings.some((f) => f.effect !== "none"));
        await actions.tellLead({ project: row.project_slug, messageId: `msg_recovery_${q.id}_${row.id}`, text: `A task failed (${row.cause}) and Manta asked the user: “${storedOptions(q).text}” They answered: “${said.words}”. ${beforeStartingAgain(row, runs)} ${wentOut ? CAREFULLY : "Carry out their answer."}` });
        return void settle(row, "answered");
      }
      if (key === "leave") return void settle(row, "answered");
      if (key === "drop") {
        if (row.item_id) await actions.dropItem({ itemId: row.item_id, project: row.project_slug });
        return void settle(row, "answered");
      }
      if (key === "pause") {
        await actions.pauseRoutine(row.routine_id);
        return void settle(row, "answered");
      }
      if (await startedSince(row, said.at, jobs, key === "send-rest")) return void run(SQL.set, "retrying", null, now(), row.id);
      const told = ["may-have-sent", "check-failed"].includes(storedOptions(q).cause);
      const note = noteOf(row);
      let started;
      if (said.value?.kind === "account") {
        const job = jobOf(row, jobs);
        if (row.step !== "cache") {
          if (!job?.childSessionID) throw new Error("its session is gone");
          const chosen = await actions.chooseAccount(job.childSessionID, { provider: said.value.provider, seatId: said.value.seatId, byUser: true });
          if (!chosen.ok) throw new Error(`the account can't be used (${chosen.error})`);
          run(SQL.pinned, row.id);
          return void run(SQL.step, "cache", now(), row.id);
        }
        if (now() < row.step_at + PLUGIN_CACHE_MS) return;
        started = await startAgain(row, jobs, { prompt: "The user chose another account for this task. Carry on where you stopped.", note });
      } else if (said.value?.kind === "model") {
        started = await startAgain(row, jobs, { prompt: "The user chose another model for this task. Carry on where you stopped.", model: { providerID: said.value.providerID, modelID: said.value.modelID }, note });
      } else if (key === "send-rest") {
        const seen = parse(row.outside_effect, {});
        started = await startAgain(row, jobs, { prompt: `Your run was cut off. This part had already gone out, don't repeat it: ${(seen.evidence ?? []).join(" | ")}. The user approved sending the rest, although some of it may have gone out too. Do only the rest.`, note, ownTask: true });
      } else started = await startAgain(row, jobs, { note, told });
      if (started === "checking") return; // the next pass goes on
      if (started === "ask") {
        run(SQL.tried, JSON.stringify(parse(row.tried, []).filter((k) => k !== key)), row.id); // nothing was tried yet
        return void (await ask(get(SQL.row, row.id), jobs, { actionRefused: true }));
      }
      run(SQL.set, "retrying", null, now(), row.id);
    } catch (e) {
      await askAgain(row, jobs, key, e?.message ?? e);
    }
  }

  // ---- the state machine -----------------------------------------------------------------------------------------------------------------
  /** Runs the gate for a repeat and keeps what it found on the row. */
  async function allowed(row, job, how) {
    const may = await gate.mayRepeat({ jobId: row.latest_job_id, how });
    return may === "done" ? proveDone(row, job, how) : keep(row, how, may);
  }

  function keep(row, how, verdict, jobId = row.latest_job_id) {
    if (verdict === "checking") return verdict;
    const finding = findingFrom(jobId, how);
    if (finding) save(row, { jobId, finding, question: { verdict, ...finding } });
    return verdict;
  }

  /** What a session that goes on is told had gone out; from the rows, so a restart of the box doesn't lose it. */
  function noteOf(row) {
    const runs = foundOf(row);
    const earlier = runs.filter((r) => r.job_id !== row.latest_job_id);
    const quotes = quotesOf(runs.flatMap((r) => r.findings));
    const from = earlier.filter((r) => r.findings.some(sentIn));
    const unsure = earlier.filter((r) => !wholeRead(r) || r.findings.some((f) => f.effect === "unknown"));
    const note = `${quotes.length ? sentNote(quotes) : ""}${from.length ? ` An earlier run of this task (run ${namesOf(from)}) is part of this.` : ""}${unsure.length ? ` What run ${namesOf(unsure)} sent wasn't fully checked: check before you repeat anything.` : ""}`;
    return note.trim() || null;
  }

  /** "Already done" needs the task's brief and verified counts that match it; anything else is "some", and is asked. */
  function proveDone(row, job, how) {
    const found = gate.resultOf(row.latest_job_id, how)?.answer;
    const proven = !!job?.prompt && found?.total != null && found.done === found.total && new RegExp(`(^|\\D)${found.total}(\\D|$)`).test(job.prompt);
    keep(row, how, proven ? "done" : "done-unproven");
    return proven ? "done" : "ask";
  }

  /** The box's own repeat of a failed run, behind the gate. `false`: not now. */
  async function repeat(row, jobs, step) {
    if (!claim(row, "recovery")) return false;
    const routine = row.routine_id ? await facts.routineSchedule(row.routine_id) : null;
    if (row.routine_id) {
      if (!routine) return void settle(row, "superseded"); // deleted since
      if (routine.enabled && routine.nextRunAt != null && routine.nextRunAt - now() < ROUTINE_SOON_MS) {
        settle(row, "next-run"); // nobody is asked about this run, so its failure is said after all
        return void (await actions.sayFailed(row.run_id));
      }
    }
    const job = jobOf(row, jobs);
    const there = await canResume(row, job);
    if (there === null) {
      couldNotCheck(row);
      return void (await ask(get(SQL.row, row.id), jobs));
    }
    const how = there && !offBox(job) ? "resume" : "retry";
    setStep(row, "check");
    const may = await allowed({ ...row, step: "check" }, job, how);
    if (may === "checking") return false;
    if (may === "done") return void settle(row, "already-done");
    if (may !== "yes") return void (await ask(get(SQL.row, row.id), jobs));
    // a routine the person turned off is theirs to start
    if (routine && !routine.enabled) return void (await ask(get(SQL.row, row.id), jobs, { paused: true }));
    run(SQL.step, step, null, row.id);
    try {
      const started = await startAgain(row, jobs, { note: noteOf(get(SQL.row, row.id)) });
      if (started === "ask") return void (await ask(get(SQL.row, row.id), jobs));
      if (started === "checking") {
        run(SQL.step, "check", null, row.id);
        return false;
      }
      run(SQL.set, "retrying", null, now(), row.id);
    } catch (e) {
      // it may well pass: tried again later, and asked (nothing ruled out) once the time is up
      log.warn?.(`[recovery] couldn't start ${row.id} again: ${e?.message ?? e}`);
      const { deadline_at: deadline } = get(SQL.row, row.id);
      if (now() >= deadline) return void (await ask(get(SQL.row, row.id), jobs));
      run(SQL.step, "start-failed", Math.min(now() + RETRY_DELAYS_MS[0], deadline), row.id);
    }
    return true;
  }

  /** Nothing left to try by itself: the project's lead gets a while to look, then the person is asked. */
  async function look(row, jobs, deadline) {
    if (row.step !== "look") {
      if (!(await checked(row, jobs))) return;
      row = get(SQL.row, row.id);
      if (inDoubt(row)) return ask(row, jobs); // the lead isn't told to start again what may have gone out
      // the lead may start afresh, so what finished counts too: every run's whole record is read, also of a session that could go on
      if ((await readRuns(row)) === "checking") return;
      row = get(SQL.row, row.id);
      await actions.tellLead({ project: row.project_slug, messageId: `msg_recovery_look_${row.id}_${row.failures}`, text: `A task failed and Manta has nothing left to try by itself (${row.cause}; run ${row.latest_job_id}). Look into it within an hour: continue it or close its item. After that the user is asked. ${beforeStartingAgain(row, foundOf(row))}` });
      return void run(SQL.step, "look", now(), row.id);
    }
    if (now() >= Math.min(row.step_at + LEAD_MS, Math.max(deadline ?? Infinity, row.step_at))) await ask(row, jobs);
  }

  /** Signed in again, or the folder is back. */
  async function causeGone(cause, subject) {
    if (cause === "signed-out") return (await facts.usableAccounts(subject)) > 0;
    return facts.folderExists(subject);
  }

  async function refused(row, jobs, job) {
    const remedies = row.routine_id || row.failures > 1 || !job ? null : await refusals.remediesFor(job);
    // one more try: on the account the box may pick, else (no subscription accounts at all) as it was
    if (remedies?.retry) {
      if (!claim(row, "recovery") || !job.childSessionID) return ask(row, jobs);
      if (row.step !== "cache") {
        const chosen = await actions.chooseAccount(job.childSessionID, { provider: remedies.retry.provider, seatId: remedies.retry.seatId, byUser: false });
        if (!chosen.ok) return ask(row, jobs);
        run(SQL.pinned, row.id);
        return void run(SQL.step, "cache", now(), row.id);
      }
      if (now() < row.step_at + PLUGIN_CACHE_MS) return;
      return repeat(row, jobs, "retry");
    }
    if (remedies && !(await facts.hasAccounts(job.failure.provider))) return repeat(row, jobs, "retry");
    return ask(row, jobs);
  }

  async function recover(row, jobs, newest) {
    const t = now();
    const job = jobOf(row, jobs);
    const firstPass = !passed.has(row.id);
    passed.add(row.id);

    // already marked (the tracker's retry found it): asked before any claim. Not while the tracker still has a launch of its step to make
    if (inDoubt(row) && !(row.item_id && get(SQL.sameStep, row.item_id, row.latest_job_id))) return ask(row, jobs);

    // the run the box lost track of says nothing: it can't be tried from, and it must not stay recovering
    if (newest?.status === "lost") return ask(row, jobs, { cause: "unknown" });
    // a check some other actor made (a Resume, a retry) found that something may have gone out
    for (const how of ["resume", "retry"]) {
      const verdict = gate.resultOf(row.latest_job_id, how)?.verdict;
      if (verdict === "done") {
        if (proveDone(row, job, how) === "done") return settle(row, "already-done");
        return ask(get(SQL.row, row.id), jobs);
      }
      // it allowed a repeat although something had gone out: saved, for what is said and asked later
      if (verdict === "yes" && gate.resultOf(row.latest_job_id, how).answer?.effect === "all") keep(row, how, verdict);
      if (verdict === "ask") {
        keep(row, how, verdict);
        return ask(get(SQL.row, row.id), jobs);
      }
    }

    // a plan limit: it waits for the reset, the clock stands still, and nobody is asked
    const resetsAt = job ? await facts.limitResetsAt(job) : null;
    if (row.cause === "plan-limit" && resetsAt > t) {
      if (row.deadline_at != null) run(SQL.deadline, null, row.id);
      return setStep(row, "limit", resetsAt);
    }
    let deadline = row.deadline_at;
    if (deadline == null) {
      deadline = (row.step === "limit" ? t : row.first_failed_at) + RECOVERY_WINDOW_MS;
      run(SQL.deadline, deadline, row.id);
    }

    // the tracker's own retry of it: shown, never doubled
    const dispatch = row.item_id ? get(SQL.dispatch, row.item_id) : null;
    if (dispatch) {
      if (dispatch.wait_kind === "limit") return setStep(row, "limit");
      if (dispatch.wait_kind === "slots") {
        if (t >= deadline) return settle(row, "queued"); // an ordinary queued task: it will start
        return setStep(row, "slot");
      }
      if (t < deadline) return setStep(row, dispatch.next_at > t ? "retry-at" : "retry", dispatch.next_at > t ? dispatch.next_at : null);
    }

    if (row.step === "start-failed" && t < row.step_at) return;
    // a check under way decides first: nothing is asked in the plain words while it runs
    if (row.step === "check") return repeat(row, jobs, "retry");

    // only the person can decide
    if (row.cause === "signed-out") {
      if ((await facts.usableAccounts(row.subject)) > 0) return repeat(row, jobs, "retry");
      return ask(row, jobs);
    }
    if (row.cause === "folder-missing") {
      // with the project's main folder there, a new start moves the chat to it (parentFolder.mjs)
      if ((await facts.folderExists(row.subject)) || (row.failures === 1 && (await facts.projectFolderExists(row.project_slug)))) return repeat(row, jobs, "retry");
      return ask(row, jobs);
    }
    if (row.pinned && SIGN_IN.has(row.cause)) return ask(row, jobs, { cause: "refused" }); // the chosen account stopped working: never elsewhere

    // out of time: ask (after the box was off, one pass of recovery first; a chosen account is waited for)
    if (t >= deadline && !firstPass && row.step !== "cache") return ask(row, jobs);

    if (row.cause === "refused") return refused(row, jobs, job);
    if (row.cause === "restart") {
      // the box resumes it once by itself; what it can't continue is asked
      if (t - (job?.finishedAt ?? row.first_failed_at) < RESTART_GRACE_MS) return setStep(row, "resume");
      return ask(row, jobs);
    }
    if (row.cause === "sign-in-expired" || row.cause === "plan-limit" || ["stalled", "time-limit", "never-started"].includes(row.cause)) {
      const delay = row.cause === "plan-limit" ? 0 : RETRY_DELAYS_MS[row.failures - 1];
      if (delay === undefined) return look(row, jobs, deadline);
      const at = (job?.finishedAt ?? row.first_failed_at) + (row.cause === "sign-in-expired" && row.failures === 1 ? 0 : delay);
      if (t < at) return setStep(row, "retry-at", at);
      return repeat(row, jobs, "retry");
    }
    return look(row, jobs, deadline);
  }

  /**
   * The conversation that started the task has its result and is at work (it may well be doing the task's work): nothing is repeated or
   * asked until it is quiet, also past the row's deadline. Also true when that can't be read, for this pass.
   */
  async function waitsForChat(row, jobs) {
    const job = jobOf(row, jobs);
    if (row.routine_id || !job?.parentSessionID || job.completionDelivery !== "delivered" || get(SQL.launchedBy, row.latest_job_id)) return false;
    const another = !!row.item_id && jobs.some((j) => j.status === "running" && j.parentSessionID === job.parentSessionID && get(SQL.workOfRun, j.id)?.item_id === row.item_id);
    const atWork = another || (await facts.conversationAtWork(job.parentSessionID));
    if (atWork === false) return false;
    if (atWork === true) {
      run(SQL.deadline, now() + RECOVERY_WINDOW_MS, row.id); // recovery gets its whole time once the chat is quiet
      if (row.step === "retry-at") setStep(row, null); // no time is promised while it waits
    }
    return true;
  }

  async function step(row, jobs) {
    const item = itemOf(row);
    // closed meanwhile, or held: a question about the item already waits for the person
    if (item && (!["open", "active"].includes(item.state_category) || item.held)) {
      settle(row, "superseded");
      return;
    }
    if (row.state === "acting") return act(row, jobs);
    const newest = newestOf(row, jobs);
    if (newest && newest.job_id !== row.latest_job_id && ["queued", "running"].includes(newest.status)) {
      if (row.state === "recovering" && newest.status === "queued" && now() - row.first_failed_at >= RECOVERY_WINDOW_MS) return settle(row, "queued");
      // "live": a run of it was seen, so whatever it ends as, this was not a start that never happened
      return void ((row.state === "retrying" && row.step === "live") || run(SQL.set, "retrying", "live", now(), row.id));
    }
    if (row.state === "retrying") {
      // the ledger settles a success and takes up a new failure; this is a start no run shows yet, or a run that ended some other way
      if (row.step === "live") return void run(SQL.set, "recovering", null, null, row.id);
      if (row.item_id && get(SQL.dispatch, row.item_id)) return void run(SQL.set, "recovering", null, null, row.id); // the tracker starts it
      if (now() - (row.step_at ?? 0) < RESTART_GRACE_MS) return;
      if (row.routine_id && (await actions.routineRanSince(row.routine_id, row.step_at))) return; // queued for a slot
      return ask(row, jobs, { cause: "unknown" }); // it never started: never a second blind start
    }
    if (row.state === "asking") {
      // only a question about the sign-in or the folder is taken down when that is back
      const asked = storedOptions(get(SQL.questionById, row.question_id) ?? {});
      if (asked.waits && (await causeGone(asked.cause, row.subject))) return void tx(() => run("UPDATE recovery SET state='recovering', step=NULL, step_at=NULL, question_id=NULL, claimed_by=NULL WHERE id=?", row.id));
      return;
    }
    if (await waitsForChat(row, jobs)) return;
    // the fix the person chose didn't hold (the same cause again at once): ask again, without it. One that held for a while is forgotten
    const failedAt = jobOf(row, jobs)?.finishedAt;
    if (row.answered_at != null && failedAt >= row.answered_at) {
      if (failedAt - row.answered_at > SAME_CAUSE_MS) {
        run("UPDATE recovery SET tried=NULL, answered_at=NULL WHERE id=?", row.id);
        row = get(SQL.row, row.id);
      } else if (sameCause(row)) return ask(row, jobs, { tried: parse(row.tried, []) });
    }
    return recover(row, jobs, newest);
  }

  // (the check's two answers are not causes the ledger records: a run that fails again after "Send the rest" is checked again)
  const sameCause = (row) => row.answered_cause === row.cause;

  async function safely(row, fn) {
    try {
      await fn();
    } catch (e) {
      log.warn?.(`[recovery] couldn't move ${row.id} on; the next pass tries again:`, e?.message ?? e);
    }
  }

  /** What a screen could show of the rows and questions: told only when it moved. */
  const shown = () => JSON.stringify([all("SELECT id,state,step,step_at,question_id,latest_job_id FROM recovery WHERE state<>'settled' ORDER BY id"), all("SELECT id,seq,options FROM recovery_question WHERE state='open' ORDER BY id")]);

  let passing = null;
  async function pass() {
    const before = shown();
    switchOn();
    await ledger.sweep();
    const jobs = await loadJobs();
    for (const seen of all(SQL.active)) {
      const row = get(SQL.row, seen.id);
      if (row && row.state !== "settled") await safely(row, () => step(row, jobs));
    }
    // a question whose every task has moved on is taken down
    for (const q of all(SQL.openQuestions)) if (!all(SQL.members, q.id).length) run(SQL.closeQuestion, "gone", null, q.id);
    if (shown() !== before) onChange();
  }

  return {
    /** One pass (never two at once). */
    tick: () => (passing ??= pass().finally(() => { passing = null; })),
    mayStart,
    mayRepeat,
    waits,
    context,
    answer: (input) => answer(input),
    dismiss: (input) => answer(input, { dismiss: true }),
  };
}
