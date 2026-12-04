// B's delivery extension. Same SQLite file, additive tables only; the request
// store remains the sole owner of its tables. No network/git I/O in a txn.
import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { statePath } from "../../shared/paths.mjs";
import { RequestError, refuse, requireObject } from "./errors.mjs";
import { cleanTree, createSnapshots } from "./snapshots.mjs";

const active = new AsyncLocalStorage();
const untrackedActive = new AsyncLocalStorage();
export const currentRequestLaunch = () => active.getStore();
/** `{ reason }` while a launch runs untracked because no request could be attached (shown on the job). */
export const currentUntrackedLaunch = () => untrackedActive.getStore();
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
  return { callerAgent: msg.info.agent ?? "", model: msg.info.providerID && msg.info.modelID ? { providerID: msg.info.providerID, modelID: msg.info.modelID } : null, startedAt: part.state?.time?.start ?? null };
}

export function createDeliveryJournal(store, path = statePath("requests", "state.sqlite")) {
  let db;
  function open() {
    if (!db) {
      store.list({ limit: 1 }); // validates/version-checks the owning schema first
      db = new DatabaseSync(path);
      db.exec("PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS request_delivery (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id))");
    }
    return db;
  }
  return {
    get(kind, id) { const row = open().prepare("SELECT data FROM request_delivery WHERE kind=? AND id=?").get(kind, id); return row ? JSON.parse(row.data) : null; },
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
    transaction(fn) { const d = open(); d.exec("BEGIN IMMEDIATE"); try { const out = fn(); d.exec("COMMIT"); return out; } catch (e) { d.exec("ROLLBACK"); throw e; } },
    // Narrow extension of the v1 store: original invocation/intent/input_hash
    // is NEVER rewritten. Only the reserved attempt's effective input closure
    // changes, with the separate collector-owned provenance saved atomically.
    effectiveInputs(op, ids, provenance) {
      const d = open(); d.exec("BEGIN IMMEDIATE");
      try {
        const row = d.prepare("SELECT status,attempt_id,request_id,request_revision FROM operation WHERE id=?").get(op.operationId);
        if (!row || row.status !== "prepared" || row.attempt_id !== op.attemptId) refuse("OPERATION_PENDING", "The effective launch input is already frozen", 409);
        for (const id of ids) if (!d.prepare("SELECT 1 FROM evidence WHERE id=? AND request_id=? AND request_revision=?").get(id, row.request_id, row.request_revision)) refuse("not_found", "Effective input evidence not found", 404);
        d.prepare("UPDATE attempt SET inputs=? WHERE id=?").run(JSON.stringify(ids), op.attemptId);
        d.prepare("INSERT INTO request_delivery VALUES ('effective-launch',?,?) ON CONFLICT(kind,id) DO NOTHING").run(op.operationId, JSON.stringify(provenance));
        d.prepare("UPDATE meta SET revision=revision+1 WHERE id=1").run();
        d.exec("COMMIT");
      } catch (e) { d.exec("ROLLBACK"); throw e; }
    },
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
        if (d.prepare("SELECT 1 FROM operation WHERE request_id=? AND request_revision=? AND agent=? AND id<>? AND status IN ('prepared','launching','started','unknown')").get(a.request_id, a.request_revision, a.agent, old.id)) refuse("OPERATION_PENDING", "Another operation must settle before this request can resume", 409);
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
    close() { db?.close(); db = undefined; },
  };
}

export function createRequestDelivery({ store, path, listMessages, readJobs, readChild, readPrompt, repositoryOf, snapshots: suppliedSnapshots, snapshotRoot, now = Date.now, warn = console.warn }) {
  const journal = createDeliveryJournal(store, path);
  const snapshots = suppliedSnapshots ?? createSnapshots({ root: snapshotRoot, journal });
  const owners = new Set();
  let onChanged = () => {};
  let beforeReview = null;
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
    const reply = await fallback(reason);
    journal.put("dispatch", rec.key, { ...rec, untracked: reason, reply });
    return reply;
  }
  async function launchRecord(rec, launch, fallback = null) {
    if (rec.reply && rec.reply.code !== "START_UNKNOWN") return rec.reply;
    let op = store.resolvePending(rec.operationId);
    if (op.status === "pending_binding") {
      if (!fallback) return { ok: true, status: op.status, operationId: op.operationId };
      store.abandonPending(op.operationId);
      return settleUntracked(rec, fallback, "the request's classification is still pending");
    }
    if (op.status === "never_started") {
      const refusal = journal.get("dispatch-refusal", op.operationId);
      if (fallback) return settleUntracked(rec, fallback, refusal?.error ?? "the request reservation couldn't be bound");
      const reply = refusal ?? { ok: false, code: "not_enrolled", error: "Tracking is off; nothing was started", launchState: "never_started", operationId: op.operationId };
      journal.put("dispatch", rec.key, { ...rec, reply });
      return reply;
    }
    if (owners.has(op.operationId)) return { ok: false, code: "OPERATION_PENDING", operationId: op.operationId, error: "This operation is being reconciled" };
    if (op.status !== "prepared") return unknown(op);
    const acceptedInput = rec.acceptedInput ?? rec.input;
    owners.add(op.operationId);
    try {
      let evidence = inputsFor(op, acceptedInput);
      // An attempt launched on a code version gets that exact revision's checkout, prepared BEFORE it starts.
      let effectiveInput = acceptedInput;
      let revision = evidence.find((e) => e.kind === "revision");
      // The fixture's one-shot fault belongs to a launch that could review that revision: its attempt must be independent of the
      // one that wrote it (the same fact request_observe enforces). Any other launch on a revision gets the real revision.
      if (revision && beforeReview && store.reviewerIsIndependent(op.attemptId, revision.id)) {
        let timeout;
        const effective = await Promise.race([beforeReview({ operation: op, revision }), new Promise((_, reject) => { timeout = setTimeout(() => reject(new RequestError("unavailable", "The fixture review barrier timed out; nothing was launched", 503)), 60_000); timeout.unref(); })]).finally(() => clearTimeout(timeout));
        if (effective) {
          const ids = [...new Set([...(acceptedInput.inputEvidenceIds ?? []).filter((id) => id !== revision.id), effective.revision.id, effective.faultEvidenceId])];
          journal.effectiveInputs(op, ids, { nominatedRevisionEvidenceId: revision.id, effectiveRevisionEvidenceId: effective.revision.id, faultEvidenceId: effective.faultEvidenceId });
          effectiveInput = { ...acceptedInput, inputEvidenceIds: ids };
          evidence = inputsFor(op, effectiveInput); revision = effective.revision;
        }
      }
      const checkout = revision ? await snapshots.prepare({ operation: op, revision, input: rec.input }) : null;
      if (revision && !checkout) refuse("unavailable", "The immutable revision checkout could not be prepared", 503);
      const ticket = { operation: op, inputHash: journal.operationHash(op.operationId), requestTracking: tracking(op, effectiveInput), verified: rec.verified, tool: rec.tool, input: rec.input, checkout, delivery: api,
        beginLaunch() { op = store.transitionOperation(op.operationId, "launching"); },
      };
      const res = await active.run(ticket, () => launch(rec.input));
      if (!res?.ok) {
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
      if (op.status !== "launching") refuse("unavailable", "The job launch didn't cross its verified reservation boundary", 503);
      if (res.uncertain) { store.transitionOperation(op.operationId, "unknown"); return unknown(op); }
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
        // Nothing was launched yet: the tracked preparation failed, so the work starts untracked instead of being refused.
        if (fallback) return settleUntracked(rec, fallback, `the tracked launch couldn't be prepared (${e?.message ?? "error"})`);
        const reply = { ok: false, code: e.code ?? "unavailable", error: e instanceof RequestError ? e.message : "The immutable fixture input couldn't be prepared; continue in chat", operationId: op.operationId, launchState: "never_started" };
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
  async function launchUntracked({ tool, input, launch, key, hash }, reason) {
    warn(`[requests] ${tool} launched untracked: ${reason}`);
    const plain = { ...input };
    for (const k of TRACKING_FIELDS) delete plain[k];
    const res = await untrackedActive.run({ reason }, () => launch(plain));
    const reply = res && typeof res === "object" ? { ...res, tracking: { state: "untracked", reason } } : res;
    if (key && reply?.ok) { try { journal.put("dispatch-untracked", key, { hash, reason, reply }); } catch (e) { warn("[requests] couldn't record an untracked launch:", e?.code ?? e?.message); } }
    return reply;
  }
  async function dispatch({ tool, input, launch }) {
    const key = keyOf(input), hash = digest({ tool, input }), call = { tool, input, launch, key, hash };
    const fallback = (reason) => launchUntracked(call, reason);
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
    // Resuming names an existing operation of this caller: an unknown, foreign or changed one is refused and starts nothing
    // (an idempotency check, not a tracking gate: "unknown is not a new launch").
    if (input.resumeOperationId) {
      const original = journal.rows("dispatch").find((r) => r.operationId === input.resumeOperationId && r.input.sessionID === input.sessionID);
      if (!original) refuse("not_found", "That operation isn't known to this conversation; nothing was started", 404);
      const withoutResume = (b) => { const out = publicInput(b); delete out.resumeOperationId; return out; };
      if (canonical(withoutResume(original.input)) !== canonical(withoutResume(input))) refuse("idempotency_conflict", "The resumed operation input changed", 409);
      await verifyRequestCall(listMessages, tool, input);
      return launchRecord(original, launch, fallback);
    }
    const asked = TRACKING_FIELDS.some((k) => input[k] !== undefined);
    if (!ctx || !ctx.enabled) return asked ? fallback("this conversation isn't tracked") : launch(input);
    if (ctx.attempt) return fallback("the caller is itself a tracked task");
    let verified;
    try { verified = await verifyRequestCall(listMessages, tool, input); } catch (e) { return fallback(`the calling tool couldn't be verified (${e?.message ?? "error"})`); }
    let rec;
    try {
      let hint = { source: input.source, requestId: input.requestId };
      let continuationOperationId = null;
      const continues = input.continueJob || (tool === "delegate_send" ? input.id : null);
      if (continues && readJobs) {
        try {
          const old = (await readJobs()).find((j) => j.id === continues && j.parentSessionID === input.sessionID && !["running", "paused"].includes(j.status));
          const previous = old?.requestTracking && [...journal.rows("dispatch"), ...journal.rows("resume")].find((r) => r.operationId === old.requestTracking.operationId);
          if (previous) {
            continuationOperationId = old.requestTracking.operationId;
            hint = { source: input.source ?? previous.acceptedInput?.source ?? previous.input?.source, requestId: input.requestId ?? old.requestTracking.request.requestId };
          }
        } catch (e) { warn("[requests] couldn't read the continued task:", e?.code ?? e?.message); }
      }
      const before = Number.isSafeInteger(verified.startedAt) ? verified.startedAt : now();
      const target = store.attachTarget({ sessionId: input.sessionID, source: hint.source, requestId: hint.requestId, before, project: input.project || null, title: input.title || "" });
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
  function record(t, sourceKey, kind, summary, payload, at) {
    return store.recordEvidence({ ...t, sourceKey, kind, summary, payload, observedAt: at });
  }
  async function jobPrepared(job) {
    const t = job.requestTracking;
    if (!t) return;
    const rec = [...journal.rows("dispatch"), ...journal.rows("resume")].find((r) => r.operationId === t.operationId);
    const op = rec && store.resolvePending(t.operationId);
    if (!op || op.childSessionId !== job.childSessionID || op.jobId !== job.id || op.launchMessageId !== job.launch?.messageId) refuse("NOT_BOUND", "The job doesn't match its durable request reservation", 403);
    const before = await cleanTree(job.executionDirectory);
    const repo = await validateDirectory(job.parentDirectory, t);
    if (job.requestReviewCheckout && before.treeSha !== job.requestReviewCheckout.treeSha) refuse("changed", "The job checkout differs from its input revision", 409);
    journal.put("job", job.id, { jobId: job.id, childSessionId: job.childSessionID, tracking: t, repo, before, directory: job.executionDirectory, at: now() });
    journal.put("session-binding", job.childSessionID, { jobId: job.id, attemptId: t.attemptId, operationId: t.operationId });
  }
  async function validateDirectory(directory, tracking) {
    const repo = await repositoryOf?.(directory);
    // A request may be about another project than its conversation's (an explicit handoff project, or the inferred one).
    let allowed = [tracking.request.projectSlug, tracking.targetProject];
    try { allowed = [...allowed, ...store.requestProjects(tracking.request)]; } catch { /* the labels are optional */ }
    if (!repo || !allowed.includes(repo.slug) || typeof repo.canonicalId !== "string") refuse("not_found", "The execution folder isn't the enrolled request project", 404);
    return { projectSlug: repo.slug, canonicalIdAtCapture: repo.canonicalId };
  }
  async function observe(input) {
    requireObject(input, ["sessionID", "messageID", "callID", "attemptId", "kind", "evidence"]);
    const key = keyOf(input), prior = journal.get("observation", key);
    await verifyRequestCall(listMessages, "request_observe", input, { replay: !!prior });
    if (prior) {
      if (prior.hash !== digest(input)) refuse("SOURCE_CONFLICT", "The observed tool input changed", 409);
      return prior.reply;
    }
    const ctx = store.context({ sessionId: input.sessionID }), a = ctx.attempt;
    if (!a || a.attemptId !== input.attemptId || a.status !== "started") refuse("NOT_BOUND", "A current bound attempt is required", 403);
    const request = store.detail(a.request).request;
    if (request.requestRevision !== a.requestRevision) refuse("REVISION_CONFLICT", "A newer revision exists. Open the latest request", 409);
    const evidence = input.evidence;
    const at = now();
    const t = { request: a.request, requestRevision: a.requestRevision, attemptId: a.attemptId };
    const revision = evidence?.revisionEvidenceId ? store.scopedEvidence({ sessionId: input.sessionID, request: a.request, requestRevision: a.requestRevision, ids: [evidence.revisionEvidenceId] }).find((e) => e.kind === "revision") : null;
    let reply;
    if (input.kind === "review") {
      requireObject(evidence, ["revisionEvidenceId", "verdict", "findingTexts", "resolvedFindingEvidenceIds"]);
      if (!revision || !a.inputEvidenceIds.includes(revision.id) || !["approved", "changes-required", "unknown"].includes(evidence.verdict) || !Array.isArray(evidence.findingTexts) || evidence.findingTexts.length > 10 || evidence.findingTexts.some((s) => typeof s !== "string" || !s.trim() || s.length > 300) || !Array.isArray(evidence.resolvedFindingEvidenceIds)) refuse("invalid_input", "Review requires its exact revision, verdict and scoped findings");
      if (!store.reviewerIsIndependent(a.attemptId, revision.id)) refuse("invalid_input", "A review must come from a different agent than the one that produced that revision");
      if (evidence.verdict === "approved" && evidence.findingTexts.length) refuse("invalid_input", "An approval cannot contain unresolved findings");
      const prepared = journal.rows("job").find((j) => j.childSessionId === input.sessionID && j.tracking.attemptId === a.attemptId);
      if (!prepared) refuse("NOT_BOUND", "The checkout this attempt ran in wasn't recorded", 403);
      const after = await cleanTree(prepared.directory);
      if (after.treeSha !== prepared.before.treeSha || after.treeSha !== revision.payload.treeSha) refuse("changed", "The reviewed tree changed", 409);
      // Nomination is supporting evidence, not an approval. The terminal
      // collector captures the final tree before committing the review.
      const event = record(t, `review-nomination:${key}`, "milestone", "Review submitted; waiting for its final clean-tree check", { revisionEvidenceId: revision.id, verdict: evidence.verdict }, at);
      journal.put("review-nomination", a.attemptId, { ...input, at });
      reply = { v: 1, ok: true, eventId: event.id, state: "pending_terminal", projectionRevision: store.detail(a.request).projectionRevision };
    } else if (input.kind === "finding") {
      requireObject(evidence, ["revisionEvidenceId", "text"]);
      if (!revision || typeof evidence.text !== "string" || !evidence.text.trim() || evidence.text.length > 8192) refuse("invalid_input", "A scoped revision and finding text are required");
      const event = record(t, `finding:${key}`, "finding", evidence.text.slice(0, 300), { revisionEvidenceId: revision.id, text: evidence.text }, at);
      reply = { v: 1, ok: true, eventId: event.id, projectionRevision: store.detail(a.request).projectionRevision };
    } else if (input.kind === "fixture-run") {
      requireObject(evidence, ["runId"]);
      const run = journal.get("verifier", evidence.runId);
      if (run?.state !== "completed") refuse("invalid_input", "A completed independent fixture run is required");
      const page = store.evidence({ request: a.request, limit: 50 });
      const event = page.items.map((e) => e.item).find((e) => e.id === run.evidenceId && e.requestRevision === a.requestRevision && e.payload.runId === evidence.runId && a.inputEvidenceIds.includes(e.payload.deploymentEvidenceId) && a.inputEvidenceIds.includes(e.payload.checkPlanId));
      if (!event) refuse("not_found", "The fixture run isn't in this attempt's scoped inputs", 404);
      reply = { v: 1, ok: true, eventId: event.id, projectionRevision: page.projectionRevision };
    } else {
      refuse("invalid_input", "Unknown observation kind");
    }
    journal.put("observation", key, { hash: digest(input), reply });
    onChanged(a.request);
    return reply;
  }
  async function afterJobEnded(job) {
    if (!job.requestTracking) return;
    const prepared = journal.get("job", job.id);
    if (!prepared || prepared.childSessionId !== job.childSessionID || prepared.tracking.attemptId !== job.requestTracking.attemptId) refuse("NOT_BOUND", "The terminal job has no verified request launch", 403);
    if (journal.get("terminal", job.id)?.complete) return;
    const at = journal.get("terminal", job.id)?.at ?? now();
    journal.put("terminal", job.id, { at, complete: false });
    const t = job.requestTracking;
    // Facts only, no order of steps: the committed code version this job left (when it left a new one), and the verdict
    // the job's agent reported on the exact revision it was given (when it reported one).
    const inputRevision = t.inputEvidenceIds.length ? store.scopedEvidence({ sessionId: job.childSessionID, request: t.request, requestRevision: t.requestRevision, ids: t.inputEvidenceIds }).find((e) => e.kind === "revision") : undefined;
    if (job.status === "done") {
      try {
        const tree = await cleanTree(job.executionDirectory);
        // The job ended on the commit its checkout was prepared on (or the revision it was given): it authored no new code version.
        if (tree.commitSha !== prepared.before.commitSha && tree.commitSha !== inputRevision?.payload.commitSha) {
          const snapshot = await snapshots.capture({ directory: job.executionDirectory, key: job.id });
          record(t, `revision:${job.id}`, "revision", "Committed output captured before cleanup", { repo: prepared.repo, commitSha: snapshot.commitSha, treeSha: snapshot.treeSha, dirty: false, snapshotReceiptId: snapshot.snapshotReceiptId }, at);
        }
      } catch (e) {
        if (!e.message.startsWith("Commit all output")) throw e;
        record(t, `revision-unavailable:${job.id}`, "milestone", "Output isn't a clean committed snapshot; no code version was recorded", { reason: "uncommitted-or-unavailable-output" }, at);
      }
    }
    const nomination = journal.get("review-nomination", t.attemptId);
    if (nomination) {
      const ev = nomination.evidence;
      const revision = store.scopedEvidence({ sessionId: job.childSessionID, request: t.request, requestRevision: t.requestRevision, ids: [ev.revisionEvidenceId] }).find((e) => e.kind === "revision");
      if (!revision) refuse("not_found", "The exact review input is unavailable", 404);
      let after;
      try { after = await cleanTree(prepared.directory); } catch (e) {
        if (!e.message.startsWith("Commit all output")) throw e;
      }
      const unchanged = job.status === "done" && after?.treeSha === prepared.before.treeSha && after?.treeSha === revision.payload.treeSha;
      if (!unchanged) {
        record(t, `review-unavailable:${job.id}`, "milestone", "Review not confirmed on an unchanged clean tree", { revisionEvidenceId: revision.id, status: "unknown" }, at);
      } else {
        const findingEvidenceIds = [];
        for (const [i, text] of ev.findingTexts.entries()) findingEvidenceIds.push(record(t, `review-finding:${job.id}:${i}`, "finding", text, { revisionEvidenceId: revision.id, text }, at).id);
        record(t, `review:${job.id}`, "review", `Independent review: ${ev.verdict}`, { revisionEvidenceId: revision.id, reviewerAttemptId: t.attemptId,
          reviewedTreeShaBefore: prepared.before.treeSha, reviewedTreeShaAfter: after.treeSha,
          verdict: ev.verdict, findingEvidenceIds, resolvedFindingEvidenceIds: ev.resolvedFindingEvidenceIds }, at);
      }
    }
    record(t, `terminal:${job.id}`, "terminal", "Execution ended; this alone does not establish delivery", { jobId: job.id, childSessionId: job.childSessionID, status: job.status, endedBlocked: !!job.endedBlocked }, at);
    const op = store.resolvePending(t.operationId);
    if (op.status === "launching") store.transitionOperation(op.operationId, "unknown");
    if (["launching", "unknown"].includes(op.status)) store.transitionOperation(op.operationId, "started");
    store.transitionOperation(op.operationId, "terminal");
    journal.put("terminal", job.id, { at, complete: true });
    onChanged(t.request);
  }
  const api = {
    dispatch, journal, snapshots, observe, jobPrepared, afterJobEnded, validateDirectory,
    setOnChanged(callback) { onChanged = callback; },
    setBeforeReview(hook) { beforeReview = hook; },
    async resume(job, launch) {
      const rec = journal.reserveResume(job);
      let operation = store.resolvePending(rec.operationId);
      if (owners.has(operation.operationId) || operation.status !== "prepared") return unknown(operation);
      owners.add(operation.operationId);
      try {
        const ticket = { operation, inputHash: journal.operationHash(operation.operationId), requestTracking: rec.requestTracking, delivery: api, checkout: job.requestReviewCheckout ?? null,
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
      for (const rec of [...journal.rows("dispatch").map((r) => ({ ...r, family: "dispatch" })), ...journal.rows("resume").map((r) => ({ ...r, family: "resume" }))]) {
        if ((rec.reply && rec.reply.code !== "START_UNKNOWN") || owners.has(rec.operationId)) continue;
        try {
          const op = store.resolvePending(rec.operationId);
          if (op.status === "never_started") { if (rec.family === "dispatch") await launchRecord(rec, launch[rec.tool]); continue; }
          // Only reservations made by an older build can still be waiting to bind: they launch once bound, as their caller was told.
          if (["pending_binding", "prepared"].includes(op.status)) { if (launch[rec.tool]) await launchRecord(rec, launch[rec.tool]); continue; }
          if (!["launching", "unknown"].includes(op.status) || !readJobs || !readPrompt || !readChild) continue;
          const jobs = await readJobs(); // strict: a failed read cannot establish absence
          const job = jobs.find((j) => j.id === op.jobId && j.inputHash === journal.operationHash(op.operationId) && j.requestTracking?.operationId === op.operationId && j.childSessionID === op.childSessionId && j.launch?.messageId === op.launchMessageId);
          const [child, prompt] = await Promise.all([readChild(op.childSessionId), readPrompt(op.childSessionId, op.launchMessageId)]);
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
