// Questions for released apps that only know OpenCode's own question calls (desktop 1.5.0, the iPhone app). The box keeps
// questions itself now (taskQuestions.mjs) and answers OpenCode's form at once, so `opencode:questions` is empty. For those
// apps only, the stored cards are added to that list and to the `questions` stream frames, in the old shape, and an old
// reply or dismissal of one settles the stored question. Newer desktops read `agents:questions`: adding here too would
// show each card twice.

import { clientSentVoiceCall, unconfirmedSpoken } from "./tracker/settle.mjs";

// The released desktop (below 1.6.0, its Electron user agent) and the native iPhone app (URLSession's user agent; its chat
// draws only the old list, so it gets the cards whatever its build).
const OLD_APP = /manta[- ]?ui[^\s/]*\/(0|1\.[0-5])\.|\bCFNetwork\//i;
export const isOldQuestionApp = (userAgent) => OLD_APP.test(userAgent ?? "");

const STORED_ID = /^(sq|tq)_/;
// a spoken reply that needs refusing goes to the box's own handler, which refuses it: taken as an old app's tap here it would lose its `via`
const takesAsTap = (input) => STORED_ID.test(input?.requestId) && !clientSentVoiceCall(input) && !unconfirmedSpoken(input);
const formOf = (q) => q.requestId ?? q.id;

// `sessionID` is deliberately empty. The released desktop dismisses every listed question whose `sessionID` is the open
// chat: when a message is sent, on Stop, and at start-up once the turn has ended. A stored question outlives its turn.
const oldShape = (card) => ({
  id: card.id,
  requestId: card.id,
  sessionID: "",
  questions: card.questions.map((q) => ({
    question: q.question,
    header: `${card.agentName || "An agent"} asks you`,
    options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description ?? "" })),
    multiple: q.multiple === true,
    custom: true,
  })),
});

export function createLegacyQuestions({ questions, bus, warn = (m) => console.warn(m) }) {
  /** The stored cards these apps can show (not the box's own merge and settings cards), oldest first, and their forms. */
  async function load(sessionID) {
    const open = await questions.listOpen({ sessionID });
    const { boxIds, formIds } = await questions.listFacts();
    return { cards: open.filter((c) => !boxIds.has(c.id)).reverse(), formIds };
  }
  const merge = (list, cards, formIds) => [...list.filter((q) => !formIds.has(formOf(q))), ...cards.map(oldShape)];

  /** Refuses a card these apps are never shown (`load`'s rule), before anything changes. */
  async function theirs(id) {
    if ((await questions.listFacts({ strict: true })).boxIds.has(id)) throw Object.assign(new Error("Answer that one in an up to date Manta app."), { rpcStatus: 400 });
    return id;
  }

  async function refused(result) {
    let out = await result;
    if (out.done) out = await out.done; // an answer is delivered after it is taken in: these apps hear how that went
    if (!out.ok) throw Object.assign(new Error(out.error), { rpcStatus: 400 });
    return true;
  }

  /** The handlers one request is served with. */
  function handlersFor(handlers, channel, userAgent) {
    if (channel === "opencode:questions" && isOldQuestionApp(userAgent)) {
      return {
        [channel]: async (sessionId, ...rest) => {
          const list = await handlers[channel](sessionId, ...rest);
          const { cards, formIds } = await load(sessionId || undefined);
          return merge(list, cards, formIds);
        },
      };
    }
    // (by the id, whoever sends it: only an app that was given a stored card here replies to one through these calls)
    if (channel === "opencode:question-reply") {
      return { [channel]: (input) => (takesAsTap(input) ? theirs(input.requestId).then((id) => refused(questions.answer(id, input.answers))) : handlers[channel](input)) };
    }
    if (channel === "opencode:question-reject") {
      return { [channel]: (input) => (STORED_ID.test(input?.requestId) ? theirs(input.requestId).then((id) => refused(questions.dismiss(id))) : handlers[channel](input)) };
    }
    return handlers;
  }

  /** The event bus one `/events` connection subscribes to. */
  function busFor(userAgent) {
    if (!isOldQuestionApp(userAgent)) return bus;
    return {
      subscribe(send) {
        const raw = new Map(); // session → OpenCode's own list, as last framed
        let cards = [];
        let formIds = new Set();
        let closed = false;
        let queue = Promise.resolve(); // one read at a time: an older one never overwrites a newer one
        const mine = (list, sid) => list.filter((c) => c.parentSessionID === sid);
        const frame = (sid, evt) => ({
          kind: "stream",
          sub: "questions",
          sessionId: sid,
          ...evt,
          payload: { ...evt?.payload, questions: merge(raw.get(sid) ?? [], mine(cards, sid), formIds) },
        });
        const refresh = () => {
          queue = queue
            .then(async () => {
              const before = cards;
              ({ cards, formIds } = await load());
              for (const sid of new Set([...before, ...cards].map((c) => c.parentSessionID))) {
                const changed = String(mine(before, sid).map((c) => c.id)) !== String(mine(cards, sid).map((c) => c.id));
                if (changed && !closed) send(frame(sid));
              }
            })
            .catch((e) => warn(`[questions] couldn't send the stored questions to an older app: ${e?.message ?? e}`));
        };
        const off = bus.subscribe((evt) => {
          if (evt?.kind === "stream" && evt.sub === "questions") {
            raw.set(evt.sessionId, evt.payload?.questions ?? []);
            send(frame(evt.sessionId, evt));
            return;
          }
          send(evt);
          // (a handoff moves a chat's cards to its successor without a question event of its own)
          if (evt?.kind === "taskQuestion" || (evt?.kind === "handoff" && evt.payload?.state === "committed")) refresh();
        });
        refresh();
        return () => {
          closed = true;
          off();
        };
      },
    };
  }

  return { handlersFor, busFor };
}
