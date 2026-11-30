// The evaluation's summary step: the production path from a prompt to the stored answer — the model call (injected), `parseAnswer`, the mechanics
// checks and the trimming (`finishTitle` / `finishShort` / `finishBullets` / `validatePhrase`), exactly as `createProjectSummaries` applies them —
// plus the CODE checks of the spec (§9): it parses, the limits hold after trimming, no mechanics (file names, addresses, code, branches) slipped
// through, and every running task has a valid phrase. Pure over `generate`, so it is unit-tested with a fake model.

import {
  BULLETS_MAX,
  BULLET_MAX_CHARS,
  SHORT_MAX_CHARS,
  SHORT_MAX_SENTENCES,
  TITLE_MAX_CHARS,
  finishBullets,
  finishShort,
  finishTitle,
  parseAnswer,
  validatePhrase,
} from "../../src/server/projectSummaries.mjs";

const sentenceSegmenter = new Intl.Segmenter("en", { granularity: "sentence" });
const sentencesIn = (text) => [...sentenceSegmenter.segment(text)].map((s) => s.segment.trim()).filter(Boolean).length;

/**
 * @param {object} a
 * @param {string} a.prompt
 * @param {(instruction: string) => Promise<string>} a.generate THROWS on a refusal (like the box's `generateTextStrict`)
 * @param {number} [a.runningTasks] how many running rows the prompt listed (T1…Tn): each needs a phrase
 * @returns {Promise<{answer: null|{title: string, short: string, details: string[], phrases: Record<string, string>}, raw: string, error: string|null, errored?: true, codeChecks: Array<{id: string, ok: boolean, detail?: string}>}>}
 */
export async function summarize({ prompt, generate, runningTasks = 0 }) {
  let raw = "";
  try {
    raw = await generate(prompt);
  } catch (e) {
    // a call that still fails after its retries is not an answer: the RUN is errored and is left out of the counts
    return { answer: null, raw: "", errored: true, error: `the model call failed: ${String(e?.message ?? e).slice(0, 200)}`, codeChecks: failedChecks("the model call failed") };
  }
  const parsed = raw ? parseAnswer(raw) : null;
  if (!parsed) return { answer: null, raw, error: raw ? "not json" : "the model returned nothing", codeChecks: failedChecks(raw ? "not json" : "empty answer") };
  const title = finishTitle(parsed.title);
  const short = title.ok ? finishShort(parsed.summary) : title;
  const sent = Array.isArray(parsed.details) ? parsed.details.filter((b) => typeof b === "string" && b.trim() !== "") : [];
  const details = finishBullets(parsed.details);
  const phrases = {};
  const phraseProblems = [];
  for (let n = 1; n <= runningTasks; n++) {
    const v = validatePhrase(parsed.phrases?.[`T${n}`]);
    if (v.ok) phrases[`T${n}`] = v.text;
    else phraseProblems.push(`T${n}: ${v.reason}`);
  }
  const mechanics = [!title.ok ? title.reason : null, title.ok && !short.ok ? short.reason : null, details.length < sent.length ? `${sent.length - details.length} bullet(s) with mechanics` : null].filter(Boolean);
  const answer = title.ok && short.ok ? { title: title.text, short: short.text, details, phrases } : null;
  const limits =
    answer != null &&
    answer.title.length <= TITLE_MAX_CHARS &&
    answer.short.length <= SHORT_MAX_CHARS &&
    sentencesIn(answer.short) <= SHORT_MAX_SENTENCES &&
    answer.details.length <= BULLETS_MAX &&
    answer.details.every((b) => b.length <= BULLET_MAX_CHARS);
  const codeChecks = [
    { id: "parses", ok: true },
    { id: "limits", ok: limits },
    { id: "no-mechanics", ok: mechanics.length === 0, ...(mechanics.length > 0 ? { detail: mechanics.join("; ") } : {}) },
    { id: "phrases", ok: phraseProblems.length === 0, ...(phraseProblems.length > 0 ? { detail: phraseProblems.join("; ") } : {}) },
  ];
  return { answer, raw, error: answer ? null : mechanics[0] ?? "no usable answer", codeChecks };
}

function failedChecks(detail) {
  return [
    { id: "parses", ok: false, detail },
    { id: "limits", ok: false, detail },
    { id: "no-mechanics", ok: false, detail },
    { id: "phrases", ok: false, detail },
  ];
}
