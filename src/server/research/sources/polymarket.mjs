// polymarket — prediction markets through Polymarket's public APIs (keyless): Gamma `/public-search` for active events and their markets,
// the Data API's `/v2/prices-history` for a price series (the CLOB `/prices-history` was retired and answers 410). What it gives: each market's question, outcomes with their current prices (a price is the market's
// probability), the one-day / one-week / one-month change when Polymarket reports it, volume and liquidity, the end date, and for the top
// HISTORY_MARKETS markets a summary of the price over `days` (default 30): first, last, lowest and highest price.
//
// `days` here is the history span, not a filter on the markets (a market has no "date" to place in a window); the answer says so. Only the
// query goes out, and token ids Polymarket itself returned. A failed history call keeps the market and makes the answer `partial`.
import { ResearchError } from "../transport.mjs";
import { APPLIED, isoDay, windowStart } from "./util.mjs";

const GAMMA = "https://gamma-api.polymarket.com/public-search";
const HISTORY_URL = "https://data-api.polymarket.com/v2/prices-history";
const RESULTS_MAX = 10;
const PER_EVENT = 3; // an event may list a dozen brackets of one question: the three busiest, so other events still show
const HISTORY_MARKETS = 3;
const HISTORY_DEFAULT_DAYS = 30;
const SLUG_RE = /^[A-Za-z0-9._-]{1,200}$/;
const TOKEN_RE = /^\d{1,100}$/;

// the history takes a named window (explicit start/end windows cap at 15 days); the bucket width is left to the server, which sizes it to the
// window (1d: 60s, 1w: 300s, 1m: 1800s, max: 12h); the series is clipped to `days` afterwards
const interval = (days) => (days <= 1 ? "1d" : days <= 7 ? "1w" : days <= 31 ? "1m" : "max");

const num = (v) => {
  const n = typeof v === "string" ? Number(v) : v;
  return Number.isFinite(n) ? n : undefined;
};
const jsonList = (v) => {
  try {
    const list = JSON.parse(v);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};

/** `[{ name, price }]` from a market's JSON-in-a-string `outcomes` and `outcomePrices`. */
export function parseOutcomes(market) {
  const names = jsonList(market?.outcomes);
  const prices = jsonList(market?.outcomePrices);
  return names.flatMap((name, i) => (typeof name === "string" && num(prices[i]) !== undefined ? [{ name, price: num(prices[i]) }] : []));
}

/** `{ from, to, min, max, days }` of a price history (`[{ timestamp, price }]`, epoch seconds) clipped to the last `days`, or null when it has no point. */
export function summariseHistory(history, days, nowMs) {
  const since = windowStart(nowMs, days) / 1000;
  const points = (Array.isArray(history) ? history : []).filter((h) => num(h?.timestamp) !== undefined && num(h?.price) !== undefined && h.timestamp >= since).sort((a, b) => a.timestamp - b.timestamp);
  if (points.length === 0) return null;
  const prices = points.map((h) => h.price);
  return { from: points[0].price, to: points.at(-1).price, min: Math.min(...prices), max: Math.max(...prices), days };
}

export function createPolymarket(kit) {
  async function history(tokenId, days) {
    const res = await kit.getResponse(`${HISTORY_URL}?token_id=${tokenId}&interval=${interval(days)}`);
    if (res.status !== 200) throw kit.httpError(`Polymarket's price history answered with status ${res.status}`, res);
    const json = kit.parseJson(res.body.toString("utf-8"), "Polymarket's price history");
    // a missing or malformed `data` is a failed lookup (the answer is then `partial`), not "no price points"; only `data: []` is empty
    if (!Array.isArray(json?.data)) throw new ResearchError("Polymarket's price history answer wasn't understood", "failed");
    return summariseHistory(json.data, days, kit.now());
  }

  return {
    id: "polymarket",
    async search(query, { days } = {}) {
      const span = days ?? HISTORY_DEFAULT_DAYS;
      const res = await kit.getResponse(`${GAMMA}?q=${encodeURIComponent(query)}&limit_per_type=10&events_status=active`);
      if (res.status !== 200) throw kit.httpError(`Polymarket answered with status ${res.status}`, res);
      const json = kit.parseJson(res.body.toString("utf-8"), "Polymarket");
      if (!Array.isArray(json?.events)) throw new ResearchError("Polymarket's answer wasn't understood", "failed");

      const results = [];
      for (const event of json.events) {
        if (typeof event?.slug !== "string" || !SLUG_RE.test(event.slug)) continue;
        const markets = (Array.isArray(event.markets) ? event.markets : [])
          .filter((m) => m && m.active !== false && m.closed !== true && typeof m.question === "string")
          .sort((a, b) => (num(b.volume24hr) ?? 0) - (num(a.volume24hr) ?? 0))
          .slice(0, PER_EVENT);
        for (const m of markets) {
          const change = {};
          for (const [key, field] of [["day", "oneDayPriceChange"], ["week", "oneWeekPriceChange"], ["month", "oneMonthPriceChange"]]) if (num(m[field]) !== undefined) change[key] = num(m[field]);
          const engagement = {};
          for (const [key, field] of [["volume24h", "volume24hr"], ["volume", "volumeNum"], ["liquidity", "liquidityNum"]]) if (num(m[field]) !== undefined) engagement[key] = num(m[field]);
          results.push({
            title: m.question,
            url: `https://polymarket.com/event/${event.slug}`,
            outcomes: parseOutcomes(m),
            change,
            ...(isoDay(m.endDate) ? { endDate: isoDay(m.endDate) } : {}),
            closed: false,
            engagement,
            engagementAsOf: "live",
            tokenId: jsonList(m.clobTokenIds).find((t) => typeof t === "string" && TOKEN_RE.test(t)) ?? null,
          });
        }
      }
      const top = results.slice(0, RESULTS_MAX);

      const failures = [];
      await Promise.all(top.slice(0, HISTORY_MARKETS).map(async (r) => {
        if (!r.tokenId) return;
        try {
          const summary = await history(r.tokenId, span);
          if (summary) r.history = summary;
        } catch (e) {
          failures.push(e);
        }
      }));
      for (const r of top) delete r.tokenId; // an internal handle, never part of the answer

      const notes = [`days is the price history span (default ${HISTORY_DEFAULT_DAYS}); markets are not filtered by date. Prices are probabilities (0.87 = 87%)`];
      if (failures.length > 0) notes.push(`Price history is missing for ${failures.length} of ${Math.min(top.length, HISTORY_MARKETS)} markets (${failures[0].message})`);
      return { results: top, ...(days ? { applied: APPLIED.none } : {}), ...(failures.length > 0 ? { status: "partial" } : {}), note: notes.join(". ") };
    },
  };
}
