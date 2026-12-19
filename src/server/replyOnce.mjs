// replyOnce.mjs — answering the same opencode question form twice is one answer (send-responsiveness spec §4.2).
//
// A lost response, a retry after a dropped connection or a second press must not turn into "no pending question" after the
// first reply landed. The box remembers the replies it has made (form id + the answers, in memory, for a while): the same
// answer to the same form again is the same success, and a repeat that arrives while the first is still out waits for it.
// A different answer to the same form goes through to opencode, which decides (the form is settled; it refuses). A reply that failed
// is forgotten at once: retrying it is the point.

/** How long a made reply is remembered. A retry comes within seconds; the rest is a bounded cache. */
export const REPLY_MEMORY_MS = 10 * 60_000;
const REPLY_MEMORY_MAX = 500;

/**
 * @param {(input: {requestId: string, answers: string[][], sessionId?: string}) => Promise<unknown>} reply  the real reply
 * @param {{ now?: () => number }} [deps]
 */
export function createReplyOnce(reply, { now = () => Date.now() } = {}) {
  /** form id → { answers: string, at, run: Promise } */
  const made = new Map();

  const forget = () => {
    const t = now();
    for (const [key, v] of made) if (t - v.at > REPLY_MEMORY_MS) made.delete(key);
    while (made.size > REPLY_MEMORY_MAX) made.delete(made.keys().next().value);
  };

  return async function replyOnce(input) {
    const requestId = input?.requestId;
    if (typeof requestId !== "string" || !requestId) return reply(input);
    forget();
    const answers = JSON.stringify(input.answers ?? null);
    const earlier = made.get(requestId);
    if (earlier && earlier.answers === answers) return earlier.run;
    const entry = { answers, at: now(), run: null };
    entry.run = Promise.resolve(reply(input)).catch((e) => {
      if (made.get(requestId) === entry) made.delete(requestId);
      throw e;
    });
    made.set(requestId, entry);
    return entry.run;
  };
}
