// Which task a line is about (taskIndex.ts). Expected values are the rule in that file's header, worked by hand with the rows below. The real ids are the ones the box writes: `job_<uuid>`.

import { describe, expect, it } from "vitest";
import type { ActivityRow, NowRow } from "../../shared/workTypes";
import { MATCH_WINDOW_MS, resolveTask, type TaskIndex } from "./taskIndex";

const T = 1_800_000_000_000;
const JOB_A = "job_0a1b2c3d-1111-4222-8333-444455556666";
const JOB_B = "job_0a1b2c3d-1111-4222-8333-777788889999";
const JOB_Q = "job_0a1b2c3d-1111-4222-8333-aaaabbbbcccc";

const now = (over: Partial<NowRow> = {}): NowRow => ({ itemId: "itm_1", number: 1, title: "One", runs: 1, agent: "dev", agentName: "Dev", model: "m/a", startedAt: T, line: null, step: null, jobId: JOB_A, sessionId: null, ...over });
const started = (over: Partial<ActivityRow> = {}): ActivityRow => ({ at: T, kind: "run-started", itemId: "itm_1", number: 1, title: "One", agent: "dev", agentName: "Dev", model: "m/a", ...over });
const index = (rows: ActivityRow[] = [], live: NowRow[] = []): TaskIndex => ({ now: live, activity: rows });

describe("a line whose job is known: exact, never by time", () => {
  it("is the live run with that job, by its real job_<uuid> id", () => {
    expect(resolveTask(index([], [now(), now({ jobId: JOB_B, itemId: "itm_2", number: 2 })]), { kind: "start", jobId: JOB_B, at: T })).toMatchObject({ itemId: "itm_2", number: 2 });
  });

  it("is the feed's row for that job when the run is no longer live (a finished task's result)", () => {
    const rows = [started({ jobId: JOB_A, at: T }), started({ jobId: JOB_A, kind: "run-ended", at: T + 60_000, model: "m/final" }), started({ jobId: JOB_B, itemId: "itm_2", number: 2, at: T })];
    expect(resolveTask(index(rows), { kind: "end", jobId: JOB_A, at: T + 61_000 })).toMatchObject({ itemId: "itm_1", number: 1, model: "m/final" }); // the newest row of the run
  });

  it("is nothing when the job is in neither list, even though a run of the same agent started in the window (a queued task is not that run)", () => {
    const rows = [started({ jobId: JOB_B, itemId: "itm_2", number: 2, at: T + 5_000 })];
    expect(resolveTask(index(rows, [now({ jobId: JOB_B, itemId: "itm_2", number: 2 })]), { kind: "start", jobId: JOB_Q, at: T + 4_000, agent: "dev" })).toBeNull();
  });

  it("is nothing on a box whose rows carry no job id (no time guess to fall back on)", () => {
    const rows = [started({ at: T + 5_000 })];
    expect(resolveTask(index(rows), { kind: "start", jobId: JOB_A, at: T + 4_000, agent: "dev" })).toBeNull();
  });
});

describe("a line with no job known: the one run of that agent in the window", () => {
  const two = [started({ at: T + 1_000 }), started({ itemId: "itm_2", number: 2, title: "Two", at: T + 2_000 })];

  it("is that run when it is the only one", () => {
    expect(resolveTask(index([two[0]]), { kind: "start", at: T + 3_000, agent: "agent-dev" })).toMatchObject({ number: 1 });
  });

  it("is nothing when two different tasks started in the window and the line can't tell which (it must not take the first)", () => {
    expect(resolveTask(index(two), { kind: "start", at: T + 3_000, agent: "dev", title: "Something else" })).toBeNull();
    expect(resolveTask(index(two), { kind: "start", at: T + 3_000, agent: "dev" })).toBeNull();
  });

  it("is the one whose title is the line's own, when that picks exactly one of them", () => {
    expect(resolveTask(index(two), { kind: "start", at: T + 3_000, agent: "dev", title: " TWO " })).toMatchObject({ number: 2 });
  });

  it("is nothing outside the window, for another agent, or for a start when an end was asked", () => {
    expect(resolveTask(index([two[0]]), { kind: "start", at: T + MATCH_WINDOW_MS + 2_000, agent: "dev" })).toBeNull();
    expect(resolveTask(index([two[0]]), { kind: "start", at: T + 3_000, agent: "reviewer" })).toBeNull();
    expect(resolveTask(index([two[0]]), { kind: "end", at: T + 3_000, agent: "dev" })).toBeNull();
  });

  it("is nothing without a time", () => {
    expect(resolveTask(index([two[0]]), { kind: "start", at: null })).toBeNull();
  });
});
