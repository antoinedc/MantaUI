// ===== Auto-handoff — what moves from one session to its successor =====
//
// Client-local state only: the box carries the conversation, and the composer
// stays where it is (the panel belongs to the conversation). The model/Auto/fast
// choice and the plan toggle are stored per session, so they are copied.

import type { ModelChoice } from "./chatShared";
import { readPlanSaved, writePlanSaved } from "./chatShared";
import { readSessionAuto, sessionBoxSelection, setSessionChoice } from "./modelPrefs";

const prefsCopiedKey = (sessionId: string) => `manta:handoff:prefs-copied:${sessionId}`;

function store(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

/** The session's current model choice (Auto included) as this client holds it. */
export function snapshotSessionChoice(sessionId: string): ModelChoice {
  if (readSessionAuto(sessionId)) return { kind: "auto" };
  const model = sessionBoxSelection(sessionId);
  return model ? { kind: "model", model } : { kind: "server-default" };
}

/**
 * Copy this client's per-session preferences predecessor → successor: the model
 * choice (incl. Auto and the fast/effort variant it carries) and the saved plan
 * toggle. `choice` is the live picker state when the caller has it (fresher than
 * the cached mirror). A server-default choice writes nothing — there is nothing
 * to carry, and a write would only delete a record that is not there.
 */
export function copySessionPrefs(predecessorId: string, successorId: string, choice?: ModelChoice): void {
  const c = choice ?? snapshotSessionChoice(predecessorId);
  if (c.kind !== "server-default") setSessionChoice(successorId, c);
  if (readPlanSaved(predecessorId)) writePlanSaved(successorId, true);
  try {
    store()?.setItem(prefsCopiedKey(successorId), "1");
  } catch {
    /* disabled storage */
  }
}

/**
 * The successor panel's mount-time reconcile (§6.4 "on load/reconnect"): a client
 * that learned of the commit while it was away still owes the successor its
 * predecessor's prefs. Once only, and never over a choice the successor already has.
 */
export function reconcileSessionPrefs(predecessorId: string, successorId: string): void {
  try {
    if (store()?.getItem(prefsCopiedKey(successorId))) return;
  } catch {
    return;
  }
  const hasChoice = readSessionAuto(successorId) || sessionBoxSelection(successorId) != null;
  if (hasChoice) {
    try {
      store()?.setItem(prefsCopiedKey(successorId), "1");
    } catch {
      /* disabled storage */
    }
    return;
  }
  copySessionPrefs(predecessorId, successorId);
}
