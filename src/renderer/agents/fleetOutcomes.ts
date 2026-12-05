// ===== Fleet → one request outcome per project (docs/superpowers/specs/2026-12-05-fleet-layout-and-chat-cleanup.md §4) =====
//
// Pure: no DOM, no I/O. Turns the box's request rows into AT MOST ONE short, plain, evidence-backed sentence per project that has a block on
// the page. A request is never drawn as such: no title, quote, revision, state or list. What qualifies is fixed here so the page can't grow
// with the number of requests: only a project with a block, only recent evidence with a real timestamp, only text that is usable as plain
// prose and that the project's own summary doesn't already say; otherwise a fact the box recorded, otherwise nothing.

import type { Answer, Artifact, RequestRow } from "../requests/contracts";
import { unavailableArtifact } from "../requests/artifactState";
import { currentAnswer } from "../requests/readFence";

export type OutcomeLink = { row: RequestRow; answer: Answer; artifact: Artifact };
export type Outcome = { text: string; at: number; kind: "text" | "facts"; link: OutcomeLink | null };
/** What the project's own summary already says, for the duplicate check. */
export type SummaryTexts = { title?: string | null; short?: string | null; text?: string | null; details?: string[] | null };

const DAY_MS = 24 * 60 * 60_000;
/** The window Fleet already uses for "active": older evidence is history, not an outcome. */
export const OUTCOME_MAX_AGE_MS = 7 * DAY_MS;
/** A clock that is a little ahead is fine; a time further ahead isn't evidence of anything. */
const FUTURE_SLACK_MS = 5 * 60_000;
export const OUTCOME_MAX_CHARS = 240;
const OVERLAP = 0.7;

// ---- plain text or not ----

const MARKDOWN: RegExp[] = [
  /^\s{0,3}#{1,6}\s/m, // heading
  /^\s*(?:[-*+]|\d+[.)])\s+\S/m, // list item
  /```|~~~/, // fence
  /`[^`\n]+`/, // inline code
  /(?:\*\*|__)\S/, // bold
  /\[[^\]\n]+\]\([^)\n]*\)/, // link
  /^\s*>\s?\S/m, // block quote
  /^\s*\|.*\|\s*$/m, // table row
  /(?<!\w)[*_][^\s*_][^*_\n]*[*_](?!\w)/, // emphasis (not snake_case, not a lone star)
];
/** Words that mean the text is about the machinery (a retry, an error), not about what was achieved. */
const CHATTER = /\b(?:retry(?:ing|ied|ies)?|try again|couldn['’]t confirm|START_UNKNOWN|OPERATION_PENDING|failed to|unable to|exception)\b|\berror:|stack trace/i;

export const isRawMarkdown = (text: string): boolean => MARKDOWN.some((re) => re.test(text));

/** The first sentence of a one-paragraph plain finding, or null when the text is unusable as prose (see the module comment). */
export function plainSentence(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (trimmed === "" || /[\r\n]/.test(trimmed)) return null; // several lines are a report, not a sentence
  if (isRawMarkdown(trimmed) || CHATTER.test(trimmed)) return null;
  const first = trimmed.replace(/\s+/g, " ").split(/(?<=[.!?])\s+/)[0] ?? "";
  return first !== "" && first.length <= OUTCOME_MAX_CHARS ? first : null;
}

// ---- duplicates ----

const STOP = new Set(["a", "an", "the", "is", "are", "was", "were", "be", "been", "being", "to", "of", "and", "in", "on", "for", "with", "it", "its", "this", "that", "now", "has", "have", "had", "now", "so"]);
const normalised = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const wordsOf = (s: string): string[] => normalised(s).split(" ").filter((w) => w !== "" && !STOP.has(w));

/** True when `text` is contained in `ref`, or `OVERLAP` or more of its words are in it. Compared with one reference at a time. */
function sameAs(text: string, ref: string): boolean {
  const a = normalised(text);
  const b = normalised(ref);
  if (a === "" || b === "") return false;
  if (b.includes(a)) return true;
  const words = wordsOf(text);
  if (words.length < 3) return false;
  const known = new Set(wordsOf(ref));
  return words.filter((w) => known.has(w)).length / words.length >= OVERLAP;
}

const referencesOf = (s: SummaryTexts | null | undefined): string[] => [s?.title, s?.short, s?.text, ...(s?.details ?? [])].filter((t): t is string => typeof t === "string" && t.trim() !== "");

// ---- candidates ----

type Candidate = { text: string; at: number; kind: "text" | "facts"; link: OutcomeLink | null };

const finite = (n: unknown): number | null => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null);

function candidatesOf(row: RequestRow, now: number, canLink: (a: Artifact) => boolean): Candidate[] {
  const real = (at: number | null): at is number => at != null && at <= now + FUTURE_SLACK_MS && now - at <= OUTCOME_MAX_AGE_MS;
  const out: Candidate[] = [];
  const current = row.state === "answer_available" ? currentAnswer(row) : null; // the answer to the CURRENT revision of the ask, never an older one
  const answer = current && current.sources.length > 0 ? current : null;
  const answerAt = answer ? finite(answer.sources[0]?.sourceCompletedAt) ?? finite(answer.observedAt) : null;
  const available = answer ? answer.artifacts.filter((a) => unavailableArtifact(a, now) === null) : [];
  const linked = answer ? available.find((a) => canLink(a)) : undefined;
  const link: OutcomeLink | null = answer && linked ? { row, answer, artifact: linked } : null;

  const answerText = answer && real(answerAt) ? plainSentence(answer.finding) : null;
  if (answerText) out.push({ text: answerText, at: answerAt!, kind: "text", link });
  // The report is what is used when the answer has no usable sentence, never in place of one that has (a later report must not
  // replace the answer or hide its file link). It names no revision, so it is current only when no other revision can exist: a
  // request still at revision 1. After a revision the box can't say which one the newest report belongs to, and comparing its time
  // with anything would be a guess, so it is left out.
  const report = !answerText && row.requestRevision === 1 ? row.work?.latestReport : null;
  const reportAt = finite(report?.recordedAt);
  if (report && real(reportAt)) {
    const text = plainSentence(report.firstLine);
    if (text) out.push({ text, at: reportAt, kind: "text", link: null });
  }
  if (answer && real(answerAt) && available[0]) out.push({ text: `${(linked ?? available[0]).label} is ready.`, at: answerAt, kind: "facts", link });
  const version = row.work?.latestCodeVersion;
  const versionAt = finite(version?.recordedAt);
  if (version && real(versionAt)) out.push({ text: version.commitSha ? `A code version (${version.commitSha.slice(0, 7)}) was recorded.` : "A code version was recorded.", at: versionAt, kind: "facts", link: null });
  return out;
}

/**
 * At most one outcome per project in `summaries` (the projects that have a block; its value is what the project's summary already says).
 * Rows of any other scope are never read: the loop below is over the projects that have a block, so the page never makes a block from a request. A usable sentence beats a fact; the newest wins.
 */
export function selectProjectOutcomes({ rows, now, summaries, canLink }: { rows: ReadonlyArray<RequestRow>; now: number; summaries: ReadonlyMap<string, SummaryTexts | null>; canLink: (a: Artifact) => boolean }): Map<string, Outcome> {
  const bySlug = new Map<string, Candidate[]>();
  for (const row of rows) {
    const slug = row.request.projectSlug;
    const list = candidatesOf(row, now, canLink);
    if (list.length > 0) bySlug.set(slug, [...(bySlug.get(slug) ?? []), ...list]);
  }
  const result = new Map<string, Outcome>();
  for (const [slug, summary] of summaries) {
    const refs = referencesOf(summary);
    const ranked = [...(bySlug.get(slug) ?? [])].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "text" ? -1 : 1) || b.at - a.at);
    const pick = ranked.find((c) => !refs.some((ref) => sameAs(c.text, ref)));
    if (pick) result.set(slug, pick);
  }
  return result;
}

/** A stored summary as it may be drawn (null: not at all). Raw Markdown in its title, short text or text refuses it, and the page shows the factual line instead; a bullet that is Markdown is left out. */
export function usableSummary<T extends SummaryTexts>(summary: T | null | undefined): T | null {
  if (!summary) return null;
  if ([summary.title, summary.short, summary.text].some((t) => typeof t === "string" && isRawMarkdown(t))) return null;
  return summary.details ? { ...summary, details: summary.details.filter((b) => !isRawMarkdown(b)) } : summary;
}
