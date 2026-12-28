// ===== Auto-handoff — what a press does =====
//
// Context-free on purpose. Every function here either resolves with its effect
// done or REJECTS with wording the caller shows — nothing swallows an error
// (AGENTS.md "never stub a control").

import type { HandoffMode, HandoffRecord } from "../shared/api";
import { announceRecord, loadSession, patchSessionInfo, useHandoffStore } from "./handoffStore";
import { describeHandoffError } from "./handoff";

/**
 * Hand off with a suggestion's already-written text: the conversation continues in a fresh session. The panel switches
 * itself on the commit event (useHandoffPanel); a start the box answers as already committed is announced here.
 */
export async function startSuggestedHandoff(sessionId: string, id: string): Promise<void> {
  let started: HandoffRecord;
  try {
    const res = await window.api.handoffStart({ id, how: "clear", disposition: "send" });
    if (!res?.handoff) throw new Error("The box didn't return the handoff.");
    started = res.handoff;
  } catch (e) {
    // A start that lost a race: show what the record is now.
    if (/already_started/i.test(String((e as Error)?.message ?? e))) await loadSession(sessionId);
    throw new Error(describeHandoffError(e));
  }
  if (started.state === "committed") announceRecord(started);
  else await loadSession(sessionId);
}

/**
 * Take the row away: the existing dismiss call. `silence: false` only hides it (a failure doesn't turn later
 * suggestions off); a plain call also stops suggestions in this session.
 */
export async function dismissHandoff(sessionId: string, id: string, silence: boolean): Promise<void> {
  try {
    await window.api.handoffDismiss(silence ? { id } : { id, silence: false });
  } catch (e) {
    throw new Error(describeHandoffError(e));
  }
  await loadSession(sessionId);
}

/**
 * Set one session's handoff mode (never the box default). Optimistic: the
 * toggle shows `mode` at once and is rolled back if the box refuses.
 */
export async function setSessionHandoffMode(sessionId: string, mode: HandoffMode): Promise<void> {
  const prev = useHandoffStore.getState().sessions[sessionId]?.info;
  patchSessionInfo(sessionId, { mode, modeIsDefault: false });
  try {
    const res = await window.api.handoffSetMode({ sessionId, mode });
    patchSessionInfo(sessionId, { mode: res?.mode ?? mode, modeIsDefault: false });
  } catch (e) {
    patchSessionInfo(sessionId, { mode: prev?.mode, modeIsDefault: prev?.modeIsDefault });
    throw e;
  }
}

/** `/handoff [goal]` and the "Hand off" button. `start` (a box with `handoff-run-1`): hand off at once, no suggestion. */
export async function createHandoff(input: {
  sessionId: string;
  trigger: "user" | "button";
  goal?: string;
  start?: boolean;
}): Promise<void> {
  try {
    const goal = input.goal?.trim();
    const res = await window.api.handoffCreate({
      sessionId: input.sessionId,
      trigger: input.trigger,
      action: "suggest",
      ...(goal ? { goal } : {}),
      ...(input.start ? { start: true } : {}),
    });
    if (!res?.handoff) throw new Error("The box didn't return the handoff.");
  } catch (e) {
    throw new Error(describeHandoffError(e));
  }
}
