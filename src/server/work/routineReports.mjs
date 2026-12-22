// A routine run's filed report as an artifact of its project (work modes S2, round 9 §2): a `report` artifact, "for you" (Ready), that opens as a
// document. The engine (routines.mjs) asks for it when a run that filed a report ends, when a late report changes it, and from its 60 s sweep when an
// earlier attempt failed; everything here is idempotent, so asking twice is harmless.
//
// What it records, and what it deliberately doesn't:
//  - only a run that ENDED `done` with a report it FILED (`reportCount > 0`) whose outcome is `findings`. "Nothing to report" makes no artifact (it stays on the
//    Schedules page), and a report the box made from the run's last message (the run never filed one) is a guess, not a report: it isn't one either;
//  - a report whose every problem the project chat was already told about (its findings card was withheld as "still open") is not news, so it is not a second
//    Ready item for the same open problems either; it stays on the Schedules page as "Already sent · still open" (`isAlreadyOpen`, the very test of that label);
//    a late report that has no still-open problem is news, whatever the run's first decision was;
//  - ONE Ready item per routine: the version key is the routine, so the newest report supersedes the older ones (read or not: the Artifacts tab shows the newest);
//    the history of every run stays on the Schedules page. The source key is per run and revision, so asking twice changes nothing;
//  - the body is the report's summary and body, in a file (the row never holds it), written before the row; the row is one idempotent step on
//    `routine-run:<run>:<report revision>`; it is dated when its run ended (also a late revision), so a late report of an older run never supersedes a newer run's;
//  - a run of a WATCH routine (a check that informs a later decision) makes one only when its report says it tripped its threshold or reached its conclusion (`escalate`); its other
//    runs stay on the Schedules page, never Ready and never a ping (`isQuietWatchRun`). A digest's runs follow the rules above unchanged;
//  - it pings once through the Ready rule (S3: `ping` in the record; the engine says whether the routine's notify setting allows it), and the routine sends no notification of its own for findings;
//  - nothing here opens routines.json, delegate-jobs.json or the opencode database: the run record is handed in, the producer comes from the request store by key.
import { randomUUID } from "node:crypto";

export const PREVIEW_CHARS = 240;
export const SOURCE = "routine";

/** The text the artifact opens as: the summary, then the report's body. */
export function bodyOf(report) {
  return [report.summary, report.body].map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean).join("\n\n") || report.title;
}

/**
 * Did the findings card hold back because every problem was already sent, with some still open and nothing the person sent since? The same test as the run's
 * "Already sent · still open" line (routines.mjs `runWire`), so the page and the artifact agree.
 */
export const isAlreadyOpen = (run) => run?.delivery?.post === false && run.delivery.stillOpen > 0 && !(run.sent?.length > 0);

/** Why a watch run reaches the person: it tripped its threshold or reached its conclusion (the report's `escalate`), else null. */
export const escalationOf = (run) => {
  const e = run?.report?.escalate;
  return e === "threshold" || e === "conclusion" ? e : null;
};

/**
 * A run of a watch (a check that informs a later decision) that didn't escalate: it stays in the routine's history, never Ready, no ping, no card in the project chat.
 * Not one whose task ended needing a decision (`endedBlocked`): that has to reach the person, as a digest's would.
 */
export const isQuietWatchRun = (run, routine) => routine?.reportKind === "watch" && escalationOf(run) === null && run?.endedBlocked !== true;

/** Does this run's report become an artifact? A reason (the tests and the replay read it) when not. `routine` is the stored routine; without one the run is judged as a digest's. */
export function artifactVerdict(run, routine) {
  if (!run || run.status !== "done") return { ok: false, reason: "not-done" };
  const report = run.report;
  if (!report || report.outcome !== "findings") return { ok: false, reason: report ? "nothing-to-report" : "no-report" };
  if (!(run.reportCount > 0)) return { ok: false, reason: "synthesized" };
  if (isAlreadyOpen(run)) return { ok: false, reason: "already-sent" };
  if (isQuietWatchRun(run, routine)) return { ok: false, reason: "watch-not-escalated" };
  return { ok: true };
}

/**
 * What the artifact book does when a report artifact is first seen: the run it came from is read (work modes P8, S2 review). The Schedules page and the report
 * then agree, and the old Unread list does not keep what the person already read. Other artifacts are none of its business. The person's action has succeeded
 * by then, so a failure is warned about and nothing else.
 * @param {(runIds: string[]) => Promise<unknown>} markRead the routines engine's `markRead`
 */
export const readRunOnSeen = (markRead, warn = console.warn) => ({ source, payload }) => {
  if (source !== SOURCE || typeof payload?.runId !== "string") return;
  Promise.resolve(markRead([payload.runId])).catch((e) => warn("[routines] couldn't mark a run read after its report was opened:", e?.message ?? e));
};

/**
 * The other way round (work modes, the report page): a run that is read — opened on the Schedules page, from a chat card, anywhere — has its report artifacts seen too, so the Ready list and the run's
 * unread mark agree whichever was opened first. `runs` is `[{ id, rev }]`, `rev` the newest report revision handed to the book (`artifactRev`): the artifact of each revision up to it is looked up by its source
 * key and set seen (a revision that made none, or one already seen, changes nothing). Seeing an artifact reads its run (`readRunOnSeen`), which is already read: it stops there.
 * @param {{ seenBySourceKey: (key: string) => boolean }} book
 */
export function seeReportsOfRuns(book, runs) {
  for (const { id, rev } of runs) for (let r = 1; r <= rev; r++) book.seenBySourceKey(`routine-run:${id}:${r}`);
}

/**
 * @param {{ book: { record: Function }, runs: { producerOf: Function }, writeBody: (id: string, text: string) => Promise<void>, removeBody: (id: string) => Promise<void>,
 *   now?: () => number }} deps
 * @returns {{ deliver(a: { run: object, routine: object, project: string, ping?: boolean }): Promise<{ status: "recorded"|"already"|"skipped", id?: string, reason?: string }> }}
 */
export function createRoutineReports({ book, runs, writeBody, removeBody, now = Date.now }) {
  async function deliver({ run, routine, project, ping = true }) {
    const verdict = artifactVerdict(run, routine);
    if (!verdict.ok) return { status: "skipped", reason: verdict.reason };
    if (typeof project !== "string" || !project) return { status: "skipped", reason: "no-project" };
    const report = run.report;
    const rev = run.reportRev ?? 1;
    // the run's own item, agent and model (a job's session is found in the run table); a headless run has none
    const who = (run.sessionID || run.jobId ? runs.producerOf(run.sessionID ?? null, { jobId: run.jobId ?? null }) : null) ?? {};
    const text = bodyOf(report);
    const id = `art_${randomUUID()}`;
    await writeBody(id, text);
    let out;
    try {
      out = book.record({
        id, sourceKey: `routine-run:${run.id}:${rev}`, versionKey: `routine:${routine?.id ?? run.routineId}`,
        project, itemId: who.itemId ?? null, requestId: who.requestId ?? null, jobId: who.jobId ?? run.jobId ?? null, sessionId: run.sessionID ?? null,
        kind: "report", source: SOURCE, title: report.title, preview: text.replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS),
        payload: { bodyFile: `${id}.md`, chars: text.length, routineId: routine?.id ?? run.routineId, runId: run.id },
        size: Buffer.byteLength(text, "utf8"), agent: who.agent ?? null, agentName: who.agentName ?? null, model: who.model ?? null, forUser: true,
        // the Ready ping (S3): "Ready: <routine name>", at most one per routine in its window; `ping: false` (the routine's notify setting) makes none
        ping: ping ? { title: routine?.name || report.title, requestKey: `routine:${routine?.id ?? run.routineId}` } : false,
        // dated when the run ended (a repair days later keeps the honest time, and a late report of an older run can't supersede a newer run's)
        createdAt: run.endedAt ?? now(),
      });
    } catch (e) {
      await removeBody(id).catch((r) => console.warn("[routine-reports] couldn't remove an unused body:", r?.message ?? r));
      throw e;
    }
    // a retry made the same artifact already: the body this attempt wrote is not needed
    if (!out.created) {
      await removeBody(id).catch((r) => console.warn("[routine-reports] couldn't remove an unused body:", r?.message ?? r));
      return { status: "already", id: out.row.id };
    }
    return { status: "recorded", id: out.row.id };
  }
  return { deliver, seeReports: (runs) => seeReportsOfRuns(book, runs) };
}
