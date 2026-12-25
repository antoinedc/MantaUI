import { describe, expect, it } from "vitest";
import { earlierLines, recoveryText } from "../../shared/workWords.mjs";
import type { RoutineRun } from "../../shared/routines";
import type { ActivityRow, NowRow, StatusBlock, WorkItem } from "../../shared/workTypes";
import { earlierRowView, nowRowView, ruleRows } from "./projectView";
import { runState } from "./schedulesView";
import { cellView } from "../agents/agentsView";
import type { DelegateJob, FleetCell, FleetEnded, NeedsYou } from "../../shared/types";
import { useStore } from "../store";
import { sessionHead } from "./agentSession";
import { jobPill } from "./jobPanelView";
import { answeredRow, needCards } from "./needsCards";
import { runRecoveries } from "../jobProgress";
import { endedRow } from "./sessionsView";
import { lineWords } from "./taskLines";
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

describe("recovery where a run is known by its job", () => {
  const answered = (value: string, label: string, cause: string, effect: string) => {
    const wait = { itemId: null, number: null, project: null, title: "q", reason: "failure", text: "", since: 1, waitId: "fq_1", holdSeq: 1, question: "q", options: [label], optionValues: [value], recommended: label, next: { kind: "apply" }, failure: { cause, tasks: [], taskCount: 1, projects: [], effects: [effect] } };
    return answeredRow(needCards({ itemWaits: [wait], questions: [], count: 1 } as unknown as NeedsYou, 2, "Manta").decisions[0], label).rest;
  };
  it("confirms a risky answer without repeating the risk", () => {
    expect(answered("send-rest", "Send the 4", "may-have-sent", "Up to 4 may get the same message twice.")).toBe("Manta is acting on your answer.");
    expect(answered("retry", "Run it again", "check-failed", "Something may go out twice.")).toBe("Manta is acting on your answer.");
    expect(answered("retry", "Try again", "stalled", "It starts again now.")).toBe("It starts again now.");
  });
  it("reads each run's state from the job list, superseded and never-started runs too", () => {
    const jobs = [
      { id: "a", status: "failed", recovery: { state: "acting" } },
      { id: "b", status: "failed", recovery: { state: "asking" } },
      { id: "c", status: "failed", supersededBy: "d" },
      { id: "d", status: "done", supersededBy: "e" },
      { id: "e", status: "failed" },
    ] as unknown as DelegateJob[];
    useStore.getState().setJobs(jobs);
    const first = useStore.getState().jobRecovery;
    expect(first).toEqual({ a: "recovering", b: "asking", c: "replaced" });
    expect(runRecoveries(jobs, first)).toBe(first);
    useStore.getState().setJobs([]);
  });
  it("says it on the task line and the job panel, and leaves any other failed run as it was", () => {
    const failed = { phase: "ended", state: "failed" } as const;
    expect(lineWords(failed, "recovering")).toEqual({ tone: "run", words: "recovering" });
    expect(lineWords({ phase: "not-started" }, "asking")).toEqual({ tone: "you", words: "waiting for your answer" });
    expect(lineWords(failed, "replaced")).toEqual({ tone: "idle", words: "stopped" });
    expect(lineWords(failed)).toEqual({ tone: "bad", words: "failed" });
    expect(jobPill(failed, "recovering")).toEqual({ tone: "you", label: "Recovering" });
    expect(jobPill({ phase: "not-started" }, "asking")).toEqual({ tone: "you", label: "Waiting for your answer" });
    expect(jobPill(failed, "replaced")).toEqual({ tone: "idle", label: "Stopped" });
    expect(jobPill({ phase: "not-started" })).toEqual({ tone: "bad", label: "Failed to start" });
  });
  it("says it on the Sessions row and its page", () => {
    const task = { jobId: "a", rootJobId: "a", title: "T", agentSlug: "dev", project: "p", endedAt: 0, startedAt: 0, outcome: "didnt-finish", branch: null } as unknown as FleetEnded;
    const name = () => "Dev";
    expect(endedRow(task, 0, none, name, "recovering")).toMatchObject({ logo: "run", logoLabel: "Recovering", sub: "Dev · Recovering" });
    expect(endedRow({ ...task, outcome: "interrupted" }, 0, none, name, "asking")).toMatchObject({ logo: "you", sub: "Dev · Waiting for your answer" });
    expect(endedRow(task, 0, none, name)).toMatchObject({ logo: "bad", sub: expect.stringMatching(/^Dev · didn’t finish at /) });
    expect(sessionHead({ kind: "ended", task }, 0, none, name, "recovering")).toMatchObject({ logo: "run", state: "Recovering" });
    expect(sessionHead({ kind: "ended", task }, 0, none, name, "asking")).toMatchObject({ logo: "you", state: "Waiting for your answer" });
    expect(sessionHead({ kind: "ended", task }, 0, none, name)).toMatchObject({ logo: "bad", state: "Didn’t finish" });
  });
  it("says it on a seat, without the error", () => {
    const cell: FleetCell = { jobId: "a", title: "T", at: 0, state: "failed", detail: "boom" };
    expect(cellView(cell, "recovering")).toMatchObject({ line: "Recovering", tone: "running", logo: { state: "run" } });
    expect(cellView(cell, "asking")).toMatchObject({ line: "Waiting for your answer", tone: "warn", logo: { state: "you" } });
    expect(cellView(cell)).toMatchObject({ line: "Failed · boom", tone: "error" });
  });
});
