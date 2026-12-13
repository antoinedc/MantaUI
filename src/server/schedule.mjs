// Scheduled-prompt engine for the mobile server (the always-on, systemd-managed
// process on the Linux box). The remote AI calls the global opencode `schedule`
// tool (docs/opencode-tools/schedule.ts), which POSTs to manta-server's
// /api/schedule. Jobs are stored here durably and fired by a periodic tick that
// re-submits the prompt into the SAME opencode session — the scheduled work
// then streams back into the user's open ChatPanel as a new turn.
//
// The injected `sendPrompt` is wired in src/server/index.mjs to the shared
// prompt-delivery engine (src/server/promptDelivery.mjs), so a firing that
// lands while the target session is mid-turn is DEFERRED until idle rather
// than aborting the user's in-flight model turn (BET-375). This module stays
// ignorant of busy state — the single injected delivery function handles it.
//
// Server-owned (NOT duplicated in desktop main) so jobs survive Mac-app-close,
// session navigation, and box reboot. This is strictly more durable than Claude
// Code's session-scoped /loop. See docs/manta-tools-scheduler.md for the full
// design + scope cuts (no jitter / no 7-day expiry / no catch-up in v1).
//
// Shape mirrors src/server/outbox.mjs: a dependency-injected createScheduler()
// (testable without timers or live opencode) + a startSchedulePoller() wrapper
// with an inFlight guard and timer.unref().

import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { statePath } from "../shared/paths.mjs";
import { createMutex, readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { startPoller } from "./startPoller.mjs";

const STORE_PATH = statePath("schedule.json");

// ONE writer at a time for the schedule store: create, delete, the tick's own edits and a routine moving into a chat
// all read-modify-write the same file, and a tick that saved a stale "survivors" snapshot over a cancellation is how a
// deleted check came back (background receipts spec 2026-12-13 §2). Serialized in-process (one server owns the file).
const storeLock = createMutex();

// The authoritative cancellation journal (background/engine.mjs `cancelSchedule`): called INSIDE deleteJob, under the
// lock and BEFORE the job leaves the store, so a deletion is committed in the receipt journal first and projected to the
// store second. Installed by index.mjs; tests that do not care leave it unset.
let cancellationHook = null;
export function setScheduleCancellationHook(fn) {
  cancellationHook = typeof fn === "function" ? fn : null;
}

// Render a 5-field cron expression ("M H D MO *") that fires ONCE at a given
// absolute instant, interpreted in the box's LOCAL time. The DOW is "*" so the
// job fires on whatever weekday that date falls on.
//
// This conversion runs on the box — in the same timezone `cronMatches`
// interprets — which is why callers hand it an absolute instant rather than a
// pre-rendered cron: an epoch-ms instant carries no timezone, so rendering it
// here yields precisely the wall-clock moment the caller meant, no matter what
// timezone the caller was in.
//
// Pure. Watch the month off-by-one: JS getMonth() is 0-11, cron months are
// 1-12, so a December job (getMonth() === 11) must render month "12".
export function cronForInstant(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${p(date.getMinutes())} ${p(date.getHours())} ${p(date.getDate())} ${date.getMonth() + 1} *`;
}

// minute-granularity cron only needs sub-minute polling. 30s guarantees every
// minute is observed at least once; the lastFiredMinute guard makes a second
// observation within the same minute a no-op.
const POLL_MS = 30_000;

// ---------------------------------------------------------------------------
// Cron matcher — pure
// ---------------------------------------------------------------------------

// Parse one cron field ("min" 0-59, "hour" 0-23, etc.) into a Set of allowed
// integers, or null for "*" (matches anything). Supports: "*", "*/step",
// "a-b" range, single value, and comma lists composed of those. Returns
// undefined on invalid syntax so the caller can reject.
function parseField(field, min, max) {
  if (field === "*") return null; // wildcard
  const allowed = new Set();
  for (const part of field.split(",")) {
    let step = 1;
    let body = part;
    const slash = part.indexOf("/");
    if (slash !== -1) {
      body = part.slice(0, slash);
      step = Number(part.slice(slash + 1));
      if (!Number.isInteger(step) || step < 1) return undefined;
    }
    let lo;
    let hi;
    if (body === "*") {
      lo = min;
      hi = max;
    } else if (body.includes("-")) {
      const [a, b] = body.split("-");
      lo = Number(a);
      hi = Number(b);
    } else {
      lo = hi = Number(body);
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi)) return undefined;
    if (lo < min || hi > max || lo > hi) return undefined;
    for (let v = lo; v <= hi; v += step) allowed.add(v);
  }
  return allowed;
}

// Validate a 5-field cron expression. Returns { valid, error? }.
export function validateCron(expr) {
  if (typeof expr !== "string") return { valid: false, error: "cron must be a string" };
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5)
    return { valid: false, error: "cron must have exactly 5 fields (min hour dom month dow)" };
  const bounds = [
    [0, 59], // minute
    [0, 23], // hour
    [1, 31], // day-of-month
    [1, 12], // month
    [0, 7], // day-of-week (0 and 7 = Sunday)
  ];
  for (let i = 0; i < 5; i++) {
    const parsed = parseField(fields[i], bounds[i][0], bounds[i][1]);
    if (parsed === undefined)
      return { valid: false, error: `invalid cron field "${fields[i]}"` };
  }
  return { valid: true };
}

// Does `expr` fire at the given Date (interpreted in the host's LOCAL time —
// cron "0 9 * * *" means 9am wherever the box is, matching Claude Code).
// Vixie-cron semantics: when BOTH day-of-month and day-of-week are restricted
// (neither is "*"), a date matches if EITHER field matches.
export function cronMatches(expr, date) {
  const fields = String(expr).trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const min = parseField(fields[0], 0, 59);
  const hour = parseField(fields[1], 0, 23);
  const dom = parseField(fields[2], 1, 31);
  const month = parseField(fields[3], 1, 12);
  let dow = parseField(fields[4], 0, 7);
  if (min === undefined || hour === undefined || dom === undefined || month === undefined || dow === undefined)
    return false;

  // Normalize dow 7 → 0 (Sunday) for comparison against getDay() (0-6).
  if (dow && dow.has(7)) dow = new Set([...dow].map((d) => (d === 7 ? 0 : d)));

  const m = date.getMinutes();
  const h = date.getHours();
  const dmonth = date.getDate();
  const mon = date.getMonth() + 1;
  const wday = date.getDay(); // 0-6, Sun=0

  if (min && !min.has(m)) return false;
  if (hour && !hour.has(h)) return false;
  if (month && !month.has(mon)) return false;

  const domRestricted = dom !== null;
  const dowRestricted = dow !== null;
  if (domRestricted && dowRestricted) {
    // either matches
    return dom.has(dmonth) || dow.has(wday);
  }
  if (domRestricted) return dom.has(dmonth);
  if (dowRestricted) return dow.has(wday);
  return true; // both wildcard
}

// The first instant at or after `from` (minute resolution) at which `cron`
// fires, or null if there is none within `maxDays`. Pure.
//
// The day-level pre-test reuses cronMatches with the minute+hour fields
// replaced by "*", so a non-matching day costs ONE call instead of 1440.
// That keeps the worst case (a cron whose date never occurs, e.g. 31 Feb)
// at ~400 calls rather than ~576,000 — and this runs once per job creation,
// never in the tick.
export function firstCronMatchAtOrAfter(cron, from, { maxDays = 400 } = {}) {
  const fields = String(cron).trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const dayExpr = `* * ${fields[2]} ${fields[3]} ${fields[4]}`;

  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);

  for (let day = 0; day <= maxDays; day++) {
    const dayStart = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate());
    if (cronMatches(dayExpr, dayStart)) {
      // Walk the minutes of this day, starting at `cursor` on the first day.
      const probe = new Date(cursor.getTime());
      while (probe.getDate() === dayStart.getDate() && probe.getMonth() === dayStart.getMonth()) {
        if (cronMatches(cron, probe)) return probe;
        probe.setMinutes(probe.getMinutes() + 1);
      }
    }
    // Advance to the start of the next day.
    cursor.setFullYear(dayStart.getFullYear(), dayStart.getMonth(), dayStart.getDate() + 1);
    cursor.setHours(0, 0, 0, 0);
  }
  return null;
}

// Stable minute key in LOCAL time: "YYYY-MM-DDTHH:mm". Used as the dedup guard
// so a job fires at most once per minute even though the poller ticks twice.
//
// WALL-CLOCK on purpose: the box's TZ now follows the desktop (boxTimeZone.mjs), so the
// zone can change mid-run, and a DST fall-back repeats a wall hour. Keying on the wall
// minute means neither can fire a job twice for the same wall minute. The price is that a
// forward jump skips a minute — accepted; do not "fix" it with epoch minutes.
export function minuteKey(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(
    date.getHours(),
  )}:${p(date.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// Job fireability — pure decision helper
// ---------------------------------------------------------------------------

/**
 * Decide whether a job can be fired right now. Pure (no I/O): the caller
 * injects the directory-existence check so this can be unit-tested without
 * touching the filesystem.
 *
 * Returns { ok: true } when the job should be fired, or { ok: false, reason }
 * with a stable string reason so the caller can log consistently.
 *
 * Reasons:
 *   "disabled"      — the job was previously marked disabled (by us or the user)
 *   "directory gone" — the job's cwd no longer exists on disk
 */
export function isJobFireable(job, { directoryExists } = {}) {
  if (job.disabled) return { ok: false, reason: "disabled" };
  if (job.directory && !directoryExists(job.directory)) {
    return { ok: false, reason: "directory gone" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Store (atomic, same pattern as local.mjs)
// ---------------------------------------------------------------------------

export async function loadJobs(path = STORE_PATH) {
  const parsed = readJsonSync(path, {});
  return Array.isArray(parsed?.jobs) ? parsed.jobs : [];
}

export async function saveJobs(jobs, path = STORE_PATH) {
  await writeJsonAtomic(path, JSON.stringify({ jobs }, null, 2));
}

function genId() {
  return randomBytes(4).toString("hex"); // 8-char, like Claude Code's CronCreate
}

// Create + persist a job. Returns { ok, job?, error? }. Pure-ish (I/O via
// injected load/save) so callers/tests control persistence.
//
// `kind` — "prompt" (default; fires sendPrompt into the session) or "notify"
// (fires a push via fireNotify instead). The job's `prompt` field carries the
// text in BOTH cases; there is deliberately no second text field. Defaulting
// to "prompt" keeps every existing job and caller (the AI `schedule` tool)
// unaffected.
//
// `routineId` / `preamble` are optional and only set when a routine is moved
// into a chat (routines.mjs, spec §8.2): the job then fires the routine's prompt
// here, and `preamble` (the routine's memory) is prepended ONCE, on the first
// firing that is actually handed to the session.
export async function createJob(
  {
    cron,
    prompt,
    recurring = true,
    label = "",
    sessionID,
    directory = "",
    kind = "prompt",
    fireAt,
    routineId,
    preamble,
    now = () => new Date(),
  },
  { load = loadJobs, save = saveJobs, publish } = {},
) {
  // A caller that knows the absolute instant (the renderer's usage reset
  // actions) sends `fireAt` instead of `cron`; rendering it here — on the box —
  // is what keeps it in the timezone cronMatches interprets. `fireAt` is never
  // stored: it collapses into the normal `cron` field and every downstream path
  // is unchanged.
  if (fireAt !== undefined) {
    if (typeof fireAt !== "number" || !Number.isFinite(fireAt))
      return { ok: false, error: "fireAt must be a finite epoch-ms number" };
    cron = cronForInstant(new Date(fireAt));
  }
  const v = validateCron(cron);
  if (!v.valid) return { ok: false, error: v.error };
  if (typeof prompt !== "string" || !prompt.trim())
    return { ok: false, error: "prompt is required" };
  if (typeof sessionID !== "string" || !sessionID)
    return { ok: false, error: "sessionID is required" };
  if (kind !== "prompt" && kind !== "notify")
    return { ok: false, error: `invalid kind "${kind}"` };

  return storeLock.runExclusive(async () => {
  const jobs = await load();
  const createdAt = now().getTime();
  // A one-shot has exactly one due instant. Stamping it at creation is what
  // lets the tick drop a job whose moment has passed instead of leaving a
  // yearless cron to re-match next year. Recurring jobs have no due instant.
  const dueAt = recurring
    ? null
    : (firstCronMatchAtOrAfter(cron.trim(), new Date(createdAt))?.getTime() ?? null);
  const job = {
    id: genId(),
    cron: cron.trim(),
    prompt: prompt.trim(),
    recurring: !!recurring,
    label: typeof label === "string" ? label : "",
    kind,
    sessionID,
    directory: directory || "",
    createdAt,
    dueAt,
    lastFiredMinute: null,
    ...(typeof routineId === "string" && routineId ? { routineId } : {}),
    ...(typeof preamble === "string" && preamble.trim() ? { preamble } : {}),
  };
  jobs.push(job);
  await save(jobs);
  publish?.({ kind: "schedule.updated", payload: { sessionID } });
  return { ok: true, job };
  });
}

export async function deleteJob(id, { load = loadJobs, save = saveJobs, publish } = {}) {
  return storeLock.runExclusive(async () => {
    const jobs = await load();
    const idx = jobs.findIndex((j) => j.id === id);
    if (idx === -1) return { ok: true, deleted: false };
    const removed = jobs[idx];
    // Journal the cancellation first: if this throws nothing was deleted and the caller hears the failure; if the save
    // below fails afterwards the journal already fences the job (the tick skips it, boot repair removes it).
    if (cancellationHook) {
      try {
        await cancellationHook(removed);
      } catch (e) {
        console.warn(`[schedule] cancellation of ${id} could not be recorded:`, e?.message ?? e);
        return { ok: false, error: "could not record the cancellation; the schedule is still active" };
      }
    }
    jobs.splice(idx, 1);
    await save(jobs);
    publish?.({ kind: "schedule.updated", payload: { sessionID: removed?.sessionID } });
    return { ok: true, deleted: true };
  });
}

// `sessionID` may also be an ARRAY of session ids: an auto-handoff replacement chain
// (handoff engine chainOf). A job keeps the id of the session that created it and
// its firings follow the chain to the live successor, so the successor's list must
// include its predecessors' jobs or the ⏰ card reads "No scheduled tasks".
export async function listJobs(sessionID, { load = loadJobs } = {}) {
  const jobs = await load();
  if (Array.isArray(sessionID)) {
    const ids = new Set(sessionID.filter(Boolean));
    return ids.size ? jobs.filter((j) => ids.has(j.sessionID)) : jobs;
  }
  return sessionID ? jobs.filter((j) => j.sessionID === sessionID) : jobs;
}

// ---------------------------------------------------------------------------
// Tick loop
// ---------------------------------------------------------------------------

/**
 * Build a single scheduler tick (testable without timers). On each tick it
 * scans all jobs, fires any whose cron matches the current minute (and that
 * hasn't already fired this minute), stamps lastFiredMinute, deletes fired
 * one-shots, and persists. Re-entrancy guarded.
 *
 * Jobs whose `directory` no longer exists on disk are auto-disabled on first
 * detection (a single log line, then they stop retrying forever). Disabled
 * jobs are never re-evaluated for firing. This breaks the dead-cwd retry loop
 * where a deleted worktree caused opencode errors on every tick indefinitely.
 *
 * @param {object} deps
 * @param {() => Promise<object[]>} deps.load
 * @param {(jobs: object[]) => Promise<void>} deps.save
 * @param {(args: {sessionId: string, text: string}) => Promise<any>} deps.sendPrompt
 * @param {(args: {message: string, title?: string, urgent?: boolean, sessionID?: string}) => Promise<any>} [deps.fireNotify] — required for `kind: "notify"` jobs; injected so the tick stays testable with no push stack
 * @param {() => Date} [deps.now]
 * @param {(evt: object) => void} [deps.publish]
 * @param {(path: string) => boolean} [deps.directoryExists] — defaults to node:fs/existsSync
 * @returns {{ tick: () => Promise<void> }}
 */
export function createScheduler({
  load,
  save,
  sendPrompt,
  fireNotify,
  now = () => new Date(),
  publish,
  directoryExists = existsSync,
  isCancelled = null,
} = {}) {
  let inFlight = false;

  // The delivery counts as taken over by its owner unless it says otherwise: a rejected / unavailable / invalid / conflicting
  // intake means the firing is still OWED (nothing was recorded), so the job keeps it and offers it again.
  const intakeRefused = (d) => d?.rejected === true || d?.unavailable === true || d?.invalid === true || d?.conflict === true;

  async function tick() {
    if (inFlight) return;
    inFlight = true;
    try {
      const when = now();
      const key = minuteKey(when);
      // 1. Decide, under the store lock: edits that need no delivery (disable / drop) are saved here, the firings are collected.
      const due = await storeLock.runExclusive(async () => {
        const jobs = await load();
        let mutated = false;
        const survivors = [];
        const fire = [];
        for (let job of jobs) {
          // A job whose cancellation is journaled but not yet projected to the store never fires; the store catches up here.
          if (isCancelled?.(job)) {
            mutated = true;
            continue;
          }
          if (job.disabled) {
            survivors.push(job);
            continue;
          }
          const fireable = isJobFireable(job, { directoryExists });
          if (!fireable.ok) {
            console.warn(`[schedule] skip ${job.id}: ${fireable.reason}${job.directory ? " " + job.directory : ""}`);
            if (fireable.reason === "directory gone") {
              survivors.push({ ...job, disabled: true, disabledReason: "directory gone" });
              mutated = true;
            } else survivors.push(job);
            continue;
          }
          // A firing the job still owes (an earlier intake was refused) is offered again under its ORIGINAL minute, whatever the
          // cron says now: that is what keeps its identity the same across a minute boundary and a restart.
          const owedMinute = typeof job.owedMinute === "string" ? job.owedMinute : null;
          const isDue = owedMinute !== null || (job.lastFiredMinute !== key && cronMatches(job.cron, when));
          if (!isDue) {
            // A one-shot whose due instant has passed never fires (no catch-up) — see the notes in the git history.
            if (!job.recurring && job.dueAt === undefined) {
              job = { ...job, dueAt: firstCronMatchAtOrAfter(job.cron, new Date(job.createdAt))?.getTime() ?? null };
              mutated = true;
            }
            if (!job.recurring && typeof job.dueAt === "number" && when.getTime() > job.dueAt) {
              console.warn(`[schedule] drop one-shot ${job.id}: due instant passed without firing`);
              mutated = true;
              continue;
            }
            survivors.push(job);
            continue;
          }
          survivors.push(job);
          fire.push({ job, minute: owedMinute ?? key });
        }
        if (mutated) await save(survivors);
        return fire;
      });

      // 2. Deliver, outside the lock (a slow delivery must not hold up a cancellation). Each firing then edits ONLY its own job,
      //    from a fresh read: a job deleted meanwhile stays deleted.
      const firedSessions = new Set();
      for (const { job, minute } of due) {
        let consumed = true;
        let preambleUsed = false;
        try {
          if (job.kind === "notify") {
            if (typeof fireNotify === "function") {
              await fireNotify({ message: job.prompt, urgent: true, sessionID: job.sessionID });
            } else {
              console.warn(`[schedule] fire job ${job.id}: kind "notify" but fireNotify was not injected`);
            }
          } else {
            const delivery = await sendPrompt({
              sessionId: job.sessionID,
              text: job.preamble ? `${job.preamble}\n\n${job.prompt}` : job.prompt,
              // Recurring firings of one job coalesce while the session is busy (promptDelivery) instead of stacking into a burst.
              coalesceKey: `sched:${job.id}`,
              // Who sent it (promptOrigins): a routine moved into this chat says so, any other follow-up is a schedule.
              origin: job.routineId ? "routine" : "schedule",
              sourceRef: job.routineId ? job.routineId : job.id,
              // The identity of THIS firing: actual job id + creation time + the due minute, the same across a retry or a crash.
              eventKey: `${job.id}:${job.createdAt}:${minute}`,
              schedule: { id: job.id, createdAt: job.createdAt, minute, recurring: !!job.recurring },
            });
            consumed = !intakeRefused(delivery);
            preambleUsed = !!job.preamble && consumed;
          }
        } catch (e) {
          console.warn(`[schedule] fire job ${job.id} failed:`, e?.message ?? e);
          consumed = false;
        }
        await storeLock.runExclusive(async () => {
          const jobs = await load();
          const idx = jobs.findIndex((j) => j.id === job.id && j.createdAt === job.createdAt);
          if (idx === -1) return; // deleted or replaced while delivering: nothing to put back
          let next;
          if (!consumed) {
            // Never consumed: keep the job and the firing it owes, with the original due minute. A one-shot is NOT dropped.
            next = { ...jobs[idx], owedMinute: minute };
          } else if (job.recurring) {
            next = { ...jobs[idx], lastFiredMinute: key };
            delete next.owedMinute;
            if (preambleUsed) delete next.preamble;
          } else next = null; // one-shot: dropped once the firing is recorded
          if (next) jobs[idx] = next;
          else jobs.splice(idx, 1);
          await save(jobs);
          firedSessions.add(job.sessionID);
        });
      }
      for (const sid of firedSessions) publish?.({ kind: "schedule.updated", payload: { sessionID: sid } });
    } catch (e) {
      console.warn("[schedule] tick failed:", e?.message ?? e);
    } finally {
      inFlight = false;
    }
  }

  return { tick };
}

/**
 * Start the schedule poller. Fires once immediately then every intervalMs.
 *
 * @param {object} deps
 * @param {(args: {sessionId: string, text: string}) => Promise<any>} deps.sendPrompt
 * @param {(args: {message: string, title?: string, urgent?: boolean, sessionID?: string}) => Promise<any>} [deps.fireNotify] — for `kind: "notify"` jobs
 * @param {(evt: object) => void} [deps.publish]  - bus.publish
 * @param {object} [opts]
 * @param {number} [opts.intervalMs=30000]
 * @param {string} [opts.storePath]
 * @returns {{ stop: () => void }}
 */
export function startSchedulePoller({ sendPrompt, fireNotify, publish, isCancelled } = {}, { intervalMs = POLL_MS, storePath } = {}) {
  const path = storePath ?? STORE_PATH;
  const { tick } = createScheduler({
    load: () => loadJobs(path),
    save: (jobs) => saveJobs(jobs, path),
    sendPrompt,
    fireNotify,
    publish,
    isCancelled,
  });

  return startPoller(tick, { intervalMs, label: "schedule" });
}
