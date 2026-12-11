// titles.mjs — what may be a topic's title (consolidated work, spec §7.3 step 4). One shared list of placeholder titles, and the
// fallbacks when a better one is missing. Pure.

/** Titles OpenCode, Manta or a model left behind that say nothing about the conversation. Compared lowercase, trimmed, without a trailing full stop. */
export const PLACEHOLDER_TITLES = Object.freeze(["new session", "i'm ready to generate thread titles", "session", "manta", "untitled", "untitled task", "new chat", "chat", "conversation", "tracker", "manta-oneshot"]);
const TITLE_MAX = 80;
// OpenCode's own default names: "New session - 2026-12-10T08:00:00.000Z", "Child session - …"
const DEFAULT_NAME = /^(new|child) session\b/i;
// A bare slug (a job's branch-style name): lowercase words joined by hyphens, no spaces.
const SLUG_ONLY = /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/;

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** Is this title one that must never label a topic. */
export function isPlaceholderTitle(title) {
  const t = oneLine(title).replace(/[.!]+$/, "").toLowerCase();
  if (t === "") return true;
  return PLACEHOLDER_TITLES.includes(t) || DEFAULT_NAME.test(t) || SLUG_ONLY.test(t);
}

/** Cut to the title limit on a word boundary, with an ellipsis only when something was cut. */
export function clipTitle(text, max = TITLE_MAX) {
  const t = oneLine(text);
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const at = cut.lastIndexOf(" ");
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

/** The first sentence of a message, at most `max` characters. */
export function firstSentence(text, max = TITLE_MAX) {
  const t = oneLine(text);
  const m = /^(.+?[.!?])(?:\s|$)/.exec(t);
  return clipTitle(m ? m[1] : t, max);
}

/**
 * The title a topic gets: the first candidate that is not a placeholder. `candidates` are given best first, each `{ text, source }`;
 * the last resort is the first human message's first sentence, then a plain word. Returns `{ title, source }`.
 */
export function chooseTitle(candidates, firstHumanText) {
  for (const c of candidates ?? []) {
    const t = clipTitle(c?.text);
    if (!isPlaceholderTitle(t)) return { title: t, source: c.source };
  }
  const first = firstSentence(firstHumanText);
  if (!isPlaceholderTitle(first)) return { title: first, source: "migration" };
  return { title: "Earlier conversation", source: "migration" };
}
