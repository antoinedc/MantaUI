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
// A question about 20 requests can take the writer longer than the model limit. A message that failed twice is asked about only
// the few most recently active ones: less to choose from, but it is read instead of given up.
const SHORT_AFTER = 2;
const SHORT_OFFER = 5;
// One attribution question. `fits` counts the input hash checkedPacket adds.
const PACKET_MAX_BYTES = 64 * 1024;
const fits = (packet) => Buffer.byteLength(JSON.stringify({ ...packet, inputHash: "0".repeat(64) })) <= PACKET_MAX_BYTES;
// `items` (most important first) without as many from the end as it takes for `build(items)` to fit; none if even one is too much.
function fitting(items, build) {
  let n = items.length;
  while (n && !fits(build(items.slice(0, n)))) n--;
  return items.slice(0, n);
}
// The order inside a question.
const byRequestId = (rows) => rows.sort((a, b) => a.request.requestId.localeCompare(b.request.requestId));
const noBackend = () => refuse("unavailable", "Request tracking is unavailable on this box", 503);
// The configured writer is whichever cheap model the box picked; many of them wrap the requested JSON in one Markdown code
// fence. Strip exactly that wrapper before the strict parse (anything else around the JSON is still refused there).
export function unfence(raw) { const m = typeof raw === "string" ? /^\s*```(?:json)?[ \t]*\r?\n([\s\S]*?)\n\s*```\s*$/i.exec(raw) : null; return m ? m[1] : raw; }

// Every place a reply quotes the question: [the object holding quote/start/end, the text it claims to be from].
function quotes(kind, value, packet) {
  const list = (v) => (Array.isArray(v) ? v : []);
  return kind === "intent"
    ? list(value?.intents).map((i) => [i?.span, packet.source.text])
    : list(value?.answers).flatMap((a) => list(a?.findings)).map((f) => [f, packet.source.parts.find((p) => p.partId === f?.partId)?.text]);
}

// The attribution models copy quotes well but count UTF-16 offsets badly. The quoted words are the evidence, so offsets that
// don't match are recomputed from them: the verbatim occurrence nearest the claimed start. Anything else (a quote that isn't
// in the text, a reply that isn't JSON) is left as it is for the strict parse to refuse.
export function locateQuotes(kind, raw, packet) {
  let value;
  try { value = JSON.parse(raw); } catch { return raw; } // parseExtraction refuses it
  for (const [s, text] of quotes(kind, value, packet)) {
    if (typeof text !== "string" || typeof s?.quote !== "string" || !s.quote || !Number.isInteger(s.start) || !Number.isInteger(s.end)) continue;
    if (s.end - s.start === s.quote.length && text.slice(s.start, s.end) === s.quote) continue;
    let best = -1;
    for (let at = text.indexOf(s.quote); at >= 0; at = text.indexOf(s.quote, at + 1)) if (best < 0 || Math.abs(at - s.start) < Math.abs(best - s.start)) best = at;
    if (best >= 0) { s.start = best; s.end = best + s.quote.length; }
  }
  return value;
}

// What the failure line says about a question, to count the causes: its size, the model, how long it took, and whether the
// reply was refused over words that aren't in the text. Never the quote or the reply.
function failureDetails(kind, packet, asked, error) {
  const details = [`${(Buffer.byteLength(JSON.stringify(packet)) / 1024).toFixed(1)} KB`];
  if (asked.startedAt !== undefined) details.push(`${((asked.endedAt - asked.startedAt) / 1000).toFixed(1)} s`, asked.model);
  const unverified = ["Tracking couldn't verify the source spans", "Tracking couldn't verify the finding source"].includes(error?.message);
  if (unverified && quotes(kind, asked.reply, packet).some(([s, text]) => typeof text === "string" && typeof s?.quote === "string" && !text.includes(s.quote))) details.push("quote not in the text");
  return `(${details.join(", ")})`;
}

// The lead's last reply goes to the attribution model as a bounded excerpt: its tail, where a proposal ends up, at most
// PRECEDING_ASSISTANT_MAX UTF-8 bytes and never splitting a character.
export function excerpt(text) {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= PRECEDING_ASSISTANT_MAX) return text;
  let start = bytes.length - PRECEDING_ASSISTANT_MAX;
  while ((bytes[start] & 0xc0) === 0x80) start++; // skip continuation bytes: begin on a character boundary
  return bytes.subarray(start).toString("utf8");
}

export function createRequestsEngine({ store = createRequestStore(), oc, origins, resolveScope, classifySession, resolveWriter, generate, listProjects = async () => [], hint = () => {}, now = Date.now, warn = console.warn, timeoutMs = 60_000, trackWaitMs = 2_000 } = {}) {
  const active = new Map(), again = new Map(), failures = new Map(), tracking = new Map();
  const adapters = { artifacts: null, delivery: null };
  const retryTimers = new Map();
  let sweepOffset = 0;
  let calls = 0;
  let revived = false;
  const waiting = [];
  // `asked`, when given, is filled with the model's name and when the call started and ended (the wait for a slot not counted).
  async function model(kind, packet, sessionId, instruction = null, asked = {}) {
    if (calls >= 2) await new Promise((resolve) => waiting.push(resolve));
    calls++;
    const controller = new AbortController();
    let timer;
    try {
      const writer = await resolveWriter(sessionId);
      if (!writer) refuse("tracking_unavailable", "No connected attribution model is available", 503);
      asked.model = `${writer.providerID}/${writer.modelID}`;
      asked.startedAt = performance.now();
      const pending = Promise.resolve().then(() => generate({ instruction: instruction ?? extractionInstruction(kind, packet), model: writer, signal: controller.signal }));
      // An ignored abort must not let a third live provider call enter. The
      // caller gets a deadline; the provider slot is held until transport settles.
      pending.then(() => { calls--; waiting.shift()?.(); }, () => { calls--; waiting.shift()?.(); });
      return await Promise.race([pending, new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new RequestError("tracking_unavailable", "Request attribution timed out", 503)); }, timeoutMs); })]);
    } catch (e) { if (!timer) { calls--; waiting.shift()?.(); } throw e; }
    finally { clearTimeout(timer); asked.endedAt = performance.now(); }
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
  async function extraction(kind, sid, sourceId, packet, apply, shorter = null) {
    // An intent is one logical observation per delivered human source.
    // Reconnect must reuse the packet of an accepted result, even if the
    // candidate list changes while that result is waiting to be applied.
    // Without one, a retry asks the packet built for this pass: later messages
    // were read meanwhile, and the old candidates would let this older message
    // revise a request a newer one has revised since.
    const savedKey = kind === "intent" ? store.extractionForSource({ sessionId: sid, kind, sourceId }) : null;
    const saved = savedKey ? store.extraction(savedKey) : null;
    if (shorter && saved?.attempts >= SHORT_AFTER) packet = shorter;
    // A source too large to ask about on its own is given up below, like one that keeps failing. It isn't validated: nothing is sent.
    packet = saved?.output ? saved.input : fits(packet) ? checkedPacket(kind, packet) : packet;
    const tooLarge = !fits(packet);
    const key = savedKey ?? `${kind}:${sourceId}:${packetHash(packet)}`;
    if (!saved) store.enqueue({ key, sessionId: sid, kind, sourceId, input: packet });
    let q = saved ?? store.extraction(key);
    if (q.done) return q.output;
    if (saved && !saved.output && !tooLarge && saved.input.inputHash !== packet.inputHash) store.replaceExtractionInput(key, packet);
    // A source that keeps failing is given up rather than blocking every later message of the conversation for good: an
    // intent becomes "no request", an answer is skipped.
    if (tooLarge || q.attempts >= MAX_ATTEMPTS) {
      warn(`[requests] gave up attributing ${kind} for ${sourceId} ${tooLarge ? "as it is too large to ask about" : `after ${q.attempts} attempts`}; continuing without it`);
      const empty = kind === "intent" ? { v: 1, intents: [] } : { v: 1, answers: [], unassignedReceiptIds: [] };
      try { await apply(empty, key, packet); } catch (e) { warn(`[requests] couldn't record the skipped ${kind}:`, e?.code ?? e?.message ?? e); }
      store.finishExtraction(key);
      return empty;
    }
    if (q.next_at > now()) refuse("tracking_unavailable", "Couldn't attribute this source yet; retrying", 503);
    const asked = {};
    try {
      let output = q.output;
      if (!output) {
        asked.reply = locateQuotes(kind, unfence(await model(kind, packet, sid, null, asked)), packet);
        output = parseExtraction(kind, asked.reply, packet);
      }
      // Commit the accepted output BEFORE applying it. Reconnect reuses this
      // exact result even if applying the projection was interrupted.
      store.acceptExtraction(key, output);
      await apply(output, key, packet);
      store.finishExtraction(key);
      return output;
    } catch (e) {
      warn(`[requests] ${kind} attribution failed for ${sourceId} (attempt ${q.attempts + 1}):`, e?.code ?? "error", e?.message ?? e, failureDetails(kind, packet, asked, e));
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
    const isolated = async (id, run) => { try { await run(); } catch (e) { deferred.add(id); deferred.error ??= e; } };
    // One list for the whole pass, rebuilt only once the store has changed: a finished answer costs a revision read, not a list.
    let listed = null;
    const candidatesNow = () => {
      const revision = store.revision();
      if (listed?.revision !== revision) listed = { revision, list: store.attributionList(sid) };
      return listed.list;
    };
    for (const s of store.unclassified(sid)) {
      const recent = candidatesNow().asOf(s.created_at);
      const pending = store.pendingClarifications(sid, s.created_at);
      const reply = store.precedingAssistantText(sid, s.message_id);
      const projects = await knownProjects();
      const build = (requests, pendingClarifications) => ({ v: 1, source: { sessionId: s.session_id, userMessageId: s.message_id, text: s.text, createdAt: s.created_at }, ...(reply ? { precedingAssistant: { messageId: reply.messageId, text: excerpt(reply.text) } } : {}), projectSlug: enrollment(sid).project_slug, candidates: byRequestId([...requests]).map((r) => ({ ...r, currentFinding: null })), pendingClarifications, ...(projects.length ? { projects } : {}) });
      // Over the size limit the least recently active requests go first, then the oldest open clarifications.
      const requests = fitting(recent, (kept) => build(kept, pending));
      const clarifications = fitting([...pending].reverse(), (kept) => build(requests, [...kept].reverse())).reverse();
      const packet = build(requests, clarifications);
      const shorter = build(requests.slice(0, SHORT_OFFER), clarifications);
      await isolated(s.message_id, () => extraction("intent", sid, s.message_id, packet, async (output) => {
        const proposals = output.intents.map((i) => ({ kind: i.kind, span: i.span, ...(i.title != null ? { title: i.title } : {}), ...(i.requestId != null ? { requestId: i.requestId } : {}), ...(i.resolvesIntakeId != null ? { resolvesIntakeId: i.resolvesIntakeId } : {}), ...(i.project && i.kind !== "uncertain" ? { project: i.project } : {}) }));
        store.classify({ sessionId: sid, messageId: s.message_id, intents: proposals });
      }, shorter));
    }
    const windowStart = store.attributionStart(sid);
    // An answer's saved list is fixed for good, so one that finished after a still unread message waits until that message is
    // read or given up (its own retry brings the pass back).
    const unreadSince = store.unclassified(sid)[0]?.created_at ?? Infinity;
    for (const source of store.completed(sid).reverse()) {
      // A long chat has 100 answers to go through at every step: other work on the server runs between two of them.
      await new Promise((resolve) => setImmediate(resolve));
      const receipts = store.receipts(sid, [source.messageId], source.completedAt);
      const build = (requests) => ({ v: 1, source: { sessionId: sid, messageId: source.messageId, parts: source.parts }, requests, receipts: receipts.map((r) => ({ id: r.id, producer: r.producer, kind: r.kind, label: r.label, expiresAt: r.expiresAt, request: r.request ?? null, requestRevision: r.requestRevision ?? null })) });
      // An answer already asked about keeps its saved list. One never asked about is left alone if it finished before the window.
      let offered = 0;
      const requests = store.answerContext(sid, source.messageId, () => {
        const list = candidatesNow();
        if (!list.size || source.completedAt < windowStart || source.completedAt >= unreadSince) return null;
        const recent = list.asOf(source.completedAt).map(({ sourceSpans, ...r }) => ({ ...r, userSources: sourceSpans }));
        offered = recent.length;
        return byRequestId(fitting(recent, build));
      });
      if (!requests) continue;
      const packet = build(requests);
      // Nothing to choose from: not asked. Unless requests were dropped for size and the answer alone is too large: that is given up.
      if (!requests.length && (!offered || fits(packet))) continue;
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
      // Cleared in the same turn that finds nothing left: a source queued any later starts a new pass instead of being dropped with this one.
      try {
        while (again.get(key)?.size) { const next = again.get(key).values().next().value; again.get(key).delete(next); try { await reconcile(next); } catch (e) { fault(next, e); } }
      } finally { active.delete(key); again.delete(key); }
    });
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
    isLed: async (sid) => (await classifySession(sid)) === "led",
    registerAdapters(next) { requireObject(next, ["artifacts", "delivery"], []); Object.assign(adapters, next); hint(); },
    capabilities() {
      try { store.available(); return { v: 1, supported: true, enabled: store.sessions().length > 0, features: { answers: true, delivery: false, work: adapters.delivery?.supported === true }, viewer: adapters.artifacts?.viewerCapabilities?.() ?? { supported: false, reason: "Private artifact viewing is not available on this build" } }; }
      catch { return { v: 1, supported: false, enabled: false, features: { answers: false, delivery: false, work: false }, reason: "Request tracking is unavailable on this box" }; }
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
      // (the timer is not unref'd: it is what ends the wait when the scope never resolves, and `finally` clears it)
      const settled = await Promise.race([started, new Promise((resolve) => { timer = setTimeout(resolve, trackWaitMs, undefined); })]).finally(() => clearTimeout(timer));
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
      // Once per start: a source an earlier run left unread, its tries (nearly) used up, gets the shorter question's tries again.
      if (!revived) { store.retryPending(SHORT_AFTER); revived = true; }
      // Asks sent while a conversation's scope couldn't be resolved: try again, with no new ask needed. Still failing → stays pending
      // (and shows the tracking error again after a restart); resolved → tracking starts at the recorded boundary.
      for (const p of store.pendingScopes(20)) {
        try { if (await track(p.sessionId, p.sinceAt)) await schedule(p.sessionId); }
        catch (e) { fault(p.sessionId, e); }
      }
      const sessions = store.sessions(); const batch = [...sessions.slice(sweepOffset), ...sessions.slice(0, sweepOffset)].slice(0, 20); if (sessions.length) sweepOffset = (sweepOffset + batch.length) % sessions.length; for (const s of batch) await schedule(s.sessionId); await adapters.delivery?.reconnect?.(); },
    async retry({ sessionId, mutationId }) { requireString(mutationId, 200); if (!(await track(sessionId))) refuse("not_enrolled", "Request tracking doesn't apply to this conversation", 403); const pending = active.has(enrollment(sessionId).id); store.resetExtractions(sessionId); schedule(sessionId); return { v: 1, ok: true, state: pending ? "already_pending" : "scheduled" }; },
    list(input) { return withTrackingFailure(store.readList(input), input); },
    conversation({ sessionId, ...input }) { return withTrackingFailure(store.readList({ ...input, sessionId }), { sessionId }); },
    detail({ request }) { const read = store.readDetail(request); return withTrackingFailure(read, { enrollmentId: read.request.enrollment.id }); },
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
