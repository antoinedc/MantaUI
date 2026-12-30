// The work-item tracker (spec docs/superpowers/specs/2026-12-07-work-item-tracker.md).
//
// Items, labels, an append-only event log and a launch queue live in the request store's file (schema 4). Everything that changes an item
// goes through one function in one transaction, so a label, its event and its launch row commit together. The product knows labels
// (rows with a name, handlers, allowed next labels and a one-at-a-time flag), duties and generic events; every name a user sees comes
// from data (the box's setup, the agents' declarations, then the project's own rows). All I/O is injected: the store handle, the launch, the job store, the model call.
import { WHY, createFinishedRule, isLaunchItem } from "./finished.mjs";
import { scopeRefusal } from "../projectScope.mjs";
import { DISK_LOW_CODE } from "../dataVolume.mjs";
import { randomUUID } from "node:crypto";
import { RequestError } from "../requests/errors.mjs";
import { can, canOnOwnItem, WHY_NOT } from "./rights.mjs";
import { EMPTY_SETUP } from "./setup.mjs";
import { actOf, CONFIRM_REQUIRED, spokenPick, unconfirmedVoice, VOICE_CALL, voiceCovers, LEVEL_WORDS, checkQuestions } from "./settle.mjs";
import { NEWS_HEAD, NEWS_TAIL_WITH_REPLY, newsLine } from "./news.mjs";
import { LAUNCHES_PER_ROUND, LAUNCH_SPACING_MS, LIMIT_POST_EVERY_MS, createLimitBook, jitterOf } from "./limits.mjs";
import { LEAD_REMIND_AFTER_MS, leadAnswerMessageId, leadAnswerText, leadHoldsText, leadPostMessageId } from "./leadPost.mjs";
import { formatResetTime } from "../providerLimits.mjs";
import { createTouchLog } from "./touchLog.mjs";
import { capTitle, whyWithFullTitle } from "./titleCap.mjs";
import { raiseContext } from "../work/contextText.mjs";
import { holdKey, settleItemHolds } from "../work/contextKeys.mjs";
import { ACT_KINDS, ASK_REASONS, BATCH_MAX, LEAD_HOLD_REASONS, MANTA_HOLD_REASONS, MODEL_ASK_REASONS, TASK_FAILED, PRIORITIES, buildChasePrompt, buildRecheckPrompt, buildSortPrompt, holdIsForUser, parseBatchReply, renderLimits, replyExcerpt } from "./batch.mjs";
import { FILING_RULE } from "../../../docs/opencode-plugins-v2/manta/lib/filingRule.mjs";

/** The ids of the tasks that are live in the job store's records: running, or queued for a slot. A task a chat handed an item to counts from the moment it is queued. */
export const liveJobIds = (records) => new Set((records ?? []).filter((j) => j?.status === "running" || j?.status === "queued").map((j) => j.id));

export const HOUR = 3_600_000;
export const ACTIVE_MS = 24 * HOUR;
export const UNSORTED_MS = 48 * HOUR;
export const SORT_DEBOUNCE_MS = 10 * 60_000;
export const LABEL_REPEAT_LIMIT = 3; // the third time the same label would be added on one item, it is held instead
export const CHASES_BEFORE_STUCK = 2;
export const DAY_MS = 24 * HOUR;
const BACKOFF_MAX_MS = 10 * 60_000;
const SLOT_HOLD_MS = 60_000; // how long a row already waiting for a slot is put off while there is none (a task's end makes it due at once)
const NO_MACHINE_MS = 5 * 60_000; // as `MACHINE_RETRY_MS` in delegate.mjs
const BATCH_RETRY_MS = 30 * 60_000;
/** After the background budget says wait, no model call (sorter or chaser) is made for this long; the items stay due. */
export const BUDGET_RETRY_MS = 5 * 60_000;
const STALLED_RETRY_MS = 30_000;
const REPEAT_CHECK_MS = 60_000; // how long a retry waits before the check for what already went out is asked again
/**
 * A task that ended without doing its work (cut off, never started, or died at once with nothing done: a plan's usage limit looks like this) is
 * launched again, up to this many times, each after the delay at its index, so a wall that stays up for hours isn't hammered. Then the user is told.
 */
export const RETRY_DELAYS_MS = Object.freeze([15 * 60_000, 45 * 60_000, 120 * 60_000]);
/** The ends that mean "nothing was done": the task never began, or was cut off. */
const RETRYABLE_END_REASONS = Object.freeze(["stalled", "time-limit", "never-started"]);
/**
 * Is this failed end one a retry may help? Facts only, no text: an end reason of the list above, or a failed task that made no tokens of progress
 * and left no result (an instant refusal by the provider is exactly that). A failed task that did work is not retried.
 */
export function retryableEnd(job) {
  if (job?.status !== "failed") return false;
  if (RETRYABLE_END_REASONS.includes(job.endReason)) return true;
  return job.jobProgress?.usage?.tokens === 0 && !job.result;
}
/** A queued task that has waited this long is said to Manta, once per item per `WAIT_NOTE_EVERY_MS`. */
export const WAIT_NOTE_AFTER_MS = 2 * HOUR;
export const WAIT_NOTE_EVERY_MS = 12 * HOUR;
/** Why a launch didn't start (`tracker_wait.kind`), as a fact the launch refusal carries: the background budget said wait, every task slot was busy, the handler's plan is at its limit until a known time (`limits.mjs`), or something else (the sentence it gave). */
export const WAIT_KINDS = Object.freeze({ BUDGET: "budget", SLOTS: "slots", LIMIT: "limit", OTHER: "other" });
const waitKindOf = (code) => (code === "BUDGET" ? WAIT_KINDS.BUDGET : code === "CAPACITY" ? WAIT_KINDS.SLOTS : WAIT_KINDS.OTHER);
const REPORT_MAX = 600; // the handler's last message, as far as a hold carries it
const READ_PAGE = 50;

/** A bookkeeping hold not settled by the sorter this long after it reached it goes to the project's lead (the same day the tracker gives an unplaced item). */
export const MANTA_HOLD_DAYS_MS = DAY_MS;
/** The sorter and the chaser don't ask the user the same question again this soon after the user answered one on that item. */
export const REASK_AFTER_ANSWER_MS = 7 * DAY_MS;
/** A question for the user that has waited this long since it was asked (or last checked) is looked at again; after `RECHECKS_MAX` looks it stays as it is. */
export const RECHECK_AFTER_MS = DAY_MS;
export const RECHECKS_MAX = 2;
/** The events that say work happened on an item: a hold that comes back with none since the sorter's answer goes straight to the user. */
const WORK_EVENTS = Object.freeze(["work-started", "work-ended", "code-version", "handler-report"]);
/** SQL: an item held for the sorter (a bookkeeping hold it has not yet handed to the lead). */
const HELD_FOR_MANTA = "json_extract(held,'$.manta.since') IS NOT NULL AND json_extract(held,'$.manta.leadAt') IS NULL AND json_extract(held,'$.manta.escalatedAt') IS NULL";
const heldForManta = (held) => !!held?.manta?.since && !held.manta.leadAt && !held.manta.escalatedAt;
/** Is this hold the project's lead's (handed to it: `manta.leadAt`)? Never the user's. */
const ownedByLead = (held) => !!held?.manta?.leadAt && LEAD_HOLD_REASONS.includes(held.reason);

/** SQL: the events that show an item moved on after a hold the lead owns: it closed or merged, a step opened or closed, work started (a handoff included), a code version, a priority or an owner, the user's answer. */
const LEAD_MOVES = "(kind IN ('state-set','label-removed','work-started','code-version','priority-set','owner-set') OR (kind='label-added' AND json_extract(data,'$.noop') IS NULL) OR (kind='answered' AND json_extract(actor,'$.kind')='you'))";

/** Events that are progress: they restart an item's deadline. Everything else (comments, re-files, suggestions, chaser passes…) does not. */
export const PROGRESS_EVENTS = Object.freeze(new Set(["created", "label-added", "label-removed", "state-set", "owner-set", "work-started", "work-ended", "code-version", "handler-report"]));

const fail = (code, message, status = 400) => { throw new RequestError(code, message, status); };
const parse = (text) => JSON.parse(text);
const json = JSON.stringify;
const mint = (prefix) => `${prefix}_${randomUUID()}`;
const oneLine = (text, max) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const normalise = (text) => String(text ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const sameName = (a, b) => normalise(a) === normalise(b);
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const DUTY_WORDS = Object.freeze({ sort: "sort new items", chase: "chase stuck items" });
/** What an agent may name to file an item from work on an agent-filed one (`tracker_file` serious). */
const SERIOUS = Object.freeze(["security", "privacy", "money", "data-loss"]);
/** How many of a project's other open items the sorter is shown (number and title), the most recently changed first. */
const OTHER_ITEMS_MAX = 100;
const isClosed = (i) => i.state_category === "done" || i.state_category === "dropped";

/**
 * What an ask carries beyond its words, normalised: `{}` when it has no options; otherwise `{ options, recommended? }`. Fails INVALID when they don't
 * follow the format (2 to 4 different answers of 1 to 80 characters; a recommendation that is one of them).
 */
function askExtra(ask) {
  // what going with the recommendation DOES (spec 2026-12-15 §6): the settle check reads it
  let more = {};
  if (ask?.act !== undefined) {
    const a = ask.act;
    if (!a || typeof a !== "object" || !ACT_KINDS.includes(a.kind) || (a.regression !== undefined && typeof a.regression !== "boolean")) fail("INVALID", `act is {kind, regression?}; kind is one of ${ACT_KINDS.join(", ")}`);
    more = { act: { kind: a.kind, ...(a.regression ? { regression: true } : {}) } };
  }
  if (ask?.options === undefined && ask?.recommended === undefined) return more;
  if (ask.options === undefined) fail("INVALID", "recommended must be one of options");
  const options = Array.isArray(ask.options) ? ask.options.map((o) => (typeof o === "string" ? oneLine(o, 81) : "")) : null;
  if (!options || options.length < 2 || options.length > 4 || options.some((o) => !o || o.length > 80) || new Set(options).size !== options.length) fail("INVALID", "options are 2 to 4 different answers of 1 to 80 characters each");
  if (ask.recommended === undefined) return { options, ...more };
  const recommended = typeof ask.recommended === "string" ? oneLine(ask.recommended, 81) : "";
  if (!options.includes(recommended)) fail("INVALID", "recommended must be one of options");
  return { options, recommended, ...more };
}

const noopLog = { warn: () => {} };

export function createTrackerEngine({
  linkAsk = null, // `asks.link`: which ask a filed item belongs to
  requestStore,
  setup: readSetup = async () => EMPTY_SETUP, // () → { labels, rules }: the box's tracker setup (setup.mjs); throws when it can't be read
  now = Date.now,
  capabilities = async () => [], // (project) → [{ slug, duties }] of the agents that hold a seat in that project and say what they can take
  autonomyPolicy = async () => null, // () → the user's autonomy policy `{kind: level}`; throws when the settings can't be read (the sorter and chaser then claim nothing about it)
  mantaDecision = async () => null, // () → the user's own setting for merging work ("auto" | "tell" | "ask" | "never"): what a label only Manta may handle goes through
  seedSeats = async () => {}, // (project, slugs) → gives the setup's default handlers a seat in a project with no tracker configuration yet (never one the user removed)
  postToManta = null, // ({ project, messageId, text, createChat? }) → { ok } | { ok:false, code:"NO_CHAT" }: asks Manta, in the project's own open chat, to act on a label only it handles (`createChat`: with none open, makes one)
  folderOf = null, // (project) → the project's folder; throws a sentence when it has none (an inline answer to a Manta-only step needs one to post in)
  removedProjects = async () => [], // () → the ids of the projects taken off the box's list: the tracker sorts, chases and launches nothing for them (their items stay stored)
  hasFolder = async () => true, // (project) → false when it has no folder on this box (Box): no task can ever start there. Throws when that can't be told
  projectChoices = async () => [], // () → [{ slug, name }] the projects an unplaced item can be placed in (the choices of a "which project?" question)
  settleChecks = false, // true: a question about to reach the user is first looked at by the settle check (spec 2026-12-15 §5; the box turns it on, a test world opts in)
  rulesFor = async () => "", // (project) → the project's written rules for agents, already cut for the settle check (projectRules.mjs; "" only when it verifiably has none, a throw when they can't be read)
  chargeBackground = async () => {}, // (job) → books a finished agent-only task's real usage on the background budget
  hasSeat = async () => true, // (project, slug) → does this agent hold a seat in that project
  ensureTrackerSession = async () => { throw new Error("no tracker conversation maker is wired"); },
  launch = async () => ({ ok: false, error: "launching is not wired" }),
  slotFree = async () => true, // () → where may a tracker task go now? "machine", null (nowhere), else the box (`delegate.trackerSlotFree`: asked before a launch is prepared)
  jobById = async () => null,
  runningJobs = async () => new Set(), // () → the ids of the tasks live now, running or queued (`liveJobIds` over the job store); throws when it can't be read. A task a chat handed an item to (`linkWork`) keeps that item's queued launches from starting while it runs.
  // A handler's session is not finished while it has work running, and one that ends idle without naming what comes next is asked once.
  sessionWorking = null, // ({ sessionId, jobId }) → true while the session has a turn or a command running; throws when it can't be read
  nudge = null, // ({ sessionId, messageId, text, itemId, project }) → sends the session ONE follow-up turn (the same messageId again is the same message); throws when it can't be sent
  nudgeState = null, // ({ sessionId, messageId }) → "answered" (its turn has a finished reply) | "found" (in the session, no finished reply yet) | "missing" | "unknown" (couldn't ask)
  lastReport = null, // ({ sessionId, jobId }) → the handler's last message (text) or null; throws when it can't be read
  instructionsFor = async () => "",
  ask = async () => ({ ok: false, code: "unavailable" }),
  isInfrastructureEnd = retryableEnd, // (job) → does a failed end deserve another try (see RETRY_DELAYS_MS)
  recoveryOwnsFailures = false, // failure recovery is on (work/recovery): a failed task raises no hold here, its ledger row recovers and asks
  mayRepeat = async () => "yes", // ({ jobId, how, ran }) → may a failed task be run again? (work/recovery/repeatGate.mjs): "yes" | "checking" | "ask" | "done" | "hold" (work/recovery/engine.mjs)
  limitOfJob = () => null, // (job) → `{ provider, label, resetsAt }` when a failed task ended on its provider's plan limit with a known reset time (providerLimits.mjs), else null
  limitForHandler = async () => null, // (handlerSlug, { provider }) → the same, when the handler's own model is on a plan at its limit NOW (an agent's pin; with none, the provider a row was parked for); `{ limited:false, roomAt }` when a poller reading taken at `roomAt` says the plan has room; null when nothing is known (never read as room)
  formatTime = (ms) => formatResetTime(ms), // (ms) → "Mon 21 Dec 23:02" in the box's time zone
  landed = null, // (project, versions[{commitSha, branch, directory}], pass {tips: Map} shared by one sweep) → are all of them in the project's default branch (squash merges included)
  openQuestions = async () => [], // → the question cards still open (`{ itemId, jobId, rootJobId, project, numbers }`); throws when they can't be read (nothing closes then)
  onChange = () => {},
  log = noopLog,
  autoKick = true,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (!requestStore?.trackerHandle) throw new Error("createTrackerEngine: requestStore.trackerHandle is required");
  const h = requestStore.trackerHandle();
  const { get, all, run } = h;
  let lastChanges = Number(get("SELECT total_changes() AS n").n); // (the connection's write counter at the last change hook)
  const touchLog = createTouchLog(h); // which projects a write touched (touchLog.mjs): what the change hook names, and what keeps a pass that changed nothing silent
  const limitBook = createLimitBook({ h, now: () => now(), formatTime, log });

  // ---------------------------------------------------------------------------------------------------------------------------
  // rows and views
  // ---------------------------------------------------------------------------------------------------------------------------
  const itemRow = (id) => get("SELECT * FROM item WHERE id=?", id);
  const labelRow = (id) => get("SELECT * FROM label WHERE id=?", id);
  const labelsOfProject = (project) => all("SELECT * FROM label WHERE project_slug=? ORDER BY rowid", project);
  const openLabels = (itemId) => all("SELECT l.name AS name, l.id AS id, il.round AS round, il.note AS note, il.added_at AS addedAt FROM item_label il JOIN label l ON l.id=il.label_id WHERE il.item_id=? AND il.removed_at IS NULL ORDER BY il.rowid", itemId);
  const notesOf = (itemId, limit = 3) => all("SELECT data FROM item_event WHERE item_id=? AND kind IN ('commented','suggested','handler-report','label-removed') AND json_extract(data,'$.gathered') IS NULL AND json_extract(data,'$.kept') IS NULL ORDER BY seq DESC LIMIT ?", itemId, limit).map((r) => parse(r.data).note ?? parse(r.data).text ?? null).filter(Boolean).reverse();

  /** Every line a look item was filed with, oldest first. */
  const gatheredOf = (itemId) => all("SELECT data FROM item_event WHERE item_id=? AND kind='commented' AND json_extract(data,'$.gathered') IS NOT NULL ORDER BY seq", itemId).map((r) => parse(r.data).text);

  function view(i, { detail = false } = {}) {
    const out = {
      id: i.id, number: i.number, project: i.project_slug, title: i.title, why: i.why, state: i.state_category, priority: i.priority, owner: i.owner,
      labels: openLabels(i.id).map(({ name, round, note }) => ({ name, round, note })),
      held: i.held ? parse(i.held) : null, filer: { kind: i.filer_kind, id: i.filer_id },
      parent: i.parent_id ? itemRow(i.parent_id)?.number ?? null : null,
      notBefore: i.not_before, seenAgain: i.seen_again, suggested: parse(i.suggested), mergedInto: i.merged_into ? itemRow(i.merged_into)?.number ?? null : null,
      dropReason: i.drop_reason, createdAt: i.created_at, updatedAt: i.updated_at,
    };
    if (detail) out.events = all("SELECT seq,kind,actor,data,at FROM item_event WHERE item_id=? ORDER BY seq DESC LIMIT 20", i.id).reverse().map((e) => ({ seq: e.seq, kind: e.kind, actor: parse(e.actor), data: parse(e.data), at: e.at }));
    return out;
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // deadlines and events (inside a transaction)
  // ---------------------------------------------------------------------------------------------------------------------------
  const hidden = (i) => i.not_before != null && i.not_before > now();
  function windowOf(i) {
    if (i.held || hidden(i)) return null;
    if (i.state_category === "active") return ACTIVE_MS;
    if (i.state_category === "open" && i.priority == null) return UNSORTED_MS;
    return null;
  }
  /** Re-reads the item and sets its deadline: a progress event restarts it; anything else only fills a missing one or clears a deadline that no longer applies. */
  function touch(itemId, progress) {
    const i = itemRow(itemId);
    const w = windowOf(i);
    let deadline = i.deadline_at;
    if (w == null) deadline = null; else if (progress || deadline == null) deadline = now() + w;
    run("UPDATE item SET deadline_at=?, chase_count=?, updated_at=? WHERE id=?", deadline, progress ? 0 : i.chase_count, now(), itemId);
  }
  function event(itemId, kind, actor, data = {}, cause = null) {
    const { lastInsertRowid } = run("INSERT INTO item_event(item_id,kind,actor,cause_seq,data,at,project_slug) VALUES (?,?,?,?,?,?,(SELECT project_slug FROM item WHERE id=?))", itemId, kind, json(actor), cause, json(data), now(), itemId); // (the project rides along: the work feed reads events by it)
    // the user's answer is progress too: it restarts the item's deadline and the chase count, so an answered item is not held "stuck" by the next chase
    touch(itemId, (PROGRESS_EVENTS.has(kind) || (kind === "answered" && actor?.kind === "you")) && !data.noop);
    return Number(lastInsertRowid);
  }
  // who did it, with the verified facts the box holds about the call (the message a person typed, the assistant that answered it)
  const actorOf = (caller) => ({ kind: caller.kind, id: caller.id ?? caller.filerId ?? caller.jobId ?? null, ...(caller.jobId ? { jobId: caller.jobId } : {}), ...(caller.capKey ? { capKey: caller.capKey } : {}), ...(caller.sourceMessageId ? { sourceMessageId: caller.sourceMessageId } : {}), ...(caller.principal ? { principal: caller.principal } : {}) });
  // `extra`: `{ labelId, round }` when the hold is about that label's round (only its answer handles that label); `subject`: the label or agent the
  // question names (what a screen needs to word it)
  function hold(itemId, reason, text, actor, cause = null, extra = null) {
    // a handler's last report rides in this hold's text (whoever resolves it picks the next label from it), so it has room for one
    const held = { reason, text: oneLine(text, reason === "no-next-label" ? 300 + REPORT_MAX : 300), since: now(), ...(extra ?? {}) };
    // The tracker's own bookkeeping holds go to the project's sorter first, for one pass (it can settle them by picking the item's next step); only an
    // item in a project has one. After that, and at once for a hold written while the sorter's own pick is applied (the sorter just chose that step), for
    // one that comes straight back after the sorter settled one with no work between, for one on an item the lead already owns, and for a task that kept
    // dying, the project's lead owns it (`manta.leadAt`): never the user (spec 2026-12-17 needs-you-signal §4.1).
    const before = itemRow(itemId);
    const current = before?.held ? parse(before.held) : null;
    const toSorter = MANTA_HOLD_REASONS.includes(reason) && before?.project_slug != null;
    const toLead = reason === TASK_FAILED;
    // A bookkeeping hold or a task's failure never takes a question away from the user: a hold that is already theirs (a real ask) stays as it is.
    if ((toSorter || toLead) && current && (holdIsForUser(current) || current.settle?.pending)) return event(itemId, "held-kept", { kind: "system", id: "tracker" }, { reason, text: held.text }, cause);
    const lead = ownedByLead(current) ? current.manta : null; // a replacement keeps who owns it and what the lead was told: an item is listed once, not once per rewrite
    const handedAtOnce = toLead || (toSorter && (applyingPick || settledBySorterWithoutWork(itemId) || !!lead));
    const why = toLead ? "a task that kept dying" : applyingPick ? "the sorter's own pick was being applied" : lead ? "the lead already owns this item's hold" : "came back with no work since the sorter settled it";
    // replacing the sorter's own unsent hold keeps its older start, so repeats can't push back the day it has
    if (handedAtOnce) held.manta = { since: heldForManta(current) ? current.manta.since : now(), leadAt: lead?.leadAt ?? now(), ...(lead?.toldAt != null ? { toldAt: lead.toldAt } : {}), ...(lead?.remindedAt != null ? { remindedAt: lead.remindedAt } : {}) };
    else if (toSorter) held.manta = { since: heldForManta(current) ? current.manta.since : now() };
    // A question about to reach the user (a model's or an agent's ask) is first looked at by the settle check (spec 2026-12-15 §5.4):
    // it is not the user's until that has decided, within SETTLE_WINDOW_MS at the latest. A hold the box itself makes about a step is the box's, never settled.
    const modelAsk = MODEL_ASK_REASONS.includes(reason) && extra?.labelId == null && actor?.kind !== "system" && before?.project_slug != null;
    if (settleChecks && !held.settle && modelAsk) held.settle = { pending: true, at: now() };
    run("UPDATE item SET held=? WHERE id=?", json(held), itemId);
    if (toSorter && !handedAtOnce) run("UPDATE item SET sort_due_at=COALESCE(sort_due_at,?) WHERE id=?", now(), itemId);
    else if (heldForManta(current)) run("UPDATE item SET sort_due_at=NULL WHERE id=?", itemId); // the sorter's hold became the lead's: nothing is due for the sorter
    const seq = event(itemId, "held", actor, held, cause);
    if (handedAtOnce && !lead) event(itemId, "held-to-lead", { kind: "system", id: "tracker" }, { reason, why });
    if (current) settleItemHolds(h, itemId, now()); // the question it replaces is no longer the open one
    if (holdIsForUser(held)) raiseContext(h, { key: holdKey(itemId, seq), itemId }, now()); // the person is now asked: its context is written later, in the 60 s pass (a hold that is the settle check's or the lead's is no ask yet)
    return seq;
  }
  /**
   * How many times this label is on the item, for the third-time rule. Counted from the sorter's last pick for a label-repeat hold (its pick grants
   * a fresh count; the pick's own add is the first), so the next real third repeat is held, never the pick itself, and from the user's newest answer
   * (the answer is the start of a new try: a step added again after it is not "the third time").
   */
  function repeatsOf(itemId, label, round) {
    const picked = get("SELECT seq FROM item_event WHERE item_id=? AND kind='answered' AND ((json_extract(data,'$.by')='sorter' AND json_extract(data,'$.reason')='label-repeat') OR json_extract(actor,'$.kind')='you') ORDER BY seq DESC LIMIT 1", itemId)?.seq;
    if (picked == null) return round;
    return 1 + Number(get("SELECT COUNT(*) AS n FROM item_event WHERE item_id=? AND seq>? AND kind='label-added' AND json_extract(data,'$.label')=? AND json_extract(data,'$.noop') IS NULL", itemId, picked, label.name).n);
  }
  /** Set while the sorter's pick is being applied: a hold written inside that transaction is not "the sorter's answer came straight back". */
  let applyingPick = false;
  /** Did the sorter settle this item's last bookkeeping hold, with no work (a task started or ended, a code version, a report) since? */
  function settledBySorterWithoutWork(itemId) {
    if (applyingPick) return false;
    const answered = get("SELECT seq FROM item_event WHERE item_id=? AND kind='answered' AND json_extract(data,'$.by')='sorter' ORDER BY seq DESC LIMIT 1", itemId)?.seq;
    if (answered == null) return false;
    return !get(`SELECT 1 AS x FROM item_event WHERE item_id=? AND seq>? AND kind IN (${WORK_EVENTS.map(() => "?").join(",")}) LIMIT 1`, itemId, answered, ...WORK_EVENTS);
  }
  /** The hold is gone (answered, or released by its own handler): one the sorter was waiting on is no longer due. */
  function clearHeld(row) {
    const mine = heldForManta(row.held ? parse(row.held) : null);
    run(`UPDATE item SET held=NULL${mine ? ", sort_due_at=NULL" : ""} WHERE id=?`, row.id);
    settleItemHolds(h, row.id, now()); // answered, dismissed or lapsed: its context text is never written or shown again
  }

  /**
   * The facts overtook a question for the user, or a hold the lead owns: it lapses with `answered {by:"facts"}` and the reason it went. The one way such a
   * hold is cleared by facts (the lapse sweep and the item closing, being dropped, merged or shipped), so each one is reported once. (`by` "recheck": the same,
   * for a question the model's re-check let expire.) Run inside the caller's transaction, before it writes the closing state. A hold that is neither (or none,
   * or one still with the sorter) is left to the caller.
   */
  function lapseUserHold(row, why, by = "facts") {
    const held = row.held ? parse(row.held) : null;
    if (!held || !(holdIsForUser(held) || ownedByLead(held))) return false;
    clearHeld(row);
    event(row.id, "answered", { kind: "system", id: by }, { by, reason: held.reason, why });
    return true;
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // permissions
  // ---------------------------------------------------------------------------------------------------------------------------
  function deny(caller, action) {
    const routine = caller.kind === "filer" && caller.filerKind === "routine";
    const sorting = ["label-add", "label-remove", "set-priority", "set-owner", "set-state", "merge", "drop"].includes(action);
    fail("NOT_ALLOWED", routine && sorting ? "A routine run can file and suggest, not sort" : WHY_NOT[action] ?? "Not allowed for this caller", 403);
  }
  const need = (caller, action) => { if (!can(caller.kind, action)) deny(caller, action); };
  /**
   * A project's chat, task or routine run (`caller.scope`, set by the box from where the session runs) changes its own project only,
   * whoever's words it is on. `other` is the project the call reaches into; nothing, or its own, passes.
   */
  function keepInScope(caller, other, done) {
    const scope = caller.scope;
    if (!scope || other == null || other === scope.project) return;
    fail("NOT_ALLOWED", scopeRefusal(scope.names.get(scope.project) ?? scope.project, scope.names.get(other) ?? oneLine(other, 60), done), 403);
  }
  /** `keepInScope` for an id the call NAMES: one no project has is unknown (a typo), not another project. */
  function keepNamedInScope(caller, named, done) {
    if (caller.scope && named != null && !caller.scope.names.has(named) && named !== caller.scope.project) fail("INVALID", unknownProject(named));
    keepInScope(caller, named, done);
  }
  /**
   * Is this item or hold the caller's own for `action` (one of OWN_ITEM_ACTIONS)? The identity is the verified agent the box bound to the call
   * (`caller.filerId`, the same value `file` records as the item's filer and `actorOf` records on a hold's event): never a name a model gave. An item is
   * the caller's when it is the agent, or the routine (the run's own routine id, from the run's session), that filed it; a different kind with the
   * same id is not (an agent and a routine never share an item); a hold is when its latest "held" event was made by a handler (`duty`) with that
   * identity, which can clear that hold only.
   */
  function ownsFor(caller, item, action) {
    if (!caller.filerId || (caller.filerKind !== "agent" && caller.filerKind !== "routine")) return false;
    if (item.filer_kind === caller.filerKind && item.filer_id === caller.filerId) return true;
    if (caller.filerKind !== "agent" || action !== "ask-clear" || !item.held) return false;
    const heldBy = get("SELECT actor FROM item_event WHERE item_id=? AND kind='held' ORDER BY seq DESC LIMIT 1", item.id);
    const actor = heldBy ? parse(heldBy.actor) : null;
    return actor?.kind === "duty" && actor.id === caller.filerId;
  }

  const filedByRun = (itemId, capKey) => {
    const created = get("SELECT actor FROM item_event WHERE item_id=? AND kind='created' ORDER BY seq LIMIT 1", itemId);
    return created != null && parse(created.actor)?.capKey === capKey;
  };

  function find(caller, ref, { input = {}, mutate = true } = {}) {
    if (ref == null || ref === "") fail("INVALID", "Name the item: its id (itm_…) or #number");
    const text = String(ref).trim();
    let row;
    if (text.startsWith("itm_")) row = itemRow(text);
    else {
      const n = Number(text.replace(/^#/, ""));
      const project = input.project ?? caller.project ?? null;
      row = Number.isInteger(n) ? get("SELECT * FROM item WHERE COALESCE(project_slug,'')=COALESCE(?,'') AND number=?", project, n) : null;
    }
    if (mutate && row) keepInScope(caller, row.project_slug, "changed");
    // A caller that is not the user sees only its own project's items; one it may not see is answered as missing.
    const scoped = caller.kind === "you" || caller.kind === "system" || caller.kind === "sorter" || caller.kind === "chaser";
    // (or what its own task filed: a task of Manta's own chat files into the project it works in, not the one it runs in)
    const own = () => text.startsWith("itm_") && caller.kind === "filer" && !!caller.capKey && filedByRun(row.id, caller.capKey);
    if (!row || (!scoped && (row.project_slug == null || row.project_slug !== (caller.project ?? null)) && !own())) fail("NOT_FOUND", `No item ${text} in this project. Use tracker_read to see the items`, 404);
    if (mutate && caller.kind === "duty" && caller.itemId !== row.id) fail("NOT_ALLOWED", "This task was started for another item and can only change that one", 403);
    return row;
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // projects: what a project offers
  // ---------------------------------------------------------------------------------------------------------------------------
  const handleOf = (token) => /^handle (.+)$/i.exec(String(token).trim())?.[1]?.trim() ?? null;

  /**
   * Brings a project's tracker data in line with its team and the box's setup (idempotent; never removes a label). The labels it offers are
   * the ones the agents seated in it declare (`handle <label>`), plus a label the setup says only Manta handles; the setup adds, per name, the
   * labels that may follow, the one-at-a-time flag, the default handlers and the link rules. A duty row of an agent that left the project is
   * dropped, and a `sort` or `chase` nobody has goes to the one seated agent that says it can take it. `seatFirst` (a project's first use)
   * first seats the setup's default handlers. `false` when a setup or the team couldn't be read (nothing is changed; the next pass tries again).
   */
  async function configureProject(project, { seatFirst = false } = {}) {
    let setup;
    try { setup = await readSetup(); } catch (e) { log.warn?.(`[tracker] ${e?.message ?? e}; ${project} is left as it is`); return false; }
    if (seatFirst) {
      try { await seedSeats(project, [...new Set(setup.labels.flatMap((l) => l.handlers).filter((x) => x !== "manta"))]); } catch (e) { log.warn?.(`[tracker] couldn't seat the default handlers in ${project}: ${e?.message ?? e}`); }
    }
    let caps;
    try { caps = (await capabilities(project)) ?? []; } catch (e) { log.warn?.(`[tracker] couldn't read the team of ${project}: ${e?.message ?? e}`); return false; }
    // An agent that declares nothing is read from its description: a label the box's setup names, written there as a phrase, is one it can handle.
    // (Only that: a description is prose, and "sort" or "chase" in it says nothing about the tracker.)
    const setupLabels = setup.labels;
    const fromDescription = (text) => { const t = ` ${normalise(text)} `; return setupLabels.filter((l) => t.includes(` ${normalise(l.name)} `)).map((l) => `handle ${l.name}`); };
    caps = caps.map((c) => ((c.duties ?? []).length ? c : { ...c, duties: fromDescription(c.description) }));
    const unseated = [];
    for (const row of all("SELECT rowid AS r, agent_slug, duty, label_id FROM duty WHERE project_slug=? AND agent_slug<>'manta'", project)) {
      try { if ((await hasSeat(project, row.agent_slug)) !== true) unseated.push(row); } catch (e) { log.warn?.(`[tracker] couldn't check ${row.agent_slug}'s seat: ${e?.message ?? e}`); }
    }
    const setupOf = (n) => setup.labels.find((l) => sameName(l.name, n));
    const offered = new Map(); // normalised name → { name, handlers }
    const offer = (name, handler) => {
      const entry = offered.get(normalise(name)) ?? { name: setupOf(name)?.name ?? name.trim(), handlers: [...(setupOf(name)?.handlers ?? [])] };
      if (handler && !entry.handlers.includes(handler)) entry.handlers.push(handler);
      offered.set(normalise(name), entry);
    };
    for (const c of caps) for (const d of c.duties ?? []) { const n = handleOf(d); if (n) offer(n, c.slug); }
    for (const l of setup.labels) if (l.handlers.includes("manta")) offer(l.name, null);
    return h.tx(() => {
      let changed = false;
      const idOf = (n) => get("SELECT id FROM label WHERE project_slug=? AND name=? COLLATE NOCASE", project, n)?.id ?? null;
      for (const entry of offered.values()) {
        const id = idOf(entry.name);
        const flag = setupOf(entry.name)?.oneAtATime ? 1 : 0;
        if (!id) { run("INSERT INTO label(id,project_slug,name,handlers,next,one_at_a_time) VALUES (?,?,?,?,'[]',?)", mint("lbl"), project, entry.name, json(entry.handlers), flag); changed = true; continue; }
        const row = labelRow(id);
        const handlers = [...new Set([...parse(row.handlers), ...entry.handlers])];
        if (json(handlers) !== row.handlers || row.one_at_a_time !== flag) { run("UPDATE label SET handlers=?, one_at_a_time=? WHERE id=?", json(handlers), flag, id); changed = true; }
      }
      // the labels that may follow, and the link rules, once the names they point at exist here
      for (const l of setup.labels) {
        const id = idOf(l.name);
        if (!id) continue;
        const next = [...new Set([...parse(labelRow(id).next), ...l.next.map(idOf).filter(Boolean)])];
        if (json(next) !== labelRow(id).next) { run("UPDATE label SET next=? WHERE id=?", json(next), id); changed = true; }
      }
      for (const r of setup.rules) {
        const [from, to] = [idOf(r.while), idOf(r.add)];
        if (from && to && !get("SELECT 1 AS x FROM label_rule WHERE project_slug=? AND kind=? AND while_label_id=? AND add_label_id=?", project, r.kind, from, to)) {
          run("INSERT INTO label_rule(id,project_slug,kind,while_label_id,add_label_id) VALUES (?,?,?,?,?)", mint("rul"), project, r.kind, from, to);
          changed = true;
        }
      }
      for (const r of unseated) {
        run("DELETE FROM duty WHERE rowid=?", r.r);
        changed = true;
        // its work goes back to Manta (sorting and chasing) or to whoever else can take the label: said once, in the project's next chat
        const what = r.label_id ? `items marked "${labelRow(r.label_id)?.name ?? "?"}"` : DUTY_WORDS[r.duty] ?? r.duty;
        queueNote(project, `removed:${r.agent_slug}:${r.duty}:${r.label_id ?? ""}:${now()}`, "removed", `@${r.agent_slug} is no longer on this project, so ${what} ${r.label_id ? "has no one chosen for it now" : "goes back to you (Manta)"}.`);
      }
      for (const duty of ["sort", "chase"]) {
        if (get("SELECT 1 AS x FROM duty WHERE project_slug=? AND duty=? AND label_id IS NULL", project, duty)) continue;
        const claimants = caps.filter((c) => (c.duties ?? []).some((d) => normalise(d) === duty));
        if (claimants.length === 1) { run("INSERT INTO duty(project_slug,duty,label_id,agent_slug) VALUES (?,?,NULL,?)", project, duty, claimants[0].slug); changed = true; }
        else if (claimants.length > 1) {
          // two can take it and nobody chose: Manta does it until the user says (asked once per pair; a day with no chat makes it a question on Needs you)
          const slugs = claimants.map((c) => c.slug).sort();
          queueNote(project, `conflict:${duty}:${slugs.join(",")}`, "conflict", `${slugs.map((x) => `@${x}`).join(" and ")} can both ${DUTY_WORDS[duty]} in this project, so you (Manta) do it until the user chooses. Ask the user, in that one line, which of them should; when they answer, call tracker_duty.`, { duty, agents: slugs });
        }
      }
      return changed;
    });
  }

  /** A project's first use: it is set up from the box's setup and its team (a project that has labels already is left to `reconcileDuties`). */
  async function ensureProject(project) {
    if (get("SELECT 1 AS x FROM label WHERE project_slug=? LIMIT 1", project)) return false;
    const done = await configureProject(project, { seatFirst: true });
    if (done !== false) queueNote(project, `readback:${project}`, "readback", readbackText(project));
    return done;
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // one-line notes: what Manta says to the user, once, at the start of its next reply in a chat of the project
  // ---------------------------------------------------------------------------------------------------------------------------
  /** Queued once per key (a repeat is ignored). `project` '' is for every chat (an item with no project). */
  function queueNote(project, key, kind, text, data = {}) {
    run("INSERT OR IGNORE INTO tracker_note(project_slug,key,kind,text,data,at) VALUES (?,?,?,?,?,?)", project, key, kind, text, json(data), now());
  }
  /** Who holds each duty in a project, as facts for the read-back line. */
  function readbackText(project) {
    const who = (slug) => (slug ? `@${slug}` : "you (Manta)");
    const handles = labelsOfProject(project).map((l) => {
      const named = get("SELECT agent_slug FROM duty WHERE project_slug=? AND duty='handle' AND label_id=?", project, l.id)?.agent_slug ?? parse(l.handlers).find((x) => x !== "manta") ?? null;
      return `items marked "${l.name}" go to ${who(named)}`;
    });
    return `The tracker is now set up for this project. New items are sorted by ${who(dutyAgent(project, "sort"))} and stuck ones chased by ${who(dutyAgent(project, "chase"))}${handles.length ? `; ${handles.join("; ")}` : "; no item markers are set up yet"}. The user can change any of this by telling you.`;
  }
  const NOTE_HEAD = "Tracker notes for this chat. Say each to the user as one plain line at the start of your next reply, then carry on. Call things \"items marked X\" and never use the words label, duty or workflow with the user.";
  /**
   * The notes waiting for a chat of `project` (and any chat, for an item with no project), as one block for Manta's instructions; each is
   * marked told as it is handed over. null when nothing waits.
   */
  function takeNotes(project, { withNews = true } = {}) {
    const t = now();
    const rows = [];
    const news = [];
    const waitingSaid = new Set(); // a waiting item is said once per delivery, whatever number of notes are queued for it
    h.tx(() => {
      for (const r of all("SELECT project_slug, key, kind, text, data FROM tracker_note WHERE told_at IS NULL AND kind<>'news' AND (project_slug=? OR project_slug='') ORDER BY at, rowid", project ?? "")) {
        if (rows.length >= 5) break;
        let text = r.text;
        if (r.kind === "waiting") {
          // a wait is news only while it lasts: what was true when the note was queued may not be now, so it is read again here
          const { dispatchId, itemId } = parse(r.data);
          const d = dispatchId ? get("SELECT * FROM dispatch WHERE id=? AND state='waiting'", dispatchId) : null;
          const w = d && wantedEpisode(d) && !itemRow(itemId).held && !waitingSaid.has(itemId) ? get("SELECT kind, reason, since FROM tracker_wait WHERE dispatch_id=?", dispatchId) : null;
          if (!w) { run("UPDATE tracker_note SET told_at=? WHERE project_slug=? AND key=? AND told_at IS NULL", t, r.project_slug, r.key); continue; } // over (started, closed, held), or already in this delivery
          waitingSaid.add(itemId);
          text = waitSentence(itemRow(itemId), w, t);
        }
        run("UPDATE tracker_note SET told_at=? WHERE project_slug=? AND key=? AND told_at IS NULL", t, r.project_slug, r.key);
        rows.push({ ...r, text });
      }
      // the news (news.mjs) rides along, all of it: the chat then needs no post of its own (only the project's news chat gets it)
      for (const r of !withNews ? [] : all("SELECT project_slug, key, text, data FROM tracker_note WHERE kind='news' AND told_at IS NULL AND project_slug=? AND project_slug<>'' ORDER BY at, rowid", project ?? "")) {
        run("UPDATE tracker_note SET told_at=? WHERE project_slug=? AND key=? AND told_at IS NULL", t, r.project_slug, r.key);
        news.push({ text: r.text, card: parse(r.data).card });
      }
    });
    wrote({ kick: false });
    const blocks = [];
    if (rows.length) blocks.push([NOTE_HEAD, ...rows.map((r) => `- ${r.text.replaceAll("{project}", project ?? "")}`)].join("\n"));
    if (news.length) blocks.push([NEWS_HEAD, ...news.map(newsLine), NEWS_TAIL_WITH_REPLY].join("\n"));
    return blocks.length ? blocks.join("\n\n") : null;
  }

  /** Does news wait for a chat of this project? */
  const hasNews = (project) => !!project && !!get("SELECT 1 AS x FROM tracker_note WHERE kind='news' AND told_at IS NULL AND project_slug=? LIMIT 1", project);

  /** Every pass: each project with labels or items follows its team and the setup (new declarations add labels; a leaver's duty returns to Manta). */
  async function reconcileDuties() {
    for (const { project_slug: project } of all("SELECT project_slug FROM label UNION SELECT project_slug FROM item WHERE project_slug IS NOT NULL")) await configureProject(project);
  }

  /** The seat of every handler a project's labels name (read before a transaction: the check is async). */
  async function seatsFor(project) {
    const slugs = new Set();
    for (const l of labelsOfProject(project)) for (const s of parse(l.handlers)) if (s !== "manta") slugs.add(s);
    for (const d of all("SELECT agent_slug FROM duty WHERE project_slug=? AND duty='handle'", project)) slugs.add(d.agent_slug);
    const seats = {};
    await Promise.all([...slugs].map(async (slug) => {
      try { seats[slug] = (await hasSeat(project, slug)) === true; } catch (e) { log.warn?.(`[tracker] couldn't check ${slug}'s seat: ${e?.message ?? e}`); seats[slug] = false; }
    }));
    // what the user's own settings say about work only Manta handles (read once, before the transaction that may need it)
    try { seats.__manta = await mantaDecision(); } catch (e) { log.warn?.(`[tracker] couldn't read the merge setting: ${e?.message ?? e}`); seats.__manta = null; }
    return seats;
  }
  /** The agent that handles `label` in its project: the project's own duty row, else the first named handler with a seat; "manta" for Manta's own; null when none can. */
  function handlerOf(label, seats) {
    const duty = get("SELECT agent_slug FROM duty WHERE project_slug=? AND duty='handle' AND label_id=?", label.project_slug, label.id)?.agent_slug;
    const named = duty ? [duty] : parse(label.handlers);
    if (named.length === 0 || named[0] === "manta") return "manta";
    return named.find((s) => s !== "manta" && seats[s]) ?? null;
  }

  /**
   * The user's words, through Manta: who does a project's `sort`, `chase` or one label's handling. One project only (the row is that project's),
   * to an agent seated in it, or back to Manta for sorting and chasing. It never seats anyone: an agent without a seat can't be given a duty, and
   * a seat the user removed stays removed. The row is kept as the user set it: a pass that follows the team (`configureProject`) leaves a duty that
   * has a row alone, and drops it only when its agent leaves the project.
   */
  async function duty(caller, input = {}) {
    need(caller, "set-duty");
    const kind = input.duty;
    if (!["sort", "chase", "handle"].includes(kind)) fail("INVALID", "duty is sort, chase or handle");
    keepNamedInScope(caller, input.project, "changed");
    const project = input.project ?? caller.project ?? null;
    if (!project) fail("INVALID", "Name the project: its id");
    const assignee = oneLine(input.agent, 80);
    if (!assignee) fail("INVALID", "Name the agent (its slug), or manta to take sorting or chasing back");
    if (assignee === "manta" && kind === "handle") fail("INVALID", "A label is handled by an agent seated in the project; Manta can only hold sorting and chasing");
    if (kind === "handle" && !oneLine(input.label, 80)) fail("INVALID", "Name the label whose handler changes");
    await ensureProject(project);
    if (assignee !== "manta") {
      let seated = false;
      try { seated = (await hasSeat(project, assignee)) === true; } catch (e) {
        log.warn?.(`[tracker] couldn't check ${assignee}'s seat: ${e?.message ?? e}`);
        fail("UNAVAILABLE", "The tracker couldn't check that agent's seat. Try again in a moment", 503);
      }
      if (!seated) fail("NO_HANDLER", `@${assignee} has no seat in this project, so it can't be given this. Seat it in the project first, or pick an agent that is there`, 409);
    }
    return transact(() => {
      let labelId = null;
      if (kind === "handle") {
        const known = labelsOfProject(project);
        const l = known.find((x) => sameName(x.name, input.label));
        if (!l) fail("INVALID", `No label "${oneLine(input.label, 80)}" in this project. Labels: ${known.map((x) => x.name).join(", ") || "none"}`);
        labelId = l.id;
      }
      const before = get("SELECT agent_slug FROM duty WHERE project_slug=? AND duty=? AND COALESCE(label_id,'')=?", project, kind, labelId ?? "")?.agent_slug ?? null;
      if (!run("UPDATE duty SET agent_slug=? WHERE project_slug=? AND duty=? AND COALESCE(label_id,'')=?", assignee, project, kind, labelId ?? "").changes) {
        run("INSERT INTO duty(project_slug,duty,label_id,agent_slug) VALUES (?,?,?,?)", project, kind, labelId, assignee);
      }
      // a conflict the user just settled is over, whether or not anyone was told
      if (!labelId) run("UPDATE tracker_note SET told_at=? WHERE project_slug=? AND kind='conflict' AND json_extract(data,'$.duty')=? AND told_at IS NULL", now(), project, kind);
      return { ok: true, project, duty: kind, ...(labelId ? { label: labelRow(labelId).name } : {}), agent: assignee, changed: before !== assignee, ...(before ? { before } : {}) };
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // labels (inside a transaction)
  // ---------------------------------------------------------------------------------------------------------------------------
  /**
   * The ONE way a label is added. `{ status }`: "added" (a launch row exists when an agent handles it), "noop" (already open: an event, no
   * second launch), "held" (the same label a third time) or "no-handler" (added, nobody can take it: the item is held).
   * `soft`: a link rule or a boot repair cannot refuse; with no handler the label still lands and the item is held.
   */
  function addLabel(i, label, actor, { note = null, cause = null, seats, soft = false } = {}) {
    if (i.state_category === "done" || i.state_category === "dropped") fail("INVALID", `#${i.number} is closed. Reopen it first`);
    if (i.project_slug == null) fail("INVALID", "Place the item in a project before it gets a label");
    if (label.project_slug !== i.project_slug) fail("INVALID", "That label belongs to another project");
    if (get("SELECT 1 AS x FROM item_label WHERE item_id=? AND label_id=? AND removed_at IS NULL", i.id, label.id)) {
      event(i.id, "label-added", actor, { label: label.name, noop: true }, cause);
      return { status: "noop" };
    }
    const round = Number(get("SELECT COALESCE(MAX(round),0)+1 AS n FROM item_label WHERE item_id=? AND label_id=?", i.id, label.id).n);
    if (repeatsOf(i.id, label, round) >= LABEL_REPEAT_LIMIT) {
      hold(i.id, "label-repeat", `"${label.name}" came back a third time on #${i.number}`, actor, cause, { subject: label.name });
      return { status: "held" };
    }
    const handler = handlerOf(label, seats ?? {});
    if (handler === null && !soft) fail("NO_HANDLER", `Nobody on this project can take "${label.name}" yet. Pick another label or ask the user to set one up`, 409);
    run("INSERT INTO item_label(item_id,label_id,round,added_at,note) VALUES (?,?,?,?,?)", i.id, label.id, round, now(), note);
    const seq = event(i.id, "label-added", actor, { label: label.name, round, note }, cause);
    if (handler === null) { hold(i.id, "no-handler", `Nobody can take "${label.name}" on #${i.number}`, actor, seq, { subject: label.name }); return { status: "no-handler" }; }
    if (handler === "manta") {
      // Work only Manta handles goes through the user's own setting; the tracker never merges. Auto or tell: Manta is asked, in the project's own
      // chat, to act as the settings allow (a durable row the dispatcher posts, so it is made once and retried). Ask or never (or unreadable
      // settings): the item waits on the user. Either way the label is closed by whoever acts (Manta on that message, or the user's answer).
      const mode = seats?.__manta;
      if ((mode === "auto" || mode === "tell") && postToManta) queueLaunch(i, label, round, "manta", note);
      else hold(i.id, "user-visible", mode === "never" ? `"${label.name}" on #${i.number} waits for you: merging is set to never, so Manta won't do it` : `"${label.name}" on #${i.number} is waiting on your OK`, actor, seq, { labelId: label.id, round, subject: label.name });
      return { status: "added" };
    }
    queueLaunch(i, label, round, handler, note);
    return { status: "added" };
  }

  /** The durable launch row of a label's episode, with the ids minted now. */
  function queueLaunch(i, label, round, handler, note) {
    run("INSERT INTO dispatch(id,item_id,label_id,round,state,handler,job_id,session_id,message_id,completion_message_id,next_at,note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      mint("dsp"), i.id, label.id, round, "waiting", handler, mint("job"), mint("ses"), mint("msg"), mint("msg"), now(), note);
  }

  /** The launches an item no longer needs (it was dropped, merged or finished) are ended, so none waits for ever. */
  const closeWaiting = (itemId) => run("UPDATE dispatch SET state='ended' WHERE item_id=? AND state='waiting'", itemId);

  /**
   * A label's round ended and nothing follows it: the item has no open label and is not held, closed or unplaced. It goes to the sorter like
   * a new item, which picks a next step. Only from now on: an item that already had no label is not looked at. A hold is a question for the
   * user, so a held item is left to its answer. An earlier due marker keeps its time. `closed`: the label row(s) whose round just ended. A round
   * whose label allows no next label is a terminal step: nothing is meant to follow it (work that shipped is closed out, not restarted), so it
   * is never sent to the sorter; the box's setup says which labels those are. An earlier due marker (the item was already due when the
   * terminal round began, e.g. filed and assigned straight away) is cleared too, or the sorter would re-label finished work before the
   * landed check runs. Only an EARLIER one: a marker made after the terminal round began belongs to another round that ended meanwhile
   * (parallel handlers, jobs settling out of order) and is that round's request for a next step, so it stays. `round`: the round that
   * ended, when the caller knows it (else the latest round of each closed label).
   */
  function markNoNextStep(itemId, closed, round = null) {
    if (![closed].flat().some((l) => l && parse(l.next).length > 0)) {
      if (openLabels(itemId).length === 0) {
        const began = [closed].flat().filter(Boolean).map((l) => get(
          `SELECT added_at AS at FROM item_label WHERE item_id=? AND label_id=? AND removed_at IS NOT NULL ${round == null ? "" : "AND round=?"} ORDER BY rowid DESC LIMIT 1`,
          ...[itemId, l.id, ...(round == null ? [] : [round])])?.at);
        // a round whose start can't be found clears as it always did
        const since = began.length && began.every((at) => at != null) ? Math.max(...began) : Number.MAX_SAFE_INTEGER;
        run("UPDATE item SET sort_due_at=NULL WHERE id=? AND sort_due_at<=?", itemId, since);
      }
      return false;
    }
    const i = itemRow(itemId);
    if (!i || isClosed(i) || i.held || i.project_slug == null || openLabels(itemId).length > 0) return false;
    run("UPDATE item SET sort_due_at=? WHERE id=? AND sort_due_at IS NULL", now(), itemId);
    return true;
  }

  /** Closes a label. `next` (a label id) is added in the same transaction. */
  function removeLabel(i, label, actor, { note = null, next = null, cause = null, seats, soft = false } = {}) {
    const open = get("SELECT rowid AS r FROM item_label WHERE item_id=? AND label_id=? AND removed_at IS NULL", i.id, label.id);
    if (!open) return { removed: false };
    run("UPDATE item_label SET removed_at=?, note=COALESCE(?,note) WHERE rowid=?", now(), note, open.r);
    run("UPDATE dispatch SET state='ended' WHERE item_id=? AND label_id=? AND state='waiting'", i.id, label.id); // closed before its handler started: nothing to start
    const seq = event(i.id, "label-removed", actor, { label: label.name, next: next ? labelRow(next)?.name ?? null : null, note }, cause);
    if (next) addLabel(itemRow(i.id), labelRow(next), actor, { note, cause: seq, seats, soft });
    return { removed: true, seq };
  }

  /** A code version the item's work left: recorded, then the project's code-version rules run (close one label, add another). */
  function recordCodeVersion(i, commitSha, actor, extra, seats, episode, { rules = true } = {}) {
    const seq = event(i.id, "code-version", actor, { commitSha, ...extra });
    // an item dropped or finished while its handler was winding down keeps the version as a fact, but no next step is added to a closed item
    if (!rules || isClosed(itemRow(i.id))) return seq;
    const system = { kind: "system", id: "code-version-rule" };
    for (const rule of all("SELECT * FROM label_rule WHERE project_slug=? AND kind='code-version'", i.project_slug)) {
      // The rule belongs to the episode whose work made the version. Still open at that round: close it and add the next. Already closed by
      // the handler's own report (as its brief tells it): the next step is added now, once. A LATER round of the label open: it is not this
      // work's to touch.
      const openRound = get("SELECT round FROM item_label WHERE item_id=? AND label_id=? AND removed_at IS NULL", i.id, rule.while_label_id)?.round ?? null;
      const close = () => removeLabel(itemRow(i.id), labelRow(rule.while_label_id), system, { next: rule.add_label_id, note: "a code version was recorded", cause: seq, seats, soft: true });
      if (rule.while_label_id === episode?.labelId) {
        if (openRound === episode.round) close();
        else if (openRound === null && get("SELECT 1 AS x FROM item_label WHERE item_id=? AND label_id=? AND round=? AND removed_at IS NOT NULL", i.id, episode.labelId, episode.round)) {
          addLabel(itemRow(i.id), labelRow(rule.add_label_id), system, { note: "a code version was recorded", cause: seq, seats, soft: true });
        }
      } else if (openRound !== null) close();
    }
    return seq;
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // timer, wakes
  // ---------------------------------------------------------------------------------------------------------------------------
  let timer = null;
  let disposed = false;
  let kickPending = false;
  const windowFor = (i) => (i.state_category === "active" ? ACTIVE_MS : UNSORTED_MS);
  const lastChased = (itemId) => get("SELECT MAX(at) AS at FROM item_event INDEXED BY item_event_item_kind WHERE item_id=? AND kind='chased'", itemId)?.at ?? null;
  /** When an expired item is next due for a chase pass: its deadline, then one allowed time after each earlier pass. */
  /**
   * The projects taken off the box's list (`removedProjects`), read at the start of every pass and every dispatch. A read that fails keeps the last answer (logged).
   * Nothing is sorted, chased or launched for their items; the items stay stored, and the project is worked again when a conversation the user opens lists it once more.
   */
  let removed = new Set();
  async function readRemoved() {
    try { removed = new Set((await removedProjects()) ?? []); } catch (e) { log.warn?.(`[tracker] couldn't read the removed projects, keeping the last answer: ${e?.message ?? e}`); }
  }
  /** SQL for "not an item of a removed project" on column `col`, and its parameters. */
  const notRemoved = (col) => ({ sql: removed.size ? ` AND ${col} NOT IN (${[...removed].map(() => "?").join(",")})` : "", args: [...removed] });
  function chaseAt(i) {
    const last = lastChased(i.id);
    return Math.max(i.deadline_at, last == null ? 0 : last + windowFor(i));
  }
  /** SQL: an item none of whose waiting launches waits for a plan limit (a known, days-long wait is not "stuck": nothing chases it, nothing holds it). */
  const NOT_LIMIT_WAITING = "NOT EXISTS (SELECT 1 FROM tracker_limit tl JOIN dispatch dl ON dl.id=tl.dispatch_id WHERE dl.item_id=item.id AND dl.state='waiting')";
  function chaseCandidates(project = null, at = now()) {
    return all(`SELECT * FROM item WHERE state_category IN ('open','active') AND deadline_at IS NOT NULL AND held IS NULL AND (priority IS NULL OR priority<>'low') AND (? IS NULL OR project_slug=?) AND project_slug IS NOT NULL AND ${NOT_LIMIT_WAITING} ORDER BY deadline_at`, project, project)
      .filter((i) => !removed.has(i.project_slug) && !hidden(i) && chaseAt(i) <= at);
  }
  function nextWake() {
    const t = now();
    const wakes = [];
    const unhide = get("SELECT MIN(not_before) AS at FROM item WHERE state_category='open' AND not_before IS NOT NULL AND not_before>?", t)?.at;
    if (unhide != null) wakes.push(unhide);
    const gone = notRemoved("project_slug");
    const sort = get(`SELECT MIN(sort_due_at) AS at FROM item WHERE sort_due_at IS NOT NULL AND state_category IN ('open','active') AND project_slug IS NOT NULL${gone.sql}`, ...gone.args)?.at;
    if (sort != null) wakes.push(sort + SORT_DEBOUNCE_MS);
    const handed = get(`SELECT MIN(json_extract(held,'$.manta.since')) AS at FROM item WHERE state_category IN ('open','active') AND held IS NOT NULL AND ${HELD_FOR_MANTA}`)?.at;
    if (handed != null) wakes.push(handed + MANTA_HOLD_DAYS_MS);
    for (const d of launchable(100, { onlyDue: false })) wakes.push(d.next_at);
    // The chase wake: the earliest `chaseAt` (max(deadline, last chase + window)) of the items a chase pass may take, in ONE statement. This runs after EVERY write, so it reads no item
    // one by one: each item joins its latest chase from a single grouped read of the chases of the last window (a chase older than one window is over by now, so it adds nothing to
    // the deadline). The window is the item's own (`windowFor`): 24 h active, 48 h unsorted.
    const chase = get(`SELECT MIN(MAX(item.deadline_at, COALESCE(c.last + CASE item.state_category WHEN 'active' THEN ? ELSE ? END, 0))) AS at
      FROM item LEFT JOIN (SELECT item_id, MAX(at) AS last FROM item_event WHERE kind='chased' AND at>? GROUP BY item_id) c ON c.item_id=item.id
      WHERE state_category IN ('open','active') AND deadline_at IS NOT NULL AND held IS NULL AND (priority IS NULL OR priority<>'low') AND project_slug IS NOT NULL${gone.sql}
        AND item.id NOT IN (SELECT dl.item_id FROM tracker_limit tl JOIN dispatch dl ON dl.id=tl.dispatch_id WHERE dl.state='waiting')`, // (NOT_LIMIT_WAITING, asked once: per item it searched every waiting row)
    ACTIVE_MS, UNSORTED_MS, t - Math.max(ACTIVE_MS, UNSORTED_MS), ...gone.args)?.at;
    if (chase != null) wakes.push(chase);
    return wakes.length ? Math.min(...wakes) : null;
  }
  function rearm() {
    if (disposed) return;
    if (timer) { clearTimer(timer); timer = null; }
    let wake;
    try { wake = nextWake(); } catch (e) { log.warn?.(`[tracker] couldn't compute the next wake: ${e?.message ?? e}`); return; }
    if (wake == null) return;
    // a wake already due that a pass could not finish (the budget said wait, a launch was refused) is tried again in 30 s, not in a tight loop
    const delay = wake > now() ? Math.min(wake - now(), HOUR) : STALLED_RETRY_MS; // the 60 s sweep is the backstop; an hour caps a far-off wake
    timer = setTimer(() => { timer = null; void tick().catch((e) => log.warn?.(`[tracker] tick failed: ${e?.message ?? e}`)); }, delay);
    timer?.unref?.();
  }
  /** After a write: tell the listeners, re-arm the timer, and (unless the writer is the dispatcher itself) launch what is due now. */
  function wrote({ kick = true, projects = null } = {}) {
    // The hook runs when the connection wrote something since the last call (a pass that wrote nothing says nothing). It names the projects whose rows the work-modes reads
    // show and that really changed (the caller's own, and what the connection's log recorded); `unknown` when the log could not tell (every project).
    const touched = touchLog.take();
    const changes = Number(get("SELECT total_changes() AS n").n); // (after the log was emptied: its own delete is not a write of the tracker's)
    const named = [...new Set([...(projects ?? []), ...touched.projects])];
    if (changes !== lastChanges || named.length > 0 || touched.unknown) {
      lastChanges = changes;
      try { onChange({ projects: named, unknown: touched.unknown }); } catch (e) { log.warn?.(`[tracker] change hook failed: ${e?.message ?? e}`); }
    }
    rearm();
    if (kick && autoKick && !kickPending && launchable(1).length) {
      kickPending = true;
      setImmediate(() => { kickPending = false; void dispatchDue().catch((e) => log.warn?.(`[tracker] dispatch failed: ${e?.message ?? e}`)); });
    }
  }
  const transact = (fn) => { const out = h.tx(fn); wrote(); return out; };

  // ---------------------------------------------------------------------------------------------------------------------------
  // the tools
  // ---------------------------------------------------------------------------------------------------------------------------
  const PRIORITY_SET = new Set(PRIORITIES);
  function parseNotBefore(value) {
    if (value == null) return null;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) fail("INVALID", "notBefore is a date, YYYY-MM-DD");
    return Date.parse(`${value}T00:00:00Z`);
  }

  /**
   * The next item number of a project: above every number an item of it has and every number an item had before it was moved out (the `moved` event keeps it), so a number
   * is never given twice, even when the item that held the highest one has left.
   */
  function nextNumber(project) {
    const held = Number(get("SELECT COALESCE(MAX(number),0) AS n FROM item WHERE COALESCE(project_slug,'')=COALESCE(?,'')", project).n);
    const left = Number(get("SELECT COALESCE(MAX(json_extract(data,'$.from.number')),0) AS n FROM item_event WHERE kind='moved' AND json_extract(data,'$.from.project')=?", project).n);
    return Math.max(held, left) + 1;
  }

  /** A new open item (inside a transaction): its number is the project's next, and it is due for sorting unless it is dated or has no project. */
  function insertItem({ project, title: filedTitle, why: filedWhy, filerKind, filerId, key, suggested, parentId = null, notBefore = null }) {
    // a long title is cut at a word boundary (ITEM_TITLE_MAX); what it said in full is kept at the end of the why
    const capped = capTitle(filedTitle);
    const title = capped.title;
    const why = capped.cut ? whyWithFullTitle(filedWhy, String(filedTitle).replace(/\s+/g, " ").trim()) : filedWhy;
    const t = now();
    const hiddenNow = notBefore != null && notBefore > t;
    const id = mint("itm");
    const number = nextNumber(project);
    run("INSERT INTO item(id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,parent_id,not_before,dedupe_key,sort_due_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      id, project, number, title, why, filerKind, filerId, "open", json(suggested), parentId, notBefore, key, hiddenNow || project == null ? null : t, t, t);
    return { id, number, title, why };
  }

  const unknownProject = (id) => `No project with the id "${oneLine(id, 60)}" on this box. Call agent_projects for the ids`;
  /** The project is one of the box's registered projects (`projectChoices`); refuses with the sentence to use otherwise. */
  async function knownProject(project) {
    let known;
    try { known = await projectChoices(); } catch (e) { log.warn?.(`[tracker] couldn't read the project list: ${e?.message ?? e}`); fail("UNAVAILABLE", "The tracker couldn't read the box's project list. Try again in a moment", 503); }
    if (!known.some((p) => p.slug === project)) fail("INVALID", unknownProject(project));
  }

  const noFolder = "That project has no folder on this box, so no task could start there. Pick another project";
  async function folderless(project) {
    try { return !(await hasFolder(project)); } catch (e) { log.warn?.(`[tracker] couldn't check the folder of ${project}: ${e?.message ?? e}`); fail("UNAVAILABLE", "The tracker couldn't check that project's folder. Try again in a moment", 503); }
  }

  /** The one child item the box files to look at the lines of a finished item (`fileLooks`): agent-filed like what it holds, and never looked at itself. */
  const isLook = (i) => i.filer_kind === "box" && i.filer_id === "look";
  const agentFiled = (i) => i.filer_kind === "agent" || isLook(i);
  /** Was it filed as a security, privacy, money or data-loss problem (`serious`), and as which; else null. */
  const seriousOf = (itemId) => get("SELECT json_extract(data,'$.serious') AS s FROM item_event WHERE item_id=? AND kind IN ('created','seen-again') AND json_extract(data,'$.serious') IS NOT NULL LIMIT 1", itemId)?.s ?? null;
  /** The item that stands for this one: itself, or the one it was merged into (a reopened item stands for itself again). */
  function survivorOf(item) {
    while (item.merged_into && item.state_category === "dropped") item = itemRow(item.merged_into);
    return item;
  }
  /**
   * The agent-filed item a task is working on, where what it finds is a line instead of a new item; else null. Only a task counts: not a
   * routine's run, not Manta answering the tracker's own question (no job). An item merged away stands for the one that survived it. A closed
   * item takes no more lines (nobody would see them), unless filing would let a look item's work open a chain again.
   */
  function agentWorkOf(caller) {
    if ((caller.kind !== "duty" && caller.kind !== "filer") || !caller.jobId || caller.routineId) return null;
    const id = caller.kind === "duty" ? caller.itemId
      : get("SELECT item_id FROM item_event WHERE kind='work-started' AND json_extract(data,'$.jobId')=? ORDER BY seq DESC LIMIT 1", caller.jobId)?.item_id;
    const own = id ? itemRow(id) : null;
    if (!own || !agentFiled(own)) return null;
    const item = survivorOf(own);
    return isClosed(item) && !isLook(own) && !isLook(item) ? null : item;
  }

  async function file(caller, input = {}, from = {}) {
    need(caller, "file");
    const title = oneLine(input.title, 400), why = oneLine(input.why, 2000);
    if (!title || title.length > 120) fail("INVALID", "A title is 1 to 120 characters");
    if (!why || why.length > 500) fail("INVALID", "A why is 1 to 500 characters: what is wrong or wanted, and for whom");
    if (input.suggestPriority != null && !PRIORITY_SET.has(input.suggestPriority)) fail("INVALID", `suggestPriority is one of ${PRIORITIES.join(", ")}`);
    const notBefore = parseNotBefore(input.notBefore);
    if (input.serious != null && !SERIOUS.includes(input.serious)) fail("INVALID", "serious names a security, privacy, money or data-loss problem that can really happen today: leave it out for anything else");
    keepNamedInScope(caller, input.project, "filed");
    // The user, the box and the lead may file into any project (in a project's chat, not: see above); a task or a routine run only into its own.
    const elsewhere = input.project != null && input.project !== caller.project;
    if (elsewhere && caller.kind !== "you" && caller.kind !== "system" && caller.kind !== "lead") fail("NOT_ALLOWED", "You can file items in your own project only", 403);
    if (elsewhere && (caller.kind === "lead" || caller.kind === "you")) await knownProject(input.project); // a mistyped id must not mint a project of its own (the box's own calls name projects it has)
    let project = input.project ?? caller.project ?? null;
    // no task can start in a project with no folder, so nothing is filed there: the item is unplaced and a project is asked for
    if (project && (await folderless(project))) project = null;
    if (project) await ensureProject(project);
    const filerKind = caller.kind === "you" ? "user" : caller.filerKind ?? "agent";
    const filerId = String(caller.kind === "you" ? "user" : caller.filerId ?? caller.id ?? "agent");
    const key = oneLine(input.dedupeKey, 200) || `${normalise(title)}|${filerKind}:${filerId}`;
    const actor = actorOf(caller);
    let parentOf = null;
    const filed = transact(() => {
      const existing = get("SELECT * FROM item WHERE COALESCE(project_slug,'')=COALESCE(?,'') AND dedupe_key=? AND state_category IN ('open','active')", project, key)
        // (filed with no project before and placed since: the same work, so the user isn't asked again which project it is for)
        ?? (project == null ? get(`SELECT * FROM item WHERE dedupe_key=? AND filer_kind=? AND filer_id=? AND state_category IN ('open','active')
          AND EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=item.id AND e.kind='created' AND json_extract(e.data,'$.unplaced')=1) LIMIT 1`, key, filerKind, filerId) : null);
      if (existing) {
        run("UPDATE item SET seen_again=seen_again+1 WHERE id=?", existing.id);
        if (caller.jobId) run("INSERT OR IGNORE INTO item_link(item_id,kind,ref) VALUES (?,'job',?)", existing.id, caller.jobId);
        if (caller.runId) run("INSERT OR IGNORE INTO item_link(item_id,kind,ref) VALUES (?,'routine-run',?)", existing.id, caller.runId);
        event(existing.id, "seen-again", actor, { title, ...(input.serious ? { serious: input.serious } : {}) });
        return { ok: true, deduped: true, item: view(itemRow(existing.id)) };
      }
      const onto = input.serious ? null : agentWorkOf(caller);
      if (onto) {
        const finding = JSON.stringify([normalise(title), normalise(why)]); // the same one is the same title AND the same why
        if (!get("SELECT 1 AS x FROM item_event WHERE item_id=? AND kind='commented' AND json_extract(data,'$.finding')=?", onto.id, finding)) {
          commentTx(actor, onto.id, oneLine(`Found while working on this: ${title}. ${why}${notBefore == null ? "" : ` (not before ${input.notBefore})`}`, 1000), { finding });
        }
        return { ok: true, filed: false, message: `Not filed, and there is nothing else to do: the item you are working on was filed by an agent, so what you find on it is kept as a line on #${onto.number}. It is recorded; don't file it again or elsewhere.`, item: view(itemRow(onto.id)) };
      }
      let parentId = null;
      if (input.parent != null) {
        const parent = find({ ...caller, kind: "system", project }, input.parent, { input: { project }, mutate: false });
        if ((parent.project_slug ?? null) !== (project ?? null)) fail("INVALID", "A follow-up belongs to the same project as its parent");
        parentId = parent.id;
        parentOf = parentId;
      }
      const suggested = { labels: Array.isArray(input.suggestLabels) ? input.suggestLabels.slice(0, 5).map((l) => oneLine(l, 80)) : [], priority: input.suggestPriority ?? null };
      const { id, title: storedTitle, why: storedWhy } = insertItem({ project, title, why, filerKind, filerId, key, suggested, parentId, notBefore });
      if (caller.jobId) run("INSERT OR IGNORE INTO item_link(item_id,kind,ref) VALUES (?,'job',?)", id, caller.jobId);
      if (caller.runId) run("INSERT OR IGNORE INTO item_link(item_id,kind,ref) VALUES (?,'routine-run',?)", id, caller.runId);
      event(id, "created", actor, { title: storedTitle, why: storedWhy, suggested, parent: input.parent ?? null, notBefore: input.notBefore ?? null, ...(input.serious ? { serious: input.serious } : {}), ...(project == null ? { unplaced: true } : {}) });
      // an item with no project: Manta places it (or asks) in whatever chat it is next in
      if (project == null) queueNote("", `unplaced:${id}`, "unplaced", `An item has no project: "${oneLine(storedTitle, 100)}" (item ${id}). If it plainly belongs to this chat's project, place it yourself with tracker_set (item "${id}", project "{project}"); if you can't tell, ask the user in one line which project it is for.`, { itemId: id });
      return { ok: true, deduped: false, item: view(itemRow(id)) };
    });
    // the ask the item carries (asks spec §2.4), once it is saved. A line added to an existing item (`filed: false`) makes no record of its own
    if (filed.filed !== false) await tieItem(filed.item.id, { fromSession: from.sessionID, named: input.ask, item: parentOf });
    return filed;
  }

  /** `linkAsk` (`asks.link`) never refuses a filing: its own failures are logged there, and a throw here is too. */
  async function tieItem(ref, facts) {
    try {
      await linkAsk?.({ kind: "item", ref, ...facts, fromSession: facts.fromSession ?? "" });
    } catch (e) {
      log.warn?.(`[tracker] couldn't tie item ${ref} to its ask: ${e?.message ?? e}`);
    }
  }

  /** What happened to a project's items between two times, each event's own data whole (a question asked by voice, voice/lookup.mjs). */
  function eventsBetween(caller, { project, from, to, kinds = ["created", "state-set", "shipped", "handler-report", "commented", "suggested", "label-removed", "answered", "held"] }) {
    need(caller, "read");
    // by the events' own project: one range of (project, kind, at) per kind, never a walk of every project's events
    return all(
      `SELECT e.seq, e.kind, e.at, e.data, i.id AS itemId, i.number, i.title FROM item_event e INDEXED BY item_event_feed JOIN item i ON i.id=e.item_id
       WHERE e.project_slug=? AND e.kind IN (${kinds.map(() => "?").join(",")}) AND e.at BETWEEN ? AND ?
         AND json_extract(e.data,'$.gathered') IS NULL AND json_extract(e.data,'$.kept') IS NULL ORDER BY e.at, e.seq`,
      project, ...kinds, from, to,
    ).map((r) => ({ ...r, data: parse(r.data) }));
  }

  async function read(caller, input = {}) {
    need(caller, "read");
    const states = Array.isArray(input.state) && input.state.length ? input.state.filter((s) => ["open", "active", "done", "dropped"].includes(s)) : ["open", "active"];
    if (input.item != null) {
      const i = find(caller, input.item, { input, mutate: false });
      // a dated follow-up is not there until its date, for a detail read as for a list (unless it is asked for)
      if (hidden(i) && !input.includeHidden) fail("NOT_FOUND", `No item ${String(input.item).trim()} in this project. Use tracker_read to see the items`, 404);
      return { ok: true, item: view(i, { detail: true }) };
    }
    const wide = caller.kind === "you" || caller.kind === "system";
    // a caller that is not the user reads its own project only; with no project known there is nothing to scope to, so it reads nothing
    if (!wide && !caller.project) fail("NOT_ALLOWED", "This session's project couldn't be determined, so it can't list items. Work from a project's folder, or ask the user", 403);
    const project = wide ? input.project ?? caller.project ?? null : caller.project;
    const offset = input.cursor ? Number(Buffer.from(String(input.cursor), "base64url").toString()) || 0 : 0;
    const rows = all(`SELECT * FROM item WHERE (? IS NULL OR project_slug=?) AND state_category IN (${states.map(() => "?").join(",")}) AND (?=1 OR not_before IS NULL OR not_before<=?) ORDER BY updated_at DESC, id LIMIT ? OFFSET ?`,
      project, project, ...states, input.includeHidden ? 1 : 0, now(), READ_PAGE + 1, offset);
    return { ok: true, items: rows.slice(0, READ_PAGE).map((i) => view(i)), nextCursor: rows.length > READ_PAGE ? Buffer.from(String(offset + READ_PAGE)).toString("base64url") : null };
  }

  /** A suggestion on an item (in a transaction): merged into what is suggested, wakes the sorter (a newer marker than any pass has read), never progress. */
  function suggestTx(actor, i, input) {
    if (i.state_category === "done" || i.state_category === "dropped") fail("INVALID", `#${i.number} is closed`);
    const labels = Array.isArray(input.labels) ? input.labels.slice(0, 5).map((l) => oneLine(l, 80)) : [];
    if (input.priority != null && !PRIORITY_SET.has(input.priority)) fail("INVALID", `priority is one of ${PRIORITIES.join(", ")}`);
    if (!labels.length && input.priority == null && !input.note) fail("INVALID", "Suggest a label, a priority or write a note");
    const merged = parse(i.suggested);
    run("UPDATE item SET suggested=?, sort_due_at=? WHERE id=?", json({ labels: [...new Set([...(merged.labels ?? []), ...labels])].slice(0, 8), priority: input.priority ?? merged.priority ?? null }), i.project_slug ? now() : null, i.id);
    event(i.id, "suggested", actor, { labels, priority: input.priority ?? null, note: input.note ? oneLine(input.note, 1000) : null });
  }
  const commentTx = (actor, itemId, text, extra = {}) => event(itemId, "commented", actor, { text, ...extra });

  async function suggest(caller, input = {}) {
    need(caller, "suggest");
    return transact(() => {
      // a handler changes its own item only, but may add a line to another item of its project (the filing rule asks for that before a new item)
      const lineOnly = caller.kind === "duty" && !input.labels?.length && input.priority == null;
      const i = find(caller, input.item, { input, mutate: !lineOnly });
      if (lineOnly) keepInScope(caller, i.project_slug, "changed");
      suggestTx(actorOf(caller), i, input);
      return { ok: true, item: view(itemRow(i.id)) };
    });
  }

  async function comment(caller, input = {}) {
    need(caller, "comment");
    const text = oneLine(input.text, 1001);
    if (!text || text.length > 1000) fail("INVALID", "A comment is 1 to 1000 characters");
    return transact(() => {
      const i = find(caller, input.item, { input });
      commentTx(actorOf(caller), i.id, text);
      return { ok: true };
    });
  }

  async function label(caller, input = {}) {
    const adds = Array.isArray(input.add) ? input.add : [], removes = Array.isArray(input.remove) ? input.remove : [];
    const note = input.note == null ? null : oneLine(input.note, 1000);
    if (adds.length) need(caller, "label-add");
    if (removes.length) need(caller, "label-remove");
    // a lead settles on the user's behalf: what it closes it explains
    if (caller.kind === "lead" && removes.length && !note) fail("INVALID", "Write a note saying why the step is closed");
    let target = find(caller, input.item, { input });
    const handlerOfOwn = caller.kind === "duty";
    if (handlerOfOwn) {
      if (adds.length) deny(caller, "label-add");
      // a handler's own label is closed for it, with or without a next one (the tool says so)
      if (!removes.length) input = { ...input, remove: [labelRow(caller.labelId)?.name] };
      if (!note) fail("INVALID", "Write a note: what you did and found, for whoever is next");
    } else if (input.next != null && !can(caller.kind, "label-add")) deny(caller, "label-next");
    const project = target.project_slug;
    if (project == null) fail("INVALID", "Place the item in a project before it gets a label");
    const seats = await seatsFor(project);
    return transact(() => {
      target = itemRow(target.id);
      // A handler closes the round it was started for: a label closed and added again is a later round's, with a handler of its own. Checked HERE, in
      // the transaction that closes it, not before the seat lookup above (a reopening could land in between).
      if (handlerOfOwn && caller.round != null && !get("SELECT 1 AS x FROM item_label WHERE item_id=? AND label_id=? AND round=? AND removed_at IS NULL", target.id, caller.labelId, caller.round)) {
        fail("NOT_ALLOWED", `This task's round of "${labelRow(caller.labelId)?.name}" is over; a later round was started for another handler`, 403);
      }
      // A LATE label: the handler's job has ended (its session was woken again by a command it had started, or by the follow-up turn). It is
      // accepted from the session that handled THIS label's round, while that round is still open; the only hold it may clear is the one this
      // same round left for not naming what comes next. Any other hold is the user's question and stays.
      let releasing = null;
      if (handlerOfOwn && caller.late) {
        const labelName = labelRow(caller.labelId)?.name;
        const row = caller.round == null ? null : get("SELECT job_id FROM dispatch WHERE item_id=? AND label_id=? AND round=?", target.id, caller.labelId, caller.round);
        if (!row || row.job_id !== caller.jobId) fail("NOT_ALLOWED", `This session isn't the handler of that round of "${labelName}" on #${target.number}`, 403);
        const held = target.held ? parse(target.held) : null;
        if (held && !(held.reason === "no-next-label" && held.labelId === caller.labelId && held.round === caller.round)) {
          fail("NOT_ALLOWED", `#${target.number} is waiting on you for another reason, so a late "${labelName}" report can't go through`, 403);
        }
        releasing = held;
      }
      const actor = actorOf(caller);
      const known = labelsOfProject(project);
      const named = (name) => {
        const l = known.find((x) => sameName(x.name, name));
        if (!l) fail("INVALID", `No label "${name}" in this project. Labels: ${known.map((x) => x.name).join(", ") || "none"}`);
        return l;
      };
      const result = [];
      const closing = (input.remove ?? removes).map(named);
      if (handlerOfOwn && closing.some((l) => l.id !== caller.labelId)) fail("NOT_ALLOWED", "A handler closes only the label it was started for", 403);
      let next = null;
      if (input.next != null) {
        next = named(input.next);
        if (handlerOfOwn && !parse(labelRow(caller.labelId).next).includes(next.id)) {
          fail("INVALID", `"${next.name}" can't follow "${labelRow(caller.labelId).name}". Allowed: ${parse(labelRow(caller.labelId).next).map((id) => labelRow(id)?.name).filter(Boolean).join(", ") || "none"}`);
        }
      }
      if (releasing) {
        clearHeld(target);
        event(target.id, "hold-released", actor, { reason: releasing.reason, labelId: caller.labelId, round: caller.round });
      }
      for (const l of closing) {
        const open = get("SELECT 1 AS x FROM item_label WHERE item_id=? AND label_id=? AND removed_at IS NULL", target.id, l.id);
        if (!open) fail("INVALID", `"${l.name}" isn't open on #${target.number}`);
        result.push(removeLabel(target, l, actor, { note, next: next && l === closing[0] ? next.id : null, seats }).removed ? `closed ${l.name}` : l.name);
      }
      if (next && !closing.length) fail("INVALID", "Close a label to name what comes next");
      for (const name of adds) {
        const r = addLabel(itemRow(target.id), named(name), actor, { note, seats });
        result.push(`${r.status} ${named(name).name}`);
      }
      // The call is done: what it closed and what it added are settled, so an item left with no label is due for the sorter. A handler's own item
      // is settled when its task ends (`jobEnded`): a code version may still add the label that follows. A LATE close comes after that end, which
      // left the round open and owed (see "a handler whose job ended with its label still open"): this is where it is finally settled.
      if (closing.length && (!handlerOfOwn || caller.late)) markNoNextStep(target.id, closing);
      if (handlerOfOwn) event(target.id, "handler-report", actor, { note });
      return { ok: true, result, item: view(itemRow(target.id)) };
    });
  }

  /** Places an unplaced item in a project (in a transaction); the question "which project?" is answered by this very write: only that hold goes, any other question the item is held for stays. */
  function placeTx(target, project, actor) {
    const number = nextNumber(project);
    if (get("SELECT 1 AS x FROM item WHERE project_slug=? AND dedupe_key=? AND state_category IN ('open','active')", project, target.dedupe_key)) fail("INVALID", "The project already has an open item like this one. Merge them instead");
    run("UPDATE item SET project_slug=?, number=?, sort_due_at=? WHERE id=?", project, number, now(), target.id);
    run("UPDATE item_event SET project_slug=? WHERE item_id=?", project, target.id); // the events it already has belong to its project now
    run("UPDATE tracker_note SET told_at=COALESCE(told_at,?) WHERE key=?", now(), `unplaced:${target.id}`);
    run("UPDATE item SET held=NULL WHERE id=? AND json_extract(held,'$.reason')='no-project'", target.id);
    if (!itemRow(target.id).held) settleItemHolds(h, target.id, now()); // (the "which project?" question was the one held: it is answered by this write)
    event(target.id, "project-set", actor, { project });
  }

  /**
   * Moves an item that is in one project to another (in a transaction). The item keeps its id, its events and its links; it gets the next number of the target project and a
   * `moved` event that names the old project and number. Its open steps (labels) are rows of the OLD project: each is closed there (a note says why) and, when the target has a
   * step of the same name, opened again there, so its handler is worked out afresh; a step the target doesn't have is not carried. The item is then due for the sorter. Refused while a task is working on it.
   */
  function moveTx(target, project, from, actor, seats) {
    if (target.project_slug !== from) fail("INVALID", "The item was moved or placed by someone else just now. Read it again");
    if (target.project_slug === project) fail("INVALID", `#${target.number} is already in that project`);
    if (get("SELECT 1 AS x FROM dispatch WHERE item_id=? AND state IN ('claimed','launched')", target.id) || get("SELECT 1 AS x FROM item_run WHERE item_id=? AND status IN ('queued','running')", target.id) || handedOver.has(target.id)) {
      fail("INVALID", `A task is working on #${target.number} right now. Move it when the task has ended`);
    }
    const twin = get("SELECT number FROM item WHERE project_slug=? AND dedupe_key=? AND state_category IN ('open','active')", project, target.dedupe_key);
    if (twin && ["open", "active"].includes(target.state_category)) fail("INVALID", `That project already has an open item like this one (#${twin.number})`);
    const note = "the item moved to another project";
    const openNow = openLabels(target.id).map((l) => ({ name: l.name, note: l.note }));
    for (const l of openLabels(target.id)) removeLabel(itemRow(target.id), labelRow(l.id), actor, { note, seats });
    const number = nextNumber(project);
    const due = isClosed(target) || hidden(target) ? null : now();
    run("UPDATE item SET project_slug=?, number=?, sort_due_at=? WHERE id=?", project, number, due, target.id);
    run("UPDATE item_event SET project_slug=? WHERE item_id=?", project, target.id); // the history follows the item: the feed reads events by the item's project
    // "which project?" (asked of an item in a project with no folder) is answered by the move
    if (run("UPDATE item SET held=NULL WHERE id=? AND json_extract(held,'$.reason')='no-project'", target.id).changes) settleItemHolds(h, target.id, now());
    const carried = [], dropped = [];
    for (const l of openNow) {
      const same = labelsOfProject(project).find((x) => sameName(x.name, l.name));
      if (same) { addLabel(itemRow(target.id), same, actor, { note: l.note, seats, soft: true }); carried.push(same.name); } else dropped.push(l.name);
    }
    event(target.id, "moved", actor, { from: { project: from, number: target.number }, project, number, carried, dropped });
    return { project: from, number: target.number };
  }

  async function set(caller, input = {}, { expectSeq = null } = {}) {
    keepNamedInScope(caller, input.project, "moved");
    const wants = [];
    if (input.priority !== undefined) wants.push("set-priority");
    if (input.owner !== undefined) wants.push("set-owner");
    if (input.state !== undefined) wants.push(input.state === "dropped" ? "drop" : "set-state");
    if (input.mergeInto !== undefined) wants.push("merge");
    if (input.project !== undefined) wants.push("set-project");
    if (input.ask === null) wants.push("ask-clear"); else if (input.ask !== undefined) wants.push("ask");
    if (input.undoSettle === true) {
      if (wants.length) fail("INVALID", "Undoing a settled question is a call of its own");
      if (!can(caller.kind, "undo-settle")) deny(caller, "undo-settle");
      return undoSettleTx(caller, find(caller, input.item, { input }));
    }
    if (!wants.length) fail("INVALID", "Nothing to set: give a priority, owner, state, mergeInto, project, ask or undoSettle");
    // what the caller's kind may not do at all is refused now; what a filer or a handler may do on its own item or hold is decided once the item is read
    const ownOnly = wants.filter((w) => !can(caller.kind, w));
    for (const w of ownOnly) if (!canOnOwnItem(caller.kind, w) || (w === "set-state" && input.state === "open")) deny(caller, w);
    // `project` names where the item goes, so a #number is the number in the caller's own project; the lead (a chat Manta leads) may reach an item of any project to move it
    const toProject = input.project ?? null;
    const reach = toProject != null && caller.kind === "lead" ? { ...caller, kind: "system" } : caller;
    let target = find(reach, input.item, { input: toProject != null ? { ...input, project: undefined } : input });
    for (const w of ownOnly) if (!ownsFor(caller, target, w)) deny(caller, w);
    const fromProject = target.project_slug;
    if (input.priority != null && !PRIORITY_SET.has(input.priority)) fail("INVALID", `priority is one of ${PRIORITIES.join(", ")}`);
    if (input.state != null && !["open", "done", "dropped"].includes(input.state)) fail("INVALID", "state is open, done or dropped");
    if (input.state === "dropped" && !oneLine(input.reason, 200)) fail("INVALID", "Dropping an item needs a one-line reason");
    if (caller.kind === "lead" && input.state !== undefined && !oneLine(input.reason, 200)) fail("INVALID", "A lead changing an item's state gives a one-line reason");
    let askMore = {};
    if (input.ask) {
      if (!ASK_REASONS.includes(input.ask.reason) || !oneLine(input.ask.text, 300)) fail("INVALID", `ask is {reason, text}; reason is one of ${MODEL_ASK_REASONS.join(", ")}`);
      askMore = askExtra(input.ask);
    }
    let moveSeats = null;
    if (toProject != null) {
      if (fromProject === toProject) fail("INVALID", `#${target.number} is already in that project`);
      if (fromProject != null || caller.kind === "you" || caller.kind === "lead") await knownProject(toProject); // a move or a placement to an id the box doesn't know would make a project out of a typo
      if (await folderless(toProject)) fail("INVALID", noFolder);
      await ensureProject(toProject);
      if (fromProject != null) moveSeats = await seatsFor(toProject);
    }
    let movedFrom = null;
    const out = transact(() => {
      target = itemRow(target.id);
      // a decision made from facts read earlier (the sorter's answer) is dropped when the item has had an event since
      if (expectSeq != null && lastSeq(target.id) !== expectSeq) throw staleError();
      const actor = actorOf(caller);
      let lapsed = false; // this call's close or merge already reported the user's question as answered by the facts
      // reopening gives "active" when work is under way on it; a request for the state the item already has changes nothing
      const nextState = input.state === undefined ? null : input.state === "open" ? (openLabels(target.id).length || get("SELECT 1 AS x FROM dispatch WHERE item_id=? AND state IN ('claimed','launched')", target.id) ? "active" : "open") : input.state;
      if (toProject != null) {
        if (fromProject == null) placeTx(target, toProject, actor);
        else movedFrom = moveTx(target, toProject, fromProject, actor, moveSeats);
        target = itemRow(target.id);
      }
      if (input.priority !== undefined) {
        run("UPDATE item SET priority=?, sort_due_at=NULL WHERE id=?", input.priority, target.id);
        if ((input.priority ?? null) !== (target.priority ?? null)) event(target.id, "priority-set", actor, { priority: input.priority });
      }
      // writing the value an item already has is not a change: no event, so no deadline restart and no chase count reset
      const owner = input.owner == null ? null : oneLine(input.owner, 100);
      if (input.owner !== undefined && owner !== (target.owner ?? null)) {
        run("UPDATE item SET owner=? WHERE id=?", owner, target.id);
        event(target.id, "owner-set", actor, { owner });
      }
      if (input.mergeInto !== undefined) {
        const into = find({ ...caller, kind: "system" }, input.mergeInto, { input: { project: target.project_slug }, mutate: false });
        if (into.id === target.id || into.project_slug !== target.project_slug || ["done", "dropped"].includes(into.state_category)) fail("INVALID", "Merge into another open item of the same project");
        lapsed = lapseUserHold(itemRow(target.id), `the item was merged into #${into.number}`);
        run("UPDATE item SET state_category='dropped', merged_into=?, drop_reason=?, sort_due_at=NULL WHERE id=?", into.id, `merged into #${into.number}`, target.id);
        run("UPDATE item SET merged_into=NULL WHERE id=?", into.id); // it is open, so it stands for itself: two items never point at each other
        closeWaiting(target.id);
        event(target.id, "merged", actor, { into: into.number });
        event(target.id, "state-set", actor, { state: "dropped", reason: `merged into #${into.number}` });
        commentTx(actor, into.id, oneLine(`Merged in #${target.number}: ${target.title}. ${target.why}`, 1000)); // what it said stays where the work is
      } else if (nextState != null && nextState !== target.state_category) {
        const state = nextState;
        if (input.state !== "open") lapsed = lapseUserHold(itemRow(target.id), `the item is ${state}`);
        run("UPDATE item SET state_category=?, drop_reason=?, sort_due_at=NULL, held=CASE WHEN ?='open' THEN held ELSE NULL END WHERE id=?", state, input.state === "dropped" ? oneLine(input.reason, 200) : null, input.state, target.id);
        if (input.state !== "open") closeWaiting(target.id);
        else run("UPDATE item SET merged_into=NULL WHERE id=?", target.id);
        event(target.id, "state-set", actor, { state: input.state, ...(input.reason ? { reason: oneLine(input.reason, 200) } : {}) });
      }
      if (input.ask === null) {
        clearHeld(target);
        if (!lapsed) event(target.id, "answered", actor, {}); // closing the item already reported this hold as answered by the facts: once
        // The user's answer to a question ABOUT a label only Manta handles IS the handling of it: that label is closed (the work it waited on is theirs
        // to have decided). An answer to any other question (a scope question, a stall) leaves a Manta-only label and its pending ask alone.
        // Only the user's answer is that: an agent clearing its own question or item's hold hasn't decided the work.
        const answered = target.held && caller.kind === "you" ? parse(target.held) : null;
        const closed = [];
        for (const l of openLabels(target.id)) {
          if (handlerOf(labelRow(l.id), {}) === "manta" && answered?.labelId === l.id && answered.round === l.round && removeLabel(itemRow(target.id), labelRow(l.id), actor, { note: "answered by the user" }).removed) closed.push(labelRow(l.id));
        }
        if (closed.length) markNoNextStep(target.id, closed); // the answer closed a round: if it was the item's only label, nothing follows it
      } else if (input.ask) hold(target.id, input.ask.reason, input.ask.text, actor, null, askMore);
      return { ok: true, item: view(itemRow(target.id)), ...(movedFrom ? { movedFrom } : {}) };
    });
    if (movedFrom) wrote({ projects: [movedFrom.project], kick: false }); // the project it left changed too (the write log names only the one it joined)
    return out;
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // the dispatcher: the only thing that starts a task
  // ---------------------------------------------------------------------------------------------------------------------------
  const sessionLocks = new Map();
  /** The project whose hidden tracker conversation this session is, or null. */
  const projectOfTrackerSession = (sessionId) => get("SELECT project_slug FROM tracker_session WHERE session_id=?", sessionId)?.project_slug ?? null;

  async function trackerSession(project) {
    const prior = sessionLocks.get(project) ?? Promise.resolve();
    const mine = prior.then(async () => {
      const existing = get("SELECT session_id FROM tracker_session WHERE project_slug=?", project)?.session_id ?? null;
      const id = await ensureTrackerSession(project, existing);
      if (id !== existing) h.tx(() => run("INSERT INTO tracker_session(project_slug,session_id) VALUES (?,?) ON CONFLICT(project_slug) DO UPDATE SET session_id=excluded.session_id", project, id));
      return id;
    });
    sessionLocks.set(project, mine.catch(() => {}));
    return mine;
  }

  /**
   * The ONE definition of "this waiting row may start now" (used to list candidates AND, inside the claiming transaction, to decide): the
   * row is waiting and due, its item is not held, still open or active and not dated for later, and no other handler of a one-at-a-time
   * label is running or claimed for the same item. `due` false lists rows whatever their time (for the next wake).
   */
  const ELIGIBLE = `d.state='waiting' AND (?=0 OR d.next_at<=?) AND i.held IS NULL AND i.state_category IN ('open','active') AND (i.not_before IS NULL OR i.not_before<=?)
    AND NOT (l.one_at_a_time=1 AND EXISTS (SELECT 1 FROM dispatch d2 JOIN label l2 ON l2.id=d2.label_id WHERE d2.item_id=d.item_id AND d2.id<>d.id AND d2.state IN ('claimed','launched') AND l2.one_at_a_time=1))`;
  const FROM_ROWS = "FROM dispatch d JOIN item i ON i.id=d.item_id JOIN label l ON l.id=d.label_id";
  function launchable(limit = 20, { onlyDue = true } = {}) {
    // the oldest label first (a retry or a refused row keeps its place), then the earliest due; an item a running handoff works on is left out (a handoff and a queued task never both run)
    const skip = [...handedOver];
    const notHanded = skip.length ? `AND d.item_id NOT IN (${skip.map(() => "?").join(",")})` : "";
    const gone = notRemoved("i.project_slug"); // nothing is launched for a project taken off the list
    return all(`SELECT d.* ${FROM_ROWS} LEFT JOIN item_label il ON il.item_id=d.item_id AND il.label_id=d.label_id AND il.round=d.round WHERE ${ELIGIBLE} ${notHanded}${gone.sql} ORDER BY COALESCE(il.added_at, d.next_at), d.next_at, d.rowid LIMIT ?`, onlyDue ? 1 : 0, now(), now(), ...skip, ...gone.args, limit);
  }
  /**
   * The items a task that a chat handed them to is working on right now (`linkWork` writes a `work-started` with `handoff`; the job store says which tasks run).
   * Read at the start of every dispatch pass, before anything is claimed. A job store that can't be read is "not known": every item with a handoff waits then.
   */
  let handedOver = new Set();
  async function readHandedOver() {
    const linked = all("SELECT item_id AS itemId, json_extract(data,'$.jobId') AS jobId FROM item_event WHERE kind='work-started' AND json_extract(data,'$.handoff')=1 AND item_id IN (SELECT item_id FROM dispatch WHERE state='waiting')");
    if (!linked.length) { handedOver = new Set(); return; }
    let running = null;
    try { running = await runningJobs(); } catch (e) { log.warn?.(`[tracker] couldn't read which tasks are running, so items a chat handed to a task wait: ${e?.message ?? e}`); }
    handedOver = new Set(linked.filter((l) => running === null || running.has(l.jobId)).map((l) => l.itemId));
  }
  /**
   * Claims one waiting row: the authoritative decision, made in the transaction that marks it claimed, from the facts as they are NOW (a
   * candidate listed earlier may have been claimed, held, closed or blocked since). `{ id, jobId }` is the claim's identity: only a
   * transition that names that job id may settle the row, so a stale settle can never touch a row a later launch made. `null`: not claimed.
   */
  function claimRow(dispatchId) {
    return h.tx(() => {
      const d = get(`SELECT d.* ${FROM_ROWS} WHERE d.id=? AND ${ELIGIBLE}`, dispatchId, 1, now(), now());
      if (!d || handedOver.has(d.item_id) || removed.has(itemRow(d.item_id).project_slug)) return null;
      const gate = launchGate(d);
      if (gate?.exhausted) {
        const i = itemRow(d.item_id), lab = labelRow(d.label_id);
        const why = get("SELECT json_extract(data,'$.error') AS error FROM item_event WHERE item_id=? AND kind='work-ended' AND json_extract(data,'$.label')=? AND json_extract(data,'$.round')=? ORDER BY seq DESC LIMIT 1", d.item_id, lab.name, d.round)?.error;
        holdRetriesUsed(i, lab, d, gate.count - 1, { error: why }, { kind: "system", id: "dispatcher" }, null); // the same hold as retries used up: one function writes both
        return null;
      }
      if (gate?.until) { run("UPDATE dispatch SET next_at=? WHERE id=? AND state='waiting'", gate.until, d.id); return null; }
      // The admission classification is made now, with the claim, and kept on the row: what the launch was admitted as is what its usage is
      // booked against, whatever is linked to the item later.
      run("UPDATE dispatch SET state='claimed', claimed_at=?, attempts=attempts+1, background=? WHERE id=? AND state='waiting'", now(), humanLinked(d.item_id) ? 0 : 1, d.id);
      return { id: d.id, jobId: d.job_id };
    });
  }
  const backoff = (attempts) => Math.min(BACKOFF_MAX_MS, 30_000 * 2 ** Math.min(attempts, 5));
  /** The launches an item's label round has had (`work-started` events of this label and round: a handoff names no label). */
  const startsOf = (itemId, labelName, round) => all("SELECT at FROM item_event WHERE item_id=? AND kind='work-started' AND json_extract(data,'$.label')=? AND json_extract(data,'$.round')=? ORDER BY seq", itemId, labelName, round).map((r) => Number(r.at));
  /**
   * The cap on launches, whatever the reason (a retry, a back-off, a limit that lifted): a label round of one item is launched at most
   * `LAUNCHES_PER_ROUND` times and never twice within `LAUNCH_SPACING_MS`. `{ exhausted, count }`, `{ until }`, or null.
   */
  function launchGate(d) {
    const starts = startsOf(d.item_id, labelRow(d.label_id).name, d.round);
    if (starts.length >= LAUNCHES_PER_ROUND) return { exhausted: true, count: starts.length };
    const last = starts.at(-1);
    return last != null && last + LAUNCH_SPACING_MS > now() ? { until: last + LAUNCH_SPACING_MS } : null;
  }
  /** When a task that was launched may be launched again after a retry delay: not before that delay, and not within the spacing of its last launch. */
  const retryAt = (d, delay) => Math.max(now() + delay, (startsOf(d.item_id, labelRow(d.label_id).name, d.round).at(-1) ?? 0) + LAUNCH_SPACING_MS);

  function promptFor(i, lab, round, note) {
    const allowed = parse(lab.next).map((id) => labelRow(id)?.name).filter(Boolean);
    const earlier = all("SELECT note, round FROM item_label WHERE item_id=? AND label_id=? AND note IS NOT NULL ORDER BY round", i.id, lab.id).filter((n) => n.round < round);
    const notes = notesOf(i.id, 5);
    // what the user said to questions on this item since this label's previous round (every one, for a first round): the handler starts from it
    const since = round > 1 ? Number(get("SELECT COALESCE(MAX(seq),0) AS s FROM item_event WHERE item_id=? AND kind='label-added' AND json_extract(data,'$.label')=? AND json_extract(data,'$.round')=?", i.id, lab.name, round - 1).s) : 0;
    const said = all("SELECT at, data FROM item_event WHERE item_id=? AND kind='answered' AND json_extract(data,'$.by')='you' AND seq>? ORDER BY seq DESC LIMIT 3", i.id, since).reverse().map((e) => ({ at: e.at, ...parse(e.data) }));
    const lines = isLook(i) ? gatheredOf(i.id) : [];
    const kept = lines.length ? all("SELECT data FROM item_event WHERE item_id=? AND kind='commented' AND json_extract(data,'$.kept') IS NOT NULL ORDER BY seq", i.id).map((r) => parse(r.data).text) : [];
    return [
      `You are handling "${lab.name}" on item #${i.number} of this project: ${i.title}`,
      `Why it was filed: ${i.why}`,
      ...(lines.length ? ["The lines, all of them:", ...lines.map((l) => `- ${l}`)] : []),
      ...(kept.length ? [`Do only what is worth doing: ${kept.join(" | ")}`] : []),
      ...(note ? [`The note that came with this label: ${note}`] : []),
      ...(round > 1 ? [`This is round ${round}; earlier rounds left: ${earlier.map((e) => oneLine(e.note, 300)).join(" | ") || "no note"}`] : []),
      ...(notes.length ? [`Recent notes on the item: ${notes.map((n) => oneLine(n, 300)).join(" | ")}`] : []),
      ...said.map((a) => (a.dismissed
        ? `The user dismissed a question on this item (${day(a.at)}) as no longer relevant: “${oneLine(a.question, 300)}”.`
        : `The user answered a question on this item (${day(a.at)}): “${oneLine(a.question, 300)}” → “${oneLine(a.answer ?? a.choice, 1000)}”.`)),
      "",
      `When you are done, call tracker_label with item "${i.id}", a note saying what you did and found, and next: ${allowed.length ? `one of ${allowed.map((n) => JSON.stringify(n)).join(", ")}` : "left out, since nothing is listed to follow"}. Commit code you change.`,
      `Anything else you find is not part of this task: don't build it. It may be worth an item (tracker_file). ${FILING_RULE}`,
    ].join("\n");
  }

  /** Work for an item no person is behind (filed by an agent or a routine, no request linked) is background work; the rest is ordinary work. */
  const humanLinked = (itemId) => !!get("SELECT 1 AS x FROM item WHERE id=? AND filer_kind='user'", itemId) || !!get("SELECT 1 AS x FROM item_link WHERE item_id=? AND kind='request' LIMIT 1", itemId);

  const noMachine = new Map(); // dispatch id → until when no machine is asked for it again (a restart costs one round of attempts)
  /**
   * While no slot is free, the due rows already recorded as waiting for one are put off, so no launch is prepared only to be refused;
   * with only a machine free, those no machine may take. Only their time changes (the reason, its "since" and the attempt count stay). A row with no recorded wait, or waiting for something
   * else, is launched as usual and hears the refusal; the launch itself always asks again.
   */
  async function holdSlotWaits() {
    let free;
    try {
      free = await slotFree();
    } catch (e) {
      log.warn?.(`[tracker] couldn't tell whether a task slot is free, so the waiting launches are tried: ${e?.message ?? e}`);
      return;
    }
    let only = null; // every row waiting for a slot
    if (free === "machine") {
      for (const [id, until] of noMachine) if (until <= now()) noMachine.delete(id);
      if (!noMachine.size) return;
      only = JSON.stringify([...noMachine.keys()]);
    } else if (free) return;
    h.tx(() => run(`UPDATE dispatch SET next_at=? WHERE state='waiting' AND next_at<=? AND id IN (SELECT dispatch_id FROM tracker_wait WHERE kind=?)
      AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))`, now() + SLOT_HOLD_MS, now(), WAIT_KINDS.SLOTS, only, only));
  }
  /** A slot freed: the rows refused for want of one are due now, not when their back-off (up to 10 minutes) runs out. In a transaction. */
  const wakeSlotWaits = () => run("UPDATE dispatch SET next_at=? WHERE state='waiting' AND next_at>? AND id IN (SELECT dispatch_id FROM tracker_wait WHERE kind=?)", now(), now(), WAIT_KINDS.SLOTS);

  /**
   * The last run of this row's label round that failed (or was stopped by a plan limit): a launch of the row repeats it, with what its end
   * recorded (the job record may be cleaned up by then). null: a first launch, or the user's own "Run again", which is never gated.
   */
  function repeatedRun(d) {
    if (d.handler === "manta") return null;
    const last = get(`SELECT json_extract(data,'$.jobId') AS jobId, json_extract(data,'$.by') AS by FROM item_event WHERE item_id=? AND json_extract(data,'$.label')=? AND json_extract(data,'$.round')=?
      AND (kind IN ('work-retried','work-limited') OR (kind='work-ended' AND json_extract(data,'$.status')='failed')) ORDER BY seq DESC LIMIT 1`, d.item_id, labelRow(d.label_id).name, d.round);
    if (!last?.jobId || last.by === "you") return null;
    const end = parse(get("SELECT data FROM item_event WHERE item_id=? AND kind='work-ended' AND json_extract(data,'$.jobId')=? ORDER BY seq DESC LIMIT 1", d.item_id, last.jobId)?.data ?? "{}");
    return { jobId: last.jobId, ran: typeof end.started === "boolean" ? { sessionId: end.sessionId, started: end.started } : null };
  }
  /** The gate in front of every repeat this dispatcher makes. False: not now ("checking"), or never (the lead is told and the row ends). */
  async function repeatAllowed(row) {
    const repeated = repeatedRun(row);
    if (!repeated) return true;
    const may = await mayRepeat({ ...repeated, how: "retry" });
    if (may === "yes") return true;
    transact(() => {
      if (may === "checking") return run("UPDATE dispatch SET next_at=? WHERE id=? AND state='waiting'", now() + REPEAT_CHECK_MS, row.id);
      // the row was re-keyed for a repeat that now never launches: it goes back to the failed run's job, which is how that run is found again ("Run again")
      if (!run("UPDATE dispatch SET state='ended', job_id=? WHERE id=? AND state='waiting'", repeated.jobId, row.id).changes) return;
      const i = itemRow(row.item_id), lab = labelRow(row.label_id);
      event(i.id, "end-checked", { kind: "system", id: "dispatcher" }, { dispatchId: row.id, jobId: repeated.jobId }); // judged: clearing the hold must not retry it again
      const why = may === "done" ? "what it sends or releases already went out" : "part of it may already have gone out";
      if (recoveryOwnsFailures && may !== "hold") return; // ("hold": recovery has no row to ask from)
      hold(i.id, TASK_FAILED, `The task for "${lab.name}" on #${i.number} failed and wasn't started again: ${why}`, { kind: "system", id: "dispatcher" }, null, { labelId: lab.id, round: row.round, subject: lab.name });
    });
    return false;
  }

  const dispatching = new Set();
  /** Launches what is due. Safe to call concurrently and from stale candidate lists: each row is claimed by `claimRow`, and the launch carries ids minted when the label committed. */
  async function dispatchDue() {
    const results = [];
    await readRemoved();
    await applyLimits(); // a row whose handler's plan is at its limit waits for the reset: it is never launched to find out
    await readHandedOver();
    await holdSlotWaits();
    for (const row of launchable()) {
      if (dispatching.has(row.id) || !(await repeatAllowed(row))) continue;
      const claim = claimRow(row.id);
      if (!claim) continue;
      dispatching.add(row.id);
      try { results.push(await launchRow(claim)); } finally { dispatching.delete(row.id); }
      await holdSlotWaits(); // that launch may have taken the last slot
    }
    wrote({ kick: false });
    await tellLeads();
    return results;
  }

  /**
   * Plan limits (spec 2026-12-17 §4.B), before anything is launched: every waiting row whose handler's own model is on a plan at its limit
   * is put to wait until the reset time (plus its own spread), whatever it was waiting for before (the budget's "exhausted" rows of a
   * limited plan included); every row on the book whose limit has lifted is made due again, spread over the next minutes. Never swaps a
   * model: the handler stays the one the row names. A handler whose limit can't be read is launched as before.
   */
  async function applyLimits() {
    const UNKNOWN = Symbol("unknown");
    const seen = new Map(); // `${handler}|${provider}` → its limit now, null (none), or UNKNOWN (couldn't be read)
    const limitOf = async (handler, provider) => {
      const key = `${handler}|${provider ?? ""}`;
      if (!seen.has(key)) {
        try { seen.set(key, (await limitForHandler(handler, { provider })) ?? null); } catch (e) { log.warn?.(`[tracker] couldn't read the plan limit of ${handler}: ${e?.message ?? e}`); seen.set(key, UNKNOWN); }
      }
      return seen.get(key);
    };
    // every waiting row of a live item, whether it could start now or not (a held item, a hidden one or one behind a running task is parked too: when it is let go it is already waiting for the reset)
    const waiting = all("SELECT d.* FROM dispatch d JOIN item i ON i.id=d.item_id WHERE d.state='waiting' AND d.handler<>'manta' AND i.state_category IN ('open','active') ORDER BY d.rowid LIMIT 2000");
    const onBook = all("SELECT d.*, tl.provider AS provider, tl.resets_at AS resetsAt, tl.parked_at AS parkedAt FROM tracker_limit tl JOIN dispatch d ON d.id=tl.dispatch_id WHERE d.state='waiting' AND d.handler<>'manta'");
    const limits = new Map(); // row id → its handler's limit now
    for (const d of waiting) if (d.handler !== "manta") limits.set(d.id, await limitOf(d.handler, null));
    const onBookNow = new Map();
    for (const d of onBook) onBookNow.set(d.id, await limitOf(d.handler, d.provider));
    h.tx(() => {
      for (const d of waiting) {
        const limit = limits.get(d.id);
        const fresh = limit && limit !== UNKNOWN && limit.limited ? get("SELECT * FROM dispatch WHERE id=? AND state='waiting'", d.id) : null;
        if (fresh) limitBook.park(fresh, limit);
      }
      limitBook.sweepGone();
      // rows on the book whose wall is down: their stored reset time has passed, or a poller reading taken after they were parked says the plan has room.
      // They start again, spread over the next minutes. No reading (a restart loses the in-memory fact), an unreadable one or a limit still on: left as they are.
      for (const d of onBook) {
        const room = onBookNow.get(d.id);
        if (limits.get(d.id)?.limited) continue; // parked again for a limit that is on now (its stored time was the old one)
        if (room === UNKNOWN || room?.limited || !limitBook.releasable({ resetsAt: d.resetsAt, parkedAt: d.parkedAt }, room)) continue;
        run("UPDATE dispatch SET next_at=MIN(next_at, ?) WHERE id=? AND state='waiting'", now() + jitterOf(d.id), d.id);
        limitBook.forget(d.id);
      }
    });
  }
  /** The lead chats are told what waits for a limit, and when it has reset (limits.mjs). Never throws into a pass. */
  async function tellLeads() {
    try { await limitBook.postDue(postToManta); } catch (e) { log.warn?.(`[tracker] telling the lead chats about a plan limit failed: ${e?.message ?? e}`); }
  }

  /** The event that asked for this round of a step: what the item had before it belongs to earlier work. */
  const askedSeq = (itemId, label, round) => Number(get("SELECT MAX(seq) AS s FROM item_event WHERE item_id=? AND kind='label-added' AND json_extract(data,'$.label')=? AND json_extract(data,'$.round')=?", itemId, label, round)?.s ?? 0);

  /**
   * The commit a later round of a step goes on from (the item was sent back): the newest one an earlier round of it left, in this
   * project, as `{ jobId, commitSha }`. Null for a first round, when no round committed, or when that commit is already in the default branch.
   */
  async function earlierWork(i, lab, round) {
    if (round <= 1) return null;
    const row = get("SELECT data FROM item_event WHERE item_id=? AND kind='code-version' AND json_extract(data,'$.label')=? AND seq<? AND seq>COALESCE((SELECT MAX(seq) FROM item_event WHERE item_id=? AND kind='moved'),0) ORDER BY seq DESC LIMIT 1", i.id, lab.name, askedSeq(i.id, lab.name, round), i.id);
    if (!row) return null;
    const v = parse(row.data);
    if (typeof landed === "function" && (await landed(i.project_slug, [{ commitSha: v.commitSha, branch: v.branch ?? null, directory: v.directory ?? null }], { tips: new Map() })) === true) return null;
    return { jobId: v.jobId, commitSha: v.commitSha };
  }

  async function launchRow(claim) {
    const d = get("SELECT * FROM dispatch WHERE id=?", claim.id);
    const dispatchId = d.id;
    const i = itemRow(d.item_id), lab = labelRow(d.label_id);
    let spec;
    try {
      // a project with no folder will never have one to start in: ask which project instead of trying again
      if (!(await hasFolder(i.project_slug))) return askForProject(d, claim, i);
      if (d.handler === "manta") return await askManta(d, claim, i, lab);
      const sessionId = await trackerSession(i.project_slug);
      // a launch that follows a failed run of the same label round goes on from it, and a later round goes on from the earlier round's commits
      // (the host decides how)
      const earlier = await earlierWork(i, lab, d.round);
      const last = get("SELECT json_extract(data,'$.jobId') AS jobId, json_extract(data,'$.status') AS status FROM item_event WHERE item_id=? AND kind='work-ended' AND json_extract(data,'$.label')=? AND json_extract(data,'$.round')=? ORDER BY seq DESC LIMIT 1", i.id, lab.name, d.round);
      spec = {
        resume: last?.status === "failed" ? last.jobId : (earlier?.jobId ?? null),
        ...(earlier ? { earlier } : {}),
        dispatchId: d.id, itemId: i.id, number: i.number, project: i.project_slug, label: { id: lab.id, name: lab.name }, round: d.round, handler: d.handler,
        ids: { jobId: d.job_id, childSessionId: d.session_id, launchMessageId: d.message_id, completionMessageId: d.completion_message_id },
        trackerSessionId: sessionId, title: i.title, prompt: promptFor(i, lab, d.round, d.note),
        tracker: { itemId: i.id, labelId: lab.id, label: lab.name, round: d.round, dispatchId: d.id, project: i.project_slug, tries: d.attempts },
        // work for an item a person is behind is ordinary work; for one only agents and routines filed, background work (the budget may say wait)
        background: d.background === 1,
      };
    } catch (e) {
      return release(d, claim.jobId, `couldn't prepare the launch: ${e?.message ?? e}`); // release() logs it, once per reason
    }
    let out;
    try { out = await launch(spec); } catch (e) {
      // the outcome of a launch that threw is unknown: the row stays claimed and recover() settles it from the job store by id
      log.warn?.(`[tracker] the launch of #${i.number} ended with an unknown outcome: ${e?.message ?? e}`);
      return { dispatchId, state: "claimed", unknown: true };
    }
    if (out?.ok || out?.code === "ALREADY_STARTED") return started(d.id, claim.jobId, out.sessionId);
    // the work was no longer wanted when the approval came (the item was dropped, the label closed): the row ends; an item only held right now keeps its row
    if (out?.code === "NOT_WANTED") {
      const gone = !wantedEpisode(d);
      h.tx(() => { if (gone) run("UPDATE dispatch SET state='ended' WHERE id=? AND state='claimed' AND job_id=?", d.id, claim.jobId); });
      return gone ? { dispatchId, state: "ended", why: out.error } : release(d, claim.jobId, out.error);
    }
    // the user said no to this task (or an approval timed out): the item waits for the user, the launch is not asked again until it is let go
    if (out?.code === "DECLINED") {
      h.tx(() => {
        if (run("UPDATE dispatch SET state='waiting', claimed_at=NULL WHERE id=? AND state='claimed' AND job_id=?", d.id, claim.jobId).changes) {
          hold(i.id, "scope", out.error ?? `The task for "${lab.name}" on #${i.number} wasn't started`, { kind: "system", id: "dispatcher" });
        }
      });
      return { dispatchId, state: "waiting", held: true };
    }
    if (out?.noMachine) noMachine.set(d.id, now() + NO_MACHINE_MS);
    return release(d, claim.jobId, out?.error ?? "the launch was refused", out?.code);
  }

  /** The row goes back to waiting and its item is held for the user: a held item launches nothing, and the answer moves it to a project with a folder. */
  function askForProject(d, claim, i) {
    h.tx(() => {
      if (!run("UPDATE dispatch SET state='waiting', claimed_at=NULL WHERE id=? AND state='claimed' AND job_id=?", d.id, claim.jobId).changes) return;
      run("DELETE FROM tracker_wait WHERE dispatch_id=?", d.id);
      hold(i.id, "no-project", `#${i.number} is in a project with no folder on this box`, { kind: "system", id: "dispatcher" });
    });
    return { dispatchId: d.id, state: "waiting", held: true };
  }

  /** Is the episode a row stands for still wanted: its item open or active, and this round of its label still open? */
  function wantedEpisode(d) {
    const i = itemRow(d.item_id);
    return !!i && (i.state_category === "open" || i.state_category === "active") && !!get("SELECT 1 AS x FROM item_label WHERE item_id=? AND label_id=? AND round=? AND removed_at IS NULL", d.item_id, d.label_id, d.round);
  }
  /**
   * The check a launch makes after the user's approval and before the task is admitted (delegate's own admission seam): this claim is still
   * the live one, and its item and label round are still wanted and not held. A drop or a closed label during the wait ends the launch.
   */
  function stillWanted({ dispatchId, ids } = {}) {
    const d = get("SELECT * FROM dispatch WHERE id=?", dispatchId);
    if (!d || d.state !== "claimed" || d.job_id !== ids?.jobId) return false;
    return wantedEpisode(d) && !itemRow(d.item_id).held;
  }

  /** A label only Manta handles, with the user's settings allowing it to act: it is asked once, in the project's own chat. The answer closes the label. */
  async function askManta(d, claim, i, lab) {
    // a row made by the user's inline answer (Needs you) carries that answer, and is posted even when no chat of the project is open (one is made)
    const inline = get("SELECT data FROM item_event WHERE item_id=? AND kind='answered' AND json_extract(data,'$.dispatchId')=? ORDER BY seq DESC LIMIT 1", i.id, d.id);
    const said = inline ? parse(inline.data) : null;
    const text = `Item #${i.number} "${oneLine(i.title, 120)}" now has the label "${lab.name}", which only you handle. Do what the user's settings allow for it (merge finished work only as they allow), then close the label with tracker_label (item "${i.id}", a note saying what you did).${said ? ` The user was asked “${oneLine(said.question, 300)}” and answered: “${oneLine(said.answer ?? said.choice, 1000)}”.` : ""}`;
    let out;
    try { out = await postToManta({ project: i.project_slug, messageId: d.message_id, text, itemId: i.id, ...(said ? { createChat: true } : {}) }); } catch (e) {
      return release(d, claim.jobId, `couldn't ask Manta: ${e?.message ?? e}`); // release() logs it, once per reason
    }
    const actor = { kind: "system", id: "dispatcher" };
    h.tx(() => {
      const mine = run("UPDATE dispatch SET state='ended' WHERE id=? AND state='claimed' AND job_id=?", d.id, claim.jobId).changes;
      if (!mine) return;
      if (out?.ok) event(i.id, "commented", actor, { text: `Asked Manta to act on "${lab.name}" in the project's chat` });
      else hold(i.id, "user-visible", `"${lab.name}" on #${i.number} waits for you: no chat of this project is open for Manta to act in`, actor, null, { labelId: lab.id, round: d.round, subject: lab.name });
    });
    return { dispatchId: d.id, state: "ended", asked: !!out?.ok };
  }
  /** The tracker's own question to Manta that a chat turn answers: `{ project, itemId, labelId, round }` (the turn that answers it may close that label), or null. */
  function mantaTurn(messageId) {
    const d = get("SELECT d.*, i.project_slug AS project FROM dispatch d JOIN item i ON i.id=d.item_id WHERE d.handler='manta' AND d.message_id=?", messageId);
    return d ? { project: d.project, itemId: d.item_id, labelId: d.label_id, round: d.round } : null;
  }

  /**
   * The launch row a session handles right now, from the tracker's own record (a row is never pruned, unlike the task list's copy of a finished task):
   * `{ dispatchId, itemId, number, project, labelId, round, handler, jobId, state, open }` — `open`: the label's round is still open — or null. Only
   * the row's CURRENT session counts (a retry mints a new one, which retires the old); a row still waiting has no session yet. A later round
   * that goes on in the same session has a newer row, which is the one. Read-only; what the
   * caller may do is decided where the call is verified, and `label` rechecks the round inside its transaction.
   */
  function roundOfSession(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    const d = get("SELECT d.*, i.number AS number, i.project_slug AS project FROM dispatch d JOIN item i ON i.id=d.item_id WHERE d.session_id=? AND d.state<>'waiting' ORDER BY d.rowid DESC LIMIT 1", sessionId);
    if (!d) return null;
    const open = !!get("SELECT 1 AS x FROM item_label WHERE item_id=? AND label_id=? AND round=? AND removed_at IS NULL", d.item_id, d.label_id, d.round);
    return { dispatchId: d.id, itemId: d.item_id, number: d.number, project: d.project, labelId: d.label_id, round: d.round, handler: d.handler, jobId: d.job_id, state: d.state, open };
  }

  /** The launch is confirmed (or found already made). Only the claim that made it can say so: a row that moved on (ended, relaunched with new ids) is left alone. */
  function started(dispatchId, jobId, sessionId = null) {
    return h.tx(() => {
      const d = get("SELECT * FROM dispatch WHERE id=?", dispatchId);
      if (!d || d.state !== "claimed" || d.job_id !== jobId) return { dispatchId, state: d?.state ?? "gone", stale: true };
      // a launch that went on in an earlier session runs there, not under the id minted for it
      run("UPDATE dispatch SET state='launched', session_id=COALESCE(?,session_id) WHERE id=?", sessionId, dispatchId);
      lastWhy.delete(dispatchId); // a later refusal of this row is news again
      run("DELETE FROM tracker_wait WHERE dispatch_id=?", dispatchId);
      const i = itemRow(d.item_id);
      if (i.state_category === "open") run("UPDATE item SET state_category='active' WHERE id=?", i.id);
      event(i.id, "work-started", { kind: "system", id: "dispatcher" }, { label: labelRow(d.label_id).name, round: d.round, jobId: d.job_id, handler: d.handler });
      return { dispatchId, state: "launched" };
    });
  }
  /**
   * A refused or failed launch goes back to waiting with the same ids; it is never dropped. The reason is logged — once per row and reason,
   * so a row that keeps being refused for the same cause says so once, not on every retry; a different reason, or the same one after the
   * launch went through, is a new line. (A launch that waits for a person or a full box is not an error, but nothing else says why a row
   * isn't moving.)
   */
  const lastWhy = new Map(); // dispatch id → the reason last logged for it
  function release(d, jobId, why, code = null) {
    const reason = String(why ?? "no reason given");
    // the reason is kept on the row (and since when it has been refused), so a page and the sweep can say why it hasn't started
    // (a full box is looked at again within a minute: a slot can free without a task ending)
    const delay = code === "CAPACITY" || code === DISK_LOW_CODE ? Math.min(backoff(d.attempts), SLOT_HOLD_MS) : backoff(d.attempts);
    const released = h.tx(() => {
      const changed = run("UPDATE dispatch SET state='waiting', next_at=?, claimed_at=NULL WHERE id=? AND state='claimed' AND job_id=?", now() + delay, d.id, jobId).changes;
      if (changed) run("INSERT INTO tracker_wait(dispatch_id,kind,reason,since,last_at) VALUES (?,?,?,?,?) ON CONFLICT(dispatch_id) DO UPDATE SET kind=excluded.kind, reason=excluded.reason, last_at=excluded.last_at", d.id, waitKindOf(code), oneLine(reason, 300), now(), now());
      return changed;
    });
    if (released && lastWhy.get(d.id) !== reason) {
      lastWhy.set(d.id, reason);
      const i = itemRow(d.item_id), lab = labelRow(d.label_id);
      log.warn?.(`[tracker] the task for "${lab?.name}" on #${i?.number} (${i?.project_slug}) wasn't started (attempt ${d.attempts}, tried again in ${Math.round(delay / 1000)}s): ${reason}`);
    }
    return { dispatchId: d.id, state: "waiting", why };
  }

  /** Boot and every sweep: claimed rows whose launch we lost track of are settled from the job store by id; launched rows whose job already ended are closed out. */
  async function recover() {
    // a claimed row that no launch of THIS process owns is one a restart (or a launch that threw) left: its outcome is read from the job store
    for (const d of all("SELECT * FROM dispatch WHERE state='claimed'")) {
      if (dispatching.has(d.id)) continue;
      let job;
      try { job = await jobById(d.job_id); } catch (e) { log.warn?.(`[tracker] couldn't read the job store to settle ${d.id}: ${e?.message ?? e}`); continue; }
      // both settlements name the job id that was read: a row that moved on while the store was read is not touched
      if (job?.status === "running" && job.launchState === "placing") continue; // no machine has taken it yet, and it may still be refused and removed
      if (job) started(d.id, d.job_id, job.childSessionID);
      else h.tx(() => run("UPDATE dispatch SET state='waiting', next_at=?, claimed_at=NULL WHERE id=? AND state='claimed' AND job_id=?", now(), d.id, d.job_id));
    }
    for (const d of all("SELECT * FROM dispatch WHERE state='launched'")) {
      let job;
      try { job = await jobById(d.job_id); } catch (e) { log.warn?.(`[tracker] couldn't read the job store for ${d.id}: ${e?.message ?? e}`); continue; }
      if (job && ["done", "failed", "stopped"].includes(job.status)) await jobEnded(job);
    }
    wrote({ kick: false });
  }

  /** A task that keeps dying after every allowed retry (or whose round used its launches): the project's lead is told, with what it said (a held item waits; nothing launches meanwhile). The one function both holds go through. */
  function holdRetriesUsed(i, lab, d, tries, job, actor, cause) {
    if (recoveryOwnsFailures) return;
    const why = oneLine(job.error || job.endReason || "no reason was given", 160);
    hold(i.id, TASK_FAILED, `The task for "${lab.name}" on #${i.number} stopped ${tries + 1} times (tried again ${tries} times), the last time because: ${why}`, actor, cause, { labelId: lab.id, round: d.round, subject: lab.name });
  }

  // Ended rows of the items still open and not held, for the two looks below. It starts from the items (few) and not from the ended rows (every finished
  // task ever): CROSS JOIN keeps that order, and the `+` stops SQLite reading the state index for each item. Ordered as the state index would give them.
  const ENDED_OF_OPEN_ITEM = "FROM item i CROSS JOIN dispatch d ON d.item_id=i.id WHERE +d.state='ended' AND d.handler<>'manta' AND i.held IS NULL AND i.state_category IN ('open','active')";

  /**
   * Rows that ended failed BEFORE retries covered their end (or whose end was never judged), with the label still open and nothing running: the
   * task's record is read once and judged like any end, so work that died silently is retried or put to the user, not left. Each row is looked
   * at once (an `end-checked` event), so a record the job store has since dropped is not asked about on every pass.
   */
  async function retryStrandedEnds() {
    const rows = all(`SELECT d.* ${ENDED_OF_OPEN_ITEM}
      AND EXISTS (SELECT 1 FROM item_label il WHERE il.item_id=d.item_id AND il.label_id=d.label_id AND il.round=d.round AND il.removed_at IS NULL)
      AND EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='work-ended' AND json_extract(e.data,'$.jobId')=d.job_id AND json_extract(e.data,'$.status')='failed')
      AND NOT EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='end-checked' AND json_extract(e.data,'$.dispatchId')=d.id AND json_extract(e.data,'$.jobId')=d.job_id)
      ORDER BY d.next_at, d.rowid`);
    for (const row of rows) {
      let job;
      try { job = await jobById(row.job_id); } catch (e) { log.warn?.(`[tracker] couldn't read the job store for ${row.id}: ${e?.message ?? e}`); continue; }
      transact(() => {
        const d = get("SELECT * FROM dispatch WHERE id=?", row.id);
        const i = d ? itemRow(d.item_id) : null;
        const lab = d ? labelRow(d.label_id) : null;
        const open = d && get("SELECT 1 AS x FROM item_label WHERE item_id=? AND label_id=? AND round=? AND removed_at IS NULL", d.item_id, d.label_id, d.round);
        if (!d || d.state !== "ended" || d.job_id !== row.job_id || !i || i.held || isClosed(i) || !open) return; // moved on while the store was read
        const actor = { kind: "system", id: "dispatcher" };
        event(i.id, "end-checked", actor, { dispatchId: d.id, jobId: d.job_id });
        // A retry needs positive evidence that the task did nothing, and only its record has that (tokens, result, end reason). Records are kept a week: with
        // none, nobody can tell a task that died at once from one that did its work and then failed, and launching it again could repeat what it did outside.
        // So it is not launched again; Manta says so once, in its next reply in the project's chats, and the item stays as it is.
        if (!job) {
          queueNote(i.project_slug ?? "", `unverified-end:${d.id}:${row.job_id}`, "unverified-end",
            `The task for items marked "${lab.name}" on #${i.number} "${oneLine(i.title, 80)}" failed, and its record is gone, so nobody can tell whether it had already done part of the work. It was not started again.`);
          return;
        }
        if (job.status !== "failed" || !isInfrastructureEnd(job)) return;
        const tries = Number(d.relaunched) || 0;
        const limited = limitOfJob(job);
        if (limited) { // it died on its plan's limit: it waits for the reset, it is not a retry (and the lead is told)
          run("UPDATE dispatch SET state='waiting', attempts=0, claimed_at=NULL, job_id=?, session_id=?, message_id=?, completion_message_id=? WHERE id=?", mint("job"), mint("ses"), mint("msg"), mint("msg"), d.id);
          limitBook.park(get("SELECT * FROM dispatch WHERE id=?", d.id), limited, { project: i.project_slug, number: i.number });
          event(i.id, "work-limited", actor, { label: lab.name, round: d.round, provider: limited.provider, until: limited.resetsAt, jobId: row.job_id });
        } else if (tries < RETRY_DELAYS_MS.length) {
          run("UPDATE dispatch SET state='waiting', attempts=0, relaunched=?, next_at=?, claimed_at=NULL, job_id=?, session_id=?, message_id=?, completion_message_id=? WHERE id=?", tries + 1, retryAt(d, RETRY_DELAYS_MS[tries]), mint("job"), mint("ses"), mint("msg"), mint("msg"), d.id);
          event(i.id, "work-retried", actor, { label: lab.name, round: d.round, retry: tries + 1, in: RETRY_DELAYS_MS[tries], jobId: row.job_id });
        } else holdRetriesUsed(i, lab, d, tries, job, actor, null);
      });
    }
  }

  /** "14 h" / "3 h" / "40 min": how long a queued task has waited, in the words a person reads. */
  const waitedText = (ms) => (ms >= HOUR ? `${Math.round(ms / HOUR)} h` : `${Math.max(1, Math.round(ms / 60_000))} min`);
  const WAIT_BECAUSE = Object.freeze({ [WAIT_KINDS.BUDGET]: "the background budget says wait", [WAIT_KINDS.SLOTS]: "every task slot is busy" });
  /** What a queued task's wait is, in one line: how long (since the first refusal) and why (the last refusal). `w` has `kind`, `reason`, `since`. */
  const waitSentence = (i, w, t) => `#${i.number} "${oneLine(i.title, 80)}" has waited ${waitedText(t - w.since)} to start (${WAIT_BECAUSE[w.kind] ?? `the last try failed: ${oneLine(w.reason, 120)}`}).`;
  /**
   * A queued task that has been refused for more than `WAIT_NOTE_AFTER_MS` is said to Manta (the existing one-line note, no hold: a held item cannot
   * launch), once per item per `WAIT_NOTE_EVERY_MS`, with the reason of its last refusal. No model call. Waiting rows that ended up not waiting
   * (started, ended, dropped) lose their reason here.
   */
  function noteLongWaits() {
    const t = now();
    h.tx(() => run("DELETE FROM tracker_wait WHERE dispatch_id NOT IN (SELECT id FROM dispatch WHERE state='waiting')"));
    const rows = all(`SELECT w.dispatch_id AS did, w.kind AS kind, w.reason AS reason, w.since AS since, d.item_id AS itemId FROM tracker_wait w JOIN dispatch d ON d.id=w.dispatch_id JOIN item i ON i.id=d.item_id
      WHERE d.state='waiting' AND w.kind<>'limit' AND i.held IS NULL AND i.state_category IN ('open','active') AND i.project_slug IS NOT NULL AND w.since<=? ORDER BY w.since`, t - WAIT_NOTE_AFTER_MS);
    const said = new Set();
    for (const r of rows) {
      if (said.has(r.itemId) || !wantedEpisode(get("SELECT * FROM dispatch WHERE id=?", r.did))) continue;
      said.add(r.itemId);
      if (get("SELECT MAX(w.noted_at) AS at FROM tracker_wait w JOIN dispatch d ON d.id=w.dispatch_id WHERE d.item_id=?", r.itemId).at > t - WAIT_NOTE_EVERY_MS) continue;
      const i = itemRow(r.itemId);
      h.tx(() => {
        queueNote(i.project_slug, `waiting:${r.did}:${t}`, "waiting", waitSentence(i, r, t), { dispatchId: r.did, itemId: r.itemId });
        run("UPDATE tracker_wait SET noted_at=? WHERE dispatch_id=?", t, r.did);
      });
    }
    return said.size;
  }

  /** The task ran on a machine: it had no worktree here, and its session is not in this box's OpenCode. */
  const onMachine = (job) => job?.place?.on === "machine";
  /** A task ended (idempotent: for one the dispatcher started, only the live launch of a row counts). Any task's end frees a slot. */
  async function jobEnded(job) {
    const ref = job?.tracker;
    const d = (ref?.dispatchId ? get("SELECT * FROM dispatch WHERE id=?", ref.dispatchId) : null) ?? get("SELECT * FROM dispatch WHERE job_id=?", job?.id);
    if (!d || d.job_id !== job.id || d.state === "ended" || d.state === "waiting") {
      // a task someone else started: nothing to record, but its slot is free (the rows put off by `holdSlotWaits` would wait it out)
      if (!job?.tracker) transact(wakeSlotWaits);
      return { handled: false };
    }
    const i = itemRow(d.item_id);
    const seats = await seatsFor(i.project_slug);
    let background = false;
    let settle = null; // the handler ended with its label still open: owed a decision (recorded in this transaction), taken below, outside it (it reads and sends)
    const out = transact(() => {
      const fresh = get("SELECT * FROM dispatch WHERE id=?", d.id);
      // what the launch was admitted as (a row from before it was kept on the row is classified now)
      background = fresh.background == null ? !humanLinked(i.id) : fresh.background === 1;
      if (fresh.job_id !== job.id || fresh.state === "ended" || fresh.state === "waiting") return { handled: false };
      const actor = { kind: "system", id: "dispatcher", jobId: job.id };
      const lab = labelRow(d.label_id);
      const infra = job.status === "failed" && isInfrastructureEnd(job);
      // a task that did nothing because its plan is at its limit (with a reset time on record) waits for that time: no retry is spent, no hold is written
      const limited = infra ? limitOfJob(job) : null;
      // "still open" means THIS round's label: a label closed and added again is a later round's, with a launch of its own
      const open = () => get("SELECT 1 AS x FROM item_label WHERE item_id=? AND label_id=? AND round=? AND removed_at IS NULL", i.id, lab.id, d.round);
      const tries = Number(fresh.relaunched) || 0; // retries already made (rows from before the count read 0 or 1)
      const relaunch = infra && !limited && tries < RETRY_DELAYS_MS.length && open();
      const exhausted = infra && !limited && !relaunch && tries >= RETRY_DELAYS_MS.length;
      run("UPDATE dispatch SET state='ended' WHERE id=?", d.id);
      const ended = event(i.id, "work-ended", actor, { label: lab.name, round: d.round, status: job.status, jobId: job.id, ...(job.status === "failed" ? { error: oneLine(job.error || job.endReason || "", 160), sessionId: job.childSessionID ?? null, started: !!job.childSessionID && job.submittedAt !== null } : {}), ...(relaunch ? { relaunch: true, retry: tries + 1, in: RETRY_DELAYS_MS[tries] } : {}), ...(limited && open() ? { limit: limited.provider, until: limited.resetsAt } : {}) });
      // A code version is a commit the work left that its checkout didn't have when it started (the same fact the request path records):
      // the worktree's head moved off its base, or the first commit of a folder that had none. Only the handler of a one-at-a-time label
      // makes the item's code version, so a parallel handler's commit never runs another label's rule. A task the user stopped delivered nothing:
      // its commit stays on the job record, and no rule moves the item on.
      // (a continued task's checkout started where its FIRST round did: a commit the item already had when this round was asked for isn't new)
      const moved = job.status !== "stopped" && job.endHead && (job.worktree || onMachine(job) ? !!job.baseSha && job.endHead !== job.baseSha : job.startedBare === true)
        && !get("SELECT 1 AS x FROM item_event WHERE item_id=? AND kind='code-version' AND json_extract(data,'$.commitSha')=? AND seq<?", i.id, job.endHead, askedSeq(i.id, lab.name, d.round));
      // A failed task that left its step open didn't finish it: its commit is kept as a fact, but no rule moves the item on (a half-built
      // change is not up for the next step). One whose handler had already closed the step did finish, however it ended.
      if (moved && lab.one_at_a_time) recordCodeVersion(itemRow(i.id), job.endHead, actor, { jobId: job.id, label: lab.name, branch: job.branch ?? null, directory: job.parentDirectory ?? null, endStatus: job.status }, seats, { labelId: lab.id, round: d.round }, { rules: !(job.status === "failed" && open()) });
      const stillOpen = open();
      if (stillOpen && limited) {
        run("UPDATE dispatch SET state='waiting', attempts=0, claimed_at=NULL, job_id=?, session_id=?, message_id=?, completion_message_id=? WHERE id=?", mint("job"), mint("ses"), mint("msg"), mint("msg"), d.id);
        limitBook.park(get("SELECT * FROM dispatch WHERE id=?", d.id), limited, { project: i.project_slug, number: i.number });
      } else if (stillOpen && relaunch) {
        run("UPDATE dispatch SET state='waiting', attempts=0, relaunched=?, next_at=?, claimed_at=NULL, job_id=?, session_id=?, message_id=?, completion_message_id=? WHERE id=?", tries + 1, retryAt(d, RETRY_DELAYS_MS[tries]), mint("job"), mint("ses"), mint("msg"), mint("msg"), d.id);
      } else if (stillOpen && exhausted && !itemRow(i.id).held && !isClosed(itemRow(i.id))) {
        event(i.id, "end-checked", actor, { dispatchId: d.id, jobId: job.id }); // judged here: the later look at ended rows must not hold it again once the user answers
        holdRetriesUsed(i, lab, d, tries, job, actor, ended);
      } else if (stillOpen && job.status === "done" && !isClosed(itemRow(i.id))) {
        // the decision this end owes is written with the end itself, so a failed read, a restart or a crash right here can't lose it. The session
        // is the one of the attempt that ended (a resume gives the same job a new one)
        if (fresh.handler !== "manta") {
          event(i.id, "handler-owed", { kind: "system", id: "dispatcher" }, { dispatchId: d.id, label: lab.name, round: d.round, sessionId: job.childSessionID || fresh.session_id, ...(onMachine(job) ? { machine: true } : {}), ...(job.result ? { report: oneLine(job.result, REPORT_MAX) } : {}) });
          settle = { dispatchId: d.id, cause: ended };
        }
      } else if (!stillOpen) {
        // the handler closed its round (with or without a next label, a code version's rule included): an item left with no label goes to the sorter.
        // A round still open here is settled by the flow above, which enrolls the item only when it ends with no label (see `label`, a late close)
        markNoNextStep(i.id, lab, d.round);
      }
      wakeSlotWaits();
      return { handled: true };
    });
    if (settle) await settleEnded(settle.dispatchId, { job, cause: settle.cause });
    // an agent-only task's real usage is booked on the background budget (a person's task follows ordinary admission and is not)
    if (out.handled && background) {
      try { await chargeBackground(job); } catch (e) { log.warn?.(`[tracker] couldn't book the usage of ${job.id}: ${e?.message ?? e}`); }
    }
    return out;
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // a handler whose job ended with its label still open
  //
  // The job ending is not the handler ending: its session may still run a command it started, and wake again to report. So the label's
  // round is settled only when the session is idle: while it works nothing is held (a late label closes the round, see `label`); once idle
  // it is sent ONE follow-up turn asking what comes next (when the label lists labels that may follow); and only when that turn has run and
  // the session is idle again without the label is the item held, with the handler's last message in the hold.
  // What is owed and what was done is kept as events of the round, so a restart or a repeated pass never loses or repeats a step:
  //   handler-owed   written WITH the job's end: the decision is owed, for this session (the ended attempt's own);
  //   handler-nudged the follow-up is claimed under a minted message id (sending it again is the same message);
  //   handler-settled the item was held.
  // Every pass asks again until the label closes or the item is held. A read that fails is "not known", never "idle".
  // ---------------------------------------------------------------------------------------------------------------------------
  const SYSTEM_DISPATCHER = Object.freeze({ kind: "system", id: "dispatcher" });
  /** A send the session definitely won't take (a 4xx other than timeout / conflict / rate limit). A thrown transport error or a 5xx is just "not delivered yet". */
  const isRefusal = (e) => Number.isInteger(e?.status) && e.status >= 400 && e.status < 500 && ![408, 409, 425, 429].includes(e.status);
  const handlerMarks = (d) => {
    const marks = { owed: null, nudged: null, settled: false };
    for (const e of all("SELECT kind, at, data FROM item_event WHERE item_id=? AND kind IN ('handler-owed','handler-nudged','handler-settled') ORDER BY seq", d.item_id)) {
      const data = parse(e.data);
      if (data.dispatchId !== d.id) continue;
      if (e.kind === "handler-settled") marks.settled = true;
      else marks[e.kind === "handler-owed" ? "owed" : "nudged"] = { at: e.at, sessionId: data.sessionId ?? null, messageId: data.messageId ?? null, report: data.report ?? null, machine: data.machine === true };
    }
    return marks;
  };
  /** Is this ended row's label round still open on an item nobody has held or closed: the only state in which its handler still owes a next label. */
  const owesNext = (d) => {
    const i = itemRow(d.item_id);
    return !!i && !i.held && !isClosed(i) && !!get("SELECT 1 AS x FROM item_label WHERE item_id=? AND label_id=? AND round=? AND removed_at IS NULL", d.item_id, d.label_id, d.round);
  };
  const followUpText = (i, lab, allowed) => `Name what comes next for item #${i.number}: you ended your turn without closing "${lab.name}". Call tracker_label with item "${i.id}", a note saying what you did and found, and next set to one of ${allowed.map((n) => JSON.stringify(n)).join(", ")} (or leave next out if nothing follows).`;

  /**
   * Decides what a handler's ended job means for its still-open label round (see the block comment above). `job`: the record as it ended, given
   * only by the end itself (its `commandsAtEnd` is a fact of that moment; the sweep reads the session instead). Returns what it did.
   */
  async function settleEnded(dispatchId, { job = null, cause = null } = {}) {
    const d = get("SELECT * FROM dispatch WHERE id=?", dispatchId);
    if (!d || d.state !== "ended" || d.handler === "manta" || !owesNext(d)) return { settled: false };
    const marks = handlerMarks(d);
    if (!marks.owed || marks.settled) return { settled: false };
    if (marks.owed.machine) return holdUnnamed(d, { job, cause }); // its session is on a machine: there is none here to look at or ask again
    const i = itemRow(d.item_id), lab = labelRow(d.label_id);
    const sessionId = marks.owed.sessionId || d.session_id;
    let working = !job?.commandsAtEnd?.stopped && (job?.commandsAtEnd?.running?.length ?? 0) > 0; // (stopped ones are not running)
    if (!working && typeof sessionWorking === "function") {
      try { working = (await sessionWorking({ sessionId, jobId: d.job_id })) === true; } catch (e) {
        // not knowing is not "idle": nothing is held or sent on a read that failed; the next pass asks again
        log.warn?.(`[tracker] couldn't tell whether the handler of "${lab.name}" on #${i.number} is still working: ${e?.message ?? e}`);
        return { settled: false, unknown: true };
      }
    }
    if (working) return { settled: false, working: true };
    const allowed = parse(lab.next).map((id) => labelRow(id)?.name).filter(Boolean);
    // Sends the follow-up. `refused`: the session definitely won't take it (the error is returned); any other failure is "not delivered yet".
    const send = async (messageId) => {
      try {
        await nudge({ sessionId, messageId, text: followUpText(i, lab, allowed), itemId: i.id, project: i.project_slug });
        return {};
      } catch (e) {
        log.warn?.(`[tracker] the follow-up to the handler of "${lab.name}" on #${i.number} couldn't be sent (${isRefusal(e) ? "refused" : "it is looked for again on the next pass"}): ${e?.message ?? e}`);
        return isRefusal(e) ? { refused: e } : {};
      }
    };
    if (!marks.nudged) {
      if (!allowed.length || typeof nudge !== "function" || typeof nudgeState !== "function") return holdUnnamed(d, { job, cause });
      const messageId = mint("msg");
      // claimed BEFORE it is sent, under its own message id: a crash, a failed send or a repeated pass never leads to a second turn for this
      // round, and a send that didn't happen is made again, as the same message
      const mine = transact(() => {
        if (!owesNext(d) || handlerMarks(d).nudged || handlerMarks(d).settled) return false; // a concurrent pass got here first
        event(i.id, "handler-nudged", SYSTEM_DISPATCHER, { dispatchId: d.id, label: lab.name, round: d.round, messageId, sessionId });
        return true;
      });
      if (!mine) return { settled: false };
      const sent = await send(messageId);
      if (sent.refused) return holdUnnamed(d, { job, cause, sessionId, sendError: sent.refused?.message ?? "the follow-up was refused" });
      return { settled: false, nudged: true };
    }
    // The follow-up was claimed. Held only when its turn has ENDED with no label, or when it definitely can't be delivered. The session reading
    // idle and the message being in it is not an ending: the turn may be starting between those two reads, or still be queued behind work.
    let seen;
    try { seen = await nudgeState({ sessionId, messageId: marks.nudged.messageId }); } catch (e) {
      log.warn?.(`[tracker] couldn't tell whether the follow-up to the handler of "${lab.name}" on #${i.number} arrived: ${e?.message ?? e}`);
      return { settled: false, unknown: true };
    }
    if (seen === "answered") return holdUnnamed(d, { job, cause, sessionId });
    // In the session with no finished reply yet: its turn is queued, starting or running. Not an ending, however long it takes; the next pass asks again.
    if (seen === "found") return { settled: false, waiting: true };
    if (seen !== "missing") return { settled: false, unknown: true };
    // Not in the session: not delivered yet (a send the service accepted can still be queued or lost). Sent again under the same message id, which
    // is the same message, on every pass; only a refusal for good ends it.
    const sent = await send(marks.nudged.messageId);
    if (sent.refused) return holdUnnamed(d, { job, cause, sessionId, sendError: sent.refused?.message ?? "the follow-up was refused" });
    return { settled: false, nudged: true };
  }

  /** The item is held because its handler finished without saying what comes next; the hold carries what the handler last said. */
  async function holdUnnamed(d, { job = null, cause = null, sendError = null, sessionId = null } = {}) {
    const marks = handlerMarks(d);
    let report = null;
    if (typeof lastReport === "function" && !marks.owed?.machine) {
      try { report = await lastReport({ sessionId: sessionId || marks.owed?.sessionId || d.session_id, jobId: d.job_id }); } catch (e) { log.warn?.(`[tracker] couldn't read the last report of the handler of ${d.id}: ${e?.message ?? e}`); }
    }
    report = oneLine(report || job?.result || marks.owed?.report || "", REPORT_MAX);
    return transact(() => {
      if (!owesNext(d)) return { settled: false };
      const i = itemRow(d.item_id), lab = labelRow(d.label_id);
      const text = `The handler of "${lab.name}" finished #${i.number} without saying what comes next${sendError ? ` (${oneLine(sendError, 120)})` : ""}${report ? `. Its last report: ${report}` : ""}`;
      hold(i.id, "no-next-label", text, SYSTEM_DISPATCHER, cause, { agent: d.handler, labelId: lab.id, round: d.round });
      event(i.id, "handler-settled", SYSTEM_DISPATCHER, { dispatchId: d.id, label: lab.name, round: d.round });
      return { settled: true, held: true };
    });
  }

  /** Every pass: each round whose end owes a decision (written with the end) and has not been settled is looked at again. */
  async function settleHandlerEnds() {
    const rows = all(`SELECT d.id AS id ${ENDED_OF_OPEN_ITEM}
      AND EXISTS (SELECT 1 FROM item_label il WHERE il.item_id=d.item_id AND il.label_id=d.label_id AND il.round=d.round AND il.removed_at IS NULL)
      AND EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='handler-owed' AND json_extract(e.data,'$.dispatchId')=d.id)
      AND NOT EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='handler-settled' AND json_extract(e.data,'$.dispatchId')=d.id)
      ORDER BY d.next_at, d.rowid`);
    for (const r of rows) {
      try { await settleEnded(r.id); } catch (e) { log.warn?.(`[tracker] couldn't settle the end of ${r.id}: ${e?.message ?? e}`); }
    }
  }

  /** A handoff that names an item: the task is linked to it (and to the request it came from, when there is one). Never part of the launch. */
  async function linkWork({ item, project, jobId, requestId = null, actor = { kind: "you", id: "user" } } = {}) {
    if (!jobId) fail("INVALID", "A link needs the task's id");
    return transact(() => {
      const i = find({ kind: "system", project }, item, { input: { project }, mutate: false });
      run("INSERT OR IGNORE INTO item_link(item_id,kind,ref) VALUES (?,'job',?)", i.id, jobId);
      if (requestId) run("INSERT OR IGNORE INTO item_link(item_id,kind,ref) VALUES (?,'request',?)", i.id, requestId);
      if (i.state_category === "open") run("UPDATE item SET state_category='active' WHERE id=?", i.id);
      event(i.id, "work-started", actor, { jobId, handoff: true, ...(requestId ? { requestId } : {}) });
      return { ok: true, item: view(itemRow(i.id)) };
    });
  }

  /** The tasks linked to an item (a handoff that named it, a dispatch for it): what the topics' floor keeps work on one item together by. Throws when the item is unknown. */
  function jobsOnItem({ item, project = null } = {}) {
    const i = find({ kind: "system", project }, item, { input: { project }, mutate: false });
    return all("SELECT ref AS job FROM item_link WHERE item_id=? AND kind='job' UNION SELECT job_id FROM dispatch WHERE item_id=? AND job_id IS NOT NULL", i.id, i.id).map((r) => r.job);
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // due dates, batches, the sweep
  // ---------------------------------------------------------------------------------------------------------------------------
  /** Dated items whose date has come become visible and due for sorting. */
  function surfaceDue() {
    const due = all("SELECT * FROM item WHERE state_category='open' AND not_before IS NOT NULL AND not_before<=? AND sort_due_at IS NULL AND project_slug IS NOT NULL AND id NOT IN (SELECT item_id FROM item_event WHERE kind='due')", now());
    if (!due.length) return 0;
    transact(() => {
      for (const i of due) {
        run("UPDATE item SET sort_due_at=? WHERE id=?", now(), i.id);
        event(i.id, "due", { kind: "system", id: "date" }, { notBefore: i.not_before });
      }
    });
    return due.length;
  }

  const batchBackoff = new Map(); // `${kind}:${project}` → retry time (memory only: the durable due markers stay)
  const sorterCaller = (slug) => ({ kind: "sorter", id: slug ?? "manta" });
  const chaserCaller = (slug) => ({ kind: "chaser", id: slug ?? "manta" });
  // the agent that fills a project's `sort` or `chase`; null when Manta holds it (no row, or the user gave it back to Manta)
  const dutyAgent = (project, duty) => {
    const slug = get("SELECT agent_slug FROM duty WHERE project_slug=? AND duty=? AND label_id IS NULL", project, duty)?.agent_slug ?? null;
    return slug === "manta" ? null : slug;
  };

  // A model's or git's answer arrives later than the facts it was asked about. It is applied only if the item has had no event since it was
  // read (`seq` is the newest event of the item then); anything newer — an owner change, a hold, a drop, a new label, a new suggestion,
  // progress — wins, and the answer for that item is dropped. The due marker an answer consumes is cleared only if it is the same marker.
  const lastSeq = (itemId) => Number(get("SELECT COALESCE(MAX(seq),0) AS s FROM item_event WHERE item_id=?", itemId).s);
  const staleError = () => new RequestError("STALE", "The item changed while this was being decided, so the answer was dropped", 409);
  const isStale = (e) => e instanceof RequestError && e.code === "STALE";
  const withSeq = (i) => ({ ...i, seq: lastSeq(i.id), due: i.sort_due_at });

  // The background budget said wait (the model was already resolved, so each try costs a model lookup): one answer pauses every sort and chase call.
  const budgetPaused = () => (batchBackoff.get("budget") ?? 0) > now();
  function budgetSaidWait(what, project, answer) {
    batchBackoff.set("budget", now() + BUDGET_RETRY_MS);
    log.warn?.(`[tracker] the background budget says wait (${answer.reason ?? "no reason given"}): the ${what} for ${project} is tried again in ${BUDGET_RETRY_MS / 60_000} minutes`);
  }

  /**
   * What a model call answered, parsed. The runner already asked once more on a stronger model when the first reply didn't parse; a reply it
   * gave up on comes back `schema-invalid` with the text it ended on, so it is read (and logged) like any other unreadable reply.
   */
  function readBatchAnswer(kind, answer) {
    if (typeof answer?.text === "string" && (answer.ok || answer.code === "schema-invalid")) return parseBatchReply(kind, answer.text);
    return { ok: false, why: `the call failed (${answer?.code ?? "no answer"})` };
  }

  /** Entries that parsed but didn't match the format are dropped one by one; this makes their number visible. */
  function reportBadEntries(kind, project, parsed) {
    if (!parsed.bad.length) return;
    log.warn?.(`[tracker] the ${kind} batch for ${project}: ${parsed.bad.length} entries didn't match the format (items ${parsed.bad.map((n) => (Number.isInteger(n) ? `#${n}` : "none")).join(", ")}): ${parsed.rules.map((r) => `${Number.isInteger(r.item) ? `#${r.item}` : "none"} ${r.rule}`).join("; ")}`);
  }

  /** The user's answers to questions about this item in the last `REASK_AFTER_ANSWER_MS`, newest first: `[{ at, reason, text, answer? | dismissed? }]` (the question each one answered, and what the user said when it was said in Needs you). */
  function recentUserAnswers(itemId) {
    const out = [];
    for (const a of all("SELECT seq, at, data FROM item_event WHERE item_id=? AND kind='answered' AND json_extract(actor,'$.kind')='you' AND at>? ORDER BY seq DESC", itemId, now() - REASK_AFTER_ANSWER_MS)) {
      const q = get("SELECT data FROM item_event WHERE item_id=? AND kind='held' AND seq<? ORDER BY seq DESC LIMIT 1", itemId, a.seq);
      const held = q ? parse(q.data) : null;
      const said = parse(a.data);
      if (held?.reason && held.text) out.push({ at: a.at, reason: held.reason, text: held.text, ...(said.dismissed ? { dismissed: true } : said.answer ?? said.choice ? { answer: said.answer ?? said.choice } : {}) });
    }
    return out;
  }
  /** The same question: the same words in the same order once case and punctuation are gone. Anything else (a reversed direction, another target, a negation) is a different question: when in doubt, ask. */
  const sameQuestion = (a, b) => !!normalise(a) && normalise(a) === normalise(b);
  /** What the sorter or chaser is told about an item besides its own notes: the user already answered questions about it. */
  const notesForBatch = (i) => [...(isLook(i) ? gatheredOf(i.id) : []), ...notesOf(i.id), ...recentUserAnswers(i.id).slice(0, 3).map((a) => (a.dismissed
    ? `The user dismissed a question about this item on ${day(a.at)} ("${oneLine(a.text, 200)}") as no longer relevant. Don't ask it again.`
    : a.answer ? `The user answered a question about this item on ${day(a.at)} ("${oneLine(a.text, 200)}"): “${oneLine(a.answer, 1000)}”. Act on it.`
    : `The user answered a question about this item on ${day(a.at)} ("${oneLine(a.text, 200)}"). Don't ask it again; act on the answer.`))];
  /** The user's autonomy settings as prompt facts; "" when they can't be read (nothing is claimed then). */
  async function limitsText() {
    try { return renderLimits(await autonomyPolicy()); } catch (e) { log.warn?.(`[tracker] couldn't read the autonomy settings for the batch: ${e?.message ?? e}`); return ""; }
  }

  const reaskedNote = (who) => `The ${who} wanted to ask the user a question they answered within the last 7 days; not asked again.`;
  /** Is this ask the question the user already answered on this item within the last 7 days (same reason and the same question)? */
  const askedAgain = (itemId, ask) => recentUserAnswers(itemId).some((a) => a.reason === ask.reason && sameQuestion(a.text, ask.text));

  async function runSortBatches() {
    if (budgetPaused()) return 0;
    let ran = 0;
    for (const { project_slug: project } of all("SELECT DISTINCT project_slug FROM item WHERE sort_due_at IS NOT NULL AND state_category IN ('open','active') AND project_slug IS NOT NULL")) {
      if (removed.has(project)) continue; // taken off the list: its items stay as they are
      if (budgetPaused()) break; // another project's call was just refused
      const first = get("SELECT MIN(sort_due_at) AS at FROM item WHERE project_slug=? AND sort_due_at IS NOT NULL AND state_category IN ('open','active')", project)?.at;
      if (first == null || first + SORT_DEBOUNCE_MS > now()) continue;
      if ((batchBackoff.get(`sort:${project}`) ?? 0) > now()) continue;
      const due = all(`SELECT * FROM item WHERE project_slug=? AND sort_due_at IS NOT NULL AND state_category IN ('open','active') AND (held IS NULL OR (${HELD_FOR_MANTA})) AND (not_before IS NULL OR not_before<=?) ORDER BY sort_due_at, number`, project, now()).map(withSeq);
      for (let n = 0; n < due.length; n += BATCH_MAX) {
        const r = await sortBatch(project, due.slice(n, n + BATCH_MAX));
        if (r.waiting) break;
        ran += 1;
      }
    }
    return ran;
  }

  /**
   * An item the box filed for a task that was already started (a handoff or launch that named none) is that task, not new work: it gets no step
   * until the user or the chat asks for one. Asking is a suggestion naming a label (a task's, a routine's or the chaser's is not the chat's), and
   * once a label has ever been on the item it is in the tracker's ordinary flow.
   */
  const noStep = (i) => i.filer_kind === "box" && i.filer_id === "launch"
    && !get("SELECT 1 AS x FROM item_label WHERE item_id=? LIMIT 1", i.id)
    && !get(`SELECT 1 AS x FROM item_event WHERE item_id=? AND kind='suggested' AND json_array_length(data,'$.labels')>0
      AND (json_extract(actor,'$.kind') IN ('you','lead') OR (json_extract(actor,'$.kind')='filer' AND json_extract(actor,'$.capKey') IS NULL)) LIMIT 1`, i.id);

  async function sortBatch(project, items) {
    const slug = dutyAgent(project, "sort");
    const seats = await seatsFor(project);
    // the sorter is offered only labels somebody can take here (a label nobody can handle would be refused when added)
    const labels = labelsOfProject(project).filter((l) => handlerOf(l, seats) !== null);
    const owners = [...new Set(labels.flatMap((l) => parse(l.handlers)).filter((s) => s !== "manta" && seats[s]))];
    let instructions = "";
    try { instructions = await instructionsFor("sort", project, slug); } catch (e) { log.warn?.(`[tracker] couldn't read the sorter's instructions: ${e?.message ?? e}`); }
    const others = all(`SELECT number AS item, title FROM item WHERE project_slug=? AND state_category IN ('open','active') AND NOT (filer_kind='box' AND filer_id='look') AND (not_before IS NULL OR not_before<=?) AND id NOT IN (${items.map(() => "?").join(",")}) ORDER BY updated_at DESC, number DESC LIMIT ?`, project, now(), ...items.map((i) => i.id), OTHER_ITEMS_MAX);
    const prompt = buildSortPrompt({ others, instructions, limits: await limitsText(), labels: labels.map((l) => l.name), owners, items: items.map((i) => ({ ...view(i), number: i.number, filerKind: i.filer_kind, noStep: noStep(i), gathered: isLook(i), serious: seriousOf(i.id), notes: notesForBatch(i), stopped: i.held && heldForManta(parse(i.held)) ? parse(i.held).text : null })) });
    const heldSeq = new Map(items.filter((i) => heldForManta(i.held ? parse(i.held) : null)).map((i) => [i.id, latestHeld(i.id)?.seq ?? 0])); // the hold the sorter is shown
    const answer = await ask(prompt, { kind: "sort" });
    // the budget says no: nothing is lost, the items stay due and the next pass asks again
    if (!answer?.ok && answer?.code === "budget") { budgetSaidWait("sort batch", project, answer); return { waiting: true }; }
    const parsed = readBatchAnswer("sort", answer);
    if (!parsed.ok) {
      log.warn?.(`[tracker] the sort batch for ${project} was discarded: ${parsed.why}${typeof answer?.text === "string" ? ` (reply began: ${replyExcerpt(answer.text)})` : ""}`);
      batchBackoff.set(`sort:${project}`, now() + BATCH_RETRY_MS);
      return { waiting: true };
    }
    reportBadEntries("sort", project, parsed);
    const byNumber = new Map(items.map((i) => [i.number, i]));
    const outcome = new Map(); // item id → "applied" | "left" (nothing the sorter may do settles its hold) | "stale" | "invalid"
    // merges last: the line a merge leaves on its target is a new event, which would turn a choice about that target stale
    for (const c of [...parsed.choices].sort((a, b) => (a.mergeInto !== undefined) - (b.mergeInto !== undefined))) {
      const item = byNumber.get(c.item);
      if (!item) continue;
      try { outcome.set(item.id, (await applySortChoice(sorterCaller(slug), item, c, labels, owners, seats)) === false ? "left" : "applied"); } catch (e) {
        if (!(e instanceof RequestError)) throw e;
        outcome.set(item.id, isStale(e) ? "stale" : "invalid");
        log.warn?.(`[tracker] a sorter choice for #${item.number} was discarded: ${e.message}`);
      }
    }
    // The due marker an item had when it was read is cleared once it had its turn; one whose choice was discarded stays unsorted and the chaser
    // covers it when its time is up. An item that changed meanwhile keeps its marker (its newer wake is not ours to clear).
    if ([...outcome.values()].includes("invalid")) batchBackoff.set(`sort:${project}`, now() + BATCH_RETRY_MS);
    transact(() => {
      for (const i of items) {
        const o = outcome.get(i.id);
        // The sorter's one pass: a hold it was shown and made no applied choice about (left out of its reply, or a choice that was discarded) is the lead's now.
        // A hold that was replaced meanwhile is a different one: the sorter hasn't seen it.
        const row = itemRow(i.id);
        if (o !== "applied" && heldSeq.has(i.id) && heldForManta(row.held ? parse(row.held) : null) && latestHeld(i.id)?.seq === heldSeq.get(i.id)) { handToLead(row, "the sorter had its pass and made no choice for it"); continue; }
        // a stale answer, or a choice that was discarded as invalid, did no useful work: the item keeps its wake (the pause before the next try is in memory)
        if (o === "stale" || o === "invalid" || row.sort_due_at !== i.due) continue;
        if (o !== "applied" && lastSeq(i.id) !== i.seq) continue;
        run("UPDATE item SET sort_due_at=NULL WHERE id=? AND sort_due_at=?", i.id, i.due);
      }
    });
    return { waiting: false };
  }

  async function applySortChoice(caller, item, c, labels, owners, seats) {
    const kinds = ["priority", "mergeInto", "drop", "close", "ask"].filter((k) => c[k] !== undefined);
    if (kinds.length !== 1) fail("INVALID", "one choice per item");
    const into = c.mergeInto !== undefined ? get("SELECT * FROM item WHERE project_slug=? AND number=?", item.project_slug, c.mergeInto) : null;
    if (c.mergeInto !== undefined && (!into || into.id === item.id || ["done", "dropped"].includes(into.state_category))) fail("INVALID", "unknown or closed merge target");
    const weighty = (i) => i.filer_kind === "user" || seriousOf(i.id) !== null;
    if (into && weighty(item) && !weighty(into)) fail("INVALID", "the user's item, or a serious one, is not merged into a lesser one");
    if (into && (isLook(item) || isLook(into))) fail("INVALID", "a look item is dropped or kept, never merged: its lines would be lost from view");
    const named = (c.labels ?? []).map((n) => {
      const l = labels.find((x) => sameName(x.name, n));
      if (!l) fail("INVALID", `unknown label "${n}"`);
      return l;
    });
    if (c.owner != null && !owners.includes(c.owner)) fail("INVALID", `unknown owner "${c.owner}"`);
    if (c.priority !== undefined) {
      const stepless = noStep(item);
      // a hold is settled by picking the next step: with none to pick, nothing is written (a change would lapse it) and it goes to the lead
      if (stepless && heldForManta(item.held ? parse(item.held) : null)) return false;
      const adds = stepless ? [] : named;
      need(caller, "set-priority");
      if (c.owner !== undefined) need(caller, "set-owner");
      if (adds.length) need(caller, "label-add");
      transact(() => {
        if (lastSeq(item.id) !== item.seq) throw staleError();
        const actor = actorOf(caller);
        const row = itemRow(item.id);
        if (row.state_category === "done" || row.state_category === "dropped") return;
        settleMantaHold(row, actor, seats);
        if (c.owner !== undefined && (c.owner ?? null) !== (row.owner ?? null)) { run("UPDATE item SET owner=? WHERE id=?", c.owner, item.id); event(item.id, "owner-set", actor, { owner: c.owner }); }
        run("UPDATE item SET priority=? WHERE id=?", c.priority, item.id);
        event(item.id, "priority-set", actor, { priority: c.priority });
        if (oneLine(c.note, 1000) && isLook(row)) commentTx(actor, item.id, oneLine(c.note, 1000), { kept: true });
        applyingPick = true;
        try { for (const l of adds) addLabel(itemRow(item.id), l, actor, { seats }); } finally { applyingPick = false; }
      });
    } else if (c.mergeInto !== undefined) {
      await set(caller, { item: item.id, mergeInto: into.id }, { expectSeq: item.seq });
    } else if (c.drop !== undefined) {
      await set(caller, { item: item.id, state: "dropped", reason: c.drop.reason }, { expectSeq: item.seq });
    } else if (c.close !== undefined) {
      await set(caller, { item: item.id, state: "done", reason: c.close.reason }, { expectSeq: item.seq });
    } else if (askedAgain(item.id, c.ask)) {
      transact(() => {
        if (lastSeq(item.id) !== item.seq) throw staleError();
        commentTx(actorOf(caller), item.id, reaskedNote("sorter"));
      });
    } else {
      await set(caller, { item: item.id, ask: c.ask }, { expectSeq: item.seq });
    }
  }

  /**
   * The sorter picked a next step for an item the box had paused for it: the step the hold was about is closed (when it is still open), the hold is
   * cleared and the new step follows, all in the sorter's one transaction. Not a new right: it is part of applying the choice.
   */
  function settleMantaHold(row, actor, seats) {
    const held = row.held ? parse(row.held) : null;
    if (!heldForManta(held)) return;
    const open = held.labelId
      ? openLabels(row.id).find((l) => l.id === held.labelId && (held.round == null || l.round === held.round))
      : held.subject ? openLabels(row.id).find((l) => sameName(l.name, held.subject)) : null;
    if (open) removeLabel(itemRow(row.id), labelRow(open.id), actor, { note: "next step picked by the sorter", seats });
    run("UPDATE item SET held=NULL WHERE id=?", row.id);
    event(row.id, "answered", actor, { by: "sorter", reason: held.reason });
  }

  async function runChaseBatches() {
    if (budgetPaused()) return 0;
    let ran = 0;
    const projects = [...new Set(chaseCandidates().map((i) => i.project_slug))];
    for (const project of projects) {
      if (budgetPaused()) break; // another project's call was just refused
      if ((batchBackoff.get(`chase:${project}`) ?? 0) > now()) continue;
      const slug = dutyAgent(project, "chase");
      const candidates = chaseCandidates(project).map(withSeq);
      // covered twice with no progress between: not chased again, the user is asked (only if it is still the same item, still waiting)
      const stuck = candidates.filter((i) => i.chase_count >= CHASES_BEFORE_STUCK);
      if (stuck.length) {
        transact(() => {
          for (const i of stuck) if (lastSeq(i.id) === i.seq && !itemRow(i.id).held) hold(i.id, "stuck", `#${i.number} has been stuck since ${day(i.deadline_at)}`, chaserCaller(slug));
        });
      }
      const items = candidates.filter((i) => i.chase_count < CHASES_BEFORE_STUCK);
      for (let n = 0; n < items.length; n += BATCH_MAX) {
        const r = await chaseBatch(project, slug, items.slice(n, n + BATCH_MAX));
        if (r.waiting) break;
        ran += 1;
      }
    }
    return ran;
  }

  async function chaseBatch(project, slug, items) {
    const labels = labelsOfProject(project);
    let instructions = "";
    try { instructions = await instructionsFor("chase", project, slug); } catch (e) { log.warn?.(`[tracker] couldn't read the chaser's instructions: ${e?.message ?? e}`); }
    const answer = await ask(buildChasePrompt({ instructions, limits: await limitsText(), labels: labels.map((l) => l.name), items: items.map((i) => ({ ...view(i), number: i.number, filerKind: i.filer_kind, notes: notesForBatch(i), idleSince: day(i.updated_at) })) }), { kind: "chase" });
    if (!answer?.ok && answer?.code === "budget") { budgetSaidWait("chase batch", project, answer); return { waiting: true }; }
    const parsed = readBatchAnswer("chase", answer);
    if (!parsed.ok) {
      log.warn?.(`[tracker] the chase batch for ${project} was discarded: ${parsed.why}${typeof answer?.text === "string" ? ` (reply began: ${replyExcerpt(answer.text)})` : ""}`);
      batchBackoff.set(`chase:${project}`, now() + BATCH_RETRY_MS);
      return { waiting: true };
    }
    reportBadEntries("chase", project, parsed);
    const caller = chaserCaller(slug), actor = actorOf(caller);
    const choiceOf = new Map(parsed.choices.map((c) => [c.item, c]));
    for (const item of items) {
      let c = choiceOf.get(item.number) ?? null;
      try {
        for (const n of c?.suggest?.labels ?? []) if (!labels.some((l) => sameName(l.name, n))) fail("INVALID", `unknown label "${n}"`);
      } catch (e) {
        if (!(e instanceof RequestError)) throw e;
        log.warn?.(`[tracker] a chaser choice for #${item.number} was discarded: ${e.message}`);
        c = null;
      }
      try {
        // one transaction per item, against the facts it was read with: a choice for an item that moved meanwhile is dropped, and not counted
        transact(() => {
          if (lastSeq(item.id) !== item.seq) throw staleError();
          if (c?.comment) commentTx(actor, item.id, oneLine(c.comment, 1000));
          if (c?.suggest && ((c.suggest.labels ?? []).length || c.suggest.priority)) suggestTx(actor, itemRow(item.id), { labels: c.suggest.labels ?? [], priority: c.suggest.priority });
          if (c?.ask && askedAgain(item.id, c.ask)) commentTx(actor, item.id, reaskedNote("chaser"));
          else if (c?.ask) hold(item.id, c.ask.reason, c.ask.text, actor, null, askExtra(c.ask));
          // each item covered counts once, whatever the chaser did about it; this is not progress and restarts nothing
          run("UPDATE item SET chase_count=chase_count+1 WHERE id=?", item.id);
          event(item.id, "chased", actor, {});
        });
      } catch (e) {
        if (!isStale(e)) throw e;
        log.warn?.(`[tracker] a chaser choice for #${item.number} was dropped: it changed meanwhile`);
      }
    }
    return { waiting: false };
  }

  /** The labels only Manta handles (the setup says which). */
  const mantaOnlyLabels = () => all("SELECT * FROM label").filter((l) => handlerOf(l, {}) === "manta").map((l) => l.id);
  const finished = createFinishedRule({ get, all });

  /**
   * The items with a code version, no label open and no launch or task under way (read by id when one is being decided). A label only Manta handles
   * (the setup says which: "ready to ship" is one) doesn't count as open here: it asks someone to act on the landing, so it can't also keep the
   * landed check from seeing that it happened. An item the box filed for a task is not one of these: the stricter rule of `finished.mjs` is its own.
   */
  const shipCandidates = (id = null, mantaOnly = mantaOnlyLabels()) => {
    const open = mantaOnly.length ? `il.label_id NOT IN (${mantaOnly.map(() => "?").join(",")})` : "1";
    return all(`SELECT i.* FROM item i WHERE (? IS NULL OR i.id=?) AND i.state_category IN ('open','active') AND i.project_slug IS NOT NULL AND EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=i.id AND e.kind='code-version' AND COALESCE(json_extract(e.data,'$.commitSha'),'')<>'')
    AND NOT EXISTS (SELECT 1 FROM item_label il WHERE il.item_id=i.id AND il.removed_at IS NULL AND ${open}) AND NOT EXISTS (SELECT 1 FROM dispatch d WHERE d.item_id=i.id AND d.state IN ('waiting','claimed','launched'))
    AND NOT EXISTS (SELECT 1 FROM item_run r WHERE r.item_id=i.id AND r.status IN ('queued','running'))`, id, id, ...mantaOnly)
      .filter((i) => !isLaunchItem(i) || finished.isRoutine(i));
  };
  /** The open items the box filed for a launch. */
  const launchItems = () => all("SELECT * FROM item WHERE filer_kind='box' AND filer_id='launch' AND state_category IN ('open','active') AND project_slug IS NOT NULL ORDER BY number");

  const eventVersions = (itemId) => {
    const seen = new Map();
    for (const r of all("SELECT data FROM item_event WHERE item_id=? AND kind='code-version' ORDER BY seq", itemId)) { const v = parse(r.data); if (v.commitSha) seen.set(v.commitSha, { commitSha: v.commitSha, branch: v.branch ?? null, directory: v.directory ?? null }); }
    return [...seen.values()];
  };
  /** What would close this item now, but for the landed check: `{ task, versions }` (`task`: a launch item); null when it stays open. */
  function closable(id, cards, mantaOnly = mantaOnlyLabels()) {
    const i = itemRow(id);
    if (i && isLaunchItem(i) && !finished.isRoutine(i)) {
      if (i.state_category !== "open" && i.state_category !== "active") return null;
      const out = finished.judge(i, { cards, mantaOnly });
      return out.why ? null : { task: true, versions: out.versions };
    }
    return shipCandidates(id, mantaOnly).length ? { task: false, versions: eventVersions(id) } : null;
  }

  /** The open question cards; null when they can't be read (no launch item is closed then). */
  async function readCards() {
    try { return await openQuestions(); } catch (e) { log.warn?.(`[tracker] couldn't read the open question cards, so no task's item is closed: ${e?.message ?? e}`); return null; }
  }
  async function hasLanded(i, versions, pass) {
    if (typeof landed !== "function") return false;
    try { return (await landed(i.project_slug, versions, pass)) === true; } catch (e) { log.warn?.(`[tracker] couldn't check whether #${i.number} landed: ${e?.message ?? e}`); return false; }
  }

  /** How many items the closing pass decides on before it lets the rest of the server run: it reads the store for each, on the main thread. */
  const ITEMS_PER_TURN = 10;
  const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
  const checkedAt = new Map(); // item id → when the landed check last answered for it: a pass with more items than it may ask git about starts at the oldest

  /**
   * One closing pass. An item whose code versions are all in the project's default branch (the landed check Fleet uses, squash merges included) is
   * done; so is a task's item whose work finished and left nothing to merge.
   */
  async function shippedSweep() {
    const cards = await readCards();
    const pass = { tips: new Map(), uncached: 0, skipped: false }; // the landed check reads each repository's default-branch tip once per pass, and asks git about a bounded number of items
    let n = 0;
    // one query per label, so read once for the first decision on every item; the closing transaction reads them again
    const mantaOnly = mantaOnlyLabels();
    const shippable = new Set(shipCandidates(null, mantaOnly).map((i) => i.id));
    const ids = new Set([...shippable, ...launchItems().map((i) => i.id)]);
    for (const [turn, id] of [...ids].sort((a, b) => (checkedAt.get(a) ?? 0) - (checkedAt.get(b) ?? 0)).entries()) {
      if (turn && turn % ITEMS_PER_TURN === 0) await nextTurn();
      const first = shippable.has(id) ? { task: false, versions: eventVersions(id) } : closable(id, cards, mantaOnly); // (the list already decided for the first kind: it is not read again per item)
      if (!first) continue;
      const i = withSeq(itemRow(id));
      if (first.versions.length) {
        pass.skipped = false;
        const ok = await hasLanded(i, first.versions, pass);
        if (!pass.skipped) checkedAt.set(id, now());
        if (!ok) continue;
      }
      const done = transact(() => {
        // the answer is about the item as it was when asked: a label added, a drop, a hold or a comment since means it is not applied
        if (lastSeq(i.id) !== i.seq) return false;
        const again = closable(i.id, cards);
        if (!again || again.versions.length !== first.versions.length) return false;
        const merged = first.versions.length > 0;
        const actor = { kind: "system", id: merged ? "landed" : "finished" };
        lapseUserHold(itemRow(i.id), "the item is done");
        // the labels only Manta handles asked for what has now happened: they close with the item
        for (const l of openLabels(i.id)) removeLabel(itemRow(i.id), labelRow(l.id), actor, { note: "shipped" });
        run("UPDATE item SET state_category='done', held=NULL, sort_due_at=NULL WHERE id=?", i.id);
        if (merged) event(i.id, "shipped", actor, { commits: first.versions.map((v) => v.commitSha) });
        const reason = !first.task ? null : merged ? "the task's work is on the default branch" : "the task finished; nothing to merge";
        event(i.id, "state-set", actor, { state: "done", ...(reason ? { reason } : {}) });
        return true;
      });
      if (done) n += 1;
    }
    return n;
  }

  /**
   * The closing rule's answer for every launch item, writing nothing (the coverage check's dry run): what would close and why, why the rest stays
   * open, and any item the box closed whose commits are not on the default branch.
   */
  async function finishedPlan() {
    const cards = await readCards();
    const pass = { tips: new Map() };
    const mantaOnly = mantaOnlyLabels();
    const line = (i, why) => ({ id: i.id, number: i.number, project: i.project_slug, title: i.title, why });
    const out = { close: [], open: [], closedUnlanded: [] };
    for (const i of launchItems()) {
      const v = finished.judge(i, { cards, mantaOnly });
      if (v.why) out.open.push(line(i, v.why));
      else if (!v.versions.length) out.close.push(line(i, "the task finished; nothing to merge"));
      else if (await hasLanded(i, v.versions, pass)) out.close.push(line(i, "the task's work is on the default branch"));
      else out.open.push(line(i, WHY.UNLANDED));
    }
    const closed = all(`SELECT * FROM item i WHERE filer_kind='box' AND filer_id='launch' AND state_category='done' AND project_slug IS NOT NULL
      AND (SELECT json_extract(actor,'$.id') FROM item_event e WHERE e.item_id=i.id AND e.kind='state-set' ORDER BY e.seq DESC LIMIT 1) IN ('landed','finished')`);
    for (const i of closed) {
      const versions = finished.judge({ ...i, held: null }, { cards, mantaOnly }).versions ?? eventVersions(i.id);
      if (versions.length && !(await hasLanded(i, versions, pass))) out.closedUnlanded.push(line(i, WHY.UNLANDED));
    }
    return out;
  }

  /**
   * The one look at what was noted on a finished item: the box files ONE child holding those lines, which the sorter drops or keeps. By the facts,
   * so it covers every way an item becomes done; once per item ever (its `look-filed` event). An item merged away gets none itself: its lines are
   * looked at with its survivor's. A look item gets none.
   */
  function fileLooks() {
    const sources = new Map(); // the surviving item's id → the ids whose lines are its own
    for (const r of all("SELECT DISTINCT item_id AS id FROM item_event WHERE kind='commented' AND json_extract(data,'$.finding') IS NOT NULL")) {
      const own = itemRow(r.id);
      const item = survivorOf(own);
      if (isLook(own) && item.id !== own.id) continue;
      sources.set(item.id, [...(sources.get(item.id) ?? []), own.id]);
    }
    for (const [id, ids] of sources) {
      const i = itemRow(id);
      if (i.state_category !== "done" || i.project_slug == null || isLook(i) || removed.has(i.project_slug)) continue;
      if (get("SELECT 1 AS x FROM item_event WHERE item_id=? AND kind='look-filed'", id)) continue; // before the transaction: each one costs a read of the whole store
      let lookId = null;
      transact(() => {
        const lines = all(`SELECT data FROM item_event WHERE item_id IN (${ids.map(() => "?").join(",")}) AND kind='commented' AND json_extract(data,'$.finding') IS NOT NULL ORDER BY seq`, ...ids).map((r) => parse(r.data).text);
        const actor = { kind: "system", id: "look" };
        const filed = insertItem({
          project: i.project_slug, parentId: id, filerKind: "box", filerId: "look", key: `look:${id}`, suggested: { labels: [], priority: null },
          title: `Look at what was found while working on #${i.number}`,
          why: `#${i.number} "${oneLine(i.title, 120)}" is done. ${lines.length} line(s) noted while it was worked on are in this item's notes. Read them all together; drop this unless something there is worth doing now.`,
        });
        event(filed.id, "created", actor, { title: filed.title, why: filed.why, suggested: { labels: [], priority: null }, parent: i.number, notBefore: null });
        for (const text of lines) event(filed.id, "commented", actor, { text, gathered: true });
        event(id, "look-filed", actor, { item: filed.number });
        lookId = filed.id;
      });
      if (lookId) void tieItem(lookId, { item: id }); // (in the background: this pass is synchronous, and tieItem never throws)
    }
  }

  /**
   * A question for the user that the work has overtaken lapses (`answered {by:"facts"}`; a new hold brings it back): the item closed or dropped, a
   * work event came after the hold was written, or the label round the hold was about has been closed. A hold the project's lead owns lapses on any
   * movement after it (`LEAD_MOVES`). Only the facts decide; no model, no clock.
   */
  function lapseHolds() {
    const stale = [];
    for (const i of all("SELECT * FROM item WHERE held IS NOT NULL AND project_slug IS NOT NULL")) {
      const held = parse(i.held);
      const asked = get("SELECT seq, json_extract(actor,'$.jobId') AS jobId FROM item_event WHERE item_id=? AND kind='held' ORDER BY seq DESC LIMIT 1", i.id);
      const since = asked?.seq;
      if (ownedByLead(held)) {
        // the lead's hold lapses on any movement after it (spec 2026-12-17 needs-you-signal §4.3); a comment or a chaser's pass is not movement
        const why = isClosed(i) ? `the item is ${i.state_category}` : since != null && get(`SELECT 1 AS x FROM item_event WHERE item_id=? AND seq>? AND ${LEAD_MOVES} LIMIT 1`, i.id, since) ? "the item moved on since it was handed to the lead" : null;
        if (why) stale.push({ id: i.id, why });
        continue;
      }
      if (!holdIsForUser(held)) continue;
      // A hold about a step (an approval, a task that kept dying) stays while that step is open: the report that closed the step before it and the
      // task's own end are not "the work moved on". Only the step closing, or the item closing, settles it.
      // Nor is the end of the very task that asked: it asks, reports and ends.
      const aboutStep = held.labelId && held.round != null;
      const stepOpen = aboutStep && !!get("SELECT 1 AS x FROM item_label WHERE item_id=? AND label_id=? AND round=? AND removed_at IS NULL", i.id, held.labelId, held.round);
      let why = null;
      if (isClosed(i)) why = `the item is ${i.state_category}`;
      else if (aboutStep && !stepOpen && get("SELECT 1 AS x FROM item_label WHERE item_id=? AND label_id=? AND round=? AND removed_at IS NOT NULL", i.id, held.labelId, held.round)) why = "the step the question was about was closed";
      else if (!stepOpen && since != null && get("SELECT 1 AS x FROM item_event WHERE item_id=? AND seq>? AND json_extract(data,'$.jobId') IS NOT ? AND (kind='work-started' OR (kind='code-version' AND COALESCE(json_extract(data,'$.endStatus'),'done')='done') OR (kind='work-ended' AND json_extract(data,'$.status')='done')) LIMIT 1", i.id, since, asked.jobId ?? "")) why = "work moved on since the question was asked";
      if (why) stale.push({ id: i.id, why });
    }
    if (!stale.length) return 0;
    let n = 0;
    transact(() => {
      for (const { id, why } of stale) {
        if (lapseUserHold(itemRow(id), why)) n += 1;
      }
    });
    return n;
  }

  /** An item still without a project a day after it was filed is the user's to place: held, so it reaches Needs you. */
  function escalateUnplaced() {
    const old = all("SELECT * FROM item WHERE project_slug IS NULL AND state_category='open' AND held IS NULL AND created_at<=?", now() - DAY_MS);
    if (!old.length) return 0;
    transact(() => { for (const i of old) hold(i.id, "no-project", `#${i.number} has no project`, { kind: "system", id: "tracker" }); });
    return old.length;
  }

  /** A hold the sorter had its turn with goes to the project's lead (in a transaction): `manta.leadAt`, one `held-to-lead` event, nothing due for the sorter. */
  function handToLead(row, why) {
    const held = parse(row.held);
    run("UPDATE item SET held=?, sort_due_at=NULL WHERE id=?", json({ ...held, manta: { ...held.manta, leadAt: now() } }), row.id);
    event(row.id, "held-to-lead", { kind: "system", id: "tracker" }, { reason: held.reason, why });
  }

  /**
   * The tracker's bookkeeping holds are the sorter's first. A hold written before this rule (no `manta` mark) is handed to it now: its day starts now.
   * One the sorter didn't settle a day after it reached it goes to the project's lead (`manta.leadAt`; the reason and `since` stay), never to the user.
   */
  function routeMantaHolds() {
    const t = now();
    const rows = all("SELECT * FROM item WHERE state_category IN ('open','active') AND held IS NOT NULL AND project_slug IS NOT NULL").map((i) => ({ i, held: parse(i.held) })).filter((r) => MANTA_HOLD_REASONS.includes(r.held.reason));
    const handOver = rows.filter((r) => !r.held.manta);
    const overdue = rows.filter((r) => heldForManta(r.held) && r.held.manta.since + MANTA_HOLD_DAYS_MS <= t);
    if (!handOver.length && !overdue.length) return 0;
    transact(() => {
      for (const { i, held } of handOver) {
        run("UPDATE item SET held=?, sort_due_at=COALESCE(sort_due_at,?) WHERE id=?", json({ ...held, manta: { since: t } }), t, i.id);
      }
      for (const { i } of overdue) handToLead(i, "the sorter had a day and didn't settle it");
    });
    return handOver.length + overdue.length;
  }

  /**
   * One-time cleanup, by facts only, idempotent (what it moves can't be written again by this code): the holds the old rules sent to the user are the lead's.
   * (1) A bookkeeping hold the old clock had escalated to the user (`manta.escalatedAt`, no `leadAt`). (2) A task's failure written as a question: reason
   * `user-visible` about a label round whose latest hold was written by the dispatcher, with a handler's launch row for that round (a step only Manta handles
   * has none). Each loses `escalatedAt`, `settle`, `refreshes` and its re-check marks, gets `manta.leadAt` and one `held-to-lead` event; a failure is now `task-failed`.
   */
  function moveLegacyHolds() {
    const t = now();
    const moves = [];
    for (const i of all("SELECT * FROM item WHERE state_category IN ('open','active') AND held IS NOT NULL AND project_slug IS NOT NULL")) {
      const held = parse(i.held);
      if (MANTA_HOLD_REASONS.includes(held.reason) && held.manta?.escalatedAt && !held.manta.leadAt) { moves.push({ i, held, reason: held.reason }); continue; }
      if (held.reason !== "user-visible" || held.labelId == null || held.round == null || held.manta) continue;
      const by = latestHeld(i.id)?.actor;
      if (by?.kind !== "system" || by.id !== "dispatcher") continue;
      if (get("SELECT 1 AS x FROM dispatch WHERE item_id=? AND label_id=? AND round=? AND handler<>'manta'", i.id, held.labelId, held.round)) moves.push({ i, held, reason: TASK_FAILED });
    }
    if (!moves.length) return 0;
    transact(() => {
      for (const { i, held, reason } of moves) {
        const rest = { ...held };
        for (const key of ["manta", "settle", "refreshes", "checkedAt", "surfacedAt"]) delete rest[key];
        run("UPDATE item SET held=?, sort_due_at=NULL WHERE id=?", json({ ...rest, reason, manta: { since: held.manta?.since ?? held.since, leadAt: t } }), i.id);
        event(i.id, "held-to-lead", { kind: "system", id: "tracker" }, { reason, why: "the old rules had sent it to the user", cleanup: true });
      }
    });
    return moves.length;
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // Needs you: answer, dismiss, refresh or expire a question the user holds (spec 2026-12-14-needs-you-answer-inline)
  // ---------------------------------------------------------------------------------------------------------------------------
  /** The holds the tracker itself makes (a fact decides them), as opposed to a model's or an agent's own question. */
  const BOX_REASONS = new Set([...MANTA_HOLD_REASONS, "no-project", "duty-conflict"]);
  const latestHeld = (itemId) => {
    const r = get("SELECT seq, actor FROM item_event WHERE item_id=? AND kind='held' ORDER BY seq DESC LIMIT 1", itemId);
    return r ? { seq: Number(r.seq), actor: parse(r.actor) } : null;
  };
  /** Is this hold the box's own (written by the box; a reason only the box has; or one about a step, an approval or a task that kept dying: the step being open is a fact the lapse rules re-test)? The rest were asked by a model, an agent or the lead. */
  const holdMadeByBox = (itemId, held) => BOX_REASONS.has(held.reason) || held.labelId != null || latestHeld(itemId)?.actor?.kind === "system";

  /**
   * What happens to the user's answer, the first route that applies:
   *   apply       a question the box can settle itself with the choice (which project; who sorts or chases)
   *   manta-step  the question is about an open step only Manta handles: Manta is asked again, with the answer
   *   resume      a task is queued for the item (clearing the hold lets it start), or the question was asked by the handler of a step that is
   *               still open with nothing running: that step is done again, for the same handler
   *   sorter      anything else (the name stays on the wire): the answer is posted to the project's lead chat, which carries it out (the sorter can't close, split or relaunch)
   * `agent` is a slug (the agents' side words it as a name); `how` says which resume it is.
   */
  function routeOf(i, held) {
    if (held.reason === "no-project") return { kind: "apply" };
    const open = held.labelId && held.round != null ? openLabels(i.id).find((l) => l.id === held.labelId && l.round === held.round) : null;
    if (open && handlerOf(labelRow(open.id), {}) === "manta") return { kind: "manta-step", step: open.name, labelId: open.id, round: open.round };
    const waiting = all("SELECT * FROM dispatch WHERE item_id=? AND state='waiting' AND handler<>'manta' ORDER BY rowid", i.id).find((d) => wantedEpisode(d));
    if (waiting) return { kind: "resume", how: "launch", agent: waiting.handler };
    const by = latestHeld(i.id)?.actor;
    if (by?.kind === "duty" && by.jobId) {
      const d = get("SELECT * FROM dispatch WHERE job_id=?", by.jobId);
      if (d && d.state === "ended" && d.handler !== "manta" && wantedEpisode(d) && !get("SELECT 1 AS x FROM dispatch WHERE item_id=? AND label_id=? AND state IN ('claimed','launched')", i.id, d.label_id)) {
        return { kind: "resume", how: "round", agent: d.handler, labelId: d.label_id, round: d.round };
      }
    }
    return { kind: "sorter" };
  }

  /** Why the question the user is answering is no longer the item's open question, as a sentence; null when it still is (the hold is the user's and is the one `holdSeq` names). */
  function staleReason(row, holdSeq) {
    // Manta settled it under the user's settings after the question was listed (and it wasn't undone since): say so first, closed item or not
    const settled = get("SELECT seq, data FROM item_event WHERE item_id=? AND kind='answered' AND seq>? AND json_extract(data,'$.by')='manta' ORDER BY seq DESC LIMIT 1", row.id, holdSeq);
    if (settled && !get("SELECT 1 AS x FROM item_event WHERE item_id=? AND kind='settle-undone' AND seq>?", row.id, settled.seq)) { const why = parse(settled.data).why; return `Manta already settled it${why ? `: ${oneLine(why, 120)}` : ""}`; }
    if (isClosed(row)) return "The item was closed";
    const held = row.held ? parse(row.held) : null;
    if (held) {
      if (latestHeld(row.id)?.seq !== holdSeq) return "The question changed since you opened it";
      return holdIsForUser(held) ? null : "Manta is handling it now";
    }
    const a = get("SELECT data FROM item_event WHERE item_id=? AND kind='answered' AND seq>? ORDER BY seq DESC LIMIT 1", row.id, holdSeq);
    const data = a ? parse(a.data) : {};
    if (data.by === "you") return data.via === "needs-you" ? "It was answered on another device" : "It was answered in a chat";
    if (data.by === "facts") return `It lapsed: ${oneLine(data.why, 120)}`;
    if (data.by === "recheck") return `It expired: ${oneLine(data.why, 120)}`;
    if (data.by === "sorter") return "Manta settled it";
    if (data.by === "manta") return `Manta already settled it${data.why ? `: ${oneLine(data.why, 120)}` : ""}`;
    return "It is no longer open";
  }

  /**
   * "Run again" on a failed task (the user's own click, `work:run-again`): the launch row of the failed run goes back to waiting under new ids, with a fresh retry count, exactly as an automatic
   * retry does it, and the dispatcher launches it (so a run exists a moment later and the failure no longer stands: the work feed's rule). Refused, with a sentence for the person, when:
   * the item is closed or waits for their answer; a run of it is queued or running, or a launch of it waits or is claimed; its newest run didn't fail; or that run was not launched by the tracker
   * (a task a conversation handed over has no launch row and no brief the box could start again from). `caller` is the user's.
   */
  function rerun(caller, input = {}) {
    const row = find(caller, input.item, { input });
    // an id names the item whatever project the caller says: a call that names another project than the item's is for no item at all
    if (input.project != null && row.project_slug !== input.project) fail("NOT_FOUND", `No item ${input.item} in this project`, 404);
    return transact(() => {
      const i = itemRow(row.id);
      if (isClosed(i)) fail("INVALID", `#${i.number} is closed, so it can't run again`);
      if (i.held) fail("INVALID", `#${i.number} is waiting for your answer first`);
      if (get("SELECT 1 AS x FROM item_run WHERE item_id=? AND status IN ('queued','running')", i.id) || get("SELECT 1 AS x FROM dispatch WHERE item_id=? AND state IN ('waiting','claimed','launched')", i.id)) {
        fail("CONFLICT", `A run of #${i.number} is already queued or running`, 409);
      }
      const last = get("SELECT job_id, status FROM item_run WHERE item_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1", i.id);
      if (!last || last.status !== "failed") fail("INVALID", `The last run of #${i.number} didn't fail, so there is nothing to run again`);
      const d = get("SELECT * FROM dispatch WHERE job_id=? AND state='ended' AND handler<>'manta'", last.job_id);
      if (!d || !wantedEpisode(d)) fail("INVALID", `#${i.number} wasn't started by the tracker, so the box can't start it again from here. Ask Manta in the project's conversation to run it again`);
      run("UPDATE dispatch SET state='waiting', attempts=0, relaunched=0, next_at=?, claimed_at=NULL, job_id=?, session_id=?, message_id=?, completion_message_id=? WHERE id=?", now(), mint("job"), mint("ses"), mint("msg"), mint("msg"), d.id);
      event(i.id, "work-retried", actorOf(caller), { label: labelRow(d.label_id).name, round: d.round, retry: 0, by: "you", jobId: last.job_id });
      return { ok: true };
    });
  }

  /** Asks Manta again about a round of a label only it handles: the round's launch row goes back to waiting under new ids (one row per round), or one is made when the round never had it. Returns the row's id. */
  function requeueManta(i, lab, round) {
    const d = get("SELECT * FROM dispatch WHERE item_id=? AND label_id=? AND round=?", i.id, lab.id, round);
    if (!d) { queueLaunch(i, lab, round, "manta", null); return get("SELECT id FROM dispatch WHERE item_id=? AND label_id=? AND round=?", i.id, lab.id, round).id; }
    if (d.state === "claimed") fail("UNAVAILABLE", "Manta is being asked about this step right now. Try again in a moment", 503);
    if (d.state === "ended") run("UPDATE dispatch SET state='waiting', handler='manta', attempts=0, relaunched=0, next_at=?, claimed_at=NULL, job_id=?, session_id=?, message_id=?, completion_message_id=? WHERE id=?", now(), mint("job"), mint("ses"), mint("msg"), mint("msg"), d.id);
    return d.id;
  }

  const WAIT_ID_DUTY = /^duty:(.+):(sort|chase)$/;
  /** `agents:item-wait-answer` and `agents:item-wait-dismiss`: one transaction that checks the question is still the open one, clears it and records what the user said. */
  async function settleWait(input = {}, { dismiss = false } = {}) {
    const { waitId, holdSeq } = input;
    if (typeof waitId !== "string" || !waitId) fail("INVALID", "Name the question: its waitId");
    if (!Number.isInteger(holdSeq)) fail("INVALID", "holdSeq is the number the question was listed with");
    let answer = null, choice = null;
    if (!dismiss) {
      const typed = input.answer !== undefined && input.answer !== null, picked = input.choice !== undefined && input.choice !== null;
      if (typed === picked) fail("INVALID", "Send either a typed answer or a choice, not both and not neither");
      if (typed) {
        answer = typeof input.answer === "string" ? input.answer.trim() : "";
        if (!answer || answer.length > 1000) fail("INVALID", "An answer is 1 to 1000 characters");
      } else {
        choice = typeof input.choice === "string" ? input.choice : "";
        if (!choice || choice.length > 200) fail("INVALID", "The choice is missing");
      }
    }
    // a spoken answer the person hasn't confirmed: refused before anything is read for it, projects created or posted
    const readPolicy = async () => {
      try { return await autonomyPolicy(); } catch (e) { log.warn?.(`[tracker] couldn't read the autonomy settings for a spoken answer: ${e?.message ?? e}`); return null; }
    };
    const needsTap = async (held, said) => !voiceCovers(actOf(held.act?.kind, await readPolicy(), held.recommended), said);
    // an answer heard in a call has its own lock, which `confirmed` doesn't open
    const call = !dismiss && input.via === VOICE_CALL;
    const lockedInCall = (held, settings) => spokenPick({
      act: actOf(held.act?.kind, settings, held.recommended),
      question: { questions: [{ question: held.text, options: (held.options ?? []).map((label) => ({ label })), multiple: false }] },
      picked: [[choice ?? answer]],
      settings,
    }).tap;
    const spoken = !dismiss && !call && unconfirmedVoice(input);
    const conflict = WAIT_ID_DUTY.exec(waitId);
    if (conflict && (spoken || call)) fail(CONFIRM_REQUIRED.code, CONFIRM_REQUIRED.error, 409);
    if (conflict) return settleConflict({ project: conflict[1], duty: conflict[2], holdSeq, dismiss, choice, typed: answer != null });
    const first = waitId.startsWith("itm_") ? itemRow(waitId) : null;
    if (!first) fail("NOT_FOUND", "This question is gone. Its item may have been merged into another one or removed", 404);
    // what needs reading or waiting for is done before the transaction; the transaction decides again from the facts as they are then
    const held0 = first.held ? parse(first.held) : null;
    const route0 = held0 && holdIsForUser(held0) ? routeOf(first, held0) : null;
    // (only for the question the caller named: a moved-on one is refused as stale below, and `holdSeq` pins what it would do)
    if (spoken && route0 && latestHeld(first.id)?.seq === holdSeq && (await needsTap(held0, choice ?? answer))) fail(CONFIRM_REQUIRED.code, CONFIRM_REQUIRED.error, 409);
    if (call && route0 && latestHeld(first.id)?.seq === holdSeq && lockedInCall(held0, await readPolicy())) fail(CONFIRM_REQUIRED.code, CONFIRM_REQUIRED.error, 409);
    let seats = null;
    if (route0 && !dismiss) {
      if (route0.kind === "manta-step") {
        if (typeof postToManta !== "function") fail("UNAVAILABLE", "Manta can't be asked from here right now", 503);
        try { await folderOf?.(first.project_slug); } catch (e) { fail("UNAVAILABLE", e?.message || "The project's folder couldn't be found", 503); }
      } else if (route0.kind === "sorter" && first.project_slug != null) {
        if (typeof postToManta !== "function") fail("UNAVAILABLE", "Manta can't be asked from here right now", 503);
        try { await folderOf?.(first.project_slug); } catch (e) { fail("UNAVAILABLE", e?.message || "The project's folder couldn't be found", 503); }
      } else if (route0.kind === "resume" && route0.how === "round") seats = await seatsFor(first.project_slug);
      else if (route0.kind === "apply" && choice != null) {
        const known = (await projectChoices()) ?? [];
        if (!known.some((p) => p.slug === choice)) fail("INVALID", "That isn't one of the projects");
        if (await folderless(choice)) fail("INVALID", noFolder);
        await ensureProject(choice);
        if (first.project_slug != null) seats = await seatsFor(choice); // it moves out of its project: its open steps are opened again in the chosen one
      }
    }
    const actor = actorOf({ kind: "you", id: "user" });
    const settingsNow = call ? await readPolicy() : null; // read again: the lock decides inside the transaction
    const done = transact(() => {
      const row = itemRow(first.id);
      const stale = staleReason(row, holdSeq);
      if (stale) fail("STALE", stale, 409);
      const held = parse(row.held);
      if (call && lockedInCall(held, settingsNow)) fail(CONFIRM_REQUIRED.code, CONFIRM_REQUIRED.error, 409);
      const route = routeOf(row, held);
      if (!route0 || route.kind !== route0.kind || (!dismiss && route.kind === "resume" && route.how === "round" && !seats)) fail("STALE", "The question changed while it was being answered", 409);
      if (!dismiss) {
        if (route.kind === "apply" && choice == null) fail("INVALID", "Pick one of the choices");
        if (route.kind !== "apply" && choice != null && !(held.options ?? []).includes(choice)) fail("INVALID", "That isn't one of the options");
      }
      const said = dismiss ? { dismissed: true } : answer != null ? { answer } : { choice };
      const record = (extra = {}) => event(row.id, "answered", actor, { by: "you", via: "needs-you", reason: held.reason, question: held.text, ...said, route: route.kind, ...extra });
      const toSorter = () => run("UPDATE item SET sort_due_at=? WHERE id=?", now(), row.id);
      if (route.kind === "apply") {
        if (dismiss) {
          // an item with no project can't move at all: its one question, dismissed, drops it
          clearHeld(row);
          record();
          run("UPDATE item SET state_category='dropped', drop_reason=?, sort_due_at=NULL WHERE id=?", "dismissed by the user", row.id);
          closeWaiting(row.id);
          event(row.id, "state-set", actor, { state: "dropped", reason: "dismissed by the user" });
        } else {
          if (row.project_slug == null) placeTx(row, choice, actor);
          else moveTx(row, choice, row.project_slug, actor, seats);
          record();
        }
      } else if (route.kind === "manta-step") {
        clearHeld(row);
        if (dismiss) {
          record();
          const lab = labelRow(route.labelId);
          removeLabel(itemRow(row.id), lab, actor, { note: "dismissed by the user" });
          markNoNextStep(row.id, lab);
        } else record({ dispatchId: requeueManta(row, labelRow(route.labelId), route.round) });
      } else if (route.kind === "resume") {
        clearHeld(row);
        record();
        if (route.how === "round") {
          if (dismiss) toSorter();
          else {
            const lab = labelRow(route.labelId);
            removeLabel(itemRow(row.id), lab, actor, { note: "answered by the user", seats });
            addLabel(itemRow(row.id), lab, actor, { seats, soft: true });
          }
        }
      } else if (dismiss || row.project_slug == null) {
        clearHeld(row);
        record();
        toSorter();
      } else {
        // the answer is carried out by the project's lead: one durable message into its chat (sent after this commits; a retry is the same message)
        clearHeld(row);
        record({ route: "lead" });
        run("INSERT OR IGNORE INTO tracker_lead_post(message_id,project_slug,kind,item_id,text,at) VALUES (?,?,?,?,?,?)", leadAnswerMessageId(row.id, holdSeq), row.project_slug, "answer", row.id, leadAnswerText({ number: row.number, title: row.title, question: held.text, said: answer ?? choice }), now());
      }
      return { ok: true, route: route.kind };
    });
    await sendLeadAnswers();
    return done;
  }

  /** A duty conflict (two agents can both sort or chase, nobody chose): the choice is applied as the user's own `tracker_duty`; dismissed, Manta keeps doing it. */
  async function settleConflict({ project, duty: kind, holdSeq, dismiss, choice, typed }) {
    const open = () => get("SELECT rowid AS rid, * FROM tracker_note WHERE rowid=? AND project_slug=? AND kind='conflict' AND json_extract(data,'$.duty')=? AND told_at IS NULL", holdSeq, project, kind);
    const gone = () => !open() || !!get("SELECT 1 AS x FROM duty WHERE project_slug=? AND duty=? AND label_id IS NULL", project, kind);
    if (gone()) fail("STALE", "It was settled already", 409);
    if (dismiss) {
      return transact(() => {
        if (gone()) fail("STALE", "It was settled already", 409);
        run("UPDATE tracker_note SET told_at=? WHERE rowid=? AND told_at IS NULL", now(), holdSeq);
        return { ok: true, route: "apply" };
      });
    }
    if (typed) fail("INVALID", "Pick one of the choices");
    const agents = parse(open().data).agents ?? [];
    if (choice !== "manta" && !agents.includes(choice)) fail("INVALID", "That isn't one of the choices");
    await duty({ kind: "you", id: "user", project }, { duty: kind, project, agent: choice });
    return { ok: true, route: "apply" };
  }

  /** The re-check clock of a hold: when it was last checked, else when it reached the user (a question the sorter had first counts from the day it was sent back). */
  const checkedAtOf = (held) => held.checkedAt ?? held.since;
  const dueForRecheck = (held, t) => holdIsForUser(held) && (held.refreshes ?? 0) < RECHECKS_MAX && t - checkedAtOf(held) >= RECHECK_AFTER_MS;
  /** Keeps a question on the list (in a transaction): one more refresh, surfaced again now, with the reason it still stands. */
  function refreshTx(row, why) {
    const held = parse(row.held);
    const refreshes = (held.refreshes ?? 0) + 1;
    run("UPDATE item SET held=? WHERE id=?", json({ ...held, refreshes, checkedAt: now(), surfacedAt: now() }), row.id);
    event(row.id, "refreshed", { kind: "system", id: "tracker" }, { reason: held.reason, why: oneLine(why, 200), refreshes });
  }
  const dueHolds = (t) => all("SELECT * FROM item WHERE state_category IN ('open','active') AND held IS NOT NULL").filter((i) => dueForRecheck(parse(i.held), t));

  /** Every pass: a question the box itself asked, a day after it was asked or last checked, is kept on the list by the facts alone (the lapse rules already re-test it every pass). At most `RECHECKS_MAX` times. */
  function refreshBoxHolds() {
    const t = now();
    const due = dueHolds(t).filter((i) => holdMadeByBox(i.id, parse(i.held)));
    if (!due.length) return 0;
    transact(() => {
      for (const i of due) {
        const row = itemRow(i.id);
        if (row.held && dueForRecheck(parse(row.held), t)) refreshTx(row, "nothing has moved on since it was asked");
      }
    });
    return due.length;
  }

  /**
   * Every pass: the questions a model, an agent or the lead asked that are due for a look, one tool-less call per project (the sorter's runner and
   * budget class). Per item the model keeps it (refreshed, as above) or lets it expire (`answered {by:"recheck"}`, the item goes to the sorter so it
   * is never left with nothing due). A refused, failed or unreadable answer changes nothing: the questions are due again next pass; a question is
   * never expired for want of an answer.
   */
  async function recheckModelHolds() {
    if (budgetPaused()) return 0;
    const t = now();
    const byProject = new Map();
    for (const i of dueHolds(t)) if (!holdMadeByBox(i.id, parse(i.held))) byProject.set(i.project_slug ?? "", [...(byProject.get(i.project_slug ?? "") ?? []), i]);
    let ran = 0;
    for (const [project, rows] of byProject) {
      if (budgetPaused()) break; // another project's call was just refused
      if ((batchBackoff.get(`recheck:${project}`) ?? 0) > now()) continue;
      const items = rows.sort((a, b) => checkedAtOf(parse(a.held)) - checkedAtOf(parse(b.held)) || a.number - b.number).slice(0, BATCH_MAX).map((i) => ({ ...i, seq: lastSeq(i.id), heldSeq: latestHeld(i.id)?.seq ?? 0 }));
      const prompt = buildRecheckPrompt({ items: items.map((i) => {
        const held = parse(i.held);
        return {
          item: i.number, title: oneLine(i.title, 120), why: oneLine(i.why, 300), question: oneLine(held.text, 300), askedOn: day(held.since),
          since: all("SELECT kind, at, data FROM item_event WHERE item_id=? AND seq>? AND kind NOT IN ('held','refreshed','chased') ORDER BY seq DESC LIMIT 8", i.id, i.heldSeq).reverse().map((e) => {
            const d = parse(e.data);
            return { on: day(e.at), what: e.kind, ...(d.label ? { step: d.label } : {}), ...(d.note ?? d.text ? { note: oneLine(d.note ?? d.text, 160) } : {}) };
          }),
          ...(i.project_slug ? { closedSince: all("SELECT DISTINCT i2.title AS title FROM item i2 JOIN item_event e ON e.item_id=i2.id AND e.kind='state-set' WHERE i2.project_slug=? AND i2.state_category IN ('done','dropped') AND e.at>? ORDER BY e.at DESC LIMIT 10", i.project_slug, held.since).map((r) => oneLine(r.title, 100)) } : {}),
        };
      }) });
      const answer = await ask(prompt, { kind: "recheck" });
      if (!answer?.ok && answer?.code === "budget") { budgetSaidWait("recheck", project || "no project", answer); break; }
      const parsed = readBatchAnswer("recheck", answer);
      if (!parsed.ok) {
        log.warn?.(`[tracker] the recheck for ${project || "items with no project"} was discarded: ${parsed.why}${typeof answer?.text === "string" ? ` (reply began: ${replyExcerpt(answer.text)})` : ""}`);
        batchBackoff.set(`recheck:${project}`, now() + BATCH_RETRY_MS);
        continue;
      }
      reportBadEntries("recheck", project || "no project", parsed);
      ran += 1;
      const choiceOf = new Map(parsed.choices.map((c) => [c.item, c]));
      for (const item of items) {
        const c = choiceOf.get(item.number);
        if (!c) continue;
        try {
          transact(() => {
            // a decision about the question as it was read: anything that happened on the item since wins and the answer is dropped
            if (lastSeq(item.id) !== item.seq) throw staleError();
            const row = itemRow(item.id);
            if (!row.held || !dueForRecheck(parse(row.held), t)) return;
            if (c.decision === "keep") refreshTx(row, c.why);
            else {
              lapseUserHold(row, c.why, "recheck");
              if (row.project_slug != null) run("UPDATE item SET sort_due_at=? WHERE id=?", now(), row.id);
            }
          });
        } catch (e) {
          if (!isStale(e)) throw e;
          log.warn?.(`[tracker] a recheck answer for #${item.number} was dropped: it changed meanwhile`);
        }
      }
    }
    return ran;
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // the settle check (spec 2026-12-15 §5): a question the user's own settings already answer is settled by Manta, recorded, said once, and undone by a sentence
  // ---------------------------------------------------------------------------------------------------------------------------
  /** How long a question may wait for the settle check before it is the user's anyway (a crash between the mark and the pass): it fails closed. */
  const SETTLE_WINDOW_MS = 15 * 60_000;
  const recentEventsOf = (itemId) => all("SELECT kind, at, data FROM item_event WHERE item_id=? AND kind NOT IN ('held','refreshed','chased','answered','held-escalated','held-kept') ORDER BY seq DESC LIMIT 6", itemId).reverse().map((e) => {
    const d = parse(e.data);
    return { on: day(e.at), what: e.kind, ...(d.note ?? d.text ? { note: oneLine(d.note ?? d.text, 200) } : {}) };
  });
  /** One pending hold as the settle check reads it. */
  const settleQuestion = (i, held) => ({
    reason: held.reason, text: held.text, ...(held.options ? { options: held.options } : {}), ...(held.recommended ? { recommended: held.recommended } : {}), ...(held.act ? { act: held.act } : {}),
    project: i.project_slug ?? "", answeredBefore: askedAgain(i.id, { reason: held.reason, text: held.text }), // the user answered this very question in the last 7 days: it is theirs
    item: { title: i.title, why: i.why, events: recentEventsOf(i.id) },
  });

  /** The question is the user's (the check had its look): only the marker changes. `seq`: only while the hold is still the one that was checked. */
  function handToUser(itemId, seq, why) {
    transact(() => {
      const row = itemRow(itemId);
      if (!row?.held || latestHeld(itemId)?.seq !== seq) return;
      const held = parse(row.held);
      if (!held.settle?.pending) return;
      const handed = { ...held, settle: { checked: true, ...(why ? { why: oneLine(why, 200) } : {}) } };
      run("UPDATE item SET held=? WHERE id=?", json(handed), itemId);
      if (holdIsForUser(handed)) raiseContext(h, { key: holdKey(itemId, seq), itemId }, now()); // the question reaches the person now (the hold's own `held` event is the key's seq)
    });
  }

  /** What Manta says, once, in its next reply of the project's chat: the line of a settled question. */
  function settledSentence(i, d, why) {
    const n = `#${i.number}`;
    const since = why ? `, since ${oneLine(why, 160).replace(/[.!]+$/, "")}` : "";
    const what = d.kind === "close-item" ? `closed it${since}`
      : d.kind === "wait" ? `it will wait, and I'll look at it again in a day${since}`
      : `${oneLine(d.option, 120)}${since}`;
    return `I settled ${n} myself (${LEVEL_WORDS[d.level] ?? d.level}): ${what}. Say “undo ${n}” to reopen it and have me ask you.`;
  }

  /**
   * One question settled by Manta (a decision of `checkQuestions`): an action outside the tracker is Manta's to do, so Manta is told first, in the project's most
   * recently active chat; then, in ONE transaction, the hold is cleared and the answer recorded with what the box does itself (close, wait).
   * The hold is checked to be the very one that was looked at (still pending, not replaced during the model call, the item still open) BEFORE anything is sent to Manta,
   * and again in the transaction that records it: a question that moved on is never acted on and never recorded.
   * `false` (the question stays pending, so the caller hands it to the user): nothing was done.
   */
  async function applySettle(i, held, seq, d) {
    const current = () => {
      const row = itemRow(i.id);
      return !!row?.held && !isClosed(row) && latestHeld(i.id)?.seq === seq && parse(row.held).settle?.pending === true;
    };
    if (d.outside) {
      if (typeof postToManta !== "function") return false;
      if (!current()) return false; // it moved on while the model decided: nothing is sent
      let out = null;
      try {
        out = await postToManta({ project: i.project_slug, messageId: mint("msg"), text: `Settled under your settings (${LEVEL_WORDS[d.level] ?? d.level}): “${oneLine(held.text, 300)}” → “${oneLine(d.option, 200)}”. Do it, then report in one line.`, itemId: i.id });
      } catch (e) {
        log.warn?.(`[tracker] couldn't tell Manta about the settled question on #${i.number}: ${e?.message ?? e}`);
      }
      if (!out?.ok) return false; // no chat to act in: the user is asked as before
    }
    const actor = { kind: "system", id: "manta" };
    const recorded = transact(() => {
      const row = itemRow(i.id);
      if (!current()) return false; // it moved on while this was decided
      clearHeld(row);
      const answerSeq = event(i.id, "answered", actor, {
        by: "manta", via: "settle", reason: held.reason, question: held.text, ...(held.options ? { options: held.options } : {}), ...(held.recommended ? { recommended: held.recommended } : {}),
        choice: d.option, kind: d.kind, level: d.level, ...(d.why ? { why: oneLine(d.why, 200) } : {}),
      });
      if (d.kind === "close-item") {
        run("UPDATE item SET state_category='done', drop_reason=NULL, sort_due_at=NULL WHERE id=?", i.id);
        closeWaiting(i.id);
        event(i.id, "state-set", actor, { state: "done", reason: "settled by Manta under your settings" });
      } else if (d.kind === "wait") {
        run("UPDATE item SET not_before=? WHERE id=?", now() + DAY_MS, i.id); // looked at again in a day
      } else {
        run("UPDATE item SET sort_due_at=? WHERE id=?", now(), i.id); // an action outside the tracker, which Manta was told to do: the sorter sees the item again
      }
      queueNote(i.project_slug, `settled:${i.id}:${answerSeq}`, "settled", settledSentence(i, d, d.why), { itemId: i.id });
      return true;
    });
    if (!recorded && d.outside) log.warn?.(`[tracker] Manta was told to act on the settled question on #${i.number}, but the question changed in that moment: it is not recorded as settled`);
    return recorded;
  }

  /**
   * Every pass: the questions about to reach the user are looked at once (`held.settle.pending`). The table decides what it can (no model call for an answer the
   * asker described as tracker bookkeeping); one tool-less call per project covers the rest (the sorter's runner and budget class). Whatever is not settled, for
   * any reason — a refusal (the budget saying wait too), a failure, an unreadable answer, no setting — is the user's, at once. A mark older than SETTLE_WINDOW_MS
   * (a crash left it) is handed to the user as it is.
   */
  async function settlePass() {
    const t = now();
    let n = 0;
    const pending = all("SELECT * FROM item WHERE state_category IN ('open','active') AND held IS NOT NULL AND project_slug IS NOT NULL").map((i) => ({ i, held: parse(i.held), seq: latestHeld(i.id)?.seq ?? 0 })).filter((r) => r.held.settle?.pending);
    for (const r of pending) if (t - r.held.settle.at >= SETTLE_WINDOW_MS) { handToUser(r.i.id, r.seq, "it wasn't settled in time"); n += 1; }
    const live = pending.filter((r) => t - r.held.settle.at < SETTLE_WINDOW_MS);
    if (!live.length) return n;
    let policy = null;
    try { policy = await autonomyPolicy(); } catch (e) { log.warn?.(`[tracker] couldn't read the autonomy settings for the settle check: ${e?.message ?? e}`); }
    const byProject = new Map();
    for (const r of live) byProject.set(r.i.project_slug, [...(byProject.get(r.i.project_slug) ?? []), r]);
    for (const [project, group] of byProject) {
      let rules = null; // known only once read ("" = the project verifiably has none): a failed read leaves an action outside the tracker with the user
      try { const read = await rulesFor(project); rules = typeof read === "string" ? read : null; } catch (e) { log.warn?.(`[tracker] couldn't read the written rules of ${project}: ${e?.message ?? e}`); }
      const askModel = async (prompt) => {
        if (budgetPaused()) return { ok: false, code: "budget" }; // (the check never pauses the sorter's or chaser's calls itself: a refusal here is just "the user's")
        return ask(prompt, { kind: "settle" });
      };
      let decisions;
      try {
        decisions = await checkQuestions({ questions: group.map(({ i, held }) => settleQuestion(i, held)), policy, askModel, rules: rules === null ? {} : { [project]: rules } });
      } catch (e) {
        log.warn?.(`[tracker] the settle check for ${project} failed: ${e?.message ?? e}`);
        decisions = group.map(() => ({ settle: false, why: "the check failed" }));
      }
      for (let k = 0; k < group.length; k++) {
        const { i, held, seq } = group[k];
        const d = decisions[k];
        if (d.settle && (await applySettle(i, held, seq, d))) n += 1;
        else handToUser(i.id, seq, d.settle ? "Manta couldn't act on it" : d.why);
      }
    }
    return n;
  }

  /**
   * "Undo #N" (the user's words, through the chat: the caller is `you`): what the box did for the settled question is reopened (a closed item, a wait), and the
   * original question is the user's again, with an event that says so. An action that went outside the tracker (a merge, a deploy) is Manta's to revert, as ordinary
   * work; the answer says so.
   */
  function undoSettleTx(caller, target) {
    return transact(() => {
      const row = itemRow(target.id);
      const settled = get("SELECT seq, data FROM item_event WHERE item_id=? AND kind='answered' AND json_extract(data,'$.by')='manta' AND json_extract(data,'$.via')='settle' ORDER BY seq DESC LIMIT 1", row.id);
      if (!settled) fail("INVALID", "Manta hasn't settled a question on this item");
      if (get("SELECT 1 AS x FROM item_event WHERE item_id=? AND kind='settle-undone' AND seq>?", row.id, settled.seq)) fail("INVALID", "That was already undone");
      const d = parse(settled.data);
      const actor = actorOf(caller);
      if (d.kind === "close-item" && isClosed(row)) {
        run("UPDATE item SET state_category=?, drop_reason=NULL WHERE id=?", openLabels(row.id).length ? "active" : "open", row.id);
        event(row.id, "state-set", actor, { state: "open", reason: "the settled answer was undone" });
      }
      if (d.kind === "wait") run("UPDATE item SET not_before=NULL WHERE id=?", row.id);
      event(row.id, "settle-undone", actor, { by: "you", question: d.question, kind: d.kind });
      // the original question is the user's again: written as it was asked, marked as already looked at (never settled twice), never blocked by the re-ask guard
      const held = {
        reason: d.reason, text: d.question, since: now(), ...(d.options ? { options: d.options } : {}), ...(d.recommended ? { recommended: d.recommended } : {}),
        ...(MANTA_HOLD_REASONS.includes(d.reason) ? { manta: { since: now(), leadAt: now() } } : {}), settle: { checked: true, undone: true },
      };
      run("UPDATE item SET held=?, sort_due_at=NULL WHERE id=?", json(held), row.id);
      event(row.id, "held", actor, held);
      return { ok: true, undone: true, outside: !TRACKER_ONLY.includes(d.kind), kind: d.kind, item: view(itemRow(row.id)) };
    });
  }
  const TRACKER_ONLY = Object.freeze(["close-item", "wait"]);

  /** `agents:tracker-item`: one item as the View item dialog reads it. Agents are slugs here (the agents' side words them as names). Throws NOT_FOUND. */
  function itemDetail(itemId) {
    const i = typeof itemId === "string" && itemId ? itemRow(itemId) : null;
    if (!i) fail("NOT_FOUND", "This item no longer exists. It may have been merged into another item or removed", 404);
    const held = i.held ? parse(i.held) : null;
    const whoOf = (a) => (a.kind === "you" ? { who: "you" } : a.kind === "system" ? { who: "box" } : a.id === "manta" ? { who: "manta" } : { who: "agent", ...(a.id ? { agent: String(a.id) } : {}) });
    const events = all("SELECT seq, kind, actor, data, at FROM item_event WHERE item_id=? ORDER BY seq DESC LIMIT 20", i.id).reverse().map((e) => {
      const d = parse(e.data), a = parse(e.actor);
      const handler = e.kind === "work-ended" ? get("SELECT handler FROM dispatch WHERE job_id=?", d.jobId)?.handler : e.kind === "work-started" ? d.handler : null;
      const note = e.kind === "state-set" ? d.reason : d.note ?? d.text;
      const answer = d.answer ?? d.choice;
      return {
        seq: Number(e.seq), at: e.at, kind: e.kind, ...whoOf(a),
        ...(handler && handler !== "manta" ? { agent: handler } : {}),
        ...(d.label ? { step: d.label } : {}),
        ...(note ? { note: oneLine(note, 300) } : {}),
        ...(answer ? { answer: oneLine(answer, 1000) } : {}),
        ...(d.why ? { why: oneLine(d.why, 200) } : {}),
        ...(e.kind === "answered" && d.by ? { by: d.by } : {}),
        ...(d.dismissed ? { dismissed: true } : {}),
      };
    });
    return {
      ok: true,
      item: {
        id: i.id, number: i.project_slug ? i.number : null, project: i.project_slug, title: i.title, why: i.why, state: i.state_category,
        steps: openLabels(i.id).map(({ name, round, note }) => ({ name, round, note: note ?? "" })),
        question: held && holdIsForUser(held) ? (SCREEN_WORDED.has(held.reason) ? "" : held.text ?? "") : null,
        events,
      },
    };
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // what Fleet, Needs you and the agent page read
  // ---------------------------------------------------------------------------------------------------------------------------
  const emptySplit = () => ({ running: 0, waiting: 0, waitingBackground: 0, waitingMarks: [], manta: [], noNext: 0, noNextSorting: 0, noNextItems: [], toDo: 0, you: 0 });
  const NO_NEXT_LISTED = 4;
  const WAITING_MARKS_LISTED = 3;
  /**
   * Where each visible open item stands, per project, as facts: every item is in exactly one of
   * `you` (held, waiting for the user), `running` (a handler's task, or the task a chat handed it to, is running), `manta` (a label only Manta handles is open; by label name),
   * `waiting` (a next step is open or queued but nothing runs; `waitingBackground`: how many of them are queued background work, the kind the
   * background budget can hold back; `waitingMarks`: the labels they wait on; `oldestWait`: since when, and why (`WAIT_KINDS`), the longest-refused of them has not started — absent when none was refused), `noNext` (started, nothing open: `noNextItems` are the first
   * numbers; `noNextSorting`: how many of them are due for the sorter, which will pick a next step; an older one that ended before sorting came back is not) and `toDo` (not started, nothing open). The first fact that applies wins, in that order.
   */
  function workSplit(t, runningJobIds) {
    // an item a chat handed over (`linkWork`) is worked on by that task while it runs, label or none
    const handedOver = new Set();
    if (runningJobIds?.size) {
      // from the running tasks' links (a handoff writes the link with its event), not from every start the history holds
      for (const r of all("SELECT DISTINCT e.item_id AS itemId FROM item_link l CROSS JOIN item i ON i.id=l.item_id CROSS JOIN item_event e INDEXED BY item_event_item ON e.item_id=l.item_id WHERE l.kind='job' AND l.ref IN (SELECT value FROM json_each(?)) AND i.state_category IN ('open','active') AND e.kind='work-started' AND json_extract(e.data,'$.handoff')=1 AND json_extract(e.data,'$.jobId')=l.ref", JSON.stringify([...runningJobIds]))) handedOver.add(r.itemId);
    }
    const labelsOf = new Map(); // item id → [label rows]
    for (const r of all("SELECT il.item_id AS itemId, l.* FROM item_label il JOIN label l ON l.id=il.label_id WHERE il.removed_at IS NULL ORDER BY il.rowid")) labelsOf.set(r.itemId, [...(labelsOf.get(r.itemId) ?? []), r]);
    const dispatchesOf = new Map(); // item id → Set of states of its live dispatch rows
    const taskRunning = new Set(); // item ids whose launched task is running NOW (a paused or just-ended task is not: the dispatch row only catches up later)
    for (const r of all("SELECT item_id AS itemId, state, job_id AS jobId FROM dispatch WHERE state IN ('waiting','claimed','launched')")) {
      dispatchesOf.set(r.itemId, (dispatchesOf.get(r.itemId) ?? new Set()).add(r.state));
      if (r.state === "launched" && runningJobIds?.has(r.jobId)) taskRunning.add(r.itemId);
    }
    // why a queued task hasn't started, and since when (only a launch that was refused has a reason): the oldest per project is told to the page
    const waitOf = new Map(); // item id → { since, kind } of its oldest refused waiting launch (a plan limit also says until when, and whose plan)
    for (const r of all("SELECT d.item_id AS itemId, w.since AS since, w.kind AS kind, tl.resets_at AS until, tl.provider_label AS label FROM tracker_wait w JOIN dispatch d ON d.id=w.dispatch_id LEFT JOIN tracker_limit tl ON tl.dispatch_id=w.dispatch_id WHERE d.state='waiting' ORDER BY w.since DESC")) waitOf.set(r.itemId, { since: Number(r.since), kind: r.kind, ...(r.kind === WAIT_KINDS.LIMIT && r.until != null ? { until: Number(r.until), label: r.label } : {}) });
    // the items with a queued task that a person is behind (`humanLinked`), for all of them in one query
    const personBehind = new Set(all("SELECT i.id AS id FROM item i WHERE i.id IN (SELECT item_id FROM dispatch WHERE state='waiting') AND (i.filer_kind='user' OR EXISTS (SELECT 1 FROM item_link l WHERE l.item_id=i.id AND l.kind='request'))").map((r) => r.id));
    const mantaLabel = new Map(); // label id → is it a label only Manta handles
    const isManta = (l) => { if (!mantaLabel.has(l.id)) mantaLabel.set(l.id, handlerOf(l, {}) === "manta"); return mantaLabel.get(l.id); };
    const out = {};
    const marks = {}; // project → Map(label name → count)
    const mantaBy = {}; // project → Map(label name → count)
    for (const i of all("SELECT id, project_slug AS p, number, state_category AS s, held, sort_due_at AS sortDue FROM item WHERE project_slug IS NOT NULL AND state_category IN ('open','active') AND (not_before IS NULL OR not_before<=?) ORDER BY number", t)) {
      const w = (out[i.p] ??= emptySplit());
      const labels = labelsOf.get(i.id) ?? [];
      const live = dispatchesOf.get(i.id) ?? new Set();
      const mantas = labels.filter(isManta);
      const held = i.held ? parse(i.held) : null;
      if (held && holdIsForUser(held)) w.you += 1;
      else if (held?.settle?.pending) { /* the settle check is deciding whether it is the user's: nothing is said about it yet */ }
      else if (held) { w.noNext += 1; w.noNextSorting += 1; if (w.noNextItems.length < NO_NEXT_LISTED) w.noNextItems.push(i.number); } // the sorter will pick its next step
      else if (taskRunning.has(i.id) || handedOver.has(i.id)) w.running += 1;
      else if (mantas.length > 0) { const m = (mantaBy[i.p] ??= new Map()); m.set(mantas[0].name, (m.get(mantas[0].name) ?? 0) + 1); }
      else if (labels.length > 0 || live.size > 0) {
        w.waiting += 1;
        if (live.has("waiting") && !personBehind.has(i.id)) w.waitingBackground += 1; // queued, not started: a task already launched (running, paused, just ended) is not held by the budget
        const waited = waitOf.get(i.id);
        if (waited && (!w.oldestWait || waited.since < w.oldestWait.since)) w.oldestWait = waited;
        const m = (marks[i.p] ??= new Map());
        for (const name of new Set(labels.map((l) => l.name))) m.set(name, (m.get(name) ?? 0) + 1);
      } else if (i.s === "active") { w.noNext += 1; if (i.sortDue != null) w.noNextSorting += 1; if (w.noNextItems.length < NO_NEXT_LISTED) w.noNextItems.push(i.number); }
      else w.toDo += 1;
    }
    const ranked = (m, max) => [...(m ?? [])].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || (a.label < b.label ? -1 : 1)).slice(0, max);
    for (const [p, w] of Object.entries(out)) { w.manta = ranked(mantaBy[p], Infinity); w.waitingMarks = ranked(marks[p], WAITING_MARKS_LISTED); }
    return out;
  }

  /** Reasons whose sentence the screen words itself; the box's own text for them is left out of the wire so it isn't said twice. */
  const SCREEN_WORDED = new Set(["no-project", "duty-conflict"]);
  /** The open item each of these tasks is for (the dispatcher's launch, or a handoff that named it): `{ jobId: { number, title } }`. */
  function itemsOfJobs(jobIds) {
    const ids = JSON.stringify(jobIds);
    const out = {};
    for (const r of all(`SELECT d.job_id AS job, i.number AS number, i.title AS title FROM dispatch d JOIN item i ON i.id=d.item_id WHERE d.job_id IN (SELECT value FROM json_each(?)) AND d.state IN ('claimed','launched') AND i.state_category IN ('open','active') AND i.project_slug IS NOT NULL
      UNION SELECT l.ref, i.number, i.title FROM item_link l JOIN item i ON i.id=l.item_id WHERE l.kind='job' AND l.ref IN (SELECT value FROM json_each(?)) AND i.state_category IN ('open','active') AND i.project_slug IS NOT NULL`, ids, ids)) out[r.job] = { number: r.number, title: r.title };
    return out;
  }

  /**
   * The read the Fleet page needs: per project how many items are open and where each stands (`work`), and every question the
   * tracker holds for the user (`only: "waits"`, what Needs you shows: the questions alone). `runningJobIds`: the tasks running now (not paused, not ended), so an item whose task runs, or a chat handed over, is told apart from one nobody works on. Throws when the store can't be read (the caller then leaves the tracker out of the page).
   */
  function fleetView({ runningJobIds = null, only = null } = {}) {
    if (only === "waits") return { waits: userWaits() };
    const t = now();
    const projects = {};
    const entry = (p) => (projects[p] ??= { open: 0, active: 0, dueFollowUps: 0 });
    for (const r of all(`SELECT project_slug AS p, state_category AS s, COUNT(*) AS n FROM item WHERE project_slug IS NOT NULL AND state_category IN ('open','active') AND (not_before IS NULL OR not_before<=?) GROUP BY p, s`, t)) {
      entry(r.p)[r.s] = Number(r.n);
    }
    for (const r of all("SELECT project_slug AS p, COUNT(*) AS n FROM item WHERE project_slug IS NOT NULL AND state_category='open' AND priority IS NULL AND parent_id IS NOT NULL AND not_before IS NOT NULL AND not_before<=? GROUP BY p", t)) {
      entry(r.p).dueFollowUps = Number(r.n);
    }
    // what the open items are doing, per project; a project that has had work items but has none open is listed too (the page says "no open work items")
    for (const r of all("SELECT DISTINCT project_slug AS p FROM item WHERE project_slug IS NOT NULL")) entry(r.p);
    const work = workSplit(t, runningJobIds);
    for (const [p, e] of Object.entries(projects)) e.work = work[p] ?? emptySplit();
    return { projects, waits: userWaits() };
  }

  function userWaits() {
    const t = now();
    // Only what the user can answer: a model's, an agent's or the lead's real ask (and the box's own "no project" question). Bookkeeping and a task's failure are the lead's.
    const waits = all("SELECT * FROM item WHERE state_category IN ('open','active') AND held IS NOT NULL ORDER BY json_extract(held,'$.since'), id").filter((i) => holdIsForUser(parse(i.held))).map((i) => {
      const held = parse(i.held);
      const route = routeOf(i, held);
      const text = SCREEN_WORDED.has(held.reason) ? "" : held.text ?? "";
      return {
        itemId: i.id, number: i.project_slug ? i.number : null, project: i.project_slug, title: i.title, reason: held.reason, text, since: held.since, ...(held.subject ? { subject: held.subject } : {}),
        // what the card answers with: the question token, the sentence, the options a model gave, what the answer leads to, and when it last reached the user
        waitId: i.id, holdSeq: latestHeld(i.id)?.seq ?? 0, question: text,
        ...(held.options ? { options: held.options } : {}), ...(held.recommended ? { recommended: held.recommended } : {}), ...(route.kind === "apply" ? { choiceOnly: true } : {}),
        next: { kind: route.kind, ...(route.agent ? { agent: route.agent } : {}), ...(route.step ? { step: route.step } : {}), ...(route.how ? { how: route.how } : {}) },
        surfacedAt: held.surfacedAt ?? held.since, refreshes: held.refreshes ?? 0,
        ...(held.act?.kind ? { actKind: held.act.kind, ...(held.recommended ? { actOption: held.recommended } : {}) } : {}), // (agents.needsYou turns these into `act` under the current settings)
      };
    });
    // two agents that can both take sorting or chasing, nobody chosen, and a day without a chat to ask in: a question for the user
    for (const n of all("SELECT rowid AS rid, * FROM tracker_note WHERE kind='conflict' AND told_at IS NULL AND at<=? ORDER BY at", t - DAY_MS)) {
      const data = parse(n.data);
      if (get("SELECT 1 AS x FROM duty WHERE project_slug=? AND duty=? AND label_id IS NULL", n.project_slug, data.duty)) continue;
      waits.push({
        itemId: null, number: null, project: n.project_slug, title: "", reason: "duty-conflict", text: "", since: n.at, duty: data.duty, agents: data.agents,
        waitId: `duty:${n.project_slug}:${data.duty}`, holdSeq: Number(n.rid), question: "", choiceOnly: true, next: { kind: "apply" }, surfacedAt: n.at, refreshes: 0,
      });
    }
    return waits;
  }

  /** What an agent does in the tracker, per project (the agent page's one line): `null` when nothing. Projects are slugs. */
  async function agentLine(slug) {
    const names = new Set([...all("SELECT DISTINCT project_slug AS p FROM label"), ...all("SELECT DISTINCT project_slug AS p FROM duty")].map((r) => r.p));
    const sort = [], chase = [], handle = new Map();
    for (const project of names) {
      const seats = await seatsFor(project);
      if (dutyAgent(project, "sort") === slug) sort.push(project);
      if (dutyAgent(project, "chase") === slug) chase.push(project);
      for (const l of labelsOfProject(project)) if (handlerOf(l, seats) === slug) handle.set(l.name, [...(handle.get(l.name) ?? []), project]);
    }
    if (!sort.length && !chase.length && !handle.size) return null;
    return { sort, chase, handle: [...handle].map(([label, projects]) => ({ label, projects })) };
  }

  /** The items a routine run filed or filed again (its report links them). */
  function itemsOfRun(runId) {
    return all("SELECT i.id AS id, i.number AS number, i.project_slug AS project, i.title AS title FROM item i JOIN item_link l ON l.item_id=i.id AND l.kind='routine-run' AND l.ref=? ORDER BY i.project_slug, i.number", String(runId))
      .map((r) => ({ id: r.id, number: r.project ? r.number : null, project: r.project, title: r.title }));
  }

  // ---------------------------------------------------------------------------------------------------------------------------
  // the project's lead is told (spec 2026-12-17 needs-you-signal §4.2, §4.4): one post per project for the holds handed to it, and the user's answer it carries out
  // ---------------------------------------------------------------------------------------------------------------------------
  const sendWarned = new Set(); // message ids a send failure was logged for (a failure that keeps happening says so once)
  const sendFailed = (messageId, project, what, why) => {
    if (sendWarned.has(messageId)) return;
    sendWarned.add(messageId);
    log.warn?.(`[tracker] couldn't tell the lead chat of ${project} ${what} (tried again at every pass): ${why}`);
  };
  let sendingAnswers = null;
  /** The user's answers waiting to reach the lead chat (a durable row each, written with the answer), sent now; a failed send stays and is tried at every pass, as the same message. */
  function sendLeadAnswers() {
    if (typeof postToManta !== "function") return Promise.resolve(0);
    if (sendingAnswers) return sendingAnswers;
    sendingAnswers = (async () => {
      let sent = 0;
      for (const r of all("SELECT * FROM tracker_lead_post WHERE kind='answer' AND sent_at IS NULL ORDER BY at, rowid")) {
        let out = null;
        try { out = await postToManta({ project: r.project_slug, messageId: r.message_id, text: r.text, itemId: r.item_id, createChat: true }); } catch (e) { sendFailed(r.message_id, r.project_slug, "the user's answer", e?.message ?? e); continue; }
        if (!out?.ok) { sendFailed(r.message_id, r.project_slug, "the user's answer", out?.code ?? "it was refused"); continue; }
        run("UPDATE tracker_lead_post SET sent_at=? WHERE message_id=? AND sent_at IS NULL", now(), r.message_id);
        sent += 1;
      }
      return sent;
    })().finally(() => { sendingAnswers = null; });
    return sendingAnswers;
  }

  /** The user's newest answer in the last 7 days that went to the sorter, which could not carry it out (before answers went to the lead): said to the lead, so it is done now. */
  function unappliedAnswer(itemId) {
    const a = get("SELECT at, data FROM item_event WHERE item_id=? AND kind='answered' AND json_extract(actor,'$.kind')='you' AND json_extract(data,'$.route')='sorter' AND json_extract(data,'$.dismissed') IS NULL AND at>? ORDER BY seq DESC LIMIT 1", itemId, now() - REASK_AFTER_ANSWER_MS);
    const said = a ? parse(a.data) : null;
    return said && (said.answer ?? said.choice) ? { said: said.answer ?? said.choice, at: a.at } : null;
  }

  /**
   * Every pass: a project with holds newly handed to its lead gets ONE post (through `postToManta`, creating a chat when none is open), at most one tracker
   * post an hour in all, plan-limit posts included (`limitBook.lastPostAt`): what arrives meanwhile joins the next. The message id is derived from the project and
   * the holds it lists, so a retry is the same message. An item is listed once, and once more if it is still held 72 hours later; then the box stays quiet.
   * Items whose task stopped while their handler's plan is at its limit now are named together under the limit, as the breaker words it.
   */
  async function tellLeadHolds() {
    if (typeof postToManta !== "function") return 0;
    const t = now();
    const byProject = new Map();
    for (const i of all("SELECT * FROM item WHERE state_category IN ('open','active') AND held IS NOT NULL AND project_slug IS NOT NULL ORDER BY project_slug, number")) {
      const held = parse(i.held);
      if (!ownedByLead(held)) continue;
      const m = held.manta;
      const stage = m.toldAt == null ? "new" : m.remindedAt == null && t - m.toldAt >= LEAD_REMIND_AFTER_MS ? "again" : null;
      if (stage) byProject.set(i.project_slug, [...(byProject.get(i.project_slug) ?? []), { i, held, stage }]);
    }
    const limitOf = new Map(); // handler → the plan limit it is on now, or null
    const planLimit = async (handler) => {
      if (!limitOf.has(handler)) {
        let limit = null;
        try { limit = (await limitForHandler(handler, { provider: null })) ?? null; } catch (e) { log.warn?.(`[tracker] couldn't read the plan limit of ${handler}: ${e?.message ?? e}`); }
        limitOf.set(handler, limit?.limited ? limit : null);
      }
      return limitOf.get(handler);
    };
    let posted = 0;
    for (const [project, entries] of byProject) {
      if (t - limitBook.lastPostAt(project) < LIMIT_POST_EVERY_MS) continue;
      const groups = new Map();
      const items = [];
      for (const { i, held, stage } of entries) {
        let group;
        const handler = held.reason === TASK_FAILED && held.labelId != null ? get("SELECT handler FROM dispatch WHERE item_id=? AND label_id=? AND round=?", i.id, held.labelId, held.round)?.handler : null;
        const limit = handler && handler !== "manta" ? await planLimit(handler) : null;
        if (limit) { group = `${limit.provider ?? limit.label}|${limit.resetsAt}`; groups.set(group, { label: limit.label, until: formatTime(limit.resetsAt) }); }
        items.push({ itemId: i.id, since: held.since, stage, number: i.number, title: i.title, sentence: held.text, answered: unappliedAnswer(i.id), ...(group ? { group } : {}) });
      }
      const messageId = leadPostMessageId(project, items), text = leadHoldsText({ items, groups });
      let out = null;
      try { out = await postToManta({ project, messageId, text, createChat: true }); } catch (e) { sendFailed(messageId, project, `${items.length} held items`, e?.message ?? e); continue; }
      if (!out?.ok) { sendFailed(messageId, project, `${items.length} held items`, out?.code ?? "it was refused"); continue; }
      h.tx(() => {
        for (const { i, held, stage } of entries) {
          const row = itemRow(i.id);
          const cur = row?.held ? parse(row.held) : null;
          if (!cur || cur.since !== held.since || !ownedByLead(cur)) continue; // it moved on (or was replaced) while the post was sent
          run("UPDATE item SET held=? WHERE id=?", json({ ...cur, manta: { ...cur.manta, ...(stage === "new" ? { toldAt: t } : { remindedAt: t }) } }), i.id);
        }
        run("INSERT OR IGNORE INTO tracker_lead_post(message_id,project_slug,kind,item_id,text,at,sent_at) VALUES (?,?,'holds',NULL,?,?,?)", messageId, project, text, t, t);
      });
      posted += 1;
      log.info?.(`[tracker] handed ${items.length} held items to the lead chat of ${project}`);
    }
    return posted;
  }

  let ticking = null;
  /** One pass: dated items surface, lost launches are settled, due launches go, batches run, landed work closes. Concurrent callers join the pass in flight. */
  function tick() {
    if (ticking) return ticking;
    ticking = (async () => {
      surfaceDue();
      escalateUnplaced();
      moveLegacyHolds(); // the holds the old rules sent to the user are the lead's
      routeMantaHolds();
      lapseHolds(); // before the handler ends are settled: a question the work overtook must not hide the bookkeeping hold that work's end writes next
      refreshBoxHolds(); // after the lapse: what is still open a day on is kept on the list, by the facts alone
      await settlePass(); // a question about to reach the user is first looked at by the settle check
      await reconcileDuties();
      await recover();
      await settleHandlerEnds();
      await retryStrandedEnds();
      await dispatchDue(); // (parks what waits for a plan limit and tells the lead chats)
      noteLongWaits();
      await runSortBatches();
      await runChaseBatches();
      await recheckModelHolds();
      await settlePass(); // the questions the sorter and chaser just asked (and a recheck's) are looked at in the same pass
      await shippedSweep();
      fileLooks(); // after everything in this pass that can finish an item
      await sendLeadAnswers();
      try { await tellLeadHolds(); } catch (e) { log.warn?.(`[tracker] telling the lead chats about held items failed: ${e?.message ?? e}`); }
      wrote({ kick: false });
    })().finally(() => { ticking = null; });
    return ticking;
  }

  /**
   * The seam of the run binder (src/server/work/runItem.mjs): a run's item is found, filed and linked, its events written and its state moved in
   * ONE transaction, with the engine's own row, event and filing helpers (so a deadline, a dedupe key and an event read as the tracker's do).
   * `tx` announces the change like any other write, without waking the dispatcher.
   */
  const workSeam = {
    get, all, run, itemRow, event, insertItem, ensureProject, oneLine, normalise,
    tx: (fn, { projects = null } = {}) => { const out = h.tx(fn); wrote({ kick: false, projects }); return out; }, // `projects`: the projects the write touched (the change hook's argument), when the caller knows
    /** The item a launch names (`#n` or `itm_…`) in a project, or null. */
    itemNamed(project, ref) {
      try {
        const row = find({ kind: "system", project }, ref, { input: { project }, mutate: false });
        return row.project_slug === project ? row : null; // (an `itm_…` id of another project is not this project's item)
      } catch (e) { if (e?.code === "NOT_FOUND") return null; throw e; }
    },
  };

  /** One item's state as a waiting question card needs it (taskQuestions.mjs clears on it): by id, or by project and number. Null: no such item. */
  function itemFacts({ itemId = null, project = null, number = null } = {}) {
    const i = itemId ? itemRow(itemId) : get("SELECT * FROM item WHERE project_slug=? AND number=?", project, number);
    if (!i) return null;
    const closed = isClosed(i) ? get("SELECT at FROM item_event WHERE item_id=? AND kind='state-set' ORDER BY seq DESC LIMIT 1", i.id) : null;
    return { id: i.id, number: i.number, project: i.project_slug, state: i.state_category, mergedInto: i.merged_into ? (itemRow(i.merged_into)?.number ?? null) : null, closedAt: closed?.at ?? null };
  }

  return {
    file, read, eventsBetween, suggest, comment, label, set, duty, rerun, workSeam, projectOfTrackerSession, itemFacts,
    tools: { file, read, suggest, comment, label, set, duty },
    /** Needs you's inline answer and dismiss, and the View item read (the callers are the user's own `agents:*` calls, not tools). */
    answerWait: (input) => settleWait(input), dismissWait: (input) => settleWait(input, { dismiss: true }), itemDetail,
    ensureProject, takeNotes, hasNews, finishedPlan, fleetView, itemsOfJobs, agentLine, itemsOfRun, dispatchDue, claim: claimRow, stillWanted, mantaTurn, roundOfSession, recover, jobEnded, linkWork, jobsOnItem, reconcileDuties, tick, sweep: tick,
    /** Boot: settle what a restart left, then run a pass (which re-arms the timer). */
    async start() { await tick(); },
    stop() { disposed = true; if (timer) { clearTimer(timer); timer = null; } },
    // reads for the callers that are not tools (Fleet, tests)
    item: (id) => { const i = itemRow(id); return i ? view(i, { detail: true }) : null; },
    dispatchRows: (itemId) => all("SELECT * FROM dispatch WHERE (? IS NULL OR item_id=?) ORDER BY rowid", itemId ?? null, itemId ?? null),
    /** When the project's lead chat was last told about a plan limit (0: never), for any kind of post: the one hourly cap is shared. */
    lastLimitPostAt: (project) => limitBook.lastPostAt(project),
    deadlineOf: (itemId) => itemRow(itemId)?.deadline_at ?? null,
    nextWake,
  };
}
