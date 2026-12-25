// promptDelivery.mjs — the single defer-while-busy prompt-delivery engine.
//
// Every path that injects a prompt into an opencode session — webhook
// delivery, scheduled-prompt firing, peer messages, capability-job
// completion — routes through ONE instance of this engine (constructed in
// src/server/index.mjs). The engine tracks per-session busy state from the
// opencode event firehose and defers a delivery when its target session is
// mid-turn, so an external event, a scheduled tick, a peer agent, or a
// plugin job finishing can NEVER abort the user's in-flight model turn.
//
// The busy/pending mechanics were lifted verbatim from the webhook engine
// (src/server/webhooks.mjs), which was the only sender that already deferred.
// See BET-375 for the full rationale. `deliver` NEVER rejects — three of the
// four callers today swallow errors and must keep doing so; a rejection here
// would surface as an unhandled promise in a timer-driven poll loop.
//
// A send refused because a handoff is switching the chat (`handoffSwitching`) stays at the head of the queue and is
// tried again. Only a caller that passed `mayRefuse` (it keeps its own copy, or answers its sender with a failure) and
// was not yet told `queued` gets `{refused:true}` instead.
//
// The queue is in-memory only; a server restart with prompts queued loses
// them (accepted — matches the prior webhook behaviour).
//
// PACING (2026-09-30 incident): a recurring 30-minute schedule sat in front of
// a session whose turn died without opencode ever emitting idle. The engine
// kept believing the session was busy, queued 20 identical copies, and when
// the session finally went idle the old drain sent all 20 back-to-back in
// 0.6s — 20 identical user messages, each re-sending ~250k tokens of context.
// Three rules now prevent that class of failure:
//   1. COALESCING — a delivery carrying a `coalesceKey` that is already
//      waiting REPLACES the waiting item (newest text wins, queue position
//      kept) instead of stacking; a waiting item with identical text+model is
//      merged too. Both report {queued:true, coalesced:true}.
//   2. ONE PER IDLE — drain sends only the FIRST waiting item, then waits for
//      that turn to finish (busy → idle) before sending the next. The session
//      is marked busy synchronously at pop time (opencode emits several idle
//      signals per turn boundary), and an "awaiting start" marker ignores
//      stale idle/error events until the drained turn is seen to start (or a
//      start timeout elapses).
//   3. STALE-BUSY RE-CHECK — a session marked busy with no opencode event for
//      a long time is re-checked against opencode itself (injected
//      getSessionStatus, driven by startStaleSweep); if opencode says it is not
//      busy the state is released like an idle event.
//
// The queue is BOUNDED: each session can hold at most MAX_PENDING_PER_SESSION
// deferred prompts (BET-772, audit P3-3). An unbounded queue would grow
// without limit while a session stays busy under a flood of deferred
// deliveries — a memory/correctness concern, not data loss (restart already
// drops the queue). When a session's queue is at the cap, the new delivery is
// REJECTED and surfaced (deliver returns {rejected:true}) instead of pushing,
// so the caller knows its prompt was not queued and can decide how to handle
// the overflow rather than having it silently dropped on a later drain.

function sameModel(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.providerID === b.providerID &&
    a.modelID === b.modelID &&
    (a.variant ?? undefined) === (b.variant ?? undefined)
  );
}

/**
 * Build the shared prompt-delivery engine.
 *
 * @param {object} deps
 * @param {(args:{sessionId:string, text:string, model?:{providerID:string, modelID:string, variant?:string}})=>Promise<unknown>} deps.sendPrompt
 *        The underlying opencode prompt injector (oc.sendPrompt).
 * @param {((sessionId:string)=>{target:string, fenced?:boolean})|null} [deps.resolveTarget]
 *        Auto-handoff admission resolver (§6.1): follows replacement links to the
 *        live session. SYNCHRONOUS; queues, busy tracking and receipts are keyed
 *        by the id it returns. While a handoff switches the chat, the injected
 *        `sendPrompt` waits for it, or throws `handoffSwitching` (see the header).
 * @param {((sessionId:string)=>Promise<"busy"|"retry"|"idle">)|null} [deps.getSessionStatus]
 *        Asks opencode for a session's real status (stale-busy re-check).
 * @param {() => number} [deps.now] Injectable clock (ms).
 * @param {{setTimeout:Function, clearTimeout:Function, setInterval:Function, clearInterval:Function}} [deps.timers]
 *        Injectable timers.
 * @param {number} [deps.startTimeoutMs] How long to wait for a drained send to start a turn.
 * @param {number} [deps.staleAfterMs] Silence after which a busy session is re-checked.
 * @param {number} [deps.sweepIntervalMs] Stale sweep cadence.
 * @param {((scheduleId:string)=>boolean)|null} [deps.isCancelled]
 *        SYNCHRONOUS: has this schedule been cancelled (confirmed, by the user)? A delivery carrying a
 *        `scheduleId` is asked wherever a waiting prompt could be merged into or sent, so a firing that waited
 *        behind a busy turn is dropped (logged) instead of delivered late.
 * @returns {{deliver: Function, observeEvent:(evt:unknown)=>void, isBusy:(sessionId:string)=>boolean, startStaleSweep:()=>{stop:()=>void}, sweepStale:()=>Promise<void>}}
 */
export function createPromptDelivery({
  sendPrompt,
  resolveTarget = null,
  getSessionStatus = null,
  now = Date.now,
  timers = {
    setTimeout: (...a) => setTimeout(...a),
    clearTimeout: (...a) => clearTimeout(...a),
    setInterval: (...a) => setInterval(...a),
    clearInterval: (...a) => clearInterval(...a),
  },
  startTimeoutMs = 60_000,
  staleAfterMs = 10 * 60_000,
  sweepIntervalMs = 60_000,
  isCancelled = null,
}) {
  const busy = new Set(); // sessionIds currently running a turn
  // sessionId -> [item, ...] queued while busy. An item is ONE prompt waiting to be sent; it may stand for several senders
  // (a repeated firing of one schedule, or identical prompts of two): `contribs` keeps each sender's own identity
  // ({coalesceKey, scheduleId, text, model, origin, sourceRef}) so a cancel of one never loses the others' prompt.
  const pending = new Map();
  // sessionId -> {token, timer}: a drained item was sent and its turn has not
  // been seen to start yet. Idle/error events are stale until it clears.
  const awaitingStart = new Map();
  const lastEventAt = new Map(); // sessionId -> ms of the last opencode event

  const SWITCH_RETRY_MS = 5_000;

  // Build the sendPrompt argument, including `model` only when one was given —
  // an omitted model must leave the call byte-identical to the pre-model engine.
  // `origin` / `sourceRef` (who sent it, and which of that sender's things) ride the
  // same way: only when given, so an unlabelled delivery is unchanged.
  // `scheduleIds` (the schedules that still want this prompt) rides along ONLY when every sender behind it is a schedule:
  // the handoff admission journal keeps it so a cancel can recall a firing held behind a transition fence, even after a restart.
  function withModel(sessionId, text, model, origin, sourceRef, scheduleIds) {
    return {
      sessionId,
      text,
      ...(model ? { model } : {}),
      ...(origin ? { origin } : {}),
      ...(sourceRef ? { sourceRef } : {}),
      ...(scheduleIds ? { scheduleIds } : {}),
    };
  }

  // Upper bound on deferred prompts per session (BET-772). Chosen well above
  // what a realistic burst needs but small enough that a flood cannot balloon
  // memory. The queue is drained only when the (busy) session goes idle, so an
  // unbounded cap under a sustained flood is the exact unbounded-growth case
  // this bound exists to prevent.
  const MAX_PENDING_PER_SESSION = 20;

  function cancelledWhy(c) {
    if (!c.scheduleId || typeof isCancelled !== "function") return null;
    try {
      return isCancelled(c.scheduleId) ? `its schedule ${c.scheduleId} was cancelled` : null;
    } catch (e) {
      console.warn("[promptDelivery] cancel check failed; keeping the prompt:", e?.message ?? e);
      return null;
    }
  }

  // The item is spoken for by its newest remaining sender (the one whose text, model and origin it now carries).
  function speak(item) {
    const c = item.contribs[item.contribs.length - 1];
    item.text = c.text;
    item.model = c.model;
    item.origin = c.origin;
    item.sourceRef = c.sourceRef;
  }

  // Drop every sender whose schedule was cancelled. An item survives while ANY sender behind it still wants it
  // (delivered once, in its queue position); one with none left is dropped, with a log line.
  function dropCancelled(sessionId, queue) {
    const kept = [];
    for (const it of queue) {
      const live = [];
      for (const c of it.contribs) {
        const why = cancelledWhy(c);
        if (why) console.warn(`[promptDelivery] dropped a waiting prompt for ${sessionId}: ${why}`);
        else live.push(c);
      }
      if (live.length === 0) {
        it.voided = true;
        continue;
      }
      if (live.length !== it.contribs.length) {
        it.contribs = live;
        speak(it);
      }
      kept.push(it);
    }
    if (kept.length === queue.length) return queue;
    queue.splice(0, queue.length, ...kept); // in place: callers hold this array
    if (queue.length === 0) pending.delete(sessionId);
    return queue;
  }

  const scheduleIdsOf = (item) => (item.contribs.every((c) => c.scheduleId) ? item.contribs.map((c) => c.scheduleId) : undefined);

  function clearAwaiting(sessionId) {
    const a = awaitingStart.get(sessionId);
    if (!a) return;
    if (a.timer) timers.clearTimeout(a.timer);
    awaitingStart.delete(sessionId);
  }

  // Send ONE waiting item, then stop: the turn it starts must finish before the
  // next item goes out. Everything that decides "this call owns the send" runs
  // synchronously before the first await, so concurrent drain calls (opencode
  // emits status-idle + session.idle for one boundary) send exactly one item.
  async function drain(sessionId) {
    for (;;) {
      if (busy.has(sessionId) || awaitingStart.has(sessionId)) return;
      let queue = pending.get(sessionId);
      // Asked synchronously right before the send below: a cancel that landed while the item waited is honoured here.
      if (queue && queue.length) queue = dropCancelled(sessionId, queue);
      if (!queue || queue.length === 0) {
        pending.delete(sessionId);
        return;
      }
      // A handoff replaced this session while the item waited: it belongs to the
      // live end of the chain now, and is keyed (busy, receipts) by that id.
      const live = resolveTarget ? resolveTarget(sessionId).target : sessionId;
      if (live !== sessionId) {
        pending.delete(sessionId);
        pending.set(live, [...queue, ...(pending.get(live) ?? [])]);
        void drain(live);
        return;
      }
      const item = queue.shift();
      const { text, model, origin, sourceRef } = item;
      if (queue.length === 0) pending.delete(sessionId);
      busy.add(sessionId);
      lastEventAt.set(sessionId, now());
      const mark = { timer: null, text, model, item };
      awaitingStart.set(sessionId, mark);
      let sent;
      try {
        sent = await sendPrompt(withModel(sessionId, text, model, origin, sourceRef, scheduleIdsOf(item)));
      } catch (e) {
        if (e?.handoffSwitching === true) {
          const mine = awaitingStart.get(sessionId) === mark;
          if (mine) {
            clearAwaiting(sessionId);
            busy.delete(sessionId);
          }
          if (item.mayRefuse && !item.promised) {
            item.refused = true;
            if (mine) continue;
            return;
          }
          pending.set(sessionId, [item, ...(pending.get(sessionId) ?? [])]);
          timers.setTimeout(() => void drain(sessionId), SWITCH_RETRY_MS)?.unref?.();
          return;
        }
        // Warn and move on: one wedged delivery must not strand the rest of
        // the queued prompts behind it.
        console.warn(
          `[promptDelivery] deferred send for ${sessionId} failed:`,
          e?.message ?? e,
        );
        item.failed = true;
        if (awaitingStart.get(sessionId) === mark) {
          clearAwaiting(sessionId);
          busy.delete(sessionId);
          continue;
        }
        return; // a busy event arrived meanwhile: the session is really running
      }
      if (sent && typeof sent === "object" && sent.dropped === true) {
        // Recalled by a cancel while it waited behind a handoff: nothing was posted, no turn starts, so the session is not busy.
        item.voided = true;
        clearAwaiting(sessionId);
        busy.delete(sessionId);
        continue;
      }
      item.sent = true;
      if (sent && typeof sent === "object" && sent.held === true) {
        // Parked behind a transition fence: no turn starts on this id, so this
        // is not "busy" — release the session and let the next item park too.
        item.held = true;
        clearAwaiting(sessionId);
        busy.delete(sessionId);
        continue;
      }
      // Sent. If the turn has not been seen to start yet, give it a bounded
      // time to do so, then treat the send as finished and release the next.
      if (awaitingStart.get(sessionId) === mark) {
        mark.timer = timers.setTimeout(() => {
          if (awaitingStart.get(sessionId) !== mark) return;
          awaitingStart.delete(sessionId);
          busy.delete(sessionId);
          void drain(sessionId);
        }, startTimeoutMs);
        mark.timer?.unref?.();
      }
      return;
    }
  }

  // A deleted session can never go idle: drop every trace of it so the sweep
  // stops polling it.
  function forget(sid) {
    clearAwaiting(sid);
    busy.delete(sid);
    pending.delete(sid);
    lastEventAt.delete(sid);
  }

  // Observe the opencode event firehose to know which sessions are busy.
  // Mirrors the renderer's running derivation:
  //   session.status{status.type:"busy"|"retry"} → busy
  //   session.status{status.type:"idle"} / session.idle / session.error → idle (drain)
  // Every other event type is ignored.
  function observeEvent(evt) {
    if (evt?.type === "session.deleted") {
      // opencode carries the deleted session's id at properties.info.id; the
      // rest of the codebase also reads properties.sessionID / info.sessionID.
      const p = evt.properties;
      const did = [p?.sessionID, p?.info?.sessionID, p?.info?.id].find(
        (v) => typeof v === "string" && v,
      );
      if (did) forget(did);
      return;
    }
    const sid = evt?.properties?.sessionID;
    if (typeof sid !== "string" || !sid) return;
    lastEventAt.set(sid, now());
    if (evt.type === "session.idle" || evt.type === "session.error") {
      // A drained item was just sent and its turn hasn't started: this is the
      // late idle/error of the PREVIOUS turn. Ignore it.
      if (awaitingStart.has(sid)) return;
      busy.delete(sid);
      void drain(sid); // also drain if we never saw a busy (defensive)
      return;
    }
    if (evt.type === "session.status") {
      const t = evt.properties?.status?.type;
      if (t === "busy" || t === "retry") {
        busy.add(sid);
        clearAwaiting(sid); // the drained turn has started
      } else if (t === "idle") {
        if (awaitingStart.has(sid)) return;
        busy.delete(sid);
        void drain(sid);
      }
    }
  }

  // Stale-busy re-check: a session marked busy with no event for staleAfterMs
  // may have lost its idle signal. Ask opencode; only a definitive "idle"
  // releases it. Any failure leaves the state alone for the next sweep.
  let sweeping = false;
  async function sweepStale() {
    if (!getSessionStatus || sweeping) return;
    sweeping = true;
    try {
      const t = now();
      for (const [sid, at] of lastEventAt) {
        if (!busy.has(sid) && t - at > staleAfterMs) lastEventAt.delete(sid); // prune
      }
      for (const sid of [...busy]) {
        const at = lastEventAt.get(sid);
        if (at !== undefined && now() - at <= staleAfterMs) continue;
        let status;
        try {
          status = await getSessionStatus(sid);
        } catch (e) {
          console.warn(
            `[promptDelivery] status check for ${sid} failed:`,
            e?.message ?? e,
          );
          continue;
        }
        if (status !== "idle") continue;
        // An event may have arrived while we were asking; then it isn't silent.
        const cur = lastEventAt.get(sid);
        if (cur !== at || !busy.has(sid)) continue;
        console.warn(`[promptDelivery] ${sid} was marked busy but opencode reports idle; releasing`);
        clearAwaiting(sid);
        busy.delete(sid);
        void drain(sid);
      }
    } finally {
      sweeping = false;
    }
  }

  // Started explicitly by index.mjs (never from the factory, so tests that
  // construct the engine cannot leak a timer).
  function startStaleSweep() {
    const h = timers.setInterval(() => {
      sweepStale().catch((e) =>
        console.warn("[promptDelivery] stale sweep failed:", e?.message ?? e),
      );
    }, sweepIntervalMs);
    h?.unref?.();
    return { stop: () => timers.clearInterval(h) };
  }

  function isBusy(sessionId) {
    return busy.has(sessionId);
  }

  async function deliver({ sessionId: requestedId, text, model, coalesceKey, origin, sourceRef, scheduleId, mayRefuse }) {
    // A schedule cancelled before its firing got here is dropped before anything is queued or sent.
    const cancelledNow = cancelledWhy({ scheduleId });
    if (cancelledNow) {
      console.warn(`[promptDelivery] dropped a prompt for ${requestedId}: ${cancelledNow}`);
      return { delivered: false, queued: false, dropped: true };
    }
    // Auto-handoff §6.1: the resolver runs FIRST (before the
    // busy check), so everything below is keyed by the live session id.
    const sessionId = resolveTarget ? resolveTarget(requestedId).target : requestedId;
    const redirected = sessionId !== requestedId ? { deliveredTo: sessionId } : {};
    // Idle and busy sessions share ONE path: enqueue (coalesce / cap rules),
    // then drain. drain claims the session (busy + awaiting-start) before its
    // first await, so a second delivery a few ms later sees busy and queues or
    // merges instead of also sending immediately.
    // Waiting prompts whose schedules were cancelled go first, so a new delivery is never merged into one about to be
    // dropped and a voided one never counts against the cap.
    const q = pending.get(sessionId) ?? [];
    if (q.length) dropCancelled(sessionId, q);
    const contrib = { text, model, origin, sourceRef, ...(coalesceKey ? { coalesceKey } : {}), ...(scheduleId ? { scheduleId } : {}) };
    // A recurring sender's newer firing supersedes its own waiting one
    // (keeps the queue position); identical text+model is never queued twice.
    // Neither counts against the cap.
    const same = coalesceKey
      ? q.find((it) => it.contribs.some((c) => c.coalesceKey === coalesceKey))
      : undefined;
    if (same) {
      // Only THIS sender's part is replaced: other senders merged into the item keep their own identity.
      same.contribs = [...same.contribs.filter((c) => c.coalesceKey !== coalesceKey), contrib];
      speak(same);
      same.promised = true;
      void drain(sessionId);
      return { delivered: false, queued: true, coalesced: true, ...redirected };
    }
    // Also identical to the item drain just sent whose turn has not been seen
    // to start yet (the send is in flight): the same prompt twice in that
    // window is a duplicate, not a new request.
    const inflight = awaitingStart.get(sessionId);
    const twin = q.find((it) => it.text === text && sameModel(it.model, model));
    if (twin || (inflight && inflight.text === text && sameModel(inflight.model, model))) {
      // One waiting prompt now stands for both senders; it is dropped only when every one of them is cancelled.
      if (twin) twin.contribs = [...twin.contribs, contrib];
      (twin ?? inflight.item).promised = true;
      void drain(sessionId);
      return { delivered: false, queued: true, coalesced: true, ...redirected };
    }
    if (q.length >= MAX_PENDING_PER_SESSION) {
      // Queue is at the cap (BET-772). Reject + surface rather than grow
      // the queue unboundedly: the caller learns this delivery was not
      // queued and must be surfaced/handled, instead of assuming a drain
      // will deliver it.
      console.warn(
        `[promptDelivery] deferred delivery queue for ${sessionId} is full (${MAX_PENDING_PER_SESSION}); rejecting`,
      );
      return { delivered: false, queued: false, rejected: true, ...redirected };
    }
    const item = { text, model, ...(origin ? { origin } : {}), ...(sourceRef ? { sourceRef } : {}), ...(mayRefuse ? { mayRefuse } : {}), contribs: [contrib] };
    q.push(item);
    pending.set(sessionId, q);
    // drain never rejects (sendPrompt failures are caught inside it).
    await drain(sessionId);
    // Report what happened to THIS call's item. drain marks an item it sent
    // (or failed to send); otherwise the item is still waiting.
    if (item.held) return { delivered: false, queued: true, held: true, ...redirected };
    if (item.sent) return { delivered: true, queued: false, ...redirected };
    if (item.failed) return { delivered: false, queued: false, ...redirected };
    if (item.voided) return { delivered: false, queued: false, dropped: true, ...redirected };
    if (item.refused) return { delivered: false, queued: false, refused: true, ...redirected };
    item.promised = true;
    return { delivered: false, queued: true, ...redirected };
  }

  // How many prompts wait for a busy session (the history-file rebuild does not start while one waits).
  const queuedCount = () => [...pending.values()].reduce((n, q) => n + q.length, 0);

  return { deliver, observeEvent, isBusy, startStaleSweep, sweepStale, queuedCount };
}
