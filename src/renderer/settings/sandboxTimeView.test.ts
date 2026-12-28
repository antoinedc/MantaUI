// The words and figures of "Where sandbox time goes": docs/screens/servers/time-report-mockup.html and time-report.md.

import { describe, expect, it } from "vitest";
import { insideText, mostly, otherLine, partsOf, percent, runningLine, sinceText, splitLine, stepBar, stepName, summaryLine } from "./sandboxTimeView";

const HOUR = 3_600_000;

describe("the five parts", () => {
  it("are tests, model, git, builds and everything else, an unknown kind of a newer box included", () => {
    const parts = partsOf({ tests: 50, model: 20, git: 10, builds: 5, waiting: 10, quantum: 5 } as never);
    expect(parts.map((p) => [p.label, p.ms, p.share])).toEqual([["Tests", 50, 50], ["Model", 20, 20], ["Git", 10, 10], ["Builds", 5, 5], ["Other", 15, 15]]);
  });
  it("say less than 1% rather than 0%", () => {
    expect([percent(0), percent(0.3), percent(0.99), percent(1.4), percent(61.4)]).toEqual(["0%", "<1%", "<1%", "1%", "61%"]);
  });
  it("name what a task mostly did, and its shares largest first without the empty ones", () => {
    expect(mostly({ tests: 30, model: 70 })).toBe("Model 70%");
    expect(splitLine({ git: 10, tests: 60, model: 30 })).toBe("Tests 60% · Model 30% · Git 10%");
  });
});

describe("what Other holds", () => {
  const ms = { tests: 830, commands: 106, waiting: 21, checks: 18, files: 12, between: 4, installs: 3, model: 6 };
  it("is listed largest first, the parts under 1% together", () => {
    expect(otherLine(ms, "all")).toBe("Other: unsorted commands 11%, waiting 2%, type checks and lint 2%, reading and editing files 1%, pauses between steps and installs under 1% each.");
  });
  it("uses the short names inside a project", () => {
    expect(otherLine({ tests: 90, checks: 5, files: 3, between: 2 }, "project")).toBe("Other: type checks 5%, files 3%, between steps 2%.");
  });
  it("is left out when there is nothing in it", () => {
    expect(otherLine({ tests: 1 }, "all")).toBeNull();
  });
});

describe("the lines", () => {
  const since = new Date(2026, 11, 24, 12).getTime();
  it("sum the report up, with the day it starts or the last 30 days", () => {
    expect(summaryLine(410.3 * HOUR, 992, since)).toEqual({ about: "About 410 h", rest: "of work in 992 tasks since 24 Dec" });
    expect(summaryLine(2.5 * HOUR, 1, null)).toEqual({ about: "About 2.5 h", rest: "of work in 1 task in the last 30 days" });
    expect(sinceText(null)).toBe("in the last 30 days");
  });
  it("say what runs and for how long by the box's clock", () => {
    expect(runningLine({ running: true, now: { kind: "tests", since: 1_000 } }, 241_000)).toBe("Tests, running for 4m");
    expect(runningLine({ running: true }, 1)).toBe("Running now");
    expect(runningLine({}, 1)).toBeNull();
  });
  it("name a step, and the short commands folded into one, largest first", () => {
    expect([stepName("builds"), stepName("model"), stepName("between"), stepName("pause"), stepName("quantum" as never)]).toEqual(["Build", "Model working", "Model working", "Nothing recorded, not counted", "Other"]);
    expect(insideText({ git: 25_000, tests: 59_000 })).toBe("with short commands: tests 59s, git 25s");
  });
  it("place a step's bar within the task", () => {
    expect(stepBar({ from: 250, to: 500 }, { from: 0, to: 1000 })).toEqual({ left: 25, width: 25 });
    expect(stepBar({ from: 5, to: 5 }, { from: 5, to: 5 })).toEqual({ left: 0, width: 0 });
  });
});
