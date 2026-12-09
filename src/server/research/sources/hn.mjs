// hn — Hacker News stories through the Algolia API (keyless). A window is `numericFilters=created_at_i>…`.
import { APPLIED, isoDay, windowStart } from "./util.mjs";

export function createHn(kit) {
  return {
    id: "hn",
    async search(query, { days } = {}) {
      const window = days ? `&numericFilters=${encodeURIComponent(`created_at_i>${Math.floor(windowStart(kit.now(), days) / 1000)}`)}` : "";
      const json = kit.parseJson(await kit.getJson(`https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=10${window}`), "Hacker News");
      return {
        ...(days ? { applied: APPLIED.provider } : {}),
        results: (Array.isArray(json.hits) ? json.hits : []).slice(0, 10).map((h) => ({
          title: h.title ?? null,
          url: h.url ?? null,
          points: h.points ?? 0,
          comments: h.num_comments ?? 0,
          item: `https://news.ycombinator.com/item?id=${h.objectID}`,
          ...(isoDay(h.created_at) ? { date: isoDay(h.created_at) } : {}),
        })),
      };
    },
  };
}
