// spokenNotes.mjs — a message the person SPOKE into their phone (iPhone app spec C3, `opencode:prompt {spoken: {noteId, recordedAt}}`).
//
// ONE PROMPT PER noteId. The phone sends a recording again until it hears it arrived, so the box keeps, per noteId, the session and the message id it
// chose BEFORE anything is sent (opencode never enqueues one message id twice), and the answer of the send once it has one: two sends at the same time
// share one, and a repeat after a restart gets the first answer back.
//
// THE MODEL IS TOLD it was spoken, and when, by a synthetic note admitted just before the message (`steer`, `resume: false`: no model call of its own, and
// it draws nowhere in the transcript).
//
// Kept 30 days in `spoken-notes.json`.

import { randomUUID } from "node:crypto";
import { statePath } from "../shared/paths.mjs";
import { mintPromptId } from "./commandOrigins.mjs";
import { createMutex, readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";

const KEEP_MS = 30 * 24 * 60 * 60_000;
const KEEP_MAX = 2000;
const QUOTE_MAX = 80;
const NOTE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** `{noteId, recordedAt}` of a send, or a throw: a spoken message that can't be told apart is not sent. */
export function checkSpoken(spoken) {
  const { noteId, recordedAt } = spoken ?? {};
  if (typeof noteId !== "string" || !NOTE_ID.test(noteId) || !Number.isFinite(recordedAt) || recordedAt <= 0 || Number.isNaN(new Date(recordedAt).getTime())) {
    throw new Error("spoken needs a noteId and the time it was recorded");
  }
  return { noteId, recordedAt };
}

/** What the model is told about a spoken message. */
export function spokenNoteText({ text, recordedAt }) {
  const quote = String(text ?? "").replace(/\s+/g, " ").trim();
  return [
    `The user's message “${quote.length > QUOTE_MAX ? `${quote.slice(0, QUOTE_MAX)}…` : quote}” was spoken into their phone, not typed. It was said at ${new Date(recordedAt).toISOString()}, which may be a while before it reached you, and words may have been misheard.`,
    "If it says yes to something you must ask the user about first, don't act on it: put that to them with the question tool and wait for their tap.",
  ].join(" ");
}

/**
 * @param {object} [deps]
 * @param {string} [deps.path]
 * @param {() => number} [deps.now]
 * @param {(sessionId: string, messageId: string) => Promise<{state: string}>} [deps.readMessage]  is that message in the session already?
 */
export function createSpokenNotes({ path = statePath("spoken-notes.json"), now = Date.now, readMessage = null } = {}) {
  const mutex = createMutex();
  const inflight = new Map(); // noteId → the send going on

  const read = () => {
    const doc = readJsonSync(path, []);
    return Array.isArray(doc) ? doc : [];
  };
  const change = (noteId, entry) =>
    mutex.runExclusive(async () => {
      const rest = read().filter((e) => e.noteId !== noteId && now() - e.at <= KEEP_MS);
      await writeJsonAtomic(path, JSON.stringify([...rest, ...(entry ? [entry] : [])].slice(-KEEP_MAX)));
    });

  // opencode refused it outright (a 409 isn't that: it says the id is already there): nothing was sent, so the next try starts afresh, maybe elsewhere
  async function forgetIfRefused(noteId, e) {
    if (e?.status >= 400 && e.status < 500 && e.status !== 409) await change(noteId, null);
    throw e;
  }

  async function run({ noteId, recordedAt }, input, { postNote, postPrompt }) {
    let entry = read().find((e) => e.noteId === noteId);
    if (entry?.sent) return entry.result;
    if (!entry) {
      entry = { noteId, at: now(), sessionId: input.sessionId, messageID: input.messageID || mintPromptId(), noteMessageID: `msg_${randomUUID().replaceAll("-", "")}`, noted: false };
      await change(noteId, entry); // before anything is sent: a restart from here on sends the same message again, never a second one
    } else if (readMessage && (await readMessage(entry.sessionId, entry.messageID))?.state === "found") {
      // it went out, and the box stopped before it could say so
      await change(noteId, { ...entry, sent: true, result: { deliveredTo: entry.sessionId } });
      return { deliveredTo: entry.sessionId };
    }
    const to = { ...input, sessionId: entry.sessionId, messageID: entry.messageID };
    if (!entry.noted) {
      await postNote(to.sessionId, { id: entry.noteMessageID, text: spokenNoteText({ text: input.text, recordedAt }), description: "Spoken message", metadata: { source: "spoken", noteId }, delivery: "steer", resume: false }).catch((e) => forgetIfRefused(noteId, e));
      entry = { ...entry, noted: true };
      await change(noteId, entry);
    }
    const result = await postPrompt(to).catch((e) => forgetIfRefused(noteId, e));
    await change(noteId, { ...entry, sent: true, result });
    return result;
  }

  return {
    /**
     * Send `input` once for its `spoken.noteId`. `postNote(sessionId, synthetic)` admits the model's note; `postPrompt(input)` sends the message.
     * @returns the first send's answer, for every repeat of the noteId
     */
    send(input, io) {
      const spoken = checkSpoken(input.spoken);
      let going = inflight.get(spoken.noteId);
      if (!going) {
        going = run(spoken, input, io).finally(() => inflight.delete(spoken.noteId));
        inflight.set(spoken.noteId, going);
      }
      return going;
    },
  };
}
