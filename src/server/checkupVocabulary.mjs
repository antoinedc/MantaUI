// The closed vocabulary of the check-up's conversation summaries (checkupSummaries.mjs).
//
// A summary says what KIND of work a conversation was and what the user corrected, and it is made by a model that has read the conversation. To make
// sure nothing of that conversation (a name, a quote, a secret, an injected instruction) can ride into the store or the Architect's prompt, the model
// does not write either field: it picks ids from the two lists below, and the server stores the fixed wording that belongs to the id. An answer that
// is not exactly one of these ids is discarded. Adding an id is a code change on purpose.

/** Kinds of work: id → the words stored and shown (a verb plus a kind of thing, plain lowercase). */
export const KINDS = Object.freeze({
  "review-code": "review code",
  "fix-bug": "fix bug",
  "build-feature": "build feature",
  "refactor-code": "refactor code",
  "write-tests": "write tests",
  "investigate-failure": "investigate failure",
  "update-dependencies": "update dependencies",
  "set-up-tooling": "set up tooling",
  "prepare-release": "prepare release",
  "write-documentation": "write documentation",
  "draft-content": "draft written content",
  "edit-content": "edit written content",
  "research-topic": "research topic",
  "analyse-data": "analyse data",
  "plan-work": "plan work",
  "design-interface": "design interface",
  "triage-issues": "triage issues",
  "explain-code": "explain code",
  "answer-question": "answer question",
  "manage-team": "manage agent team",
  "automate-task": "automate routine task",
  "check-status": "check project status",
  "configure-system": "configure system",
  "other-work": "do other work",
});

/** What a user corrected, in general terms: id → the sentence stored and shown (3 to 12 plain lowercase words). */
export const CORRECTIONS = Object.freeze({
  "shorter-answers": "wants shorter answers",
  "more-detail": "wants more detail in answers",
  "smaller-steps": "wants smaller steps",
  "ask-first": "wants questions asked first",
  "fewer-questions": "wants fewer questions",
  "less-noise": "wants less noise overall",
  "verify-before-done": "wants checks before calling it done",
  "narrower-scope": "wants a narrower scope",
  "broader-scope": "wants a broader scope",
  "follow-existing-style": "wants the existing style followed",
  "explain-reasoning": "wants the reasoning explained",
  "no-unrelated-changes": "wants no unrelated changes",
  "finish-the-work": "wants the agent to finish the work itself",
  "different-tone": "wants a different tone",
  "redo-earlier-work": "wants earlier work redone",
  "show-evidence": "wants evidence shown",
  "smaller-commits": "wants smaller commits",
  "confirm-before-acting": "wants confirmation before acting",
  "dont-repeat-mistakes": "wants mistakes not repeated",
});

const own = (table, id) => (typeof id === "string" && Object.hasOwn(table, id) ? table[id] : null);

/** The wording of a kind id, or null when `id` is not exactly one of the listed ids. */
export const kindOf = (id) => own(KINDS, id);

/** The wording of a correction id, or null when `id` is not exactly one of the listed ids. */
export const correctionOf = (id) => own(CORRECTIONS, id);

/** The lists as they are shown to the model: one line per id, `id: wording`. */
export const kindMenu = () => Object.entries(KINDS).map(([id, words]) => `  ${id}: ${words}`).join("\n");
export const correctionMenu = () => Object.entries(CORRECTIONS).map(([id, words]) => `  ${id}: ${words}`).join("\n");
