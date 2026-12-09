// x — X posts found through Exa's free hosted search scoped with `site:` (see research/reach.mjs), then enriched through the X post reader
// (research/fxtwitter.mjs): likes, reposts, replies, quotes, views and the post's date, `engagementAsOf: "live"`. Free routes only; there is no
// paid X API path. Exa's X coverage is thin (it often can't apply `site:`, said as `partial`), so the answer says what is missing.
//
// At most LOOKUPS_MAX posts are looked up per search, PARALLEL at a time; a failed lookup keeps the result without numbers and makes the answer
// `partial` with the reason. A window (`days`) is applied AFTER the lookups, on the post's own date (Exa dates few X results): a post with no
// date can't be placed in the window and is left out, said in the note.
import { exaSearch } from "../reach.mjs";
import { fxLookup, statusParts } from "../fxtwitter.mjs";
import { APPLIED, windowStart, ymd } from "./util.mjs";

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
      const found = await exaSearch(kit.hop, query, "x", { deadlineAt: kit.deadline(), now: kit.now });
      const notes = found.note ? [found.note] : [];
      let results = found.results.map(({ author, text, ...result }) => result);

      const targets = results.map((result) => ({ result, parts: statusParts(result.url) })).filter((t) => t.parts);
      const lookups = targets.slice(0, LOOKUPS_MAX);
      const failures = [];
      await inParallel(lookups, PARALLEL, async ({ result, parts }) => {
        try {
          const post = await fxLookup(kit.hop, parts, { deadlineAt: kit.deadline() });
          result.engagement = post.engagement;
          result.engagementAsOf = "live";
          if (post.handle) result.author = `@${post.handle}`;
          if (post.date) result.date = post.date;
        } catch (e) {
          failures.push(e);
        }
      });
      if (failures.length > 0) notes.push(`Counts and dates are missing for ${failures.length} of ${lookups.length} posts (the X post reader failed: ${failures[0].message})`);
      if (targets.length > lookups.length) notes.push(`Counts were looked up for the first ${LOOKUPS_MAX} posts only`);

      if (days) {
        const from = ymd(windowStart(kit.now(), days));
        const undated = results.filter((r) => !r.date).length;
        results = results.filter((r) => r.date && r.date >= from);
        if (undated > 0) notes.push(`${undated} post${undated === 1 ? "" : "s"} had no date, so ${undated === 1 ? "it" : "they"} could not be placed in the last ${days} days and ${undated === 1 ? "was" : "were"} left out`);
      }
      return { results, ...(days ? { applied: APPLIED.filtered } : {}), ...(notes.length > 0 ? { status: "partial", note: notes.join(". ") } : {}) };
    },
  };
}
