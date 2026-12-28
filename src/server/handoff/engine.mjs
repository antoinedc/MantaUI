// handoff/engine.mjs — the stateful auto-handoff engine (spec §2–§7, §15).
//
// One in-memory source of truth (`state`, loaded SYNCHRONOUSLY so a fence is in
// force from the first admission after a boot) mirrored to disk through the
// injected `save`. Everything a restart must reconstruct is in `state`:
// records, links, continuations, fences, held admissions. Everything else
// (reservations, userRevision, the operation registry, the release flags) is
// deliberately in-memory and starts empty.
//
// Three rules the rest of the file is arranged around:
//   • Every check-and-set that guards admission is SYNCHRONOUS (no `await`
//     between the check and the set) — that is what makes a single-process
//     server race-free without a lock on the hot path.
//   • Steps 1–3 of a start are reversible; from the first delivery POST attempt
//     (or the first commit sub-step) the start only ever recovers FORWARD.
//   • Nothing talks to opencode or tmux except through the injected `oc` /
//     `tmux` objects, so the whole protocol is unit-testable with a fake world.

import { createHash, randomUUID } from "node:crypto";
import { isTaskChild, jobCompletionOwner, SUBAGENT_HANDOFF_MESSAGE } from "./taskChild.mjs";
import { COOLDOWN_MS, DEFAULT_HANDOFF_MODE, HANDOFF_MODES, NOTE_FROM_FRACTION, PAUSE_MAX_MS, RETRY_GROWTH_FRACTION, chooseWriter, decideAutoTrigger, entryPlan, estimateRewriteCostUsd, handoffBudget, heldByNewSessionCooldown, normalizeMode } from "./policy.mjs";
import { buildCondensedPrompt, buildGeneratePrompt, buildReminder, composeHandoffText, estimateTokens, factGroups, missingHeadings, openCardsText } from "./text.mjs";
import { condenseBudget, condenseTranscript, inputBudget, lastAssistantCompletedAt } from "./condense.mjs";
import { continuationUnconsumed, emptyState, mintRecordId, normalizeState, pruneLinks, pruneRecords, pruneRelays, publicEvent, publicRecord, relayUnresolved, rewriteBlockedReason } from "./state.mjs";
import { priceForPrompt } from "../optimizer/prices.mjs";
import { createMutex } from "../jsonStore.mjs";
import { createThreadResolver, handoffMessageIdOf, handoffMessageRule, handoffRow } from "./thread.mjs";

export class HandoffError extends Error {
  /** @param {string} code @param {string} message @param {{ handoff?: object }} [extra] */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "HandoffError";
    this.code = code;
    this.handoff = extra.handoff;
  }
}
/** HTTP status for a HandoffError code (the REST route and the rpc layer share it). */
export const ERROR_STATUS = Object.freeze({
  invalid: 400,
  expired: 404,
  already_started: 409,
  busy: 409,
  dismissed: 409,
  subagent: 409,
  not_ready: 422,
  no_window: 422,
  generation_failed: 502,
  unavailable: 503,
});

// Thrown inside the reversible phase to unwind through rollback().
class Rollback extends Error {}

const PREAMBLE_SEP = "\n\n---\n\n";
const OP_GENERATE = "handoff-generate";
const OP_START = "handoff-start";
const OP_DELETE = "conversation-delete";
const MAX_POST_ATTEMPTS = 4;
/** A cheap summary write gets this long before it is abandoned (spec B3). */
const CONDENSED_TIMEOUT_MS = 60_000;
const DEFAULT_CACHE_TTL_MS = 300_000;
const MAX_CHAIN = 50;
const TOOK_TOO_LONG = "the handoff took too long";
const INTERRUPTED = "interrupted by a restart";
const SWITCHING = "A handoff is switching this conversation. Try again in a moment.";
/** Timeline records that are something said or done in a chat (not "idle", agent or model switches). */
const CHAT_RECORDS = new Set(["user", "assistant", "synthetic", "shell", "compaction"]);
const isDefinite = (e) => typeof e?.status === "number" && e.status >= 400 && e.status < 500;
const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/** Shift agent/skill mention offsets by `by` characters (the preamble prefix). PURE. */
export function shiftOffsets(args, by) {
  const out = { ...args };
  if (Array.isArray(args.mentions)) {
    out.mentions = args.mentions.map((m) => ({
      ...m,
      source: m?.source ? { ...m.source, start: m.source.start + by, end: m.source.end + by } : m?.source,
    }));
  }
  if (Array.isArray(args.skills)) out.skills = args.skills.map((s) => ({ ...s, start: s.start + by, end: s.end + by }));
  return out;
}

/** The armed claim's payload: preamble + separator + the admission's own text, offsets shifted. PURE. */
export function applyPreamble(kind, args, preamble) {
  const prefix = `${preamble}${PREAMBLE_SEP}`;
  const text = typeof args.text === "string" ? args.text : "";
  if (kind === "synthetic") return { ...args, text: `${prefix}${text}` };
  const out = { ...shiftOffsets(args, prefix.length), text: `${prefix}${text}` };
  // a spoken message's note quotes the words said, not the handoff text put before them
  if (args.spoken) out.spoken = { ...args.spoken, said: text };
  return out;
}

/** The handoff texts delivered around a conversation, from the stored records. PURE. */
export function summariesOf(records, sessionId) {
  const delivered = (r) => {
    if (r?.state !== "committed") return "";
    const t = r.internal?.textOverride ?? r.text;
    return typeof t === "string" && t.trim() ? t : "";
  };
  const all = Object.values(records);
  const asPredecessor = all
    .filter((r) => r.fromSessionId === sessionId && delivered(r))
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((r) => ({ recordId: r.id, createdAt: r.createdAt, text: delivered(r), successorId: r.successorId, disposition: r.disposition, messageId: r.messageId }));
  const succ = all.filter((r) => r.successorId === sessionId && delivered(r)).sort((a, b) => b.createdAt - a.createdAt)[0];
  const asSuccessor = succ ? { recordId: succ.id, fromSessionId: succ.fromSessionId, createdAt: succ.createdAt, text: delivered(succ), disposition: succ.disposition, messageId: succ.messageId } : null;
  return { asPredecessor, asSuccessor };
}

/**
 * @param {object} deps  see the field comments below
 */
export function createHandoffEngine(deps = {}) {
  const chainLocks = new Map();
  /** The lock key of `sid`'s replacement chain: its oldest member (an uncommitted successor belongs to its predecessor's chain). */
  function chainLockKey(sid) {
    const pending = Object.values(state.records).find((r) => r.successorId === sid && r.state === "starting");
    let oldest = pending?.fromSessionId ?? sid;
    const seen = new Set();
    while (state.links[oldest]?.replaces && !seen.has(oldest)) {
      seen.add(oldest);
      oldest = state.links[oldest].replaces;
    }
    return oldest;
  }
  const CHAIN_LOCK_RETRY = Symbol("rekey");
  const CHAIN_LOCK_MAX_REKEYS = 5;
  /**
   * Run `fn` exclusively for `sid`'s replacement chain. The key is chosen BEFORE waiting, and the chain can change shape while
   * we wait (a link cut splits it: the sessions below the cut now form their own chain, whose callers lock a different key).
   * So after acquiring, the key is recomputed; when it moved, the lock is released and the wait restarts on the new key —
   * otherwise a waiter queued under the old key would run concurrently with callers of the new one. Bounded: after
   * CHAIN_LOCK_MAX_REKEYS moves it runs under the key it holds (a chain re-shaping that often is not a real workload).
   */
  function withChainExclusive(sid, fn, attempt = 0) {
    const key = chainLockKey(sid);
    let entry = chainLocks.get(key);
    if (!entry) chainLocks.set(key, entry = { lock: createMutex(), pending: 0 });
    entry.pending++;
    return entry.lock
      .runExclusive(async () => {
        if (attempt < CHAIN_LOCK_MAX_REKEYS && chainLockKey(sid) !== key) return CHAIN_LOCK_RETRY;
        return fn();
      })
      .finally(() => {
        if (--entry.pending === 0 && chainLocks.get(key) === entry) chainLocks.delete(key);
      })
      .then((r) => (r === CHAIN_LOCK_RETRY ? withChainExclusive(sid, fn, attempt + 1) : r));
  }
  const {
    load = () => emptyState(),
    save = async () => {},
    // (state) → what `save` is given, taken synchronously. The box's store takes only what isn't filed yet (store.mjs).
    snapshot = (s) => JSON.parse(JSON.stringify(s)),
    now = Date.now,
    getMode = () => DEFAULT_HANDOFF_MODE,
    publish = () => {},
    warn = (...a) => console.warn(...a),
    oc = {},
    tmux = {},
    ownership = { repoint: async () => {} },
    onPendingSendCleared = () => {},
    onHeldFailure = () => {},
    // the waiting messages of `sid` changed: the pending card is re-listed
    onHeldChanged = () => {},
    gather = {},
    openAsks = async () => [], // (sessionId) → the project's open asks as lines, at most 30; [] outside the trial projects
    openQuestions = async () => [], // (sessionId) → the conversation's waiting question cards; throws when they can't be read
    contextLimitFor = () => null,
    isExcluded = () => false,
    runningJobOwner = async () => null, // sid -> "manta" | "opencode" | null (null = not a running job)
    // sid -> the status of the manta-owned job record that points at it ("running" | "paused" | "stopped" | "failed" | "done"),
    // or null / undefined when there is none or it can't be read (unknown: never a reason to interrupt).
    jobStatusOf = async () => null,
    interruptConfirmDelayMs = 300,
    hooks = {},
    timers = { setTimeout: (fn, ms) => setTimeout(fn, ms) },
    pauseTimers = timers, // the end of a composer pause
    // `sid` has been replaced (the link is on disk): retire the marks that would still ask for the user on it
    onReplaced = () => {},
    sleep = sleepReal,
    retryDelayMs = 2000,
    generateTimeoutMs = 120_000,
    quietRetries = 3,
    quietDelayMs = 500,
    cooldownMs = COOLDOWN_MS,
    lookupTimeoutMs = 2000,
    inboxTimeoutMs = 8000, // the idle check's inbox read, when its caller has no deadline of its own
    // ---- cold-cache handoff (spec B1/B5): all injected, all with safe defaults ----
    cacheTtlMs = async () => DEFAULT_CACHE_TTL_MS, // effective prompt-cache TTL, ms
    summaryModel = async () => null, // the Summary model iff its status is ok, else null — NEVER the session's own model
    generateCheap = async () => {
      throw new Error("no summary writer is wired");
    }, // (model, instruction, { signal }) => Promise<string>; strict: throws with err.status
    listPrice = async () => null, // ({ providerID, modelID }) => { listPrice, oneHour, subscription } | null — see wiring.mjs
    log = (...a) => console.log(...a),
    condensedTimeoutMs = CONDENSED_TIMEOUT_MS,
    // the delegate job records (to tell a `task` child from a delegate / wrapped-command child); throws when unreadable
    loadJobs = async () => [],
    // The same store read STRICTLY (throws when it can't be read or parsed): the repair's evidence. Defaults to loadJobs.
    loadJobsStrict = loadJobs,
    // How long a cancel waits for opencode's own evidence (`inbox.cancelled` / `inbox.delivered`) before it is "unknown".
    cancelWaitMs = 1500,
    resultReadGraceMs = 1000,
    // a replacement link was cut: the session graph must re-read its conversation nodes
    onLinksChanged = () => {},
  } = deps;

  // A side chat's working conversation never has a window (through handoffs too: its successor is one).
  const isSideChat = deps.isSideChat ?? (() => false);
  const isJobSession = deps.isJobSession ?? (async (sid) => (await runningJobOwner(sid)) !== null);
  // A routine run's session carries `manta.routineId`: it is headless and reported on, so it must
  // never hand off into a successor session (routines spec §6.6). The same holds for the knowledge
  // system's own headless sessions (`manta.knowledgeTrial` / `manta.knowledgeCurator`, shared-knowledge
  // spec §6.6), and an Architect trial case's session (`manta.agentTrial`, Architect v2). Unreadable = not one of them.
  const isRoutineSession =
    deps.isRoutineSession ??
    (async (sid) => {
      try {
        const rs = await oc.readSession?.(sid);
        const manta = rs?.session?.metadata?.manta;
        return typeof manta?.routineId === "string" || Boolean(manta?.knowledgeTrial) || Boolean(manta?.knowledgeCurator) || Boolean(manta?.agentTrial);
      } catch {
        return false;
      }
    });
  /**
   * Is `sid` a `task` subagent's session (see taskChild.mjs)? `true` / `false`, or `null` when it can't be told
   * (unreadable session or job store). The live policy treats null as "no" (today's behaviour); the repair skips.
   */
  async function taskChildState(sid, { getJobs = loadJobs } = {}) {
    try {
      const rs = await oc.readSession?.(sid);
      if (rs?.state === "missing") return false; // gone: nothing to protect
      if (rs?.state !== "found") return null;
      const parentID = rs.session?.parentID;
      if (typeof parentID !== "string" || !parentID) return false; // no opencode parent: no job store read needed
      return isTaskChild({ session: { ...rs.session, id: sid }, jobs: await getJobs() });
    } catch {
      return null;
    }
  }
  // A session Manta made as a handoff successor copies its predecessor's parent but is never addressed by it, so it relies
  // on handoffs like any conversation (a long-running monitor session may itself be a successor): exempt from the policy.
  const isTaskChildSession = async (sid) => !state.successors[sid] && (await taskChildState(sid)) === true;
  const mintSessionId = deps.mintSessionId ?? (() => `ses_${randomUUID().replaceAll("-", "")}`);
  const mintMessageId = deps.mintMessageId ?? (() => `msg_${randomUUID().replaceAll("-", "")}`);
  const mintId = deps.mintRecordId ?? mintRecordId;

  const state = normalizeState(load());
  for (const r of Object.values(state.records)) r.internal ??= {};
  // A confirmed send's text is never read again: the message is in the conversation itself.
  for (const c of Object.values(state.continuations)) if (c?.send?.confirmed) delete c.send.text;

  /**
   * Durable provenance: every session Manta made as a handoff successor. Written at commit (writeLinks); backfilled here,
   * synchronously at every start, from the links and committed records that exist now (state written before the set existed).
   * Idempotent, and never pruned with the records. @returns {boolean} whether anything was added
   */
  function backfillSuccessors() {
    let changed = false;
    const mark = (sid) => {
      if (typeof sid === "string" && sid && !state.successors[sid]) {
        state.successors[sid] = true;
        changed = true;
      }
    };
    for (const [sid, l] of Object.entries(state.links)) {
      if (l?.replaces || l?.branchedFrom) mark(sid);
    }
    for (const r of Object.values(state.records)) if (r?.state === "committed") mark(r.successorId);
    return changed;
  }
  let successorsBackfilled = backfillSuccessors(); // true until a persist carries it

  // Links written before they carried the handoff message's id get it from their record, while the record still exists.
  for (const r of Object.values(state.records)) {
    const l = r.state === "committed" ? state.links[r.successorId] : null;
    if (l && (l.replaces || l.branchedFrom) && l.handoffMessageId === undefined) {
      l.handoffMessageId = handoffMessageIdOf(r);
      successorsBackfilled = true;
    }
  }

  // PAUSED (the box's upgrade is migrating opencode, so nothing may be posted, cancelled, interrupted or re-linked on its
  // behalf): the background work — relays, their suppression, the retry driver, the repair and its watch list — defers instead
  // (relays record themselves durably, the rest simply waits); `setPaused(false)` picks the deferred work up again.
  let paused = false;
  const isPaused = () => paused || Boolean(deps.isPaused?.());

  // ---- in-memory runtime state (starts empty on every boot) -----------------
  const reservations = new Map(); // target session -> admissions in flight
  const userRev = new Map(); // target session -> accepted admissions so far
  const ops = new Map(); // session -> { kind: "handoff-generate" | "handoff-start" | "compaction", token }
  const startTokens = new Map(); // record id -> the operation token its start holds (released with the run)
  const releasing = new Set(); // targets whose held queue must drain before anything posts directly
  const draining = new Map(); // target -> the drain under way
  const running = new Set(); // record ids with a runStart in flight
  // record id -> AbortController of the write-and-start under way for a handoff that starts by itself. Aborted at its
  // deadline, or by a clear / delete: nothing waits for it any more, and its late answers change nothing.
  const runs = new Map();
  const awaitedTurns = new Map(); // record id -> {quiet}: its chat's running turn may end without this process hearing of it
  const writing = new Map(); // session -> id of the handoff being written for it: what arrives meanwhile is held
  const stepCtx = new Map(); // session -> { tokens, providerID, modelID, at }
  const startCtx = new Map(); // session -> the context of its first step (read at most once; only a new session's is asked)
  const turns = new Map(); // session -> { busy, errored }
  const chains = new Map();
  const waiters = new Map(); // held item id -> { resolve, reject } (a direct admission waiting on its own claim)
  const retryTimers = new Map();

  // Targets with held admissions from before a restart keep joining the queue
  // until recovery drains it; a commit that was mid-flight too.
  for (const r of Object.values(state.records)) if (r.internal.writing && ["requested", "generating", "ready"].includes(r.state)) writing.set(r.fromSessionId, r.id);
  for (const [target, q] of Object.entries(state.held)) if (q.length > 0 && !state.fences[target] && !writing.has(target)) releasing.add(target);
  for (const r of Object.values(state.records)) if (r.state === "starting" && r.internal.commit && r.successorId) releasing.add(r.successorId);

  const hook = async (name) => {
    if (typeof hooks.step === "function") await hooks.step(name);
  };

  // ---- persistence ----------------------------------------------------------
  // Saves run one at a time. Each save takes a snapshot of the store (by default a deep clone of all of it), so the
  // snapshots must not pile up: a save that has to wait behind another is shared — every persist() made while it waits joins
  // it, and it takes its snapshot only when it starts, so it covers all of those changes at once. (Before, every call queued
  // its own clone; ~500 hidden one-shot sessions created and deleted in 30 minutes outran the writer and the queue grew
  // to 4 GB.) When nothing is running the snapshot is still taken at call time, exactly as before.
  let saveTail = Promise.resolve();
  let activeSaves = 0; // created and not finished (queued or running)
  let queuedSave = null; // a save waiting behind another one, that later calls join
  const takeSnapshot = () => snapshot(state);
  function persist() {
    successorsBackfilled = false;
    if (queuedSave) return queuedSave.promise;
    const eager = activeSaves === 0 ? takeSnapshot() : null;
    const entry = { promise: null };
    activeSaves++;
    if (activeSaves > 1) queuedSave = entry;
    entry.promise = saveTail.then(async () => {
      if (queuedSave === entry) queuedSave = null;
      try {
        return await save(eager ?? takeSnapshot());
      } finally {
        activeSaves--;
      }
    });
    saveTail = entry.promise.catch(() => {});
    return entry.promise;
  }
  const replacedAt = (rec) => Boolean(state.links[rec?.fromSessionId]?.replacedBy);
  /** The ONLY way a record leaves the engine: the public view, with whether its source session was replaced. */
  const present = (rec) => publicRecord(rec, { replaced: replacedAt(rec) });
  function touch(rec) {
    rec.updatedAt = now();
    try {
      publish({ kind: "handoff", payload: publicEvent(rec, { replaced: replacedAt(rec) }) });
    } catch (e) {
      warn("[handoff] publish failed:", e?.message ?? e);
    }
  }
  /** Run a detached async job: its failure is logged, never an unhandled rejection. */
  function detach(label, fn) {
    return Promise.resolve()
      .then(fn)
      .catch((e) => {
        if (e?.crash) return; // a simulated process death (tests): nothing further happens
        warn(`[handoff] ${label} failed:`, e?.message ?? e);
      });
  }
  function serialize(key, fn) {
    const tail = (chains.get(key) ?? Promise.resolve())
      .then(fn)
      .catch((e) => warn(`[handoff] ${key} handling failed:`, e?.message ?? e));
    chains.set(key, tail);
    const drop = () => {
      if (chains.get(key) === tail) chains.delete(key);
    };
    tail.then(drop, drop);
    return tail;
  }

  // ---- §6.2 one maintenance operation per session -----------------------------
  // The registry holds { kind, token }. A release frees only the lock its own token took, so a stale or
  // foreign release can never free someone else's operation.
  /**
   * @returns {string|null} a fresh token, or null when any operation holds the session. `reentrant: true`
   * succeeds when the held kind equals `kind` and returns the HELD token (a start / resume / recovery re-enters).
   */
  function acquireOperation(sessionId, kind, { reentrant = false } = {}) {
    const cur = ops.get(sessionId);
    if (cur) return reentrant && cur.kind === kind ? cur.token : null;
    const token = `op_${randomUUID().replaceAll("-", "")}`;
    ops.set(sessionId, { kind, token });
    return token;
  }
  function releaseOperation(sessionId, token) {
    if (token && ops.get(sessionId)?.token === token) ops.delete(sessionId);
  }
  const opKind = (sessionId) => ops.get(sessionId)?.kind ?? null;
  /** Recovery only: take the session's lock whoever holds it. The previous holder's token no longer releases anything. */
  function takeOperation(sessionId, kind) {
    const token = `op_${randomUUID().replaceAll("-", "")}`;
    ops.set(sessionId, { kind, token });
    return token;
  }
  /** Release the lock a start holds, then forget its token. */
  function releaseStart(rec) {
    releaseOperation(rec.fromSessionId, startTokens.get(rec.id));
    startTokens.delete(rec.id);
  }

  // ---- §6.1 the resolver -------------------------------------------------------
  function followReplacement(sessionId) {
    let t = sessionId;
    const seen = new Set();
    while (state.links[t]?.replacedBy && !seen.has(t)) {
      seen.add(t);
      t = state.links[t].replacedBy;
    }
    return t;
  }
  /**
   * SYNC. Follow REPLACEMENT links (never ancestry) to the live end. `fenced`
   * means admissions to `target` must be held right now (a transition fence).
   * @returns {{ target: string, fenced: boolean }}
   */
  function resolveAdmissionTarget(sessionId) {
    const target = followReplacement(sessionId);
    return { target, fenced: Boolean(state.fences[target]) };
  }
  const queueLen = (t) => state.held[t]?.length ?? 0;
  const holdActive = (t) => Boolean(state.fences[t]) || queueLen(t) > 0 || releasing.has(t) || Boolean(state.continuations[t]?.claim);

  /** A switch owns the conversation: fenced, releasing what was held, or claiming an armed successor's context. */
  function isSwitching(sessionId) {
    const { target } = resolveAdmissionTarget(sessionId);
    return Boolean(state.fences[target]) || releasing.has(target) || Boolean(state.continuations[target]?.claim);
  }

  // ---- admissions ---------------------------------------------------------------
  /** A handoff is under way on `target`: its text is being written, or it is switching the chat away. Everything waits. */
  const handingOff = (target) => writing.has(target) || Object.values(state.records).some((r) => r.state === "starting" && r.how === "clear" && r.fromSessionId === target);

  /** Call after every change to `held` / `returned`. */
  function heldChanged(sid) {
    try {
      onHeldChanged(sid);
    } catch (e) {
      warn("[handoff] announcing the waiting messages failed:", e?.message ?? e);
    }
  }

  const rawPost = (kind, target, args) =>
    kind === "synthetic" ? oc.postSynthetic(target, args) : oc.sendPrompt({ ...args, sessionId: target });

  function stampId(kind, args) {
    if (kind === "synthetic") {
      const id = args.id ?? mintMessageId();
      return { id, args: { ...args, id } };
    }
    const id = args.messageID ?? mintMessageId();
    return { id, args: { ...args, messageID: id } };
  }

  /** Settles when the held item `id` has gone out (or was refused). */
  function awaitDelivery(id) {
    const done = new Promise((resolve, reject) => waiters.set(id, { resolve, reject }));
    done.catch(() => {});
    return done;
  }

  /** `fromApp`: a person sent it, so a refusal keeps it (`state.returned`). */
  async function enqueue(target, kind, args, id, { fromApp = false } = {}) {
    (state.held[target] ??= []).push({ id, kind, args, at: now(), ...(fromApp ? { fromApp } : {}) });
    await persist();
    if (kind === "prompt") heldChanged(target);
  }

  /**
   * The message is in the session's inbox or history. TRI-STATE: true / false / "unknown". `false` needs the inbox to be
   * readable AND a strict message read that says 404 (`oc.readMessage`, which tells a miss from a failure; `getMessage`
   * answers null for both, so it is only the fallback for a caller that doesn't supply the strict read).
   */
  async function reconcile(target, id) {
    try {
      const inbox = await oc.listInbox(target);
      if (Array.isArray(inbox) && inbox.some((i) => i?.id === id)) return true;
      if (typeof oc.readMessage === "function") {
        const r = await oc.readMessage(target, id);
        if (r?.state === "found") return true;
        return r?.state === "missing" ? false : "unknown";
      }
      return (await oc.getMessage(target, id)) ? true : false;
    } catch {
      return "unknown";
    }
  }

  /**
   * Post with the idempotent-id discipline of §5.3 step 3: a definitive refusal
   * of the FIRST attempt is a refusal; anything uncertain is reconciled by id
   * (inbox + history), and an absent message is re-posted with the same id.
   * `st.uncertain` carries across calls (and restarts, via `attempted`). `st.guardPause` (held admissions) makes every POST
   * wait while the box is paused for its opencode upgrade: `paused` means nothing was posted and nothing was decided.
   * @returns {Promise<{ outcome: "accepted"|"refused"|"pending"|"paused", error?: any }>}
   */
  async function postReconcile(target, kind, args, id, st) {
    for (let attempt = 0; attempt < MAX_POST_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(retryDelayMs);
      if (st.uncertain) {
        const found = await reconcile(target, id);
        if (found === true) return { outcome: "accepted" };
        if (found === "unknown") continue; // can't tell whether the earlier attempt landed: asking again, never posting blind
      }
      if (st.guardPause && isPaused()) return { outcome: "paused" }; // immediately before the POST
      reservations.set(target, (reservations.get(target) ?? 0) + 1);
      try {
        await rawPost(kind, target, args);
        userRev.set(target, (userRev.get(target) ?? 0) + 1);
        return { outcome: "accepted" };
      } catch (e) {
        if (isDefinite(e) && !st.uncertain) return { outcome: "refused", error: e };
        // A journal entry refused after a lost answer is settled like a first refusal, once a read proves opencode doesn't
        // hold it (never on "already there"): left at the head it would keep the chat refusing for ever.
        if (st.guardPause && isDefinite(e) && e.status !== 409 && (await reconcile(target, id)) === false) return { outcome: "refused", error: e };
        st.uncertain = true;
      } finally {
        reservations.set(target, Math.max(0, (reservations.get(target) ?? 1) - 1));
      }
    }
    return { outcome: "pending" };
  }

  /**
   * Post one held item to `target`; the head item of an armed successor claims
   * its preamble first (§5.4).
   */
  async function postHeldItem(target, item) {
    const cont = state.continuations[target];
    let args = item.args;
    let claiming = false;
    if (cont?.preamble) {
      if (!cont.claim) {
        cont.claim = { messageId: item.id, kind: item.kind, args: applyPreamble(item.kind, item.args, cont.preamble) };
        await persist();
        await hook("claim");
        args = cont.claim.args;
        claiming = true;
      } else if (cont.claim.messageId === item.id) {
        args = cont.claim.args;
        claiming = true;
        item.attempted = true; // a claim found on disk was (maybe) already posted
      } else {
        return { outcome: "pending" };
      }
    }
    const wasAttempted = item.attempted === true;
    if (!claiming && !wasAttempted) {
      item.attempted = true;
      await persist();
    }
    const res = await postReconcile(target, item.kind, args, item.id, { uncertain: wasAttempted, guardPause: true });
    if (claiming) {
      if (res.outcome === "accepted") {
        delete cont.preamble;
        delete cont.claim;
        // Clients show the carried-over context until it is sent: tell them it was.
        const rec = state.records[cont.recordId];
        if (rec) touch(rec);
      } else if (res.outcome === "refused") {
        delete cont.claim;
      }
    }
    return res;
  }

  /** Drain `target`'s held queue in order. Re-entrancy safe; keeps `releasing` set until the queue is empty. */
  function drainHeld(target) {
    // a second caller waits for the drain under way: it may not go on as if the queue had gone out
    let run = draining.get(target);
    if (!run) {
      run = drainQueue(target).finally(() => draining.delete(target));
      draining.set(target, run);
    }
    return run;
  }

  async function drainQueue(target) {
    releasing.add(target);
    for (;;) {
      const q = state.held[target];
      if (!q || q.length === 0) break;
      const item = q[0];
      if (isPaused()) return pauseHeld(target, item); // checked again, right before the POST, inside postReconcile
      const res = await postHeldItem(target, item);
      if (res.outcome === "paused") return pauseHeld(target, item);
      if (res.outcome === "pending") {
        scheduleRetry(`drain:${target}`, () => drainHeld(target));
        const w = waiters.get(item.id);
        if (w) {
          waiters.delete(item.id);
          w.reject(Object.assign(new Error("delivery could not be confirmed yet"), { uncertain: true }));
        }
        return;
      }
      // Sync with the claim clearing above: one persist covers both. (Re-read the
      // queue: a commit may have replaced the array while the post was in flight.)
      if (state.held[target]?.[0] === item) {
        state.held[target].shift();
        // what a person sent is never dropped: a refused one waits for them, out of the queue
        if (res.outcome === "refused" && item.fromApp) (state.returned[target] ??= []).push(item);
      }
      await hook("release-post");
      await persist();
      if (item.kind === "prompt") heldChanged(target);
      const w = waiters.get(item.id);
      if (w) {
        waiters.delete(item.id);
        if (res.outcome === "accepted") w.resolve({ deliveredTo: target });
        else w.reject(res.error);
      } else if (res.outcome === "refused" && !item.fromApp) {
        try {
          await onHeldFailure({ target, item, error: res.error });
        } catch (e) {
          warn("[handoff] held-failure report failed:", e?.message ?? e);
        }
      }
    }
    // Empty: end the hold in the same synchronous block as the emptiness check.
    delete state.held[target];
    releasing.delete(target);
    await persist();
  }

  /**
   * The box is paused for its opencode upgrade: leave the held queue exactly as it is (the item stays at the head, its claim and
   * `attempted` mark untouched, the hold stays in force) and start no retry timer — `setPaused(false)` restarts the drain. A
   * caller waiting on its own admission is told the delivery is deferred (the item still goes out on resume).
   */
  function pauseHeld(target, item) {
    const w = waiters.get(item.id);
    if (w) {
      waiters.delete(item.id);
      w.reject(Object.assign(new Error("delivery is deferred while the box upgrades opencode"), { uncertain: true }));
    }
  }

  function scheduleRetry(key, fn, attempt = 1) {
    if (retryTimers.has(key)) return;
    const h = timers.setTimeout(() => {
      retryTimers.delete(key);
      detach(key, fn);
    }, retryDelayMs * Math.min(attempt, 8));
    h?.unref?.();
    retryTimers.set(key, h);
  }

  /**
   * `resend`: the sender never heard what became of this message id. V2 dedupes a repeated id only inside one session,
   * so before it is forwarded past the part it was sent to, ask the parts behind the target (and the target itself
   * while a fence would forward it) whether they already hold it. Returns that part, or null. A part that can't be
   * asked throws: sending then could run the instruction twice.
   */
  async function partHolding(parts, messageId) {
    for (const part of parts) {
      // Inbox first: an item only ever moves from the inbox into the transcript.
      const inbox = await oc.listInbox(part).catch((e) => {
        if (e?.status === 404) return []; // a deleted session holds nothing
        throw e;
      });
      if (inbox.some((item) => item.id === messageId)) return part;
      const { state: found } = await oc.readMessage(part, messageId);
      if (found === "found") return part;
      if (found !== "missing") throw new Error("Couldn't check whether this message already arrived — try again.");
    }
    return null;
  }

  /** The parts a message for `sessionId` would be forwarded past. Synchronous: a first send never waits on the check. */
  function forwardedPast(sessionId) {
    const { target, fenced } = resolveAdmissionTarget(sessionId);
    const parts = [];
    for (let part = sessionId; part !== target && !parts.includes(part); part = state.links[part].replacedBy) parts.push(part);
    if (fenced) parts.push(target);
    return parts;
  }

  /** A message for `target` goes behind the journal rather than straight out. */
  const mustQueue = (target) => handingOff(target) || queueLen(target) > 0 || releasing.has(target) || Boolean(state.continuations[target]?.claim);

  /** The waiting app message with this id, wherever it moved to: `{target, list, item, returned}`, or null. */
  function findWaiting(id) {
    for (const section of [state.held, state.returned]) {
      for (const [target, list] of Object.entries(section)) {
        const item = list.find((i) => i.id === id && i.kind === "prompt");
        if (item) return { target, list, item, returned: section === state.returned };
      }
    }
    return null;
  }

  /**
   * The door of the apps' own prompt (`opencode:prompt`): never refused as busy. While a handoff is under way the message is
   * kept on disk and runs after it. The same `messageID` again gets the same answer and adds nothing.
   * @param {object} rawArgs sendPrompt args, `sessionId` included
   * @returns {Promise<{ deliveredTo: string, held?: boolean, messageId?: string }>}
   */
  async function admitUserPrompt(rawArgs) {
    const { sessionId, ...args } = rawArgs ?? {};
    const messageId = args.messageID;
    const asked = new Set();
    // A handoff can start or finish while a part is being asked: go round until nothing new needs asking, and await
    // nothing between that look and the queueing below.
    let target, fenced, hold;
    for (;;) {
      const waiting = messageId ? findWaiting(messageId) : null;
      if (waiting) return { deliveredTo: state.fences[waiting.target]?.successorId ?? waiting.target, held: true, messageId };
      ({ target, fenced } = resolveAdmissionTarget(sessionId));
      hold = fenced || mustQueue(target);
      if (!messageId || (!hold && args.resend !== true)) break;
      // about to be queued: the first try may already be in the session it went to, the target itself included
      const parts = [...forwardedPast(sessionId), ...(hold ? [target] : [])].filter((part) => !asked.has(part));
      if (parts.length === 0) break;
      const holder = await partHolding(parts, messageId);
      if (holder) return { deliveredTo: holder };
      parts.forEach((part) => asked.add(part));
    }
    if (!hold) return admit("prompt", sessionId, args);
    const stamped = stampId("prompt", { ...args, delivery: args.delivery ?? "steer" });
    const deliveredTo = fenced ? state.fences[target].successorId : target;
    await enqueue(target, "prompt", stamped.args, stamped.id, { fromApp: true });
    return { deliveredTo, held: true, messageId: stamped.id };
  }

  /** The waiting prompts of `sid`, in the shape of the pending list. A refused one reads as `queue`: it waits for the person. */
  function heldItems(sid) {
    const item = (i, delivery) => ({
      id: i.id,
      text: typeof i.args?.text === "string" ? i.args.text : "",
      delivery,
      createdAt: i.at,
      attachmentCount: i.args?.attachments?.length ?? 0,
    });
    const prompts = (section) => (section[sid] ?? []).filter((i) => i.kind === "prompt");
    return [...prompts(state.returned).map((i) => item(i, "queue")), ...prompts(state.held).map((i) => item(i, i.args?.delivery === "queue" ? "queue" : "steer"))];
  }

  /** Its post has begun: from here OpenCode's own list answers for it. */
  const posting = (found) => !found.returned && (found.item.attempted === true || state.continuations[found.target]?.claim?.messageId === found.item.id);

  /** Take `item` out of `list` in place (a drain may hold the array). The caller persists. */
  function removeWaiting({ target, list, item, returned }) {
    list.splice(list.indexOf(item), 1);
    if (list.length > 0) return;
    if (returned) delete state.returned[target];
    else if (state.fences[target]) delete state.held[target]; // the fence's own commit / rollback finds nothing to release
    else if (!draining.has(target)) detach(`drain:${target}`, () => drainHeld(target)); // sees the empty queue: ends the hold
  }

  /** × / edit last on a waiting message. @returns the removed row, or null when it isn't waiting here */
  async function cancelHeld(id) {
    const found = findWaiting(id);
    if (!found || posting(found)) return null;
    const row = heldItems(found.target).find((i) => i.id === id);
    removeWaiting(found);
    const w = waiters.get(id);
    if (w) {
      waiters.delete(id);
      w.resolve({ deliveredTo: found.target, dropped: true });
    }
    await persist();
    heldChanged(found.target);
    return row;
  }

  /**
   * Wait / Send now on a waiting message. It never bypasses a handoff. Send now on a refused one posts it again and waits:
   * a second refusal rejects and the row stays.
   * @returns {Promise<{ outcome: "changed" } | null>} null when it isn't waiting here
   */
  async function setHeldDelivery(id, delivery) {
    const found = findWaiting(id);
    if (!found || posting(found)) return null;
    const { target, item, returned } = found;
    if (returned && delivery === "queue") return { outcome: "changed" };
    item.args = { ...item.args, delivery };
    if (!returned) {
      await persist();
      heldChanged(target);
      return { outcome: "changed" };
    }
    // back into the queue, as a message not yet tried
    removeWaiting(found);
    delete item.attempted;
    const now = !state.fences[target] && !handingOff(target);
    (state.held[target] ??= []).push(item);
    const sent = now ? awaitDelivery(id) : null;
    if (now) releasing.add(target);
    await persist();
    heldChanged(target);
    if (sent) {
      detach(`drain:${target}`, () => drainHeld(target));
      try {
        await sent;
      } catch (e) {
        if (e?.uncertain) throw e;
        throw new Error(`OpenCode refused this message: ${e?.message ?? e}`);
      }
    }
    return { outcome: "changed" };
  }

  /**
   * A message to a session — the one entry point every prompt/synthetic writer
   * goes through (promptDelivery's send, the rpc send handler, delegate's result
   * post). The FIRST synchronous action is the resolve + reserve.
   * @param {"prompt"|"synthetic"} kind
   * @param {string} sessionId
   * @param {object} rawArgs sendPrompt args (minus sessionId), or the synthetic body
   * @returns {Promise<{ deliveredTo: string, held?: boolean, messageId?: string }>}
   */
  async function admit(kind, sessionId, rawArgs) {
    const { target, fenced } = resolveAdmissionTarget(sessionId); // sync, before any await
    const cont = state.continuations[target];
    const queued = mustQueue(target);
    if (!fenced && !queued && !cont?.preamble) {
      // The ordinary case: nothing is in the way. Reserve, post, bump the revision.
      reservations.set(target, (reservations.get(target) ?? 0) + 1);
      try {
        await rawPost(kind, target, rawArgs ?? {});
        userRev.set(target, (userRev.get(target) ?? 0) + 1);
        return { deliveredTo: target };
      } finally {
        reservations.set(target, Math.max(0, (reservations.get(target) ?? 1) - 1));
      }
    }
    // Held / claiming: the message needs a stable id before it is persisted.
    const { id, args } = stampId(kind, rawArgs ?? {});
    if (fenced || queued) {
      const deliveredTo = fenced ? state.fences[target].successorId : target;
      await enqueue(target, kind, args, id);
      return { deliveredTo, held: true, messageId: id };
    }
    // First admission to an armed successor: it claims the preamble. Its own
    // queue entry makes the claim durable and orders everything behind it.
    (state.held[target] ??= []).push({ id, kind, args, at: now() });
    releasing.add(target);
    const done = awaitDelivery(id);
    await persist();
    if (kind === "prompt") heldChanged(target);
    detach(`drain:${target}`, () => drainHeld(target));
    return { ...(await done), messageId: id };
  }

  /**
   * The door for a sender that still has its message and can send it again: during a switch it is refused before anything is
   * posted or stored. Work whose producer can't try again goes to `admit` instead, which keeps it in the journal.
   */
  async function admitFromSender(kind, sessionId, rawArgs) {
    // A resend whose first try did arrive is told so, also during a switch. A handoff can start or finish while a part is
    // being asked, so this goes on until every part it would be forwarded past NOW was asked: nothing is awaited after that.
    if (kind === "prompt" && rawArgs?.resend === true && rawArgs.messageID) {
      const asked = new Set();
      for (let parts; (parts = forwardedPast(sessionId).filter((part) => !asked.has(part))).length > 0; ) {
        const holder = await partHolding(parts, rawArgs.messageID);
        if (holder) return { deliveredTo: holder };
        parts.forEach((part) => asked.add(part));
      }
    }
    if (isSwitching(sessionId)) {
      // `rpcStatus`, not `status`: a sender must never read this as OpenCode's own answer.
      throw Object.assign(new HandoffError("busy", "A handoff is starting — try again in a moment."), { rpcStatus: ERROR_STATUS.busy });
    }
    return admit(kind, sessionId, rawArgs);
  }

  /**
   * A schedule was cancelled: recall its firings that are still held (journalled, not yet posted). A held prompt carries
   * `args.scheduleIds` (the schedules that still want it; absent when any sender behind it is not a schedule); the cancelled id
   * is removed from it, and the prompt itself goes when none is left. NEVER recalled: an item the drain has begun posting
   * (`attempted`) or the one a continuation claim is built on — those are dispatched turns, not waiting ones. Persisted before
   * it returns, so a restart cannot bring a cancelled firing back; a failed persist rejects (the caller says so).
   * @returns {Promise<number>} how many held prompts were dropped
   */
  async function dropHeldForSchedule(scheduleId) {
    if (typeof scheduleId !== "string" || !scheduleId) return 0;
    let dropped = 0;
    let changed = false;
    const emptied = [];
    for (const [target, queue] of Object.entries(state.held)) {
      const claimId = state.continuations[target]?.claim?.messageId;
      const kept = [];
      for (const item of queue) {
        const ids = item.args?.scheduleIds;
        if (!Array.isArray(ids) || !ids.includes(scheduleId) || item.attempted === true || item.id === claimId) {
          kept.push(item);
          continue;
        }
        changed = true;
        const rest = ids.filter((x) => x !== scheduleId);
        if (rest.length > 0) {
          item.args = { ...item.args, scheduleIds: rest };
          kept.push(item);
        } else {
          dropped++;
          // A direct admission still waiting on its own claim (its first journal write may be in flight) must not be left
          // hanging: its sender (promptDelivery, the scheduler tick behind it) waits for this answer.
          const w = waiters.get(item.id);
          if (w) {
            waiters.delete(item.id);
            w.resolve({ deliveredTo: target, dropped: true });
          }
        }
      }
      if (kept.length === queue.length && !queue.some((i) => i.args?.scheduleIds?.includes?.(scheduleId))) continue;
      // Edit in place: a drain in progress holds this array.
      queue.splice(0, queue.length, ...kept);
      if (queue.length === 0) emptied.push(target);
    }
    if (!changed) return 0;
    const touched = Object.keys(state.held);
    for (const target of emptied) {
      if (state.fences[target]) delete state.held[target]; // the fence's own commit / rollback finds nothing to release
      else if (!draining.has(target)) detach(`drain:${target}`, () => drainHeld(target)); // sees the empty queue: ends the hold
    }
    await persist();
    touched.forEach(heldChanged);
    return dropped;
  }

  /**
   * A slash command is never held: while a handoff is under way on the session it is refused with a reason the user can act
   * on. A background run works beside the chat, so only the switch refuses it.
   */
  function guardCommand(sessionId, { background = false } = {}) {
    const { target } = resolveAdmissionTarget(sessionId);
    const busy = background ? holdActive(target) && !(writing.has(target) && !state.fences[target] && !releasing.has(target)) : holdActive(target) || handingOff(target);
    // (`rpcStatus`: the app shows the sentence, not the code)
    if (busy) throw Object.assign(new HandoffError("busy", "A handoff is starting — try again in a moment."), { rpcStatus: ERROR_STATUS.busy });
    return { target };
  }

  // ---- records -------------------------------------------------------------------
  const recordsFor = (sid) => Object.values(state.records).filter((r) => r.fromSessionId === sid);
  const isDismissed = (sid) => typeof state.dismissedSessions[sid] === "number";
  const hasOwnMode = (sid) => HANDOFF_MODES.includes(state.sessionModes[sid]);
  /**
   * The effective mode, where it came from, and whether the session is UNATTENDED
   * (a manta-owned running job: nobody is looking at its window, so a card would
   * never be answered). Without an own mode a job is `auto` (source "job"); an own
   * `auto` on a job is unattended too; an own `suggest`/`off` is an explicit choice
   * and is never looked up. The job lookup is made only when the own mode is `auto`
   * or absent; a failed lookup means "not a job".
   * @returns {Promise<{ mode: string, isDefault: boolean, source: "own"|"job"|"box", unattended: boolean }>}
   */
  async function resolveMode(sid) {
    const own = hasOwnMode(sid) ? state.sessionModes[sid] : null;
    if (own !== null && own !== "auto") return { mode: own, isDefault: false, source: "own", unattended: false };
    let owner = null;
    try {
      owner = await runningJobOwner(sid);
    } catch (e) {
      warn("[handoff] the job lookup failed; treating the session as not a job:", e?.message ?? e);
    }
    const unattended = owner === "manta";
    if (own !== null) return { mode: own, isDefault: false, source: "own", unattended };
    if (unattended) return { mode: "auto", isDefault: true, source: "job", unattended: true };
    return { mode: normalizeMode(await getMode()), isDefault: true, source: "box", unattended: false };
  }
  const modeFor = async (sid) => (await resolveMode(sid)).mode;
  // Only these block a new automatic attempt: a `ready` card has no dismiss action, so it must never wedge auto mode.
  const IN_FLIGHT_STATES = ["requested", "generating", "starting"];

  function newRecord({ fromSessionId, kind, trigger, plan, body, goal, contextTokens }) {
    const t = now();
    const rec = {
      id: mintId(),
      fromSessionId,
      kind,
      trigger,
      state: "requested",
      text: typeof body === "string" ? body : "",
      ...(typeof contextTokens === "number" && Number.isFinite(contextTokens) && contextTokens > 0 ? { contextTokens } : {}),
      createdAt: t,
      updatedAt: t,
      internal: {
        plan: plan ?? null,
        body: typeof body === "string" && body.trim() ? body : undefined,
        goal: typeof goal === "string" && goal.trim() ? goal.trim() : undefined,
        baselineRevision: userRev.get(followReplacement(fromSessionId)) ?? 0,
      },
    };
    state.records[rec.id] = rec;
    return rec;
  }

  /** §6.3: a pending `send` handoff — the delegate settler defers a job's completion while one exists on its session. */
  function hasPendingSend(sessionId) {
    return recordsFor(sessionId).some(
      (r) =>
        (r.state === "requested" || r.state === "generating" || r.state === "starting") &&
        (r.internal.plan?.disposition === "send" || r.disposition === "send"),
    );
  }

  /** True while `sessionId` is a handoff's minted successor that isn't committed and released yet — busy, but not a run to adopt. */
  function isSuccessor(sessionId) {
    if (!sessionId) return false;
    if (releasing.has(sessionId)) return true;
    return Object.values(state.records).some((r) => r.successorId === sessionId && r.state === "starting");
  }

  /** Every session `isSuccessor` answers true for, as one set: for a caller that asks about many sessions at once (a tree pass). */
  function successorsStarting() {
    const out = new Set(releasing);
    for (const r of Object.values(state.records)) if (r.state === "starting" && r.successorId) out.add(r.successorId);
    return out;
  }

  /** The fact lines, split into the ones the size cap may never drop and the rest. `messages` = the transcript already read. */
  async function gatherFacts(sessionId, messages) {
    let asks = [];
    try {
      asks = await openAsks(sessionId);
    } catch (e) {
      warn("[handoff] reading the open asks failed:", e?.message ?? e);
    }
    try {
      const raw = await gather.facts?.(sessionId, { messages: messages ?? undefined });
      return raw || asks.length ? factGroups({ ...raw, openAsks: asks }) : { protectedFacts: [], facts: [] };
    } catch (e) {
      warn("[handoff] gathering facts failed:", e?.message ?? e);
      return { protectedFacts: [], facts: [] };
    }
  }

  /** The waiting cards, as the successor is told them: read when the prompt is sent, since cards are asked and answered while it is written. */
  async function openCards(rec) {
    let cards = null;
    try {
      cards = await openQuestions(rec.fromSessionId);
    } catch (e) {
      warn("[handoff] reading the waiting question cards failed:", e?.message ?? e);
    }
    return openCardsText(cards, { branch: rec.how === "new-session" });
  }

  /** The transcript, read ONCE per produced text (null when it can't be read). */
  async function readTranscript(sessionId, signal) {
    try {
      const m = await gather.messages?.(sessionId, { signal });
      return Array.isArray(m) ? m : null;
    } catch (e) {
      warn("[handoff] reading the transcript failed:", e?.message ?? e);
      return null;
    }
  }

  /** The newest thing said or done in the chat: what a written text must still be up to date with. */
  async function position(sessionId, signal) {
    const rows = await oc.listRawTimeline(sessionId, { maxPages: 1, signal });
    return rows.findLast((r) => CHAT_RECORDS.has(r?.type))?.id ?? null;
  }

  async function sessionQuiet(sessionId, signal) {
    return (await quietState(sessionId, signal)) === "quiet";
  }

  /** `busy` = a turn is running or waiting to; `unknown` = opencode couldn't be asked. */
  async function quietState(sessionId, signal) {
    for (let i = 0; i < quietRetries; i++) {
      if (i > 0) await sleep(quietDelayMs);
      try {
        const active = await oc.listActive();
        if (Array.isArray(active) && active.includes(sessionId)) continue;
        const inbox = await oc.listInbox(sessionId, { signal: signal ?? AbortSignal.timeout(inboxTimeoutMs) });
        if (Array.isArray(inbox) && inbox.length > 0) continue;
        if ((reservations.get(sessionId) ?? 0) > 0) continue; // a message still being posted
        return "quiet";
      } catch (e) {
        warn("[handoff] checking whether the conversation is idle failed:", e?.message ?? e);
        return "unknown";
      }
    }
    return "busy";
  }

  /** The session's context size right now: the last observed step, else one transcript measurement; undefined when unknown. */
  async function measuredTokens(sessionId) {
    const seen = stepCtx.get(sessionId)?.tokens;
    if (typeof seen === "number") return seen;
    try {
      return (await gather.measureContext?.(sessionId))?.tokens ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Server-generated text via POST /session/{id}/generate: 120 s timeout, one retry (§2). */
  async function generateText(sessionId, goal, signal) {
    const prompt = buildGeneratePrompt({ goal });
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(generateTimeoutMs);
        const text = await oc.generate(sessionId, prompt, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
        if (typeof text === "string" && text.trim()) return text.trim();
        lastErr = new Error("empty response");
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr ?? new Error("generation failed");
  }

  const modelName = (m) => m?.name || `${m?.providerID}/${m?.modelID}`;

  /** A person-readable cause from a failed model call (spec B3). */
  function describeCause(e) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError" || /timed? ?out/i.test(String(e?.message ?? ""))) return "it timed out";
    if (e?.status === 429) return "it is rate limited";
    if (e?.status === 402 || /credit|quota|billing/i.test(String(e?.message ?? ""))) return "it is out of credit";
    if (e?.status === 401 || e?.status === 403) return "it isn't authorised";
    const m = String(e?.message ?? "").replace(/\s+/g, " ").trim();
    return m ? m.slice(0, 120) : "it returned an error";
  }

  /** The model a Rewrite would bill: the session's own (settings first, then what its last step used). */
  async function sessionModelOf(sid, messages) {
    try {
      const rs = await oc.readSession(sid);
      const m = rs?.state === "found" ? settingsOf(rs.session).model : undefined;
      if (m?.providerID && m?.modelID) return { providerID: m.providerID, modelID: m.modelID };
    } catch {
      /* fall through */
    }
    const seen = stepCtx.get(sid);
    if (seen?.providerID && seen?.modelID) return { providerID: seen.providerID, modelID: seen.modelID };
    for (const m of [...(messages ?? [])].reverse()) {
      if (m?.info?.role === "assistant" && m.info.providerID && m.info.modelID) return { providerID: m.info.providerID, modelID: m.info.modelID };
    }
    return null;
  }

  /** What a Rewrite is expected to cost (spec B5); null when the session's model is unknown. Never throws, never NaN. */
  async function buildRewriteEstimate(rec, messages) {
    const estTokens = rec.contextTokens;
    if (typeof estTokens !== "number" || !Number.isFinite(estTokens)) return null;
    const model = await sessionModelOf(rec.fromSessionId, messages);
    if (!model) return null;
    let lp = null;
    try {
      lp = await listPrice(model);
    } catch (e) {
      warn("[handoff] pricing the rewrite failed:", e?.message ?? e);
    }
    const oneHour = lp?.oneHour === true;
    const rates = priceForPrompt(lp?.listPrice ?? null, estTokens);
    return { providerID: model.providerID, modelID: model.modelID, estTokens, estCostUsd: estimateRewriteCostUsd({ rates, oneHour, estTokens }), subscription: lp?.subscription === true };
  }

  /** The Summary model writes a handoff from a condensed transcript. Throws Error(reason sentence). */
  async function writeCondensed({ summary, goal, messages }) {
    const limit = summary.limit?.context;
    const overhead = estimateTokens(buildCondensedPrompt({ goal, transcript: "" }));
    const cond = condenseTranscript(messages, { maxTokens: condenseBudget({ contextLimit: limit, promptOverhead: overhead }) });
    const prompt = buildCondensedPrompt({ goal, transcript: cond.text });
    const inputTokens = estimateTokens(prompt);
    if (inputTokens > inputBudget(limit)) throw Object.assign(new Error(`The conversation is too large for ${modelName(summary)}.`), { settled: true });
    const model = { providerID: summary.providerID, modelID: summary.modelID };
    let instruction = prompt;
    let cause = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      let text;
      try {
        text = await generateCheap(model, instruction, { signal: AbortSignal.timeout(condensedTimeoutMs) });
      } catch (e) {
        warn("[handoff] the summary model failed:", e?.message ?? e);
        throw Object.assign(new Error(`${modelName(summary)} couldn't write the handoff: ${describeCause(e)}.`), { settled: true });
      }
      const body = typeof text === "string" ? text.trim() : "";
      const missing = body ? missingHeadings(body) : [];
      if (body && missing.length === 0) return { body, inputTokens };
      cause = body ? `it left out ${missing.join(", ")}` : "it returned nothing";
      instruction = `${prompt}${buildReminder(body ? missing : [])}`;
    }
    throw Object.assign(new Error(`${modelName(summary)} couldn't write the handoff: ${cause}.`), { settled: true });
  }

  /** An automatic attempt that ends with nothing to show: no card, no cooldown. SYNC; the caller persists. */
  function discardAttempt(rec) {
    rec.state = "cancelled";
    touch(rec); // clients drop the card
    delete state.records[rec.id];
    // The finished card this attempt replaced comes back: nothing was written to replace it with.
    for (const id of rec.internal.superseded ?? []) {
      const old = state.records[id];
      if (old?.state !== "cancelled") continue;
      old.state = "ready";
      touch(old);
    }
  }

  /**
   * Fill `rec.text` and move it to `ready` (or `failed`). The agent's own body is
   * used when it carries every template heading (no model call, no attempt);
   * otherwise the server generates — with the session's own model, or, for a
   * long-idle session, the Summary model over a condensed transcript (B1). A run
   * launched by `launchGeneration` arrives with its lock `token` and its attempt;
   * one that starts here (a record that waited for its turn to end) takes both
   * itself. The lock is held until the FINAL state is persisted.
   * @returns {Promise<boolean>} whether the record is now `ready`
   */
  async function produceText(rec, { token = null } = {}) {
    const j = rec.internal;
    const sid = rec.fromSessionId;
    let held = token;
    let attemptId = j.attempt?.id ?? null;
    let writer = null; // "session" | "condensed", once decided
    let why = null;
    let transcript = null;
    let model = null;
    let inputTokens;
    let idleMs = null;
    let ttl = null;
    // The result is written only while this very run still owns the record.
    const live = () =>
      state.records[rec.id] === rec &&
      (attemptId ? rec.state === "generating" && j.attempt?.id === attemptId : !["cancelled", "dismissed", "failed"].includes(rec.state));
    const signal = runs.get(rec.id)?.signal; // set for a handoff that starts by itself
    const logLine = (outcome) => {
      if (!writer) return;
      try {
        log(`[handoff] writer=${writer} reason=${why} ctx=${rec.contextTokens ?? "?"} idle=${idleMs === null ? "?" : Math.round(idleMs / 1000)}s ttl=${ttl === null ? "?" : Math.round(ttl / 1000)}s model=${model ? `${model.providerID}/${model.modelID}` : "session"} in=${inputTokens ?? "-"} outcome=${outcome}`);
      } catch {
        /* a log line must never fail a handoff */
      }
    };
    const fail = async (reason) => {
      if (!live()) return false;
      const est = writer === "condensed" ? await buildRewriteEstimate(rec, transcript) : undefined;
      if (!live()) return false;
      const prev = j.attempt?.prev;
      if (prev?.state === "ready") {
        // A failed rewrite gives the ready card back, with every field it had.
        rec.state = "ready";
        rec.text = prev.text;
        rec.writer = prev.writer;
        rec.rewriteEstimate = prev.rewriteEstimate;
        j.textReady = prev.textReady;
      } else {
        rec.state = "failed";
        if (est) rec.rewriteEstimate = est;
      }
      rec.reason = reason;
      if (writer) {
        j.lastWriter = writer;
        j.lastKind = j.attempt?.kind;
      }
      j.attempt = undefined;
      j.forceWriter = undefined;
      touch(rec);
      await persist();
      if (j.plan?.disposition === "send") onPendingSendCleared(sid);
      logLine("failed");
      return false;
    };
    // The turn-end trigger's own run, as opposed to a Retry / Rewrite pressed on its card.
    const automatic = () => rec.trigger === "auto" && j.attempt?.kind !== "retry" && j.attempt?.kind !== "rewrite";
    // It found the conversation busy before anything was paid for (normal when a queued message or a background result
    // starts the next turn at once): no failed card and no cooldown, the next turn end over budget tries again.
    const standDown = async () => {
      if (!live()) return false;
      discardAttempt(rec);
      log("[handoff] automatic attempt skipped: the conversation is busy");
      await persist();
      if (j.plan?.disposition === "send") onPendingSendCleared(sid);
      return false;
    };
    try {
      let body = j.body && missingHeadings(j.body).length === 0 ? j.body : null;
      if (!body) {
        if (!held) {
          held = acquireOperation(sid, OP_GENERATE);
          if (!held) return automatic() ? standDown() : fail("Another operation is running on this conversation. Try again in a moment.");
          if (rec.state === "cancelled") return false; // stopped / paused meanwhile: nothing to report
          attemptId = `att_${randomUUID().replaceAll("-", "")}`;
          j.attempt = { id: attemptId, kind: "auto" };
          rec.state = "generating";
          rec.reason = undefined;
          j.baselineRevision ??= userRev.get(followReplacement(sid)) ?? 0;
          touch(rec);
          await persist();
        }
        const forced = j.forceWriter ?? null;
        j.forceWriter = undefined; // one-shot
        const quiet = await quietState(sid, signal);
        if (!live()) return false; // given up on while opencode took its time
        if (quiet !== "quiet") {
          if (automatic()) return standDown();
          // another turn has begun since Hand off was pressed: it waits for that one too
          if (quiet === "busy" && j.press && signal) {
            rec.state = "requested";
            j.attempt = undefined;
            await persist();
            return false;
          }
          if (forced) writer = forced; // a sticky attempt stays sticky across an early failure
          return fail("The conversation wasn't idle, so the handoff prompt couldn't be written. Try again when it is.");
        }
        if (j.press && signal) {
          try {
            j.boundary = await position(sid, signal);
          } catch (e) {
            warn("[handoff] reading where the conversation stands failed:", e?.message ?? e);
            return fail("The conversation couldn't be read. Try again.");
          }
          await persist();
        }
        transcript = await readTranscript(sid, signal);
        const completedAt = lastAssistantCompletedAt(transcript);
        idleMs = completedAt === null ? null : Math.max(0, now() - completedAt);
        try {
          ttl = Number(await cacheTtlMs());
          if (!(ttl > 0)) ttl = DEFAULT_CACHE_TTL_MS;
        } catch {
          ttl = DEFAULT_CACHE_TTL_MS;
        }
        let summary = null;
        try {
          summary = (await summaryModel()) ?? null;
        } catch (e) {
          warn("[handoff] the summary model lookup failed:", e?.message ?? e);
        }
        if (!live()) return false; // no model call for a run nobody waits for
        ({ writer, reason: why } = chooseWriter({ disposition: j.plan?.disposition ?? null, contextTokens: rec.contextTokens, idleMs, cacheTtlMs: ttl, summaryModel: summary, forced }));
        if (writer === "condensed") {
          if (!summary) return fail("No summary model is available.");
          model = { providerID: summary.providerID, modelID: summary.modelID };
          if (!transcript) return fail(`${modelName(summary)} couldn't write the handoff: the conversation couldn't be read.`);
          try {
            ({ body, inputTokens } = await writeCondensed({ summary, goal: j.goal, messages: transcript }));
          } catch (e) {
            if (!e?.settled) warn("[handoff] the condensed write failed:", e?.message ?? e);
            return fail(e?.settled ? e.message : `${modelName(summary)} couldn't write the handoff: ${describeCause(e)}.`);
          }
        } else {
          try {
            body = await generateText(sid, j.goal, signal);
          } catch (e) {
            warn("[handoff] generation failed:", e?.message ?? e);
            return fail("The model couldn't write the handoff prompt. Try again.");
          }
        }
      }
      const { protectedFacts, facts, openAsks: asks } = await gatherFacts(sid, transcript);
      const est = writer === "condensed" ? await buildRewriteEstimate(rec, transcript) : undefined;
      if (!live()) return false;
      rec.text = composeHandoffText({ body, facts, protectedFacts, openAsks: asks }).text;
      j.textReady = true;
      rec.state = "ready";
      rec.reason = undefined;
      rec.writer = writer === "condensed" ? { path: "condensed", providerID: model.providerID, modelID: model.modelID, ...(inputTokens !== undefined ? { inputTokens } : {}) } : { path: "session" };
      if (est) rec.rewriteEstimate = est;
      else delete rec.rewriteEstimate; // present only while the last attempt was condensed
      if (writer) {
        j.lastWriter = writer;
        j.lastKind = j.attempt?.kind;
      }
      j.attempt = undefined;
      j.forceWriter = undefined;
      touch(rec);
      await persist();
      logLine("ready");
      return true;
    } catch (e) {
      if (e?.crash) throw e;
      // Something unexpected (a failed save, a throwing dependency): the run ends visibly, never stuck on `generating`.
      warn("[handoff] producing the text failed:", e?.message ?? e);
      try {
        return await fail("The handoff couldn't be finished. Try again.");
      } catch {
        return false;
      }
    } finally {
      releaseOperation(sid, held);
    }
  }

  /**
   * The ONE way a run that GENERATES starts (create's server path, retry, rewrite):
   * take the lock → set the attempt and `generating` → persist → dispatch
   * `produceText` with the token. Any failure before the dispatch restores the
   * record, releases the lock and rethrows.
   * @param {any} rec
   * @param {{ kind: "create"|"retry"|"rewrite", prev?: any, forceWriter?: "session"|"condensed"|null }} o
   */
  async function launchGeneration(rec, { kind, prev = null, forceWriter = null }) {
    const j = rec.internal;
    const sid = rec.fromSessionId;
    const token = acquireOperation(sid, OP_GENERATE);
    if (!token) throw new HandoffError("busy", "Another operation is running on this conversation.", { handoff: present(rec) });
    const before = { state: rec.state, reason: rec.reason, attempt: j.attempt, forceWriter: j.forceWriter, baseline: j.baselineRevision };
    try {
      j.attempt = { id: `att_${randomUUID().replaceAll("-", "")}`, kind, ...(prev ? { prev } : {}) };
      j.forceWriter = forceWriter ?? undefined;
      j.baselineRevision ??= userRev.get(followReplacement(sid)) ?? 0;
      rec.state = "generating";
      rec.reason = undefined;
      touch(rec);
      await persist();
    } catch (e) {
      rec.state = before.state;
      rec.reason = before.reason;
      j.attempt = before.attempt;
      j.forceWriter = before.forceWriter;
      j.baselineRevision = before.baseline;
      releaseOperation(sid, token);
      touch(rec);
      throw e;
    }
    detach(`${kind} generate`, () => produceText(rec, { token }));
  }

  // ---- create (the routes' / the tool's entry) ------------------------------------
  /**
   * @param {{ sessionId: string, trigger: "user"|"button"|"agent", action?: "suggest"|"handoff", goal?: string, body?: string, start?: boolean }} input
   *   `start` (user / button only): hand off by itself, once the turn under way ends, instead of showing a card.
   */
  async function create(input = {}) {
    const { sessionId, trigger, action, goal, body, start = false } = input;
    if (typeof sessionId !== "string" || !sessionId) throw new HandoffError("invalid", "sessionId is required");
    if (!["user", "button", "agent"].includes(trigger)) throw new HandoffError("invalid", "trigger must be user, button or agent");
    if (trigger === "agent" && !["suggest", "handoff"].includes(action)) throw new HandoffError("invalid", "action must be suggest or handoff");
    if (body !== undefined && typeof body !== "string") throw new HandoffError("invalid", "body must be a string");
    if (typeof start !== "boolean" || (start && trigger === "agent")) throw new HandoffError("invalid", "start must be true or false, from the user or the button");
    const sid = followReplacement(sessionId);
    // A subagent is addressed by its session id: a handoff by IT would orphan the successor. An explicit user /
    // button press is the user's own decision and stays allowed.
    if (trigger === "agent" && (await isTaskChildSession(sid))) throw new HandoffError("subagent", SUBAGENT_HANDOFF_MESSAGE);
    const resolved = await resolveMode(sid);
    const plan = entryPlan({ mode: resolved.mode, trigger, action, unattended: resolved.unattended, start });
    // A dismissal silences suggestions only: a handoff the server starts itself (auto mode) is not one.
    if (trigger === "agent" && plan.produce === "card" && isDismissed(sid)) {
      throw new HandoffError("dismissed", "The user dismissed handoff suggestions in this conversation. Do not suggest a handoff again unless the user asks.");
    }
    // a press never waits for the transcript to be measured
    const contextTokens = start ? stepCtx.get(sid)?.tokens : await measuredTokens(sid);
    // A second press while one is on its way is that same handoff (no await between this look and the new record).
    const onItsWay = start && recordsFor(sid).find((r) => (r.how ?? r.internal.plan?.how) === "clear" && (IN_FLIGHT_STATES.includes(r.state) || runs.has(r.id)));
    if (onItsWay) {
      if (!["user", "button"].includes(onItsWay.trigger)) {
        onItsWay.trigger = trigger; // theirs now: never withdrawn without a word
        touch(onItsWay);
        await persist();
      }
      return present(onItsWay);
    }
    const rec = newRecord({
      contextTokens,
      fromSessionId: sid,
      kind: plan.kind,
      trigger,
      // `job`: planned for an unattended job (the start re-checks it still runs, a failed turn cancels it);
      // `modeFromJob`: its `auto` came from the job rule, so the successor stores no mode.
      plan: plan.produce === "start" ? { how: plan.how, disposition: plan.disposition, ...(resolved.unattended ? { job: true } : {}), ...(resolved.source === "job" ? { modeFromJob: true } : {}) } : null,
      body,
      goal,
    });
    const complete = rec.internal.body && missingHeadings(rec.internal.body).length === 0;
    // A handoff that will start and whose text the box must write waits and writes like a press.
    if (start || (trigger === "agent" && rec.internal.plan && !complete)) rec.internal.press = true;
    // 5: the agent asking again replaces the one that waits
    if (trigger === "agent" && rec.internal.plan) {
      for (const old of recordsFor(sid)) {
        if (old === rec || old.trigger !== "agent" || !old.internal.plan || old.state !== "requested" || runs.has(old.id)) continue;
        old.state = "cancelled";
        awaitedTurns.delete(old.id);
        touch(old);
      }
    }
    pruneRecords(state, now());
    if (trigger === "agent") {
      // The agent is mid-turn: never generate inside its tool call. A complete
      // body of a plain card is usable at once; everything else waits for the
      // turn to end (fresh facts for a send, a regeneration for a thin body).
      if (complete && !rec.internal.plan) await produceText(rec);
      else {
        awaitedTurns.set(rec.id, {}); // the turn may have begun before this process did
        touch(rec);
        await persist();
      }
      return present(rec);
    }
    // /handoff and the button.
    let active = false;
    try {
      // a press is answered even when opencode isn't: the run asks again, under its deadline
      active = start ? await turnRunning(sid, lookupTimeoutMs) : ((await oc.listActive?.()) ?? []).includes(sid);
    } catch {
      active = false;
    }
    if (start && (rec.state !== "requested" || runs.has(rec.id))) return present(rec); // the turn ended while we asked
    if (active) {
      if (start) awaitedTurns.set(rec.id, {});
      touch(rec);
      await persist();
    } else if (start) {
      if (opKind(sid)) {
        delete state.records[rec.id];
        throw new HandoffError("busy", "Another operation is running on this conversation.");
      }
      beginRun(rec); // before the first await: it reads as running, and results are held
      touch(rec);
      await persist();
      // on the turn chain, so a turn that ends meanwhile is handled after it
      void serialize(`turn:${sid}`, () => (rec.state === "requested" ? processRequested(rec, true) : endRun(rec)));
    } else {
      if (opKind(sid)) {
        delete state.records[rec.id];
        throw new HandoffError("busy", "Another operation is running on this conversation.");
      }
      try {
        await launchGeneration(rec, { kind: "create" });
      } catch (e) {
        // Nothing was handed to the writer: the card never existed.
        rec.state = "cancelled";
        touch(rec);
        delete state.records[rec.id];
        throw e;
      }
    }
    return present(rec);
  }

  // ---- turn end --------------------------------------------------------------------
  async function processRequested(rec, success) {
    // a turn that failed or was stopped writes a card at most; so does anything that doesn't start by itself
    if (!success || rec.internal.plan?.disposition !== "send") return await writeThenStart(rec, success);
    while (await selfStart(rec)); // once more after a collision, when the chat is already quiet
  }

  async function turnRunning(sid, timeoutMs) {
    let timer;
    const asked = Promise.resolve(oc.listActive?.()).then((a) => (a ?? []).includes(sid));
    try {
      return await Promise.race([asked, new Promise((r) => (timer = setTimeout(r, timeoutMs, false)))]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** SYNC. From here the handoff reads as running, results are held for the successor and the pause's clock is on. */
  function beginRun(rec) {
    const sid = rec.fromSessionId;
    const j = rec.internal;
    if (runs.has(rec.id)) return;
    runs.set(rec.id, new AbortController());
    writing.set(sid, rec.id);
    awaitedTurns.delete(rec.id);
    if (!j.pauseUntil) {
      j.pauseUntil = now() + PAUSE_MAX_MS; // kept through a re-wait and a restart
      armDeadline(rec);
    }
    if (j.press) {
      j.writing = true;
      j.baselineRevision = userRev.get(followReplacement(sid)) ?? 0; // only what comes in from now on makes the text stale
    }
  }

  function endRun(rec) {
    const sid = rec.fromSessionId;
    runs.delete(rec.id);
    if (writing.get(sid) === rec.id) writing.delete(sid);
    // No handoff took what was held (a commit moves it to the successor): the conversation gets it back, in order.
    if (queueLen(sid) > 0 && !state.fences[sid]) detach(`drain:${sid}`, () => drainHeld(sid));
  }

  /** A collision doesn't end it: the agent's own text is replaced by one the box writes; a person's press writes once more. */
  const triesAgain = (r) => (r.trigger === "agent" ? !r.internal.press : Boolean(r.internal.press && !r.internal.collided));

  /** End a handoff nobody asked for, leaving no card and nothing to start later. */
  async function withdraw(rec, reason) {
    rec.state = "cancelled";
    rec.reason = reason;
    rec.internal.writing = false;
    awaitedTurns.delete(rec.id);
    endRun(rec);
    touch(rec);
    await persist();
    if (isSendRecord(rec)) onPendingSendCleared(rec.fromSessionId);
  }

  /** It waits for a turn to end. The agent's is not timed meanwhile: that turn may be long. */
  function awaitTurn(rec) {
    awaitedTurns.set(rec.id, {});
    if (rec.trigger === "agent") rec.internal.pauseUntil = undefined;
  }

  /** One write and start. @returns {Promise<boolean>} true to write again at once */
  async function selfStart(rec) {
    const sid = rec.fromSessionId;
    const j = rec.internal;
    if (rec.trigger === "agent" && j.press) {
      const { mode } = await resolveMode(sid);
      if (rec.state !== "requested" && rec.state !== "ready") return false; // ended while we asked
      if (mode !== "auto") {
        await withdraw(rec, "auto mode was switched off");
        return false;
      }
    }
    if (j.pauseUntil <= now()) {
      await giveUp(rec, TOOK_TOO_LONG);
      return false;
    }
    beginRun(rec);
    const { signal } = runs.get(rec.id);
    const given = new Promise((r) => (signal.aborted ? r() : signal.addEventListener("abort", r, { once: true })));
    try {
      await Promise.race([writeThenStart(rec, true), given]);
    } finally {
      endRun(rec);
    }
    // the start found that the chat had moved on since the text was begun
    const collided = !signal.aborted && rec.state === "ready" && Boolean(rec.reason);
    const again = collided && triesAgain(rec);
    if (collided && !again && (rec.trigger === "auto" || rec.trigger === "agent")) {
      await withdraw(rec, rec.reason);
      return false;
    }
    if (signal.aborted || (!j.press && !again)) {
      if (rec.state === "ready") touch(rec); // it won't start after all: no longer running
      return false;
    }
    if (again) {
      if (rec.trigger === "agent") {
        j.press = true;
        j.body = undefined; // it predates the message: the box writes the next one
        j.textReady = false;
      }
      j.collided = true;
      rec.state = "requested";
      rec.reason = undefined;
    }
    j.writing = false;
    touch(rec);
    await persist();
    if (rec.state !== "requested") return false;
    if (again && (await quietState(sid)) === "quiet") return rec.state === "requested";
    awaitTurn(rec);
    if (rec.trigger === "agent") await persist(); // the cleared clock
    return false;
  }

  /** End a run that can't go on. A text already written stays as a suggestion; else the failure is shown. */
  async function giveUp(rec, reason) {
    const j = rec.internal;
    const sid = rec.fromSessionId;
    const usable = rec.state === "ready" || (rec.state === "requested" && j.textReady);
    runs.get(rec.id)?.abort();
    awaitedTurns.delete(rec.id);
    if (rec.state === "generating") ops.delete(sid); // its writer may never answer: the next press must not wait for it
    // a written text stays as a suggestion only for the person who asked
    rec.state = !usable ? "failed" : ["user", "button"].includes(rec.trigger) ? "ready" : "cancelled";
    rec.reason = reason;
    j.attempt = undefined;
    j.writing = false;
    endRun(rec);
    touch(rec);
    await persist();
    onPendingSendCleared(sid);
  }

  function armDeadline(rec) {
    const until = rec.internal.pauseUntil;
    const h = pauseTimers.setTimeout(() => detach("handoff deadline", () => expire(rec, until)), Math.max(0, until - now()));
    h?.unref?.();
  }

  /** The pause has lasted as long as it may. */
  async function expire(rec, until) {
    if (state.records[rec.id] !== rec || rec.internal.pauseUntil !== until) return;
    if (now() < until) return armDeadline(rec);
    if (rec.state === "starting") {
      if (pointOfNoReturn(rec)) return touch(rec); // the first message may be out: only the pause ends, the start goes on
      runs.get(rec.id)?.abort();
      await rollback(rec, TOOK_TOO_LONG, { waitForDelete: false });
    } else if ((runs.has(rec.id) || rec.internal.writing) && ["requested", "generating", "ready"].includes(rec.state)) {
      // `writing` without a run: a restart's resume that hasn't got as far as writing
      await giveUp(rec, TOOK_TOO_LONG); // (one that is waiting for a turn is looked at when it would write)
    }
  }

  async function writeThenStart(rec, success) {
    const j = rec.internal;
    const sid = rec.fromSessionId;
    const planned = j.plan;
    if (planned && !success) {
      // The turn failed / was aborted. In a job that failure is the job's real result and nobody
      // would see a card: cancel (the deferred settlement then runs). Elsewhere: a card instead.
      // (the agent's, once the box writes it: no suggestion either)
      if (planned.job || (rec.trigger === "agent" && j.press)) return await withdraw(rec, "the turn failed");
      j.plan = null;
    }
    const ok = rec.state === "ready" || (await produceText(rec)); // ready: written before a restart
    if (!ok || runs.get(rec.id)?.signal.aborted) return;
    if (j.plan && success) {
      await startRecord(rec.id, { how: j.plan.how, disposition: j.plan.disposition, origin: "auto" }).catch((e) => {
        if (!(e instanceof HandoffError)) warn("[handoff] planned start failed:", e?.message ?? e);
      });
    } else if (planned) {
      onPendingSendCleared(sid);
    }
  }

  /** When a handoff created `sid`, else null. */
  const successorCreatedAt = (sid) => Object.values(state.records).find((r) => r.successorId === sid && r.internal.successorCreatedAt)?.internal.successorCreatedAt ?? null;

  async function firstStepContext(sid) {
    if (startCtx.has(sid)) return startCtx.get(sid);
    try {
      const tokens = (await gather.firstContext?.(sid)) ?? null;
      if (tokens !== null) startCtx.set(sid, tokens);
      return tokens;
    } catch (e) {
      warn("[handoff] reading how large the new session started failed:", e?.message ?? e);
      return null;
    }
  }

  async function maybeAuto(sid, success) {
    const resolved = await resolveMode(sid);
    const mode = resolved.mode;
    if (mode === "off") return;
    const logSkip = (ctx, budget, why) => {
      if (mode === "auto") log(`[handoff] ${sid} is over budget (${ctx.tokens} of ${budget}) and was not handed off: ${why}`);
    };
    const budgetOf = (c) => (c ? handoffBudget({ contextLimit: contextLimitFor(c.providerID, c.modelID) }) : null);
    if (resolved.unattended) {
      // the armed trigger never applies to a manta-owned job (§6.3), and nothing is measured for one
      const seen = stepCtx.get(sid);
      const limit = budgetOf(seen);
      if (limit !== null && seen.tokens > limit) logSkip(seen, limit, "it is a background job");
      return;
    }
    // The cheap decision first (budget vs the last measured context): only a session over budget pays for the lookups
    // below, and only it is worth a log line.
    let ctx = stepCtx.get(sid) ?? null;
    // (no step seen, or one that began before this process did and so names no model: the transcript knows)
    if (!ctx?.modelID) {
      try {
        ctx = (await gather.measureContext?.(sid)) ?? ctx;
      } catch (e) {
        warn("[handoff] measuring the context failed:", e?.message ?? e);
      }
    }
    let budget = budgetOf(ctx);
    if (ctx && budget === null) {
      await deps.loadContextLimits?.(); // a fresh process may not have read the model windows yet
      budget = budgetOf(ctx);
    }
    if (budget === null || !(ctx.tokens > budget)) return;
    const skip = (why) => logSkip(ctx, budget, why);
    if (mode === "suggest" && isDismissed(sid)) return;
    if (recordsFor(sid).some((r) => IN_FLIGHT_STATES.includes(r.state))) return skip("a handoff is already under way");
    // Suggest mode: an unanswered automatic card already says "hand off" — don't
    // pay a full-history generation every turn to say it again. (Auto mode does
    // not wait on it: it supersedes the card and hands off.)
    if (mode === "suggest" && recordsFor(sid).some((r) => r.trigger === "auto" && r.state === "ready")) return;
    // A failed automatic attempt costs a full-history generation: don't loop on it, also when its card was closed. In auto
    // mode a conversation that has grown a good deal since may try again. (A restart is not a failure.)
    const failedAt = (r) => (r.state === "failed" ? r.updatedAt : r.state === "dismissed" ? r.internal.failedAt : undefined);
    const grown = (r) => mode === "auto" && ctx.tokens - r.contextTokens >= budget * RETRY_GROWTH_FRACTION;
    if (recordsFor(sid).some((r) => r.trigger === "auto" && r.reason !== INTERRUPTED && now() - failedAt(r) < cooldownMs && !grown(r))) {
      return skip("an earlier attempt failed");
    }
    if (opKind(sid)) return skip("another operation is running on it"); // (§6.2)
    const facts = { mode, turnSucceeded: success, contextTokens: ctx.tokens, budget, now: now(), successorCreatedAt: successorCreatedAt(sid), cooldownMs };
    const decision = decideAutoTrigger(facts);
    if (!decision.fire && decision.reason !== "cooldown") return skip("the turn didn't succeed");
    if (await isExcluded(sid)) return skip("it is excluded");
    if (await isRoutineSession(sid)) return skip("it is a routine or trial run");
    if (await isTaskChildSession(sid)) return skip("it is a subagent"); // its parent addresses it by this id: a successor would be orphaned
    if (mode === "auto" && (await isJobSession(sid))) return skip("it is a background job"); // a job's turn end is its completion signal (§6.3)
    if (mode === "auto" && !(await tmux.findWindow?.(sid)) && !isSideChat(sid)) return skip("no window"); // nothing to take over
    if (!decision.fire) {
      // Only the new session's cooldown is left: it yields to one that has really grown since it began.
      const startTokens = mode === "auto" ? await firstStepContext(sid) : null;
      if (!decideAutoTrigger({ ...facts, startTokens }).fire) return skip("this session was started recently by a handoff");
    }
    const plan = entryPlan({ mode, trigger: "auto" });
    const rec = newRecord({
      contextTokens: ctx.tokens,
      fromSessionId: sid,
      kind: plan.kind,
      trigger: "auto",
      plan: plan.produce === "start" ? { how: plan.how, disposition: plan.disposition } : null,
    });
    // The new automatic record supersedes this session's older automatic ready
    // cards (clients drop a cancelled card). Cards from the user or the agent are
    // their suggestions and stay.
    for (const old of recordsFor(sid)) {
      if (old !== rec && old.trigger === "auto" && old.state === "ready") {
        old.state = "cancelled";
        (rec.internal.superseded ??= []).push(old.id);
        touch(old);
      }
    }
    touch(rec);
    await persist();
    detach("auto handoff", () => processRequested(rec, true));
  }

  function onTurnEnd(sid, { success }) {
    return serialize(`turn:${sid}`, async () => {
      const pending = recordsFor(sid).filter((r) => r.state === "requested");
      // (a turn heard now may not be the one that asked: that one's end may have gone unheard)
      for (const r of pending) await processRequested(r, success && !endedBadly(await requestingEnd(r)));
      if (pending.length === 0) await maybeAuto(sid, success);
    });
  }

  /** Feed every lifecycle event (the adapted vocabulary) here. Never throws. */
  function observeEvent(evt) {
    const type = evt?.type;
    const p = evt?.properties;
    const sid = type === "session.deleted" ? [p?.sessionID, p?.info?.sessionID, p?.info?.id].find((v) => typeof v === "string" && v) : p?.sessionID;
    if (typeof sid !== "string" || !sid) return;
    if (type === "session.deleted") {
      stepCtx.delete(sid);
      startCtx.delete(sid);
      turns.delete(sid);
      // Only a deletion that changes something is written: every session of every kind passes through here, and most
      // (hidden one-shots, titles, routine runs) are none of the engine's business.
      let changed = false;
      for (const section of [state.dismissedSessions, state.sessionModes, state.successors, state.arrivals, state.returned]) {
        if (Object.hasOwn(section, sid)) {
          delete section[sid];
          changed = true;
        }
      }
      for (const r of recordsFor(sid)) {
        if (["requested", "generating", "ready"].includes(r.state)) {
          runs.get(r.id)?.abort();
          r.state = "cancelled";
          touch(r);
          changed = true;
        }
      }
      if (changed) void persist().catch(() => {});
      return;
    }
    if (type === "session.next.step.ended") {
      // a turn is running, whether or not this process saw it begin
      const turn = turns.get(sid) ?? { busy: false, errored: false };
      turn.busy = true;
      turns.set(sid, turn);
      const t = evt.properties.tokens;
      const tokens = (t?.input ?? 0) + (t?.cache?.read ?? 0) + (t?.cache?.write ?? 0);
      if (tokens > 0) stepCtx.set(sid, { tokens, providerID: evt.properties.providerID ?? null, modelID: evt.properties.modelID ?? null, at: now() });
      return;
    }
    const turn = turns.get(sid) ?? { busy: false, errored: false };
    turns.set(sid, turn);
    if (type === "session.status") {
      const st = evt.properties?.status?.type;
      if (st === "busy" || st === "retry") {
        turn.busy = true;
        turn.errored = false;
      }
    } else if (type === "session.error") {
      turn.errored = true;
    } else if (type === "session.idle") {
      // a press may be waiting for a turn that began before this process did: its end is the only one seen
      if (!turn.busy && !recordsFor(sid).some((r) => awaitedTurns.has(r.id))) return;
      turn.busy = false;
      const success = !turn.errored;
      turn.errored = false;
      void onTurnEnd(sid, { success }); // serialize() already swallows + logs
    }
  }

  // ---- start (§5.3) ------------------------------------------------------------------
  const settingsOf = (s) => ({
    directory: s?.directory || s?.location?.directory || "",
    agent: typeof s?.agent === "string" && s.agent ? s.agent : undefined,
    model: s?.model?.providerID && (s.model.id || s.model.modelID) ? { providerID: s.model.providerID, modelID: s.model.id ?? s.model.modelID, ...(s.model.variant ? { variant: s.model.variant } : {}) } : undefined,
    permissions: Array.isArray(s?.permissions) && s.permissions.length > 0 ? s.permissions : undefined,
    title: typeof s?.title === "string" && s.title ? s.title : undefined,
    parentID: typeof s?.parentID === "string" && s.parentID ? s.parentID : undefined,
  });

  /**
   * Begin a start on a `ready` record. The check-and-set that claims the record
   * is synchronous, so two concurrent starts cannot both proceed (§5.6).
   * @param {string} id
   * @param {{ how: "clear"|"new-session", disposition: "send"|"draft"|"armed", text?: string, origin?: "user"|"auto" }} req
   */
  async function startRecord(id, req = {}) {
    const rec = state.records[id];
    if (!rec) throw new HandoffError("expired", "This handoff has expired.");
    const { how, disposition, text, origin = "user" } = req;
    if (!["clear", "new-session"].includes(how)) throw new HandoffError("invalid", "how must be clear or new-session");
    const allowed = origin === "auto" ? ["send", "draft", "armed"] : ["send", "draft"];
    if (!allowed.includes(disposition)) throw new HandoffError("invalid", "disposition must be send or draft");
    if (text !== undefined && typeof text !== "string") throw new HandoffError("invalid", "text must be a string");
    if (rec.state === "starting" || rec.state === "committed") {
      throw new HandoffError("already_started", "This handoff was already started.", { handoff: present(rec) });
    }
    if (rec.state !== "ready") throw new HandoffError("not_ready", "This handoff isn't ready yet.", { handoff: present(rec) });
    const pred = rec.fromSessionId;
    if (how === "clear" && state.links[pred]?.replacedBy) {
      // Another card for this conversation already replaced it: starting a second
      // replacement from a stale conversation would fork the chain.
      throw new HandoffError("already_started", "This conversation was already handed off.", { handoff: present(rec) });
    }
    // A stop / pause flagged this planned start while it was waiting: it never takes the fence. An explicit press
    // by the user is a new decision and clears the flag.
    if (origin === "user") rec.internal.cancelled = undefined;
    else if (rec.internal.cancelled) {
      rec.state = "cancelled";
      rec.reason = "the job was stopped, paused or finished";
      touch(rec);
      await persist();
      if (isSendRecord(rec)) onPendingSendCleared(pred);
      return present(rec);
    }
    let branchWindow = null;
    if (how === "new-session") {
      // A branch needs a project to put its window in.
      const w = await tmux.findWindow?.(pred);
      if (!w) throw new HandoffError("no_window", "There is no window to place a new session next to.", { handoff: present(rec) });
      branchWindow = { sessionName: w.sessionName, name: w.name, cwd: w.cwd };
    }
    // ---- synchronous check-and-set from here to the first await ----
    if (rec.state !== "ready") {
      throw new HandoffError("already_started", "This handoff was already started.", { handoff: present(rec) });
    }
    const cur = opKind(pred);
    if (cur && cur !== OP_START) throw new HandoffError("busy", "Another operation is running on this conversation.", { handoff: present(rec) });
    if (state.fences[pred]) throw new HandoffError("busy", "Another handoff is starting on this conversation.", { handoff: present(rec) });
    startTokens.set(rec.id, acquireOperation(pred, OP_START, { reentrant: true }));
    const j = rec.internal;
    if (origin === "user") j.baselineRevision = userRev.get(pred) ?? 0; // an explicit press: only what is in flight now matters
    j.textOverride = text !== undefined && text.trim() ? text : undefined;
    rec.state = "starting";
    rec.how = how;
    rec.disposition = disposition;
    rec.successorId = mintSessionId();
    rec.messageId = disposition === "send" ? mintMessageId() : undefined;
    rec.step = "begin";
    rec.reason = undefined;
    if (origin === "user") {
      // an explicit press on a written card: no writer's starting point to hold it to, and its own five minutes
      j.press = j.boundary = j.pauseUntil = undefined;
    }
    j.writing = undefined; // from here a restart continues the start itself
    if (how === "clear" && !j.pauseUntil) {
      j.pauseUntil = now() + PAUSE_MAX_MS;
      armDeadline(rec);
    }
    j.commit = undefined;
    j.created = false;
    j.settings = undefined;
    j.tempName = how === "new-session" ? `handoff-${rec.id}` : undefined;
    j.window = branchWindow ?? undefined;
    touch(rec);
    try {
      await persist();
    } catch (e) {
      // Nothing durable happened: give the record and the session back.
      rec.state = "ready";
      rec.how = undefined;
      rec.disposition = undefined;
      rec.successorId = undefined;
      rec.messageId = undefined;
      rec.step = undefined;
      releaseStart(rec);
      throw e;
    }
    running.add(rec.id);
    try {
      await runStart(rec, { recovering: false });
    } finally {
      running.delete(rec.id);
    }
    if (rec.state === "ready" && rec.reason) {
      throw new HandoffError("busy", "The conversation changed while the handoff was starting, so nothing was changed.", { handoff: present(rec) });
    }
    return present(rec);
  }

  function tryFence(rec, { recovering }) {
    const sid = rec.fromSessionId;
    if ((reservations.get(sid) ?? 0) !== 0) return "you kept working";
    if (recovering) releasing.delete(sid); // held before the restart: the fence keeps it until the commit moves it
    else if (releasing.has(sid)) return "you kept working"; // held messages are going out to it right now
    if (!recovering && (userRev.get(sid) ?? 0) !== rec.internal.baselineRevision) return "you kept working";
    const other = opKind(sid);
    if (other && other !== OP_START) return "another operation is running on this conversation";
    if (state.fences[sid] && state.fences[sid].recordId !== rec.id) return "another handoff is starting on this conversation";
    state.fences[sid] = { successorId: rec.successorId, recordId: rec.id };
    rec.internal.fencedAt = now();
    return null;
  }

  async function abortToReady(rec, reason) {
    if (rec.internal.cancelled) return await cancelStart(rec); // a stop/pause flagged this start: it ends cancelled, not as a card on a stopped job
    const sid = rec.fromSessionId;
    if (state.fences[sid]?.recordId === rec.id) {
      delete state.fences[sid];
      delete state.arrivals[sid]; // the predecessor stays live and already has what arrived
    }
    rec.state = "ready";
    rec.reason = reason;
    rec.step = undefined;
    rec.how = undefined;
    rec.disposition = undefined;
    rec.successorId = undefined;
    rec.messageId = undefined;
    releaseStart(rec);
    touch(rec);
    await persist();
    // (one that will try again keeps the send pending)
    if (rec.internal.plan?.disposition === "send" && !(triesAgain(rec) && runs.has(rec.id))) onPendingSendCleared(sid);
    if (queueLen(sid) > 0) detach(`drain:${sid}`, () => drainHeld(sid));
    return rec;
  }

  async function deleteUnused(succ) {
    try {
      await oc.deleteSession(succ);
    } catch (e) {
      if (e?.status !== 404) warn("[handoff] deleting the unused successor failed:", e?.message ?? e);
    }
  }

  async function rollback(rec, reason, { cancelled = false, waitForDelete = true } = {}) {
    const pred = rec.fromSessionId;
    const succ = rec.successorId;
    if (succ) {
      if (waitForDelete) await deleteUnused(succ);
      else void deleteUnused(succ); // opencode may be what is stuck: the conversation is freed first
      delete state.continuations[succ];
      releasing.delete(succ);
    }
    if (state.fences[pred]?.recordId === rec.id) {
      delete state.fences[pred];
      delete state.arrivals[pred]; // the predecessor stays live and already has what arrived
    }
    rec.state = cancelled ? "cancelled" : "failed";
    rec.reason = reason;
    rec.step = undefined;
    rec.successorId = undefined;
    rec.messageId = undefined;
    rec.internal.created = false;
    rec.internal.commit = undefined;
    releaseStart(rec);
    touch(rec);
    await persist();
    if (rec.internal.plan?.disposition === "send" || rec.disposition === "send") onPendingSendCleared(pred);
    if (queueLen(pred) > 0) detach(`drain:${pred}`, () => drainHeld(pred)); // held while fenced: back to the predecessor, in order
    return rec;
  }

  const isSendRecord = (r) => r.internal.plan?.disposition === "send" || r.disposition === "send";

  /**
   * True when a start that has not sent its first message must stop: it was flagged by a stop / pause, or it was
   * planned for an unattended job and that job no longer runs. Past the point of no return nothing can be undone.
   */
  async function mustCancelStart(rec) {
    const j = rec.internal;
    if (pointOfNoReturn(rec)) return false;
    if (j.cancelled) return true;
    if (!j.plan?.job) return false;
    try {
      return (await runningJobOwner(rec.fromSessionId)) !== "manta";
    } catch {
      return true; // can't tell it still runs: never move a possibly stopped job onto a fresh session
    }
  }

  /** Undo an uncommitted start: the successor (if one was made) is deleted, nothing was sent, the predecessor is left as it was. */
  // The delete is always attempted (the id is pre-minted, a 404 is fine): a crash between the create and its persist leaves `created` false for a session that exists.
  const cancelStart = (rec) => rollback(rec, "the job was stopped, paused or finished", { cancelled: true });

  /**
   * Stop / pause of a job: cancel every pending `send` handoff on its session so the job is never moved onto a
   * successor nobody controls. A record not yet started is cancelled; a `ready` one with a planned send and a start
   * still short of its first message is flagged, and every step of the start observes the flag.
   */
  async function cancelPendingSends(sessionId) {
    let changed = false;
    const sid = followReplacement(sessionId);
    const endsHold = writing.delete(sid);
    let moves = false; // a replacement past its first message commits, and takes what is held with it
    const stopped = []; // records whose writing is no longer waited for
    for (const r of recordsFor(followReplacement(sessionId))) {
      if (!isSendRecord(r)) continue;
      if (r.state === "requested" || r.state === "generating") {
        stopped.push(r.id);
        r.state = "cancelled";
        r.reason = "the job was stopped or paused";
        touch(r);
        changed = true;
      } else if (r.state === "starting" && pointOfNoReturn(r)) {
        // The first message is (maybe) out: the handoff commits, and the successor's turn is interrupted once it has.
        // Only a replacement (the job record follows it): a branch is a user-made windowed session no stop reaches.
        if (r.how === "clear") moves = true;
        if (r.how === "clear" && !r.internal.stopAfterCommit) {
          r.internal.stopAfterCommit = true;
          changed = true;
        }
      } else if (r.state === "starting" || (r.state === "ready" && r.internal.plan?.disposition === "send")) {
        if (!r.internal.cancelled) {
          r.internal.cancelled = true;
          changed = true;
        }
      }
    }
    if (endsHold && !moves && queueLen(sid) > 0) {
      // Given back now, not when the writing returns: the interrupt that follows a stop then catches the turn they start.
      releasing.add(sid);
      await persist();
      await drainHeld(sid);
    }
    for (const id of stopped) runs.get(id)?.abort(); // after the drain above: the run's own end would start it unawaited
    if (!changed) return false;
    await persist();
    onPendingSendCleared(followReplacement(sessionId));
    return true;
  }

  const pointOfNoReturn = (rec) => Boolean(rec.internal.commit) || Boolean(state.continuations[rec.successorId]?.send?.attempted);

  /** The resumable state machine behind start(), recovery and the retry timer. Each step observes before it acts. */
  async function runStart(rec, { recovering }) {
    const pred = rec.fromSessionId;
    const succ = rec.successorId;
    const j = rec.internal;
    // ended by the deadline, a clear or a delete while something was awaited: nothing more is done for it
    const over = () => rec.state !== "starting" || rec.successorId !== succ;
    try {
      // 1. fence (replacement only)
      // after a restart, a press that hasn't sent anything proves again that its text still applies
      const fenced = state.fences[pred]?.recordId === rec.id;
      const recheck = recovering && fenced && j.press && !pointOfNoReturn(rec);
      if (rec.how === "clear" && !j.commit && (!fenced || recheck)) {
        const why = tryFence(rec, { recovering });
        if (why) return await abortToReady(rec, why);
        rec.step = "fence";
        await hook("fence");
        await persist();
        const signal = runs.get(rec.id)?.signal;
        const quiet = await quietState(pred, signal);
        if (over()) return rec;
        if (recheck && quiet === "unknown") throw new Error("opencode unreachable"); // asked again, like any recovery read
        // (after a restart the successor may exist: undo it too)
        const stop = (why) => (recheck ? rollback(rec, why) : abortToReady(rec, why));
        if (quiet !== "quiet") return await stop("couldn't confirm the conversation is idle");
        // a whole turn may have come and gone while the text was written, leaving nothing running
        const moved = j.press && (await position(pred, signal)) !== j.boundary;
        if (over()) return rec;
        if (moved) return await stop("you kept working");
      }
      // 2. create — not for a job that was stopped / paused / finished while this start was under way
      if (!j.created) {
        if (await mustCancelStart(rec)) return await cancelStart(rec);
        if (over()) return rec;
        await stepCreate(rec);
        if (over()) return rec;
      }
      // …and again now: a stop that landed during creation (or before this recovery) undoes the start.
      if (await mustCancelStart(rec)) return await cancelStart(rec);
      if (over()) return rec;
      // 3. prepare delivery
      if (!state.continuations[succ]) {
        const payload = (j.textOverride ?? rec.text) + (await openCards(rec));
        if (over()) return rec;
        const cont = { recordId: rec.id };
        if (rec.disposition === "send") cont.send = { messageId: rec.messageId, text: payload, attempted: false, confirmed: false };
        else if (rec.disposition === "armed") cont.preamble = payload;
        else {
          cont.draft = payload;
          cont.draftRevision = 1;
        }
        state.continuations[succ] = cont;
        rec.step = "prepare";
        await hook("prepare");
        await persist();
      }
      if (rec.disposition === "send") {
        if (await mustCancelStart(rec)) return await cancelStart(rec); // before the first message
        if (over()) return rec;
        const r = await deliverSend(rec, { recovering });
        if (r === "cancelled") return await cancelStart(rec);
        if (r === "pending") {
          scheduleRetry(`start:${rec.id}`, () => resumeStart(rec.id));
          touch(rec);
          return rec;
        }
      }
      // 4. commit — forward only
      await commit(rec);
      // 5. release
      await drainHeld(succ);
      return rec;
    } catch (e) {
      if (e?.crash) throw e;
      if (over() && rec.state !== "committed") return rec;
      if (e instanceof Rollback) return await rollback(rec, e.message);
      if (!pointOfNoReturn(rec)) {
        // opencode may simply not be up yet right after a boot: retry a few times
        // before giving the (still fully reversible) start up.
        const transient = recovering && typeof e?.status !== "number" && (j.resumeAttempts ?? 0) < 5;
        if (transient) {
          j.resumeAttempts = (j.resumeAttempts ?? 0) + 1;
          scheduleRetry(`start:${rec.id}`, () => resumeStart(rec.id), j.resumeAttempts);
          return rec;
        }
        return await rollback(rec, "couldn't start the handoff");
      }
      warn("[handoff] start hit an error after the point of no return; will recover forward:", e?.message ?? e);
      scheduleRetry(`start:${rec.id}`, () => resumeStart(rec.id));
      return rec;
    }
  }

  async function stepCreate(rec) {
    const pred = rec.fromSessionId;
    const succ = rec.successorId;
    const j = rec.internal;
    const over = () => rec.state !== "starting" || rec.successorId !== succ;
    if (!j.settings) {
      const rs = await oc.readSession(pred);
      if (rs.state !== "found") throw new Rollback(rs.state === "missing" ? "the conversation no longer exists" : "couldn't read the conversation");
      j.settings = settingsOf(rs.session);
    }
    // before the successor can run: it works on the project this chat started in, wherever the chat sits now
    await deps.inheritChatOrigin?.(pred, succ, j.settings.directory);
    try {
      await deps.inheritSeat?.(pred, succ); // and on the predecessor's organisation (seatAssignment.mjs)
    } catch (e) {
      warn("[handoff] the successor couldn't inherit the predecessor's organisation:", e?.message ?? e);
    }
    const existing = await oc.readSession(succ);
    if (over()) return;
    if (existing.state !== "found") {
      try {
        // a continued conversation keeps its title; a branch is a new one and is titled by itself
        const title = rec.how === "clear" ? j.settings.title : undefined;
        await oc.createSession({ ...(title ? { title } : {}), directory: j.settings.directory, id: succ, parentID: j.settings.parentID, agent: j.settings.agent, model: j.settings.model, permissions: j.settings.permissions });
      } catch (e) {
        if (isDefinite(e)) throw new Rollback("couldn't create the new session");
        const again = await oc.readSession(succ);
        if (again.state !== "found") throw new Rollback("couldn't create the new session");
      }
    }
    if (over()) return void deleteUnused(succ); // created after the handoff was given up on
    await hook("create");
    j.created = true;
    j.successorCreatedAt = now();
    rec.step = "create";
    await persist();
  }

  /** Step 3 `send`: persist attempted, post, reconcile by id when uncertain, never roll back after an uncertain first POST. */
  async function deliverSend(rec, { recovering }) {
    const succ = rec.successorId;
    const cont = state.continuations[succ];
    const s = cont.send;
    if (s.confirmed) return "confirmed";
    const wasAttempted = s.attempted === true;
    if (!wasAttempted) {
      // Synchronous with the `attempted` mark below: a stop/pause flag set before this point wins, after it nothing can undo the send.
      if (rec.internal.cancelled) return "cancelled";
      s.attempted = true;
      rec.step = "send";
      await hook("send-attempt");
      await persist();
    }
    const j = rec.internal;
    const args = { text: s.text, messageID: s.messageId, ...(j.settings?.agent ? { agent: j.settings.agent } : {}), ...(j.settings?.model ? { model: j.settings.model } : {}) };
    const st = { uncertain: wasAttempted || s.uncertain === true };
    const res = await postReconcile(succ, "prompt", args, s.messageId, st);
    if (res.outcome === "refused") throw new Rollback("the new session refused the message");
    if (res.outcome === "pending") {
      s.uncertain = true;
      await persist();
      return "pending";
    }
    await hook("send");
    s.confirmed = true;
    delete s.text;
    await persist();
    return "confirmed";
  }

  async function attachWindow(rec) {
    const pred = rec.fromSessionId;
    const succ = rec.successorId;
    if (rec.how === "clear") {
      if (await tmux.findWindow?.(succ)) return; // already restamped
      const w = await tmux.findWindow?.(pred);
      if (!w) return; // a session with no window: the link alone redirects delivery
      await tmux.restamp(w.sessionName, w.windowIndex, succ);
      return;
    }
    // branch: found by stamp OR by the temporary name; created otherwise; then renamed.
    let w = await tmux.findWindow?.(succ);
    if (!w && rec.internal.tempName) w = (await tmux.findWindowByName?.(rec.internal.tempName)) ?? null;
    if (!w) {
      const p = rec.internal.window ?? (await tmux.findWindow?.(pred));
      if (!p) throw new Error("no window to place the branch next to");
      rec.internal.window = { sessionName: p.sessionName, name: p.name, cwd: p.cwd };
      const idx = await tmux.createStampedWindow({ sessionName: p.sessionName, tempName: rec.internal.tempName, cwd: rec.internal.settings?.directory || p.cwd, sessionId: succ });
      w = { sessionName: p.sessionName, windowIndex: idx };
    }
    const finalName = `${rec.internal.window?.name ?? "session"} ↪`;
    await tmux.rename({ sessionName: w.sessionName, windowIndex: w.windowIndex, newName: finalName });
  }

  function writeLinks(rec) {
    const pred = rec.fromSessionId;
    const succ = rec.successorId;
    const lp = (state.links[pred] ??= { branches: [] });
    const ls = (state.links[succ] ??= { branches: [] });
    state.successors[succ] = true; // durable provenance, written with the link
    ls.handoffMessageId = handoffMessageIdOf(rec);
    if (rec.how === "clear") {
      lp.replacedBy = succ;
      ls.replaces = pred;
      // The replaced conversation's cards can no longer be rewritten: republish them.
      for (const other of recordsFor(pred)) if (other !== rec && (other.state === "ready" || other.state === "failed")) touch(other);
      if (state.fences[pred]?.recordId === rec.id) delete state.fences[pred]; // the fence becomes the permanent link
      const moved = state.held[pred];
      if (moved?.length) {
        state.held[succ] = [...moved, ...(state.held[succ] ?? [])];
        delete state.held[pred];
        releasing.add(succ);
      }
      if (state.returned[pred]) {
        state.returned[succ] = [...state.returned[pred], ...(state.returned[succ] ?? [])];
        delete state.returned[pred];
      }
    } else {
      ls.branchedFrom = pred;
      lp.branches ??= [];
      if (!lp.branches.includes(succ)) lp.branches.push(succ);
    }
  }

  /**
   * The handoff's first message is out, so the start can't be undone: if the job was stopped or paused meanwhile (the
   * flag a stop left on the record, or the job no longer runs — which also catches a handoff created after the stop's
   * cancel step ran), the successor's turn is interrupted. The job record stays on the successor, stopped or parked
   * there. This runs while the successor is still `releasing`, so the adoption reconciler sees a handoff successor and
   * skips it, and the interrupted turn ends before the next tick.
   */
  async function interruptIfJobStopped(rec) {
    const j = rec.internal;
    const succ = rec.successorId;
    if (rec.how !== "clear" || !succ) return;
    // Only a POSITIVE signal interrupts: the flag a stop/pause left on the record, or a job record on the successor that
    // exists and is not running. A lookup that fails or finds nothing is "can't tell" — a healthy job must never be
    // killed by a store-read race (the interrupted turn would settle the job as failed).
    let stopped = j.stopAfterCommit === true;
    if (!stopped && j.plan?.job) {
      try {
        const status = await jobStatusOf(succ);
        if (typeof status === "string") stopped = status !== "running";
        else warn(`[handoff] couldn't tell whether the job of ${succ} was stopped; not interrupting it`);
      } catch (e) {
        warn("[handoff] couldn't read the job of the successor; not interrupting it:", e?.message ?? e);
      }
    }
    if (!stopped) return;
    await interruptSuccessor(succ);
  }

  /** The prompt POST enqueues and the turn starts asynchronously (interrupting an idle session is a no-op): interrupt, confirm once, interrupt once more. Never loops further. */
  async function interruptSuccessor(succ) {
    const busy = async () => {
      try {
        if (((await oc.listActive?.()) ?? []).includes(succ)) return true;
        const inbox = await oc.listInbox?.(succ);
        return Array.isArray(inbox) && inbox.length > 0;
      } catch {
        return false; // can't tell: the second attempt is only for a turn we can see
      }
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await oc.interrupt?.(succ);
      } catch (e) {
        warn("[handoff] interrupting the successor of a stopped job failed:", e?.message ?? e);
      }
      await sleep(interruptConfirmDelayMs);
      if (!(await busy())) return;
    }
    warn(`[handoff] the successor ${succ} of a stopped job is still active after two interrupts`);
  }

  async function commit(rec) {
    const pred = rec.fromSessionId;
    const succ = rec.successorId;
    const j = rec.internal;
    if (!j.commit) {
      // From here until the held queue is empty, anything resolving to the
      // successor joins it (§5.3 ordering during commit and release).
      releasing.add(succ);
      j.commit = {};
    }
    const c = j.commit;
    rec.step = "commit";
    if (!c.modeInherited) {
      // The successor keeps the predecessor's effective mode, stored explicitly (a later change to the box default doesn't move it).
      // Not when the predecessor's `auto` came from the job rule (the record says so — no fresh lookup that could
      // answer "not a job" and store the box default): the re-pointed successor is itself a running job and gets it
      // from the rule, and nothing stored may outlive the job.
      if (!hasOwnMode(succ) && !j.plan?.modeFromJob) {
        try {
          const rm = await resolveMode(pred);
          if (rm.source !== "job") state.sessionModes[succ] = rm.mode;
        } catch (e) {
          warn("[handoff] the successor couldn't inherit the handoff mode:", e?.message ?? e);
        }
      }
      c.modeInherited = true;
      await persist();
    }
    await withChainExclusive(pred, async () => {
      if (!c.attached) {
        await attachWindow(rec);
        await hook("attach");
        c.attached = true;
        await persist();
      }
      if (!c.linkWritten) {
        writeLinks(rec);
        c.linkWritten = true;
        await hook("link");
        await persist();
        heldChanged(pred);
        heldChanged(succ);
      }
      if (rec.how === "clear") onReplaced(pred); // again after a recovery: retiring a mark twice is nothing
      if (!c.ownership) {
        if (rec.how === "clear") await ownership.repoint(pred, succ);
        await hook("ownership");
        c.ownership = true;
        await persist();
      }
    });
    if (!c.arrivalsFlushed) {
      // Results that landed on the predecessor during the transition (it was fenced, so nothing relayed them): a
      // replacement relays each to the successor now; a branch left the predecessor live, which already has them.
      if (rec.how === "clear") await flushArrivals(pred);
      else delete state.arrivals[pred];
      c.arrivalsFlushed = true;
      await persist();
    }
    if (!c.stopChecked) {
      await interruptIfJobStopped(rec);
      c.stopChecked = true;
      await persist();
    }
    rec.state = "committed";
    rec.step = undefined;
    releaseStart(rec);
    touch(rec);
    await hook("committed");
    await persist();
  }

  async function resumeStart(id) {
    const rec = state.records[id];
    if (!rec || rec.state !== "starting" || running.has(id)) return;
    running.add(id);
    // Recovery goes forward whatever holds the session: re-enter a start's lock, or take it over (the old token stops mattering).
    startTokens.set(id, acquireOperation(rec.fromSessionId, OP_START, { reentrant: true }) ?? takeOperation(rec.fromSessionId, OP_START));
    try {
      await runStart(rec, { recovering: true });
    } finally {
      running.delete(id);
    }
  }

  // ---- retry / draft ---------------------------------------------------------------------
  async function retry(id) {
    const rec = state.records[id];
    if (!rec) throw new HandoffError("expired", "This handoff has expired.");
    if (rec.state !== "failed") throw new HandoffError("not_ready", "Only a failed handoff can be retried.", { handoff: present(rec) });
    const j = rec.internal;
    j.created = false;
    j.commit = undefined;
    j.settings = undefined;
    j.press = j.writing = j.boundary = j.pauseUntil = j.collided = j.restarted = undefined;
    rec.how = undefined;
    rec.disposition = undefined;
    j.baselineRevision = userRev.get(followReplacement(rec.fromSessionId)) ?? 0;
    if (j.textReady) {
      rec.reason = undefined;
      rec.state = "ready";
      touch(rec);
      await persist();
    } else {
      // A failed condensed attempt retries condensed (even if the cache has warmed since); a failed rewrite stays on the
      // session's own model. Only a Rewrite ever moves a handoff from the cheap path to the expensive one.
      const forceWriter = j.lastWriter === "condensed" ? "condensed" : j.lastKind === "rewrite" ? "session" : null;
      await launchGeneration(rec, { kind: "retry", forceWriter });
    }
    return present(rec);
  }

  /**
   * Write the handoff again from the FULL history on the session's own model — the
   * one route from a condensed card to the expensive path. The check-and-set is
   * synchronous up to the persist; the work runs detached.
   */
  async function rewrite(id) {
    const rec = state.records[id];
    if (!rec) throw new HandoffError("expired", "This handoff has expired.");
    const blocked = rewriteBlockedReason(rec, { replaced: replacedAt(rec) });
    if (blocked) throw new HandoffError("not_ready", blocked, { handoff: present(rec) });
    const j = rec.internal;
    const prev = { state: rec.state, text: rec.text, writer: rec.writer, reason: rec.reason, rewriteEstimate: rec.rewriteEstimate, textReady: j.textReady };
    await launchGeneration(rec, { kind: "rewrite", prev, forceWriter: "session" });
    return present(rec);
  }

  /**
   * Hide a `ready`/`failed` card and stop SUGGESTING handoffs in its session: auto mode still hands off; /handoff and the button
   * still work. `silence: false` only hides it.
   */
  async function dismiss(id, { silence = true } = {}) {
    const rec = state.records[id];
    if (!rec) throw new HandoffError("expired", "This handoff has expired.");
    if (rec.state !== "ready" && rec.state !== "failed") {
      throw new HandoffError("not_ready", "This handoff can no longer be dismissed.", { handoff: present(rec) });
    }
    if (rec.state === "failed") rec.internal.failedAt = rec.updatedAt; // keeps its cooldown
    rec.state = "dismissed";
    if (silence !== false) state.dismissedSessions[rec.fromSessionId] = now();
    touch(rec);
    await persist();
    return present(rec);
  }

  async function setMode(sessionId, mode) {
    if (typeof sessionId !== "string" || !sessionId) throw new HandoffError("invalid", "sessionId is required");
    if (!HANDOFF_MODES.includes(mode)) throw new HandoffError("invalid", 'mode must be "auto", "suggest" or "off"');
    state.sessionModes[sessionId] = mode;
    await persist();
    return mode;
  }

  async function draftConsumed(id, draftRevision) {
    const rec = state.records[id];
    if (!rec) throw new HandoffError("expired", "This handoff has expired.");
    const cont = rec.successorId ? state.continuations[rec.successorId] : null;
    if (!cont || typeof draftRevision !== "number") return;
    if (cont.draftRevision === draftRevision && cont.draftConsumed !== draftRevision) {
      cont.draftConsumed = draftRevision;
      await persist();
    }
  }

  // ---- reads --------------------------------------------------------------------------------
  /** The conversation `sessionId` belongs to, from memory (no opencode read). */
  function thread(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) throw new HandoffError("invalid", "sessionId is required");
    const { all: _all, ...t } = createThreadResolver(state)(sessionId);
    // (one whose start found the chat moved on is still running: it is about to wait and write again)
    const willStart = (r) => (runs.has(r.id) || r.internal.writing) && (!r.reason || triesAgain(r));
    return { ...t, handoff: handoffRow(state.records, t.liveSessionId, { willStart, paused: (r) => r.internal.pauseUntil > now() }) };
  }

  /** `(sessionId) → {threadId, liveSessionId, parts, all}` over the state as it is now, for a caller asking about many sessions. */
  const threadResolver = () => createThreadResolver(state);

  const handoffMessageOf = (sessionId) => handoffMessageRule(state, sessionId);

  /**
   * Run `run` on the whole conversation whose LIVE session is `sessionId`, with no handoff able to start on it or move its
   * window meanwhile. `run` gets every part, oldest first, or why it can't have them: `stale` (`sessionId` is not the live
   * end) or `busy` (a handoff, or another operation, is on it).
   */
  function withWholeThread(sessionId, run) {
    return withChainExclusive(sessionId, async () => {
      const thread = createThreadResolver(state)(sessionId);
      if (thread.liveSessionId !== sessionId) return run({ refused: "stale" });
      const starting = Object.values(state.records).some((r) => r.state === "starting" && (r.fromSessionId === sessionId || r.successorId === sessionId));
      if (starting || state.fences[sessionId] || releasing.has(sessionId)) return run({ refused: "busy" });
      const token = acquireOperation(sessionId, OP_DELETE);
      if (!token) return run({ refused: "busy" });
      try {
        return await run({ parts: thread.all, isLinked: (id) => Boolean(state.links[id]) });
      } finally {
        releaseOperation(sessionId, token);
      }
    });
  }

  function chainOf(sessionId) {
    const out = new Set([sessionId]);
    let t = sessionId;
    while (state.links[t]?.replaces && !out.has(state.links[t].replaces)) {
      t = state.links[t].replaces;
      out.add(t);
    }
    t = sessionId;
    while (state.links[t]?.replacedBy && !out.has(state.links[t].replacedBy)) {
      t = state.links[t].replacedBy;
      out.add(t);
    }
    return [...out];
  }

  /** Conversations something is waiting to reach: a held queue, or a replacement being started. */
  function busySessions() {
    return [...Object.keys(state.fences), ...Object.keys(state.held).filter((sid) => state.held[sid]?.length > 0)];
  }

  /** A handoff is replacing `sessionId` right now: its text is being written, or it is starting (the fence). A card doesn't count. */
  function handoffInFlight(sessionId) {
    return Boolean(state.fences[sessionId]) || recordsFor(sessionId).some((r) => (r.state === "generating" || r.state === "starting") && (r.how ?? r.internal.plan?.how) === "clear");
  }

  /** The session that replaced `sessionId` (one step along its replacement link), or null. */
  function successorOf(sessionId) {
    return state.links[sessionId]?.replacedBy ?? null;
  }

  const publicLink = (l) => ({ ...(l.replacedBy ? { replacedBy: l.replacedBy } : {}), ...(l.replaces ? { replaces: l.replaces } : {}), ...(l.branchedFrom ? { branchedFrom: l.branchedFrom } : {}), branches: [...(l.branches ?? [])] });

  /** Predecessors of a session, nearest first, then (last) the session its chain was branched from. Ids only. */
  function predecessorIds(sessionId) {
    const ids = [];
    const seen = new Set([sessionId]);
    let t = sessionId;
    while (state.links[t]?.replaces && !seen.has(state.links[t].replaces) && ids.length < MAX_CHAIN) {
      t = state.links[t].replaces;
      seen.add(t);
      ids.push({ id: t });
    }
    const origin = state.links[t]?.branchedFrom; // the oldest session of the chain is the one a branch hangs off
    if (origin && !seen.has(origin)) ids.push({ id: origin, branchedFrom: true });
    return ids;
  }

  /** One session's title / deletion, bounded: a 404 is `deleted`; any other failure or a timeout says nothing. */
  async function lookupSession(id) {
    let timer;
    try {
      const rs = await Promise.race([
        oc.readSession(id),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ state: "unknown" }), lookupTimeoutMs); // cleared below, so it never outlives the call
        }),
      ]);
      if (rs?.state === "missing") return { deleted: true };
      if (rs?.state === "found" && typeof rs.session?.title === "string" && rs.session.title) return { title: rs.session.title };
      return {};
    } catch {
      return {};
    } finally {
      clearTimeout(timer);
    }
  }

  async function list({ sessionId } = {}) {
    if (typeof sessionId !== "string" || !sessionId) throw new HandoffError("invalid", "sessionId is required");
    const records = Object.values(state.records)
      .filter((r) => r.fromSessionId === sessionId || r.successorId === sessionId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => present(r));
    const preds = predecessorIds(sessionId);
    const looked = await Promise.all(preds.map((p) => lookupSession(p.id)));
    const predecessors = preds.map((p, i) => ({ ...p, ...looked[i] }));
    const c = state.continuations[sessionId];
    const rm = await resolveMode(sessionId);
    const out = {
      records,
      links: publicLink(state.links[sessionId] ?? {}),
      chain: { predecessors },
      dismissed: isDismissed(sessionId),
      mode: rm.mode,
      modeIsDefault: rm.isDefault,
    };
    if (c && (c.preamble || c.draft !== undefined || c.send)) {
      out.continuation = {
        recordId: c.recordId,
        ...(c.preamble ? { preamble: c.preamble } : {}),
        ...(c.draft !== undefined ? { draft: c.draft, draftRevision: c.draftRevision, draftConsumed: c.draftConsumed === c.draftRevision } : {}),
      };
    }
    return out;
  }

  function get(id) {
    const rec = state.records[id];
    return rec ? present(rec) : null;
  }

  /**
   * The delivered handoff text of the COMMITTED records a session took part in (synchronous, no I/O) — what the knowledge
   * capture reads instead of a long raw span. `text` is what was delivered (`internal.textOverride` when the user edited it).
   * `asPredecessor`: records that replaced / branched this session, oldest first; `asSuccessor`: the newest record that
   * started this session. A record that was pruned is simply absent.
   * @returns {{ asPredecessor: {recordId:string, createdAt:number, text:string, successorId:string, disposition:string|undefined, messageId:string|undefined}[],
   *             asSuccessor: {recordId:string, fromSessionId:string, createdAt:number, text:string, disposition:string|undefined, messageId:string|undefined} | null }}
   */
  const summariesFor = (sessionId) => summariesOf(state.records, sessionId);

  /** §15: the plugin's budget policy. Authoritative per session only — null when this session has no measurement. */
  async function policyFor(sessionId) {
    const ctx = stepCtx.get(sessionId);
    if (!ctx) return null;
    const budget = handoffBudget({ contextLimit: contextLimitFor(ctx.providerID, ctx.modelID) });
    if (budget === null) return null;
    const mode = await modeFor(sessionId);
    const out = { contextTokens: ctx.tokens, budget, measuredAt: ctx.at, mode: mode === "suggest" && isDismissed(sessionId) ? "off" : mode };
    if (ctx.tokens < budget * NOTE_FROM_FRACTION) return out;
    // Answered from the first note on, so it is known before the budget is crossed. The plugin insists only on `canHandoff`:
    // not to a session whose call is refused or that must never be replaced. `hold`: a new session still in its cooldown is
    // told nothing, or obeying would loop unattended.
    if ((await isTaskChildSession(sessionId)) || (await isRoutineSession(sessionId))) return { ...out, canHandoff: false };
    const since = { contextTokens: ctx.tokens, budget, now: now(), successorCreatedAt: successorCreatedAt(sessionId), cooldownMs };
    if (mode === "auto" && heldByNewSessionCooldown(since) && heldByNewSessionCooldown({ ...since, startTokens: await firstStepContext(sessionId) })) {
      return { ...out, canHandoff: false, hold: true };
    }
    return { ...out, canHandoff: true };
  }

  // ---- a background result that lands on a retired session ------------------------------------------
  // opencode posts a background `task` subagent's result, and a background shell command's, to the session id that
  // launched it. After a handoff that is the retired predecessor: it would wake and answer on stale context while the
  // live successor never hears of it.
  // The result is re-admitted at the live end and the retired session is kept from acting on its copy: the plugin refuses the
  // model request that would answer it (`resultWake`), and the relay cancels or interrupts whatever got past that.
  //
  // Two things are tracked SEPARATELY and durably per relay id (`state.relays`): `admitted` (the copy is at the live end)
  // and `suppressed` (the retired session was kept from acting — null until that is settled, retried by a later detection
  // without reposting). A relay id is deterministic, and before posting after a restart the destination is asked whether
  // it already has the id.
  const relaying = new Map(); // relay id -> the in-flight relay
  /** Deterministic, so a retry — or the event and the backstop both seeing the result — admits once. */
  const relayMessageId = (sid, originalId) => `msg_${createHash("sha256").update(`${sid}\n${originalId}`).digest("hex").slice(0, 32)}`;
  // A background shell command's result carries a `jobID`; the person's own `!` command writes a `shell` record without one.
  const isResultMetadata = (m) => m?.source === "subagent" || (m?.source === "shell" && typeof m.jobID === "string");
  const isBackgroundResult = (r) => r?.type === "synthetic" && isResultMetadata(r.metadata);

  /**
   * Was the session's CURRENT execution started by this result? True only when the result arrived on an idle session
   * (the record before it — skipping other background results, which join the same wake — is the `idle` that ended
   * the previous execution) and no execution has ended since. Anything else means somebody else is driving it.
   * PURE over the raw timeline (chronological).
   */
  function startedByResult(timeline, id) {
    if (!Array.isArray(timeline)) return false;
    const i = timeline.findIndex((r) => r?.id === id);
    if (i < 0) return false;
    if (timeline.slice(i + 1).some((r) => r?.type === "idle")) return false;
    let j = i - 1;
    while (j >= 0 && isBackgroundResult(timeline[j])) j--;
    return j >= 0 && timeline[j]?.type === "idle";
  }

  // opencode's own evidence for an inbox action arrives on the raw stream (the same rule the stream interpreter's
  // cancelInbox applies: `V2's DELETE is a 204 no-op for an item that is no longer pending`, so "absent afterwards" proves nothing).
  const inboxWatch = new Map(); // `${sid}\0${inboxId}` -> { result: "cancelled" | "delivered" | null }
  function noteInboxEvent(raw) {
    if (raw?.type !== "session.inbox.cancelled" && raw?.type !== "session.inbox.delivered") return;
    const w = inboxWatch.get(`${raw.data?.sessionID}\0${raw.data?.inboxID}`);
    if (w && !w.result) w.result = raw.type === "session.inbox.cancelled" ? "cancelled" : "delivered";
  }

  /** The message exists in the session (it was delivered): its own record, or the raw timeline. */
  async function deliveredEvidence(sid, id) {
    try {
      if (await oc.getMessage?.(sid, id)) return true;
    } catch {
      /* fall through to the timeline */
    }
    try {
      const tl = await oc.listRawTimeline?.(sid, { maxPages: 1 });
      return Array.isArray(tl) && tl.some((r) => r?.id === id);
    } catch {
      return false;
    }
  }

  /** Cancel a pending item and decide the outcome from authoritative evidence only. @returns {Promise<"cancelled"|"delivered"|"unknown"|"live">} */
  async function cancelWithEvidence(sid, id) {
    const key = `${sid}\0${id}`;
    const w = { result: null };
    inboxWatch.set(key, w); // registered BEFORE the action: an event that lands while the request is in flight counts
    try {
      if (!successorOf(sid)) return "live"; // right before the cancel: a link cut meanwhile makes the original live again
      if (isPaused()) return "unknown"; // (the unsettled outcome the retry driver picks up after the pause)
      await oc.cancelInboxItem(sid, id);
      if (!w.result && (await deliveredEvidence(sid, id))) w.result ??= "delivered";
      for (let waited = 0; !w.result && waited < cancelWaitMs; waited += 100) await sleep(100);
      if (!w.result && (await deliveredEvidence(sid, id))) w.result = "delivered";
      return w.result ?? "unknown";
    } finally {
      inboxWatch.delete(key);
    }
  }

  /** One read of "is the session running, and is the result still the wake it is running". Active first, then the timeline. */
  async function readWake(sid, id) {
    const active = await oc.listActive();
    if (!Array.isArray(active) || !active.includes(sid)) return { active: false, woken: false };
    return { active: true, woken: startedByResult(await oc.listRawTimeline(sid, { maxPages: 1 }), id) };
  }

  /**
   * Interrupt the retired session's execution ONLY if it is still the one this result started. The evidence is read twice
   * (the second read immediately before the interrupt, so execution turnover in between is seen); an ambiguous second read
   * leaves the session alone, and so does a link cut meanwhile (the original is live again).
   *
   * ACCEPTED RESIDUAL RACE: opencode 2.0.30 has no conditional interrupt — `POST /session/{id}/interrupt` takes no execution
   * id and no precondition. So between the second read's response and opencode handling the interrupt request (a few
   * milliseconds, one loopback round trip) an execution that ends and a new one that starts would be interrupted. It needs a
   * turn change inside that window on a session that is not supposed to be driven; it is accepted, and revisited if opencode
   * ever offers a conditional interrupt.
   * @returns {Promise<"interrupted"|"idle"|"left"|"live"|null>} null = paused: nothing was done and nothing is settled
   */
  async function interruptIfWoken(sid, id) {
    const first = await readWake(sid, id);
    if (!first.active) return "idle";
    if (!first.woken) return "left";
    const again = await readWake(sid, id);
    if (!again.active) return "idle";
    if (!again.woken) return "left";
    if (!successorOf(sid)) return "live";
    if (isPaused()) return null; // never interrupt during a pause: unsettled, the retry driver comes back to it
    await oc.interrupt(sid);
    return "interrupted";
  }

  /**
   * Keep the retired session from acting on its copy. @returns {Promise<"cancelled"|"interrupted"|"idle"|"left"|"live"|null>}
   * null = not settled (a failure, or a cancel nothing confirmed): the retry driver and later detections retry it. `live` = the
   * link was cut meanwhile, so the session is live again and was left alone. Never throws.
   */
  async function suppressRetired(sid, id) {
    try {
      if (!successorOf(sid)) return "live";
      if (isPaused()) return null;
      const inbox = await oc.listInbox(sid);
      if (Array.isArray(inbox) && inbox.some((i) => i?.id === id)) {
        const outcome = await cancelWithEvidence(sid, id);
        if (outcome === "live") return "live";
        if (outcome === "cancelled") return "cancelled";
        if (outcome === "unknown") return null; // may or may not be delivered: don't guess
        // delivered while we were cancelling: it may have woken the session — the execution check decides
      }
      return await interruptIfWoken(sid, id);
    } catch (e) {
      warn(`[handoff] keeping ${sid} from acting on a relayed background result failed:`, e?.message ?? e);
      return null;
    }
  }

  /**
   * Does the destination already have this relay id? TRI-STATE, asked before (re)posting: `present` (held for it, in its inbox,
   * its message read says so, or it is in the newest timeline page), `absent` (every source answered and none has it — the
   * strict message read said 404), or `unknown` (a source failed and nothing says present). Only `absent` authorizes a POST.
   * @returns {Promise<"present"|"absent"|"unknown">}
   */
  async function relayPresence(target, id) {
    if (state.held[target]?.some((i) => i.id === id)) return "present";
    const known = await reconcile(target, id); // inbox + the strict message read
    if (known === true) return "present";
    let timeline = null;
    try {
      const tl = await oc.listRawTimeline?.(target, { maxPages: 1 });
      if (Array.isArray(tl)) timeline = tl;
    } catch {
      /* unreadable: stays null */
    }
    if (timeline?.some((r) => r?.id === id)) return "present";
    return known === false && timeline !== null ? "absent" : "unknown";
  }

  const RELAY_RETRY_BASE_MS = 30_000;
  const RELAY_RETRY_MAX_MS = 10 * 60_000;
  /** relayMissedShellResults' bounds: how recent a replacement, and how recent a result, it looks at. */
  const MISSED_HANDOFF_AGE_MS = 24 * 3600_000;
  const MISSED_RESULT_AGE_MS = 3600_000;
  const relayBackoff = (tries) => Math.min(RELAY_RETRY_MAX_MS, RELAY_RETRY_BASE_MS * 2 ** Math.max(0, tries - 1));
  const pruneRelayState = () =>
    pruneRelays(state, now(), {
      onExpire: (id, r) => {
        try {
          log(`[handoff] dropped unresolved relay ${id} (result ${r.original ?? "?"} from ${r.from ?? "?"}): not completed within 7 days (${r.admitted ? "the retired session was never confirmed quiet" : "never admitted at the live end"})`);
        } catch {
          /* a log line must never fail a prune */
        }
      },
    });

  /**
   * Record that a relay is not finished (the destination couldn't be asked, or the post failed): durable, with what it takes to
   * retry it, so the retry driver (`maintain`) completes it later — admission by presence check, never by a blind repost.
   */
  async function deferRelay(id, sid, rec, why, reason, { pause = false } = {}) {
    const prev = state.relays[id];
    const tries = pause ? (prev?.tries ?? 0) : (prev?.tries ?? 0) + 1; // a pause is not a failed attempt: no backoff
    state.relays[id] = {
      admitted: false,
      suppressed: null,
      at: prev?.at ?? now(),
      from: sid,
      original: rec.id,
      rec: { id: rec.id, ...(typeof rec.text === "string" ? { text: rec.text } : {}), ...(typeof rec.description === "string" ? { description: rec.description } : {}), metadata: rec.metadata ?? {} },
      tries,
      nextAt: pause ? 0 : now() + relayBackoff(tries),
    };
    try {
      log(`[handoff] relay of background result ${rec.id} from ${sid} deferred (attempt ${tries}): ${why}`);
    } catch {
      /* a log line must never fail a relay */
    }
    await persist().catch((e) => warn("[handoff] saving the relay state failed:", e?.message ?? e));
    return { relayed: false, reason };
  }

  /** @param {string} sid the retired session  @param {{ id: string, text?: string, description?: string, metadata?: object }} rec its copy */
  function relayResult(sid, rec) {
    if (!successorOf(sid)) return Promise.resolve({ relayed: false, reason: "live" });
    const id = relayMessageId(sid, rec.id);
    const known = state.relays[id];
    if (known?.admitted && known.suppressed != null) return Promise.resolve({ relayed: true, reason: "already" });
    const inFlight = relaying.get(id);
    if (inFlight) return inFlight;
    const run = (async () => {
      let entry = state.relays[id];
      if (!entry?.admitted) {
        if (isPaused()) return await deferRelay(id, sid, rec, "paused (the box is upgrading opencode)", "paused", { pause: true });
        const presence = await relayPresence(followReplacement(sid), id);
        if (presence === "unknown") return await deferRelay(id, sid, rec, "the destination couldn't be read, so it isn't known whether the copy is already there", "deferred");
        if (presence === "absent") {
          // Re-checked in the same synchronous step as the admission (which resolves its target on entry): a link cut while we
          // were reading means the original is live again and must not get a second copy of its own result.
          if (!successorOf(sid)) return { relayed: false, reason: "live" };
          if (isPaused()) return await deferRelay(id, sid, rec, "paused (the box is upgrading opencode)", "paused", { pause: true });
          const body = {
            id,
            text: typeof rec.text === "string" ? rec.text : "",
            ...(typeof rec.description === "string" ? { description: rec.description } : {}),
            metadata: { ...rec.metadata, relayedFrom: sid, relayedMessageId: rec.id },
            delivery: "queue",
            resume: true,
          };
          try {
            await admit("synthetic", sid, body); // resolves to the live end; held while a handoff is in flight
          } catch (e) {
            warn(`[handoff] relaying a background result (${rec.id}) off ${sid} failed:`, e?.message ?? e);
            // the POST may or may not have landed: the retry asks the destination before posting again
            return await deferRelay(id, sid, rec, `the post failed (${e?.message ?? e})`, "error");
          }
        }
        entry = state.relays[id] = { admitted: true, suppressed: null, at: entry?.at ?? now(), from: sid, original: rec.id };
        pruneRelayState();
        await persist().catch((e) => warn("[handoff] saving the relay state failed:", e?.message ?? e));
      }
      if (entry.suppressed == null && !isPaused()) {
        const kept = await suppressRetired(sid, rec.id);
        if (kept === "live") {
          // the link was cut meanwhile: the original is live again — nothing to suppress; the admitted copy stays
          entry.suppressed = "left";
          delete entry.tries;
          delete entry.nextAt;
        } else if (kept) {
          entry.suppressed = kept;
          delete entry.tries;
          delete entry.nextAt;
        } else {
          entry.tries = (entry.tries ?? 0) + 1;
          entry.nextAt = now() + relayBackoff(entry.tries);
        }
        await persist().catch((e) => warn("[handoff] saving the relay state failed:", e?.message ?? e));
        try {
          log(`[handoff] relayed background result ${rec.id} from retired ${sid} to ${followReplacement(sid)} (retired session: ${kept === "live" ? "live again, left alone" : (kept ?? "unconfirmed, will retry")})`);
        } catch {
          /* a log line must never fail a relay */
        }
      }
      return { relayed: true };
    })().finally(() => relaying.delete(id));
    relaying.set(id, run);
    return run;
  }

  const MAX_ARRIVALS = 50;
  /** A result landed on a session whose handoff is in flight: remember it (durably) for the commit to relay. */
  function recordArrival(sid, rec) {
    const list = (state.arrivals[sid] ??= []);
    if (list.some((a) => a.id === rec.id)) return;
    list.push({ id: rec.id, ...(typeof rec.text === "string" ? { text: rec.text } : {}), ...(typeof rec.description === "string" ? { description: rec.description } : {}), metadata: rec.metadata ?? {}, at: now() });
    if (list.length > MAX_ARRIVALS) list.splice(0, list.length - MAX_ARRIVALS);
    void persist().catch((e) => warn("[handoff] saving an arrival failed:", e?.message ?? e));
  }

  /**
   * The link exists now: relay what arrived during the transition (the normal relay path). Whatever a relay could not finish is
   * owned by its durable relay record from then on (the retry driver), so the arrivals are consumed either way; the relay
   * records themselves are never touched here.
   */
  async function flushArrivals(pred) {
    const list = state.arrivals[pred];
    if (!list?.length) {
      delete state.arrivals[pred];
      return;
    }
    for (const a of [...list]) await relayResult(pred, a);
    delete state.arrivals[pred];
    await persist();
  }

  /**
   * Relay the oldest arrival of up to `limit` items across the sessions whose link now exists — fair (round-robin from where the
   * last pass stopped, one item per session per round), so a busy session can't starve the others and one pass never does
   * unbounded work. What is not reached stays in `state.arrivals` for the next pass; each relayed item is removed (whatever a
   * relay could not finish is owned by its durable relay record from then on).
   */
  let arrivalCursor = "";
  async function drainArrivals({ limit = 10 } = {}) {
    let budget = limit;
    let worked = false;
    while (budget > 0) {
      const preds = Object.keys(state.arrivals)
        .filter((p) => successorOf(p) && state.arrivals[p]?.length)
        .sort();
      if (preds.length === 0) break;
      const from = preds.findIndex((p) => p > arrivalCursor);
      const order = from < 0 ? preds : [...preds.slice(from), ...preds.slice(0, from)];
      for (const pred of order) {
        if (budget <= 0) break;
        const item = state.arrivals[pred]?.[0];
        if (!item) continue;
        await relayResult(pred, item);
        const list = state.arrivals[pred];
        if (list) {
          const at = list.findIndex((a) => a.id === item.id);
          if (at >= 0) list.splice(at, 1);
          if (list.length === 0) delete state.arrivals[pred];
        }
        arrivalCursor = pred;
        budget--;
        worked = true;
      }
    }
    if (worked) await persist().catch((e) => warn("[handoff] saving the arrivals failed:", e?.message ?? e));
  }

  /** Feed every RAW opencode event here: a background result arriving on a retired session is relayed. Never throws. */
  function observeRaw(raw) {
    try {
      noteInboxEvent(raw);
      if (raw?.type !== "session.inbox.enqueued") return;
      const sid = raw.data?.sessionID;
      const item = raw.data?.item;
      const inboxID = raw.data?.inboxID ?? item?.id;
      if (typeof sid !== "string" || typeof inboxID !== "string" || item?.type !== "synthetic") return;
      const p = item.payload && typeof item.payload === "object" ? item.payload : item; // V2 nests the body under `payload`
      if (!isResultMetadata(p.metadata)) return;
      const rec = { id: inboxID, text: p.text, description: p.description, metadata: p.metadata };
      if (state.fences[sid]) return recordArrival(sid, rec); // its handoff is in flight: the commit relays it
      if (!successorOf(sid)) return; // a live session takes its own results
      void detach("background relay", () => relayResult(sid, rec));
    } catch (e) {
      warn("[handoff] observing a raw event failed:", e?.message ?? e);
    }
  }

  /**
   * The backstop for a missed or failed relay: find the newest result `childSessionId` posted to `sessionId` and relay it.
   * A session whose handoff is in flight (fenced) takes the SAME path as a live enqueue event: the result is recorded as an
   * arrival, which the commit relays and a rollback drops. A session that was never replaced is a no-op.
   * @returns {Promise<{ relayed: boolean, reason?: string }>}
   */
  async function relayBackgroundResult({ sessionId, childSessionId } = {}) {
    if (typeof sessionId !== "string" || !sessionId || typeof childSessionId !== "string" || !childSessionId) return { relayed: false, reason: "invalid" };
    if (!successorOf(sessionId) && !state.fences[sessionId]) return { relayed: false, reason: "live" };
    let rows;
    try {
      rows = await oc.listRawTimeline(sessionId, { type: "synthetic" });
    } catch (e) {
      warn(`[handoff] reading ${sessionId}'s results failed:`, e?.message ?? e);
      return { relayed: false, reason: "unreadable" };
    }
    const rec = [...(Array.isArray(rows) ? rows : [])].reverse().find((r) => r?.metadata?.childID === childSessionId && typeof r.id === "string");
    if (!rec) return { relayed: false, reason: "none" };
    // the state may have moved while we were reading: decide on it now, synchronously
    if (successorOf(sessionId)) return relayResult(sessionId, rec);
    if (state.fences[sessionId]) {
      recordArrival(sessionId, rec);
      return { relayed: false, reason: "fenced" };
    }
    return { relayed: false, reason: "live" };
  }

  /**
   * Asked by the plugin BEFORE the model request that answers a background result (lib/retiredGuard.ts). A retired session that
   * this result woke must not run it (`refuse`: no model request, so nothing can be acted on; the relay takes the result to the
   * live end). While its handoff is still starting the answer isn't known yet (`wait`: it commits, or rolls back and the session
   * stays live). Everything else runs, including a retired session somebody else is driving.
   *
   * A session that is neither is answered at once. For the others the timeline read can outlast the plugin's request timeout, which
   * it would take for an unreachable box and run the request: a read not back within `resultReadGraceMs` (or one that failed, then
   * retried by the next ask) is answered `wait`. The read carries on, and is kept until an ask has had its answer.
   * @returns {Promise<"run"|"refuse"|"wait">}
   */
  const wakeReads = new Map(); // `${sessionId}\0${messageId}` -> Promise<boolean | null>: did this result wake it; null = unreadable
  async function resultWake({ sessionId, messageId } = {}) {
    const verdict = () => (successorOf(sessionId) ? "refuse" : state.fences[sessionId] ? "wait" : "run");
    const key = `${sessionId}\0${messageId}`;
    if (verdict() === "run") {
      wakeReads.delete(key); // a handoff that rolled back while its read was under way
      return "run";
    }
    let read = wakeReads.get(key);
    if (!read) {
      read = oc.listRawTimeline(sessionId, { maxPages: 1 }).then(
        // the person's own message pasting a result's text is not a result
        (rows) => isBackgroundResult(rows.find((r) => r?.id === messageId)) && startedByResult(rows, messageId),
        (e) => {
          wakeReads.delete(key);
          warn(`[handoff] reading what woke ${sessionId} failed:`, e?.message ?? e);
          return null;
        },
      );
      wakeReads.set(key, read);
    }
    let timer;
    const woken = await Promise.race([read, new Promise((r) => (timer = setTimeout(r, resultReadGraceMs, null)))]);
    clearTimeout(timer);
    if (woken === null) return "wait";
    const out = woken ? verdict() : "run"; // on the state after the read: the handoff may have moved
    if (out !== "wait") wakeReads.delete(key);
    return out;
  }

  /**
   * A background SHELL command's result has no second path (a task's has the delegate engine's), so one posted while this box
   * wasn't listening would be lost. Called on every connect of the event stream: chats replaced in the last day, or being replaced
   * now, are read for shell results of the last hour that landed after their handoff fenced them. What lands on a chat still fenced
   * is recorded as an arrival (the commit relays it, a rollback drops it). What was already relayed has its receipt.
   */
  async function relayMissedShellResults() {
    if (isPaused()) return; // setPaused(false) runs it
    const handedOff = Object.values(state.records).filter(
      (r) =>
        r.how === "clear" &&
        (r.state === "starting" || (r.state === "committed" && now() - r.updatedAt <= MISSED_HANDOFF_AGE_MS)) &&
        (state.fences[r.fromSessionId] || successorOf(r.fromSessionId)),
    );
    for (const r of handedOff) {
      const from = r.fromSessionId;
      const since = Math.max(now() - MISSED_RESULT_AGE_MS, r.internal?.fencedAt ?? r.internal?.successorCreatedAt ?? r.updatedAt);
      try {
        const rows = await oc.listRawTimeline(from, { type: "synthetic", maxPages: 1 });
        for (const rec of Array.isArray(rows) ? rows : []) {
          if (rec?.metadata?.source !== "shell" || !isBackgroundResult(rec) || !(rec.time?.created >= since)) continue;
          // decided on the state after the read: the handoff may have committed or rolled back meanwhile
          if (successorOf(from)) await relayResult(from, rec);
          else if (state.fences[from]) recordArrival(from, rec);
        }
      } catch (e) {
        warn(`[handoff] looking for missed shell results on ${from} failed:`, e?.message ?? e);
      }
    }
  }

  /**
   * Finish unresolved relay work, a bounded number per pass and with backoff (`nextAt`): admission when the destination
   * answers (present ⇒ recorded without a post; absent ⇒ one post), suppression without ever reposting. An entry whose link was
   * cut meanwhile (the original is live again) is closed: an admitted copy stays as a receipt, an unadmitted one is dropped.
   */
  async function retryUnresolvedRelays({ limit = 10 } = {}) {
    const due = Object.entries(state.relays)
      .filter(([, e]) => relayUnresolved(e) && (e.nextAt ?? 0) <= now())
      .sort(([, a], [, b]) => a.at - b.at)
      .slice(0, limit);
    let changed = false;
    for (const [id, e] of due) {
      const from = e.from;
      if (typeof from !== "string" || (!e.admitted && !e.rec)) {
        delete state.relays[id]; // nothing to retry it with
        changed = true;
        continue;
      }
      if (!successorOf(from)) {
        if (e.admitted) {
          e.suppressed = "left";
          delete e.tries;
          delete e.nextAt;
        } else delete state.relays[id];
        changed = true;
        continue;
      }
      await relayResult(from, e.rec ?? { id: e.original });
    }
    if (changed) await persist().catch((err) => warn("[handoff] saving the relay state failed:", err?.message ?? err));
  }

  // ---- repair: handoff links made FROM a `task` subagent ---------------------------------------------
  // Before the policy existed a subagent's own handoff replaced it, while its parent kept resuming the original id.
  // Cutting such a link makes the original its own conversation node again — but a cut is only right when the evidence
  // says the parent really kept driving the original. A delegate job's `childSessionID` is repointed to the successor at
  // commit, so "no job names the predecessor" proves nothing. A link `pred → succ` is cut only when ALL hold:
  //   a. `pred` is an ORIGINAL (not a Manta-made successor, and nothing replaced into it);
  //   b. `pred` has an opencode parent;
  //   c. no Manta-owned job record names ANY session of `pred`'s replacement chain as its child;
  //   d. `pred` has a `user` timeline record created AFTER the successor was created — the parent resuming it through `task`
  //      posts user input; a background result is `synthetic` and does not count.
  // Anything that can't be read (the session, the successor, the STRICT job store, the timeline) skips that link and leaves the
  // marker unset. A link that meets a–c but not (yet) d is remembered in `state.repairs.pendingTaskLinks` — the initial scan sees
  // only the past, so a parent that resumes the original LATER is caught by the periodic re-check (`maintain`), which cuts under
  // the chain's exclusion with everything revalidated. The marker means "initial scan done".
  // Versioned: `taskChildLinks` (the first build of this repair, which had no watch list) does not count — a store carrying only
  // that marker is scanned once more under the current rules, which also fills the watch list.
  const REPAIR_TASK_LINKS = "taskChildLinks@2";
  const PENDING_TASK_LINKS_MAX = 500;
  const PENDING_TASK_LINKS_TTL_MS = 7 * 24 * 3600_000;
  const linkIsEmpty = (l) => !l || (!l.replacedBy && !l.replaces && !l.branchedFrom && !(l.branches?.length));
  /** @returns {Promise<"cut"|"keep"|"pending"|"failed">} */
  async function repairVerdict({ pred, succ }, getJobs) {
    if (state.successors[pred] || state.links[pred]?.replaces) return "keep"; // a. Manta-made
    let rs;
    try {
      rs = await oc.readSession(pred);
    } catch {
      return "failed";
    }
    if (rs?.state === "missing") return "keep";
    if (rs?.state !== "found") return "failed";
    const parentID = rs.session?.parentID;
    if (typeof parentID !== "string" || !parentID) return "keep"; // b.
    let jobs;
    try {
      jobs = await getJobs();
    } catch {
      return "failed"; // c. needs the job store: no evidence, no cut
    }
    const chain = new Set(chainOf(pred));
    if ((Array.isArray(jobs) ? jobs : []).some((j) => chain.has(j?.childSessionID) && jobCompletionOwner(j) === "manta")) return "keep";
    // d.
    let createdAt = Object.values(state.records).find((r) => r.successorId === succ && typeof r.internal?.successorCreatedAt === "number")?.internal.successorCreatedAt;
    if (typeof createdAt !== "number") {
      let ss;
      try {
        ss = await oc.readSession(succ);
      } catch {
        return "failed";
      }
      if (ss?.state === "missing") return "keep";
      if (ss?.state !== "found") return "failed";
      createdAt = ss.session?.time?.created;
    }
    if (typeof createdAt !== "number") return "failed";
    let users;
    try {
      users = await oc.listRawTimeline(pred, { type: "user", maxPages: 1 }); // the newest user records: the newest decides
    } catch {
      return "failed";
    }
    if (!Array.isArray(users)) return "failed";
    return users.some((r) => typeof r?.time?.created === "number" && r.time.created > createdAt) ? "cut" : "pending";
  }

  const pendingLinks = () => (state.repairs.pendingTaskLinks ??= {});
  const dropPendingIfEmpty = () => {
    if (state.repairs.pendingTaskLinks && Object.keys(state.repairs.pendingTaskLinks).length === 0) delete state.repairs.pendingTaskLinks;
  };
  const rememberPending = (pred, succ) => {
    const p = pendingLinks();
    if (p[pred]?.succ === succ) return;
    p[pred] = { succ, since: now() };
    const keys = Object.keys(p);
    if (keys.length > PENDING_TASK_LINKS_MAX) for (const k of keys.sort((a, b) => p[a].since - p[b].since).slice(0, keys.length - PENDING_TASK_LINKS_MAX)) delete p[k];
  };

  /** Is anything of the chain mid-handoff? A fence on ANY member, or a record that is requested / generating / starting. */
  const chainBusy = (chain) =>
    [...chain].some((m) => state.fences[m]) ||
    Object.values(state.records).some((r) => IN_FLIGHT_STATES.includes(r.state) && (chain.has(r.fromSessionId) || chain.has(r.successorId)));

  /**
   * Cut `pred → succ` — under the chain's exclusion (the same one a commit takes), with the link revalidated after acquiring it,
   * no handoff of the chain in flight, a–d judged again from fresh reads, and — at the mutation point — the chain's in-flight
   * state and the ownership (a fresh strict job-store read) checked once more. Never touches records or provenance.
   * @returns {Promise<"cut"|"gone"|"busy"|"keep"|"pending"|"failed"|"paused">}
   */
  function tryCutLink({ pred, succ }, getJobs) {
    return withChainExclusive(pred, async () => {
      if (isPaused()) return "paused";
      const l = state.links[pred];
      if (l?.replacedBy !== succ || state.fences[pred]) return "gone";
      if (chainBusy(new Set(chainOf(pred)))) return "busy";
      const verdict = await repairVerdict({ pred, succ }, getJobs);
      if (verdict !== "cut") return verdict;
      // The evidence reads above took time, and the state they judged can have moved. At the point of the mutation, with no
      // await between the last check and the cut: ownership is re-read FRESH (the verdict used a cached read), and the whole
      // chain's in-flight state is looked at again.
      let fresh;
      try {
        fresh = await loadJobsStrict();
      } catch {
        return "failed";
      }
      if (isPaused()) return "paused";
      const cur = state.links[pred];
      if (cur?.replacedBy !== succ || state.fences[pred]) return "gone"; // a start slipped in during the reads
      const chain = new Set(chainOf(pred));
      if (chainBusy(chain)) return "busy";
      if ((Array.isArray(fresh) ? fresh : []).some((j) => chain.has(j?.childSessionID) && jobCompletionOwner(j) === "manta")) return "keep";
      delete cur.replacedBy;
      const s = state.links[succ];
      if (s?.replaces === pred) {
        delete s.replaces;
        delete s.handoffMessageId; // no longer a continuation
        if (linkIsEmpty(s)) delete state.links[succ];
      }
      if (linkIsEmpty(cur)) delete state.links[pred];
      if (state.repairs.pendingTaskLinks) delete state.repairs.pendingTaskLinks[pred];
      dropPendingIfEmpty();
      return "cut";
    });
  }

  let repairing = null;
  function repairTaskChildLinks({ concurrency = 4 } = {}) {
    if (state.repairs[REPAIR_TASK_LINKS]) return Promise.resolve({ skipped: true, split: 0, failed: 0 });
    if (isPaused()) return Promise.resolve({ paused: true, split: 0, failed: 0 }); // resume runs it again
    repairing ??= (async () => {
      const candidates = Object.entries(state.links)
        .filter(([pred, l]) => l?.replacedBy && !state.fences[pred])
        .map(([pred, l]) => ({ pred, succ: l.replacedBy }));
      let jobsRead = null;
      const getJobs = () => (jobsRead ??= loadJobsStrict());
      let split = 0;
      let failed = 0;
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(concurrency, candidates.length) }, async () => {
          for (;;) {
            const c = candidates[next++];
            if (!c) return;
            let verdict = await repairVerdict(c, getJobs);
            if (verdict === "cut") verdict = await tryCutLink(c, getJobs); // judged again under the chain's exclusion
            if (verdict === "cut") split++;
            else if (verdict === "failed" || verdict === "paused") failed++; // no evidence / no permission yet: the marker stays unset
            else if (verdict === "pending" || verdict === "busy") rememberPending(c.pred, c.succ);
          }
        }),
      );
      if (failed === 0) state.repairs[REPAIR_TASK_LINKS] = new Date(now()).toISOString();
      if (split > 0 || failed === 0 || successorsBackfilled) await persist();
      if (split > 0) {
        try {
          onLinksChanged();
        } catch (e) {
          warn("[handoff] repair: refreshing the session graph failed:", e?.message ?? e);
        }
      }
      try {
        const pending = Object.keys(state.repairs.pendingTaskLinks ?? {}).length;
        log(`[handoff] repair: split ${split} subagent handoff link(s)${pending ? `, ${pending} watched for a later resume` : ""}${failed ? ` (${failed} without evidence, retrying at the next start)` : ""}`);
      } catch {
        /* a log line must never fail the repair */
      }
      return { split, failed };
    })().finally(() => {
      repairing = null;
    });
    return repairing;
  }

  const pendingCheckedAt = new Map(); // pred -> when this boot last re-checked it (rotation, so a pass of N never starves the rest)
  /** The periodic re-check of the links the initial scan could not yet judge. Bounded per pass. */
  async function recheckPendingTaskLinks({ limit = 10, concurrency = 2 } = {}) {
    const p = state.repairs.pendingTaskLinks;
    if (!p || isPaused()) return { split: 0 };
    let changed = false;
    for (const [pred, e] of Object.entries(p)) {
      if (now() - e.since > PENDING_TASK_LINKS_TTL_MS) {
        delete p[pred];
        changed = true;
      } else if (state.links[pred]?.replacedBy !== e.succ) {
        delete p[pred]; // the link is gone or points elsewhere: nothing to watch
        changed = true;
      }
    }
    const batch = Object.entries(p)
      .sort(([a], [b]) => (pendingCheckedAt.get(a) ?? 0) - (pendingCheckedAt.get(b) ?? 0))
      .slice(0, limit);
    let jobsRead = null;
    const getJobs = () => (jobsRead ??= loadJobsStrict());
    let split = 0;
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, batch.length) }, async () => {
        for (;;) {
          const entry = batch[next++];
          if (!entry) return;
          const [pred, e] = entry;
          pendingCheckedAt.set(pred, now());
          const verdict = await tryCutLink({ pred, succ: e.succ }, getJobs);
          if (verdict === "cut") {
            split++;
            changed = true;
            pendingCheckedAt.delete(pred);
          } else if (verdict === "gone" || verdict === "keep") {
            delete p[pred]; // no longer a candidate (a–c fail now, or the link changed)
            changed = true;
          } // pending / busy / failed: stays, re-checked on a later pass
        }
      }),
    );
    dropPendingIfEmpty();
    if (changed) await persist();
    if (split > 0) {
      try {
        onLinksChanged();
      } catch (e) {
        warn("[handoff] repair: refreshing the session graph failed:", e?.message ?? e);
      }
      try {
        log(`[handoff] repair: split ${split} subagent handoff link(s) after the parent resumed the original`);
      } catch {
        /* a log line must never fail the repair */
      }
    }
    return { split };
  }

  /**
   * The engine's periodic maintenance (the box runs it every minute, and boot recovery starts it): finish unresolved relay work,
   * re-check watched subagent links, relay leftover arrivals whose link now exists, expire what is too old. Bounded per pass.
   */
  /** Pause / resume the engine's background work (the box's opencode upgrade). Resuming runs what was deferred. */
  function setPaused(value) {
    const was = paused;
    paused = Boolean(value);
    if (was && !paused) {
      // held messages first: they are somebody's words waiting for opencode (a fenced target is drained by its own commit)
      for (const target of Object.keys(state.held)) if (state.held[target]?.length > 0 && !state.fences[target] && !writing.has(target)) detach(`resume: drain ${target}`, () => drainHeld(target));
      detach("resume: repair", () => repairTaskChildLinks());
      detach("resume: maintenance", () => maintain());
      detach("resume: missed shell results", () => relayMissedShellResults());
    }
  }

  let maintaining = null;
  function maintain({ limit = 10 } = {}) {
    maintaining ??= (async () => {
      try {
        if (isPaused()) return; // deferred, not dropped: setPaused(false) runs it again
        if (pruneRelayState() > 0) await persist();
        await drainArrivals({ limit });
        await retryUnresolvedRelays({ limit });
        await recheckPendingTaskLinks({ limit });
        await settleAwaitedTurns();
      } catch (e) {
        warn("[handoff] maintenance failed:", e?.message ?? e);
      }
    })().finally(() => {
      maintaining = null;
    });
    return maintaining;
  }

  /**
   * How the turn that asked for `rec` ended, from opencode's history: the FIRST turn end since the record was made (a later
   * turn's says nothing about it). `{ outcome: null }`: it hasn't ended. null: it can't be told.
   */
  async function requestingEnd(rec) {
    try {
      return (await oc.readFirstTurnEndSince?.(rec.fromSessionId, rec.createdAt, { signal: AbortSignal.timeout(inboxTimeoutMs) })) ?? null;
    } catch (e) {
      warn("[handoff] reading how the turn ended failed:", e?.message ?? e);
      return null;
    }
  }
  /** It ended, and not well: stopped or failed. */
  const endedBadly = (end) => Boolean(end?.outcome) && end.outcome !== "succeeded";

  /** A record whose turn's end this process didn't hear. Anything unclear counts as not successful. */
  const processUnheard = (rec, end) =>
    serialize(`turn:${rec.fromSessionId}`, async () => {
      if (rec.state === "requested") await processRequested(rec, end?.outcome === "succeeded");
    });

  /** A turn whose end should have been heard by now: idle at two checks in a row, the press ends as a suggestion. */
  async function settleAwaitedTurns() {
    for (const [id, seen] of awaitedTurns) {
      const rec = state.records[id];
      if (rec?.state !== "requested") {
        awaitedTurns.delete(id);
        continue;
      }
      const end = await requestingEnd(rec);
      // a stopped or failed turn is settled at once, whatever is running now
      if (!endedBadly(end)) {
        if ((await quietState(rec.fromSessionId)) !== "quiet") {
          seen.quiet = false;
          continue;
        }
        if (!seen.quiet) {
          seen.quiet = true;
          continue;
        }
      }
      awaitedTurns.delete(id);
      await processUnheard(rec, end);
    }
  }

  // ---- clear / delete -----------------------------------------------------------------------------
  const startsOf = (sid) => Object.values(state.records).filter((r) => r.state === "starting" && (r.fromSessionId === sid || r.successorId === sid));

  /**
   * End whatever handoff of `sid` hasn't sent anything. Every record is marked before the first await, so nothing under way
   * can go on to create, send or move a window. Held results are delivered to the chat before this returns.
   */
  async function endHandoffs(sid, reason) {
    const ending = [];
    const starting = startsOf(sid);
    for (const r of starting) {
      runs.get(r.id)?.abort();
      ending.push(rollback(r, reason, { cancelled: true, waitForDelete: false }));
    }
    let ended = starting.length > 0;
    for (const r of recordsFor(sid)) {
      if (starting.includes(r) || r.internal.plan?.how !== "clear") continue;
      if (!["requested", "generating"].includes(r.state) && !(r.state === "ready" && (runs.has(r.id) || r.internal.writing))) continue;
      runs.get(r.id)?.abort();
      awaitedTurns.delete(r.id);
      if (r.state === "generating") ops.delete(sid);
      r.state = "cancelled";
      r.reason = reason;
      r.internal.attempt = undefined;
      r.internal.writing = false;
      endRun(r);
      touch(r);
      onPendingSendCleared(sid);
      ended = true;
    }
    if (!ended) return; // nothing of ours: nothing written
    await Promise.all(ending);
    await persist();
  }

  /**
   * Run a clear or a delete of `sessionId`: its handoff ends first, and none can be written or started while `run` is under
   * way. Refused, with nothing changed, once the handoff's first message may have landed: from then on it finishes.
   * @param {{ stillCurrent?: () => Promise<boolean> }} check  re-read under the exclusion: does the caller's window still show
   *   this chat? When not, its handoff is left alone (and `run` is expected to refuse).
   * @param {() => Promise<any>} run
   */
  function withoutHandoff(sessionId, { stillCurrent } = {}, run) {
    return withChainExclusive(sessionId, async () => {
      if (stillCurrent && !(await stillCurrent())) return run();
      if (startsOf(sessionId).some(pointOfNoReturn)) throw new HandoffError("busy", SWITCHING);
      await endHandoffs(sessionId, "the conversation was cleared or deleted");
      const token = acquireOperation(sessionId, OP_DELETE); // null: a compaction holds it, which stops neither
      try {
        // what a handoff accepted goes into the chat first: a delete that fails must not lose it
        if (queueLen(sessionId) > 0 && !state.fences[sessionId]) await drainHeld(sessionId);
        if (queueLen(sessionId) > 0) throw new HandoffError("busy", SWITCHING);
        return await run();
      } finally {
        releaseOperation(sessionId, token);
      }
    });
  }

  // ---- boot recovery (§5.5) ---------------------------------------------------------------------
  /** A press whose writing (or written text) a restart interrupted. It is taken up once, from where the chat stands now. */
  async function resumeWrite(rec) {
    const sid = rec.fromSessionId;
    const j = rec.internal;
    // ended, or left to wait for a turn, while something was awaited: a late answer changes nothing
    const over = () => state.records[rec.id] !== rec || !j.writing || (rec.state !== "requested" && rec.state !== "ready");
    if (over()) return;
    if (j.pauseUntil <= now()) return giveUp(rec, TOOK_TOO_LONG);
    const quiet = await quietState(sid);
    if (over()) return;
    let moved = false;
    if (quiet === "quiet" && rec.state === "requested" && j.boundary !== undefined) {
      try {
        moved = (await position(sid)) !== j.boundary;
        if (over()) return;
      } catch {
        return scheduleRetry(`resume:${rec.id}`, () => resumeWrite(rec));
      }
    }
    if (quiet === "unknown") return scheduleRetry(`resume:${rec.id}`, () => resumeWrite(rec));
    if (quiet === "busy") {
      // the agent's second text, written and then overtaken
      if (rec.trigger === "agent" && rec.state === "ready") return withdraw(rec, "you kept working");
      // the turn's end, once seen, writes from the chat as it then is
      j.writing = false;
      awaitTurn(rec);
      endRun(rec);
      touch(rec);
      return persist();
    }
    // something ran while the box was down, with an outcome it can't know
    if (moved) return rec.trigger === "agent" ? withdraw(rec, INTERRUPTED) : giveUp(rec, INTERRUPTED);
    await serialize(`turn:${sid}`, () => (over() ? undefined : processRequested(rec, true)));
  }

  async function recover() {
    let changed = false;
    const interrupted = [];
    for (const rec of Object.values(state.records)) {
      const j = rec.internal;
      if (j.writing && ["requested", "generating", "ready"].includes(rec.state)) {
        if (rec.state !== "ready" && j.restarted) {
          await giveUp(rec, INTERRUPTED);
          continue;
        }
        if (rec.state !== "ready") {
          j.restarted = true;
          rec.state = "requested";
          j.attempt = undefined;
        }
        interrupted.push(rec);
        changed = true;
      } else if (rec.trigger === "auto" && ["requested", "generating"].includes(rec.state) && !["retry", "rewrite"].includes(j.attempt?.kind)) {
        // an automatic attempt cut by a restart is no failure: the next turn end over budget tries again
        discardAttempt(rec);
        if (j.plan?.disposition === "send") onPendingSendCleared(rec.fromSessionId);
        changed = true;
      } else if (rec.state === "generating") {
        const a = rec.internal.attempt;
        if (a?.kind === "rewrite" && a.prev?.state === "ready") {
          // An interrupted rewrite gives the card it started from back.
          rec.state = "ready";
          rec.text = a.prev.text;
          rec.writer = a.prev.writer;
          rec.rewriteEstimate = a.prev.rewriteEstimate;
          rec.internal.textReady = a.prev.textReady;
          rec.reason = "The rewrite was interrupted by a restart.";
        } else {
          rec.state = "failed";
          rec.reason = INTERRUPTED;
        }
        rec.internal.attempt = undefined;
        rec.internal.forceWriter = undefined;
        touch(rec);
        changed = true;
      }
    }
    if (changed) await persist();
    // the five minutes survive the restart, also for a press that is waiting for its second try
    for (const rec of Object.values(state.records)) {
      if (rec.internal.pauseUntil && ["requested", "ready", "starting"].includes(rec.state)) armDeadline(rec);
    }
    const jobs = [];
    for (const rec of Object.values(state.records)) {
      if (interrupted.includes(rec)) continue;
      if (rec.state === "starting") {
        if (!running.has(rec.id)) {
          jobs.push(resumeStart(rec.id));
        }
      } else if (rec.state === "requested") {
        // a press or a planned start whose OWN turn is still running waits for it; how an ended one went is stored
        const end = await requestingEnd(rec);
        if (end && !end.outcome && (rec.internal.press || rec.internal.plan) && (await turnRunning(rec.fromSessionId, lookupTimeoutMs))) awaitedTurns.set(rec.id, {});
        else jobs.push(processUnheard(rec, end));
      }
    }
    // (what is held for a handoff still to be written stays with it)
    for (const target of Object.keys(state.held)) if (!state.fences[target] && !writing.has(target)) jobs.push(drainHeld(target));
    // Arrivals recorded during a transition: those of a handoff that never committed are dropped here; those whose link now
    // exists are relayed by the (bounded, paced) maintenance pass below.
    for (const pred of Object.keys(state.arrivals)) if (!successorOf(pred) && !state.fences[pred]) delete state.arrivals[pred];
    // Unresolved relays, arrivals and watched subagent links: finished in the background, never blocking recovery.
    detach("maintenance", () => maintain());
    for (const rec of interrupted) detach("resume writing", () => resumeWrite(rec)); // minutes of model time: never awaited here
    await Promise.allSettled(jobs);
  }

  /** Drop links while neither end exists; callers pass a definitive-absence probe. */
  async function sweep(exists) {
    pruneRecords(state, now());
    pruneRelayState();
    if (typeof exists === "function") await pruneLinks(state, exists);
    await persist();
  }

  return {
    // admission
    resolveAdmissionTarget,
    admitPrompt: (args) => admitFromSender("prompt", args?.sessionId, stripSession(args)),
    admitSynthetic: (sessionId, body) => admitFromSender("synthetic", sessionId, body),
    admitOwnedPrompt: (args) => admit("prompt", args?.sessionId, stripSession(args)),
    admitOwnedSynthetic: (sessionId, body) => admit("synthetic", sessionId, body),
    admitUserPrompt,
    heldItems,
    cancelHeld,
    setHeldDelivery,
    isSwitching,
    dropHeldForSchedule,
    guardCommand,
    // operations (§6.2)
    acquireOperation,
    releaseOperation,
    // triggers
    observeEvent,
    observeRaw,
    onTurnEnd,
    relayBackgroundResult,
    relayMissedShellResults,
    resultWake,
    repairTaskChildLinks,
    maintain,
    setPaused,
    isPaused,
    // routes
    create,
    start: startRecord,
    retry,
    rewrite,
    dismiss,
    setMode,
    modeFor,
    resolveMode,
    cancelPendingSends,
    withoutHandoff,
    draftConsumed,
    list,
    get,
    // ownership / listings
    hasPendingSend,
    withChainExclusive,
    isSuccessor,
    successorsStarting,
    chainOf,
    successorOf,
    thread,
    threadResolver,
    handoffMessageOf,
    withWholeThread,
    handoffInFlight,
    busySessions,
    policyFor,
    summariesFor,
    // lifecycle
    recover,
    sweep,
    /** Test seams. */
    _state: state,
    _runtime: { reservations, userRev, ops, releasing, stepCtx, waiters },
    _drainHeld: drainHeld,
    _persist: persist,
  };

  function stripSession(args) {
    const { sessionId: _s, ...rest } = args ?? {};
    return rest;
  }
}

export { continuationUnconsumed };
