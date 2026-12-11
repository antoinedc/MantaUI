// background/engine.mjs — background-message routing, composed: the router (one decision at the delivery engine's entry), the durable queue
// and its hidden-session triage runner, the five decision tools, live cards, and the sweep that keeps all of it tidy.
//
// Nothing here has a control, a setting or a count. Quiet items are recorded in the store (box side) and shown nowhere: no channel,
// hint or message part exposes them. See docs/specs/consolidated-work/phase-4a-dev-brief.md.

import { firstCronMatchAtOrAfter } from "../schedule.mjs";
import { createDecisions } from "./decisions.mjs";
import { cardWire } from "./liveCard.mjs";
import { createBackgroundRouter } from "./router.mjs";
import { createTriageRunner } from "./triage.mjs";

export const HINT_COALESCE_MS = 1000;
export const STALE_HOLD_MS = 6 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
const TURN_END = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);

/** The next time a cron fires after `fromMs` (minute resolution), or null. */
export function defaultNextAt(cron, fromMs) {
  return firstCronMatchAtOrAfter(cron, new Date(fromMs + 60_000))?.getTime() ?? null;
}

/**
 * @param {object} deps  see the individual modules; the optional topic deps (`topicBrief`, `topicOfScheduleJob`, `addHold`, `clearHold`,
 *                       `onLiveCardChange`, `topicDone`) are absent until phase 3a is merged.
 */
export function createBackgroundEngine(deps) {
  const {
    store,
    oc,
    classifyTarget,
    deliverFallback,
    postSynthetic,
    postAsk,
    messageAdmitted,
    scheduleJob = null,
    nextAt = defaultNextAt,
    publish = () => {},
    lineageOf = null,
    postTargetOf = null,
    topicBrief = null,
    topicOfScheduleJob = null,
    addHold = null,
    clearHold = null,
    onLiveCardChange = null,
    topicDone = null,
    readUsage = null,
    isSessionActive = null,
    runDir = null,
    ensureDir,
    now = Date.now,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (h) => clearTimeout(h),
    log = console,
    mintId,
    mintSessionId,
    timeoutMs,
  } = deps;
  const warn = (...a) => log.warn?.(...a);

  // ---- the hint (coalesced to one per second) -------------------------------------------------------------------
  const pendingHint = new Set();
  let hintTimer = null;
  function hint(sessionIds) {
    for (const s of sessionIds ?? []) if (typeof s === "string" && s) pendingHint.add(s);
    if (pendingHint.size === 0 || hintTimer) return;
    hintTimer = setTimer(() => {
      hintTimer = null;
      const ids = [...pendingHint];
      pendingHint.clear();
      try {
        publish({ kind: "background.updated", payload: { sessionIds: ids } });
      } catch (e) {
        warn("[background] couldn't publish the hint:", e?.message ?? e);
      }
    }, HINT_COALESCE_MS);
    hintTimer?.unref?.();
  }

  const postTargetOfSafe = async (targetSessionId) => {
    if (typeof postTargetOf !== "function") return targetSessionId;
    try {
      return (await postTargetOf(targetSessionId)) || targetSessionId;
    } catch (e) {
      warn("[background] couldn't find the project chat; posting into the target chat:", e?.message ?? e);
      return targetSessionId;
    }
  };

  const runner = createTriageRunner({
    store,
    oc,
    classifyTarget,
    deliverFallback,
    topicBrief,
    scheduleJob,
    readUsage,
    isSessionActive,
    runDir,
    ...(ensureDir ? { ensureDir } : {}),
    now,
    setTimer,
    clearTimer,
    log,
    ...(mintSessionId ? { mintSessionId } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    onSettled: (row) => hint([row.targetSessionId]),
  });
  const router = createBackgroundRouter({ store, classifyTarget, topicOfScheduleJob, onQueued: () => void runner.pump(), now, warn, ...(mintId ? { mintId } : {}) });
  const decisions = createDecisions({ store, runner, postSynthetic, postAsk, postTarget: postTargetOfSafe, scheduleJob, nextAt, hint, addHold, clearHold, onLiveCardChange, now, log });

  // ---- events ---------------------------------------------------------------------------------------------------
  /** The opencode pump feeds every raw event here; only execution ends do any work. */
  function observeRaw(raw) {
    const type = raw?.type;
    if (typeof type !== "string" || !type.startsWith("session.execution.")) return;
    runner.observeRaw(raw);
    const sid = raw.data?.sessionID;
    if (TURN_END.has(type) && typeof sid === "string" && store.ready() && store.openAskHolds(sid).length > 0) {
      void decisions.releaseAskHolds(sid, messageAdmitted).catch((e) => warn("[background] releasing an ask hold failed:", e?.message ?? e));
    }
  }

  // ---- reads ----------------------------------------------------------------------------------------------------
  /** `background:live-cards`: cards whose anchor or target is in the session's lineage. Never returns a background item. */
  async function liveCards({ sessionId } = {}) {
    if (typeof sessionId !== "string" || !sessionId || !store.ready()) return { supported: false };
    let lineage = [sessionId];
    if (typeof lineageOf === "function") {
      try {
        lineage = (await lineageOf(sessionId)) ?? lineage;
      } catch {
        lineage = [sessionId];
      }
    }
    return { supported: true, revision: store.revisionOf(lineage), cards: store.cardsForSessions(lineage).map(cardWire) };
  }

  // ---- the sweep ------------------------------------------------------------------------------------------------
  async function endCards() {
    for (const card of store.activeCards()) {
      let reason = null;
      try {
        const job = scheduleJob ? await scheduleJob(card.scheduleJobId) : null;
        if (!job || job.disabled === true) reason = "its schedule is gone";
        else if (card.topicId && typeof topicDone === "function" && (await topicDone(card.topicId))) reason = "its topic is done";
      } catch (e) {
        warn(`[background] couldn't check whether card ${card.id} should end:`, e?.message ?? e);
        continue; // not knowing is not "gone"
      }
      if (!reason) continue;
      store.saveCard({ ...card, needsYou: false, nextAt: null, endedAt: now() });
      hint([card.targetSessionId, card.anchorSessionId]);
      if (card.topicId && typeof onLiveCardChange === "function") {
        try {
          await onLiveCardChange({ topicId: card.topicId });
        } catch (e) {
          warn("[background] topic card hook failed:", e?.message ?? e);
        }
      }
    }
  }

  async function clearStaleHolds() {
    for (const h of store.openAskHolds()) {
      if (now() - h.createdAt < STALE_HOLD_MS) continue;
      store.clearAskHold(h.queueId);
      if (h.topicId && typeof clearHold === "function") await Promise.resolve(clearHold({ topicId: h.topicId, sourceRef: h.queueId })).catch(() => {});
    }
  }

  let lastPrune = 0;
  /** The 60 s sweep: finish what nothing is running, start what waits, end dead cards, delete old triage sessions, prune. Never throws. */
  async function sweep() {
    try {
      // a read or write that failed (a full disk) paused routing: try again, and the queue is read again with it
      if (store.isDegraded?.()) store.retry();
      if (!store.ready()) return;
      await runner.recover();
      await endCards();
      await runner.sweepSessions();
      await clearStaleHolds();
      if (now() - lastPrune > PRUNE_EVERY_MS) {
        lastPrune = now();
        store.prune();
      }
    } catch (e) {
      warn("[background] sweep failed:", e?.message ?? e);
    }
  }

  /** Boot: settle what a restart left, then start the queue. */
  async function start() {
    try {
      if (!store.ready()) return;
      await runner.recover();
      store.prune();
      lastPrune = now();
    } catch (e) {
      warn("[background] boot recovery failed:", e?.message ?? e);
    }
  }

  return {
    route: router.route,
    decide: decisions.decide,
    observeRaw,
    ownsSession: runner.ownsSession,
    liveCards,
    start,
    sweep,
    pump: runner.pump,
    idle: runner.idle,
    hint,
    store,
  };
}
