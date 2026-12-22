// Fixtures for the Schedules tests and the demo (`?demo&desktop`): the round-9 mockup's thirteen schedules (r9 `SCH`) as the wire shapes of `routines:summary` and `routines:get`, built around a `now`
// so the days read the same ("Today", "Tomorrow") whenever they are drawn. Test and demo support only.

import type { Routine, RoutineDetail, RoutineRun, RoutinesSummary } from "../../shared/routines";

/** Fri 18 Dec 2026, 10:13 in the viewer's zone: the mockup's "today" (its weekly Friday review has run at 10:00; the daily pulse at 9:00). */
export const SCHEDULES_NOW = new Date(2026, 11, 18, 10, 13).getTime();

const DAY = 86_400_000;
const at = (now: number, daysFromToday: number, h: number, m: number) => {
  const d = new Date(now);
  d.setDate(d.getDate() + daysFromToday);
  d.setHours(h, m, 0, 0);
  return d.getTime();
};
/** The next time `dow` (0 = Sunday) comes round at h:m, strictly after today's own run if that has passed. */
const nextDow = (now: number, dow: number, h: number, m: number) => {
  const today = new Date(now).getDay();
  const ahead = (dow - today + 7) % 7;
  const t = at(now, ahead, h, m);
  return t > now ? t : at(now, ahead + 7, h, m);
};
/** The latest time `dow` came round at h:m before now (a week ago when it is today). */
const lastDow = (now: number, dow: number, h: number, m: number) => nextDow(now, dow, h, m) - 7 * DAY;

type Kind = "rep" | "ok" | "fail" | "";

type Row = {
  id: string;
  project: string;
  name: string;
  cron: string;
  next: (now: number) => number;
  last: (now: number) => number;
  kind: Kind;
  summary: string;
};

const daily = (h: number, m: number) => ({ next: (now: number) => (at(now, 0, h, m) > now ? at(now, 0, h, m) : at(now, 1, h, m)), last: (now: number) => (at(now, 0, h, m) <= now ? at(now, 0, h, m) : at(now, -1, h, m)) });
const weekly = (dow: number, h: number, m: number) => ({ next: (now: number) => nextDow(now, dow, h, m), last: (now: number) => lastDow(now, dow, h, m) });

// kind: rep = a report, ok = nothing to report, fail = didn't finish, "" = never ran. The summaries are the mockup's phrases.
const ROWS: Row[] = [
  { id: "wk0duplic", project: "Envie", name: "Weekly duplicate-merge and announced-count review", cron: "0 10 * * 5", ...weekly(5, 10, 0), last: (now) => at(now, 0, 10, 0), kind: "ok", summary: "1 merge (correct), 0 brake blocks, announced counts unchanged. No ping, no artifact." },
  { id: "shortname", project: "Envie", name: "Short-name menu survives 60-day refresh (#31)", cron: "0 9 * * 1", ...weekly(1, 9, 0), kind: "ok", summary: "nothing to report" },
  { id: "readerwk2", project: "Envie", name: "Reader: timeouts and read time, week 2", cron: "0 10 25 12 *", next: (now) => new Date(new Date(now).getFullYear(), 11, 25, 10, 0).getTime(), last: () => 0, kind: "", summary: "" },
  { id: "rondapuls", project: "Ronda", name: "Daily Ronda pulse", cron: "0 9 * * *", ...daily(9, 0), kind: "rep", summary: "1 signup, 32 edits by 2 workspaces" },
  { id: "rondapr65", project: "Ronda", name: "Follow-up PR fix live check (PR #657)", cron: "30 9 * * *", ...daily(9, 30), kind: "fail", summary: "" },
  { id: "rondaweb3", project: "Ronda", name: "Start a new website: 30-day check", cron: "0 9 * * *", ...daily(9, 0), kind: "fail", summary: "" },
  { id: "rondachat", project: "Ronda", name: "ChatGPT extensions v1 reach and activation", cron: "0 9 * * 1", ...weekly(1, 9, 0), kind: "rep", summary: "reach 29%, no regression" },
  { id: "leasebotq", project: "Leasebot", name: "Tenanture daily prod quality review", cron: "30 9 * * *", ...daily(9, 30), kind: "fail", summary: "" },
  { id: "leasebotr", project: "Leasebot", name: "Rent matcher monitor: Avena", cron: "0 9 * * *", ...daily(9, 0), kind: "ok", summary: "quiet day" },
  { id: "mantadisk", project: "MantaUI", name: "Weekly disk audit", cron: "0 9 * * 1", ...weekly(1, 9, 0), kind: "rep", summary: "/ at 98%, opencode-tmp +6.9 GB" },
  { id: "mantaunat", project: "MantaUI", name: "Unattended work: check after release", cron: "20 10 * * *", ...daily(10, 20), last: (now) => at(now, 0, 10, 20), kind: "rep", summary: "no waits found" },
  { id: "teamcheck", project: "Team", name: "Team check-up", cron: "0 9 * * 1", ...weekly(1, 9, 0), kind: "ok", summary: "nothing to change" },
  { id: "teamrefre", project: "Team", name: "Refresh @reviewer", cron: "0 9 7 * *", next: (now) => new Date(new Date(now).getFullYear(), new Date(now).getMonth() + 1, 7, 9, 0).getTime(), last: (now) => at(now, 0, 9, 0), kind: "rep", summary: "A change is waiting for your click" },
];

export function routine(over: Partial<Routine> = {}): Routine {
  return {
    id: "rtn00001", name: "Weekly check", prompt: "Look at it.", icon: "calendar-clock", directory: "/home/dev/projects/envie", projectName: "Envie", cron: "0 9 * * 1", access: "read", model: null, notify: "findings",
    rollUp: true, enabled: true, destination: { type: "new-session" }, catchUpHours: 6, createdAt: 1, updatedAt: 1, createdFrom: null, nextRunAt: null, memoryUpdatedByRunId: null, agent: null, ...over,
  };
}

export function run(over: Partial<RoutineRun> = {}): RoutineRun {
  return {
    id: "run0000001", routineName: "Weekly check", projectName: "Envie", routineId: "rtn00001", seq: 1, trigger: "scheduled", status: "done", queuedAt: SCHEDULES_NOW - 3_600_000, startedAt: SCHEDULES_NOW - 3_600_000, endedAt: SCHEDULES_NOW - 3_000_000,
    sessionID: null, worktree: null, report: null, error: null, notes: [], readAt: null, notifiedAt: null, keptInSidebar: false, memoryDiff: null, tokens: null, question: null, reprompted: false, reportCount: 0,
    memoryAtStart: "", unreadAtStart: [], folds: [], foldedInto: null, reportRev: 0, ...over,
  };
}

const lastRunOf = (r: Row, rt: Routine, now: number): RoutineRun | null => {
  if (!r.kind) return null;
  const t = r.last(now);
  const base = { id: `run${r.id}`, routineId: rt.id, routineName: rt.name, projectName: rt.projectName, queuedAt: t, startedAt: t, endedAt: t + 4 * 60_000, seq: 4, readAt: r.kind === "ok" ? t : null };
  if (r.kind === "fail") return run({ ...base, status: "failed", error: "The task didn’t finish: the box restarted." });
  return run({ ...base, report: { outcome: r.kind === "rep" ? "findings" : "nothing", title: r.name, summary: r.summary, body: "" }, reportCount: 1 });
};

export type ScheduleFixture = { summary: RoutinesSummary; details: Record<string, RoutineDetail> };

/** The summary the Schedules list reads, with `failedUnpicked` the mockup's 3 (the three failed daily checks), three unread reports, and the detail the mockup draws for its first schedule. */
export function schedulesFixture(now = SCHEDULES_NOW): ScheduleFixture {
  const routines = ROWS.map((r) => routine({ id: r.id, name: r.name, projectName: r.project, cron: r.cron, nextRunAt: r.next(now), directory: `/home/dev/projects/${r.project.toLowerCase()}` }));
  const lastRuns: RoutinesSummary["lastRuns"] = {};
  ROWS.forEach((r, i) => (lastRuns[r.id] = lastRunOf(r, routines[i], now)));
  const failedUnpickedBy = Object.fromEntries(ROWS.filter((r) => r.kind === "fail").map((r) => [r.id, 1]));
  // the three reports nobody has opened (the sidebar's 3): a routine's `unreadBy` is when its newest unread run ended
  const unreadBy = Object.fromEntries(["rondapuls", "mantadisk", "rondachat"].map((id) => [id, lastRuns[id]!.endedAt!]));
  const summary: RoutinesSummary = {
    needsYou: 0, unread: 3, unreadBy, failedUnpicked: Object.keys(failedUnpickedBy).length, failedUnpickedBy, concurrency: 2, routines, lastRuns, needs: [], findings: [], running: [], waiting: [], followups: [], orphaned: [],
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone, now,
  };
  const first = routines[0];
  const firstRun = lastRuns[first.id];
  const details: Record<string, RoutineDetail> = {
    [first.id]: { routine: first, memory: "", runs: firstRun ? [firstRun] : [], hasMore: false, stats: { runCount: 1, firstRunAt: firstRun?.startedAt ?? null, avgTokens: null } },
  };
  return { summary, details };
}
