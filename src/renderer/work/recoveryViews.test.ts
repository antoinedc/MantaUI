import { describe, expect, it } from "vitest";
import { earlierLines, recoveryText } from "../../shared/workWords.mjs";
import type { RoutineRun } from "../../shared/routines";
import type { ActivityRow, NowRow, StatusBlock, WorkItem } from "../../shared/workTypes";
import { earlierRowView, nowRowView, ruleRows } from "./projectView";
import { runState } from "./schedulesView";
import { factsOf, historyViews, pillFor } from "./taskPanelView";

const none = new Map<string, string>();
const recovering = { state: "recovering", step: "retry-at", at: 60_000, text: "Trying again at" } as const;
const earlier = { since: 0, counts: { shipped: 2, checks: 0, decisions: 0, failed: 7, failedThenPassed: 0 }, names: { kind: "failed", items: [{ number: 1, title: "A" }], more: 0 }, total: 9 } as never;

describe("recovery on the screens", () => {
  it("words a retry with its time, on the row under Now", () => {
    expect(recoveryText(recovering, () => "16:20")).toBe("Trying again at 16:20");
    const row = nowRowView({ itemId: "i", number: 1, title: "A", startedAt: 0, line: null, step: null, recovery: { state: "recovering", step: "look", text: "Manta is looking into it" } } as NowRow, 0, none);
    expect(row).toMatchObject({ recovering: true, sub: "Manta is looking into it", logo: "run" });
  });
  it("counts and names nothing as not finished, and draws the history grey", () => {
    expect(earlierLines(earlier, () => "09:02", { recovery: true })).toEqual({ line1: "Since 09:02 · 2 shipped", line2: null });
    expect(earlierLines(earlier, () => "09:02")?.line1).toContain("7 didn’t finish");
    const failed = { at: 0, kind: "run-ended", title: "A", status: "failed" } as ActivityRow;
    expect(earlierRowView(failed, 0, none, true).logo).toBe("queued");
    expect(earlierRowView(failed, 0, none).logo).toBe("bad");
    const item = { header: { pill: "next" }, history: [failed] } as unknown as WorkItem;
    expect(historyViews(item, 0, none, true)[0].logo).toBe("queued");
  });
  it("has no Failed row in the status rule", () => {
    const status = { state: "on-track", rule: ["failed", "on-track"].map((state) => ({ state, matched: false, counts: {} })) } as StatusBlock;
    expect(ruleRows(status, true).map((r) => [r.state, r.when])).toEqual([["on-track", "Work is running, recovering or queued."]]);
    expect(ruleRows(status).map((r) => r.state)).toEqual(["failed", "on-track"]);
  });
  it("says Recovering in the task panel", () => {
    const item = { header: { pill: "running" }, recovery: { state: "recovering", step: "look", text: "Manta is looking into it" }, history: [], now: null } as unknown as WorkItem;
    expect(pillFor(item).label).toBe("Recovering");
    expect(factsOf(item, 0, none)[0]).toEqual({ label: "Now", value: "Manta is looking into it" });
  });
  it("shows a routine's failed run as recovering, asked about or stopped, red only without recovery", () => {
    const run = { status: "failed", report: null } as RoutineRun;
    expect(runState(run, true, recovering)).toEqual({ kind: "run", label: "Recovering" });
    expect(runState(run, true, { ...recovering, state: "asking" })).toEqual({ kind: "you", label: "Waiting for your answer" });
    expect(runState(run, true).kind).toBe("stopped");
    expect(runState(run).kind).toBe("fail");
  });
});
