// taskDecision.mjs — the decision a specialist's task puts to the user (spec docs/superpowers/specs/2026-11-24-ask-user-tool.md).
//
// A background task can't wait on a person. A specialist's task may use OpenCode's standard `question` tool anyway: the server
// captures the question form its session raises (`decisionFromForm`), stores it on the job record as the decision, and ends
// the task as "needs a decision". The result then carries a block the SERVER writes (`decisionLines`, like the Architect's
// `Outcome:` lines), which the lead puts to the user. Pure: nothing here knows any domain, and nothing does I/O.

import { questionFromForm } from "../shared/opencodeV2.mjs";

/** What the lead looks for in a result. */
export const DECISION_MARKER = "Question for the user";
export const DECISION_HEADER = `${DECISION_MARKER} (written by the server; the task ended waiting for the user's answer):`;

const QUESTIONS_MAX = 8;
const OPTIONS_MAX = 12;
const QUESTION_MAX = 1500;
const LABEL_MAX = 80;
const DESCRIPTION_MAX = 300;

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/**
 * A V2 question form → the stored decision `{ questions: [{question, options: [{label, description}], multiple}], at }`, or null
 * when the form holds no question with text. The question text is the model's own: its recommendation and what it found go there.
 */
export function decisionFromForm(form, at) {
  if (!form || typeof form !== "object") return null;
  const asked = questionFromForm(form)?.questions;
  if (!Array.isArray(asked)) return null;
  const questions = [];
  for (const q of asked) {
    const question = oneLine(q?.question).slice(0, QUESTION_MAX);
    if (!question) continue;
    const options = (Array.isArray(q.options) ? q.options : [])
      .map((o) => ({ label: oneLine(o?.label).slice(0, LABEL_MAX), description: oneLine(o?.description).slice(0, DESCRIPTION_MAX) }))
      .filter((o) => o.label)
      .slice(0, OPTIONS_MAX);
    questions.push({ question, options, multiple: q.multiple === true });
    if (questions.length === QUESTIONS_MAX) break;
  }
  return questions.length > 0 ? { questions, at } : null;
}

/** The lines of the block the server writes into a result for a stored decision. One line per field; deterministic. Pure. */
export function decisionLines(decision) {
  const questions = Array.isArray(decision?.questions) ? decision.questions : [];
  if (questions.length === 0) return [];
  const lines = [DECISION_HEADER];
  questions.forEach((q, i) => {
    lines.push(questions.length > 1 ? `Question ${i + 1} of ${questions.length}: ${oneLine(q.question)}` : `Question: ${oneLine(q.question)}`);
    const options = Array.isArray(q.options) ? q.options : [];
    if (options.length > 0) {
      lines.push("Options:");
      options.forEach((o, n) => lines.push(`${n + 1}. ${oneLine(o.label)}${oneLine(o.description) ? ` — ${oneLine(o.description)}` : ""}`));
    }
    if (q.multiple === true) lines.push("Several options may be chosen.");
  });
  return lines;
}

// ---------------------------------------------------------------------------
// Non-blocking questions (docs/superpowers/specs/2026-11-26-agents-screens.md §4). OpenCode's question tool blocks the
// calling turn until its form is replied to, so a task's question is answered AT ONCE with a placeholder and the user's real
// answer is delivered later as a message. Everything the task reads here is written by the server; the question text echoed
// back is the model's own, quoted on one line and cut short.
// ---------------------------------------------------------------------------

/** What the question tool returns to its asker when the question is captured: fixed opening words, the new card and the conversation's other open ones. */
export function placeholderAnswer({ id, others = [], remind = false }) {
  const said = `Not answered yet: the user sees your question and can answer at any time. Keep working on everything that doesn't depend on it; the answer will arrive as a new message from the user. If all remaining work depends on it, finish what you can, say what is left, and end your turn. Its card is ${id}.${remind ? ` No notification was sent. If work is stuck until they answer, send one with notify and card "question:${id}".` : ""}`;
  if (others.length === 0) return said;
  const list = others.map((q) => `${q.id} "${cut120(oneLine(q.question))}"`).join("; ");
  return `${said} Also waiting from this conversation: ${list}. If your new question replaces one of these, take that one down with question_withdraw (reason "replaced", replacedBy "${id}").`;
}

const cut120 = (s) => (s.length > 120 ? `${s.slice(0, 119)}…` : s);
const ECHO_MAX = 300;
const ANSWER_MAX = 4000;
const echo = (s) => {
  const one = oneLine(s);
  return one.length > ECHO_MAX ? `${one.slice(0, ECHO_MAX - 1)}…` : one;
};

/**
 * Can the user answer every question of this RAW form in free text? True only for a form with at least one field in which
 * every field allows it (`custom !== false`, the flag `questionFromForm` reads). A form that forbids typing can't be answered
 * later by a message, so it takes the old path (the task ends "needs a decision"). Checked on the raw form, before `decisionFromForm`
 * drops what it doesn't keep.
 */
export function acceptsFreeText(form) {
  const fields = form && typeof form === "object" ? form.fields : null;
  return Array.isArray(fields) && fields.length > 0 && fields.every((f) => f && typeof f === "object" && f.custom !== false);
}

/**
 * The message that delivers the user's answer to the task: one line per question, `answers[i]` being the labels and typed
 * text the card sent for question i (joined with ", "). Pure.
 */
export function answerText(questions, answers, { fromTask } = {}) {
  return eachAnswer(questions, answers, (q, picked) => `Answer from the user to ${askedBy(q, fromTask)}: ${picked}`);
}

/** "your question "…"", or, for a card moved to a chat from a task whose record is gone, the question named with that task. */
const askedBy = (q, fromTask) => (fromTask ? `the question "${echo(q?.question)}" from your earlier task “${echo(fromTask)}”` : `your question "${echo(q?.question)}"`);

/** One line per question: `line(question, "the picked labels and typed text, joined with ', '")`. */
function eachAnswer(questions, answers, line) {
  const qs = Array.isArray(questions) ? questions : [];
  return qs
    .map((q, i) => {
      const picked = (Array.isArray(answers?.[i]) ? answers[i] : []).map((a) => oneLine(a).slice(0, ANSWER_MAX)).filter(Boolean);
      return line(q, picked.length > 0 ? picked.join(", ") : "(no answer given)");
    })
    .join("\n");
}

/**
 * What a subagent's PARENT is told once the subagent has ended before the user answered (spec 2026-12-15 §6, wording pinned): one message for all of
 * the child's questions of that card. `title` is the subagent's own title. Pure.
 */
export function subagentAnswerText(title, questions, answers) {
  return eachAnswer(questions, answers, (q, picked) => `Your subagent “${echo(title)}” asked: “${echo(q?.question)}”. The user answered: “${picked}”.`);
}

/** The same for a dismissal, to the parent of a subagent that has ended. Pure. */
export function subagentDismissText(title, question) {
  return `Your subagent “${echo(title)}” asked: “${echo(question?.question)}”. The user dismissed the question.`;
}

/** The levels of the user's autonomy settings in the words a settled message uses. */
export const LEVEL_WORDS = Object.freeze({ auto: "done without asking", tell: "done, and the user is told afterwards", tracker: "tracker bookkeeping, always allowed" });

/** The message a session gets when Manta settled its question under the user's settings (spec 2026-12-15 §6, wording pinned). Pure. */
export function settledText({ kind, level, option }) {
  return `Your settings let you do this without asking (${kind}: ${LEVEL_WORDS[level] ?? level}). Go with “${echo(option)}”, then tell the user in one line.`;
}

/** The message sent to a running task when the user dismisses its question. Pure. */
export function dismissText(question, { fromTask } = {}) {
  return `The user dismissed ${askedBy(question, fromTask)}. Decide yourself, or say what is left undecided.`;
}

/** The line a result carries for a task that ended while its question was still open (the answer will continue it). Pure. */
export function waitingLine(questions) {
  const first = Array.isArray(questions) ? questions[0] : null;
  if (!first) return "";
  return `Waiting for the user's answer to: "${echo(first.question)}" (the answer will continue this task).`;
}

/** The sentences a delivery to a task answers with when it can't go through (shown to the user as they are). */
export const TASK_GONE = "That task no longer exists; ask in a chat instead.";
export const TASK_PAUSED = "This task is paused; resume it first, then answer.";
