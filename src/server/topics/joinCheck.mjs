// joinCheck.mjs — the one model question of the hand-off floor: does work a person just asked for belong to a topic that is already open in their project
// chat? Pure: it builds the prompt and reads the answer; the floor decides what to do with it and wiring.mjs makes the call.
//
// Bump JOIN_PROMPT_VERSION whenever the prompt or the way an answer is read changes meaning (a recorded replay of the answers is keyed by it).

export const JOIN_PROMPT_VERSION = 2;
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
    "A person is chatting with an assistant about a project. The assistant just handed a piece of work to an agent. Decide whether that work continues one of the topics already open in the chat.",
    "",
    "JOIN a topic when the work is the next step of what that topic is about:",
    "- the next round, version or attempt of the same piece of work (the same check, the same fix, the same release, one step further),",
    "- the next stage of a plan or pipeline the topic started (build after plan, build after a mockup was accepted, verify, ship or switch on what the topic built, a second look at its fix),",
    "- an answer, a clarification, a go-ahead or a pasted result about what the topic produced.",
    "The message is often a few words (\"sent\", \"getting this now\", \"yes, go ahead\"): it only makes sense with the title of the request, so read the two together. When several topics are rounds of one series, answer the latest of them.",
    "",
    "Do NOT join (answer new) when:",
    "- only the product, plugin, page, file or library is shared, not the work,",
    "- the work is a different change, even on the same page or in the same feature (\"also …\", a new request),",
    "- it is a new problem or idea found while checking something, or the same kind of work for a different target (another marketplace, another channel),",
    "- you are not certain. A wrong join is far worse than a new topic: answer new unless one topic clearly is the one this work continues.",
    "",
    "Examples (invented, not from this chat):",
    "1. Open topic \"Fix timeout when exporting large CSV files\". Request title \"CSV export 2: stream rows instead of buffering\", message \"still timing out, getting this now\" → join that topic: the next round of the same fix.",
    "2. Open topic \"Plan the invoice reminder emails\". Request title \"Invoice reminders: build the API and templates\", message \"mockup is good, start the build\" → join that topic: the build that follows its plan.",
    "3. Same open topic. Request title \"Show the company address in the invoice PDF footer\", message \"also put our address at the bottom of the PDF\" → new: a different change, though in the same area.",
    "4. Open topic \"Send Slack alerts when a build fails\". Request title \"Send Teams alerts when a deploy fails\", message \"same idea for Teams\" → new: similar work for another target, not the same work.",
    "",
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
