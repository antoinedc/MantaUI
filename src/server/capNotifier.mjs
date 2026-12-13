// Capability-job completion notification: bridges the queue's field naming
// to opencode's. capabilities.mjs calls notifySession({sessionID, text})
// (the queue's natural shape — matches the job shape it persists);
// the shared prompt-delivery engine expects camelCase `sessionId`. This
// module OWNS the field-name translation so there is exactly one definition
// (shared by /api/cap/:id/done and the startCapSweeper deps in index.mjs),
// and so the translation is unit-tested in isolation — a regression here
// would silently strand the completion turn on /session/undefined/prompt_async
// (the bug BET-184 review-return flagged).
//
// The actual send now routes through the shared defer-while-busy engine
// (src/server/promptDelivery.mjs) so a completion notice never aborts the
// user's in-flight turn (BET-375). The translation stays HERE — do not move
// it; a field-name typo elsewhere would silently drop the session id.
//
// Keep this file the ONLY place that translates sessionID → sessionId.

import * as oc from "./opencode.mjs";

// Default deliver: a direct passthrough to oc.sendPrompt. Used by the unit
// tests (which assert the field translation by capturing the HTTP request)
// and as a fallback when no shared engine is wired. Production wires the
// shared engine's `deliver` via the { deliver } dep.
function defaultDeliver(args) {
  return oc.sendPrompt(args);
}

/**
 * Bridge a capability job's terminal notification into an opencode
 * session prompt. Field-name translation: sessionID (caps) → sessionId
 * (delivery engine / opencode). Errors are propagated (caller is expected
 * to swallow + log).
 *
 * The delivery records who sent it: origin `plugin`, source reference = the capability job's id (`jobId`, when the caller has one).
 *
 * @param {{sessionID: string, text: string, jobId?: string}} args
 * @param {{deliver?: (args:{sessionId:string, text:string, origin:string, sourceRef?:string})=>Promise<unknown>}} [deps]
 * @returns {Promise<unknown>}
 */
export async function notifyCapSession({ sessionID, text, jobId }, { deliver = defaultDeliver } = {}) {
  // The job id is also the identity of this notification: a duplicate terminal callback is the same input, never a second one.
  const result = await deliver({ sessionId: sessionID, text, origin: "plugin", ...(jobId ? { sourceRef: jobId, eventKey: jobId } : {}) });
  // A delivery the receipt store did not take over is a failure the caller must keep owing, not a success.
  if (result?.rejected || result?.unavailable || result?.invalid || result?.conflict) {
    throw Object.assign(new Error("the notification was not taken over by the background store"), { code: result.code ?? "REFUSED" });
  }
  return result;
}
