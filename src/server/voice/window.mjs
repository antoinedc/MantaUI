// The last 48 hours of a project's conversations, for a question asked by voice: the replies each ended turn finished, what the running
// turn has said, and what the user himself wrote. Read from the database by a worker task, so a restart forgets nothing.
import { splitAttachedFiles } from "../../shared/attachedFiles.mjs";
import { dropDeliveredPreamble } from "../knowledge/capture.mjs";
import { createBackgroundClassifier } from "../topics/background.mjs";

const BUDGET_MS = 4000;
const TIMEOUT_MS = 6000;

/**
 * Of one conversation's `user` rows, the ones he wrote or answered, his words only. The box has one rule for who sent a message
 * (topics/background.mjs) and one for a handoff's note joined to his text (knowledge/capture.mjs): both are used as they are.
 */
function ownWords(rows, { originRecords, coverageStart, commandOf, delivered }) {
  const asMessages = rows.map((r) => ({ id: r.id, at: r.at, role: "user", parts: [{ type: "text", text: r.text }] }));
  const messages = dropDeliveredPreamble(asMessages, delivered).map((m) => ({
    id: m.id,
    at: m.at,
    text: splitAttachedFiles(m.parts.map((p) => p.text).join("\n")).text.trim(),
  }));
  const records = originRecords(messages.map((m) => m.id));
  const why = createBackgroundClassifier({ originOf: (id) => records.get(id) ?? null, commandOf, coverageStart })(messages);
  return messages
    .filter((m) => why.get(m.id) === null)
    .map((m) => {
      const command = commandOf(m.id); // the row holds the command's template; what he wrote is its name and arguments
      return { id: m.id, at: m.at, who: "the user", text: command ? `/${command.name} ${command.arguments ?? ""}`.trim() : m.text };
    })
    .filter((m) => m.text);
}

/**
 * The sender rule, for one read: `(sessionId, rows)` gives of a conversation's `user` rows the ones he wrote or answered, his words
 * only. Null when the record of who wrote what can't be read: a box note can't then be told from his words.
 *
 * @param {object} deps
 * @param {(ids: string[]) => Map<string, {origin: string}>} deps.originRecords  who sent each prompt
 * @param {() => number|null} deps.coverageStart  when the box began recording that; throws when the record can't be read
 * @param {(messageId: string) => {name: string, arguments?: string}|null} deps.commandOf
 * @param {(sessionId: string) => object|null} deps.deliveredPreamble  the handoff note delivered into a conversation
 */
export const senderRule = ({ originRecords, coverageStart, commandOf, deliveredPreamble, warn = console.warn }) => () => {
  let since;
  try {
    since = coverageStart();
  } catch (e) {
    warn(`[voice] couldn't read who wrote the messages: ${e?.code ?? e?.name ?? "error"}`);
    return null;
  }
  return (sessionId, rows) => ownWords(rows, { originRecords, coverageStart: since, commandOf, delivered: deliveredPreamble(sessionId) });
};

/**
 * @param {object} deps
 * @param {(slug: string) => string[]} deps.sessionsFor
 * @param {() => Promise<Iterable<string>>} deps.internalSessions
 * @param {Function} deps.runDbTask
 * @param {ReturnType<typeof senderRule>} deps.hisWords
 * @returns {(slug: string, range: {from: number, to: number}) => Promise<{newest: string|null, complete: boolean, records: object[]}>}
 */
export const projectWindowOf = ({ sessionsFor, internalSessions, runDbTask, hisWords }) =>
  async (slug, { from, to }) => {
    const read = await runDbTask(
      "projectWindow",
      { ids: sessionsFor(slug), exclude: [...(await internalSessions())], from, to, budgetMs: BUDGET_MS },
      { lane: "user", timeoutMs: TIMEOUT_MS },
    );
    const wrote = hisWords();
    const records = [];
    for (const session of read.sessions) {
      records.push(...session.records.filter((r) => r.role === "assistant").map((r) => ({ id: r.id, at: r.at, who: "an agent", text: r.text })));
      const users = session.records.filter((r) => r.role === "user");
      if (wrote && users.length) records.push(...wrote(session.id, users));
    }
    // without the sender rule none of the user rows is used, and the window says it is not whole
    return { newest: read.newest, complete: read.complete && !!wrote, records };
  };
