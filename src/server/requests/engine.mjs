// Live request bookkeeping. Never launches work, changes permissions or infers
// source ownership from a session title, a mapped parentID or the latest job.
import { mintPromptId } from "../commandOrigins.mjs";
import { createRequestStore } from "./store.mjs";
import { RequestError, refuse, requireObject, requireString } from "./errors.mjs";
import { checkedPacket, extractionInstruction, packetHash, parseExtraction, PRECEDING_ASSISTANT_MAX, PROJECTS_MAX } from "./extraction.mjs";
import { isDeepStrictEqual } from "node:util";

const relevant = new Set(["session.inbox.delivered", "session.inbox.cancelled", "session.step.ended", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);
// Attribution retries back off (a provider blip or a busy box must not exhaust a source within a minute) and stop at
// MAX_ATTEMPTS, after which the source is skipped instead of holding the queue.
const RETRY_DELAYS = [5_000, 30_000, 120_000, 300_000];
const MAX_ATTEMPTS = 5;
const noBackend = () => refuse("unavailable", "Request tracking is unavailable on this box", 503);
// The configured writer is whichever cheap model the box picked; many of them wrap the requested JSON in one Markdown code
// fence. Strip exactly that wrapper before the strict parse (anything else around the JSON is still refused there).
export function unfence(raw) { const m = typeof raw === "string" ? /^\s*```(?:json)?[ \t]*\n([\s\S]*?)\n\s*```\s*$/.exec(raw) : null; return m ? m[1] : raw; }

// The lead's last reply goes to the attribution model as a bounded excerpt: its tail, where a proposal ends up, at most
// PRECEDING_ASSISTANT_MAX UTF-8 bytes and never splitting a character.
export function excerpt(text) {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= PRECEDING_ASSISTANT_MAX) return text;
  let start = bytes.length - PRECEDING_ASSISTANT_MAX;
  while ((bytes[start] & 0xc0) === 0x80) start++; // skip continuation bytes: begin on a character boundary
  return bytes.subarray(start).toString("utf8");
}

export function createRequestsEngine({ store = createRequestStore(), oc, origins, resolveScope, classifySession, resolveWriter, generate, listProjects = async () => [], hint = () => {}, now = Date.now, warn = console.warn, timeoutMs = 20_000, trackWaitMs = 2_000 } = {}) {
  const active = new Map(), again = new Map(), failures = new Map(), tracking = new Map();
  const adapters = { artifacts: null, delivery: null };
  const retryTimers = new Map();
  let sweepOffset = 0;
  let calls = 0;
  const waiting = [];
  async function model(kind, packet, sessionId, instruction = null) {
    if (calls >= 2) await new Promise((resolve) => waiting.push(resolve));
    calls++;
    const controller = new AbortController();
    let timer;
    try {
      const writer = await resolveWriter(sessionId);
      if (!writer) refuse("tracking_unavailable", "No connected attribution model is available", 503);
      const pending = Promise.resolve().then(() => generate({ instruction: instruction ?? extractionInstruction(kind, packet), model: writer, signal: controller.signal }));
      // An ignored abort must not let a third live provider call enter. The
      // caller gets a deadline; the provider slot is held until transport settles.
      pending.then(() => { calls--; waiting.shift()?.(); }, () => { calls--; waiting.shift()?.(); });
      return await Promise.race([pending, new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new RequestError("tracking_unavailable", "Request attribution timed out", 503)); }, timeoutMs); })]);
    } catch (e) { if (!timer) { calls--; waiting.shift()?.(); } throw e; }
    finally { clearTimeout(timer); }
  }
  const fault = (sid, error, state = "error") => {
    const message = error instanceof RequestError ? error.message : "Couldn't refresh — showing the last report";
    failures.set(sid, message);
    try { store.setTracking(sid, state, message); } catch (e) { warn("[requests] tracking store unavailable", e?.code ?? "store-error"); }
    hint();
  };
  function enrollment(sid) { return store.enrollment(sid); }
  function withTrackingFailure(read, scope = {}) {
    // A conversation whose tracking couldn't start has no enrollment to carry the failure.
    if (scope.sessionId && !enrollment(scope.sessionId) && failures.has(scope.sessionId)) return { ...read, tracking: { state: "error", message: failures.get(scope.sessionId) } };
    for (const [sid, message] of failures) {
      const e = enrollment(sid);
      if (!e?.enabled || scope.projectSlug && scope.projectSlug !== e.project_slug || scope.enrollmentId && scope.enrollmentId !== e.id) continue;
      if (scope.sessionId && enrollment(scope.sessionId)?.id !== e.id) continue;
      return { ...read, tracking: { state: "error", message } };
    }
    return read;
  }
  // The known projects the per-message attribution may label an ask with (slug, name, one-line brief), bounded. Unreadable → none.
  async function knownProjects() {
    try {
      const clip = (v, n) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
      return ((await listProjects()) ?? []).filter((p) => typeof p?.slug === "string" && p.slug.length <= 63).slice(0, PROJECTS_MAX).map((p) => ({ slug: p.slug, name: clip(p.name, 80) || p.slug, brief: clip(p.brief, 160) }));
    } catch (e) { warn("[requests] couldn't list the projects:", e?.code ?? e?.message ?? e); return []; }
  }
  function candidateRows(sid) {
    const view = store.readList({ sessionId: sid, limit: 20 });
    return { rows: view.requests.map((r) => ({ request: r.request, requestRevision: r.requestRevision, objective: r.objective, sourceSpans: store.sourceSpans(r.request, r.requestRevision), sourceCreatedAt: r.source.createdAt })).sort((a, b) => a.request.requestId.localeCompare(b.request.requestId)), partial: Boolean(view.nextCursor) };
  }
  async function extraction(kind, sid, sourceId, packet, apply) {
    // Intent/consent are one logical observation per delivered human source.
    // Reconnect must reuse its original packet, even if a target enumeration
    // changes order while the accepted result is waiting to be applied.
    const savedKey = kind === "intent" || kind === "consent" ? store.extractionForSource({ sessionId: sid, kind, sourceId }) : null;
    const saved = savedKey ? store.extraction(savedKey) : null;
    packet = saved?.input ?? checkedPacket(kind, packet);
    if (Buffer.byteLength(JSON.stringify(packet)) > 64 * 1024) refuse("tracking_unavailable", "Tracking is partial — this source exceeds the attribution limit", 503);
    const key = savedKey ?? `${kind}:${sourceId}:${packetHash(packet)}`;
    if (!saved) store.enqueue({ key, sessionId: sid, kind, sourceId, input: packet });
    let q = saved ?? store.extraction(key);
    if (q.done) return q.output;
    // A source that keeps failing is given up rather than blocking every later message of the conversation for good: an
    // intent becomes "no request", an answer or consent check is skipped.
    if (q.attempts >= MAX_ATTEMPTS) {
      warn(`[requests] gave up attributing ${kind} for ${sourceId} after ${q.attempts} attempts; continuing without it`);
      const empty = kind === "intent" ? { v: 1, intents: [] } : kind === "consent" ? { v: 1, decisions: [] } : { v: 1, answers: [], unassignedReceiptIds: [] };
      try { await apply(empty, key, packet); } catch (e) { warn(`[requests] couldn't record the skipped ${kind}:`, e?.code ?? e?.message ?? e); }
      store.finishExtraction(key);
      return empty;
    }
    if (q.next_at > now()) refuse("tracking_unavailable", "Couldn't attribute this source yet; retrying", 503);
    try {
      const output = q.output ?? parseExtraction(kind, unfence(await model(kind, packet, sid)), packet);
      // Commit the accepted output BEFORE applying it. Reconnect reuses this
      // exact result even if applying the projection was interrupted.
      store.acceptExtraction(key, output);
      await apply(output, key, packet);
      store.finishExtraction(key);
      return output;
    } catch (e) {
      warn(`[requests] ${kind} attribution failed for ${sourceId} (attempt ${q.attempts + 1}):`, e?.code ?? "error", e?.message ?? e);
      const delay = RETRY_DELAYS[Math.min(q.attempts, RETRY_DELAYS.length - 1)];
      store.failExtraction(key, delay);
      if (!retryTimers.has(key)) {
        const timer = setTimeout(() => { retryTimers.delete(key); try { schedule(sid); } catch (error) { fault(sid, error); } }, delay);
        timer.unref?.(); retryTimers.set(key, timer);
      }
      throw e;
    }
  }
  // A source whose attribution fails (or is waiting out its backoff) is skipped, never holding later sources: its own retry
  // timer brings it back. Returns the IDs it deferred so the caller doesn't spin on them.
  async function attribute(sid, deferred = new Set()) {
    const isolated = async (id, run) => { try { await run(); } catch (e) { if (e instanceof RequestError && e.code === "tracking_unavailable" && /^Tracking is partial/.test(e.message)) throw e; deferred.add(id); deferred.error ??= e; } };
    for (const s of store.unclassified(sid)) {
      const candidates = candidateRows(sid);
      if (candidates.partial) refuse("tracking_unavailable", "Tracking is partial — too many relevant requests", 503);
      const pendingClarifications = store.pendingClarifications(sid);
      if (pendingClarifications.length > 20) refuse("tracking_unavailable", "Tracking is partial — too many unresolved clarifications", 503);
      const targets = (await adapters.delivery?.listTargets?.({ sessionId: sid, projectSlug: enrollment(sid).project_slug }) ?? []).map(({ targetId, name, environment }) => ({ targetId, name, environment }));
      const reply = store.precedingAssistantText(sid, s.message_id);
      const projects = await knownProjects();
      const packet = { v: 1, source: { sessionId: s.session_id, userMessageId: s.message_id, text: s.text, createdAt: s.created_at }, ...(reply ? { precedingAssistant: { messageId: reply.messageId, text: excerpt(reply.text) } } : {}), projectSlug: enrollment(sid).project_slug, candidates: candidates.rows.map(({ sourceCreatedAt, ...r }) => ({ ...r, currentFinding: null })), targets, pendingClarifications, ...(projects.length ? { projects } : {}) };
      await isolated(s.message_id, () => extraction("intent", sid, s.message_id, packet, async (output, _key, acceptedPacket) => {
        const confirmed = new Set();
        if (output.intents.some((i) => i.notify)) {
          const priorPolicies = acceptedPacket.candidates.flatMap((c) => { const policy = store.notifyPolicy(c.request, c.requestRevision); return policy ? [{ request: c.request, ...policy }] : []; });
          const assessment = await extraction("consent", sid, s.message_id, { v: 1, packet: acceptedPacket, intents: output.intents, priorPolicies }, () => {});
          for (const decision of assessment.decisions) if (decision.confirmed && targets.some((t) => t.targetId === output.intents[decision.intentIndex].notify?.targetId && t.environment === "test")) confirmed.add(decision.intentIndex);
        }
        const proposals = output.intents.map((i, index) => ({ kind: i.kind, span: i.span, ...(i.title != null ? { title: i.title } : {}), ...(i.requestId != null ? { requestId: i.requestId } : {}), ...(i.resolvesIntakeId != null && (i.kind !== "follow_up" || confirmed.has(index)) ? { resolvesIntakeId: i.resolvesIntakeId } : {}), notify: confirmed.has(index) ? i.notify : null, ...(output.project && i.kind !== "uncertain" ? { project: output.project } : {}) }));
        await adapters.delivery?.beforeClassification?.({ source: acceptedPacket.source, proposals });
        const accepted = store.classify({ sessionId: sid, messageId: s.message_id, targetIds: targets.map((t) => t.targetId), intents: proposals });
        await adapters.delivery?.onClassification?.({ sessionId: sid, source: acceptedPacket.source, intents: accepted, proposals });
      }));
    }
    for (const source of store.completed(sid).reverse()) {
      const candidates = candidateRows(sid);
      if (!candidates.rows.length) continue;
      if (candidates.partial) refuse("tracking_unavailable", "Tracking is partial — too many relevant requests", 503);
      const receipts = store.receipts(sid, [source.messageId], source.completedAt);
      const requests = store.answerContext(sid, source.messageId, candidates.rows.filter((r) => r.sourceCreatedAt <= source.completedAt).map(({ sourceCreatedAt, sourceSpans, ...r }) => ({ ...r, userSources: sourceSpans })));
      const packet = { v: 1, source: { sessionId: sid, messageId: source.messageId, parts: source.parts }, requests, receipts: receipts.map((r) => ({ id: r.id, producer: r.producer, kind: r.kind, label: r.label, expiresAt: r.expiresAt, request: r.request ?? null, requestRevision: r.requestRevision ?? null })) };
      if (!packet.requests.length) continue;
      await isolated(source.messageId, () => extraction("answer", sid, source.messageId, packet, (output, key) => store.saveAnswers({ key, sessionId: sid, source, answers: output.answers })));
    }
    if (store.hasUncertain(sid)) store.setTracking(sid, "partial", "Tracking needs clarification — continue in chat");
    return store.hasUncertain(sid);
  }
  async function reconcile(sid) {
    const e = enrollment(sid);
    if (!e?.enabled) return;
    // A created-at scan cannot see a later update to an already scanned ID.
    // Keep unfinished IDs durably and read those exact sources on every repair.
    for (const id of store.unfinished(sid)) {
      const m = await oc.getMessage(sid, id);
      if (!m) refuse("tracking_unavailable", "Tracking is partial — an unfinished source couldn't be read", 503);
      captureAssistant(sid, { id, type: "assistant", createdAt: m.info?.time?.created, toolCallIds: (m.parts ?? []).filter((p) => p.type === "tool").map((p) => p.callID) }, m);
    }
    const checkpoint = store.checkpoint(sid);
    const page = await oc.listMessagesSince(sid, { after: checkpoint.after ?? { at: e.since_at, id: "" }, max: 100, includeRecords: true });
    if (page.olderNotRead) { store.setTracking(sid, "partial", "Tracking is partial — earlier messages couldn't be read. Retry tracking"); return; }
    const byId = new Map(page.messages.map((m) => [m?.info?.id, m]));
    for (const record of page.records ?? []) {
      const id = record.id, created = record.createdAt, m = byId.get(id);
      if (typeof id !== "string" || !Number.isSafeInteger(created)) { store.setTracking(sid, "partial", "Tracking couldn't verify the message timeline"); return; }
      let human = false;
      if (created >= e.since_at && record.type === "user" && m?.info.role === "user") {
        const intake = store.intake(id), origin = origins?.getRecord?.(id);
        const positive = origin?.origin === "user" && origin.sessionID === sid || intake?.fact?.positive_user === 1;
        const text = (m.parts ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
        if (positive && text) {
          // Finish earlier completed sources before a later delivered ask can
          // revise their candidate identities. A reconnect page can contain
          // an entire old-answer → human-revision → new-answer sequence.
          // An attribution failure (retried on its own timer) never stops
          // this later message from being recorded as delivered.
          try { await attribute(sid); } catch (error) { warn("[requests] attribution is behind:", error?.code ?? error?.message ?? error); }
          if (!intake) store.reserveHuman({ sessionId: sid, messageId: id, text, createdAt: created });
          store.confirmDelivered({ sessionId: sid, messageId: id, text, createdAt: created, positive: true });
          human = true;
        }
      }
      const segment = store.observeCanonical(sid, record, human);
      if (segment && created >= e.since_at && record.type === "assistant" && m?.info.role === "assistant") captureAssistant(sid, record, m);
      // Saved source snapshots precede this bookmark. Synthetic/unknown-origin
      // records never enter the semantic queue and cannot hold it hostage.
      store.setCheckpoint(sid, { at: created, id }, page.hasMore ? "catching_up" : "current");
    }
    const deferred = new Set();
    const partial = await attribute(sid, deferred);
    failures.delete(sid);
    // Deferred sources come back on their own retry timer; rescheduling for them now would spin.
    const catchingUp = page.hasMore || store.unclassified(sid).some((s) => !deferred.has(s.message_id));
    // A deferred source still shows as a tracking error (later sources went ahead regardless).
    if (deferred.error) fault(sid, deferred.error);
    else if (!partial) store.setTracking(sid, catchingUp ? "catching_up" : "current", catchingUp ? "Catching up on requests" : null);
    if (catchingUp) schedule(sid);
  }
  function captureAssistant(sid, record, m) {
    if (m?.info?.role !== "assistant" || m.info.id !== record.id) refuse("SOURCE_CONFLICT", "Tracking couldn't verify an unfinished source", 409);
    store.observeCanonical(sid, record, false);
    const complete = Number.isSafeInteger(m.info.time?.completed);
    if (complete) {
      const parts = (m.parts ?? []).filter((p) => p.type === "text" && p.text?.trim()).map((p) => ({ partId: p.id, text: p.text, completedAt: m.info.time.completed }));
      if (parts.length) store.rememberCompleted(sid, record.id, { messageId: record.id, parts, createdAt: record.createdAt, completedAt: m.info.time.completed, observedAt: now() });
    }
    store.noteUnfinished(sid, record.id, !complete);
  }
  function schedule(sid) {
    const key = enrollment(sid)?.id ?? sid;
    if (!again.has(key)) again.set(key, new Set());
    again.get(key).add(sid);
    if (active.has(key)) return active.get(key);
    const job = Promise.resolve().then(async () => {
      while (again.get(key)?.size) { const next = again.get(key).values().next().value; again.get(key).delete(next); try { await reconcile(next); } catch (e) { fault(next, e); } }
    }).finally(() => { active.delete(key); again.delete(key); });
    active.set(key, job); return job;
  }
  // Every ordinary conversation is tracked from its first human message. The box
  // resolves the project from the session's own folder (resolveScope) — nothing
  // is selected by a client — and records the boundary: earlier messages are
  // never read. A conversation left off by the removed control is turned back
  // on with a fresh boundary. Cheap and idempotent once a conversation is on.
  function track(sid, since = null) {
    const current = enrollment(sid);
    if (current?.enabled) return Promise.resolve(current);
    if (!tracking.has(sid)) tracking.set(sid, begin(sid, current, since).finally(() => tracking.delete(sid)));
    return tracking.get(sid);
  }
  async function begin(sid, current, since) {
    let projectSlug = current?.project_slug;
    if (!projectSlug) {
      if (typeof resolveScope !== "function") refuse("tracking_unavailable", "Request tracking is unavailable on this box", 503);
      const scope = await resolveScope(sid);
      if (!scope.tracked) { store.clearPendingScope(sid); return null; }
      projectSlug = scope.projectSlug;
    }
    store.enroll({ sessionId: sid, projectSlug, enabled: true, sinceAt: since });
    failures.delete(sid);
    const e = enrollment(sid);
    // Ticket lifetimes are process-local. Observe every committed enrollment
    // transition before another request can use an old ticket.
    await adapters.artifacts?.onEnrollment?.(e);
    return e;
  }
  const service = {
    store,
    checkConsent: (sid, instruction) => model("consent", null, sid, instruction),
    registerAdapters(next) { requireObject(next, ["artifacts", "delivery"], []); Object.assign(adapters, next); hint(); },
    capabilities() {
      try { store.available(); return { v: 1, supported: true, enabled: store.sessions().length > 0, features: { answers: true, delivery: adapters.delivery?.supported === true }, viewer: adapters.artifacts?.viewerCapabilities?.() ?? { supported: false, reason: "Private artifact viewing is not available on this build" } }; }
      catch { return { v: 1, supported: false, enabled: false, features: { answers: false, delivery: false }, reason: "Request tracking is unavailable on this box" }; }
    },
    track,
    reserveSend(input) {
      try {
        if (input?.origin !== "user" || !enrollment(input.sessionId)?.enabled) return input;
        const messageID = input.messageID || mintPromptId(), old = store.intake(messageID);
        if (old && old.text !== input.text) refuse("idempotency_conflict", "This message's text changed", 409);
        if (!old && input.text) store.reserveHuman({ sessionId: input.sessionId, messageId: messageID, text: input.text, createdAt: now() });
        return { ...input, messageID };
      } catch (e) { if (e?.code === "idempotency_conflict") throw e; fault(input?.sessionId, e); return input; }
    },
    async beforePrompt({ sessionId, messageId, text, origin, mayRecord }) {
      if (origin !== "user" || !text) return;
      // The boundary is just before this message. Resolving the scope (session, folder, git) never holds the send for
      // long: past trackWaitMs the message goes out and tracking starts as soon as the scope resolves, from this boundary.
      const since = now();
      // Durable BEFORE the lookup: if the scope can't be resolved now (or the box restarts first), this ask is still recovered
      // from the conversation once it can — the marker is the boundary, consumed when tracking starts.
      if (!enrollment(sessionId)) store.notePendingScope(sessionId, since, messageId);
      const started = track(sessionId, since);
      let timer;
      const settled = await Promise.race([started, new Promise((resolve) => { timer = setTimeout(resolve, trackWaitMs, undefined); timer.unref?.(); })]).finally(() => clearTimeout(timer));
      if (settled === undefined) {
        started.then((e) => { if (e) schedule(sessionId); }, (error) => fault(sessionId, error));
        return;
      }
      if (!settled) return; // not an ordinary conversation: nothing to track
      if (!store.intake(messageId)) store.reserveHuman({ sessionId, messageId, text, createdAt: now() });
      store.confirmHuman({ sessionId, messageId, positive: mayRecord, acceptance: "reserved" });
    },
    async afterPrompt({ sessionId, messageId, origin, outcome, mayRecord }) {
      if (origin !== "user" || !store.intake(messageId)) return;
      store.confirmHuman({ sessionId, messageId, positive: mayRecord, acceptance: outcome });
      if (outcome === "accepted" || outcome === "unknown") schedule(sessionId);
    },
    cancel({ sessionId, id, outcome }) { if (outcome === "cancelled" && store.intake(id)) store.confirmHuman({ sessionId, messageId: id, acceptance: "cancelled" }); },
    async successor(pred, succ) { try { if (!enrollment(pred)) return; store.successor(pred, succ); schedule(pred); schedule(succ); } catch (e) { fault(pred, e); } },
    observeRaw(event) {
      if (!relevant.has(event?.type)) return Promise.resolve();
      const sid = event.data?.sessionID; if (!sid || !enrollment(sid)?.enabled) return Promise.resolve();
      if (event.type === "session.inbox.cancelled" && event.data?.inboxID && store.intake(event.data.inboxID)) store.confirmHuman({ sessionId: sid, messageId: event.data.inboxID, acceptance: "cancelled" });
      return schedule(sid);
    },
    async reconnect() {
      // Asks sent while a conversation's scope couldn't be resolved: try again, with no new ask needed. Still failing → stays pending
      // (and shows the tracking error again after a restart); resolved → tracking starts at the recorded boundary.
      for (const p of store.pendingScopes(20)) {
        try { if (await track(p.sessionId, p.sinceAt)) await schedule(p.sessionId); }
        catch (e) { fault(p.sessionId, e); }
      }
      const sessions = store.sessions(); const batch = [...sessions.slice(sweepOffset), ...sessions.slice(0, sweepOffset)].slice(0, 20); if (sessions.length) sweepOffset = (sweepOffset + batch.length) % sessions.length; for (const s of batch) await schedule(s.sessionId); await adapters.delivery?.reconnect?.(); },
    async retry({ sessionId, mutationId }) { requireString(mutationId, 200); if (!(await track(sessionId))) refuse("not_enrolled", "Request tracking doesn't apply to this conversation", 403); const pending = active.has(enrollment(sessionId).id); store.resetExtractions(sessionId); schedule(sessionId); return { v: 1, ok: true, state: pending ? "already_pending" : "scheduled" }; },
    list(input) { adapters.delivery?.beforeRead?.(input); const read = withTrackingFailure(store.readList(input), input); return adapters.delivery?.enrich?.(read) ?? read; },
    conversation({ sessionId, ...input }) { adapters.delivery?.beforeRead?.({ ...input, sessionId }); const read = withTrackingFailure(store.readList({ ...input, sessionId }), { sessionId }); return adapters.delivery?.enrich?.(read) ?? read; },
    detail({ request }) { adapters.delivery?.beforeRead?.({ request }); const read = store.readDetail(request); const result = withTrackingFailure(read, { enrollmentId: read.request.enrollment.id }); return adapters.delivery?.enrich?.(result) ?? result; },
    history(input) { return store.readHistory(input); }, evidence(input) { return store.readEvidence(input); },
    onError(fact, error) { fault(fact.sessionId, error); },
    async registerReceipt(receipt) { const result = store.registerReceipt(receipt); if (enrollment(receipt.producer.sessionId)?.enabled) await schedule(receipt.producer.sessionId); return result; },
    updateReceiptAvailability(id, availability, checkedAt) { return store.updateReceiptAvailability(id, availability, checkedAt); },
    receiptForRequest(input) { return store.receiptForRequest(input); },
    async agentContext(input) {
      requireObject(input, ["sessionID", "messageID", "callID", "cursor"], ["sessionID", "messageID", "callID"]); for (const key of ["sessionID", "messageID", "callID"]) requireString(input[key], 200);
      if (input.cursor !== undefined) requireString(input.cursor, 4096);
      const context = store.context({ sessionId: input.sessionID, cursor: input.cursor });
      if (!context.attempt && await classifySession(input.sessionID) !== "led") refuse("NOT_BOUND", "Only an enrolled lead or bound attempt can read request context", 403);
      const m = await oc.getMessage(input.sessionID, input.messageID);
      const part = m?.info?.role === "assistant" && m.parts?.find((p) => p.type === "tool" && p.tool === "request_context" && p.callID === input.callID && p.state?.status === "running");
      if (!part || !isDeepStrictEqual(part.state?.input, input.cursor === undefined ? {} : { cursor: input.cursor })) refuse("NOT_BOUND", "Couldn't verify this request_context invocation", 403);
      return context;
    },
    adapter(name) { return adapters[name] ?? noBackend(); },
    async idle() { await Promise.all([...active.values()]); },
    stop() { for (const timer of retryTimers.values()) clearTimeout(timer); retryTimers.clear(); },
  };
  return service;
}
