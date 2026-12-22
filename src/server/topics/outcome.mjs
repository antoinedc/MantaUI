// outcome.mjs — closing a topic (consolidated work, spec §3/§4): Done, the outcome card, and the quiet close. Exactly-once delivery: the card's message id
// is minted and stored (`topic_post`) BEFORE anything is sent, the post carries that id (so a retry after an uncertain answer admits once), and the sweep
// retries a pending row with back-off until it lands. A reopen followed by a new Done begins a NEW post (its own id), so each Done has one card.
import { randomUUID } from "node:crypto";
import { OLDER_AFTER_MS, QUIET_AFTER_MS } from "./status.mjs";

export const QUIET_PER_SWEEP = 10;
export const QUIET_PER_DAY = 50;
const QUIET_EVERY_MS = 10 * 60_000;
const POST_BACKOFF_MS = 30_000;
const POST_BACKOFF_CAP_MS = 8 * 60_000;
const POST_MAX_ATTEMPTS = 12;
const WRITER_INPUT_MAX = 6 * 1024;
const WHERE_MAX = 600;
const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const firstParagraph = (t) => clip(String(t ?? "").split(/\n\s*\n/)[0], WHERE_MAX);
const mintId = () => `msg_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
/**
 * How a card is posted: `resume: false` (OpenCode V2's "no reply"; its prompt API has no `noReply`) admits the card WITHOUT starting a model turn, and
 * `delivery: "steer"` makes it part of the run's own input. Without them the model gets "Topic done: …" as input of a turn of its own and writes an
 * extra reply after the card. Measured on the pinned 2.0.30 (scripts/opencode-v2/topic-outcome-card.e2e.mjs):
 *  - posted from Manta's own Done, a tool call inside the running turn (`finish` with `callerSessionId`, awaited): the card is delivered at the turn's next
 *    step, so it is in the transcript before the turn ends, before Manta's closing text, with no model call of its own;
 *  - posted with no running turn of the lead's (the quiet close, a retry after a failed in-turn post): the card waits in the session's inbox and the next
 *    run (the person's next message) delivers it, just before that message, with no call of its own;
 *  - `delivery: "queue"` is NOT that: the queued card is delivered after the run that follows and gets a reply of its own;
 *  - a card admitted while a turn runs that has no next step is delivered when that turn ends and starts another call whatever `resume` says, so
 *    `deliver` holds every post that is not from the tool call until the conversation is idle (`CARD_HOLD_MS`).
 */
export const CARD_POST_OPTIONS = Object.freeze({ delivery: "steer", resume: false });
export const CARD_HOLD_MS = 30_000;
export const IN_TURN_POST_LIMIT_MS = 8000; // how long Manta's Done waits for its card (opencode.mjs's own short calls use the same)
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

export function createOutcome({ core, d, links }) {
  const { live } = core;
  let pumping = null;
  const inTurn = new Set(); // `${topicId}:${kind}` of a post made from a tool call of the conversation's own running turn: it skips the hold
  const flights = new Map(); // `${topicId}:${kind}` -> the delivery in progress
  let quietAt = -Infinity;

  async function askedOf(topic) {
    const first = live.membersOfTopic(topic.id, 1)[0];
    if (first) {
      try {
        const r = await d.history?.({ op: "texts", sessionId: first.session_id, ids: [first.message_id], maxChars: 400 });
        const t = r?.texts?.[first.message_id];
        if (t) return clip(t, 240);
      } catch (e) {
        core.warnOnce("outcome:asked", "[topics] the first message of a topic couldn't be read:", e?.message ?? e);
      }
    }
    return clip(live.note(topic.id)?.asked || topic.title, 240);
  }

  /** The refusal, if any, in one plain sentence the model can act on. */
  function refusal(s) {
    const working = s.work.find((w) => w.state === "running" || w.state === "paused" || w.state === "queued");
    if (working) return `${working.agent ? `${working.agent}'s` : "A"} task is still running`;
    if (s.waiting && s.waiting.kind !== "failed") return "A question is waiting on you in this topic";
    if (s.liveCardIds.length && d.liveCards?.running?.(s.id)) return "A live check is still running in this topic";
    return null;
  }

  /**
   * Close a topic with an outcome card. `kind` "quiet" skips the refusals (they are already known to hold).
   * `callerSessionId` is set only by Manta's own Done (a tool call inside that chat's running turn): when the card's conversation is that chat, the card is
   * posted before this returns, so it lands in the current turn (`steer`, `resume: false`: no model call of its own). Any other close leaves the post to the
   * sweep, which holds it while a turn runs.
   * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
   */
  async function finish({ topic, summary, conclusion, kind, callerSessionId = null }) {
    if (summary.status === "done") return { ok: false, error: "This topic is already done." };
    if (kind !== "quiet") {
      const why = refusal(summary);
      if (why) return { ok: false, error: why };
    }
    const at = core.now();
    const asked = await askedOf(topic);
    try {
      await links?.refresh(topic.id, { final: true, budgetMs: 4000 });
    } catch (e) {
      core.warnOnce("outcome:links", "[topics] the final link check failed:", e?.message ?? e);
    }
    const linkRows = live.linksOf(topic.id);
    live.saveOutcome({ id: topic.id, asked, conclusion, startedAt: topic.createdAt, endedAt: at, links: linkRows, source: "box" });
    live.setDone({ id: topic.id, at, kind });
    live.beginPost({ topicId: topic.id, kind: "outcome", messageId: mintId(), at });
    const thread = live.threads().find((t) => t.key === topic.threadKey);
    if (callerSessionId && thread && core.effectiveLive(thread) === callerSessionId) {
      await postInTurn(topic.id, d.inTurnPostLimitMs ?? IN_TURN_POST_LIMIT_MS);
    } else {
      void pump(); // one attempt now; a failure is retried by the sweep (nobody waits for the card)
    }
    return { ok: true };
  }

  /**
   * Deliver THIS topic's card from the tool call, waiting at most `limitMs`: the topic is already closed in the store, so a slow or wedged answer from
   * OpenCode must not hold the person's turn. The `inTurn` mark stays until the post has really finished (so a post past the hold check ends normally
   * even after we stop waiting); a failed post is left pending and the sweep retries it under the hold. Other topics' cards are not touched.
   */
  async function postInTurn(topicId, limitMs) {
    const key = `${topicId}:outcome`;
    inTurn.add(key);
    const delivery = (async () => {
      await null; // the mark is set and the promise is returned before this body can finish
      try {
        for (let f; (f = flights.get(key)); ) await f; // the sweep is already delivering this card: let it end first
        const p = live.post(topicId, "outcome");
        if (p?.state === "pending") await flight(key, p); // a failure is logged by deliver and retried by the sweep: the topic is closed either way
      } catch (e) {
        core.warnOnce("outcome:in-turn", "[topics] the outcome card couldn't be delivered from the tool call:", e?.message ?? e);
      } finally {
        inTurn.delete(key);
      }
    })();
    let timer;
    const limit = new Promise((resolve) => {
      timer = setTimeout(resolve, limitMs); // cleared below, so it never outlives the call
    });
    try {
      await Promise.race([delivery, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** One delivery per card at a time: the sweep and the tool call share this, so a card is never sent by both at once. */
  function flight(key, p) {
    const f = deliver(p).finally(() => flights.delete(key)); // deliver never returns synchronously, so the entry is set before this runs
    flights.set(key, f);
    return f;
  }

  async function deliver(p) {
    const topic = live.topic(p.topic_id);
    const thread = topic && live.threads().find((t) => t.key === topic.threadKey);
    if (!topic || !thread) {
      live.settlePost({ topicId: p.topic_id, kind: p.kind, state: "failed", attempts: p.attempts });
      return;
    }
    const target = core.effectiveLive(thread);
    if (!inTurn.has(`${p.topic_id}:${p.kind}`) && (d.liveFactsFresh ?? d.liveFacts)?.().running?.has(target)) {
      // a turn is running: held, not failed (no attempt used); the sweep tries again
      live.settlePost({ topicId: p.topic_id, kind: p.kind, state: "pending", attempts: p.attempts, nextAt: core.now() + CARD_HOLD_MS });
      return;
    }
    try {
      await d.postSynthetic(target, {
        id: p.message_id,
        text: `Topic done: ${topic.title}`,
        description: topic.title,
        metadata: { source: "manta", manta: { kind: "topic-outcome", topicId: topic.id } },
        ...CARD_POST_OPTIONS,
      });
      live.settlePost({ topicId: p.topic_id, kind: p.kind, state: "posted", attempts: p.attempts + 1 });
    } catch (e) {
      const attempts = p.attempts + 1;
      const gone = e?.status === 404;
      const failed = gone || attempts >= POST_MAX_ATTEMPTS;
      if (failed) (d.log ?? console.warn)(`[topics] the outcome card of a topic was not delivered (${gone ? "its conversation is gone" : "gave up"}):`, e?.message ?? e);
      live.settlePost({
        topicId: p.topic_id, kind: p.kind, state: failed ? "failed" : "pending", attempts,
        nextAt: failed ? null : core.now() + Math.min(POST_BACKOFF_CAP_MS, POST_BACKOFF_MS * 2 ** (attempts - 1)),
      });
    }
  }

  /** Deliver every card that is due. Never throws, never overlaps itself. */
  function pump() {
    if (pumping) return pumping;
    pumping = (async () => {
      await null; // the guard below is set before this body can finish
      try {
        for (const p of live.duePosts(core.now(), 10)) {
          const key = `${p.topic_id}:${p.kind}`;
          if (inTurn.has(key) || flights.has(key)) continue; // the tool call is delivering this card
          await flight(key, p);
        }
      } catch (e) {
        core.warnOnce(`outcome:pump:${e?.message}`, "[topics] outcome cards couldn't be delivered:", e?.message ?? e);
      } finally {
        pumping = null;
      }
    })();
    return pumping;
  }

  // ---------- quiet close ----------

  async function whereItStood(topic, summary, sessionIds) {
    const lines = [];
    for (const sid of sessionIds.slice(0, 2)) {
      try {
        const r = await d.history?.({ op: "lastExchanges", sessionId: sid, n: 3, maxChars: 300 });
        lines.push(...(r?.lines ?? []));
      } catch (e) {
        core.warnOnce("quiet:lines", "[topics] the last messages of a topic couldn't be read:", e?.message ?? e);
      }
    }
    const asked = clip(live.note(topic.id)?.asked || summary.title, 240);
    const input = `Topic: ${topic.title}\nAsked: ${asked}\nLast messages:\n${lines.slice(-3).map((l) => `- ${clip(l, 300)}`).join("\n")}`.slice(0, WRITER_INPUT_MAX);
    try {
      const text = await d.writer?.({ title: topic.title, input, sessionId: sessionIds[0] ?? null });
      const out = clip(text, WHERE_MAX);
      if (out) return out;
    } catch (e) {
      (d.log ?? console.warn)("[topics] the writer couldn't summarise a quiet topic; using the last answer:", e?.message ?? e);
    }
    for (const sid of sessionIds.slice(0, 2)) {
      try {
        const r = await d.history?.({ op: "lastAnswer", sessionId: sid, maxChars: 800 });
        const p = firstParagraph(r?.text);
        if (p) return p;
      } catch (e) {
        core.warnOnce("quiet:answer", "[topics] the last answer of a topic couldn't be read:", e?.message ?? e);
      }
    }
    return live.note(topic.id)?.where_it_stood || `Nothing more was said in “${topic.title}”.`;
  }

  /**
   * The one quiet-close activity rule, for sorted and live topics alike: a topic stays open while work runs or something waits on the person (those are
   * the `open` status gate in the sweep) and for three days after the person's own last message in it. Finished agent work, a linked job's time and the
   * topic's `updated_at` do not count: `updated_at` was stamped by the sorting with the moment it was applied, and every linked job moves it too. The
   * topic's own start is the floor for a topic that has no message of the person's.
   */
  function lastPersonActivity(s, facts) {
    return Math.max(s.createdAt, facts.stats.get(s.id)?.newest ?? 0);
  }

  /**
   * Close a topic the sorting made, with no card (spec: the sorting's own closes post nothing, so posting now would only add noise) and no model call.
   * It is closed as of the moment it went quiet, the way the sorting closes: one that went quiet over two days ago is already in Older.
   */
  function closeSorted(topic, summary, lastActivity, thread) {
    const at = lastActivity + QUIET_AFTER_MS;
    const note = live.note(topic.id);
    live.saveOutcome({ id: topic.id, asked: note?.asked || topic.title, conclusion: note?.where_it_stood || "", startedAt: topic.createdAt, endedAt: at, links: [], source: "box" });
    live.setDone({ id: topic.id, at, kind: "quiet" });
    if (at <= core.now() - OLDER_AFTER_MS) live.markSeen(thread.key, NaN, [topic.id], at);
  }

  /** Close the topics that went quiet (3 days since the person's last message, with nothing running and nothing waiting). At most 10 a pass, 50 a day. */
  async function quietSweep() {
    const t = core.now();
    if (t - quietAt < QUIET_EVERY_MS) return 0;
    quietAt = t;
    const day = dayOf(t);
    let closed = 0;
    for (const thread of live.threads()) {
      if (closed >= QUIET_PER_SWEEP) break;
      const { list, facts } = await core.summaries(thread, { fresh: true });
      for (const s of list) {
        if (closed >= QUIET_PER_SWEEP || live.quietToday(day) >= QUIET_PER_DAY) break;
        const topic = live.topic(s.id);
        if (!topic || s.status !== "open") continue;
        const sorted = topic.createdBy === "migration";
        const lastActivity = lastPersonActivity(s, facts);
        if (t - lastActivity < QUIET_AFTER_MS) continue;
        if (sorted) {
          live.addQuiet(day);
          closeSorted(topic, s, lastActivity, thread);
          closed++;
          continue;
        }
        const sessions = [...new Set([...live.membersOfTopic(topic.id, 50).reverse().map((m) => m.session_id), ...live.sourcesOfTopic(topic.id)])];
        const conclusion = await whereItStood(topic, s, sessions.length ? sessions : [core.effectiveLive(thread)]);
        live.addQuiet(day);
        const r = await finish({ topic, summary: s, conclusion, kind: "quiet" });
        if (r.ok) closed++;
      }
    }
    return closed;
  }

  return { finish, pump, quietSweep, refusal, askedOf };
}
