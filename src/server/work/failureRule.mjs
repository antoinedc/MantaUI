// When a failed run still counts as a failure (round 6 §1, `docs/superpowers/specs/2026-12-18-work-modes-backend.md` §4): the ONE predicate behind the project's failed state and
// `failedOpen` (`statusReads.mjs`) and behind the actions the feed offers on a failed row or task (`feed.mjs`: Run again, Drop). Written once so the status and the buttons can never
// disagree about which failures stand.
//
// A run (alias `r`) stands when it ended `failed` since `?` (the 24-hour window the caller passes) and nothing picked it up: its item is open or active (or it has none), no newer run of the
// item exists (of any status: a run going, queued or done, or a failure of its own that then counts by itself), nothing holds the item (that is a question for the person, in Needs you) and no
// row of the item waits to launch or is claimed.
/** How far back a failure still counts (and still offers its actions). */
export const FAILED_WINDOW_MS = 24 * 3_600_000;

export const STANDING_FAILURE = `r.status='failed' AND r.ended_at IS NOT NULL AND r.ended_at>=?
      AND (r.item_id IS NULL OR EXISTS (SELECT 1 FROM item c WHERE c.id=r.item_id AND c.state_category IN ('open','active')))
      AND NOT EXISTS (SELECT 1 FROM item_run n WHERE n.item_id=r.item_id AND n.created_at>r.ended_at)
      AND NOT EXISTS (SELECT 1 FROM item i WHERE i.id=r.item_id AND i.held IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM dispatch d WHERE d.item_id=r.item_id AND d.state IN ('waiting','claimed'))`;
