// The words of a project's status (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §4.2 and §7). The box returns FACTS (`work:home`, `work:counts`);
// the sentence is built here, on the client, so times follow the system locale (round 7b) and no model is ever asked. Pure, no DOM, no I/O.
// The iOS app ports this function; `workWords.fixture.json` (input → expected output) is shared by both and pins the port.
//
// The order is fixed (round 6 §1): how the work is going, what runs and what finished since the last look, what waits and until when, then what is next.

/** @typedef {{ kind: "plan" | "budget" | "slots" | "other", provider?: string, count: number, until?: number, reason?: string }} WorkWait */ // "other": the box couldn't start them, with the box's own sentence as `reason`
/** @typedef {{ running: number, queued: number, launchable?: number, finishedSinceLook: number, needs: number, ready: number, failedOpen: number, waits: WorkWait[], nextUp: { itemId: string, number: number, title: string } | null }} SentenceFacts */

const tasks = (n) => `${n} ${n === 1 ? "task" : "tasks"}`;
const areIs = (n) => (n === 1 ? "is" : "are");

/** A time as the system locale writes it ("Mon 23:02" in en-GB); the box never sends words for times. */
export function defaultTimeFormat(ms, locale) {
  return new Intl.DateTimeFormat(locale, { weekday: "short", hour: "2-digit", minute: "2-digit" }).format(ms);
}

function waitText(w, fmt) {
  if (w.kind === "plan") return `${tasks(w.count)} ${areIs(w.count)} waiting for the ${w.provider || "provider"} plan${w.until != null ? ` until ${fmt(w.until)}` : ""}`;
  if (w.kind === "budget") return `${tasks(w.count)} ${areIs(w.count)} waiting for the background budget`;
  return `${tasks(w.count)} ${areIs(w.count)} waiting for a free slot`;
}

/** A task the box couldn't start is a fault, not a wait: it says so, with the box's own reason, and no "nothing else is blocked" after it. */
const faultText = (w) => `${tasks(w.count)} couldn’t start${w.reason ? `: ${String(w.reason).replace(/[\s.]+$/, "")}` : ""}.`;

/**
 * The status sentence of a project (or of the whole box) from its facts.
 * @param {SentenceFacts} facts
 * @param {(ms: number) => string} [fmt] how a time is written (the client's locale)
 * @returns {string}
 */
export function statusSentence(facts, fmt = (ms) => defaultTimeFormat(ms)) {
  const { running = 0, queued = 0, launchable = 0, finishedSinceLook = 0, failedOpen = 0, waits: allWaits = [], nextUp = null } = facts ?? {};
  const waits = allWaits.filter((w) => w.kind !== "other");
  const faults = allWaits.filter((w) => w.kind === "other");
  const waiting = queued > 0 || allWaits.length > 0;
  const failed = `${tasks(failedOpen)} didn’t finish and nothing has picked ${failedOpen === 1 ? "it" : "them"} up`;
  const parts = [];
  if (failedOpen > 0) parts.push(running > 0 ? `Work is moving, but ${failed}.` : `${failed[0].toUpperCase()}${failed.slice(1)}.`);
  else if (running > 0) parts.push("Work is moving as planned.");
  else if (launchable > 0) parts.push("Work is about to start.");
  else parts.push(waiting || nextUp ? "Nothing is running." : "Nothing is running or waiting.");
  if (running > 0 && finishedSinceLook > 0) parts.push(`${tasks(running)} ${areIs(running)} running and ${finishedSinceLook} finished since you last looked.`);
  else if (running > 0) parts.push(`${tasks(running)} ${areIs(running)} running.`);
  else if (finishedSinceLook > 0) parts.push(`${tasks(finishedSinceLook)} finished since you last looked.`);
  if (launchable > 0) parts.push(running > 0 ? `${launchable} more ${launchable === 1 ? "task is" : "tasks are"} ready to start.` : `${tasks(launchable)} ${areIs(launchable)} ready to start.`);
  if (queued > 0) parts.push(`${tasks(queued)} ${areIs(queued)} queued for a free slot.`);
  if (waits.length > 0) parts.push(`${waits.map((w) => waitText(w, fmt)).join("; ")}${queued > 0 || faults.length > 0 ? "" : "; nothing else is blocked"}.`);
  for (const w of faults) parts.push(faultText(w));
  if (nextUp && allWaits.length === 0) parts.push(`Next up: #${nextUp.number} ${nextUp.title}.`);
  return parts.join(" ");
}
