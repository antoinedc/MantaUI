// hn — Hacker News stories through the Algolia API (keyless).
export function createHn(kit) {
  return {
    id: "hn",
    async search(query) {
      const json = kit.parseJson(await kit.getJson(`https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=10`), "Hacker News");
      return {
        results: (Array.isArray(json.hits) ? json.hits : []).slice(0, 10).map((h) => ({
          title: h.title ?? null,
          url: h.url ?? null,
          points: h.points ?? 0,
          comments: h.num_comments ?? 0,
          item: `https://news.ycombinator.com/item?id=${h.objectID}`,
        })),
      };
    },
  };
}
