// lead.mjs — `engine.lead.*` (contract §7a): what Manta's topic tools (stage 3c) call. Every call carries the BOUND chat's session id (it comes from the
// verified live call, never from the model); the engine resolves that chat's project thread and refuses any topic that is not in it, so a model in one
// project's chat can never close, rename or point at another project's topic. Each call returns `{ ok: true, … }` or `{ ok: false, error }` with one plain
// sentence the model can act on. The engine returns FACTS only (turnContext); 3c writes the words.
import { WAITING_TEXT } from "./core.mjs";

const NOT_IN_CHAT = "That topic isn't in this chat.";
const NO_PROJECT_CHAT = "This chat isn't sorted into topics.";
/** What `topic_start` answers: the one sentence the tool relays. */
export const TOPICS_RETIRED_START = "Topics are retired; nothing was started.";
const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const ACTIVE_MAX = 30;
const OPEN_WORK_MAX = 5;

export function createLead({ core, d, outcome }) {
  const { live } = core;

  function guard(sessionId, topicId) {
    const where = core.threadOfSession(sessionId);
    if (!where) return { error: NO_PROJECT_CHAT };
    if (topicId !== undefined) {
      const topic = typeof topicId === "string" ? live.topic(topicId) : null;
      if (!topic || topic.threadKey !== where.thread.key) return { error: NOT_IN_CHAT };
      return { where, topic };
    }
    return { where };
  }
  const fail = (error) => ({ ok: false, error });

  /** A handoff that names the topic it continues: is that topic in this chat's thread? The same guard every topic tool uses (an id a re-sort replaced leads to its successor). */
  function topicInChat({ sessionId, topicId } = {}) {
    const g = guard(sessionId, typeof topicId === "string" ? live.follow(topicId) : null);
    return g.error ? fail(g.error) : { ok: true, topicId: g.topic.id };
  }

  /**
   * Topics are retired: nothing starts one, whoever asks (Manta's `topic_start`, a promotion of earlier messages). The answer is a plain refusal sentence, not an
   * error, so a model with an old habit (or an old brief in its history) reads it and carries on.
   */
  function start() {
    return fail(TOPICS_RETIRED_START);
  }

  async function suggest({ sessionId, assistantMessageId, topicId } = {}) {
    try {
      const g = guard(sessionId, topicId);
      if (g.error) return fail(g.error);
      if (typeof assistantMessageId !== "string" || !assistantMessageId) return fail("Say which reply the suggestion hangs under.");
      let userMessageId = null;
      try {
        userMessageId = (await d.history?.({ op: "userBefore", sessionId, messageId: assistantMessageId }))?.id ?? null;
      } catch (e) {
        core.warnOnce("lead:user", "[topics] the message a reply answers couldn't be found:", e?.message ?? e);
      }
      live.addSuggestion({ assistantMessageId, sessionId, userMessageId, topicId });
      return { ok: true };
    } catch (e) {
      (d.log ?? console.warn)("[topics] lead.suggest failed:", e?.message ?? e);
      return fail("Couldn't note that just now.");
    }
  }

  async function done({ sessionId, topicId, conclusion, kind } = {}) {
    try {
      const g = guard(sessionId, topicId);
      if (g.error) return fail(g.error);
      if (kind !== "done" && kind !== "stopped") return fail('Say how it ended: "done" or "stopped".');
      if (typeof conclusion !== "string" || !clip(conclusion, 600)) return fail("Write one or two sentences on how it ended.");
      const { list } = await core.summaries(g.where.thread, { fresh: true }); // the refusals (a turn or a question still going) read the state now
      const summary = list.find((s) => s.id === topicId);
      if (!summary) return fail(NOT_IN_CHAT);
      return await outcome.finish({ topic: g.topic, summary, conclusion: clip(conclusion, 600), kind, callerSessionId: sessionId });
    } catch (e) {
      (d.log ?? console.warn)("[topics] lead.done failed:", e?.message ?? e);
      return fail("Couldn't close the topic just now.");
    }
  }

  function title({ sessionId, topicId, title: next } = {}) {
    try {
      const g = guard(sessionId, topicId);
      if (g.error) return fail(g.error);
      if (typeof next !== "string" || !clip(next, 80)) return fail("Give the topic a short title.");
      live.setTitle(topicId, next, "manta");
      return { ok: true };
    } catch (e) {
      (d.log ?? console.warn)("[topics] lead.title failed:", e?.message ?? e);
      return fail("Couldn't rename the topic just now.");
    }
  }

  async function turnContext({ sessionId, messageId } = {}) {
    try {
      const g = guard(sessionId);
      if (g.error) return fail(g.error);
      const { list } = await core.summaries(g.where.thread);
      const label = (w) => `${w.agent ? `${w.agent}: ` : ""}${w.title}`;
      const one = (s) => ({ id: s.id, title: s.title, status: s.status });
      const currentId = messageId ? core.topicOfMessage(sessionId, messageId) : null;
      const s = currentId ? list.find((x) => x.id === currentId) : null;
      let current = null;
      if (s) {
        let resume = null;
        if (s.source) {
          let exchanges = [];
          try {
            exchanges = (await d.history?.({ op: "lastExchanges", sessionId: s.source.sessionId, n: 3, maxChars: 240 }))?.lines ?? [];
          } catch (e) {
            core.warnOnce("lead:exchanges", "[topics] the last messages of an earlier conversation couldn't be read:", e?.message ?? e);
          }
          resume = { outcome: s.outcome?.conclusion || null, whereItStood: live.note(s.id)?.where_it_stood ?? null, exchanges };
        }
        current = {
          ...one(s),
          openWork: s.work.filter((w) => ["running", "paused", "queued"].includes(w.state)).slice(0, OPEN_WORK_MAX).map(label),
          waiting: s.waiting ? s.waiting.text || WAITING_TEXT[s.waiting.kind] || null : null,
          source: s.source,
          resume,
        };
      }
      return { ok: true, current, active: list.filter((x) => x.status !== "done").slice(0, ACTIVE_MAX).map(one) };
    } catch (e) {
      (d.log ?? console.warn)("[topics] lead.turnContext failed:", e?.message ?? e);
      return fail("Couldn't read the topics just now.");
    }
  }

  return { start, suggest, done, title, turnContext, topicInChat };
}
