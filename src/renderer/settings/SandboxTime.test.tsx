// @vitest-environment jsdom
//
// "Where sandbox time goes" on fixtures: the states and the refresh of docs/superpowers/specs/2026-12-28-sandbox-time-report.md §6, §7.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { SandboxTime as Report, ServersList, TimeSteps, TimeTask } from "../../shared/servers";
import { mount, installMockApi, type Harness } from "../testHarness";
import { SandboxTime } from "./SandboxTime";

const NOW = new Date(2026, 11, 28, 17, 0).getTime();
const HOUR = 3_600_000;
const SENTENCE = "Your box couldn’t read this just now. It tries again by itself.";

const sandbox = (id: string, name: string, state = "ready") => ({ id, name, state }) as NonNullable<ServersList["sandboxes"]>[number];
const listOf = (...sandboxes: NonNullable<ServersList["sandboxes"]>): ServersList =>
  ({ canAdd: true, servers: [], adding: [], box: { name: "b", running: 0, places: 4, cpuPct: null, memUsedPct: null, diskFreeGb: null }, sandboxes }) as ServersList;
const LIST = listOf(sandbox("acme", "Acme Cloud"));

const task = (id: string, over: Partial<TimeTask> = {}): TimeTask => ({ id, title: `Task ${id}`, provider: "acme", from: NOW - HOUR, ms: { tests: 600_000, model: 200_000 }, rev: "1:1", ...over });
const project = (id: string, name: string, tasks: TimeTask[], ms = { tests: 3 * HOUR, model: HOUR }) => ({ id, name, running: tasks.filter((t) => t.running).length, ms, tasks });
const report = (projects: Report["projects"], over: Partial<Report> = {}): Report => ({
  at: NOW,
  since: new Date(2026, 11, 24, 9).getTime(),
  tasks: projects.reduce((n, p) => n + p.tasks.length, 0),
  providers: ["acme"],
  ms: { tests: 6 * HOUR, model: 2 * HOUR, commands: HOUR },
  projects,
  ...over,
});
const STEPS: TimeSteps = { from: NOW - HOUR, to: NOW, steps: [{ from: NOW - HOUR, to: NOW, kind: "tests", runs: 3 }] };
const TWO = () => report([project("p1", "atlas", [task("a")]), project("p2", "harbor", [task("h")])]);

let h: Harness | null = null;
afterEach(() => {
  h?.unmount();
  h = null;
  vi.useRealTimers();
  document.body.replaceChildren();
});

// (the harness's own flush waits on setTimeout, which is faked here)
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

type Answer = Report | { ok: false; code: "failed"; message: string } | Error;
async function open(first: Answer, { list = LIST as ServersList | null, steps = async (_id: string): Promise<TimeSteps> => STEPS } = {}) {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(NOW);
  const box = { answer: first };
  const read = vi.fn(async () => {
    if (box.answer instanceof Error) throw box.answer;
    return box.answer;
  });
  const readSteps = vi.fn(steps);
  installMockApi({ serversTime: read, serversTimeSteps: readSteps });
  h = mount(<SandboxTime list={list} />);
  await pass(0);
  return { box, read, readSteps, pass };
}

const text = () => h!.container.textContent!.replace(/\s+/g, " ");
const rowButton = (name: string) => [...h!.container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.startsWith(name))!;
const press = async (name: string) => {
  await act(async () => rowButton(name).click());
  await pass(0);
};
const busy = () => h!.container.querySelector('[aria-busy="true"]');

describe("the states", () => {
  it("shows one skeleton card until there is an answer", async () => {
    await open(report([], { reading: true }));
    expect(busy()?.getAttribute("aria-label")).toBe("Loading where sandbox time goes");
  });

  it("asks again after a second while the box is still reading", async () => {
    const { box, read, pass } = await open(report([], { reading: true }));
    box.answer = TWO();
    await pass(1_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(busy()).toBeNull();
    expect(text()).toContain("About 9.0 h of work in 2 tasks since 24 Dec");
  });

  it("shows the figures, with nothing to press but the rows", async () => {
    await open(TWO());
    expect(text()).toContain("Other: unsorted commands 11%.");
    expect(text()).toContain("These are estimates. A command that does several things counts once");
    expect([...h!.container.querySelectorAll("button, input, select, a")].map((e) => e.textContent)).toEqual(["atlas", "harbor"]);
    expect([...h!.container.querySelectorAll("button")].map((b) => b.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
  });

  it("says the sentence when nothing could be read, and keeps the last figures under it after a good answer", async () => {
    const { box, pass } = await open(new Error("boom"));
    expect(text()).toContain(SENTENCE);
    expect(text()).not.toContain("About");
    box.answer = TWO();
    await pass(30_000);
    expect(text()).not.toContain(SENTENCE);
    box.answer = { ok: false, code: "failed", message: SENTENCE };
    await pass(30_000);
    expect(h!.container.querySelector('[role="alert"]')?.textContent).toBe(SENTENCE);
    expect(text()).toContain("About 9.0 h");
  });

  it("says what will be here while no task has run and a provider is on", async () => {
    await open(report([]));
    expect(text()).toContain("No task has run in a sandbox yet. Once one has, you see here how much of its time went to tests, builds and the model.");
  });

  it("leaves the group out when nothing ran and every provider is off, or there is none", async () => {
    await open(report([]), { list: listOf(sandbox("acme", "Acme Cloud", "off")) });
    expect(h!.container.innerHTML).toBe("");
    h!.unmount();
    await open(report([]), { list: listOf() });
    expect(h!.container.innerHTML).toBe("");
  });

  it("asks to update an older box", async () => {
    await open(new Error("unknown rpc channel: servers:time"));
    expect(text()).toContain("Update your box to see where sandbox time goes");
  });

  it("names each task's provider only when there is more than one, by its id when the list has no name", async () => {
    const tasks = [task("a"), task("b", { provider: "other" })];
    await open(report([project("p1", "atlas", tasks)], { providers: ["acme", "other"] }));
    expect([...h!.container.querySelectorAll("h5 small")].map((e) => e.textContent!.trim())).toEqual(["Acme Cloud", "other"]);
    h!.unmount();
    await open(report([project("p1", "atlas", tasks)]));
    expect(h!.container.querySelectorAll("h5 small")).toHaveLength(0);
  });

  it("opens the only project from the start, and only then", async () => {
    const { pass } = await open(report([project("p1", "atlas", [task("a")])]));
    expect(rowButton("atlas").getAttribute("aria-expanded")).toBe("true");
    await press("atlas");
    await pass(30_000);
    expect(rowButton("atlas").getAttribute("aria-expanded")).toBe("false");
  });

  it("says what runs, for how long by the box's clock, or that something does", async () => {
    const running = task("a", { running: true, now: { kind: "tests", since: NOW - 4 * 60_000 } });
    const first = report([project("p1", "atlas", [running, task("b", { running: true })])]);
    const { box, pass } = await open(first);
    vi.setSystemTime(NOW + 10 * HOUR); // (this computer's clock is wrong: it doesn't show)
    box.answer = { ...first };
    await pass(30_000);
    expect(text()).toContain("2 running");
    expect([...h!.container.querySelectorAll("h5 .wm-time-run")].map((e) => e.textContent)).toEqual(["Tests, running for 4m", "Running now"]);
  });
});

describe("opening and refreshing", () => {
  it("asks for steps only when a task is opened, and shows them", async () => {
    const { readSteps } = await open(TWO());
    await press("atlas");
    expect(readSteps).not.toHaveBeenCalled();
    await press("Task a");
    expect(readSteps.mock.calls).toEqual([["a"]]);
    expect([...h!.container.querySelectorAll("table.wm-time-steps tbody tr th")].map((e) => e.textContent)).toEqual(["Tests3 runs"]);
  });

  it("asks again only for an open task that changed or runs, keeping the old steps until the new are in", async () => {
    let release: (s: TimeSteps) => void = () => {};
    let hold = false;
    const { box, readSteps, pass } = await open(TWO(), { steps: () => (hold ? new Promise<TimeSteps>((r) => (release = r)) : Promise.resolve(STEPS)) });
    await press("atlas");
    await press("Task a");
    await pass(30_000);
    expect(readSteps).toHaveBeenCalledTimes(1);
    hold = true;
    box.answer = report([project("p1", "atlas", [task("a", { rev: "2:9" })]), TWO().projects[1]], { at: NOW + 1 });
    await pass(30_000);
    expect(readSteps).toHaveBeenCalledTimes(2);
    expect(text()).toContain("3 runs");
    await act(async () => release({ ...STEPS, steps: [{ ...STEPS.steps[0], runs: 4 }] }));
    expect(text()).toContain("4 runs");
    hold = false;
    box.answer = report([project("p1", "atlas", [task("a", { rev: "2:9", running: true })]), TWO().projects[1]], { at: NOW + 2 });
    await pass(30_000);
    box.answer = { ...(box.answer as Report), at: NOW + 3 };
    await pass(30_000);
    expect(readSteps).toHaveBeenCalledTimes(4);
  });

  it("says when a task's steps can't be read", async () => {
    await open(TWO(), { steps: () => Promise.reject(new Error("boom")) });
    await press("atlas");
    await press("Task a");
    expect(h!.container.querySelector(".wm-time-in [role=alert]")?.textContent).toBe(SENTENCE);
  });

  it("keeps opened rows and the focus through a refresh that reorders them", async () => {
    const { box, pass } = await open(TWO());
    await press("atlas");
    await press("Task a");
    const focused = rowButton("Task a");
    focused.focus();
    const harbor = TWO().projects[1];
    box.answer = report([harbor, project("p1", "atlas", [task("new"), task("a")])], { at: NOW + 1 });
    await pass(30_000);
    expect([...h!.container.querySelectorAll("h4 button")].map((b) => b.textContent)).toEqual(["harbor", "atlas"]);
    expect(rowButton("Task a")).toBe(focused);
    expect(document.activeElement).toBe(focused);
    expect(focused.getAttribute("aria-expanded")).toBe("true");
  });

  it("gives the focus to the project's row, else the heading, when the row is gone", async () => {
    const { box, pass } = await open(TWO());
    await press("atlas");
    rowButton("Task a").focus();
    box.answer = report([project("p1", "atlas", [task("z")]), TWO().projects[1]]);
    await pass(30_000);
    expect(document.activeElement).toBe(rowButton("atlas"));
    box.answer = report([TWO().projects[1]]);
    await pass(30_000);
    expect(document.activeElement?.textContent).toBe("Where sandbox time goes");
  });

  it("does not take the focus when it was nowhere on a row", async () => {
    const { pass } = await open(TWO());
    await pass(30_000);
    expect(document.activeElement).toBe(document.body);
  });
});
