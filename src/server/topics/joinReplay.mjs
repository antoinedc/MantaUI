// joinReplay.mjs — the labelled replay of the hand-off join check (spec docs/superpowers/specs/2026-12-12-hand-off-topics-join-open-topic.md §7.3).
// Pure: it builds each case's prompt exactly as the floor does (`buildJoinPrompt`), reads an answer exactly as the floor does (`readJoinAnswer`) and
// scores a set of answers against the labels. The cases are src/server/fixtures/joinCases.json; the recorded model answers are
// src/server/fixtures/joinRecorded.json (written by scripts/topics/join-replay-record.mjs, replayed offline by joinReplay.test.mjs).
import { createHash } from "node:crypto";
import { buildJoinPrompt, readJoinAnswer, JOIN_PROMPT_VERSION } from "./joinCheck.mjs";

export { JOIN_PROMPT_VERSION };

/** The pass marks of spec §7.3 for the 24 hand-offs of 11 Dec. */
export const MARKS = Object.freeze({ maxWrongJoins: 1, minFoundShare: 0.5 });

/** A case-set topic key (`a07`) as a topic id of the shape the box makes, so the model copies an id of the real length and look. */
export const candidateId = (key) => `top_${createHash("sha1").update(`join-replay:${key}`).digest("hex").slice(0, 24)}`;

/**
 * The case set as the replay and the recorder use it: every candidate with its id, title and asked note (the floor shows the model all three), the label as ids.
 * @param {any} set
 * @returns {{ id: string, message: string, requestTitle: string|null, candidates: { id: string, title: string, asked: string }[], label: { answer: "join"|"new", ids: string[] }, borderline: boolean }[]}
 */
export function casesOf(set) {
  return set.cases.map((c) => {
    const topics = set.threads[c.thread].topics;
    return {
      id: c.id,
      message: c.message,
      requestTitle: c.requestTitle ?? null,
      candidates: c.candidates.map((k) => ({ id: candidateId(k), title: topics[k].title, asked: topics[k].asked })),
      label: { answer: c.label.answer, ids: (c.label.topics ?? []).map(candidateId) },
      borderline: c.borderline === true,
    };
  });
}

/** The prompt the floor would send for one case. */
export const promptOf = (c) => buildJoinPrompt({ message: c.message, requestTitle: c.requestTitle, candidates: c.candidates });

/** Identifies a prompt: a recorded answer is only valid for the prompt it answered. */
export const promptHash = (prompt) => createHash("sha256").update(prompt).digest("hex").slice(0, 16);

/**
 * What the box would do with a recorded answer, judged against the label.
 *  found      — the label is a join and the answer is one of its topics
 *  missed     — the label is a join and the box would make a new topic (the model said new, the answer was unusable, or there was none)
 *  wrong-join — the box would join a topic the label does not accept (the label says new, or names other topics)
 *  right-new  — the label is new and the box would make a new topic
 * @param {ReturnType<typeof casesOf>[number]} c
 * @param {string|null|undefined} text  the model's raw answer
 */
export function judge(c, text) {
  const read = readJoinAnswer(text, c.candidates);
  const joined = read !== null && read !== "new" ? read : null;
  if (c.label.answer === "new") return { read, outcome: joined ? "wrong-join" : "right-new" };
  if (!joined) return { read, outcome: "missed" };
  return { read, outcome: c.label.ids.includes(joined) ? "found" : "wrong-join" };
}

/**
 * @param {ReturnType<typeof casesOf>} cases
 * @param {Record<string, string>} answers  raw answer text by case id
 * @param {{ strict?: boolean }} [o]  strict: leave the borderline cases out
 */
export function scoreReplay(cases, answers, { strict = false } = {}) {
  const rows = cases.filter((c) => !(strict && c.borderline)).map((c) => ({ id: c.id, label: c.label.answer, borderline: c.borderline, ...judge(c, answers[c.id]) }));
  const count = (o) => rows.filter((r) => r.outcome === o).length;
  const joinsLabelled = rows.filter((r) => r.label === "join").length;
  return { rows, cases: rows.length, wrongJoins: count("wrong-join"), joinsLabelled, joinsFound: count("found"), missed: count("missed"), rightNew: count("right-new") };
}

/** Both marks of spec §7.3. */
export function meetsMarks(score) {
  return score.wrongJoins <= MARKS.maxWrongJoins && score.joinsFound >= score.joinsLabelled * MARKS.minFoundShare;
}

/** One line for a person: what was scored and which marks hold. */
export function describeScore(score) {
  const wrong = score.rows.filter((r) => r.outcome === "wrong-join").map((r) => r.id);
  return `${score.cases} cases: ${score.wrongJoins} wrong joins (max ${MARKS.maxWrongJoins}${wrong.length ? `: ${wrong.join(", ")}` : ""}), ${score.joinsFound} of ${score.joinsLabelled} joins found (min ${Math.ceil(score.joinsLabelled * MARKS.minFoundShare)}), ${score.rightNew} of ${score.cases - score.joinsLabelled} new topics kept new`;
}
