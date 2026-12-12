// joinCheck.mjs — the one model question of the hand-off floor: does work a person just asked for belong to a topic that is already open in their project
// chat? Pure: it builds the prompt and reads the answer; the floor decides what to do with it and wiring.mjs makes the call.
//
// Bump JOIN_PROMPT_VERSION whenever the prompt or the way an answer is read changes meaning (a recorded replay of the answers is keyed by it).

export const JOIN_PROMPT_VERSION = 1;
/** The most open topics the model is shown (newest activity first). */
export const JOIN_MAX_CANDIDATES = 30;
/** No answer within this long counts as a refusal: a new topic is made. */
export const JOIN_TIMEOUT_MS = 20_000;
const MESSAGE_MAX = 600;
const TITLE_MAX = 120;
const ASKED_MAX = 200;

const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/**
 * @param {{ message: string, requestTitle?: string|null, candidates: { id: string, title: string, asked?: string|null }[] }} a
 * @returns {string}
 */
export function buildJoinPrompt({ message, requestTitle = null, candidates }) {
  const topics = candidates.map((c) => `- ${c.id} | ${clip(c.title, TITLE_MAX)}${c.asked ? ` | asked: ${clip(c.asked, ASKED_MAX)}` : ""}`).join("\n");
  return [
    "A person is chatting with an assistant about a project. The assistant just handed a piece of work to an agent. Decide whether that work is part of one of the topics already open in the chat.",
    "",
    "Answer with a topic id ONLY when the work is the same piece of work as that topic, or a direct follow-up to it (the same bug, the same feature, the same change). Sharing a product area, a file or a library is not enough. When it is different work, or you are not sure, answer: new",
    "Reply with a single line: either new, or one topic id exactly as listed. Nothing else.",
    "",
    `Message that started the work: ${clip(message, MESSAGE_MAX)}`,
    ...(requestTitle ? [`Title of the request: ${clip(requestTitle, TITLE_MAX)}`] : []),
    "",
    "Open topics (id | title | what was asked):",
    topics,
  ].join("\n");
}

/**
 * Read the model's answer. Returns a candidate id, "new", or null when the answer is unusable (empty, an id that isn't listed, several ids, other text
 * around it). The caller treats null as "the check didn't work" and makes a new topic.
 * @param {unknown} text
 * @param {{ id: string }[]} candidates
 * @returns {string|null}
 */
export function readJoinAnswer(text, candidates) {
  const one = String(text ?? "").trim().replace(/^(["'`])(.*)\1$/s, "$2").trim().replace(/\.$/, "");
  if (!one) return null;
  if (one.toLowerCase() === "new") return "new";
  return candidates.some((c) => c.id === one) ? one : null;
}
