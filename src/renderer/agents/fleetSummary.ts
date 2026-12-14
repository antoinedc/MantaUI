// ===== Fleet → the project summary the box wrote, as it may be drawn =====
//
// Pure: no DOM, no I/O. A stored summary is drawn only as plain prose: one whose title, short text or text is raw Markdown is refused, and the page
// shows the factual line instead. (The second paragraph that folded a request's outcome into a project block is gone — consolidated work, phase 1.)

/** The texts of a stored project summary (the box also sends `details` bullets; the page no longer draws them). */
export type SummaryTexts = { title?: string | null; short?: string | null; text?: string | null };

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

export const isRawMarkdown = (text: string): boolean => MARKDOWN.some((re) => re.test(text));

/** A stored summary as it may be drawn (null: not at all). Raw Markdown in its title, short text or text refuses it, and the page shows the factual line instead. */
export function usableSummary<T extends SummaryTexts>(summary: T | null | undefined): T | null {
  if (!summary) return null;
  if ([summary.title, summary.short, summary.text].some((t) => typeof t === "string" && isRawMarkdown(t))) return null;
  return summary;
}
