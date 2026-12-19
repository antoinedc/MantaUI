// An agent's session as the read-only view shows it (UI build plan P5: A5.2, row 13): Manta's brief, the steps in the box's words, and the header. Messages run through the BOX's own annotation
// (`viewed`), so the rows are what the box sends.

import { describe, expect, it } from "vitest";
import { viewed } from "../testRunViews";
import { T, asst, text, tool, turn, user } from "./stepsFixtures";
import { MIN, endedTask, runTask } from "./sessionFixtures";
import { aboutSession, briefAndSteps, sessionHead } from "./agentSession";

const NOW = new Date(2026, 11, 18, 10, 15).getTime();
const CAT = new Map([["anthropic/claude-sonnet-5-5", "Sonnet 5.5"]]);
const names = (s: string) => (s === "dev" ? "dev" : s);

describe("briefAndSteps", () => {
  it("the brief is the first thing said to the agent, with when; the steps are the rows of every run, in order", () => {
    const { brief, steps } = briefAndSteps(viewed([user("u1", "Send the weekly numbers to PostHog as two events."), ...turn().slice(1)]));
    expect(brief).toEqual({ text: "Send the weekly numbers to PostHog as two events.", at: T });
    expect(steps.map((s) => s.title)).toEqual(["Read 3 files, ran a command", "Started 2 tasks"]);
    expect(steps[0].detail).toBe("Read a.ts · Read b.ts · Read c.ts · ls");
    expect(steps[1].tasks.map((t) => t.title)).toEqual(["Fix quotes", "Review"]);
  });

  it("steps from every turn, not only the last; a session that has not started has none", () => {
    const more = [user("u2", "and the other one"), asst("a3", [tool("a3", "read", { filePath: "/p/d.ts" }), text("a3", "Read it.")])];
    expect(briefAndSteps(viewed([...turn(), ...more])).steps).toHaveLength(3);
    expect(briefAndSteps([])).toEqual({ brief: null, steps: [] });
  });

  it("a session with no words from anyone has no brief", () => {
    const { brief, steps } = briefAndSteps(viewed([asst("a1", [tool("a1", "read", { filePath: "/p/a.ts" }), text("a1", "x")])]));
    expect(brief).toBeNull();
    expect(steps).toHaveLength(1);
  });
});

describe("sessionHead", () => {
  it("a running session: state, who on which model, how long, the branch, and what it is doing now", () => {
    const h = sessionHead({ kind: "running", task: runTask({ startedAt: NOW - 28 * MIN }) }, NOW, CAT, names);
    expect(h).toMatchObject({ logo: "run", state: "Running", line: "dev with Sonnet 5.5 · 28 min · branch build-duplicate-merge", now: "Running the API suite on a Freestyle VM", number: 210, running: true, isTask: true });
  });

  it("a session whose model isn't known says who runs it, never 'with Auto'", () => {
    expect(sessionHead({ kind: "running", task: runTask({ model: null, startedAt: NOW - 28 * MIN }) }, NOW, CAT, names).line).toBe("dev · 28 min · branch build-duplicate-merge");
    expect(sessionHead({ kind: "ended", task: endedTask({ model: null }) }, NOW, CAT, names).line).toMatch(/^dev · ended at /);
  });

  it("a paused one is not running now; a chat that is working has no task of its own", () => {
    expect(sessionHead({ kind: "running", task: runTask({ status: "paused-by-you" }) }, NOW, CAT, names)).toMatchObject({ logo: "wait", state: "Paused", now: null, running: true, paused: true });
    expect(sessionHead({ kind: "running", task: runTask() }, NOW, CAT, names).paused).toBe(false);
    expect(sessionHead({ kind: "running", task: runTask({ kind: "chat", jobId: "" }) }, NOW, CAT, names).isTask).toBe(false);
  });

  it("an ended one says how it ended and when; nothing is running", () => {
    const h = sessionHead({ kind: "ended", task: endedTask({ endedAt: new Date(2026, 11, 18, 9, 58).getTime(), branch: "fix-words" }) }, NOW, CAT, names);
    expect(h).toMatchObject({ logo: "ok", state: "Done", running: false, now: null });
    expect(h.line).toMatch(/^dev with Sonnet 5\.5 · ended at .*9:58.* · branch fix-words$/);
    expect(sessionHead({ kind: "ended", task: endedTask({ outcome: "didnt-finish" }) }, NOW, CAT, names)).toMatchObject({ logo: "bad", state: "Didn’t finish" });
  });
});

describe("aboutSession", () => {
  it("what is typed about a task carries its number; about one with no number, its title", () => {
    expect(aboutSession({ number: 210, title: "x" })).toMatchObject({ ref: "#210" });
    expect(aboutSession({ number: 210, title: "x" }).frame("use two events")).toBe("Re #210: use two events");
    expect(aboutSession({ number: null, title: "iOS build" }).frame("why?")).toBe("Re “iOS build”: why?");
  });
});
