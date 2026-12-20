// Prices and the carry function of the runtime token audit, shared by runtime-report.mjs (§6, §6b) and shellCapEvents.mjs. Pure.
// Prices: Anthropic list prices per MTok [input, cache read, 5-minute write, output], checked 2026-12-10 against the store's own per-request
// cost (least squares, exact). A 1-hour write is 2x input (1.6x the 5-minute write).
export const PRICES = {
  "claude-opus-5-5": [4, 0.2, 5, 20], "claude-opus-4-8": [5, 0.5, 6.25, 25], "claude-sonnet-5-5": [2, 0.1, 2.5, 10],
  "claude-fable-5-2": [8, 0.2, 10, 40], "claude-haiku-5-5": [0.5, 0.05, 0.625, 2.5],
};

/**
 * The carry cost of injected text: written once into the cache by the next request, then read by every later request of the session until its
 * next compaction (tokens = chars / 4). `anthReqs`: Anthropic model requests `{ s, seq, model }` of a known price; `compactions`: `{ s, seq }`.
 * Returns `carry(session, seq, chars)` in $: the cost of text that arrived in message `seq` of `session`.
 */
export function makeCarry(anthReqs, compactions) {
  const byS = {};
  for (const r of anthReqs) (byS[r.s] ??= []).push(r);
  const compBy = {};
  for (const c of compactions) (compBy[c.s] ??= []).push(c.seq);
  return function carry(s, seq, chars) {
    const cut = Math.min(...(compBy[s] || []).filter((x) => x > seq), Infinity);
    const tok = chars / 4;
    let usd = 0, firstHit = true;
    for (const r of byS[s] || []) {
      if (r.seq <= seq || r.seq >= cut) continue;
      const p = PRICES[r.model];
      usd += (tok * (firstHit ? p[2] : p[1])) / 1e6;
      firstHit = false;
    }
    return usd;
  };
}
