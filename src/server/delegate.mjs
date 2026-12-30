// delegate.mjs — background job engine for the MantaUI server (BET-378).
//
// The core of "background delegation": a durable record of jobs plus the
// machinery to start one (worktree → V2 child session → window → prompt),
// detect when it finishes, assemble its result, and hand that result back to
// the parent session WITHOUT interrupting the user.
//
// Modelled on src/server/capabilities.mjs (dependency-injected pure-logic +
// injected I/O, an in-flight-guarded sweeper/poller with timer.unref()), but a
// SEPARATE module and a SEPARATE store (~/.manta/delegate-jobs.json). Do NOT
// extend capabilities.mjs: its records are plugin-capability shaped and
// background jobs complete from a different signal (the opencode event stream,
// not an executor POST).
//
// EVERY job is `engine:"v2"` (opencode-v2-next, Stage C): a real V2 child
// session, completing from the child's RAW execution outcome (observeRaw →
// settleV2Job) and reporting exactly ONE result to its parent — as a V2
// synthetic (N7). observeEvent (the
// lifecycle-adapted stream) is kept only to adopt background `task` subagents
// and to find a pausing job's tool-step boundary. There is no other completion
// path: a record with no `engine` can only be a leftover of a pre-C2 box and
// reconcileJobsOnBoot settles it once, at boot.
//
// ONE RUN = ONE RECORD. A record is never brought back from a terminal state: another
// round of a session (`continueJob` for the caller's own finished job, adoptExistingSession
// for one opencode or a script drives) is a NEW record linked to the old one (`continues` /
// `supersededBy`) and sharing its session, window and worktree. Those shared resources are
// guarded by the per-session `sessionResources` lock (OUTER; the jobs-store lock is INNER).
// Sessions Manta merely observes (origin "observed", found by the active-session
// reconciler) are track-only: they never count toward the cap and never get a result posted.

import { BOX_LINE, cleanHealth, resultLine, runningLine } from "../shared/machineHealth.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { currentRequestLaunch, currentUntrackedLaunch, outsideRequestLaunch, TRACKING_FIELDS } from "./requests/delivery.mjs";
import { describeBase, resolveJobBase } from "./jobBase.mjs";
import { existsSync, readFileSync, statSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { DISK_LOW_CODE, DISK_LOW_ERROR, isRequestCheckout, requestCheckoutDir } from "./dataVolume.mjs";
import { statePath } from "../shared/paths.mjs";
import { SPECIALIST_TASK_TOOLS } from "../shared/researchTools.mjs";
import { ARCHITECT_TRIAL_TOOLS, ARCHITECT_SKILL_TOOLS } from "../shared/agentsShared.mjs";
import { decisionLines, decisionFromForm, waitingLine, TASK_GONE, TASK_PAUSED } from "./taskDecision.mjs";
import { writeJsonAtomic, createMutex, removeStaleTempFiles, createStoreBackup } from "./jsonStore.mjs";
import { createFileSnapshotCache, defaultFreeze } from "./fileSnapshot.mjs";
import {
  readProgressRecord as defaultReadProgress,
  listProgress as defaultReadAllProgress,
  clearProgress as defaultClearProgress,
} from "./progress.mjs";
import { startPoller } from "./startPoller.mjs";
import { backoffWhileOcQueued, PRIORITY_QUEUE_THRESHOLD } from "./ocBackoff.mjs";
import { slugifyProjectName } from "../shared/projectName.mjs";
import {
  parseGitStatus,
  summarizeTranscript,
  describeChatActivity,
} from "./peers.mjs";
import { extractSubagentInfo } from "../shared/streamInterpretation.mjs";
import { fuzzyMatchModel, suggestModels } from "../shared/modelGuide.mjs";
import { jobModelOf } from "./jobModel.mjs";
import { keptFilesPattern } from "./keptFilesAccess.mjs";
import { attachedAndNamed } from "./attachedInChat.mjs";
import { backgroundResultText, isBackgroundSubagent } from "../shared/opencodeV2.mjs";
import { listRoutableModels } from "./opencode.mjs";
import { accountsFromSnapshots, healthFor, endpointHealthFor, modelUsability } from "../shared/modelUsability.mjs";
import { goneModel } from "./modelGone.mjs";
import { AGENT_PACKAGE_PREFIX } from "../shared/subagentSync.mjs";
import { isMarkedInternal } from "./internalSessionMarker.mjs";
import { createJobLiveness, activityTarget, activityTimeoutMs } from "./jobLiveness.mjs";
import {
  DEFAULT_CEILING_MS,
  addMilestone,
  applyChecklist,
  applyModelReport,
  defaultJobProgress,
  finalHeadline,
  formatDuration,
  headlineOf,
  initialCeilingMs,
  lacksLivenessDefaults,
  mergeUsage,
  recomputeSteps,
  validateMaxDurationMinutes,
  withLivenessDefaults,
} from "./jobProgressView.mjs";
import { createJobViews } from "./jobViews.mjs";
import {
  hasShell,
  jobRules,
  policyKey,
  normalizePolicy,
  decide as decideAutonomy,
  taskPromptSection,
  taskFooter,
  neverLimits,
  extractActions,
  actionLines,
  isInsideMantaFolders,
  SETTINGS_UNREADABLE,
  CODE_OFF,
  POLICY_CHANGED,
  LEGACY_TASK,
  MANTA_FOLDER,
} from "./autonomy.mjs";
import { projectPatterns as buildProjectPatterns } from "./projectActions.mjs";
import { displayTitle, firstSentence, sanitizeTitle } from "./jobTitle.mjs";
import { checkoutState, hasNothingToBranchFrom, headIsReferenced } from "./gitState.mjs";
import { ensureParentFolder } from "./parentFolder.mjs";
import { parseWorktrees, worktreeRootFromEnv } from "./local.mjs";
import { KEPT_MAX_AGE_MS } from "./keptWork.mjs";
import { leftOut, uncommittedFiles, workLeftOn } from "../shared/workerProtocol/runReducer.mjs";
import { allBackFromMachine, branchForMachine, earlierConversation, endedUncommitted, FRESH_NOTE, leftOnlyThere, NO_SUMMARY, ON_MACHINE, onBox } from "../coordinator/runs/recovery.mjs";
import { deriveWorktree } from "../shared/worktree.mjs";
import { offBox, onMachine } from "../shared/jobPlace.mjs";
import { takesBoxSlot } from "../shared/jobLimit.mjs";
import { maxRunningJobs, trackerMaxRunning } from "./jobLimit.mjs";
import { buildReport, bytesOf, instructionFiles, withPart, OUTSIDE_PROMPT_KINDS } from "./contextReport.mjs";
import { TERMINAL_RETENTION_MS, MAX_TERMINAL_JOBS, keptRecord } from "./jobRetention.mjs";
import { END_LINE_PREFIX, BEFORE_RUNNING_AGAIN, commandsLines, firstLine, endLineOf, cutShellCallsOf, redactCommandSecrets, runningCommandsOf } from "../shared/jobEndFacts.mjs";
import { checkInText, decideEnd, ownCommands, WAIT_MS, wakeText, wakeUnanswered } from "../shared/jobEnd.mjs";
import { waitingWords } from "../shared/jobQueue.mjs";
import { resultLineOf, RESULT_LINE_MAX } from "./work/runItem.mjs";
import { shellCapMetadataOf, shellCapStampOf } from "./shellCapTrial.mjs";
import { taskScratchDir } from "./scratchRetention.mjs";
import { jobLockReason, jobLockJobId, parseWorktreeLocks, canonicalPath, lockJobWorktree, unlockMantaWorktree, markTaskWorktree } from "./worktreeLock.mjs";

const COMMAND_WITHHELD = "[command withheld: the secret scanner couldn't run]";

// ---------------------------------------------------------------------------
// Constants (mirrors capabilities.mjs exactly — reuse, do not diverge)
// ---------------------------------------------------------------------------

const STORE_PATH = statePath("delegate-jobs.json");

// Single-writer serialization for the jobs store (BET-770 P2-1/2-2/2-3). Every
// read-modify-write mutation of the jobs array runs inside `jobsLock`, shared by
// ALL writers: startJob (+ the job limit check), adoptSubagentJob,
// finishV2Job, stopJob, deleteJob, the activity poller, and the sweeper. Without
// this, a stale activity-poller write could resurrect a terminal job to
// `running`, a just-completed job could be flipped to "timed out", and two
// near-simultaneous `delegate` POSTs could both pass the cap check. Each
// mutation re-reads the store inside the lock, so a writer that lost a race
// observes the winner's state instead of overwriting it.
const jobsLock = createMutex();

// Per-session resource lock. A continued session is shared by several records
// (one per run), so every window / worktree side effect for a session — closing
// the window, removing the worktree, creating a successor run — runs under
// `sessionResources(childSessionID)`. Lock order: sessionResources OUTER,
// jobsLock INNER, never the reverse. NOT re-entrant: only the outermost entry
// points take it, and the functions they call are the "…Locked" variants.
function createKeyedMutex() {
  const tails = new Map();
  return {
    runExclusive(key, fn) {
      if (!key) return Promise.resolve().then(fn);
      const run = (tails.get(key) ?? Promise.resolve()).then(() => fn());
      const tail = run.then(() => {}, () => {});
      tails.set(key, tail);
      tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return run;
    },
  };
}
const sessionResources = createKeyedMutex();
const withSessionResources = (childSessionID, fn) => sessionResources.runExclusive(childSessionID, fn);
/** Narrow shared exclusion for on-demand holders (chain lock must be taken first). */
export const withSessionLock = (sid, fn) => withSessionResources(sid, fn);

// Max concurrently `running` jobs, counted box-wide. A launch a chat asks for (`queueIfFull`) that finds the box full is kept as a
// `queued` record (no child, worktree or window; it holds no slot) and starts by itself when a slot frees; every other launch is
// refused by the cap. The limit is the box's own (`jobLimit.mjs`), as is the tracker's share of it: the tracker's tasks leave two
// places, so the work a person asks for always has room (spec §C, "Fairness").
// A queued record that has waited this long ends `failed` and its chat is told once.
export const QUEUE_MAX_WAIT_MS = 24 * 60 * 60_000;
// Cap-refusal copy, spelled exactly for the UI/REST consumer and pinned by
// delegate.test.mjs.
export const CAP_ERROR =
  "too many background jobs running. Do not retry — either wait for one to finish, or do this work yourself.";
// A Manta-owned segment that runs past its `ceilingMs` (default 4 h, spec 2026-11-14 A3) → `failed`, endReason
// "time-limit". A job that makes no progress for 15 minutes is ended as stalled (jobLiveness.judgeStall).
const EXTEND_MAX_CEILING_MS = 12 * 60 * 60_000;
const FILES_REFRESH_BUDGET_MS = 5_000;
const RECONSTRUCT_BUDGET_MS = 5_000;
const SWEEP_IO_CONCURRENCY = 2;
// How often a running job's usage / last-progress time is folded into its record.
const PROGRESS_FLUSH_MS = 60_000;
// `paused` jobs are kept this long before the sweeper stops them (spec §11.6
// "[sweep] paused > 7 days → stopped"). A paused job's worktree persists, so
// the pause window is generous.
const PAUSE_KEEP_MS = 7 * 24 * 60 * 60_000;
// Terminal jobs are retained this long, OR until 50 records, whichever bites
// first (jobRetention.mjs: the check-up reads the same numbers). The window + worktree are NEVER removed by the sweeper — only by an
// explicit delete, or, for one not cleaned up at the task's end, later by the worktree GC (worktreeGc.mjs, `reclaimStaleWorktree`).
// Every continued round of a session is a new record and the one before it is `superseded`: only the live round's direct predecessor is
// kept (the pair is what a rollback and the `continues` link need), and only while its successor is still in the store (applyRetention).
// Activity-summary poller cadence (updates `activity` for running jobs only).
const ACTIVITY_INTERVAL_MS = 10_000;
// Sweeper cadence (matches capabilities.mjs SWEEP_INTERVAL_MS).
const SWEEP_INTERVAL_MS = 60_000;
// Settle poller cadence: the check that releases a finished job's slot (reconcileV2Jobs) runs on its own timer and guard, so a slow
// delivery retry or retention pass can never delay it.
const SETTLE_INTERVAL_MS = 30_000;
// A settle pass longer than this is logged (how long the pass took is how the shared opencode socket pool is judged).
const SLOW_SETTLE_PASS_MS = 60_000;
// Every opencode read (and the git reads of a job's end) on the settle / sweep path gives up after this long: the answer is then "unknown",
// which settle already treats as "not decided yet". Before, one stalled request held the whole serial pass, and with it every job's release.
const READ_LIMIT_MS = 15_000;
// A job whose event-path settle was inconclusive is looked at again this long after the previous look: 15 s, 45 s, 2 min, 5 min after the event.
// (the gaps are measured from the EVENT, as deadlines: a slow look shortens the wait for the next one instead of pushing every later look back)
const RECHECK_GAPS_MS = [15_000, 30_000, 75_000, 180_000];
const RECHECK_AT_MS = RECHECK_GAPS_MS.map((_, i) => RECHECK_GAPS_MS.slice(0, i + 1).reduce((a, b) => a + b, 0));
// How many finished jobs one settle pass reads at once: a few hung reads (15 s each) must not hold up the healthy jobs behind them, and the
// shared opencode pool (16 sockets) must not be fanned out either.
const SETTLE_CONCURRENCY = 4;
const RECHECK_MAX_JOBS = 200;
// Why a settle can be inconclusive for a job whose run may well be over (the reads were unreliable, or the evidence was not there yet).
const RECHECK_REASONS = new Set(["unknown", "no-outcome", "lost-pending", "descendants", "reply-pending", "no-input", "result-unread"]);
// The code of the error a time-limited read rejects with (finishV2Job tells a timed-out transcript read from a failed one by it).
const READ_TIMEOUT = "READ_TIMEOUT";
// A job that finished well but whose result cannot be read stays running (its slot is held) and is re-read by the re-checks and the 30 s settle
// poller. THE GUARANTEE, stated plainly: there is no separate recovery path. While the transcript keeps timing out the job holds its slot until
// the read works or the job's time-limit ceiling ends it (the stall rule never does: `resultUnreadSince` on the record exempts it). Each re-read logs
// one line with how long the job has been held, and a job held longer than this logs one warning.
const RESULT_UNREAD_WARN_MS = 30 * 60_000;
// Active-session reconciler cadence (adopts busy sessions nothing tracks).
const ACTIVE_RECONCILE_INTERVAL_MS = 15_000;

// The reads of a job's settling that go to opencode. Each gets the time limit (and an abort signal where the reader takes one).
const LIMITED_READERS = ["readSession", "listActiveIds", "listChildSessions", "listRawTimeline", "listInbox", "listMessages", "listTailMessages", "listPermissions", "listQuestions", "sessionExists"];
const READS_LIMITED = Symbol("readsLimited"); // marks a time-limited twin, so it is never wrapped twice

/** `fn` that rejects with a timeout after `ms` and aborts what it can (readers that take `{signal}` in their second argument). */
function timeLimited(fn, ms, label, { takesOptions = true } = {}) {
  return (...args) =>
    new Promise((resolve, reject) => {
      const ac = new AbortController();
      const timer = setTimeout(() => {
        const err = new Error(`${label} timed out after ${ms < 1000 ? ms + " ms" : Math.round(ms / 1000) + " s"}`);
        err.code = READ_TIMEOUT;
        reject(err);
        ac.abort(err);
      }, ms);
      const finish = (settle) => (v) => {
        clearTimeout(timer);
        settle(v);
      };
      try {
        const call = takesOptions && args.length <= 2 ? [args[0], { ...(args[1] ?? {}), signal: ac.signal }] : args;
        Promise.resolve(fn(...call)).then(finish(resolve), finish(reject));
      } catch (e) {
        finish(reject)(e);
      }
    });
}

const readLimitOf = (deps) => (Number.isFinite(deps.readLimitMs) && deps.readLimitMs > 0 ? deps.readLimitMs : READ_LIMIT_MS);

/** `deps` with every opencode read on the settle path under the time limit (`deps.readLimitMs`, default 15 s). */
function limitReads(deps) {
  if (deps[READS_LIMITED]) return deps;
  const ms = readLimitOf(deps);
  // (a copy made per call: the engine's own deps object is filled in after it is created, so a cached copy would miss later additions)
  const twin = { ...deps, [READS_LIMITED]: true };
  for (const name of LIMITED_READERS) {
    if (typeof deps[name] === "function") twin[name] = timeLimited(deps[name], ms, name, { takesOptions: name !== "listActiveIds" });
  }
  return twin;
}

/** `deps` whose git runner gives up after the read limit: for the reads a job's end makes (its head, its file count), never for a cleanup. */
function limitGit(deps) {
  if (typeof deps.gitRun !== "function") return deps;
  const ms = readLimitOf(deps);
  const run = deps.gitRun;
  return { ...deps, gitRun: timeLimited((args, opts) => run(args, { timeoutMs: ms, ...(opts ?? {}) }), ms, "git", { takesOptions: false }) };
}
// BET-418 §A: a `delegate` call requesting approval blocks this long for the
// user's decision before being treated as declined.
const APPROVAL_TIMEOUT_MS = 2 * 60_000;

// ---------------------------------------------------------------------------
// Store (atomic, same pattern as capabilities.mjs / schedule.mjs)
// ---------------------------------------------------------------------------

// ---- the two files of the job store --------------------------------------------------------------------------------------------------
// `delegate-jobs.json` is the whole list (3+ MB) and is rewritten ONLY when something that matters changes: a launch, an end, a result,
// a slot, a stop, a pause. What a RUNNING job changes all the time (the activity line, the effective model, the time of its last
// progress, its to-do list / reports / milestones / usage / file count: `VOLATILE_KEYS`) goes to the small `delegate-jobs.json.live`
// beside it instead, which holds those fields for the running records only. Spec 2026-12-17-send-responsiveness §4.4.2: the big file
// used to be re-read, re-parsed and rewritten ~17 times a minute (about 170 ms of frozen main thread each).
//
// A reader sees ONE list: the main file with the live file laid over its running records (`loadJobs`, `loadJobsStrict`, the shared
// snapshot). Nothing is delayed or debounced: a progress change is on disk (atomic rename) before its writer returns, so a crash loses
// nothing; it is just a 7 KB file instead of a 3.4 MB one. A full save (`saveJobs`) writes both, main FIRST, each carrying a fresh
// `gen`: the live file only counts while its `gen` is the main file's, so a crash between the two renames leaves a live file that is
// ignored (the main file already holds every field as of that save), never one that mixes two saves.
export const VOLATILE_KEYS = ["activity", "model", "lastProgressAt", "jobProgress"];
const livePathOf = (path) => `${path}.live`;

const volatileOf = (job) => {
  const out = {};
  for (const k of VOLATILE_KEYS) if (job[k] !== undefined) out[k] = job[k];
  return out;
};
/** The live file's content for a list: the volatile fields of every running record. */
function liveDocOf(jobs, gen) {
  const entries = {};
  for (const j of jobs) if (j?.status === "running" && typeof j.id === "string") entries[j.id] = volatileOf(j);
  return { gen, jobs: entries };
}
/** `jobs` with the live file laid over its running records; `jobs` itself when nothing applies. `inPlace`: the list is the caller's own fresh parse. */
function overlayLive(jobs, live, gen, { inPlace = false } = {}) {
  const entries = live && typeof live === "object" && typeof gen === "string" && live.gen === gen ? live.jobs : null;
  if (!entries || typeof entries !== "object") return jobs;
  let out = jobs;
  for (let i = 0; i < jobs.length; i++) {
    const j = jobs[i];
    const entry = j?.status === "running" ? entries[j.id] : undefined;
    if (!entry) continue;
    if (out === jobs && !inPlace) out = [...jobs];
    const merged = { ...j };
    for (const k of VOLATILE_KEYS) delete merged[k];
    out[i] = Object.assign(merged, entry);
  }
  return out;
}
// What a failed read of the live file already said once (so a sweep does not repeat it every minute).
const liveReadWarned = new Set();
function readLiveSync(path) {
  const file = livePathOf(path);
  let text;
  try {
    text = readFileSync(file, "utf-8");
  } catch (e) {
    if (e?.code !== "ENOENT") warnLiveOnce(file, e);
    return null;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    warnLiveOnce(file, e);
    return null;
  }
}
function warnLiveOnce(file, e) {
  const why = String(e?.message ?? e);
  if (liveReadWarned.has(`${file}|${why}`)) return;
  liveReadWarned.add(`${file}|${why}`);
  console.warn(`[delegate] couldn't read ${file} (${why}): the progress of running jobs is taken from the main store as of its last full save`);
}

/**
 * The jobs as a list of the caller's own over the shared, frozen records (the files are re-parsed only when they changed): replace,
 * add or remove records and save. Never edit a record in place, nor anything nested in it (production freezes the records only).
 */
export async function loadJobs(path = STORE_PATH) {
  return [...mergedSnapshot(path, false)];
}

/**
 * Like `loadJobs`, but `[]` only for a MISSING file: any other read or parse failure throws. The lead's checks
 * (is this chat led? is a second writer allowed?) must never read an unreadable store as an empty one.
 */
export async function loadJobsStrict(path = STORE_PATH) {
  // the caller's own list (it appends to it and saves), over the shared records: parsed again only when the file changed
  return [...mergedSnapshot(path, true)];
}

// The shared, frozen, parsed job list (see fileSnapshot.mjs): re-read only when the file changed. `loadJobsShared` hands out the
// list itself, for READ-ONLY callers; a caller that changes the list and saves it uses `loadJobs` (its own list, the same records).
const mainGens = new WeakMap(); // a snapshot list -> the `gen` of the main file it was parsed from
const jobsSnapshot = createFileSnapshotCache({
  select: (parsed) => {
    const list = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
    mainGens.set(list, parsed?.gen);
    return list;
  },
  validate: (parsed) => Array.isArray(parsed?.jobs),
  invalid: "the jobs store has no jobs list",
});
const liveSnapshot = createFileSnapshotCache({ validate: (parsed) => parsed && typeof parsed === "object" && typeof parsed.gen === "string" && parsed.jobs && typeof parsed.jobs === "object" });
const mergedSnapshots = new Map(); // store path -> { base, live, merged }: the overlay of the two snapshots, rebuilt only when either changed
function mergedSnapshot(path, strict) {
  const base = strict ? jobsSnapshot.getStrict(path, EMPTY_JOBS) : jobsSnapshot.get(path, EMPTY_JOBS);
  if (base.length === 0) return base;
  let live = null;
  try {
    live = liveSnapshot.getStrict(livePathOf(path), null); // missing is `null`; a damaged file is warned about (once) and read as absent, like `readLiveSync`
  } catch (e) {
    warnLiveOnce(livePathOf(path), e);
  }
  const hit = mergedSnapshots.get(path);
  if (hit && hit.base === base && hit.live === live) return hit.merged;
  const overlaid = overlayLive(base, live, mainGens.get(base));
  const merged = overlaid === base ? base : defaultFreeze(overlaid);
  mergedSnapshots.set(path, { base, live, merged });
  return merged;
}
export async function loadJobsShared(path = STORE_PATH) {
  return mergedSnapshot(path, false);
}
/**
 * `loadJobsStrict` for READ-ONLY callers: the same shared snapshot, and the same refusal (a missing file is `[]`, anything else
 * that isn't a well-formed store throws), so the lead's checks and the Needs you / Fleet / conversations reads stop re-parsing the
 * whole file per call without ever reading an unreadable store as an empty one.
 */
export async function loadJobsStrictShared(path = STORE_PATH) {
  return mergedSnapshot(path, true);
}
const EMPTY_JOBS = Object.freeze([]);
export const jobsSnapshotStats = () => jobsSnapshot.stats;

// One writer at a time per store path, for the pair of files (the jobs lock already serialises the engine's own writers; a direct
// `saveJobs` call must not interleave its two renames with another's).
const storeLocks = new Map();
const storeLockFor = (path) => {
  let m = storeLocks.get(path);
  if (!m) storeLocks.set(path, (m = createMutex()));
  return m;
};
const dropStoreCaches = (path) => {
  jobsSnapshot.invalidate(path); // the shared snapshots too: an mtime can repeat within one clock tick
  liveSnapshot.invalidate(livePathOf(path));
  mergedSnapshots.delete(path);
  ownerIndexCache.delete(path); // every in-process write drops the index (an mtime can repeat within one clock tick)
};

/** A FULL save: the whole list to the main file, then its running records' volatile fields to the live file. */
export async function saveJobs(jobs, path = STORE_PATH) {
  await storeLockFor(path).runExclusive(async () => {
    const gen = randomBytes(8).toString("hex");
    try {
      // compact: the file is read by programs only, and indenting it cost a third of its size
      await writeJsonAtomic(path, JSON.stringify({ jobs, gen }));
      try {
        await writeJsonAtomic(livePathOf(path), JSON.stringify(liveDocOf(jobs, gen)));
      } catch (e) {
        // The main file already holds the whole list as of this save and readers ignore a live file of another `gen`: the save is done.
        console.warn(`[delegate] the jobs were saved but ${livePathOf(path)} couldn't be written (${String(e?.message ?? e)}): running jobs show the progress of this save until their next update`);
      }
    } finally {
      dropStoreCaches(path);
    }
  });
}

/** The `gen` of the main file as the shared snapshot last read it (undefined: a store written by an older release, or none). */
const genOf = (path) => mainGens.get(jobsSnapshot.get(path, EMPTY_JOBS));

/**
 * A progress-only save: `jobs` is the whole current list, `gen` the main file's generation when it was read. Writes the small live
 * file only. `false` when it can't be done that way (the main file has no `gen` yet: a store from an older release), and the caller
 * then makes a full save.
 */
async function saveJobsLive(jobs, gen, path) {
  if (typeof gen !== "string") return false;
  await storeLockFor(path).runExclusive(async () => {
    try {
      await writeJsonAtomic(livePathOf(path), JSON.stringify(liveDocOf(jobs, gen)));
    } finally {
      liveSnapshot.invalidate(livePathOf(path));
      mergedSnapshots.delete(path);
    }
  });
  return true;
}

// Which store a `load` / `save` pair reads and writes, when it is the real one (the defaults, or the pair `boundStore` makes): only
// those may take the progress-only path above. A pair a test injects is an in-memory store of its own, read and saved as a whole.
const STORE_OF = Symbol("storePath");
function boundStore(path) {
  const load = () => loadJobs(path);
  const save = (jobs) => saveJobs(jobs, path);
  load[STORE_OF] = path;
  save[STORE_OF] = path;
  return { load, save };
}
function storeBackedPath(deps) {
  const of = (fn, dflt) => (fn === undefined || fn === dflt ? STORE_PATH : fn[STORE_OF] ?? null);
  const l = of(deps.load, loadJobs);
  const s = of(deps.save, saveJobs);
  return l && l === s ? l : null;
}
/** The jobs for a read-only periodic pass: the shared snapshot when the store is the real one, else whatever `deps.load` gives. */
function peekJobs(deps) {
  const path = storeBackedPath(deps);
  return path ? loadJobsShared(path) : (deps.load ?? loadJobs)();
}

/**
 * Change records of RUNNING jobs under the jobs lock. `compute(jobs)` reads the current list (never mutate it) and answers the records
 * that change as a Map id → next record, or null for none. When every change is confined to `VOLATILE_KEYS` and the store is the real
 * one, only the small live file is written; any other change (and any store that is not the real one) is a full save of the list.
 * Resolves with what `compute` answered.
 */
async function updateRecords(deps, compute) {
  const { load = loadJobs, save = saveJobs } = deps;
  const path = storeBackedPath(deps);
  return jobsLock.runExclusive(async () => {
    const jobs = path ? await loadJobsShared(path) : await load();
    const gen = path ? genOf(path) : undefined;
    const changed = await compute(jobs);
    if (!changed || changed.size === 0) return changed;
    const next = jobs.map((j) => changed.get(j.id) ?? j);
    if (path && isVolatileOnly(jobs, changed) && (await saveJobsLive(next, gen, path))) return changed;
    await save(next);
    return changed;
  });
}
/** Does every record in `changed` differ from its current one only in `VOLATILE_KEYS`? (same values, by identity, everywhere else) */
function isVolatileOnly(jobs, changed) {
  for (const [id, rec] of changed) {
    const old = jobs.find((j) => j.id === id);
    if (!old || old.status !== "running" || rec.status !== "running") return false;
    for (const k of new Set([...Object.keys(old), ...Object.keys(rec)])) {
      if (!VOLATILE_KEYS.includes(k) && !Object.is(old[k], rec[k])) return false;
    }
  }
  return true;
}

function genId() {
  return randomBytes(4).toString("hex"); // 8-char hex, matches capabilities/genId
}

// ---------------------------------------------------------------------------
// Jobs cache (BET-403 nit 2) — REMOVED (BET-418 §A)
// ---------------------------------------------------------------------------
// The TTL cache existed only to cheaply serve opencode:permissions /
// opencode:questions the job list for BET-380 ownership computation. With
// BET-380's parent-panel routing deleted, nothing reads the job list from
// inside the permission/question RPC handlers, so the cache is dead. The UI
// jobs card (now also deleted, BET-418 §E) used the uncached listJobs; the
// read-only job view + delegate:list still use listJobs directly.

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

// The one line a specialist is given about `deliver` (work modes W6; the lead brief has the same line in agents.mjs MECHANICS).
const DELIVER_LINE = "When the founder asks for text to paste or a document to read, deliver it with `deliver`; mention it in one sentence.\n\n";

// The one line the merge card shows the user (runItem.mjs `resultLineOf`; spec 2026-12-23-iphone-app.md C1).
// (a task in a folder with no repository is told nothing about git, so its variant names none)
const resultLineAsk = (inGit) =>
  "In your final message, add a line of its own starting `Result: ` that says what changes for the user, in words they understand:\n" +
  `no ${inGit ? "branches, commits, " : ""}file or test names. Leave the line out when nothing changes for the user.\n\n`;

// Where a task works, the one sentence that differs between the box and a machine (whose folder and branch the box doesn't know).
const MACHINE_WHERE =
  "You are working in an isolated git checkout in your current folder, on a branch of its own.\n" +
  "Stay on that branch: only its commits are sent back. To continue another branch, get it with `git_fetch` (its `branch`) and merge it into yours.\n";
// (the earlier wordings are stored in running jobs' prompts, and `boxAgain` still replaces them: the longer one first)
const MACHINE_WHERE_NEXT = `${MACHINE_WHERE}Run tests directly here, not through fs-run: this machine has no key for it.\n`;
const MACHINE_WHERE_WAS =
  "You are working in an isolated git checkout in your current folder, on a branch of its own.\n" +
  "Stay on that branch: only its commits are sent back. To continue another branch, get it with `git_fetch` (its `branch`) and merge it into yours.\n" +
  "Run tests directly here, not through fs-run: this machine has no key for it.\n" +
  'A command that ends with "Killed" or exit code 137 probably ran out of this machine\'s memory: run fewer things at once, ' +
  "and if it still doesn't fit, say so in your report.\n" +
  "Add new commits; don't amend or rebase commits already made. " +
  "If a commit holds a secret or private file, don't publish the branch; say so in your result.\n";
// The same, for a later round of a read-only task, which works in no branch of its own.
const FOLDER_NOTE = "Folders and files named in earlier rounds may not exist here.";
// A read-only task on a machine is told what it reads: a copy misses what git does, and a search there finds nothing without saying why.
const COPY = "It has a fresh copy of the project at its latest commit: git-ignored files and files outside the project aren't here.";
const COPY_NOTE = `${COPY} If something you need is missing, name it and end blocked, never "nothing found".`;
// (a routine's run is not left blocked: it is done again on the box, routines.mjs `needsBox`)
const COPY_NOTE_ROUTINE = `${COPY} If something you need is missing, call \`routine_report\` with \`needsBox\`, never "nothing found".`;
const FOLDER_ON_MACHINE = `This round runs on a separate machine. ${COPY_NOTE} ${FOLDER_NOTE}`;
const FOLDER_ON_BOX = `This round runs on Manta's box, in the project's folder. ${FOLDER_NOTE}`;
const boxWhere = (worktree, branch) =>
  `You are working in an isolated git worktree at ${worktree}, on branch ${branch}.\n` +
  `Put scratch files in ${taskScratchDir(worktree)}, not /tmp/opencode: your commands' TMPDIR is its tmp/ folder.\n` +
  "All of it is deleted when the task ends; commit what must stay.\n";

/**
 * The opening prompt injected into the child session. The git paragraph is
 * omitted entirely when `worktree` is null (parent cwd was not a repo). Do not
 * add anything else and do not make it configurable.
 */
export function buildJobPrompt({ prompt, worktree, branch, baseLine = "", ceilingMs, readOnly = false, canRun = false, allowPr = true, autonomy = "", specialist = false, machine = false }) {
  // a job in its own worktree opens with where its branch started (a stale or fallback start says so)
  const head = ((worktree || machine) && baseLine ? `${baseLine}\n\n` : "") + String(prompt ?? "").trim();
  const limit = formatDuration(Number.isFinite(ceilingMs) && ceilingMs > 0 ? ceilingMs : DEFAULT_CEILING_MS);
  // Only a job in its own worktree is told to commit: a read-only job changes nothing, and a job in a folder with no worktree
  // is told nothing about git (it works out for itself what the folder is).
  const budget =
    `Time: this job is stopped after ${limit} of work (and earlier if it makes no\n` +
    (readOnly || (!worktree && !machine)
      ? "progress for 15 minutes).\n\n"
      : "progress for 15 minutes). Commit your work as you go so nothing is lost if it\n" + "is stopped.\n\n") +
    "Progress: keep your todo list current — it is shown to the user as your\n" +
    "progress. At each plan step call progress_report with a one-line label; when\n" +
    "you find or finish something the user would want to know, add it as a\n" +
    "milestone. If you need the user to decide, use the question tool. It returns at once\n" +
    "with a note that the question is waiting; keep working on what doesn't depend on the\n" +
    "answer. The answer arrives later as a message from the user. Put what you found and\n" +
    'what you recommend in the question itself (mark the option you recommend "(Recommended)").\n\n' +
    // (only a task that can run commands has a command to leave behind)
    (readOnly && !canRun
      ? ""
      : "If a command you started in the background is still running when your turn ends, you are not done yet: you are woken when it ends,\n" +
        "and your last message then is your result. After an hour of waiting, what still runs is stopped and you get one last turn to save your\n" +
        "work and say what is unverified; then your task ends. Give a server\n" +
        "a timeout, or stop it before you finish.\n\n");
  // a specialist's task (Agents Phase 3): what needs the user's go-ahead and what is not allowed
  const autonomySection = typeof autonomy === "string" && autonomy.trim() ? `${autonomy.trim()}\n\n` : "";
  // a specialist's one line on `deliver` (work modes W6): what the user should paste or read is handed over, not left in the transcript
  const deliverLine = specialist ? DELIVER_LINE : "";
  if (!worktree && (!machine || readOnly)) { // (a read-only task says the same on a machine)
    return (
      head +
      "\n\n---\n" +
      "You are running as a background job. The user is not watching this session and\n" +
      "cannot see your intermediate output — only your final message is reported back.\n\n" +
      // (`canRun`: a routine's read-only run still runs commands — only its edit tools are denied)
      (readOnly ? (canRun ? "You can read, search and run commands, but you cannot edit files.\n\n" : "You can read and search, but you cannot edit files or run commands.\n\n") : "") +
      autonomySection +
      deliverLine +
      budget +
      (readOnly ? "" : resultLineAsk(false)) +
      (readOnly
        ? specialist
          ? "When you are done, write a short summary of what you found and recommend."
          : "When you are done, end with your answer: a short summary of what you found and recommend."
        : specialist
          ? "When you are done, write a short summary of what you changed and why."
          : "When you are done, end with a short summary of what you changed and why.")
    );
  }
  return (
    head +
    "\n\n---\n" +
    "You are running as a background job. The user is not watching this session and\n" +
    "cannot see your intermediate output — only your final message is reported back.\n\n" +
    (machine ? MACHINE_WHERE : boxWhere(worktree, branch)) +
    "Commit your work to that branch before you finish. " +
    (allowPr
      ? "You may open a draft pull\n" +
        "request for it (never a non-draft one without a human confirming), but you may\n" +
        "never merge, never force-push, and never touch any other checkout.\n" +
        // publishing goes through Manta (agent-isolation spec, US-7): it pushes with the owner's credentials, under its own branch rules
        "To publish it, use the git_publish tool: Manta pushes the branch and opens the draft pull request. Use git_fetch, not git fetch, to get\n" +
        "the remote's latest work (and, naming it in `branch`, another task's branch of this project).\n\n"
      : // An instruction, not an enforcement: the shell grants are unchanged, so a job could still run `gh pr create`.
        "Do not open pull requests; the lead and the user decide what ships.\n" +
        "Never merge, never force-push, and never touch any other checkout.\n" +
        "To publish the branch (no pull request), use the git_publish tool: Manta pushes it. Use git_fetch, not git fetch, to get the remote's\n" +
        "latest work (and, naming it in `branch`, another task's branch of this project).\n\n") +
    autonomySection +
    deliverLine +
    budget +
    (readOnly ? "" : resultLineAsk(true)) +
    (specialist ? "When you are done, write a short summary of what you changed and why." : "When you are done, end with a short summary of what you changed and why.")
  );
}

// A failed result names its item, so the next attempt lands on it. A launch that never started has no session to continue.
function failedItemLine(job) {
  const item = `#${job.item.number}`;
  return job.launchState === "never_started"
    ? `Item: ${item}. To try again, name item ${item} on the new task.`
    : `Item: ${item}. To try again, continue this job (${job.id}), or name item ${item} on a new task.`;
}

function liveMachineLine(job) {
  const m = job.machine?.key === job.place.key ? job.machine : null;
  return runningLine(m, { commands: m?.commands, others: m?.others, ageMs: Date.now() - (m?.receivedAt ?? 0) });
}

// What the task's machine had and used (src/shared/machineHealth.mjs), written here so it doesn't depend on the task's model.
function resultMachineLine(job) {
  if (!job?.childSessionID || job.launchState === "never_started") return null;
  if (!offBox(job)) return BOX_LINE;
  const m = job.machine?.key === job.place.key ? job.machine : null;
  const silentMs = m && !m.final ? (job.finishedAt ?? m.receivedAt) - m.receivedAt : null;
  return resultLine(m, { commands: m?.commands, others: m?.others, silentMs });
}

// A command still running after its call returned: started in the background, or moved there.
const wentToBackground = (state) => state?.input?.background === true || (state?.status === "completed" && state?.metadata?.status === "running");

/**
 * The commands the kills of `health` happened under, as the machine's line shows them: the whole command goes through the secret scanner, then
 * its first line is cut to 80 characters; one the scanner couldn't check is left out. `others`: more may have been running than is named (a
 * kill with an id the conversation doesn't hold, as a helper's, or with none; or a background command in this round).
 */
async function killCommands(job, calls, deps) {
  const wanted = new Set(calls.flatMap((c) => c.callIds));
  if (!wanted.size) return { commands: [], others: false };
  let messages = [];
  try {
    messages = (await deps.listMessages(job.childSessionID)) ?? [];
  } catch (e) {
    console.warn(`[delegate] ${job.id}: the commands of a memory kill can't be read: ${e?.message ?? e}`); // the count still stands
  }
  const partsOf = (message) => message.parts ?? message.content ?? [];
  const found = messages
    .flatMap(partsOf)
    .map((part) => ({ id: part?.callID ?? part?.id, command: part?.state?.input?.command }))
    .filter((x) => wanted.has(x.id) && typeof x.command === "string");
  const shown = (await scanCommands(found, deps)).filter((x) => x.command !== COMMAND_WITHHELD);
  const start = messages.findIndex((m) => m.info?.id === job.launch?.messageId); // (not found: the whole conversation)
  const background = messages.slice(Math.max(0, start)).flatMap(partsOf).some((part) => wentToBackground(part?.state));
  return {
    commands: [...new Set(shown.map((x) => firstLine(redactCommandSecrets(x.command), 80)))].slice(-10),
    others: background || calls.some((c) => !c.callIds.length) || new Set(shown.map((x) => x.id)).size < wanted.size,
  };
}

/** A machine's reading as the task's record keeps it: the latest only, with the commands a kill ran under. */
async function machineRecord(job, health, final, deps) {
  const clean = cleanHealth(health);
  if (!clean) return null;
  // (a minute on, with no further kill, the commands are the ones already found)
  const known = job.machine?.key === job.place.key && job.machine.kills.count === clean.kills.count && job.machine.commands ? job.machine : null;
  const { commands, others } = known ?? (await killCommands(job, clean.kills.calls, deps));
  // (the ids have served: the record stays small)
  return { ...clean, kills: { count: clean.kills.count, calls: [] }, key: job.place.key, receivedAt: (deps.now ?? (() => Date.now()))(), ...(commands.length ? { commands, ...(others ? { others: true } : {}) } : {}), ...(final ? { final: true } : {}) };
}

async function remoteHealth(key, health, deps) {
  const job = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.status === "running" && j.place?.key === key);
  if (!job) return;
  const machine = await machineRecord(job, health, false, deps);
  if (machine) await patchJob(job.id, { machine }, deps, { onlyIf: (j) => j.status === "running" && j.place?.key === key });
}

/**
 * The completion message delivered to the parent session. The Branch/Worktree
 * lines are omitted when there is no worktree. On failure `<result>` is
 * replaced by `Error: <error>`. A job that ended `done` while its model state was
 * `blocked` says "needs a decision" instead of "ended"; a job ended by the engine
 * (stalled / time limit) carries a `Reason:` line; milestones the job reported
 * are listed. Built from the record alone, so a retry (or `clearProgress`) can't change it.
 */
export function buildCompletionText(job) {
  const name = job?.name ?? "";
  const status = job?.status ?? "done";
  // the box's own word for a normal end is "ended": what the work amounts to is the agent's to say (its own line below)
  const word = status === "done" ? (job?.endedBlocked === true ? "needs a decision" : "ended") : status;
  const lines = [`[background job "${name}" ${word}]`];
  // a task an agent started from its own conversation says which project it ran in (the agent's report names it)
  if (typeof job?.project?.name === "string" && job.project.name) lines.push(`Project: ${job.project.name.replace(/[\r\n]+/g, " ")}`);
  // the agent's own one-liner, then what the box saw still running when the job ended (a fact, never a verdict)
  if (status === "done" && job?.endedBlocked !== true && typeof job?.endLine === "string" && job.endLine) lines.push(`${END_LINE_PREFIX}${job.endLine}`);
  lines.push(...commandsLines(job?.commandsAtEnd, job?.finishedAt));
  if (job?.worktree) {
    const changed = job?.filesChanged == null ? "0" : String(job.filesChanged);
    lines.push(`Branch: ${job.branch ?? ""} (${changed} files changed)`);
    lines.push(`Worktree: ${job.worktree}`);
  } else if (onMachine(job) && job.branch) {
    lines.push(`Branch: ${job.branch} (${job.filesChanged ?? (status === "done" ? "unknown" : 0)} files changed)`);
  }
  if (onMachine(job) && job.place.note) lines.push(job.place.note);
  const machineLine = resultMachineLine(job);
  if (machineLine) lines.push(machineLine);
  // the warning of the cut-off round this one resumed: that round posted nothing
  if (job?.cutWarning && job.cutWarning !== job.place?.note) lines.push(job.cutWarning);
  if (job?.endReason) {
    lines.push(`Reason: ${job?.error ?? ""}`);
    const last = finalHeadline(job);
    if (last && !String(job?.error ?? "").includes(last)) lines.push(`Last status: ${last}`);
  }
  const milestones = Array.isArray(job?.jobProgress?.milestones) ? job.jobProgress.milestones : [];
  if (milestones.length > 0) {
    lines.push("Milestones:");
    for (const m of milestones) lines.push(`- ${m.text}`);
  }
  // a specialist's actions the user asked to hear about / that its autonomy settings blocked (spec Phase 3 §5)
  // (a specialist that left its report out is only called out on a finished task: a failed one has nothing to report)
  lines.push(
    ...actionLines({
      toldActions: job?.toldActions,
      blockedActions: job?.blockedActions,
      exceededActions: job?.exceededActions,
      // (a task that asked the user was interrupted: it owes no report of its own)
      selfReport: job?.specialist === true && status === "done" && !job?.decision ? job?.selfReport : undefined,
    }),
  );
  if (status === "failed" && job?.item) lines.push(failedItemLine(job));
  lines.push("");
  if (status === "failed" || status === "stopped") {
    lines.push(`Error: ${job?.error ?? ""}`);
    if (job?.helperCut) lines.push("This helper is not restarted by itself. Start it again if you still need it.");
    if (status === "failed" && job?.result) lines.push("", "Its last report before that:", String(job.result));
  } else {
    lines.push(String(job?.result ?? ""));
  }
  // a task that asked the user (the question tool): the question, written by the server (the lead puts it to the user, never answers it)
  if (status === "done" && job?.endedBlocked === true && job?.decision) lines.push("", ...decisionLines(job.decision));
  // a task that ended with a question of its own still open: the server says the answer will continue it (the lead never asks it again)
  if (status === "done" && Array.isArray(job?.waiting) && job.waiting.length > 0) {
    lines.push("", ...job.waiting.map((q) => waitingLine([q])).filter(Boolean));
  }
  // an Architect task: what the server did with each proposal, written by the server (the lead relays it, never guesses it)
  const outcome = Array.isArray(job?.architectOutcome) ? job.architectOutcome.filter((l) => typeof l === "string" && l) : [];
  if (outcome.length > 0) lines.push("", ...outcome);
  return lines.join("\n");
}

// A tool part that has reached `completed` or `error` (the lifecycle adapter
// reports each finished tool in this shape). This is the step boundary at
// which a `pauseRequested` job's session is safely interrupted — the current
// tool has already finished, so no tool's half-written work is lost (spec
// §11.6-1: "aborted ... at its next completed-tool-part boundary"). Pure.
export function isToolStepBoundary(part) {
  if (!part || typeof part !== "object") return false;
  return part.type === "tool" && (part.state?.status === "completed" || part.state?.status === "error");
}

// Derive the job name from the first four whitespace-separated words of the
// prompt, slugified. Pure.
export function deriveName(prompt) {
  const words = String(prompt ?? "").trim().split(/\s+/).slice(0, 4).join(" ");
  return slugifyProjectName(words) || "background";
}

// ---------------------------------------------------------------------------
// Pre-flight permission ruleset (BET-418 §A)
//
// A background job is created with a permission ruleset so it NEVER asks the
// user anything once running (asking would hang the job until the 30-min
// timeout, since BET-380's parent-panel routing is gone). The model declares
// the access it needs via the `delegate` tool's `tools` argument
// (`[{permission, pattern}]`, action defaults to "allow"). This builder
// normalizes the entries and appends the MANDATORY catch-all
// `{permission:"*", pattern:"**", action:"deny"}` — if an unmatched tool
// resolved to `ask`, the job would hang exactly as before. Pure + exported
// for unit tests.
//
// Returns null when the input is empty (no tools requested) — callers decide
// whether to skip the ruleset entirely (trust mode / no tools) or to still
// apply the catch-all deny alone.
// ---------------------------------------------------------------------------
// opencode's permission KEYS are not its tool names. Measured against the
// installed binary (1.18.x): `write`, `edit` and `apply_patch` all ask under
// the single key "edit" — there is no "write" or "apply_patch" key at all — and
// `glob` / `grep` / `lsp` each ask under their own key, not "read". A grant
// spelled by tool name ("write", the example the delegate tool itself gives)
// therefore matched nothing, and the job's every write fell through to the
// catch-all deny. Each grant is expanded to the keys that tool family really
// asks under.
const PERMISSION_ALIASES = {
  write: ["edit"],
  edit: ["edit"],
  apply_patch: ["edit"],
  patch: ["edit"],
  multiedit: ["edit"],
  read: ["read", "glob", "grep", "lsp"],
  list: ["read", "glob"],
  ls: ["read", "glob"],
};

// Grants broad enough that the job is clearly meant to work on files, so it
// also needs to reach files OUTSIDE its worktree. opencode gates every path
// outside the session directory behind `external_directory`, and the
// catch-all deny (which sits AFTER opencode's own defaults) overrides the
// box-level `external_directory: allow`. Jobs routinely read the source repo,
// write scratch files under /tmp/opencode and re-read truncated tool output —
// all outside the worktree — so every such call was refused. Granting bash or
// edit/read with an unscoped pattern already lets the job touch any path
// through the shell; the external_directory check is a path heuristic, not a
// boundary, so it follows the grant instead of contradicting it.
const FILE_FAMILY = new Set(["bash", "edit", "read"]);
const isBroadPattern = (p) => p === "*" || p === "**" || p === "**/*" || p === "/**";

// The real opencode permission keys a declared grant name resolves to.
export function permissionKeysFor(permission) {
  return PERMISSION_ALIASES[permission] ?? [permission];
}

export function buildPermissionRuleset(tools, { home = homedir() } = {}) {
  const input = Array.isArray(tools) ? tools : [];
  const rules = [];
  for (const t of input) {
    if (!t || typeof t !== "object") continue;
    const permission = typeof t.permission === "string" ? t.permission : null;
    const pattern = typeof t.pattern === "string" ? t.pattern : null;
    if (!permission || !pattern) continue;
    const action = t.action === "deny" ? "deny" : "allow";
    const keys = permissionKeysFor(permission);
    for (const key of keys) rules.push({ permission: key, pattern, action });
  }
  // Implied allows, placed BEFORE the declared rules so an explicit deny the
  // model (or the user, editing the approval card) wrote still wins under
  // last-match-wins.
  const implied = [];
  if (rules.length > 0) {
    // Internal bookkeeping, never a side effect outside the session: a job
    // that can't keep a todo list just fails its first planning step.
    implied.push({ permission: "todowrite", pattern: "*", action: "allow" });
    // opencode's own defaults, re-stated because the catch-all deny shadows
    // them: truncated tool output is saved under tool-output/ and the model is
    // told to read it back from there.
    implied.push({ permission: "external_directory", pattern: `${home}/.local/share/opencode/tool-output/*`, action: "allow" });
    implied.push({ permission: "external_directory", pattern: "/tmp/opencode/*", action: "allow" });
  }
  if (rules.some((r) => r.action === "allow" && FILE_FAMILY.has(r.permission) && isBroadPattern(r.pattern))) {
    implied.push({ permission: "external_directory", pattern: "*", action: "allow" });
  }
  if (rules.some((r) => r.action === "allow" && r.permission === "read")) {
    implied.push({ permission: "skill", pattern: "*", action: "allow" });
  }
  rules.unshift(...implied);
  // De-dup identical rules (model may repeat), keeping the LAST occurrence:
  // under last-match-wins a later copy may be what overrides an intervening
  // rule, so dropping it would flip the outcome.
  const lastIndex = new Map();
  rules.forEach((r, i) => lastIndex.set(`${r.permission}\u0000${r.pattern}\u0000${r.action}`, i));
  const deduped = rules.filter((r, i) => lastIndex.get(`${r.permission}\u0000${r.pattern}\u0000${r.action}`) === i);
  // The catch-all deny MUST be FIRST, with the specific allows after it.
  //
  // opencode resolves a tool call against this list LAST-MATCH-WINS, which is
  // the opposite of what this originally assumed. Appending the catch-all last
  // meant `{permission:"*", pattern:"**", action:"deny"}` matched every call
  // and won over every allow that preceded it — so a delegated job could not
  // run a SINGLE tool, whatever it had been granted. The job then burned a
  // worktree, a window and a model session doing nothing but reporting that it
  // was denied.
  //
  // Verified against the running opencode (v1.15.12) rather than reasoned
  // about, because the API accepts either order silently:
  //   [bash ** allow, * ** deny] → bash DENIED ("a rule prevents you…")
  //   [* ** deny, bash ** allow] → bash COMPLETED
  // opencode also prepends its own `{permission:"*", pattern:"*",
  // action:"allow"}` default ahead of whatever we send, which is why an
  // explicit catch-all deny is still required to stop an ungranted tool from
  // resolving to allow/ask — it just has to sit UNDER the grants, not over
  // them.
  return [{ permission: "*", pattern: "**", action: "deny" }, ...deduped];
}

/**
 * The ruleset a Manta-owned job child is created with (spec 2026-11-14 A5): a job cannot wait on a person, so a trailing `question`
 * deny is present unless `allowQuestion` (last-match-wins keeps it above any grant). Idempotent. Every Manta-owned job is created with
 * `allowQuestion` (spec 2026-12-15 FR-7): it may use the standard `question` tool; the server answers the form at once with a note and
 * keeps the question for the user (`handleQuestion`), so the job never waits on a person.
 */
export function normalizeJobRuleset(rules, { allowQuestion = false } = {}) {
  const list = (Array.isArray(rules) ? rules : []).filter(
    (r) => !(r?.permission === "question" && r?.pattern === "*" && r?.action === "deny"),
  );
  if (!allowQuestion) return [...list, { permission: "question", pattern: "*", action: "deny" }];
  // A ruleset that opens with the catch-all deny shadows every tool it doesn't grant, the question tool too: grant it, right under that deny (last match wins).
  const first = list[0];
  const denyFirst = first?.permission === "*" && first.pattern === "**" && first.action === "deny";
  if (!denyFirst || list.some((r) => r?.permission === "question" && r.pattern === "*" && r.action === "allow")) return list;
  // (with `question_withdraw`, so the job can take its own card down)
  return withToolAllows(list, ["question", "question_withdraw"]);
}

/**
 * The ruleset of an agent job that works in the chat's own folder (`isolation: "none"`): deny by default, then
 * only read-side tools, the todo list, progress reports and the agent's own folder (its skills / briefs). No bash,
 * no edit. The catch-all deny is FIRST (last match wins). Pure.
 */
export function buildReadOnlyAgentRuleset({ agentDir, home = homedir() } = {}) {
  const allow = (permission, pattern = "**") => ({ permission, pattern, action: "allow" });
  const rules = [
    { permission: "*", pattern: "**", action: "deny" },
    allow("read"),
    allow("glob"),
    allow("grep"),
    allow("list"),
    allow("webfetch"),
    allow("websearch"),
    allow("todowrite", "*"),
    allow("progress_report", "*"),
    // the research tools and the shared research library: every agent checks what is already known before outside work
    ...SPECIALIST_TASK_TOOLS.map((t) => allow(t, "*")),
    allow("external_directory", `${home}/.local/share/opencode/tool-output/*`),
    // files attached to the request (promptAttachments.mjs)
    allow("external_directory", keptFilesPattern()),
  ];
  if (agentDir) rules.push(allow("external_directory", `${String(agentDir).replace(/\/+$/, "")}/**`));
  return rules;
}

/**
 * `rules` (a specialist task's base ruleset) with the research tools allowed, once, right under the leading catch-all deny
 * (last match wins). Idempotent. A grant list the user edited on the approval card carries no research tools, so they are
 * added here: they are not a file or shell permission.
 */
export function withResearchToolAllows(rules) {
  return withToolAllows(rules, SPECIALIST_TASK_TOOLS);
}

/** A handed-off task with a shell gets these by default; secretAccess.mjs cuts what they reach to shared and its own project's. */
export const SECRET_TOOLS = Object.freeze(["secrets_list", "secrets_provide"]);

/** The tools a job that works in its own worktree uses to publish and fetch through Manta (agent-isolation spec FR-015 / FR-016); the job prompt tells it to use them. */
export const GIT_PUBLISH_TOOLS = Object.freeze(["git_publish", "git_fetch"]);
/** `rules` with `git_publish` and `git_fetch` allowed, once, under the leading catch-all deny. Idempotent. Only for a job with a worktree: a read-only job gets nothing. */
export function withGitToolAllows(rules) {
  return withToolAllows(rules, GIT_PUBLISH_TOOLS);
}

function withToolAllows(rules, tools) {
  const list = Array.isArray(rules) ? rules : [];
  const missing = tools.filter((t) => !list.some((r) => r?.permission === t && r.pattern === "*" && r.action === "allow"));
  if (missing.length === 0) return list;
  const adds = missing.map((t) => ({ permission: t, pattern: "*", action: "allow" }));
  const first = list[0];
  const denyFirst = first?.permission === "*" && first.pattern === "**" && first.action === "deny";
  return denyFirst ? [first, ...adds, ...list.slice(1)] : [...adds, ...list];
}

// The tools the Architect's task may call, besides reading and searching (Agents Phase 5A §4.2).
const ARCHITECT_TOOL_ALLOWS = ["read", "glob", "grep", "list", "websearch"];
const ARCHITECT_PLUGIN_TOOLS = [...SPECIALIST_TASK_TOOLS, ...ARCHITECT_TRIAL_TOOLS, ...ARCHITECT_SKILL_TOOLS, "model_list", "agent_propose"];

/**
 * The ruleset of the Architect's task, built for launch AND resume by this one function (spec §4.2). Last match wins, so:
 * a catch-all deny FIRST; then only the allows (read-side tools, the todo list, progress reports, the four Architect tools,
 * and `external_directory` for the agent's own folder and the tool-output folder); then `jobRules` with `noSecrets` (the
 * protected files and ALL handed-secret exceptions omitted, so `~/.manta-secrets` stays fully denied, even to read, glob and
 * grep); last, explicit denies for bash, edit, write, patch and webfetch. Pure.
 */
export function buildArchitectRuleset({ policy, agentDir = null, home = homedir(), projectPatterns = [], sessionID } = {}) {
  const allow = (permission, pattern = "**") => ({ permission, pattern, action: "allow" });
  const deny = (permission, pattern) => ({ permission, pattern, action: "deny" });
  const rules = [
    { permission: "*", pattern: "**", action: "deny" },
    ...ARCHITECT_TOOL_ALLOWS.map((p) => allow(p)),
    allow("todowrite", "*"),
    allow("progress_report", "*"),
    ...ARCHITECT_PLUGIN_TOOLS.map((p) => allow(p, "*")),
    allow("external_directory", `${home}/.local/share/opencode/tool-output/*`),
    // files attached to the request (promptAttachments.mjs)
    allow("external_directory", keptFilesPattern()),
  ];
  if (agentDir) rules.push(allow("external_directory", `${String(agentDir).replace(/\/+$/, "")}/**`));
  rules.push(...jobRules(policy, { home, agentDir, projectPatterns, sessionID, noSecrets: true }));
  for (const permission of ["bash", "edit", "write", "patch", "webfetch"]) rules.push(deny(permission, "*"), deny(permission, "**"));
  return rules;
}

/**
 * The ruleset of an agent job in its own worktree (`isolation: "worktree"`): it edits code, so the same grants the
 * forge-triggered implementation jobs get, plus the progress tool.
 */
export const WORKTREE_AGENT_GRANTS = Object.freeze([
  Object.freeze({ permission: "bash", pattern: "**" }),
  Object.freeze({ permission: "write", pattern: "**" }),
  Object.freeze({ permission: "edit", pattern: "**" }),
  Object.freeze({ permission: "read", pattern: "**" }),
  Object.freeze({ permission: "webfetch", pattern: "**" }),
  Object.freeze({ permission: "websearch", pattern: "**" }),
  Object.freeze({ permission: "progress_report", pattern: "*" }),
]);

export function buildWorktreeAgentRuleset({ home = homedir() } = {}) {
  return withGitToolAllows(withResearchToolAllows(buildPermissionRuleset(WORKTREE_AGENT_GRANTS.map((g) => ({ ...g })), { home })));
}

// Find the tmux session that owns a given opencode sessionID. Mirrors the
// renderer's resolveSessionOwner (src/renderer/store.ts) — the server-side
// equivalent the spec calls for. Returns { tmuxSession, windowIndex, cwd } or
// null.
export function resolveOwner(projects, sessionID) {
  if (!Array.isArray(projects) || !sessionID) return null;
  for (const p of projects) {
    const w = (p.windows || []).find((x) => x.opencodeSessionId === sessionID);
    if (w) {
      return {
        tmuxSession: p.tmuxSession,
        windowIndex: w.index,
        cwd: w.paneCurrentPath || p.defaultCwd || "~",
      };
    }
  }
  return null;
}

// The asking chat's window, or, after a handoff took its window away, the one of a session that replaced it (the newest first).
function resolveChainOwner(projects, sessionID, deps) {
  for (const sid of [sessionID, ...[...(deps.replacementChain?.(sessionID) ?? [])].reverse()]) {
    const owner = resolveOwner(projects, sid);
    if (owner) return owner;
  }
  return null;
}

// The workspace of the main conversation behind an ask's working conversation (`deps.mainSessionOf`): the last place to look, as such a
// conversation has no window and its folder may be held by none.
function mainConversationOwner(projects, sessionID, deps) {
  const main = deps.mainSessionOf?.(sessionID);
  return main && main !== sessionID ? resolveChainOwner(projects, main, deps) : null;
}

// The tmux session (workspace) that holds a folder: the one whose first folder or a window's folder IS it, else the one with the
// deepest window / folder that contains it (a worktree of the project, a subfolder). Used when the asking chat has no window of its
// own — its window was given to another chat or closed — so the job's window still lands in the project the work is for. Pure.
export function resolveDirectoryOwner(projects, directory) {
  if (!Array.isArray(projects) || typeof directory !== "string" || !directory) return null;
  const dir = directory.length > 1 ? directory.replace(/\/+$/, "") : directory;
  let best = null;
  for (const p of projects) {
    const paths = [p.defaultCwd, ...(p.windows || []).map((w) => w?.paneCurrentPath)].filter((x) => typeof x === "string" && x);
    for (const raw of paths) {
      const path = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
      const depth = path === dir ? Infinity : dir.startsWith(`${path}/`) ? path.length : -1;
      if (depth > (best?.depth ?? -1)) best = { depth, tmuxSession: p.tmuxSession };
    }
  }
  return best ? { tmuxSession: best.tmuxSession } : null;
}

// Resolve the real parent for a forge-triggered delegate job (BET-844, spec
// §3.4⑥). A forge event has no user session to inherit from, so the job's
// window must land in the tmux project on this box that OWNS the repo checkout
// being branched off. Returns { parentSessionID, tmuxSession, defaultCwd } —
// the opencode session id to place the job window under, the owning project,
// and the project's canonical directory (BET-1426: lets callers store the
// canonical cwd instead of the raw matched path) — or null when no tracked
// project wraps that directory. Pure.
export function resolveForgeOwner(projects, parentDirectory) {
  if (!Array.isArray(projects) || typeof parentDirectory !== "string" || !parentDirectory) return null;
  for (const p of projects) {
    const windows = p.windows || [];
    const ownsDir =
      (typeof p.defaultCwd === "string" && p.defaultCwd === parentDirectory) ||
      windows.some(
        (w) =>
          typeof w?.paneCurrentPath === "string" &&
          (w.paneCurrentPath === parentDirectory || w.paneCurrentPath.startsWith(parentDirectory + "/")),
      );
    if (!ownsDir) continue;
    const win = windows.find((w) => w?.opencodeSessionId) ?? windows[0];
    if (!win?.opencodeSessionId) return null;
    return {
      parentSessionID: win.opencodeSessionId,
      tmuxSession: p.tmuxSession,
      defaultCwd: typeof p.defaultCwd === "string" && p.defaultCwd ? p.defaultCwd : null,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// List / get
// ---------------------------------------------------------------------------

// A record written before the session tree may still carry the retired `displayParentID`: nothing reads it, and
// it is never sent on. `basePermission` is the specialist task's ruleset before autonomy (kept to recompute it on a resume).
// `projectPatterns` (the project's own block rules) and `selfReport` (only drives a line of the result text) stay on the box too.
// `ending` / `continueAfter` / `gateFailed` are the ending gate's marks (spec 2026-11-26 §4.3): server-only.
// (`noSlot` is sent: the app counts the box's places with it, `takesBoxSlot`.)
function toWireRecord({ displayParentID: _retired, basePermission: _base, projectPatterns: _pp, projectSecrets: _ps, selfReport: _sr, ending: _e, continueAfter: _ca, gateFailed: _gf, neverRules: _never, queued: _queued, requeue: _rq, placeAttempt: _pa, reportedStarted: _rep, commandWait: _cw, stopOwed: _so, movedOnFrom: _mo, heldAtHour: _hh, askRef: _ar, askPending: _ap, askNote: _an, taskBrief: _tbr, noOwnRules: _nor, ...rest }) {
  // `modelUsed`: the model the task ran on ("provider/model"), for the cards and Fleet's Details
  const modelUsed = jobModelOf(rest);
  // (a resume in flight keeps the paused record's own copies in `launch.restore`)
  const restore = rest.launch?.restore;
  if (restore && typeof restore === "object") {
    const { projectPatterns: _rp, projectSecrets: _rps, selfReport: _rs, neverRules: _rn, ...kept } = restore;
    return { ...rest, launch: { ...rest.launch, restore: kept }, modelUsed };
  }
  return { ...rest, modelUsed };
}

// a result that carries a raw record (start / continue / resume) goes out the way a listed one does
// The tracker's launch (src/server/tracker): its dispatcher mints a task's ids when a label commits, so a crash between the label and
// the launch can neither lose the launch nor start a second task. `input.premint` carries those ids, `input.tracker` says which item and
// label the task serves (the tracker finds its handler's rights from it). Both are validated here; nothing else may name a job's id.
const PREMINT_ID = { jobId: /^job_[A-Za-z0-9-]{8,80}$/, childSessionId: /^ses_[A-Za-z0-9-]{8,80}$/, launchMessageId: /^msg_[A-Za-z0-9-]{8,80}$/, completionMessageId: /^msg_[A-Za-z0-9-]{8,80}$/ };
function premintOf(input) {
  const p = input?.premint;
  if (!p || typeof p !== "object") return null;
  return Object.entries(PREMINT_ID).every(([k, re]) => typeof p[k] === "string" && re.test(p[k])) ? { jobId: p.jobId, childSessionId: p.childSessionId, launchMessageId: p.launchMessageId, completionMessageId: p.completionMessageId } : null;
}
/** The topic a launch named and the user message its turn answers, when given (the lead's handoff checks the topic is its chat's before it starts). */
const topicStampOf = (input) => ({
  ...(typeof input?.topicId === "string" && input.topicId ? { topicId: input.topicId } : {}),
  ...(typeof input?.turnMessageId === "string" && input.turnMessageId ? { turnMessageId: input.turnMessageId } : {}),
});
/** The item a launch names, as the record keeps it (`{ item, project }`), or nothing. */
const itemRefOf = (input) => (typeof input?.itemRef?.item === "string" && input.itemRef.item ? { itemRef: { item: input.itemRef.item, project: typeof input.itemRef.project === "string" ? input.itemRef.project : null } } : {});
/**
 * What a launch says about the ask it serves (spec 2026-12-26-asks §2.4): the ask it names, its sub-line, and the run it carries on when the
 * record itself has no `continues`. Kept on the record as `askRef`, or nothing.
 */
const askRefOf = (input) => {
  const ref = Object.fromEntries(["ask", "now", "continues"].filter((k) => typeof input?.askRef?.[k] === "string" && input.askRef[k]).map((k) => [k, input.askRef[k]]));
  return Object.keys(ref).length ? { askRef: ref } : {};
};
/** The routine run a launch is the work of (`{routineId, runId}`), or null. Stamped on the record, the child session's metadata and the wire. */
function routineRefOf(input) {
  const r = input?.routine;
  return r && typeof r === "object" && typeof r.routineId === "string" && r.routineId && typeof r.runId === "string" && r.runId ? { routineId: r.routineId, runId: r.runId } : null;
}
function trackerRefOf(input) {
  const t = input?.tracker;
  if (!t || typeof t !== "object") return null;
  const keys = ["itemId", "labelId", "label", "dispatchId", "project"];
  return keys.every((k) => typeof t[k] === "string" && t[k]) && Number.isInteger(t.round) ? { itemId: t.itemId, labelId: t.labelId, label: t.label, round: t.round, dispatchId: t.dispatchId, project: t.project } : null;
}
export const TRACKER_TOOLS = Object.freeze(["tracker_file", "tracker_read", "tracker_suggest", "tracker_comment", "tracker_label", "tracker_set"]);
/** The tracker tools a task's ruleset lets through: every specialist's task may file, read, suggest and set (to close what it filed and clear what it asked: the box refuses the rest); a task the dispatcher started for a label may use all six (the box decides what each caller may do). */
const SPECIALIST_TRACKER_TOOLS = Object.freeze(["tracker_file", "tracker_read", "tracker_suggest", "tracker_set"]);
const trackerAllows = (job, { specialist = false, architect = false } = {}) =>
  trackerRefOf(job) || (specialist && !architect)
    ? (trackerRefOf(job) ? TRACKER_TOOLS : SPECIALIST_TRACKER_TOOLS).map((permission) => ({ permission, pattern: "*", action: "allow" }))
    : [];

// (`askNote`: the sentence a launch's answer carries when it couldn't be tied to an ask, or its sub-line was refused)
const wireResult = (res) => (res && typeof res === "object" && res.job && typeof res.job === "object" ? { ...res, job: toWireRecord(res.job), ...(res.job.askNote ? { askNote: res.job.askNote } : {}) } : res);

export async function listJobs({ sessionID, sessionIDs } = {}, { load = loadJobsShared, readAllProgress = defaultReadAllProgress, jobViews = null } = {}) {
  const jobs = await load();
  // `sessionIDs` (auto-handoff §6.3): the whole replacement chain of the asked-for session.
  const wanted = Array.isArray(sessionIDs) ? new Set(sessionIDs) : null;
  const scoped = wanted
    ? jobs.filter((j) => wanted.has(j.parentSessionID))
    : sessionID === undefined
      ? jobs
      : jobs.filter((j) => j.parentSessionID === sessionID);
  // Expose the child's live progress record on the job (BET-790 §5) so the
  // renderer's job card can show a live label instead of "Ruminating…" for
  // thirty minutes. Reads the SAME progress.json store — no second record or
  // event. Null when the job has no child session yet or never reported.
  // a queued task's place in line is its place among ALL queued work on the box (oldest first), not among this session's
  const line = queuedInOrder(jobs);
  // (read once per list: every task's record is in the one file)
  const reports = await readAllProgress();
  return scoped.map((j) => {
    // `permission` and `launch` are big and no reader of a list uses them: only the single-task answers carry them
    const { permission: _permission, launch: _launch, ...row } = toWireRecord(j);
    return {
      ...row,
      progress: j.childSessionID && !isQueued(j) ? (reports[j.childSessionID] ?? null) : null,
      ...(isQueued(j) ? queueFieldsOf(j, line) : {}),
      ...(jobViews ? { view: jobViews.viewFor(j) } : {}),
      // (only a machine has current figures to give)
      ...(j.status === "running" && offBox(j) ? { machineLine: liveMachineLine(j) } : {}),
    };
  });
}

/** What lists say about a queued record: its place in line and the plain words for it (`waiting`). */
function queueFieldsOf(job, line) {
  const queuePosition = line.findIndex((j) => j.id === job.id) + 1;
  return { queuePosition, waiting: waitingWords({ position: queuePosition, waitReason: job.waitReason }) };
}

export async function getJob(id, { load = loadJobsShared, readProgress = defaultReadProgress, jobViews = null } = {}) {
  const jobs = await load();
  const job = jobs.find((j) => j.id === id);
  if (!job) return null;
  return {
    ...toWireRecord(job),
    progress: job.childSessionID ? await readProgress(job.childSessionID) : null,
    ...(jobViews ? { view: jobViews.viewFor(job) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Owner resolution + adoptExistingSession — turning a session opencode (or a
// script) is already running into a sidebar row.
//
// resolveSessionOwner answers "which workspace hosts the row, and which session is its
// parent" for a session that may have NO window of its own.
// adoptExistingSession is the ONE place an adopted record is built: the
// reconciler, the background-`task` event path and command candidates all land
// here. One run = one record: a session that already has a terminal record gets
// a NEW record linked to it (`continues` / `supersededBy`), never a revived one.
// ---------------------------------------------------------------------------

const MAX_ANCESTOR_DEPTH = 8;

// Log a condition once per key per process (a repeating event / tick must not repeat the warning).
const warnedOnce = new Set();
function warnOnce(key, ...args) {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  while (warnedOnce.size > 500) warnedOnce.delete(warnedOnce.values().next().value);
  console.warn(...args);
}

const trimSlashes = (p) => (typeof p === "string" && p.length > 1 ? p.replace(/\/+$/, "") : p);

async function pathExistsVia(deps, p) {
  if (typeof p !== "string" || !p) return false;
  try {
    return !!(await (deps.pathExists ?? existsSync)(p));
  } catch {
    return false;
  }
}

function findStampedWindow(projects, childSessionID) {
  for (const p of Array.isArray(projects) ? projects : []) {
    const win = (p.windows || []).find((w) => w.opencodeSessionId === childSessionID);
    if (win) return { tmuxSession: p.tmuxSession, windowIndex: win.index };
  }
  return null;
}

// The tmux project that owns a directory: an exact match on a project's cwd or a window's
// path wins; otherwise the most specific project path that contains the directory; last, a
// window inside it (the same direction resolveForgeOwner matches). "/" never owns anything.
export function ownerByDirectory(projects, directory) {
  const dir = trimSlashes(directory);
  if (typeof dir !== "string" || !dir.startsWith("/")) return null;
  let best = null;
  for (const p of Array.isArray(projects) ? projects : []) {
    const paths = [p.defaultCwd, ...(p.windows || []).map((w) => w?.paneCurrentPath)].map(trimSlashes);
    for (const pp of paths) {
      if (typeof pp !== "string" || !pp.startsWith("/") || pp === "/") continue;
      let score = 0;
      if (pp === dir) score = 1_000_000 + pp.length;
      else if (dir.startsWith(pp + "/")) score = pp.length;
      else if (pp.startsWith(dir + "/")) score = 1;
      if (score > 0 && (!best || score > best.score)) best = { score, tmuxSession: p.tmuxSession };
    }
  }
  return best ? { tmuxSession: best.tmuxSession } : null;
}

/**
 * Which workspace (tmux session) should host the row of `sid`, and which window does it
 * nest under?
 *   1. walk `parentID` upward (max depth 8, cycle-safe): the first ancestor stamped on a
 *      window → that window's workspace, nested under that ancestor (`includeSelf` also
 *      accepts `sid` itself);
 *   2. else the tmux project that owns the session's directory (nested under nothing);
 *   3. else none.
 * Any unreadable read on the way → `unknown`: the caller skips this round without warning.
 *
 * @returns {Promise<{status:"ok", owner:{tmuxSession:string}, parentSessionID:string|null, cwd:string|null, sessionParentID:string|null, directory:string|null}|{status:"none"}|{status:"unknown"}>}
 */
export async function resolveSessionOwner(sid, deps = {}, { includeSelf = false, session = null } = {}) {
  const { readSession, listProjects } = deps;
  if (!sid || typeof listProjects !== "function") return { status: "unknown" };
  let projects;
  try {
    projects = await listProjects();
  } catch {
    return { status: "unknown" };
  }
  if (!Array.isArray(projects)) projects = [];
  const windowed = (id) => (id ? resolveOwner(projects, id) : null);
  if (includeSelf) {
    const own = windowed(sid);
    if (own) {
      return { status: "ok", owner: { tmuxSession: own.tmuxSession }, parentSessionID: sid, cwd: own.cwd ?? null, sessionParentID: null, directory: null };
    }
  }
  if (typeof readSession !== "function") return { status: "unknown" };

  let cur = sid;
  const seen = new Set([sid]);
  let sessionParentID = null;
  let directory = null;
  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH; depth++) {
    let rs;
    if (session && cur === sid) {
      rs = { state: "found", session };
    } else {
      try {
        rs = await readSession(cur);
      } catch {
        rs = { state: "unknown" };
      }
    }
    if (rs?.state === "unknown" || !rs) return { status: "unknown" };
    if (rs.state === "missing") {
      if (cur === sid) return { status: "unknown" };
      break; // an ancestor that no longer exists ends the walk
    }
    const s = rs.session ?? {};
    if (cur === sid) {
      directory = typeof s.directory === "string" && s.directory ? s.directory : null;
      sessionParentID = typeof s.parentID === "string" && s.parentID ? s.parentID : null;
    }
    const parent = typeof s.parentID === "string" && s.parentID ? s.parentID : null;
    if (!parent || seen.has(parent)) break;
    seen.add(parent);
    const own = windowed(parent);
    if (own) {
      return { status: "ok", owner: { tmuxSession: own.tmuxSession }, parentSessionID: parent, cwd: own.cwd ?? null, sessionParentID, directory };
    }
    cur = parent;
  }
  const byDir = ownerByDirectory(projects, directory);
  if (byDir) return { status: "ok", owner: byDir, parentSessionID: sessionParentID, cwd: directory, sessionParentID, directory };
  return { status: "none" };
}

/**
 * The task a record belongs to: the first round's job id. Every job stamps `rootJobId` at launch (its own id) and continuations / resumes
 * copy it; a record from before the field resolves through the Architect's stamp, else its own id. Questions, research usage and the
 * task side panel are all keyed by it, never by the child session.
 */
export function rootJobOf(job) {
  return job?.rootJobId ?? job?.architect?.rootJobId ?? job?.id;
}

/** The newest of some records of one run-chain: one nothing supersedes (else any), highest attempt as the tie-break. */
function newestOf(records) {
  const live = records.filter((j) => !j.supersededBy);
  const pool = live.length > 0 ? live : records;
  return pool.reduce((best, j) => (!best || (j.attempt ?? 1) > (best.attempt ?? 1) || ((j.attempt ?? 1) === (best.attempt ?? 1) && (j.createdAt ?? 0) >= (best.createdAt ?? 0)) ? j : best), null);
}

/** The newest round of a task. */
function newestRoundOf(jobs, rootJobId) {
  return newestOf((Array.isArray(jobs) ? jobs : []).filter((j) => rootJobOf(j) === rootJobId));
}

/** The newest record for a session: the one nothing supersedes (highest attempt as the tie-break). */
export function newestRecordFor(jobs, childSessionID) {
  return newestOf((Array.isArray(jobs) ? jobs : []).filter((j) => j?.childSessionID === childSessionID));
}

/**
 * Adopt a session that already exists into the job store (no window creation).
 *
 * Under `sessionResources(childSessionID)` then `jobsLock`: a session with a non-terminal
 * record is already adopted. Otherwise a NEW record is appended — linked to the session's
 * newest terminal record, which this helper finds ITSELF (`continues` / `supersededBy`, the
 * worktree transferred when it still exists on disk) — and a window stamped with the
 * session is reused if present, never created. opencode (or a script) owns the run and reports its own
 * result: `completionOwner:"opencode"`, so Manta posts none, except for a chat's helper cut off by a restart.
 *
 * @param {{ childSessionID:string, owner:{tmuxSession:string}, parentSessionID?:string|null, sessionParentID?:string|null,
 *           cwd?:string, parentDirectory?:string, name:string, prompt?:string, model?:string|null, origin:string, runStartedAt?:number }} input
 * @returns {Promise<{ok:true, job:object}|{ok:true, alreadyAdopted:true}|{ok:false, error:string}>}
 */
export async function adoptExistingSession(input, deps = {}) {
  const { load = loadJobs, save = saveJobs, publish, listProjects, now = () => Date.now() } = deps;
  const { childSessionID, owner, parentSessionID = null, sessionParentID = null, name, prompt = "", model = null, origin, runStartedAt } = input ?? {};
  if (!childSessionID || !owner?.tmuxSession) return { ok: false, error: "childSessionID and an owning workspace are required" };

  const adopted = await withSessionResources(childSessionID, () =>
    jobsLock.runExclusive(async () => {
      const jobs = await load();
      const records = jobs.filter((j) => j.childSessionID === childSessionID);
      // Idempotent — the detecting event / tick fires repeatedly.
      if (records.some((j) => !isTerminal(j))) return { ok: true, alreadyAdopted: true };
      const prev = newestRecordFor(records, childSessionID);
      // A late / replayed signal about a run that has already ended is not a new run.
      if (prev && runStartedAt != null && prev.finishedAt != null && runStartedAt < prev.finishedAt) {
        return { ok: true, alreadyAdopted: true, stale: true };
      }

      // Ownership transfer: the worktree travels with the session while it still exists.
      let worktree = null;
      let branch = null;
      let baseSha = null;
      if (prev?.worktree && (await pathExistsVia(deps, prev.worktree))) {
        worktree = prev.worktree;
        branch = prev.branch ?? null;
        baseSha = prev.baseSha ?? null;
      }

      // Keep a real parent directory for any inherited worktree's later cleanup.
      let cwd = input.cwd || input.parentDirectory;
      if (cwd && !(await pathExistsVia(deps, cwd))) {
        for (const alt of [worktree, prev?.parentDirectory, input.parentDirectory]) {
          if (alt && alt !== cwd && (await pathExistsVia(deps, alt))) {
            cwd = alt;
            break;
          }
        }
      }

      let tmuxSession = owner.tmuxSession;
      let windowIndex = null;
      try {
        const projects = typeof listProjects === "function" ? await listProjects() : [];
        const stamped = findStampedWindow(projects, childSessionID); // by stamp, never by a recorded index
        if (stamped) {
          tmuxSession = stamped.tmuxSession;
          windowIndex = stamped.windowIndex;
        }
      } catch (e) {
        return { ok: false, error: String(e?.message ?? e) };
      }
      // Adoption records work, not windows. Never claim a user-opened holder.

      const t = now();
      const adoptedId = genId();
      const job = {
        id: adoptedId,
        rootJobId: adoptedId,
        name,
        prompt,
        model: model ?? null,
        requestedModel: null,
        parentSessionID: parentSessionID ?? null,
        parentDirectory: input.parentDirectory ?? cwd ?? null,
        childSessionID,
        tmuxSession,
        windowIndex,
        worktree,
        branch,
        baseSha,
        origin,
        link: null,
        actor: "user",
        sweepAllowanceMs: null,
        permission: null,
        status: "running",
        activity: null,
        createdAt: t,
        startedAt: t,
        finishedAt: null,
        result: null,
        error: null,
        filesChanged: null,
        engine: "v2",
        completionOwner: "opencode",
        attempt: prev ? (prev.attempt ?? 1) + 1 : 1,
        continues: prev?.id ?? null,
        sessionParentID: sessionParentID ?? null,
        runStartedAt: runStartedAt ?? t,
        launchState: "running",
        submittedAt: null,
        completionMessageId: null,
        completionDelivery: null,
        extensions: [],
        endReason: null,
        endedBlocked: false,
        jobProgress: defaultJobProgress(),
      };
      const next = prev ? jobs.map((j) => (j.id === prev.id ? { ...j, supersededBy: job.id } : j)) : jobs;
      await save([...next, job]);
      deps.liveness?.rootChanged(job);
      if (prev) publish?.({ kind: "delegate.updated", payload: { id: prev.id, status: prev.status } });
      publish?.({ kind: "delegate.updated", payload: { id: job.id, status: "running" } });
      return { ok: true, job };
    }),
  );
  // an adopted session that continues a run (or was started from one's session) belongs to that run's item; any other is no launch of ours
  if (adopted?.ok && adopted.job) adopted.job = await bindRunFor(adopted.job, deps, { adopted: true });
  return adopted;
}

/**
 * The models a named model is checked against: the user's Sub-ticked (routable) catalogue. Every read is guarded, so a failure is an empty
 * catalogue (a structured model then passes through; free text matches nothing), never a throw.
 */
async function routableCatalog(deps) {
  const { listModels, configGet = async () => ({}) } = deps;
  let cfg = {};
  try {
    cfg = (await configGet()) ?? {};
  } catch {
    cfg = {};
  }
  try {
    const catalog = await listRoutableModels("sub", cfg, typeof listModels === "function" ? listModels : async () => []);
    return Array.isArray(catalog) ? catalog : [];
  } catch {
    return [];
  }
}

/**
 * Resolve a caller-NAMED delegate `model` (BET-1275 11b). The caller decided,
 * so the choice is honoured verbatim.
 *
 * A named model must STILL respect the user's Sub ticks (rule 3): the value is
 * validated against the SUB-ticked (routable) catalogue
 * (`listRoutableModels("sub", …)`), so a model the user unticked / deactivated
 * fails LOUDLY naming the closest candidates rather than silently running on
 * it. An empty catalogue (no routable models available / `listModels`
 * unavailable) has nothing to validate against — a structured `{providerID,
 * modelID}` passes through exactly as it did before the Sub rule existed.
 *
 * A structured `{providerID, modelID, variant?}` value is accepted as-is
 * (skips matching — a caller can send this shape). Free text is matched with
 * the SHARED fuzzy matcher (src/shared/modelGuide.mjs — the same one
 * app-control uses for manta_switch_model; do not write a second matcher).
 *
 * @param {string|{providerID:string, modelID:string, variant?:string}} model
 * @param {Array<object>} catalog  the Sub-ticked routable catalogue
 * @returns {{providerID:string, modelID:string, variant?:string}}
 * @throws {Error} naming the closest candidates when `model` matches nothing
 *   in the routable catalogue.
 */
export function resolveNamedModel(model, catalog) {
  const src = Array.isArray(catalog) ? catalog : [];
  if (model && typeof model === "object" && !Array.isArray(model)) {
    if (
      typeof model.providerID === "string" &&
      model.providerID &&
      typeof model.modelID === "string" &&
      model.modelID
    ) {
      const structured = { providerID: model.providerID, modelID: model.modelID };
      if (typeof model.variant === "string" && model.variant) {
        structured.variant = model.variant;
      }
      if (src.length > 0) {
        const present = src.some(
          (c) => c?.providerID === structured.providerID && c?.id === structured.modelID,
        );
        if (!present) {
          throw new Error(unroutableError(structured, src));
        }
      }
      return structured;
    }
    throw new Error("model must be free text or an object with string providerID and modelID.");
  }
  const query = typeof model === "string" ? model.trim() : "";
  if (!query) throw new Error("model must be free text or an object with string providerID and modelID.");
  const resolved = fuzzyMatchModel(query, src);
  if (!resolved) {
    throw new Error(noMatchError(model, src));
  }
  return { providerID: resolved.providerID, modelID: resolved.id };
}

// ---- reasoning effort (OpenCode calls a level a model "variant") ----
// A level is checked against the model that will run, from the levels OpenCode lists for it. Never dropped silently.

const cleanEffort = (v) => String(v ?? "").trim();

/**
 * `effort` on `target`: `{ model }` carrying the level as its variant, or `{ error }`, a plain sentence. `unsupported` is set
 * when the model is known and simply doesn't offer the level.
 */
async function withEffort(target, effort, deps) {
  let listed;
  try {
    listed = ((await deps.listModels?.()) ?? []).find((m) => m.providerID === target.providerID && m.id === target.modelID);
  } catch (e) {
    return { error: `Couldn't check effort "${effort}": ${e?.message ?? e}` };
  }
  const name = `${target.providerID}/${target.modelID}`;
  if (!listed) return { error: `Couldn't check effort "${effort}": "${name}" isn't in OpenCode's model list right now. Try again, or leave effort out.` };
  const levels = (listed.variants ?? []).map((v) => v.id);
  if (!levels.includes(effort)) {
    return {
      unsupported: name,
      error: levels.length
        ? `Model "${name}" has no effort level "${effort}". It has: ${levels.join(", ")}.`
        : `Model "${name}" has no effort levels, so effort can't be set for it. Leave effort out.`,
    };
  }
  return { model: { providerID: target.providerID, modelID: target.modelID, variant: effort } };
}

// An earlier round's level, carried to `model`: kept when the model has it, else the model's own default and a note that says so.
async function carryEffort(model, effort, deps) {
  const res = await withEffort(model, effort, deps);
  if (!res.unsupported) return res;
  return {
    model: { providerID: model.providerID, modelID: model.modelID },
    note: `"${res.unsupported}" has no effort level "${effort}", so this round uses the model's default effort.`,
  };
}

/**
 * The ticks a launch's model may pass on: the chat's when the box took the chat's own model for it (`chatModel: true`), either list when
 * that chat is an agent's own (`chatModel: "agent"`: the model may be the agent's, chosen for background work), else background work's.
 */
const ticksOf = (launch) => (launch?.chatModel === "agent" ? ["main", "sub"] : launch?.chatModel ? ["main"] : ["sub"]);
const chatModelMark = (agent) => (typeof agent === "string" && agent.startsWith(AGENT_PACKAGE_PREFIX) ? "agent" : true);

/** A launch on its chat's own model, marked with whose chat that is. A chat that can't be read counts as an ordinary one. */
async function withChatMark(input, deps) {
  if (input?.chatModel !== true) return input;
  const chat = await deps?.readSession?.(input.parentSessionID).catch(() => null);
  return { ...input, chatModel: chatModelMark(chat?.session?.agent) };
}

/** The sentence refusing a saved model that is gone, unticked or signed out (spec no-auto-model §3); null when it can run. */
async function unavailableModel(model, input, deps) {
  // free text is a new choice, checked against the ticks by `resolveNamedModel`
  const saved = typeof model === "string" ? parseModelString(model) : model;
  if (!saved?.providerID || !deps?.modelUnavailable) return null;
  let name;
  for (const ticks of ticksOf(input)) {
    name = await deps.modelUnavailable(saved, ticks);
    if (!name) return null;
  }
  const forWhat = input?.routine ? `the routine "${input.title ?? input.name ?? "this routine"}"` : (input?.agentName ?? "this task");
  return goneModel(name, forWhat);
}

// The closest models for a query that matched nothing. A whole "provider/model" key rarely appears inside an id, so when the plain
// query finds nothing its own words (split at every non-alphanumeric) are tried before giving up.
function closestModels(query, src) {
  const plain = suggestModels(query, src, 3);
  if (plain.length > 0) return plain;
  return suggestModels(String(query).split(/[^A-Za-z0-9]+/).filter(Boolean).join(" "), src, 3);
}

function candidateHint(query, src) {
  const suggestions = closestModels(query, src);
  if (!suggestions.length) return "";
  return ` Closest routable models: ${suggestions.map((s) => `${s.providerID}/${s.id}`).join(", ")}.`;
}

function noMatchError(model, src) {
  const suggestions = closestModels(String(model).trim(), src);
  const hint = suggestions.length
    ? ` Closest models: ${suggestions.map((s) => `${s.providerID}/${s.id}`).join(", ")}.`
    : " No models are currently routable (ticked) on this box.";
  return `No model matched "${model}".${hint}`;
}

function unroutableError(structured, src) {
  const hint = candidateHint(structured.modelID, src);
  return `Model "${structured.providerID}/${structured.modelID}" is not routable on this box (unticked or deactivated).${hint}`;
}

// The model deliver()/sendPrompt() accept is the structured shape
// {providerID, modelID} (opencode's sendPrompt reads `model.modelID`). A
// catalogue entry carries `.id`, not `.modelID`, so it has to be normalised
// into the deliver shape or the model override is silently dropped.
export function toDeliverModel(m) {
  if (!m) return null;
  const providerID = m?.providerID ?? "";
  const modelID = m?.modelID ?? m?.id ?? "";
  if (!providerID || !modelID) return null;
  const out = { providerID, modelID };
  if (typeof m?.variant === "string" && m.variant) out.variant = m.variant;
  return out;
}

/**
 * The model a refused task could go to (failed-tasks spec §7, "Use {model}"): the user's default model, when `allowed` keeps it, it
 * differs from the task's own and it can run now. Never used without the user's answer.
 * @returns {Promise<Array<{ providerID: string, modelID: string, name?: string }>>} the one pick, or none
 */
export async function pickOtherModel(job, allowed, deps) {
  const { configGet = async () => ({}), listModels = async () => [], listSnapshots = () => [] } = deps;
  const cfg = (await configGet()) ?? {};
  const def = toDeliverModel(cfg.defaultModel);
  if (!def || !allowed({ providerID: def.providerID, modelID: def.modelID })) return [];
  const last = lastModelOf(job ?? {});
  if (last?.providerID === def.providerID && last?.modelID === def.modelID) return [];
  const catalog = await listRoutableModels("sub", cfg, listModels);
  const hit = catalog.find((m) => m.providerID === def.providerID && m.id === def.modelID);
  if (!hit) return [];
  const services = {
    accounts: accountsFromSnapshots(listSnapshots()),
    health: healthFor([hit.providerID], deps.providerHealthState),
    endpointHealth: endpointHealthFor([hit], deps.endpointHealthSnapshot),
  };
  if (!modelUsability(hit, services, Date.now()).usable) return [];
  return [{ providerID: hit.providerID, modelID: hit.id, ...(hit.name ? { name: hit.name } : {}) }];
}

/** A forge rule's `do: delegate` launch: on the model of the project chat it runs under (none known: refused by `startJob`). */
export const forgeLaunch = (job, chatModel) => ({ ...job, ...(chatModel ? { model: chatModel, chatModel: true } : {}) });

// The two refusals every launch checks before it creates anything: nesting (no
// background job from inside a background job's session) and the box-wide cap.
// A session Manta merely observes (origin "observed") neither counts toward the cap nor
// makes its session a "background job" for nesting purposes.
function launchRefusal(jobs, parentSessionID, input, at) {
  if (jobs.find((j) => j.childSessionID === parentSessionID && countsTowardCap(j))) {
    return { ok: false, error: "a background job cannot start another background job" };
  }
  if (jobs.filter(countsTowardCap).length >= maxRunningJobs()) {
    return { ok: false, error: CAP_ERROR };
  }
  // The tracker's own launch keeps a lane for the work a person asked for: it holds at most `trackerMaxRunning()` slots, and it never takes
  // a slot that a queued chat task is waiting for. Both read as "no capacity", which the tracker already waits on.
  if (trackerRefOf(input) && trackerLaneFull(jobs, at)) return { ok: false, error: CAP_ERROR };
  return null;
}

// The tracker's lane: it holds at most `trackerMaxRunning()` slots and never takes one a queued chat task waits for. A launch and a resume of the
// tracker's task ask the same question.
const trackerLaneFull = (jobs, at) => jobs.filter((j) => countsTowardCap(j) && j.tracker).length >= trackerMaxRunning() || jobs.some((j) => waitsForSlot(j, at));
// Every cap a tracker launch can be refused by (`launchRefusal`'s two), as one question: may the tracker start a task now?
const trackerHasSlot = (jobs, at) => jobs.filter(countsTowardCap).length < maxRunningJobs() && !trackerLaneFull(jobs, at);

// ---- the queue: a launch a chat asked for that found the box full (`queueIfFull`) is a `queued` record until a slot frees ----
const isQueued = (j) => j?.status === "queued";
// a queued record held back by the budget waits for that, not for a slot: it does not block the tracker's launches
// (nor does one whose project's notes couldn't be loaded, until it is due to be tried again: `notesRetryAt`)
const notesHeld = (j, at) => (j.notesRetryAt ?? 0) > at;
const waitsForSlot = (j, at) => isQueued(j) && j.waitReason !== "budget" && !notesHeld(j, at);
// How long a record a machine could not take waits before it is offered to one again (a freed machine place ends the wait at once).
const MACHINE_RETRY_MS = 5 * 60_000;
const machineRefused = new Map(); // record id → when it may be offered to a machine again
// (records queued in the same millisecond keep the order they were stored in: the sort is stable)
const byQueuedAt = (a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0);
/** The queued records in the order they start: oldest first, across every project. */
export const queuedInOrder = (jobs) => (Array.isArray(jobs) ? jobs : []).filter(isQueued).sort(byQueuedAt);
/** The 1-based place of a queued record in line; null when it isn't queued. */
export function queuePositionOf(jobs, id) {
  const at = queuedInOrder(jobs).findIndex((j) => j.id === id);
  return at === -1 ? null : at + 1;
}
// A chat that asks for the same work again (a retry prompt, a repeated call) gets the record it already has, never a second one.
// The project is part of the work (the same brief for two projects is two tasks), compared as a running duplicate is: the resolved project when
// both sides have one, else the same folder.
const queuedTwinOf = (jobs, { parentSessionID, agent, briefKey, input }) => {
  const wanted = projectKeyOf(input?.projectKey ?? input?.project?.slug, input?.parentDirectory);
  return briefKey
    ? queuedInOrder(jobs).find((j) => j.parentSessionID === parentSessionID && (j.agent ?? V2_JOB_AGENT) === agent && j.briefKey === briefKey && sameProject(wanted, projectKeyOf(j.projectKey ?? j.project?.slug, j.parentDirectory))) ?? null
    : null;
};

// A new launch is refused when the SAME work is already going: a task Manta runs (running — an unconfirmed launch counts too, it may
// well be running) for the same agent, in the same project, with the same title or the very same brief. The rule is deliberately this
// simple and this narrow: a different title and brief is a different task, a finished task is never a duplicate, and an explicit
// continuation (`continueJob` / `delegate_send`) is another code path altogether and is never asked. A launch that carries the
// tracker's pre-minted ids names its own idempotency and is not asked either.
export const ALREADY_RUNNING = "ALREADY_RUNNING";
const normText = (s) => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
// The project is the RESOLVED project (`projectKey` / `project.slug`) when both sides have one, else the same folder.
const sameProject = (a, b) => (a.slug && b.slug ? a.slug === b.slug : !!(a.dir && b.dir && a.dir === b.dir));
const projectKeyOf = (slug, dir) => ({ slug: typeof slug === "string" && slug ? slug : null, dir: dir ? resolvePath(String(dir)) : null });
// The brief the caller wrote, as a short key: the dispatch prompt around it (project brief, learned rules, a chat excerpt) differs from one
// launch to the next, so the stored key — not the prompt — is what two launches are compared by.
const briefKeyOf = (text) => {
  const t = normText(text);
  return t ? createHash("sha1").update(t).digest("hex").slice(0, 16) : null;
};

/**
 * The running task a new launch duplicates, or null. `input` is the launch's own input (`agent`, `title`, `project`), `prompt` its brief.
 * @returns {{ job: object, error: string }|null}
 */
export function findDuplicateLaunch(jobs, { input, prompt, parentDirectory }, now = Date.now()) {
  if (input?.premint !== undefined) return null;
  const agent = typeof input?.agent === "string" && input.agent.trim() ? input.agent.trim() : V2_JOB_AGENT;
  const wanted = projectKeyOf(input?.projectKey ?? input?.project?.slug, parentDirectory);
  const title = normText(initialTitle(input, prompt).title);
  const brief = briefKeyOf(input?.taskBrief ?? prompt);
  const twin = (Array.isArray(jobs) ? jobs : []).find(
    (j) =>
      j?.status === "running" &&
      j.origin === "delegate" &&
      completionOwnerOf(j) === "manta" &&
      !j.supersededBy &&
      j.launchState !== "request-reserved" &&
      (j.agent ?? V2_JOB_AGENT) === agent &&
      sameProject(wanted, projectKeyOf(j.projectKey ?? j.project?.slug, j.parentDirectory)) &&
      ((title && normText(j.title) === title) || (brief && (j.briefKey ?? briefKeyOf(j.prompt)) === brief)),
  );
  if (!twin) return null;
  const minutes = Math.max(0, Math.round((now - (twin.startedAt ?? twin.createdAt ?? now)) / 60_000));
  const unconfirmed = twin.launchState !== "running" ? "; its launch isn't confirmed yet, Manta is checking it" : "";
  return {
    job: twin,
    error: `already running: ${twin.agentName ? `${twin.agentName}'s ` : ""}"${twin.title || twin.name}" (${twin.id}), started ${minutes} min ago${unconfirmed}. Nothing was started; wait for its result instead of starting it again (if this is different work, give it a different title and brief)`,
  };
}

export const ADMIT_STORE_ERROR = "Couldn't read the task list; try again";

// The store read of a registration that carries an `admit` check: strict (an unreadable store is a refusal, never an
// empty list that gets saved over). A test-injected `load` is used as given; production has none and reads strictly.
const admitLoader = (deps) => deps.loadStrict ?? (deps.load ? deps.load : loadJobsStrict);
// The same strict read for a caller that only LOOKS (the lead's checks, Needs you, Fleet, conversations): production serves it from the
// shared snapshot instead of parsing the whole file per call; it is frozen, so a registration — which saves what it read — keeps `admitLoader`.
const readOnlyStrictLoader = (deps) => deps.loadStrict ?? (deps.load ? deps.load : () => loadJobsStrictShared(deps.storePath ?? STORE_PATH));

// Run the caller's admission check under the jobs lock. A string refuses with it; a throw is a refusal too.
async function runAdmit(admit, jobs, ...extra) {
  try {
    const refusal = await admit(jobs, ...extra);
    return typeof refusal === "string" && refusal ? refusal : null;
  } catch (e) {
    return `Couldn't check the task list: ${String(e?.message ?? e)}`;
  }
}

// The job name — an explicit `name` wins over the first words of the prompt.
function jobNameFor(input, prompt) {
  return (typeof input?.name === "string" && slugifyProjectName(input.name.trim().split(/\s+/).slice(0, 6).join(" "))) ||
    deriveName(prompt);
}

// The job's plain-language title (what Fleet, Needs you and the task cards show; `name` stays the branch / window slug). A caller's own
// (a handoff's title) is kept as given; else the first sentence of what was asked at once, replaced by a generated one when the
// one-shot answers (`titleLater`). The text is the user's request when there is one, else the prompt without what the server appends.
function titleSourceText(input, prompt) {
  return typeof input?.request === "string" && input.request.trim() ? input.request : String(prompt ?? "").split("\n\n---\n")[0];
}
function initialTitle(input, prompt) {
  const given = sanitizeTitle(input?.title);
  if (given) return { title: given, titleSource: "given" };
  const title = firstSentence(titleSourceText(input, prompt));
  return title ? { title, titleSource: "fallback" } : {};
}

// Write the title once, in the background, when the job starts: never delays the launch, never throws. A failure, an empty answer or a
// slug leaves the first-sentence title in place.
function titleLater(job, text, deps) {
  if (typeof deps.generateTitle !== "function" || job.titleSource === "given") return;
  void (async () => {
    try {
      const title = sanitizeTitle(await deps.generateTitle({ text, sessionID: job.parentSessionID, directory: job.parentDirectory }));
      if (!title) return;
      await patchJob(job.id, { title, titleSource: "generated" }, deps, { onlyIf: (j) => j.titleSource !== "given" && j.titleSource !== "generated" });
    } catch (e) {
      console.warn(`[delegate] writing the title of ${job.id} failed:`, e?.message ?? e);
    }
  })();
}

/**
 * A folder with nothing to make a separate checkout from (no repository, or one with no commit yet): the work runs in the folder
 * itself, with no worktree and no branch. A git answer that isn't a fact about the folder (a timeout, a refusal) is not
 * a decision either way: the worktree is tried as for any repository, and its failure refuses where isolation is required.
 */
async function startsInFolder(directory, { gitRun }) {
  if (typeof gitRun !== "function") return false;
  try {
    return hasNothingToBranchFrom(await checkoutState((args) => gitRun(["-C", directory, ...args])));
  } catch (e) {
    console.warn(`[delegate] couldn't tell whether ${directory} has a commit; trying a worktree:`, e?.message ?? e);
    return false;
  }
}

// ---------------------------------------------------------------------------
// The lock a running job's worktree carries (worktreeLock.mjs)
//
// "This worktree belongs to a running job" used to exist only in this registry, so a cleanup that did not read it removed a live
// job's working directory (2026-12-16, #78). While a run is in progress its worktree is LOCKED in git with the reason
// "manta job <id> running": a first launch creates it locked (`prepareWorktree`), a resumed or continued run locks it again, and the
// lock is lifted when the run ends (finishV2Job, stopJob, a released launch) — a finished job's kept worktree is NOT locked, so the
// retention sweep can age it out. `reconcileWorktreeLocks` (boot and every settle pass) repairs whatever a crash or an unusual path
// left: a lock whose job is not running is lifted, a running job without one gets it, and a running job whose directory is gone is
// put back from its branch and says so. Manta only ever lifts a lock with its own reason.
// ---------------------------------------------------------------------------

/** Does this record's worktree take Manta's lock? A session Manta only observes keeps whatever it had: its worktree is not a job's. */
const lockable = (job, deps) => !!job?.worktree && !!job.parentDirectory && typeof deps.gitRun === "function" && job.origin !== "observed" && completionOwnerOf(job) === "manta";

const gitFor = (deps) => (args, opts) => deps.gitRun(args, opts);

/** Write the task's id into its worktree (`markTaskWorktree`). Never throws: it only lets the hourly sweep find a folder whose record is lost. */
async function markRunWorktree(worktree, jobId, deps) {
  try {
    await markTaskWorktree(worktree, jobId);
  } catch (e) {
    console.warn(`[delegate] marking the worktree of ${jobId} failed:`, e?.message ?? e);
  }
}

/**
 * Lock the worktree of a run that starts (a resume, a continuation). Never throws: a run must not fail to start for want of a safety
 * mark, and the next settle pass locks it again (`reconcileWorktreeLocks`); the failure is logged there and here.
 */
async function lockRunWorktree(job, deps) {
  if (!lockable(job, deps)) return;
  try {
    await lockJobWorktree(gitFor(deps), job.parentDirectory, job.worktree, job.id);
  } catch (e) {
    console.warn(`[delegate] locking the worktree of ${job.id} failed (the next settle pass retries):`, e?.message ?? e);
  }
}

/** Lift Manta's lock on the worktree of a run that ended (any other lock stays). Never throws: the next settle pass retries. */
async function unlockRunWorktree(job, deps) {
  if (!lockable(job, deps)) return;
  try {
    await unlockMantaWorktree(gitFor(deps), job.parentDirectory, job.worktree);
  } catch (e) {
    console.warn(`[delegate] unlocking the worktree of ${job.id} failed (the next settle pass retries):`, e?.message ?? e);
  }
}

// Create the job's worktree + record its baseSha. A folder with no commit to branch
// from (see `startsInFolder`) runs in place. Otherwise a worktree failure continues
// with worktree = branch = baseSha = null and cwd = parentDirectory — UNLESS the
// caller demands isolation (§8.1: for implementation work, isolationRequired is
// true and a worktree failure must fail BEFORE prompting, never fall back to the
// original repository directory), which returns `{ refusal }`.
async function prepareWorktree({ input, name, parentDirectory, checkout, jobId }, deps) {
  const { gitAddWorktree, gitRun } = deps;
  if (await startsInFolder(parentDirectory, deps)) return { worktree: null, branch: null, baseSha: null, cwd: parentDirectory, startedBare: true };
  let worktree = null;
  let branch = null;
  let baseSha = null;
  let branchedFrom = null;
  let cwd = parentDirectory;
  // A new job's branch starts from the remote's default branch (freshly fetched), never from whatever the primary checkout has checked
  // out. A request-bound fix round starts at its pinned commit; a caller that must stack on another branch names it as `base`.
  const base = checkout?.commitSha ?? (typeof input?.base === "string" && input.base.trim() ? input.base.trim() : undefined);
  try {
    // created locked (one `git worktree add`, no gap): the run is in progress from the first moment, see "The lock a running job's worktree carries"
    const wt = await gitAddWorktree({ cwd: parentDirectory, name, lockReason: jobLockReason(jobId), fromRemote: true, ...(base ? { base } : {}) });
    worktree = wt.path;
    branch = wt.branch;
    branchedFrom = wt.base ?? null;
    cwd = wt.path;
  } catch (e) {
    // a `base` that names nothing is the caller's mistake: refused whatever the isolation, never guessed around or run in the repository itself
    if (e?.code === "BASE_NOT_FOUND") {
      return { refusal: { ok: false, code: "base_not_found", error: `${e.message}; the job was not started` } };
    }
    if (input?.isolationRequired || input?.isolation === "worktree") {
      return {
        refusal: {
          ok: false,
          code: "worktree_failed",
          error:
            `worktree creation failed, refusing to fall back to the original repository directory ` +
            `(isolationRequired): ${e?.message ?? e}`,
        },
      };
    }
    worktree = null;
    branch = null;
    baseSha = null;
    cwd = parentDirectory;
  }
  if (worktree) {
    await markRunWorktree(worktree, jobId, deps);
    if (checkout) {
      // The input commit came from the trusted snapshot collector, never from
      // a model-supplied path. A fix starts at C1, not a stale Dev branch.
      await gitRun(["-C", worktree, "checkout", "-B", branch, checkout.commitSha]);
      const { stdout } = await gitRun(["-C", worktree, "status", "--porcelain", "--untracked-files=all"]);
      if (String(stdout).trim()) throw new Error("The prepared request checkout is not clean");
    }
    try {
      const { stdout } = await gitRun(["-C", worktree, "rev-parse", "HEAD"]);
      baseSha = String(stdout ?? "").trim() || null;
    } catch {
      baseSha = null;
    }
  }
  return { worktree, branch, baseSha, branchedFrom, cwd };
}

/**
 * @param {{prompt:string, model:string|{providerID:string, modelID:string, variant?:string}, subagent_type?:string, parentSessionID:string, parentDirectory:string,
 *          link?: {issue?:{repoKey:string,number:number}, pr?:{repoKey:string,number:number}}|null}} input
 *        `model` — REQUIRED: the model the job runs on, somebody's named choice
 *        (spec 2026-12-29-no-auto-model: nothing chooses at run time). Free
 *        text resolved via the shared fuzzy matcher, or a structured
 *        {providerID, modelID, variant?}. It must be in the user's Sub-ticked
 *        set; one that is gone, unticked or signed out refuses the launch by
 *        name before anything is created.
 *        `chatModel` — true when the box took the chat's own model because the
 *        caller named none (Inbox, forge rules): it is held to the chat ticks,
 *        or to either list when that chat is an agent's own.
 *        `subagent_type` — the job's declared role; it does not choose a model.
 *        `link` (BET-844) — the optional session link (at most one issue + one
 *        PR, `{issue?, pr?}` shape) a forge-triggered delegate carries so the
 *        progress sink addresses the linked issue/PR. Stored on the job record.
 * @param {object} deps injected I/O (load/save/publish/listProjects/newWindow/
  *        createChildSession/moveSession/sendChildPrompt/gitAddWorktree/gitRun/
  *        listMessages/listModels/now; `modelUnavailable(model)` → the name of a
  *        saved model that can't be used any more, else null)
 */
export async function startJob(input, deps = {}) {
  if (!currentRequestLaunch() && TRACKING_FIELDS.some((k) => input?.[k] !== undefined)) return { ok: false, code: "unavailable", error: "Request-bound delegation must use the delivery adapter" };
  // An untracked launch marks the same boundary a tracked one does (see `beginLaunch` below): a refusal before it started nothing.
  currentUntrackedLaunch()?.arm?.();
  const { listModels, configGet = async () => ({}) } = deps;
  // listRoutableModels defaults its `models` argument to the REAL opencode.mjs
  // listModels whenever it is handed `undefined` — so passing an absent reader
  // through would hit a live box (or the wrong reader in a test). Guard it: an
  // absent reader means an EMPTY catalogue (a named structured model then
  // passes through exactly as it did before Sub-validation), never a live call.
  const listModelsSafe = typeof listModels === "function" ? listModels : async () => [];

  const prompt = String(input?.prompt ?? "");
  const parentSessionID = input?.parentSessionID;
  const parentDirectory = input?.parentDirectory;

  if (!parentSessionID) return { ok: false, error: "parentSessionID is required" };
  if (!parentDirectory) return { ok: false, error: "parentDirectory is required" };
  const durationError = validateMaxDurationMinutes(input?.maxDurationMinutes);
  if (durationError) return { ok: false, error: durationError };

  if (!input?.model) return { ok: false, code: "model_required", error: "Name the model this should run on." };
  // A saved model that stopped working fails the launch by name, before anything is created (never another model).
  input = await withChatMark(input, deps);
  const gone = await unavailableModel(input.model, input, deps);
  if (gone) return { ok: false, code: "model_unusable", error: gone };

  let cfg = {};
  try {
    cfg = (await configGet()) ?? {};
  } catch {
    cfg = {};
  }
  let catalog = [];
  try {
    // a list that isn't complete yet can't refuse a saved model (the box just started)
    const lists = deps?.modelListSettlesInMs?.() > 0 ? [] : await Promise.all(ticksOf(input).map((ticks) => listRoutableModels(ticks, cfg, listModelsSafe)));
    catalog = [...new Map(lists.flat().map((m) => [`${m.providerID}/${m.id}`, m])).values()];
  } catch {
    catalog = [];
  }
  // The named model must still be in the user's Sub ticks: an un-ticked or unmatchable value fails the delegation loudly,
  // naming the closest candidates, rather than silently running on it.
  let effectiveModel;
  try {
    // (with no catalogue there is nothing to check against: a saved "provider/model" passes as it is, like the structured form)
    effectiveModel = resolveNamedModel(catalog.length ? input.model : (parseModelString(input.model) ?? input.model), catalog);
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
  const requestedModel = `${effectiveModel.providerID}/${effectiveModel.modelID}`;

  // The effort asked for (or carried over from an earlier round), on the model picked above, before anything is created.
  // `softEffort`: `effort` is the agent's default (a queued start is asked with it again), which never stops a launch
  const asked = input?.softEffort ? "" : cleanEffort(input?.effort);
  const carried = asked ? "" : cleanEffort(input?.inheritedEffort);
  let soft = input?.softEffort ? cleanEffort(input?.effort) : "";
  // then the agent's own default (spec: task's effort > agent's > model's), unless the model already carries a level. A task
  // continued afresh keeps what it had (`keepsEffort`).
  if (!asked && !carried && !soft && !input?.keepsEffort && !effectiveModel.variant) {
    try {
      soft = cleanEffort(await deps?.agentEffort?.(input?.agent));
    } catch (e) {
      console.warn(`[delegate] couldn't read the default effort of ${input?.agent}, launching without it:`, e?.message ?? e);
    }
  }
  let effortNote;
  if (asked || carried || soft) {
    const res = asked ? await withEffort(effectiveModel, asked, deps) : await carryEffort(effectiveModel, carried || soft, deps);
    if (res.error && !soft) return { ok: false, error: res.error };
    if (res.error) {
      console.warn(`[delegate] ${res.error} Launching without the agent's default effort.`);
      effortNote = `Couldn't check the agent's default effort "${soft}", so this task uses the model's default effort.`;
    } else {
      effectiveModel = res.model;
      effortNote = res.note;
    }
    // what the record says, and what a queued start is asked with again
    const effort = res.error ? undefined : res.model?.variant;
    input = { ...input, effort, softEffort: soft && effort ? true : undefined, inheritedEffort: undefined };
  }

  // Every job is a real V2 child session moved
  // into its worktree, completing from raw execution outcomes.
  const out = wireResult(await startJobV2({ input, prompt, parentSessionID, parentDirectory, requestedModel, effectiveModel }, deps));
  return effortNote && out.ok ? { ...out, effortNote } : out;
}

// ---------------------------------------------------------------------------
// adoptSubagentJob — promote an opencode background subagent (or a native
// background command) into a job row (BET-721). opencode has ALREADY started the
// child session, so this entry point resolves where its row belongs and adopts the
// session (adoptExistingSession) rather than creating anything. The detecting event
// fires repeatedly as the tool part updates, so adoption is idempotent.
// ---------------------------------------------------------------------------

/**
 * @param {{parentSessionID:string, parentDirectory?:string, childSessionID:string,
 *          name:string, prompt:string, model?:string|null, origin?:string, runStartedAt?:number}} input
 * @param {object} deps injected I/O (load/save/publish/newWindow/listProjects/readSession …)
 * @returns {Promise<{ok:true, job:object}|{ok:true, alreadyAdopted:true}|{ok:false, error:string, none?:true, unknown?:true}>}
 */
export async function adoptSubagentJob(
  { parentSessionID, parentDirectory, childSessionID, name, prompt, model, origin = "subagent", runStartedAt },
  deps = {},
) {
  const { load = loadJobs, now = () => Date.now() } = deps;

  if (!parentSessionID || !childSessionID) {
    return { ok: false, error: "parentSessionID and childSessionID are required" };
  }

  // The detecting event repeats: don't resolve an owner for a child that already has a live row.
  {
    const jobs = await load();
    if (jobs.some((j) => j.childSessionID === childSessionID && !isTerminal(j))) return { ok: true, alreadyAdopted: true };
  }

  // The parent may have no window of its own (a session driven through the API): the row
  // nests under its nearest windowed ancestor, else lands in the workspace owning its directory.
  const res = await resolveSessionOwner(parentSessionID, deps, { includeSelf: true });
  if (res.status === "unknown") return { ok: false, unknown: true, error: "could not read the owning session — will retry" };
  if (res.status === "none") return { ok: false, none: true, error: `could not resolve the tmux session owning ${parentSessionID}` };

  // The child's window opens at the child's own directory (it inherits the parent's, unless it was moved).
  let cwd = res.cwd ?? parentDirectory ?? null;
  if (typeof deps.readSession === "function") {
    try {
      const rs = await deps.readSession(childSessionID);
      if (rs?.state === "found" && typeof rs.session?.directory === "string" && rs.session.directory) cwd = rs.session.directory;
    } catch {
      /* the owner's directory stands */
    }
  }

  // We deliberately do NOT enforce the box's job limit and do NOT enforce the no-nesting rule:
  // opencode has already started this session, so refusing to record it would only make it
  // invisible. No worktree is created and no prompt is sent — the session is adopted.
  const adopted = await adoptExistingSession(
    {
      childSessionID,
      owner: res.owner,
      // (a parent with no window of its own still names the row's parent: it renders top-level)
      parentSessionID: res.parentSessionID ?? parentSessionID,
      sessionParentID: parentSessionID,
      cwd: cwd ?? undefined,
      parentDirectory: parentDirectory ?? res.cwd ?? undefined,
      name,
      prompt,
      model: model ?? null,
      origin,
      runStartedAt: runStartedAt ?? now(),
    },
    deps,
  );

  // No lost lifecycle: a child that finished before it was adopted settles at once, from
  // authoritative reads (current activity + an outcome that belongs to THIS run — a resumed
  // session's previous outcome can no longer finish its new record).
  if (adopted.ok && adopted.job) {
    const seen = typeof deps.lifecycleGet === "function" ? deps.lifecycleGet(childSessionID) : null;
    try {
      await settleV2Job(adopted.job, deps, { hint: seen ? { outcome: seen.outcome, error: seen.error, at: seen.at } : undefined });
    } catch (e) {
      console.warn(`[delegate] settling the adopted session ${childSessionID} failed:`, e?.message ?? e);
    }
  }
  return adopted;
}

// ---------------------------------------------------------------------------
// observeEvent — the lifecycle-adapted opencode stream, called by the pump.
//
// It does NOT complete jobs (that is observeRaw → settleV2Job, from the raw
// execution outcome, which tells an interrupt from success). It does two things:
// adopt a background `task` subagent into the job store, and tell a pausing
// job where its tool-step boundary is.
// ---------------------------------------------------------------------------

/**
 * @param {object} evt an opencode event
 * @param {object} deps { load, listProjects, newWindow, abortSession, … }
 */
// Everything but a part update is a no-op, so it must return BEFORE loading the
// job store — that load is a synchronous read + parse of delegate-jobs.json, and
// doing it per streamed token ran it ~40×/s.
export async function observeEvent(evt, deps = {}) {
  const sid = evt?.properties?.sessionID;
  if (typeof sid !== "string" || !sid) return;
  if (evt?.type !== "message.part.updated") return;
  const { load = loadJobs } = deps;

  // BET-721: passively adopt a background subagent into the job store so it
  // appears as a nested sidebar row. Detection is passive (events never carry
  // `background:true` unless the capability is on) and must never throw into
  // the pump.
  try {
    const info = extractSubagentInfo(evt?.properties?.part);
    // A `task` tool part naming a child CLAIMS it (provisional adoption of a
    // command's child waits for exactly this): foreground → inline only,
    // background → the adoption just below.
    if (info?.childSessionId) deps.onSubagentClaim?.(info.childSessionId, info.background === true);
    if (
      info &&
      info.background === true &&
      (info.status === "running" || info.status === "pending")
    ) {
      const startedAt = Number(evt?.properties?.part?.state?.time?.start);
      const res = await adoptSubagentJob(
        {
          parentSessionID: evt?.properties?.sessionID,
          childSessionID: info.childSessionId,
          name: info.description || info.agent,
          prompt: info.prompt,
          model: info.model ? `${info.model.providerID}/${info.model.modelID}` : null,
          ...(Number.isFinite(startedAt) && startedAt > 0 ? { runStartedAt: startedAt } : {}),
        },
        deps,
      );
      if (res?.none) {
        warnOnce(
          `no-owner:${info.childSessionId}`,
          "[delegate] could not resolve the owning workspace to adopt background subagent:",
          info.childSessionId,
          "parent=", evt?.properties?.sessionID,
        );
      }
      return;
    }
  } catch (e) {
    console.warn("[delegate] background-subagent adoption failed:", e?.message ?? e);
  }

  // A pause was requested and this running job's child just finished a tool: its
  // step boundary. Only the interrupt happens here — the child's raw
  // `interrupted` outcome is what parks the job (finishV2Job).
  // Only a finished tool can be that boundary, and only a running job's own session can be pausing: both are known without the
  // store (the event, and the live index of running jobs), so every other part update returns before touching it.
  if (!isToolStepBoundary(evt?.properties?.part)) return;
  if (deps.liveness && deps.liveness.jobIdOf(sid) == null) return;
  const job = (await load()).find((j) => j.childSessionID === sid && j.status === "running");
  if (job?.pauseRequested) {
    await interruptForPause(job, deps);
  }
}

// ---------------------------------------------------------------------------
// Result helpers shared by every terminal transition (finishV2Job).
// ---------------------------------------------------------------------------

async function lastAssistantText(messages) {
  const msgs = Array.isArray(messages) ? messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (m?.info?.role !== "assistant") continue;
    let text = "";
    for (const p of m?.parts || []) {
      if (p?.type === "text" && typeof p.text === "string") text += p.text;
    }
    text = text.trim();
    if (text) return text;
  }
  return "";
}

// The final message's `Result:` line, through the box's secret scanner BEFORE it is cut. With no scanner, or one that can't run or doesn't
// answer in time, there is no line: the merge card then looks as it does without one.
async function resultLineFor(job, text, deps) {
  const line = resultLineOf(text);
  if (!line) return undefined;
  try {
    const safe = typeof deps.redactText === "function" ? await timeLimited(deps.redactText, readLimitOf(deps), "the secret scan", { takesOptions: false })(line) : null;
    if (safe) return redactCommandSecrets(safe).slice(0, RESULT_LINE_MAX);
    console.warn(`[delegate] the Result line of ${job.id} is left out: no secret scanner could run`);
  } catch (e) {
    console.warn(`[delegate] the Result line of ${job.id} is left out: the secret scanner failed:`, e?.message ?? e);
  }
  return undefined;
}

// The number of UNIQUE paths the job changed against its base: the working tree vs `baseSha` (committed and uncommitted,
// tracked) plus untracked files. null when git can't say (never 0 by mistake).
async function countFilesChanged(job, deps) {
  if (!job.worktree || !job.baseSha) return null;
  const { gitRun } = deps;
  if (typeof gitRun !== "function") return null;
  try {
    const paths = new Set();
    const diff = await gitRun(["-C", job.worktree, "diff", "--name-only", job.baseSha]);
    for (const l of String(diff?.stdout ?? "").split("\n")) if (l.length > 0) paths.add(l);
    const status = await gitRun(["-C", job.worktree, "status", "--porcelain"]);
    for (const f of parseGitStatus(status?.stdout).files) if (f.status === "??") paths.add(f.path);
    return paths.size;
  } catch {
    return null;
  }
}

// The commit the job's branch is at when its round ends (the learner reads what the user committed AFTER it, Architect v2 §5.1). null when
// there is no worktree or git can't say; only a real commit id is kept.
async function readEndHead(job, deps) {
  // the worktree's head; for a task that began in a folder with no commit, that folder's head (its first commit)
  const directory = job.worktree ?? (job.startedBare ? job.executionDirectory ?? job.parentDirectory : null);
  if (!directory || typeof deps.gitRun !== "function") return null;
  try {
    const out = await deps.gitRun(["-C", directory, "rev-parse", "HEAD"]);
    const sha = String(out?.stdout ?? "").trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Terminal cleanup (BET-418 §B)
//
// On terminal status a job's tmux window AND git worktree are removed — the
// artefact is the branch, and a branch lives in git without a worktree. A
// DIRTY worktree (or one whose commits no branch holds) is not disposable: its
// state is saved on a git reference first (`deps.keptWork`, keptWork.mjs) and
// only then removed. When it can't be saved whole, or a person has a window on
// the task, the folder is kept and so is the job record. `gitRemoveWorktree`
// is NEVER passed force:true.
//
// Order: try the worktree removal FIRST. Only when it succeeds (or there is
// no worktree) do we kill the window — killing the window first would leave a
// dirty worktree behind with no window to recognise it as a job (the leak).
//
// Returns { cleanedUp: true } when the window + worktree were removed, or
// { cleanedUp: false, reason } when the worktree was kept (the reason goes on the record; worktreeGc.mjs looks again later).
// Pure-ish: all I/O is injected; exported for unit tests.
// ---------------------------------------------------------------------------
export async function cleanupTerminalJob(job, deps = {}) {
  // A continued session's window and worktree belong to its NEWEST run: under the session's
  // resource lock the LIVE record decides, and a superseded one touches nothing.
  return withSessionResources(job?.childSessionID, async () => {
    const live = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === job?.id);
    if (live?.supersededBy) return { cleanedUp: true, superseded: true };
    return cleanupTerminalJobLocked(job, deps);
  });
}

// The body of cleanupTerminalJob; the caller holds sessionResources(job.childSessionID).
async function cleanupTerminalJobLocked(job, deps = {}) {
  const { gitRemoveWorktree, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = deps;
  // With a process check (`heldPaths`) the windows are let go BEFORE the removal: the job window's own shell sits in the folder, and a command
  // that left OpenCode's list (OpenCode was killed, the command was not) is only seen as a process there.
  const checksProcesses = !!(job?.worktree && gitRemoveWorktree && typeof deps.heldPaths === "function");
  let save = false; // the folder can only go after its work is saved
  let blocker = null; // why it can't be saved
  if (checksProcesses) {
    const refusal = await gitWouldRefuse(job, deps); // a folder that stays keeps its window too
    if (refusal) {
      if (!(await savable(job, refusal, deps))) return { cleanedUp: false, reason: refusal };
      blocker = await deps.keptWork.blocker(job.worktree);
      if (blocker === "save-failed") return { cleanedUp: false, reason: blocker };
      save = !blocker;
    }
    if (!(await releaseHolders(job, deps))) return { cleanedUp: false, reason: "rebase-failed" };
    let held = await folderHeld(job.worktree, deps);
    for (let i = 0; held && i < 5; i++) {
      await sleep(200); // a window just closed: its shell takes a moment to exit
      held = await folderHeld(job.worktree, deps);
    }
    if (held) return { cleanedUp: false, reason: "in-use" };
    if (blocker) return keptUnsaved(job, blocker, deps);
  }
  if (job?.worktree && gitRemoveWorktree && save) {
    const failed = await saveAndRemove(job, deps);
    if (failed) return { cleanedUp: false, reason: failed };
  } else if (job?.worktree && gitRemoveWorktree) {
    try {
      const res = await gitRemoveWorktree({ path: job.worktree, force: false, keepUnreferenced: true });
      if (res && res.removed === false) {
        if (!(await savable(job, res.reason, deps))) {
          // Keep both the worktree AND the window; the record stays so the
          // window remains recognisable as a job.
          return { cleanedUp: false, reason: res.reason };
        }
        const failed = await saveAndRemove(job, deps);
        if (failed) return { cleanedUp: false, reason: failed };
      }
    } catch (e) {
      console.warn(`[delegate] cleanup gitRemoveWorktree failed for ${job?.id}:`, e?.message ?? e);
      // A failed remove leaves the worktree on disk; keep the window too so
      // the worktree stays reachable/recognisable.
      return { cleanedUp: false, reason: "remove-failed" };
    }
  }
  if (job?.worktree && gitRemoveWorktree) await deps.removeTaskScratch?.(job.worktree);
  if (!checksProcesses && !(await releaseHolders(job, deps))) return { cleanedUp: false, reason: "rebase-failed" };
  return { cleanedUp: true };
}

/** May this refusal be answered by saving the work and removing the folder? Not for a folder a person has a window on. */
async function savable(job, refusal, deps) {
  return !!deps.keptWork && !!job.parentDirectory && (refusal === "dirty" || refusal === "unreferenced-commits") && !(await personsWindow(job, deps));
}

/** Save the folder's work on the task's reference, then remove the folder. Null when it is gone, else why it stays. */
async function saveAndRemove(job, deps) {
  const why = await deps.keptWork.save({ worktree: job.worktree, taskId: rootJobOf(job), savedAt: clockOf(deps) });
  if (why) return why;
  try {
    await deps.keptWork.remove(job.parentDirectory, job.worktree);
    return null;
  } catch (e) {
    console.warn(`[delegate] removing the saved worktree of ${job.id} failed:`, e?.message ?? e);
    return "remove-failed";
  }
}

/** A folder that stays because its work can't be saved whole loses its installed packages all the same. */
async function keptUnsaved(job, reason, deps) {
  try {
    return { cleanedUp: false, reason, ...((await deps.keptWork.removePackages(job.worktree)) ? { packagesRemoved: true } : {}) };
  } catch (e) {
    console.warn(`[delegate] removing the installed packages of ${job.id} failed:`, e?.message ?? e);
    return { cleanedUp: false, reason };
  }
}

/** What git would refuse a plain removal for ("dirty", "unreferenced-commits", "remove-failed" when it can't be asked), or null. */
async function gitWouldRefuse(job, deps) {
  if (typeof deps.gitRun !== "function" || !(await pathExistsVia(deps, job.worktree))) return null;
  const git = (args) => deps.gitRun(["-C", job.worktree, ...args]);
  try {
    if (!(await headIsReferenced(git))) return "unreferenced-commits";
    const { stdout } = await deps.gitRun(["--no-optional-locks", "-C", job.worktree, "status", "--porcelain", "--untracked-files=normal"]); // (never takes the index lock an agent may want)
    return String(stdout ?? "").trim() ? "dirty" : null;
  } catch (e) {
    console.warn(`[delegate] couldn't ask git about the worktree of ${job.id}; keeping it:`, e?.message ?? e);
    return "remove-failed";
  }
}

/** Is a live process in the folder (its working directory or an open file)? A box that can't tell (no /proc) answers no, as before this check. */
async function folderHeld(worktree, deps) {
  try {
    const h = await deps.heldPaths();
    if (!h?.supported) return false;
    const root = canonicalPath(worktree);
    for (const p of h.paths) if (p === root || p.startsWith(`${root}/`)) return true;
    return false;
  } catch (e) {
    console.warn(`[delegate] couldn't read the processes using ${worktree}; keeping it:`, e?.message ?? e);
    return true;
  }
}

/** Let go of the windows on the job's folder: a person's window moves to the repository, the job's own is closed. False: a move failed. */
async function releaseHolders(job, deps) {
  // A holder opened after launch may not be the record's old index. Find it by session stamp.
  if (job?.worktree && typeof deps.listProjects === "function") {
    const holders = (await deps.listProjects()).flatMap((p) => (p.windows ?? [])
      .filter((w) => w.opencodeSessionId === job.childSessionID)
      .map((w) => ({ tmuxSession: p.tmuxSession, windowIndex: w.index })));
    for (const w of holders) {
      const owner = await deps.getWindowOption?.(w.tmuxSession, w.windowIndex, "@manta-owner");
      if (owner !== "job") {
        try {
          if (!deps.setWindowOption || !deps.rebaseHolder || !job.parentDirectory) throw new Error("holder rebase is unavailable");
          await deps.rebaseHolder(w.tmuxSession, w.windowIndex, job.parentDirectory);
          await deps.setWindowOption(w.tmuxSession, w.windowIndex, "@manta-worktree-path", "");
        } catch (e) {
          console.warn(`[delegate] re-basing the window of ${job.id} failed:`, e?.message ?? e);
          return false;
        }
      }
    }
  }
  await closeJobWindowLocked(job, deps);
  return true;
}

/**
 * Worktree GC (tracker #69, worktreeGc.mjs): give back the worktree of a finished job that is not cleaned up yet (kept, or no cleanup outcome).
 * The decisions are the caller's (`isStale(records, job)`, `guard(job)` before the window is touched, `afterClose(job)` after it, `remove(job)`);
 * this holds the session's resource lock, so a resume or a delete of the same session can't run meanwhile, decides on the LIVE record, closes the
 * job's own window (never one a person opened: the owner stamp decides) and marks the record cleaned up so retention can prune it.
 * `guard` / `afterClose` answer null to go on, or the reason not to; that reason (or "remove-failed") goes on the record. The branch is never touched.
 * @returns {Promise<{reclaimed: boolean, reason?: string}>}
 */
export async function reclaimStaleWorktree(id, deps = {}, { isStale, guard, afterClose, remove, needsSave } = {}) {
  const peek = ((await peekJobs(deps)) ?? []).find((j) => j.id === id);
  if (!peek?.childSessionID) return { reclaimed: false, reason: "changed" };
  return withSessionResources(peek.childSessionID, async () => {
    const jobs = (await peekJobs(deps)) ?? [];
    let job = jobs.find((j) => j.id === id);
    if (!job || job.childSessionID !== peek.childSessionID || job.cleanedUp === true || !isStale(jobs, job)) return { reclaimed: false, reason: "changed" };
    // (plain "dirty" says less than why the work can't be saved, which is already on the record)
    const note = (reason) => patchJob(id, { cleanupReason: reason }, deps, { onlyIf: (j) => j.cleanedUp !== true && j.cleanupReason !== reason && !(reason === "dirty" && j.cleanupReason?.startsWith("unsaved-")) });
    const keep = async (reason) => {
      await note(reason);
      return { reclaimed: false, reason };
    };
    try {
      // A task whose work is not over keeps folder and window (#344). Asked only when the folder exists, and of OpenCode only when git would let
      // the folder go — except a record already kept for a command, whose reason must not be replaced while it runs.
      const working = async () => (job.worktree && (await pathExistsVia(deps, job.worktree)) ? taskStillWorking(job, deps) : null);
      const waited = job.cleanupReason === COMMANDS_RUNNING;
      let still = waited ? await working() : null;
      if (still) return await keep(still);
      const blocked = await guard(job);
      if (blocked) return await keep(blocked);
      still = waited ? null : await working();
      if (still) return await keep(still);
      // unsaved work under a window a person opened stays where they are looking
      if (needsSave?.() && (await personsWindow(job, deps))) return await keep("person-window");
      if (typeof deps.listProjects === "function") {
        const stamped = findStampedWindow(await deps.listProjects(), job.childSessionID);
        if (stamped) job = { ...job, tmuxSession: stamped.tmuxSession, windowIndex: stamped.windowIndex };
      }
      await closeJobWindowLocked(job, deps);
      const held = await afterClose(job);
      if (held) return await keep(held);
      const unsaved = await remove(job);
      if (unsaved) return await keep(unsaved);
      // last: only a folder that is gone, its unsaved work on the task's reference, gives up its scratch
      if (job.worktree) await deps.removeTaskScratch?.(job.worktree);
    } catch (e) {
      await note("remove-failed");
      throw e;
    }
    await patchJob(id, { cleanedUp: true, cleanupReason: "stale-reclaimed" }, deps, { onlyIf: (j) => j.cleanedUp !== true });
    return { reclaimed: true };
  });
}

// ---------------------------------------------------------------------------
// Activity summaries — a 10s poller updates `activity` for running jobs only.
// Reuses summarizeTranscript(messages) then describeChatActivity(summary),
// both from peers.mjs. No model call. No Groq. No new config.
//
// `tickActivity` is exported for unit tests; the poller wrapper
// (startActivityPoller) retains the inFlight re-entrancy guard + timer.unref.
// ---------------------------------------------------------------------------

/**
 * Last message that names a model → "providerID/modelID", else null. The
 * messages are opencode transcript entries whose `info` carries optional
 * providerID/modelID. Guarded for a non-array argument and for messages
 * with no `info`. Used by tickActivity to stamp the effective model on a job
 * record (the model the child actually used, observed from its own messages).
 */
export function effectiveModelFromMessages(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info;
    if (
      info &&
      typeof info.providerID === "string" &&
      typeof info.modelID === "string"
    ) {
      return `${info.providerID}/${info.modelID}`;
    }
  }
  return null;
}

export async function tickActivity(deps) {
  const { listMessages } = deps;
  // Under the jobs-store lock: the read-compare-write of `activity` is atomic,
  // so a stale poller write can never overwrite a terminal transition a
  // concurrent writer just persisted, or resurrect a completed job to running.
  // (`activity` and `model` are progress fields: they go to the small live file, never to the 3 MB main one.)
  return updateRecords(deps, async (jobs) => {
    const changed = new Map();
    await Promise.all(
      jobs.map(async (job) => {
        if (job.status !== "running") return;
        // A launch whose child may not exist yet (create lost / not yet sent) has no
        // transcript to summarise — skip it rather than warn every tick.
        if (job.launchState === "creating" || (job.launchState === "uncertain" && job.submittedAt == null)) return;
        let activity = null;
        let model = null;
        try {
          const messages = listMessages ? await listMessages(job.childSessionID) : [];
          activity = describeChatActivity(summarizeTranscript(messages));
          // (a follow-up's transcript starts with the earlier rounds, which may have run on another model)
          model = effectiveModelFromMessages(messages?.filter((m) => !(m?.info?.time?.created < job.startedAt)));
        } catch (e) {
          console.warn(`[delegate] activity poll failed for ${job.id}:`, e?.message ?? e);
          return;
        }
        deps.liveness?.setLine?.(job.id, activity); // the work screens read the line from memory (never from the job store)
        const modelChanged = model !== null && model !== job.model;
        if (activity === job.activity && !modelChanged) return;
        const next = { ...job, activity, ...(modelChanged ? { model } : {}) };
        changed.set(job.id, next);
        emitUpdate(deps, next, {});
      }),
    );
    return changed;
  });
}

export function startActivityPoller(deps = {}, { intervalMs = ACTIVITY_INTERVAL_MS } = {}) {
  return startPoller(() => tickActivity(deps), { intervalMs, label: "delegate-activity", skip: backoffWhileOcQueued("delegate-activity") });
}

// ---------------------------------------------------------------------------
// Sweeper — reuses the capability sweeper's constants and shape. Running jobs
// older than 30 minutes become `failed` with error "timed out after 30
// minutes". Terminal jobs are retained 7 days or 50 records, whichever bites
// first. The window and worktree are NEVER removed by the sweeper — only by an
// explicit delete.
// ---------------------------------------------------------------------------

export async function sweepDelegateJobs(deps = {}, { settle = true } = {}) {
  deps = limitReads(deps);
  const {
    load = loadJobs,
    save = saveJobs,
    now = () => Date.now(),
    sessionExists,
    abortSession,
  } = deps;
  try {
    // V2 jobs: the authoritative re-check of every unfinished one (reconnect /
    // boot / a missed event all end here) and the retry of every result not yet
    // posted to its parent. Both are no-ops without their readers injected.
    // (`settle:false`: the running sweeper settles on its own faster timer — see startSweeper.)
    if (settle) await reconcileV2Jobs(deps);
    await retryPendingDeliveries(deps);
    await reconcileCutRounds(deps);
    await reconcileTaskQuestions(deps);
    await sweepRunItems(deps);
    await sweepRunAsks(deps);
    if (deps.sweepAsks) await deps.sweepAsks().catch((e) => console.warn("[delegate] looking for quiet asks failed:", e?.message ?? e));

    const jobs = await peekJobs(deps); // (looked at, never changed: the shared snapshot)
    if (jobs.length === 0) return;
    const nowMs = now();

    // Jobs that finished before worktree-less windows were closed on finish still
    // have their window open: close it once (cleanedUp marks it done).
    for (const job of jobs) {
      if (!isTerminal(job) || job.worktree || job.cleanedUp != null || job.completionDelivery === "pending" || job.completionDelivery === "deferred") continue;
      await withSessionResources(job.childSessionID, async () => {
        // The window of a superseded run belongs to its successor: re-read the LIVE record.
        const live = ((await load()) ?? []).find((j) => j.id === job.id) ?? job;
        if (!live.supersededBy) await closeJobWindowLocked(live, deps);
        await patchJob(job.id, { cleanedUp: true }, deps);
      });
    }

    // BET-418 §B: parent session gone → stop the job immediately (there is
    // nobody left to report to), then the same terminal cleanup runs inside
    // stopJob. Best-effort: a sessionExists failure degrades to "assume
    // alive" so a transient opencode blip never orphans a healthy job.
    const orphaned = [];
    if (sessionExists) {
      for (const job of jobs) {
        if ((job.status !== "running" && job.status !== "queued") || !job.parentSessionID) continue;
        // A session opencode (or a script) runs has no reporting parent for Manta to wait on.
        if (completionOwnerOf(job) === "opencode") continue;
        try {
          const alive = await sessionExists(job.parentSessionID);
          if (!alive) orphaned.push(job);
        } catch {
          /* best-effort: assume alive */
        }
      }
    }

    // spec §11.6: `paused` jobs older than 7 days → `stopped` (terminal, with
    // the same keep-on-dirty cleanup). Silent: the job has been idle for a week
    // and the parent session is likely long gone, so no completion is
    // delivered — matching how a long-stopped background run fades out.
    const pausedExpired = [];
    for (const job of jobs) {
      if (job.status === "paused" && job.pausedAt != null && nowMs - job.pausedAt > PAUSE_KEEP_MS) {
        pausedExpired.push(job);
      }
    }

    // Orphaned jobs → stopped (parent gone). stopJob aborts + marks stopped +
    // runs the same terminal cleanup. Runs BEFORE the liveness pass so a job
    // that is both orphaned and over its limit is recorded as "stopped" (parent
    // gone is the more precise reason).
    for (const job of orphaned) {
      await stopJob(job.id, deps);
    }
    // Paused-expired jobs → stopped. A job still owes its parent its one result,
    // even a stopped one, so this goes through stopJob.
    for (const job of pausedExpired) {
      await stopJob(job.id, deps, { error: "paused for over 7 days, stopped" });
    }
    // Liveness: rebuild what a restart lost, then end a job that is stalled or past its ceiling, and fold
    // usage / files into the records of the rest. (Lost runs were settled by reconcileV2Jobs above.)
    await sweepLiveness(new Set(orphaned.map((j) => j.id)), deps);
    await persistRetention({ load, save, deps }, nowMs);
  } catch (e) {
    console.warn("[delegate] sweep failed:", e?.message ?? e);
  }
}

// The one-time copy made before a release first rewrites the store destructively (per store file, remembered for the process).
const jobsBackups = new Map();
const jobsBackupFor = (deps) => {
  const path = deps.storePath ?? STORE_PATH;
  if (!jobsBackups.has(path)) jobsBackups.set(path, createStoreBackup(path));
  return deps.backupStore ?? jobsBackups.get(path);
};

// Retention prune: re-read the store fresh so the prune cannot clobber a write a concurrent
// writer persisted while this sweep was inspecting a stale snapshot.
//
// A worktree-less row's window may still be open (the user reopened the session after it
// finished), so pruning its record closes that window FIRST — a window left without a record
// would reappear as an ordinary top-level session. That close takes the session's resource
// lock (OUTER), so it runs before the store lock (INNER), and never for a superseded run
// (its window belongs to the successor).
async function persistRetention({ load, save, deps }, nowMs) {
  const peek = (await peekJobs({ ...deps, load, save })) ?? []; // (the plan only: the write below re-reads under the lock)
  if (peek.length === 0) return { pruned: 0, slimmed: 0 };
  const plan = applyRetention(peek, nowMs);
  if (plan.pruned.length > 0 || plan.slimmed > 0) {
    // Before ANYTHING is removed (a window closed, a record dropped, a field slimmed): the original, once. No copy → no rewrite, retried next sweep.
    const backup = await jobsBackupFor(deps ?? {}).ensure();
    if (!backup.ok) return { pruned: 0, slimmed: 0, skipped: backup.error };
  }
  for (const j of plan.pruned) {
    if (j.worktree) continue;
    await withSessionResources(j.childSessionID, async () => {
      const live = ((await load()) ?? []).find((x) => x.id === j.id) ?? j;
      if (!live.supersededBy) await closeJobWindowLocked(live, deps ?? {});
    });
  }
  return jobsLock.runExclusive(async () => {
    const jobs = await load();
    if (jobs.length === 0) return { pruned: 0, slimmed: 0 };
    const { retained, pruned, slimmed } = applyRetention(jobs, nowMs);
    if (pruned.length === 0 && slimmed === 0) return { pruned: 0, slimmed: 0 };
    await save(retained);
    return { pruned: pruned.length, slimmed };
  });
}

/**
 * Boot: bring a store written by an older release down to what the retention rules keep today (superseded copies, the fields a finished
 * record no longer needs) and remove the temp files an interrupted write left beside it. The sweep does the same every minute; this
 * makes the first read after an upgrade already small instead of waiting for it. Idempotent (a second run changes nothing) and never
 * throws: a store that can't be read or written is reported and left exactly as it was. The first time it would rewrite anything, the
 * original is copied beside it (`delegate-jobs.json.pre-compact-<date>`, never overwritten); when that copy can't be made nothing is
 * rewritten (`skipped`), here or by the sweep, until it can.
 */
export async function compactJobsStore(deps = {}) {
  const path = deps.storePath ?? STORE_PATH;
  const load = deps.load ?? (() => loadJobs(path));
  const save = deps.save ?? ((jobs) => saveJobs(jobs, path));
  const sizeOf = () => {
    try {
      return statSync(path).size;
    } catch {
      return null; // no store yet
    }
  };
  try {
    const before = sizeOf();
    const { pruned, slimmed, skipped } = await persistRetention({ load, save, deps }, (deps.now ?? Date.now)());
    const leftovers = (await removeStaleTempFiles(path)) + (await removeStaleTempFiles(livePathOf(path)));
    if (skipped) return { pruned, slimmed, leftovers, skipped }; // (reported by the backup; the server starts as usual)
    if (pruned > 0 || slimmed > 0 || leftovers > 0) {
      console.log(`[delegate] compacted the jobs store: ${pruned} records dropped, ${slimmed} slimmed, ${before ?? 0} → ${sizeOf() ?? 0} bytes, ${leftovers} leftover temp files removed`);
    }
    return { pruned, slimmed, leftovers };
  } catch (e) {
    console.warn("[delegate] compacting the jobs store failed (it is left as it was):", e?.message ?? e);
    return { pruned: 0, slimmed: 0, leftovers: 0, error: String(e?.message ?? e) };
  }
}

// What a record no longer needs once it has ended. Every field named here is read only while a record is LAUNCHING or paused (never by a
// finished one), and a continued round's new record keeps its own copy of whatever it inherits:
//   • `launch.text` — the opening prompt, resent only while the launch is unconfirmed (it repeats `prompt` and the task footer). `launch.messageId`
//     / `continuation` / `model` stay: they say which message belongs to which round.
// A record superseded by a confirmed successor is history, so it also drops what only a continuation or a resume of ITS OWN round could use
// (`permission`, `basePermission`, `projectPatterns`, `autonomyPolicy` — the successor inherited its own copies) and the progress strip.
// `permission` is the biggest field in the store (~11 KB a record), but a record whose next round may run on a machine keeps it
// (`mayUseAMachine`: on a named model, with a worktree or read-only; what follows a routine's read-only run on the box stays there): that machine is made
// from it, its Manta tools and its "Never" rules included.
// `prompt` and `result` stay: they are the round's own text (the learner and the cards read them).
const SUPERSEDED_DROPS = ["permission", "basePermission", "projectPatterns", "projectSecrets", "autonomyPolicy", "activity"];

/**
 * The slim form of a record, or the SAME object when there is nothing to drop. Pure; idempotent.
 * @param {object} j
 * @param {boolean} superseded  nothing can continue or resume THIS record any more (its successor is confirmed)
 */
export function slimJobRecord(j, superseded = false) {
  if (!j || typeof j !== "object" || !isTerminal(j) || j.launchState !== "running") return j;
  const mayUseAMachine = offBox(j) || (!!j.launch?.model && !j.onBox && (!!j.worktree || (j.isolation === "none" && !j.routine)));
  const dropKeys = [...(mayUseAMachine ? [] : ["permission"]), "requeue", ...(superseded ? SUPERSEDED_DROPS : [])].filter((k) => j[k] !== undefined);
  const trimLaunch = j.launch && typeof j.launch === "object" && (j.launch.text !== undefined || j.launch.restore !== undefined);
  if (dropKeys.length === 0 && !trimLaunch) return j;
  const out = { ...j };
  for (const k of dropKeys) delete out[k];
  if (trimLaunch) {
    const { text: _t, restore: _r, ...keep } = j.launch;
    out.launch = keep;
  }
  return out;
}

function applyRetention(jobs, nowMs) {
  const cutoff = nowMs - TERMINAL_RETENTION_MS;
  // BET-418 §B: a terminal job whose worktree was kept (dirty) must NOT be
  // pruned — its tmux window is still live and the record is what keeps it
  // recognisable as a job (pruning it would let the stale window reappear as
  // an ordinary top-level session). cleanedUp===false is set only by the new
  // cleanup path; undefined (old records) prunes as before. A record whose
  // result has not been posted to its parent yet is never pruned either.
  // A superseded record's resources belong to its successor: `cleanedUp:false` never keeps it.
  const isTerm = isTerminal;
  const pruned = new Set();
  for (const j of jobs) {
    if (isTerm(j) && j.finishedAt != null && j.finishedAt < cutoff && !keptRecord(j)) pruned.add(j.id);
  }
  let out = jobs.filter((j) => !pruned.has(j.id));
  // Records that can't be pruned don't use up the cap: once 50 of them piled up, every task was dropped as soon as it finished.
  const terminal = out.filter((j) => isTerm(j) && !j.supersededBy && !keptRecord(j));
  if (terminal.length > MAX_TERMINAL_JOBS) {
    const sorted = [...terminal].sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    const dropped = new Set(sorted.slice(0, terminal.length - MAX_TERMINAL_JOBS).map((j) => j.id));
    for (const id of dropped) pruned.add(id);
    out = out.filter((j) => !dropped.has(j.id));
  }
  // Every resumed turn of a long-lived session is a new record; the superseded ones are history of ONE session, so they never count
  // toward the cap. One survives per session — the record that came right before the live one, which a rollback hands back — and only
  // while the record that superseded it is still here: a superseded record whose successor is gone is a leftover nothing links to.
  // (Pruned until nothing changes, so ONE pass leaves a store a second pass would not touch, whatever order the records finished in.)
  const remaining = new Set(out.map((j) => j.id));
  const supersededRecords = out.filter((j) => isTerm(j) && j.supersededBy);
  for (let changed = true; changed; ) {
    changed = false;
    for (const j of supersededRecords) {
      if (pruned.has(j.id) || keptRecord(j) || remaining.has(j.supersededBy)) continue;
      pruned.add(j.id);
      remaining.delete(j.id);
      changed = true;
    }
  }
  const supersededBySession = new Map();
  for (const j of supersededRecords) {
    if (pruned.has(j.id)) continue;
    const list = supersededBySession.get(j.childSessionID) ?? [];
    list.push(j);
    supersededBySession.set(j.childSessionID, list);
  }
  for (const list of supersededBySession.values()) {
    const superseded = new Set(list.map((j) => j.id));
    const newest = (a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0) || (b.attempt ?? 1) - (a.attempt ?? 1);
    // the one whose successor is not itself superseded is the live round's predecessor; failing that, the newest
    const keeper = [...list].sort(newest).find((j) => !superseded.has(j.supersededBy)) ?? [...list].sort(newest)[0];
    for (const j of list) if (j !== keeper && !keptRecord(j)) pruned.add(j.id);
  }
  out = out.filter((j) => !pruned.has(j.id));
  // slim what is left (a superseded record only when its successor has confirmed its launch: until then a rollback restores it whole)
  const live = new Map(out.map((j) => [j.id, j]));
  let slimmed = 0;
  const retained = out.map((j) => {
    const successor = j.supersededBy ? live.get(j.supersededBy) : null;
    const next = slimJobRecord(j, !!successor && successor.launchState === "running");
    if (next !== j) slimmed++;
    return next;
  });
  return { retained, pruned: jobs.filter((j) => pruned.has(j.id)), slimmed };
}

/**
 * The sweeper is two pollers, each with its own in-flight guard: the settle pass (`reconcileV2Jobs`, every 30 s) releases the slots of
 * finished jobs and nothing else; the sweep (every 60 s) does the rest (result retries, questions, cleanup, liveness, retention). A slow
 * delivery or retention pass can no longer delay a release, and a stalled settle read can no longer hold retention.
 */
export function startSweeper(deps = {}, { intervalMs = SWEEP_INTERVAL_MS, settleIntervalMs = SETTLE_INTERVAL_MS, slowSettleMs = SLOW_SETTLE_PASS_MS } = {}) {
  const pathBound = { ...deps, ...boundStore(deps.storePath ?? STORE_PATH) };
  // (what the agents engine hands the delegate engine after this poller started: read when a pass runs, never copied)
  // (`remote`, `local`: switched on and off while the server runs)
  for (const name of ["restoreQueuedInput", "queuedStartGate", "remote", "local"]) Object.defineProperty(pathBound, name, { get: () => deps[name], enumerable: true, configurable: true });
  pathBound.detachCleanup = true;
  const now = deps.now ?? (() => Date.now());
  const sweep = startPoller(() => sweepDelegateJobs(pathBound, { settle: false }), { intervalMs, label: "delegate" });
  const settle = startPoller(
    async () => {
      const startedAt = now();
      const jobs = await reconcileV2Jobs(pathBound);
      const took = now() - startedAt;
      if (took > slowSettleMs) console.warn(`[delegate] settle pass took ${Math.round(took / 1000)}s (${jobs} jobs)`);
      // (in the background: starting work takes longer than a settle pass may)
      void startQueued(pathBound).catch((e) => console.warn("[delegate] starting queued work failed:", e?.message ?? e));
    },
    { intervalMs: settleIntervalMs, label: "delegate-settle", skip: backoffWhileOcQueued("delegate-settle", { threshold: PRIORITY_QUEUE_THRESHOLD }) },
  );
  return {
    stop() {
      sweep.stop();
      settle.stop();
    },
  };
}

// ---------------------------------------------------------------------------
// The queue: a launch a chat asked for that found the box full waits as a `queued` record (spec docs/reviews/2026-12-14-slots-queue-needs-you-topics.md §C)
//
// A queued record holds no slot (`countsTowardCap` counts `running` only) and has made nothing: no child, worktree or window. `startQueued` runs
// after every terminal write, on every settle pass and at boot, and starts the OLDEST one (across every project) while a slot is free, through the
// ordinary `startJob`, so the launch is never different from an immediate one: same ids, same routing, same worktree, same result to the
// asking chat. A start that fails ends the record `failed` and the chat gets that one result; a record that waited QUEUE_MAX_WAIT_MS does too.
// Stopping a queued record removes it and posts nothing: it never started, so no result is owed.
// ---------------------------------------------------------------------------

const startingQueued = new Set(); // queued records a pass is starting right now (two passes never start the same one)

/**
 * Start queued work while slots are free. Never throws for one record's trouble: that record ends `failed` and the pass goes on.
 * `deps.queuedStartGate(record)` (optional) answers `{ ok }` or `{ ok:false, reason }`: the background budget, asked again at the start.
 * `deps.restoreQueuedInput(input)` (optional) gives a stored input back the functions it lost (the agents engine's autonomy check).
 * @returns {Promise<number>} how many records it started
 */
export async function startQueued(deps = {}) {
  // (a pass is often set off from inside a launch: a queued record it starts must not take that launch's request identity)
  return outsideRequestLaunch(() => queuePass(deps));
}

async function queuePass(deps) {
  const { load = loadJobs, now = () => Date.now() } = deps;
  const held = new Set(); // refused by the gate in this pass: asked again at the next one
  let started = 0;
  // a task that waited for disk space stops saying so once there is room, even if it now waits for a slot
  for (const j of queuedInOrder((await load()) ?? [])) {
    if (j.waitReason === "disk" && !(await deps.diskShortage?.(j.parentDirectory))) await patchJob(j.id, { waitReason: null }, deps, { onlyIf: isQueued });
  }
  for (let round = 0; round < maxRunningJobs() * 4; round++) {
    const jobs = (await load()) ?? [];
    const waiting = queuedInOrder(jobs).filter((j) => !startingQueued.has(j.id));
    if (waiting.length === 0) break;
    // too old: it ends, whatever the slots are doing
    const stale = waiting.find((j) => now() - (j.queuedAt ?? now()) > QUEUE_MAX_WAIT_MS);
    if (stale) {
      startingQueued.add(stale.id);
      try {
        const waitedFor = stale.startUnanswered ? `waited 24 h: ${stale.startUnanswered}` : stale.notesRetryAt ? pinRefusal(stale).message : `waited 24 h for ${stale.waitReason === "disk" ? "disk space" : "a slot"}`;
        await endQueuedJob(stale, waitedFor, deps);
      } finally {
        startingQueued.delete(stale.id);
      }
      continue;
    }
    // with the box's slots taken only a machine can start something: a record it can take passes older ones, which only the box can run
    const full = jobs.filter(countsTowardCap).length >= maxRunningJobs();
    if (full && !deps.remote) break;
    const next = full ? await nextForMachine(waiting, held, deps) : waiting.find((j) => !held.has(j.id) && !notesHeld(j, now()));
    if (!next) break;
    if (startingQueued.has(next.id)) continue; // another pass took it while the machine was being asked about
    // nothing starts onto a nearly full disk: it keeps its place and is asked again at the next pass
    if (await deps.diskShortage?.(next.parentDirectory)) {
      held.add(next.id);
      if (next.waitReason !== "disk") await patchJob(next.id, { waitReason: "disk" }, deps, { onlyIf: isQueued });
      continue;
    }
    if (typeof deps.queuedStartGate === "function") {
      let verdict;
      try {
        verdict = await deps.queuedStartGate(next);
      } catch (e) {
        verdict = { ok: false, reason: `the budget couldn't be read (${e?.message ?? e})` };
      }
      if (!verdict?.ok) {
        held.add(next.id);
        if (next.waitReason !== "budget") await patchJob(next.id, { waitReason: "budget", waitDetail: verdict?.reason ?? null }, deps, { onlyIf: isQueued });
        continue;
      }
      if (next.waitReason) await patchJob(next.id, { waitReason: null, waitDetail: null }, deps, { onlyIf: isQueued });
    }
    startingQueued.add(next.id);
    let res;
    try {
      // asked before anything is made: notes that can't be loaded right now leave the record in its place, to be tried again later
      if (await notesDelayed(next.knowledgeProject, next.parentDirectory, deps)) {
        await patchJob(next.id, { notesRetryAt: now() + NOTES_RETRY_MS }, deps, { onlyIf: isQueued });
        continue;
      }
      // loaded: a record that stays queued from here on is waiting for a slot again
      if (next.notesRetryAt) await patchJob(next.id, { notesRetryAt: undefined }, deps, { onlyIf: isQueued });
      res = await startQueuedJob(next, deps, { machineOnly: full });
    } catch (e) {
      res = { ok: false, error: `couldn't start: ${e?.message ?? e}` };
    } finally {
      startingQueued.delete(next.id);
    }
    if (res?.ok) {
      if (res.queued) held.add(next.id); // its machine could not take it and no slot is free: back in line, asked again later
      else started++;
      continue;
    }
    if (res?.unanswered) {
      // the next pass asks again; the reason is kept for the 24 h limit
      console.warn(`[delegate] queued task ${next.id} stays queued: ${res.error}`);
      held.add(next.id);
      await patchJob(next.id, { startUnanswered: res.error }, deps, { onlyIf: isQueued });
      continue;
    }
    if (res?.stillQueued) {
      if (!full) break; // a slot was taken between the look and the start
      // it could not be offered at all (no base commit for a machine): finding that out costs git calls, so not on every pass
      machineRefused.set(next.id, now() + MACHINE_RETRY_MS);
      held.add(next.id);
      continue;
    }
    if (res?.code === QUEUE_GONE) continue; // stopped meanwhile
    startingQueued.add(next.id);
    try {
      await endQueuedJob(next, res?.error ?? "the task couldn't be started", deps);
    } finally {
      startingQueued.delete(next.id);
    }
  }
  return started;
}

/** "yes": a machine can take this queued record now. "no": not this one. "full": no machine for anything. */
async function machineRoom(record, deps) {
  const input = record.queued?.input ?? {};
  // (a queued follow-up round of a task on the box is judged by what `roundToMachine` reads off its record; one of a task that last ran on a
  // machine starts from what that machine delivered)
  const round = record.queued?.continuation;
  const keptHere = round ? input.boxResume || input.stayOnBox || record.onBox : input.onBox;
  const at = (deps.now ?? Date.now)();
  if (keptHere || (machineRefused.get(record.id) ?? 0) > at || notesHeld(record, at)) return "no";
  try {
    if (round) {
      const old = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === record.continues);
      if (!old || ((!offBox(old) || old.isolation === "none") && !(await machineTipOf(old, deps)))) {
        machineRefused.set(record.id, at + MACHINE_RETRY_MS); // (finding this out costs git calls: not on every pass)
        return "no";
      }
      const model = await roundMachineModel(record, old, deps);
      return model ? await deps.remote.room({ ...record, launch: { ...record.launch, model } }) : "no";
    }
    // the model that was asked for: a waiting record's `launch` gets its own only when the task starts (a tracker's question has it already)
    const model = parseModelString(record.requestedModel) ?? record.launch?.model;
    return await deps.remote.room({ ...record, ...input, agent: record.agent, ...(model ? { launch: { ...record.launch, model } } : {}) });
  } catch (e) {
    console.warn(`[delegate] couldn't ask whether a machine can take ${record.id}; it waits for a slot:`, e?.message ?? e);
    return "no";
  }
}

// One pass at a time asks: behind a coordinator that doesn't answer, the others leave the machines to it instead of piling up
// (with a slot of the box free they never ask, so they still start what the box can run).
const askingMachines = new WeakSet(); // `deps.remote`

/** The oldest queued record a machine can take now, or null. A record it can't is added to `held`. */
async function nextForMachine(waiting, held, deps) {
  if (askingMachines.has(deps.remote)) return null;
  askingMachines.add(deps.remote);
  try {
    for (const record of waiting) {
      if (held.has(record.id)) continue;
      const room = await machineRoom(record, deps);
      if (room === "full") return null;
      if (room === "yes") return record;
      held.add(record.id);
    }
    return null;
  } finally {
    askingMachines.delete(deps.remote);
  }
}

/**
 * A tracker launch the box's caps refuse may still start on a machine. null: the question doesn't come up (no machines, not the tracker's,
 * the box takes it). "yes": a machine can take it now. "never": no machine may take this task. "wait": the machines are full, or a queued
 * chat task that a machine could run goes first.
 * Asks the coordinator: never call it under the jobs lock.
 */
async function trackerMachineRoom(input, deps) {
  if (!deps.remote || !trackerRefOf(input)) return null;
  const at = (deps.now ?? Date.now)();
  const jobs = (await (deps.load ?? loadJobs)()) ?? [];
  if (launchRefusal(jobs, input.parentSessionID, input, at)?.error !== CAP_ERROR) return null;
  const model = toDeliverModel(input.model) ?? parseModelString(input.model) ?? undefined;
  const room = await machineRoom({ agent: launchAgentOf(input), queued: { input }, launch: { model } }, deps);
  if (room !== "yes") return room === "no" ? "never" : "wait";
  for (const record of queuedInOrder(jobs)) {
    if (waitsForSlot(record, at) && (await machineRoom(record, deps)) === "yes") return "wait";
  }
  return "yes";
}

/** The cap's refusal of a tracker launch; `noMachine` tells the tracker that no machine may take this task either. */
const trackerCapRefusal = (machine, refusal = { ok: false, error: CAP_ERROR }) => (machine === "never" ? { ...refusal, noMachine: true } : refusal);

// One record's start: its stored input, back as the launch's own, through startJob.
async function startQueuedJob(queuedStub, deps, { machineOnly = false } = {}) {
  // a record queued before every launch named a model gets one from the migration's own rules before it starts
  let stub = queuedStub;
  if (!stub.queued?.continuation && !stub.queued?.input?.model && !stub.requestedModel && !stub.model && deps.pendingModel) {
    let model;
    try {
      model = await deps.pendingModel(stub);
    } catch (e) {
      // it can't be told yet (the sign-ins are still loading): the task keeps its place and is asked again
      return { ok: false, unanswered: true, error: `couldn't tell which model it runs on yet: ${e?.message ?? e}` };
    }
    if (model) stub = { ...stub, requestedModel: model };
  }
  // a launch whose checks live in the agents engine waits until that engine has handed them over (a boot pass can come first)
  const input0 = stub.queued?.input ?? {};
  if ((input0.autonomyFlags || input0.chatOwner) && typeof deps.restoreQueuedInput !== "function") return { ok: false, stillQueued: true, error: "the box is still starting" };
  let input = { ...(stub.queued?.input ?? {}), prompt: stub.prompt, queuedJobId: stub.id, ...(machineOnly ? { machineOnly } : {}) };
  // the model saved on the record when it was queued
  if (!input.model && !stub.queued?.continuation) input.model = stub.requestedModel ?? stub.model ?? undefined;
  // a specialist's follow-up round that was started as a new launch keeps the settings it must run under as data
  if (input.continuationAutonomy) input.autonomy = continuationAutonomy(deps, input.continuationAutonomy);
  if (typeof deps.restoreQueuedInput === "function") input = await deps.restoreQueuedInput(input);
  // a round of an existing task (its session and branch): the rest of the continuation, for the record that waited
  if (stub.queued?.continuation) return continueJobRecord(stub.continues, { ...input, sessionID: stub.parentSessionID }, deps, { stub });
  const res = await startJob(input, deps);
  // a request-bound launch that is now running: its operation leaves `launching` (the end of the job settles it from there). One that
  // got no answer is unconfirmed instead, like a live call's: the request's own reconcile confirms or gives it back.
  const mark = res?.uncertain ? deps.requestDelivery?.queuedUnconfirmed : deps.requestDelivery?.queuedStarted;
  if (res?.ok && !res.queued && stub.requestTracking?.operationId && mark) {
    try {
      mark(stub.requestTracking.operationId);
    } catch (e) {
      console.warn(`[delegate] couldn't settle the request operation of ${stub.id}:`, e?.code ?? e?.message ?? e);
    }
  }
  return res;
}

/** The named-models migration's write: each of these queued records gets its model, if it still has none. */
export async function setQueuedModels(models, deps = {}) {
  await updateRecords(deps, (jobs) => {
    const changed = new Map();
    for (const job of jobs) {
      const model = models.get(job.id);
      if (model && isQueued(job) && !job.requestedModel && !job.model) changed.set(job.id, { ...job, requestedModel: model, model });
    }
    return changed;
  });
}

// A queued record that can't start: `failed` with the reason, and the asking chat hears it once (the same result a job that fails after it
// started gets). A start that was refused after it had begun took its record back: the copy read before the start stands in for it.
async function endQueuedJob(stub, error, deps) {
  const { load = loadJobs, save = saveJobs, publish, now = () => Date.now() } = deps;
  const ended = await jobsLock.runExclusive(async () => {
    const jobs = (await load()) ?? [];
    const at = jobs.findIndex((j) => j.id === stub.id);
    if (at !== -1 && !isQueued(jobs[at])) return null; // it is running or over: not ours to end
    const { queued: _input, waitReason: _w, waitDetail: _d, notesRetryAt: _n, startUnanswered: _u, ...rest } = at === -1 ? stub : jobs[at];
    const next = { ...rest, status: "failed", error, endReason: "never-started", launchState: "never_started", finishedAt: now(), completionDelivery: resultDeliveryFor(rest, true), cleanedUp: true };
    // (a round of a task on a machine waits under the number it would ask with: ended unrun, it names the run before it again, the one
    // the box gives up when it goes on with the task)
    const before = jobs.find((j) => j.id === next.continues);
    if (next.place && offBox(before)) next.place = { ...next.place, key: before.place.key };
    if (at === -1) jobs.push(next);
    else jobs[at] = next;
    // (a round that took its record back when its start was refused leaves its task's last round un-superseded: it is superseded again)
    if (next.continues) for (let i = 0; i < jobs.length; i++) if (jobs[i].id === next.continues && !jobs[i].supersededBy) jobs[i] = { ...jobs[i], supersededBy: next.id };
    await save(jobs);
    publish?.({ kind: "delegate.updated", payload: { id: next.id, status: "failed", launchState: next.launchState } });
    return next;
  });
  if (!ended) return;
  console.warn(`[delegate] queued task ${ended.id} ended without starting: ${error}`);
  // (the chat is told by the result below: the request's operation is settled as never started without telling the lead to retry)
  if (ended.requestTracking?.operationId && deps.requestDelivery?.cancelQueued) {
    try {
      deps.requestDelivery.cancelQueued(ended.requestTracking.operationId, error);
    } catch (e) {
      if (e?.code !== "not_found") console.warn(`[delegate] couldn't settle the request operation of ${ended.id}:`, e?.code ?? e?.message ?? e);
    }
  }
  await notifyJobEnded(ended, deps, { kickQueue: false });
  if (ended.completionDelivery === "pending") await deliverJobResult(ended.id, deps);
}

/**
 * Take a queued record away (the chat's stop, a parent that is gone, a delete): nothing started, so no result is posted. A request-bound
 * one gives its reservation back as cancelled (never_started, and the lead is not told to retry what was cancelled). Resolves the record,
 * or null when `id` isn't queued.
 */
async function cancelQueuedJob(id, deps) {
  const { load = loadJobs, save = saveJobs, publish } = deps;
  const removed = await jobsLock.runExclusive(async () => {
    const jobs = (await load()) ?? [];
    const job = jobs.find((j) => j.id === id && isQueued(j));
    if (!job) return null;
    if (job.reportedStarted) {
      const { queued: _input, waitReason: _w, waitDetail: _d, reportedStarted: _r, ...rest } = job;
      const ended = { ...rest, status: "stopped", error: "stopped by user", launchState: "never_started", finishedAt: (deps.now ?? Date.now)(), completionDelivery: resultDeliveryFor(rest, true), cleanedUp: true };
      await save(jobs.map((j) => (j.id === id ? ended : j)));
      return { ...ended, reportedStarted: true };
    }
    // a queued round of an existing task: the task's last round is listed again
    await save(jobs.filter((j) => j.id !== id).map((j) => {
      if (j.id !== job.continues || j.supersededBy !== id) return j;
      const { supersededBy: _gone, ...given } = j;
      // (the numbers the cancelled round asked a machine under stay used: `nextAttempt`)
      const rest = job.placeAttempt ? { ...given, placeAttempt: job.placeAttempt } : given;
      // a cancelled automatic resume stays cancelled: the round before it isn't asked again
      return rest.completionDelivery === "deferred" ? { ...rest, completionDelivery: "not-needed" } : rest;
    }));
    return job;
  });
  if (!removed) return null;
  if (removed.reportedStarted) {
    publish?.({ kind: "delegate.updated", payload: { id, status: removed.status, launchState: removed.launchState } });
    await notifyJobEnded(removed, deps, { kickQueue: false });
    if (removed.completionDelivery === "pending") await deliverJobResult(id, deps);
    return removed;
  }
  try {
    deps.dropRun?.(id); // it never started: nothing of it stays on the item
  } catch (e) {
    console.warn(`[work] couldn't take the cancelled run ${id} off its item (the sweep will mark it lost):`, e?.message ?? e);
  }
  if (removed.requestTracking?.operationId && deps.requestDelivery?.cancelQueued) {
    try {
      deps.requestDelivery.cancelQueued(removed.requestTracking.operationId, "The queued task was stopped before it started");
    } catch (e) {
      if (e?.code !== "not_found") console.warn(`[delegate] couldn't give back the request reservation of ${id}:`, e?.code ?? e?.message ?? e);
    }
  }
  publish?.({ kind: "delegate.updated", payload: { id, status: "deleted" } });
  return removed;
}

// ---------------------------------------------------------------------------
// Stopping and deleting
// ---------------------------------------------------------------------------

// Shared lock + lookup + running-guard for the job-lifecycle controls (stop,
// pause). The callback runs INSIDE the jobs-store lock and performs its own
// save — the read-check-mutate sequence stays atomic against other writers.
async function withRunningJob(id, deps, fn, { allowPaused = false } = {}) {
  const { load = loadJobs } = deps;
  return jobsLock.runExclusive(async () => {
    const jobs = await load();
    const idx = jobs.findIndex((j) => j.id === id);
    if (idx === -1) return { ok: false, error: "not found" };
    const job = jobs[idx];
    if (job.status !== "running" && !(allowPaused && job.status === "paused")) {
      return { ok: false, error: "job not running", status: job.status };
    }
    return fn(jobs, idx, job);
  });
}

// What the request keeps about a job that ended (its code version, its end). Tracking never stands in the way of the job's result: a
// failure here is logged and the result is delivered anyway. (The cleanup that follows still needs the evidence, so it stays held
// until the next pass records it.)
async function retainRequestEvidence(job, deps) {
  if (!job.requestTracking) return;
  try {
    if (!deps.requestDelivery) throw new Error("request tracking is not connected");
    await endEvidence(job, deps);
  } catch (e) {
    console.warn(`[delegate] couldn't record the request evidence of ${job.id}; its result is delivered anyway:`, e?.message ?? e);
  }
}

// A job reached a final state (finished, failed, timed out or stopped by the user): the agents engine releases the
// proposals its Architect round held and answers with one Outcome line per proposal; those lines are stored on the record
// BEFORE the result is built and delivered to the parent, so the parent is told what really happened. Never breaks the
// job's own transition.
//
// Then, for EVERY job (not only the Architect's), `afterJobEnded(job)` — the one hook a consumer such as the routines engine uses to settle a run
// from its task. It runs here, after the Architect's proposals were released, because this is the one place both terminal paths
// (`finishV2Job` and `stopJob`) go through.
async function notifyJobEnded(job, deps, { kickQueue = true } = {}) {
  // a slot is free: queued work takes it (in the background: the start must not hold up this job's own result)
  if (kickQueue) void startQueued(deps).catch((e) => console.warn("[delegate] starting queued work failed:", e?.message ?? e));
  await retainRequestEvidence(job, deps);
  if (typeof deps.onJobEnded === "function" && job?.architect) {
    try {
      const ended = await deps.onJobEnded(job);
      const outcome = Array.isArray(ended?.outcome) ? ended.outcome.filter((l) => typeof l === "string" && l) : [];
      if (outcome.length > 0) await patchJob(job.id, { architectOutcome: outcome }, deps);
    } catch (e) {
      console.warn(`[delegate] onJobEnded failed for ${job.id}:`, e?.message ?? e);
    }
  }
  if (typeof deps.afterJobEnded === "function") {
    try {
      // (the record as it is now: the Architect's outcome lines are on it)
      const fresh = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === job.id) ?? job;
      await deps.afterJobEnded(fresh);
    } catch (e) {
      console.warn(`[delegate] afterJobEnded failed for ${job.id}:`, e?.message ?? e);
    }
  }
}

/**
 * stopJob interrupts the child session with oc.abortSession, marks the job
 * `stopped` in ONE terminal write (result-delivery fields included), posts its
 * one result to the parent, then cleans up the window + worktree (a dirty
 * worktree keeps both; the branch always survives).
 *
 * A PAUSED job can be stopped too (2026-09-25: nine workers frozen by an old
 * dispatch bug could not be stopped by any tool, so their cancelled cards
 * could never be archived). A paused job has no turn in flight, so there is
 * nothing to interrupt — but it still emits its `stopped` result: a job reports
 * exactly one result, at its final terminal state.
 */
export async function stopJob(id, deps = {}, { error: stopError } = {}) {
  const {
    save = saveJobs,
    publish,
    abortSession,
    now = () => Date.now(),
  } = deps;
  // A queued task never started: stopping it takes the record away and posts nothing.
  const cancelled = await cancelQueuedJob(id, deps);
  if (cancelled) return cancelled.reportedStarted ? { ok: true } : { ok: true, queued: true };
  // Cancel a handoff pending on the job's session BEFORE the abort below ends its turn: the
  // turn end would otherwise find the handoff and carry on with it.
  await cancelPendingHandoffOf(id, ["running", "paused"], deps);
  // Under the jobs-store lock: the read-check-mutate is atomic, so a stop cannot
  // race another writer into a half-state. The N7 / admission delivery happens
  // after the lock is released.
  const target = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === id);
  if (onMachine(target) && target.status === "running" && target.launchState !== "never_started") return askMachine(id, "stop", deps);
  if (offBox(target) && target.status === "paused" && deps.remote) {
    const told = await tellMachine(target, "stop", deps);
    if (!told.ok) return told;
  }
  const stopped = await withRunningJob(id, deps, async (jobs, idx, job) => {
    if (job.status === "running" && abortSession && job.childSessionID && job.launchState !== "creating" && job.launchState !== "placing" && !onMachine(job)) {
      try {
        await abortSession(job.childSessionID);
      } catch (e) {
        // opencode no longer has the session: nothing is left to interrupt, the stop stands. Any other failure means the turn may
        // still be running, so the job is NOT recorded as stopped (nothing delivered, the slot stays taken) and the caller is told:
        // the UI shows the error, the sweeper's pass tries again, a chat's `delegate_stop` relays it to the model.
        // A first launch whose opening prompt was never sent has no work to interrupt: the stop stands too (`submitCommand` then sends nothing).
        if (e?.status !== 404 && !(isFirstLaunch(job) && job.submittedAt == null)) {
          console.warn(`[delegate] abortSession failed for ${id}; the job stays ${job.status}:`, e?.message ?? e);
          // the user wanted it stopped: if opencode's own stop cuts it off, the box doesn't resume it
          jobs[idx] = { ...job, stopTried: true };
          await save(jobs);
          return { ok: false, interruptFailed: true, status: job.status, error: `couldn't interrupt the task's session (${e?.message ?? e}); it is still running. Try again` };
        }
      }
    }
    const manta = completionOwnerOf(job) === "manta";
    const updated = {
      ...job,
      status: "stopped",
      error: stopError ?? "stopped by user",
      stopRequested: true,
      finishedAt: now(),
      pauseRequested: false,
      pausedAt: null,
      completionMessageId: manta ? (job.completionMessageId ?? mintMessageId()) : (job.completionMessageId ?? null),
      completionDelivery: resultDeliveryFor(job, manta),
      commandWait: undefined,
      ...(manta && job.childSessionID && !offBox(job) && job.launchState !== "placing" ? { stopOwed: { why: "with", at: now() } } : {}),
    };
    jobs[idx] = updated;
    await save(jobs);
    pauseInterrupts.delete(updated.id);
    publish?.({
      kind: "delegate.updated",
      payload: { id: updated.id, status: updated.status, activity: updated.activity },
    });
    return { ok: true, deliver: updated.completionDelivery === "pending", stopped: updated };
  }, { allowPaused: true });
  if (stopped?.stopped) {
    await finishOwedStop(id, deps);
    await unlockRunWorktree(stopped.stopped, deps);
    // where the branch was when it stopped, as every other end records it: a later round makes a deleted branch again there (read outside the jobs lock)
    const endHead = await readEndHead(stopped.stopped, deps);
    const ended = (endHead && (await patchJob(id, { endHead }, deps))) || stopped.stopped;
    await notifyJobEnded(ended, deps);
    if (stopped.deliver) await deliverJobResult(id, deps);
    await finishV2Cleanup(stopped.stopped, deps);
    return { ok: true };
  }
  return stopped;
}

// The record `id` names, or the 404 refusal the owned stop / steer answer when it is gone (one place, so the two don't repeat it).
async function jobOrNotFound(id, deps) {
  const { load = loadJobs } = deps;
  const job = ((await load()) ?? []).find((j) => j.id === id);
  return job ? { job } : { refusal: { ok: false, status: 404, error: "that background job no longer exists" } };
}

/**
 * `delegate_stop`: stop one of the CALLER's jobs. Same ownership rule as `extendJob` / `continueJob` (the job's parent session or a
 * session of its handoff chain), then exactly `stopJob`'s semantics. Every refusal is `{ok:false, status, error}`; the error is text for
 * the model. A job that already ended (or was already stopped) is a 409 "not running", so a second stop changes nothing.
 * The UI and the sweeper stop jobs through `stopJob` directly: they are not a chat and have no session to check.
 * @param {string} id
 * @param {{ sessionID: string }} input `sessionID` is the caller's own session
 */
export async function stopOwnedJob(id, input, deps = {}) {
  const found = await jobOrNotFound(id, deps);
  if (!found.job) return found.refusal;
  const { job } = found;
  if (!callerOwnsJob(job, input?.sessionID, deps)) return NOT_YOURS;
  const res = await stopJob(id, deps);
  if (res?.ok) return { ok: true, ...(res.queued ? { queued: true } : {}) };
  if (res?.interruptFailed) return { ok: false, status: 502, error: res.error };
  // stopJob refuses a job that is neither running nor paused, and tells which state it is in
  return { ok: false, status: 409, error: `that job is not running (${res?.status ?? "ended"})` };
}

/**
 * `delegate_send` to a job that is still RUNNING: steer it. The message goes into the task's own turn (`deliverToTask`'s steer, the way the user's
 * answers do), so it reads it at its next step; no new round starts and the task's one result still comes back as it would have. Same ownership rule
 * as `stopOwnedJob`. A job that is not running is `{ notRunning: true }` and nothing happens: the caller's own path (another round of a finished job,
 * the refusals of a paused or queued one) answers it. A task that is between steps or ending can't take a steer: that is a 409 saying so.
 * @param {string} id
 * @param {{ prompt: string, sessionID: string }} input `sessionID` is the caller's own session
 */
export async function steerOwnedJob(id, input, deps = {}) {
  const found = await jobOrNotFound(id, deps);
  if (!found.job) return found.refusal;
  const { job } = found;
  if (job.status !== "running") return { ok: false, notRunning: true };
  if (!callerOwnsJob(job, input?.sessionID, deps)) return NOT_YOURS;
  if (typeof input?.prompt !== "string" || !input.prompt.trim()) return { ok: false, status: 400, error: "prompt is required" };
  if (job.origin === "observed" || completionOwnerOf(job) !== "manta") {
    return { ok: false, status: 409, error: "only jobs started with delegate or a handoff can be sent a message while they run" };
  }
  const out = await deliverToTask(rootJobOf(job), input.prompt, { messageID: mintMessageId(), steerOnly: true }, deps);
  if (out?.error) return { ok: false, status: 502, error: out.error };
  if (out?.delivery === "steer") {
    // The ask record takes a sub-line only when a run is first tied, so a steer can't change it: in a trial project that is said.
    const tie = input.now && typeof deps.linkAsk === "function" ? await deps.linkAsk({ kind: "run", ref: job.id, fromSession: input.sessionID }) : null;
    return { ok: true, steered: true, ...(tie?.how ? { askNote: 'The sub-line was not changed: change a running job\'s sub-line with the ask tool ({op:"now"}).' } : {}) };
  }
  return { ok: false, status: 409, error: "that job is between steps or about to finish, so it can't take a message right now — try again in a moment, or wait for its result" };
}

/**
 * deleteJob removes the tmux window, then calls
 * local.gitRemoveWorktree({ path, force }), then removes the record.
 * force defaults to false. If gitRemoveWorktree returns {removed:false,
 * reason:"dirty"}, keep the worktree AND keep the job record, and return that
 * reason so the UI can explain it. The engine's own paths NEVER pass
 * force: true.
 */
export async function deleteJob(id, deps = {}, opts = {}) {
  const { load = loadJobs } = deps;
  // The window / worktree part runs under the session's resource lock (OUTER) and then the
  // store lock (INNER). A resume swaps a record's child, so the lock taken from a peek is
  // re-checked against the live record and the attempt retried when it moved.
  for (let attempt = 0; attempt < 3; attempt++) {
    const peek = (await load()).find((j) => j.id === id);
    if (!peek) return { ok: false, error: "not found" };
    if (isQueued(peek)) {
      const gone = await cancelQueuedJob(id, deps);
      if (!gone) return { ok: false, error: "not found" };
      if (!gone.reportedStarted) return { ok: true };
      continue; // it was ended, not taken away: now it is deleted as any ended job
    }
    const outcome = await withSessionResources(peek.childSessionID, () => deleteJobLocked(id, peek.childSessionID, deps, opts));
    if (!outcome.moved) return outcome;
  }
  return { ok: false, error: "the job changed while it was being deleted — try again" };
}

async function deleteJobLocked(id, lockedChild, deps, opts) {
  const {
    load = loadJobs,
    save = saveJobs,
    publish,
    killWindow,
    gitRemoveWorktree,
  } = deps;
  // Under the jobs-store lock: the load → remove-record save is atomic.
  return jobsLock.runExclusive(async () => {
    const jobs = await load();
    const idx = jobs.findIndex((j) => j.id === id);
    if (idx === -1) return { ok: false, error: "not found" };
    let job = jobs[idx];
    if (job.childSessionID !== lockedChild) return { moved: true };
    if (job.requestTracking) {
      if (!isTerminal(job)) return { ok: false, error: "Stop the request-bound job before deleting it" };
      if (!deps.requestDelivery) return { ok: false, error: "Request evidence must be retained before deleting this job" };
      await endEvidence(job, deps);
    }

    // A superseded run's window and worktree belong to its successor: only the record goes.
    if (job.supersededBy) {
      await save(jobs.filter((j) => j.id !== id));
      publish?.({ kind: "delegate.updated", payload: { id, status: "deleted" } });
      return { ok: true };
    }

    // A virtual job row may have been opened since this record's original holder closed.
    // Explicit deletion still closes that holder, regardless of its owner stamp.
    if (typeof deps.listProjects === "function") {
      const stamped = findStampedWindow(await deps.listProjects(), job.childSessionID);
      if (stamped) job = { ...job, tmuxSession: stamped.tmuxSession, windowIndex: stamped.windowIndex };
    }

    // V2 rows with no worktree (background commands / subagents): closing the
    // row of work that is still running, unresolved, or holds an unposted result
    // closes the WINDOW only — the record stays, and still reports when the work
    // ends, until retention prunes it. A finished, delivered row is closed for
    // good (window + record) as before.
    if (
      !job.worktree &&
      (!isTerminal(job) || job.launchState === "uncertain" || job.completionDelivery === "pending")
    ) {
      await closeJobWindowLocked(job, deps, { explicit: true });
      jobs[idx] = { ...job, windowIndex: null };
      await save(jobs);
      publish?.({ kind: "delegate.updated", payload: { id, status: job.status, launchState: job.launchState } });
      return { ok: true, retained: true };
    }

    // (with workers off there is nobody to tell; a kept machine has its own expiry)
    if (offBox(job) && deps.remote) {
      const told = await tellMachine(job, "remove", deps);
      if (!told.ok) return told;
    }

    // 1. Remove the tmux window (best-effort).
    if (killWindow && job.tmuxSession != null && job.windowIndex != null) {
      try {
        await killWindow({ sessionName: job.tmuxSession, windowIndex: job.windowIndex });
      } catch (e) {
        console.warn(`[delegate] killWindow failed for ${id}:`, e?.message ?? e);
      }
    }

    // 2. Remove the worktree (non-forced by default; force only via the §12
    // explicit override — see the header comment).
    if (gitRemoveWorktree && job.worktree) {
      try {
        const res = await gitRemoveWorktree({ path: job.worktree, force: opts?.force === true });
        if (res && res.removed === false && res.reason === "dirty") {
          // Keep the worktree AND keep the job record; report `dirty`.
          return { ok: false, error: "dirty", reason: "dirty" };
        }
        await deps.removeTaskScratch?.(job.worktree);
      } catch (e) {
        console.warn(`[delegate] gitRemoveWorktree failed for ${id}:`, e?.message ?? e);
        // A failed remove leaves the worktree on disk; still drop the record so
        // the UI isn't stuck, but surface the error.
      }
    }

    // 3. Remove the record.
    const next = jobs.filter((j) => j.id !== id);
    await save(next);
    deps.liveness?.drop(id);
    publish?.({ kind: "delegate.updated", payload: { id, status: "deleted" } });
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Pausing, resuming, reconciliation (spec §11.6)
//
// `paused` is a distinct, non-terminal state. A paused job keeps its window,
// worktree and branch; only its V2 child session is interrupted. Paused jobs
// do NOT count against the global running cap (the box's job limit counts only
// `running`), so parking a job frees a slot while keeping its work intact.
//
// pause → pauseJob flags the job; at its next completed-tool-part boundary
//   (observeEvent → interruptForPause) the child is interrupted, and the
//   child's raw `interrupted` outcome parks the job (finishV2Job).
// resume → a FRESH V2 child is created in the SAME worktree/branch (never a new
//   worktree), re-acquiring a cap slot like a fresh start, and seeded with the
//   original prompt plus git log / git status / last progress.
// ---------------------------------------------------------------------------

/**
 * Request a pause. Only flags the job — the actual transition to `paused`
 * happens when its child is interrupted at the job's next completed-tool-part
 * boundary, so an in-flight tool is never interrupted mid-write. Idempotent for
 * a running job (re-sets the flag).
 */
export async function pauseJob(id, deps = {}) {
  const { save = saveJobs, publish } = deps;
  await cancelPendingHandoffOf(id, ["running"], deps); // before the flag: a handoff still starting must see the pause
  const target = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === id);
  if (onMachine(target)) return askMachine(id, "pause", deps);
  // (asking for a machine with no slot to fall back on: it may go back to the queue, where there is nothing to pause)
  if (target?.noSlot && target.status === "running") return { ok: false, error: "pause isn't available for this job" };
  const res = await withRunningJob(id, deps, async (jobs, idx, job) => {
    // V2 owns a background command's / subagent's lifecycle: there is nothing
    // to park, so the control is refused rather than half-working.
    if (job.origin === "command" || completionOwnerOf(job) === "opencode") {
      return { ok: false, error: "pause isn't available for this job" };
    }
    const updated = { ...job, pauseRequested: true };
    jobs[idx] = updated;
    await save(jobs);
    // Status stays "running" until the child's interrupted outcome parks the job;
    // the flag is what observeEvent acts on.
    publish?.({
      kind: "delegate.updated",
      payload: { id: updated.id, status: updated.status, pauseRequested: true },
    });
    return { ok: true, job: updated };
  });
  return res;
}

/**
 * A stopped / paused job must not be moved onto a handoff successor: cancel any handoff pending on its session. Only for
 * a job Manta completes — an adopted (opencode-owned) session's pending handoff behaves as before. Never throws.
 */
async function cancelPendingHandoffOf(id, statuses, deps = {}) {
  if (typeof deps.cancelPendingHandoff !== "function") return;
  try {
    const job = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === id);
    if (!job?.childSessionID || !statuses.includes(job.status) || completionOwnerOf(job) !== "manta") return;
    await deps.cancelPendingHandoff(job.childSessionID);
  } catch (e) {
    console.warn(`[delegate] cancelling the pending handoff of ${id} failed:`, e?.message ?? e);
  }
}

/**
 * @returns {Promise<number>} the box-wide count of currently `running` jobs.
 * Paused jobs are excluded (they do not consume a cap slot).
 */
export async function runningJobCount(deps = {}) {
  const { load = loadJobs } = deps;
  const jobs = await load();
  return jobs.filter(countsTowardCap).length;
}

/**
 * Build the opening prompt for a RESUME: the original prompt plus context that
 * lets a fresh session pick up where the aborted one left off in the SAME
 * worktree/branch — the last ~20 commits, the porcelain status, and the job's
 * last progress report (read from the OLD child session, before it is replaced).
 */
async function buildResumePrompt(job, deps, childSessionID) {
  const { gitRun, readProgress } = deps;
  const blocks = [String(job.prompt ?? "").trim()];
  if (job.worktree && gitRun) {
    try {
      const { stdout } = await gitRun(["-C", job.worktree, "log", "--oneline", "-20"]);
      // trimEnd (NOT trim): porcelain-style output preserves a meaningful
      // leading column, and the log is a list we never want right-padded.
      const log = String(stdout ?? "").trimEnd();
      blocks.push(`Recent commit history (branch ${job.branch ?? job.worktree}):\n${log || "(no commits yet)"}`);
    } catch {
      /* best-effort */
    }
    try {
      const { stdout } = await gitRun(["-C", job.worktree, "status", "--porcelain"]);
      // trimEnd, not trim: git status --porcelain uses a leading two-column
      // status (index/worktree) whose first character can be a space — trimming
      // the head would silently corrupt the per-file status of the first entry.
      const st = String(stdout ?? "").trimEnd();
      blocks.push(`Working tree status:\n${st || "(clean)"}`);
    } catch {
      /* best-effort */
    }
  }
  if (readProgress && childSessionID) {
    try {
      const rec = await readProgress(childSessionID);
      if (rec) {
        const bits = [];
        if (rec.label) bits.push(String(rec.label));
        if (rec.step != null) {
          const total = rec.total != null ? ` of ${rec.total}` : "";
          bits.push(`step ${rec.step}${total}`);
        }
        if (rec.state) bits.push(String(rec.state));
        if (rec.detail) bits.push(String(rec.detail));
        blocks.push(`Last progress report:\n${bits.length ? bits.join(" — ") : "(none)"}`);
      }
    } catch {
      /* best-effort */
    }
  }
  return blocks.filter((b) => b && b.trim()).join("\n\n---\n\n");
}

const REQUEST_TOOL_ALLOWS = [
  { permission: "request_context", pattern: "*", action: "allow" },
  { permission: "request_report", pattern: "*", action: "allow" },
];

/**
 * The rules of a new session of a handed-off task, from what it started with (`basePermission`) and the settings and project
 * pages of now. A resume's, and a follow-up's whose record has none.
 */
async function handedOffRules(job, sessionID, policy, deps) {
  const base = Array.isArray(job.basePermission) ? job.basePermission : [];
  // the project's own commands, read now (the new session gets the current page too)
  const project = await projectActionsFor(deps, job.parentDirectory);
  const pp = buildProjectPatterns(project.entries);
  if (pp.error) return { ok: false, error: pp.error };
  const home = deps.home ?? homedir();
  // (not a task with the secret tools: it is given copies under its own session folder, and no project file is opened to it)
  const projectSecrets = job.architect || job.secretTools
    ? []
    : await projectSecretsFor(deps, {
        workspace: job.tmuxSession ?? resolveChainOwner(await deps.listProjects(), job.parentSessionID, deps)?.tmuxSession ?? null,
        project: job.project,
        parentDirectory: job.parentDirectory,
      });
  // the Architect's ruleset comes from its own builder: nothing survives from the old attempt but the stamp
  const permission = job.architect
    ? normalizeJobRuleset(buildArchitectRuleset({ policy, agentDir: job.agentDir ?? null, home, projectPatterns: pp, sessionID }), { allowQuestion: true })
    : normalizeJobRuleset([...base, ...jobRules(policy, { base, home, agentDir: job.agentDir ?? null, projectPatterns: pp, sessionID, projectSecrets }), ...trackerAllows(job, { specialist: true })], { allowQuestion: true });
  return { ok: true, permission, projectPatterns: pp, projectSecrets, promptEntries: project.promptEntries };
}

const NO_RULES = "This task's permission rules are no longer on record, so it can't be continued on a machine. Start a new task.";
const hasRules = (job) => job.permission?.length > 0;
/** A generic job's rules on a machine: the standard worktree ones, then what its record adds (its tools for Manta, the "Never" list). */
const standardRules = (job, deps) =>
  normalizeJobRuleset([...buildWorktreeAgentRuleset({ home: deps.home ?? homedir() }), ...(job.permission ?? [])], { allowQuestion: true });
const canRebuildRules = (old) => old.specialist === true && Array.isArray(old.basePermission);

/**
 * For a follow-up going to a machine whose record has no rules (tidied before they were kept): the record fields to start it
 * with, rebuilt for the round's session. A record with nothing to rebuild from is refused.
 */
async function rebuiltRoundRules(old, round, sessionID, deps) {
  if (!canRebuildRules(old)) return { ok: false, status: 409, error: NO_RULES };
  const current = await currentAutonomyPolicy(deps);
  if (!current.ok) return { ok: false, status: 500, error: current.error };
  const built = await handedOffRules(old, sessionID, current.policy, deps);
  if (!built.ok) return { ok: false, status: 409, error: built.error };
  const permission = [...built.permission, ...(round.requestTracking ? REQUEST_TOOL_ALLOWS : [])];
  return { ok: true, fields: { permission, projectPatterns: built.projectPatterns, projectSecrets: built.projectSecrets } };
}

/**
 * Resume a paused job: start a FRESH V2 child session in the SAME worktree +
 * branch (attempt + 1, same job id and result id), re-acquiring a cap slot like
 * a fresh start, and send it the resume context. If the cap is full the job
 * stays `paused` and the call is retriable ({ok:false, error:CAP_ERROR,
 * retriable:true}).
 */
export async function resumeJob(id, deps = {}) {
  const { load = loadJobs } = deps;

  // The resume prompt (git + progress reads) is built BEFORE the lock, from a
  // peek at the record; the lock then checks it is still about the same attempt.
  let preparedResume = null;
  {
    const peek = (await load()).find((j) => j.id === id);
    if (peek?.requestTracking && !currentRequestLaunch()) {
      if (peek.status !== "paused") return { ok: false, error: "job not paused", status: peek.status };
      if (!deps.requestDelivery) return { ok: false, code: "unavailable", error: "Request-bound resume isn't connected" };
      return deps.requestDelivery.resume(peek, () => resumeJob(id, deps));
    }
    if (peek?.status === "paused") {
      // The resumed attempt's child session id, minted now because its rules name the secrets folder of that session.
      const nextChildId = currentRequestLaunch()?.operation.childSessionId ?? (offBox(peek) ? peek.childSessionID : mintSessionId());
      // A specialist's task (Agents Phase 3 §4): the resumed child is a FRESH session, so it gets the CURRENT settings —
      // the final ruleset is recomputed from the base it started with. A task from before the settings existed has no
      // base to recompute from.
      let autonomy = null;
      // a plain task's fresh session gets the "Never" rules of now
      let never = null;
      let neverLine = "";
      if (isLegacySpecialist(peek)) return { ok: false, error: LEGACY_TASK };
      if (peek.specialist !== true) {
        const current = await plainLimits(deps, peek.parentDirectory);
        if (!current.ok) return { ok: false, error: current.error };
        neverLine = current.line;
        if (current.rules.length > 0 || peek.neverRules) {
          const permission = [...(permissionBeforeNever(peek) ?? []), ...current.rules];
          never = { permission: permission.length > 0 ? permission : null, neverRules: current.rules.length > 0 ? current.rules : undefined };
        }
      }
      if (peek.specialist === true) {
        const current = await currentAutonomyPolicy(deps);
        if (!current.ok) return { ok: false, error: current.error };
        if (isWriterJob(peek) && decideAutonomy("edit_code", current.policy) === "never") return { ok: false, error: CODE_OFF };
        const built = await handedOffRules(peek, nextChildId, current.policy, deps);
        if (!built.ok) return built;
        autonomy = {
          projectSecrets: built.projectSecrets,
          key: policyKey(current.policy),
          policy: normalizePolicy(current.policy),
          projectPatterns: built.projectPatterns,
          permission: built.permission,
          text: taskPromptSection(current.policy, built.promptEntries),
        };
      }
      preparedResume = {
        childId: peek.childSessionID,
        nextChildId,
        autonomy,
        never,
        text: buildJobPrompt({
          prompt: await buildResumePrompt(peek, deps, peek.childSessionID),
          worktree: peek.worktree,
          branch: peek.branch,
          allowPr: peek.allowPr !== false,
          autonomy: autonomy?.text ?? neverLine,
          specialist: peek.specialist === true,
          machine: offBox(peek),
          readOnly: offBox(peek) && peek.isolation === "none",
        }),
      };
    }
  }

  const reg = await jobsLock.runExclusive(async () => {
    const jobs = await load();
    const idx = jobs.findIndex((j) => j.id === id);
    if (idx === -1) return { ok: false, error: "not found" };
    const job = jobs[idx];
    if (job.status !== "paused") {
      return { ok: false, error: "job not paused", status: job.status };
    }
    // Re-acquire a cap slot like a fresh start; `paused` is not counted by the
    // cap, but the resumed job needs a free slot to run. Cap full → stay
    // paused and let the caller retry.
    const running = jobs.filter(countsTowardCap).length;
    // (a resumed tracker task is in the tracker's lane like a new one: at most 8 of them, and not into a slot a queued chat task waits for)
    if (!offBox(job) && (running >= maxRunningJobs() || (trackerRefOf(job) && trackerLaneFull(jobs, (deps.now ?? Date.now)())))) {
      return { ok: false, error: CAP_ERROR, retriable: true };
    }
    return registerV2Resume(jobs, idx, job, preparedResume, deps);
  });

  if (!reg.ok) return reg;
  // (the same record, so its run is already bound; a record from before runs had items is bound now)
  reg.job = await bindRunFor(reg.job, deps, { named: reg.job.itemRef });
  await lockRunWorktree(reg.job, deps); // the parked worktree is in use again
  if (offBox(reg.job)) {
    try {
      return wireResult(await startRemoteRound(reg.job, deps));
    } finally {
      inLaunch.delete(reg.job.id);
    }
  }
  // Fresh child the same way a first launch makes one (create → move → window →
  // prompt); the job id, result id and worktree are unchanged.
  try {
    return wireResult(await launchDelegate(reg.job, deps));
  } finally {
    inLaunch.delete(reg.job.id);
  }
}

// ---------------------------------------------------------------------------
// Boot reconciliation of pre-C2 records
//
// Before Stage C2 a job was a legacy record (no `engine`) that
// completed from the idle/busy event pairing — a path that no longer exists. A
// box upgraded while one was unfinished leaves it in the store, once:
//   • `running` → `failed: "interrupted by upgrade"`. Nothing can finish it any
//     more, and its child may still be spending. It is made V2-shaped, its child
//     interrupted, and it ends through the SAME terminal transition every job
//     uses (finishV2Job) — so a Manta-owned job reports its one result to its
//     parent exactly as before (N7), and
//     the worktree is cleaned up like any finished job's.
//   • `paused` → upgraded IN PLACE to a V2 paused record, so the user can still
//     resume it (on the V2 path: a fresh child in the same worktree).
//   • terminal records are inert history and are left to retention.
// V2 jobs that were running when the box restarted are NOT handled here: their
// state is read from opencode (reconcileV2Jobs), never guessed.
// ---------------------------------------------------------------------------

/** The model saved for a task whose record and session name none: its agent's, else the default; null when there is neither. */
async function savedModelFor(agent, deps) {
  const own = toDeliverModel(parseModelString(await deps.agentModelOf?.(agent)));
  return own ?? toDeliverModel((await deps.configGet?.())?.defaultModel);
}

/** The model (and level) a task last ran on, else the one it named; null when it pinned none. */
const lastModelOf = (job) => toDeliverModel(job.launch?.model) ?? parseModelString(job.requestedModel ?? job.model);

/** "providerID/modelID" → {providerID, modelID} (the model id may itself contain "/"). */
function parseModelString(value) {
  if (typeof value !== "string") return null;
  const i = value.indexOf("/");
  if (i <= 0 || i === value.length - 1) return null;
  return { providerID: value.slice(0, i), modelID: value.slice(i + 1) };
}

// The V2 shape of a record that predates `engine` (everything finishV2Job /
// resume / reconcile read), without changing what the record already says.
function upgradeLegacyRecord(job) {
  const manta = completionOwnerOf(job) === "manta";
  return withLivenessDefaults({
    ...job,
    engine: "v2",
    completionOwner: completionOwnerOf(job),
    attempt: 1,
    launchState: "running",
    submittedAt: job.startedAt ?? null,
    // minted once per JOB; null for a child opencode reports itself
    completionMessageId: manta ? (job.completionMessageId ?? mintMessageId()) : null,
    completionDelivery: null,
    agent: V2_JOB_AGENT,
    executionDirectory: job.worktree ?? job.parentDirectory ?? null,
    launch: {
      text: buildJobPrompt({ prompt: job.prompt, worktree: job.worktree, branch: job.branch }),
      model: parseModelString(job.model ?? job.requestedModel),
      messageId: mintMessageId(),
    },
  });
}

/**
 * @returns {Promise<{ok:true, reconciled:number}>} how many pre-C2 records were
 * settled (running → failed, paused → upgraded). A healthy box reconciles none.
 */
export async function reconcileJobsOnBoot(deps = {}) {
  const { load = loadJobs, save = saveJobs, publish, abortSession } = deps;
  const interrupted = [];
  let reconciled = 0;
  await jobsLock.runExclusive(async () => {
    const jobs = await load();
    const next = jobs.map((job) => {
      if (job.engine === "v2" || (job.status !== "running" && job.status !== "paused")) return job;
      reconciled += 1;
      const upgraded = upgradeLegacyRecord(job);
      if (job.status === "running") interrupted.push(upgraded);
      else publish?.({ kind: "delegate.updated", payload: { id: job.id, status: "paused" } });
      return upgraded;
    });
    if (reconciled > 0) await save(next);
  });
  for (const job of interrupted) {
    // its child may still be running under the new server, with nothing left to end it
    if (abortSession && job.childSessionID) {
      try {
        await abortSession(job.childSessionID);
      } catch (e) {
        console.warn(`[delegate] interrupting the pre-upgrade child of ${job.id} failed:`, e?.message ?? e);
      }
    }
    try {
      await finishV2Job(job, "failed", "interrupted by upgrade", deps);
    } catch (e) {
      console.warn(`[delegate] settling the pre-upgrade job ${job.id} failed:`, e?.message ?? e);
    }
  }
  return { ok: true, reconciled };
}

// ---------------------------------------------------------------------------
// Pre-flight approval (BET-418 §A)
//
// When trust mode is OFF and the model declared `tools`, the `delegate` call
// blocks for a single approval before creating anything. The engine owns a
// pending-approvals map (approvalId → {approval, resolve, timer}); the REST
// handler creates an approval, publishes `delegate.approval.requested`, and
// awaits the decision. The renderer's approval card resolves it via
// approve/decline; a 2-minute timeout resolves it as declined. Pure-ish: the
// map + timers are owned by the engine instance; exported for unit tests.
// ---------------------------------------------------------------------------

export function createApprovalState({ now = () => Date.now() } = {}) {
  const pending = new Map();
  return {
    pending,
    create({ parentSessionID, name, prompt, tools }) {
      const id = genId();
      const approval = {
        id,
        parentSessionID,
        name,
        prompt,
        tools: Array.isArray(tools) ? tools : [],
        createdAt: now(),
      };
      pending.set(id, { approval, resolve: null, timer: null });
      return approval;
    },
    list(parentSessionID) {
      const out = [];
      for (const { approval } of pending.values()) {
        if (parentSessionID && approval.parentSessionID !== parentSessionID) continue;
        out.push({ ...approval });
      }
      return out;
    },
    get(id) {
      const entry = pending.get(id);
      return entry ? { ...entry.approval } : null;
    },
    /**
     * Block until the approval is resolved or the timeout elapses.
     * @returns {{ decision: "approve"|"decline"|"timeout", tools?: Array }}
     */
    awaitDecision(id, timeoutMs = APPROVAL_TIMEOUT_MS) {
      const entry = pending.get(id);
      if (!entry) return Promise.resolve({ decision: "declined" });
      return new Promise((resolve) => {
        entry.resolve = (decision, tools) => {
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = null;
          pending.delete(id);
          resolve({ decision, tools });
        };
        entry.timer = setTimeout(() => {
          pending.delete(id);
          resolve({ decision: "timeout" });
        }, timeoutMs);
      });
    },
    resolve(id, decision, tools) {
      const entry = pending.get(id);
      if (!entry || !entry.resolve) return false;
      entry.resolve(decision, tools);
      return true;
    },
    clear() {
      for (const { timer } of pending.values()) {
        if (timer) clearTimeout(timer);
      }
      pending.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// V2 jobs (Stage B): background command runs, adoption, raw completion, N7
//
// A job with `engine:"v2"` is a real V2 child session. Two kinds exist here:
//   • completionOwner "manta"    — Manta started the child (a wrapped command run,
//     startCommandJob) and posts the ONE result to the parent (N7).
//   • completionOwner "opencode" — opencode started the child (a background
//     `task` subagent, a V2-native background command) and reports its result
//     itself; Manta only tracks the row and posts no result for it, except when a
//     restart cut off a chat's helper.
// Completion comes from the child's RAW execution outcome, never from the
// lifecycle adapter (which reads an interrupt as success). Every unfinished job
// is also re-checked from authoritative reads on each sweep (settleV2Job), which
// is what makes a missed event, a reconnect and a boot all converge.
// ---------------------------------------------------------------------------

/** How long a child's latest raw execution outcome is remembered. */
export const LIFECYCLE_TTL_MS = 10 * 60_000;
const LIFECYCLE_MAX = 500;
/** A command's child that no `task` tool part claims is adopted this long after its window closes. */
export const ADOPT_GRACE_MS = 2_000;
const TREE_MAX_SESSIONS = 64;
const TREE_MAX_DEPTH = 6;
const TREE_INDEX_MAX = 2000;

const isTerminal = (j) => j?.status === "done" || j?.status === "failed" || j?.status === "stopped";

/** The ONE accounting predicate: does this record use one of the box-wide job slots? A session Manta merely observes never does. */
export function countsTowardCap(job) {
  return takesBoxSlot(job);
}

/** Who reports this job's result to its parent. Records from before the field existed: adopted subagents were always opencode's. */
export { onMachine, offBox };

/** The key of the run a task has on a machine, or is asking one for right now; null without one. */
export const machineRunKey = (job) => job.place?.key ?? (job.launchState === "placing" ? placed(job).place.key : null);

export function completionOwnerOf(job) {
  return job?.completionOwner ?? (job?.origin === "subagent" ? "opencode" : "manta");
}

/**
 * What a terminal write says about the job's result: not Manta's to post (null), never to be posted (`not-needed`: a refresh task runs under a
 * headless session nobody reads), or in flight (`pending`). Both terminal writes — `finishV2Job` and `stopJob` — use it.
 */
function resultDeliveryFor(job, manta) {
  if (!manta) return null;
  return job?.deliverResult === false ? "not-needed" : "pending";
}

// The running-job index behind `runningJobOwner`: childSessionID → "manta" | "opencode", rebuilt only when the job store
// file changed (its mtime/size, or any in-process saveJobs) instead of re-reading and parsing the whole store per call —
// the lookup runs per handoff list, per model request (optimizer policy) and per turn end.
const ownerIndexCache = new Map(); // store path -> { key, owners }
const fileKey = (path) => {
  const st = statSync(path, { bigint: true });
  return `${st.mtimeNs}:${st.size}:${st.ino}`;
};
function readOwnerIndex(path, read) {
  let key;
  try {
    key = fileKey(path);
  } catch (e) {
    if (e?.code === "ENOENT") return new Map(); // no store, no jobs
    return null; // unreadable: not a job, and nothing is cached
  }
  const hit = ownerIndexCache.get(path);
  if (hit?.key === key) return hit.owners;
  let jobs;
  try {
    jobs = JSON.parse(read(path, "utf-8"))?.jobs;
    if (fileKey(path) !== key) return null; // changed while reading: answer "not a job" this time, never cache a torn read
  } catch {
    return null; // a failed read is not cached
  }
  const owners = new Map();
  for (const j of Array.isArray(jobs) ? jobs : []) {
    if (j?.status !== "running" || !j.childSessionID) continue;
    const owner = completionOwnerOf(j);
    if (owners.get(j.childSessionID) !== "manta") owners.set(j.childSessionID, owner);
  }
  ownerIndexCache.set(path, { key, owners });
  return owners;
}

/**
 * The completion owner of the RUNNING job record whose own session is `sessionId`; null when there is none (a paused or
 * finished job is not running). Reads the default store through the cached index; an injected `load` (tests) is read as is.
 */
export async function runningJobOwner(sessionId, deps = {}) {
  if (typeof deps.load === "function") {
    const jobs = (await deps.load()) ?? [];
    const running = jobs.filter((j) => j.childSessionID === sessionId && j.status === "running");
    if (running.length === 0) return null;
    return running.some((j) => completionOwnerOf(j) === "manta") ? "manta" : "opencode";
  }
  return readOwnerIndex(deps.storePath ?? STORE_PATH, deps.readFile ?? readFileSync)?.get(sessionId) ?? null;
}

/**
 * The status of the job record Manta completes whose own session is `sessionId` (any status — the handoff's post-commit
 * check needs to tell "stopped/parked" from "running"); `null` when there is none or the store can't be read (a read
 * failure is never a reason to act on a job).
 */
export async function jobStatusOf(sessionId, deps = {}) {
  let jobs;
  try {
    jobs = (await (deps.load ?? loadJobs)()) ?? [];
  } catch {
    return null;
  }
  const mine = jobs.filter((j) => j?.childSessionID === sessionId && completionOwnerOf(j) === "manta");
  if (mine.length === 0) return null;
  return (mine.find((j) => j.status === "running") ?? mine[mine.length - 1]).status ?? null;
}

/**
 * May the job whose own session is `sessionId` open pull requests? A session that is no job (a lead chat) may; a job started with
 * `allowPr: false` may not. A store that can't be read answers no: the branch is still pushed, and the lead decides what ships.
 */
export async function jobAllowsPr(sessionId, deps = {}) {
  let jobs;
  try {
    jobs = (await (deps.load ?? loadJobs)()) ?? [];
  } catch {
    return false;
  }
  const job = newestRecordFor(jobs, sessionId);
  return !job || job.allowPr !== false;
}

/**
 * The folder the job whose own session is `sessionId` was launched from (the project Manta knows it belongs to), or null for a session
 * that is no job. Publishing keys its remote pin on this folder, never on the git directory the job's worktree names (the job writes that).
 * A store that can't be read throws: the caller refuses rather than falling back to the job's own folder.
 */
export async function jobProjectDirectory(sessionId, deps = {}) {
  const jobs = (await (deps.load ?? loadJobs)()) ?? [];
  const dir = newestRecordFor(jobs, sessionId)?.parentDirectory;
  return typeof dir === "string" && dir ? dir : null;
}

/**
 * The branch of the task on `sessionId` when it runs on a machine, else null. Its commits arrive on that branch of the project; the
 * folder the session names here is the project's main checkout, whatever is checked out there. A record still `placing` counts: its
 * machine may run already. The name before the first result is the one the machine was given (`branchOf`, runs/remoteJobs.mjs).
 */
export async function jobMachineBranch(sessionId, deps = {}) {
  const job = newestRecordFor((await (deps.load ?? loadJobs)()) ?? [], sessionId);
  if (!job || !(offBox(job) || job.launchState === "placing")) return null;
  return job.branch ?? `${job.name}-${rootJobOf(job)}`;
}

/** V2 session ids are `ses…`, message ids `msg…`; both are minted here so a lost response stays reconcilable by id. */
export function mintSessionId() {
  return `ses_${randomUUID().replaceAll("-", "")}`;
}
export function mintMessageId() {
  return `msg_${randomUUID().replaceAll("-", "")}`;
}

/** A refusal opencode gave definitively (4xx) — nothing was admitted. Anything else (network, timeout, 5xx) is unknown. */
const isDefiniteRefusal = (e) => typeof e?.status === "number" && e.status >= 400 && e.status < 500;

/** Raw V2 execution outcome → the job's terminal state. `null` for an unknown outcome. */
export function outcomeToTerminal(outcome, { error } = {}) {
  if (outcome === "succeeded") return { status: "done", error: null };
  if (outcome === "failed") return { status: "failed", error: error || "The run failed." };
  if (outcome === "interrupted") return { status: "failed", error: "interrupted" };
  return null;
}

/**
 * The short-lived map of each session's latest RAW execution outcome the pump
 * feeds, so a child that finished before it was adopted is recorded finished at
 * once. Entries expire after `ttlMs` and the map is capped (oldest evicted).
 */
export function createLifecycleMap({ now = () => Date.now(), ttlMs = LIFECYCLE_TTL_MS, max = LIFECYCLE_MAX } = {}) {
  const map = new Map();
  function prune() {
    const cutoff = now() - ttlMs;
    for (const [sid, v] of map) if (v.at < cutoff) map.delete(sid);
    while (map.size > max) map.delete(map.keys().next().value);
  }
  return {
    record(sid, { outcome, error = null }) {
      map.delete(sid); // re-insert at the tail so eviction is oldest-first
      map.set(sid, { outcome, error, at: now() });
      prune();
    },
    get(sid) {
      prune();
      return map.get(sid) ?? null;
    },
    size: () => map.size,
  };
}

// A guarded patch of one record under the jobs lock. `patch` is an object or a
// function of the live record; `onlyIf` (when given) must accept the live
// record or nothing is written. Publishes the same bus event every job change
// uses, so a card driven by launchState updates without polling (P7).
async function patchJob(id, patch, deps = {}, { onlyIf } = {}) {
  const { load = loadJobs, save = saveJobs, publish } = deps;
  return jobsLock.runExclusive(async () => {
    const jobs = await load();
    const idx = jobs.findIndex((j) => j.id === id);
    if (idx === -1) return null;
    if (onlyIf && !onlyIf(jobs[idx])) return null;
    const next = { ...jobs[idx], ...(typeof patch === "function" ? patch(jobs[idx]) : patch) };
    jobs[idx] = next;
    await save(jobs);
    publish?.({
      kind: "delegate.updated",
      payload: { id, status: next.status, launchState: next.launchState, activity: next.activity },
    });
    return next;
  });
}

const BIND_TIMEOUT_MS = 2_000; // a launch never waits longer than this for its item: the record is pending and the sweep binds it
/** `work` (a promise) as it settles, or a rejection after `ms` (the bind goes on in the background and is idempotent, so the sweep finds it done or does it). */
function withinBindTime(work, ms, id, what = "binding it to an item") {
  let timer;
  // Not unref'd: this timer is what settles a binder that never answers, and it is cleared as soon as the race settles. Unref'd, a process with nothing else
  // running (a one-shot, a test) exits mid-await instead of timing out.
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} (${id}) took more than ${ms} ms`)), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Binds a record that was just made to its tracker item (src/server/work/runItem.mjs; spec 2026-12-18-work-modes-backend §1.3): called after the
 * record is saved and before the first network call, outside the jobs lock. It never refuses or delays a launch. The answer is stamped on the
 * record: `item` (its id, number, project and the rule that chose it), `itemSkip` for work that is no run of a project, or `itemPending` when
 * the item store couldn't be used (the 60 s sweep binds it later). `ctx.named` is the item this launch names. Returns the record as stamped.
 */
async function bindRunFor(job, deps, ctx = {}) {
  if (!job || job.id == null) return job;
  return linkRunAsk(await bindRunItem(job, deps, ctx), deps);
}

const NOT_TIED = "This launch is not tied to an ask.";

/**
 * Ties a run's record to its ask (spec 2026-12-26-asks §2.4; `deps.linkAsk` is `asks.link`), after the record is saved and its item bound, so
 * the item's own ask can be inherited. An item the box filed for this run takes the run's ask. It never refuses or delays a launch: a failure
 * marks the record `askPending` and the sweep tries again. Outside the trial projects `linkAsk` answers nothing and the record is untouched.
 * Safe to repeat: the first ask written wins and only that write touches the sub-line. `how: "waiting"` is tied too: the launch named an ask
 * that the same step is still opening, and saving it fills the row. `how: "none"` can still be tied by its own reply, so its item is recorded too.
 */
async function linkRunAsk(job, deps) {
  if (typeof deps.linkAsk !== "function" || !job || job.id == null || completionOwnerOf(job) !== "manta") return job; // (a result the box doesn't own, e.g. a built-in helper: not ours to tie)
  (deps.asksSeen ??= new Set()).add(job.id);
  const ask = async (input) => {
    try {
      return await withinBindTime(Promise.resolve(deps.linkAsk(input)), deps.bindTimeoutMs ?? BIND_TIMEOUT_MS, job.id, "tying it to its ask");
    } catch (e) {
      console.warn(`[delegate] couldn't tie ${input.kind} ${input.ref} to an ask:`, e?.message ?? e);
      return { ask: null, how: null, error: "Couldn't record which ask this belongs to" };
    }
  };
  // (an adopted session's own parent is the one that started it; `parentSessionID` may be a window further up)
  const fromSession = job.sessionParentID ?? job.parentSessionID ?? "";
  const res = await ask({ kind: "run", ref: job.id, fromSession, named: job.askRef?.ask, continues: job.continues ?? job.askRef?.continues, item: job.item?.id ?? job.tracker?.itemId, now: job.askRef?.now, at: job.createdAt });
  let error = res?.error;
  const named = res?.ask ?? (res?.how === "waiting" ? job.askRef?.ask : undefined);
  // (from the launching conversation: a row waiting for its ask is filled only from the conversation that opens it)
  if ((named || res?.how === "none") && job.item?.how === "filed") error = (await ask({ kind: "item", ref: job.item.id, fromSession, named, at: job.createdAt }))?.error;
  const note = error ?? (res?.nowRefused ? `The sub-line was refused: ${res.nowRefused}.` : res?.how === "none" ? NOT_TIED : undefined);
  const pending = error ? true : undefined;
  if (job.askNote === note && job.askPending === pending) return job;
  const stamp = { askNote: note, askPending: pending };
  try {
    return (await patchJob(job.id, stamp, deps)) ?? { ...job, ...stamp };
  } catch (e) {
    console.warn(`[delegate] couldn't stamp the ask on ${job.id}:`, e?.message ?? e);
    return { ...job, ...stamp };
  }
}

/**
 * The sweep's repair: a run whose link failed is tried again, and a run still going that this process hasn't tied yet (a stop between saving
 * its record and tying it) is tied once. Both calls are safe to repeat: the first link written wins.
 */
async function sweepRunAsks(deps) {
  if (typeof deps.linkAsk !== "function") return;
  const seen = (deps.asksSeen ??= new Set());
  for (const job of (await peekJobs(deps)) ?? []) {
    if (job.askPending || (!isTerminal(job) && !seen.has(job.id))) await linkRunAsk(job, deps);
  }
}

const IDLE_ASK_MS = 2 * 60 * 60_000;

/**
 * §2.3: an open ask with nothing running, no card and no timer for two hours is LOGGED as one the lead would have been woken for (the trial
 * counts these lines; nothing is started). Once per quiet spell (`logged`).
 */
export async function logIdleAsks({ openAsks, linksOf, loadRecords, card, hasTimer, logged = new Map(), now = () => Date.now(), log = console }) {
  const asks = await openAsks();
  if (!asks.length) return;
  const records = new Map(((await loadRecords()) ?? []).map((j) => [j.id, j]));
  for (const a of asks) {
    let last = a.updated_at;
    let busy = false;
    for (const l of linksOf(a.id)) {
      const run = l.kind === "run" ? records.get(l.ref) : null;
      if (run && !isTerminal(run)) busy = true;
      if (l.kind === "card" && (await card(l.ref))?.state === "open") busy = true;
      last = Math.max(last, l.at, run?.finishedAt ?? 0);
    }
    if (busy || now() - last < IDLE_ASK_MS || logged.get(a.id) === last || (await hasTimer(a))) continue;
    logged.set(a.id, last);
    log.log(`[asks] would have woken the lead: ${a.id} (${a.project_slug}), nothing since ${new Date(last).toISOString()}`);
  }
}

/** The item part of `bindRunFor`. */
async function bindRunItem(job, deps, ctx) {
  let stamp;
  try {
    const out = typeof deps.bindRun === "function" ? await withinBindTime(deps.bindRun(job, ctx), deps.bindTimeoutMs ?? BIND_TIMEOUT_MS, job.id) : null;
    if (!out) return job; // (no binder wired: nothing is tracked)
    if (out.skip && ctx.adopted) return job; // (an adopted session is no launch of ours: nothing to stamp, and one of these starts for every subagent)
    stamp = out.item ? { item: out.item, itemPending: undefined, itemPendingAt: undefined } : { itemSkip: true, itemPending: undefined, itemPendingAt: undefined };
  } catch (e) {
    console.warn(`[work] couldn't bind ${job.id} to an item; the sweep will:`, e?.message ?? e);
    stamp = { itemPending: true, itemPendingAt: (deps.now ?? Date.now)() };
  }
  try {
    return (await patchJob(job.id, stamp, deps)) ?? { ...job, ...stamp };
  } catch (e) {
    console.warn(`[work] couldn't stamp the item on ${job.id}:`, e?.message ?? e);
    return { ...job, ...stamp };
  }
}

/**
 * A run undone or cancelled before its prompt was sent leaves its item (`binder.dropRun`), so the failure it was to pick up stands again. A queued
 * one being started right now keeps it: `endQueuedJob` ends that one `failed` itself, and that failure is the one that shows. Never breaks the undo.
 */
function dropRunOf(jobId, deps) {
  if (startingQueued.has(jobId)) return;
  try {
    deps.dropRun?.(jobId);
  } catch (e) {
    console.warn(`[work] couldn't take the undone run ${jobId} off its item (the sweep will mark it lost):`, e?.message ?? e);
  }
}

/** The 60 s sweep's part of the run table: rows of finished or lost records are settled, records with no item are bound (`deps.workSweep`). */
async function sweepRunItems(deps) {
  if (typeof deps.workSweep !== "function") return;
  try {
    const { stamps = [] } = (await deps.workSweep(await peekJobs(deps))) ?? {};
    for (const s of stamps) {
      const job = await patchJob(s.id, s.patch, deps);
      if (job && s.patch.item) await linkRunAsk(job, deps); // bound late: the item's ask can be inherited now
    }
  } catch (e) {
    console.warn("[work] the run sweep failed:", e?.message ?? e);
  }
}

/**
 * Auto-handoff commit (§6.3): move every job that belonged to `fromSessionId` onto
 * `toSessionId`. `parent` re-points jobs the session STARTED (`parentSessionID`);
 * `child` re-points a
 * running job whose OWN session was the one replaced. Idempotent — a recovery
 * re-runs it. Returns how many records changed.
 * @param {{ fromSessionId: string, toSessionId: string, parent?: boolean, child?: boolean }} a
 */
export async function repointJobSessions({ fromSessionId, toSessionId, parent = true, child = true }, deps = {}) {
  if (fromSessionId === toSessionId) return 0;
  return withSessionResources(fromSessionId, () => withSessionResources(toSessionId, () => repointJobSessionsLocked({ fromSessionId, toSessionId, parent, child }, deps)));
}

async function repointJobSessionsLocked({ fromSessionId, toSessionId, parent, child }, deps) {
  const { load = loadJobs, save = saveJobs, publish } = deps;
  return jobsLock.runExclusive(async () => {
    const jobs = await load();
    let changed = 0;
    const next = jobs.map((j) => {
      let u = j;
      if (parent && j.parentSessionID === fromSessionId) u = { ...u, parentSessionID: toSessionId };
      if (child && j.childSessionID === fromSessionId) u = { ...u, childSessionID: toSessionId };
      if (u !== j) changed++;
      return u;
    });
    if (changed > 0) {
      await save(next);
      // a job whose own session moved gets a fresh liveness picture of the new root
      for (const j of next) if (child && j.status === "running" && j.childSessionID === toSessionId) deps.liveness?.rootChanged(j);
      for (const j of next) if (j.parentSessionID === toSessionId || j.childSessionID === toSessionId) publish?.({ kind: "delegate.updated", payload: { id: j.id, status: j.status, launchState: j.launchState, activity: j.activity } });
    }
    return changed;
  });
}

async function removeJobRecord(id, deps = {}) {
  const { load = loadJobs, save = saveJobs, publish } = deps;
  await jobsLock.runExclusive(async () => {
    const jobs = await load();
    if (!jobs.some((j) => j.id === id)) return;
    await save(jobs.filter((j) => j.id !== id));
    deps.liveness?.drop(id);
    publish?.({ kind: "delegate.updated", payload: { id, status: "deleted" } });
  });
}

/**
 * Close a job's tmux window, only if the window at its recorded index is STILL
 * the one stamped with this job's child session: indexes get reused, and a
 * stale one must never close somebody else's window. Best-effort; never throws.
 *
 * The caller holds `sessionResources(job.childSessionID)`; `closeJobWindow` below is the
 * variant for a caller that does not.
 */
async function closeJobWindowLocked(job, deps = {}, { explicit = false } = {}) {
  const { killWindow, listProjects } = deps;
  if (!killWindow || job?.tmuxSession == null || job?.windowIndex == null) return false;
  try {
    if (typeof listProjects === "function") {
      const projects = await listProjects();
      const win = (Array.isArray(projects) ? projects : [])
        .filter((p) => p.tmuxSession === job.tmuxSession)
        .flatMap((p) => p.windows || [])
        .find((w) => w.index === job.windowIndex);
      if (!win || win.opencodeSessionId !== job.childSessionID) return false;
    }
    // Read at close time. An absent stamp is a user's window, never a cleanup target.
    if (!explicit && await deps.getWindowOption?.(job.tmuxSession, job.windowIndex, "@manta-owner") !== "job") return false;
    await killWindow({ sessionName: job.tmuxSession, windowIndex: job.windowIndex });
    return true;
  } catch (e) {
    console.warn(`[delegate] closing the window of ${job?.id} failed:`, e?.message ?? e);
    return false;
  }
}

/** closeJobWindowLocked for a caller that holds no session lock (a launch undoing the window it just made). */
const closeJobWindow = (job, deps = {}) => withSessionResources(job?.childSessionID, () => closeJobWindowLocked(job, deps));

// ---- pause + resume bookkeeping -------------------------------------------

// Jobs whose child was interrupted for a pause request (job id → child id), so the
// several tool boundaries a busy child can emit before the interrupt lands send one
// interrupt, not many. Cleared when the job parks or ends; a failed interrupt is not
// recorded, so the next boundary tries again.
const pauseInterrupts = new Map();

/**
 * A pause was requested and the child just finished a tool: interrupt it. Only the
 * interrupt happens here — it is the child's raw `interrupted` outcome that parks the
 * job (finishV2Job), so a child that completes in the same instant is simply done.
 */
async function interruptForPause(job, deps = {}) {
  if (!deps.abortSession || !job.childSessionID || onMachine(job)) return; // (a machine is asked through `remote.pause`)
  if (pauseInterrupts.get(job.id) === job.childSessionID) return;
  try {
    await deps.abortSession(job.childSessionID);
    pauseInterrupts.set(job.id, job.childSessionID);
    while (pauseInterrupts.size > 200) pauseInterrupts.delete(pauseInterrupts.keys().next().value);
  } catch (e) {
    console.warn(`[delegate] pause interrupt failed for ${job.id}:`, e?.message ?? e);
  }
}

/**
 * A resumed attempt keeps the paused attempt's window until the new one is known to
 * be running (so a refused launch can put the job back as it was). Once it is, the
 * old window goes — stamp-checked, so a reused index never closes somebody else's.
 *
 * It acts on the restore's OWN child, which for a resume differs from the record's current
 * one: that session's lock is taken here unless the caller already holds it (`heldSession`).
 */
async function dropResumeRestore(job, deps = {}, { heldSession = null } = {}) {
  const restore = job?.launch?.restore;
  if (!restore) return;
  const closeOld = () =>
    closeJobWindowLocked(
      { id: job.id, tmuxSession: restore.tmuxSession, windowIndex: restore.windowIndex, childSessionID: restore.childSessionID },
      deps,
    );
  if (restore.childSessionID && restore.childSessionID !== heldSession) await withSessionResources(restore.childSessionID, closeOld);
  else await closeOld();
  await patchJob(job.id, (live) => ({ launch: { ...live.launch, restore: undefined } }), deps);
}

// ---- terminal transition --------------------------------------------------

// A bus update for a job: with the engine's views wired it carries the job's `view` and is not throttled (a
// terminal / paused / extended transition); without it the payload is the one every consumer already knew.
function emitUpdate(deps, job, base = {}) {
  if (deps.jobViews) {
    deps.jobViews.publishNow(job, base);
    return;
  }
  deps.publish?.({ kind: "delegate.updated", payload: { id: job.id, status: job.status, activity: job.activity, ...base } });
}

// At a segment boundary (paused / terminal) the engine's in-memory picture is folded into the record: usage since the
// last flush, the last time the job made progress, the final file count, the plan state (the bar is 1 only for a done
// job that was not waiting on a decision). Runs under the jobs lock; reads memory only.
function foldAtBoundary(live, deps, nowMs, { terminal = null, filesChanged } = {}) {
  const base = withLivenessDefaults(live);
  const manta = completionOwnerOf(live) === "manta";
  let jp = base.jobProgress;
  const seen = manta ? deps.liveness?.takeUsageDelta(live.id) : null;
  const delta = onMachine(live) ? null : seen; // (a machine's usage arrives as its own rows: `remoteUsage`)
  if (delta) jp = { ...jp, usage: mergeUsage(jp.usage, delta) };
  if (manta && filesChanged != null) jp = { ...jp, files: { changed: filesChanged, at: nowMs } };
  if (terminal) jp = recomputeSteps(jp, { now: nowMs, terminal });
  const snap = deps.liveness?.snapshot(live.id);
  return { jobProgress: jp, lastProgressAt: snap?.lastProgressAt ?? live.lastProgressAt ?? null };
}

// The evidence-log line for a finished Manta-owned segment, read from the engine's memory at the moment of the decision.
function segmentEvidence(live, next, deps, nowMs, { settledBy = null, idleAt = null } = {}) {
  const ev = deps.liveness?.evidence(live.id, nowMs);
  const base = withLivenessDefaults(live);
  return {
    jobId: next.id,
    attempt: next.attempt ?? 1,
    status: next.status,
    endReason: next.endReason ?? null,
    segmentMs: next.startedAt != null ? Math.max(0, nowMs - next.startedAt) : null,
    ceilingMs: base.ceilingMs,
    extensions: base.extensions.map((e) => ({ at: e.at, minutes: e.minutes })),
    lastProgressAt: ev?.lastProgressAt ?? next.lastProgressAt ?? null,
    contentRecordsLast15m: ev?.contentRecordsLast15m ?? null,
    toolsAtEnd: ev?.toolsAtEnd ?? [],
    stepsSource: next.jobProgress?.stepsSource ?? null,
    milestoneCount: next.jobProgress?.milestones?.length ?? 0,
    usage: next.jobProgress?.usage ?? null,
    // how the end was noticed (event | recheck | sweep) and when the child went idle: the gap to `at` is the slot's release lag
    settledBy,
    idleAt,
  };
}

/**
 * The commands those sessions (default: the job's own) started that OpenCode lists as running. The list is per folder, so it is read for the folder
 * the job ran in (its worktree) and filtered by session. `null`: nothing can be read (no reader, no session, no folder). Throws on a failed read.
 * `skipGone`: a folder that is verifiably gone is not asked about.
 */
async function listJobShells(job, deps, sessions = new Set([job.childSessionID]), { skipGone = false } = {}) {
  if (typeof deps.listRunningShells !== "function" || !job.childSessionID) return null;
  const dirs = [...new Set([job.executionDirectory, job.worktree].filter((d) => typeof d === "string" && d !== ""))];
  if (dirs.length === 0 && typeof job.parentDirectory === "string" && job.parentDirectory) dirs.push(job.parentDirectory);
  if (dirs.length === 0) return null;
  const asked = await Promise.all(dirs.map(async (d) => (skipGone && (await folderIsGone(d, deps)) ? [] : deps.listRunningShells(d))));
  const shells = asked.flat();
  return shells.filter((x) => x?.status === "running" && sessions.has(x.sessionID));
}

/**
 * Nothing is at the folder's path, on a disk that is there. Any doubt (the parent missing too, a path that can't be read, a link that points
 * nowhere) is "no".
 */
async function folderIsGone(dir, deps) {
  if ((await pathExistsVia(deps, dir)) || (await volumeInDoubt(dir, deps))) return false;
  try {
    await (deps.lstat ?? lstat)(dir);
    return false;
  } catch (e) {
    return e?.code === "ENOENT";
  }
}

/** The job's session and its subagents', and whether the job's own is still there. Throws when that can't be read. */
async function taskSessions(job, deps) {
  const state = typeof deps.readSession === "function" ? (await deps.readSession(job.childSessionID))?.state : "found";
  if (state !== "found" && state !== "missing") throw new Error("the session can't be read");
  const kids = state === "found" && typeof deps.listChildSessions === "function" ? await listDescendants(job.childSessionID, deps) : [];
  return { state, sessions: new Set([job.childSessionID, ...kids.map((k) => k.id)]) };
}

/**
 * Why an ended task's work may not be over (its folder stays), or null. The job's session and its subagents are asked in the order an end travels:
 * a command ends → an inbox item → a turn. A list that can't be read counts as still working: a folder is never removed blind.
 */
async function taskStillWorking(job, deps, { commandsOnly = false } = {}) {
  if (!job.childSessionID || offBox(job)) return null; // (its commands ran, and ended, on its machine)
  deps = limitReads(deps);
  let asking = COMMANDS_RUNNING; // (what an unreadable answer is recorded as)
  try {
    const { state, sessions } = await taskSessions(job, deps);
    // (nothing can be removed from a folder that is gone, and a failed read about it, a loaded OpenCode's time limit, would keep the record for ever)
    if ((await listJobShells(job, deps, sessions, { skipGone: true }))?.length) return COMMANDS_RUNNING;
    if (state === "missing" || commandsOnly) return null; // nothing can reply or wait in a session that is not there
    asking = SESSION_BUSY;
    if (typeof deps.listInbox === "function") {
      // (a pending `move` is Manta's own launch step, not something to reply to)
      for (const sid of sessions) if (((await deps.listInbox(sid)) ?? []).some((i) => i?.type !== "move")) return SESSION_BUSY;
    }
    if (typeof deps.listActiveIds === "function" && (await deps.listActiveIds()).some((sid) => sessions.has(sid))) return SESSION_BUSY;
    return null;
  } catch (e) {
    console.warn(`[delegate] couldn't tell whether the work of ${job.id} is over; keeping its worktree:`, e?.message ?? e);
    return asking;
  }
}

/**
 * A command line can carry a secret the agent typed (a header, a token): each command goes through the box's secret scanner BEFORE it is cut to
 * its first line (then through the shared pattern pass for credential forms the scanner has no rule for). With no scanner, or one that can't
 * run, the command is withheld rather than shown.
 */
async function scanCommands(shells, deps) {
  return Promise.all(
    shells.map(async (x) => {
      try {
        const out = typeof deps.redactText === "function" ? await deps.redactText(String(x.command ?? "")) : null;
        return { ...x, command: typeof out === "string" && out ? out : COMMAND_WITHHELD };
      } catch {
        return { ...x, command: COMMAND_WITHHELD };
      }
    }),
  );
}

/**
 * The commands the job's session had started and OpenCode still lists as running, read when the job ends. `undefined`: nothing to say (nothing running, or no reader);
 * `{ checked: false }`: the read failed, so the result says it could not be checked. Never throws.
 */
async function readCommandsAtEnd(job, deps) {
  try {
    const ours = await listJobShells(job, deps);
    if (!ours) return undefined;
    const running = runningCommandsOf(await scanCommands(ours, deps), job.childSessionID);
    return running.length > 0 ? { checked: true, running } : undefined;
  } catch (e) {
    console.warn(`[delegate] couldn't read the commands still running for ${job.id}:`, e?.message ?? e);
    return { checked: false, running: [] };
  }
}

// ---- a task waits for its own commands (docs/reviews/2026-12-23-fix-design-task-waits-for-its-commands.md) ----
// When a task is over is decided by `decideEnd` (src/shared/jobEnd.mjs, rules 1-8). Here: the reads it decides from, what the record keeps
// between two looks (`commandWait`, its `waiting`), the one message of rule 6, and the stop. After the wait, and on Stop / time limit / stall,
// what is left is stopped (`finishOwedStop`): the terminal write records that the stop is owed, so a crash in between is finished by the settle pass.

// Removing a command wakes its session: it is interrupted until it was seen idle this many times in a row.
const STOP_IDLE_LOOKS = 4;
const STOP_LOOK_MS = 250;
const STOP_MAX_LOOKS = 40;

// (one per task and turn end: a second send is the same message)
const noWakeId = (job, idleSince) => `msg_${createHash("sha256").update(`${job.id}:${idleSince}`).digest("hex").slice(0, 32)}`;

/**
 * The running commands of `sessions` among `shells`, as `decideEnd` and the record take them. Each command goes through the secret scanner
 * first; one already `known` (by id) keeps the line it was given.
 */
async function ownedCommands(shells, sessions, deps, { known = [], startedBefore } = {}) {
  const lines = new Map(known.map((c) => [c.id, c.command]));
  const fresh = await scanCommands(shells.filter((x) => !lines.has(x.id)), deps);
  for (const x of fresh) lines.set(x.id, x.command);
  return ownCommands(shells.map((x) => ({ ...x, command: lines.get(x.id) })), sessions, { startedBefore });
}

const checkInId = (job, idleSince) => `msg_${createHash("sha256").update(`${job.id}:${idleSince}:checkin`).digest("hex").slice(0, 32)}`;

const mergeById = (a, b) => [...new Map([...a, ...b].map((c) => [c.id, c])).values()];

/**
 * What OpenCode leaves in an inbox when its own stop killed a background command: `killed: true`, or only the `SIGTERM` that ended it. Left unread
 * after a restart it wakes nobody: it says the command is gone, not that something is on its way. The next turn reads it. (Outside a restart a
 * SIGTERM notice does wake the session: its turn starts well within the wait's WAKE_CHECK_MS.)
 */
const isKilledNotice = (i) => {
  const md = i?.metadata ?? i?.payload?.metadata;
  return i?.type === "synthetic" && md?.source === "shell" && (md.killed === true || md.signal === "SIGTERM");
};

/** `taskStillWorking`, with the running commands and sessions of the task and its subagents it saw on the way (`shells` null: not read; `killed`: what the killed-command notices name). */
async function lookForCommands(job, idleSince, deps) {
  const limited = limitReads(deps);
  const sessions = new Set([job.childSessionID]);
  const shells = [];
  const killed = [];
  let read = false;
  let failed = false;
  const seeing = { ...limited };
  // a notice is what OpenCode puts in an inbox. A person's (or an answer's) message left unread is the ending gate's to handle; only the box's own
  // "your commands are gone" message is waited for.
  if (typeof limited.listInbox === "function") {
    seeing.listInbox = async (sid, opts) => {
      const items = (await limited.listInbox(sid, opts)) ?? [];
      // (only the task's own: its turns never read a subagent's inbox, so that notice would tell it again after every answer)
      if (sid === job.childSessionID) for (const i of items) if (isKilledNotice(i)) killed.push({ id: i.id, command: i.description ?? i.payload?.description ?? "", status: "running", sessionID: sid });
      return items.filter((i) => !isKilledNotice(i) && (i?.type !== "user" || i.id === noWakeId(job, idleSince) || i.id === checkInId(job, idleSince)));
    };
  }
  if (typeof limited.listChildSessions === "function") {
    seeing.listChildSessions = async (sid, opts) => {
      const kids = await limited.listChildSessions(sid, opts);
      for (const k of kids) sessions.add(k.id);
      return kids;
    };
  }
  if (typeof limited.listRunningShells === "function") {
    seeing.listRunningShells = async (dir) => {
      try {
        const listed = await limited.listRunningShells(dir);
        shells.push(...listed);
        read = true;
        return listed;
      } catch (e) {
        failed = true;
        throw e;
      }
    };
  }
  const still = await taskStillWorking(job, seeing);
  const unique = [...new Map(shells.map((x) => [x.id, x])).values()];
  return { still, sessions, killed, shells: read && !failed ? unique : null };
}

/** Keep what the wait knows on the record (`null`: not waiting), written only when it changes. */
async function noteCommandWait(job, wait, deps) {
  if (JSON.stringify(job.commandWait ?? null) === JSON.stringify(wait)) return;
  await patchJob(job.id, { commandWait: wait ?? undefined }, deps, { onlyIf: (j) => j.status === "running" });
  deps.jobViews?.notify(job.id);
}

/** Rule 6's message. */
const sendNoWake = (job, wait, deps) => {
  const text =
    "Commands you started in the background are no longer running, and you were never told how they ended (OpenCode may have restarted).\n\n" +
    `${wait.commands.map((c) => `- ${c.command}`).join("\n")}\n\n${BEFORE_RUNNING_AGAIN}`;
  return tellWaiting(job, wait, { text, messageID: noWakeId(job, wait.idleSince) }, deps);
};

/** One message to a task that waits. `wait` (with `nudged` or `checkedIn`) is recorded once it is sent; until then the next pass sends it again, under the same id. */
async function tellWaiting(job, wait, { text, messageID }, deps) {
  if (typeof deps.sendChildPrompt !== "function") return;
  await withSessionResources(job.childSessionID, async () => {
    const live = ((await peekJobs(deps)) ?? []).find((j) => j.id === job.id);
    if (live?.status !== "running" || live.childSessionID !== job.childSessionID || deps.deferSettlement?.(live.childSessionID)) return;
    try {
      await deps.sendChildPrompt({ sessionId: job.childSessionID, text, messageID, delivery: "steer" });
    } catch (e) {
      // (409: opencode already holds a message under this id)
      if (e?.status !== 409) {
        console.warn(`[delegate] couldn't tell ${job.id} about its commands; the next pass tries again:`, e?.message ?? e);
        return;
      }
    }
    await noteCommandWait(live, wait, deps);
  });
}

// (one per round: a second send is the same message)
const wakeId = (job) => `msg_${createHash("sha256").update(`${job.id}:wake`).digest("hex").slice(0, 32)}`;

/**
 * The hour is over: the task's commands are stopped, then it is told once, so it can commit. Each step is kept on the record, so a box
 * started again goes on where this one was: stopped once (`wake.from`), sent under one id, and `sent` once OpenCode has it.
 */
async function sendWake(job, wait, deps) {
  if (typeof deps.sendChildPrompt !== "function") return;
  await withSessionResources(job.childSessionID, async () => {
    const current = async () => ((await peekJobs(deps)) ?? []).find((j) => j.id === job.id);
    const live = await current();
    if (live?.status !== "running" || live.childSessionID !== job.childSessionID || live.stopRequested || deps.deferSettlement?.(live.childSessionID)) return;
    try {
      let wake = live.commandWait?.wake;
      if (!wake) {
        // (a message accepted during this look runs now: it is not cut, and the next end waits as usual)
        const { sessions } = await taskSessions(live, deps);
        if ((await deps.listActiveIds()).some((sid) => sessions.has(sid))) return;
        wake = wait.wake;
        await noteCommandWait(live, wait, deps);
      }
      if (wake.sent) return; // (a pass that read the record before the send finished)
      if (wake.from === null) {
        const { owners } = await removeOwnCommands(live, deps);
        for (const sid of owners) await interruptUntilIdle(sid, deps);
        if (await taskStillWorking(live, deps, { commandsOnly: true })) throw new Error("its commands are still listed, or can't be listed");
        wake = { ...wake, from: (await deps.readSession(live.childSessionID)).session?.time?.idle ?? null };
        await noteCommandWait(await current(), { ...wait, wake }, deps);
      }
      deps.liveness?.progressed(live.id); // its 15 minutes without progress start now
      try {
        await deps.sendChildPrompt({ sessionId: live.childSessionID, text: wakeText(wake.commands), messageID: wakeId(live), delivery: "steer" });
      } catch (e) {
        if (e?.status !== 409) throw e; // (409: opencode already holds a message under this id)
      }
      const now = await current();
      if (now) await noteCommandWait(now, { ...wait, wake: { ...wake, sent: true } }, deps);
    } catch (e) {
      console.warn(`[delegate] couldn't stop the commands of ${job.id} and tell it; the next pass tries again:`, e?.message ?? e);
    }
  });
}

/** A subagent is working: what the task waits for is kept, as the rule answers for a turn that is running. */
async function keepWaiting(job, deps) {
  if (job.commandWait) await noteCommandWait(job, decideEnd({ active: true, waiting: job.commandWait }).waiting, deps);
}

/**
 * The session is running, or ran, a turn after the held turn end `idleSince`: that end is no longer the task's last word. Kept on the record, so
 * a session found idle on it again (OpenCode died in the later turn, which left no end of its own) is a cut run, not a finished one.
 */
async function noteMovedOn(job, idleSince, deps) {
  await patchJob(job.id, { commandWait: undefined, movedOnFrom: idleSince }, deps, { onlyIf: (j) => j.status === "running" });
  deps.jobViews?.notify(job.id);
}

/**
 * At the hour, a last look before the task is ended: `true` holds it, because a turn runs or something waits in its inbox (a message the box
 * accepted during the look). `ending` goes first, under the lock a send takes, so nothing can be accepted after this look. An inbox item no
 * turn has taken up holds the same turn end once only: it can't keep the task for ever.
 */
async function busyAtTheHour(job, idleAt, deps) {
  return withSessionResources(job.childSessionID, async () => {
    const running = (j) => j.status === "running";
    if (!(await patchJob(job.id, { ending: true }, deps, { onlyIf: running }))) return false;
    let active = false;
    let unread = false;
    try {
      const { sessions } = await taskSessions(job, deps);
      active = (await deps.listActiveIds()).some((sid) => sessions.has(sid));
      if (!active && typeof deps.listInbox === "function") unread = ((await deps.listInbox(job.childSessionID)) ?? []).some((i) => i?.type !== "move");
    } catch (e) {
      // (the design's rule for what can't be read: at the hour the task ends)
      console.warn(`[delegate] couldn't look once more before ending ${job.id}:`, e?.message ?? e);
    }
    if (!active && !(unread && job.heldAtHour !== idleAt)) return false;
    await patchJob(job.id, { ending: undefined, heldAtHour: idleAt }, deps, { onlyIf: running });
    return true;
  });
}

/**
 * A turn of a Manta task ended well, and nothing is running a turn. `{ hold: true }`: the task is not done (the settle step leaves it running).
 * Otherwise `owed` is the stop its end owes (null: nothing is left to stop). `idleSince`: when that turn ended (opencode's own clock).
 */
async function holdForCommands(job, idleSince, deps) {
  if (idleSince == null) return { hold: false, owed: null };
  const { still, shells, sessions, killed } = await lookForCommands(job, idleSince, deps);
  let waiting = job.commandWait ?? null;
  // killed before any look saw them run: the notices say what was being waited for
  // (never over the hour's wake: that record is what says there is no second one)
  if (killed.length && !waiting?.wake && waiting?.idleSince !== idleSince) waiting = { idleSince, commands: await ownedCommands(killed, sessions, deps), goneAt: null, nudged: false };
  const end = decideEnd({
    turnEnd: "succeeded",
    active: false,
    commands: await ownedCommands(shells ?? [], sessions, deps, { known: waiting?.wake?.commands ?? waiting?.commands ?? [] }),
    inbox: still === SESSION_BUSY ? 1 : 0, // (a notice on its way, or a turn that has just started)
    idleSince,
    now: clockOf(deps),
    ceilingAt: job.startedAt != null ? job.startedAt + withLivenessDefaults(job).ceilingMs : Infinity,
    readable: shells !== null || still !== COMMANDS_RUNNING,
    waiting,
    mayWake: !job.stopRequested && !job.pauseRequested,
  });
  if (end.action === "settle") return { hold: false, owed: null };
  if (end.action === "wake") {
    await sendWake(job, end.waiting, deps);
    return { hold: true };
  }
  if (end.action === "stop") return { hold: false, atHour: true, owed: !end.checked || end.commands.length > 0 ? { why: "wait", commands: end.commands } : null };
  // its commands are gone: a turn no look saw means the task was woken, and that turn cut. Its history shows it by the turn's reply, or (a killed
  // OpenCode doesn't save that) by the notice the turn took up: an inbox item enters the history only when a turn takes it.
  if (end.reason === "no-wake" && typeof deps.listRawTimeline === "function") {
    const records = (await deps.listRawTimeline(job.childSessionID)) ?? [];
    if (records.some((r) => ["assistant", "synthetic", "user"].includes(r?.type) && r.time?.created > idleSince)) {
      await noteMovedOn(job, idleSince, deps);
      return { hold: true };
    }
  }
  if (end.action === "checkin") {
    await noteCommandWait(job, { ...end.waiting, checkedIn: undefined }, deps);
    await tellWaiting(job, end.waiting, { text: checkInText(end.commands, clockOf(deps)), messageID: checkInId(job, idleSince) }, deps);
    return { hold: true };
  }
  await noteCommandWait(job, end.action === "nudge" ? { ...end.waiting, nudged: false } : end.waiting, deps);
  if (end.action === "nudge") await sendNoWake(job, end.waiting, deps);
  return { hold: true };
}

/** The stop a job's terminal write owes: `at` is when it is due. */
function stopOwedAtEnd(job, outcome, { endReason, blocked, waited, endedAt }) {
  if (completionOwnerOf(job) !== "manta" || !job.childSessionID) return undefined;
  // held to the end of its wait, stopped, stalled or out of time: now
  if (waited) return { ...waited, at: endedAt };
  if (outcome.status === "stopped" || endReason === "stalled" || endReason === "time-limit") return { why: "with", at: endedAt };
  // failed by itself, cut off, or ended on a question: its commands may finish, for no longer than an hour
  if (outcome.status === "failed" || blocked) return { why: "wait", at: endedAt + WAIT_MS };
  return undefined;
}

async function interruptUntilIdle(sid, deps) {
  if (typeof deps.abortSession !== "function" || typeof deps.listActiveIds !== "function") return;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  await deps.abortSession(sid);
  let idle = 0;
  for (let look = 0; look < STOP_MAX_LOOKS; look++) {
    await sleep(STOP_LOOK_MS);
    if ((await deps.listActiveIds()).includes(sid)) {
      idle = 0;
      await deps.abortSession(sid);
    } else if (++idle >= STOP_IDLE_LOOKS) return;
  }
  throw new Error(`the session ${sid} keeps running`);
}

/** Remove the running commands of the task and its subagents. `owners`: the sessions a removal wakes, for the caller to interrupt. */
async function removeOwnCommands(job, deps, { startedBefore } = {}) {
  const { sessions } = await taskSessions(job, deps);
  const inFolder = async (dir) => (await deps.listRunningShells(dir)).map((x) => ({ ...x, directory: dir }));
  const listed = (await listJobShells(job, { ...deps, listRunningShells: inFolder }, sessions)) ?? [];
  const named = await ownedCommands(listed.filter((x) => x.id), sessions, deps, { startedBefore });
  const ids = new Set(named.map((c) => c.id));
  const own = [...new Map(listed.filter((x) => ids.has(x.id)).map((x) => [x.id, x])).values()];
  for (const x of own) await deps.removeShell({ id: x.id, directory: x.directory, sessionId: x.sessionID });
  return { named, owners: [...new Set([...own.map((x) => x.sessionID), ...(own.length ? [job.childSessionID] : [])])] };
}

/**
 * Stop what an ended task's sessions still run: only commands OpenCode lists under their ids that were started before the task ended. Then
 * interrupt each session that owned one (the removal wakes it). `commandsAtEnd` says what was stopped and why. Throws when not done.
 */
async function stopTaskCommands(job, deps) {
  const { why } = job.stopOwed;
  // a child ended for stalling or running out of time may still be working, and could start another command
  if ((job.endReason === "stalled" || job.endReason === "time-limit") && typeof deps.abortSession === "function") await deps.abortSession(job.childSessionID);
  const { named, owners } = await removeOwnCommands(job, deps, { startedBefore: job.finishedAt });
  const commands = mergeById(job.stopOwed.commands ?? [], named);
  const interrupt = [...new Set([...(job.stopOwed.sessions ?? []), ...owners])];
  const commandsAtEnd = commands.length
    ? { checked: true, stopped: why, running: commands.map(({ command, startedAt }) => ({ command, startedAt })) }
    : job.commandsAtEnd?.stopped
      ? job.commandsAtEnd
      : undefined;
  await patchJob(job.id, { commandsAtEnd, stopOwed: { ...job.stopOwed, commands, sessions: interrupt } }, deps);
  for (const sid of interrupt) await interruptUntilIdle(sid, deps);
}

const stopping = new Map(); // job id → the stop in flight (the end's own tail, the delivery and the settle pass can all ask)

/** Carry out the stop an ended task owes, if it is due. Never throws: a stop that could not be done stays owed, and the settle pass tries again. */
function finishOwedStop(id, deps) {
  if (!stopping.has(id)) stopping.set(id, finishOwedStopOnce(id, deps).finally(() => stopping.delete(id)));
  return stopping.get(id);
}

async function finishOwedStopOnce(id, deps) {
  try {
    deps = limitReads(deps);
    const job = ((await peekJobs(deps)) ?? []).find((j) => j.id === id);
    if (!job?.stopOwed || !isTerminal(job) || job.stopOwed.at > clockOf(deps)) return;
    const settled = () => patchJob(id, { stopOwed: undefined }, deps);
    // (a continued task's session belongs to the new round, which waits for these commands itself)
    if (job.supersededBy || typeof deps.listRunningShells !== "function" || typeof deps.removeShell !== "function") return void (await settled());
    try {
      await stopTaskCommands(job, deps);
    } catch (e) {
      console.warn(`[delegate] couldn't stop the commands of ${id}; the settle pass tries again:`, e?.message ?? e);
      if (!job.commandsAtEnd) await patchJob(id, { commandsAtEnd: { checked: false, running: [] } }, deps, { onlyIf: (j) => !j.commandsAtEnd });
      return;
    }
    await settled();
  } catch (e) {
    console.warn(`[delegate] stopping the commands of ${id} failed:`, e?.message ?? e);
  }
}

/**
 * Make a V2 job terminal. ONE write holds the status, the result and — for a job
 * whose result Manta posts — the minted `completionMessageId` with
 * `completionDelivery:"pending"`, so a crash right after can never lose the
 * result nor post it twice. The first terminal transition wins; later ones are
 * no-ops. The N7 post (if any) happens AFTER the write. Then the job is cleaned
 * up: its window is closed, and a worktree (if any) is removed — a dirty worktree
 * keeps both.
 *
 * `interrupted:true` says the child's raw outcome was an interruption. What that
 * means is decided against the LIVE record, under the lock: a pause that was
 * requested parks the job (`paused` — a non-terminal state that emits NOTHING), a
 * stop that was requested makes it `stopped`, anything else is `failed:
 * "interrupted"`. Only a job that is still `running` can be finished at all: a
 * stale snapshot (a timeout sweep that read the store before a pause landed)
 * must neither time out a paused job nor resurrect one.
 *
 * `resourcesHeld:true` says the caller already holds `sessionResources(job.childSessionID)`
 * (a launch / recovery that finishes its own record): the cleanup then runs its lock-held
 * variant instead of waiting on a lock it would never get.
 */
export async function finishV2Job(job, status, error, deps = {}, { interrupted = false, lostRun = false, resourcesHeld = false, resultFallback = null, endReason = null, onlyIf = null, settledBy = null, idleAt = null, detachTail = false, waited = null, ended = null } = {}) {
  // `ended`: what a machine's result says (`remoteResult`). What the box would read from the job's folder comes from there.
  // The reads that come before the terminal write (the child's last text, its actions, the branch head, the file count) are time-limited
  // too: a hung read must not keep the finished job's slot. (The cleanup after the write keeps the unlimited git runner.)
  const cleanupDeps = deps;
  deps = limitGit(limitReads(deps));
  const {
    load = loadJobs,
    save = saveJobs,
    listMessages,
    clearProgress = defaultClearProgress,
    now = () => Date.now(),
  } = deps;

  // The child's last text (and the worktree's file count) are read BEFORE the
  // lock: one opencode / git read must not hold up every job write on the box.
  // The record is re-checked under the lock, so a racing finish still produces
  // exactly one terminal write.
  let result = null;
  let endLine = null; // the agent's own one-liner for this round
  let resultLine; // this round's `Result:` line
  let filesChanged = null;
  const endHead = offBox(job) ? (ended?.endHead ?? job.endHead ?? null) : await readEndHead(job, deps); // the branch head at the end of this round, before cleanup removes the worktree
  let resultUnread = false; // the transcript read timed out: a finished job must not be written with a result that was never read
  let actions = null; // a specialist's told / blocked / exceeded actions (Agents Phase 3 §5), read from this attempt's transcript
  const wantsActions = job.specialist === true && !!job.childSessionID && typeof listMessages === "function" && !(interrupted && job.pauseRequested);
  if (wantsActions && status !== "done") {
    try {
      actions = actionsOf(job, await listMessages(job.childSessionID), deps, null);
    } catch (e) {
      console.warn("[delegate] reading the actions of a finished task failed:", e?.message ?? e);
    }
  }
  if (status === "done" && job.childSessionID) {
    let messages = null;
    let resultText = null; // THIS attempt's own final text (a continuation that wrote none has none)
    try {
      messages = listMessages ? await listMessages(job.childSessionID) : [];
      result = await lastAssistantText(messages);
      resultText = (await lastAssistantText(attemptMessages(job, messages))) || null;
    } catch (e) {
      // A read that timed out proves nothing about what the child said: the result is unread, not empty (see below).
      if (e?.code === READ_TIMEOUT && !interrupted && !ended?.text) resultUnread = true;
      console.warn("[delegate] listMessages failed:", e?.message ?? e);
    }
    if (job.worktree && deps.gitRun) filesChanged = await countFilesChanged(job, deps);
    if (!result && typeof resultFallback === "function") {
      try {
        result = (await resultFallback()) || null;
        if (result && !resultText) resultText = result;
      } catch (e) {
        console.warn("[delegate] result fallback failed:", e?.message ?? e);
      }
    }
    if (ended) {
      result = ended.text || result;
      resultText = ended.text || resultText;
      filesChanged = ended.filesChanged;
    }
    if (completionOwnerOf(job) === "manta") endLine = endLineOf({ messages: attemptMessages(job, messages), resultText });
    resultLine = await resultLineFor(job, resultText, deps);
    if (wantsActions && messages) {
      try {
        actions = actionsOf(job, messages, deps, resultText);
      } catch (e) {
        console.warn("[delegate] reading the actions of a finished task failed:", e?.message ?? e);
      }
    }
  }

  // the only failure that carries a report: the last turn of a task woken at its hour (`waited`; from a machine, `ended.report`)
  const failedAfterWake = status === "failed" && !interrupted && (ended ? !!ended.report : !!waited);
  if (failedAfterWake && ended) result = ended.text || null;
  else if (failedAfterWake && job.childSessionID && typeof listMessages === "function") {
    try {
      result = (await lastAssistantText(attemptMessages(job, await listMessages(job.childSessionID)))) || null;
    } catch (e) {
      if (e?.code === READ_TIMEOUT) resultUnread = true;
      console.warn("[delegate] reading the report of a failed task failed:", e?.message ?? e);
    }
  }

  // A successful job whose transcript could not be read in time is left running: the caller re-reads (re-check, settle poller) and the one
  // terminal write then carries the result. (Writing it done now would post a null result, and delivery cannot recover the text later.)
  if (resultUnread && !result) return { ok: false, skipped: "result-unread" };

  // the questions this task still has waiting for the user (a synchronous read of the question store's picture: nothing under the jobs lock waits on I/O)
  let waiting = [];
  if (typeof deps.taskQuestions?.waitingFor === "function") {
    try {
      waiting = deps.taskQuestions.waitingFor(rootJobOf(job)) ?? [];
    } catch (e) {
      console.warn("[delegate] reading a task's waiting questions failed:", e?.message ?? e);
    }
  }

  // What the job's session still had running when it ended, read BEFORE the lock (one opencode read must not hold up every job write) and
  // never a reason to delay or change the end: a failed read is recorded as "couldn't check".
  const commandsAtEnd = !offBox(job) && completionOwnerOf(job) === "manta" && !(interrupted && job.pauseRequested) ? await readCommandsAtEnd(job, deps) : undefined;

  const failure = status !== "failed" ? undefined : offBox(job) ? ended?.failure : await readFailure(job, endReason, deps);

  let paused = null;
  let guardSkipped = false;
  let segment = null;
  const updated = await jobsLock.runExclusive(async () => {
    const jobs = await load();
    const idx = jobs.findIndex((j) => j.id === job.id);
    if (idx === -1) return null;
    const live = jobs[idx];
    if (live.status !== "running") return null;
    // A caller deciding from a snapshot (the sweep ending a stalled / over-limit job) re-checks the LIVE record here,
    // atomically with the write, so an extension that landed meanwhile can never be overtaken.
    if (onlyIf && !onlyIf(live)) {
      guardSkipped = true;
      return null;
    }
    const endedAt = now();

    if (((interrupted && live.pauseRequested) || ended?.pause) && completionOwnerOf(live) === "manta") {
      const parked = { ...live, ...ended?.fields, ...foldAtBoundary(live, deps, endedAt), status: "paused", pauseRequested: false, pausedAt: endedAt, commandWait: undefined };
      jobs[idx] = parked;
      await save(jobs);
      deps.liveness?.drop(parked.id);
      emitUpdate(deps, parked, { status: "paused" });
      paused = parked;
      return null;
    }
    let outcome = { status, error };
    // (a Stop pressed while opencode was down stands: the run it cut off ends as stopped)
    const stopRequested = live.stopRequested || (lostRun && !!live.stopTried);
    if (interrupted) outcome = stopRequested ? { status: "stopped", error: "stopped by user" } : { status: "failed", error: error || "interrupted" };

    const manta = completionOwnerOf(live) === "manta";
    // a task whose question was captured (the decision) ends "needs a decision" whatever it reported afterwards
    const endedBlocked = outcome.status === "done" && (live.jobProgress?.modelState === "blocked" || !!live.decision);
    const fold = foldAtBoundary(live, deps, endedAt, {
      terminal: { status: outcome.status, endedBlocked },
      filesChanged: outcome.status === "done" ? filesChanged : undefined,
    });
    // Cut off because opencode stopped: the box resumes it once itself, so its result waits for that (`settleCutRound`)
    const resume = lostRun && outcome.status === "failed" && !resourcesHeld && typeof deps.autoResume === "function" && resumesItself(live);
    // A chat's background helper (opencode's own) that opencode's stop cut off: nobody else tells the chat. A task's (or another helper's)
    // own helpers are its own business: the post would wake it. (Its row may hang under a chat further up, so the launching session is asked too.)
    const helperCut =
      lostRun && outcome.status === "failed" && live.origin === "subagent" && !manta && !!live.parentSessionID &&
      !jobs.some((j) => j.origin !== "observed" && (j.childSessionID === live.parentSessionID || j.childSessionID === live.sessionParentID));
    const next = {
      ...live,
      ...fold,
      ...ended?.fields,
      // this round's one automatic resume is spent (written before the resume is asked for; only the box's own resume inherits it)
      ...(resume ? { autoResumedFrom: live.id } : {}),
      status: outcome.status,
      error: outcome.status === "done" ? null : (outcome.error ?? null),
      result: outcome.status === "done" || (outcome.status === "failed" && failedAfterWake) ? result : null,
      // this round's own one-liner and its commands still running (a continuation never keeps the earlier round's)
      endLine: outcome.status === "done" ? endLine : undefined,
      resultLine: outcome.status === "done" ? resultLine : undefined,
      commandsAtEnd,
      commandWait: undefined,
      stopOwed: offBox(live) ? undefined : stopOwedAtEnd(live, outcome, { endReason, blocked: endedBlocked, waited, endedAt }),
      filesChanged: outcome.status === "done" ? filesChanged : null,
      finishedAt: endedAt,
      endHead: endHead ?? undefined,
      pauseRequested: false,
      stopRequested,
      endedBlocked,
      endReason: outcome.status === "failed" ? endReason : null,
      failure: outcome.status === "failed" ? failure : undefined,
      ...(actions ? { toldActions: actions.toldActions, blockedActions: actions.blockedActions, exceededActions: actions.exceededActions, selfReport: actions.selfReport } : {}),
      ...(helperCut ? { helperCut } : {}),
      completionMessageId: manta || helperCut ? (live.completionMessageId ?? mintMessageId()) : (live.completionMessageId ?? null),
      // `deferred`: a finished round that an answer to the task's question will CONTINUE — its result is not posted (the continuation's is the one the
      // chat gets), and neither is `pending` (so the continuation isn't refused). Only a round that finished well and whose lock this caller
      // doesn't hold can be deferred (the continuation takes the session's lock itself).
      completionDelivery:
        resume || (manta && outcome.status === "done" && !resourcesHeld && live.deliverResult !== false && live.continueAfter === true)
          ? "deferred"
          : resultDeliveryFor(live, manta || helperCut),
      ...(outcome.status === "done" && waiting.length > 0 ? { waiting } : {}),
    };
    jobs[idx] = next;
    await save(jobs);
    if (manta && deps.livenessLog) segment = segmentEvidence(live, next, deps, endedAt, { settledBy, idleAt });
    emitUpdate(deps, next, { launchState: next.launchState });
    deps.liveness?.drop(next.id);
    return next;
  });
  deps = cleanupDeps;
  if (guardSkipped) return { ok: true, skipped: "guard" };
  // a machine's place is free: what it refused is offered again (the end of a task runs the queue pass below, a pause here)
  if (onMachine(job) && (paused || updated)) machineRefused.clear();
  if (paused) {
    if (onMachine(paused)) void startQueued(deps).catch((e) => console.warn("[delegate] starting queued work failed:", e?.message ?? e));
    pauseInterrupts.delete(paused.id);
    await unlockRunWorktree(paused, deps); // a parked run is not in progress; resuming it locks the worktree again
    // an Architect's round that is parked stops the trial runs it started (they cost money and hold a copy of a project), as when it ends
    if (paused.architect && typeof deps.onJobPaused === "function") {
      try {
        await deps.onJobPaused(paused);
      } catch (e) {
        console.warn(`[delegate] onJobPaused failed for ${paused.id}:`, e?.message ?? e);
      }
    }
    return { ok: true, paused: true, status: "paused" };
  }
  if (!updated) return { ok: true, alreadyTerminal: true };
  await unlockRunWorktree(updated, deps); // the run is over: before anything that reads, posts or cleans up
  const endedAs = updated.status;
  // Everything after the terminal write (the hooks, the post to the parent, the cleanup) can wait on a parent that never answers.
  // The slot is already free; a caller that settles many jobs in one pass (`detachTail`) must not hold the next job behind that wait.
  // An unfinished delivery stays `pending`, and the retry (sweep / boot) posts it.
  const tail = () => finishV2Tail(updated, deps, { segment, resourcesHeld, clearProgress });
  if (detachTail) {
    void tail().catch((e) => console.warn(`[delegate] finishing ${updated.id} after its end failed:`, e?.message ?? e));
    return { ok: true, status: endedAs };
  }
  return tail();
}

/** The refusal categories Anthropic names (platform.claude.com, "Refusal categories"). */
const REFUSAL_CATEGORIES = new Set(["cyber", "bio", "cryptanalysis", "frontier_llm", "reasoning_extraction", "general_harms"]);

/**
 * The category OpenCode put in its refusal sentence, the only place it is: `response (cyber): …` or `… (cyber)` at the end.
 * Anything else is null (not known): nothing is guessed.
 */
export function refusalCategoryOf(message) {
  const text = String(message ?? "");
  const found = /\bresponse \(([a-z_ ]+)\):/i.exec(text) ?? /\(([a-z_ ]+)\)\s*\.?\s*$/i.exec(text);
  const category = found?.[1].trim().toLowerCase().replaceAll(" ", "_");
  return REFUSAL_CATEGORIES.has(category) ? category : null;
}

/** A failure's record before anything typed is known: what the job says it ran on. */
function untypedFailure(job) {
  const cut = typeof job.model === "string" ? job.model.indexOf("/") : -1;
  return { type: null, status: null, provider: cut > 0 ? job.model.slice(0, cut) : null, model: cut > 0 ? job.model.slice(cut + 1) : null, seatId: null };
}

/**
 * A refused sign-in, a refusal or a plan limit on another computer, whose history isn't here: the worker reports the failed turn's error
 * as `<type>: <message>` (`src/worker/engine.mjs`, `facts`). Only those types are read, and only of an agent's failed turn.
 */
function remoteFailure(job, result) {
  const type = result.endCode === "agent-failed" ? /^(provider\.(?:auth|content-filter|quota)): /.exec(result.endReason ?? "")?.[1] : undefined;
  return type ? { ...untypedFailure(job), type } : undefined;
}

/**
 * What a failed end was, typed: `{ type, status, provider, model, seatId }`, and a refusal's `category`. Never the provider's text. The type and status are the
 * session's last turn's, and only when that turn itself failed this attempt (a job ended by the box, `endReason`, has none). A read
 * that fails leaves them null (the cause is then not confirmed) and says so.
 */
async function readFailure(job, endReason, deps) {
  const failure = untypedFailure(job);
  try {
    failure.seatId = deps.seatOf?.(job.childSessionID) ?? null;
    if (job.childSessionID && job.submittedAt != null && typeof deps.listRawTimeline === "function") {
      const rows = ((await deps.listRawTimeline(job.childSessionID, { maxPages: 1, limit: 20 })) ?? []).filter((r) => r?.time?.created >= job.submittedAt);
      const step = rows.findLast((r) => r.type === "assistant" && r.model);
      if (step) Object.assign(failure, { provider: step.model.providerID ?? failure.provider, model: step.model.id ?? failure.model });
      const end = rows.findLast((r) => r.type === "idle");
      if (!endReason && end?.outcome === "failed") {
        const error = end.error ?? step?.error;
        Object.assign(failure, { type: error?.type ?? null, status: error?.status ?? null });
        if (failure.type === "provider.content-filter") failure.category = refusalCategoryOf(error?.message ?? step?.error?.message);
      }
    }
  } catch (e) {
    console.warn(`[delegate] couldn't read what ${job.id} failed on:`, e?.message ?? e);
  }
  return failure;
}

/** What follows a job's terminal write: hooks, the post to the parent, cleanup. */
async function finishV2Tail(updated, deps, { segment, resourcesHeld, clearProgress }) {
  const endedAs = updated.status;
  if (segment) void deps.livenessLog.appendSegment(segment);
  // first: the result says what was stopped, and queued work only starts once it is
  if (updated.stopOwed?.at <= clockOf(deps)) await finishOwedStop(updated.id, deps);

  await notifyJobEnded(updated, deps);
  if (updated.childSessionID) {
    try {
      await clearProgress(updated.childSessionID);
    } catch (e) {
      console.warn(`[delegate] clearProgress failed for ${updated.id}:`, e?.message ?? e);
    }
  }
  pauseInterrupts.delete(updated.id);
  let post = updated.completionDelivery === "pending";
  if (updated.completionDelivery === "deferred" && isCutRound(updated)) {
    if (await settleCutRound(updated, deps)) return { ok: true, status: endedAs };
    post = true; // refused: the round reports and cleans up as any other
  } else if (updated.completionDelivery === "deferred") {
    // the answers go out in ONE continuation: the successor owns the window and worktree, and its result is the one that is posted
    if (await settleDeferred(updated, deps)) return { ok: true, status: endedAs, continued: true };
    post = true; // refused: the round reports and cleans up as any other
  }
  if (post) await deliverJobResult(updated.id, deps);
  await finishV2Cleanup(updated, deps, { held: resourcesHeld });
  return { ok: true, status: endedAs };
}

// ---- the ending gate and the deferred round (spec docs/superpowers/specs/2026-11-26-agents-screens.md §4.3) ----

// An inbox item's text, wherever the pinned binary puts it (the e2e prints the shape it saw).
const inboxItemText = (i) => [i?.text, i?.payload?.text, i?.prompt?.text, i?.payload?.prompt?.text, i?.input?.text].find((t) => typeof t === "string") ?? null;
const inboxItemIs = (item, steered) => (typeof item?.id === "string" && item.id === steered.messageID) || (inboxItemText(item) !== null && inboxItemText(item) === steered.text);

/**
 * Take the answers of this task that were steered into its turn but never consumed back out of the child's inbox (each becomes continue-pending in the
 * question store). Returns whether the task now holds any answer waiting for its round to end. THROWS when the inbox or the store can't be read.
 * The caller holds `sessionResources(child)`.
 */
async function takeBackSteeredAnswers(job, deps) {
  const tq = deps.taskQuestions;
  const root = rootJobOf(job);
  const steered = await tq.pendingSteer(root);
  if (steered.length > 0) {
    if (typeof deps.listInbox !== "function") throw new Error("the child's inbox can't be read");
    const inbox = (await deps.listInbox(job.childSessionID)) ?? [];
    const cancel = deps.cancelInboxItem ?? deps.oc?.cancelInboxItem;
    for (const s of steered) {
      const item = inbox.find((i) => inboxItemIs(i, s));
      if (!item) continue;
      if (typeof cancel !== "function") throw new Error("inbox items can't be cancelled");
      await cancel(job.childSessionID, item.id);
      await tq.markContinuePending(root, [s.id]);
    }
  }
  return tq.hasContinuePending(root);
}

/**
 * Step 1 of the ending gate: `settleV2Job` has decided a specialist's round finished well. Under the session's lock: mark the record `ending` (so nothing
 * steers into it any more), take back any steered answer still unconsumed in the child's inbox, and mark the record `continueAfter` when the task holds an
 * answer that is waiting for its round to end. A failed read leaves `ending` set with `gateFailed`: the round finishes as usual and the sweep retries.
 */
async function runEndingGate(job, deps) {
  if (!deps.taskQuestions || !job.childSessionID) return;
  await withSessionResources(job.childSessionID, async () => {
    const running = (j) => j.status === "running";
    if (!(await patchJob(job.id, { ending: true }, deps, { onlyIf: running }))) return;
    try {
      if (await takeBackSteeredAnswers(job, deps)) await patchJob(job.id, { continueAfter: true }, deps, { onlyIf: running });
    } catch (e) {
      console.warn(`[delegate] the ending gate of ${job.id} could not finish (the sweep will retry):`, e?.message ?? e);
      await patchJob(job.id, { gateFailed: true }, deps, { onlyIf: running });
    }
  });
}

// Rounds whose answers this process is sending right now: the sweep must not settle one of them a second time (it would read "nothing left to send" and
// post the result of a round whose continuation is on its way).
const settlingDeferred = new Set();

/**
 * Step 2c: send every continue-pending answer of the task with ONE continuation. `true`: they are on their way (the round is `not-needed` and must not
 * post or clean up). `false`: refused — the questions are open again (the store did that) and the round goes back to `pending`.
 */
async function settleDeferred(job, deps) {
  let continued = false;
  settlingDeferred.add(job.id);
  try {
    continued = (await deps.taskQuestions?.onRoundSettled?.(job))?.continued === true;
  } catch (e) {
    console.warn(`[delegate] sending the answers waiting for ${job.id} failed:`, e?.message ?? e);
  } finally {
    settlingDeferred.delete(job.id);
  }
  await patchJob(job.id, { completionDelivery: continued ? "not-needed" : "pending" }, deps, { onlyIf: (j) => j.completionDelivery === "deferred" });
  return continued;
}

// ---- a task cut off because opencode stopped is resumed once (failed-tasks design, brief 3) ----

// Only a task a conversation handed over, or a routine run's own: the tracker restarts its own, and the Architect, a background command and an
// opencode subagent are not resumed. Never one the user stopped, paused or tried to stop; once per round someone asked for, never a second time.
const resumesItself = (job) =>
  completionOwnerOf(job) === "manta" && job.origin === "delegate" && !job.autoResumedFrom && !trackerRefOf(job) && job.deliverResult !== false && !job.architect &&
  !job.stopRequested && !job.stopTried && !job.pauseRequested;

export const isCutRound = (job) => job.status === "failed" && job.autoResumedFrom === job.id;

const MAX_LISTED_CUT_COMMANDS = 20;

/**
 * The commands of a session that opencode's stop killed, redacted and cut to a line exactly as the commands still running at a job's end are.
 * Throws when the history can't be read. `ran` (optional): only those started in that span.
 */
export async function readCutCommands(sessionId, deps, ran) {
  deps = limitReads(deps);
  const [assistant, synthetic, inbox] = await Promise.all([
    deps.listRawTimeline(sessionId, { type: "assistant" }),
    deps.listRawTimeline(sessionId, { type: "synthetic" }),
    deps.listInbox(sessionId),
  ]);
  const cut = cutShellCallsOf(assistant, [...(synthetic ?? []), ...(inbox ?? [])], ran);
  const shells = cut.slice(-MAX_LISTED_CUT_COMMANDS).map((c) => ({ ...c, status: "running", sessionID: sessionId }));
  const lines = runningCommandsOf(await scanCommands(shells, deps), sessionId).map((c) => c.command);
  return cut.length > shells.length ? [`(${cut.length - shells.length} earlier ones not listed)`, ...lines] : lines;
}

/** The killed commands of a job's session; null when the history couldn't be read (the resume says so). */
export async function readJobCutCommands(job, deps) {
  try {
    return await readCutCommands(job.childSessionID, deps);
  } catch (e) {
    console.warn(`[delegate] couldn't read which commands of ${job.id} were killed:`, e?.message ?? e);
    return null;
  }
}

/**
 * Resume a cut-off round (`deps.autoResume`: the box's Resume). `true`: the round neither posts its result nor cleans up: it is resumed (or
 * queued), or this couldn't be decided and the sweep tries again. `false`: refused (`rpcStatus` under 500) — it goes back to `pending`, and the
 * chat and the Resume button take over. A second caller of the same round leaves it alone.
 */
async function settleCutRound(job, deps) {
  if (settlingDeferred.has(job.id)) return true;
  settlingDeferred.add(job.id);
  const deferred = { onlyIf: (j) => j.completionDelivery === "deferred" };
  const read = async () => ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === job.id);
  try {
    let live = await read();
    if (live?.completionDelivery !== "deferred") return true;
    if (!live.supersededBy) {
      try {
        // a routine run another run already stands for (or one that is over) is not picked up: it reports its failure as any refusal does
        if (live.routine && deps.routineResumes && !(await deps.routineResumes(live))) {
          await patchJob(job.id, { completionDelivery: "pending" }, deps, deferred);
          return false;
        }
        // nothing that may have gone out is repeated (work/recovery/repeatGate.mjs): "checking" is asked again by the sweep
        // (a lost machine's session comes back as a new one that may remember little: its whole record is read, not only the cut-off steps)
        const may = deps.mayRepeat ? await deps.mayRepeat({ jobId: live.id, how: offBox(live) ? "retry" : "resume" }) : "yes";
        if (may === "checking") return true;
        if (may !== "yes") {
          await patchJob(job.id, { completionDelivery: "pending" }, deps, deferred);
          return false;
        }
        await retainRequestEvidence(live, deps);
        const sent = await deps.sentBy?.(live.id, "resume");
        await deps.autoResume(live, { cut: await readJobCutCommands(live, deps), ...(sent ? { sent } : {}) });
      } catch (e) {
        live = await read();
        // continued meanwhile (the chat, or a click): there is nothing left to do for this round
        if (!live?.supersededBy) {
          // a refusal is final; anything else (opencode or the store unreadable) is asked again, for as long as a lost launch would be
          const refused = e?.rpcStatus < 500 || clockOf(deps) - job.finishedAt >= (deps.uncertainResendUntilMs ?? UNCERTAIN_RESEND_UNTIL_MS);
          console.warn(`[delegate] ${job.id} was not resumed${refused ? "" : " yet; the sweep tries again"}:`, e?.message ?? e);
          if (!refused) return true;
          await patchJob(job.id, { completionDelivery: "pending" }, deps, deferred);
          return false;
        }
      }
    }
    await patchJob(job.id, { completionDelivery: "not-needed" }, deps, deferred);
    return true;
  } finally {
    settlingDeferred.delete(job.id);
  }
}

/** Boot and every sweep: a cut-off round a restart of the box left between its end and its resume. Never throws. */
async function reconcileCutRounds(deps) {
  try {
    for (const j of ((await peekJobs(deps)) ?? []).filter((x) => x.completionDelivery === "deferred" && isCutRound(x))) {
      if (settlingDeferred.has(j.id) || (await settleCutRound(j, deps))) continue;
      await deliverJobResult(j.id, deps);
      await finishV2Cleanup(j, deps);
    }
  } catch (e) {
    console.warn("[delegate] resuming the cut-off tasks failed:", e?.message ?? e);
  }
}

/**
 * Boot and every sweep: what a crash left half done. (1) a round whose gate could not read the inbox is retried; (2) a terminal round left `deferred`
 * runs steps c and d for itself (a continuation that already exists settles it at once); (3) the question store's own sweep. Never throws.
 */
export async function reconcileTaskQuestions(deps = {}) {
  const tq = deps.taskQuestions;
  if (!tq) return;
  try {
    for (const j of ((await peekJobs(deps)) ?? []).filter((x) => isTerminal(x) && x.gateFailed === true && !x.supersededBy && completionOwnerOf(x) === "manta")) {
      await withSessionResources(j.childSessionID, async () => {
        try {
          await takeBackSteeredAnswers(j, deps);
          await patchJob(j.id, { gateFailed: undefined }, deps);
        } catch (e) {
          console.warn(`[delegate] retrying the ending gate of ${j.id} failed:`, e?.message ?? e);
        }
      });
    }
    for (const j of ((await peekJobs(deps)) ?? []).filter((x) => isTerminal(x) && x.completionDelivery === "deferred" && !isCutRound(x) && !settlingDeferred.has(x.id))) {
      if (j.supersededBy) {
        await patchJob(j.id, { completionDelivery: "not-needed" }, deps, { onlyIf: (x) => x.completionDelivery === "deferred" });
        continue;
      }
      if (await settleDeferred(j, deps)) continue;
      await deliverJobResult(j.id, deps);
      await finishV2Cleanup(j, deps);
    }
  } catch (e) {
    console.warn("[delegate] reconciling the task questions failed:", e?.message ?? e);
  }
  try {
    await tq.sweep?.();
  } catch (e) {
    console.warn("[delegate] the question sweep failed:", e?.message ?? e);
  }
}

/**
 * The project secret files `task` (`{workspace, project, parentDirectory}`) is given (secretAccess.mjs `taskFiles`). When
 * they can't be told the task starts without them (its commands are refused those files), and the log says why.
 */
async function projectSecretsFor(deps, task) {
  if (!deps.projectSecretFiles) return [];
  try {
    return await deps.projectSecretFiles(task);
  } catch (e) {
    console.warn(`[delegate] couldn't tell the project secrets of a task in ${task.parentDirectory}: ${e?.message ?? e}`);
    return [];
  }
}

// A specialist task's told / blocked / exceeded actions, judged against the policy THIS attempt ran under (and the project
// commands it was started with). `resultText` is this attempt's final message (null: none to read a self-report from).
function actionsOf(job, messages, deps, resultText) {
  return extractActions({
    messages,
    afterMessageId: job.launch?.messageId ?? null,
    continuation: !!job.launch?.continuation,
    policy: job.autonomyPolicy,
    home: deps.home ?? homedir(),
    projectPatterns: Array.isArray(job.projectPatterns) ? job.projectPatterns : [],
    projectSecrets: Array.isArray(job.projectSecrets) ? job.projectSecrets : [],
    sessionID: job.childSessionID,
    agentDir: job.agentDir ?? null,
    resultText,
  });
}

// the messages of THIS attempt: after its launch message (a first attempt whose launch message can't be found reads all, a
// continuation's reads none)
function attemptMessages(job, messages) {
  const list = Array.isArray(messages) ? messages : [];
  const id = job.launch?.messageId ?? null;
  const continuation = !!job.launch?.continuation;
  if (!id) return continuation ? [] : list;
  const at = list.findIndex((m) => m?.info?.id === id);
  return list.slice(at >= 0 ? at : continuation ? list.length : 0);
}

// What a finished V2 job leaves behind: nothing in the sidebar. Its window is
// closed (only if it still belongs to the job — tmux reuses indexes) and a worktree
// is removed; a dirty worktree keeps both and the record says so, so retention never
// prunes it. An unfinished resume's old window goes too. The record stays, so the
// session can still be reopened from the job.
async function finishV2Cleanup(job, deps, { held = false } = {}) {
  if (held) return finishV2CleanupLocked(job, deps);
  return withSessionResources(job.childSessionID, () => finishV2CleanupLocked(job, deps));
}

// The caller holds sessionResources(job.childSessionID). The LIVE record decides: a run that a
// successor superseded does nothing to the window / worktree the successor now owns.
async function finishV2CleanupLocked(job, deps, { retry = false } = {}) {
  const live = ((await peekJobs(deps)) ?? []).find((j) => j.id === job.id); // (the shared snapshot: a waiting task is looked at every pass)
  if (live?.supersededBy || live?.cleanedUp === true) return;
  if (job.requestTracking) {
    if (!deps.requestDelivery) throw new Error("Request evidence must be retained before job cleanup");
    await endEvidence(live ?? job, deps);
  }
  await dropResumeRestore(job, deps, { heldSession: job.childSessionID });
  // A session Manta only observes never loses a worktree (a script may prompt it again): its
  // window closes, and a worktree it inherited and still holds keeps the record from pruning.
  if (job.origin === "observed") {
    await closeJobWindowLocked(job, deps);
    const holds = !!job.worktree && (await pathExistsVia(deps, job.worktree));
    await patchJob(job.id, holds ? { cleanedUp: false, cleanupReason: "kept" } : { cleanedUp: true }, deps);
    return;
  }
  if (!job.worktree) {
    await closeJobWindowLocked(job, deps);
    await patchJob(job.id, { cleanedUp: true }, deps);
    return;
  }
  // (a record that already says so is not written again: every write is the whole job store)
  const keep = async (reason) => {
    const now = live ?? job;
    if (now.cleanedUp === false && (!reason || now.cleanupReason === reason)) return;
    await patchJob(job.id, { cleanedUp: false, ...(reason ? { cleanupReason: reason } : {}) }, deps);
  };
  // never while the result is on its way, or a continuation is planned for it
  if (resultOnItsWay(live ?? job)) return void (await keep());
  // A command the job started may still be working in the worktree (and have to clean up after itself): the folder and window stay until the
  // task's work is over (reclaimEndedTasks).
  // (a stopped task's turn was interrupted a moment ago and may still be listed as running: only its commands are asked, as the stop's own cleanup)
  const still = await taskStillWorking(live ?? job, deps, { commandsOnly: (live ?? job).status === "stopped" && !retry });
  if (still) return void (await keep(still));
  let outcome = { cleanedUp: false, reason: "cleanup-failed" };
  try {
    outcome = await cleanupTerminalJobLocked(job, deps);
  } catch (e) {
    console.warn(`[delegate] cleanup failed for ${job.id}:`, e?.message ?? e);
  }
  if (outcome.cleanedUp) {
    cleanupRetryAt.delete(job.id);
    await patchJob(job.id, { cleanedUp: true, cleanupReason: undefined }, deps);
  } else {
    cleanupRetryAt.set(job.id, clockOf(deps) + CLEANUP_RETRY_MS);
    await keep(outcome.reason);
    if (outcome.packagesRemoved) await patchJob(job.id, { packagesRemoved: true }, deps);
  }
}

// ---- an ended task's folder goes when its work is over (no-trash design 2026-12-22, brief B2) -----

const COMMANDS_RUNNING = "commands-running";
const SESSION_BUSY = "session-busy";
// A removal git or a process refused is tried again after this long, not at every 30 s pass (each try runs git on the whole folder).
const CLEANUP_RETRY_MS = 5 * 60_000;
const cleanupRetryAt = new Map(); // job id → when a refused removal is tried again (in memory: a restart tries at once)

const resultOnItsWay = (j) => j.completionDelivery === "pending" || j.completionDelivery === "deferred";
// (a session Manta only observes never loses a worktree; a superseded round's folder belongs to its successor, queued or running)
const awaitsCleanup = (j) => isTerminal(j) && j.cleanedUp !== true && !j.supersededBy && !!j.childSessionID && !resultOnItsWay(j) && !(j.origin === "observed" && j.worktree);

/** Does a window a person opened (not stamped as the job's) hold the task's session? */
async function personsWindow(job, deps) {
  if (typeof deps.listProjects !== "function") return false;
  for (const p of await deps.listProjects()) {
    for (const w of p.windows ?? []) {
      if (w.opencodeSessionId === job.childSessionID && (await deps.getWindowOption?.(p.tmuxSession, w.index, "@manta-owner")) !== "job") return true;
    }
  }
  return false;
}

/** The folder was removed by someone else and git no longer lists it: only the window and the record are left, and both go (true). Any doubt keeps them (false). */
async function forgetRemovedFolder(job, deps) {
  if (typeof deps.gitRun !== "function" || (await volumeInDoubt(job.worktree, deps))) return false;
  const listed = parseWorktrees((await deps.gitRun(["-C", job.parentDirectory, "worktree", "list", "--porcelain"]))?.stdout ?? "");
  const target = canonicalPath(job.worktree);
  if (listed.some((w) => canonicalPath(w.path) === target) || (await taskStillWorking(job, deps))) return false;
  await deps.removeTaskScratch?.(job.worktree);
  await closeJobWindowLocked(job, deps);
  await patchJob(job.id, { cleanedUp: true }, deps);
  return true;
}

let reclaiming = false;

/**
 * Every settle pass: try again for every ended task whose window or folder is still there. It goes once the session is idle, nothing waits in its
 * inbox, no command of it runs and no continuation is planned; a read that fails keeps it. Never throws.
 */
async function reclaimEndedTasks(deps) {
  if (reclaiming) return;
  reclaiming = true;
  try {
    // stops an end owes and couldn't do, or whose hour has come
    const owed = ((await peekJobs(deps)) ?? []).filter((j) => j.stopOwed && isTerminal(j) && j.stopOwed.at <= clockOf(deps));
    await settlePool(owed, (job) => withSessionResources(job.childSessionID, () => finishOwedStop(job.id, deps)));
    const canRemove = typeof deps.gitRemoveWorktree === "function";
    const due = ((await peekJobs(deps)) ?? []).filter((j) => awaitsCleanup(j) && (canRemove || !j.worktree) && (cleanupRetryAt.get(j.id) ?? 0) <= clockOf(deps));
    const later = (id) => void cleanupRetryAt.set(id, clockOf(deps) + CLEANUP_RETRY_MS);
    await settlePool(due, async (job) => {
      try {
        await withSessionResources(job.childSessionID, async () => {
          const live = ((await peekJobs(deps)) ?? []).find((j) => j.id === job.id);
          if (!live || !awaitsCleanup(live)) return;
          if (live.worktree) {
            if (!(await pathExistsVia(deps, live.worktree))) return (await forgetRemovedFolder(live, deps)) ? undefined : later(live.id);
            // a folder that is no checkout any more (no `.git`) can't be removed by git: the hourly sweep says so once an hour, nothing to repeat here
            if (!(await pathExistsVia(deps, join(live.worktree, ".git")))) return;
            // a process in the folder, then git: a folder that can't go yet is never asked of OpenCode, which would load it again (and count as
            // using it, so it would not be unloaded and the processes it started would never leave)
            if (live.cleanupReason === "in-use" && typeof deps.heldPaths === "function" && (await folderHeld(live.worktree, deps))) {
              return later(live.id);
            }
            let refusal = live.cleanupReason === COMMANDS_RUNNING ? null : await gitWouldRefuse(live, deps);
            if (refusal && (await savable(live, refusal, deps))) {
              const blocker = await deps.keptWork.blocker(live.worktree);
              // (a blocker new to the record goes on once, for the installed packages)
              refusal = blocker && live.cleanupReason === blocker ? blocker : null;
            }
            if (refusal) {
              later(live.id);
              if (live.cleanupReason !== refusal) await patchJob(live.id, { cleanedUp: false, cleanupReason: refusal }, deps);
              return;
            }
            // a window a person opened keeps today's handling: the hourly sweep
            if (await personsWindow(live, deps)) return later(live.id);
          }
          await finishV2CleanupLocked(live, deps, { retry: true });
        });
      } catch (e) {
        later(job.id);
        console.warn(`[delegate] cleaning up after ${job.id} failed:`, e?.message ?? e);
      }
    });
  } catch (e) {
    console.warn("[delegate] reading the ended tasks to clean up failed:", e?.message ?? e);
  } finally {
    reclaiming = false;
  }
}

// ---- N7: the one result posted to the parent ------------------------------

const deliveringIds = new Set();
const loggedDeliveryFailures = new Set();

const STATE_FOR_STATUS = { done: "completed", failed: "failed", stopped: "cancelled" };

/**
 * The N7 body for a finished job — a pure function of the record, so a retry posts the same thing. A routine run's own task is posted as
 * the routine's findings card (`card`: `{ text, description, itemKeys }` from `deps.routineResult`): its text and title replace the
 * task's, and the result says which routine run it belongs to.
 */
export function buildResultSynthetic(job, card = null) {
  return {
    id: job.completionMessageId,
    text: card?.text ?? buildCompletionText(job),
    description: card?.description ?? displayTitle(job),
    metadata: {
      source: "subagent",
      childID: job.childSessionID,
      agent: job.agent ?? null,
      state: STATE_FOR_STATUS[job.status] ?? job.status,
      manta: {
        jobId: job.id,
        ...(job.requestTracking ? { requestTracking: job.requestTracking } : {}),
        ...(card && job.routine ? { routine: { routineId: job.routine.routineId, runId: job.routine.runId, itemKeys: Array.isArray(card.itemKeys) ? card.itemKeys : [] } } : {}),
        name: displayTitle(job),
        // the model the task ran on: the transcript keeps it after the job record is pruned
        ...(jobModelOf(job) ? { model: jobModelOf(job) } : {}),
        // a task an agent started from its own conversation: its card reads the project and branch from the result itself
        ...(job.startedFrom === "agent-chat"
          ? {
              startedFrom: "agent-chat",
              ...(job.project ? { project: job.project } : {}),
              ...(typeof job.branch === "string" && job.branch ? { branch: job.branch } : {}),
              ...(job.isolation === "worktree" || job.isolation === "none" ? { isolation: job.isolation } : {}),
            }
          : {}),
        ...(job.status === "done" && job.endedBlocked === true ? { endedBlocked: true } : {}),
        ...(job.status === "done" && job.endedBlocked === true && job.decision ? { decision: { questions: job.decision.questions } } : {}),
        ...(Array.isArray(job.toldActions) && job.toldActions.length > 0 ? { toldActions: job.toldActions } : {}),
        ...(Array.isArray(job.blockedActions) && job.blockedActions.length > 0 ? { blockedActions: job.blockedActions } : {}),
        ...(Array.isArray(job.exceededActions) && job.exceededActions.length > 0 ? { exceededActions: job.exceededActions } : {}),
      },
    },
    delivery: "queue",
    resume: true,
  };
}

/**
 * Post a finished job's result to its parent (N7): `delivery:"queue"` (never
 * steers a running parent turn), `resume:true`, the job's persisted
 * `completionMessageId` (a retry after an uncertain POST admits once). Marks the
 * record `delivered` on success and `abandoned` when the parent is gone (404);
 * any other failure leaves it `pending` for the next retry (sweep / boot).
 */
export async function deliverJobResult(id, deps = {}) {
  const { load = loadJobs, postSynthetic } = deps;
  if (deliveringIds.has(id)) return { ok: true, skipped: "in-flight" };
  deliveringIds.add(id);
  try {
    let job = (await load()).find((j) => j.id === id);
    if (!job || !isTerminal(job) || job.completionDelivery !== "pending") return { ok: true, skipped: "not-pending" };
    if (job.stopOwed?.at <= clockOf(deps)) {
      await finishOwedStop(id, deps);
      job = (await load()).find((j) => j.id === id) ?? job;
    }
    await retainRequestEvidence(job, deps);
    const markIfPending = (completionDelivery) =>
      patchJob(id, { completionDelivery }, deps, { onlyIf: (j) => j.completionDelivery === "pending" });

    if (typeof postSynthetic !== "function") return { ok: false, error: "no synthetic poster" };
    // A routine run's task posts nothing but its findings card: the routines engine decides (once, from the run's report and what it
    // already sent) whether this run has anything the chat does not know. No card → the job ends `withheld`, which every client reads as
    // "no result coming", so its card simply goes away. A refusal to decide (the store can't be read) is a failure to retry, never a post.
    let card = null;
    if (job.routine && typeof deps.routineResult === "function") {
      let verdict;
      try {
        verdict = await deps.routineResult(job);
      } catch (e) {
        if (!loggedDeliveryFailures.has(id)) {
          loggedDeliveryFailures.add(id);
          console.warn(`[delegate] deciding the findings card of ${id} failed (will retry):`, e?.message ?? e);
        }
        return { ok: false, error: String(e?.message ?? e) };
      }
      if (verdict && verdict.post !== true) {
        await markIfPending("withheld");
        return { ok: true, withheld: true };
      }
      card = verdict;
    }
    try {
      await postSynthetic(job.parentSessionID, buildResultSynthetic(job, card));
    } catch (e) {
      if (e?.status === 404) {
        if (!loggedDeliveryFailures.has(id)) {
          loggedDeliveryFailures.add(id);
          console.warn(`[delegate] parent session of ${id} is gone — result abandoned`);
        }
        await markIfPending("abandoned");
        await tellCardDelivery(job, "abandoned", deps);
        return { ok: true, abandoned: true };
      }
      if (!loggedDeliveryFailures.has(id)) {
        loggedDeliveryFailures.add(id);
        console.warn(`[delegate] result delivery for ${id} failed (will retry):`, e?.message ?? e);
      }
      return { ok: false, error: String(e?.message ?? e) };
    }
    loggedDeliveryFailures.delete(id);
    await markIfPending("delivered");
    await tellCardDelivery(job, "delivered", deps);
    return { ok: true, delivered: true };
  } finally {
    deliveringIds.delete(id);
  }
}

/** A routine run's card reached its chat (or never can): the run's "what happened next" line says so. Never throws into the delivery. */
async function tellCardDelivery(job, state, deps) {
  if (!job.routine || typeof deps.afterRoutineCard !== "function") return;
  try {
    await deps.afterRoutineCard(job, state);
  } catch (e) {
    console.warn(`[delegate] telling the routine run of ${job.id} its card was ${state} failed:`, e?.message ?? e);
  }
}

/** Retry every result still `pending` (the sweeper tick and boot). Sequential; a failure never stops the rest. */
export async function retryPendingDeliveries(deps = {}) {
  if (typeof deps.postSynthetic !== "function") return 0;
  const pending = (await peekJobs(deps)).filter((j) => isTerminal(j) && j.completionDelivery === "pending");
  for (const j of pending) {
    try {
      await deliverJobResult(j.id, deps);
    } catch (e) {
      console.warn(`[delegate] delivery retry failed for ${j.id}:`, e?.message ?? e);
    }
  }
  return pending.length;
}

// ---- completion: authoritative reads --------------------------------------

// Is the user input of THIS launch known to opencode? A continued session already holds many user
// messages, so for a continuation only the record / inbox item carrying the launch's own message id counts.
async function hasAdmissionEvidence(job, deps) {
  const child = job.childSessionID;
  const mine = job.launch?.continuation ? job.launch.messageId : null;
  if (job.launch?.continuation && !mine) return false;
  const tries = mine
    ? [
        async () => ((await deps.listInbox?.(child)) ?? []).some((i) => i?.id === mine),
        async () => ((await deps.listRawTimeline?.(child, { type: "user" })) ?? []).some((r) => r?.id === mine),
      ]
    : [
        // (a pending `move` item is Manta's own doing — a delegate child is moved into its
        // worktree before the prompt — and proves nothing about the prompt)
        async () => ((await deps.listInbox?.(child)) ?? []).filter((i) => i?.type !== "move").length > 0,
        async () => ((await deps.listRawTimeline?.(child, { type: "user" })) ?? []).length > 0,
        async () => ((await deps.listChildSessions?.(child)) ?? []).length > 0,
      ];
  for (const t of tries) {
    try {
      if (await t()) return true;
    } catch {
      /* an unreadable source proves nothing */
    }
  }
  return false;
}

// A `subagent` tool block in an assistant record that names `childId`.
function toolBlockFor(assistantRecords, childId) {
  for (const rec of assistantRecords) {
    for (const block of Array.isArray(rec?.content) ? rec.content : []) {
      if (block?.type !== "tool") continue;
      const md = block.state?.metadata;
      if ((md?.sessionID ?? md?.sessionId) === childId) return block;
    }
  }
  return null;
}

/**
 * The completion predicate's descendant part (spec B-server 3): every session
 * below the wrapper child is finished AND its completion evidence is present —
 * a FOREGROUND child by its `task` tool block being completed/error in its
 * parent's timeline, a BACKGROUND child by its result synthetic
 * (`metadata.childID`) in its parent's timeline — and every such parent's inbox
 * is empty. Returns `{complete, newestSyntheticAt}`; throws when something could
 * not be read (the caller treats that as "unknown", never "finished").
 */
// Every descendant of a session as `{ id, parent }`, breadth-first. Throws on an
// oversized tree or a failed read (callers treat that as "unknown").
async function listDescendants(rootId, deps) {
  const nodes = [];
  const seen = new Set([rootId]);
  let layer = [rootId];
  for (let depth = 0; layer.length > 0; depth++) {
    if (depth >= TREE_MAX_DEPTH) throw new Error("descendant tree too deep");
    const next = [];
    for (const parent of layer) {
      for (const kid of await deps.listChildSessions(parent)) {
        if (seen.has(kid.id)) continue;
        seen.add(kid.id);
        if (seen.size > TREE_MAX_SESSIONS) throw new Error("too many descendants");
        nodes.push({ id: kid.id, parent });
        next.push(kid.id);
      }
    }
    layer = next;
  }
  return nodes;
}

async function descendantEvidence(job, active, deps) {
  if (typeof deps.listChildSessions !== "function") return { complete: true, newestSyntheticAt: null };
  const nodes = await listDescendants(job.childSessionID, deps);
  if (nodes.length === 0) return { complete: true, newestSyntheticAt: null };
  if (nodes.some((n) => active.has(n.id))) return { complete: false, newestSyntheticAt: null };

  const synthetics = new Map();
  const assistants = new Map();
  for (const parent of new Set(nodes.map((n) => n.parent))) {
    if (((await deps.listInbox?.(parent)) ?? []).some((i) => !isKilledNotice(i))) return { complete: false, newestSyntheticAt: null };
    synthetics.set(parent, (await deps.listRawTimeline(parent, { type: "synthetic" })) ?? []);
    assistants.set(parent, (await deps.listRawTimeline(parent, { type: "assistant" })) ?? []);
  }
  let newest = null;
  for (const n of nodes) {
    const block = toolBlockFor(assistants.get(n.parent), n.id);
    const st = block?.state;
    const background = isBackgroundSubagent(st?.input, st?.metadata);
    if (block && !background) {
      if (st?.status !== "completed" && st?.status !== "error") return { complete: false, newestSyntheticAt: null };
      continue;
    }
    const syn = synthetics.get(n.parent).filter((r) => r?.metadata?.childID === n.id);
    if (syn.length === 0) return { complete: false, newestSyntheticAt: null };
    for (const r of syn) newest = Math.max(newest ?? 0, r?.time?.created ?? 0);
  }
  return { complete: true, newestSyntheticAt: newest };
}

// ---- Lost runs: opencode stopped mid-turn and will never report an outcome ----
// V2 records no outcome for a turn killed by a restart / crash and does not resume it: the
// session just leaves the active set. A run is judged lost only after the child was seen in
// that state on >= 2 checks spanning LOST_RUN_GRACE_MS, with `time.updated` unchanged, no
// active descendant and nothing pending for a person. In-memory only: a manta-server restart
// restarts the grace.
export const LOST_RUN_GRACE_MS = 90_000;
export const LOST_RUN_MESSAGE = "the run was cut off — opencode stopped before it finished";
/** The same for a run whose machine was lost: what it did last never reached the box. */
export const LOST_MACHINE_MESSAGE = "the run was cut off — the machine running it was lost. Something may already have been sent.";
export const LOST_RUN_MESSAGES = [LOST_RUN_MESSAGE, LOST_MACHINE_MESSAGE];
const LOST_RUN_MAX_RECORDS = 500;
/** Did the box cut this run off (opencode stopped before it finished, or its turn was interrupted by something that wasn't a stop or a pause)? A stop that opencode answered late (`stopTried`) is still the user's stop. */
export const cutOffEnd = (job) => job?.status === "failed" && !job.stopTried && (LOST_RUN_MESSAGES.includes(job.error) || job.error === "interrupted");
const LOST_RUN_RECORD_TTL_MS = 60 * 60_000;
const lostRuns = new Map(); // job id -> { firstSeenAt, checks, sessionUpdatedAt, updatedAt }

/** Test seam: forget every absence record. */
export function _resetLostRuns() {
  lostRuns.clear();
  settlingDeferred.clear();
}

async function anyDescendantActive(childId, active, deps) {
  if (typeof deps.listChildSessions !== "function") return false;
  return (await listDescendants(childId, deps)).some((n) => active.has(n.id));
}

async function judgeLostRun(job, session, active, deps, { confirmed }) {
  const unsettled = { settled: false, reason: "no-outcome" };
  const updatedAt = session?.time?.updated;
  if (!confirmed || !Number.isFinite(updatedAt)) return unsettled;
  const now = (deps.now ?? Date.now)();
  try {
    if (await anyDescendantActive(job.childSessionID, active, deps)) {
      lostRuns.delete(job.id);
      return unsettled;
    }
    for (const read of [deps.listPermissions, deps.listQuestions]) {
      if (typeof read !== "function") continue;
      const pending = await read(job.childSessionID);
      if (Array.isArray(pending) && pending.length > 0) return unsettled;
    }
  } catch (e) {
    console.warn(`[delegate] could not judge whether ${job.id} was cut off:`, e?.message ?? e);
    return unsettled;
  }

  for (const [id, r] of lostRuns) if (now - r.updatedAt > LOST_RUN_RECORD_TTL_MS) lostRuns.delete(id);
  while (lostRuns.size >= LOST_RUN_MAX_RECORDS) lostRuns.delete(lostRuns.keys().next().value);
  let rec = lostRuns.get(job.id);
  if (!rec || rec.sessionUpdatedAt !== updatedAt) rec = { firstSeenAt: now, checks: 0, sessionUpdatedAt: updatedAt, updatedAt: now };
  rec.checks += 1;
  rec.updatedAt = now;
  lostRuns.set(job.id, rec);
  if (rec.checks < 2 || now - rec.firstSeenAt < LOST_RUN_GRACE_MS) return { settled: false, reason: "lost-pending" };

  const res = await finishV2Job(job, "failed", LOST_RUN_MESSAGE, deps, { interrupted: true, lostRun: true });
  lostRuns.delete(job.id);
  if (res?.alreadyTerminal) return { settled: false, reason: "terminal" };
  return { settled: true, status: res?.status ?? "failed", lost: true };
}

/** A child created this close before the record's `runStartedAt` was created FOR this run. */
export const BORN_SLACK_MS = 60_000;
const BACKGROUND_ERROR_MAX_CHARS = 500;
const BACKGROUND_RESULT_MAX_CHARS = 2_000;

/**
 * Did opencode run this child exactly once so far? The child's OWN raw timeline answers, not Manta's records (an
 * inline `task` run leaves no job record): at most one `idle` record (one execution ended) and no `user` input at or
 * after that first end (a resume). Unreadable or unprovable ⇒ false.
 */
async function singleExecutionProven(childSessionID, deps) {
  if (typeof deps.listRawTimeline !== "function") return false;
  try {
    const rows = await deps.listRawTimeline(childSessionID);
    if (!Array.isArray(rows)) return false;
    const idles = rows.filter((r) => r?.type === "idle");
    if (idles.length > 1) return false;
    if (idles.length === 0) return true;
    const endedAt = idles[0]?.time?.created;
    if (!Number.isFinite(endedAt)) return false;
    return !rows.some((r) => r?.type === "user" && !(Number.isFinite(r?.time?.created) && r.time.created < endedAt));
  } catch {
    return false;
  }
}

/**
 * The instant the run this opencode-owned record describes began. Manta first sees a run some time after it
 * started, so a child created for it (within BORN_SLACK_MS of that sighting) began at its own creation — an
 * outcome from before the sighting is then still THIS run's. That holds only for a PROVABLE first run: attempt 1,
 * continuing nothing, no other record of the child in the store, AND opencode's own timeline of the child showing
 * a single execution (a session resumed from an inline `task` run has no record at all, yet its earlier outcome must
 * never finish the new run). Anything unprovable keeps the sighting time.
 */
async function effectiveRunStart(job, session, manta, deps) {
  if (manta || job.runStartedAt == null) return job.runStartedAt ?? null;
  const created = session?.time?.created;
  if (!(Number.isFinite(created) && created >= job.runStartedAt - BORN_SLACK_MS)) return job.runStartedAt;
  if ((job.attempt ?? 1) !== 1 || job.continues != null) return job.runStartedAt;
  try {
    const records = (await (deps.load ?? loadJobs)()) ?? [];
    if (records.some((j) => j.childSessionID === job.childSessionID && j.id !== job.id)) return job.runStartedAt;
  } catch {
    return job.runStartedAt;
  }
  if (!(await singleExecutionProven(job.childSessionID, deps))) return job.runStartedAt;
  return Math.min(job.runStartedAt, created);
}

/** The text opencode posted to the parent for this child's run (the newest synthetic since `sinceMs`), or null. */
async function readParentResultText(job, deps, { sinceMs = null } = {}) {
  const parent = job.sessionParentID ?? job.parentSessionID;
  if (!parent || !job.childSessionID || typeof deps.listRawTimeline !== "function") return null;
  try {
    let best = null;
    for (const r of (await deps.listRawTimeline(parent, { type: "synthetic" })) ?? []) {
      if (r?.metadata?.childID !== job.childSessionID) continue;
      const created = r?.time?.created ?? 0;
      if (sinceMs != null && created < sinceMs) continue;
      if (!best || created >= (best.time?.created ?? 0)) best = r;
    }
    if (!best) return null;
    const text = backgroundResultText(best.text, {
      childID: job.childSessionID,
      state: typeof best.metadata.state === "string" ? best.metadata.state : undefined,
      description: typeof best.description === "string" ? best.description : undefined,
    }).trim();
    return text || null;
  } catch (e) {
    console.warn(`[delegate] could not read the result opencode posted for ${job.id}:`, e?.message ?? e);
    return null;
  }
}

// opencode posts a background result to the session that launched it; when that session has since been handed
// off — or its handoff is in flight (fenced) — the result belongs to its live successor. The handoff engine decides which
// of live / fenced / replaced the parent is (and answers a live, unfenced one before doing any I/O), so there is no guard
// here: a guard on "already replaced" is exactly what kept a fenced parent from ever reaching it.
// Fire-and-forget: this is a reconcile, not a user action.
function relayResultFromRetiredParent(job, deps) {
  const parent = job.sessionParentID;
  if (!parent || typeof deps.relayBackgroundResult !== "function") return;
  try {
    Promise.resolve(deps.relayBackgroundResult({ sessionId: parent, childSessionId: job.childSessionID })).catch((e) =>
      console.warn(`[delegate] relaying the result of ${job.id} off a retired session failed:`, e?.message ?? e));
  } catch (e) {
    console.warn(`[delegate] relaying the result of ${job.id} off a retired session failed:`, e?.message ?? e);
  }
}

/**
 * Decide, from authoritative reads only, what state a V2 job is in — the ONE
 * evaluator behind the live pump, reconnect, boot and the sweeper. Never guesses:
 * anything unreadable or inconclusive leaves the record exactly as it is.
 *
 *  • `GET /api/session/active` — is the child running?
 *  • `GET /api/session/{child}` — `outcome` and `time.idle`.
 *  • the job's persisted `launchState` / `submittedAt`.
 *
 * For a `completionOwner:"manta"` job the run is finished only when the whole
 * tree is (descendantEvidence) AND the child's latest outcome came after the
 * newest descendant result — a wrapper that backgrounded itself replies to that
 * result in a turn of its own. `hint` is the raw outcome the pump just saw.
 */
export async function settleV2Job(job, deps = {}, opts = {}) {
  // (the stall rule must not fail a job whose end is being settled: see judgeLiveness)
  settling.set(job.id, (settling.get(job.id) ?? 0) + 1);
  try {
    return await settleV2JobInner(job, deps, opts);
  } finally {
    const left = (settling.get(job.id) ?? 1) - 1;
    if (left > 0) settling.set(job.id, left);
    else settling.delete(job.id);
  }
}

// Jobs a settle is reading right now (job id -> how many).
const settling = new Map();

/**
 * A job known to have ended well whose result could not be read: remember it ON THE RECORD (persisted, so a restart keeps it), so no inconclusive
 * read can make the stall rule fail it later (judgeLiveness); log how long it has been held, and warn once past RESULT_UNREAD_WARN_MS.
 */
async function noteResultUnread(job, deps) {
  const nowMs = (deps.now ?? (() => Date.now()))();
  try {
    let live = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === job.id);
    if (!live || live.status !== "running") return;
    if (live.resultUnreadSince == null) live = (await patchJob(job.id, { resultUnreadSince: nowMs }, deps, { onlyIf: (j) => j.status === "running" && j.resultUnreadSince == null })) ?? live;
    const held = Math.max(0, nowMs - (live.resultUnreadSince ?? nowMs));
    console.warn(`[delegate] ${job.id} finished well but its result is still unread (held ${formatDuration(held)}); re-reading it`);
    if (held > RESULT_UNREAD_WARN_MS && !live.resultUnreadWarned) {
      await patchJob(job.id, { resultUnreadWarned: true }, deps, { onlyIf: (j) => j.status === "running" });
      console.warn(`[delegate] WARNING ${job.id} has held its slot for ${formatDuration(held)}: its transcript keeps timing out. Only a read that works, or its time limit, will end it.`);
    }
  } catch (e) {
    console.warn(`[delegate] noting the unread result of ${job.id} failed:`, e?.message ?? e);
  }
}

/** The job is running again (its child is busy): it no longer holds a finished result, so the marker goes. */
async function clearResultUnread(job, deps) {
  if (job.resultUnreadSince == null) return;
  await patchJob(job.id, { resultUnreadSince: null, resultUnreadWarned: null }, deps, { onlyIf: (j) => j.status === "running" && j.resultUnreadSince != null });
}

async function settleV2JobInner(job, deps, { hint, settledBy = null, detachTail = false } = {}) {
  deps = limitReads(deps);
  const { listActiveIds, readSession } = deps;
  if (typeof listActiveIds !== "function" || typeof readSession !== "function") return { settled: false, reason: "no-readers" };
  if (isTerminal(job)) return { settled: false, reason: "terminal" };
  // never settled, stalled or judged lost here: only its result ends a task on a machine, and one still asking for a machine has no run
  if (onMachine(job) || job.launchState === "placing" || job.launchState === "box-fallback") return { settled: false, reason: "machine" };
  // Auto-handoff (§6.3): the job's turn end is its completion signal, but a `send`
  // handoff registered on its own session means the work continues in a successor.
  // Defer; the handoff commit re-points the job, a failure re-runs this settlement.
  if (deps.deferSettlement?.(job.childSessionID)) return { settled: false, reason: "handoff-pending" };
  // A paused job's last child ended `interrupted` — that is WHY it is paused. Only a
  // running job has a run to settle.
  if (job.status !== "running") return { settled: false, reason: "not-running" };
  let active;
  try {
    active = new Set(await listActiveIds());
  } catch {
    return { settled: false, reason: "unknown" };
  }
  let rs;
  try {
    rs = await readSession(job.childSessionID);
  } catch {
    rs = { state: "unknown" };
  }
  if (rs.state === "unknown") return { settled: false, reason: "unknown" };
  const manta = completionOwnerOf(job) === "manta";
  // Only a launch that was already confirmed running on entry can be judged lost.
  const confirmed = job.launchState === "running";

  if (rs.state === "missing") {
    // A child that was never confirmed to exist (create lost / never sent) stays
    // as it is; one that DID exist and is gone was deleted.
    if (job.launchState === "creating" || (manta && job.submittedAt == null)) return { settled: false, reason: "unsent" };
    await finishV2Job(job, "failed", "the session no longer exists", deps);
    return { settled: true, status: "failed" };
  }

  // A job Manta starts has no run to settle until its opening input was submitted:
  // whatever execution the child showed before that (V2 runs one just to apply the
  // move into the worktree) is not the job finishing.
  if (manta && job.submittedAt == null) return { settled: false, reason: "unsent" };

  const session = rs.session ?? {};
  let outcome = session.outcome ?? hint?.outcome ?? null;
  const idleAt = session.time?.idle ?? hint?.at ?? null;
  // (our stop before the wake interrupts the turn it starts: with no turn since, the task's last good end still stands)
  if (manta && !job.stopRequested && !job.pauseRequested && wakeUnanswered(job.commandWait, idleAt)) outcome = "succeeded";
  // Which run does this outcome belong to? A Manta job: one at/after its submission. A session
  // opencode runs: one at/after the moment THIS run was first seen — a resumed session's
  // previous outcome must not finish its new record.
  const runStart = await effectiveRunStart(job, session, manta, deps);
  const fresh =
    !manta && runStart != null
      ? idleAt != null && idleAt >= runStart
      : job.submittedAt == null || (idleAt != null && idleAt >= job.submittedAt);

  if (job.launchState === "uncertain") {
    // A continuation's session is busy / has outcomes of its own: only the launch's own message id proves it was admitted.
    const evidence = job.launch?.continuation
      ? await hasAdmissionEvidence(job, deps)
      : active.has(job.childSessionID) || (outcome && fresh) || (await hasAdmissionEvidence(job, deps));
    if (!evidence) return { settled: false, reason: "uncertain" };
    job = (await patchJob(job.id, { launchState: "running" }, deps, { onlyIf: (j) => !isTerminal(j) })) ?? job;
    await dropResumeRestore(job, deps);
  }
  if (active.has(job.childSessionID)) {
    lostRuns.delete(job.id);
    await clearResultUnread(job, deps);
    if (job.commandWait && !job.commandWait.wake) { // (the box's own wake is kept: there is no second one)
      deps.liveness?.progressed(job.id); // woken: its 15 minutes without progress start now
      await noteMovedOn(job, job.commandWait.idleSince, deps);
    }
    return { settled: false, reason: "active" };
  }
  // idle again on a turn end another turn already followed: that turn was cut (and resumes as any cut run does)
  if (!outcome || !fresh || (manta && idleAt != null && job.movedOnFrom === idleAt)) return judgeLostRun(job, session, active, deps, { confirmed });
  lostRuns.delete(job.id);

  // (An interrupted run is never going to reply to a descendant's result, so the
  // descendant predicate doesn't apply to it: a pause must not wait on a subagent.)
  if (manta && outcome !== "interrupted") {
    let tree;
    try {
      tree = await descendantEvidence(job, active, deps);
    } catch (e) {
      console.warn(`[delegate] could not read the descendants of ${job.id}:`, e?.message ?? e);
      return { settled: false, reason: "unknown" };
    }
    const replyPending = tree.newestSyntheticAt != null && !(idleAt != null && idleAt > tree.newestSyntheticAt);
    if (!tree.complete || replyPending) {
      await keepWaiting(job, deps);
      return { settled: false, reason: tree.complete ? "reply-pending" : "descendants" };
    }
  }
  let t = outcomeToTerminal(outcome, { error: hint?.error });
  if (!t) return { settled: false, reason: "no-outcome" };
  // The turn of a task whose question was captured was interrupted ON PURPOSE: that is "needs a decision" (done), not a failure.
  // A user's stop or pause still wins.
  let interrupted = outcome === "interrupted";
  if (interrupted && manta && !job.stopRequested && !job.pauseRequested && (await hasDecision(job, deps))) {
    t = { status: "done", error: null };
    interrupted = false;
  }
  // A session opencode runs reports its own result to its parent: the real error / result text lives there. Read
  // only when needed: a failed run with no raw error now, a done run only if the child yields no text of its own.
  let resultFallback = null;
  if (!manta && outcome === "failed" && !hint?.error) {
    const body = await readParentResultText(job, deps, { sinceMs: runStart });
    if (body) t.error = body.slice(0, BACKGROUND_ERROR_MAX_CHARS);
  } else if (!manta && t.status === "done") {
    resultFallback = async () => (await readParentResultText(job, deps, { sinceMs: runStart }))?.slice(0, BACKGROUND_RESULT_MAX_CHARS) ?? null;
  }
  // A delegate job has run only once the child holds the user message its opening
  // prompt became: an outcome without one belongs to something else (a move-applying
  // execution that finished late). Unreadable proves nothing, so it stays unsettled —
  // the sweep's running timeout is the backstop.
  if (job.launch && typeof deps.listRawTimeline === "function") {
    let sawInput = false;
    try {
      const users = (await deps.listRawTimeline(job.childSessionID, { type: "user" })) ?? [];
      sawInput = job.launch.continuation ? users.some((r) => r?.id === job.launch.messageId) : users.length > 0;
    } catch {
      sawInput = false;
    }
    if (!sawInput) return { settled: false, reason: "no-input" };
  }
  // A fresh outcome proves the run happened, whatever the launch bookkeeping
  // says (it can finish before the send's own response is recorded).
  if (job.launchState !== "running") {
    job = (await patchJob(job.id, { launchState: "running" }, deps, { onlyIf: (j) => !isTerminal(j) })) ?? job;
  }
  // Its commands: not done while they run, for up to an hour from the end of this turn. (A turn that ended on a question the old way ends now.)
  let waited = null;
  if (manta && outcome === "succeeded" && !(await hasDecision(job, deps))) {
    const held = await holdForCommands(job, idleAt, deps);
    if (held.hold || (held.atHour && (await busyAtTheHour(job, idleAt, deps)))) return { settled: false, reason: "waiting" };
    waited = held.owed;
  }
  // the last turn of a task woken at its hour failed: the failure still says what the hour stopped, and carries the task's report
  if (manta && t.status === "failed" && !interrupted && job.commandWait?.wake) waited = { why: "wait", commands: job.commandWait.wake.commands };
  // A specialist's round that finished well may hold an answer to its own question (steered in, or waiting for the round to end): the gate runs
  // BEFORE the terminal write so that write can say `deferred` (spec §4.3).
  if (manta && t.status === "done" && !interrupted) await runEndingGate(job, deps);
  const finished = await finishV2Job(job, t.status, t.error, deps, { interrupted, resultFallback, settledBy, idleAt, detachTail, waited });
  if (finished?.skipped === "result-unread") {
    await noteResultUnread(job, deps);
    return { settled: false, reason: "result-unread" };
  }
  if (!manta) relayResultFromRetiredParent(job, deps);
  return { settled: true, status: t.status };
}

/** Does the LIVE record hold a captured decision (the snapshot a caller settles from may predate it)? */
async function hasDecision(job, deps) {
  if (job.decision) return true;
  try {
    const live = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === job.id);
    return !!live?.decision && !live.stopRequested && !live.pauseRequested;
  } catch {
    return false;
  }
}

const resuming = new Set();
// Jobs this process is launching right now (between registration and the send):
// a reconcile must leave them alone, and any other record still mid-launch was
// interrupted (a restart) and is therefore uncertain.
const inLaunch = new Set();

/**
 * A wrapped run whose command was NEVER sent (the create response was lost, or
 * the process died before the send) and whose child now provably exists:
 * finish the launch — window, then the one send. Claimed under the lock so two
 * triggers can't both send. Nothing was ever submitted, so this cannot double-run.
 */
async function resumeUnsentLaunch(job, deps) {
  if (resuming.has(job.id)) return;
  resuming.add(job.id);
  try {
    const { listProjects, newWindow, stampOwner } = deps;
    let current = job;
    // A delegate job's child is moved into its worktree before anything else; the
    // move is re-issued only when neither the session nor its inbox shows it.
    if (current.launch) {
      const moved = await ensureMoved(current, deps);
      if (!moved.ok) {
        if (moved.definite) await abandonLaunch(current, `could not move the session into its worktree: ${moved.error}`, deps, { reconciled: true });
        return;
      }
    }
    if (current.windowIndex == null) {
      const projects = typeof listProjects === "function" ? await listProjects() : [];
      // A restart between the window's creation and the patch recording its index
      // leaves a live window stamped with this child but a null index: reuse it.
      let existing = null;
      for (const p of Array.isArray(projects) ? projects : []) {
        const win = (p.windows || []).find((w) => w.opencodeSessionId === current.childSessionID);
        if (win) {
          existing = { tmuxSession: p.tmuxSession, windowIndex: win.index };
          break;
        }
      }
      if (existing) {
        current = (await patchJob(current.id, existing, deps)) ?? current;
      } else {
        const owner = current.tmuxSession ? { tmuxSession: current.tmuxSession } : resolveOwner(projects, current.parentSessionID);
        if (!owner) return;
        const created = await newWindow({
          sessionName: owner.tmuxSession,
          windowName: current.launch ? current.name : windowNameFor(current.name),
          cwd: current.executionDirectory ?? current.parentDirectory,
          chatMode: true,
          existingSessionId: current.childSessionID,
          ...(current.worktree ? { worktreePath: current.worktree } : {}),
          oc: deps.oc,
        });
        if (stampOwner) {
          try {
            await stampOwner(owner.tmuxSession, created.windowIndex, "job");
          } catch {
            /* advisory */
          }
        }
        current = (await patchJob(current.id, { tmuxSession: owner.tmuxSession, windowIndex: created.windowIndex ?? null }, deps)) ?? current;
      }
    }
    const claimed = await patchJob(
      current.id,
      () => ({ launchState: "submitting", submittedAt: (deps.now ?? Date.now)() }),
      deps,
      { onlyIf: (j) => j.status === "running" && j.submittedAt == null },
    );
    if (!claimed) return;
    await submitCommand(claimed, deps, { reconciled: true });
  } catch (e) {
    console.warn(`[delegate] resuming the launch of ${job.id} failed:`, e?.message ?? e);
  } finally {
    resuming.delete(job.id);
  }
}

async function settlePool(items, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(SETTLE_CONCURRENCY, queue.length) }, async () => {
    while (queue.length > 0) await fn(queue.shift());
  }));
}

/**
 * A request-bound launch writes its reservation record, and the job's own record replaces it, all under the jobs lock and before any
 * child session is created. So a reservation seen under the lock belongs to no launch: the process died (or the removal failed) before
 * the job was bound, and it never had a session. It is taken back — it counts toward the running-jobs cap and is polled for a session
 * that doesn't exist — and the request is told its launch never started. Idempotent.
 */
export async function settleLeftoverReservation(job, deps) {
  const { load = loadJobs, save = saveJobs, publish } = deps;
  const taken = await jobsLock.runExclusive(async () => {
    const jobs = await load();
    const live = jobs.find((j) => j.id === job.id);
    if (!live || live.launchState !== "request-reserved" || live.status !== "running") return false;
    // (the request first: a failure leaves the record, and the next pass settles both)
    if (live.requestTracking?.operationId) {
      if (!deps.requestDelivery) return false;
      try {
        deps.requestDelivery.abandonReservation(live.requestTracking.operationId, "The task's launch was never completed; nothing was started");
      } catch (e) {
        if (e?.code !== "not_found") throw e; // an operation the request store no longer has has nothing to settle
      }
    }
    await save(jobs.filter((j) => j.id !== job.id));
    return true;
  });
  if (taken) publish?.({ kind: "delegate.updated", payload: { id: job.id, status: "deleted" } });
}

// ---- an unconfirmed launch is settled, never left "unknown" -----------------------------------------------------------------------
// A launch whose create or opening prompt got no answer is kept `uncertain`: nothing proves the request was NOT admitted. That proof never
// arrived on its own (a lost create left the record "running" for 38 hours; an opening prompt that never landed did too), the record held one of
// the box's running slots, and the caller, told "unconfirmed", started the same work again. So the sweep decides:
//  • the session was never created (a clean 404)         → the create alone is sent again (same id, so one session) until RESEND_UNTIL,
//      with no grace; then, or on a definite refusal, the launch is released;
//  • after a short grace, the opening prompt is absent (clean reads, in the order inbox → user messages → active set, and the session itself readable):
//      within RESEND_UNTIL the SAME prompt is sent again under its own message id (opencode admits an id once), so the work starts as the
//      caller intended; later than that it is too late to start it unasked, and the launch is released.
// RELEASING ITSELF DELETES NOTHING: it ends the record (failed, `launchState: "never_started"`) and gives back the running slot, the "running"
// rows and the request operation (never_started, retryable by its id). The session is never removed. Its window and clean worktree go like any
// ended task's once the session is proven absent or idle (`reclaimEndedTasks`). An unreadable source proves nothing: nothing here acts on a read that failed.
export const UNCERTAIN_GRACE_MS = 3 * 60_000;
export const UNCERTAIN_RESEND_UNTIL_MS = 30 * 60_000;
const UNCERTAIN_RESENDS_MAX = 4; // per process: a restart inside the window starts the count again (the same message id bounds what that costs)
const uncertainResends = new Map(); // job id → re-sends tried by this process

const isFirstLaunch = (j, states = ["uncertain"]) => !!j?.launch && !j.launch.continuation && !j.launch.restore && completionOwnerOf(j) === "manta" && j.status === "running" && states.includes(j.launchState);
const clockOf = (deps) => (deps.now ?? (() => Date.now()))();
const graceOf = (deps) => deps.uncertainGraceMs ?? UNCERTAIN_GRACE_MS;
const launchTooOld = (job, deps) => clockOf(deps) - (job.createdAt ?? clockOf(deps)) >= (deps.uncertainResendUntilMs ?? UNCERTAIN_RESEND_UNTIL_MS);

/**
 * The child holds no user message and no inbox item beyond Manta's own move, is not running, and can itself be read — each read succeeded.
 * Read in the order an admitted prompt travels in reverse (inbox, then the timeline it moves to, then the active set) so one that moves
 * between two reads is seen by the later one.
 */
async function launchProvenUnadmitted(job, deps) {
  if (["listInbox", "listRawTimeline", "listActiveIds", "readSession"].some((k) => typeof deps[k] !== "function")) return false;
  try {
    const child = job.childSessionID;
    const inbox = await deps.listInbox(child);
    const users = await deps.listRawTimeline(child, { type: "user" });
    const active = await deps.listActiveIds();
    const rs = await deps.readSession(child);
    if (!Array.isArray(inbox) || !Array.isArray(users) || !Array.isArray(active) || rs?.state !== "found") return false;
    return inbox.every((i) => i?.type === "move") && users.length === 0 && !active.includes(child);
  } catch {
    return false; // an unreadable source proves nothing
  }
}

async function liveRecord(id, deps) {
  return ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === id) ?? null;
}

/**
 * Give back what an unconfirmed launch holds, keeping the session, window and worktree and a record that points at them. It ends like any
 * failed task: the chat that asked gets its one result (a tracker task stays silent: the tracker starts it again itself).
 */
async function releaseLaunch(job, reason, deps) {
  const operationId = job.requestTracking?.operationId;
  const message = `${reason}; nothing was started. ${operationId ? `Retry it by its operation id (${operationId})` : "Start it again if it is still needed"}`;
  const released = await patchJob(
    job.id,
    (live) => ({ status: "failed", launchState: "never_started", error: message, endReason: "never-started", finishedAt: clockOf(deps), completionDelivery: trackerRefOf(live) ? "not-needed" : resultDeliveryFor(live, true), cleanedUp: false, cleanupReason: "kept" }),
    deps,
    { onlyIf: (j) => isFirstLaunch(j, ["uncertain", "submitting"]) && j.submittedAt === job.submittedAt }, // the LIVE record, atomically with the write (`submitting`: a reconcile that claimed the send and was refused before it went out)
  );
  if (!released) return false;
  abandonRequestOf(released, message, deps); // first: the request must say the result tells the chat before anything else settles it
  await unlockRunWorktree(released, deps); // its worktree is kept, but nothing runs in it
  deps.liveness?.drop(job.id);
  await notifyJobEnded(released, deps);
  if (released.completionDelivery === "pending") await deliverJobResult(released.id, deps);
  return true;
}

/**
 * A launch whose session was never created: the create alone is sent again, at every pass, while the launch is younger than the re-send
 * window. The pass after the one that made the session finds it and finishes the launch (`resumeUnsentLaunch`). A definite refusal, or
 * the window passed, releases it.
 */
async function settleNeverCreated(job, deps) {
  if (inLaunch.has(job.id) || resuming.has(job.id)) return;
  resuming.add(job.id); // two passes must not both send it
  try {
    const live = await liveRecord(job.id, deps);
    if (!live || !isFirstLaunch(live) || live.submittedAt != null) return;
    const rs = await deps.readSession(live.childSessionID);
    if (rs?.state !== "missing") return; // found: the recovery finishes it; anything else proves nothing
    if (launchTooOld(live, deps)) {
      console.warn(`[delegate] ${live.id}: its session was never created; the launch is released as never started (nothing was deleted)`);
      await releaseLaunch(live, "The task's session was never created", deps);
      return;
    }
    if (typeof deps.createChildSession !== "function") return;
    try {
      await deps.notesTrial?.roundStarted(live);
      await createChildOf({ ...childSessionInput(live), signal: AbortSignal.timeout(READ_LIMIT_MS) }, folderWantedBy(live), deps); // a hung create must not stall the pass
    } catch (e) {
      if (isDefiniteRefusal(e)) await releaseLaunch(live, `The task's session was refused when it was asked for again (${String(e?.message ?? e)})`, deps);
      else logLostCreate(live, e);
      return;
    }
    // stopped while the create was in flight: the session just made goes, and nothing starts
    if (!(await launchStillWanted(live, deps))) await dropHaltedLaunch(live, deps);
  } finally {
    resuming.delete(job.id);
  }
}

async function settleUnadmitted(job, deps) {
  if (!job.submittedAt || clockOf(deps) - job.submittedAt < graceOf(deps) || inLaunch.has(job.id) || resuming.has(job.id)) return;
  resuming.add(job.id);
  try {
    const live = await liveRecord(job.id, deps);
    if (!live || !isFirstLaunch(live) || live.submittedAt == null || !(await launchProvenUnadmitted(live, deps))) return;
    // (the record may move while the reads run: the release re-checks the LIVE record atomically with its write, and a re-send of the same id is idempotent)
    if (clockOf(deps) - live.submittedAt <= (deps.uncertainResendUntilMs ?? UNCERTAIN_RESEND_UNTIL_MS)) {
      const tries = (uncertainResends.get(live.id) ?? 0) + 1;
      if (tries > UNCERTAIN_RESENDS_MAX) return;
      uncertainResends.set(live.id, tries);
      // (a refusal of the re-send releases the launch inside submitCommand; an unknown answer stays unconfirmed for the next check)
      // (notes that couldn't be checked sent nothing: that pass is not one of the few re-sends)
      if ((await submitCommand(live, deps, { resend: true }))?.unchecked) uncertainResends.set(live.id, tries - 1);
      return;
    }
    console.warn(`[delegate] ${live.id}: the opening prompt never reached its session; the launch is released as never started (nothing was deleted)`);
    await releaseLaunch(live, "The task's opening prompt never reached it", deps);
  } finally {
    resuming.delete(job.id);
  }
}

/**
 * Boot and every settle pass: make the worktree locks match the registry (see "The lock a running job's worktree carries").
 *   - a running (launched) job's worktree that is on disk and not locked gets Manta's lock (a lock that failed to be taken, a record from before locks);
 *   - a RUNNING job's worktree that is gone from disk (something removed it behind the run's back) is put back from the job's branch,
 *     locked, and the job says so (`restoreRemovedWorktree`); one whose disk may only be unmounted is left alone (`restoreWorktree`);
 *   - a worktree that carries Manta's lock but belongs to no running job (a crash between the end and the unlock) is unlocked.
 * One `git worktree list` per repository. Never throws: one repository's trouble is logged and the pass goes on. A repository folder that is
 * verifiably gone (`folderIsGone`) is not asked (the command could never succeed) and is reported once per process, not every pass.
 */
export async function reconcileWorktreeLocks(deps = {}) {
  if (typeof deps.gitRun !== "function") return;
  let jobs;
  try {
    jobs = ((await peekJobs(deps)) ?? []).filter((j) => lockable(j, deps));
  } catch (e) {
    console.warn("[delegate] reading the jobs to check their worktree locks failed:", e?.message ?? e);
    return;
  }
  // (a run still being launched or recovered is locked, or restored locked, by that path itself: only a launched run is checked here)
  const running = jobs.filter((j) => j.status === "running" && j.launchState === "running" && !inLaunch.has(j.id) && !resuming.has(j.id));
  const held = new Set(jobs.filter((j) => j.status === "running").map((j) => canonicalPath(j.worktree)));
  // an ended run's worktree that is still on disk (kept) may still carry a stale lock; one whose cleanup ran is gone
  const ended = jobs.filter((j) => !["running", "queued"].includes(j.status) && j.cleanedUp !== true && !held.has(canonicalPath(j.worktree)));
  const locksOf = new Map(); // repository directory → { locks } | { error }
  const locksIn = async (dir) => {
    if (!locksOf.has(dir)) {
      if (await folderIsGone(dir, deps)) {
        warnOnce(`worktree-locks-gone:${dir}`, `[delegate] ${dir} no longer exists: the worktree locks of its tasks can't be checked`);
        locksOf.set(dir, {});
        return null;
      }
      try {
        locksOf.set(dir, { locks: parseWorktreeLocks((await deps.gitRun(["-C", dir, "worktree", "list", "--porcelain"]))?.stdout) });
      } catch (e) {
        console.warn(`[delegate] listing the worktrees of ${dir} to check their locks failed:`, e?.message ?? e);
        locksOf.set(dir, { error: e });
      }
    }
    return locksOf.get(dir).locks ?? null;
  };
  for (const job of running) {
    const locks = await locksIn(job.parentDirectory);
    if (!locks) continue;
    if (!(await pathExistsVia(deps, job.worktree))) {
      await restoreRemovedWorktree(job, deps);
    } else if (!locks.has(canonicalPath(job.worktree))) {
      await lockRunWorktree(job, deps);
    }
  }
  const seen = new Set();
  for (const job of ended) {
    const key = canonicalPath(job.worktree);
    if (seen.has(key)) continue;
    seen.add(key);
    const locks = await locksIn(job.parentDirectory);
    if (!locks || jobLockJobId(locks.get(key)) === null) continue;
    console.warn(`[delegate] the worktree ${job.worktree} still carried Manta's lock for ${job.id}, which is not running: lifting it`);
    await unlockRunWorktree(job, deps);
  }
}

/**
 * A running job's worktree directory is gone — something removed it (a cleanup, a person, a script) while the run was in progress. Put it back
 * from the job's branch (locked, so the next cleanup meets the lock), and say so where the job is read: a milestone on the job (it is in the job's
 * progress and in its result) and one log line naming the path and the job. Only what was committed on the branch comes back: changes that
 * were not committed went with the directory, and the milestone says so. If the branch cannot be put back the failure is recorded once on the job.
 * A worktree whose disk may not be mounted is noted once and looked at again every pass.
 */
async function restoreRemovedWorktree(job, deps) {
  if (job.worktreeRestoreFailed) return; // already told; the record says why
  const { load = loadJobs } = deps;
  await withSessionResources(job.childSessionID, async () => {
    const live = ((await load()) ?? []).find((j) => j.id === job.id);
    if (!live || live.status !== "running" || live.worktreeRestoreFailed || !live.worktree || (await pathExistsVia(deps, live.worktree))) return;
    const at = (deps.now ?? (() => Date.now()))();
    const restored = await restoreWorktree(live, deps);
    if (restored.unmounted) {
      // not a failed restore: the folder is back as soon as the disk is, so nothing is recorded that would stop a later pass
      if (live.worktreeUnavailableNotedAt) return;
      console.warn(`[delegate] running job ${live.id}: ${restored.error}`);
      const note = `Worktree not recreated, its disk may not be mounted: ${live.worktree}`;
      const noted = await patchJob(live.id, (j) => ({ worktreeUnavailableNotedAt: at, jobProgress: addMilestone(withLivenessDefaults(j).jobProgress, note, at) }), deps, { onlyIf: (j) => j.status === "running" });
      if (noted) deps.jobViews?.notify(noted.id);
      return;
    }
    if (!restored.ok) {
      const why = restored.error;
      console.warn(`[delegate] the worktree ${live.worktree} of running job ${live.id} is missing and could not be restored: ${why}`);
      // a milestone is cut at 160 characters: no path, and git's `fatal:` line ahead of its progress output, so the reason survives
      const fatal = why.indexOf("fatal: ");
      const note = `Worktree is missing and could not be put back: ${fatal < 0 ? why : why.slice(fatal)}`;
      await patchJob(live.id, (j) => ({ worktreeRestoreFailed: why, jobProgress: addMilestone(withLivenessDefaults(j).jobProgress, note, at) }), deps, { onlyIf: (j) => j.status === "running" });
      return;
    }
    console.warn(`[delegate] the worktree ${live.worktree} of running job ${live.id} was removed while it ran; restored from branch ${live.branch}`);
    const from = restored.recreatedAt ? `${live.branch}, remade at ${restored.recreatedAt.slice(0, 9)}` : live.branch;
    // a milestone is cut at 160 characters: the lost work first and the path last, so only the path can be cut
    const lost = restored.kept === "applied" ? "Put back with its saved work." : restored.kept === "moved" ? `Uncommitted work not reapplied, see ${restored.keptRef}.` : "Uncommitted work is gone.";
    const note = `${lost} Worktree removed mid-run, put back from ${from}: ${live.worktree}`;
    const next = await patchJob(
      live.id,
      (j) => ({ worktreeRestoredAt: [...(Array.isArray(j.worktreeRestoredAt) ? j.worktreeRestoredAt : []), at], jobProgress: addMilestone(withLivenessDefaults(j).jobProgress, note, at) }),
      deps,
      { onlyIf: (j) => j.status === "running" },
    );
    if (next) deps.jobViews?.notify(next.id);
  });
}

/**
 * Re-check every unfinished job (boot, reconnect, each sweep).
 * At most SETTLE_CONCURRENCY jobs at a time: a box with a handful of background rows must not fan out reads, but the jobs behind a few
 * hung reads (15 s each) are not made to wait for them one after another either.
 */
export async function reconcileV2Jobs(deps = {}) {
  deps = limitReads(deps);
  // A pre-C2 record is settled before anything reads the store as V2 (the boot call
  // and the sweeper's first tick can overlap; whichever comes first does it, once).
  await reconcileJobsOnBoot(deps);
  await reconcileWorktreeLocks(deps);
  if (typeof deps.listActiveIds !== "function") return 0;
  const cleaning = reclaimEndedTasks(deps);
  if (!deps.detachCleanup) await cleaning; // (the settle pass never waits for a big folder to be deleted: slots are released first)
  // (a paused job has no run to re-check: it is parked until someone resumes it)
  await dropStoppedPlacements(deps);
  // the local worker's switch and health are looked at here too; not waited for
  void deps.local?.sweep().catch((e) => console.warn("[delegate] the local worker's check failed:", e?.message ?? e));
  const targets = (await peekJobs(deps)).filter((j) => j.status === "running" && j.childSessionID);
  await settlePool(targets, async ({ id }) => {
    let job;
    try {
      // as it is now: the pass can reach a task long after it read the list, and a launch may have finished since
      job = (await peekJobs(deps)).find((j) => j.id === id && j.status === "running" && j.childSessionID);
      if (!job) return;
      if (job.launchState === "request-reserved") {
        await settleLeftoverReservation(job, deps);
        return;
      }
      if (inLaunch.has(job.id) || resuming.has(job.id)) return;
      if (job.launchState === "placing" || job.launchState === "box-fallback") {
        await recoverPlacement(job, deps);
        return;
      }
      // a waiting follow-up cut off while it was looking for a machine, before it had one: back in line (the box has no slot for it)
      if (job.noSlot && job.launch?.continuation && !onMachine(job)) {
        await requeueRound(job.id, deps);
        return;
      }
      // cut off while it was being handed to the local worker: it has it, or it is taken back
      if (job.place?.local && job.launchState !== "running" && deps.local) {
        if (await deps.local.settle(job)) await patchJob(job.id, { launchState: "running" }, deps, { onlyIf: (j) => !isTerminal(j) });
        else await patchJob(job.id, { place: undefined }, deps);
        return;
      }
      // its run was given up, so no result will come
      if (onMachine(job) && job.launchState === "never_started") {
        await finishV2Job(job, job.stopRequested ? "stopped" : "failed", job.stopRequested ? "stopped by user" : LOST_RUN_MESSAGE, deps, { settledBy: "sweep", detachTail: true });
        return;
      }
      // a launched task on a machine is left to its result; a round that was never sent is sent again (the same key: no second run)
      if (onMachine(job)) {
        if (job.launchState === "creating" && deps.remote) await startRemoteRound(job, deps, { reconciled: true });
        return;
      }
      // A record still mid-launch that no launch in THIS process owns was cut off
      // (a restart): what happened to its requests is unknown, so say so.
      if (job.launchState === "creating" || job.launchState === "submitting") {
        job = (await patchJob(job.id, { launchState: "uncertain" }, deps, { onlyIf: (j) => !isTerminal(j) && (j.launchState === "creating" || j.launchState === "submitting") })) ?? job;
      }
      // A continuation shares its session with earlier runs: it is recovered by its own
      // routine (never resumeUnsentLaunch, whose move step and abandon path delete the session).
      if (job.launch?.continuation && job.launchState !== "running") {
        await recoverContinuation(job, deps);
        return;
      }
      if (completionOwnerOf(job) === "manta" && job.submittedAt == null && (job.launchState === "creating" || job.launchState === "uncertain")) {
        const rs = await deps.readSession(job.childSessionID);
        if (rs.state === "found") await resumeUnsentLaunch(job, deps);
        // the session was never created (a lost create): the create is sent again
        else if (rs.state === "missing" && job.launchState === "uncertain") await settleNeverCreated(job, deps);
        return;
      }
      await settleV2Job(job, deps, { settledBy: "sweep", detachTail: true });
      if (job.launchState === "uncertain" && job.submittedAt != null) await settleUnadmitted(job, deps);
    } catch (e) {
      console.warn(`[delegate] reconcile of ${id} failed:`, e?.message ?? e);
    }
  });
  return targets.length;
}

// ---- startCommandJob: a Manta-wrapped background command run --------------

// tmux window names: manta's own rename rule — 1–40 chars, no ':' or control characters.
function windowNameFor(displayName) {
  const clean = String(displayName ?? "").replace(/[:\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40).trim();
  return clean || "background-command";
}

/** The row's display name: `/<name> <args>` trimmed. */
export function commandDisplayName(command, args) {
  return `/${command} ${String(args ?? "").trim()}`.trim();
}

// Undo a launch proven not admitted: the child, its window and the record.
async function rollbackLaunch(job, deps) {
  // (a continuation's session is shared with earlier runs: it has its own, session-preserving undo)
  if (job.launch?.continuation) return rollbackContinuation(job, deps);
  if (job.launch) return rollbackDelegateLaunch(job, deps);
  if (deps.deleteSession && job.childSessionID) {
    try {
      await deps.deleteSession(job.childSessionID);
    } catch (e) {
      console.warn(`[delegate] deleting the child of ${job.id} failed:`, e?.message ?? e);
    }
  }
  await closeJobWindow(job, deps);
  await removeJobRecord(job.id, deps);
}

/**
 * Send the command to the child (step c). `submittedAt` was persisted BEFORE this
 * call and is never rewritten. A definite refusal rolls the whole launch back; an
 * UNCERTAIN failure never does — no snapshot proves the request can't still be
 * admitted, so the record, child and window stay, marked `uncertain`, and the
 * sweeper keeps reconciling them.
 */
const PIN_TIMEOUT_MS = 10_000;
const NOTES_RETRY_MS = 60_000; // how long a queued record whose notes couldn't be loaded waits before the next try

// The notes lookup gets `pinTimeoutMs`, then counts as not answered.
async function withinPinTime(deps, lookup) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(lookup),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("the knowledge pin took too long")), deps.pinTimeoutMs ?? PIN_TIMEOUT_MS); // cleared below, never left running
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Asked before a launch that may wait makes anything: would the project's notes fail to load for a passing reason (too slow, an error,
 * no answer)? A permanent problem answers false: the launch goes on to the pin, which refuses it.
 */
async function notesDelayed(knowledgeProject, directory, deps) {
  if (!knowledgeProject || typeof deps.checkKnowledgeNotes !== "function") return false;
  if (!(await pathExistsVia(deps, directory))) return false; // a missing project folder has nothing to wait for
  try {
    const found = await withinPinTime(deps, () => deps.checkKnowledgeNotes({ directory }));
    if (found?.disabled === true || found?.slug) return false; // (another project's slug: the pin refuses it)
    console.warn(`[delegate] the notes of ${directory} couldn't be looked up; the task waits`);
  } catch (e) {
    if (e?.permanent) return false;
    console.warn(`[delegate] the notes of ${directory} couldn't be loaded; the task waits:`, e?.message ?? e);
  }
  return true;
}

/**
 * The knowledge pin of a launching child, AWAITED before its opening prompt (a slow pin can no longer lose the race). A job that asks
 * for a project (`knowledgeProject`, an agent's task started from its own conversation) needs the pin proven: the layer is off
 * (`{disabled:true}`: there are no notes to serve) or the stored mapping is that project's. Anything else — a throw, no answer in
 * `pinTimeoutMs`, null while the layer is on, another project's slug — throws a definite refusal (`pinRefused`), which undoes the launch.
 * Any other job keeps today's rule: a failed pin is logged and the launch goes on.
 */
async function pinKnowledgeSession(deps, job) {
  const directory = job.executionDirectory ?? job.worktree ?? job.parentDirectory;
  const required = typeof job.knowledgeProject === "string" && job.knowledgeProject !== "";
  if (typeof deps.pinKnowledgeSession !== "function" || !directory || !job.childSessionID) {
    if (required) throw pinRefusal(job, { unchecked: true });
    return;
  }
  try {
    const mapping = await withinPinTime(deps, () => deps.pinKnowledgeSession({ sessionID: job.childSessionID, directory, force: true }));
    // (no mapping at all: the layer couldn't say; another project's: proven wrong)
    if (required && !(mapping?.disabled === true || mapping?.slug === job.knowledgeProject)) throw pinRefusal(job, { unchecked: !mapping?.slug });
  } catch (e) {
    if (e?.pinRefused) throw e;
    console.warn(`[delegate] knowledge pin of ${job.childSessionID} failed:`, e?.message ?? e);
    if (required) throw pinRefusal(job, { unchecked: !e?.permanent });
  }
}

// A definite refusal (status 400 reads as one), so the existing undo takes the whole launch back; `pinRefused` makes it a removal
// even when a reconcile, not the call that started it, finished the launch. `pinUnchecked`: the notes couldn't be checked, which a
// recovery pass tries again.
function pinRefusal(job, { unchecked = false } = {}) {
  const name = job.project?.name || "the project";
  return Object.assign(new Error(`Couldn't attach ${name}'s notes to the task; nothing was sent to it`), { status: 400, pinRefused: true, pinUnchecked: unchecked });
}

async function submitCommand(job, deps, { reconciled = false, undo = {}, resend = false, mayWait = false, sentBefore = false } = {}) { // `mayWait`: the caller's launch may be kept waiting; `sentBefore`: an earlier send may have gone out
  const delegate = !!job.launch;
  const continuation = !!job.launch?.continuation;
  const run = job.commandRun ?? {};
  let handed = false; // the local worker sends the prompt
  try {
    if (delegate) {
      // Shared knowledge §3.1: the child was created under its parent and has just been moved into its
      // worktree, so only NOW does it have its real directory — pin it to that project (forced: it wins over a
      // parent-/move-sourced mapping). Awaited before the opening prompt; only a job that names its project can be refused by it.
      await pinKnowledgeSession(deps, job);
      // The pin takes a while: look again just before the send, so a task ended meanwhile gets no prompt. Under the jobs lock, which a stop
      // holds while it interrupts.
      if (!(await jobsLock.runExclusive(() => launchStillWanted(job, deps)))) return { ok: false, error: "the job was stopped before it started" };
      // A delegate job's opening prompt goes straight to the child (never through
      // promptDelivery, which swallows the failure this has to classify). The
      // persisted message id makes a retry after an unknown outcome admit once.
      // the local worker sends it, or it is taken back and sent from here under the same message id: one turn either way
      if (job.place?.local) {
        handed = !!(await deps.local?.hand(job));
        // marked running only while the worker's place is still there: one taken back since (switched off) is sent from here
        if (handed) {
          const mine = await patchJob(job.id, { launchState: "running" }, deps, { onlyIf: (j) => j.status === "running" && j.place?.local });
          if (mine) deps.liveness?.rootChanged((job = mine));
          else {
            const live = await liveRecord(job.id, deps);
            handed = !(live?.status === "running" && !live.place);
          }
        }
        if (!handed) {
          job = (await patchJob(job.id, { place: undefined }, deps)) ?? job;
          // stopped or paused while the worker was asked: nothing is sent
          const live = await liveRecord(job.id, deps);
          if (live?.status !== "running" || live.stopRequested || live.pauseRequested) return { ok: false, error: "the job was stopped before it started" };
        }
      }
      if (!handed) {
        await deps.sendChildPrompt({
          sessionId: job.childSessionID,
          text: job.launch.text,
          ...(job.launch.model ? { model: job.launch.model } : {}),
          agent: job.agent,
          messageID: job.launch.messageId,
        });
      }
    } else {
      await deps.runCommandOnChild({
        sessionId: job.childSessionID,
        command: run.command,
        arguments: run.arguments ?? "",
        model: run.model,
        agent: run.agent,
        attachments: run.attachments,
      });
    }
  } catch (e) {
    // Notes that couldn't be checked while a launch is being recovered, or one that may wait, prove nothing: nothing was sent, so it stays
    // unconfirmed and is tried again for as long as a lost create would be. (A first live call that may not wait still refuses.)
    const keep = reconciled || resend || (mayWait && (await pathExistsVia(deps, job.parentDirectory))); // (no waiting for a missing folder)
    if (e?.pinUnchecked && keep && (continuation || isFirstLaunch(job, ["submitting", "uncertain"]))) {
      console.warn(`[delegate] ${job.id}: ${String(e.message)} (couldn't check them yet)`);
      if (resend) return { ok: true, job, uncertain: true, unchecked: true };
      if (launchTooOld(job, deps)) {
        // (a round may have been reported as sent: it ends with its one result, never silently)
        if (continuation) await finishV2Job(job, "failed", `could not send: ${String(e.message)}`, deps, { resourcesHeld: true });
        else await releaseLaunch(job, "The project's notes couldn't be checked for 30 minutes", deps);
        return { ok: false, error: String(e.message) };
      }
      // (nothing ever went out: the next pass takes it up as a launch still to be finished)
      const waiting = (await patchJob(job.id, { launchState: "uncertain", ...(sentBefore ? {} : { submittedAt: null }) }, deps, { onlyIf: (j) => !isTerminal(j) })) ?? job;
      return { ok: true, job: waiting, uncertain: true };
    }
    // A re-send of the same message id answered "conflict" means opencode already holds it: that is not a refusal, and nothing is rolled back
    // on it (the next check finds the message and confirms the launch).
    if (resend && isDefiniteRefusal(e) && e?.status !== 409) {
      // a refused RE-SEND: the launch is released, never rolled back — a refusal of the retry says nothing about the first send, so the session stays
      await releaseLaunch(job, `The opening prompt was refused when it was sent again (${String(e?.message ?? e)})`, deps);
      return { ok: false, error: String(e?.message ?? e) };
    }
    if (!resend && isDefiniteRefusal(e)) {
      // A delegate whose launch was finished by a RECONCILE (not by the call that
      // started it) was reported to its caller as started: it must not vanish, so
      // it ends `failed` with its one result — unless it is a resume, which simply
      // goes back to being paused.
      if (continuation) {
        // The caller holds the session's resource lock either way. A RECONCILED refusal was
        // reported as sent: it ends `failed` with its one result. A live one is simply undone.
        // Nothing here ever deletes the session — it is shared with earlier runs.
        // (A refused knowledge pin is never reported as sent: nothing went out, so it is undone either way.)
        if (reconciled && !e?.pinRefused) await finishV2Job(job, "failed", `could not send: ${String(e?.message ?? e)}`, deps, { resourcesHeld: true });
        else await rollbackContinuation(job, deps, undo);
      } else if (reconciled && delegate && !job.launch.restore && !e?.pinRefused) {
        await finishV2Job(job, "failed", `could not start: ${String(e?.message ?? e)}`, deps);
      } else if (reconciled && delegate && !job.launch.restore) {
        // A launch a RECONCILE was finishing (a lost create that landed) and that was refused before anything was sent (its notes couldn't be
        // attached): the launch is released, never rolled back — the sweep deletes nothing — so the record, session, window and worktree stay,
        // the slot is freed and the request's operation can be retried by its id.
        await releaseLaunch(job, String(e?.message ?? e), deps);
      } else {
        // A refused opening prompt admitted nothing: once the child, window, worktree and record are all taken back, the request's
        // operation never started (see `settleRefusedLaunch`).
        settleRefusedLaunch(job, String(e?.message ?? e), await rollbackLaunch(job, deps));
      }
      return { ok: false, error: String(e?.message ?? e) };
    }
    const kept = (await patchJob(job.id, { launchState: "uncertain" }, deps, { onlyIf: (j) => !isTerminal(j) })) ?? job;
    return { ok: true, job: kept, uncertain: true };
  }
  // (a handed-over task is already marked: writing it again would undo a take-back's "unconfirmed")
  const confirmed = handed ? null : await patchJob(job.id, { launchState: "running" }, deps, { onlyIf: (j) => !isTerminal(j) && j.launchState !== "running" });
  const running = confirmed ?? job;
  // the launch is confirmed: the stall clock and the tool picture start from here
  if (confirmed) deps.liveness?.rootChanged(confirmed);
  if (delegate) await dropResumeRestore(running, deps);
  return { ok: true, job: running };
}

// ---- delegate_send: another round of one of YOUR finished jobs --------------
//
// One run = one record. A new round of a finished job is a NEW record sharing the old one's
// session (`continues` / `supersededBy`), so a late settle, delivery or cleanup of the old
// record can only ever touch the old record. The worktree travels to the successor; the
// session is never deleted. Everything from the record write through its window step (and any
// undo) runs inside `sessionResources(childSessionID)`.

// A missing worktree folder that git still has registered may only be on a disk that is not mounted: its parent folder is gone too, or it sits
// directly in MANTA_WORKTREE_ROOT, which can be there without its volume (the empty mount point). The same rule as the retention sweep's
// (worktreeGc.mjs). Recreating it there would run on without its uncommitted work and hide the real folder.
export async function volumeInDoubt(worktree, deps) {
  const parent = dirname(worktree);
  if (!(await pathExistsVia(deps, parent))) return true;
  let root;
  try {
    root = worktreeRootFromEnv(deps.env ?? process.env);
  } catch {
    return false; // a refused value: no worktree was ever made under it
  }
  return !!root && canonicalPath(parent) === canonicalPath(root);
}

// A `git worktree add` for a worktree a finished run's cleanup removed, or one removed behind a running job's back (its branch
// survives). It is for a run that starts or is in progress, so the worktree comes back LOCKED. A removed directory keeps its locked
// registration (that is what the lock is for) and git refuses to add over it: Manta's own lock is lifted and that one registration removed
// first. Never `git worktree prune` here: it forgets every worktree whose folder is missing, including ones on a volume that is not mounted.
// `unmounted: true` when the folder may still exist on a disk that is not mounted: nothing is touched.
// A failure always carries why (`restoreFailure`): callers report that, and say the branch is gone only on `branchGone`.
// A task whose work was saved (keptWork.mjs) gets it back with the folder: `kept: "applied"`, or "moved" when its branch has new commits
// since, where the saved state would undo them, so it is left on the reference (`keptRef`) for the task to apply.
async function restoreWorktree(job, deps) {
  const dir = job.parentDirectory;
  if (!dir || !job.branch || !job.worktree || typeof deps.gitRun !== "function") return { ok: false, error: "its branch or repository is not available" };
  try {
    const listed = parseWorktrees((await deps.gitRun(["-C", dir, "worktree", "list", "--porcelain"]))?.stdout ?? "");
    const target = canonicalPath(job.worktree);
    if (listed.some((w) => canonicalPath(w.path) === target) && (await volumeInDoubt(job.worktree, deps))) {
      return {
        ok: false,
        unmounted: true,
        error: `the worktree ${job.worktree} is missing and its disk may not be mounted, so it was not recreated. Mount the disk and try again. If the folder was deleted for good, run: git -C ${dir} worktree remove --force --force ${job.worktree}`,
      };
    }
    try {
      await unlockMantaWorktree(gitFor(deps), dir, job.worktree);
    } catch (e) {
      console.warn(`[delegate] reading the lock of the missing worktree of ${job.id} failed (the add below says if it matters):`, e?.message ?? e);
    }
    try {
      await deps.gitRun(["-C", dir, "worktree", "remove", job.worktree]);
    } catch {
      /* git refuses when the path isn't registered; if a registration is left in the way, the add below fails and says so */
    }
    const kept = deps.keptWork ? await deps.keptWork.find(dir, rootJobOf(job)) : null;
    if (kept) return await restoreKept(job, kept, deps);
    await addRunWorktree(job, deps, [job.worktree, job.branch]);
    return { ok: true };
  } catch (e) {
    const failure = await restoreFailure(job, e, deps);
    return failure.branchGone ? recreateBranch(job, failure, deps) : failure;
  }
}

// The folder with its saved work. A failure leaves no folder and the reference as it was, so the next try does it all again.
async function restoreKept(job, kept, deps) {
  const dir = job.parentDirectory;
  try {
    // a machine's save names whatever its agent had checked out, maybe a branch the box has checked out too: the task's own is used
    const branch = kept.machine ? job.branch : kept.branch;
    const tip = branch ? String((await deps.gitRun(["-C", dir, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`]))?.stdout ?? "").trim() : "";
    // with no branch for a machine's save, the task's own last commit starts it: the save's head may be a commit of another branch
    const start = kept.machine ? (job.endHead ?? job.baseSha) : kept.head;
    const what = !branch ? ["--detach", job.worktree, kept.head] : tip ? [job.worktree, branch] : ["-b", branch, job.worktree, start];
    await addRunWorktree(job, deps, what);
    if (branch && (tip || start) !== kept.head) return { ok: true, kept: "moved", keptRef: kept.ref };
    try {
      await deps.keptWork.apply(job.worktree, kept);
    } catch (e) {
      await deps.keptWork.remove(dir, job.worktree);
      throw e;
    }
    // (a machine's save may be the only place that has commits its agent made on another branch: it stays under its second name)
    if (kept.machine) await deps.keptWork.retire(dir, rootJobOf(job));
    else await deps.keptWork.drop(dir, kept);
    return { ok: true, kept: "applied" };
  } catch (e) {
    console.warn(`[delegate] putting the saved work of ${job.id} back failed; it stays on ${kept.ref}:`, e?.message ?? e);
    return { ok: false, error: String(e?.message ?? e) };
  }
}

// The work was saved, then removing the folder stopped part way (ignored files the box's user can't delete): what is left is no checkout of
// the task's work, so no round runs in it and the saved state stays the one a restore applies. Why the round is refused, or null.
async function halfRemovedWorktree(job, deps) {
  if (!job.worktree || !deps.keptWork) return null;
  let broken = null; // what git says, when it can't say the folder is a checkout of its own
  try {
    const top = String((await deps.gitRun(["-C", job.worktree, "rev-parse", "--show-toplevel"]))?.stdout ?? "").trim();
    if (canonicalPath(top) === canonicalPath(job.worktree)) return null;
  } catch (e) {
    broken = String(e?.message ?? e);
  }
  try {
    const kept = await deps.keptWork.find(job.parentDirectory, rootJobOf(job));
    if (!kept) return null;
    if (broken) console.warn(`[delegate] ${job.worktree} of ${job.id} is no longer a git checkout:`, broken);
    return `that job's folder ${job.worktree} is only partly there (removing it stopped part way), so nothing was started. Its unsaved work is saved at ${kept.ref} in ${job.parentDirectory}. Delete the folder (some files in it may need an administrator) and send again to get the work back.`;
  } catch (e) {
    console.warn(`[delegate] looking for the saved work of ${job.id} failed:`, e?.message ?? e);
    return `that job's folder ${job.worktree} may be only partly there and its saved work couldn't be looked up, so nothing was started: ${String(e?.message ?? e)}`;
  }
}

/** What a task is told when its folder comes back after its saved work, or lost its installed packages; null for nothing to say. */
function folderNote(job, restored) {
  if (restored?.kept === "applied") return "Note: your folder was removed after your last run and has been put back with its uncommitted work. Files git ignores (installed dependencies, build output, local settings) were not saved: install dependencies again.";
  if (restored?.kept === "moved") return `Note: your folder was put back, but its branch has new commits since your last run, so the uncommitted work you left was not reapplied. It is saved at ${restored.keptRef} (\`git stash apply ${restored.keptRef}\`). Files git ignores were not saved: install dependencies again.`;
  return !restored && job.packagesRemoved ? "Note: the installed dependencies in your folder were removed to free space: install them again." : null;
}

/** Put the note in front of the round's message. Answers the record as stored (the one given, when there is nothing to say). */
async function tellAboutFolder(job, restored, deps) {
  const note = folderNote(job, restored);
  if (!note) return job;
  return (await patchJob(job.id, (j) => ({ launch: { ...j.launch, text: `${note}\n\n${j.launch.text}` }, packagesRemoved: undefined }), deps)) ?? job;
}

const addRunWorktree = async (job, deps, what) => {
  await deps.gitRun(["-C", job.parentDirectory, "worktree", "add", ...(job.origin === "observed" ? [] : ["--lock", "--reason", jobLockReason(job.id)]), ...what]);
  if (job.origin !== "observed") await markRunWorktree(job.worktree, job.id, deps);
};

// The branch is gone but the record keeps the commit its last round ended on (else the one it started from): the branch is made again
// there, under its name, when that commit still exists. `-b` refuses an existing branch, so none is ever moved.
async function recreateBranch(job, failure, deps) {
  const commit = job.endHead ?? job.baseSha;
  if (!commit) return failure;
  try {
    // (git answers with the commit's full id, or fails)
    const found = String((await deps.gitRun(["-C", job.parentDirectory, "rev-parse", "--verify", `${commit}^{commit}`]))?.stdout ?? "").trim();
    if (!found) return failure;
  } catch (e) {
    console.warn(`[delegate] ${job.id}: branch ${job.branch} is gone and so is its commit ${commit}:`, e?.message ?? e);
    return failure;
  }
  try {
    await addRunWorktree(job, deps, ["-b", job.branch, job.worktree, commit]);
    return { ok: true, recreatedAt: commit };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

// Why the add failed. `branchGone` only when git no longer lists the branch; a branch another existing folder has checked out is said by
// that folder (git's own message may not name it); anything else is git's own reason. A registered folder that can't be reached is not
// "another folder": behind a symlink it may be this very worktree under its resolved path.
async function restoreFailure(job, addError, deps) {
  const failure = { ok: false, error: String(addError?.message ?? addError) };
  const git = async (args) => (await deps.gitRun(["-C", job.parentDirectory, ...args]))?.stdout ?? "";
  const ref = `refs/heads/${job.branch}`;
  try {
    if (!(await git(["for-each-ref", "--format=%(refname)", ref])).split("\n").includes(ref)) return { ...failure, branchGone: true };
    const target = canonicalPath(job.worktree);
    const other = parseWorktrees(await git(["worktree", "list", "--porcelain"])).find((w) => w.branch === job.branch && canonicalPath(w.path) !== target);
    if (other && (await pathExistsVia(deps, other.path))) return { ...failure, error: `branch ${job.branch} is checked out in ${other.path}` };
  } catch (e) {
    console.warn(`[delegate] looking into why the worktree of ${job.id} couldn't be put back failed (its own error is reported):`, e?.message ?? e);
  }
  return failure;
}

// Undo a continuation that was refused before anything ran: the new record goes, the old one is
// its own again, and only what THIS attempt made (a window, a re-added worktree) is taken back.
// The session itself is shared with earlier runs and is NEVER deleted. The caller holds the
// session's resource lock.
async function rollbackContinuation(job, deps, { createdWindow = null, worktreeRestored = false } = {}) {
  const { load = loadJobs, save = saveJobs, publish } = deps;
  if (job.requestTracking?.operationId) {
    try {
      deps.requestDelivery?.releaseRound?.(job.requestTracking.operationId); // the round never ran: the session's earlier attempt has it back
    } catch (e) {
      console.warn(`[delegate] couldn't release the request tracking of the undone round ${job.id}:`, e?.message ?? e);
    }
  }
  if (createdWindow) {
    await closeJobWindowLocked(
      { id: job.id, tmuxSession: createdWindow.tmuxSession, windowIndex: createdWindow.windowIndex, childSessionID: job.childSessionID },
      deps,
    );
  }
  if (worktreeRestored && job.worktree && deps.gitRemoveWorktree) {
    try {
      const res = await deps.gitRemoveWorktree({ path: job.worktree, force: false });
      // the saved work the restore put back in it goes on the reference again
      if (res?.removed === false && (await savable(job, res.reason, deps))) await saveAndRemove(job, deps);
    } catch (e) {
      console.warn(`[delegate] removing the re-added worktree of ${job.id} failed:`, e?.message ?? e);
    }
  } else if (job.worktree) {
    await unlockRunWorktree(job, deps); // the worktree was there already: no run is going to happen in it
  }
  await jobsLock.runExclusive(async () => {
    const jobs = await load();
    const next = jobs
      .filter((j) => j.id !== job.id)
      .map((j) => {
        if (j.id !== job.continues || j.supersededBy !== job.id) return j;
        const { supersededBy: _drop, ...rest } = j;
        return onMachine(job) && rest.place ? { ...rest, place: { ...rest.place, tried: job.place.tried } } : rest;
      });
    await save(next);
    deps.liveness?.drop(job.id);
    publish?.({ kind: "delegate.updated", payload: { id: job.id, status: "deleted" } });
    if (job.continues) publish?.({ kind: "delegate.updated", payload: { id: job.continues } });
  });
  dropRunOf(job.id, deps);
}

// The window for a continuation: the one already stamped with the session, else a new one in the
// job's own workspace (the caller's, when that workspace is gone). Returns where it is and whether
// THIS call made it.
async function ensureContinuationWindow(job, sessionDirectory, deps) {
  const { listProjects, newWindow, stampOwner } = deps;
  const projects = (await listProjects()) ?? [];
  const stamped = findStampedWindow(projects, job.childSessionID);
  let target = stamped?.tmuxSession ?? null;
  let windowIndex = stamped?.windowIndex ?? null;
  let created = false;
  if (!stamped) {
    target = projects.some((p) => p.tmuxSession === job.tmuxSession) ? job.tmuxSession : (resolveOwner(projects, job.parentSessionID)?.tmuxSession ?? null);
    if (!target) throw new Error("could not find a workspace to open the job in");
    const made = await newWindow({
      sessionName: target,
      windowName: windowNameFor(job.name),
      cwd: job.worktree || sessionDirectory,
      chatMode: true,
      existingSessionId: job.childSessionID,
      ...(job.worktree ? { worktreePath: job.worktree } : {}),
      oc: deps.oc,
    });
    windowIndex = made.windowIndex ?? null;
    created = true;
  }
  if (stampOwner && windowIndex != null) {
    try {
      await stampOwner(target, windowIndex, "job");
    } catch {
      /* advisory */
    }
  }
  return { tmuxSession: target, windowIndex, created };
}

// Who may act on a job through the AI tools (`delegate_send`, `delegate_extend`, `delegate_stop`): the session that started it (its
// parent) or one of its handoff successors (the replacement chain of the parent).
const NOT_YOURS = { ok: false, status: 403, error: "that job belongs to another session" };
function callerOwnsJob(job, sessionID, deps) {
  if (typeof sessionID !== "string" || !sessionID) return false;
  if (sessionID === job.parentSessionID) return true;
  const chain = typeof deps.replacementChain === "function" ? deps.replacementChain(job.parentSessionID) : null;
  return Array.isArray(chain) && chain.includes(sessionID);
}

// Everything `delegate_send` checks against the store, in the order the spec fixes (first failure wins).
function continueRefusal(jobs, id, { prompt, sessionID }, deps) {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false, status: 404, error: "that background job no longer exists" };
  if (typeof prompt !== "string" || !prompt.trim()) return { ok: false, status: 400, error: "prompt is required" };
  if (!callerOwnsJob(job, sessionID, deps)) return NOT_YOURS;
  if (job.supersededBy && jobs.some((j) => j.id === job.supersededBy)) {
    // (a later round may run on another session: a task that moved between the box and a machine)
    let last = job;
    for (let next; (next = jobs.find((j) => j.id === last.supersededBy)); ) last = next;
    const newest = newestRecordFor(jobs, last.childSessionID);
    const eligible = newest && newest.origin !== "observed" && completionOwnerOf(newest) === "manta";
    return {
      ok: false,
      status: 409,
      error: eligible ? `that job has a newer run — use ${newest.id}` : "that job's session was continued outside delegate — start a new job instead",
    };
  }
  if (job.origin === "observed" || completionOwnerOf(job) !== "manta") {
    return { ok: false, status: 409, error: "only jobs started with delegate can be continued — start a new job instead" };
  }
  if (job.status === "running") return { ok: false, status: 409, error: "that job is still working — its result will arrive on its own" };
  if (job.status === "paused") return { ok: false, status: 409, error: "that job is paused — resume it first" };
  if (job.status === "queued") return { ok: false, status: 409, error: "that job is still waiting for a slot — it starts by itself and its result will arrive on its own" };
  if (job.completionDelivery === "pending") return { ok: false, status: 409, error: "its result is still being delivered — try again shortly" };
  return { ok: true, job };
}

/**
 * Start another round of one of the caller's finished jobs: a NEW record on the same session
 * (see the section header), the follow-up sent with a persisted message id.
 *
 * @param {string} id the finished job's id
 * @param {{ prompt: string, sessionID: string }} input `sessionID` is the caller's own session
 * @returns {Promise<{ok:true, job:object, uncertain?:true}|{ok:false, status:number, error:string}>}
 */
export async function continueJob(id, input, deps = {}) {
  // files the new text names that were attached in the conversation sending it
  const named = await attachedInChat(input?.prompt, input?.sessionID, deps);
  if (named.length) input = { ...input, attachedFiles: named };
  const ticket = currentRequestLaunch();
  if (!ticket) return wireResult(await continueJobRecord(id, input, deps));
  // A tracked call. A continuation is the same task (session, branch, item), as Resume is: its round takes the job id the call reserved, so
  // the same call asked again after a restart finds the round it already started.
  const jobs = await readOnlyStrictLoader(deps)();
  const made = jobs.find((j) => j.id === ticket.operation.jobId && j.continues === id);
  if (!made) {
    const prior = continueRefusal(jobs, id, { prompt: input?.prompt, sessionID: input?.sessionID }, deps);
    if (!prior.ok) return prior;
    if (namesOtherWork(prior.job, ticket)) return startAfresh(prior.job, input, deps);
  }
  ticket.continuesTask();
  if (made) return wireResult({ ok: true, job: made, ...(isQueued(made) ? { queued: true, position: queuePositionOf(jobs, made.id) } : {}) });
  return wireResult(await outsideRequestLaunch(() => continueJobRecord(id, input, deps, { jobId: ticket.operation.jobId })));
}

/** The files `text` names among those the user attached in `sessionID`'s conversation (every part the server links to it). */
async function attachedInChat(text, sessionID, deps) {
  if (typeof text !== "string" || !sessionID) return [];
  return attachedAndNamed(text, [...new Set([sessionID, ...(deps.replacementChain?.(sessionID) ?? [])])]);
}

// a task keeps the files it had and gets the ones this round adds
const attachedUnion = (old, input) => (old.attachedFiles || input?.attachedFiles ? { attachedFiles: [...new Set([...(old.attachedFiles ?? []), ...(input?.attachedFiles ?? [])])] } : {});

// Does a tracked continuation name other work than its task's: a code version to start from, or (by `requestId` / `source`) another request?
function namesOtherWork(old, ticket) {
  const named = ticket.input ?? {};
  if (named.inputEvidenceIds?.length) return true;
  return !!(named.requestId || named.source) && ticket.operation.request?.requestId !== old.requestTracking?.request?.requestId;
}

// Such a call starts a new session and branch, on the old task's item unless it names one. The agent engine still checks ownership and
// the same current autonomy before reaching this point.
async function startAfresh(old, input, deps) {
  const itemRef = input.itemRef ?? (old.item ? { item: old.item.id, project: old.item.project } : old.itemRef);
  const askRef = { ...input.askRef, continues: old.id }; // a new record, still the same work
  return startJob({ ...old, taskBrief: undefined, ...input, ...attachedUnion(old, input), itemRef, askRef, parentSessionID: input.sessionID, parentDirectory: old.parentDirectory,
    prompt: input.prompt, permission: old.basePermission ?? permissionBeforeNever(old),
    chatModel: input.model ? undefined : old.chatModel,
    model: input.model ?? lastModelOf(old) ?? toDeliverModel((await deps.readSession?.(old.childSessionID))?.session?.model) ?? (await savedModelFor(old.agent, deps)),
    effort: input.effort, inheritedEffort: input.effort ? undefined : old.effort, keepsEffort: true,
    ...(old.specialist ? { autonomy: continuationAutonomy(deps, { autonomyKey: old.autonomyKey, writer: isWriterJob(old) }), continuationAutonomy: { autonomyKey: old.autonomyKey, writer: isWriterJob(old) } } : {}),
    isolation: old.isolation ?? "worktree", isolationRequired: old.isolation !== "none",
    // the shell-output cap trial: a follow-up round stays in its task's arm (a fresh session id must not re-draw it)
    shellCapFrom: { arm: old.shellCap, task: old.shellCapTask } }, deps);
}

// A specialist's next round runs under the settings its task started with: read when the round starts, refused when they changed (`data` is what a
// queued round keeps to rebuild this at its start).
const continuationAutonomy = (deps, { autonomyKey, writer }) => ({
  load: async () => { const current = await currentAutonomyPolicy(deps); if (!current.ok) throw new Error(current.error); return current.policy; },
  check: (policy) => policyKey(policy) !== autonomyKey ? POLICY_CHANGED : writer && decideAutonomy("edit_code", policy) === "never" ? CODE_OFF : null,
});

// The queue's start of a continuation round (`stub`, the queued successor): it must still be waiting and its task's last round still there.
function queuedRoundRefusal(jobs, stub) {
  // a round that was taken away is simply gone; a task whose earlier round was pruned while this waited can't be continued: that ends the round
  if (!jobs.some((j) => j.id === stub.id && isQueued(j))) return { ok: false, status: 409, code: QUEUE_GONE, error: "the queued round is no longer waiting" };
  const old = jobs.find((j) => j.id === stub.continues);
  if (!old) return { ok: false, status: 409, error: "the task's earlier round is no longer kept, so it can't be continued" };
  return { ok: true, job: old };
}

/**
 * Request tracking for a round of a finished task that was tracked: `{ requestTracking, inputHash }` of a NEW operation and attempt on the same request (the same session and worktree, a new job), or
 * nothing when the task wasn't tracked or tracking can't carry this round (off, another request owns the session): the round then runs untracked. A failure here is logged, never refuses the round.
 */
function roundTrackingOf(old, round, deps) {
  if (!old.requestTracking || !deps.requestDelivery?.reserveRound) return {};
  try {
    const reserved = deps.requestDelivery.reserveRound({ ...old, childSessionID: trackedSessionOf(old) }, { jobId: round.id, launchMessageId: round.launch?.messageId });
    return reserved ? { requestTracking: reserved.requestTracking, inputHash: reserved.inputHash } : {};
  } catch (e) {
    console.warn(`[delegate] couldn't give the round of ${old.id} its own request tracking; it runs untracked:`, e?.message ?? e);
    return {};
  }
}

async function continueJobRecord(id, input, deps, { stub = null, jobId = null } = {}) {
  const { load: baseLoad = loadJobs, save = saveJobs, publish, now = () => Date.now() } = deps;
  const admit = typeof input?.admit === "function" ? input.admit : null;
  // with an admission check the store is read strictly: an unreadable one refuses (and is never saved over)
  const load = admit ? admitLoader(deps) : baseLoad;
  const args = { prompt: input?.prompt, sessionID: input?.sessionID };
  let peekJobs;
  try {
    peekJobs = (await load()) ?? [];
  } catch (e) {
    if (admit) return { ok: false, status: 500, error: ADMIT_STORE_ERROR };
    throw e;
  }
  // the same chat asking for the same round again while it waits gets the queued round it already has
  if (!stub && input?.queueIfFull === true) {
    const waiting = queuedInOrder(peekJobs).find((j) => j.continues === id && j.parentSessionID === args.sessionID && briefKeyOf(j.prompt) === briefKeyOf(args.prompt));
    if (waiting) return { ok: true, queued: true, duplicate: true, position: queuePositionOf(peekJobs, waiting.id), job: waiting };
  }
  const peeked = stub ? queuedRoundRefusal(peekJobs, stub) : continueRefusal(peekJobs, id, args, deps);
  if (!peeked.ok) return peeked;
  const child = peeked.job.childSessionID;
  if (!child) return { ok: false, status: 409, error: "that job has no session to continue" };
  const followUp = String(args.prompt).trim();
  // A round runs on the model the task last ran on unless the caller names another: a named one is checked against the models the user
  // approved for background work (the same check a new job gets), before anything is written, so a refusal leaves nothing behind.
  let namedModel = null;
  if (input?.model && !stub) { // (a queued round already carries the model it was asked to run on)
    try {
      namedModel = resolveNamedModel(input.model, await routableCatalog(deps));
    } catch (e) {
      return { ok: false, status: 400, error: e?.message ?? String(e) };
    }
  }

  let effortNote;
  const noted = (res) => (effortNote ? { ...res, effortNote } : res);
  const notesLater = !stub && input?.queueIfFull === true && !offBox(peeked.job) && (await notesDelayed(peeked.job.knowledgeProject, peeked.job.parentDirectory, deps));
  return withSessionResources(child, async () => {
    // A specialist's task keeps the permissions it was created with (OpenCode installs them at creation), so another
    // round only runs under the very settings that started it (Agents Phase 3 §4).
    if (peeked.job.specialist === true || isLegacySpecialist(peeked.job)) {
      if (isLegacySpecialist(peeked.job)) return { ok: false, status: 409, error: LEGACY_TASK };
      const current = await currentAutonomyPolicy(deps);
      if (!current.ok) return { ok: false, status: 500, error: current.error };
      if (policyKey(current.policy) !== peeked.job.autonomyKey) return { ok: false, status: 409, error: POLICY_CHANGED };
      if (isWriterJob(peeked.job) && decideAutonomy("edit_code", current.policy) === "never") return { ok: false, status: 409, error: CODE_OFF };
    } else {
      // the same for a task that isn't handed off: its session can't take a "Never" the user added since
      const current = await plainLimits(deps, peeked.job.parentDirectory);
      if (!current.ok) return { ok: false, status: 500, error: current.error };
      if (current.rules.some((n) => !(peeked.job.permission ?? []).some((r) => sameRule(r, n)))) return { ok: false, status: 409, error: POLICY_CHANGED };
    }
    // Who else is driving the session, and does it still exist? (async reads, so outside the store lock)
    // (a task on a machine: its record decides; the box's session list can't say anything about it)
    const remoteRound = offBox(peeked.job);
    // No answer from OpenCode says nothing about the task: a queued round keeps its place and is asked again (`unanswered`).
    const noAnswer = (error) => ({ ok: false, status: 500, error, ...(stub ? { unanswered: true } : {}) });
    let active;
    try {
      active = remoteRound ? [] : await deps.listActiveIds();
    } catch {
      return noAnswer("couldn't check whether the job's session is busy — try again");
    }
    if (active.includes(child)) return { ok: false, status: 409, error: "that job's session is busy" };
    let rs;
    try {
      rs = remoteRound ? { state: "found" } : await deps.readSession(child);
    } catch {
      rs = { state: "unknown" };
    }
    if (rs.state === "missing") return { ok: false, status: 409, error: "that job has no session to continue" };
    if (rs.state !== "found") return noAnswer("couldn't read the job's session — try again");
    const sessionDirectory = rs.session?.directory || peeked.job.parentDirectory;

    // The round's model: the one named, else the one the task last ran on; on an old record that has neither, the old session's,
    // its agent's, then the default. (A queued round already carries its model and level.)
    const roundBase = stub ? null : (namedModel ?? lastModelOf(peeked.job) ?? toDeliverModel(rs.session?.model) ?? (await savedModelFor(peeked.job.agent, deps)));
    if (!stub && !roundBase) return { ok: false, status: 400, error: "Name the model this should run on." };
    if (!stub && !namedModel) {
      const gone = await unavailableModel(roundBase, { agentName: peeked.job.agentName, chatModel: peeked.job.chatModel }, deps);
      if (gone) return { ok: false, status: 409, error: gone };
    }
    let effortModel = null;
    const asked = cleanEffort(input?.effort);
    if (!stub && (asked || (namedModel && peeked.job.effort && !namedModel.variant))) {
      const last = lastModelOf(peeked.job);
      const res = asked
        ? await withEffort(roundBase, asked, deps)
        : last?.providerID === namedModel.providerID && last?.modelID === namedModel.modelID
          ? { model: { ...namedModel, variant: peeked.job.effort } }
          : await carryEffort(namedModel, peeked.job.effort, deps);
      if (res.error) return { ok: false, status: 400, error: res.error };
      effortModel = res.model;
      effortNote = res.note;
    }

    // A round on a machine is made from the record's rules: with none there, they are rebuilt before anything is written
    // or sent (a task that moves to a machine: `roundToMachine`).
    let rebuilt = null;
    if (remoteRound && !hasRules(peeked.job)) {
      rebuilt = await rebuiltRoundRules(peeked.job, peeked.job, child, deps);
      if (!rebuilt.ok) return rebuilt;
    }

    // The record write: re-check everything against the LIVE store, then append the successor.
    const reg = await jobsLock.runExclusive(async () => {
      let jobs;
      try {
        jobs = (await load()) ?? [];
      } catch (e) {
        if (admit) return { ok: false, status: 500, error: ADMIT_STORE_ERROR };
        throw e;
      }
      const recheck = stub ? queuedRoundRefusal(jobs, stub) : continueRefusal(jobs, id, args, deps);
      if (!recheck.ok) return recheck;
      // a chat's round that finds the box full (or older queued work waiting) is kept as a queued round, like a new launch
      // (`machineOnly`: the queue starts a waiting round with the box full; it holds no slot and only a machine takes it)
      const noSlot = !!stub && input?.machineOnly === true;
      const full = !noSlot && !offBox(recheck.job) && (jobs.filter(countsTowardCap).length >= maxRunningJobs() || (!!trackerRefOf(input) && trackerLaneFull(jobs, now())));
      if (stub && full) return { ok: false, error: CAP_ERROR, stillQueued: true };
      // (the queue asked about the disk before it started a waiting round)
      const diskFull = !stub && !!(await deps.diskShortage?.(recheck.job.parentDirectory));
      const queueIt = !stub && input?.queueIfFull === true && (diskFull || (!offBox(recheck.job) && (full || notesLater || jobs.some((j) => waitsForSlot(j, now())))));
      if (diskFull && !queueIt) return { ok: false, status: 409, code: DISK_LOW_CODE, error: DISK_LOW_ERROR };
      if (full && !queueIt) return { ok: false, status: 409, error: CAP_ERROR };
      const old = recheck.job;
      if (admit) {
        const refusal = await runAdmit(admit, jobs, old);
        if (refusal) return { ok: false, status: 409, error: refusal };
      }
      const t = now();
      // (a successor starts with no told / blocked / exceeded actions or self-report of its own: the previous round's stay on
      // the previous record; the project patterns are inherited — the child keeps the permissions OpenCode gave it at creation)
      // (the ending gate's marks, the seat note and the questions the old round ended waiting on belong to that round alone)
      // (`routine`: a routine's own run reports through its card once; a round Manta adds later is an ordinary task's)
      const { item: _it, itemPending: _ip, itemPendingAt: _ipa, itemSkip: _isk, routine, topicId: _tp, turnMessageId: _tm, supersededBy: _s, cleanupReason: _c, toldActions: _t, blockedActions: _b, exceededActions: _e, selfReport: _r, decision: _d, ending: _en, continueAfter: _ca, gateFailed: _gf, seatAdded: _sa, seatOwed: _so, waiting: _w, commandWait: _cw, stopOwed: _sow, commandsAtEnd: _cae, movedOnFrom: _mof, heldAtHour: _hah, requeue: _rq, noSlot: _ns, placeAttempt: _pa, failure: _fa,
        // (the request tracking is the earlier round's: this round gets its own operation and attempt on the same request below, and the checkout it was pinned to is not this round's start)
        requestTracking: _rtk, inputHash: _ih, requestCheckout: _rck, requestReviewCheckout: _rrc,
        // (the effort is read off the model this round is sent on, below)
        effort: _eff,
        // what an earlier round named and was told about its ask; this round's own is below, and the ask itself comes from `continues`
        askRef: _ar, askPending: _ap, askNote: _an, taskBrief: _tbr,
        // a round someone asked for starts with its own automatic resume and no earlier Stop; only the box's own resume keeps them
        autoResumedFrom, stopTried, cutWarning, ...inherited } = old;
      const baseCeiling = withLivenessDefaults(old).baseCeilingMs;
      // the model this round is sent on (a queued round: the one it was built with)
      const roundModel = effortModel ?? roundBase ?? lastModelOf(old);
      const job = {
        ...inherited,
        ...rebuilt?.fields,
        ...attachedUnion(old, input),
        // A round on a machine that was cut off before it reported has no branch on its record: keep the one it was given (`branchOf`,
        // runs/remoteJobs.mjs), so a follow-up under another title doesn't name a new one
        ...(offBox(old) && !old.branch ? { branch: `${old.name}-${rootJobOf(old)}` } : {}),
        ...(input?.boxResume === true ? { autoResumedFrom, stopTried, ...(routine ? { routine } : {}), ...(cutWarning ? { cutWarning } : {}) } : {}),
        ...(namedModel ? { model: `${namedModel.providerID}/${namedModel.modelID}`, requestedModel: `${namedModel.providerID}/${namedModel.modelID}`, chatModel: undefined } : {}),
        ...livenessFieldsAtLaunch(baseCeiling),
        ...(roundModel?.variant ? { effort: roundModel.variant } : {}),
        id: jobId ?? premintOf(input)?.jobId ?? genId(),
        attempt: nextAttempt(old),
        continues: old.id,
        rootJobId: rootJobOf(old),
        prompt: followUp,
        // a lead handoff's fix round: the new title, who asked, and the turn it counts against (else inherited)
        ...(typeof input?.name === "string" && input.name.trim() ? { name: jobNameFor({ name: input.name }, followUp) } : {}),
        ...(typeof input?.request === "string" && input.request ? { request: input.request } : {}),
        ...(sanitizeTitle(input?.title) ? { title: sanitizeTitle(input.title), titleSource: "given" } : {}),
        ...(input?.requestedBy === "manta" ? { requestedBy: "manta" } : {}),
        ...(input?.allowPr === false ? { allowPr: false } : {}),
        // (a routine's task whose last round ran here: what it sent or listed may be here only, and this round no longer says it is a routine's)
        ...(input?.onBox === true || (old.routine && !offBox(old)) ? { onBox: true } : {}),
        // the topic and turn of THIS round (not the earlier round's)
        ...topicStampOf(input),
        // the item this round names, when it names one (else the box takes the item of the run it continues)
        ...itemRefOf(input),
        ...askRefOf(input),
        // the tracker's relaunch of its own task: the ref of this launch, not the earlier one's
        ...(trackerRefOf(input) ? { tracker: trackerRefOf(input) } : {}),
        // (the local worker's place belongs to its one round: a follow-up of it starts with none)
        ...(onMachine(old) ? { place: offBox(old) ? roundPlace(old) : undefined } : {}),
        status: "running",
        createdAt: t,
        startedAt: t,
        finishedAt: null,
        result: null,
        error: null,
        filesChanged: null,
        activity: null,
        completionOwner: "manta",
        completionMessageId: null,
        completionDelivery: null,
        pauseRequested: false,
        stopRequested: false,
        pausedAt: null,
        cleanedUp: null,
        launchState: "creating",
        submittedAt: null,
        windowIndex: null,
        // the Architect's stamp follows the round: the root is copied, the round's own mode is the verified lead call's (else unknown)
        ...(old.architect ? { architect: { rootJobId: old.architect.rootJobId ?? old.id, attempt: (old.attempt ?? 1) + 1, mode: architectModeOf(input?.architect?.mode) } } : {}),
        // a specialist's follow-up also carries the footer again: a task from before it was introduced never saw it
        // (a caller delivering something it must be able to find again — an answer to a task's question — names the message id)
        launch: { text: [followUp, input?.boxResume === true ? cutWarning : "", old.specialist === true ? taskFooter(old.autonomyPolicy) : ""].filter(Boolean).join("\n\n"), messageId: typeof input?.messageID === "string" && input.messageID ? input.messageID : mintMessageId(), model: roundModel, continuation: true },
      };
      // the record this round waits in line as, now or when neither a machine nor the box can take it
      const inLine = stub
        ? jobs.find((j) => j.id === stub.id)
        : { ...job, status: "queued", queuedAt: t, startedAt: null, launchState: "queued", queued: { continuation: true, input: queuedInputOf(input) }, ...(notesLater ? { notesRetryAt: t + NOTES_RETRY_MS } : {}), ...(diskFull ? { waitReason: "disk" } : {}) };
      if (queueIt) {
        // Nothing is made: the round is the successor record, waiting (its session, branch and ids are the task's own); the task's last round
        // is already its predecessor, so the task is listed once. A stop takes it away and gives the predecessor back.
        await save([...jobs.map((j) => (j.id === old.id ? { ...j, supersededBy: inLine.id } : j)), inLine]);
        publish?.({ kind: "delegate.updated", payload: { id: inLine.id, status: "queued", launchState: "queued" } });
        return { ok: true, queued: true, position: queuePositionOf([...jobs, inLine], inLine.id), job: inLine };
      }
      // (the queue starting a waiting round: it becomes the running record it was built as)
      const { queued: _queue, queuedAt: _at, waitReason: _wr, waitDetail: _wd, notesRetryAt: _nr, startUnanswered: _su, ...waitingRound } = inLine;
      const started = stub ? { ...waitingRound, status: "running", createdAt: t, startedAt: t, launchState: "creating", submittedAt: null } : job;
      const mayWait = !!stub || input?.queueIfFull === true;
      // (the record it goes back to if no machine takes it, and the box is full, also after a restart)
      if (noSlot) Object.assign(started, { noSlot: true, requeue: requeueOf(inLine) });
      else if (mayWait && offBox(started)) started.requeue = requeueOf(inLine);
      // a tracked task's round is tracked too: a new attempt on the same request takes over the session, and its end records what the round committed
      Object.assign(started, roundTrackingOf(old, started, deps));
      inLaunch.add(started.id); // from the moment it exists: a sweep must never read it as cut off
      try {
        try {
          await save(stub ? jobs.map((j) => (j.id === stub.id ? started : j)) : [...jobs.map((j) => (j.id === old.id ? { ...j, supersededBy: job.id } : j)), job]);
        } catch (e) {
          // the round has no record: the request's attempt it reserved must not outlive it (the session's earlier attempt has the session and its binding back)
          if (started.requestTracking?.operationId) {
            try {
              deps.requestDelivery?.releaseRound?.(started.requestTracking.operationId);
            } catch (releaseError) {
              console.warn(`[delegate] couldn't release the request tracking of the round ${started.id} whose record wasn't saved:`, releaseError?.message ?? releaseError);
            }
          }
          throw e;
        }
        deps.liveness?.rootChanged(started);
      } catch (e) {
        inLaunch.delete(started.id);
        throw e;
      }
      publish?.({ kind: "delegate.updated", payload: { id: old.id, status: old.status } });
      publish?.({ kind: "delegate.updated", payload: { id: started.id, status: "running", launchState: "creating" } });
      return { ok: true, job: started, ...(mayWait ? { inLine } : {}) };
    });
    if (!reg.ok) return reg;
    reg.job = await bindRunFor(reg.job, deps, { named: input?.itemRef });
    if (reg.queued) {
      void startQueued(deps).catch((e) => console.warn("[delegate] starting queued work failed:", e?.message ?? e));
      return noted(reg);
    }

    const job = reg.job;
    if (offBox(job)) {
      try {
        return await startRemoteRound(job, deps, { waited: !!stub });
      } finally {
        inLaunch.delete(job.id);
      }
    }
    let moved;
    try {
      moved = await roundToMachine(job, peeked.job, input, deps, reg.inLine);
      // no machine took a round that holds no slot of the box: it goes back to its place in line
      if (!moved && job.noSlot) moved = (await requeueRound(job.id, deps)) ?? { ok: false, status: 409, error: "that job was stopped before the new round started" };
    } catch (e) {
      inLaunch.delete(job.id);
      throw e;
    }
    if (moved) {
      inLaunch.delete(job.id);
      return noted(moved);
    }
    const res = await runBoxRound(job, sessionDirectory, deps, { mayWait: input?.queueIfFull === true || !!stub });
    return res.ok ? noted(res) : res;
  });
}

// A follow-up round on the box, its session's lock held: the worktree, the window, then the message.
async function runBoxRound(job, sessionDirectory, deps, { mayWait = false } = {}) {
  const { now = () => Date.now() } = deps;
  const undo = { createdWindow: null, worktreeRestored: false };
  await deps.notesTrial?.roundStarted(job);
  try {
    // 1. the worktree a finished run's cleanup removed
    if (job.worktree && !(await pathExistsVia(deps, job.worktree))) {
      const restored = await restoreWorktree(job, deps);
      if (!restored.ok) {
        await rollbackContinuation(job, deps, undo);
        let error = restored.error; // an unmounted disk: the message is complete as it is
        if (restored.branchGone) error = `that job's branch ${job.branch} no longer exists`;
        else if (!restored.unmounted) error = `couldn't put that job's worktree back: ${restored.error}`;
        return { ok: false, status: 409, error, ...(restored.unmounted ? {} : { code: "NO_FOLDER" }) };
      }
      undo.worktreeRestored = true;
      job = await tellAboutFolder(job, restored, deps);
      if (restored.recreatedAt) {
        // the task is told: whatever was committed on the deleted branch after that commit isn't on the new one
        const note = `Note: the branch ${job.branch} had been deleted. It was made again at commit ${restored.recreatedAt}; anything committed on it after that commit is not on it.`;
        await patchJob(job.id, (j) => ({ launch: { ...j.launch, text: `${j.launch.text}\n\n${note}` } }), deps);
      }
    } else {
      const gutted = await halfRemovedWorktree(job, deps);
      if (gutted) {
        await rollbackContinuation(job, deps, undo);
        return { ok: false, status: 409, error: gutted };
      }
      await lockRunWorktree(job, deps); // a kept worktree: the new round is in progress in it
      let unapplied = null; // a machine's save was never in this folder: it stays, and the task is told where
      try {
        const kept = await deps.keptWork?.find(job.parentDirectory, rootJobOf(job));
        if (kept?.machine) unapplied = { kept: "moved", keptRef: kept.ref };
        else if (kept) await deps.keptWork.retire(job.parentDirectory, rootJobOf(job));
      } catch (e) {
        console.warn(`[delegate] couldn't set aside the saved work of ${job.id} (its folder is in use):`, e?.message ?? e);
      }
      job = await tellAboutFolder(job, unapplied, deps);
    }
    // 2. its window
    let placed;
    try {
      placed = await ensureContinuationWindow(job, sessionDirectory, deps);
    } catch (e) {
      await rollbackContinuation(job, deps, undo);
      return { ok: false, status: 500, error: `couldn't send to the job: ${String(e?.message ?? e)}` };
    }
    if (placed.created) undo.createdWindow = { tmuxSession: placed.tmuxSession, windowIndex: placed.windowIndex };
    // 2b. a tracked round: its job receipt (where it starts from), so its end can record what it committed
    if (job.requestTracking) {
      try {
        await deps.requestDelivery.jobPrepared(job);
      } catch (e) {
        // tracking never stands in the way of the work: the round runs untracked, its request tracking given back
        console.warn(`[delegate] the round ${job.id} couldn't be recorded on its request; it runs untracked:`, e?.message ?? e);
        deps.requestDelivery.releaseRound?.(job.requestTracking.operationId);
        await patchJob(job.id, { requestTracking: undefined, inputHash: undefined }, deps);
      }
    }
    // 3. claim, then send (the one place a definite refusal is told to the caller)
    const claimed = await patchJob(
      job.id,
      () => ({ tmuxSession: placed.tmuxSession, windowIndex: placed.windowIndex, launchState: "submitting", submittedAt: now() }),
      deps,
      { onlyIf: (j) => j.status === "running" && j.submittedAt == null },
    );
    // Ended meanwhile (stopped / timed out): that record carries the terminal state and its one result.
    if (!claimed) return { ok: false, status: 409, error: "that job was stopped before the new round started" };
    const sent = await submitCommand(claimed, deps, { undo, mayWait });
    if (!sent.ok) return { ok: false, status: 500, error: `couldn't send to the job: ${sent.error}` };
    return { ok: true, job: sent.job, ...(sent.uncertain ? { uncertain: true } : {}) };
  } finally {
    inLaunch.delete(job.id);
  }
}

// ---- deliverToTask: the user's word reaches a task (spec docs/superpowers/specs/2026-11-26-agents-screens.md §4.2) ----

const steerChild = (sessionId, text, messageID, deps) => deps.sendChildPrompt({ sessionId, text, delivery: "steer", ...(messageID ? { messageID } : {}) });

/**
 * Deliver `text` (a message of the USER's, written by the server: an answer to the task's question, or the news that it was dismissed) to the task whose
 * first round is `rootJobId`. It first marks the newest round `askedUser` (so a continuation inherits it), then, under the session's lock, reads the LIVE
 * newest round and decides:
 *   - running, busy, not `ending` → STEERED into the turn (`{delivery:"steer"}`);
 *   - running but `ending` or being handed off, or still idle after one 2 s re-read → a sentence; with `kept` (the caller holds the text and sends it
 *     again: a user's answer, by taskQuestions) → `{delivery:"continue-pending"}`: the round ends first and `onRoundSettled` sends it (the round is
 *     marked `continueAfter`, which its terminal write reads);
 *   - finished with its result still being delivered → the same: a sentence, or with `kept` → `{delivery:"continue-pending"}` (the sweep sends it);
 *   - finished (done / failed / stopped) → `continueJob` (`{delivery:"continue"}`). The lock is RELEASED first: `continueJob` takes it itself and it is not re-entrant;
 *   - paused / gone → a sentence.
 * `steerOnly` (a dismissal): never starts a round and never marks the task answered — anything but a steer is `{delivery:"none"}`.
 * `messageID` is the id the message is sent under, so a crash between sending and recording can be settled from the session.
 * Never throws; a refusal is `{error: "<sentence>"}`.
 * @returns {Promise<{delivery: "steer" | "continue" | "continue-pending" | "none"} | {error: string}>}
 */
export async function deliverToTask(rootJobId, text, { messageID, steerOnly = false, kept = false } = {}, deps = {}) {
  const { load = loadJobs } = deps;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const what = steerOnly ? "Couldn't tell the task" : "Couldn't send your answer";
  const steerInto = async (round) => {
    if (typeof deps.sendChildPrompt !== "function") return { error: `${what}: background jobs are not wired in this server` };
    try {
      await steerChild(round.childSessionID, text, messageID, deps);
      return { delivery: "steer" };
    } catch (e) {
      return { error: `${what}: ${String(e?.message ?? e)}` };
    }
  };

  // the round must end before the text can go: only a caller that keeps the text can be told "sent later"
  const afterRound = async (round) => {
    if (!kept) return { error: `${what}: the task is just finishing a round; try again in a moment` };
    await patchJob(round.id, { continueAfter: true }, deps);
    return { delivery: "continue-pending" };
  };

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const peek = newestRoundOf((await load()) ?? [], rootJobId);
      if (!peek) return { error: TASK_GONE };
      if (!steerOnly) await patchJob(peek.id, { askedUser: true }, deps);

      const decide = (final) =>
        withSessionResources(peek.childSessionID, async () => {
          const live = newestRoundOf((await load()) ?? [], rootJobId);
          if (!live) return { out: { error: TASK_GONE } };
          if (live.childSessionID !== peek.childSessionID) return { moved: true }; // a resume swapped the child: lock the new one
          if (live.status === "paused") return { out: steerOnly ? { delivery: "none" } : { error: TASK_PAUSED } };
          if (live.status === "running") {
            if (live.ending) {
              if (steerOnly) return { out: { delivery: "none" } };
              return { out: await afterRound(live) };
            }
            // a child that is being handed off is about to be replaced: a steer would land in the predecessor nobody reads. The round goes on in its
            // successor (its settlement is deferred until the commit), so the answer waits for the round to end like any other.
            if (deps.deferSettlement?.(live.childSessionID)) {
              if (steerOnly) return { out: { delivery: "none" } };
              return { out: await afterRound(live) };
            }
            // waiting for its commands, the session is idle: a message starts a turn at once
            if (live.commandWait || offBox(live)) return { out: await steerInto(live) };
            let busy;
            try {
              busy = (await deps.listActiveIds()).includes(live.childSessionID);
            } catch (e) {
              return { out: { error: `${what}: couldn't check whether the task is busy (${String(e?.message ?? e)})` } };
            }
            if (busy) return { out: await steerInto(live) };
            if (!final) return { recheck: true };
            if (steerOnly) return { out: { delivery: "none" } };
            return { out: await afterRound(live) };
          }
          if (steerOnly) return { out: { delivery: "none" } };
          if (kept && live.completionDelivery === "pending") return { out: { delivery: "continue-pending" } };
          return { continueRound: live };
        });

      let step = await decide(false);
      if (step.recheck) {
        await sleep(2000); // (outside the lock: the round may be settling right now)
        step = await decide(true);
      }
      if (step.moved) continue;
      if (step.out) return step.out;
      const round = step.continueRound;
      const res = await continueJob(round.id, { prompt: text, sessionID: round.parentSessionID, requestedBy: "manta", queueIfFull: true, ...(messageID ? { messageID } : {}) }, deps);
      return res.ok ? { delivery: "continue" } : { error: String(res.error ?? `${what}.`) };
    }
    return { error: "The task changed while your answer was being sent; try again." };
  } catch (e) {
    return { error: `${what}: ${String(e?.message ?? e)}` };
  }
}

/** A milestone on a task's newest round (any state): the server's own notes, "Asked you: …" / "You answered: …". `rootJobId` names the task. */
export async function addJobMilestone(rootJobId, text, deps = {}) {
  const { load = loadJobs } = deps;
  const round = newestRoundOf((await load()) ?? [], rootJobId);
  if (!round) return false;
  const at = (deps.now ?? (() => Date.now()))();
  const next = await patchJob(round.id, (j) => ({ jobProgress: addMilestone(withLivenessDefaults(j).jobProgress, text, at) }), deps);
  if (next) deps.jobViews?.notify(next.id);
  return !!next;
}

// Finish (or end) a continuation a restart / lost response left unresolved. Idempotent; every
// step is continuation-safe — a definite refusal is the RECONCILED one (the caller was already
// told "sent", so the record ends `failed` with its one result) and nothing deletes the session.
async function recoverContinuation(job, deps) {
  if (resuming.has(job.id)) return;
  resuming.add(job.id);
  try {
    await withSessionResources(job.childSessionID, async () => {
      const { load = loadJobs } = deps;
      const live = ((await load()) ?? []).find((j) => j.id === job.id);
      if (!live || live.status !== "running" || !live.launch?.continuation || live.launchState === "running") return;
      const held = { resourcesHeld: true };

      // (a) the session
      let rs;
      try {
        rs = await deps.readSession(live.childSessionID);
      } catch {
        rs = { state: "unknown" };
      }
      if (rs.state === "missing") {
        await finishV2Job(live, "failed", "the session no longer exists", deps, held);
        return;
      }
      if (rs.state !== "found") return;

      // (b) the worktree
      let restored = null;
      if (live.worktree && !(await pathExistsVia(deps, live.worktree))) {
        restored = await restoreWorktree(live, deps);
        if (!restored.ok) {
          let error = restored.error;
          if (restored.branchGone) error = `its branch ${live.branch} no longer exists`;
          else if (!restored.unmounted) error = `couldn't put its worktree back: ${restored.error}`;
          await finishV2Job(live, "failed", error, deps, held);
          return;
        }
      } else {
        await lockRunWorktree(live, deps);
      }

      // (c) the window — found by the session's stamp; the recorded index proves nothing
      let current = live;
      try {
        const placed = await ensureContinuationWindow(live, rs.session?.directory || live.parentDirectory, deps);
        if (placed.tmuxSession !== live.tmuxSession || placed.windowIndex !== live.windowIndex) {
          current = (await patchJob(live.id, { tmuxSession: placed.tmuxSession, windowIndex: placed.windowIndex }, deps)) ?? live;
        }
      } catch (e) {
        console.warn(`[delegate] recovering the window of ${live.id} failed:`, e?.message ?? e);
        return;
      }

      // (d) the send
      if (current.submittedAt == null) {
        // never sent
        if (restored) current = await tellAboutFolder(current, restored, deps);
        const claimed = await patchJob(
          current.id,
          () => ({ launchState: "submitting", submittedAt: (deps.now ?? Date.now)() }),
          deps,
          { onlyIf: (j) => j.status === "running" && j.submittedAt == null },
        );
        if (claimed) await submitCommand(claimed, deps, { reconciled: true });
        return;
      }
      // sent, outcome unknown: is the launch's own message known to opencode?
      if (await hasAdmissionEvidence(current, deps)) {
        await patchJob(current.id, { launchState: "running" }, deps, { onlyIf: (j) => !isTerminal(j) });
        return;
      }
      let active;
      try {
        active = await deps.listActiveIds();
      } catch {
        return;
      }
      if (active.includes(current.childSessionID)) return; // someone is driving it: look again next tick
      // not there and nothing running: send it again — SAME message id, which opencode admits once
      await submitCommand(current, deps, { reconciled: true, sentBefore: true });
    });
  } catch (e) {
    console.warn(`[delegate] recovering the continuation ${job.id} failed:`, e?.message ?? e);
  } finally {
    resuming.delete(job.id);
  }
}

/**
 * Launch a slash command in a background child session (N2, a command N3 could
 * not prove runs in the background). A NEW entry point — not adoptSubagentJob,
 * which skips launch checks because opencode already started that child.
 *
 * Checked BEFORE anything is created: the box-wide running cap and the
 * no-nesting rule (same refusals as startJob), and the parent's own permission
 * ruleset (the child gets exactly it, never wider). Then, in order: register the
 * job (client-minted child id + result id) → create the child (explicit
 * agent/model/permissions) → its window → persist submittedAt → send. Roll back
 * only what is proven not admitted (see submitCommand).
 *
 * @param {{ parentSessionID: string, parentDirectory?: string, command: string, arguments?: string,
 *           model?: {providerID:string, modelID:string, variant?:string}, agent?: string,
 *           attachments?: Array<object> }} input
 * @returns {Promise<{ok:true, job:object, uncertain?:true}|{ok:false, error:string}>}
 */
export async function startCommandJob(input, deps = {}) {
  const { load = loadJobs, save = saveJobs, publish, listProjects, readSession, now = () => Date.now() } = deps;
  const command = typeof input?.command === "string" ? input.command.trim() : "";
  const parentSessionID = input?.parentSessionID;
  if (!parentSessionID) return { ok: false, error: "parentSessionID is required" };
  if (!command) return { ok: false, error: "command is required" };
  const args = String(input?.arguments ?? "");

  const refusal = (jobs) => {
    if (jobs.find((j) => j.childSessionID === parentSessionID && countsTowardCap(j))) {
      return { ok: false, error: "a background job cannot start another background job" };
    }
    if (jobs.filter(countsTowardCap).length >= maxRunningJobs()) return { ok: false, error: CAP_ERROR };
    return null;
  };
  // Cheap early refusal (re-checked atomically below, before anything is created).
  {
    const early = refusal(await load());
    if (early) return early;
  }

  let parent;
  try {
    parent = await readSession(parentSessionID);
  } catch {
    parent = { state: "unknown" };
  }
  if (parent.state === "missing") return { ok: false, error: "this conversation no longer exists" };
  if (parent.state !== "found") return { ok: false, error: "Couldn't read this conversation's settings — try again" };
  const parentInfo = parent.session ?? {};
  const parentDirectory = input.parentDirectory || parentInfo.directory;
  if (!parentDirectory) return { ok: false, error: "parentDirectory is required" };

  const projects = await listProjects();
  const owner = resolveOwner(projects, parentSessionID) ?? mainConversationOwner(projects, parentSessionID, deps);
  if (!owner) return { ok: false, error: `could not resolve the tmux session owning ${parentSessionID}` };

  // The child's controls: what the composer shows, else the parent's own —
  // passed EXPLICITLY (create AND run) so nothing can flip them afterwards.
  const agent = (typeof input.agent === "string" && input.agent) || (typeof parentInfo.agent === "string" && parentInfo.agent) || "build";
  // what the composer shows, else the one set on the chat's session, else the chat's model (§4's order)
  const model =
    toDeliverModel(input.model) ??
    toDeliverModel(parentInfo.model?.providerID && parentInfo.model?.id ? { ...parentInfo.model, modelID: parentInfo.model.id } : null) ??
    toDeliverModel(await deps.chatModel?.(parentSessionID));
  if (!model) return { ok: false, error: "Name the model this should run on." };
  const chatModel = chatModelMark(agent);
  const gone = await unavailableModel(model, { agentName: "this command", chatModel }, deps);
  if (gone) return { ok: false, error: gone };
  const permissions = Array.isArray(parentInfo.permissions) ? parentInfo.permissions : [];
  const name = commandDisplayName(command, args);
  const modelString = `${model.providerID}/${model.modelID}`;

  // (a) Register FIRST, under the lock that also enforces the cap and nesting.
  const reg = await jobsLock.runExclusive(async () => {
    const jobs = await load();
    const refused = refusal(jobs);
    if (refused) return refused;
    const t = now();
    const commandId = genId();
    const job = {
      id: commandId,
      rootJobId: commandId,
      name,
      prompt: name,
      model: modelString,
      requestedModel: modelString,
      chatModel,
      parentSessionID,
      parentDirectory,
      childSessionID: mintSessionId(),
      tmuxSession: owner.tmuxSession,
      windowIndex: null,
      worktree: null,
      branch: null,
      baseSha: null,
      origin: "command",
      link: null,
      actor: "user",
      sweepAllowanceMs: null,
      permission: null,
      status: "running",
      activity: null,
      createdAt: t,
      startedAt: t,
      finishedAt: null,
      result: null,
      error: null,
      filesChanged: null,
      engine: "v2",
      completionOwner: "manta",
      attempt: 1,
      launchState: "creating",
      submittedAt: null,
      completionMessageId: mintMessageId(),
      completionDelivery: null,
      agent,
      commandRun: { command, arguments: args, model, agent, ...(input.attachments?.length ? { attachments: input.attachments } : {}) },
      ...livenessFieldsAtLaunch(DEFAULT_CEILING_MS),
    };
    jobs.push(job);
    inLaunch.add(job.id); // from the moment it exists: a sweep must never read it as cut off
    try {
      await save(jobs);
      deps.liveness?.rootChanged(job);
    } catch (e) {
      inLaunch.delete(job.id);
      throw e;
    }
    publish?.({ kind: "delegate.updated", payload: { id: job.id, status: "running", launchState: "creating" } });
    return { ok: true, job };
  });
  if (!reg.ok) return reg;
  try {
    return await launchRegistered(reg.job, { owner, parentSessionID, parentDirectory, agent, model, permissions, name }, deps);
  } finally {
    inLaunch.delete(reg.job.id);
  }
}

// Steps (b)–(c) of startCommandJob, for a job already registered.
async function launchRegistered(job, { owner, parentSessionID, parentDirectory, agent, model, permissions, name }, deps) {
  const { newWindow, stampOwner, now = () => Date.now() } = deps;

  // (b) the child session
  let child;
  await deps.notesTrial?.roundStarted(job);
  try {
    child = await createChildOf({
      directory: parentDirectory,
      id: job.childSessionID,
      parentID: parentSessionID,
      title: name,
      agent,
      model,
      permissions,
    }, { wanted: parentDirectory }, deps);
  } catch (e) {
    if (isDefiniteRefusal(e)) {
      await removeJobRecord(job.id, deps);
      return { ok: false, error: String(e?.message ?? e) };
    }
    const kept = (await patchJob(job.id, { launchState: "uncertain" }, deps)) ?? job;
    return { ok: true, job: kept, uncertain: true };
  }

  // …then the window / sidebar row
  let windowIndex = null;
  try {
    const created = await newWindow({
      sessionName: owner.tmuxSession,
      windowName: windowNameFor(name),
      cwd: child?.directory || parentDirectory, // (the parent chat's folder, moved when it had been deleted)
      chatMode: true,
      existingSessionId: job.childSessionID,
      oc: deps.oc,
    });
    windowIndex = created.windowIndex ?? null;
  } catch (e) {
    // The child exists but nothing was sent: undo it all, report.
    await rollbackLaunch(job, deps);
    return { ok: false, error: String(e?.message ?? e) };
  }
  if (stampOwner && windowIndex != null) {
    try {
      await stampOwner(owner.tmuxSession, windowIndex, "job");
    } catch {
      /* advisory */
    }
  }

  // (c) persist submittedAt BEFORE sending; never rewritten for this attempt.
  job = (await patchJob(job.id, { windowIndex, launchState: "submitting", submittedAt: now() }, deps)) ?? job;
  return submitCommand(job, deps);
}

// The liveness / progress fields a Manta-owned record is born with (spec 2026-11-14 §5.1).
function livenessFieldsAtLaunch(ceilingMs) {
  return {
    ceilingMs,
    baseCeilingMs: ceilingMs,
    extensions: [],
    ceilingWarnedFor: null,
    endReason: null,
    endedBlocked: false,
    lastProgressAt: null,
    jobProgress: defaultJobProgress(),
  };
}

// ---- delegate jobs on V2 (Stage C1) ---------------------------------------
//
// Every job is a real V2
// child session: created under the parent with a client-minted id, moved into the
// job's worktree, given a window, and sent its opening prompt. It completes from the
// child's raw execution outcome (settleV2Job — the same evaluator B's wrapped runs
// use) and reports ONE result through N7, whatever route it takes to a terminal state.

/** The mode an Architect round is stamped with: build / plan (a lead's hand-off), routine (a monthly refresh), checkup (the weekly check-up: it only suggests), else unknown. */
export const architectModeOf = (mode) => (mode === "build" || mode === "plan" || mode === "routine" || mode === "checkup" ? mode : "unknown");

// The agent every delegate child runs. Today's jobs always ran the default agent; a
// child created under a parent would otherwise be free to inherit a plan-mode one.
const V2_JOB_AGENT = "build";

// ---- a specialist's task: autonomy settings (Agents Phase 3) ----------------

// An action the user set to "Never" also holds in every task that isn't a handed-off one (`specialist`, which has `jobRules`): a plain
// task, and a routine run whether or not it names an agent (autonomy.mjs `neverLimits`). Appended last, so an agent's own allows don't win.
const sameRule = (a, b) => a.permission === b.permission && a.pattern === b.pattern && a.action === b.action;
async function plainLimits(deps, directory) {
  try {
    return { ok: true, ...(await neverLimits(deps, directory)) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
// A plain task's ruleset without the "Never" rules appended to it (`neverRules`), to append the current ones; null when that leaves none.
function permissionBeforeNever(job) {
  if (!job.neverRules) return job.permission;
  const rest = (job.permission ?? []).filter((r) => !job.neverRules.some((n) => sameRule(r, n)));
  return rest.length > 0 ? rest : null;
}
const isWriterJob = (job) => (job?.isolation ?? (job?.worktree ? "worktree" : "none")) === "worktree";
// a Phase 1/2 specialist job: no autonomy snapshot, but it carries an agent's name and runs an `agent-<slug>` opencode agent
const isLegacySpecialist = (job) => job?.specialist !== true && !!job?.agentName && typeof job?.agent === "string" && job.agent.startsWith("agent-");

// The user's CURRENT autonomy settings through the injected reader. Fails closed: no reader, or one that throws, is a refusal.
async function currentAutonomyPolicy(deps) {
  if (typeof deps.autonomyPolicy !== "function") return { ok: false, error: SETTINGS_UNREADABLE };
  try {
    return { ok: true, policy: await deps.autonomyPolicy() };
  } catch {
    return { ok: false, error: SETTINGS_UNREADABLE };
  }
}

// The project's own commands for a task about to start (Phase 3c §8): a failing or absent reader is "none", never a refusal.
async function projectActionsFor(deps, directory) {
  try {
    const r = await deps.projectActions?.forTask?.({ directory });
    return { entries: Array.isArray(r?.entries) ? r.entries : [], promptEntries: Array.isArray(r?.promptEntries) ? r.promptEntries : [] };
  } catch {
    return { entries: [], promptEntries: [] };
  }
}

// A new specialist job: `input.autonomy.load()` then `check(policy)`, at the last moment before anything is created.
async function loadStartPolicy(input, deps) {
  const a = input?.autonomy;
  if (!a || typeof a.load !== "function") return { ok: false, error: SETTINGS_UNREADABLE };
  let policy;
  try {
    policy = await a.load();
  } catch {
    return { ok: false, error: SETTINGS_UNREADABLE };
  }
  let refusal = null;
  try {
    refusal = typeof a.check === "function" ? a.check(policy) : null;
  } catch {
    refusal = SETTINGS_UNREADABLE;
  }
  return refusal ? { ok: false, error: String(refusal) } : { ok: true, policy };
}

/**
 * The context report of a new task (contextReport.mjs): the AGENTS.md files opencode loads for the folder it runs in, the named parts
 * of its prompt that the caller says it carries (`input.contextParts`: seat brief, learned preferences, research rules, chat excerpt…),
 * the rest of the prompt as the request, and everything the launch wrapped around the prompt as the job boilerplate. Sizes only. A
 * failure to read the files never blocks the launch: the report then carries what is known without them.
 */
async function taskContextReport({ input, prompt, launchText, directory, now, deps }) {
  const given = (Array.isArray(input?.contextParts) ? input.contextParts : []).filter((p) => p && typeof p.kind === "string" && Number.isFinite(p.bytes) && p.bytes > 0);
  const inPrompt = given.filter((p) => !OUTSIDE_PROMPT_KINDS.has(p.kind)).reduce((n, p) => n + p.bytes, 0);
  const promptBytes = bytesOf(String(prompt ?? "").trim());
  let files = [];
  try {
    files = await (deps.contextFiles ?? ((dir) => instructionFiles({ directory: dir, home: deps.home })))(directory);
  } catch (e) {
    console.warn("[delegate] couldn't measure the instruction files of a new task:", e?.message ?? e);
  }
  return buildReport({
    now,
    files,
    parts: [
      ...given.map(({ kind, bytes, name }) => ({ kind, bytes, name })),
      { kind: "request", bytes: Math.max(0, promptBytes - inPrompt) },
      { kind: "job-boilerplate", bytes: Math.max(0, bytesOf(launchText) - promptBytes) },
    ],
  });
}

// ---- the queued record (a chat's launch that found the box full) ----
export const QUEUE_GONE = "QUEUE_GONE";
const launchAgentOf = (input) => (typeof input?.agent === "string" && input.agent.trim() ? input.agent.trim() : V2_JOB_AGENT);

// What a start needs from the launch's own input, kept on the record as plain data. The functions of the input (the autonomy check, the
// ownership check) are not data: the agents engine hands them back through `restoreQueuedInput` when the record starts.
function queuedInputOf(input) {
  const { prompt: _prompt, admit: _admit, autonomy: _autonomy, queueIfFull: _queue, queuedJobId: _id, machineOnly: _machine, ...rest } = input;
  return JSON.parse(JSON.stringify(rest));
}

// The record of a launch that waits for a slot: the launch's ids (minted now, kept by the start), what lists and cards show, and the plain
// data of its input. No child session, worktree, window, ruleset or opening prompt exists yet. A request-bound launch keeps its
// reservation (`launchState:"request-reserved"`, the request's operation stays `launching`); its code version's checkout is already prepared.
function queuedRecordOf({ input, prompt, name, tracked, requestedModel, now: t }) {
  // a launch that names its ids (the tracker's, a routine run's) keeps them while it waits: whoever minted them already holds the session id
  const pre = premintOf(input);
  const jobId = tracked?.operation.jobId ?? pre?.jobId ?? genId();
  return {
    ...askedFieldsOf({ input, prompt, name, jobId, tracked, requestedModel }),
    parentSessionID: input.parentSessionID,
    parentDirectory: input.parentDirectory,
    childSessionID: tracked?.operation.childSessionId ?? pre?.childSessionId ?? mintSessionId(),
    origin: "delegate",
    link: input?.link ?? null,
    actor: input?.actor ?? "user",
    ...(input?.specialist === true ? { specialist: true } : {}),
    rootJobId: jobId,
    ...askerFieldsOf(input),
    agent: launchAgentOf(input),
    engine: "v2",
    completionOwner: "manta",
    attempt: 1,
    status: "queued",
    queuedAt: t,
    launchState: tracked ? "request-reserved" : "queued",
    createdAt: t,
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
    completionMessageId: tracked?.operation.resultMessageId ?? pre?.completionMessageId ?? mintMessageId(),
    completionDelivery: null,
    launch: { messageId: tracked?.operation.launchMessageId ?? pre?.launchMessageId ?? mintMessageId() },
    queued: { input: queuedInputOf(input) },
  };
}

// What every launch record, queued or running, says about the work that was asked for: its id, the request it is bound to, its names and
// titles, what two launches are compared by (findDuplicateLaunch) and the project the work runs in (the lead's running-work list).
function askedFieldsOf({ input, prompt, name, jobId, tracked, requestedModel }) {
  return {
    id: jobId,
    ...(tracked ? { requestTracking: tracked.requestTracking, inputHash: tracked.inputHash, requestCheckout: tracked.checkout ?? null, cleanedUp: false } : {}),
    // started without a request because none could be attached (the work is never held for tracking)
    ...(!tracked && currentUntrackedLaunch() ? { requestUntracked: { reason: currentUntrackedLaunch().reason } } : {}),
    name,
    ...initialTitle(input, prompt),
    prompt,
    // the brief as its author wrote it, when the box wrapped more around it: what a line tie reads (asks/ties.mjs)
    ...(input?.taskBrief && input.taskBrief !== prompt ? { taskBrief: input.taskBrief } : {}),
    // files attached to the task: exactly these go to a machine with it
    ...(input?.attachedFiles?.length ? { attachedFiles: input.attachedFiles } : {}),
    ...(briefKeyOf(input?.taskBrief ?? prompt) ? { briefKey: briefKeyOf(input?.taskBrief ?? prompt) } : {}),
    ...(typeof input?.projectKey === "string" && input.projectKey ? { projectKey: input.projectKey } : {}),
    model: requestedModel ?? null,
    requestedModel: requestedModel ?? null,
    ...(input?.chatModel ? { chatModel: input.chatModel } : {}),
    ...(input?.effort ? { effort: input.effort } : {}),
  };
}

// What every launch record says about who asked and where the task is placed: a task an agent started from its own conversation (the project it
// runs in, where it started, the project its knowledge pin must be — the launch is refused otherwise), the agent and the request, what the topics'
// floor reads (topics/floor.mjs: the topic the launch named, the user message its turn answers, the tracker item it named) and what admission
// reads later (where the agent works, who asked, whether it may open a PR).
function askerFieldsOf(input) {
  return {
    ...(seatAddedOf(input?.project, "slug", "name") ? { project: seatAddedOf(input.project, "slug", "name") } : {}),
    // "lead-handoff": the lead handed it to a project other than its chat's (agents `handoff` with `project`)
    ...(input?.startedFrom === "agent-chat" || input?.startedFrom === "lead-handoff" ? { startedFrom: input.startedFrom } : {}),
    ...(typeof input?.knowledgeProject === "string" && input.knowledgeProject ? { knowledgeProject: input.knowledgeProject } : {}),
    ...(typeof input?.agentName === "string" && input.agentName ? { agentName: input.agentName } : {}),
    ...(typeof input?.request === "string" && input.request ? { request: input.request } : {}),
    ...topicStampOf(input),
    // a routine run's own task (routines as background jobs of the project chat): the run whose report it files
    ...(routineRefOf(input) ? { routine: routineRefOf(input) } : {}),
    ...itemRefOf(input),
    ...askRefOf(input),
    ...(input?.isolation === "worktree" || input?.isolation === "none" ? { isolation: input.isolation } : {}),
    ...(input?.requestedBy === "manta" ? { requestedBy: "manta" } : {}),
    ...(input?.allowPr === false ? { allowPr: false } : {}),
    // the lead kept it on the box (needs Docker, a private network, or the user said so): no machine takes it, nor its follow-ups
    ...(input?.onBox === true ? { onBox: true } : {}),
  };
}

const queuedIdsOf = (stub) => ({ jobId: stub.id, childSessionId: stub.childSessionID, launchMessageId: stub.launch?.messageId, completionMessageId: stub.completionMessageId });

// The request-bound launch's ticket for a queued record that starts now (there is no live call any more): the operation's ids and the
// reservation come off the record; the operation is already `launching`, so beginning the launch is a no-op.
function queuedTicketOf(stub, deps) {
  return {
    operation: { jobId: stub.id, childSessionId: stub.childSessionID, launchMessageId: stub.launch?.messageId, resultMessageId: stub.completionMessageId },
    inputHash: stub.inputHash,
    requestTracking: stub.requestTracking,
    checkout: stub.requestCheckout ?? null,
    delivery: deps.requestDelivery,
    beginLaunch() {},
    abandonLaunch() {},
  };
}

/**
 * Register a delegate job and launch it (spec C1 steps 1–5).
 *
 * Everything before the first network call happens under the jobs lock: the nesting
 * and cap refusals, the worktree + branch, and the job record itself — registered
 * FIRST, with a minted child session id and result id, so every later step is
 * reconcilable by id. Then (outside the lock) launchDelegate runs create → move →
 * window → send. A definite refusal at any step undoes what was made; an UNKNOWN
 * outcome never rolls anything back (see launchDelegate).
 */
async function startJobV2({ input, prompt, parentSessionID, parentDirectory, requestedModel, effectiveModel }, deps) {
  const { load = loadJobs, save = saveJobs, publish, listProjects, gitRemoveWorktree, now = () => Date.now() } = deps;
  for (const dep of ["createChildSession", "moveSession", "sendChildPrompt", "newWindow", "listProjects"]) {
    if (typeof deps[dep] !== "function") return { ok: false, error: `background jobs are not wired in this server (${dep} is missing)` };
  }

  // A routine's run reports to its project chat, which may have no window (closed, maybe while the run waited in the queue). With no
  // workspace on the folder either, the job's window has nowhere to go: the chat gets a window back first (the agents engine opens one at a time).
  if (routineRefOf(input) && !input.targetProject && typeof deps.openSessionChat === "function") {
    const projects = await listProjects();
    if (!resolveChainOwner(projects, parentSessionID, deps) && !resolveDirectoryOwner(projects, parentDirectory)) {
      try {
        await deps.openSessionChat({ sessionId: parentSessionID });
      } catch (e) {
        return { ok: false, error: `Couldn't open the routine's chat: ${e?.message ?? e}` };
      }
    }
  }

  // A specialist's task (Agents Phase 3): the policy is read NOW — after any approval wait, before anything is
  // created — and that one object feeds the rules, the prompt and the snapshot below.
  const specialist = input?.specialist === true;
  const home = deps.home ?? homedir();
  let autonomyNow = null;
  let project = { entries: [], promptEntries: [] };
  let projectPatternsNow = [];
  if (specialist) {
    const loaded = await loadStartPolicy(input, deps);
    if (!loaded.ok) return loaded;
    autonomyNow = loaded.policy;
    if (isInsideMantaFolders(resolvePath(String(parentDirectory ?? "")), home)) return { ok: false, error: MANTA_FOLDER };
    project = await projectActionsFor(deps, parentDirectory);
    projectPatternsNow = buildProjectPatterns(project.entries);
    if (projectPatternsNow.error) return { ok: false, error: projectPatternsNow.error };
  }
  let limits = { rules: [], line: "" };
  if (!specialist) {
    limits = await plainLimits(deps, parentDirectory);
    if (!limits.ok) return { ok: false, error: limits.error };
  }

  // `reserved.id` is set once a request-bound launch wrote its reservation record. Everything from there to the job's own record
  // (the worktree, the prompt, the request preparation) runs before any child session exists, so a failure in it leaves nothing
  // started: the reservation is taken back at once (it would otherwise count as a running job forever) and the request is told the launch
  // never started — and, when the request's own preparation was the cause, that the work may start without it.
  const registerJob = async (reserved) => {
    let jobs;
    try {
      jobs = await (typeof input?.admit === "function" ? admitLoader(deps) : load)();
    } catch (e) {
      if (typeof input?.admit === "function") return { ok: false, error: ADMIT_STORE_ERROR };
      throw e;
    }
    // A task the queue is starting (`startQueued` alone sets `queuedJobId`): its record is already here, with its own ids, and it was admitted
    // when it was queued. Only the box-wide cap is asked again, under this lock.
    const queuedStub = typeof input?.queuedJobId === "string" ? jobs.find((j) => j.id === input.queuedJobId && isQueued(j)) ?? null : null;
    if (typeof input?.queuedJobId === "string" && !queuedStub) return { ok: false, code: QUEUE_GONE, error: "the queued task is no longer waiting" };
    // A launch a chat asked for (`queueIfFull`) that finds the box full is kept as a queued record instead of being refused
    let queueIt = false;
    let diskFull = false;
    // (`machineOnly`: a queued record offered to a machine, or a tracker launch the box has no slot for: it takes none of them, see `takeLocalSlot`)
    let machineOnly = !!queuedStub && input.machineOnly === true;
    if (queuedStub) {
      if (!machineOnly && jobs.filter(countsTowardCap).length >= maxRunningJobs()) return { ok: false, error: CAP_ERROR, stillQueued: true };
    } else {
      if (input?.queueIfFull === true) {
        // the same chat asking for the same work again gets the record it already has, with its place in line
        const queuedTwin = queuedTwinOf(jobs, { parentSessionID, agent: launchAgentOf(input), briefKey: briefKeyOf(input?.taskBrief ?? prompt), input });
        if (queuedTwin) return { ok: true, queued: true, duplicate: true, position: queuePositionOf(jobs, queuedTwin.id), job: queuedTwin };
      }
      // the same work is already going (decided under the registration lock, so two launches can't both pass it) — asked BEFORE the box-wide cap:
      // a duplicate on a full box is still a duplicate, and the lead must hear "already running", not "no slot"
      const twin = findDuplicateLaunch(jobs, { input, prompt, parentDirectory }, now());
      if (twin) return { ok: false, code: ALREADY_RUNNING, jobId: twin.job.id, error: twin.error };
      const refused = launchRefusal(jobs, parentSessionID, input, now());
      diskFull = !!(await deps.diskShortage?.(parentDirectory));
      if (diskFull) {
        // a nearly full disk: a chat's launch waits for space, any other is refused (the tracker asks again)
        if (refused && refused.error !== CAP_ERROR) return refused;
        if (input?.queueIfFull !== true || trackerRefOf(input)) return { ok: false, code: DISK_LOW_CODE, error: DISK_LOW_ERROR };
        queueIt = true;
      } else if (refused) {
        if (input?.queueIfFull === true && refused.error === CAP_ERROR && !trackerRefOf(input)) queueIt = true;
        else if (refused.error === CAP_ERROR && trackerMachine === "yes") machineOnly = true;
        else return trackerCapRefusal(trackerMachine, refused);
      } else if (input?.queueIfFull === true && jobs.some((j) => waitsForSlot(j, now()))) queueIt = true; // older queued work starts first: never jump the line
      if (notesLater) queueIt = true;
    }
    // The caller's admission check (a generic hook: a refusal leaves nothing allocated) runs BEFORE anything is allocated, so a
    // refusal leaves no record, worktree, branch or session id behind.
    if (typeof input?.admit === "function") {
      const refusal = await runAdmit(input.admit, jobs);
      if (refusal) return { ok: false, error: refusal };
    }
    const name = jobNameFor(input, prompt);
    const tracked = queuedStub?.requestTracking ? queuedTicketOf(queuedStub, deps) : currentRequestLaunch();
    // a launch carrying ids that already name a job is the same launch: never a second job
    const preminted = queuedStub ? queuedIdsOf(queuedStub) : premintOf(input);
    if (!queuedStub && input?.premint !== undefined && !preminted) return { ok: false, error: "the launch carries ids that are not valid" };
    if (!queuedStub && preminted && jobs.some((j) => j.id === preminted.jobId || j.childSessionID === preminted.childSessionId)) return { ok: false, code: "ALREADY_STARTED", jobId: preminted.jobId, error: "a task with these ids already exists" };

    // The box is full, or the project's notes can't be loaded right now: the launch is kept (its ids minted now, its reservation kept for a request-bound one) and nothing is created —
    // no child, worktree or window. `startQueued` starts it with the same ids when a slot frees.
    if (queueIt) {
      if (tracked) {
        await tracked.delivery.validateDirectory(parentDirectory, tracked.requestTracking);
        tracked.beginLaunch();
        if (jobs.some((j) => j.id === tracked.operation.jobId)) return { ok: false, code: "START_UNKNOWN", error: "The request launch already has a reservation; reconcile it before continuing" };
      } else currentUntrackedLaunch()?.beginLaunch?.();
      const waiting = { ...queuedRecordOf({ input, prompt, name, tracked, requestedModel, now: now() }), ...(notesLater ? { notesRetryAt: now() + NOTES_RETRY_MS } : {}), ...(diskFull ? { waitReason: "disk" } : {}) };
      await save([...jobs, waiting]);
      if (tracked) reserved.id = waiting.id;
      publish?.({ kind: "delegate.updated", payload: { id: waiting.id, status: "queued", launchState: waiting.launchState } });
      return { ok: true, queued: true, position: queuePositionOf([...jobs, waiting], waiting.id), job: waiting };
    }

    // Which workspace hosts the window — resolved before anything is created.
    let tmuxSession = input?.targetProject ?? null;
    if (!tmuxSession) {
      // the asking chat's own window; failing that (it has none) the workspace that holds the folder the work is for
      const projects = await listProjects();
      const owner = resolveChainOwner(projects, parentSessionID, deps) ?? resolveDirectoryOwner(projects, parentDirectory) ?? mainConversationOwner(projects, parentSessionID, deps);
      if (!owner) return { ok: false, error: `could not resolve the tmux session owning ${parentSessionID}` };
      tmuxSession = owner.tmuxSession;
    }

    if (tracked && !queuedStub) {
      await tracked.delivery.validateDirectory(parentDirectory, tracked.requestTracking);
      tracked.beginLaunch();
      const prior = jobs.find((j) => j.id === tracked.operation.jobId);
      if (prior) return { ok: false, code: "START_UNKNOWN", error: "The request launch already has a reservation; reconcile it before continuing" };
      // BEFORE git/worktree/session effects. A crash here leaves an honest
      // reservation, not a new identity on retry. Only the request reconciler
      // may adopt it; the ordinary unsent-launch recovery cannot guess.
      const reservation = { id: tracked.operation.jobId, childSessionID: tracked.operation.childSessionId,
        inputHash: tracked.inputHash,
        parentSessionID, parentDirectory, requestTracking: tracked.requestTracking,
        engine: "v2", origin: "delegate", completionOwner: "manta", status: "running",
        launchState: "request-reserved", launch: { messageId: tracked.operation.launchMessageId },
        completionMessageId: tracked.operation.resultMessageId, createdAt: now(), startedAt: now() };
      jobs.push(reservation);
      await save(jobs);
      reserved.id = reservation.id;
    } else if (!queuedStub) currentUntrackedLaunch()?.beginLaunch?.();
    // (minted before the worktree: the lock the worktree is created with names the job)
    const jobId = tracked?.operation.jobId ?? preminted?.jobId ?? genId();
    // An agent with isolation "none" works read-only in the parent's own folder: no worktree is made at all.
    const readOnly = input?.isolation === "none";
    // With machines on, the record is written first and the machine asked (`placeTask`); the worktree is made only if the box keeps the task.
    const placing = deps.remote && input?.onBox !== true ? await machineBase({ input, parentDirectory, checkout: tracked?.checkout }, deps) : null;
    if (machineOnly && !placing) return { ok: false, error: CAP_ERROR, ...(queuedStub ? { stillQueued: true } : {}) };
    const wt = placing
      ? { worktree: null, branch: null, baseSha: placing.sha, branchedFrom: placing.from, cwd: parentDirectory }
      : readOnly
        ? { worktree: null, branch: null, baseSha: null, cwd: parentDirectory }
        : await prepareWorktree({ input, name, parentDirectory, checkout: tracked?.checkout, jobId }, deps);
    if (wt.refusal) return wt.refusal;
    const { worktree, branch, baseSha, branchedFrom, startedBare } = wt;
    // an editing task never runs under Manta's own folders: in its worktree, or in the folder itself when it has no worktree
    const editsIn = worktree ?? (readOnly ? null : parentDirectory);
    if (specialist && editsIn && isInsideMantaFolders(resolvePath(editsIn), home)) {
      if (worktree && gitRemoveWorktree) {
        try {
          await gitRemoveWorktree({ path: worktree, force: false });
        } catch {
          /* best-effort; the refusal is the headline */
        }
      }
      return { ok: false, error: MANTA_FOLDER };
    }
    // The opencode agent the child runs: an agent package's `agent-<slug>`, else the default.
    const jobAgent = typeof input?.agent === "string" && input.agent.trim() ? input.agent.trim() : V2_JOB_AGENT;
    // An agent job brings its own ruleset unless the caller supplied one.
    // The Architect's task (Agents Phase 5A): only the agents engine passes `architect`; no other caller builds this input.
    const architectMode = specialist && input?.architect && typeof input.architect === "object" ? input.architect.mode : undefined;
    const architect = architectMode !== undefined;
    const baseChosen =
      input?.permission ??
      (architect
        ? null // the Architect's whole ruleset comes from buildArchitectRuleset (here and on every resume)
        : readOnly
        ? buildReadOnlyAgentRuleset({ agentDir: input?.agentDir })
        : input?.isolation === "worktree"
          ? buildWorktreeAgentRuleset()
          : null);
    // every specialist's task may research (also under a grant list edited on the approval card)
    const withResearch = specialist && !architect && baseChosen ? withResearchToolAllows(baseChosen) : baseChosen;
    // a job in its own worktree publishes and fetches through Manta (also under a grant list edited on the approval card)
    const withGit = !architect && !readOnly && input?.isolation === "worktree" && withResearch ? withGitToolAllows(withResearch) : withResearch;
    // (not a task started with explicit tool grants: those keep what they were granted. `input.secretTools`: a specialist's task
    // started with the standard grants (agents.mjs `startSpecialistTask`), or a relaunch of a task that had the tools)
    const secretTools = specialist && !architect && !readOnly && input?.isolation === "worktree" && (!input?.permission || input?.secretTools === true) && !!withGit && hasShell(withGit);
    const basePermission = secretTools ? withToolAllows(withGit, SECRET_TOOLS) : withGit;
    // A specialist's autonomy denies are appended ONCE, last, after the base selection (caller ruleset → approval-resolved
    // grants → read-only / worktree default); the base itself is kept so a resume can recompute the final ruleset.
    const agentDir = typeof input?.agentDir === "string" && input.agentDir ? input.agentDir : null;
    // The child session's id is minted before its rules: the rules name the secrets folder of exactly this session.
    const childSessionID = tracked?.operation.childSessionId ?? preminted?.childSessionId ?? mintSessionId();
    // #997's project files are opened only to a task whose `secret_provide` answers with their `projects/` path: one with the
    // secret tools (`secretTools`) is given copies under its own session folder instead (secretAccess.mjs `taskPath`).
    const projectSecrets = specialist && !architect && !secretTools
      ? await projectSecretsFor(deps, { workspace: tmuxSession, project: askerFieldsOf(input).project, parentDirectory })
      : [];
    let jobPermission = architect
      ? normalizeJobRuleset(buildArchitectRuleset({ policy: autonomyNow, agentDir, home, projectPatterns: projectPatternsNow, sessionID: childSessionID }), { allowQuestion: true })
      : specialist
        ? normalizeJobRuleset([...(basePermission ?? []), ...jobRules(autonomyNow, { base: basePermission ?? [], home, agentDir, projectPatterns: projectPatternsNow, sessionID: childSessionID, projectSecrets })], { allowQuestion: true })
        : basePermission;
    if (tracked) jobPermission = [...(jobPermission ?? []), ...REQUEST_TOOL_ALLOWS];
    {
      const allows = trackerAllows(input, { specialist, architect });
      if (allows.length) jobPermission = [...(jobPermission ?? []), ...allows];
    }
    // THE execution directory, resolved once and persisted: the worktree, or the
    // parent's own directory when none could be made and isolation isn't required.
    const executionDirectory = readOnly && tracked?.checkout ? tracked.checkout.directory
      : placing && tracked ? evidenceDirectory(jobId)
        : worktree ?? parentDirectory;
    if (readOnly && tracked?.checkout) jobPermission.push({ permission: "external_directory", pattern: `${executionDirectory}/**`, action: "allow" });
    // last, so no grant above wins over a "Never"
    if (limits.rules.length > 0) jobPermission = [...(jobPermission ?? []), ...limits.rules];

    const t = now();
    const launchModel = toDeliverModel(effectiveModel);
    const ceilingMs = initialCeilingMs({ sweepAllowanceMs: input?.sweepAllowanceMs, maxDurationMinutes: input?.maxDurationMinutes });
    const launchText = buildJobPrompt({
      prompt,
      worktree,
      branch,
      baseLine: describeBase(branchedFrom),
      ceilingMs,
      readOnly,
      canRun: !!routineRefOf(input),
      allowPr: input?.allowPr !== false,
      autonomy: specialist ? taskPromptSection(autonomyNow, project.promptEntries) : limits.line,
      specialist,
      machine: !!placing,
    }) + (tracked ? `\n\nRequest-bound attempt ${tracked.requestTracking.attemptId}.\nrequest_context lists this request's scoped inputs. Output that isn't committed is not recorded as a code version. This binding grants no permissions and never authorizes publication or deployment.\n` : "");
    const contextReport = await taskContextReport({ input, prompt, launchText, directory: executionDirectory, now: t, deps });
    const job = {
      ...askedFieldsOf({ input, prompt, name, jobId, tracked, requestedModel }),
      parentSessionID,
      parentDirectory,
      childSessionID,
      tmuxSession,
      windowIndex: null,
      worktree,
      branch,
      baseSha,
      // where the branch started and how that was decided (`{ ref, sha, source, note? }`): the first message says the same
      ...(branchedFrom ? { branchedFrom } : {}),
      // the task works in a folder that had no commit to branch from: its first commit is its code version (`endHead`)
      ...(startedBare ? { startedBare: true } : {}),
      origin: "delegate",
      link: input?.link ?? null,
      actor: input?.actor ?? "user",
      // the item and label this task serves, when the tracker's dispatcher started it
      ...(trackerRefOf(input) ? { tracker: trackerRefOf(input) } : {}),
      sweepAllowanceMs: input?.sweepAllowanceMs ?? null,
      permission: jobPermission,
      // a generic job (no agent, no grants): a machine gives it rules of its own (`standardRules`)
      ...(!specialist && !architect && !readOnly && !baseChosen ? { noOwnRules: true } : {}),
      ...(secretTools ? { secretTools: true } : {}),
      ...(limits.rules.length > 0 ? { neverRules: limits.rules } : {}),
      ...(specialist
        ? {
            specialist: true,
            basePermission: basePermission ?? null,
            autonomyKey: policyKey(autonomyNow),
            autonomyPolicy: normalizePolicy(autonomyNow),
            projectPatterns: projectPatternsNow,
            ...(projectSecrets.length > 0 ? { projectSecrets } : {}),
            ...(agentDir ? { agentDir } : {}),
          }
        : {}),
      // the capability stamp (§4.2): the first job's own id is the root every continuation copies
      ...(architect ? { architect: { rootJobId: jobId, attempt: 1, mode: architectModeOf(architectMode) } } : {}),
      // the task this round belongs to (agent screens §6.1): its own id for the first round; continuations and resumes copy it
      rootJobId: jobId,
      // the shell-output cap trial's arm (from this job's own session id, or its task's first round's for a tracked follow-up) and task key
      // (shellCapTrial.mjs); a resume keeps them, and `launchDelegate` stamps them on the child
      ...shellCapStampOf({ from: input?.shellCapFrom, childSessionId: childSessionID, jobId }),
      // this launch placed the agent in a project it had no seat in (the run card says so)
      ...(seatAddedOf(input?.seatAdded) ? { seatAdded: seatAddedOf(input.seatAdded) } : {}),
      // what an agent's task says about who asked and where it is placed (see `askerFieldsOf`), and the seat it owes once its launch is confirmed
      ...askerFieldsOf(input),
      ...(seatAddedOf(input?.seatOwed) ? { seatOwed: seatAddedOf(input.seatOwed) } : {}),
      // never post this job's result (a refresh task runs under a headless session nobody reads); inherited by every round
      ...(input?.deliverResult === false ? { deliverResult: false } : {}),
      status: "running",
      activity: null,
      createdAt: t,
      startedAt: t,
      finishedAt: null,
      result: null,
      error: null,
      filesChanged: null,
      engine: "v2",
      completionOwner: "manta",
      attempt: 1,
      // the record it goes back to when no machine takes it and no slot is free (`takeLocalSlot`); only a launch that may be queued has one
      ...(placing && (queuedStub || input?.queueIfFull === true) ? { requeue: requeueOf(queuedStub ?? queuedRecordOf({ input, prompt, name, tracked, requestedModel, now: t })) } : {}),
      ...(queuedStub?.placeAttempt ? { placeAttempt: queuedStub.placeAttempt } : {}),
      // the tracker asks again with the same ids after a refusal, and a machine's key is used once: its row's try number names each ask
      ...(placing && trackerRefOf(input) && input.tracker.tries ? { placeAttempt: input.tracker.tries } : {}),
      ...(machineOnly ? { noSlot: true } : {}),
      launchState: placing ? "placing" : "creating",
      submittedAt: null,
      // minted once per JOB: a resume keeps it, so the job's one result has one id
      completionMessageId: tracked?.operation.resultMessageId ?? preminted?.completionMessageId ?? mintMessageId(),
      completionDelivery: null,
      agent: jobAgent,
      executionDirectory,
      // what the launch sends, persisted so a reconcile can finish a launch this
      // process never got to (and a resume reuses the first attempt's model)
      launch: {
        text: launchText,
        model: launchModel,
        messageId: tracked?.operation.launchMessageId ?? preminted?.launchMessageId ?? mintMessageId(),
      },
      // which instruction sources this task started with, and how big each is (spec 2026-11-30-project-context-architecture §4 step 1)
      contextReport,
      ...livenessFieldsAtLaunch(ceilingMs),
    };
    // (the copy it may go back to the queue as is this very task: an untracked one's ids were made just above, not by the queued record)
    if (job.requeue) Object.assign(job.requeue, { id: job.id, rootJobId: job.rootJobId, childSessionID: job.childSessionID, completionMessageId: job.completionMessageId, launch: { messageId: job.launch.messageId } });
    inLaunch.add(job.id); // from the moment it exists: a sweep must never read it as cut off
    let recordingRequest = false;
    try {
      if (tracked) {
        recordingRequest = true;
        if (placing && readsCheckout(job)) await evidenceCheckout(job, job.baseSha, deps);
        await tracked.delivery.jobPrepared(job);
        recordingRequest = false;
      }
      await save([...jobs.filter((j) => j.id !== job.id), job]);
      deps.liveness?.rootChanged(job);
    } catch (e) {
      inLaunch.delete(job.id);
      if (worktree && gitRemoveWorktree) {
        try {
          await gitRemoveWorktree({ path: worktree, force: false });
        } catch {
          /* best-effort; the failed save is the headline error */
        }
      }
      return { ok: false, error: String(e?.message ?? e), ...(recordingRequest ? { requestPreparationFailed: true } : {}) };
    }
    publish?.({ kind: "delegate.updated", payload: { id: job.id, status: "running", launchState: job.launchState } });
    return { ok: true, job };
  };
  // (looked up outside the jobs lock: it can take as long as `pinTimeoutMs`)
  const notesLater = input?.queueIfFull === true && !input?.queuedJobId && !trackerRefOf(input) && (await notesDelayed(input?.knowledgeProject, parentDirectory, deps));
  const trackerMachine = await trackerMachineRoom(input, deps);
  const launchTicket = currentRequestLaunch();
  const reg = await jobsLock.runExclusive(async () => {
    const reserved = { id: null };
    let out;
    try {
      out = await registerJob(reserved);
    } catch (e) {
      if (!reserved.id) throw e;
      out = { ok: false, error: String(e?.message ?? e) };
    }
    if (!reserved.id || out.ok) return out;
    // (a refused or failed tracked launch: no session was created; take the reservation back and say so)
    const { requestPreparationFailed, ...refusal } = out;
    try {
      await save((await load()).filter((j) => !(j.id === reserved.id && j.launchState === "request-reserved")));
    } catch (e) {
      // the record stays; the next reconcile finds a reservation no launch owns and takes it back
      console.warn(`[delegate] couldn't take back the reservation of ${reserved.id}:`, e?.message ?? e);
    }
    launchTicket.abandonLaunch({ reason: String(refusal.error ?? "the launch failed"), tracking: requestPreparationFailed === true });
    return refusal;
  });
  if (!reg.ok) return reg;
  // its item, before the first network call (a queued record has one too; a duplicate of a record that waits already has its own)
  if (!reg.duplicate) reg.job = await bindRunFor(reg.job, deps, { named: input?.itemRef });
  if (reg.queued) {
    // a machine takes it at once, without waiting for a slot of the box
    if (!reg.duplicate && deps.remote) {
      const taken = await startOnMachineNow(reg.job, { input, prompt, parentSessionID, parentDirectory, requestedModel, effectiveModel }, deps);
      if (taken) return taken;
    }
    // (older queued work may be waiting only because this call came first: the pass starts whatever a free slot can take)
    void startQueued(deps).catch((e) => console.warn("[delegate] starting queued work failed:", e?.message ?? e));
    return reg;
  }
  titleLater(reg.job, titleSourceText(input, prompt), deps);
  try {
    if (reg.job.launchState === "placing") return await placeTask(reg.job, deps, { input });
    return await launchDelegate(reg.job, deps, { mayWait: input?.queueIfFull === true || !!input?.queuedJobId });
  } finally {
    inLaunch.delete(reg.job.id);
  }
}

/**
 * A launch that was just queued, offered to a machine while the call still waits. null: it stays queued (no machine for it, or an older
 * queued record a machine can take goes first).
 */
async function startOnMachineNow(record, launch, deps) {
  if (record.waitReason === "disk" || (await machineRoom(record, deps)) !== "yes") return null;
  const jobs = (await (deps.load ?? loadJobs)()) ?? [];
  for (const older of queuedInOrder(jobs)) {
    if (older.id === record.id) break;
    if (!startingQueued.has(older.id) && (await machineRoom(older, deps)) === "yes") return null;
  }
  if (startingQueued.has(record.id)) return null;
  startingQueued.add(record.id);
  let res;
  try {
    const { admit: _admit, queueIfFull: _queue, ...input } = launch.input;
    res = await startJobV2({ ...launch, input: { ...input, queuedJobId: record.id, machineOnly: true } }, deps);
  } finally {
    startingQueued.delete(record.id);
  }
  if (res.ok) return res;
  // refused before anything started: the record still waits, and the queue pass deals with it
  const still = ((await (deps.load ?? loadJobs)()) ?? []).some((j) => j.id === record.id && isQueued(j));
  return still ? null : res;
}

/** `{project, projectName}` as the agents engine passes it (or the two named keys), or null. */
function seatAddedOf(v, a = "project", b = "projectName") {
  return v && typeof v === "object" && typeof v[a] === "string" && v[a] && typeof v[b] === "string" && v[b] ? { [a]: v[a], [b]: v[b] } : null;
}

/**
 * The seat a confirmed launch owed is settled: `seatOwed` is cleared and, only when the caller made the seat file, `seatAdded` says so
 * (the card reads "Added @dev to <project>"). Idempotent; `{ ok:false }` when the record is gone.
 */
async function settleSeat(id, { created = false } = {}, deps = {}) {
  const { load = loadJobs, save = saveJobs, publish } = deps;
  return jobsLock.runExclusive(async () => {
    const jobs = await load();
    const idx = jobs.findIndex((j) => j.id === id);
    if (idx === -1) return { ok: false };
    const { seatOwed, ...rest } = jobs[idx];
    if (!seatOwed) return { ok: true };
    jobs[idx] = { ...rest, ...(created && !rest.seatAdded ? { seatAdded: seatOwed } : {}) };
    await save(jobs);
    publish?.({ kind: "delegate.updated", payload: { id, status: jobs[idx].status, launchState: jobs[idx].launchState, activity: jobs[idx].activity } });
    return { ok: true };
  });
}

// The job's record, if it is still the running attempt this launch is for. A stop (or
// a timeout) that lands mid-launch ends the job; the launch must then not go on to
// give a finished job a window and a prompt.
async function launchStillWanted(job, deps) {
  const live = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === job.id);
  return !!live && live.status === "running" && live.childSessionID === job.childSessionID;
}

// A launch that stopped because the job was ended meanwhile: take back what it made
// (never the record — that now carries the job's terminal state and its one result).
async function dropHaltedLaunch(job, deps) {
  if (deps.deleteSession && job.childSessionID) {
    try {
      await deps.deleteSession(job.childSessionID);
    } catch (e) {
      console.warn(`[delegate] deleting the child of ${job.id} failed:`, e?.message ?? e);
    }
  }
  await closeJobWindow(job, deps);
  return { ok: false, error: "the job was stopped before it started" };
}

// What the create of a job's child session sends: built from the record alone, so the sweep can send the very same create again.
function childSessionInput(job) {
  return {
    directory: job.parentDirectory,
    id: job.childSessionID,
    parentID: job.parentSessionID,
    title: job.name,
    // OpenCode copies the parent's metadata onto a child created without its own, so a task started under a hidden parent (the tracker's
    // conversation, stamped `manta.internal`) would itself read as internal: the knowledge pin refuses such a session, and a launch
    // that must be pinned to its project is then undone. A job's child is its own session, whoever its parent is.
    // the shell-output cap trial's stamp (shellCapTrial.mjs); the plugin reads `shellCap` from here
    metadata: { manta: { ...(job.routine ? { routineId: job.routine.routineId, runId: job.routine.runId } : {}), ...shellCapMetadataOf(job) } },
    agent: job.agent,
    model: job.launch.model ?? undefined,
    // a job never waits on a person: a question it asks is answered at once with a note and kept for the user (the server captures it)
    permission: normalizeJobRuleset(job.permission, { allowQuestion: true }),
  };
}

/**
 * Every child session is created through here: a chat whose folder was deleted is moved first (parentFolder.mjs). Nowhere to move it is a
 * definite refusal; a move that got no answer is thrown like a create that got none.
 */
async function createChildOf(input, { wanted, project }, deps) {
  if (deps.parentFolders) {
    const { readSession, listActiveIds, moveSession, sleep, moveWait } = deps;
    const repaired = await ensureParentFolder({ sessionId: input.parentID, project, wanted }, { ...deps.parentFolders, readSession, listActiveIds, moveSession, sleep, moveWait });
    if (repaired.error) throw Object.assign(new Error(repaired.error), { status: 400 });
  }
  return deps.createChildSession(input);
}

/** What a job's own folder is to the repair of its parent chat's. */
const folderWantedBy = (job) => ({ wanted: job.parentDirectory, project: job.projectKey ?? null });

function logLostCreate(job, e) {
  console.warn(`[delegate] ${job.id}: the create of its session got no answer (${e?.code ?? e?.cause?.code ?? e?.status ?? e?.name}): ${String(e?.message ?? e)}`);
}

// ---- tasks on a machine (M1-F-split.md, "Seam 2") -------------------------
//
// `deps.remote` (absent when workers are off) runs a task's conversation on a machine; its record, result and follow-ups stay here.
// Every call passes the record with `place.key` = `${first job id}:${attempt}`, so asking twice for the same key is one run.

// (`placeAttempt`: a first launch that went back to the queue asks under a new number, its earlier key was given up)
const firstAttempt = (job) => job.placeAttempt ?? job.attempt ?? 1;
const placed = (job) => ({ ...job, place: { on: "machine", key: `${rootJobOf(job)}:${firstAttempt(job)}`, tried: firstAttempt(job) } });
// A key is used once: `place.tried` keeps the highest attempt ever asked for, also by a round that was refused.
// (`placeAttempt` - 1: asked for by a start that went back to the queue)
const nextAttempt = (job) => Math.max(onMachine(job) ? (job.place.tried ?? 1) : 1, job.attempt ?? 1, (job.placeAttempt ?? 1) - 1) + 1;
// What a round's place keeps of the one before: its conversation on the coordinator and, for a task that began here, where it was.
const PLACE_KEPT = ["conv", "bound", "boxSession", "boxWorktree"];
const roundPlace = (old) => ({
  on: "machine",
  key: `${rootJobOf(old)}:${nextAttempt(old)}`,
  tried: nextAttempt(old),
  ...Object.fromEntries(PLACE_KEPT.filter((k) => old.place?.[k] !== undefined).map((k) => [k, old.place[k]])),
});
/** The session a tracked task's request holds: not the machine's own, when it answers on another. */
const trackedSessionOf = (job) => job.place?.bound ?? job.childSessionID;
// A tracked task's end is recorded against the session its request reserved; a machine may answer with another.
const placeFor = (job, sessionId) =>
  job.requestTracking && job.childSessionID !== sessionId ? { ...job.place, bound: job.place.bound ?? job.childSessionID } : job.place;

const NOT_CONNECTED = "machines are not connected on this server";

// A tracked task on a machine has no folder here to read what it left, so its request receipts read a throwaway checkout of the
// commit in question, in Manta's own state folder. The rounds of one task share it, so it is used under one lock per task.
// (under MANTA_WORKTREE_ROOT when the box has one; a record keeps the folder it was given, so changing the root strands nothing)
const evidenceDirectory = (rootJobId) => requestCheckoutDir(rootJobId);
const readsCheckout = (job) => isRequestCheckout(job.executionDirectory, rootJobOf(job));
const checkoutOf = (job) => (readsCheckout(job) ? job.executionDirectory : evidenceDirectory(rootJobOf(job)));
const evidenceLocks = createKeyedMutex();

/** For the worktree GC: `fn` runs while nothing records in the task's checkout, after any launch that was making one has stored its record. */
export async function withRequestCheckout(rootJobId, fn) {
  await jobsLock.runExclusive(() => {});
  return evidenceLocks.runExclusive(rootJobId, fn);
}

async function evidenceCheckout(job, sha, deps) {
  const directory = checkoutOf(job);
  if (await pathExistsVia(deps, directory)) await deps.gitRun(["-C", directory, "checkout", "-q", "--detach", sha]);
  else await deps.gitRun(["-C", job.parentDirectory, "worktree", "add", "-q", "--force", "--detach", directory, sha]);
}

/** `force` false (the evidence isn't recorded): a checkout with uncommitted changes, or on a commit nothing else holds, stays. */
async function removeEvidenceCheckout(job, deps, { force = true } = {}) {
  const directory = checkoutOf(job);
  if (!(await pathExistsVia(deps, directory))) return;
  // another round of this task still works from it; its own end removes it
  if (((await peekJobs(deps)) ?? []).some((j) => j.id !== job.id && rootJobOf(j) === rootJobOf(job) && !isTerminal(j))) return;
  try {
    if (!force && !(await headIsReferenced((args) => deps.gitRun(["-C", directory, ...args])))) return;
    await deps.gitRun(["-C", job.parentDirectory, "worktree", "remove", ...(force ? ["--force"] : []), directory]);
  } catch (e) {
    console.warn(`[delegate] removing the request checkout of ${job.id} failed:`, e?.message ?? e);
  }
}

/** `requestDelivery.afterJobEnded`, with a task that ran on a machine shown where its commits end. */
async function endEvidence(job, deps) {
  if (!readsCheckout(job)) return deps.requestDelivery.afterJobEnded(job);
  await evidenceLocks.runExclusive(rootJobOf(job), async () => {
    let recorded = false;
    try {
      await evidenceCheckout(job, job.endHead ?? job.baseSha, deps);
      await deps.requestDelivery.afterJobEnded({ ...job, childSessionID: job.place?.bound ?? job.childSessionID });
      recorded = true;
    } finally {
      // the next try makes it again
      await removeEvidenceCheckout(job, deps, { force: recorded });
    }
  });
}

/**
 * The commit of the folder a read-only task reads, when the folder holds nothing else (`git status` empty, untracked files included):
 * a machine then has what the box has. Else null (logged): the task stays with the folder.
 */
async function folderCommit(directory, deps) {
  try {
    const git = gitFor(deps);
    const status = await git(["--no-optional-locks", "-C", directory, "status", "--porcelain", "--untracked-files=all", "--", ":(top)", ":(top,exclude).manta-deliver"]); // (what `deliver` hands over is no work)
    if (String(status?.stdout ?? "").trim()) {
      console.info(`[delegate] ${directory} holds work in no commit: a read-only task there runs on the box`);
      return null;
    }
    return String((await git(["-C", directory, "rev-parse", "--verify", "--quiet", "HEAD"]))?.stdout ?? "").trim() || null;
  } catch (e) {
    console.warn(`[delegate] couldn't read ${directory}; a read-only task there runs on the box:`, e?.message ?? e);
    return null;
  }
}

/** Where a task on a machine would start: a read-only one at its folder's commit, else the commit a local worktree would start from; or null (the box's own path says why). */
async function machineBase({ input, parentDirectory, checkout }, deps) {
  try {
    if (await startsInFolder(parentDirectory, deps)) return null;
    if (input?.isolation === "none") {
      const sha = await folderCommit(checkout?.directory ?? parentDirectory, deps);
      return sha ? { sha, from: null } : null;
    }
    if (checkout?.commitSha) return { sha: checkout.commitSha, from: null };
    const git = gitFor(deps);
    const repoRoot = String((await git(["-C", parentDirectory, "rev-parse", "--show-toplevel"]))?.stdout ?? "").trim();
    if (!repoRoot) return null;
    const base = typeof input?.base === "string" && input.base.trim() ? input.base.trim() : undefined;
    const from = await (deps.resolveJobBase ?? resolveJobBase)({ repoRoot, base, git });
    return { sha: from.sha, from };
  } catch (e) {
    console.warn(`[delegate] no base commit for a machine in ${parentDirectory}; the task runs on the box:`, e?.message ?? e);
    return null;
  }
}

/** Ask for a machine for a `placing` record. Accepted: `place` and the session in one write. Not accepted: the box, same record. */
async function placeTask(job, deps, local = {}) {
  const asked = placed(job);
  try {
    // (the machine's session has no folder here: its project's notes are pinned by the folder the work is for)
    await pinKnowledgeSession(deps, { ...job, executionDirectory: job.parentDirectory });
  } catch (e) {
    console.warn(`[delegate] ${job.id} runs on the box: ${e.message}`);
    return startOnBox(job, deps, local);
  }
  const standard = job.noOwnRules ? standardRules(job, deps) : null;
  if (!standard && !hasRules(job)) return startOnBox(job, deps, local); // never to a machine without rules
  await deps.notesTrial?.roundStarted(asked);
  const model = job.launch.model;
  const res = await deps.remote.launch(asked, {
    model,
    agent: job.agent,
    // (not kept on the record: the box, when it takes the task after all, reads the folder itself)
    prompt: job.isolation === "none" ? `${job.launch.text}\n\nThis task runs on a separate machine. ${job.routine ? COPY_NOTE_ROUTINE : COPY_NOTE}` : job.launch.text,
    // (a task on a machine has no subagents)
    permission: [...(standard ?? job.permission), { permission: "subagent", pattern: "*", action: "deny" }],
    baseCommit: job.baseSha,
  });
  if (!res.accepted) {
    console.info(`[delegate] ${job.id} runs on the box: ${res.why}`);
    return startOnBox(job, deps, local);
  }
  const now = (deps.now ?? (() => Date.now()))();
  const next = await patchJob(
    job.id,
    (j) => ({ place: placeFor(asked, res.sessionId), childSessionID: res.sessionId, launch: { ...j.launch, model }, launchState: "running", submittedAt: now, ...(standard ? { permission: standard, noOwnRules: undefined } : {}), ...(job.noSlot ? { noSlot: undefined } : {}) }),
    deps,
    { onlyIf: (j) => j.status === "running" && j.launchState === "placing" },
  );
  // stopped while the machine was being asked: the record has ended, so only the machine is told
  if (!next) {
    const dropped = dropPlacement({ ...asked, childSessionID: res.sessionId }, deps);
    if (local.input) await dropped; // (without a call waiting this is the settle pass, which must not wait)
    return { ok: false, error: "the job was stopped before it started" };
  }
  deps.liveness?.rootChanged(next);
  // (it held a slot of the box while the machine was asked)
  if (!job.noSlot) void startQueued(deps).catch((e) => console.warn("[delegate] starting queued work failed:", e?.message ?? e));
  if (next.pauseRequested) await deps.remote.pause(next);
  return { ok: true, job: (await showWindow(next, deps)) ?? next };
}

/** The task's window on the box, as a local task's. The run already exists, so a window that can't be made does not undo it. */
async function showWindow(job, deps) {
  try {
    const win = await ensureContinuationWindow(job, job.parentDirectory, deps);
    return await patchJob(job.id, { tmuxSession: win.tmuxSession, windowIndex: win.windowIndex }, deps);
  } catch (e) {
    const note = `No window could be opened for this task: ${String(e?.message ?? e)}`;
    console.warn(`[delegate] ${job.id}: ${note}`);
    const at = (deps.now ?? (() => Date.now()))();
    return patchJob(job.id, (j) => ({ jobProgress: addMilestone(withLivenessDefaults(j).jobProgress, note, at) }), deps);
  }
}

/** Today's launch for a record written before any worktree: make it, then launch as any local task. */
async function startOnBox(job, deps, { input } = {}) {
  const checkout = job.requestCheckout; // the code version it is pinned to: a queued start has no launch ticket to read it from
  // (after a restart there is no call any more: the record has the commit and the isolation the worktree is made from)
  const from = input ?? { base: job.baseSha, isolation: job.isolation };
  const fail = async (refusal) => {
    // (no call is waiting any more: the task was reported as started, so it ends with its one result; a tracker's placement cut off by a
    // restart that found no room was never reported, so it leaves nothing and the tracker asks again)
    if (!input && !(job.tracker && job.launchState === "placing" && refusal.error === CAP_ERROR)) {
      await finishV2Job(job, "failed", `could not start: ${refusal.error}`, deps);
      return refusal;
    }
    await removeJobRecord(job.id, deps);
    dropRunOf(job.id, deps);
    settleRefusedLaunch(job, String(refusal.error), true);
    return refusal;
  };
  if (job.noSlot) {
    const slot = await takeLocalSlot(job.id, deps);
    if (slot.queued) return slot;
    if (slot.full) return fail({ ok: false, error: CAP_ERROR });
    if (!slot.job) return { ok: false, error: "the job was stopped before it started" };
    job = slot.job;
  }
  const readOnly = job.isolation === "none";
  let wt;
  try {
    wt = readOnly
      ? { worktree: null, branch: null, baseSha: null, cwd: job.parentDirectory }
      : await prepareWorktree({ input: from, name: job.name, parentDirectory: job.parentDirectory, checkout, jobId: job.id }, deps);
  } catch (e) {
    return fail({ ok: false, error: String(e?.message ?? e) });
  }
  if (wt.refusal) return fail(wt.refusal);
  const home = deps.home ?? homedir();
  if (job.specialist === true && wt.worktree && isInsideMantaFolders(resolvePath(wt.worktree), home)) {
    await deps.gitRemoveWorktree?.({ path: wt.worktree, force: false });
    return fail({ ok: false, error: MANTA_FOLDER });
  }
  const executionDirectory = readOnly && checkout ? checkout.directory : (wt.worktree ?? job.parentDirectory);
  const where = wt.worktree ? boxWhere(wt.worktree, wt.branch) : "";
  const next = await patchJob(
    job.id,
    (j) => ({
      worktree: wt.worktree,
      branch: wt.branch,
      baseSha: wt.baseSha,
      branchedFrom: wt.branchedFrom ?? undefined,
      ...(wt.startedBare ? { startedBare: true } : {}),
      executionDirectory,
      launch: { ...j.launch, text: j.launch.text.replace(MACHINE_WHERE_WAS, where).replace(MACHINE_WHERE_NEXT, where).replace(MACHINE_WHERE, where) },
      launchState: "creating",
    }),
    deps,
    { onlyIf: (j) => j.status === "running" },
  );
  if (next?.requestTracking && readsCheckout(job)) {
    await removeEvidenceCheckout(job, deps);
    try {
      await deps.requestDelivery?.jobPrepared(next); // the receipt again: the work starts in the worktree now
    } catch (e) {
      console.warn(`[delegate] ${job.id}: its request receipt couldn't be moved to the worktree:`, e?.message ?? e);
    }
  }
  if (!next) {
    if (wt.worktree) await deps.gitRemoveWorktree?.({ path: wt.worktree, force: false });
    return { ok: false, error: "the job was stopped before it started" };
  }
  return launchDelegate(next, deps, { reconciled: !input, mayWait: !!job.requeue }); // (`requeue`: a launch that may wait)
}

/** The queued record a placing one goes back to, without the prompt its own record holds. */
const requeueOf = ({ prompt: _prompt, ...queued }) => queued;

/**
 * Before the box takes a task that holds none of its slots (`noSlot`): one of them, under the lock, when one is free and no older queued
 * work waits for it. Else the record goes back to the queue, in the place it had. → `{ job }`, `{ ok, queued, position, job }`,
 * `{ full }` (a launch that can't be queued), or `{}` when the job is over.
 */
async function takeLocalSlot(id, deps) {
  const { load = loadJobs, save = saveJobs, publish, now = () => Date.now() } = deps;
  const out = await jobsLock.runExclusive(async () => {
    const jobs = (await load()) ?? [];
    const at = jobs.findIndex((j) => j.id === id && j.status === "running");
    if (at === -1) return {};
    const { noSlot: _noSlot, ...job } = jobs[at];
    const older = job.requeue && queuedInOrder(jobs).some((j) => waitsForSlot(j, now()) && j.queuedAt <= job.requeue.queuedAt);
    if (jobs.filter(countsTowardCap).length < maxRunningJobs() && !older && !(job.tracker && trackerLaneFull(jobs, now()))) {
      jobs[at] = job;
      await save(jobs);
      return { job };
    }
    if (!job.requeue) return { full: true };
    const { item, itemPending, itemPendingAt, itemSkip } = job;
    const waiting = {
      ...job.requeue,
      prompt: job.prompt,
      ...JSON.parse(JSON.stringify({ item, itemPending, itemPendingAt, itemSkip })),
      // a machine had accepted it, so its chat was told it started: stopping it now ends it with a result (`cancelQueuedJob`)
      ...(job.launchState === "box-fallback" ? { reportedStarted: true, baseSha: job.baseSha, ...(job.requestTracking ? { executionDirectory: job.executionDirectory } : {}) } : {}),
      placeAttempt: (job.place?.tried ?? firstAttempt(job)) + 1,
    };
    jobs[at] = waiting;
    await save(jobs);
    return { ok: true, queued: true, position: queuePositionOf(jobs, id), job: waiting, was: job };
  });
  if (!out.queued) return out;
  const { was, ...reply } = out;
  await backInLine(was, reply.job, deps);
  return reply;
}

/** What goes with a record that left a slotless start for the queue. */
async function backInLine(was, waiting, deps) {
  const { publish, now = () => Date.now() } = deps;
  machineRefused.set(was.id, now() + MACHINE_RETRY_MS);
  deps.liveness?.drop(was.id);
  if (was.requestTracking && readsCheckout(was)) await removeEvidenceCheckout(was, deps);
  publish?.({ kind: "delegate.updated", payload: { id: was.id, status: "queued", launchState: waiting.launchState } });
}

/**
 * A follow-up round that no machine took and the box has no slot for: the record it is in line as, in the same place. → `{ ok, queued, position, job }`,
 * or null when it was stopped or paused meanwhile.
 */
async function requeueRound(id, deps) {
  const { load = loadJobs, save = saveJobs } = deps;
  const out = await jobsLock.runExclusive(async () => {
    const jobs = (await load()) ?? [];
    const at = jobs.findIndex((j) => j.id === id && j.status === "running" && j.requeue);
    if (at === -1 || jobs[at].stopRequested || jobs[at].pauseRequested) return null;
    const job = jobs[at];
    const { item, itemPending, itemPendingAt, itemSkip } = job;
    const waiting = {
      ...job.requeue,
      prompt: job.prompt,
      ...JSON.parse(JSON.stringify({ item, itemPending, itemPendingAt, itemSkip })),
      ...(job.place ? { placeAttempt: job.place.tried + 1 } : {}),
      // (a key is used once: a round of a task on a machine asks under a new number when it starts)
      ...(job.requeue.place ? { place: { ...job.requeue.place, key: `${rootJobOf(job)}:${job.place.tried + 1}`, tried: job.place.tried + 1 } } : {}),
    };
    jobs[at] = waiting;
    await save(jobs);
    return { was: job, reply: { ok: true, queued: true, position: queuePositionOf(jobs, id), job: waiting } };
  });
  if (!out) return null;
  // (the attempt on the request this start reserved; a round that was reserved while it waited keeps its own)
  const reserved = out.was.requestTracking?.operationId;
  if (reserved && reserved !== out.was.requeue.requestTracking?.operationId) {
    try {
      deps.requestDelivery?.releaseRound?.(reserved);
    } catch (e) {
      console.warn(`[delegate] couldn't release the request tracking of the round ${id}:`, e?.message ?? e);
    }
  }
  await backInLine(out.was, out.reply.job, deps);
  return out.reply;
}

/**
 * A server killed while a task was being placed. `placing`: ask again with the same key, which answers what the first call did (one run).
 * `box-fallback`: its machine could not be prepared, so it only goes on the box.
 */
async function recoverPlacement(job, deps) {
  if (resuming.has(job.id)) return;
  resuming.add(job.id);
  try {
    if (job.launchState === "placing" && deps.remote) await placeTask(job, deps);
    else {
      if (onMachine(job)) job = await leaveMachine(job, deps);
      // (a Stop asked while the machine was still the record's ends the task here: it never starts on the box)
      if (job?.stopRequested) await finishV2Job(job, "stopped", "stopped by user", deps);
      else if (job) await startOnBox(job, deps);
    }
  } finally {
    resuming.delete(job.id);
  }
}

/** A task stopped while it was asking for a machine, then a restart: whatever run the ask made is stopped. */
async function dropStoppedPlacements(deps) {
  if (!deps.remote) return;
  for (const job of ((await peekJobs(deps)) ?? []).filter((j) => isTerminal(j) && j.launchState === "placing" && !inLaunch.has(j.id))) {
    void dropPlacement(placed(job), deps); // (not awaited: a silent coordinator must not hold the settle pass)
  }
}

/** Give up the run a stopped task asked for, so no machine stays for a task that never started. A failure is tried again by the sweep. */
async function dropPlacement(job, deps) {
  try {
    // ("running": the run is abandoned and its machine deleted; an ended task's `remove` keeps a machine that holds work)
    await deps.remote.remove({ ...job, status: "running" });
    await patchJob(job.id, { launchState: "never_started" }, deps);
  } catch (e) {
    console.warn(`[delegate] giving up the machine run of the stopped task ${job.id} failed (tried again):`, e?.message ?? e);
  }
}

/** `remote.stop` / `pause` / `remove`, with a failure answered rather than swallowed. */
async function tellMachine(job, name, deps) {
  try {
    const to = job.place?.local ? deps.local : deps.remote;
    if (!to) throw new Error(NOT_CONNECTED);
    const answer = await to[name](job);
    return { ok: true, ...(job.place?.local && answer?.withdrawn ? { withdrawn: true } : {}) };
  } catch (e) {
    console.warn(`[delegate] ${name} of ${job.id} did not reach its machine:`, e?.message ?? e);
    return { ok: false, interruptFailed: true, status: job.status, error: `couldn't ${name} the task's machine (${e?.message ?? e}). Try again` };
  }
}

/** Stop or pause a running task on a machine: the decision is stored first, the machine asked, and its result ends the round. */
async function askMachine(id, name, deps) {
  const flag = name === "stop" ? "stopRequested" : "pauseRequested";
  const job = await patchJob(id, { [flag]: true }, deps, { onlyIf: (j) => j.status === "running" });
  if (!job) return { ok: false, error: "job not running" };
  const told = await tellMachine(job, name, deps);
  // no worker had the run and none will: the task is this server's now, and so is the stop or pause
  if (told.withdrawn) return endWithdrawn(id, deps);
  if (told.ok) return { ok: true, job };
  await patchJob(id, { [flag]: false, ...(name === "stop" ? { stopTried: true } : {}) }, deps, { onlyIf: (j) => j.status === "running" });
  return told;
}

/**
 * A Stop or Pause of a local run that was closed before any worker had it: nothing was sent, so nothing will report it. The hand-over
 * may have cleared the place already; it sends nothing once a stop or pause is asked, so the task ends here in either order.
 */
async function endWithdrawn(id, deps) {
  const job = await patchJob(id, { place: undefined }, deps, { onlyIf: (j) => j.status === "running" && (j.stopRequested || j.pauseRequested) });
  if (job) await endTakenBack(job, deps);
  return { ok: true, job: await liveRecord(id, deps) };
}

/** Carries out a Stop, or a Pause of a task whose prompt never arrived, on a record that has just lost the local worker's place. */
async function endTakenBack(job, deps) {
  if (job.stopRequested) {
    const res = await stopJob(job.id, deps);
    if (!res.ok && (await liveRecord(job.id, deps))?.status === "running") throw new Error(res.error);
    return;
  }
  // (no turn is there to reach a tool boundary; a failed read may hide one, so it is interrupted too)
  await deps.abortSession?.(job.childSessionID);
  await finishV2Job(job, "failed", null, deps, { interrupted: true, detachTail: true });
}

const KEPT_HERE = "the lead kept it on the box";
const ONLY_THERE = "work of the task may be only on the machine it last ran on, so the box can't go on with it";

/** Put on the round's record which saved state its machine is offered, before it is sent: its result lets go of that one only. */
async function noteOfferedState(job, deps) {
  if (!job.place || job.isolation === "none" || !deps.keptWork) return job;
  let offered;
  try {
    offered = (await deps.keptWork.find(job.parentDirectory, rootJobOf(job)))?.sha;
  } catch (e) {
    console.warn(`[delegate] reading the saved work offered to ${job.id} failed; it won't be let go:`, e?.message ?? e);
  }
  if (offered === job.place.offered) return job;
  return (await patchJob(job.id, (j) => ({ place: { ...j.place, offered } }), deps)) ?? job;
}

/** The saved state a round was offered is let go once its files were in the round's folder and nothing of them is left there uncommitted. */
async function letGoOfSavedState(job, result, deps) {
  const git = result.git;
  const offered = job.place.offered;
  if (!offered || !deps.keptWork) return;
  if (git?.restored !== "applied" && git?.restored !== "there") return;
  if (["prepare-failed", "launch-failed", "cancelled-before-start"].includes(result.endCode) || git.halfRestored) return;
  if (!(git.delivered || git.commits === 0) || git.uncommitted?.count !== 0 || git.kept || git.left) return;
  try {
    const kept = await deps.keptWork.find(job.parentDirectory, rootJobOf(job));
    if (kept?.sha === offered) await deps.keptWork.retire(job.parentDirectory, rootJobOf(job));
  } catch (e) {
    console.warn(`[delegate] letting go of the saved work of ${job.id} failed; it stays:`, e?.message ?? e);
  }
}

/** Send a follow-up or resumed round to its task's machine. Turned down, it goes to the box only when nothing is left on a machine. */
async function startRemoteRound(job, deps, { reconciled = false, waited = false } = {}) { // `waited`: it was in line until now
  // a read-only round reads what the project's folder holds now: with work there in no commit, it stays with the folder
  let stays = null;
  if (job.isolation === "none" && job.launch.continuation && !job.launch.restore && !reconciled) {
    const sha = await folderCommit(job.parentDirectory, deps);
    // (a branch of the round's own: the folder may have left what an earlier round started from. It is on the machine only)
    if (sha) job = (await patchJob(job.id, { endHead: sha, branch: `${job.name}-${rootJobOf(job)}-${job.attempt}` }, deps)) ?? job;
    else stays = "its folder holds work in no commit";
  }
  // a tracked round's receipt: it starts where the last round's commits end
  if (!stays && job.requestTracking && job.launch.continuation && !reconciled) {
    try {
      await evidenceLocks.runExclusive(rootJobOf(job), async () => {
        await evidenceCheckout(job, job.endHead ?? job.baseSha, deps);
        await deps.requestDelivery.jobPrepared({ ...job, childSessionID: trackedSessionOf(job) });
      });
    } catch (e) {
      console.warn(`[delegate] the round ${job.id} couldn't be recorded on its request; it runs untracked:`, e?.message ?? e);
      deps.requestDelivery?.releaseRound?.(job.requestTracking.operationId);
      job = (await patchJob(job.id, { requestTracking: undefined, inputHash: undefined }, deps)) ?? job;
    }
  }
  await deps.notesTrial?.roundStarted(job);
  job = await noteOfferedState(job, deps);
  // never to a machine without rules; and not to the box instead, whose new session would be made from none
  const res = !hasRules(job) ? { accepted: false, why: NO_RULES }
    : job.onBox ? { accepted: false, why: KEPT_HERE }
    : stays ? { accepted: false, why: stays }
    : deps.remote ? await deps.remote.nextRound(job, { text: job.launch.text }) : { accepted: false, why: NOT_CONNECTED };
  if (!res.accepted) {
    const waiting = job.noSlot ? await requeueRound(job.id, deps) : null;
    if (waiting) return waiting;
    const toBox = () => roundToBox(job, res.why, deps, { reconciled });
    let here = hasRules(job) ? await toBox() : null;
    // (not back in line: it was stopped or paused meanwhile, which the box's side ends)
    if (here?.full && job.requeue) here = (await requeueRound(job.id, deps)) ?? (await toBox());
    if (here && !here.cant) return here;
    // (no answer says nothing about the task: a round from the line keeps its place and is asked again)
    if (here?.unread && waited && (await requeueRound(job.id, deps))) return { ok: false, unanswered: true, error: here.cant };
    // (that the round was to stay on the box is no reason: why the box can't take it is)
    const error = `couldn't send to the job: ${[res.why === KEPT_HERE && here ? null : res.why, here?.cant].filter(Boolean).join("; ")}`;
    if (job.launch.restore) {
      const { restore } = job.launch;
      await patchJob(job.id, { ...restore, place: { ...restore.place, tried: job.place.tried }, launch: restore.launch ?? null }, deps);
    } else if (reconciled) {
      // (the key goes back to the last round that ran; `tried` keeps this one closed)
      const ran = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === job.continues);
      if (ran?.place) await patchJob(job.id, { place: { ...job.place, key: ran.place.key } }, deps);
      await finishV2Job(job, "failed", error, deps);
    }
    else await rollbackContinuation(job, deps);
    return { ok: false, status: here?.full ? 409 : 500, error };
  }
  const now = (deps.now ?? (() => Date.now()))();
  const next = await patchJob(
    job.id,
    (j) => ({ place: placeFor(j, res.sessionId), childSessionID: res.sessionId, launchState: "running", submittedAt: now, launch: { ...j.launch, restore: undefined }, ...(j.isolation === "none" ? { branch: undefined } : {}), ...(j.requeue ? { noSlot: undefined, requeue: undefined } : {}) }),
    deps,
    { onlyIf: (j) => j.status === "running" },
  );
  if (!next) return { ok: false, status: 409, error: "that job was stopped before the new round started" };
  deps.liveness?.rootChanged(next);
  if (next.stopRequested) await deps.remote.stop(next);
  if (next.pauseRequested) await deps.remote.pause(next);
  // (a round that just left the box carries what was said before in its own message)
  if (res.fresh && next.launch.boxText === undefined) await tellFresh(next, deps);
  return { ok: true, job: (await showWindow(next, deps)) ?? next };
}

/** The earlier rounds in short, up to the message `until`; a read that fails is said, never left out. */
async function summaryOf(sessionId, deps, until) {
  try {
    const all = (await deps.listMessages(sessionId)) ?? [];
    const at = until ? all.findIndex((m) => m.info?.id === until) : -1;
    const text = earlierConversation(at < 0 ? all : all.slice(0, at));
    if (!text) return "";
    // it holds commands and error output: nothing is stored or sent that the secret scanner didn't see
    const safe = typeof deps.redactText === "function" ? await timeLimited(deps.redactText, readLimitOf(deps), "the secret scan", { takesOptions: false })(text) : null;
    return safe ? redactCommandSecrets(safe) : NO_SUMMARY;
  } catch (e) {
    console.warn(`[delegate] reading the earlier conversation of ${sessionId} failed:`, e?.message ?? e);
    return NO_SUMMARY;
  }
}

async function tellFresh(job, deps) {
  const note = [FRESH_NOTE, await summaryOf(job.childSessionID, deps, job.launch.messageId)].filter(Boolean).join("\n\n");
  try {
    await steerChild(job.childSessionID, note, `msg_${createHash("sha256").update(`${job.place.key}:fresh`).digest("hex").slice(0, 32)}`, deps);
  } catch (e) {
    console.warn(`[delegate] telling ${job.id} its conversation is new failed:`, e?.message ?? e);
    const at = (deps.now ?? (() => Date.now()))();
    await patchJob(job.id, (j) => ({ jobProgress: addMilestone(withLivenessDefaults(j).jobProgress, "The new machine was not told that the earlier conversation isn't loaded", at) }), deps);
  }
}

/** The commit a machine can go on from after a task's last round on the box: `branchForMachine`; a read-only task's is its folder's. */
const machineTipOf = (old, deps) => old.isolation === "none" ? folderCommit(old.parentDirectory, deps) : branchForMachine({ ...old, isolation: "worktree" }, { // (a generic job's record names none)
  git: async (args) => String((await deps.gitRun(args))?.stdout ?? ""),
  pathExists: (p) => pathExistsVia(deps, p),
  stillWorking: () => taskStillWorking(old, deps, { commandsOnly: true }),
});

/** What a follow-up runs on a machine with: the round's own model, else the box session's (it may have been switched in its window). */
const roundMachineModel = async (job, old, deps) =>
  job.launch?.model ?? toDeliverModel((await deps.readSession(old.childSessionID))?.session?.model);

/**
 * A follow-up of a task that ran on the box, given to a machine when one takes it and everything is on its branch. The machine gets a
 * new session: the box keeps the old one as it is. null: it goes on here, on the record as it is.
 */
async function roundToMachine(job, old, input, deps, inLine) {
  if (!deps.remote || input?.boxResume === true || input?.stayOnBox === true || job.onBox) return null;
  const standard = job.noOwnRules ? standardRules(job, deps) : null;
  // (rules tidied off the record with nothing to rebuild them from: it goes on here instead of being refused)
  if (!standard && !hasRules(job) && !canRebuildRules(old)) return null;
  const tip = await machineTipOf(old, deps);
  if (!tip) return null;
  const root = rootJobOf(job);
  try {
    // saved work goes with the round (`nextRound` offers it), but not when the box can't look: its folder stays
    if (job.isolation !== "none") await deps.keptWork?.find(job.parentDirectory, root);
  } catch (e) {
    console.warn(`[delegate] the round ${job.id} stays on the box:`, e?.message ?? e);
    return null;
  }
  const tried = Math.max(job.attempt, job.placeAttempt ?? 0); // (a key is used once: a round back from the line asks under a new number)
  const place = { on: "machine", key: `${root}:${tried}`, tried, conv: `job-${root}-${tried}`, boxSession: old.childSessionID, boxWorktree: job.worktree };
  const sessionId = mintSessionId();
  let rebuilt = null;
  let model;
  try {
    model = await roundMachineModel(job, old, deps);
    if (!model || (await deps.remote.room({ ...job, launch: { ...job.launch, model } })) !== "yes") return null;
    // a workspace of an earlier round that is still held has older files than the box's folder, and would be woken for this one
    if (job.isolation !== "none" && (await deps.remote.holds(root))) return null;
    if (!standard && !hasRules(job)) {
      rebuilt = await rebuiltRoundRules(old, job, sessionId, deps);
      if (!rebuilt.ok) {
        await rollbackContinuation(job, deps);
        return rebuilt;
      }
    }
    await pinKnowledgeSession(deps, { ...job, childSessionID: sessionId, executionDirectory: job.parentDirectory });
    // (the cleanup a finished task gets: it keeps a folder something is still using)
    if (job.worktree && (await pathExistsVia(deps, job.worktree)) && !(await cleanupTerminalJobLocked(old, { ...deps, keptWork: undefined })).cleanedUp) return null;
  } catch (e) {
    console.warn(`[delegate] the round ${job.id} stays on the box:`, e?.message ?? e);
    return null;
  }
  const summary = await summaryOf(old.childSessionID, deps);
  const next = await patchJob(
    job.id,
    (j) => ({
      place: placeFor({ ...j, place }, sessionId),
      childSessionID: sessionId,
      // (its rules about its own session's files name that session)
      ...(standard ? { permission: standard, noOwnRules: undefined } : rebuilt ? rebuilt.fields : { permission: j.permission.map((r) => ({ ...r, pattern: String(r.pattern).replaceAll(old.childSessionID, sessionId) })) }),
      worktree: null,
      executionDirectory: j.requestTracking ? evidenceDirectory(root) : j.parentDirectory,
      endHead: tip,
      ...(inLine && !j.requeue ? { requeue: requeueOf(inLine) } : {}),
      launch: { ...j.launch, model, boxText: j.launch.text, text: [j.launch.text, j.isolation === "none" ? FOLDER_ON_MACHINE : ON_MACHINE, summary].filter(Boolean).join("\n\n") },
    }),
    deps,
    { onlyIf: (j) => j.status === "running" },
  );
  if (!next) return { ok: false, status: 409, error: "that job was stopped before the new round started" };
  await closeJobWindowLocked(old, deps);
  return startRemoteRound(next, deps);
}

/**
 * A machine turned a follow-up round down: the box takes it, when everything the rounds before made is on the box's side of the branch
 * and a slot is free. A round stopped or paused meanwhile ends unsent. `{ cant }`: why it can't, with `full` when only a slot is missing,
 * `unread` when something didn't answer. null: not a follow-up.
 */
async function roundToBox(job, why, deps, { reconciled }) {
  if (!job.launch.continuation) return null;
  const read = async () => (await (deps.load ?? loadJobs)()) ?? [];
  const NO_SLOT = { full: true, cant: CAP_ERROR };
  const halted = (j) => j?.stopRequested || j?.pauseRequested;
  const noRoom = (live) => live.filter(countsTowardCap).length >= maxRunningJobs();
  const jobs = await read();
  const noTree = job.isolation === "none"; // (read-only: nothing of it is anywhere but the folder)
  if (!noTree && !allBackFromMachine(jobs, job)) return { cant: ONLY_THERE };
  const before = jobs.find((j) => j.id === job.continues);
  const fromMachine = offBox(before);
  const branch = noTree ? null : job.branch ?? `${job.name}-${rootJobOf(job)}`;
  const sessionId = job.place.boxSession ?? job.childSessionID;
  let worktree = noTree ? null : job.place.boxWorktree;
  let session;
  let summary = "";
  try {
    if (!noTree) worktree ??= deriveWorktree({
      repoRoot: String((await deps.gitRun(["-C", job.parentDirectory, "rev-parse", "--show-toplevel"]))?.stdout ?? "").trim(),
      name: branch,
      root: worktreeRootFromEnv(process.env),
      dirExists: existsSync,
      branchExists: () => false,
    }).path;
    if (fromMachine) {
      summary = await summaryOf(before.childSessionID, deps);
      // (before the session is given up: a round that waits is told of that conversation when it starts)
      const live = await read();
      if (!halted(live.find((j) => j.id === job.id)) && noRoom(live)) return NO_SLOT;
      // the coordinator gives the session up, so this box's OpenCode answers for it (also after a restart)
      await deps.remote?.remove({ ...before, status: "running" });
    }
    session = await deps.readSession(sessionId);
    if (session.state !== "found" && session.state !== "missing") return { unread: true, cant: "the box couldn't read the job's session" };
  } catch (e) {
    console.warn(`[delegate] the round ${job.id} can't move to the box:`, e?.message ?? e);
    return { unread: true, cant: `the box can't take it over (${e?.message ?? e})` };
  }
  const exists = session.state === "found";
  const text = job.launch.boxText ?? job.launch.text;
  let next = await jobsLock.runExclusive(async () => {
    const live = await read();
    const at = live.findIndex((j) => j.id === job.id && j.status === "running");
    if (at === -1) return null;
    if (halted(live[at]) && fromMachine) {
      if (live[at].requeue) {
        live[at] = { ...live[at], noSlot: undefined, requeue: undefined }; // (parked or ended: it is in no line)
        await (deps.save ?? saveJobs)(live);
      }
      return live[at];
    }
    if (!halted(live[at]) && noRoom(live)) return NO_SLOT;
    live[at] = {
      ...live[at],
      placeAttempt: live[at].place.tried + 1,
      place: undefined,
      // (a box round from here on, also when it is parked unsent: it takes a slot, and is in no line)
      noSlot: undefined,
      requeue: undefined,
      childSessionID: sessionId,
      worktree,
      branch,
      executionDirectory: worktree ?? job.parentDirectory,
      windowIndex: null,
      launchState: "creating",
      launch: { ...live[at].launch, boxText: undefined, continuation: exists, text: fromMachine ? [text, noTree ? FOLDER_ON_BOX : onBox(worktree), summary].filter(Boolean).join("\n\n") : text },
    };
    await (deps.save ?? saveJobs)(live);
    return live[at];
  });
  if (!next) return { cant: "it was stopped before the new round started" };
  if (next.full) return next;
  // (a follow-up being placed holds its earlier round's session: ending it must not wait for that lock)
  const end = () => endUnsentRound(next, deps, { resourcesHeld: !reconciled && next.childSessionID === before.childSessionID });
  if (onMachine(next)) return end();
  console.info(`[delegate] ${job.id} goes on on the box: ${why}`);
  if (readsCheckout(job)) await removeEvidenceCheckout(job, deps);
  if (next.stopRequested || next.pauseRequested) return end();
  if (exists) return runBoxRound(next, session.session?.directory || next.parentDirectory, deps);
  // no session of this task ever ran here: it is made as a first launch makes one
  const restored = noTree ? { ok: true } : await restoreWorktree(next, deps);
  if (!restored.ok) {
    await finishV2Job(next, "failed", `couldn't send to the job: ${restored.error}`, deps);
    return { ok: false, status: 409, error: `couldn't put that job's worktree back: ${restored.error}` };
  }
  if (!noTree) next = await tellAboutFolder(next, restored, deps);
  if (next.requestTracking) {
    try {
      await deps.requestDelivery.jobPrepared(next);
    } catch (e) {
      console.warn(`[delegate] the round ${next.id} couldn't be recorded on its request; it runs untracked:`, e?.message ?? e);
      deps.requestDelivery.releaseRound?.(next.requestTracking.operationId);
      await patchJob(next.id, { requestTracking: undefined, inputHash: undefined }, deps);
    }
  }
  return launchDelegate(next, deps, { reconciled: true });
}

/** The end of a round stopped or paused before its message was sent. */
async function endUnsentRound(job, deps, held) {
  // (a box round ends or parks in its worktree, which the move to a machine removed)
  const restored = onMachine(job) || !job.worktree || (await pathExistsVia(deps, job.worktree)) ? { ok: true } : await restoreWorktree(job, deps);
  if (!restored.ok) console.warn(`[delegate] couldn't put the worktree of ${job.id} back: ${restored.error}`);
  if (job.stopRequested) {
    await finishV2Job(job, "stopped", "stopped by user", deps, held);
    return { ok: false, status: 409, error: "that job was stopped before the new round started" };
  }
  if (!restored.ok) {
    const error = `couldn't put that job's worktree back: ${restored.error}`;
    await finishV2Job(job, "failed", error, deps, held);
    return { ok: false, status: 409, error };
  }
  await finishV2Job(job, "failed", null, deps, { ...held, interrupted: true }); // (with a pause asked, this parks it)
  return { ok: true, job: ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === job.id) };
}

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const oneLine = (text) => String(text).replace(/\s*[\r\n]+\s*/g, " ");
const NAMED_UNSAVED = 5;
const sizeText = (bytes) => (bytes >= 1 << 20 ? `${Math.round(bytes / (1 << 20))} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} bytes`);
const listed = (names, total) => `${names.map(oneLine).join(", ")}${total > names.length ? ` and ${total - names.length} more` : ""}`;

/** When the box's save `sha` goes, and the commit it was made over; an unknown one is left out. */
async function saveFacts(job, sha, deps) {
  try {
    const out = await deps.gitRun(["-C", job.parentDirectory, "log", "-1", "--format=%ct %P", sha]);
    const [, at, head] = /^(\d+) ([0-9a-f]{40})/.exec(String(out?.stdout ?? "")) ?? [];
    return at ? { until: day(Number(at) * 1000 + KEPT_MAX_AGE_MS), head } : {};
  } catch (e) {
    console.warn(`[delegate] the save of ${job.id} can't be read, so its date is not said:`, e?.message ?? e);
    return {};
  }
}

/**
 * What the lead is told about a result whose machine had files in no commit: what the box saved and until when, what it did not, and
 * until when the machine is kept. Otherwise the machine's own note (`result.note`). Counts are said only when they are exact.
 */
async function keptNote(job, result, deps) {
  const note = typeof result.note === "string" && result.note ? result.note : undefined;
  const git = result.git;
  const { count, files, stranded } = uncommittedFiles(git);
  const kept = git?.kept;
  const left = leftOut(git);
  // the box will fetch it by itself: said while that is still to come, and only of what isn't saved
  const retry = result.retry === true && !(kept && !left);
  const AGAIN = "Manta tries again by itself";
  if (!(count > 0) && !left) return retry && note ? `${note} Not saved yet: ${AGAIN}.` : note;
  const staysOn = workLeftOn(git); // the workspace stays for something
  // (a note with no date of its own says more than this could)
  if (note && staysOn && !Number.isFinite(result.keptUntil)) return note;
  const until = Number.isFinite(result.keptUntil) ? `its workspace is kept until ${day(result.keptUntil)}` : "the task's workspace may be kept, but until when is not known";
  const unsent = git.commits > 0 && !git.delivered;
  const commits = [unsent ? "Its commits could not be sent back." : "", stranded.length ? `Not on the task's branch: ${listed(stranded, stranded.length)}.` : ""].filter(Boolean);
  const named = left?.files.map((f) => f.path) ?? [];
  const missing = left ? listed(left.files.slice(0, NAMED_UNSAVED).map((f) => (f.bytes ? `${f.path} (${sizeText(f.bytes)})` : f.path)), left.count) : "";
  const out = [];
  if (!kept) {
    const unseen = named.filter((p) => !files.includes(p)); // (a clean status does not show them)
    if (!(count > 0)) out.push(...commits, retry ? `Not saved yet: ${missing}. ${AGAIN}; ${until}.` : `Not saved: ${missing}; ${until}.`);
    else {
      out.push(`${count} ${count === 1 ? "file is" : "files are"} in no commit (${listed(files.slice(0, NAMED_UNSAVED), count)}).`, ...commits);
      const these = unseen.length ? `: these and ${listed(unseen.slice(0, NAMED_UNSAVED), unseen.length)}` : "";
      out.push(retry ? `Not saved yet${these}${these ? "." : ":"} ${AGAIN}; ${until}.` : `Not saved${these}; ${until}.`);
    }
  } else {
    // every file is named, and each name is one file (a folder or a repository inside it is one name for many)
    const exact = git.uncommitted?.count === git.uncommitted?.paths.length && !files.some((p) => p.endsWith("/")) && !kept.notes?.some((n) => n.includes("its own commit history"));
    const allNamed = left && named.length === left.count && named.every((p) => files.includes(p));
    // something of the files is surely in the save: more of them than could be among those left out
    const some = !left || files.filter((p) => !p.endsWith("/") && !named.includes(p)).length > left.count - named.length;
    if (some) {
      const facts = await saveFacts(job, kept.sha, deps);
      const span = facts.until ? `until ${facts.until}` : "for 30 days";
      // (a follow-up gets the files where the task's branch is what they were saved over)
      const follows = Boolean(facts.head) && facts.head === git.headSha && (git.delivered || git.commits === 0);
      const differs = Boolean(facts.head) && !follows;
      const where = `saved on the box ${follows ? "" : `at \`${kept.sha}\` `}${span}`;
      const then = follows ? `; a follow-up starts with ${exact && !left && count > 1 ? "them" : "it"}` : "";
      if (!left) {
        if (differs) out.push(`Saved on the box at \`${kept.sha}\` ${span}.`);
        else out.push(!exact ? `What it left uncommitted is ${where}${then}.` : count === 1 ? `The file it left is ${where}${then}.` : `All ${count} files it left are ${where}${then}.`);
      } else if (exact && allNamed) out.push(`${count - left.count} of ${count} files ${count - left.count === 1 ? "is" : "are"} ${where}.`);
      else out.push(`Part of what it left is ${where}.`);
      if (differs) out.push("The task's branch differs, so a follow-up may start without these files.");
    }
    out.push(...commits);
    if (left) out.push(retry ? `Not saved yet: ${missing}. ${AGAIN}; ${until}.` : `Not saved: ${missing}; ${until}.`);
    else if (staysOn) out.push(`${until[0].toUpperCase()}${until.slice(1)}.`);
    if (some) out.push("Files git ignores are not saved.", ...(kept.notes ?? []).map((n) => `Note: ${oneLine(n)}.`));
  }
  if (result.also) out.push(result.also);
  return out.join(" ");
}

/** Files the task changed: its delivered commits (read on the box) and what it left uncommitted. null when git can't say. */
async function remoteFilesChanged(job, result, deps) {
  if (Number.isInteger(result.filesChanged)) return result.filesChanged;
  if (job.isolation === "none") return null;
  const git = result.git;
  const base = git?.baseSha ?? job.baseSha;
  if (!git?.headSha || !base || !git.delivered || typeof deps.gitRun !== "function") return null;
  try {
    const out = await deps.gitRun(["-C", job.parentDirectory, "diff", "--name-only", base, git.headSha]);
    const paths = new Set(String(out?.stdout ?? "").split("\n").filter(Boolean));
    const left = git.uncommitted;
    for (const p of left?.paths ?? []) paths.add(p);
    return paths.size + Math.max(0, (left?.count ?? 0) - (left?.paths?.length ?? 0));
  } catch (e) {
    console.warn(`[delegate] counting the files of ${job.id} failed:`, e?.message ?? e);
    return null;
  }
}

/** A result's reason as the arguments of the one terminal transition (`finishV2Job`). */
function endOfResult(job, result) {
  const { outcome, endCode } = result;
  const said = result.endReason || null;
  const interrupted = endCode === "agent-failed" && /the turn was interrupted/.test(`${said ?? ""} ${result.resultText ?? ""}`);
  if (!job.stopRequested && (outcome === "paused" || (job.pauseRequested && interrupted))) return { status: "failed", interrupted: true, pause: true };
  if (job.stopRequested || outcome === "stopped" || endCode === "cancelled-before-start") return { status: "stopped", error: "stopped by user" };
  // (a question's turn is interrupted on purpose: the stored decision wins)
  if (outcome === "done" || outcome === "blocked" || (interrupted && job.decision)) return { status: "done", blocked: outcome === "blocked" };
  if (endCode === "engine-lost" || endCode === "machine-lost") return { status: "failed", error: endCode === "machine-lost" ? LOST_MACHINE_MESSAGE : LOST_RUN_MESSAGE, interrupted: true, lostRun: true };
  if (endCode === "time-limit") return { status: "failed", error: `reached its time limit of ${formatDuration(withLivenessDefaults(job).ceilingMs)}`, endReason: "time-limit" };
  if (endCode === "stalled") return { status: "failed", error: said ?? stallMessage({}, ""), endReason: "stalled" };
  if (interrupted) return { status: "failed", error: "interrupted", interrupted: true };
  if (endCode === "launch-failed" || endCode === "prepare-failed") return { status: "failed", error: `could not start: ${said ?? endCode}` };
  return { status: "failed", error: said ?? (result.resultText || endCode) };
}

/**
 * The ending of a run on a machine. Resolves only once it is stored; a repeated or late result changes nothing (the record is no
 * longer running at that attempt). Throws to have it sent again.
 */
async function remoteResult(jobId, attempt, result, deps) {
  const jobs = (await (deps.load ?? loadJobs)()) ?? [];
  const job = jobs.find((j) => j.place?.key === `${jobId}:${attempt}`);
  if (!job) {
    // the run ended before its place was written (a restart): taken once it is. The "cancelled before start" of a refused ask is not.
    if (result.endCode !== "cancelled-before-start" && jobs.some((j) => j.id === jobId && j.status === "running" && j.launchState === "placing")) {
      throw new Error(`the run of ${jobId} is not recorded yet`);
    }
    return;
  }
  if (job.status !== "running") return;
  // a local run that never started: withdrawn because no worker took it in time (the prompt goes from here, so this ends nothing), or
  // stopped or paused, which may be heard here before the withdrawal's answer
  if (job.place.local && result.endCode === "cancelled-before-start") {
    if (job.stopRequested || job.pauseRequested) await endWithdrawn(job.id, deps);
    return;
  }
  // the local worker's result that today's path must finish: an engine that died (today's one automatic resume) or a session that moved on
  if (job.place.local && (result.endCode === "engine-lost" || deps.deferSettlement?.(job.childSessionID) || job.childSessionID !== job.place.session)) {
    await patchJob(job.id, { place: undefined }, deps, { onlyIf: (j) => j.status === "running" && j.place?.key === job.place.key });
    return;
  }
  if (result.endCode === "prepare-failed" && !job.continues && (job.attempt ?? 1) === 1 && !job.stopRequested) return prepareFailed(job, result, deps);
  const end = endOfResult(job, result);
  if (end.blocked) await patchJob(job.id, (j) => ({ jobProgress: { ...withLivenessDefaults(j).jobProgress, modelState: "blocked" } }), deps);
  if (end.status === "done") await runEndingGate(job, deps);
  const git = result.git;
  // (a read-only task made nothing: what its machine holds is not work, and no branch of it came back)
  const reads = job.isolation === "none";
  const said = offBox(job) && !reads ? await keptNote(job, result, deps) : undefined;
  const note = offBox(job) ? [said, result.notSent].filter(Boolean).join("\n") || undefined : undefined;
  const left = offBox(job) ? (reads ? false : leftOnlyThere(result)) : undefined;
  const savedUncommitted = left === false && !reads && endedUncommitted(result);
  // (part of this record never reached the box: no whole-record read may call its repeat safe. A run cancelled before its start did nothing)
  const incomplete = offBox(job) && result.complete === false && result.endCode !== "cancelled-before-start";
  const machine = result.machine ? await machineRecord(job, result.machine, true, deps) : null;
  const res = await finishV2Job(job, end.status, end.error ?? null, deps, {
    interrupted: !!end.interrupted,
    lostRun: !!end.lostRun,
    endReason: end.endReason ?? null,
    settledBy: "event",
    detachTail: true,
    ended: {
      pause: !!end.pause,
      text: result.resultText || "",
      // (a worker's failed turn names stopped commands only after the hour's wake)
      report: result.endCode === "agent-failed" && !!result.stoppedCommands?.length,
      endHead: /^[0-9a-f]{40}$/.test(git?.headSha ?? "") ? git.headSha : null,
      filesChanged: await remoteFilesChanged(job, result, deps),
      failure: offBox(job) ? remoteFailure(job, result) : undefined,
      fields: { ...(machine ? { machine } : {}), ...(incomplete ? { recordIncomplete: true } : {}), ...(typeof result.note === "string" && result.note ? { cutWarning: said ?? result.note } : {}), ...(git?.headSha ? { endHead: git.headSha } : {}), ...(git?.branch && !reads ? { branch: git.branch } : {}), place: { ...job.place, ...(note ? { note } : {}), ...(left === undefined ? {} : { onlyThere: left }), ...(savedUncommitted ? { uncommitted: true } : {}) } },
    },
  });
  if (!res.ok) throw new Error(`the result of ${job.id} was not stored: ${res.skipped}`);
  await letGoOfSavedState(job, result, deps);
}

/** A first attempt whose machine could not be prepared (nothing of the task ran) runs once on the box, on the same record. */
async function prepareFailed(job, result, deps) {
  console.info(`[delegate] ${job.id} runs on the box: its machine could not be prepared (${result.endReason ?? "no reason given"})`);
  // the decision first: whatever cuts the move off, the next pass goes on with it
  // (on its machine it holds none of the box's slots, and the move takes one only if one is free)
  const next = await patchJob(job.id, { launchState: "box-fallback", noSlot: true }, deps, { onlyIf: (j) => j.status === "running" && j.place?.key === job.place.key });
  if (next) await recoverPlacement(next, deps);
}

async function leaveMachine(job, deps) {
  await deps.remote.remove(job);
  await closeJobWindow(job, deps);
  return patchJob(job.id, { place: undefined, windowIndex: null, submittedAt: null }, deps, { onlyIf: (j) => j.status === "running" && j.place?.key === job.place.key });
}

/** A running task's progress, as its own `progress_report` and todo list would have written it. */
async function remoteProgress(jobId, progress, deps) {
  const job = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.status === "running" && onMachine(j) && rootJobOf(j) === jobId);
  if (!job) return;
  const now = (deps.now ?? (() => Date.now()))();
  await mutateJobProgress(job.id, deps, (cur) => {
    let jp = cur.jobProgress;
    if (progress.todos) jp = applyChecklist(jp, progress.todos, now);
    for (const m of progress.milestones ?? []) {
      const text = typeof m === "string" ? m : m?.text;
      if (text && !(jp.milestones ?? []).some((x) => x.text === text)) jp = addMilestone(jp, text, now);
    }
    if (progress.label) jp = { ...jp, label: String(progress.label).slice(0, 500), labelAt: now };
    return { jobProgress: jp, lastProgressAt: now };
  });
}

const USAGE_ROWS_KEPT = 1000; // the row ids remembered per task, far more than are ever sent again

/** One usage row of a run, added once to the usage of the job with that key. Resolves once stored. */
async function remoteUsage(key, row, deps) {
  const job = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.place?.key === key);
  if (!job) return;
  const t = row.tokens ?? {};
  const tokens = [t.input, t.output, t.reasoning, t.cacheRead, t.cacheWrite].reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0);
  const costUsd = Number.isFinite(row.usd) ? row.usd : null;
  await patchJob(
    job.id,
    (live) => {
      const jp = withLivenessDefaults(live).jobProgress;
      return {
        jobProgress: { ...jp, usage: mergeUsage(jp.usage, { tokens, costUsd, partial: costUsd === null }) },
        place: { ...live.place, usageRows: [...(live.place.usageRows ?? []), row.id].slice(-USAGE_ROWS_KEPT) },
      };
    },
    deps,
    { onlyIf: (j) => !j.place?.usageRows?.includes(row.id) },
  );
  deps.jobViews?.notify(job.id);
  // (a machine's usage can arrive after its round ended)
  if (deps.notesTrial) await deps.notesTrial.roundEnded(((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === job.id));
}

/**
 * What the box's own fetch of an ended task's work found, `key` being the run whose machine was fetched: a success updates the task's
 * record, a final failure is also told to its chat, once. Nothing the machine said is in either. Throws to have it sent again.
 */
async function remoteRescued(key, news, deps) {
  const job = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.place?.key === key);
  // (a read-only task made nothing; nobody is left to tell of a task whose record is gone)
  if (!job || job.isolation === "none" || job.status === "running") return;
  const until = day(news.deleteAt);
  let text;
  if (news.outcome !== "saved") {
    const many = Number.isInteger(news.left) && news.left > 0 ? ` ${news.left} of its files ${news.left === 1 ? "is" : "are"} still only there.` : "";
    text = `Manta tried again by itself and couldn't save everything this task left.${many} What is missing is deleted with its workspace on ${until}, unless the task is continued first.`;
  } else if (news.sha) {
    const facts = await saveFacts(job, news.sha, deps);
    const span = facts.until ? `until ${facts.until}` : "for 30 days";
    const commits = news.commitsElsewhere ? ` Not all its commits are on the task's branch, so its workspace is kept until ${until}.` : "";
    text = `Manta has since saved what this task left: saved on the box at \`${news.sha}\` ${span}. Files git ignores are not saved.${commits}`;
  } else text = "Manta has since looked through this task's workspace: nothing was left to save.";

  const saved = news.outcome === "saved";
  await patchJob(
    job.id,
    (live) => {
      const [first, ...rest] = String(live.place.note ?? "").split("\n");
      return {
        ...(live.cutWarning && live.cutWarning === first ? { cutWarning: text } : {}),
        place: {
          ...live.place,
          note: [text, ...rest].join("\n"),
          ...(saved ? { onlyThere: Boolean(news.commitsElsewhere), ...(news.sha ? { uncommitted: true } : {}) } : {}),
        },
      };
    },
    deps,
    { onlyIf: (j) => j.place?.key === key },
  );
  // (a result not yet posted carries the new words itself; a routine's chat gets its findings cards only)
  if (saved || job.completionDelivery === "pending" || job.routine || !job.parentSessionID) return;
  if (typeof deps.postSynthetic !== "function") throw new Error("no synthetic poster");
  const id = `msg_${createHash("sha256").update(`rescued:${key}`).digest("hex").slice(0, 32)}`;
  try {
    // (the same id however often the news comes: admitted once)
    await deps.postSynthetic(job.parentSessionID, {
      id,
      text: `[background job "${job.name ?? ""}": unsaved work]\n\n${text}`,
      description: "Unsaved work",
      metadata: { source: "freestyle" },
      delivery: "queue",
      resume: true,
    });
  } catch (e) {
    if (e?.status !== 404) throw e;
    console.warn(`[delegate] the chat of ${job.id} is gone: its unsaved work is not told there`);
  }
}

const WAITING_ROUND = "A message came after your last round ended: read it and act on it.";
const roundsForMessages = new Set(); // first job id: however many calls, one round

/** A message is waiting on the conversation of a task that has ended: one follow-up round. */
async function remoteWaiting(jobId, deps) {
  if (roundsForMessages.has(jobId)) return;
  roundsForMessages.add(jobId);
  try {
    const read = async () => newestRoundOf((await (deps.load ?? loadJobs)()) ?? [], jobId);
    let round = await read();
    // (running: the message reaches it or comes back after its result; paused: the resume takes it)
    if (!offBox(round) || !isTerminal(round)) return;
    if (round.completionDelivery === "pending") await deliverJobResult(round.id, deps);
    round = await read();
    const res = await continueJob(round.id, { prompt: WAITING_ROUND, sessionID: round.parentSessionID, requestedBy: "manta" }, deps);
    if (!res.ok) throw new Error(`no round for the waiting message of ${jobId}: ${res.error}`);
  } finally {
    roundsForMessages.delete(jobId);
  }
}

/**
 * Steps (b)–(c) of a delegate launch, for a job already registered (also a resume's):
 * create the child → move it into the execution directory (when that isn't where it
 * was created) → its window → persist submittedAt → send the opening prompt.
 *
 * A DEFINITE refusal (4xx) undoes what this launch made and reports it. An UNKNOWN
 * outcome (network, timeout, 5xx) on the create, the move or the send keeps
 * everything — child, worktree, window, record — marked `launchState:"uncertain"`:
 * no read proves the original request can't still be admitted, so the sweeper keeps
 * reconciling it instead.
 */
async function launchDelegate(job, deps, { reconciled = false, mayWait = false } = {}) { // `reconciled`: no call is waiting, so a refusal ends the task
  const { moveSession, newWindow, stampOwner, now = () => Date.now() } = deps;
  const uncertain = async () => {
    const kept = (await patchJob(job.id, { launchState: "uncertain" }, deps, { onlyIf: (j) => !isTerminal(j) })) ?? job;
    return { ok: true, job: kept, uncertain: true };
  };

  // (b) the child session — created under the parent, which places it at the parent's location.
  // A create that got no answer is sent once more at once: the same id makes one session however often it is asked for.
  let created = null;
  await deps.notesTrial?.roundStarted(job); // before the session can ask for its notes
  for (let attempt = 1; created === null; attempt++) {
    try {
      created = (await createChildOf(childSessionInput(job), folderWantedBy(job), deps)) ?? {};
    } catch (e) {
      if (isDefiniteRefusal(e)) {
        await abandonLaunch(job, String(e?.message ?? e), deps, { childExists: false, reconciled });
        return { ok: false, error: String(e?.message ?? e) };
      }
      logLostCreate(job, e);
      // (stopped while the create was in flight: it may have made the session)
      if (!(await launchStillWanted(job, deps))) return dropHaltedLaunch(job, deps);
      if (attempt === 2) return uncertain();
    }
  }

  // …into the execution directory. V2 applies a move as an inbox item run by an
  // execution of its own (which "succeeds" ~half a second later), so the prompt is
  // held back until the move has landed and that execution is over: otherwise its
  // outcome would read as the job finishing.
  // Where the child actually IS decides whether it needs moving: a parent that is
  // not at the job's own directory puts it elsewhere.
  const childDirectory = (typeof created?.directory === "string" && created.directory) || job.parentDirectory;
  const trimSlash = (d) => (d.length > 1 ? d.replace(/\/+$/, "") : d);
  if (job.executionDirectory && trimSlash(job.executionDirectory) !== trimSlash(childDirectory)) {
    if (!(await launchStillWanted(job, deps))) return dropHaltedLaunch(job, deps);
    try {
      await moveSession(job.childSessionID, job.executionDirectory);
    } catch (e) {
      if (isDefiniteRefusal(e)) {
        await abandonLaunch(job, String(e?.message ?? e), deps, { reconciled });
        return { ok: false, error: `could not move the session into its worktree: ${String(e?.message ?? e)}` };
      }
      return uncertain();
    }
    if (!(await awaitMoveApplied(job, deps))) return uncertain();
  }

  // …its window / sidebar row
  if (!(await launchStillWanted(job, deps))) return dropHaltedLaunch(job, deps);
  let windowIndex = null;
  try {
    const created = await newWindow({
      sessionName: job.tmuxSession,
      windowName: job.name,
      cwd: job.executionDirectory ?? job.parentDirectory,
      chatMode: true,
      existingSessionId: job.childSessionID,
      worktreePath: job.worktree ?? undefined,
      oc: deps.oc,
    });
    windowIndex = created.windowIndex ?? null;
  } catch (e) {
    await abandonLaunch(job, String(e?.message ?? e), deps, { reconciled });
    return { ok: false, error: String(e?.message ?? e) };
  }
  if (stampOwner && windowIndex != null) {
    try {
      await stampOwner(job.tmuxSession, windowIndex, "job");
    } catch {
      /* advisory */
    }
  }

  // (c) persist submittedAt BEFORE sending; never rewritten for this attempt. A job
  // that was ended while the window was being made gets nothing sent.
  // (in the same write, whether the local worker runs it: one record never says both)
  const place = !reconciled ? await deps.local?.claim(job) : null;
  const submitting = await patchJob(
    job.id,
    { windowIndex, launchState: "submitting", submittedAt: now(), ...(place ? { place } : {}) },
    deps,
    { onlyIf: (j) => j.status === "running" && j.childSessionID === job.childSessionID },
  );
  if (!submitting) return dropHaltedLaunch({ ...job, windowIndex }, deps);
  return submitCommand(submitting, deps, { reconciled, mayWait });
}

/**
 * Undo a delegate launch that was REFUSED before anything ran: the child (when it
 * exists), the window, the worktree and the record — or, for a resume, just put the
 * paused job back exactly as it was (its old window was never closed).
 */
// Resolves `true` when everything the launch made was taken back (a failed session delete or worktree removal leaves a leftover and
// answers `false`), so a caller never reports a launch as never started while a trace of it may remain.
async function rollbackDelegateLaunch(job, deps, { childExists = true } = {}) {
  let complete = true;
  if (childExists && deps.deleteSession && job.childSessionID) {
    try {
      await deps.deleteSession(job.childSessionID);
    } catch (e) {
      complete = false;
      console.warn(`[delegate] deleting the child of ${job.id} failed:`, e?.message ?? e);
    }
  }
  await closeJobWindow(job, deps);
  const restore = job.launch?.restore;
  if (restore) {
    await patchJob(job.id, { ...restore, launch: restore.launch ?? null }, deps);
    return complete;
  }
  if (job.worktree && deps.gitRemoveWorktree) {
    try {
      await deps.gitRemoveWorktree({ path: job.worktree, force: false });
    } catch (e) {
      complete = false;
      console.warn(`[delegate] removing the worktree of ${job.id} failed:`, e?.message ?? e);
    }
  }
  await removeJobRecord(job.id, deps);
  dropRunOf(job.id, deps);
  return complete;
}

// A request-bound first launch that was definitely refused and COMPLETELY undone (child, window, worktree, record) sent no prompt: its
// request operation never started, and retrying it by its id may start it once. Left as it was, the refusal read as "couldn't confirm
// this started" for good. An incomplete undo, or a resume (which restores its paused job instead), stays unconfirmed. The ticket exists
// only inside the live launch call, never in a reconcile.
function settleRefusedLaunch(job, message, undone) {
  if (undone === true && !job.launch?.restore) currentRequestLaunch()?.abandonLaunch({ reason: message, tracking: false });
}

/**
 * The request operation of a launch that is now provably NOT started (its record and session are taken back): never_started, so a retry
 * by its operation id may start it once. Idempotent; a request store that can't be reached leaves the operation as it was (the request's
 * own reconcile settles it from the same facts) and says so.
 */
function abandonRequestOf(job, message, deps) {
  const operationId = job?.requestTracking?.operationId;
  if (!operationId || !deps?.requestDelivery) return;
  try {
    deps.requestDelivery.abandonReservation(operationId, message, { resultSent: job.completionDelivery === "pending" });
  } catch (e) {
    if (e?.code !== "not_found") console.warn(`[delegate] couldn't settle the request operation of ${job.id}:`, e?.code ?? e?.message ?? e);
  }
}

// A launch that can't go on. Called synchronously by the launch that was refused
// (nothing was promised yet: undo it all) and by a reconcile finishing a launch that
// was reported as started — that one must end `failed` with its one result, unless it
// is a resume, which just goes back to paused.
async function abandonLaunch(job, message, deps, { childExists = true, reconciled = false } = {}) {
  if (reconciled && !job.launch?.restore) {
    await finishV2Job(job, "failed", `could not start: ${message}`, deps);
    return;
  }
  settleRefusedLaunch(job, message, await rollbackDelegateLaunch(job, deps, { childExists }));
}

/**
 * Wait (bounded) until the move has LANDED: the child's own directory is the
 * execution directory and the execution that applied the move is over. V2 answers
 * the move with a 204 and applies it as an inbox item, so neither is true right away.
 * Any unreadable poll just counts as "not yet".
 */
async function awaitMoveApplied(job, deps) {
  const { attempts = 75, intervalMs = 200 } = deps.moveWait ?? {};
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let i = 0; i < attempts; i++) {
    try {
      const rs = await deps.readSession(job.childSessionID);
      if (rs.state === "found" && rs.session?.directory === job.executionDirectory) {
        const active = await deps.listActiveIds();
        if (!active.includes(job.childSessionID)) return true;
      }
    } catch {
      /* not yet */
    }
    if (i < attempts - 1) await sleep(intervalMs);
  }
  return false;
}

/**
 * Has the child been moved into the job's execution directory? Re-issues the move
 * only when neither the session nor its inbox shows it, and answers `ok` only once
 * the move has landed (awaitMoveApplied) — a launch that goes on before that would
 * mistake the move's own execution for the job finishing.
 */
async function ensureMoved(job, deps) {
  const dir = job.executionDirectory;
  if (!job.launch || !dir) return { ok: true };
  try {
    const rs = await deps.readSession(job.childSessionID);
    if (rs.state !== "found") return { ok: false };
    // (the child's own directory is the authority: created under the parent, it sits
    // at the PARENT's location, which is not always the job's directory)
    if (rs.session?.directory !== dir) {
      const inbox = (await deps.listInbox?.(job.childSessionID)) ?? [];
      if (!inbox.some((i) => i?.type === "move" && i?.payload?.location?.directory === dir)) {
        await deps.moveSession(job.childSessionID, dir);
      }
    }
  } catch (e) {
    return isDefiniteRefusal(e) ? { ok: false, definite: true, error: String(e?.message ?? e) } : { ok: false };
  }
  return { ok: await awaitMoveApplied(job, deps) };
}

/**
 * Register a paused delegate job's next attempt (spec C1 step 8): the SAME job — id,
 * result id and worktree unchanged — with `attempt` bumped, a new client-minted child
 * and a launch to run. What it replaces is kept in `launch.restore`, so a refused
 * launch puts the job back as it was and the old window outlives the swap until the
 * new attempt is known to be running. Runs under the jobs lock.
 */
async function registerV2Resume(jobs, idx, job, prepared, deps) {
  const { save = saveJobs, publish, now = () => Date.now() } = deps;
  if (job.origin === "command" || completionOwnerOf(job) === "opencode") return { ok: false, error: "resume isn't available for this job" };
  if (!prepared || prepared.childId !== job.childSessionID) return { ok: false, error: "the job changed while it was being resumed — try again", retriable: true };
  let tmuxSession = job.tmuxSession ?? null;
  if (!tmuxSession) {
    const owner = resolveChainOwner(await deps.listProjects(), job.parentSessionID, deps);
    if (!owner) return { ok: false, error: `could not resolve the tmux session owning ${job.parentSessionID}` };
    tmuxSession = owner.tmuxSession;
  }
  const prior = withLivenessDefaults(job);
  const tracked = currentRequestLaunch();
  if (tracked) tracked.beginLaunch();
  const updated = {
    ...job,
    ...(tracked ? { requestTracking: tracked.requestTracking, inputHash: tracked.inputHash } : {}),
    // a new segment: the launch ceiling again (extensions dropped), no end reason; the progress the job made is kept
    ceilingMs: prior.baseCeilingMs,
    baseCeilingMs: prior.baseCeilingMs,
    extensions: [],
    ceilingWarnedFor: null,
    endReason: null,
    jobProgress: { ...prior.jobProgress, modelState: null },
    decision: undefined, // the question the previous attempt ended with is answered by resuming
    rootJobId: rootJobOf(job),
    // (the usage rows stay with the progress they were added to)
    // (the same record: what its machine is known to hold stays true until a result says otherwise. A local worker's place is
    // dropped: a resume is today's path)
    place: offBox(job) ? { ...roundPlace(job), ...(job.place.usageRows ? { usageRows: job.place.usageRows } : {}), ...(job.place.onlyThere === undefined ? {} : { onlyThere: job.place.onlyThere }) } : undefined,
    ending: undefined,
    continueAfter: undefined,
    gateFailed: undefined,
    ...prepared.never,
    // a specialist's task resumes under the CURRENT settings (recomputed in resumeJob); its previous attempt's told /
    // blocked actions are cleared with the new attempt
    ...(prepared.autonomy
      ? {
          permission: prepared.autonomy.permission,
          autonomyKey: prepared.autonomy.key,
          autonomyPolicy: prepared.autonomy.policy,
          projectPatterns: prepared.autonomy.projectPatterns,
          projectSecrets: prepared.autonomy.projectSecrets,
          toldActions: undefined,
          blockedActions: undefined,
          exceededActions: undefined,
          selfReport: undefined,
        }
      : {}),
    status: "running",
    tmuxSession,
    childSessionID: prepared.nextChildId ?? mintSessionId(),
    attempt: nextAttempt(job),
    // a resume has no verified lead call of its own: the round's mode is unknown, whatever the first round's was
    ...(job.architect ? { architect: { rootJobId: job.architect.rootJobId ?? job.id, attempt: (job.attempt ?? 1) + 1, mode: "unknown" } } : {}),
    windowIndex: null,
    pauseRequested: false,
    pausedAt: null,
    stopRequested: false,
    // Reset the running-timeout clock: a resumed job re-acquires a cap slot AND a
    // fresh allowance window "like a fresh start".
    startedAt: now(),
    launchState: "creating",
    submittedAt: null,
    executionDirectory: job.executionDirectory ?? job.worktree ?? job.parentDirectory,
    launch: {
      text: prepared.text,
      model: job.launch?.model ?? null,
      messageId: tracked?.operation.launchMessageId ?? mintMessageId(),
      restore: {
        status: "paused",
        ...(job.requestTracking ? { requestTracking: job.requestTracking } : {}),
        childSessionID: job.childSessionID,
        attempt: job.attempt ?? 1,
        ...(offBox(job) ? { place: job.place } : {}),
        tmuxSession: job.tmuxSession ?? null,
        windowIndex: job.windowIndex ?? null,
        pausedAt: job.pausedAt ?? null,
        startedAt: job.startedAt ?? null,
        submittedAt: job.submittedAt ?? null,
        launchState: job.launchState ?? "running",
        ...(job.architect ? { architect: job.architect } : {}),
        ceilingMs: prior.ceilingMs,
        extensions: prior.extensions,
        ceilingWarnedFor: prior.ceilingWarnedFor,
        endReason: prior.endReason,
        jobProgress: prior.jobProgress,
        launch: job.launch ? { ...job.launch, restore: undefined } : null,
        ...(prepared.never ? { permission: job.permission, neverRules: job.neverRules } : {}),
        ...(prepared.autonomy
          ? {
              permission: job.permission,
              autonomyKey: job.autonomyKey,
              autonomyPolicy: job.autonomyPolicy,
              projectPatterns: job.projectPatterns,
              projectSecrets: job.projectSecrets,
              toldActions: job.toldActions,
              blockedActions: job.blockedActions,
              exceededActions: job.exceededActions,
              selfReport: job.selfReport,
            }
          : {}),
      },
    },
  };
  jobs[idx] = updated;
  inLaunch.add(updated.id);
  try {
    if (tracked) updated.permission = [...(updated.permission ?? []),
      ...REQUEST_TOOL_ALLOWS,
      ...((updated.requestCheckout ?? updated.requestReviewCheckout) ? [{ permission: "external_directory", pattern: `${updated.executionDirectory}/**`, action: "allow" }] : []),
    ];
    if (tracked) await tracked.delivery.jobPrepared(updated);
    await save(jobs);
    deps.liveness?.rootChanged(updated);
  } catch (e) {
    inLaunch.delete(updated.id);
    throw e;
  }
  publish?.({ kind: "delegate.updated", payload: { id: updated.id, status: "running", launchState: "creating" } });
  return { ok: true, v2: true, job: updated };
}

// ---- open a job's session -------------------------------------------------

/**
 * `delegate:open-session`: where the job's chat window is — re-created, stamped
 * with the child session id, if it was closed. A child that no longer exists is
 * a visible error, never a window onto nothing.
 * @returns {Promise<{ok:true, tmuxSession:string, windowIndex:number}|{ok:false, error:string}>}
 */
export async function openJobSession(id, deps = {}) {
  const { load = loadJobs } = deps;
  const peek = (await load()).find((j) => j.id === id);
  if (!peek) return { ok: false, error: "that background job no longer exists" };
  if (!peek.childSessionID) return { ok: false, error: "this background job has no session yet" };
  // Window creation is a session resource: it must not interleave with a cleanup or a successor's setup.
  return withSessionResources(peek.childSessionID, () => openJobSessionLocked(id, peek.childSessionID, deps));
}

async function openJobSessionLocked(id, lockedChild, deps) {
  const { load = loadJobs, listProjects, newWindow, stampOwner, readSession } = deps;
  const all = (await load()) ?? [];
  const found = all.find((j) => j.id === id);
  if (!found) return { ok: false, error: "that background job no longer exists" };
  if (found.childSessionID !== lockedChild) return { ok: false, error: "the job changed while it was being opened — try again" };
  // A superseded run shares the session with its successor: the window it opens belongs to the successor.
  const job = found.supersededBy ? (newestRecordFor(all, lockedChild) ?? found) : found;
  id = job.id;

  let rs;
  try {
    rs = await readSession(job.childSessionID);
  } catch {
    rs = { state: "unknown" };
  }
  if (rs.state === "missing") return { ok: false, error: "The session no longer exists" };
  if (rs.state !== "found") return { ok: false, error: "Couldn't reach opencode to open the session — try again" };

  try {
    const projects = (await listProjects()) ?? [];
    for (const p of projects) {
      const win = (p.windows || []).find((w) => w.opencodeSessionId === job.childSessionID);
      if (win) {
        if (win.index !== job.windowIndex || p.tmuxSession !== job.tmuxSession) {
          await patchJob(id, { tmuxSession: p.tmuxSession, windowIndex: win.index }, deps);
        }
        return { ok: true, tmuxSession: p.tmuxSession, windowIndex: win.index };
      }
    }
    const owner = job.tmuxSession
      ? { tmuxSession: job.tmuxSession }
      : resolveOwner(projects, job.parentSessionID);
    if (!owner) return { ok: false, error: `could not find the workspace that owns this job` };
    const created = await newWindow({
      sessionName: owner.tmuxSession,
      windowName: windowNameFor(job.name),
      cwd: job.worktree || job.parentDirectory,
      chatMode: true,
      existingSessionId: job.childSessionID,
      worktreePath: job.worktree ?? undefined,
      oc: deps.oc,
    });
    if (stampOwner && created.windowIndex != null) {
      try {
        await stampOwner(owner.tmuxSession, created.windowIndex, "job");
      } catch {
        /* advisory */
      }
    }
    await patchJob(id, { tmuxSession: owner.tmuxSession, windowIndex: created.windowIndex ?? null }, deps);
    return { ok: true, tmuxSession: owner.tmuxSession, windowIndex: created.windowIndex };
  } catch (e) {
    return { ok: false, error: `Couldn't open the session: ${String(e?.message ?? e)}` };
  }
}

// ---------------------------------------------------------------------------
// The active-session reconciler
//
// The session graph now owns API-driven rows. Each tick only recovers a background task's
// missing subagent record (for transcript cards/result pairing), without creating a window.
// Existing observed records still settle through reconcileV2Jobs, unchanged.
//
// What it deliberately leaves alone: a session that already has a live row, one a launch in this
// process is making, anything inside a live job's tree, Manta's own helper sessions, an inline
// (foreground) `task` child, a user's own window, and a session whose handoff is pending. A session
// must be seen busy on consecutive ticks before it is adopted, so seconds-long helpers never appear.
// ---------------------------------------------------------------------------

const RECONCILE_TICKS = 2;

const modelStringOf = (m) => (m?.providerID && (m.id ?? m.modelID) ? `${m.providerID}/${m.id ?? m.modelID}` : null);

/**
 * @param {object} deps readSession, listActiveIds, listProjects, listRawTimeline, load, now, plus
 *   the optional predicates isInternalSession / deferSettlement, and
 *   everything adoptExistingSession needs.
 * @returns {{ reconcile: () => Promise<{adopted:number}|{skipped:string}>, seenCount: () => number }}
 */
export function createActiveSessionReconciler(deps = {}) {
  const { now = () => Date.now() } = deps;
  const seen = new Map(); // sid -> { ticks, since }: consecutive ticks seen busy + the first one

  // Is `session` somewhere below a job that is still live? → "inside" | "outside" | "unknown"
  async function insideLiveJobTree(session, jobs) {
    const live = new Set(jobs.filter((j) => !isTerminal(j) && j.childSessionID).map((j) => j.childSessionID));
    if (live.size === 0) return "outside";
    const visited = new Set([session.id]);
    let parent = typeof session.parentID === "string" ? session.parentID : null;
    for (let depth = 0; parent && depth < MAX_ANCESTOR_DEPTH; depth++) {
      if (live.has(parent)) return "inside";
      if (visited.has(parent)) return "outside";
      visited.add(parent);
      let rs;
      try {
        rs = await deps.readSession(parent);
      } catch {
        return "unknown";
      }
      if (rs?.state === "unknown" || !rs) return "unknown";
      if (rs.state === "missing") return "outside";
      parent = typeof rs.session?.parentID === "string" ? rs.session.parentID : null;
    }
    return "outside";
  }

  async function consider(sid, { jobs, projects, windowed }) {
    const records = jobs.filter((j) => j.childSessionID === sid);
    // a. a live row (running / paused) already represents it; b. a launch in this process is making it
    if (records.some((j) => !isTerminal(j) || inLaunch.has(j.id) || resuming.has(j.id))) return skip(sid);
    if (deps.deferSettlement?.(sid)) return skip(sid);
    // a session that already has a window is visible: the user's own, or a finished job they reopened
    if (windowed.has(sid)) return skip(sid);
    // a handoff's successor is busy and windowless until the handoff commits
    if (deps.isHandoffSuccessor?.(sid)) return skip(sid);

    let rs;
    try {
      rs = await deps.readSession(sid);
    } catch {
      rs = { state: "unknown" };
    }
    if (rs?.state !== "found") return false; // unreadable: look again next tick, no warning
    const session = { ...(rs.session ?? {}), id: sid };

    // c. below a live job: that row already represents the work
    const tree = await insideLiveJobTree(session, jobs);
    if (tree === "unknown") return false;
    if (tree === "inside") return skip(sid);

    // d. Manta's own helper sessions
    if (isMarkedInternal(session)) return skip(sid);
    try {
      if (await deps.isInternalSession?.(sid)) return skip(sid);
    } catch {
      return false; // a provenance store that can't answer fails closed
    }

    // e. an inline `task` child is part of its parent's turn, never a row
    let backgroundChild = false;
    if (session.parentID) {
      let timeline;
      try {
        timeline = (await deps.listRawTimeline(session.parentID, { type: "assistant" })) ?? [];
      } catch {
        return false;
      }
      const block = toolBlockFor(timeline, sid);
      if (block) {
        const background = isBackgroundSubagent(block.state?.input, block.state?.metadata);
        if (!background) return skip(sid);
        backgroundChild = true;
      }
    }

    // API-driven roots are tree rows, not observed job records. Only background task children need adoption.
    if (!backgroundChild) return skip(sid);

    // f. seen busy on consecutive ticks
    const entry = seen.get(sid) ?? { ticks: 0, since: now() };
    entry.ticks += 1;
    seen.set(sid, entry);
    if (entry.ticks < RECONCILE_TICKS) return false;

    // g. adopt
    const prev = newestRecordFor(records, sid);
    const ownWindow = resolveOwner(projects, sid);
    const res = await resolveSessionOwner(sid, deps, { session });
    if (res.status === "unknown") return false;
    const owner = res.status === "ok" ? res.owner : ownWindow ? { tmuxSession: ownWindow.tmuxSession } : null;
    if (!owner) {
      warnOnce(`no-owner:${sid}`, "[delegate] could not find a workspace for the busy session", sid, "— not tracked");
      return false;
    }
    const title = typeof session.title === "string" ? session.title.trim() : "";
    const out = await adoptExistingSession(
      {
        childSessionID: sid,
        owner,
        parentSessionID: res.status === "ok" ? res.parentSessionID : (prev?.parentSessionID ?? null),
        sessionParentID: session.parentID ?? null,
        cwd: session.directory || undefined,
        parentDirectory: session.directory || undefined,
        name: title.slice(0, 80) || "Background session",
        prompt: "",
        model: modelStringOf(session.model),
        origin: "subagent",
        runStartedAt: entry.since,
      },
      deps,
    );
    seen.delete(sid);
    if (!out.ok) {
      warnOnce(`adopt:${sid}`, `[delegate] adopting the busy session ${sid} failed:`, out.error);
      return false;
    }
    return !!out.job;
  }

  function skip(sid) {
    seen.delete(sid);
    return false;
  }

  async function reconcile() {
    if (typeof deps.listActiveIds !== "function" || typeof deps.readSession !== "function" || typeof deps.listProjects !== "function") {
      return { skipped: "no-readers" };
    }
    let active;
    try {
      active = await deps.listActiveIds();
    } catch {
      return { skipped: "unknown" };
    }
    if (!Array.isArray(active)) return { skipped: "unknown" };
    const activeSet = new Set(active);
    for (const sid of [...seen.keys()]) if (!activeSet.has(sid)) seen.delete(sid);
    let projects;
    try {
      projects = (await deps.listProjects()) ?? [];
    } catch {
      return { skipped: "unknown" };
    }
    const jobs = (await (deps.load ?? loadJobs)()) ?? [];
    const windowed = new Set();
    for (const p of Array.isArray(projects) ? projects : []) for (const w of p.windows || []) if (w?.opencodeSessionId) windowed.add(w.opencodeSessionId);
    let adopted = 0;
    for (const sid of active) {
      try {
        if (await consider(sid, { jobs, projects, windowed })) adopted += 1;
      } catch (e) {
        console.warn(`[delegate] reconciling the busy session ${sid} failed:`, e?.message ?? e);
      }
    }
    return { adopted };
  }

  return { reconcile, seenCount: () => seen.size };
}


// ---------------------------------------------------------------------------
// Liveness sweep (spec 2026-11-14 §A1–A3, A5, A6, B3)
// ---------------------------------------------------------------------------

/** Run `fn` over `items`, at most `n` at a time. Never throws. */
async function pool(items, n, fn) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(n, queue.length) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      try {
        await fn(item);
      } catch (e) {
        console.warn("[delegate] liveness sweep step failed:", e?.message ?? e);
      }
    }
  });
  await Promise.all(workers);
}

/** `fn()`'s answer, or `undefined` when it threw or took longer than `ms` (a read that couldn't finish proves nothing). */
async function withBudget(fn, ms) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((resolve) => {
        // Not unref'd: it is the only thing that settles a read that never answers, and `finally` clears it.
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Store the decision of a RUNNING task and mark it blocked: it ends "needs a decision". null when it is not running.
 * `askedUser` is the lasting mark that the user was asked in this task: the decision itself is cleared when the user's
 * answer resumes the task, the mark is inherited by every later round.
 */
function recordDecision(id, decision, deps) {
  return mutateJobProgress(id, deps, (job) => ({ decision, askedUser: true, jobProgress: { ...job.jobProgress, modelState: "blocked" } }));
}

/**
 * A question form raised in a Manta-owned job's session (the pump's A5 backstop). Every job's question does NOT block it (spec 2026-12-15 FR-1,
 * 2026-11-26 §4): the form is answered at once with a placeholder and the user's answer arrives later as a message, whether the job is a specialist's
 * task, a plain job, a tracker handler or a routine run, and whether it was its own session that asked or a subagent below it. A form that forbids typing, a
 * reply that fails or a 4th open question takes the old path: the question becomes the job's stored decision, the turn is interrupted (the job ends
 * "needs a decision" through its raw `interrupted` outcome, `settleV2Job`) and the form is rejected so nothing stays pending. `{ captured }`.
 */
async function handleQuestion(form, deps) {
  const sessionId = form?.sessionID;
  const ask = { kind: "question", requestId: form?.id, sessionId };
  const jobId = deps.liveness?.jobIdOf(sessionId) ?? null;
  const live = jobId ? deps.liveness.get(jobId) : null;
  let decision = null;
  if (live) {
    const rec = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === jobId);
    if (rec && rec.status === "running" && completionOwnerOf(rec) === "manta") {
      if (deps.taskQuestions) {
        let taken = null;
        try {
          let subagent = null;
          if (live.root !== sessionId) {
            // a subagent below the job's own session: the answer goes to it while it runs, else to its parent
            const rs = await (deps.readSession ? deps.readSession(sessionId) : null);
            subagent = { title: rs?.session?.title ?? "", parentSessionID: rs?.session?.parentID ?? rec.childSessionID };
          }
          taken = await deps.taskQuestions.capture(form, rec, { subagent });
        } catch (e) {
          console.warn(`[delegate] capturing the question of ${jobId} failed (taking the old path):`, e?.message ?? e);
        }
        if (taken?.captured) return { captured: true };
      }
      // the old path ends the job itself "needs a decision": only for the question of its own session (a subagent's is just rejected)
      const d = live.root === sessionId ? decisionFromForm(form, (deps.now ?? (() => Date.now()))()) : null;
      if (d && (await recordDecision(jobId, d, deps))) decision = d;
    }
  }
  if (decision && typeof deps.abortSession === "function") {
    try {
      await deps.abortSession(sessionId);
    } catch (e) {
      // the job then ends when its own turn does: the stored decision still decides the outcome
      console.warn(`[delegate] interrupting ${jobId} after its question failed:`, e?.message ?? e);
    }
  }
  await rejectAsk(ask, deps);
  return { captured: decision !== null };
}

/**
 * Add a context source that is only known after launch to the report of the job whose current child session is `sessionID`.
 * Idempotent (the same kind is replaced); `false` when no job owns the session or the part is empty. Never throws.
 */
export async function noteContextPart(sessionID, part, deps = {}) {
  if (typeof sessionID !== "string" || !sessionID || !part || !(part.bytes > 0)) return false;
  try {
    const jobs = await (deps.load ?? loadJobs)();
    const hit = jobs.find((j) => j.childSessionID === sessionID && j.supersededBy == null);
    if (!hit) return false;
    const same = (hit.contextReport?.sources ?? []).find((s) => s.kind === part.kind && (s.name ?? "") === (part.name ?? ""));
    if (same && same.bytes === Math.floor(part.bytes)) return true;
    return !!(await patchJob(hit.id, (live) => ({ contextReport: withPart(live.contextReport, part, (deps.now ?? Date.now)()) }), { ...deps, publish: undefined }));
  } catch (e) {
    console.warn("[delegate] couldn't note a context part:", e?.message ?? e);
    return false;
  }
}

/**
 * A server-set progress label on a RUNNING round (Architect v2 §3.4: "Trial running · case 2 of 3"), shown as the task card's
 * headline while fresh. `label: null` clears it, but only when the current label is still one that starts with `clearPrefix`
 * (a model's own report since then is kept).
 */
export async function setJobLabel(id, label, { clearPrefix = "" } = {}, deps = {}) {
  const at = (deps.now ?? (() => Date.now()))();
  const out = await mutateJobProgress(id, deps, (job) => {
    const jp = job.jobProgress;
    if (typeof label === "string" && label.trim()) {
      const text = label.trim().slice(0, 500);
      return jp.label === text ? null : { jobProgress: { ...jp, label: text, labelAt: at } };
    }
    if (!jp.label || !clearPrefix || !jp.label.startsWith(clearPrefix)) return null;
    return { jobProgress: { ...jp, label: "", labelAt: null } };
  });
  return !!out;
}

/**
 * A guarded patch of a RUNNING record's progress fields under the jobs lock; publishes (throttled) when it wrote. A patch that stays
 * inside the progress fields (`VOLATILE_KEYS`) is written to the small live file only; one that touches anything else (`decision`,
 * the defaults a legacy record lacks) is a full save.
 */
async function mutateJobProgress(id, deps, fn) {
  let out = null;
  await updateRecords(deps, (jobs) => {
    const cur = jobs.find((j) => j.id === id);
    if (!cur || cur.status !== "running") return null;
    const job = withLivenessDefaults(cur);
    const patch = fn(job);
    if (!patch && !lacksLivenessDefaults(cur)) return null;
    out = { ...job, ...(patch ?? {}) };
    return new Map([[id, out]]);
  });
  if (out) deps.jobViews?.notify(out.id);
  return out;
}

const isNotFound = (e) => e?.status === 404 || /not.?found|no pending/i.test(String(e?.message ?? ""));

/** Reject one pending question / permission of a job's session. A failure is queued for the sweep to retry. */
async function rejectAsk(ask, deps) {
  const reject = ask.kind === "permission" ? deps.rejectPermission : deps.rejectQuestion;
  if (typeof reject !== "function") return false;
  try {
    await reject({ requestId: ask.requestId, sessionId: ask.sessionId });
    deps.liveness?.dropRejection(ask.requestId);
    return true;
  } catch (e) {
    if (isNotFound(e)) {
      deps.liveness?.dropRejection(ask.requestId);
      return true;
    }
    deps.liveness?.queueRejection(ask);
    return false;
  }
}

async function retryRejections(deps) {
  for (const ask of deps.liveness?.pendingRejections() ?? []) {
    if (!deps.liveness.ownsSession(ask.sessionId)) {
      deps.liveness.dropRejection(ask.requestId);
      continue;
    }
    await rejectAsk(ask, deps);
  }
}

/**
 * Rebuild a running job's liveness picture after a restart (spec A1 "Reconstruction"): the descendant tree, the tools
 * each session is running right now, and any ask still pending: a permission is rejected by the backstop, a question is taken in
 * as if it had just been asked (`handleQuestion`), unless the box already stored it (its own capture or reply retry finishes it).
 * Bounded; a failed read leaves the job unreconstructed, so it is retried next sweep and never judged stalled meanwhile.
 */
async function reconstructLiveness(job, deps) {
  const live = deps.liveness?.get(job.id);
  if (!live || live.reconstructedAt != null) return;
  const gen = live.generation;
  const readTail = deps.listTailMessages ?? deps.listMessages;
  const read = await withBudget(async () => {
    const nodes = typeof deps.listChildSessions === "function" ? await listDescendants(job.childSessionID, deps) : [];
    const running = [];
    const permissions = [];
    const forms = [];
    for (const sid of [job.childSessionID, ...nodes.map((n) => n.id)]) {
      const messages = typeof readTail === "function" ? ((await readTail(sid)) ?? []) : [];
      const newest = [...messages].reverse().find((m) => m?.info?.role === "assistant");
      for (const p of newest?.parts ?? []) {
        if (p?.type !== "tool" || p.state?.status !== "running" || !p.callID) continue;
        running.push({
          callID: p.callID,
          sessionId: sid,
          name: p.tool,
          target: activityTarget(p.tool, p.state?.input),
          timeoutMs: activityTimeoutMs(p.tool, p.state?.input),
          startedAt: Number(p.state?.time?.start),
        });
      }
      if (typeof deps.listPermissions === "function") {
        for (const a of (await deps.listPermissions(sid)) ?? []) if (a?.id) permissions.push({ kind: "permission", requestId: a.id, sessionId: sid });
      }
      if (typeof deps.listQuestionForms === "function") {
        try {
          for (const f of (await deps.listQuestionForms(sid)) ?? []) if (f?.id) forms.push(f);
        } catch (e) {
          if (!e?.sessionGone) throw e; // unknown is not "nothing pending": nobody else looks for a job's missed question
        }
      }
    }
    return { nodes, running, permissions, forms };
  }, RECONSTRUCT_BUDGET_MS);
  if (!read) return;
  // Applied first so the descendants are indexed: `ownsSession` is the same test the live backstop uses (a
  // slash-command job shares its parent's permissions, so its asks are never rejected).
  if (!deps.liveness.applyReconstruction(job.id, gen, { nodes: read.nodes, running: read.running })) return;
  for (const ask of read.permissions) if (deps.liveness.ownsSession(ask.sessionId)) await rejectAsk(ask, deps);
  for (const form of read.forms) {
    if (!deps.liveness.ownsSession(form.sessionID) || (await deps.taskQuestions?.hasForm(form.id))) continue;
    await handleQuestion(form, deps);
  }
}

function stallMessage(verdict, headline) {
  if (verdict.tool) {
    const label = verdict.tool.target || verdict.tool.name;
    return verdict.tool.ranPastTimeout
      ? `stalled — "${label}" ran past its own timeout`
      : `stalled — "${label}" ran with no output for 60 minutes`;
  }
  return headline ? `stalled — no progress for 15 minutes (last: ${headline})` : "stalled — no progress for 15 minutes";
}

/**
 * Ceiling, then stall, for one running Manta-owned job. Each end re-checks the LIVE record under the jobs lock
 * (finishV2Job's `onlyIf`), atomically with the write, so an extension (`extendJob`) and a time-limit end can't both happen.
 */
async function judgeLiveness(job, deps) {
  const { liveness } = deps;
  const clock = deps.now ?? (() => Date.now());
  const ceiling = withLivenessDefaults(job).ceilingMs;
  const sameRun = (live) =>
    live.status === "running" &&
    live.childSessionID === job.childSessionID &&
    (live.attempt ?? 1) === (job.attempt ?? 1) &&
    live.startedAt === job.startedAt;
  const endChild = async (res) => {
    // A child Manta started keeps running (and spending) after its result said "failed" unless it is interrupted.
    // The record is already terminal here, so the interrupt's own outcome event finds nothing left to do.
    if (res?.alreadyTerminal || res?.skipped || !deps.abortSession || !job.childSessionID || completionOwnerOf(job) !== "manta") return;
    try {
      await deps.abortSession(job.childSessionID);
    } catch (e) {
      console.warn(`[delegate] interrupting the stopped child of ${job.id} failed:`, e?.message ?? e);
    }
  };

  // the settle step first, so a task waiting for its commands ends with what it did (not "reached its time limit")
  const settleFirst = async () => {
    try {
      return await settleV2Job(job, deps, { settledBy: "sweep" });
    } catch (e) {
      console.warn(`[delegate] settling ${job.id} before judging it failed:`, e?.message ?? e);
      return null;
    }
  };

  if (job.startedAt != null && clock() - job.startedAt > ceiling) {
    if (completionOwnerOf(job) === "manta" && job.launchState === "running" && (await settleFirst())?.settled) return;
    const res = await finishV2Job(job, "failed", `reached its time limit of ${formatDuration(ceiling)}`, deps, {
      endReason: "time-limit",
      onlyIf: (live) => sameRun(live) && withLivenessDefaults(live).ceilingMs === ceiling && clock() - live.startedAt > ceiling,
    });
    await endChild(res);
    return;
  }

  if (job.launchState !== "running" || !liveness) return;
  // A job known to have ended well (its result could not be read in time) is not stalled, whatever a later read says: only the time limit above ends it.
  if (job.resultUnreadSince != null) return;
  const verdict = liveness.judgeStall(job.id, clock());
  if (!verdict.stalled) return;
  // A job whose end is being settled is not stalled, it is finishing: its settle (an idle child that succeeded, its transcript still being read)
  // decides first. A settle already reading it here is left to finish (the next sweep judges again); otherwise the settle runs now, as it did
  // before the sweep and the settle pass became two pollers, and only a job it did not end goes on to the stall verdict.
  if (settling.has(job.id)) return;
  const settled = await settleFirst();
  if (settled?.settled || settled?.reason === "result-unread") return; // (an unreadable result is retried, never failed as stalled; the time limit above still ends it)
  // a task waiting for its commands is not stalled, and an unreadable OpenCode doesn't make it so
  if (settled?.reason === "waiting" || (job.commandWait && (!settled || settled.reason === "unknown")) || (job.movedOnFrom && settled?.reason === "lost-pending")) return;
  const message = stallMessage(verdict, deps.jobViews?.headlineFor(job) ?? "");
  const res = await finishV2Job(job, "failed", message, deps, {
    endReason: "stalled",
    onlyIf: (live) =>
      sameRun(live) &&
      !settling.has(job.id) && // (a settle that started since: its end wins)
      live.resultUnreadSince == null &&
      liveness.get(job.id)?.lastProgressAt === verdict.lastProgressAt &&
      liveness.judgeStall(job.id, clock()).stalled,
  });
  await endChild(res);
}

/** Fold usage / the last-progress time / the file count into a running job's record (once a sweep, at most one write). */
async function refreshJobProgress(job, deps) {
  const clock = deps.now ?? (() => Date.now());
  let files;
  if (job.worktree && job.baseSha && typeof deps.gitRun === "function") {
    const n = await withBudget(() => countFilesChanged(job, deps), FILES_REFRESH_BUDGET_MS);
    files = n === undefined ? null : n; // (a read that failed or ran out of budget is "unknown", never 0)
  }
  await mutateJobProgress(job.id, deps, (cur) => {
    let jp = cur.jobProgress;
    const seen = deps.liveness?.takeUsageDelta(cur.id);
    const delta = onMachine(cur) ? null : seen;
    if (delta) jp = { ...jp, usage: mergeUsage(jp.usage, delta) };
    if (files !== undefined && (jp.files?.changed ?? undefined) !== files) jp = { ...jp, files: { changed: files, at: clock() } };
    const last = deps.liveness?.snapshot(cur.id)?.lastProgressAt ?? null;
    const lastChanged = last != null && last !== cur.lastProgressAt;
    if (jp === cur.jobProgress && !lastChanged) return null;
    return { jobProgress: jp, ...(lastChanged ? { lastProgressAt: last } : {}) };
  });
}

async function sweepLiveness(skipIds, deps) {
  const { liveness } = deps;
  let jobs = (await peekJobs(deps)) ?? [];
  liveness?.syncRoots(jobs);
  deps.jobViews?.prune(jobs.map((j) => j.id));
  const manta = (j) => j.status === "running" && !skipIds.has(j.id) && !!j.childSessionID && completionOwnerOf(j) === "manta";
  // An adopted (opencode-owned) job has no time limit of its own, except while it holds a finished result nobody could read: only the limit ends it.
  const unreadAdopted = (j) => j.status === "running" && !skipIds.has(j.id) && !!j.childSessionID && completionOwnerOf(j) !== "manta" && j.resultUnreadSince != null;
  // a legacy running record gets the new fields at first touch
  for (const j of jobs.filter(manta)) if (lacksLivenessDefaults(j)) await mutateJobProgress(j.id, deps, () => null);

  if (liveness) {
    const eligible = (j) => j.launchState === "running" && !deps.deferSettlement?.(j.childSessionID);
    const todo = jobs.filter((j) => manta(j) && eligible(j) && liveness.get(j.id)?.reconstructedAt == null);
    await pool(todo, SWEEP_IO_CONCURRENCY, (j) => reconstructLiveness(j, deps));
    await retryRejections(deps);
  }

  // The store may have moved while those reads ran: judge from the current records (each end re-checks under the lock).
  jobs = (await peekJobs(deps)) ?? [];
  // (a task on a machine keeps its live picture, for its questions, but no clock or stall rule ends it: only its result does)
  for (const j of jobs.filter((x) => (manta(x) && !onMachine(x) && x.launchState !== "placing") || unreadAdopted(x))) {
    // An uncertain launch is never ended on a clock: nothing proves the run did not start. A job with a handoff
    // pending is not judged under it either: the limit is re-evaluated once the handoff commits or fails.
    if (j.startedAt == null || j.launchState === "uncertain" || deps.deferSettlement?.(j.childSessionID)) continue;
    try {
      await judgeLiveness(j, deps);
    } catch (e) {
      console.warn(`[delegate] judging ${j.id} failed:`, e?.message ?? e);
    }
  }

  jobs = (await peekJobs(deps)) ?? [];
  await pool(jobs.filter((j) => manta(j) && j.launchState === "running"), SWEEP_IO_CONCURRENCY, (j) => refreshJobProgress(j, deps));
  // time moves the view even when nothing happened (a model label ages out, the quiet quantum): re-publish what changed
  for (const j of jobs) if (j.status === "running") deps.jobViews?.notify(j.id);
}

/**
 * `delegate_extend`: give a running Manta-owned job more time (spec A7). Under the jobs lock, so an accepted extension and a
 * time-limit end can't both happen. Every refusal is `{ok:false, status, error}`; the error is text for the model.
 * @param {string} id
 * @param {{ minutes: number, reason: string, sessionID: string }} input `sessionID` is the caller's own session
 */
export function extendJob(id, input, deps = {}) {
  // one at a time per job: a second extension adds to what the first one's machine has taken
  const turn = (extending.get(id) ?? Promise.resolve()).then(() => extendNow(id, input, deps));
  const settled = turn.catch(() => {}).then(() => void (extending.get(id) === settled && extending.delete(id)));
  extending.set(id, settled);
  return turn;
}

const extending = new Map(); // job id → its newest extension, settled

/** A task on a machine is stopped by its worker, not by this record: the worker takes the new limit first, outside the jobs lock. */
async function extendNow(id, input, deps) {
  const first = await writeExtension(id, input, deps);
  if (!first.machine) return first;
  const { machine, ceilingMs } = first;
  try {
    const to = machine.place.local ? deps.local : deps.remote;
    if (!to) throw new Error(NOT_CONNECTED);
    await to.limits(machine, { ceilingMs });
  } catch (e) {
    console.warn(`[delegate] the new time limit of ${id} did not reach its machine:`, e?.message ?? e);
    return { ok: false, status: 502, error: `the task's machine did not take the new time limit (${e?.message ?? e}), so the limit is unchanged. Try again` };
  }
  return writeExtension(id, input, deps, machine.place.key);
}

/**
 * Checks and records an extension under the jobs lock. A task on a machine is only recorded once that machine has it (`takenBy`,
 * its run's key); before that → `{ machine, ceilingMs }`, what to ask of it.
 */
async function writeExtension(id, input, deps, takenBy) {
  const { load = loadJobs, save = saveJobs, now = () => Date.now() } = deps;
  const minutes = input?.minutes;
  const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
  return jobsLock.runExclusive(async () => {
    const jobs = (await load()) ?? [];
    const idx = jobs.findIndex((j) => j.id === id);
    if (idx === -1) return { ok: false, status: 404, error: "that background job no longer exists" };
    const job = jobs[idx];
    if (job.origin === "observed" || completionOwnerOf(job) !== "manta") {
      return { ok: false, status: 409, error: "only jobs started with delegate can be extended" };
    }
    if (job.status !== "running") return { ok: false, status: 409, error: `that job is not running (${job.status})` };
    if (!callerOwnsJob(job, input?.sessionID, deps)) return NOT_YOURS;
    if (!Number.isInteger(minutes) || minutes < 15 || minutes > 480) {
      return { ok: false, status: 400, error: "minutes must be a whole number between 15 and 480" };
    }
    if (!reason || reason.length > 200) return { ok: false, status: 400, error: "reason is required (1 to 200 characters)" };
    const base = withLivenessDefaults(job);
    const ceilingMs = base.ceilingMs + minutes * 60_000;
    if (ceilingMs > EXTEND_MAX_CEILING_MS) {
      return { ok: false, status: 409, error: "that would let the job run past 12 hours, which is the most it can have" };
    }
    if (onMachine(job) && job.place.key !== takenBy) {
      if (job.launchState !== "running") return { ok: false, status: 409, error: "that job is still being started on its machine. Try again in a minute" };
      return { machine: job, ceilingMs };
    }
    const next = { ...base, ceilingMs, extensions: [...base.extensions, { at: now(), minutes, reason }].slice(-20) };
    jobs[idx] = next;
    await save(jobs);
    emitUpdate(deps, next, {});
    return { ok: true, job: { id: next.id, name: next.name, ceilingMs: next.ceilingMs, startedAt: next.startedAt } };
  });
}

// ---------------------------------------------------------------------------
// Engine factory — wires the runtime deps once (in src/server/index.mjs) and
// returns bound methods the REST/RPC handlers + the pump call. Mirrors the
// createPromptDelivery / createWebhookEngine pattern.
// ---------------------------------------------------------------------------

export function createDelegateEngine(baseDeps) {
  // Per-session promise chain. opencode emits several events per turn boundary
  // and the pump calls observeEvent without awaiting it, so two invocations can
  // be in flight at once. Every observeEvent branch is a read store -> decide
  // -> write store sequence with awaits in the middle; without serialisation
  // each sequence interleaves with itself (one subagent adopted twice, one job
  // reporting completion twice — BET-773). Serialising per session makes the
  // second adoption event load a store that already holds the record and the
  // second idle event find no running job. Per-session, not global: different
  // sessions share no state, and a global chain would queue every session
  // behind one slow transcript read.
  const chains = new Map(); // key -> tail promise
  const serialize = (key, fn) => {
    const tail = (chains.get(key) ?? Promise.resolve())
      .then(fn)
      .catch((e) => console.warn("[delegate] event handling failed:", e?.message ?? e));
    chains.set(key, tail);
    // Drop the chain tail from the map only if it is still the current one,
    // so the map cannot grow without bound and a live chain is never removed
    // from under a queued event.
    const drop = () => { if (chains.get(key) === tail) chains.delete(key); };
    tail.then(drop, drop);
    return tail;
  };

  // ---- V2 state: raw outcomes, the descendant index, provisional adoption ----
  const nowFn = baseDeps.now ?? (() => Date.now());
  const lifecycle = baseDeps.lifecycle ?? createLifecycleMap({ now: nowFn });
  const treeIndex = new Map(); // descendant session id -> root job id (Manta-owned wrapped runs)
  const candidates = new Map(); // child session id -> { parentID, name, timer }
  const claims = new Map(); // child session id -> { background, at }
  const setTimer = baseDeps.setTimer ?? ((fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; });
  const clearTimer = baseDeps.clearTimer ?? ((h) => clearTimeout(h));
  // Liveness (spec 2026-11-14): the in-memory picture the activity tap feeds, the wire `view` of each job, the evidence log.
  const liveness = baseDeps.liveness ?? createJobLiveness({ now: nowFn });
  const jobViews =
    baseDeps.jobViews ??
    createJobViews({
      now: nowFn,
      epoch: baseDeps.epoch,
      liveness,
      publish: (evt) => baseDeps.publish?.(evt),
      // read-only (finds one record and builds its view): the shared snapshot, unless a loader is injected
      load: async () => (await (baseDeps.load ?? (() => loadJobsShared(baseDeps.storePath ?? STORE_PATH)))()) ?? [],
      setTimer,
      clearTimer,
    });
  const boundMap = (m, cap) => { while (m.size > cap) m.delete(m.keys().next().value); };

  // A `task` tool part named this child: foreground → inline only (never a row),
  // background → the existing subagent adoption. Either way it is no longer a
  // candidate for command adoption.
  function noteClaim(childId, background) {
    const cutoff = nowFn() - LIFECYCLE_TTL_MS;
    for (const [id, v] of claims) if (v.at < cutoff) claims.delete(id);
    claims.set(childId, { background, at: nowFn() });
    boundMap(claims, 500);
    const c = candidates.get(childId);
    if (c) {
      if (c.timer) clearTimer(c.timer);
      candidates.delete(childId);
    }
  }
  const deps = { ...baseDeps, liveness, jobViews, livenessLog: baseDeps.livenessLog ?? null, lifecycleGet: (sid) => lifecycle.get(sid), onSubagentClaim: noteClaim };
  // read at every use, not copied: workers can be turned on while the server runs (workers.mjs)
  Object.defineProperty(deps, "remote", { enumerable: true, get: () => baseDeps.remote });
  Object.defineProperty(deps, "local", { enumerable: true, get: () => baseDeps.local });
  // Every running job is known to the index before the first event can arrive for it. (The events that decide from the index wait for this.)
  const liveReady = Promise.resolve()
    .then(async () => liveness.syncRoots((await (deps.load ?? loadJobs)()) ?? []))
    .catch((e) => console.warn("[delegate] couldn't prime the live index of running jobs:", e?.message ?? e));
  const activeReconciler = createActiveSessionReconciler(deps);

  const parentCache = new Map(); // session id -> parent id | null (a session's parent never changes)

  /**
   * Is this a running job's session, or one below it? Asks opencode for the parents of a session the live index doesn't know: after a restart or a stream
   * reconnect it holds each job's own session only, until the next sweep rebuilds the tree. A chain that reaches a job is indexed.
   */
  async function claimSession(sessionId) {
    await liveReady;
    const chain = []; // [parent, child], nearest the asking session first
    let id = sessionId;
    while (liveness.jobIdOf(id) == null && chain.length < TREE_MAX_DEPTH) {
      let parent = parentCache.get(id);
      if (parent === undefined) {
        let rs = null;
        try {
          rs = await deps.readSession?.(id);
        } catch (e) {
          rs = { state: "unknown", error: e };
        }
        if (rs?.state === "unknown") console.warn(`[delegate] couldn't read ${id} to find the job above ${sessionId}:`, rs.error?.message ?? rs.error ?? "unknown");
        parent = rs?.state === "found" ? (rs.session?.parentID ?? null) : null;
        if (rs?.state === "found") {
          parentCache.set(id, parent);
          boundMap(parentCache, TREE_INDEX_MAX);
        }
      }
      if (!parent) break;
      chain.push([parent, id]);
      id = parent;
    }
    if (liveness.jobIdOf(id) != null) {
      for (const [parentSessionId, childSessionId] of chain.reverse()) liveness.observe({ type: "child", parentSessionId, childSessionId });
    }
    return liveness.ownsSession(sessionId);
  }

  /** A question form that may be a job's: `false` — no job owns its session (the chat path's); `true` — handled as the job's. */
  async function takeQuestion(form) {
    if (!(await claimSession(form?.sessionID))) return false;
    await handleQuestion(form, deps);
    return true;
  }

  async function adoptCandidate(childId) {
    const c = candidates.get(childId);
    if (!c) return;
    candidates.delete(childId);
    if (claims.has(childId)) return;
    // The parent may have no window of its own: the row nests under its nearest windowed ancestor
    // (or lands in the workspace owning its directory) instead of being dropped.
    const res = await adoptSubagentJob(
      { parentSessionID: c.parentID, childSessionID: childId, name: c.name, prompt: c.name, model: null, origin: "command", runStartedAt: c.since },
      deps,
    );
    if (res?.none) warnOnce(`no-owner:${childId}`, "[delegate] could not resolve the owning workspace to adopt a background command:", c.parentID);
  }

  // The last open command window of a session closed: its unclaimed candidates
  // are adopted ADOPT_GRACE_MS later (a claiming tool part may still arrive).
  function windowClosed({ sessionId }) {
    const open = deps.openCommandWindows?.(sessionId) ?? [];
    if (open.length > 0) return;
    for (const [childId, c] of candidates) {
      if (c.parentID !== sessionId || c.timer) continue;
      c.timer = setTimer(() => { void serialize(`adopt:${childId}`, () => adoptCandidate(childId)); }, ADOPT_GRACE_MS);
    }
  }

  const rawOutcome = (type) =>
    type === "session.execution.succeeded" ? "succeeded" : type === "session.execution.failed" ? "failed" : type === "session.execution.interrupted" ? "interrupted" : null;

  async function onSessionCreated(raw) {
    const d = raw.data ?? {};
    const childId = d.sessionID;
    const parentID = d.parentID;
    if (typeof childId !== "string" || typeof parentID !== "string") return;
    const jobs = await (deps.load ?? loadJobs)();
    // A descendant of a Manta-owned wrapped run: remember whose tree it is.
    const root = jobs.find((j) => completionOwnerOf(j) === "manta" && !isTerminal(j) && j.childSessionID === parentID);
    const rootId = root?.id ?? treeIndex.get(parentID);
    if (rootId) {
      treeIndex.set(childId, rootId);
      boundMap(treeIndex, TREE_INDEX_MAX);
      return; // inside a wrapped run's tree: never a row of its own
    }
    if (jobs.some((j) => j.childSessionID === childId || j.childSessionID === parentID)) return;
    if (claims.has(childId)) return;
    const open = deps.openCommandWindows?.(parentID) ?? [];
    if (open.length === 0) return;
    const name = open.length === 1 ? commandDisplayName(open[0].name, open[0].arguments) : "Background command";
    candidates.set(childId, { parentID, name, timer: null, since: nowFn() });
    boundMap(candidates, 200);
  }

  // ---- re-checks of a job whose event-path settle was inconclusive ----
  // The event fires once; when its reads were unreliable nothing else looked until the sweep. So the job is looked at again alone, 15 s / 45 s /
  // 2 min / 5 min after the event, with the same `settleV2Job` (nothing new decides an end). In memory, one chain per job, at most
  // RECHECK_MAX_JOBS chains: a restart loses them and the sweep (the backstop) takes over.
  const rechecks = new Map(); // job id -> the pending timer
  const cancelRecheck = (jobId) => {
    const timer = rechecks.get(jobId);
    if (timer === undefined) return;
    clearTimer(timer);
    rechecks.delete(jobId);
  };
  // `eventAt`: when the event came. Each look is due at a fixed time after it (15 s, 45 s, 2 min, 5 min), so a slow look makes the wait for the next shorter.
  function scheduleRecheck(job, step, hint, eventAt) {
    cancelRecheck(job.id);
    if (step >= RECHECK_AT_MS.length) return;
    while (rechecks.size >= RECHECK_MAX_JOBS) cancelRecheck(rechecks.keys().next().value);
    const wait = Math.max(0, eventAt + RECHECK_AT_MS[step] - nowFn());
    const timer = setTimer(() => {
      rechecks.delete(job.id);
      void serialize(`raw:${job.childSessionID}`, () => recheckJob(job.id, step, hint, eventAt));
    }, wait);
    rechecks.set(job.id, timer);
  }
  async function recheckJob(jobId, step, hint, eventAt) {
    const live = ((await (deps.load ?? loadJobs)()) ?? []).find((j) => j.id === jobId);
    if (!live || live.status !== "running") return;
    let res = null;
    try {
      res = await settleV2Job(live, deps, { hint, settledBy: "recheck" });
    } catch (e) {
      console.warn(`[delegate] re-check of ${jobId} failed:`, e?.message ?? e);
    }
    if (!res || (!res.settled && RECHECK_REASONS.has(res.reason))) scheduleRecheck(live, step + 1, hint, eventAt);
  }

  async function onExecutionEvent(raw) {
    const sid = raw.data?.sessionID;
    const type = raw.type;
    const outcome = rawOutcome(type);
    // Every session of the box — hidden one-shots, chats, subagents — raises these events; only a running job's own session or one of its
    // wrapped descendants matters, and both are known without the store (the live index of running jobs, the descendant index). The sweep
    // re-checks every running job from opencode's own state, so an event this skips costs a minute at worst, never a job.
    await liveReady;
    if (liveness.jobIdOf(sid) == null && !treeIndex.has(sid)) return;
    const jobs = await (deps.load ?? loadJobs)();
    for (const job of jobs) {
      if (job.status !== "running" || !job.childSessionID) continue;
      const own = job.childSessionID === sid;
      if (!own && treeIndex.get(sid) !== job.id) continue;
      // A start only matters as proof an uncertain launch was admitted.
      if (!outcome && !(own && job.launchState === "uncertain")) continue;
      const hint = own && outcome ? lifecycle.get(sid) : undefined;
      const eventAt = nowFn();
      let res = null;
      try {
        res = await settleV2Job(job, deps, { hint, settledBy: "event" });
      } catch (e) {
        console.warn(`[delegate] settling ${job.id} after its event failed:`, e?.message ?? e);
      }
      // Only the end of the job's own run can be looked at again; a read that failed leaves the answer open too.
      if (!outcome || !own) continue;
      if (res?.settled) cancelRecheck(job.id);
      else if (!res || RECHECK_REASONS.has(res.reason)) scheduleRecheck(job, 0, hint, eventAt);
    }
  }

  // observeRaw: the pump hands every RAW V2 event here (alongside the lifecycle
  // adapter's). Only a child's creation and its execution boundaries matter.
  const observeRaw = (raw) => {
    const type = raw?.type;
    const sid = raw?.data?.sessionID;
    if (typeof sid !== "string" || !sid) return Promise.resolve();
    if (type === "session.created") return serialize(`raw:${sid}`, () => onSessionCreated(raw));
    if (
      type === "session.execution.started" ||
      type === "session.execution.succeeded" ||
      type === "session.execution.failed" ||
      type === "session.execution.interrupted"
    ) {
      // A raw outcome is remembered synchronously — adoption may read it any moment.
      const outcome = rawOutcome(type);
      if (outcome) lifecycle.record(sid, { outcome, error: raw.data?.error?.message ?? null });
      return serialize(`raw:${sid}`, () => onExecutionEvent(raw));
    }
    return Promise.resolve();
  };

  const approvals = deps.approvals ?? createApprovalState({ now: deps.now });
  // startJobWithApproval: the REST handler's entry point (BET-418 §A). Builds
  // the ruleset, requests approval when trust mode is OFF + tools were
  // declared, and only then starts the job. Returns the startJob result OR
  // {ok:false, error:"declined"}.
  const startJobWithApproval = async (input) => {
    // (refused BEFORE the approval card: a job that can't start must not ask the user to approve it)
    const durationError = validateMaxDurationMinutes(input?.maxDurationMinutes);
    if (durationError) return { ok: false, error: durationError };
    const tools = Array.isArray(input?.tools) ? input.tools : [];
    const trustMode = !!input?.trustMode;
    // Skip the card entirely when trust mode is on (nothing to approve) or
    // when the model declared no tools (nothing to scope). The ruleset is
    // still applied so the catch-all deny keeps an unscoped job from asking.
    let resolvedTools = tools;
    if (!trustMode && tools.length > 0) {
      // (a duplicate is refused BEFORE the approval card too: the user must not be asked to approve work that will be refused)
      let twin = null;
      let queuedTwin = null;
      try {
        const jobs = (await (deps.loadStrict ?? deps.load ?? (() => loadJobsStrictShared(deps.storePath ?? STORE_PATH)))()) ?? [];
        const prompt = String(input?.prompt ?? "");
        twin = findDuplicateLaunch(jobs, { input, prompt, parentDirectory: input?.parentDirectory }, nowFn());
        // (the same work already waiting for a slot is no new ask either: the chat gets that record, not a second card)
        if (input?.queueIfFull === true) queuedTwin = queuedTwinOf(jobs, { parentSessionID: input.parentSessionID, agent: launchAgentOf(input), briefKey: briefKeyOf(input?.taskBrief ?? prompt), input });
        if (queuedTwin) return wireResult({ ok: true, queued: true, duplicate: true, position: queuePositionOf(jobs, queuedTwin.id), job: queuedTwin });
      } catch {
        /* an unreadable list only skips this early look: the registration re-checks under its lock and refuses on an unreadable store itself */
      }
      if (twin) return { ok: false, code: ALREADY_RUNNING, jobId: twin.job.id, error: twin.error };
      // (nor about a tracker task there is no room for: with machines on it is tried again while the box is full)
      const machine = await trackerMachineRoom(input, deps);
      if (machine === "never" || machine === "wait") return trackerCapRefusal(machine);
      const approval = approvals.create({
        // the card shows in the chat the user is looking at: a task started for a hidden conversation names the visible chat to ask in
        parentSessionID: input.approvalSessionID ?? input.parentSessionID,
        name: deriveName(input.prompt),
        prompt: input.prompt,
        tools,
      });
      deps.publish?.({ kind: "delegate.approval.requested", payload: approval });
      const { decision, tools: edited } = await approvals.awaitDecision(approval.id);
      if (decision !== "approve") {
        return { ok: false, error: decision === "timeout" ? "approval timed out" : "declined" };
      }
      resolvedTools = Array.isArray(edited) && edited.length > 0 ? edited : tools;
    }
    const permission = buildPermissionRuleset(resolvedTools);
    return startJob({ ...input, permission }, deps);
  };
  const bound = {
    startJob: (input) => startJob(input, deps),
    startJobWithApproval,
    startCommandJob: (input) => startCommandJob(input, deps),
    openSession: (id) => openJobSession(id, deps),
    /** `delegate_send`: another round of one of the caller's finished jobs (a NEW record on the same session). */
    continueJob: (id, input) => continueJob(id, input, deps),
    pickOtherModel: (job, allowed) => pickOtherModel(job, allowed, deps),
    /** A confirmed launch's owed seat is settled on its record (agent chat tasks §6.7): `seatOwed` cleared, `seatAdded` set when the caller made the file. */
    settleSeat: (id, opts) => settleSeat(id, opts, deps),
    /** The user's word to a task (an answer, or the news that its question was dismissed), by the task's root id: steered, continued or continue-pending. */
    deliverToTask: (rootJobId, text, opts) => deliverToTask(rootJobId, text, opts, deps),
    rootJobOf,
    /** A milestone on the task's newest round (`rootJobId`). */
    addJobMilestone: (rootJobId, text) => addJobMilestone(rootJobId, text, deps),
    /** A server-set progress label on a running round (null clears one that starts with `clearPrefix`). */
    setJobLabel: (id, label, opts) => setJobLabel(id, label, opts, deps),
    /** A part of a task's context that is known only after it started (the knowledge briefing), added to the report of the job that owns `sessionID`. `true` when it did. */
    noteContextPart: (sessionID, part) => noteContextPart(sessionID, part, deps),
    /** The question store's engine is created AFTER this one (it needs this engine's functions): hand it over here. */
    setTaskQuestions: (taskQuestions) => {
      deps.taskQuestions = taskQuestions;
    },
    reconcileTaskQuestions: () => reconcileTaskQuestions(deps),
    stopJob: (id) => stopJob(id, deps),
    // what `deps.remote` calls back (the seam of M1-F-split.md)
    remoteResult: (jobId, attempt, result) => remoteResult(jobId, attempt, result, deps),
    remoteUsage: (key, row) => remoteUsage(key, row, deps),
    remoteRescued: (key, news) => remoteRescued(key, news, deps),
    remoteProgress: (jobId, progress) => remoteProgress(jobId, progress, deps),
    remoteWaiting: (jobId) => remoteWaiting(jobId, deps),
    remoteHealth: (key, health) => remoteHealth(key, health, deps),
    /** The local worker is gone: its running tasks are today's again, on the same session. */
    releaseLocal: async () => {
      for (const job of ((await peekJobs(deps)) ?? []).filter((j) => j.status === "running" && j.place?.local)) {
        // the worker is stopped by now. A prompt that isn't in the session is unconfirmed: the settle pass sends it again under its own id
        const sent = await hasAdmissionEvidence({ ...job, launch: { ...job.launch, continuation: true } }, deps);
        const freed = await patchJob(job.id, { place: undefined, ...(sent ? {} : { launchState: "uncertain" }) }, deps, { onlyIf: (j) => j.status === "running" && j.place?.local });
        if (freed && (freed.stopRequested || (freed.pauseRequested && !sent))) await endTakenBack(freed, deps);
      }
    },
    stopOwnedJob: (id, input) => stopOwnedJob(id, input, deps),
    steerOwnedJob: (id, input) => steerOwnedJob(id, input, deps),
    /** May `sessionID` act on this job (stop, steer, continue)? The session that started it, or any part of the same conversation. */
    ownsJob: (job, sessionID) => callerOwnsJob(job, sessionID, deps),
    /** The files `text` names among those attached in `sessionID`'s conversation (attachedInChat.mjs). */
    attachedInChat: (text, sessionID) => attachedInChat(text, sessionID, deps),
    deleteJob: (id, opts) => deleteJob(id, deps, opts),
    pauseJob: (id) => pauseJob(id, deps),
    resumeJob: (id) => resumeJob(id, deps),
    runningJobCount: () => runningJobCount(deps),
    reconcileJobsOnBoot: () => reconcileJobsOnBoot(deps),
    compactStore: () => compactJobsStore(deps),
    /** Worktree GC (worktreeGc.mjs): give back the kept worktree of a job that finished long ago. */
    reclaimStaleWorktree: (id, steps) => reclaimStaleWorktree(id, deps, steps),
    withRequestCheckout,
    // Boot / (re)connect: the authoritative re-check of every unfinished V2 job
    // and the retry of every result not yet posted to its parent.
    reconcileV2: async () => {
      await reconcileV2Jobs({ ...deps, detachCleanup: true });
      await retryPendingDeliveries(deps);
      await reconcileCutRounds(deps);
      await reconcileTaskQuestions(deps);
      // queued work that survived the restart starts now, into the slots the re-check left free
      await startQueued(deps);
    },
    /** Start queued work while slots are free (also run by every terminal write, the settle pass and boot). */
    startQueued: () => startQueued(deps),
    /** The agents engine gives a stored launch input back its functions (autonomy check, ownership check); built after this engine. */
    setQueueRestorer: (restore) => {
      deps.restoreQueuedInput = restore;
    },
    /** The background budget's check for a queued record about to start (`{ ok }` / `{ ok:false, reason }`); absent: nothing holds it. */
    setQueuedStartGate: (gate) => {
      deps.queuedStartGate = gate;
    },
    // Adopt every busy session nothing tracks (see createActiveSessionReconciler). Boot runs it once
    // after reconcileV2, then starts the poller.
    reconcileActiveSessions: () => activeReconciler.reconcile(),
    startActiveSessionReconciler: ({ intervalMs = ACTIVE_RECONCILE_INTERVAL_MS } = {}) =>
      startPoller(() => activeReconciler.reconcile(), { intervalMs, label: "delegate-reconcile", immediate: false }),
    observeRaw,
    windowClosed,
    lifecycle,
    observeEvent: (evt) => {
      const sid = evt?.properties?.sessionID;
      if (typeof sid !== "string" || !sid) {
        // Nothing to serialise on — call through unchanged.
        return observeEvent(evt, deps);
      }
      return serialize(sid, () => observeEvent(evt, deps));
    },
    sweep: () => sweepDelegateJobs(deps),
    // §6.3: a parent's list includes the jobs of its whole replacement chain.
    listJobs: (filter) => {
      const chain = filter?.sessionID !== undefined ? deps.replacementChain?.(filter.sessionID) : null;
      return listJobs(Array.isArray(chain) && chain.length > 1 ? { sessionIDs: chain } : filter, deps);
    },
    repointSessions: (a) => repointJobSessions(a, deps),
    /** Who completes the running job whose OWN session is `sessionId`: "manta", "opencode", or null (not a running job). */
    runningJobOwner: (sessionId) => runningJobOwner(sessionId, deps),
    /** Is `sessionId` the own session of a job that is still running (whoever completes it)? */
    /** The status of the manta-completed job record on `sessionId` (any status), or null. */
    jobStatusOf: (sessionId) => jobStatusOf(sessionId, deps),
    /** May the job on `sessionId` open pull requests (a session that is no job may)? */
    jobAllowsPr: (sessionId) => jobAllowsPr(sessionId, deps),
    /** The folder the job on `sessionId` was launched from, or null when the session is no job. */
    jobProjectDirectory: (sessionId) => jobProjectDirectory(sessionId, deps),
    /** The branch of the task on `sessionId` when it runs on a machine, else null. */
    jobMachineBranch: (sessionId) => jobMachineBranch(sessionId, deps),
    isRunningJobSession: async (sessionId) => (await runningJobOwner(sessionId, deps)) !== null,
    getJob: (id) => getJob(id, deps),
    // ---- liveness + progress (spec 2026-11-14) ----
    /** The activity tap's subscriber: `streamInterp.onActivity(engine.observeActivity)`. Synchronous; persistence is queued. */
    observeActivity: (rec) => {
      const eff = liveness.observe(rec);
      if (!eff) return;
      if (eff.todos) {
        void serialize(`progress:${eff.jobId}`, () =>
          mutateJobProgress(eff.jobId, deps, (job) => {
            const jp = applyChecklist(job.jobProgress, eff.todos, nowFn());
            return jp === job.jobProgress ? null : { jobProgress: jp };
          }),
        );
      } else if (eff.notify) jobViews.notify(eff.jobId);
    },
    /** A model's `progress_report` from a job's own session onto the job record (every accepted report is stored). */
    reportJobProgress: async ({ sessionID, input, record }) => {
      const jobId = liveness.jobIdOf(sessionID);
      if (!jobId || liveness.get(jobId)?.root !== sessionID) return { applied: false };
      const at = nowFn();
      const job = await serialize(`progress:${jobId}`, () =>
        mutateJobProgress(jobId, deps, (cur) => ({ jobProgress: applyModelReport(cur.jobProgress, { input, record, now: at }) })),
      );
      return { applied: !!job };
    },
    /** A question form raised in a Manta-owned job's session: captured as the decision for a specialist's own task, rejected otherwise. */
    handleQuestion: (form) => handleQuestion(form, deps),
    /** The pump's entry for a question form: handled as a job's when its session is, or sits below, a running job's (`true`). */
    takeQuestion,
    /** `ownsSession` for a permission ask: reads the parents first when the live index doesn't know the session (right after a restart or reconnect). */
    claimSession,
    /** A running, Manta-owned `delegate` job's own session or one below it: no question or permission can wait there (A5). */
    ownsSession: (sessionId) => liveness.ownsSession(sessionId),
    /** The pump's backstop: answer a question / permission ask in an owned session with a rejection (queued for a retry on failure). */
    rejectAsk: (ask) => rejectAsk(ask, deps),
    queueRejection: (ask) => liveness.queueRejection(ask),
    extendJob: (id, input) => extendJob(id, input, deps),
    /** The opencode stream reconnected: events may have been missed, so every job's live picture is rebuilt from reads. */
    onStreamReconnect: async () => {
      liveness.resetAll((await (deps.load ?? loadJobs)()) ?? []);
    },
    recordDeployed: (info) => deps.livenessLog?.recordDeployed(info),
    liveness,
    /** What a running job is doing this minute, from the live index (memory only, no store read): null when it isn't live or has no line yet. */
    liveLine: (jobId) => liveness.lineOf(jobId),
    jobViews,
    /** The raw job records (no progress reads) — the cheap read behind the read-only-job guard. */
    // Read-only callers only (the shared, frozen snapshot): anything that mutates + saves must use its own fresh `load`.
    loadRecords: async () => (await (deps.load ?? (() => loadJobsShared(deps.storePath ?? STORE_PATH)))()) ?? [],
    /** The raw job records, throwing when the store can't be read (a missing file is `[]`) — the lead's checks use it. */
    loadRecordsStrict: async () => (await readOnlyStrictLoader(deps)()) ?? [],
    /**
     * Asked by the tracker before it prepares a launch, on the shared copy; the launch itself asks again under the jobs lock. → "box": the
     * box has a slot. "machine": it has none, but a machine is open (whether it may take a given task, the launch asks). null: neither.
     */
    trackerSlotFree: async () => {
      if (trackerHasSlot((await readOnlyStrictLoader(deps)()) ?? [], (deps.now ?? Date.now)())) return "box";
      return deps.remote && (await deps.remote.free()) ? "machine" : null;
    },
    /**
     * Is `sessionId` the child session of a Manta-owned job (a record that is not merely observed and whose result Manta posts)? `"live"`
     * while that job runs or is paused, `"ended"` once every record for the session is done / failed / stopped, `"none"` when it is no job's.
     * Throws when the store can't be read. A running job's session (or one below it) is answered from the live index with no store read;
     * `memoryOnly` stops there: `"live"` or `null` (not known live — ask again without it). The lead asks this on every model request of a
     * job's session, so the common case must cost nothing.
     */
    jobSessionState: async (sessionId, { memoryOnly = false } = {}) => {
      const liveId = liveness.jobIdOf(sessionId);
      if (liveId && liveness.get(liveId)?.owner === "manta") return "live";
      if (memoryOnly) return null;
      const mine = ((await readOnlyStrictLoader(deps)()) ?? []).filter((j) => j?.childSessionID === sessionId && j.origin !== "observed" && completionOwnerOf(j) === "manta");
      if (mine.length === 0) return "none";
      return mine.every(isTerminal) ? "ended" : "live";
    },
    startSweeper: (opts) => startSweeper(deps, opts),
    startActivityPoller: (opts) => startActivityPoller(deps, opts),
    approvals,
    approve: (id, tools) => approvals.resolve(id, "approve", tools),
    decline: (id) => approvals.resolve(id, "declined"),
    listPendingApprovals: (parentSessionID) => approvals.list(parentSessionID),
    /** Test seam. */
    _state: { candidates, claims, treeIndex },
  };
  return bound;
}
