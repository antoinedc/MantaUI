// chatSupervisor.mjs — level 1 of the chat supervision tree (unattended-work spec step 5 / §4.C:
// docs/superpowers/specs/2026-12-17-unattended-work-reliability.md). Deterministic server code, no model call anywhere in it.
//
// It watches every chat Manta leads (a project's lead chat, the user's own Manta conversation) and every side chat of an open line, and acts only when BOTH hold:
//   1. the chat's last turn ended abnormally: it failed, it was interrupted by something that is not the user (a restart, a crash, an eviction, a
//      foreign resume), or it was stuck (no activity and no tool running for 30 minutes: a long tool run is never cut);
//   2. the chat still has work in flight: jobs it launched running or queued, results or answers delivered and not processed, a turn cut mid-step,
//      scheduled check-ins, tracker items on a step it owns, or (a side chat) a line that is still open.
// A chat that was handed off is not the box's to revive: once it has a successor it is neither woken nor reported, and while its handoff is in
// flight it is left alone (the handoff interrupts it on purpose); a handoff that fails puts it back under supervision.
// A chat with no work in flight is left alone, whatever its last turn did. The user's own Stop is recorded before it is relayed and is never
// overridden: a turn that ends within a minute of one is the user's. A Stop that did not go through the box (another opencode client, a declined
// permission or question) is known from opencode's reason on the interrupt ("user"), unless the box itself interrupted the chat then. Each Stop is
// logged: the file holds only the Stops still in force (the user's next message, or a day, removes one).
//
// Actions:
//   transient failure (no route, 5xx, network, overloaded, interrupted by a restart or a foreign resume, a supervisor abort)
//                         wake after 1, 5 and 30 minutes (each measured from the failed end), at most 3 per incident. The wake mirrors today's
//                         "Keep going" and lists what is pending.
//   the chat's own plan at its limit, reset time known (the shared fact, providerLimits.mjs)
//                         wake at the reset time (one wake, counted like the others).
//   anything else (auth, "Agent not found", context overflow, unknown), or the retries used up, or a budget spent
//                         report ONCE to the user's own Manta conversation (through notify when the chat is that conversation).
// It NEVER chooses or swaps a model: a wake carries no model, so the chat's own model is the one that runs.
//
// A wake that is queued, being sent or running has not failed: the end it answers is not judged again (no second wake, no report) until it has.
//
// Budgets (it can never loop): 3 wakes per incident (1 when an interrupt has no known cause), 6 per chat per hour, 30 per chat per day, never two
// prompts to one chat within a minute, one wake a second box-wide, one escalation per incident. An incident ends when a turn completes.
//
// Inputs: the lifecycle events (observeEvent), the user's Stops and prompts, the foreign-resume signal (foreignResume.mjs), arrivals (a job result or
// a tracker/limit post reaching a chat), and a sweep. Everything else is read through injected functions. One `[supervise]` line per action.
//
// Pure + dependency-injected. Tests: chatSupervisor.test.mjs.

import { BEFORE_RUNNING_AGAIN } from "../shared/jobEndFacts.mjs";
import { latency } from "./latencyStats.mjs";
import { runAsOcSource, DEFAULT_POLLER_CAP } from "./ocSource.mjs";

const MIN = 60_000;
export const WAKE_DELAYS_MS = Object.freeze([1 * MIN, 5 * MIN, 30 * MIN]);
export const MAX_WAKES_PER_INCIDENT = 3;
/** An interrupt nobody can explain (a Stop from a client the box doesn't see looks the same): one wake, then the user hears of it. */
export const MAX_WAKES_UNCAUSED_INTERRUPT = 1;
export const MAX_WAKES_PER_HOUR = 6;
export const MAX_WAKES_PER_DAY = 30;
export const MIN_GAP_MS = 1 * MIN;
export const BOX_GAP_MS = 1_000;
export const STUCK_AFTER_MS = 30 * MIN;
export const USER_STOP_WINDOW_MS = 1 * MIN;
export const SWEEP_EVERY_MS = 1 * MIN;
/** An abnormal end older than this when first seen (a box that was off, a chat nobody cared about) is history, not news. */
export const ADOPT_MAX_AGE_MS = 12 * 60 * MIN;
/** How often the sweep looks again at the chats the box has work for but never saw end (events can be missed). */
export const ADOPT_EVERY_MS = 10 * MIN;
const FOREIGN_WINDOW_MS = 10 * MIN;
const GROUP_AFTER = 3; // this many chats escalated for the same class within GROUP_WINDOW_MS are one outage: ONE notify
const GROUP_WINDOW_MS = 1 * MIN;
const GROUP_QUIET_MS = 5 * MIN;
const MAX_CHATS = 500;
/** A Stop is kept this long: an end read from the store after a restart is matched against it (an abnormal end older than ADOPT_MAX_AGE_MS is history anyway). */
const STOP_KEEP_MS = 24 * 60 * MIN;
const MAX_STOPS = 1000;
/** A broken end is the same end when the store gives its time back within this (the box stamps it at the event, opencode at the write). */
const SAME_END_MS = 2 * MIN;
/** How long after the box's own interrupt an end is still explained by it (opencode settles an interrupt after the finalizers). */
const OWN_ABORT_WINDOW_MS = 5 * MIN;
/** Budgets and escalation flags of chats not heard of for this long are dropped from the file. */
const STATE_KEEP_MS = 7 * 24 * 60 * MIN;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const asText = (v) => (typeof v === "string" ? v : "");
const errorType = (e) => asText(e?.data?.type ?? e?.type);
const errorMessage = (e) => asText(e?.data?.message ?? e?.message);
const errorStatus = (e) => [e?.data?.statusCode, e?.httpStatus, e?.status].find((n) => Number.isFinite(n)) ?? null;

const TRANSIENT_TEXT = /socket hang up|econnreset|econnrefused|etimedout|enotfound|eai_again|fetch failed|network|timed? ?out|overloaded|temporarily|unavailable|bad gateway|gateway time|connection (?:reset|closed|refused|error)|try again/i;

/**
 * What kind of end is this, and what to do about it. Pure.
 * @param {object} i
 * @param {"failed"|"interrupted"} i.outcome
 * @param {object} [i.error]  the turn's error in the stream's shape `{ name, data: { message, statusCode?, type? } }`
 * @param {boolean} [i.supervisorAbort]  this box cut the turn because it was stuck
 * @param {boolean} [i.foreign]  another process took the session over around then (foreignResume.mjs)
 * @param {{ limited: boolean, label?: string, resetsAt?: number }|null} [i.limit]  the chat's own plan at its limit (a plan-limit failure)
 * @returns {{ class: "transient"|"limit"|"other", cause: string, maxWakes: number, resetsAt?: number }}
 */
export function classifyEnd({ outcome, error, supervisorAbort = false, foreign = false, limit = null }) {
  if (supervisorAbort) return { class: "transient", cause: "it was stuck with no activity", maxWakes: MAX_WAKES_PER_INCIDENT };
  if (foreign) return { class: "transient", cause: "another process took it over after a restart", maxWakes: MAX_WAKES_PER_INCIDENT };
  if (outcome === "interrupted") return { class: "transient", cause: "it was interrupted (a restart, a crash or an eviction)", maxWakes: MAX_WAKES_UNCAUSED_INTERRUPT };
  const type = errorType(error);
  const name = asText(error?.name);
  const status = errorStatus(error);
  const message = errorMessage(error);
  if (limit?.limited && Number.isFinite(limit.resetsAt)) return { class: "limit", cause: `the ${limit.label ?? "model"} plan is at its limit`, maxWakes: MAX_WAKES_PER_INCIDENT, resetsAt: limit.resetsAt };
  if (type === "provider.quota") return { class: "other", cause: `the plan is at its limit and no reset time is known (${message})`, maxWakes: 0 };
  if (type === "provider.auth" || name === "ProviderAuthError") return { class: "other", cause: `the provider refused the sign-in (${message})`, maxWakes: 0 };
  if (name === "ContextOverflowError" || type === "context.length") return { class: "other", cause: "the conversation no longer fits the model's context", maxWakes: 0 };
  if (type === "provider.no-route") return { class: "transient", cause: `the model was unreachable (${message || "no route"})`, maxWakes: MAX_WAKES_PER_INCIDENT };
  if (status !== null && (status >= 500 || status === 408 || status === 429)) return { class: "transient", cause: `the provider failed (HTTP ${status})`, maxWakes: MAX_WAKES_PER_INCIDENT };
  if (TRANSIENT_TEXT.test(message)) return { class: "transient", cause: `a network or provider error (${message.slice(0, 80)})`, maxWakes: MAX_WAKES_PER_INCIDENT };
  return { class: "other", cause: message ? `it failed: ${message.slice(0, 120)}` : "it failed for a reason the box does not recognise", maxWakes: 0 };
}

const clip = (s, n = 60) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
const listOf = (titles) => {
  const t = titles.filter(Boolean).map((x) => clip(String(x)));
  return t.length ? ` (${t.slice(0, 3).join(", ")}${t.length > 3 ? `, +${t.length - 3} more` : ""})` : "";
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * What is waiting for a chat, as the words of the wake and as one log token. Null when nothing is: that is "no work in flight".
 * @param {{ running?: string[], queued?: string[], results?: string[], answers?: string[], schedules?: number, items?: number }} w  from the box's stores
 * @param {{ posts?: number, answers?: number, cut?: boolean }} [extra]  what the supervisor saw itself: posts and answers that arrived, a turn cut mid-step
 * @returns {{ text: string, log: string }|null}
 */
export function describePending(w, { posts = 0, answers: answersSeen = 0, cut = false } = {}) {
  if (w?.asking) return null; // a question of the chat is the user's to answer
  const f = [];
  const l = [];
  const add = (n, text, key) => {
    if (n > 0) {
      f.push(text);
      l.push(`${key}=${n}`);
    }
  };
  const results = w?.results ?? [];
  const answers = w?.answers ?? [];
  const running = w?.running ?? [];
  const queued = w?.queued ?? [];
  add(results.length, `${plural(results.length, "result")}${listOf(results)}`, "results");
  add(answers.length + answersSeen, `${plural(answers.length + answersSeen, "answer")}${listOf(answers)}`, "answers");
  add(posts, plural(posts, "tracker post"), "posts");
  add(running.length, `${plural(running.length, "task")} still running${listOf(running)}`, "running");
  add(queued.length, `${plural(queued.length, "task")} queued${listOf(queued)}`, "queued");
  const lines = w?.lines ?? [];
  add(lines.length, `the unfinished line of this side chat${listOf(lines)}`, "lines");
  add(w?.schedules ?? 0, plural(w?.schedules ?? 0, "scheduled check-in"), "schedules");
  add(w?.items ?? 0, `${plural(w?.items ?? 0, "tracker item")} on a step for you`, "items");
  if (cut) {
    f.push("a turn cut mid-step");
    l.push("cut=1");
  }
  return f.length ? { text: f.join(", "), log: l.join(",") } : null;
}

/** The wake: today's "Keep going" plus what stopped and what is pending. */
export const wakeText = ({ cause, pending, atLimit = false, cut = false }) =>
  `Keep going. The last turn stopped (${cause})${atLimit ? "; the limit has been reset" : ""}. Waiting for you: ${pending.text}.${cut ? ` ${BEFORE_RUNNING_AGAIN}` : ""}`;

const isAbort = (error) => error?.name === "MessageAbortedError";

/**
 * @param {object} deps
 * @param {(sessionId: string) => Promise<{ kind: "project"|"manta", project?: string|null }|null>} deps.isSupervised  is this a chat Manta leads (null: no)
 * @param {(sessionId: string) => Promise<{ outcome: "succeeded"|"failed"|"interrupted", error?: object, at: number, succeededAt: number|null }|null>} [deps.readLastEnd]
 *        the session's newest turn end, from the store (boot, a foreign resume): no transcript is read
 * @param {(sessionId: string, ctx: { kind: string, project: string|null, since: number }) => Promise<{ running?: string[], queued?: string[], results?: string[], answers?: string[], schedules?: number, items?: number }>} deps.pendingWork
 * @param {(args: { sessionId: string, text: string }) => Promise<any>} deps.deliver  the shared prompt-delivery engine; a wake carries NO model
 * @param {(sessionId: string, error: object|undefined) => ({ limited: true, label?: string, resetsAt: number }|null)} [deps.limitFor]  the chat's own plan, when this error is a plan limit
 * @param {(sessionId: string) => "replaced"|"in-flight"|null} [deps.handoffOf]  from the handoff engine: the chat has a successor, or its handoff is in flight
 * @param {(sessionId: string) => boolean} [deps.isResumeArmed]  the user armed the usage-resume engine for this chat: it wakes it at the reset
 * @param {() => Promise<string|null>} [deps.mantaConversation]  the user's own Manta conversation
 * @param {(a: { title?: string, message: string }) => any} [deps.notify]
 * @param {(sessionId: string) => Promise<any>} [deps.abortSession]
 * @param {(sessionId: string) => number|undefined} [deps.boxAbortedAt]  when the box last interrupted the session on its own (opencode.mjs)
 * @param {(sessionId: string) => Promise<boolean>} [deps.isRunningNow]  opencode itself says the session is running
 * @param {(sessionId: string) => boolean} [deps.isDelivering]  a prompt is queued for the session or being sent to it (promptDelivery.mjs)
 * @param {{ load: () => { stops: Record<string, number>, chats: Record<string, object> }, save: (state: object) => Promise<any> }|null} [deps.store]
 *        the durable file (chatSupervisorStore.mjs): the user's Stops and each chat's wake times and escalated end survive a restart
 * @param {() => Promise<string[]>} [deps.candidates]  chats that have work (jobs, check-ins, tracker items) to look at without having seen them end
 * @param {() => number} [deps.now]
 * @param {(fn: Function, ms: number) => any} [deps.setTimeoutFn]
 * @param {(t: any) => void} [deps.clearTimeoutFn]
 * @param {(line: string) => void} [deps.log]
 * @param {(...a: any[]) => void} [deps.warn]
 */
export function createChatSupervisor({
  isSupervised,
  readLastEnd = async () => null,
  pendingWork,
  deliver,
  limitFor = () => null,
  isResumeArmed = () => false,
  handoffOf = () => null,
  mantaConversation = async () => null,
  notify = () => {},
  abortSession = async () => {},
  boxAbortedAt = () => undefined,
  isRunningNow = async () => false,
  isDelivering = () => false,
  candidates = async () => [],
  store = null,
  now = () => Date.now(),
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn = (t) => clearTimeout(t),
  log = (l) => console.log(l),
  warn = (...a) => console.warn(...a),
  /** Asked before each periodic sweep; true skips that tick (opencode's main pool has a queue: ocBackoff.mjs). */
  skipTick = null,
} = {}) {
  /** sessionId → what is running now: when it started, the last event, the tools running, the activity of the turn (a session of any kind). */
  const live = new Map();
  /** sessionId → the error of the turn that is ending (its idle follows). */
  const errors = new Map();
  /** sessionId → { kind, project, end, succeededAt, arrivals, incident, wakeTimes, foreignAt } for chats the box has a reason to watch. */
  const chats = new Map();
  const stops = new Map(); // sessionId → when the user pressed Stop (durable)
  /** sessionId → { wakes: [times], budgetReportedAt?, incident?: { endAt, wakes, escalated } }: what outlives a restart (durable); the live `chats` map is rebuilt from it. */
  const kept = new Map();
  const supAborts = new Map(); // sessionId → when this box cut a stuck turn
  const foreign = new Map(); // sessionId → when a foreign resume was seen
  const unsupervised = new Map(); // sessionId → until when "not a chat Manta leads" holds
  /** sessionId → posts and answers that reached the chat since its last normal turn (they are in its queue, unprocessed until a turn completes). */
  const arrivals = new Map();
  let boxNextSlot = 0;
  let seq = 0;
  let sweepN = 0;
  let lastAdoptAt = 0;
  let lastDayLineAt = now();
  let counts = { wakes: 0, escalations: 0, abortStuck: 0, foreignResume: 0 };
  const recentEscalations = []; // { at, cls }
  let groupedAt = -Infinity;
  let sweeping = false;
  const chains = new Map(); // sessionId → promise: one evaluation at a time per chat

  // ---- the durable file ----
  try {
    const saved = store?.load();
    for (const [sid, at] of Object.entries(saved?.stops ?? {})) stops.set(sid, at);
    for (const [sid, c] of Object.entries(saved?.chats ?? {})) kept.set(sid, c);
  } catch (e) {
    warn("[supervise] couldn't read the supervisor's file; starting with none:", e?.message ?? e);
  }
  let saving = Promise.resolve();
  let lastSaveWarnAt = -Infinity;
  /** Write the durable state now (one write at a time, the newest state wins). Never rejects: a failed write is said, and the next change writes again. */
  function persist() {
    if (!store) return Promise.resolve();
    saving = saving.then(async () => {
      const state = { stops: Object.fromEntries(stops), chats: Object.fromEntries(kept) };
      try {
        await store.save(state);
      } catch (e) {
        if (now() - lastSaveWarnAt > 10 * MIN) {
          lastSaveWarnAt = now();
          warn("[supervise] couldn't save the supervisor's file (a Stop or a budget may be forgotten by a restart):", e?.message ?? e);
        }
      }
    });
    return saving;
  }
  const keptOf = (sid) => {
    let k = kept.get(sid);
    if (!k) {
      k = { wakes: [] };
      kept.set(sid, k);
    }
    return k;
  };
  /** The user's Stop covers an end that happened up to a minute after it (the abort's own end) and any end before it (a chat that was down when they stopped it). */
  const wasStopped = (sid, at) => {
    const t = stops.get(sid);
    return t !== undefined && at <= t + USER_STOP_WINDOW_MS;
  };

  function prune() {
    const t = now();
    let dirty = false;
    for (const [k, v] of stops) if (t - v > STOP_KEEP_MS) { stops.delete(k); dirty = true; }
    while (stops.size > MAX_STOPS) { stops.delete(stops.keys().next().value); dirty = true; }
    for (const [k, v] of kept) {
      const wakes = v.wakes.filter((x) => t - x < DAY);
      const incidentAt = v.incident?.endAt ?? -Infinity;
      if (wakes.length !== v.wakes.length) { v.wakes = wakes; dirty = true; }
      if (!wakes.length && t - incidentAt > STATE_KEEP_MS && t - (v.budgetReportedAt ?? -Infinity) > STATE_KEEP_MS) { kept.delete(k); dirty = true; }
    }
    if (dirty) void persist();
    for (const [k, v] of supAborts) if (t - v > 10 * MIN) supAborts.delete(k);
    for (const [k, v] of foreign) if (t - v > FOREIGN_WINDOW_MS) foreign.delete(k);
    for (const [k, v] of unsupervised) if (v <= t) unsupervised.delete(k);
    // a chat whose abnormal end is older than the adoption window is history (a plan-limit wait whose reset is still ahead is not: its wake is armed for it)
    for (const [k, c] of chats) {
      const e = c.end;
      if (e && e.outcome !== "succeeded" && t - e.at > ADOPT_MAX_AGE_MS && !(e.class === "limit" && e.resetsAt > t)) {
        closeIncident(c);
        chats.delete(k);
      }
    }
    if (chats.size > MAX_CHATS) {
      for (const [k, c] of chats) {
        if (chats.size <= MAX_CHATS) break;
        if (!c.incident) chats.delete(k);
      }
    }
  }

  async function supervisedKind(sid) {
    if ((unsupervised.get(sid) ?? 0) > now()) return null;
    let k;
    try {
      k = await isSupervised(sid);
    } catch (e) {
      warn(`[supervise] couldn't tell whether ${sid} is a chat Manta leads:`, e?.message ?? e);
      return null; // never guess: it is asked again at the next end
    }
    if (!k) unsupervised.set(sid, now() + 10 * MIN);
    return k;
  }

  function chatOf(sid, kind) {
    let c = chats.get(sid);
    if (!c) {
      c = { sid, kind: kind.kind, project: kind.project ?? null, end: null, succeededAt: null, incident: null, wakeTimes: [...(kept.get(sid)?.wakes ?? [])], budgetReportedAt: kept.get(sid)?.budgetReportedAt };
      chats.set(sid, c);
    } else {
      c.kind = kind.kind;
      c.project = kind.project ?? null;
    }
    return c;
  }

  function closeIncident(c) {
    if (c.incident?.timer) clearTimeoutFn(c.incident.timer);
    c.incident = null;
  }

  /** A normal turn ended (or the user wrote): the chat is back, so its incident record is over. Its wake times stay: they are the hourly and daily budgets. */
  function clearKeptIncident(sid) {
    const k = kept.get(sid);
    if (k?.incident) {
      delete k.incident;
      void persist();
    }
  }

  /** Remember this incident (the end it is about, the wakes it has used, whether the user was told) across a restart. */
  function keepIncident(c) {
    const inc = c.incident;
    if (!inc || !c.end) return;
    const k = keptOf(c.sid);
    k.incident = { endAt: c.end.at, wakes: inc.wakes, escalated: inc.escalated === true };
    k.wakes = [...c.wakeTimes];
    if (c.budgetReportedAt !== undefined) k.budgetReportedAt = c.budgetReportedAt;
    void persist();
  }

  /**
   * The chat was handed off, or is being: nothing may be done for it now. Asked again right before every action, because a handoff can start or commit
   * in between. A retired chat is forgotten; one in flight only has its wake disarmed, so the sweep supervises it again if the handoff fails.
   */
  function standDown(c) {
    const handoff = handoffOf(c.sid);
    if (!handoff) return false;
    if (handoff === "replaced") {
      closeIncident(c);
      chats.delete(c.sid);
      arrivals.delete(c.sid);
      clearKeptIncident(c.sid);
    } else if (c.incident) {
      if (c.incident.timer) clearTimeoutFn(c.incident.timer);
      c.incident.timer = null;
      c.incident.dueEnd = null;
    }
    return true;
  }

  /** A turn of a chat ended. `at` is when. Abnormal ends are judged; a normal end closes the chat's incident. */
  async function ended(sid, { outcome, error, at, cut, fromStore = false }) {
    if (outcome === "succeeded") {
      arrivals.delete(sid); // a normal turn processed what was queued
      clearKeptIncident(sid);
      const c = chats.get(sid);
      if (c) {
        c.end = { outcome, at, seq: ++seq };
        c.succeededAt = at;
        closeIncident(c);
      }
      return;
    }
    const kind = await supervisedKind(sid);
    if (!kind) return;
    const c = chatOf(sid, kind);
    const sup = supAborts.get(sid);
    const supervisorAbort = sup !== undefined && at - sup <= OWN_ABORT_WINDOW_MS && outcome === "interrupted";
    // opencode says an interrupt was asked for, and not by this box: somebody pressed Stop (or declined what the turn asked) past the box's button
    const own = boxAbortedAt(sid);
    if (outcome === "interrupted" && error?.data?.reason === "user" && !supervisorAbort && !(own !== undefined && at - own <= OWN_ABORT_WINDOW_MS) && !wasStopped(sid, at)) {
      void recordStop(sid, "opencode");
    }
    const f = foreign.get(sid);
    const isForeign = f !== undefined && at >= f - FOREIGN_WINDOW_MS && at <= f + FOREIGN_WINDOW_MS;
    const verdict = classifyEnd({ outcome, error, supervisorAbort, foreign: isForeign, limit: null });
    if (c.incident?.timer) clearTimeoutFn(c.incident.timer);
    if (c.incident) c.incident.timer = null;
    c.end = { outcome, error, at, cut, fromStore, seq: ++seq, byUser: wasStopped(sid, at), ...verdict };
    await evaluate(c, "end");
  }

  function safeLimit(sid, error) {
    try {
      return limitFor(sid, error) ?? null;
    } catch (e) {
      warn("[supervise] reading the plan limit failed:", e?.message ?? e);
      return null;
    }
  }

  const exclusive = (sid, fn) => {
    const run = (chains.get(sid) ?? Promise.resolve()).then(fn, fn).catch((e) => warn(`[supervise] ${sid}:`, e?.message ?? e));
    chains.set(sid, run);
    run.finally(() => {
      if (chains.get(sid) === run) chains.delete(sid);
    });
    return run;
  };

  const evaluate = (c, why) => exclusive(c.sid, () => evaluateNow(c, why));

  async function readPending(c) {
    const since = c.succeededAt ?? (c.end?.at ?? now()) - 24 * HOUR;
    const w = await pendingWork(c.sid, { kind: c.kind, project: c.project, since });
    const seen = arrivals.get(c.sid) ?? [];
    return describePending(w, { posts: seen.filter((a) => a.kind === "post").length, answers: seen.filter((a) => a.kind === "answer").length, cut: c.end?.cut === true });
  }

  async function evaluateNow(c, why) {
    const end = c.end;
    if (!end || end.outcome === "succeeded") return;
    if (live.has(c.sid)) return; // it is running: its end will say
    if (standDown(c)) return;
    if (end.byUser) {
      if (c.incident) closeIncident(c);
      return; // the user's Stop is never overridden
    }
    if (c.incident?.escalated) return; // once per incident, then nothing more
    const rec = kept.get(c.sid)?.incident;
    if (!c.incident && rec?.escalated && end.at <= rec.endAt + SAME_END_MS) {
      // the user was told about this very end before a restart: no new wakes, no second report
      c.incident = { startedAt: now(), wakes: rec.wakes, escalated: true, timer: null, dueEnd: null };
      return;
    }
    if (c.incident?.timer && c.incident.dueEnd === end.seq) return; // already armed for this end
    let pending;
    try {
      pending = await readPending(c);
    } catch (e) {
      warn(`[supervise] couldn't read what is pending for ${c.sid}:`, e?.message ?? e);
      return; // asked again at the next sweep: never act on a read that failed
    }
    if (!pending) {
      if (c.incident) closeIncident(c);
      return; // no work in flight: left alone, whatever its last turn did
    }
    if (c.end !== end || live.has(c.sid)) return; // something happened while reading
    // The plan limit is read HERE, not at the end: the usage-stop engine notes the refusal (and its reset time) a few awaits after the same event.
    if (end.class === "other" && end.outcome === "failed" && !end.limitRead) {
      end.limitRead = true;
      const l = safeLimit(c.sid, end.error);
      if (l && Number.isFinite(l.resetsAt)) Object.assign(end, classifyEnd({ outcome: "failed", error: end.error, limit: l }));
    }
    // an incident a restart interrupted goes on with the wakes it had used (an escalated one that a newer end follows starts over)
    c.incident ??= { startedAt: now(), wakes: rec && !rec.escalated ? rec.wakes : 0, escalated: false, timer: null, dueEnd: null };
    const inc = c.incident;
    // A wake that is queued, being sent, or running but not seen yet has not failed: nothing is decided until it has.
    if (inc.wakes > 0 && (await underway(c.sid))) return;
    if (c.end !== end || c.incident !== inc || live.has(c.sid)) return; // something happened while asking
    if (end.class === "other") return escalate(c, end.cause, pending, "unrecoverable");
    const attempt = inc.wakes + 1;
    const max = end.maxWakes;
    if (attempt > max) return escalate(c, `${end.cause}; ${inc.wakes === 0 ? "no wake is allowed for it" : `${plural(inc.wakes, "wake")} did not bring it back`}`, pending, "retries-exhausted");
    if (!budgetOk(c)) return budgetSpent(c, pending);
    if (end.class === "limit" && isResumeArmed(c.sid)) return; // the user armed the usage-resume engine: it wakes this chat at the reset
    const lastWake = c.wakeTimes.length ? c.wakeTimes[c.wakeTimes.length - 1] : -Infinity;
    const base = end.class === "limit" ? end.resetsAt : end.at + WAKE_DELAYS_MS[Math.min(attempt, WAKE_DELAYS_MS.length) - 1];
    const due = Math.max(base, lastWake + MIN_GAP_MS);
    inc.dueEnd = end.seq;
    inc.dueAt = due;
    const seqNow = end.seq;
    inc.timer = setTimeoutFn(() => void fire(c.sid, seqNow), Math.max(0, due - now()));
    inc.timer?.unref?.();
  }

  async function underway(sid) {
    if (isDelivering(sid)) return true;
    try {
      return await isRunningNow(sid);
    } catch (e) {
      warn(`[supervise] couldn't ask whether ${sid} runs:`, e?.message ?? e);
      return true; // asked again at the next sweep: a chat is never reported on a guess
    }
  }

  /** The chat's hourly or daily wake budget is spent: the user hears of it once an hour at most, however often the chat flaps. */
  function budgetSpent(c, pending) {
    const t = now();
    if (t - (c.budgetReportedAt ?? -Infinity) < HOUR) {
      c.incident.escalated = true;
      keepIncident(c);
      return;
    }
    c.budgetReportedAt = t;
    return escalate(c, `${c.end.cause}; the wake budget of this chat is spent`, pending, "budget");
  }

  function budgetOk(c) {
    const t = now();
    c.wakeTimes = c.wakeTimes.filter((x) => t - x < DAY);
    return c.wakeTimes.length < MAX_WAKES_PER_DAY && c.wakeTimes.filter((x) => t - x < HOUR).length < MAX_WAKES_PER_HOUR;
  }

  /** The timer of an incident went off. Everything is read again: the chat may have moved on by itself. */
  function fire(sid, forSeq) {
    return exclusive(sid, async () => {
      const c = chats.get(sid);
      const inc = c?.incident;
      if (!c || !inc || c.end?.seq !== forSeq || inc.escalated) return;
      inc.timer = null;
      inc.dueEnd = null;
      if (live.has(sid) || c.end.byUser || standDown(c)) return;
      try {
        if (await isRunningNow(sid)) return; // opencode says it runs (the box missed its start): its end will say
      } catch (e) {
        warn(`[supervise] couldn't ask whether ${sid} runs:`, e?.message ?? e);
        return;
      }
      try {
        const last = await readLastEnd(sid);
        if (last && last.at > c.end.at + 1_000 && last.outcome === "succeeded") {
          // a turn completed since (the box missed its events, e.g. across a reconnect): the chat is back
          c.end = { outcome: "succeeded", at: last.at, seq: ++seq };
          c.succeededAt = last.at;
          arrivals.delete(sid);
          closeIncident(c);
          clearKeptIncident(sid);
          return;
        }
      } catch (e) {
        warn(`[supervise] couldn't read the last turn of ${sid}:`, e?.message ?? e);
        return; // the sweep arms it again
      }
      if (c.end.class === "limit") {
        const l = safeLimit(sid, c.end.error);
        if (l && l.resetsAt > now() + 1_000) {
          c.end.resetsAt = l.resetsAt; // the wall moved: wait for the new reset
          return evaluateNow(c, "limit-moved");
        }
      }
      let pending;
      try {
        pending = await readPending(c);
      } catch (e) {
        warn(`[supervise] couldn't read what is pending for ${sid}:`, e?.message ?? e);
        return;
      }
      if (!pending) {
        closeIncident(c);
        return;
      }
      if (c.end?.seq !== forSeq || live.has(sid)) return;
      if (!budgetOk(c)) return budgetSpent(c, pending);
      // one wake a second box-wide (staggered, like usage resume)
      const slot = Math.max(now(), boxNextSlot);
      boxNextSlot = slot + BOX_GAP_MS;
      const go = () => send(c, forSeq, pending);
      if (slot > now()) {
        inc.timer = setTimeoutFn(() => void exclusive(sid, go), slot - now());
        inc.timer?.unref?.();
        inc.dueEnd = forSeq;
        return;
      }
      return go();
    });
  }

  async function send(c, forSeq, pending) {
    const inc = c.incident;
    if (!inc || c.end?.seq !== forSeq || live.has(c.sid) || c.end.byUser || inc.escalated || standDown(c)) return;
    inc.timer = null;
    inc.dueEnd = null;
    inc.wakes += 1;
    c.wakeTimes.push(now());
    keepIncident(c); // the wake counts against the budgets even if the box dies right after sending it
    counts.wakes += 1;
    const end = c.end;
    log(`[supervise] wake session=${c.sid} class=${end.class} attempt=${inc.wakes}/${end.maxWakes} pending=${pending.log}`);
    try {
      await deliver({ sessionId: c.sid, text: wakeText({ cause: end.cause, pending, atLimit: end.class === "limit", cut: end.cut === true }) });
    } catch (e) {
      warn(`[supervise] the wake of ${c.sid} could not be sent:`, e?.message ?? e); // it counted; the next sweep tries the next attempt
    }
  }

  /** Report once, to the user's own Manta conversation (through notify for that conversation itself, and for one box-wide outage). */
  async function escalate(c, reason, pending, cls) {
    const inc = c.incident;
    if (!inc || inc.escalated) return;
    let manta = null;
    let mantaError = null;
    try {
      manta = c.kind === "manta" ? null : await mantaConversation();
    } catch (e) {
      mantaError = e ?? new Error("the Manta conversation couldn't be read");
    }
    if (standDown(c)) return;
    inc.escalated = true;
    keepIncident(c); // written BEFORE the report goes out: a restart in between must not send it twice
    if (inc.timer) clearTimeoutFn(inc.timer);
    inc.timer = null;
    counts.escalations += 1;
    const t = now();
    const key = c.end?.class === "other" ? c.end.cause.replace(/\(.*$/, "").trim() : cls;
    while (recentEscalations.length && t - recentEscalations[0].at > GROUP_WINDOW_MS) recentEscalations.shift();
    recentEscalations.push({ at: t, key });
    const burst = recentEscalations.filter((e) => e.key === key).length;
    const text = `A chat I was supervising stopped and I couldn't bring it back${c.project ? ` (project ${c.project})` : ""}: session ${c.sid}. ${reason.charAt(0).toUpperCase()}${reason.slice(1)}. Still waiting: ${pending.text}. It stopped ${Math.max(0, Math.round((t - (c.end?.at ?? t)) / MIN))} min ago.`;
    let to = "notify";
    try {
      if (mantaError) throw mantaError;
      if (burst >= GROUP_AFTER) {
        if (t - groupedAt > GROUP_QUIET_MS) {
          groupedAt = t;
          notify({ title: "Several chats stopped the same way", message: `${burst} chats stopped for the same reason (${reason}). Look at the box: this is probably one outage, not ${burst} separate problems.` });
        }
      } else if (manta) {
        to = manta;
        await deliver({ sessionId: manta, text });
      } else {
        notify({ title: c.kind === "manta" ? "Your Manta conversation stopped" : "A chat stopped and couldn't be revived", message: text });
      }
    } catch (e) {
      warn(`[supervise] the report of ${c.sid} could not be sent:`, e?.message ?? e);
    }
    log(`[supervise] escalate session=${c.sid} to=${to} reason=${cls}`);
  }

  // ---- events ----

  /** A lifecycle event of the opencode stream (the shape promptDelivery.observeEvent reads). Cheap; never throws. */
  function observeEvent(evt) {
    try {
      if (evt?.type === "session.deleted") {
        const sid = evt.properties?.sessionID;
        if (typeof sid === "string") forget(sid);
        return;
      }
      const sid = evt?.properties?.sessionID;
      if (typeof sid !== "string" || !sid) return;
      const l = live.get(sid);
      if (l) l.lastEventAt = now();
      switch (evt.type) {
        case "session.status": {
          const t = evt.properties?.status?.type;
          if (t === "busy" || t === "retry") {
            if (!l) live.set(sid, { startedAt: now(), lastEventAt: now(), tools: new Set(), activity: 0, toolsKnown: t === "busy" });
          } else if (t === "idle") finalize(sid);
          return;
        }
        case "message.part.updated": {
          const p = evt.properties?.part;
          if (p?.type !== "tool" || !l) return;
          l.activity += 1;
          const status = p.state?.status;
          const id = String(p.callID ?? p.id ?? "");
          if (status === "completed" || status === "error") l.tools.delete(id);
          else l.tools.add(id);
          return;
        }
        case "session.next.step.ended":
          if (l) l.activity += 1;
          return;
        case "session.error":
          errors.set(sid, { error: evt.properties?.error, at: now() });
          return;
        case "session.idle":
          finalize(sid);
          return;
        default:
      }
    } catch (e) {
      warn("[supervise] observeEvent failed:", e?.message ?? e);
    }
  }

  function finalize(sid) {
    const l = live.get(sid);
    const pe = errors.get(sid);
    if (!l && !pe) return; // a repeated idle signal of a turn already ended
    live.delete(sid);
    errors.delete(sid);
    const outcome = pe ? (isAbort(pe.error) ? "interrupted" : "failed") : "succeeded";
    const cut = !!l && (l.activity > 0 || l.tools.size > 0);
    void ended(sid, { outcome, error: pe?.error, at: now(), cut }).catch((e) => warn(`[supervise] ${sid}:`, e?.message ?? e));
  }

  function forget(sid) {
    live.delete(sid);
    errors.delete(sid);
    arrivals.delete(sid);
    const c = chats.get(sid);
    if (c) closeIncident(c);
    chats.delete(sid);
    const hadStop = stops.delete(sid);
    const hadKept = kept.delete(sid);
    if (hadStop || hadKept) void persist(); // the session is gone: so are its Stop and its budgets
  }

  // ---- signals from the rest of the box ----

  /** Put a Stop on record, and say so: the file forgets it at the user's next message, so the log is what tells later who stopped a chat. */
  function recordStop(sid, from) {
    stops.delete(sid); // (re-inserted last, so the size cap drops the oldest Stop first)
    stops.set(sid, now());
    log(`[supervise] stop session=${sid} from=${from}`);
    return persist();
  }

  /** The user pressed Stop in this chat: recorded BEFORE the abort is sent, so the end that follows is known to be theirs. */
  function noteUserStop(sid) {
    if (typeof sid !== "string" || !sid) return Promise.resolve();
    const saved = recordStop(sid, "button");
    const c = chats.get(sid);
    if (c) {
      if (c.end && c.end.outcome !== "succeeded") c.end.byUser = true; // a Stop on a chat that is down is still the user's word
      closeIncident(c); // nothing is woken until the user writes again
    }
    return saved; // durable before the caller sends the interrupt: a restart in between still knows the Stop is the user's
  }

  /** The user wrote in this chat: a stop is over, an incident is theirs now. */
  function noteUserPrompt(sid) {
    if (typeof sid !== "string" || !sid) return;
    const hadStop = stops.delete(sid);
    arrivals.delete(sid);
    const hadIncident = kept.get(sid)?.incident !== undefined;
    if (hadIncident) delete kept.get(sid).incident;
    if (hadStop || hadIncident) void persist();
    const c = chats.get(sid);
    if (c) {
      closeIncident(c);
      c.end = null;
    }
  }

  /**
   * One message the box has for an idle chat after a restart (the commands it lost: killedCommandNotices.mjs). It is a wake like any other: never
   * over the user's Stop or to a handed-off chat, counted against the chat's budgets, spaced like the others, and it stands for the wake an
   * incident had armed. `send` answers false when OpenCode already holds the message (nothing is counted).
   * @returns {Promise<"sent"|"no"|"later"|undefined>} "later" or undefined (something couldn't be read or sent): ask again
   */
  function tell(sid, send) {
    return exclusive(sid, async () => {
      if (stops.has(sid)) return "no";
      const kind = await supervisedKind(sid);
      if (!kind) return "no";
      const handoff = handoffOf(sid);
      if (handoff) return handoff === "replaced" ? "no" : "later";
      if (live.has(sid)) return "no"; // already working
      const c = chatOf(sid, kind);
      if (c.incident?.escalated || kept.get(sid)?.incident?.escalated) return "no"; // the user was told this chat couldn't be brought back
      if (!budgetOk(c) || now() - (c.wakeTimes.at(-1) ?? -Infinity) < MIN_GAP_MS) return "later";
      const slot = Math.max(now(), boxNextSlot);
      boxNextSlot = slot + BOX_GAP_MS;
      if (slot > now()) await new Promise((resolve) => setTimeoutFn(resolve, slot - now()));
      if (stops.has(sid) || live.has(sid) || handoffOf(sid)) return "later";
      if (!(await send())) return "no";
      c.wakeTimes.push(now());
      counts.wakes += 1;
      log(`[supervise] wake session=${sid} class=killed-commands`);
      // the chat has its turn now: the end the box was about to wake it for is answered, and the next end is judged afresh
      closeIncident(c);
      c.end = null;
      const k = keptOf(sid);
      delete k.incident;
      k.wakes = [...c.wakeTimes];
      void persist();
      return "sent";
    });
  }

  /** The box saw a restart notice in a session while its own serve did not restart (foreignResume.mjs): a wake event and an incident. */
  function noteForeignResume(sid) {
    if (typeof sid !== "string" || !sid) return Promise.resolve();
    counts.foreignResume += 1;
    foreign.set(sid, now());
    return refreshFromStore(sid, "foreign-resume");
  }

  /** A result, a post or an answer reached this chat. A chat whose last turn ended abnormally is looked at; any other is left to the delivery. */
  function noteArrival(sid, kind = "post") {
    if (kind === "post" || kind === "answer") {
      const list = arrivals.get(sid) ?? [];
      list.push({ kind, at: now() });
      arrivals.set(sid, list.slice(-50));
      while (arrivals.size > 300) arrivals.delete(arrivals.keys().next().value);
    }
    const c = chats.get(sid);
    if (!c || !c.end || c.end.outcome === "succeeded") return Promise.resolve();
    return evaluate(c, "arrival");
  }

  /** Read the newest turn end from the store and judge it when it is one the box hasn't seen. */
  async function refreshFromStore(sid, why) {
    let last;
    try {
      last = await readLastEnd(sid);
    } catch (e) {
      warn(`[supervise] couldn't read the last turn of ${sid}:`, e?.message ?? e);
      return;
    }
    if (!last) return;
    const c = chats.get(sid);
    // One broken turn is one end however it is read: the store's time for it (the reply's end, then the idle record) differs from the event's.
    const sameBrokenTurn = !!c?.end && c.end.outcome !== "succeeded" && last.outcome !== "succeeded" && last.at - c.end.at <= SAME_END_MS;
    if (c?.end && (last.at <= c.end.at || sameBrokenTurn)) {
      // nothing newer; a foreign resume may still explain the end the box already has
      if (why === "foreign-resume" && c.end.outcome !== "succeeded" && !c.end.byUser) {
        const f = foreign.get(sid);
        if (f !== undefined && c.end.class !== "transient") {
          c.end = { ...c.end, ...classifyEnd({ outcome: c.end.outcome, error: c.end.error, foreign: true }) };
          if (c.incident) closeIncident(c);
          await evaluate(c, why);
        }
      }
      return;
    }
    if (live.has(sid) || now() - last.at > ADOPT_MAX_AGE_MS) return;
    if (last.succeededAt && c) c.succeededAt = Math.max(c.succeededAt ?? 0, last.succeededAt);
    if (last.outcome === "succeeded") {
      clearKeptIncident(sid);
      if (c) {
        c.end = { outcome: "succeeded", at: last.at, seq: ++seq };
        c.succeededAt = last.at;
        closeIncident(c);
      }
      return;
    }
    const kind = await supervisedKind(sid);
    if (!kind) return;
    const chat = chatOf(sid, kind);
    if (last.succeededAt) chat.succeededAt = Math.max(chat.succeededAt ?? 0, last.succeededAt);
    await ended(sid, { outcome: last.outcome, error: last.error, at: last.at, cut: last.outcome === "interrupted", fromStore: true });
  }

  // ---- the sweep ----

  async function abortStuck() {
    const t = now();
    for (const [sid, l] of [...live]) {
      if (!l.toolsKnown || l.tools.size > 0 || t - l.lastEventAt < STUCK_AFTER_MS) continue;
      const kind = await supervisedKind(sid);
      if (!kind || handoffOf(sid)) continue;
      let running = true;
      try {
        running = await isRunningNow(sid);
      } catch {
        continue; // couldn't ask: leave it alone
      }
      const cur = live.get(sid);
      if (!running || !cur || now() - cur.lastEventAt < STUCK_AFTER_MS) continue;
      supAborts.set(sid, now());
      counts.abortStuck += 1;
      log(`[supervise] abort-stuck session=${sid} idle=${Math.round((now() - cur.lastEventAt) / MIN)}`);
      try {
        await abortSession(sid);
      } catch (e) {
        warn(`[supervise] aborting the stuck turn of ${sid} failed:`, e?.message ?? e);
        supAborts.delete(sid);
      }
    }
  }

  /** Look at the chats the box has work for but never saw end (boot, a reconnect, every ADOPT_EVERY_MS): their last end is read from the store. */
  async function adopt() {
    lastAdoptAt = now();
    let ids = [];
    try {
      ids = (await candidates()) ?? [];
    } catch (e) {
      warn("[supervise] listing the chats to look at failed:", e?.message ?? e);
      return;
    }
    for (const sid of [...new Set(ids)].slice(0, 50)) {
      if (live.has(sid)) continue;
      await refreshFromStore(sid, "adopt");
    }
  }

  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      sweepN += 1;
      prune();
      await abortStuck();
      for (const c of [...chats.values()]) {
        if (c.end && c.end.outcome !== "succeeded" && !c.end.byUser) await evaluate(c, "sweep");
      }
      for (const [sid, at] of [...foreign]) {
        const c = chats.get(sid);
        if (!c?.end || c.end.at < at) await refreshFromStore(sid, "foreign-resume");
      }
      if (now() - lastAdoptAt >= ADOPT_EVERY_MS) await adopt();
      if (now() - lastDayLineAt >= DAY) {
        log(`[supervise] day wakes=${counts.wakes} escalations=${counts.escalations} abort-stuck=${counts.abortStuck} foreign-resume=${counts.foreignResume}`);
        counts = { wakes: 0, escalations: 0, abortStuck: 0, foreignResume: 0 };
        lastDayLineAt = now();
      }
    } catch (e) {
      warn("[supervise] sweep failed:", e?.message ?? e);
    } finally {
      sweeping = false;
    }
  }

  let timer = null;
  return {
    observeEvent,
    noteUserStop,
    noteUserPrompt,
    tell,
    userStopped: (sid) => stops.has(sid),
    noteForeignResume,
    noteArrival,
    /** The event stream (re)connected: what the box believes about running turns is no longer known, and the chats it has work for are looked at once. */
    noteReconnect() {
      live.clear();
      errors.clear();
      lastAdoptAt = 0;
      return adopt();
    },
    adopt,
    sweep,
    start({ everyMs = SWEEP_EVERY_MS } = {}) {
      if (timer) return;
      timer = setInterval(() => {
        if (skipTick?.()) return;
        void latency.time("poller", "chat-supervisor", () => runAsOcSource("chat-supervisor", sweep, { cap: DEFAULT_POLLER_CAP }));
      }, everyMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      for (const c of chats.values()) closeIncident(c);
    },
    /** For tests and the status of one chat. */
    snapshot(sid) {
      const c = chats.get(sid);
      return c ? { end: c.end, incident: c.incident ? { wakes: c.incident.wakes, escalated: c.incident.escalated, dueAt: c.incident.dueAt ?? null } : null, wakeTimes: [...c.wakeTimes] } : null;
    },
  };
}
