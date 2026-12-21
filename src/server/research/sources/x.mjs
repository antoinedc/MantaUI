// x — X posts found through Brave Search scoped with `site:` (see research/reach.mjs; needs the box's BRAVE_SEARCH_API_KEY, else `not-configured`), then
// enriched through the X post reader (research/fxtwitter.mjs): likes, reposts, replies, quotes, views and the post's date, `engagementAsOf: "live"`.
// No paid X API is used or read. Brave's X coverage is thin (it can fail to apply `site:`, said as `partial`), so the answer says what is missing.
//
// At most LOOKUPS_MAX posts are looked up per search, PARALLEL at a time; a failed lookup keeps the result without numbers and makes the answer
// `partial` with the reason. A window (`days`) goes to Brave as a date range AND is applied again AFTER the lookups, on the post's own full timestamp
// (the post reader's date is the precise one; a date with no time of day counts from the start of that day): a post with no date can't be placed in the
// window and is left out, said in the note. A window that leaves nothing of the posts the search returned is said to be a bounded sample, never an
// exhaustive empty window.
import { braveSearch } from "../reach.mjs";
import { fxLookup, statusParts } from "../fxtwitter.mjs";
import { APPLIED, windowStart } from "./util.mjs";

export const LOOKUPS_MAX = 8;
const PARALLEL = 4;

async function inParallel(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

export function createX(kit) {
  return {
    id: "x",
    async search(query, { days } = {}) {
      const found = await braveSearch(kit, query, "x", { days });
      const notes = found.note ? [found.note] : [];
      let results = found.results.map(({ text, ...result }) => result);

      const targets = results.map((result) => ({ result, parts: statusParts(result.url) })).filter((t) => t.parts);
      const lookups = targets.slice(0, LOOKUPS_MAX);
      const failures = [];
      const instants = new Map(); // result → the full timestamp of the post, in epoch ms (from the post reader)
      await inParallel(lookups, PARALLEL, async ({ result, parts }) => {
        try {
          const post = await fxLookup(kit.hop, parts, { deadlineAt: kit.deadline() });
          result.engagement = post.engagement;
          result.engagementAsOf = "live";
          if (post.handle) result.author = `@${post.handle}`;
          if (post.date) result.date = post.date;
          if (Number.isFinite(post.createdAt)) instants.set(result, post.createdAt);
        } catch (e) {
          failures.push(e);
        }
      });
      if (failures.length > 0) notes.push(`Counts and dates are missing for ${failures.length} of ${lookups.length} posts (the X post reader failed: ${failures[0].message})`);
      if (targets.length > lookups.length) notes.push(`Counts were looked up for the first ${LOOKUPS_MAX} posts only`);

      if (days) {
        const from = windowStart(kit.now(), days);
        const instantOf = (r) => instants.get(r) ?? (r.date ? Date.parse(r.date) : NaN);
        const sample = results.length;
        const undated = results.filter((r) => !Number.isFinite(instantOf(r))).length;
        results = results.filter((r) => instantOf(r) >= from);
        if (results.length === 0 && sample > undated) notes.push(`The last ${days} days were checked in the ${sample} post${sample === 1 ? "" : "s"} this search returned, and none is inside them; that doesn't show nothing was posted in the window, so try a more specific or more recent query`);
        if (undated > 0) notes.push(`${undated} post${undated === 1 ? "" : "s"} had no date, so ${undated === 1 ? "it" : "they"} could not be placed in the last ${days} days and ${undated === 1 ? "was" : "were"} left out`);
      }
      return { results, ...(days ? { applied: APPLIED.filtered } : {}), ...(notes.length > 0 ? { status: "partial", note: notes.join(". ") } : {}) };
    },
  };
}
