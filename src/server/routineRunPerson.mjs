// routineRunPerson.mjs — which routine-run sessions hold a message the PERSON typed. A routine run the person kept talking in is a conversation,
// so the sidebar draws it as a regular chat (sessionStatus.mjs: role `chat` instead of `routineRun`).
//
// "A message the person typed" is the box's one founder test (`core.personTest` in topics/core.mjs: the recorded `user` prompt origin, or a command the
// person ran; the routine's own prompt and scheduled prompts are not). It is injected here, never written a second time. The messages are read by the
// caller's `readMessages` (the db worker's `topicUnitMessages`), never on the main thread.

/**
 * @param {object} d
 * @param {(ids: string[]) => Promise<{ sessions: Record<string, { id: string, at?: number, text: string }[]>, complete: boolean }>} d.readMessages
 *   the user-type messages of each session, oldest first; `complete: false` = the lists are not whole
 * @param {() => Promise<(messages: { id: string, at?: number, text: string }[]) => Map<string, string|null>>|null} d.personTest
 *   the founder test; a message it maps to `null` is a person's. `null` = the engine that owns it is not built yet
 * @returns {(ids: string[]) => Promise<Set<string>|null>}  the ids that hold a person's message; `null` = not ready yet. Throws when it can't read.
 */
export function createRoutineRunPersonReader(d) {
  return async function routineRunPerson(ids) {
    const test = await d.personTest();
    if (!test) return null;
    const read = await d.readMessages(ids);
    // A partial list could miss the person's message: unknown is never "the person has not written here".
    if (!read || read.complete !== true) throw new Error("the messages of the routine runs could not be read in time");
    const typed = new Set();
    for (const sid of ids) {
      const messages = read.sessions?.[sid] ?? [];
      if (messages.length === 0) continue;
      const why = test(messages); // per session: the "same text again and again" rule counts inside one conversation
      if (messages.some((m) => why.get(m.id) === null)) typed.add(sid);
    }
    return typed;
  };
}
