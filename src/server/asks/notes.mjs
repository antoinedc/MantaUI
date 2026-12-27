// What the user writes in a line's conversation is noted in the main one (spec 2026-12-26-asks §3.4): one quiet line, several messages in a
// row as one with a count. It is saved to work.mjs's outbox, which posts it as it posts a finish: without starting a turn, when the main
// conversation isn't replying, and again after a failure or a restart.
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
 * @param {(sessionId: string) => Promise<{id: string}[]>} deps.listInbox  what waits for a conversation, oldest first
 * @param {(sessionId: string, id: string) => Promise<{state: string}>} deps.readMessageStrict
 * @param {(sessionId: string, id: string) => Promise<void>} deps.cancelInbox
 */
export function createAskNotes({ store, work, lineProjects, lineEnabled, listInbox, readMessageStrict, cancelInbox, warn = console.warn }) {
  let intake = Promise.resolve(); // messages are noted in the order they were accepted
  const lastPosted = (session) => `ask:note:${session}`;

  async function add({ sessionId, messageId, text }) {
    // With side chats off everywhere, a send doesn't even have its conversation looked up.
    if (!(await lineProjects()).length) return;
    const line = work.askOfSession(sessionId);
    if (!line || !(await lineEnabled(line.project_slug))) return;
    if (store.decisions(messageId).includes("card")) return;
    const session = work.mainOf(line.home_session);
    const words = cut(text);
    const saved = store.tx(() => {
      if (store.saved(`ask:noted:${messageId}`)) return false;
      store.save(`ask:noted:${messageId}`, "", true);
      // A note not yet sent takes the words itself, unless something else is to reach that conversation after it.
      const last = work.outbox.list().filter((e) => e.session === session).at(-1);
      if (last?.kind === "note" && !last.tried && store.survivor(last.ask).id === line.id) work.outbox.patch(last.id, { words: [...last.words, words] });
      else work.outbox.add([{ kind: "note", ask: line.id, id: work.outbox.newId(), session, words: [words] }]);
      return true;
    });
    if (saved) work.pump().catch((e) => warn("[asks] couldn't deliver a note:", e?.message ?? e));
  }

  return {
    /** A message the box accepted from the user, in any conversation. Returns at once: a send never waits for its note. */
    noteAccepted(message) {
      intake = intake
        .then(() => add(message))
        .catch((e) => warn(`[asks] couldn't save the note of ${message.messageId}:`, e?.message ?? e));
    },

    /**
     * What to post for a saved note, as it is being sent (so it takes no more words). A posted note can't be edited: one of the same
     * line that still waits, with nothing after it, is cancelled and its words go into this one.
     */
    async body(entryId, target) {
      const entry = work.outbox.list().find((e) => e.id === entryId);
      const ask = store.survivor(entry.ask);
      let { replaces, prior = [] } = entry;
      if (!replaces) {
        const last = store.saved(lastPosted(entry.session))?.value;
        if (last && last.id !== entry.id && last.ask === ask.id && (await listInbox(target)).at(-1)?.id === last.id) {
          ({ id: replaces, words: prior } = last);
          work.outbox.patch(entry.id, { replaces, prior }); // before the cancel: from then on only this entry holds the words
        }
      }
      if (replaces) {
        await cancelInbox(target, replaces);
        const { state } = await readMessageStrict(target, replaces);
        if (state === "found") prior = []; // a turn took it first: its line stands
        else if (state !== "missing") throw new Error("couldn't check whether the earlier note was already read");
      }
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
