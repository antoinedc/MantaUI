// The job panel's words (UI: a chip in the conversation whose run is no task's). Expected values are the task panel's own wording (taskPanelView: "Running for", "Who", "Model", "Sonnet 5.5 (auto)") and the chip's state words.

import { describe, expect, it } from "vitest";
import type { DelegateJob } from "../../shared/types";
import type { JobPanelRef } from "./jobPanelStore";
import { jobCanOpen, jobFacts, jobPill, jobSteps, jobSubtitle, liveState } from "./jobPanelView";
import { catalogueOf } from "./projectView";

const T0 = new Date(2026, 11, 18, 9, 41).getTime();
const CATALOGUE = catalogueOf([{ providerID: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet 5.5" }]);
const SONNET = "anthropic/claude-sonnet-5-5";

const job = (over: Record<string, unknown> = {}): DelegateJob => ({ id: "j1", status: "running", origin: "delegate", modelUsed: SONNET, model: null, startedAt: T0, finishedAt: null, createdAt: T0, activity: null, ...over }) as unknown as DelegateJob;
const ref = (over: Partial<JobPanelRef> = {}): JobPanelRef => ({ title: "Fix the table", state: { phase: "running" }, at: T0, model: SONNET, run: { jobId: "j1", canOpen: true, agentName: "Dev", report: null, notes: [], error: null, model: SONNET, auto: false }, ...over });

describe("the pill", () => {
  it("is the chip's own state words, capitalised, in the task panel's tones", () => {
    expect(jobPill({ phase: "running" })).toEqual({ tone: "you", label: "Running" });
    expect(jobPill({ phase: "ended", state: "completed" })).toEqual({ tone: "ok", label: "Done" });
    expect(jobPill({ phase: "ended", state: "failed" })).toEqual({ tone: "bad", label: "Failed" });
    expect(jobPill({ phase: "not-started" })).toEqual({ tone: "bad", label: "Failed to start" });
    expect(jobPill({ phase: "paused", questions: 2 }).label).toBe("Paused · 2 questions waiting");
  });

  it("follows the job: a run that ended since the chip was pressed is ended; a starting one that is running now is running; a finished chip is not changed by the job", () => {
    expect(liveState({ phase: "running" }, job({ status: "done" }))).toEqual({ phase: "ended", state: "completed" });
    expect(liveState({ phase: "running" }, job({ status: "stopped" }))).toEqual({ phase: "ended", state: "stopped" });
    expect(liveState({ phase: "starting" }, job())).toEqual({ phase: "running", questions: undefined });
    expect(liveState({ phase: "ended", state: "failed" }, job({ status: "done" }))).toEqual({ phase: "ended", state: "failed" });
    expect(liveState({ phase: "running" }, undefined)).toEqual({ phase: "running" });
  });
});

describe("Open session", () => {
  it("is judged on the state as it is now: not while starting or when it never started, open once the job runs, ended or uncertain", () => {
    expect(jobCanOpen(liveState({ phase: "starting" }, job({ status: "queued" })))).toBe(false);
    expect(jobCanOpen(liveState({ phase: "starting" }, job({ status: "running" })))).toBe(true);
    expect(jobCanOpen({ phase: "not-started" })).toBe(false);
    for (const phase of ["running", "paused", "settling", "uncertain", "ended"] as const) expect(jobCanOpen({ phase }), phase).toBe(true);
  });
});

describe("the facts", () => {
  it("the model is the catalogue's name, with '(auto)' when the launch named none; never 'Auto'", () => {
    const auto = jobFacts(ref(), job(), T0 + 5 * 60_000, undefined, CATALOGUE);
    expect(auto).toContainEqual({ label: "Model", value: "Sonnet 5.5 (auto)" });
    const named = jobFacts(ref(), job({ requestedModel: SONNET, model: SONNET }), T0, undefined, CATALOGUE);
    expect(named).toContainEqual({ label: "Model", value: "Sonnet 5.5" });
    const none = jobFacts(ref({ model: null }), job({ modelUsed: null }), T0, undefined, CATALOGUE);
    expect(none.map((f) => f.label)).not.toContain("Model");
  });

  it("a job whose record is gone says the model its chip carried, plainly (nothing says Auto chose it)", () => {
    const f = jobFacts(ref({ state: { phase: "ended", state: "completed" } }), undefined, T0, undefined, CATALOGUE);
    expect(f).toEqual([{ label: "Who", value: "Dev" }, { label: "Model", value: "Sonnet 5.5" }]);
  });

  it("says what it is doing now and how long it has run while it runs, how long it ran once ended, and nothing of either before it started", () => {
    const running = jobFacts(ref(), job({ activity: "Editing the table" }), T0 + 12 * 60_000, undefined, CATALOGUE);
    expect(running).toEqual([{ label: "Now", value: "Editing the table" }, { label: "Who", value: "Dev" }, { label: "Model", value: "Sonnet 5.5 (auto)" }, { label: "Running for", value: "12 min" }]);
    const ended = jobFacts(ref({ state: { phase: "ended", state: "completed" } }), job({ status: "done", finishedAt: T0 + 3 * 60_000, activity: "old" }), T0 + 99 * 60_000, undefined, CATALOGUE);
    expect(ended.map((f) => `${f.label}: ${f.value}`)).toEqual(["Who: Dev", "Model: Sonnet 5.5 (auto)", "Ran for: 3 min"]);
    const starting = jobFacts(ref({ state: { phase: "starting" } }), job({ status: "queued", startedAt: 0 }), T0, undefined, CATALOGUE);
    expect(starting.map((f) => f.label)).toEqual(["Who", "Model"]);
  });

  it("uses the box's clock for a running job", () => {
    const f = jobFacts(ref(), job(), T0, 10 * 60_000, CATALOGUE);
    expect(f).toContainEqual({ label: "Running for", value: "10 min" });
  });
});

describe("steps and the subtitle", () => {
  const view = (items: Array<{ text: string; status: "done" | "current" | "pending" }>) => ({ steps: { done: 1, total: 3, current: null, items, source: "checklist", planRevision: 1, grewAt: null } });

  it("lists the job's own steps as rows (done, the current one, pending) with how far it is", () => {
    const s = jobSteps(job({ view: view([{ text: "Read", status: "done" }, { text: "Write", status: "current" }, { text: "Ship", status: "pending" }]) }));
    expect(s!.summary).toBe("1 of 3");
    expect(s!.rows.map((r) => [r.label, r.logo])).toEqual([["Read", "ok"], ["Write", "run"], ["Ship", "queued"]]);
    expect(jobSteps(job())).toBeNull();
  });

  it("a job that reported only a count has the count as a fact, not a list", () => {
    const f = jobFacts(ref(), job({ view: view([]) }), T0, undefined, CATALOGUE);
    expect(f).toContainEqual({ label: "Steps", value: "1 of 3 done" });
  });

  it("says when it started: the job's own start, else when the conversation saw it, else nothing", () => {
    expect(jobSubtitle(ref({ at: null }), job(), T0)).toMatch(/^Started \d{1,2}:\d{2}/);
    expect(jobSubtitle(ref({ at: T0 }), undefined, T0)).toMatch(/^Started /);
    expect(jobSubtitle(ref({ at: null }), undefined, T0)).toBeNull();
  });
});
