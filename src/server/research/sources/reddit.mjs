// reddit — searched through Brave Search scoped with `site:` (reddit.com blocks data-centre requests from this box, so Reddit is never read
// directly; see research/reach.mjs). Needs the box's BRAVE_SEARCH_API_KEY: without it the answer is `not-configured` and nothing is requested.
//
// A result's description and extra snippets only sometimes carry Reddit's own header line — `Posted by **u/x** in r/y · 23 points · 5 comments · March 7, 2025 …` —
// and when one does, votes and comment counts are read from it and returned as `engagement`, labelled `engagementAsOf: "crawl"`: they are the numbers
// on the day the search engine crawled the page, not today's. A result with no such line still comes back, without numbers (none are invented). Comment
// lines (`**u/x** · 3 points`) are never mistaken for the post's own count. Up to 1,500 characters of each result's text (title, address, description and
// extra snippets) are handed to the engine as `sourceText`, which stores them as a source of the calling session (a quote from it passes the library's check).
import { braveSearch } from "../reach.mjs";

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

/** `{ points, comments? }` from the post's header line in the result's text, or null when the text carries none. */
export function parseRedditEngagement(text) {
  const m = HEADER_RE.exec(String(text ?? ""));
  if (!m) return null;
  const points = count(m[1]);
  if (points === null) return null;
  const comments = count(m[2]);
  return { points, ...(comments !== null ? { comments } : {}) };
}

function shape({ text, ...result }) {
  const subreddit = (() => {
    try {
      return SUBREDDIT_RE.exec(new URL(result.url).pathname)?.[1] ?? null;
    } catch {
      return null;
    }
  })();
  const engagement = parseRedditEngagement(text);
  const head = [subreddit ? `r/${subreddit}` : null, result.date ?? null, engagement ? `${engagement.points} points${engagement.comments !== undefined ? `, ${engagement.comments} comments` : ""} (as of the search engine's crawl)` : null].filter(Boolean).join(" · ");
  return {
    ...result,
    ...(subreddit ? { subreddit } : {}),
    ...(engagement ? { engagement, engagementAsOf: "crawl" } : {}),
    sourceText: `${result.title ?? "(untitled)"}\n${result.url}\n${head}\n\n${String(text ?? "").slice(0, STORED_CHARS)}`,
  };
}

export function createReddit(kit) {
  return {
    id: "reddit",
    async search(query, { days } = {}) {
      const found = await braveSearch(kit, query, "reddit", { days });
      return { ...found, results: found.results.map(shape) };
    },
  };
}
