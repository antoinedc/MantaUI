// stackoverflow — the Stack Exchange API, keyless (300 requests a day per address): stops for the day when `quota_remaining` hits 0 and
// honours `backoff`.
import { ResearchError } from "../transport.mjs";
import { APPLIED, collapse, htmlText, windowStart } from "./util.mjs";

const SE_API = "https://api.stackexchange.com/2.3/search/advanced";
const SE_DAILY = "Stack Overflow's free daily limit was reached; use websearch with site:stackoverflow.com";

export function createStackOverflow(kit) {
  const se = { exhaustedUntil: 0, backoffUntil: 0 };
  const nextUtcMidnight = () => {
    const d = new Date(kit.now());
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  };
  const pause = (ms) => new ResearchError(`Stack Overflow asked for a pause; try again in ${Math.max(1, Math.ceil(ms / 1000))} seconds, or use websearch with site:stackoverflow.com`, "rate-limited");

  return {
    id: "stackoverflow",
    async search(query, { days } = {}) {
      if (se.exhaustedUntil > kit.now()) throw new ResearchError(SE_DAILY, "rate-limited");
      if (se.backoffUntil > kit.now()) throw pause(se.backoffUntil - kit.now());
      const res = await kit.getResponse(`${SE_API}?order=desc&sort=relevance&q=${encodeURIComponent(query)}&site=stackoverflow&pagesize=8${days ? `&fromdate=${Math.floor(windowStart(kit.now(), days) / 1000)}` : ""}`);
      const json = (() => {
        try {
          return JSON.parse(res.body.toString("utf-8"));
        } catch {
          return null;
        }
      })();
      if (Number.isFinite(json?.backoff) && json.backoff > 0) se.backoffUntil = kit.now() + json.backoff * 1000;
      if (json?.quota_remaining === 0) se.exhaustedUntil = nextUtcMidnight();
      if (res.status === 400 && json?.error_name === "throttle_violation") {
        se.backoffUntil = Math.max(se.backoffUntil, kit.now() + 60_000);
        throw pause(se.backoffUntil - kit.now());
      }
      if (res.status !== 200) throw kit.httpError(`Stack Overflow answered with status ${res.status}`, res);
      if (!json || !Array.isArray(json.items)) throw new ResearchError("Stack Overflow's answer wasn't understood", "failed");
      return {
        ...(days ? { applied: APPLIED.provider } : {}),
        results: json.items.slice(0, 8).map((q) => ({
          title: collapse(htmlText(String(q.title ?? ""))).slice(0, 300),
          url: q.link ?? null,
          score: q.score ?? 0,
          answers: q.answer_count ?? 0,
          accepted: q.accepted_answer_id != null,
          date: Number.isFinite(q.creation_date) ? new Date(q.creation_date * 1000).toISOString().slice(0, 10) : "",
          tags: Array.isArray(q.tags) ? q.tags.slice(0, 6).map(String) : [],
        })),
      };
    },
  };
}
