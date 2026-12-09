// arxiv — papers through export.arxiv.org (keyless; one request every 3 s, box-wide).
import { XMLParser } from "fast-xml-parser";
import { collapse } from "./util.mjs";

export function createArxiv(kit) {
  const run = kit.makeThrottle({ limit: 1, interval: 3000, strict: true })((fn) => fn());
  return {
    id: "arxiv",
    async search(query) {
      const xml = await kit.throttled(run, "arXiv allows one request every 3 seconds; try again in a moment, or use the built-in websearch with site:arxiv.org", () =>
        kit.getJson(`https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&start=0&max_results=8&sortBy=relevance`),
      );
      const doc = new XMLParser({ ignoreAttributes: true, parseTagValue: false, isArray: (name) => name === "entry" || name === "author" }).parse(xml);
      return {
        results: (doc?.feed?.entry ?? []).map((e) => ({
          title: collapse(e.title),
          authors: (e.author ?? []).map((a) => collapse(a?.name)).filter(Boolean).slice(0, 4),
          date: String(e.published ?? "").slice(0, 10),
          url: String(e.id ?? "").replace(/^http:/, "https:"),
          summary: collapse(e.summary).slice(0, 300),
        })),
      };
    },
  };
}
