// The gate every AUTOMATIC repeat of a failed task asks first (failed-tasks design §5). `how`: "resume" (the same session goes on) or
// "retry" (a fresh one); "record" reads what "retry" reads, for a message, under its own verdict so it decides no repeat. "yes": repeat. "checking": ask again shortly. "ask": don't repeat, tell the lead. "done": it all went out already.
// Verdicts live in memory: after a restart of the box the check is made again, and nothing is repeated meanwhile.
import { offBox } from "../../../shared/jobPlace.mjs";
import { callsInDoubt, canActOutside, CHECK_LIMIT_MS } from "./outsideCheck.mjs";

const SUBAGENT_DEPTH = 3;

/** What a session that goes on is told had already gone out. */
export const sentNote = (evidence) => `This step had already taken effect: ${evidence.join(" | ")}. Don't repeat it. Check what is left and finish it.`;

/**
 * @param {object} deps
 * @param {() => Promise<object[]>} deps.loadJobs  throws when the store can't be read
 * @param {(sessionId: string) => Promise<object[]>} deps.readHistory  the session's raw assistant records; throws when it can't be read
 * @param {(sessionId: string) => Promise<{ id: string }[]>} [deps.listChildSessions]  its subagents' sessions
 * @param {(path: string) => boolean} deps.folderExists
 * @param {(a: { calls: object[], folder: string|null }) => Promise<object>} deps.check  outsideCheck.mjs
 */
export function createRepeatGate({ loadJobs, readHistory, listChildSessions = async () => [], folderExists, check, now = Date.now, log = console }) {
  const seen = new Map(); // `${jobId}|${how}` → { since, verdict?, answer?, running? }

  async function historyOf(sessionId, depth = 0) {
    const records = [...((await readHistory(sessionId)) ?? [])];
    if (depth >= SUBAGENT_DEPTH) return records;
    for (const child of (await listChildSessions(sessionId)) ?? []) records.push(...(await historyOf(child.id, depth + 1)));
    return records;
  }

  const verdictOf = (answer, how) => {
    if (answer.effect === "none") return "yes";
    if (answer.effect === "all") return how === "resume" ? "yes" : "done";
    return "ask";
  };

  /** `ran`: `{ sessionId, started, folder? }` as the run recorded it, for a run with no job record (a headless routine run, or a record cleaned up since). */
  async function mayRepeat({ jobId, how, ran = null }) {
    const key = `${jobId}|${how}`;
    let entry = seen.get(key);
    if (!entry) seen.set(key, (entry = { since: now() }));
    if (entry.verdict) return entry.verdict;
    if (entry.running) return "checking";
    let job;
    const settle = (verdict, answer = null) => {
      // part of its record never reached the box: a read of the whole record can't say that nothing, or that everything, went out
      if (job?.recordIncomplete && how !== "resume" && (verdict === "yes" || verdict === "done")) {
        verdict = "ask";
        answer = { ...answer, effect: answer?.effect === "all" ? "some" : "unknown", why: "part of its record never reached the box" };
      }
      Object.assign(entry, { verdict, answer, running: false });
      log.log?.(`[recovery] ${how} of ${jobId}: ${verdict}${answer ? ` (effect ${answer.effect}${answer.why ? `, ${answer.why}` : ""})` : " (nothing that could act outside)"}`);
      return verdict;
    };
    let calls;
    try {
      job = ((await loadJobs()) ?? []).find((j) => j.id === jobId) ?? (ran && { childSessionID: ran.sessionId, submittedAt: ran.started ? 1 : null, parentDirectory: ran.folder });
      if (!job) return settle("ask", { effect: "unknown", why: "its record is gone" });
      // never started: there is nothing to have sent. `never_started` is what the box writes once it has proven that a launch made no
      // session, or prompted none (a later round of a task has the earlier rounds' session, so it is judged on that)
      if (!job.childSessionID || job.submittedAt === null || (job.launchState === "never_started" && !job.continues)) return settle("yes");
      calls = callsInDoubt(await historyOf(job.childSessionID), how);
    } catch (e) {
      log.warn?.(`[recovery] couldn't read what ${jobId} did: ${e?.message ?? e}`);
      return now() - entry.since >= CHECK_LIMIT_MS ? settle("ask", { effect: "unknown", why: "its history can't be read" }) : "checking";
    }
    if (entry.running) return "checking"; // another caller got here during the reads
    if (!canActOutside(calls)) return settle("yes");
    entry.running = true;
    // (a run on a machine left its files there: a folder of this box would answer for another run's)
    const folder = offBox(job) ? null : ([job.worktree, job.executionDirectory, job.parentDirectory].find((f) => f && folderExists(f)) ?? null);
    void check({ calls, folder }).then(
      (answer) => settle(verdictOf(answer, how), answer),
      (e) => settle("ask", { effect: "unknown", why: String(e?.message ?? e) }),
    );
    return "checking";
  }

  /** What the check found for a repeat it allowed although something went out, for the run that goes on. */
  function sentBy(jobId, how) {
    const answer = seen.get(`${jobId}|${how}`)?.answer;
    // the check saw only the cut-off calls, never what the task was asked to do: it can't say that everything went out
    return answer?.effect === "all" ? sentNote(answer.evidence) : null;
  }

  /** The verdict kept for a repeat and what the check found, for the recovery ledger; null before there is one. */
  function resultOf(jobId, how) {
    const entry = seen.get(`${jobId}|${how}`);
    return entry?.verdict ? { verdict: entry.verdict, answer: entry.answer ?? null } : null;
  }

  return { mayRepeat, sentBy, resultOf };
}
