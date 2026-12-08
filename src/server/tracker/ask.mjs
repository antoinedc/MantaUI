// The tracker's model call: the sorter's and the chaser's one budgeted call per project (spec 2026-12-07-work-item-tracker; design
// docs/reviews/2026-12-08-fix-design-tracker-structured-answer.md). The reply is a JSON list in text; `kind` ("sort" | "chase") says which
// entry format it must follow, and a reply the parser can't read is handed back to the runner as a failed check, which asks once more on its
// next tier at once (the runner's own cascade) instead of the item waiting for the next pass.
import { askThroughRunner } from "../checkupSummaries.mjs";
import { parseBatchReply } from "./batch.mjs";

/** @param {Function} runner  the budgeted knowledge runner @returns {(prompt: string, opts?: {kind?: "sort"|"chase"}) => Promise<object>} */
export function makeTrackerAsk(runner) {
  return (prompt, { kind } = {}) => askThroughRunner(runner, {
    workType: "tracker-triage",
    ...(kind ? { validate: (result) => parseBatchReply(kind, result?.text).ok } : {}),
  })(prompt);
}
