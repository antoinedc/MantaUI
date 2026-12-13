// background/engine.mjs — durable, deterministic background routing (spec 2026-12-13).
//
// The box RECORDS every trusted background input (a schedule firing, a webhook, a peer message, a plugin job's end, a
// tracker question, a task result) in a durable receipt BEFORE accepting it, then delivers it into the EXISTING lead
// conversation through the existing admission seam, one fenced claim per chain, and settles the receipt only when the
// message is read back from the conversation. There is no hidden model, no content classifier and no keyword rule here:
// the only things that ever change an outcome are facts — an authoritative schedule cancellation, an exact repeat of a
// check that is still waiting unclaimed, a confirmed delivery, a dead destination, an hour without one.
//
//   waiting → sending → posted      (members of a folded leader: waiting → folded when the leader is confirmed)
//   waiting → cancelled             (schedule cancelled before the input was claimed)
//   waiting|sending → failed        (1 h unresolved, or the destination is gone; never re-sent automatically)
//
// Everything that touches the world is injected, so the fault tests drive every boundary (persist, ack, send, confirm).

import { randomUUID } from "node:crypto";
import { ORIGINS, PAGE_SIZE, contentHash, payloadHash, scheduleGeneration } from "./store.mjs";

export const FAIL_AFTER_MS = 60 * 60 * 1000;
export const LEASE_MS = 60_000;
export const BACKOFF_FIRST_MS = 5_000;
export const BACKOFF_MAX_MS = 5 * 60_000;
export const EXTERNAL_PENDING_CAP = 20; // the existing per-chat deferred-prompt cap (promptDelivery MAX_PENDING_PER_SESSION)
const EXTERNAL_ORIGINS = new Set(["webhook", "peer"]);
const GLOBAL_KEY_ORIGINS = new Set(["tracker", "job"]); // a message id is globally unique and wins across re-resolution
const FAILED_RECONCILE_WINDOW_MS = 24 * 60 * 60 * 1000;
const SAFE_ERRORS = { INVALID: "invalid request", CONFLICT: "conflict", FULL: "queue full", UNAVAILABLE: "unavailable" };
export const safeErrorFor = (code) => SAFE_ERRORS[code] ?? "unavailable";

export const backoffMs = (attempts) => Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.max(0, attempts - 1));
const isStr = (v) => typeof v === "string" && v !== "";
const isDefinite = (e) => typeof e?.status === "number" && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 409 && e.status !== 429;
const mintMessageId = () => `msg_${randomUUID()}`;

/** The shape check for `accept`. Returns an error string, or null. */
export function validateEnvelope(env) {
  if (!env || typeof env !== "object") return "envelope";
  const { sessionId, origin, sourceRef, eventKey, text, messageID, schedule, synthetic } = env;
  if (!isStr(sessionId) || !isStr(origin) || !ORIGINS.includes(origin) || !isStr(eventKey) || !isStr(text)) return "fields";
  if (sourceRef != null && typeof sourceRef !== "string") return "sourceRef";
  if (messageID != null && !isStr(messageID)) return "messageID";
  if (schedule != null) {
    if (typeof schedule !== "object" || !isStr(schedule.id) || typeof schedule.createdAt !== "number" || !Number.isFinite(schedule.createdAt) || !isStr(schedule.minute) || typeof schedule.recurring !== "boolean") return "schedule";
  }
  if (synthetic != null && (typeof synthetic !== "object" || Array.isArray(synthetic))) return "synthetic";
  if (origin === "job" && !synthetic) return "synthetic";
  if ((origin === "tracker" || origin === "job") && !isStr(messageID)) return "messageID";
  return null;
}

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createBackgroundStore>} deps.store
 * @param {(sessionId:string)=>Promise<"led"|"not-led"|"unknown">} deps.classify  agents.classifySession on the resolved target
 * @param {(sessionId:string)=>{target:string, fenced?:boolean}} deps.resolveTarget  handoff admission resolver (sync)
 * @param {(sessionId:string)=>string} [deps.rootOf]  the root of the handoff chain (default: the id itself)
 * @param {(sessionId:string)=>string[]} [deps.chainOf]
 * @param {(args:object)=>Promise<any>} deps.send       handoffEngine.admitPrompt
 * @param {(sessionId:string, body:object)=>Promise<any>} deps.sendSynthetic  handoffEngine.admitSynthetic
 * @param {(sessionId:string, id:string)=>Promise<{state:"found"|"inbox"|"missing"|"unknown", kind?:string, text?:string}>} deps.readMessage
 * @param {(id:string)=>boolean} [deps.heldHas]   is this message parked in a handoff hold?
 * @param {(sessionId:string)=>boolean} [deps.isBusy]
 * @param {(sessionId:string)=>void} [deps.noteSent]
 * @param {(args:object)=>Promise<any>} [deps.legacyDeliver]  the existing path, used for a chat the lead does not lead
 * @param {{resolve?:Function, assign?:Function, topicOf?:Function}} [deps.topics]
 * @param {(evt:object)=>void} [deps.publish]
 * @param {(row:object)=>Promise<void>} [deps.notifyFailure]
 * @param {(sessionId:string)=>Promise<"yes"|"no"|"unknown">} [deps.sessionAccess]
 */
export function createBackgroundEngine(deps) {
  const {
    store,
    classify,
    resolveTarget,
    rootOf = (s) => s,
    chainOf = (s) => [s],
    send,
    sendSynthetic,
    readMessage,
    heldHas = () => false,
    isBusy = () => false,
    noteSent = () => {},
    legacyDeliver = null,
    topics = {},
    publish = () => {},
    notifyFailure = null,
    sessionAccess = async () => "yes",
    now = Date.now,
    mint = mintMessageId,
    uuid = randomUUID,
    timers = { setTimeout: (...a) => setTimeout(...a), clearTimeout: (...a) => clearTimeout(...a) },
    warn = console.warn,
    failAfterMs = FAIL_AFTER_MS,
  } = deps;

  const draining = new Map(); // chain root → the running drain
  const again = new Set();
  const waitingOn = new Map(); // target session id → chain root whose head waits for that session to go idle
  const wakeTimers = new Map(); // chain root → timer
  let stopped = false;

  const detach = (p, what) => p.catch((e) => warn(`[background] ${what} failed:`, e?.message ?? e));
  const targetOf = (sessionId) => resolveTarget(sessionId).target;

  function hint(row, extra = []) {
    try {
      const ids = new Set([row.orphan ? null : targetOf(row.session_id), row.orphan ? null : row.session_id, ...extra]);
      for (const sessionId of ids) publish({ kind: "background.changed", payload: { sessionId } });
    } catch (e) {
      warn("[background] could not publish a change hint:", e?.message ?? e);
    }
  }

  // ---------------------------------------------------------------- intake

  /**
   * Record one input durably. Resolves `{ok:true,id}` ONLY after the receipt is committed.
   * @param {object} env  `{sessionId, origin, sourceRef?, eventKey, text, messageID?, schedule?, synthetic?}`
   * @param {{ led?: "led"|"unknown", mode?: "drain"|"mirror" }} [opts]
   */
  async function accept(env, opts = {}) {
    if (validateEnvelope(env)) return { ok: false, code: "INVALID" };
    const led = opts.led ?? "led";
    const mode = opts.mode ?? "drain";
    let r;
    try {
      const target = targetOf(env.sessionId);
      const chainRoot = rootOf(target);
      let topic = null;
      if (led === "led" && topics.resolve) {
        try {
          topic = (await topics.resolve({ sessionId: target, origin: env.origin, sourceRef: env.sourceRef ?? null, eventKey: env.eventKey, messageId: env.messageID ?? null, schedule: env.schedule ?? null, synthetic: env.synthetic ?? null })) ?? null;
        } catch (e) {
          warn("[background] topic lookup failed; recording without a topic:", e?.message ?? e);
        }
      }
      const envelope = { text: env.text, ...(env.schedule ? { schedule: env.schedule } : {}), ...(env.synthetic ? { synthetic: env.synthetic } : {}) };
      const hash = payloadHash({ origin: env.origin, sourceRef: env.sourceRef ?? null, text: env.text, schedule: env.schedule ?? null, synthetic: env.synthetic ?? null });
      const ukey = GLOBAL_KEY_ORIGINS.has(env.origin) ? `${env.origin}|${env.eventKey}` : `${chainRoot}|${env.origin}|${env.eventKey}`;
      r = store.insert({
        id: uuid(),
        ukey,
        origin: env.origin,
        eventKey: env.eventKey,
        sourceRef: env.sourceRef ?? null,
        sessionId: env.sessionId,
        chainRoot,
        project: topic?.project ?? null,
        topicId: topic?.topicId ?? null,
        mode,
        led,
        envelopeJson: JSON.stringify(envelope),
        payloadHash: hash,
        contentHash: contentHash({ origin: env.origin, sourceRef: env.sourceRef ?? null, text: env.text }),
        schedGen: scheduleGeneration(env.schedule),
        recurring: env.schedule?.recurring === true,
        foldable: led === "led" && mode === "drain" && env.schedule?.recurring === true,
        externalCap: EXTERNAL_ORIGINS.has(env.origin) ? EXTERNAL_PENDING_CAP : null,
        messageId: env.messageID ?? null,
        now: now(),
      });
      if (r.ok && !r.duplicate) {
        const row = store.get(r.id);
        hint(row);
        if (mode === "drain" && row.state === "waiting" && !row.leader_id) detach(drainChain(chainRoot), "drain");
      }
    } catch (e) {
      warn("[background] could not record an input:", e?.message ?? e);
      return { ok: false, code: "UNAVAILABLE" };
    }
    return r.ok ? { ok: true, id: r.id } : { ok: false, code: r.code };
  }

  /**
   * The seam for senders that used `promptDelivery.deliver`: a chat the lead leads gets a receipt (and the answer says so);
   * a chat known NOT to be led keeps its existing path untouched; one we cannot classify is staged durably and re-classified
   * before it is sent. Result shape is the old one plus `unavailable` / `invalid` / `conflict` flags.
   */
  async function route(args) {
    const { sessionId } = args ?? {};
    if (!isStr(sessionId)) return { delivered: false, queued: false, invalid: true };
    let kind;
    try {
      kind = await classify(targetOf(sessionId));
    } catch (e) {
      warn("[background] could not classify a conversation; staging the input:", e?.message ?? e);
      kind = "unknown";
    }
    if (kind === "not-led") {
      if (!legacyDeliver) return { delivered: false, queued: false, unavailable: true };
      return legacyDeliver(args);
    }
    const res = await accept(
      {
        sessionId,
        origin: args.origin,
        sourceRef: args.sourceRef ?? null,
        eventKey: args.eventKey ?? uuid(),
        text: args.text,
        ...(args.messageID ? { messageID: args.messageID } : {}),
        ...(args.schedule ? { schedule: args.schedule } : {}),
        ...(args.synthetic ? { synthetic: args.synthetic } : {}),
      },
      { led: kind === "led" ? "led" : "unknown" },
    );
    if (res.ok) return { delivered: false, queued: true, receiptId: res.id };
    const flag = { FULL: "rejected", UNAVAILABLE: "unavailable", INVALID: "invalid", CONFLICT: "conflict" }[res.code] ?? "unavailable";
    return { delivered: false, queued: false, [flag]: true, code: res.code };
  }

  // ---------------------------------------------------------------- evidence

  /** Where could this message be? The previous target, the current one, its chain; the first FOUND wins, any unknown makes the answer unknown. */
  async function locate(row, target, expect) {
    const ids = [...new Set([row.attempted_target, target, ...safeChain(target)].filter(Boolean))];
    let unknown = false;
    let inbox = false;
    for (const sid of ids) {
      let r;
      try {
        r = await readMessage(sid, row.message_id);
      } catch {
        r = { state: "unknown" };
      }
      if (r.state === "found") {
        if (!sameMessage(r, expect)) return { state: "mismatch", sessionId: sid };
        return { state: "found", sessionId: sid };
      }
      if (r.state === "inbox") inbox = true;
      else if (r.state !== "missing") unknown = true;
    }
    if (inbox || heldHas(row.message_id)) return { state: "held" };
    return { state: unknown ? "unknown" : "missing" };
  }
  const safeChain = (sid) => {
    try {
      return chainOf(sid);
    } catch {
      return [sid];
    }
  };
  /** A confirmed message must be the one we sent: same kind and same text where the box reports them. */
  function sameMessage(read, expect) {
    if (read.kind && expect.kind && read.kind !== expect.kind) return false;
    if (typeof read.text === "string" && typeof expect.text === "string" && read.text !== expect.text) return false;
    return true;
  }
  const expectOf = (row) => {
    const env = JSON.parse(row.envelope);
    return row.origin === "job" ? { kind: "synthetic", text: env.synthetic?.text } : { kind: "user", text: env.text };
  };

  // ---------------------------------------------------------------- settle

  function afterPosted(row, res, targetSession) {
    if (res?.ok && !res.already) hint(store.get(row.id), [targetSession]);
    if (res?.ok && topics.assign && row.topic_id && targetSession) {
      try {
        topics.assign({ sessionId: targetSession, messageId: row.message_id ?? store.get(row.id)?.message_id, topicId: row.topic_id });
      } catch (e) {
        warn("[background] topic membership could not be recorded:", e?.message ?? e);
      }
    }
  }

  function failRow(row, reason, { orphan = false, token = null } = {}) {
    const res = store.settleFailed({ id: row.id, token, reason, orphan, t: now() });
    if (res.ok && !res.already) {
      hint(store.get(row.id));
      detach(sendNotices(), "failure notice");
    }
    return res;
  }

  // ---------------------------------------------------------------- drain

  function scheduleWake(root, dueAt) {
    if (stopped) return;
    const old = wakeTimers.get(root);
    if (old) timers.clearTimeout(old);
    const h = timers.setTimeout(() => {
      wakeTimers.delete(root);
      detach(drainChain(root), "drain");
    }, Math.max(0, dueAt - now()));
    h?.unref?.();
    wakeTimers.set(root, h);
  }

  /** Drain one chain: re-entrant safe (a second caller marks "again" and shares the running drain's promise). */
  function drainChain(root) {
    if (stopped) return Promise.resolve();
    const running = draining.get(root);
    if (running) {
      again.add(root);
      return running;
    }
    const p = (async () => {
      try {
        do {
          again.delete(root);
          await stepChain(root);
        } while (again.has(root) && !stopped);
      } finally {
        draining.delete(root);
      }
    })();
    draining.set(root, p);
    return p;
  }

  async function stepChain(root) {
    for (let guard = 0; guard < 200; guard++) {
      const head = store.headOf(root);
      if (!head) return;
      const t = now();
      if (head.due_at > t) return scheduleWake(root, head.due_at);
      if (head.state === "sending" && head.lease_token && (head.lease_expiry ?? 0) > t) return; // a claim is in flight
      const next = await attempt(head, root);
      if (next !== "continue") return;
    }
  }

  async function attempt(head, root) {
    const target = targetOf(head.session_id);
    const expect = expectOf(head);
    const env = JSON.parse(head.envelope);

    // 1. a send might already have happened: look for it before doing anything else.
    if (head.maybe_sent === 1) {
      const ev = await locate(head, target, expect);
      if (ev.state === "found") {
        const res = store.settlePosted({ id: head.id, t: now() });
        afterPosted(head, res, ev.sessionId);
        return "continue";
      }
      if (ev.state === "mismatch") {
        warn(`[background] message ${head.message_id} exists with different content; not sending over it`);
        store.defer({ id: head.id, reason: "unconfirmed", dueAt: now() + backoffMs(head.attempts + 1), state: "sending" });
        return "stop";
      }
      if (ev.state === "held") {
        store.defer({ id: head.id, reason: "busy", dueAt: now() + backoffMs(Math.max(1, head.attempts)), state: "sending" });
        return "stop";
      }
      if (ev.state === "unknown") {
        store.defer({ id: head.id, reason: "unconfirmed", dueAt: now() + backoffMs(Math.max(1, head.attempts)), state: "sending" });
        return "stop";
      }
      // missing everywhere we know: definitely not delivered — fall through and send again under the SAME id
    }

    // 2. re-check the destination right before the first send; never redirect because a project matches
    let kind = "unknown";
    try {
      kind = await classify(target);
    } catch (e) {
      warn("[background] could not classify the destination:", e?.message ?? e);
    }
    if (kind === "unknown") {
      store.defer({ id: head.id, reason: "retry", dueAt: now() + backoffMs(head.attempts + 1) });
      return "stop";
    }

    // 3. the idle gate
    if (isBusy(target)) {
      waitingOn.set(target, root);
      if (head.reason !== "busy" || head.state !== "waiting") store.defer({ id: head.id, reason: "busy", dueAt: now() });
      return "stop";
    }

    // 4. one fenced claim
    const token = uuid();
    const claimed = store.claim({ id: head.id, token, lease: LEASE_MS, minted: mint(), t: now() });
    if (!claimed) return "continue"; // cancelled, settled or claimed elsewhere between the read and the claim
    // a topic membership is recorded BEFORE the message is posted (the same order the person's own sends use)
    if (claimed.topic_id && topics.assign) {
      try {
        topics.assign({ sessionId: target, messageId: claimed.message_id, topicId: claimed.topic_id });
      } catch (e) {
        warn("[background] topic membership could not be recorded:", e?.message ?? e);
      }
    }
    // 5. persist "about to send" first, so a crash right after reads as uncertain, never as unsent
    if (!store.markAttempt({ id: claimed.id, token, target, t: now() })) return "continue";

    let sent;
    try {
      sent =
        claimed.origin === "job"
          ? await sendSynthetic(target, { ...env.synthetic, id: claimed.message_id, delivery: "queue" })
          : await send({ sessionId: target, text: env.text, origin: claimed.origin, ...(claimed.source_ref ? { sourceRef: claimed.source_ref } : {}), messageID: claimed.message_id, delivery: "queue" });
    } catch (e) {
      return afterSendError(claimed, token, e);
    }
    const dest = sent?.deliveredTo ?? target;
    if (sent?.held === true) {
      // parked behind a handoff fence: the handoff owns the delivery now. Not proof of anything yet.
      store.defer({ id: claimed.id, token, reason: "busy", dueAt: now() + backoffMs(1), state: "sending" });
      return "stop";
    }
    const ev = await readMessage(dest, claimed.message_id).catch(() => ({ state: "unknown" }));
    if (ev.state === "found" && sameMessage(ev, expect)) {
      const res = store.settlePosted({ id: claimed.id, token, t: now() });
      if (res.fenced) return "continue";
      noteSent(dest);
      afterPosted(claimed, res, dest);
      return "continue";
    }
    if (ev.state === "inbox") {
      noteSent(dest);
      store.defer({ id: claimed.id, token, reason: "busy", dueAt: now() + backoffMs(1), state: "sending" });
      return "stop";
    }
    store.defer({ id: claimed.id, token, reason: "unconfirmed", dueAt: now() + backoffMs(claimed.attempts + 1), state: "sending" });
    return "stop";
  }

  function afterSendError(row, token, e) {
    if (e?.status === 404) {
      failRow(row, "target-gone", { orphan: true, token });
      return "continue";
    }
    if (isDefinite(e) && e?.uncertain !== true) {
      // refused before anything was written: safe to try the same id again later
      store.defer({ id: row.id, token, reason: "not-sent", dueAt: now() + backoffMs(row.attempts + 1), definitelyNotSent: true });
      return "stop";
    }
    store.defer({ id: row.id, token, reason: "unconfirmed", dueAt: now() + backoffMs(row.attempts + 1), state: "sending" });
    return "stop";
  }

  // ---------------------------------------------------------------- mirror (the sender keeps the retry)

  /**
   * A sender that owns its own retry (a job's result, the tracker's question): the receipt is written BEFORE the send and
   * follows the outcome; `send()` is the sender's own admission call. The sender retries under its own message id; this
   * only fences it from re-sending something already confirmed or terminally failed.
   */
  async function mirror({ origin, sessionId, messageId, sourceRef = null, text, synthetic = null, send: sendIt }) {
    let kind;
    try {
      kind = await classify(targetOf(sessionId));
    } catch (e) {
      warn("[background] could not classify a conversation; mirroring anyway:", e?.message ?? e);
      kind = "unknown";
    }
    if (kind === "not-led") return sendIt();
    const res = await accept({ sessionId, origin, sourceRef, eventKey: messageId, text, messageID: messageId, ...(synthetic ? { synthetic } : {}) }, { led: kind === "led" ? "led" : "unknown", mode: "mirror" });
    if (!res.ok) {
      // Never acknowledge before durable ownership: no receipt, no send.
      throw Object.assign(new Error(`background delivery unavailable (${res.code})`), { code: res.code, status: res.code === "FULL" ? 429 : 503 });
    }
    const row = store.get(res.id);
    const target = targetOf(sessionId);
    const expect = expectOf(row);
    if (row.state === "posted") return { deliveredTo: target, duplicate: true };
    if (row.state === "failed") throw Object.assign(new Error("background delivery failed; not sending again"), { terminalFailure: true, status: 404 });
    if (row.maybe_sent === 1) {
      const ev = await locate(row, target, expect);
      if (ev.state === "found") {
        const done = store.settlePosted({ id: row.id, t: now() });
        afterPosted(row, done, ev.sessionId);
        return { deliveredTo: ev.sessionId, duplicate: true };
      }
      if (ev.state === "held") return { deliveredTo: target, held: true };
    }
    if (row.topic_id && topics.assign) {
      try {
        topics.assign({ sessionId: target, messageId, topicId: row.topic_id });
      } catch (e) {
        warn("[background] topic membership could not be recorded:", e?.message ?? e);
      }
    }
    store.setMirrorState({ id: row.id, state: "sending", reason: row.reason, dueAt: now(), maybeSent: 1 });
    let sent;
    try {
      sent = await sendIt();
    } catch (e) {
      if (e?.status === 404) failRow(row, "target-gone", { orphan: true });
      else store.setMirrorState({ id: row.id, state: "sending", reason: isDefinite(e) ? "not-sent" : "unconfirmed", dueAt: now() + BACKOFF_FIRST_MS, maybeSent: isDefinite(e) && e?.uncertain !== true ? 0 : 1 });
      throw e;
    }
    const dest = sent?.deliveredTo ?? target;
    if (sent?.held === true) {
      store.setMirrorState({ id: row.id, state: "sending", reason: "busy", dueAt: now() + backoffMs(1), maybeSent: 1 });
      return sent;
    }
    const ev = await readMessage(dest, messageId).catch(() => ({ state: "unknown" }));
    if (ev.state === "found" && sameMessage(ev, expect)) {
      const done = store.settlePosted({ id: row.id, t: now() });
      afterPosted(row, done, dest);
      return sent;
    }
    if (ev.state === "inbox") {
      store.setMirrorState({ id: row.id, state: "sending", reason: "busy", dueAt: now() + backoffMs(1), maybeSent: 1 });
      return sent;
    }
    store.setMirrorState({ id: row.id, state: "sending", reason: "unconfirmed", dueAt: now() + BACKOFF_FIRST_MS, maybeSent: 1 });
    throw Object.assign(new Error("delivery could not be confirmed yet"), { uncertain: true });
  }

  // ---------------------------------------------------------------- cancellation

  /**
   * An authoritative schedule cancellation: the tombstone and every unsent receipt of that generation settle in ONE
   * transaction. The caller deletes the job from the schedule store afterwards (idempotently); boot repairs it if it did not.
   */
  function cancelSchedule({ jobId, createdAt }) {
    const res = store.cancelSchedule({ gen: scheduleGeneration({ id: jobId, createdAt }), jobId, t: now() });
    for (const r of res.rows) hint(r);
    return { ok: true, cancelled: res.cancelled };
  }
  const isCancelled = (job) => store.isTombstoned(scheduleGeneration({ id: job.id, createdAt: job.createdAt }));

  /** Tombstones whose job still sits in the schedule store (a crash between journal and projection). */
  async function repairCancellations({ loadJobs, deleteJob }) {
    let repaired = 0;
    const tombs = store.tombstones().filter((x) => !x.projected);
    if (tombs.length === 0) return 0;
    const jobs = await loadJobs();
    for (const tb of tombs) {
      const live = jobs.find((j) => j.id === tb.job_id && scheduleGeneration({ id: j.id, createdAt: j.createdAt }) === tb.sched_gen);
      if (live) {
        await deleteJob(tb.job_id);
        repaired++;
      }
      store.markProjected(tb.sched_gen);
    }
    return repaired;
  }

  // ---------------------------------------------------------------- sweep / lifecycle

  let noticing = null;
  /** Owed failure notices go out one pass at a time: a receipt is announced once. */
  function sendNotices() {
    if (!notifyFailure) return Promise.resolve();
    if (noticing) return noticing;
    noticing = (async () => {
      try {
        for (const row of store.noticeOwed()) {
          try {
            await notifyFailure(row);
            store.markNoticeSent(row.id);
          } catch (e) {
            warn("[background] failure notice not sent yet:", e?.message ?? e);
          }
        }
      } finally {
        noticing = null;
      }
    })();
    return noticing;
  }

  /** The 30 s sweep: expire dead leases, fail what is an hour old, check late evidence, send owed notices, wake due chains. */
  async function sweep() {
    if (stopped) return;
    const t = now();
    store.releaseExpiredLeases(t);
    for (const row of store.overdue(t, failAfterMs)) {
      if (row.state === "sending" && row.lease_token && (row.lease_expiry ?? 0) > t) continue;
      const target = targetOf(row.session_id);
      if (row.maybe_sent === 1) {
        const ev = await locate(row, target, expectOf(row));
        if (ev.state === "found") {
          afterPosted(row, store.settlePosted({ id: row.id, t }), ev.sessionId);
          continue;
        }
      }
      failRow(row, row.maybe_sent === 1 ? "unconfirmed" : row.reason === "retry" || row.reason === "not-sent" ? row.reason : "busy");
    }
    for (const row of store.toReconcile(t, FAILED_RECONCILE_WINDOW_MS)) {
      const target = targetOf(row.session_id);
      const ev = await locate(row, target, expectOf(row));
      if (ev.state === "found") afterPosted(row, store.settlePosted({ id: row.id, t }), ev.sessionId);
      else store.setMirrorState({ id: row.id, state: row.state, reason: row.reason, dueAt: t + 5 * 60_000 });
    }
    await sendNotices();
    for (const root of store.dueChains(now())) detach(drainChain(root), "drain");
  }

  /** Boot: leases die with the process; everything owed is picked up again. */
  async function start() {
    store.releaseExpiredLeases(Number.MAX_SAFE_INTEGER);
    for (const root of store.pendingChains()) detach(drainChain(root), "drain");
    await sendNotices();
  }
  function stop() {
    stopped = true;
    for (const h of wakeTimers.values()) timers.clearTimeout(h);
    wakeTimers.clear();
  }

  /** Per-event work is one map lookup: only a session some chain is waiting on does anything. */
  function observeEvent(evt) {
    const sid = evt?.properties?.sessionID;
    if (typeof sid !== "string") return;
    const idle = evt.type === "session.idle" || evt.type === "session.error" || (evt.type === "session.status" && evt.properties?.status?.type === "idle");
    if (idle) {
      const root = waitingOn.get(sid);
      if (root) {
        waitingOn.delete(sid);
        detach(drainChain(root), "drain");
      }
      return;
    }
    if (evt.type === "session.deleted") detach(purgeIfErased(sid), "purge");
  }
  /** A whole conversation erased (every part of its chain gone): its receipts go with it. Nothing else removes a receipt. */
  async function purgeIfErased(sid) {
    const root = rootOf(sid);
    if (!store.hasChain(root)) return;
    for (const s of safeChain(sid)) {
      let r;
      try {
        r = await sessionAccess(s);
      } catch {
        return;
      }
      if (r !== "no") return;
    }
    store.purgeChain(root);
  }

  // ---------------------------------------------------------------- reads (the client contract, spec §4)

  const encodeCursor = (scope, seq) => Buffer.from(JSON.stringify({ q: scope, s: seq })).toString("base64url");
  function decodeCursor(c, scope) {
    try {
      const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
      return v && v.q === scope && Number.isInteger(v.s) && v.s > 0 ? v.s : null;
    } catch {
      return null;
    }
  }

  async function scopeOf(sessionId) {
    if (sessionId === null) return { orphan: true, key: "@orphan" };
    if (!isStr(sessionId)) return { error: "INVALID" };
    let access;
    try {
      access = await sessionAccess(sessionId);
    } catch {
      return { error: "UNAVAILABLE" };
    }
    if (access === "unknown") return { error: "UNAVAILABLE" };
    if (access !== "yes") return { error: "NOT_FOUND" };
    const root = rootOf(sessionId);
    return { orphan: false, chainRoot: root, key: root };
  }

  function view(row, leader) {
    const confirmed = row.state === "posted" || row.state === "folded";
    const messageId = confirmed ? (row.leader_id ? (leader?.message_id ?? null) : row.message_id) : null;
    let topicId = row.topic_id ?? null;
    if (confirmed && messageId && topics.topicOf) {
      try {
        topicId = topics.topicOf(row.orphan ? row.session_id : targetOf(row.session_id), messageId) ?? topicId;
      } catch {
        /* the snapshot stays */
      }
    }
    return { id: row.id, at: row.created_at, origin: row.origin, topicId, project: row.project ?? null, messageId, state: row.state, reason: row.reason ?? null, leaderId: row.leader_id ?? null };
  }

  /** `background:list` */
  async function list({ sessionId, before } = {}) {
    try {
      if (sessionId === undefined) return { ok: false, code: "INVALID" };
      const scope = await scopeOf(sessionId);
      if (scope.error) return { ok: false, code: scope.error };
      let beforeSeq = null;
      if (before != null) {
        if (typeof before !== "string") return { ok: false, code: "INVALID" };
        beforeSeq = decodeCursor(before, scope.key);
        if (beforeSeq == null) return { ok: false, code: "INVALID" };
      }
      const rows = store.page({ chainRoot: scope.chainRoot ?? null, orphan: scope.orphan, before: beforeSeq, limit: PAGE_SIZE });
      const more = rows.length > PAGE_SIZE;
      const pageRows = more ? rows.slice(0, PAGE_SIZE) : rows;
      const items = pageRows.map((r) => view(r, r.leader_id ? store.get(r.leader_id) : null));
      return {
        ok: true,
        items,
        next: more ? encodeCursor(scope.key, pageRows[pageRows.length - 1].seq) : null,
        failed: store.failedCount({ chainRoot: scope.chainRoot ?? null, orphan: scope.orphan }),
      };
    } catch (e) {
      warn("[background] list failed:", e?.message ?? e);
      return { ok: false, code: "UNAVAILABLE" };
    }
  }

  /** `background:detail` — the original display text, plain and inert. */
  async function detail({ sessionId, id } = {}) {
    try {
      if (sessionId === undefined || !isStr(id)) return { ok: false, code: "INVALID" };
      const scope = await scopeOf(sessionId);
      if (scope.error) return { ok: false, code: scope.error };
      const row = store.get(id);
      if (!row) return { ok: false, code: "NOT_FOUND" };
      const inScope = scope.orphan ? row.orphan === 1 : row.orphan === 0 && row.chain_root === scope.chainRoot;
      if (!inScope) return { ok: false, code: "NOT_FOUND" };
      return { ok: true, text: JSON.parse(row.envelope).text };
    } catch (e) {
      warn("[background] detail failed:", e?.message ?? e);
      return { ok: false, code: "UNAVAILABLE" };
    }
  }

  /** A finished task's result (the delegate engine keeps the retry): a receipt first, the same admission second. */
  const postJobResult = (sessionId, body, sendIt) =>
    mirror({ origin: "job", sessionId, messageId: body.id, sourceRef: body.metadata?.manta?.jobId ?? null, text: String(body.text ?? ""), synthetic: body, send: () => sendIt(body) });
  /** The tracker's question to Manta (the tracker keeps the retry, under the id it minted). */
  const postTrackerQuestion = (args, sendIt) =>
    mirror({ origin: "tracker", sessionId: args.sessionId, messageId: args.messageID, sourceRef: args.sourceRef ?? null, text: args.text, send: () => sendIt(args) });

  return { accept, route, mirror, postJobResult, postTrackerQuestion, cancelSchedule, isCancelled, repairCancellations, drainChain, observeEvent, sweep, start, stop, list, detail, stats: () => store.stats(now()), get store() { return store; } };
}
