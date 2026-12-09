// reddit — searched through Exa's free hosted search scoped with `site:` (reddit.com blocks data-centre requests from this box, so Reddit
// is never read directly; see research/reach.mjs).
//
// Exa's text for a post often carries Reddit's own header line — `Posted by **u/x** in r/y · 23 points · 5 comments · March 7, 2025 …` — and
// the top comments. Votes and comment counts are read from that line and returned as `engagement`, labelled `engagementAsOf: "crawl"`: they are
// the numbers on the day Exa crawled the page, not today's. A result with no such line still comes back, without numbers. Comment lines
// (`**u/x** · 3 points`) are never mistaken for the post's own count. Up to 1,500 characters of each result's text (post + top comments) are
// handed to the engine as `sourceText`, which stores them as a source of the calling session (a quote from it passes the library's check).
import { exaSearch } from "../reach.mjs";

const STORED_CHARS = 1500;
const HEADER_RE = /Posted by \**u\/[A-Za-z0-9_-]+\** in r\/[A-Za-z0-9_]+ · ([\d.,]+[kKmM]?) points?(?: · ([\d.,]+[kKmM]?) comments?)?/;
const SUBREDDIT_RE = /^\/r\/([A-Za-z0-9_]+)\//;

const count = (raw) => {
  const m = /^([\d.,]+)([kKmM]?)$/.exec(String(raw ?? "").trim());
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] ?? 1));
};

/** `{ points, comments? }` from the post's header line in Exa's text, or null when the text carries none. */
export function parseRedditEngagement(text) {
  const m = HEADER_RE.exec(String(text ?? ""));
  if (!m) return null;
  const points = count(m[1]);
  if (points === null) return null;
  const comments = count(m[2]);
  return { points, ...(comments !== null ? { comments } : {}) };
}

function shape({ author, text, ...result }) {
  const subreddit = (() => {
    try {
      return SUBREDDIT_RE.exec(new URL(result.url).pathname)?.[1] ?? null;
    } catch {
      return null;
    }
  })();
  const engagement = parseRedditEngagement(text);
  const by = typeof author === "string" && author.startsWith("u/") ? author : null;
  const head = [subreddit ? `r/${subreddit}` : null, by, result.date ?? null, engagement ? `${engagement.points} points${engagement.comments !== undefined ? `, ${engagement.comments} comments` : ""} (as of Exa's crawl)` : null].filter(Boolean).join(" · ");
  return {
    ...result,
    ...(subreddit ? { subreddit } : {}),
    ...(by ? { author: by } : {}),
    ...(engagement ? { engagement, engagementAsOf: "crawl" } : {}),
    sourceText: `${result.title ?? "(untitled)"}\n${result.url}\n${head}\n\n${String(text ?? "").slice(0, STORED_CHARS)}`,
  };
}

export function createReddit(kit) {
  return {
    id: "reddit",
    async search(query, { days } = {}) {
      const found = await exaSearch(kit.hop, query, "reddit", { deadlineAt: kit.deadline(), days, now: kit.now });
      return { ...found, results: found.results.map(shape) };
    },
  };
}
