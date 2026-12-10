// arxiv — papers through export.arxiv.org (keyless; one request every 3 s, box-wide).
import { XMLParser } from "fast-xml-parser";
import { ResearchError } from "../transport.mjs";
import { isBlockPage } from "../status.mjs";
import { APPLIED, collapse, windowStart } from "./util.mjs";

// arXiv date range: YYYYMMDDHHMM
const stamp = (ms) => new Date(ms).toISOString().slice(0, 16).replace(/[-:T]/g, "");

export function createArxiv(kit) {
  const run = kit.makeThrottle({ limit: 1, interval: 3000, strict: true })((fn) => fn());
  return {
    id: "arxiv",
    async search(query, { days } = {}) {
      // a window is `submittedDate:[from TO to]`, newest first
      const url = days
        ? `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}${encodeURIComponent(` AND submittedDate:[${stamp(windowStart(kit.now(), days))} TO ${stamp(kit.now())}]`)}&start=0&max_results=8&sortBy=submittedDate&sortOrder=descending`
        : `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&start=0&max_results=8&sortBy=relevance`;
      const xml = await kit.throttled(run, "arXiv allows one request every 3 seconds; try again in a moment, or use the built-in websearch with site:arxiv.org", () => kit.getJson(url));
      const doc = new XMLParser({ ignoreAttributes: true, parseTagValue: false, isArray: (name) => name === "entry" || name === "author" }).parse(xml);
      // an answer that isn't an Atom feed (an HTML page, a block page) is not "no papers": only a feed without entries is
      if (!doc || typeof doc !== "object" || !Object.hasOwn(doc, "feed")) throw new ResearchError(isBlockPage(xml) ? "arXiv refused this request" : "arXiv's answer wasn't understood", isBlockPage(xml) ? "blocked" : "failed");
      return {
        ...(days ? { applied: APPLIED.provider } : {}),
        results: (doc.feed?.entry ?? []).map((e) => ({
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
