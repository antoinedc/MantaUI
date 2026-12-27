// What the user writes in a line's conversation is noted in the main one (spec 2026-12-26-asks §3.4): one quiet line, several messages in a
// row as one with a count. It is saved to work.mjs's outbox, which posts it as it posts a finish: without starting a turn, when the main
// conversation isn't replying, and again after a failure or a restart. Until a turn takes it, the screen draws it from `list`.
import { CARD_POST_OPTIONS } from "../topics/outcome.mjs";

export const NOTE_WORDS_MAX = 300;
const LISTED_MS = 7 * 24 * 60 * 60 * 1000;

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
 * @param {(event: {kind: string, payload: object}) => void} deps.publish
 */
export function createAskNotes({ store, work, thread, lineProjects, lineEnabled, listInbox, readMessageStrict, cancelInbox, publish, now = Date.now, warn = console.warn }) {
  let intake = Promise.resolve(); // messages are noted in the order they were accepted
  const lastPosted = (session) => `ask:note:${session}`;
  const live = (session) => thread(session).liveSessionId;
  const changed = (project) => publish({ kind: "asks.changed", payload: { project } });
  const waiting = (entryId) => work.outbox.list().find((e) => e.id === entryId);

  // The notes the list shows, per project: `{id, ask, session, at, count, replaces?}`. `replaces`: the earlier note this one stands for.
  const listedKey = (project) => `ask:notes:${project}`;
  const listed = (project) => (store.saved(listedKey(project))?.value ?? []).filter((r) => r.at >= now() - LISTED_MS);
  const keepListed = (project, records) => store.save(listedKey(project), "", records);
  function record(project, id, fields) {
    const records = listed(project);
    keepListed(project, records.some((r) => r.id === id) ? records.map((r) => (r.id === id ? { ...r, ...fields } : r)) : [...records, { id, ...fields }]);
  }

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
      store.tx(() => {
        work.outbox.patch(entryId, { replaces: last.id, prior: last.words }); // before the cancel: from then on only this entry holds the words
        record(ask.project_slug, entryId, { replaces: last.id, count: last.words.length + entry.words.length });
      });
      entry = waiting(entryId);
    }
    const { replaces } = entry;
    await cancelInbox(target, replaces);
    const { state } = await readMessageStrict(target, replaces);
    if (state !== "found" && state !== "missing") throw new Error("couldn't check whether the earlier note was already read");
    if (!(entry = waiting(entryId))) return;
    store.tx(() => {
      if (state === "found") { // a turn took it first: its line stands
        work.outbox.patch(entryId, { prior: [] });
        record(ask.project_slug, entryId, { replaces: undefined, count: entry.words.length });
      } else keepListed(ask.project_slug, listed(ask.project_slug).filter((r) => r.id !== replaces));
    });
    changed(ask.project_slug);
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
        const all = [...last.words, words];
        work.outbox.patch(last.id, { words: all });
        record(line.project_slug, last.id, { at: now(), count: (last.prior?.length ?? 0) + all.length });
        return last.id;
      }
      const id = work.outbox.newId();
      work.outbox.add([{ kind: "note", ask: line.id, id, session, words: [words] }]);
      record(line.project_slug, id, { ask: line.id, session, at: now(), count: 1 });
      return id;
    });
    if (!entryId) return;
    try {
      await replaceEarlier(entryId, live(session));
    } catch (e) {
      warn(`[asks] couldn't replace the earlier note, will try again with the post:`, e?.message ?? e);
    }
    changed(line.project_slug);
    work.pump().catch((e) => warn("[asks] couldn't deliver a note:", e?.message ?? e));
  }

  return {
    /** A message the box accepted from the user, in any conversation. Returns at once: a send never waits for its note. */
    noteAccepted(message) {
      intake = intake
        .then(() => add(message))
        .catch((e) => warn(`[asks] couldn't save the note of ${message.messageId}:`, e?.message ?? e));
    },

    /** The notes of the last 7 days, as `asks:list` shows them: from the moment one is saved, posted or not. */
    list(project) {
      const records = listed(project);
      const replaced = new Set(records.map((r) => r.replaces));
      return records.filter((r) => !replaced.has(r.id)).map((r) => {
        const ask = store.survivor(r.ask);
        return { ask: ask.id, title: ask.title, count: r.count, messageId: r.id, sessionId: live(r.session), at: r.at };
      });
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
