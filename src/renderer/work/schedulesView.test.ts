import { describe, expect, it } from "vitest";
import type { RoutineRun } from "../../shared/routines";
import { SCHEDULES_NOW as NOW, routine, run, schedulesFixture } from "./schedulesFixtures";
import {
  cadenceWords, dayLabel, effectiveFilter, filterRows, groupByProject, lastRunKind, logoOf, nextRunRow, outcomePhrase, projectChips, runRows, scheduleRow, scheduleRows, splitUnread, tellsYou,
} from "./schedulesView";
import { projectLabel } from "../routinesView";

const T = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime();
const report = (outcome: "findings" | "nothing", summary = "", title = "A title") => ({ outcome, title, summary, body: "" }) as const;

describe("cadence in words (round 9 §2: 'Every Monday at 9:00')", () => {
  it.each([
    ["0 9 * * 1", "Every Monday at 9:00"],
    ["0 10 * * 5", "Every Friday at 10:00"],
    ["30 9 * * *", "Every day at 9:30"],
    ["0 9 * * 1-5", "Every weekday at 9:00"],
    ["0 9 * * 1,3", "Every Monday and Wednesday at 9:00"],
    ["0 9 * * 1,3,5", "Every Monday, Wednesday and Friday at 9:00"],
    ["0 9 7 * *", "Monthly on the 7th at 9:00"],
    ["0 * * * *", "Every hour"],
    ["15 * * * *", "Every hour at :15"],
    ["0 10 25 12 *", "Every year on 25 Dec at 10:00"],
  ])("%s → %s", (cron, words) => {
    expect(cadenceWords(cron)).toBe(words);
  });
});

describe("the last run's state", () => {
  it("a report is 'rep', nothing (or no report) is 'ok', a run that didn't finish is 'fail'", () => {
    expect(lastRunKind({ status: "done", report: report("findings") })).toBe("rep");
    expect(lastRunKind({ status: "done", report: report("nothing") })).toBe("ok");
    expect(lastRunKind({ status: "done", report: null })).toBe("ok");
    expect(lastRunKind({ status: "failed", report: null })).toBe("fail");
    expect(lastRunKind({ status: "timed_out", report: null })).toBe("fail");
    expect(lastRunKind({ status: "running", report: null })).toBe("run");
    expect(lastRunKind({ status: "queued", report: null })).toBe("queued");
    expect(lastRunKind({ status: "needs_input", report: null })).toBe("you");
    expect(lastRunKind({ status: "cancelled", report: null })).toBe("stopped");
    expect(lastRunKind(null)).toBe("none");
  });

  it("is drawn as the mockup's logos: ok green, a report blue, failed red, never run the quiet one", () => {
    expect([logoOf("ok"), logoOf("rep"), logoOf("fail"), logoOf("none"), logoOf("run")]).toEqual(["ok", "you", "bad", "queued", "run"]);
  });
});

describe("the last outcome in one phrase", () => {
  const ended = (over: Partial<RoutineRun>) => run({ queuedAt: NOW - 1000, startedAt: NOW - 1000, endedAt: NOW - 500, ...over });
  it("says the day and what it found: 'Today: 1 signup, 32 edits by 2 workspaces'", () => {
    expect(outcomePhrase(ended({ report: report("findings", "1 signup, 32 edits by 2 workspaces") }), NOW, "en-US")).toBe("Today: 1 signup, 32 edits by 2 workspaces");
  });
  it("an older run says its date: 'Dec 14: nothing to report'", () => {
    const t = T(14, 9);
    expect(outcomePhrase(run({ queuedAt: t, startedAt: t, endedAt: t + 60_000, report: report("nothing") }), NOW, "en-US")).toBe("Dec 14: nothing to report");
  });
  it("a run with nothing to report says only that in the list, even when it wrote a summary (the summary is on the schedule's page)", () => {
    const r = ended({ report: report("nothing", "1 merge (correct), 0 brake blocks.") });
    expect(outcomePhrase(r, NOW, "en-US")).toBe("Today: nothing to report");
    expect(runRows([r], NOW)[0].detail).toBe("1 merge (correct), 0 brake blocks.");
  });
  it("a run that didn't finish says so, a schedule that never ran says so, a run in flight says what it waits for", () => {
    expect(outcomePhrase(ended({ status: "failed", error: "boom" }), NOW)).toBe("Today: didn’t finish");
    expect(outcomePhrase(ended({ status: "timed_out" }), NOW)).toBe("Today: didn’t finish");
    expect(outcomePhrase(null, NOW)).toBe("Not run yet");
    expect(outcomePhrase(ended({ status: "running", endedAt: null }), NOW)).toBe("Running now");
    expect(outcomePhrase(ended({ status: "needs_input", endedAt: null }), NOW)).toBe("Waiting for your answer");
  });
  it("yesterday is a word, not a date", () => {
    expect(dayLabel(T(17, 9), NOW)).toBe("Yesterday");
    expect(dayLabel(T(19, 9), NOW)).toBe("Tomorrow");
  });
});

describe("a row", () => {
  const { summary } = schedulesFixture();
  const rows = scheduleRows(summary, NOW, "en-GB");
  const byName = (n: string) => rows.find((r) => r.name.startsWith(n))!;

  it("is the cadence and the next run, then the outcome", () => {
    const r = byName("Weekly duplicate-merge");
    expect(r.when).toMatch(/^Every Friday at 10:00 · next (Fri,? 25 Dec|Fri,? Dec 25) 10:00$/);
    expect(r.outcome).toBe("Today: nothing to report");
    expect(byName("Daily Ronda pulse").when).toBe("Every day at 9:00 · next Tomorrow 9:00");
    expect(byName("Reader: timeouts").outcome).toBe("Not run yet");
  });

  it("takes its logo from the last run; a paused schedule is quiet and says so; one inside a chat has no cadence of its own", () => {
    expect(byName("Daily Ronda pulse").logo).toBe("you");
    expect(byName("Follow-up PR").logo).toBe("bad");
    const r = routine({ enabled: false, cron: "0 9 * * 1" });
    const paused = scheduleRow(r, run({ status: "failed" }), NOW);
    expect(paused.logo).toBe("idle");
    expect(paused.when).toBe("Every Monday at 9:00 · paused");
    const inChat = scheduleRow(routine({ destination: { type: "session", sessionID: "s", followupId: "f", enabledBeforeMove: true } }), null, NOW);
    expect(inChat.when).toBe("Runs inside a chat");
    expect(inChat.inChat).toBe(true);
  });
});

describe("groups and filters", () => {
  const rows = scheduleRows(schedulesFixture().summary, NOW);

  it("one card per project, alphabetical, with the schedules of each", () => {
    expect(groupByProject(rows).map((g) => [g.project, g.rows.length])).toEqual([["Envie", 3], ["Leasebot", 2], ["MantaUI", 2], ["Ronda", 4], ["Team", 2]]);
    expect(projectChips(rows)).toEqual(["Envie", "Leasebot", "MantaUI", "Ronda", "Team"]);
  });

  it("a routine with no project and no folder is 'No project', last", () => {
    const r = scheduleRow(routine({ projectName: null, directory: "" }), null, NOW);
    expect(r.project).toBe("No project");
    expect(projectChips([r, ...rows].slice(0, 3)).at(-1)).toBe("No project");
  });

  it("Project and Last run combine: Failed in Ronda is two, Report ready anywhere is five", () => {
    expect(filterRows(rows, { project: "Ronda", last: "fail" }).map((r) => r.name)).toEqual(["Follow-up PR fix live check (PR #657)", "Start a new website: 30-day check"]);
    expect(filterRows(rows, { project: null, last: "rep" })).toHaveLength(5);
    expect(filterRows(rows, { project: null, last: "fail" })).toHaveLength(3);
    expect(filterRows(rows, { project: null, last: "ok" })).toHaveLength(4);
    expect(filterRows(rows, { project: null, last: null })).toHaveLength(13);
  });

  it("a project that has no schedule any more applies nothing", () => {
    expect(effectiveFilter(rows, { project: "Gone", last: "fail" })).toEqual({ project: null, last: "fail" });
  });
});

describe("the runs of one schedule", () => {
  it("newest first, whatever order they came in, each with its outcome and what it found", () => {
    const runs = [
      run({ id: "old", queuedAt: T(11, 10), startedAt: T(11, 10), endedAt: T(11, 10, 3), report: report("nothing", "All quiet.") }),
      run({ id: "new", queuedAt: T(18, 10), startedAt: T(18, 10), endedAt: T(18, 10, 4), report: report("findings", "Two merges looked wrong.") }),
      run({ id: "mid", queuedAt: T(14, 10), startedAt: T(14, 10), endedAt: T(14, 10, 1), status: "failed", error: "PostHog returned 401" }),
    ];
    const rows = runRows(runs, NOW, "en-GB");
    expect(rows.map((r) => r.id)).toEqual(["new", "mid", "old"]);
    expect(rows.map((r) => r.label)).toEqual(["Report ready", "Failed", "Nothing to report"]);
    expect(rows.map((r) => r.detail)).toEqual(["Two merges looked wrong.", "PostHog returned 401", "All quiet."]);
    expect(rows[0].when).toBe("Today at 10:00");
  });

  it("a failed run with no reason says it didn't finish", () => {
    expect(runRows([run({ status: "failed", error: null })], NOW)[0].detail).toBe("The run didn’t finish.");
  });

  it("the next run is listed for an active schedule, not for a paused one or one inside a chat", () => {
    expect(nextRunRow(routine({ nextRunAt: T(25, 10) }), NOW, "en-GB")!.when).toMatch(/^Fri,? 25 Dec at 10:00$/);
    expect(nextRunRow(routine({ enabled: false, nextRunAt: null }), NOW)).toBeNull();
    expect(nextRunRow(routine({ nextRunAt: T(25, 10), destination: { type: "session", sessionID: "s", followupId: "f", enabledBeforeMove: true } }), NOW)).toBeNull();
  });
});

describe("words", () => {
  it("what each notify setting tells you", () => {
    expect(tellsYou("findings")).toBe("tells you only when something changed");
    expect(tellsYou("failures")).toBe("tells you only when a run fails");
  });
});

describe("unread first, and the search", () => {
  const rows = () => {
    const f = schedulesFixture().summary;
    return scheduleRows({ ...f, unreadBy: { rondapuls: 100, mantadisk: 300, teamcheck: 200 } }, NOW);
  };
  it("splitUnread: the routines with an unread run, newest unread run first; the others keep their order", () => {
    const all = rows();
    const { unread, rest } = splitUnread(all);
    expect(unread.map((r) => r.id)).toEqual(["mantadisk", "teamcheck", "rondapuls"]);
    expect(rest.map((r) => r.id)).toEqual(all.filter((r) => !["mantadisk", "teamcheck", "rondapuls"].includes(r.id)).map((r) => r.id));
    expect(splitUnread(scheduleRows({ ...schedulesFixture().summary, unreadBy: {} }, NOW)).unread).toEqual([]);
  });
  it("an unread row knows its newest unread run: the listed one, else the last run when that is the unread one, else none", () => {
    const f = schedulesFixture().summary;
    const last = f.lastRuns.mantadisk!;
    const older = { ...last, id: "olderUnread", routineId: "rondapuls", endedAt: 100 };
    const all = scheduleRows({ ...f, findings: [older, { ...older, id: "oldest", endedAt: 50 }], unreadBy: { rondapuls: 100, mantadisk: last.endedAt!, teamcheck: 200 } }, NOW);
    const runOf = (id: string) => all.find((r) => r.id === id)!.unreadRunId;
    expect([runOf("rondapuls"), runOf("mantadisk"), runOf("teamcheck"), runOf("leasebotq")]).toEqual(["olderUnread", last.id, null, null]);
  });
  it("filterRows by what was typed: a routine's name or its project, any case, trimmed; with the chips", () => {
    const all = rows();
    expect(filterRows(all, { project: null, last: null, query: " DISK " }).map((r) => r.id)).toEqual(["mantadisk"]);
    expect(filterRows(all, { project: null, last: null, query: "leasebot" }).map((r) => r.id)).toEqual(["leasebotq", "leasebotr"]);
    expect(filterRows(all, { project: null, last: null, query: "" })).toHaveLength(13);
    expect(filterRows(all, { project: "Ronda", last: "fail", query: "website" }).map((r) => r.id)).toEqual(["rondaweb3"]);
  });
});

describe("a routine's project is the registry's name or 'No project', never its folder's name", () => {
  const home = routine({ id: "agenthome", projectName: null, directory: "/home/dev/.manta/agents/dev/home" });
  it("a routine the registry puts in no project is under 'No project', not under its folder's basename ('home')", () => {
    const row = scheduleRow(home, null, NOW);
    expect(row.project).toBe("No project");
    expect(projectLabel(home)).toBe("No project");
    expect(projectChips(scheduleRows({ ...schedulesFixture().summary, routines: [home], lastRuns: {} }, NOW))).toEqual(["No project"]);
  });
  it("a routine in a project keeps the registry's name", () => {
    expect(projectLabel(routine({ projectName: "Ronda", directory: "/x/y/something-else" }))).toBe("Ronda");
  });
});
