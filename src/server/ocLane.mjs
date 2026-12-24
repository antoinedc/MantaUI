// Which connection lane an opencode call uses (box saturation 2026-12-19, F3).
//
// opencode.mjs keeps TWO small keep-alive pools to opencode: the MAIN pool (lists, sweeps, every background read) and the INTERACTIVE
// lane (a person's send, a permission or question answer, Stop, the pending permission and question reads). A busy main pool makes
// every caller in it wait in one FIFO queue; the interactive lane never waits behind it, so a person's click is never queued behind a
// sweep or a list storm.
//
// The lane follows the CALL CHAIN, not the function: the rpc dispatcher runs the handlers of INTERACTIVE_CHANNELS inside
// `runInteractive`, and every opencode request made under it (the send's own session read, the admission layer's reads, the answer's
// form lookup) takes the interactive lane. A sweep that calls the same opencode function from outside stays on the main pool.
// One read that is not a click takes it too: the shared Needs-you read, which Home waits for (work/needsMemo.mjs `inPeopleLane`),
// limited to half the lane.

import { AsyncLocalStorage } from "node:async_hooks";

const lane = new AsyncLocalStorage();

/** The rpc channels that are one person's action on one session. Everything else an rpc does stays on the main pool. */
export const INTERACTIVE_CHANNELS = new Set([
  "opencode:prompt", // send
  "opencode:abort", // Stop
  "opencode:permissions",
  "opencode:questions",
  "opencode:permission-reply",
  "opencode:question-reply", // answer
  "opencode:question-reject",
]);

/**
 * Whether this call is a person's action. `opencode:permissions` / `opencode:questions` are also read by the app's own background sync
 * (every chat session at start-up); that passes `{ background: true }` as the second argument and stays on the main pool, so a
 * fan-out over hundreds of sessions can never fill the lane a click needs. Every other interactive channel is always a person's.
 */
export function isInteractiveCall(channel, args) {
  if (!INTERACTIVE_CHANNELS.has(channel)) return false;
  if (channel === "opencode:permissions" || channel === "opencode:questions") return !(args?.[1]?.background === true);
  return true;
}

/** Run `fn` with every opencode request it makes (however deep) on the interactive lane. Returns what `fn` returns. */
export function runInteractive(fn) {
  return lane.run("interactive", fn);
}

/** "interactive" inside `runInteractive`, otherwise "main". */
export function currentLane() {
  return lane.getStore() ?? "main";
}
