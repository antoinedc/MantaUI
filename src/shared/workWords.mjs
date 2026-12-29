// The words of a project's status (spec docs/superpowers/specs/2026-12-18-work-modes-backend.md §4.2 and §7). The box returns FACTS (`work:home`, `work:counts`);
// the sentence is built here, on the client, so times follow the system locale (round 7b) and no model is ever asked. Pure, no DOM, no I/O.
// The iOS app ports this function; `workWords.fixture.json` (input → expected output) is shared by both and pins the port.
//
// The order is fixed (round 6 §1): how the work is going, what runs and what finished since the last look, and what waits and until when.

/** @typedef {{ kind: "plan" | "budget" | "slots" | "other", scope?: "project" | "box", provider?: string, count: number, until?: number, reason?: string }} WorkWait */ // `scope`: whose tasks `count` counts: one project's (`work:home` projects, `work:project`) or the box's (`work:home`'s box facts) // "other": the box couldn't start them, with the box's own sentence as `reason`
/** @typedef {{ running: number, queued: number, launchable?: number, finishedSinceLook: number, needs: number, ready: number, failedOpen: number, recovering?: number, waits: WorkWait[] }} SentenceFacts */

const tasks = (n) => `${n} ${n === 1 ? "task" : "tasks"}`;
const areIs = (n) => (n === 1 ? "is" : "are");

/** A time as the system locale writes it ("Mon 23:02" in en-GB); the box never sends words for times. */
export function defaultTimeFormat(ms, locale) {
  return new Intl.DateTimeFormat(locale, { weekday: "short", hour: "2-digit", minute: "2-digit" }).format(ms);
}

/** The one way a missing free slot is worded as a phrase, wherever it shows (a card, a Next row): never two variants ("queued" beside "waiting"). The sentence adds the verb. */
export const slotsText = (n) => `${tasks(n)} waiting for a free slot (the box is busy)`;

function waitText(w, fmt) {
  if (w.kind === "plan") return `${tasks(w.count)} ${areIs(w.count)} waiting for the ${w.provider || "provider"} plan${w.until != null ? ` until ${fmt(w.until)}` : ""}`;
  if (w.kind === "budget") return `${tasks(w.count)} ${areIs(w.count)} waiting for the background budget`;
  return `${tasks(w.count)} ${areIs(w.count)} waiting for a free slot (the box is busy)`;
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
  const { running = 0, queued = 0, launchable = 0, finishedSinceLook = 0, failedOpen = 0, waits: allWaits = [] } = facts ?? {};
  const waits = allWaits.filter((w) => w.kind !== "other");
  const faults = allWaits.filter((w) => w.kind === "other");
  const waiting = queued > 0 || allWaits.length > 0;
  const failed = `${tasks(failedOpen)} didn’t finish and nothing has picked ${failedOpen === 1 ? "it" : "them"} up`;
  const parts = [];
  if (failedOpen > 0) parts.push(running > 0 ? `Work is moving, but ${failed}.` : `${failed[0].toUpperCase()}${failed.slice(1)}.`);
  else if (running > 0) parts.push("Work is moving as planned.");
  else if (launchable > 0) parts.push("Work is about to start.");
  else parts.push(waiting ? "Nothing is running." : "Nothing is running or waiting.");
  if (running > 0 && finishedSinceLook > 0) parts.push(`${tasks(running)} ${areIs(running)} running and ${finishedSinceLook} finished since you last looked.`);
  else if (running > 0) parts.push(`${tasks(running)} ${areIs(running)} running.`);
  else if (finishedSinceLook > 0) parts.push(`${tasks(finishedSinceLook)} finished since you last looked.`);
  if (launchable > 0) parts.push(running > 0 ? `${launchable} more ${launchable === 1 ? "task is" : "tasks are"} ready to start.` : `${tasks(launchable)} ${areIs(launchable)} ready to start.`);
  // a task queued for a slot and a task waiting for one are the same thing to the person: one count and one phrase, at the slot wait's place in the list (first when there is none)
  const slotWait = waits.find((w) => w.kind === "slots");
  const slotCount = queued + waits.filter((w) => w.kind === "slots").reduce((n, w) => n + w.count, 0);
  const phrases = [];
  if (queued > 0 && !slotWait) phrases.push(waitText({ kind: "slots", count: queued }, fmt));
  for (const w of waits) {
    if (w.kind !== "slots") phrases.push(waitText(w, fmt));
    else if (w === slotWait) phrases.push(waitText({ ...w, count: slotCount }, fmt));
  }
  if (phrases.length > 0) parts.push(`${phrases.join("; ")}${queued > 0 || faults.length > 0 ? "" : "; nothing else is blocked"}.`);
  for (const w of faults) parts.push(faultText(w));
  return parts.join(" ");
}

/** A time of day as the system locale writes it ("21:40" in en-GB): the Earlier row says when "since" was. */
export function defaultClockFormat(ms, locale) {
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(ms);
}

/**
 * @typedef {{ since: number, counts: { shipped?: number, checks?: number, decisions?: number, failed?: number, failedThenPassed?: number, failedRetried?: number },
 *   names: { kind: "shipped" | "checks" | "decisions" | "failed", items: Array<{ number: number | null, title: string }>, more: number } | null, total: number }} Earlier
 */
const NAMES_LABEL = Object.freeze({ shipped: "Shipped", checks: "Checks ran", decisions: "Decided", failed: "Didn’t finish" });

/**
 * The Earlier summary row's two lines from `work:project`'s `earlier` (round 6 §2): line 1 counts, line 2 names the items of the largest kind and ends with
 * "and N more". A kind with a zero count is left out; with nothing to count the first line says how many events there were. `null` (nothing since the last
 * look) is no row.
 * @param {Earlier | null | undefined} earlier
 * @param {(ms: number) => string} [fmt] how the time of day is written (the client's locale)
 * @param {{ recovery?: boolean }} [opts] `recovery`: the box recovers failures, so nothing is counted or named as not finished
 * @returns {{ line1: string, line2: string | null } | null}
 */
export function earlierLines(earlier, fmt = (ms) => defaultClockFormat(ms), { recovery = false } = {}) {
  if (!earlier) return null;
  const c = earlier.counts ?? {};
  const parts = [`Since ${fmt(earlier.since)}`];
  if (c.shipped > 0) parts.push(`${c.shipped} shipped`);
  if (c.checks > 0) parts.push(`${c.checks} ${c.checks === 1 ? "check" : "checks"} ran`);
  if (c.decisions > 0) parts.push(`${c.decisions} ${c.decisions === 1 ? "decision" : "decisions"}`);
  if (c.failed > 0 && !recovery) {
    const passed = c.failedThenPassed > 0 ? (c.failedThenPassed >= c.failed ? ", then passed" : `, ${c.failedThenPassed} then passed`) : "";
    // a failure a later run picked up but that hasn't ended well yet (going, queued or waiting to launch): not a standing failure, and not "passed" either
    const again = c.failedRetried > 0 ? (c.failedRetried >= c.failed ? ", started again" : `, ${c.failedRetried} started again`) : "";
    parts.push(`${c.failed} didn’t finish${passed}${again}`);
  }
  if (parts.length === 1 && earlier.total > 0) parts.push(`${earlier.total} ${earlier.total === 1 ? "event" : "events"}`);
  const n = earlier.names;
  const line2 = n && n.items.length > 0 && !(recovery && n.kind === "failed")
    ? `${NAMES_LABEL[n.kind] ?? "Items"} ${n.items.map((i) => `${i.number != null ? `#${i.number} ` : ""}${i.title}`).join(", ")}${n.more > 0 ? `, and ${n.more} more` : ""}`
    : null;
  return { line1: parts.join(" · "), line2 };
}

/**
 * The name of a `provider/model` key as the client's model catalogue gives it (a Map, an object by key, or a list of `{ id | key, name }`). A task with no model
 * reads "Model not set". A key the catalogue doesn't know shows its model part as it is: no name is guessed.
 * @param {string | null | undefined} key
 * @param {Map<string, string> | Record<string, string> | Array<{ id?: string, key?: string, name: string }> | null} [catalogue]
 */
export function modelLabel(key, catalogue = null) {
  if (typeof key !== "string" || key === "") return "Model not set";
  const named = catalogue instanceof Map ? catalogue.get(key)
    : Array.isArray(catalogue) ? catalogue.find((m) => (m.id ?? m.key) === key)?.name
    : catalogue?.[key];
  if (typeof named === "string" && named) return named;
  return key.includes("/") ? key.slice(key.indexOf("/") + 1) : key;
}

/** The words after "Recovering · " (the box writes them); a retry's time is added here, in the person's own zone. */
export const recoveryText = (recovery, fmt = (ms) => defaultClockFormat(ms)) => (recovery.step === "retry-at" && recovery.at != null ? `${recovery.text} ${fmt(recovery.at)}` : recovery.text);

/** The one way failed tasks and decisions waiting are worded, on Home's list and on a project's card: one phrase per fact. */
export const failedText = (n) => `${tasks(n)} failed`;
export const needsText = (n) => `${n} ${n === 1 ? "decision needs" : "decisions need"} you`;

/**
 * A project card's one line: the single most relevant fact (round 9 §4, the person's call: "a one-liner of what's the most relevant thing"). The order is fixed:
 * failed, then what needs you, then blocked, then running ("3 running"), then work that is ready to start, then quiet ("Quiet since Tue 14:00" when the caller knows when).
 * Blocked is a task the box couldn't start, a plan limit or the background budget: it beats the running count and keeps it after it ("Waiting for the Codex plan · 1 running");
 * waiting for a free slot is the box being busy, so it only says so when nothing runs.
 * Pure, from the same facts as the sentence; the iOS app ports it with `workWords.fixture.json`'s `cardCases`.
 * @param {SentenceFacts} facts
 * @param {{ fmt?: (ms: number) => string, lastActiveAt?: number | null }} [opts] `fmt` writes a time; `lastActiveAt` is when the project last finished something (ms)
 * @returns {string}
 */
export function cardLine(facts, { fmt = (ms) => defaultTimeFormat(ms), lastActiveAt = null } = {}) {
  const { running = 0, queued = 0, launchable = 0, needs = 0, failedOpen = 0, waits = [] } = facts ?? {};
  if (failedOpen > 0) return failedText(failedOpen);
  if (needs > 0) return needsText(needs);
  const alongside = running > 0 ? ` · ${running} running` : "";
  const fault = waits.find((w) => w.kind === "other");
  if (fault) return `${tasks(fault.count)} couldn’t start${alongside}`;
  const plan = waits.find((w) => w.kind === "plan");
  // the reset time only when nothing runs: with the running count after it the line would not fit a card, and the project page's sentence has the time
  if (plan) return `Waiting for the ${plan.provider || "provider"} plan${plan.until != null && running === 0 ? ` until ${fmt(plan.until)}` : ""}${alongside}`;
  if (waits.some((w) => w.kind === "budget")) return `Waiting for the background budget${alongside}`;
  if (running > 0) return `${running} running`;
  const slots = queued + waits.filter((w) => w.kind === "slots").reduce((n, w) => n + w.count, 0);
  if (slots > 0) return slotsText(slots);
  if (launchable > 0) return `${launchable} ready to start`;
  return lastActiveAt != null ? `Quiet since ${fmt(lastActiveAt)}` : "Quiet";
}

/** A length of time as the person says it: "4 h", "1 h 30 min", "45 min" (a failure's "after …"). */
export function durationText(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h === 0 ? `${m} min` : m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/** Did the run fail because its login to the model provider was revoked or expired (an OAuth or token error)? Reconnect is offered for exactly these. */
export const isLostLogin = (endReason) => /\boauth\b.*\brevoked\b|\btoken\b.*\b(revoked|expired)\b/i.test(String(endReason ?? ""));

const REASON_MAX = 100;
const clamp = (text) => (text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 1).trimEnd()}…` : text);

/**
 * One plain sentence for why a run failed, from the run's `end_reason` (the box's own word or the agent's own error line): where the UI lists a failed task it
 * shows this, never the raw word. A reason this doesn't know is the agent's own line, clamped to one short line. Nothing known is `null` (the caller says "Didn’t finish").
 * Pure; the iOS app ports it with `workWords.fixture.json`'s `failureCases`.
 * @param {string | null | undefined} endReason
 * @param {{ durationMs?: number | null }} [opts] how long the run went (only "ran out of time" uses it)
 * @returns {string | null}
 */
export function failureReason(endReason, { durationMs = null } = {}) {
  const text = String(endReason ?? "").replace(/\s+/g, " ").trim();
  if (text === "") return null;
  if (text === "time-limit") return `Ran out of time${durationMs != null && durationMs >= 60_000 ? ` after ${durationText(durationMs)}` : ""}`;
  if (text === "stalled") return "Stopped making progress";
  if (text === "never-started") return "Couldn’t start";
  if (/^interrupted|cut off|upgrade/i.test(text)) return "Cut off by a restart"; // the same test as fleetOutcome's "interrupted"
  if (isLostLogin(text)) return "Lost its login to the model provider";
  if (/usage limit/i.test(text)) return "Hit the plan’s usage limit";
  return clamp(text);
}
