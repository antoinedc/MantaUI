// The words of a routine run's report page (mockup C): the state a run is in, the run line, "Replaces …", "Memory updated", the problems' order and counts. Expected values are the old routine view's
// own wording and the mockup's worked example (run #53), not the code's output.

import { describe, expect, it } from "vitest";
import type { RoutineRun } from "../../shared/routines";
import { SCHEDULES_NOW, run } from "./schedulesFixtures";
import { ITEM_WORD, itemCounts, memoryLine, noReportLine, replacesRefs, reportState, runLine, runWhen, sortedItems } from "./routineReportView";

const T = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime();
const report = (outcome: "findings" | "nothing") => ({ outcome, title: "t", summary: "s", body: "" });

describe("reportState", () => {
  const state = (over: Partial<RoutineRun>) => reportState(run(over));
  it("a run with a report shows it, findings or nothing, whatever else happened", () => {
    expect(state({ status: "done", report: report("findings") })).toBe("report");
    expect(state({ status: "done", report: report("nothing") })).toBe("nothing");
    expect(state({ status: "failed", report: report("findings") })).toBe("report");
  });
  it("a run without one is what it is doing or how it ended", () => {
    expect(state({ status: "failed" })).toBe("failed");
    expect(state({ status: "timed_out" })).toBe("failed");
    expect(state({ status: "running" })).toBe("running");
    expect(state({ status: "needs_input" })).toBe("needs");
    expect(state({ status: "queued" })).toBe("waiting");
    expect(state({ status: "cancelled" })).toBe("stopped");
    expect(state({ status: "skipped" })).toBe("skipped");
  });
});

describe("runLine", () => {
  const now = T(18, 10, 13);
  it("a finished run: trigger · start · duration · tokens · when you were told (the mockup's run #53)", () => {
    const r = run({ trigger: "scheduled", startedAt: T(18, 9, 2), endedAt: T(18, 9, 2) + 13 * 60_000 + 41_000, tokens: 6_700_000, notifiedAt: T(18, 9, 16) });
    expect(runLine(r, now)).toEqual(["Scheduled run", "started 9:02", "13m 41s", "6.7M tokens", "Notified you at 9:16"]);
  });
  it("filed quietly when nobody was told, and no tokens when the box doesn't know them", () => {
    const r = run({ trigger: "manual", startedAt: T(18, 9, 0), endedAt: T(18, 9, 0) + 12 * 60_000 + 30_000, tokens: null, notifiedAt: null });
    expect(runLine(r, now)).toEqual(["Manual run", "started 9:00", "12m 30s", "Filed quietly"]);
  });
  it("a run still going says how long it has been going, and not how it will end", () => {
    const r = run({ status: "running", trigger: "manual", startedAt: T(18, 10, 9), endedAt: null, tokens: null });
    expect(runLine(r, now)).toEqual(["Manual run", "started 10:09", "running for 4m 00s"]);
  });
  it("a run waiting for the person has been waiting, not running: it says when it started and no duration", () => {
    const r = run({ status: "needs_input", trigger: "scheduled", startedAt: T(17, 9, 2), endedAt: null, tokens: null });
    expect(runLine(r, now)).toEqual(["Scheduled run", "started 9:02"]);
  });
  it("a run still in line has no start", () => {
    expect(runLine(run({ status: "queued", startedAt: null, endedAt: null }), now)).toEqual(["Scheduled run", "waiting in line"]);
  });
  it("names the model that ran it, after the tokens and before when you were told: the model text helper's words, never 'Auto'", () => {
    const r = run({ startedAt: T(18, 9, 2), endedAt: T(18, 9, 2) + 13 * 60_000 + 41_000, tokens: 6_700_000, notifiedAt: T(18, 9, 16) });
    expect(runLine(r, now, "Sonnet 5.5 (auto)")).toEqual(["Scheduled run", "started 9:02", "13m 41s", "6.7M tokens", "Sonnet 5.5 (auto)", "Notified you at 9:16"]);
    expect(runLine(r, now, null)).toEqual(runLine(r, now));
  });
  it("a run that is going, or waiting for you, names its model too; one still in line has none yet", () => {
    expect(runLine(run({ status: "running", trigger: "manual", startedAt: T(18, 10, 9), endedAt: null, tokens: null }), now, "Opus 5")).toEqual(["Manual run", "started 10:09", "running for 4m 00s", "Opus 5"]);
    expect(runLine(run({ status: "needs_input", startedAt: T(17, 9, 2), endedAt: null, tokens: null }), now, "Opus 5")).toEqual(["Scheduled run", "started 9:02", "Opus 5"]);
    expect(runLine(run({ status: "queued", startedAt: null, endedAt: null }), now, "Opus 5")).toEqual(["Scheduled run", "waiting in line"]);
  });
});

describe("runWhen", () => {
  it("is the day and the clock, in the Schedules page's words", () => {
    expect(runWhen(run({ startedAt: T(18, 9, 2) }), SCHEDULES_NOW)).toBe("Today at 9:02");
    expect(runWhen(run({ startedAt: null, queuedAt: T(17, 9, 0) }), SCHEDULES_NOW)).toBe("Yesterday at 9:00");
  });
});

describe("replacesRefs", () => {
  const refs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, seq: 50 - i }));
  it("names up to four runs", () => {
    expect(replacesRefs({ folds: refs(2) }).shown.map((f) => f.seq)).toEqual([50, 49]);
    expect(replacesRefs({ folds: refs(4) })).toMatchObject({ more: 0 });
  });
  it("names three and counts the rest above four", () => {
    const r = replacesRefs({ folds: refs(6) });
    expect(r.shown).toHaveLength(3);
    expect(r.more).toBe(3);
  });
  it("is empty for a run that replaced nothing", () => {
    expect(replacesRefs({ folds: [] })).toEqual({ shown: [], more: 0 });
  });
});

describe("memoryLine", () => {
  it("says how many lines the run added", () => {
    expect(memoryLine({ memoryDiff: { added: ["a", "b", "c"] } })?.text).toBe("Memory updated · +3 lines");
    expect(memoryLine({ memoryDiff: { added: ["a"] } })?.text).toBe("Memory updated · +1 line");
  });
  it("is nothing when the run added none", () => {
    expect(memoryLine({ memoryDiff: null })).toBeNull();
    expect(memoryLine({ memoryDiff: { added: [] } })).toBeNull();
  });
});

describe("noReportLine", () => {
  it("is the box's reason for a failure, with a sentence when it gave none", () => {
    expect(noReportLine({ status: "failed", error: "PostHog returned 401", notes: [] })).toBe("PostHog returned 401");
    expect(noReportLine({ status: "failed", error: null, notes: [] })).toBe("The run didn’t finish.");
    expect(noReportLine({ status: "timed_out", error: null, notes: [] })).toBe("The run took too long and was stopped.");
  });
  it("says what a waiting, stopped or skipped run is", () => {
    expect(noReportLine({ status: "queued", error: null, notes: [] })).toMatch(/waiting in line/);
    expect(noReportLine({ status: "cancelled", error: null, notes: [] })).toBe("This run was stopped.");
    expect(noReportLine({ status: "skipped", error: null, notes: ["Missed while the box was off"] })).toBe("Missed while the box was off");
  });
});

describe("the problems", () => {
  const item = (key: string, status: "new" | "still-open" | "resolved") => ({ key, title: key, status });
  const items = [item("a", "resolved"), item("b", "new"), item("c", "still-open"), item("d", "new")];
  it("are new first, then still open, then resolved, each in the box's order", () => {
    expect(sortedItems(items).map((i) => i.key)).toEqual(["b", "d", "c", "a"]);
  });
  it("are counted in that order, leaving out a status with none", () => {
    expect(itemCounts(items)).toEqual(["2 new", "1 still open", "1 resolved"]);
    expect(itemCounts([item("x", "resolved")])).toEqual(["1 resolved"]);
    expect(itemCounts(undefined)).toEqual([]);
  });
  it("have the old view's words", () => {
    expect(ITEM_WORD).toEqual({ new: "New", "still-open": "Still open", resolved: "Resolved" });
  });
});
