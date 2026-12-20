// The work-modes Schedules in the demo (`?demo&desktop&wmschedules`): the mockup's thirteen schedules in five projects with the three failed daily checks, and the page of the first (r9 `#routines`,
// `#schedule`). Served only with `wmschedules`, so no other capture moves. Active and Run now work on the in-memory copy, like every demo control.
//
// The Ronda pulse has six runs, the newest a real-shaped report (`routineReportFixtures.ts`), and its run pages open (`routines:run-get`); `&wmrun=long|running|needs` makes its newest run a longer
// report, a run that is running, or one that needs you (the report page's other states: nothing to report and failed are runs #48 and #49).

import type { Api } from "../../shared/api.js";
import type { RoutineDetail, RoutineRun } from "../../shared/routines.js";
import { nowMs } from "../clock.js";
import { PULSE_BODY, PULSE_LONG_EXTRA, PULSE_ROUTINE_ID, pulseRuns } from "../work/routineReportFixtures.js";
import { run, schedulesFixture } from "../work/schedulesFixtures.js";

export const WM_SCHEDULES = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmschedules");

// built when first read, on the app's own clock (the demo pins it), so "Today" is today
let built: ReturnType<typeof schedulesFixture> | null = null;
const fx = () => (built ??= withPulse(schedulesFixture(nowMs()), nowMs()));
const WM_RUN = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("wmrun") : null;

/** The pulse's runs on its page, and its newest as the schedule's last run (the list and the page agree). */
function withPulse(f: ReturnType<typeof schedulesFixture>, now: number): ReturnType<typeof schedulesFixture> {
  const runs = pulseRuns(now);
  const newest = runs[runs.length - 1];
  if (WM_RUN === "long" && newest.report) newest.report = { ...newest.report, body: PULSE_BODY + PULSE_LONG_EXTRA };
  if (WM_RUN === "running") Object.assign(newest, { status: "running", trigger: "manual", report: null, reportCount: 0, endedAt: null, tokens: null, notifiedAt: null, memoryDiff: null, sent: undefined, startedAt: now - (4 * 60 + 12) * 1000 });
  if (WM_RUN === "needs") Object.assign(newest, { status: "needs_input", report: null, reportCount: 0, endedAt: null, tokens: null, notifiedAt: null, memoryDiff: null, sent: undefined, question: "The PostHog key in the credential file is rejected. Use the key from the Ronda .env instead?" });
  const routine = f.summary.routines.find((r) => r.id === PULSE_ROUTINE_ID);
  if (!routine) return f;
  f.summary.lastRuns[PULSE_ROUTINE_ID] = newest;
  f.details[PULSE_ROUTINE_ID] = { routine, memory: "", runs: [...runs].reverse(), hasMore: false, stats: { runCount: runs.length, firstRunAt: runs[0].startedAt, avgTokens: null } };
  return f;
}

const allRuns = (): RoutineRun[] => Object.values(fx().details).flatMap((d) => d.runs);
const queued: RoutineRun[] = [];

const detailOf = (id: string): RoutineDetail => {
  const routine = fx().summary.routines.find((r) => r.id === id);
  if (!routine) throw new Error("That schedule no longer exists.");
  const base = fx().details[id] ?? { routine, memory: "", runs: [], hasMore: false, stats: { runCount: 0, firstRunAt: null, avgTokens: null } };
  const last = fx().summary.lastRuns[id];
  return { ...base, routine, runs: [...queued.filter((r) => r.routineId === id), ...(fx().details[id] ? base.runs : last ? [last] : [])] };
};

export const demoWmSchedulesApi: Partial<Api> = {
  routinesSummary: () => Promise.resolve({ ...fx().summary, now: nowMs() }),
  routinesGet: (id: string) => Promise.resolve(detailOf(id)),
  routinesUpdate: (id: string, patch: { enabled?: boolean }) => {
    const r = fx().summary.routines.find((x) => x.id === id);
    if (!r) return Promise.reject(new Error("That schedule no longer exists."));
    if (patch.enabled != null) r.enabled = patch.enabled;
    return Promise.resolve(r);
  },
  routinesRunNow: (id: string) => {
    const r = fx().summary.routines.find((x) => x.id === id);
    if (!r) return Promise.reject(new Error("That schedule no longer exists."));
    const already = queued.some((q) => q.routineId === id);
    if (!already) queued.unshift(run({ id: `queued${queued.length}`, routineId: id, routineName: r.name, projectName: r.projectName, status: "queued", queuedAt: nowMs(), startedAt: null, endedAt: null }));
    return Promise.resolve({ run: queued[0], alreadyQueued: already });
  },
  routinesRunGet: (runId: string) => {
    const found = allRuns().find((r) => r.id === runId);
    const routine = found && fx().summary.routines.find((r) => r.id === found.routineId);
    if (!found || !routine) return Promise.reject(new Error("That run no longer exists."));
    // opening a finished run reads it, as the box does
    if (found.readAt == null && !["running", "queued", "needs_input"].includes(found.status)) found.readAt = nowMs();
    const siblings = (fx().details[routine.id]?.runs ?? []).slice().sort((a, b) => a.seq - b.seq);
    const at = siblings.findIndex((r) => r.id === runId);
    return Promise.resolve({ run: found, routine, prevRunId: at > 0 ? siblings[at - 1].id : null, nextRunId: at >= 0 && at < siblings.length - 1 ? siblings[at + 1].id : null });
  },
  routinesMarkRead: () => Promise.resolve({ updated: 0 }),
  routinesSendToChat: (input: { runId: string }) => {
    const found = allRuns().find((r) => r.id === input.runId);
    if (!found) return Promise.reject(new Error("That run no longer exists."));
    const sent = { via: "composer" as const, at: nowMs(), sessionId: "ses_ronda_chat", chatName: "Ronda", messageId: `msg_${found.id}_sent`, delivery: "delivered" as const, next: [], replied: false };
    found.sent = [...(found.sent ?? []), sent];
    return Promise.resolve({ ok: true as const, sessionId: sent.sessionId, messageId: sent.messageId, chatName: "Ronda" });
  },
  agentsOpenChat: () => Promise.reject(new Error("Not available in the demo.")),
};
