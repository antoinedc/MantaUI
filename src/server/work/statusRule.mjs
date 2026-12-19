// A project's status (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §4, round 6): computed from counts, no model, the first row that matches wins.
// Pure: the counts come from `statusReads.mjs`. The `rule` table is what the status pill shows when it is clicked (each row with this project's own counts).

export const STATES = Object.freeze(["needs-you", "failed", "blocked", "on-track", "quiet"]);

/**
 * @param {{ needs: number, failed: number, running: number, queued: number, waiting: number, limits: number, launchable: number }} c
 *   needs: Needs-you entries of the project · failed: runs that ended `failed` in the last 24 h and that nothing has picked up · running / queued: the
 *   project's runs (queued = waiting for a box slot) · waiting: tracker rows waiting on something (`tracker_wait`) · limits: of them, waiting on a plan limit
 *   (`tracker_limit`) · launchable: tracker rows waiting to launch with no wait or limit row
 * @returns {{ state: string, rule: Array<{ state: string, matched: boolean, counts: Record<string, number> }> }}
 */
export function statusOf(c) {
  const matched = {
    "needs-you": c.needs > 0,
    failed: c.failed > 0,
    blocked: c.running === 0 && (c.waiting > 0 || c.limits > 0 || c.queued > 0),
    "on-track": c.running > 0 || c.launchable > 0,
  };
  matched.quiet = !STATES.slice(0, 4).some((s) => matched[s]);
  const counts = {
    "needs-you": { needs: c.needs },
    failed: { failed: c.failed },
    blocked: { running: c.running, queued: c.queued, waiting: c.waiting, limits: c.limits },
    "on-track": { running: c.running, launchable: c.launchable },
    quiet: {},
  };
  const rule = STATES.map((state) => ({ state, matched: matched[state], counts: counts[state] }));
  return { state: rule.find((r) => r.matched).state, rule };
}
