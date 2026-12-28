// What the user writes in a line's conversation is noted in the main one (spec 2026-12-26-asks §3.4), several messages in a row as one. The
// note is for the main conversation's agent only: no screen draws it (the message would look sent there too). It is saved to work.mjs's
// outbox, which posts it as it posts a finish: without starting a turn, when the main conversation isn't replying, and again after a
// failure or a restart.
import { CARD_POST_OPTIONS } from "../topics/outcome.mjs";

export const NOTE_WORDS_MAX = 300;

const cut = (text) => {
  const chars = [...text];
  return chars.length > NOTE_WORDS_MAX ? `${chars.slice(0, NOTE_WORDS_MAX).join("")}…` : text;
};
const quoted = (text) => text.split("\n").map((l) => `> ${l}`).join("\n");

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createAskStore>} deps.store
 * @param {ReturnType<import("./work.mjs").createAskWork>} deps.work
 * @param {() => Promise<string[]>} deps.lineProjects
 * @param {(project: string) => Promise<boolean>} deps.lineEnabled
 * @param {(sessionId: string) => {liveSessionId: string}} deps.thread  the handoff engine's `thread`
 * @param {(sessionId: string) => Promise<{id: string}[]>} deps.listInbox  what waits for a conversation, oldest first (by enqueue order)
 * @param {(sessionId: string, id: string) => Promise<{state: string}>} deps.readMessageStrict
 * @param {(sessionId: string, id: string) => Promise<void>} deps.cancelInbox
 */
export function createAskNotes({ store, work, thread, lineProjects, lineEnabled, listInbox, readMessageStrict, cancelInbox, warn = console.warn }) {
  let intake = Promise.resolve(); // messages are noted in the order they were accepted
  const lastPosted = (session) => `ask:note:${session}`;
  const live = (session) => thread(session).liveSessionId;
  const waiting = (entryId) => work.outbox.list().find((e) => e.id === entryId);

  /**
   * A posted note can't be edited: one of the same line that still waits, with nothing after it, is cancelled and its words go into
   * this one. Done when the note is saved, and again as it is posted; a turn may have taken the earlier one meanwhile.
   */
  async function replaceEarlier(entryId, target) {
    let entry = waiting(entryId);
    if (!entry) return;
    const ask = store.survivor(entry.ask);
    if (!entry.replaces) {
      const last = store.saved(lastPosted(entry.session))?.value;
      if (!last || last.id === entryId || last.ask !== ask.id || (await listInbox(target)).at(-1)?.id !== last.id) return;
      if (!(entry = waiting(entryId))) return;
      work.outbox.patch(entryId, { replaces: last.id, prior: last.words }); // before the cancel: from then on only this entry holds the words
      entry = waiting(entryId);
    }
    const { replaces } = entry;
    await cancelInbox(target, replaces);
    const { state } = await readMessageStrict(target, replaces);
    if (state !== "found" && state !== "missing") throw new Error("couldn't check whether the earlier note was already read");
    if (!(entry = waiting(entryId))) return;
    if (state === "found") work.outbox.patch(entryId, { prior: [] }); // a turn took it first: it stands
  }

  async function add({ sessionId, messageId, text }) {
    // With side chats off everywhere, a send doesn't even have its conversation looked up.
    if (!(await lineProjects()).length) return;
    const line = work.askOfSession(sessionId);
    if (!line || !(await lineEnabled(line.project_slug))) return;
    if (store.decisions(messageId).includes("card")) return;
    const session = work.mainOf(line.home_session);
    const words = cut(text);
    const entryId = store.tx(() => {
      if (store.saved(`ask:noted:${messageId}`)) return null;
      store.save(`ask:noted:${messageId}`, "", true);
      // A note not yet sent takes the words itself, unless something else is to reach that conversation after it.
      const last = work.outbox.list().filter((e) => e.session === session).at(-1);
      if (last?.kind === "note" && !last.tried && store.survivor(last.ask).id === line.id) {
        work.outbox.patch(last.id, { words: [...last.words, words] });
        return last.id;
      }
      const id = work.outbox.newId();
      work.outbox.add([{ kind: "note", ask: line.id, id, session, words: [words] }]);
      return id;
    });
    if (!entryId) return;
    try {
      await replaceEarlier(entryId, live(session));
    } catch (e) {
      warn(`[asks] couldn't replace the earlier note, will try again with the post:`, e?.message ?? e);
    }
    work.pump().catch((e) => warn("[asks] couldn't deliver a note:", e?.message ?? e));
  }

  return {
    /** A message the box accepted from the user, in any conversation. Returns at once: a send never waits for its note. */
    noteAccepted(message) {
      intake = intake
        .then(() => add(message))
        .catch((e) => warn(`[asks] couldn't save the note of ${message.messageId}:`, e?.message ?? e));
    },

    /** What to post for a saved note, as it is being sent (so it takes no more words). */
    async body(entryId, target) {
      await replaceEarlier(entryId, target);
      const entry = waiting(entryId);
      const ask = store.survivor(entry.ask);
      const { prior = [] } = entry;
      const words = [...prior, ...entry.words];
      store.save(lastPosted(entry.session), "", { id: entry.id, ask: ask.id, words });
      return {
        id: entry.id,
        text: `Note from the box, not a new request: the user wrote in "${ask.title}" (ask ${ask.id}), and it is handled there. Don't act on it or reply to it.\n\n${words.map(quoted).join("\n\n")}`,
        description: ask.title,
        metadata: { source: "manta", askNote: { ask: ask.id, title: ask.title, count: words.length } },
        ...CARD_POST_OPTIONS,
      };
    },
  };
}
