// The length of a NEW item's title (work-modes polish, 2026-12-19). A title is what a row on the project page and in the rail says; the
// ones filed from a run's or a handoff's title were whole sentences (up to 120 characters). A title longer than the cap is cut at a word
// boundary and ends with "…"; the full text is kept at the end of the item's `why`. An existing title is never rewritten.

export const ITEM_TITLE_MAX = 70;

/** `{ title, cut }`: the title as stored (at most `max` characters, "…" included) and whether it was shortened. One line, trimmed. */
export function capTitle(text, max = ITEM_TITLE_MAX) {
  const full = String(text ?? "").replace(/\s+/g, " ").trim();
  if (full.length <= max) return { title: full, cut: false };
  const head = full.slice(0, max - 1);
  // the last whole word that fits: when the next character is a space the head already ends on a word boundary
  let words = /\s/.test(full[max - 1]) ? head : head.replace(/\s+\S*$/, "");
  words = words.replace(/[\s,;:.\-–—(]+$/, "");
  return { title: `${words || head}…`, cut: true };
}

/** The `why` of an item whose title was cut: the writer's own text, then the full title. */
export const whyWithFullTitle = (why, fullTitle) => `${why} (Full title: ${fullTitle})`;
