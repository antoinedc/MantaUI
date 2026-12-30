// B's delivery extension. Same SQLite file, additive tables only; the request
// store remains the sole owner of its tables. No network/git I/O in a txn.
import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync } from "node:sqlite";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { statePath } from "../../shared/paths.mjs";
import { RequestError, refuse, requireObject } from "./errors.mjs";
import { createSnapshots, git, headOf } from "./snapshots.mjs";
import { HAS_COMMIT, checkoutState, hasNothingToBranchFrom } from "../gitState.mjs";

const active = new AsyncLocalStorage();
const untrackedActive = new AsyncLocalStorage();
export const currentRequestLaunch = () => active.getStore();
/** `{ reason }` while a launch runs untracked because no request could be attached (shown on the job). */
export const currentUntrackedLaunch = () => untrackedActive.getStore();
/** Runs `fn` as work of no tracked launch: a continuation of an existing task carries its own tracking, not the calling operation's. */
export const outsideRequestLaunch = (fn) => active.exit(fn);
export const TRACKING_FIELDS = ["source", "requestId", "requestRevision", "inputEvidenceIds", "resumeOperationId"];
const metadata = ["sessionID", "messageID", "callID", "directory"];
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
export const digest = (value) => createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : canonical(value)).digest("hex");
const publicInput = (input) => Object.fromEntries(Object.entries(input).filter(([k, v]) => !metadata.includes(k) && v !== undefined));

/** Non-consuming proof. A persisted verified call may be read after it ended,
 * but a new launch must originate in the exact running tool, not a bearer claim. */
export async function verifyRequestCall(listMessages, tool, input, { replay = false } = {}) {
  if (!input.sessionID || !input.messageID || !input.callID) refuse("NOT_BOUND", "The actual calling tool context is required", 403);
  const messages = await listMessages(input.sessionID, { limit: 200 });
  const msg = messages.find((m) => m.info?.id === input.messageID && m.info?.role === "assistant");
  const part = msg?.parts?.find((p) => p.type === "tool" && p.tool === tool && p.callID === input.callID);
  if (!part || (!replay && part.state?.status !== "running") || canonical(part.state?.input ?? {}) !== canonical(publicInput(input))) refuse("NOT_BOUND", "The calling tool input could not be verified", 403);
  return { callerAgent: msg.info.agent ?? "", model: msg.info.providerID && msg.info.modelID ? { providerID: msg.info.providerID, modelID: msg.info.modelID } : null, startedAt: part.state?.time?.start ?? null, turnMessageId: typeof msg.info.parentID === "string" && msg.info.parentID ? msg.info.parentID : null };
}

// A launch still waiting for an answer: no reply, or an unconfirmed one. The partial index holds exactly these, so the query repeats its condition word for word.
const OPEN_LAUNCH = "json_extract(data,'$.reply') IS NULL OR json_extract(data,'$.reply.code')='START_UNKNOWN'";
export const OPEN_LAUNCHES_SQL = `SELECT data FROM request_delivery WHERE kind=? AND (${OPEN_LAUNCH}) ORDER BY rowid`;

// The job records of one session, found by their index instead of reading every job record. The partial index and the query repeat the same words.
const JOB_SESSION = "json_extract(data,'$.childSessionId')";

export function createDeliveryJournal(store, path = statePath("requests", "state.sqlite")) {
  let db;
  function open() {
    if (!db) {
      store.list({ limit: 1 }); // validates/version-checks the owning schema first
      db = new DatabaseSync(path);
      db.exec("PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS request_delivery (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id))");
      db.exec(`CREATE INDEX IF NOT EXISTS request_delivery_open ON request_delivery(kind) WHERE ${OPEN_LAUNCH}`);
      db.exec(`CREATE INDEX IF NOT EXISTS request_delivery_job_child ON request_delivery(${JOB_SESSION}) WHERE kind='job'`);
    }
    return db;
  }
  return {
    get(kind, id) { const row = open().prepare("SELECT data FROM request_delivery WHERE kind=? AND id=?").get(kind, id); return row ? JSON.parse(row.data) : null; },
    /** The dispatch record an operation was reserved for (the operation's producer key is the record's key): two primary-key reads, no scan. */
    dispatchOfOperation(operationId) {
      if (typeof operationId !== "string") return null; // (a tool's input: SQLite would read an object as named parameters)
      const o = open().prepare("SELECT producer_key FROM operation WHERE id=?").get(operationId);
      return o ? this.get("dispatch", o.producer_key) : null;
    },
    /** The `dispatch` or `resume` record of an operation. A resume is keyed by its job, not by the operation's producer key, and there are few: they are read through. */
    recordOfOperation(family, operationId) {
      return family === "dispatch" ? this.dispatchOfOperation(operationId) : this.rows(family).find((r) => r.operationId === operationId) ?? null;
    },
    operationHash(id) { return open().prepare("SELECT input_hash FROM operation WHERE id=?").get(id)?.input_hash ?? null; },
    hasUnknownLaunch(request, revision) { return !!open().prepare("SELECT 1 FROM operation WHERE request_id=? AND request_revision=? AND status='unknown' LIMIT 1").get(request.requestId, revision); },
    put(kind, id, data) {
      const d = open(), serialized = JSON.stringify(data), old = d.prepare("SELECT data FROM request_delivery WHERE kind=? AND id=?").get(kind, id);
      if (old?.data === serialized) return data;
      d.prepare("INSERT INTO request_delivery VALUES (?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").run(kind, id, serialized);
      if (["projection", "notification", "notify-policy"].includes(kind)) {
        d.prepare("UPDATE meta SET revision=revision+1 WHERE id=1").run();
        if (data.request) d.prepare("UPDATE request SET record_revision=record_revision+1 WHERE id=? AND project_slug=?").run(data.request.requestId, data.request.projectSlug);
      }
      return data;
    },
    rows(kind) { return open().prepare("SELECT data FROM request_delivery WHERE kind=? ORDER BY rowid").all(kind).map((r) => JSON.parse(r.data)); },
    /** The launch records still waiting for an answer: no reply, or an unconfirmed one. The database picks them, so the long history of replied launches is never parsed. */
    openLaunches(kind) { return open().prepare(OPEN_LAUNCHES_SQL).all(kind).map((r) => JSON.parse(r.data)); },
    jobsOfChild(sessionId) { return open().prepare(`SELECT data FROM request_delivery WHERE kind='job' AND ${JOB_SESSION}=? ORDER BY rowid`).all(sessionId).map((r) => JSON.parse(r.data)); },
    entries(kind) { return open().prepare("SELECT id,data FROM request_delivery WHERE kind=? ORDER BY rowid").all(kind).map((r) => ({ id: r.id, data: JSON.parse(r.data) })); },
    /** The snapshots retention may act on: pinned by a ref, not pruned, their work ended at or before `cutoff`. The database picks them, so
     * the thousands of records that aren't due are never parsed. A receipt with no ref (a directory) is never one. */
    duePins(cutoff) {
      return open().prepare(`SELECT s.id,s.data FROM request_delivery s JOIN request_delivery t ON t.kind='terminal' AND t.id=s.id
        WHERE s.kind='snapshot' AND coalesce(json_extract(s.data,'$.ref'),'')<>'' AND coalesce(json_extract(s.data,'$.pruned'),0)=0
        AND json_type(t.data,'$.at') IN ('integer','real') AND json_extract(t.data,'$.at')<=? ORDER BY s.rowid`).all(cutoff).map((r) => ({ id: r.id, data: JSON.parse(r.data) }));
    },
    /** True when no operation of the request is still going (prepared, launching, started, unknown or waiting to bind). An operation still
     * waiting to bind has no request yet, so it could end up on any: while one exists no request can be shown to be settled. */
    requestSettled(requestId) {
      const d = open();
      return !d.prepare("SELECT 1 FROM operation WHERE request_id=? AND status NOT IN ('terminal','never_started') LIMIT 1").get(requestId)
        && !d.prepare("SELECT 1 FROM operation WHERE request_id IS NULL AND status='pending_binding' LIMIT 1").get();
    },
    transaction(fn) { const d = open(); d.exec("BEGIN IMMEDIATE"); try { const out = fn(); d.exec("COMMIT"); return out; } catch (e) { d.exec("ROLLBACK"); throw e; } },
    rebindExecution(attemptId, predecessor, successor) {
      const d = open(); d.exec("BEGIN IMMEDIATE");
      try {
        const a = d.prepare("SELECT * FROM attempt WHERE id=?").get(attemptId);
        if (!a || ![predecessor, successor].includes(a.session_id)) refuse("NOT_BOUND", "The handoff attempt changed", 403);
        d.prepare("UPDATE attempt SET session_id=? WHERE id=?").run(successor, attemptId);
        d.prepare("UPDATE operation SET child_session_id=? WHERE id=?").run(successor, a.operation_id);
        d.prepare("INSERT INTO request_delivery VALUES ('execution-handoff',?,?) ON CONFLICT(kind,id) DO NOTHING").run(predecessor, JSON.stringify({ attemptId, predecessor, successor }));
        d.prepare("UPDATE meta SET revision=revision+1 WHERE id=1").run();
        d.exec("COMMIT");
      } catch (e) { d.exec("ROLLBACK"); throw e; }
    },
    reserveResume(job) {
      const d = open(), key = canonical([job.id, job.attempt, job.childSessionID]);
      d.exec("BEGIN IMMEDIATE");
      try {
        const previous = d.prepare("SELECT data FROM request_delivery WHERE kind='resume' AND id=?").get(key);
        const prior = previous ? JSON.parse(previous.data) : null;
        if (prior) {
          const op = d.prepare("SELECT status FROM operation WHERE id=?").get(prior.operationId);
          if (op && op.status !== "never_started") { d.exec("COMMIT"); return prior; }
        }
        const a = d.prepare("SELECT * FROM attempt WHERE id=? AND session_id=?").get(job.requestTracking.attemptId, job.childSessionID);
        const old = a && d.prepare("SELECT * FROM operation WHERE id=?").get(a.operation_id);
        const r = a && d.prepare("SELECT r.revision,e.enabled FROM request r JOIN enrollment e ON e.id=r.enrollment_id WHERE r.id=?").get(a.request_id);
        if (!old || !r?.enabled || r.revision !== a.request_revision) refuse("REVISION_CONFLICT", "Tracking is off or this paused attempt has an older request revision", 409);
        const id = (prefix) => `${prefix}_${randomUUID()}`;
        const operationId = id("op"), attemptId = id("att"), childSessionId = id("ses"), launchMessageId = id("msg");
        d.prepare("UPDATE operation SET status='terminal' WHERE id=?").run(old.id);
        d.prepare("UPDATE attempt SET status='paused' WHERE id=?").run(a.id);
        d.prepare("INSERT INTO operation (id,producer_key,input_hash,enrollment_id,request_id,request_revision,source_span,intent,agent,status,attempt_id,child_session_id,job_id,launch_message_id,result_message_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(operationId, canonical(["job-resume", key, operationId]), old.input_hash, old.enrollment_id, old.request_id, old.request_revision, old.source_span, old.intent, old.agent, "prepared", attemptId, childSessionId, job.id, launchMessageId, job.completionMessageId);
        d.prepare("INSERT INTO attempt (id,operation_id,request_id,request_revision,session_id,agent,inputs,status) VALUES (?,?,?,?,?,?,?,?)").run(attemptId, operationId, a.request_id, a.request_revision, childSessionId, a.agent, a.inputs, "prepared");
        const rec = { operationId, key, jobId: job.id, parentOperationId: old.id, actor: "agent", requestTracking: { ...job.requestTracking, operationId, attemptId } };
        d.prepare("INSERT INTO request_delivery VALUES ('resume',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").run(key, JSON.stringify(rec));
        d.prepare("UPDATE meta SET revision=revision+1 WHERE id=1").run();
        d.exec("COMMIT"); return rec;
      } catch (e) { d.exec("ROLLBACK"); throw e; }
    },
    /**
     * Request tracking for another ROUND of a finished tracked job: the same session and worktree, a new job. The session's current attempt is over, so it gives the session up (its `session_id`
     * becomes a retired name, the one place that is unique) and a NEW operation and attempt, on the same request, take it over, `started` (the round is about to run). The new job's receipt is
     * written by `jobPrepared` as for any launch. Returns the round's tracking, or null when the session's attempt isn't this task's, or tracking is off: the round then runs untracked.
     * One transaction; `releaseRound` undoes it if the round never started.
     */
    reserveRound(old, round) {
      const d = open(), t = old.requestTracking;
      d.exec("BEGIN IMMEDIATE");
      try {
        const a = d.prepare("SELECT * FROM attempt WHERE session_id=?").get(old.childSessionID);
        const prev = a && d.prepare("SELECT * FROM operation WHERE id=?").get(a.operation_id);
        const r = a && d.prepare("SELECT r.revision,e.enabled FROM request r JOIN enrollment e ON e.id=r.enrollment_id WHERE r.id=?").get(a.request_id);
        if (!prev || !r?.enabled || a.request_id !== t?.request?.requestId) { d.exec("ROLLBACK"); return null; }
        const id = (prefix) => `${prefix}_${randomUUID()}`;
        const operationId = id("op"), attemptId = id("att");
        d.prepare("UPDATE attempt SET session_id=? WHERE id=?").run(`${a.session_id}~ended:${a.id}`, a.id);
        d.prepare("INSERT INTO operation (id,producer_key,input_hash,enrollment_id,request_id,request_revision,source_span,intent,agent,status,attempt_id,child_session_id,job_id,launch_message_id,result_message_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
          .run(operationId, canonical(["job-round", round.jobId, operationId]), prev.input_hash, prev.enrollment_id, prev.request_id, r.revision, prev.source_span, prev.intent, prev.agent, "started", attemptId, old.childSessionID, round.jobId, round.launchMessageId, round.resultMessageId ?? prev.result_message_id);
        d.prepare("INSERT INTO attempt (id,operation_id,request_id,request_revision,session_id,agent,inputs,status,started_at) VALUES (?,?,?,?,?,?,?,?,?)").run(attemptId, operationId, a.request_id, r.revision, old.childSessionID, a.agent, "[]", "started", Date.now());
        const binding = d.prepare("SELECT data FROM request_delivery WHERE kind='session-binding' AND id=?").get(old.childSessionID)?.data ?? null; // (`jobPrepared` points it at the round; undone with it)
        d.prepare("INSERT INTO request_delivery VALUES ('round',?,?)").run(operationId, JSON.stringify({ operationId, jobId: round.jobId, previousAttemptId: a.id, previousSession: a.session_id, retiredSession: `${a.session_id}~ended:${a.id}`, previousBinding: binding }));
        d.prepare("UPDATE meta SET revision=revision+1 WHERE id=1").run();
        d.exec("COMMIT");
        return { requestTracking: { ...t, requestRevision: r.revision, operationId, attemptId, inputEvidenceIds: [] }, inputHash: prev.input_hash };
      } catch (e) { d.exec("ROLLBACK"); throw e; }
    },
    /** A round whose launch never got as far as sending: its operation and attempt are removed and the session's previous attempt has it back. Idempotent. */
    releaseRound(operationId) {
      const d = open(), row = d.prepare("SELECT data FROM request_delivery WHERE kind='round' AND id=?").get(operationId);
      if (!row) return false;
      const x = JSON.parse(row.data);
      d.exec("BEGIN IMMEDIATE");
      try {
        d.prepare("DELETE FROM attempt WHERE operation_id=?").run(operationId);
        d.prepare("DELETE FROM operation WHERE id=?").run(operationId);
        d.prepare("UPDATE attempt SET session_id=? WHERE id=? AND session_id=?").run(x.previousSession, x.previousAttemptId, x.retiredSession);
        d.prepare("DELETE FROM request_delivery WHERE kind='job' AND id=?").run(x.jobId); // the round's receipt, if its preparation got that far
        if (x.previousBinding) d.prepare("INSERT INTO request_delivery VALUES ('session-binding',?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").run(x.previousSession, x.previousBinding);
        d.prepare("DELETE FROM request_delivery WHERE kind='round' AND id=?").run(operationId);
        d.prepare("UPDATE meta SET revision=revision+1 WHERE id=1").run();
        d.exec("COMMIT");
        return true;
      } catch (e) { d.exec("ROLLBACK"); throw e; }
    },
    close() { db?.close(); db = undefined; },
  };
}

// Whether an ended job record's failed result goes to its chat (`completionDelivery` set, and not "not-needed").
const resultSentBy = (job) => !!job.completionDelivery && job.completionDelivery !== "not-needed";

export function createRequestDelivery({ store, path, listMessages, readJobs, readChild, readPrompt, repositoryOf, moveSession, moveWait = {}, isLed = async () => false, snapshots: suppliedSnapshots, snapshotRoot, now = Date.now, warn = console.warn }) {
  const journal = createDeliveryJournal(store, path);
  const snapshots = suppliedSnapshots ?? createSnapshots({ root: snapshotRoot, journal, now, warn });
  const owners = new Set();
  let onChanged = () => {};
  const keyOf = (b) => canonical([b.sessionID, b.messageID, b.callID]);
  function contextOrNull(sessionId) {
    try { return store.context({ sessionId }); } catch (e) { if (e.code === "not_found") return null; throw e; }
  }
  function inputsFor(op, input) {
    const ids = input.inputEvidenceIds ?? [];
    const evidence = store.scopedEvidence({ sessionId: input.sessionID, request: op.request, requestRevision: op.requestRevision, ids });
    return evidence;
  }
  const tracking = (op, input) => ({ request: op.request, requestRevision: op.requestRevision, operationId: op.operationId, attemptId: op.attemptId, inputEvidenceIds: input.inputEvidenceIds ?? [], ...(input.project ? { targetProject: input.project } : {}) });
  // `fallback(reason)` (a live call only) launches the same work untracked when the reservation can't carry it; a recovery
  // pass has no live call and never launches untracked work on its own.
  async function settleUntracked(rec, fallback, reason) {
    // Held while the untracked launch runs, so a retry arriving meanwhile sees it in flight instead of a never-started operation.
    const held = !owners.has(rec.operationId);
    if (held) owners.add(rec.operationId);
    try {
      // The untracked launch has no state of its own in the store (the operation stays never_started whatever it does), so the
      // record carries it: an unconfirmed marker is written BEFORE any effect and only a returned answer replaces it. If it can't
      // be written nothing is launched (the error surfaces); if the launch throws, or its answer can't be saved, the marker stays
      // and the operation is never replayed.
      const guard = unknown({ operationId: rec.operationId });
      journal.put("dispatch", rec.key, { ...rec, untracked: reason, reply: guard });
      let reply;
      try { reply = await fallback(reason); } catch (e) {
        warn("[requests] an untracked launch failed with its outcome unknown; it won't be replayed:", e?.code ?? e?.message ?? "error");
        return guard;
      }
      try { journal.put("dispatch", rec.key, { ...rec, untracked: reason, reply }); } catch (e) { warn("[requests] couldn't record an untracked launch's answer; the operation stays unconfirmed:", e?.code ?? e?.message); }
      return reply;
    } finally { if (held) owners.delete(rec.operationId); }
  }
  // What a person is told about a launch that never started and has no recorded reason. It never blames tracking: tracking can't refuse a launch.
  const NEVER_STARTED = "This launch was refused before anything started, and the reason wasn't recorded. Retry it by its operation id";
  async function launchRecord(rec, launch, fallback = null) {
    if (rec.reply && rec.reply.code !== "START_UNKNOWN") return rec.reply;
    let op = store.resolvePending(rec.operationId);
    if (op.status === "pending_binding") {
      if (!fallback) return { ok: true, status: op.status, operationId: op.operationId };
      store.abandonPending(op.operationId);
      return settleUntracked(rec, fallback, "the request's classification is still pending");
    }
    if (op.status === "never_started") {
      // A record that still holds START_UNKNOWN here is an untracked launch whose outcome was never confirmed: not proof of anything.
      if (rec.reply) return rec.reply;
      const refusal = journal.get("dispatch-refusal", op.operationId);
      if (fallback) return settleUntracked(rec, fallback, refusal?.error ?? "the request reservation couldn't be bound");
      const reply = refusal ?? { ok: false, code: "never_started", error: NEVER_STARTED, launchState: "never_started", operationId: op.operationId };
      journal.put("dispatch", rec.key, { ...rec, reply });
      return reply;
    }
    if (owners.has(op.operationId)) return { ok: false, code: "OPERATION_PENDING", operationId: op.operationId, error: "This operation is being reconciled" };
    if (op.status !== "prepared") return unknown(op);
    const acceptedInput = rec.acceptedInput ?? rec.input;
    owners.add(op.operationId);
    let namesVersion = false;
    try {
      const evidence = inputsFor(op, acceptedInput);
      // A launch that names a code version starts from exactly that version, in a fresh checkout prepared BEFORE it starts.
      const codeVersion = evidence.find((e) => e.kind === "code-version");
      namesVersion = !!codeVersion;
      const checkout = codeVersion ? await snapshots.prepare({ operation: op, revision: codeVersion, input: rec.input }) : null;
      if (codeVersion && !checkout) refuse("unavailable", "The code version's checkout could not be prepared", 503);
      // `abandonLaunch`: the launch took back everything it made before any child session existed, so nothing started. `tracking` says
      // the cause was the tracking itself (not a refusal of the work), which starts the same work untracked.
      let abandoned = null;
      // `continuesTask`: the launch is another round of an existing task, which carries its own tracking (`reserveRound`).
      let continued = false;
      const ticket = { operation: op, inputHash: journal.operationHash(op.operationId), requestTracking: tracking(op, acceptedInput), verified: rec.verified, tool: rec.tool, input: rec.input, checkout, delivery: api,
        beginLaunch() { op = store.transitionOperation(op.operationId, "launching"); },
        abandonLaunch(info) { op = store.transitionOperation(op.operationId, "never_started"); abandoned = info; },
        continuesTask() { continued = true; },
      };
      const res = await active.run(ticket, () => launch(rec.input));
      if (continued) {
        // The operation this call reserved never starts, so it is closed. The receipt says what the continuation answered: a replay reads it and starts nothing.
        store.transitionOperation(op.operationId, "never_started");
        const reply = res?.ok
          ? { ...res, status: res.queued ? "queued" : "started", operationId: op.operationId }
          : { ...res, ok: false, code: res?.code ?? "conflict", operationId: op.operationId, launchState: "never_started" };
        journal.put("dispatch", rec.key, { ...rec, reply });
        onChanged(op.request);
        return reply;
      }
      // The task was stopped while this call was still asking for a machine: the stop settled the operation, so there is nothing to move.
      if (op.status === "launching" && (!res?.ok || res.queued) && ["never_started", "terminal"].includes(store.resolvePending(op.operationId).status)) {
        const reply = { ok: false, code: "never_started", operationId: op.operationId, launchState: "never_started", error: res?.ok ? "The task was stopped before it started" : (res?.error ?? "The task was stopped before it started") };
        journal.put("dispatch", rec.key, { ...rec, reply });
        return reply;
      }
      if (!res?.ok) {
        if (abandoned) {
          if (abandoned.tracking && fallback) return settleUntracked(rec, fallback, `the tracked launch couldn't be prepared (${abandoned.reason})`);
          const reply = { ...res, ok: false, code: res?.code ?? "unavailable", operationId: op.operationId, launchState: "never_started", error: res?.error ?? abandoned.reason };
          journal.put("dispatch", rec.key, { ...rec, reply });
          return reply;
        }
        if (op.status === "prepared") {
          store.transitionOperation(op.operationId, "never_started");
          const reply = { ...res, ok: false, code: res?.code ?? "permission", operationId: op.operationId, launchState: "never_started", error: res?.error ?? "The launch was refused before any effects" };
          journal.put("dispatch", rec.key, { ...rec, reply });
          return reply;
        }
        // Authorization/approval remains owned by the existing launch path.
        // A missing job receipt isn't proof no side effect occurred.
        const reply = unknown(op);
        store.transitionOperation(op.operationId, "unknown");
        journal.put("dispatch", rec.key, { ...rec, refusal: res?.error ?? "Launch wasn't confirmed", reply });
        return reply;
      }
      if (res.queued && res.duplicate && op.status === "prepared") {
        // The same work is already queued for this chat: this call is the record it already has, and its own operation never started.
        store.transitionOperation(op.operationId, "never_started");
        const reply = { ...res, ok: true, status: "queued", operationId: op.operationId, launchState: "never_started" };
        journal.put("dispatch", rec.key, { ...rec, reply });
        return reply;
      }
      if (op.status !== "launching") refuse("unavailable", "The job launch didn't cross its verified reservation boundary", 503);
      if (res.uncertain) { store.transitionOperation(op.operationId, "unknown"); return unknown(op); }
      if (res.queued) {
        // The box keeps the launch until a slot frees: nothing started, so the operation stays `launching`. `queuedStarted` moves it on when the
        // task starts, `cancelQueued` gives it back when the task is taken away; the task's end settles it from either.
        const reply = { ...res, ok: true, status: "queued", operationId: op.operationId };
        journal.put("dispatch", rec.key, { ...rec, reply });
        return reply;
      }
      op = store.transitionOperation(op.operationId, "started");
      const reply = { ...res, ok: true, status: "started", ...op };
      journal.put("dispatch", rec.key, { ...rec, reply });
      onChanged(op.request);
      return reply;
    } catch (e) {
      if (op.status === "launching") {
        store.transitionOperation(op.operationId, "unknown");
        journal.put("dispatch", rec.key, { ...rec, error: String(e.message) });
        return unknown(op);
      }
      if (op.status === "prepared") {
        store.transitionOperation(op.operationId, "never_started");
        // Nothing was launched yet: the tracked preparation failed, so the work starts untracked instead of being refused. Not a launch that
        // names a code version: untracked it would start from somewhere else, so it is refused with the reason instead.
        if (fallback && !namesVersion) return await settleUntracked(rec, fallback, `the tracked launch couldn't be prepared (${e?.message ?? "error"})`); // awaited: `finally` must not release the operation while the fallback runs
        const why = namesVersion ? `The code version this launch names isn't available (${String(e?.message ?? e).split("\n")[0].slice(0, 160)}); nothing was started` : "The request input couldn't be prepared; continue in chat";
        const reply = { ok: false, code: e.code ?? "unavailable", error: e instanceof RequestError ? e.message : why, operationId: op.operationId, launchState: "never_started" };
        journal.put("dispatch", rec.key, { ...rec, reply });
        return reply;
      }
      throw e;
    } finally { owners.delete(op.operationId); }
  }
  function unknown(op) { return { ok: false, code: "START_UNKNOWN", operationId: op.operationId, retryable: true, error: "Couldn't confirm this started. Manta is checking; it hasn't started another" }; }
  // Tracking never stands in the way of a launch (user rule): when no request can be attached, the work starts untracked and
  // the reason is logged and stamped on the job. Only non-tracking checks refuse (the launch path's own permission/ownership
  // checks, and a replay of the same call with a different input).
  // `resumed` ({ tool, input, verified }): the launch runs a retried operation's stored input; the launch path trusts this proof
  // of the live retry call instead of re-reading a call whose input differs from the stored one.
  async function launchUntracked({ tool, input, launch, key, hash }, reason, resumed = null) {
    warn(`[requests] ${tool} launched untracked: ${reason}`);
    const plain = { ...input };
    for (const k of TRACKING_FIELDS) delete plain[k];
    // A launch path that marks its boundary (`startJob` arms the ticket and calls `beginLaunch` where its effects begin, as it does
    // for a tracked launch) lets a refusal that came back before it say so: it provably started nothing, so a retry may run it again.
    // A path that doesn't mark it is never assumed clean.
    const ticket = { reason, armed: false, crossed: false, arm() { this.armed = true; }, beginLaunch() { this.crossed = true; }, ...(resumed ? { resumed } : {}) };
    const res = await untrackedActive.run(ticket, () => launch(plain));
    const refusedClean = res && typeof res === "object" && res.ok === false && ticket.armed && !ticket.crossed;
    const reply = res && typeof res === "object" ? { ...res, ...(refusedClean ? { launchState: "never_started" } : {}), tracking: { state: "untracked", reason } } : res;
    if (key && reply?.ok) { try { journal.put("dispatch-untracked", key, { hash, reason, reply }); } catch (e) { warn("[requests] couldn't record an untracked launch:", e?.code ?? e?.message); } }
    return reply;
  }
  // ---- retrying an operation by its id (`resumeOperationId`)
  // A retry names an operation of this conversation and runs ITS STORED input, never the retry's: the words of a brief (and a title, the
  // sub-line and how the ask is named) may differ on a retry, every other field that is given must be what was stored (a different agent,
  // project, model or tool is a different launch and is refused). Tracking hints are ignored. The retry's own call is still verified.
  const RETRY_TEXT_FIELDS = ["brief", "prompt", "title", "now", "ask"];
  const sameIntent = (stored, input) => Object.keys(publicInput(input))
    .filter((k) => k !== "resumeOperationId" && !TRACKING_FIELDS.includes(k) && !RETRY_TEXT_FIELDS.includes(k))
    .every((k) => canonical(stored[k]) === canonical(input[k]));
  // Only an operation that PROVABLY never started may run again: its status says so (the launch boundary was never crossed) and its
  // recorded reply, if any, is a clean refusal. A started reply, an unconfirmed launch and work that started untracked stay as they are.
  // The first retry to reopen it wins (a compare-and-swap in the store); the reply that blocked it is dropped.
  function reopenIfNeverStarted(rec) {
    const op = store.resolvePending(rec.operationId);
    const cleanRefusal = !rec.reply || (rec.reply.ok === false && rec.reply.launchState === "never_started");
    if (op.status !== "never_started" || !cleanRefusal) return rec;
    // The blocking reply is dropped first: if that can't be saved nothing changed, and a reopened operation never keeps a stale refusal.
    const { reply: _refusal, untracked: _reason, ...fresh } = rec;
    journal.put("dispatch", rec.key, fresh);
    store.reopenNeverStarted(rec.operationId);
    return fresh;
  }
  async function resumeOperation({ tool, input, launch }) {
    const find = () => { const r = journal.dispatchOfOperation(input.resumeOperationId); return r?.input.sessionID === input.sessionID ? r : null; };
    const original = find();
    if (!original) refuse("not_found", "That operation isn't known to this conversation; nothing was started", 404);
    if (original.tool !== tool || !sameIntent(original.input, input)) refuse("idempotency_conflict", "The resumed operation input changed", 409);
    const verified = await verifyRequestCall(listMessages, tool, input);
    const reworded = RETRY_TEXT_FIELDS.some((k) => input[k] !== undefined && canonical(input[k]) !== canonical(original.input[k]));
    // No await from here until the launch is claimed: of two retries, the second finds the first's claim.
    const current = find() ?? original;
    if (owners.has(current.operationId)) return { ok: false, code: "OPERATION_PENDING", operationId: current.operationId, error: "This operation is being reconciled" };
    const rec = { ...reopenIfNeverStarted(current), verified };
    const tracked = store.enrollment(input.sessionID)?.enabled;
    const fallback = (reason) => launchUntracked({ tool, input: current.input, launch, key: current.key, hash: current.hash }, tracked ? reason : "tracking is off for this conversation", { tool, input: current.input, verified });
    const reply = await launchRecord(rec, launch, fallback);
    return reworded && reply && typeof reply === "object" ? { ...reply, resume: { usedOriginalInput: true } } : reply;
  }
  // `proof`: the verified-call facts of a launch the BOX makes for the person (`redispatch`), which has no running tool call to read: the original call's own proof. Never from a client.
  async function dispatch({ tool, input, launch, proof = null }) {
    const key = keyOf(input), hash = digest({ tool, input }), call = { tool, input, launch, key, hash };
    const fallback = (reason) => launchUntracked(call, reason, proof ? { tool, input, verified: proof } : null);
    let prior, priorUntracked, ctx;
    try {
      prior = journal.get("dispatch", key);
      priorUntracked = prior ? null : journal.get("dispatch-untracked", key);
      ctx = contextOrNull(input.sessionID);
    } catch (e) {
      return fallback(`the tracking store is unavailable (${e?.code ?? e?.message ?? "error"})`);
    }
    // An identical replay returns what the first call got; the same call with a different input is still refused.
    if (prior || priorUntracked) {
      if ((prior ?? priorUntracked).hash !== hash) refuse("idempotency_conflict", "This operation input changed", 409);
      return prior ? launchRecord(prior, launch, fallback) : priorUntracked.reply;
    }
    if (input.resumeOperationId) return resumeOperation({ tool, input, launch });
    const asked = TRACKING_FIELDS.some((k) => input[k] !== undefined);
    // Absent and switched off are different facts; both leave the launch untracked, neither refuses it.
    if (!ctx || !ctx.enabled) return asked ? fallback(ctx ? "tracking is off for this conversation" : "this conversation isn't tracked") : launch(input);
    if (ctx.attempt) return fallback("the caller is itself a tracked task");
    let verified = proof;
    if (!verified) try { verified = await verifyRequestCall(listMessages, tool, input); } catch (e) { return fallback(`the calling tool couldn't be verified (${e?.message ?? "error"})`); }
    let rec;
    try {
      let hint = { source: input.source, requestId: input.requestId };
      let continuationOperationId = null;
      const continues = input.continueJob || (tool === "delegate_send" ? input.id : null);
      if (continues && readJobs) {
        try {
          const old = (await readJobs()).find((j) => j.id === continues && j.parentSessionID === input.sessionID && !["running", "paused"].includes(j.status));
          const previous = old?.requestTracking && (journal.get("round", old.requestTracking.operationId) ?? journal.recordOfOperation("dispatch", old.requestTracking.operationId) ?? journal.recordOfOperation("resume", old.requestTracking.operationId));
          if (previous) {
            continuationOperationId = old.requestTracking.operationId;
            hint = { source: input.source ?? previous.acceptedInput?.source ?? previous.input?.source, requestId: input.requestId ?? old.requestTracking.request.requestId };
          }
        } catch (e) { warn("[requests] couldn't read the continued task:", e?.code ?? e?.message); }
      }
      const before = Number.isSafeInteger(verified.startedAt) ? verified.startedAt : now();
      const target = store.attachTarget({ sessionId: input.sessionID, source: hint.source, requestId: hint.requestId, turnMessageId: verified.turnMessageId, before, project: input.project || null, title: input.title || "" });
      if (!target.requestId) return fallback(target.reason);
      const acceptedInput = { ...input, source: target.source, requestId: target.requestId, requestRevision: target.requestRevision };
      const facts = { key, hash, tool, input, acceptedInput, verified, attachedBy: target.why };
      try {
        const op = store.reserveOperation({ sessionId: input.sessionID, messageId: input.messageID, callId: input.callID, agent: input.agent || input.subagent_type || "general", source: target.source, requestId: target.requestId, requestRevision: target.requestRevision, inputEvidenceIds: input.inputEvidenceIds, continuationOperationId, dispatchRecord: facts, intent: { tool, input: publicInput(input) }, direct: true });
        rec = { ...facts, operationId: op.operationId };
      } catch (e) {
        // A reservation that did commit (a stop right after it) is the call's operation: continue it rather than start another.
        rec = journal.get("dispatch", key);
        if (!rec) return fallback(`no request could take this launch (${e?.message ?? "error"})`);
      }
    } catch (e) {
      return fallback(`tracking failed (${e?.message ?? "error"})`);
    }
    return launchRecord(rec, launch, fallback);
  }
  // ---- starting a failed handed-off task again, for the person (`work:run-again`)
  // The launch a failed run came from, as its conversation made it: the `agent_handoff` call's stored input (the brief as the lead wrote it) and the proof of that call. Found from the run's `job` receipt
  // by primary keys alone. null when none is kept: the task was launched untracked (no receipt), or by another tool.
  const RERUN_FIELDS = ["sessionID", "agent", "title", "brief", "model", "effort", "project", "base", "source", "requestId", "ask"];
  function storedLaunchOf(jobId) {
    const operationId = journal.get("job", jobId)?.tracking?.operationId;
    const rec = operationId ? journal.dispatchOfOperation(operationId) : null;
    if (!rec || rec.tool !== "agent_handoff" || !rec.verified || typeof rec.input?.brief !== "string" || typeof rec.input?.sessionID !== "string") return null;
    // a fix round (`continueJob`) continues its task's branch: starting its words alone on a fresh branch would not be the task
    if (rec.input.continueJob) return null;
    return rec;
  }
  /** Can the box start this failed run's task again from the brief it was handed? */
  function canRedispatch(jobId) { return storedLaunchOf(jobId) !== null; }
  /**
   * The same hand-off again as a NEW run: the stored brief to the same agent, project and request, naming `item`, on a fresh branch, through the ordinary tracked launch (a new operation on the request, a new job).
   * The call has no running tool to verify, so it runs under the original call's own proof, with a call id of its own. Returns what the launch returns (`{ ok, jobId, … }` or a refusal sentence).
   */
  async function redispatch({ jobId, item, launch }) {
    const rec = storedLaunchOf(jobId);
    if (!rec) refuse("not_found", "The brief that task started from isn't kept, so the box can't start it again from here. Ask Manta in the project's conversation to run it again", 404);
    const accepted = rec.acceptedInput ?? rec.input;
    const input = { ...Object.fromEntries(RERUN_FIELDS.filter((k) => accepted[k] !== undefined).map((k) => [k, accepted[k]])), messageID: `msg_${randomUUID()}`, callID: `call_${randomUUID()}`, ...(item ? { item } : {}) };
    return dispatch({ tool: "agent_handoff", input, launch, proof: rec.verified });
  }
  function record(t, sourceKey, kind, summary, payload, at) {
    return store.recordEvidence({ ...t, sourceKey, kind, summary, payload, observedAt: at });
  }
  async function jobPrepared(job) {
    const t = job.requestTracking;
    if (!t) return;
    // (a round of a finished task has its own row, written with its reservation: `reserveRound`)
    const rec = journal.get("round", t.operationId) ?? journal.recordOfOperation("dispatch", t.operationId) ?? journal.recordOfOperation("resume", t.operationId);
    const op = rec && store.resolvePending(t.operationId);
    if (!op || op.childSessionId !== job.childSessionID || op.jobId !== job.id || op.launchMessageId !== job.launch?.messageId) refuse("NOT_BOUND", "The job doesn't match its durable request reservation", 403);
    const before = await startOf(job.executionDirectory);
    const repo = await validateDirectory(job.parentDirectory, t);
    const named = job.requestCheckout ?? job.requestReviewCheckout; // the older name of the same persisted field
    if (named && before.treeSha !== named.treeSha) refuse("changed", "The job checkout differs from its input revision", 409);
    journal.put("job", job.id, { jobId: job.id, childSessionId: job.childSessionID, tracking: t, repo, before, directory: job.executionDirectory, parentDirectory: job.parentDirectory, at: now() });
    journal.put("session-binding", job.childSessionID, { jobId: job.id, attemptId: t.attemptId, operationId: t.operationId });
  }
  // Where the work starts from. A folder with no commit (no repository, or none yet) has no start to compare with: the work began with
  // no commit, so every commit it leaves is new. Never an error, and never a reason not to track.
  async function startOf(directory) {
    // (The commit and tree it is on, as they are: a checkout that already holds untracked files or tracks a link is still a start.)
    return hasNothingToBranchFrom(await checkoutState((args) => git(directory, args))) ? { commitSha: null, treeSha: null, dirty: null } : headOf(directory);
  }
  async function validateDirectory(directory, tracking) {
    const repo = await repositoryOf?.(directory);
    // A request may be about another project than its conversation's (an explicit handoff project, or the inferred one).
    let allowed = [tracking.request.projectSlug, tracking.targetProject];
    try { allowed = [...allowed, ...store.requestProjects(tracking.request)]; } catch { /* the labels are optional */ }
    if (!repo || !allowed.includes(repo.slug) || typeof repo.canonicalId !== "string") refuse("not_found", "The execution folder isn't the enrolled request project", 404);
    return { projectSlug: repo.slug, canonicalIdAtCapture: repo.canonicalId };
  }
  const REPORT_FIELDS = ["sessionID", "messageID", "callID", "directory", "text", "label", "requestId", "codeVersionId", "refersTo"];
  const ONLY_WORK_OR_LEAD = "Only tracked work or Manta's lead can report on a request";
  // A report is the agent's own words about its work: free text, an optional label in its own words, optionally the code version it is
  // about and earlier reports it refers to. Nothing here reads an agent's name or role, compares who wrote what, or asks for a next step.
  async function report(input) {
    requireObject(input, REPORT_FIELDS, ["sessionID", "messageID", "callID", "text"]);
    const key = keyOf(input), prior = journal.get("report", key);
    const verified = await verifyRequestCall(listMessages, "request_report", input, { replay: !!prior });
    if (prior) {
      if (prior.hash !== digest(input)) refuse("SOURCE_CONFLICT", "The reported tool input changed", 409);
      return prior.reply;
    }
    const { text, label = null, codeVersionId = null, refersTo = [] } = input;
    if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > 8192) refuse("invalid_input", "A report needs text of at most 8 KiB");
    if (label !== null && (typeof label !== "string" || !label.trim() || label.length > 40 || /[\u0000-\u001f\u007f]/.test(label))) refuse("invalid_input", "A report label is plain text of 1 to 40 characters");
    if (!Array.isArray(refersTo) || refersTo.some((id) => typeof id !== "string")) refuse("invalid_input", "A report can only refer to earlier report IDs");
    const ctx = contextOrNull(input.sessionID);
    if (!ctx || (!ctx.attempt && !(await isLed(input.sessionID)))) refuse("NOT_BOUND", ONLY_WORK_OR_LEAD, 403);
    const scope = store.scopeForReport({ sessionId: input.sessionID, requestId: input.requestId });
    const version = codeVersionId === null ? null : store.codeVersion(scope.request, codeVersionId);
    if (codeVersionId !== null && !version) refuse("invalid_input", "That code version isn't part of this request");
    // Two plain facts about the reporting work's own checkout, taken now: it began on the named code version, and it still is
    // what it began as. A lead has no checkout, so neither applies to it.
    const prepared = scope.attemptId ? journal.jobsOfChild(input.sessionID).find((j) => j.tracking.attemptId === scope.attemptId) : null;
    const startedFromCodeVersion = version && prepared ? prepared.before.commitSha === version.payload.commitSha : null;
    let checkoutUnchanged = null;
    if (prepared && prepared.before.commitSha !== null) {
      const tree = await headOf(prepared.directory);
      checkoutUnchanged = tree.commitSha === prepared.before.commitSha && tree.treeSha === prepared.before.treeSha && !(await git(prepared.directory, ["status", "--porcelain", "--untracked-files=all"]));
    }
    const at = now();
    const first = text.split("\n").find((l) => l.trim())?.trim().slice(0, 300) ?? "";
    const saved = store.recordEvidence({ request: scope.request, requestRevision: scope.requestRevision, attemptId: scope.attemptId, sourceKey: `report:${key}`, kind: "report", summary: first,
      payload: { text, label, codeVersionId, refersTo, agent: scope.agent ?? (verified.callerAgent || null), startedFromCodeVersion, checkoutUnchanged }, observedAt: at });
    const reply = { v: 1, ok: true, reportId: saved.id };
    journal.put("report", key, { hash: digest(input), reply });
    onChanged(scope.request);
    return reply;
  }
  async function afterJobEnded(job) {
    if (!job.requestTracking) return;
    const prepared = journal.get("job", job.id);
    if (!prepared) {
      // Its launch was never bound (the tracked preparation stopped before a session existed): no start, no checkout and no work to
      // record, and nothing here may hold back its result. What the request holds for it is settled as never started.
      warn(`[requests] ${job.id} ended with no recorded launch; nothing to record`);
      try {
        // A kept record of a launch the box released names an operation a retry has since given to a newer job: it settles nothing.
        if (store.resolvePending(job.requestTracking.operationId).jobId === job.id) abandonReservation(job.requestTracking.operationId, "The task's launch was never completed; nothing was started", { resultSent: resultSentBy(job) });
      } catch (e) { warn(`[requests] couldn't settle the unstarted launch of ${job.id}:`, e?.code ?? e?.message); }
      return;
    }
    if (prepared.childSessionId !== job.childSessionID || prepared.tracking.attemptId !== job.requestTracking.attemptId) refuse("NOT_BOUND", "The terminal job has no verified request launch", 403);
    if (journal.get("terminal", job.id)?.complete) return;
    // A launch the box released as never started has no work to record (its operation says so): nothing may advance it to a started end.
    // (or one a retry has since given to a newer job: this record is the kept leftover of the released launch)
    const owner = store.resolvePending(job.requestTracking.operationId);
    if (owner.status === "never_started" || owner.jobId !== job.id) { journal.put("terminal", job.id, { at: now(), complete: true, neverStarted: true }); return; }
    const at = journal.get("terminal", job.id)?.at ?? now();
    journal.put("terminal", job.id, { at, complete: false });
    const t = job.requestTracking;
    // Facts only, each recorded on its own. A code version is recorded when the job left a commit its checkout didn't have when it
    // started — a job that ended on the commit it began on (a plan, a read, a report) produced none. Uncommitted changes the job
    // left are a separate plain fact, never a blocker and never a reason to drop the commit.
    // A folder that still has no commit left no code version and no other record of change.
    try {
      if (await checkoutState((args) => git(job.executionDirectory, args)) === HAS_COMMIT) {
        const head = await git(job.executionDirectory, ["rev-parse", "HEAD"]);
        if (head !== prepared.before.commitSha) {
          const snapshot = await snapshots.capture({ directory: job.executionDirectory, key: job.id, committedOnly: true });
          record(t, `code-version:${job.id}`, "code-version", "Committed output captured before cleanup", { repo: prepared.repo, commitSha: snapshot.commitSha, treeSha: snapshot.treeSha, dirty: false, snapshotReceiptId: snapshot.snapshotReceiptId }, at);
        }
        if (await git(job.executionDirectory, ["status", "--porcelain", "--untracked-files=all"])) record(t, `ended-uncommitted:${job.id}`, "ended-uncommitted", "Ended with uncommitted changes", { reason: "uncommitted-changes" }, at);
      }
    } catch (e) {
      // A failed or stopped job's checkout may be gone; that is logged, not a reason to lose the end of the work.
      if (job.status === "done") throw e;
      warn("[requests] couldn't read the ended job's checkout:", e?.code ?? e?.message);
    }
    // A task on a machine is read here from a fresh checkout, always clean: what it left only on its machine is on its record.
    if (job.place?.onlyThere === true || job.place?.uncommitted === true) record(t, `ended-uncommitted:${job.id}`, "ended-uncommitted", "Ended with uncommitted changes", { reason: "uncommitted-changes" }, at);
    record(t, `work-ended:${job.id}`, "work-ended", `Work ended (${job.status})`, { jobId: job.id, childSessionId: job.childSessionID, status: job.status, endedBlocked: !!job.endedBlocked, ...(job.commandsAtEnd ? { commandsAtEnd: job.commandsAtEnd } : {}) }, at);
    const op = store.resolvePending(t.operationId);
    if (op.status === "launching") store.transitionOperation(op.operationId, "unknown");
    if (["launching", "unknown"].includes(op.status)) store.transitionOperation(op.operationId, "started");
    store.transitionOperation(op.operationId, "terminal");
    journal.put("terminal", job.id, { at, complete: true });
    // The commit stays pinned; the temporary checkout this job may have started from is not needed once it ends. A failure here only leaves
    // the checkout for the next maintenance pass (`maintain`), which retries it.
    const named = job.requestCheckout ?? job.requestReviewCheckout;
    if (named?.directory) await releaseCheckout(named.directory, job.id, job.parentDirectory).catch((e) => warn("[requests] couldn't remove a finished job's checkout:", e?.message));
    onChanged(t.request);
  }
  // A reservation that provably never created a session (no job was ever bound to it): its operation never started. Idempotent.
  function abandonReservation(operationId, error, { resultSent = false } = {}) {
    const op = store.resolvePending(operationId);
    if (!["launching", "unknown"].includes(op.status)) return op;
    const settled = store.transitionOperation(operationId, "never_started");
    // `settledBy: "box"`: no caller was told this (its call got "couldn't confirm"), so the lead hears it from the box (`settledNeverStarted`).
    // `"result"`: the task's failed result tells the chat, which must not hear it a second time.
    const refusal = { ok: false, code: "never_started", error, launchState: "never_started", operationId, settledBy: resultSent ? "result" : "box", at: now() };
    journal.put("dispatch-refusal", operationId, refusal);
    // The receipt of the call that left this operation unconfirmed still says START_UNKNOWN: replayed, it would keep saying so, and a
    // retry by the operation's id would refuse to reopen it. It now says what is true.
    for (const family of ["dispatch", "resume"]) {
      const rec = journal.recordOfOperation(family, operationId);
      if (rec?.reply?.code === "START_UNKNOWN") journal.put(family, rec.key, { ...rec, reply: refusal });
    }
    replaceQueuedReceipt(operationId, () => refusal);
    return settled;
  }
  // The receipt a queued launch left (`status:"queued"`) says what is true now, wherever the operation's receipts are kept.
  function replaceQueuedReceipt(operationId, replace) {
    for (const family of ["dispatch", "resume"]) {
      const rec = journal.recordOfOperation(family, operationId);
      if (rec?.reply?.status === "queued") journal.put(family, rec.key, { ...rec, reply: replace(rec.reply) });
    }
  }
  // A queued task's start: its operation leaves `launching` for `started`. Idempotent.
  function queuedStarted(operationId) {
    const op = store.resolvePending(operationId);
    if (op.status !== "launching") return op;
    const started = store.transitionOperation(operationId, "started");
    replaceQueuedReceipt(operationId, ({ position: _place, queued: _queued, ...reply }) => ({ ...reply, status: "started" }));
    onChanged(started.request);
    return started;
  }
  // A queued task whose start got no answer: unconfirmed, exactly like a live call's (so `reconcile` settles it either way). Idempotent.
  function queuedUnconfirmed(operationId) {
    const op = store.resolvePending(operationId);
    if (op.status !== "launching") return op;
    const settled = store.transitionOperation(operationId, "unknown");
    replaceQueuedReceipt(operationId, () => unknown(op));
    return settled;
  }
  // A queued task taken away before it started (the chat stopped it, or it waited too long): never started. Unlike an abandoned launch the box does
  // not tell the lead to retry it (`settledBy` is not "box"): somebody ended it on purpose. Idempotent.
  function cancelQueued(operationId, error) {
    const op = store.resolvePending(operationId);
    if (op.status !== "launching") return op;
    const settled = store.transitionOperation(operationId, "never_started");
    const refusal = { ok: false, code: "never_started", error, launchState: "never_started", operationId, settledBy: "queue", at: now() };
    journal.put("dispatch-refusal", operationId, refusal);
    replaceQueuedReceipt(operationId, () => refusal);
    return settled;
  }
  // A bound launch proven gone (see `reconcile`): launching/unknown → started → terminal, with the receipt that said "couldn't confirm" replaced by what is
  // true. Terminal never replays, so a retry by the operation id gets this answer and starts nothing. Idempotent: a terminal operation is left alone.
  function endUnrecorded(rec, op) {
    if (op.status === "launching") store.transitionOperation(op.operationId, "unknown");
    store.transitionOperation(op.operationId, "started");
    store.transitionOperation(op.operationId, "terminal");
    journal.put("launch-recovery", op.operationId, { state: "ended-unrecorded", reason: "The work ran earlier; its end wasn't recorded" });
    const reply = { ok: false, code: "ENDED_UNRECORDED", operationId: op.operationId, launchState: "ended_unrecorded", error: "This work ran earlier and its outcome wasn't recorded; start it again as new work if it is still needed" };
    journal.put(rec.family, rec.key, { ...rec, reply });
  }
  // The launches of this conversation that the box found never started (an unconfirmed launch it settled), newest first, and not retried since:
  // what the lead is told at its next turn so it retries them by operation id instead of waiting for work that will never come.
  function settledNeverStarted(sessionId, sinceMs) {
    const out = [];
    // Start from the refusals: there are few, and there is a launch record for every launch ever made.
    for (const refusal of journal.rows("dispatch-refusal")) {
      if (refusal.settledBy !== "box" || !(refusal.at >= sinceMs)) continue;
      const rec = journal.dispatchOfOperation(refusal.operationId);
      if (rec?.input?.sessionID !== sessionId) continue;
      if (store.resolvePending(rec.operationId).status !== "never_started") continue;
      out.push({ operationId: rec.operationId, agent: rec.input.agent ?? null, title: rec.input.title ?? null, at: refusal.at });
    }
    return out.sort((a, b) => b.at - a.at);
  }
  // The ended job's chat stays usable (a follow-up, a continuation), so it must not be left in a checkout that is about to be deleted: the
  // session moves to the project folder the job was started from (checked again to be the request's project) and the checkout goes only once
  // the session reports it is there. Anything that fails leaves the checkout in place; the next maintenance pass tries again.
  async function rehome(jobId, checkoutDirectory, parentHint) {
    const rec = journal.get("job", jobId);
    if (!rec) return; // no launch was ever bound: no session was made
    const session = await readChild?.(rec.childSessionId);
    if (session?.state === "missing") return;
    if (session?.state !== "found") throw new Error("couldn't read the job's session");
    const inside = (d) => typeof d === "string" && (d === checkoutDirectory || d.startsWith(`${checkoutDirectory}/`));
    if (!inside(session.session?.directory)) return; // already somewhere else
    const parent = parentHint ?? rec.parentDirectory ?? (await readJobs?.())?.find((j) => j.id === jobId)?.parentDirectory;
    if (!parent) throw new Error("the folder the job started from isn't known");
    await validateDirectory(parent, rec.tracking);
    if (!(await stat(parent)).isDirectory()) throw new Error("the folder the job started from is gone");
    if (!moveSession) throw new Error("can't move the job's session off its checkout");
    await moveSession(rec.childSessionId, parent);
    const { attempts = 50, intervalMs = 200 } = moveWait;
    for (let i = 0; i < attempts; i++) {
      const now2 = await readChild(rec.childSessionId);
      if (now2?.state === "found" && now2.session?.directory === parent) return;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error("the job's session didn't move off its checkout");
  }
  async function releaseCheckout(directory, jobId, parentHint) {
    if (jobId) await rehome(jobId, resolve(directory), parentHint);
    return snapshots.releaseDirectory?.(directory);
  }
  // Housekeeping for saved code versions, safe to run as often as the reconcile poller does: a checkout is removed once the work that
  // needed it is over (a launch that never started, or a job that ended), and refs of long-finished requests are pruned at most every 6 hours.
  // Older snapshot directories (receipts with no ref) are left exactly where they are.
  let maintaining = null, lastPrune = 0;
  const PRUNE_EVERY_MS = 6 * 60 * 60 * 1000;
  async function checkoutFinished(operationId) {
    const op = store.resolvePending(operationId);
    if (op.status === "never_started") return true;
    return !!op.jobId && !!journal.get("terminal", op.jobId)?.complete;
  }
  function maintain() {
    if (!snapshots.releaseFinished) return Promise.resolve();
    maintaining ??= (async () => {
      const finished = (id) => checkoutFinished(id).catch(() => false);
      await snapshots.releaseFinished({ finished, release: async (operationId, directory) => {
        const jobId = store.resolvePending(operationId).jobId;
        await releaseCheckout(directory, jobId);
      } });
      if (now() - lastPrune >= PRUNE_EVERY_MS) { await snapshots.prune({ settled: (id) => journal.requestSettled(id) }); lastPrune = now(); }
    })().finally(() => { maintaining = null; });
    return maintaining;
  }
  const api = {
    dispatch, redispatch, canRedispatch, reserveRound: (old, round) => { const r = journal.reserveRound(old, round); if (r) onChanged(r.requestTracking.request); return r; }, releaseRound: (operationId) => journal.releaseRound(operationId), journal, snapshots, maintain, report, jobPrepared, afterJobEnded, validateDirectory, abandonReservation, settledNeverStarted, queuedStarted, queuedUnconfirmed, cancelQueued,
    setOnChanged(callback) { onChanged = callback; },
    async resume(job, launch) {
      const rec = journal.reserveResume(job);
      let operation = store.resolvePending(rec.operationId);
      if (owners.has(operation.operationId) || operation.status !== "prepared") return unknown(operation);
      owners.add(operation.operationId);
      try {
        const ticket = { operation, inputHash: journal.operationHash(operation.operationId), requestTracking: rec.requestTracking, delivery: api, checkout: job.requestCheckout ?? job.requestReviewCheckout ?? null,
          beginLaunch() { operation = store.transitionOperation(operation.operationId, "launching"); } };
        const result = await active.run(ticket, launch);
        if (!result?.ok && operation.status === "prepared") { store.transitionOperation(operation.operationId, "never_started"); return result; }
        if (!result?.ok || result.uncertain) { if (operation.status === "launching") store.transitionOperation(operation.operationId, "unknown"); return unknown(operation); }
        store.transitionOperation(operation.operationId, "started"); return result;
      } catch (e) {
        if (operation.status === "launching") store.transitionOperation(operation.operationId, "unknown");
        throw e;
      } finally { owners.delete(operation.operationId); }
    },
    repoint(predecessor, successor) {
      const prior = journal.get("execution-handoff", predecessor);
      const ctx = contextOrNull(predecessor);
      if (!ctx && !prior) return;
      if (ctx && !ctx.attempt) { store.successor(predecessor, successor); return; }
      if (prior && prior.successor !== successor) refuse("SOURCE_CONFLICT", "The recorded handoff successor changed", 409);
      const id = ctx?.attempt.attemptId ?? prior.attemptId;
      journal.rebindExecution(id, predecessor, successor);
      for (const j of journal.rows("job")) if (j.tracking.attemptId === id) journal.put("job", j.jobId, { ...j, childSessionId: successor });
      const binding = journal.get("session-binding", predecessor);
      if (binding) journal.put("session-binding", successor, binding);
    },
    isDurablyAttached(sessionId) { return !!journal.get("session-binding", sessionId); },
    async context(input) { await verifyRequestCall(listMessages, "request_context", input); return store.context({ sessionId: input.sessionID, cursor: input.cursor }); },
    async reconcile({ launch = {} } = {}) {
      const results = [];
      for (const rec of [...journal.openLaunches("dispatch").map((r) => ({ ...r, family: "dispatch" })), ...journal.openLaunches("resume").map((r) => ({ ...r, family: "resume" }))]) {
        if (owners.has(rec.operationId)) continue;
        try {
          const op = store.resolvePending(rec.operationId);
          if (op.status === "never_started") { if (rec.family === "dispatch") await launchRecord(rec, launch[rec.tool]); continue; }
          // Only reservations made by an older build can still be waiting to bind: they launch once bound, as their caller was told.
          if (["pending_binding", "prepared"].includes(op.status)) { if (launch[rec.tool]) await launchRecord(rec, launch[rec.tool]); continue; }
          if (!["launching", "unknown"].includes(op.status) || !readJobs || !readPrompt || !readChild) continue;
          const jobs = await readJobs(); // strict: a failed read cannot establish absence
          // The box released this launch itself (its sweep found the session never created or the opening prompt never admitted: the
          // record stays, failed, `launchState: "never_started"`) but the request's operation was left unconfirmed. The record says it
          // never started, so settle it now; reading the session and its opening message again can only repeat the same answer.
          const released = rec.family === "dispatch" && jobs.find((j) => j.id === op.jobId && j.requestTracking?.operationId === op.operationId && j.status === "failed" && j.launchState === "never_started");
          if (released) {
            abandonReservation(op.operationId, "The launch was released as never started; nothing was started", { resultSent: resultSentBy(released) });
            continue;
          }
          const job = jobs.find((j) => j.id === op.jobId && j.inputHash === journal.operationHash(op.operationId) && j.requestTracking?.operationId === op.operationId && j.childSessionID === op.childSessionId && j.launch?.messageId === op.launchMessageId);
          const [child, prompt] = await Promise.all([readChild(op.childSessionId), readPrompt(op.childSessionId, op.launchMessageId)]);
          // No record of the job at all and a definite 404 for its session: the launch was undone (an older build left such an operation
          // "unknown" after a refused launch took its record and session back) or died before it made anything. The job record is
          // registered BEFORE the session, so a launch that created a session always leaves one of the two; a job that ran to its end is
          // settled by afterJobEnded (a `terminal` entry), not left here. Nothing started, so the request may launch it again.
          // A job that was BOUND to the request (its `job` receipt, or its session's binding) did start: retention may have pruned its
          // record and its child may be deleted since, which proves nothing about it never having run.
          const wasBound = !!journal.get("job", op.jobId) || !!journal.get("session-binding", op.childSessionId);
          if (rec.family === "dispatch" && !wasBound && !jobs.some((j) => j.id === op.jobId) && child?.state === "missing" && !journal.get("terminal", op.jobId)) {
            abandonReservation(op.operationId, "The launch was refused and undone; nothing was started");
            continue;
          }
          // A BOUND launch whose job record is gone from the strict read, whose session reads a definite 404 and that has no finished end
          // on record: the work did start (so it is never "never started" and never retried), and nothing is left that could still run it
          // (a job needs its record to run, and the record is written before the session). Nothing later can change either fact, so it
          // ends here as "ran, outcome not recorded" rather than "checking" forever. No fact is recorded: none is known.
          if (wasBound && !jobs.some((j) => j.id === op.jobId) && child?.state === "missing" && !journal.get("terminal", op.jobId)?.complete) {
            endUnrecorded(rec, op);
            continue;
          }
          if (!job || child?.state !== "found" || prompt?.state !== "found") {
            if (op.status === "launching") store.transitionOperation(op.operationId, "unknown");
            journal.put("launch-recovery", op.operationId, { state: "unknown", jobSeen: !!job, child: child?.state ?? "unknown", prompt: prompt?.state ?? "unknown", reason: "The exact launch couldn't be confirmed; no second job or prompt was started" });
            continue;
          }
          if (op.status === "launching") store.transitionOperation(op.operationId, "unknown");
          const started = store.transitionOperation(op.operationId, "started");
          journal.put(rec.family, rec.key, { ...rec, reply: { ok: true, status: "started", ...started } });
        } catch (e) {
          const result = { operationId: rec.operationId, state: "unresolved", code: e.code ?? "unavailable", reason: "This operation couldn't be reconciled; no replacement was launched" };
          journal.put("launch-recovery", rec.operationId, result);
          results.push(result);
        }
      }
      return results;
    },
    close() { journal.close(); },
  };
  return api;
}
