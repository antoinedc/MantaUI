// background/decisions.mjs — what each `bg_*` tool does. A tool is bound to ONE running triage session: the box finds the queue row by the
// caller's session id, so a forged or foreign session id is refused. The first call that carries its effect out wins; later ones are refused.
//
// Order inside a call: do the visible thing (post a note / anchor, deliver the ask) under an id that is the same for the same queue item,
// THEN record the outcome. A crash between the two repeats the post (admitted once), never loses it. A failed effect records nothing and
// tells the model; if no later call succeeds the run ends in a fallback, not in "quiet".

import { applyCheck, cardIdOf, clip, liveCardSynthetic, NOTE_MAX, SUMMARY_MAX, sourceLabel, stableMessageId, STATUS_MAX, topicNoteSynthetic, WATCHED_MAX } from "./liveCard.mjs";

export const OPS = Object.freeze(["quiet", "card", "tell", "ask", "chat"]);

const refuse = (error) => ({ ok: false, error });

/** What Manta is told in the project chat when a check-in needs the founder's decision. */
export function askPromptText({ text, origin }) {
  return [
    `A background message (${sourceLabel(origin).toLowerCase()}) needs a decision only the founder can make:`,
    clip(text, NOTE_MAX),
    "Ask the founder about it now, in your own words, with the question tool. Don't mention how it reached you.",
  ].join("\n");
}

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createBackgroundStore>} deps.store
 * @param {{ notifyDecided: (queueId: string) => void, noteEffectError: (queueId: string, message: string) => void, handBack: (row: object, why: string) => Promise<void> }} deps.runner
 * @param {(sessionId: string, body: object) => Promise<any>} deps.postSynthetic
 * @param {(a: { sessionId: string, text: string, messageId: string, topicId: string|null, sourceRef: string|null }) => Promise<any>} deps.postAsk  one QUEUED prompt into the project chat
 * @param {(targetSessionId: string) => Promise<string>|string} deps.postTarget  the chat the notes go to (the project chat's live session, else the target)
 * @param {(scheduleJobId: string) => Promise<{cron?: string, recurring?: boolean, disabled?: boolean}|null>|null} deps.scheduleJob
 * @param {(cron: string, fromMs: number) => number|null} deps.nextAt
 * @param {(sessionIds: string[]) => void} [deps.hint]
 * @param {(a: { topicId: string, kind: "ask", text: string, sourceRef: string }) => any} [deps.addHold]  optional (phase 3a)
 * @param {(a: { topicId: string, sourceRef: string }) => any} [deps.clearHold]
 * @param {(a: { topicId: string }) => any} [deps.onLiveCardChange]
 * @param {() => number} [deps.now]
 */
export function createDecisions({ store, runner, postSynthetic, postAsk, postTarget, scheduleJob, nextAt, hint = () => {}, addHold = null, clearHold = null, onLiveCardChange = null, now = Date.now, log = console }) {
  const inflight = new Set();
  const warn = (...a) => log.warn?.(...a);

  function cardChanged(topicId) {
    if (!topicId || typeof onLiveCardChange !== "function") return;
    try {
      void Promise.resolve(onLiveCardChange({ topicId })).catch((e) => warn("[background] topic card hook failed:", e?.message ?? e));
    } catch (e) {
      warn("[background] topic card hook failed:", e?.message ?? e);
    }
  }

  async function deliverAsk(row, text, postSession) {
    const messageId = stableMessageId(row.id, "ask");
    await postAsk({ sessionId: postSession, text: askPromptText({ text, origin: row.origin }), messageId, topicId: row.topicId ?? null, sourceRef: row.sourceRef ?? null });
    store.addAskHold({ queueId: row.id, sessionId: postSession, messageId, topicId: row.topicId ?? null, sourceRef: row.sourceRef ?? row.id });
    if (row.topicId && typeof addHold === "function") {
      try {
        await addHold({ topicId: row.topicId, kind: "ask", text: clip(text, 160), sourceRef: row.id });
      } catch (e) {
        warn("[background] couldn't hold the topic for the founder's decision:", e?.message ?? e);
      }
    }
  }

  async function carryOut(op, row, args) {
    const target = row.targetSessionId;
    if (op === "quiet") {
      const summary = clip(args.summary, SUMMARY_MAX);
      store.recordItem({ queueId: row.id, action: "quiet", summary: summary || null });
      return { ok: true, text: "Recorded: nothing to bring to the founder." };
    }
    if (op === "chat") {
      const why = clip(args.why, 160);
      if (!why) return refuse("Say in a few words why this belongs to the chat (why).");
      await runner.handBack(row, why);
      return { ok: true, text: "The message goes to its chat unchanged." };
    }
    if (op === "tell") {
      const text = clip(args.text, NOTE_MAX);
      if (!text) return refuse("Say what the founder should know in one or two sentences.");
      const session = await postTarget(target);
      await postSynthetic(session, topicNoteSynthetic({ messageId: stableMessageId(row.id, "note"), text, topicId: row.topicId ?? null, source: sourceLabel(row.origin) }));
      store.recordItem({ queueId: row.id, action: "tell", summary: text });
      hint([target, session]);
      return { ok: true, text: "The founder will see your note." };
    }
    if (op === "ask") {
      const text = clip(args.text, NOTE_MAX);
      if (!text) return refuse("Say what the founder needs to decide in one or two sentences.");
      const session = await postTarget(target);
      await deliverAsk(row, text, session);
      store.recordItem({ queueId: row.id, action: "ask", summary: text });
      hint([target, session]);
      return { ok: true, text: "Manta will ask the founder in the project chat." };
    }
    // card
    if (row.origin !== "schedule" || !row.sourceRef) return refuse("Live cards are for repeating check-ins.");
    const job = await Promise.resolve(scheduleJob?.(row.sourceRef)).catch(() => null);
    if (!job || job.recurring === false) return refuse("Live cards are for repeating check-ins.");
    const watched = clip(args.watched, WATCHED_MAX);
    const status = clip(args.status, STATUS_MAX);
    if (!watched || !status) return refuse("Say what is being watched (watched) and its latest status (status).");
    const session = await postTarget(target);
    const existing = store.getCardByJob(row.sourceRef);
    const at = now();
    const { card, postAnchor } = applyCheck(existing, {
      cardId: cardIdOf(row.sourceRef),
      scheduleJobId: row.sourceRef,
      topicId: row.topicId ?? null,
      targetSessionId: target,
      anchorSessionId: session,
      watched,
      status,
      news: args.news === true,
      needsYou: args.needsYou === true,
      now: at,
      nextAt: job.cron ? nextAt(job.cron, at) : null,
    });
    if (postAnchor) {
      const messageId = stableMessageId(row.id, "anchor");
      await postSynthetic(session, liveCardSynthetic({ messageId, card }));
      card.messageId = messageId;
      card.anchorSessionId = session;
    }
    if (!store.saveCard(card)) throw new Error("the card couldn't be saved");
    if (args.needsYou === true) await deliverAsk(row, `${watched}: ${status}`, session);
    store.recordItem({ queueId: row.id, action: "card", summary: status });
    cardChanged(card.topicId);
    hint([target, session]);
    return { ok: true, text: postAnchor ? "The card is on the founder's screen." : "The card was updated; nothing new was posted." };
  }

  /**
   * @param {"quiet"|"card"|"tell"|"ask"|"chat"} op
   * @param {string} sessionID  the calling session (never trusted beyond "which queue row is running in it")
   * @param {object} args
   * @returns {Promise<{ ok: true, text: string } | { ok: false, error: string }>}
   */
  async function decide(op, sessionID, args = {}) {
    if (!OPS.includes(op)) return refuse(`There is no background tool "${op}".`);
    if (typeof sessionID !== "string" || !sessionID) return refuse("This tool only works inside a background check-in.");
    const row = store.runningBySession(sessionID);
    if (!row) return refuse("This tool only works inside a background check-in.");
    if (inflight.has(row.id) || store.hasItem(row.id)) return refuse("Already decided for this message.");
    inflight.add(row.id);
    try {
      const out = await carryOut(op, row, args ?? {});
      if (out.ok) runner.notifyDecided(row.id);
      return out;
    } catch (e) {
      const message = clip(e?.message ?? e, 160);
      warn(`[background] ${op} for ${row.id} failed:`, e?.message ?? e);
      runner.noteEffectError(row.id, message);
      return refuse(`That couldn't be carried out (${message}). You can call the same tool again.`);
    } finally {
      inflight.delete(row.id);
    }
  }

  /** A turn in the project chat ended: asks delivered into it whose message was read are no longer holding the topic. */
  async function releaseAskHolds(sessionId, messageAdmitted) {
    for (const h of store.openAskHolds(sessionId)) {
      let admitted = false;
      try {
        admitted = await messageAdmitted(h.sessionId, h.messageId);
      } catch {
        admitted = false;
      }
      if (!admitted) continue;
      store.clearAskHold(h.queueId);
      if (h.topicId && typeof clearHold === "function") {
        try {
          await clearHold({ topicId: h.topicId, sourceRef: h.queueId });
        } catch (e) {
          warn("[background] couldn't release the topic hold:", e?.message ?? e);
        }
      }
    }
  }

  return { decide, releaseAskHolds };
}
