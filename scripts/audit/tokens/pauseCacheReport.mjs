// Did the 1-hour cache for background work after its first pause pay off? (spec docs/superpowers/specs/2026-12-20-job-cache-1h-after-first-pause.md, US-5)
// Pure: reads the plugin's request-fingerprint log lines (fingerprint-join.mjs `loadFingerprints`), no I/O. Counts only background sessions,
// told apart by the cache rule's own metadata test (`backgroundOf`), and says what period the log covers and what it could not classify.
// Same definitions as the spec's measurement script (…measure.py): a pause rewrite is a successful request 5-60 minutes after the same
// session's previous successful request that wrote more cache than it read.
// Weights (Anthropic's multipliers on the input price): 5-minute write 1.25, 1-hour write 2, read 0.1; a request's write is weighted by the
// lifetime the log recorded for it (`ttl` has "1h" = one hour, else the 5-minute default).

import { isConversationSession } from "../../../src/shared/cacheTtlPolicy.mjs";

const MIN = 60_000;
export const WRITE_5M = 1.25;
export const WRITE_1H = 2;
export const READ = 0.1;

/**
 * Is a session of the scan background work? By the cache rule's own test, so the report counts exactly what the rule acts on.
 * `record` is the scan's `{p, agent}` with its parsed metadata. No record (the session is not in the scan) → null: unknown.
 */
export function backgroundOf(record, metadata) {
  return record ? !isConversationSession({ parentID: record.p, agent: record.agent, metadata }) : null;
}

/**
 * @param {object[]} lines fingerprint lines ({t, sid, prov, ttl, out:{s,cr,cw}})
 * @param {{ isBackground?: (sid: string) => boolean|null }} [opts] which sessions are background work (default: all); null = unknown
 */
export function summarizePauseCache(lines, { isBackground = () => true } = {}) {
  const bySession = new Map();
  const unclassified = new Set();
  let http400 = 0, unclassifiedRequests = 0, firstAt = null, lastAt = null;
  for (const l of lines) {
    if (l?.prov !== "anthropic" || !l.out || typeof l.sid !== "string") continue;
    if (Number.isFinite(l.t)) {
      firstAt = Math.min(firstAt ?? l.t, l.t);
      lastAt = Math.max(lastAt ?? l.t, l.t);
    }
    const background = isBackground(l.sid);
    if (background === null && l.out.s === 200) {
      unclassifiedRequests++;
      unclassified.add(l.sid);
    }
    if (!background) continue;
    if (l.out.s === 400) http400++;
    if (l.out.s !== 200) continue;
    if (!bySession.has(l.sid)) bySession.set(l.sid, []);
    bySession.get(l.sid).push(l);
  }
  let requests = 0, pauseRewrites = 0, pauseRewriteTokens = 0, weightedCost = 0, switchedSessions = 0, rewritesDespiteOneHour = 0;
  for (const rs of bySession.values()) {
    rs.sort((a, b) => a.t - b.t);
    let switched = false;
    rs.forEach((r, i) => {
      requests++;
      const cw = r.out.cw ?? 0, cr = r.out.cr ?? 0;
      const oneHour = Array.isArray(r.ttl) && r.ttl.includes("1h");
      weightedCost += cw * (oneHour ? WRITE_1H : WRITE_5M) + cr * READ;
      if (i === 0) return;
      const prev = rs[i - 1];
      if (oneHour && !(Array.isArray(prev.ttl) && prev.ttl.includes("1h")) && !switched) { switched = true; switchedSessions++; }
      const gap = r.t - prev.t;
      if (gap > 5 * MIN && gap <= 60 * MIN && cw > cr) {
        pauseRewrites++;
        pauseRewriteTokens += cw;
        if (Array.isArray(prev.ttl) && prev.ttl.includes("1h")) rewritesDespiteOneHour++;
      }
    });
  }
  return {
    requests,
    sessions: bySession.size,
    pauseRewrites,
    pauseRewriteTokens,
    rewritesPer1000: requests ? (1000 * pauseRewrites) / requests : 0,
    weightedCost,
    weightedPerRequest: requests ? weightedCost / requests : 0,
    switchedSessions,
    rewritesDespiteOneHour,
    http400,
    firstAt,
    lastAt,
    unclassifiedRequests,
    unclassifiedSessions: unclassified.size,
  };
}

/** The report lines. */
export function renderPauseCacheReport(s) {
  const minute = (t) => new Date(t).toISOString().slice(0, 16);
  const coverage = [];
  if (s.firstAt !== null) coverage.push(`   log covers ${minute(s.firstAt)} to ${minute(s.lastAt)} UTC (Anthropic requests)`);
  if (s.unclassifiedRequests) coverage.push(`   ${s.unclassifiedRequests} successful requests in ${s.unclassifiedSessions} sessions are not in the scan and are left out (scan at least the days the log covers)`);
  if (s.requests === 0) return [...coverage, "   no background requests in the fingerprint log"];
  return [
    ...coverage,
    `   ${s.requests} successful background requests in ${s.sessions} sessions`,
    `   pause rewrites per 1,000 requests: ${s.rewritesPer1000.toFixed(1)} (${s.pauseRewrites} rewrites, ${s.pauseRewriteTokens} tokens written; baseline 21.3, target at most 10)`,
    `   weighted cache cost per request: ${s.weightedPerRequest.toFixed(1)} input-token equivalents (writes x1.25 for 5 minutes or x2 for 1 hour by the request's recorded lifetime, reads x0.1; baseline 23.2k, must not be higher)`,
    `   sessions switched to 1 hour: ${s.switchedSessions}`,
    `   requests that rewrote although the previous request was 1 hour: ${s.rewritesDespiteOneHour} (failure signal; any is worth a look)`,
    `   HTTP 400: ${s.http400} (guardrail: none new; 1 hour must not follow 5 minutes, at most 4 breakpoints)`,
  ];
}
