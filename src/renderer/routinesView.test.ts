import { describe, it, expect } from "vitest";
import type { RoutineRun } from "../shared/routines";
import {
  agoText,
  cadenceText,
  canSaveDraft,
  cronToSchedule,
  defaultRunSelection,
  draftErrors,
  draftFromRoutine,
  draftToInput,
  emptyDraft,
  foldedIntoLine,
  isQuietRun,
  isResolvedUpdate,
  replacesRefs,
  rollUpLabel,
  inboxTimeLabel,
  isUnreadRun,
  lastRunDetail,
  memoryLines,
  nextLabel,
  nextRunPhrase,
  notifyLabel,
  outcomeView,
  parseTimeInput,
  routineIcon,
  runDateParts,
  runDuration,
  runListTitle,
  runSentence,
  runTitle,
  scheduleToCron,
  splitInstructions,
  whenLabel,
  accessLine,
  filterRoutines,
} from "./routinesView";
import { CalendarClock, ChartLine } from "lucide-react";
import { routineIdOfToolPart, routineToolKind } from "./routineToolParts";

// Thu 30 Oct 2025 10:01 local — the demo's pinned clock.
const NOW = new Date(2025, 9, 30, 10, 1).getTime();
const at = (m: number, d: number, h: number, min: number) => new Date(2025, m - 1, d, h, min).getTime();

function run(over: Partial<RoutineRun>): RoutineRun {
  return {
    id: "r1",
    routineName: "x",
    projectName: null,
    routineId: "abcd1234",
    seq: 1,
    trigger: "scheduled",
    status: "done",
    queuedAt: at(10, 30, 9, 0),
    startedAt: at(10, 30, 9, 2),
    endedAt: at(10, 30, 9, 4) + 14_000,
    sessionID: "ses_1",
    worktree: null,
    report: null,
    error: null,
    notes: [],
    readAt: null,
    notifiedAt: null,
    keptInSidebar: false,
    memoryDiff: null,
    tokens: null,
    question: null,
    reprompted: false,
    reportCount: 0,
    memoryAtStart: "",
    unreadAtStart: [],
    folds: [],
    foldedInto: null,
    reportRev: 0,
    ...over,
  };
}

describe("nextLabel — same day H:MM, Tomorrow, Ddd H:MM within 6 days, Ddd D Mmm later", () => {
  it("same day", () => expect(nextLabel(at(10, 30, 11, 0), NOW)).toBe("11:00"));
  it("tomorrow", () => {
    expect(nextLabel(at(10, 31, 9, 0), NOW)).toBe("Tomorrow 9:00");
    expect(nextLabel(at(10, 31, 7, 0), NOW)).toBe("Tomorrow 7:00");
  });
  it("within the next 6 days", () => {
    expect(nextLabel(at(11, 5, 8, 30), NOW)).toBe("Wed 8:30");
    expect(nextLabel(at(11, 1, 14, 0), NOW)).toBe("Sat 14:00");
  });
  it("later", () => expect(nextLabel(at(11, 6, 10, 0), NOW)).toBe("Thu 6 Nov"));
  it("null is a dash", () => expect(nextLabel(null, NOW)).toBe("—"));
  it("hero phrase", () => {
    expect(nextRunPhrase(at(10, 31, 9, 0), NOW)).toBe("tomorrow at 9:00");
    expect(nextRunPhrase(at(10, 30, 11, 0), NOW)).toBe("today at 11:00");
  });
});

describe("time labels", () => {
  it("whenLabel / inbox / run date", () => {
    expect(whenLabel(at(10, 30, 9, 4), NOW)).toBe("Today 9:04");
    expect(whenLabel(at(10, 24, 16, 0), NOW)).toBe("Fri 16:00");
    expect(inboxTimeLabel(at(10, 30, 9, 4), NOW)).toBe("9:04");
    expect(inboxTimeLabel(at(10, 24, 9, 4), NOW)).toBe("Fri");
    expect(inboxTimeLabel(at(10, 1, 9, 4), NOW)).toBe("1 Oct");
    expect(runDateParts(at(10, 30, 9, 2))).toEqual({ day: "Thu 30", time: "9:02" });
  });
  it("durations and ages", () => {
    expect(runDuration(134_000)).toBe("2m 14s");
    expect(runDuration(18_000)).toBe("0m 18s");
    expect(agoText(NOW - 52_000, NOW)).toBe("52s");
    expect(agoText(NOW - 12 * 60_000, NOW)).toBe("12m");
  });
});

describe("outcomeView", () => {
  it("a run that reported gets no pill, whatever the outcome", () => {
    expect(outcomeView(run({ report: { outcome: "findings", title: "", summary: "", body: "" } }))).toBeNull();
    expect(outcomeView(run({ report: { outcome: "nothing", title: "", summary: "", body: "" } }))).toBeNull();
    expect(outcomeView(run({}))).toBeNull();
  });
  it("maps what is in flight or needs attention", () => {
    expect(outcomeView(run({ status: "running" }))).toMatchObject({ tone: "accent", dot: "running" });
    expect(outcomeView(run({ status: "queued" }), 2)).toMatchObject({ tone: "warn", label: "Queued · #2" });
    expect(outcomeView(run({ status: "needs_input" }))).toMatchObject({ tone: "danger", dot: "error", label: "Needs you" });
    expect(outcomeView(run({ status: "failed" }))).toMatchObject({ tone: "danger", label: "Failed" });
    expect(outcomeView(run({ status: "cancelled" }))?.label).toBe("Stopped");
    expect(outcomeView(run({ status: "timed_out" }))?.label).toBe("Timed out");
    expect(outcomeView(run({ status: "skipped" }))?.label).toBe("Skipped");
  });
  it("no label anywhere says Findings", () => {
    for (const status of ["running", "queued", "needs_input", "failed", "timed_out", "cancelled", "skipped", "done"] as const) {
      expect(outcomeView(run({ status, report: { outcome: "findings", title: "", summary: "", body: "" } }))?.label ?? "").not.toMatch(/finding/i);
    }
    expect(notifyLabel("findings")).toBe("Notify when there's news");
  });
});

describe("lastRunDetail", () => {
  it("per status", () => {
    expect(lastRunDetail(run({}), NOW)).toBe("Today 9:04 · 2m 14s");
    expect(lastRunDetail(run({ trigger: "catch_up", endedAt: at(10, 30, 7, 2) + 60_000, startedAt: at(10, 30, 7, 2) }), NOW)).toBe("Today 7:03 · caught up");
    expect(lastRunDetail(run({ status: "needs_input", startedAt: NOW - 12 * 60_000, endedAt: null }), NOW)).toBe("Waiting for your answer · 12m");
    expect(lastRunDetail(run({ status: "running", trigger: "manual", startedAt: NOW - 3 * 60_000, endedAt: null }), NOW)).toBe("You pressed Run now · 3m ago");
    expect(lastRunDetail(run({ status: "running", startedAt: NOW - 52_000, endedAt: null }), NOW)).toBe("Started 52s ago");
    expect(lastRunDetail(run({ status: "failed", error: "GitHub token expired", endedAt: at(10, 24, 16, 0) }), NOW)).toBe("Fri 16:00 · GitHub token expired");
  });
});

describe("schedule ⇄ cron round trip", () => {
  const exact = ["15 * * * *", "0 9 * * *", "30 7 * * 1-5", "30 9 * * 4", "0 9 * * 1,3,5", "0 9 15 * *"];
  for (const cron of exact) {
    it(`${cron} maps to a preset and back`, () => {
      const s = cronToSchedule(cron);
      expect(s.kind).not.toBe("custom");
      expect(scheduleToCron(s)).toBe(cron);
    });
  }
  it("picks the richest preset", () => {
    expect(cronToSchedule("0 9 * * 1-5").kind).toBe("weekdays");
    expect(cronToSchedule("0 9 * * 4").kind).toBe("weekly");
    expect(cronToSchedule("0 * * * *")).toMatchObject({ kind: "hourly", minute: 0 });
    expect(cronToSchedule("0 9 1 * *")).toMatchObject({ kind: "monthly", dom: 1 });
  });
  it("anything that a preset cannot reproduce exactly is Custom", () => {
    for (const cron of ["*/15 * * * *", "0 9 * * 1-3", "0 9 * * 3,1", "00 9 * * *", "0 9 * 6 *", "0 9,17 * * *", "not a cron", "0 9 1 * 1"]) {
      const s = cronToSchedule(cron);
      expect(s.kind, cron).toBe("custom");
      expect(scheduleToCron(s), cron).toBe(cron);
    }
  });
  it("weekly days canonicalise ascending, Sunday first", () => {
    expect(scheduleToCron({ ...cronToSchedule("0 9 * * 1"), kind: "weekly", days: [6, 0, 1] })).toBe("0 9 * * 0,1,6");
  });
  it("parses and validates times", () => {
    expect(parseTimeInput("9:05")).toEqual({ hour: 9, minute: 5 });
    expect(parseTimeInput("24:00")).toBeNull();
    expect(parseTimeInput("9:5")).toBeNull();
  });
});

describe("cadenceText", () => {
  it("dot style reproduces the mockup labels", () => {
    expect(cadenceText("0 9 * * 1-5")).toBe("Weekdays · 9:00");
    expect(cadenceText("30 9 * * 4")).toBe("Thursdays · 9:30");
    expect(cadenceText("0 7 * * *")).toBe("Daily · 7:00");
    expect(cadenceText("30 8 * * 3")).toBe("Wednesdays · 8:30");
    expect(cadenceText("0 14 * * 5")).toBe("Fridays · 14:00");
    expect(cadenceText("0 * * * *")).toBe("Hourly");
    expect(cadenceText("0 17 * * 5")).toBe("Fridays · 17:00");
  });
  it("at style for the hero chip; custom uses describeCron", () => {
    expect(cadenceText("0 9 * * 1-5", "at")).toBe("Weekdays at 9:00");
    expect(cadenceText("*/5 * * * *")).toBe("every 5 min");
    expect(cadenceText("0 9 * * 1,3", "at")).toBe("Mon, Wed at 9:00");
  });
});

describe("editor draft", () => {
  it("Create is disabled until name, instructions, folder and a valid schedule exist", () => {
    const d = emptyDraft();
    expect(canSaveDraft(d)).toBe(false);
    expect(Object.keys(draftErrors(d)).sort()).toEqual(["directory", "name", "prompt"]);
    const ok = { ...d, name: "n", prompt: "p", directory: "/home/x" };
    expect(canSaveDraft(ok)).toBe(true);
    expect(canSaveDraft({ ...ok, schedule: { ...ok.schedule, kind: "weekly", days: [] } })).toBe(false);
    expect(canSaveDraft({ ...ok, schedule: { ...ok.schedule, kind: "custom", cron: "* *" } })).toBe(false);
    expect(draftToInput(ok)).toMatchObject({ name: "n", cron: "0 9 * * *", access: "read", notify: "findings" });
  });
});

describe("memory + instructions", () => {
  it("tags headings and the lines the last run added", () => {
    const lines = memoryLines("## Watching\n- a\n  since Tue\n- old", ["- a", "since Tue"]);
    expect(lines.map((l) => l.kind)).toEqual(["heading", "added", "added", "plain"]);
  });
  it("splits $skill tokens", () => {
    expect(splitInstructions("Use $posthog-digest for yesterday.")).toEqual([
      { kind: "text", text: "Use " },
      { kind: "skill", text: "$posthog-digest" },
      { kind: "text", text: " for yesterday." },
    ]);
  });
  it("access line", () => {
    expect(accessLine({ access: "read", notify: "findings" })).toBe("Read-only");
    expect(accessLine({ access: "read", notify: "failures" })).toBe("Read-only · tells you only on failure");
    expect(accessLine({ access: "edit", notify: "findings" })).toBe("Can make changes · own branch");
  });
});

describe("icons + routine tool parts", () => {
  it("icon lookup falls back to the default", () => {
    expect(routineIcon("chart")).toBe(ChartLine);
    expect(routineIcon("nope")).toBe(CalendarClock);
  });
  it("only a COMPLETED routine tool part becomes a card", () => {
    expect(routineToolKind({ type: "tool", tool: "routine_report", state: { status: "completed" } })).toBe("report");
    expect(routineToolKind({ type: "tool", tool: "manta_routine_create", state: { status: "completed" } })).toBe("create");
    expect(routineToolKind({ type: "tool", tool: "routine_update", state: { status: "running" } })).toBeNull();
    expect(routineToolKind({ type: "tool", tool: "bash", state: { status: "completed" } })).toBeNull();
    expect(routineToolKind({ type: "text" })).toBeNull();
  });
  it("recovers the routine id from metadata, output or input", () => {
    expect(routineIdOfToolPart({ state: { metadata: { routineId: "0a1b2c3d" } } })).toBe("0a1b2c3d");
    expect(routineIdOfToolPart({ state: { output: "Created routine \"X\" (id 4f5e6d7c). Next run: tomorrow 9:00" } })).toBe("4f5e6d7c");
    expect(routineIdOfToolPart({ state: { input: { id: "11223344" }, output: "Updated." } })).toBe("11223344");
    expect(routineIdOfToolPart({ state: { output: "no id here" } })).toBeNull();
  });
});

describe("runTitle", () => {
  it("never repeats the outcome pill: an in-progress or plain run has no title of its own", () => {
    expect(runTitle(run({ status: "running", endedAt: null }))).toBe("");
    expect(runTitle(run({ status: "queued", startedAt: null, endedAt: null }))).toBe("");
    expect(runTitle(run({ status: "done" }))).toBe("");
  });
  it("uses the report title, the error, or the question", () => {
    expect(runTitle(run({ report: { outcome: "findings", title: "Signups up", summary: "", body: "" } as never }))).toBe("Signups up");
    expect(runTitle(run({ status: "failed", error: "Session crashed" }))).toBe("Session crashed");
    expect(runTitle(run({ status: "needs_input", question: "Which env?" }))).toBe("Which env?");
  });
});

describe("the run list", () => {
  const found = { outcome: "findings" as const, title: "T", summary: "", body: "" };
  const quiet = { outcome: "nothing" as const, title: "Q", summary: "", body: "" };
  it("titles: the report, the error, the question, else what the run is doing", () => {
    expect(runListTitle(run({ report: found }))).toBe("T");
    expect(runListTitle(run({ status: "failed", error: "Session crashed" }))).toBe("Session crashed");
    expect(runListTitle(run({ status: "needs_input", question: "Which env?" }))).toBe("Which env?");
    expect(runListTitle(run({ status: "running", endedAt: null }))).toBe("Running…");
    expect(runListTitle(run({ status: "queued", startedAt: null, endedAt: null }))).toBe("Waiting in line");
    expect(runListTitle(run({ status: "done" }))).toBe("Finished without a report");
  });
  it("one sentence for a run with no report", () => {
    expect(runSentence(run({ status: "cancelled" }))).toMatch(/stopped/);
    expect(runSentence(run({ status: "skipped", notes: ["Skipped: the box was busy"] }))).toBe("Skipped: the box was busy");
    expect(runSentence(run({ status: "done" }))).toMatch(/without filing a report/);
  });
  it("unread = terminal, never read, and something to look at", () => {
    expect(isUnreadRun(run({ report: found }))).toBe(true);
    expect(isUnreadRun(run({ report: found, readAt: 5 }))).toBe(false);
    expect(isUnreadRun(run({ report: quiet }))).toBe(false);
    expect(isUnreadRun(run({ status: "failed" }))).toBe(true);
    expect(isUnreadRun(run({ status: "timed_out" }))).toBe(true);
    expect(isUnreadRun(run({ status: "running", report: found }))).toBe(false);
  });
  it("default selection: the requested run, else the newest unread, else the newest, else About", () => {
    const newest = run({ id: "n", report: quiet, readAt: 1 });
    const unread = run({ id: "u", report: found });
    const older = run({ id: "o", report: found });
    expect(defaultRunSelection([newest, unread, older], "x")).toBe("x");
    expect(defaultRunSelection([newest, unread, older], "about")).toBe("about");
    expect(defaultRunSelection([newest, unread, older])).toBe("u");
    expect(defaultRunSelection([newest, run({ id: "r", report: found, readAt: 1 })])).toBe("n");
    expect(defaultRunSelection([])).toBe("about");
  });
});

describe("rolling updates — what the list and the pane say", () => {
  const nothing = { outcome: "nothing" as const, title: "All clear", summary: "", body: "" };
  const findings = { outcome: "findings" as const, title: "News", summary: "", body: "" };
  const refs = (...seqs: number[]) => seqs.map((seq) => ({ id: `r${seq}`, seq }));

  it("a resolved update is unread and not quiet; a replaced run is quiet; a plain nothing is quiet", () => {
    const resolved = run({ report: nothing, folds: refs(11) });
    expect(isResolvedUpdate(resolved)).toBe(true);
    expect(isUnreadRun(resolved)).toBe(true);
    expect(isQuietRun(resolved)).toBe(false);
    expect(isUnreadRun({ ...resolved, readAt: 5 })).toBe(false);

    const plain = run({ report: nothing, readAt: 1 });
    expect(isResolvedUpdate(plain)).toBe(false);
    expect(isUnreadRun(run({ report: nothing }))).toBe(false);
    expect(isQuietRun(plain)).toBe(true);

    const replaced = run({ report: findings, readAt: 1, foldedInto: { id: "r14", seq: 14 } });
    expect(isQuietRun(replaced)).toBe(true);
    expect(isQuietRun(run({ report: findings }))).toBe(false);
  });

  it("the newest unread run is still the default selection, resolved updates included", () => {
    const update = run({ id: "new", seq: 3, report: nothing, folds: refs(1, 2) });
    const old = run({ id: "old", seq: 2, report: findings, readAt: 1, foldedInto: { id: "new", seq: 3 } });
    expect(defaultRunSelection([update, old])).toBe("new");
  });

  it("'Folded into #N' only on a replaced run", () => {
    expect(foldedIntoLine(run({ foldedInto: { id: "x", seq: 14 } }))).toBe("Folded into #14");
    expect(foldedIntoLine(run({}))).toBeNull();
  });

  it("'Replaces …' names up to four runs, then the first three and a count", () => {
    expect(replacesRefs(run({}))).toEqual({ shown: [], more: 0 });
    expect(replacesRefs(run({ folds: refs(11, 12) }))).toEqual({ shown: refs(11, 12), more: 0 });
    expect(replacesRefs(run({ folds: refs(8, 9, 10, 11) }))).toEqual({ shown: refs(8, 9, 10, 11), more: 0 });
    expect(replacesRefs(run({ folds: refs(7, 8, 9, 10, 11) }))).toEqual({ shown: refs(7, 8, 9), more: 2 });
  });

  it("the About row and the editor draft carry the setting (a routine without the field reads as on)", () => {
    expect(rollUpLabel(true)).toBe("Updated in place until you read it");
    expect(rollUpLabel(false)).toBe("A new report each run");
    const base = { name: "n", prompt: "p", directory: "/x" };
    expect(emptyDraft().rollUp).toBe(true);
    expect(draftToInput({ ...emptyDraft("/x"), ...base }).rollUp).toBe(true);
    expect(draftToInput({ ...emptyDraft("/x"), ...base, rollUp: false }).rollUp).toBe(false);
    const routine = { name: "n", prompt: "p", icon: "chart", directory: "/x", model: null, cron: "0 9 * * *", access: "read", notify: "findings" } as never;
    expect(draftFromRoutine({ ...(routine as object), rollUp: false } as never).rollUp).toBe(false);
    expect(draftFromRoutine(routine).rollUp).toBe(true);
  });

  it("the draft carries the routine's agent: none by default and for old records, null clears", () => {
    const base = { name: "n", prompt: "p", directory: "/x" };
    expect(emptyDraft().agent).toBeNull();
    expect(draftToInput({ ...emptyDraft("/x"), ...base }).agent).toBeNull();
    expect(draftToInput({ ...emptyDraft("/x"), ...base, agent: "dev" }).agent).toBe("dev");
    const routine = { name: "n", prompt: "p", icon: "chart", directory: "/x", model: null, cron: "0 9 * * *", access: "read", notify: "findings" } as never;
    expect(draftFromRoutine(routine).agent).toBeNull();
    expect(draftFromRoutine({ ...(routine as object), agent: "seo" } as never).agent).toBe("seo");
  });
});

describe("filterRoutines", () => {
  const r = (name: string, projectName: string | null, enabled = true) =>
    ({ name, projectName, directory: projectName ? `/x/${projectName}` : "", enabled, destination: { type: "new-session" } }) as never;

  it("drops a chosen project once the search or the switch leaves it no routines, instead of showing an empty list", () => {
    const list = [r("a", "p1"), r("b", "p2", false)];
    const out = filterRoutines(list, { query: "", hideDisabled: true, project: "p2" });
    expect(out.project).toBeNull();
    expect(out.visible.map((x) => x.name)).toEqual(["a"]);
  });

  it("puts routines with no project under one 'No project' chip, last", () => {
    const out = filterRoutines([r("a", null), r("b", "zed"), r("c", null)], { query: "", hideDisabled: true, project: null });
    expect(out.chips).toEqual([
      { project: "zed", count: 1 },
      { project: "No project", count: 2 },
    ]);
    expect(filterRoutines([r("a", null), r("b", "zed")], { query: "", hideDisabled: true, project: "No project" }).visible.map((x) => x.name)).toEqual(["a"]);
  });

  it("never treats a routine that runs inside a chat as disabled", () => {
    const inChat = { ...(r("c", "p1", false) as object), destination: { type: "session" } } as never;
    expect(filterRoutines([inChat], { query: "", hideDisabled: true, project: null }).visible).toHaveLength(1);
  });
});
