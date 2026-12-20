// @vitest-environment jsdom
//
// An agent's session, read-only (UI build plan P5: A5.2, A5.3, row 13): Manta's brief, then the steps; Task #n, Terminal and Stop in its bar; ONE input, "Tell Manta about #n…", which sends to the
// PROJECT's conversation (never to the agent's session) with the task's number in the text, by the same rules as the Overview's box; Stop opens today's stop dialog.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act } from "react";
import type { FleetTasks } from "../../shared/types";
import type { AgentsRead } from "../agents/useAgentsRead";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { useStore } from "../store";
import { resetPackageAgentsForTest } from "../packageAgents";
import { viewed } from "../testRunViews";
import { installDialogShim } from "./dialogShim";
import { resetInstructDrafts } from "./instructDraft";
import { AgentSessionView } from "./AgentSessionView";
import { endedTask, fleet, readOf, runTask, workspace } from "./sessionFixtures";
import { turn, user } from "./stepsFixtures";
import { closeWorkItem } from "./taskPanelStore";
import { WorkTaskPanel } from "./TaskPanel";
import { itemData } from "./projectFixtures";
import { rememberWorkspace, resetWorkspaces } from "./sessionsWorkspace";
import { domOf } from "./conversationTestSupport";

beforeAll(installDialogShim);

const TRANSCRIPT = () => viewed([user("u1", "Send the weekly duplicate-merge numbers to PostHog as two events."), ...turn().slice(1)]);

describe("an agent session view", () => {
  let h: Harness | null = null;
  let api: MockApi;
  let onBack: Mock<() => void>;
  let onOpenTerminal: Mock<(tmuxSession: string, windowIndex: number) => void>;
  type Frame = { sub: string; sessionId: string; payload: object };
  let streams: Array<(ev: Frame) => void>;
  const frame = (f: Frame) => streams.forEach((cb) => cb(f));

  beforeEach(() => {
    resetStore();
    resetPackageAgentsForTest();
    onBack = vi.fn<() => void>();
    onOpenTerminal = vi.fn<(tmuxSession: string, windowIndex: number) => void>();
    streams = [];
    useStore.setState({ liveRunning: {} });
    // the Sessions tab resolved Envie's workspace before a session was opened from it
    resetWorkspaces();
    rememberWorkspace("envie", { tmuxSession: "envie", mainIndex: 0 });
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetInstructDrafts();
    closeWorkItem();
    vi.useRealTimers();
  });

  type FromRun = { sessionId: string; title: string; backLabel: string; onBack: () => void };
  const open = async (tasks: AgentsRead<FleetTasks> = readOf(fleet([runTask()])), overrides: Record<string, unknown> = {}, absent: string[] = [], key = "job_210", fromRun?: FromRun) => {
    ({ api } = installMockApi(
      {
        opencodeMessages: () => Promise.resolve(TRANSCRIPT()),
        agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }),
        agentsList: () => Promise.resolve([]),
        opencodePrompt: () => Promise.resolve({}),
        delegateStop: () => Promise.resolve({ ok: true }),
        workItem: () => Promise.resolve(itemData()),
        onStreamEvent: (cb: (ev: Frame) => void) => {
          streams.push(cb);
          return () => {};
        },
        ...overrides,
      },
      { absent },
    ));
    act(() => {
      useStore.setState({ projects: [workspace()] as never, refresh: (() => Promise.resolve()) as never });
    });
    h = mount(
      <>
        <AgentSessionView slug="envie" name="Envie" sessionKey={key} tasks={tasks} fromRun={fromRun} onBack={onBack} onOpenTerminal={onOpenTerminal} />
        <WorkTaskPanel onShowWhere={vi.fn() as never} />
      </>,
    );
    await h.flush();
    await h.flush();
  };
  const { q, qa } = domOf(() => h);
  const bar = () => q('[data-testid="wm-session-bar"]')!;
  const barButtons = () => [...bar().querySelectorAll("button")].map((b) => b.textContent);
  const press = (el: HTMLElement | null | undefined) => act(async () => void el!.click());
  const barButton = (name: string) => [...bar().querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === name);
  const type = (text: string) =>
    act(() => {
      const input = q('[data-testid="wm-instruct"] input') as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

  it("reads the session's transcript once (with the box's run views) and shows the header, Manta's brief, then the steps and what it is doing now", async () => {
    await open();
    expect(api.calls.opencodeMessages).toEqual([["ses_210", { view: true }]]);
    expect(q(".wm-sesshead")!.textContent).toMatch(/^Running · dev with .* · 28 min · branch build-duplicate-merge$/);
    expect(q(".wm-bub")!.textContent).toContain("Brief from Manta");
    expect(q(".wm-bub")!.textContent).toContain("Send the weekly duplicate-merge numbers to PostHog as two events.");
    const steps = qa(".wm-step-list .wm-step");
    expect(steps).toHaveLength(3); // the two runs of the transcript, then what it is doing now
    expect(steps[0].querySelector(".wm-step-text b")!.textContent).toBe("Read 3 files, ran a command");
    expect(qa(".wm-step-list .wm-step").at(-1)!.textContent).toContain("Running the API suite on a Freestyle VM");
    expect(qa(".wm-step-list .wm-step").at(-1)!.textContent).toContain("now");
    // the brief comes before the steps
    expect(q(".wm-bub")!.compareDocumentPosition(q(".wm-step-list")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bar().textContent).toContain("Envie · Sessions");
    // the trail is a labelled navigation of an ordered list, the current page marked as such (guide `breadcrumbs`)
    expect([...bar().querySelectorAll('nav[aria-label="Breadcrumbs"] > ol > li')].map((li) => li.textContent)).toEqual(["Envie · Sessions", "#210 Send duplicate-merge numbers to PostHog"]);
    expect(bar().querySelector('li:last-child [aria-current="page"]')!.textContent).toBe("#210 Send duplicate-merge numbers to PostHog");
  });

  describe("A5.2 the single input", () => {
    it("there is no composer bound to the agent's session: one input, 'Tell Manta about #210…', and no textarea, attach or model control", async () => {
      await open();
      expect(qa("input, textarea").map((e) => [e.tagName, e.getAttribute("placeholder")])).toEqual([["INPUT", "Tell Manta about #210…"]]);
      expect(q('[data-testid="wm-instruct"]')!.textContent).toContain("Agents are steered through Manta; there’s no direct chat with dev.");
      expect(qa("button").map((b) => b.textContent)).not.toContain("Attach");
    });

    it("sending goes to the PROJECT's conversation with the task number in the text, never to the agent's own session", async () => {
      await open();
      await type("use two events, not one");
      await press(qa('[data-testid="wm-instruct"] button').find((b) => b.textContent === "Send"));
      await h!.flush();
      await h!.flush();
      expect(api.calls.agentsOpenProjectChat.at(-1)![0]).toEqual({ project: "envie" });
      expect(api.calls.opencodePrompt).toHaveLength(1);
      const [sessionId, text] = api.calls.opencodePrompt[0] as [string, string];
      expect(sessionId).toBe("ses_envie"); // the project's conversation
      expect(sessionId).not.toBe("ses_210"); // not the agent's session
      expect(text).toBe("Re #210: use two events, not one");
      expect((q('[data-testid="wm-instruct"] input') as HTMLInputElement).value).toBe("");
      expect(q('[role="status"]')!.textContent).toBe("Sent to Manta in the Envie conversation; Manta passes it to dev at the next step.");
    });

    it("it follows the project's send rules: while that conversation's turn runs the message joins it as a steer", async () => {
      useStore.setState({ liveRunning: { ses_envie: true } });
      await open();
      await type("also log the count");
      await press(qa('[data-testid="wm-instruct"] button').find((b) => b.textContent === "Send"));
      await h!.flush();
      await h!.flush();
      expect(api.calls.opencodePrompt[0].slice(0, 2)).toEqual(["ses_envie", "Re #210: also log the count"]);
      expect(api.calls.opencodePrompt[0][6]).toMatchObject({ delivery: "steer" });
    });

    it("a send that fails keeps the words and says why; sending again is the same message", async () => {
      let n = 0;
      await open(undefined, { opencodePrompt: () => (++n === 1 ? Promise.reject(new Error("the box is busy")) : Promise.resolve({})) });
      await type("try again please");
      await press(qa('[data-testid="wm-instruct"] button').find((b) => b.textContent === "Send"));
      await h!.flush();
      await h!.flush();
      expect(q('[role="alert"]')!.textContent).toMatch(/^Couldn’t send: .*Your message is kept\.$/);
      expect((q('[data-testid="wm-instruct"] input') as HTMLInputElement).value).toBe("try again please");
      await press(qa('[data-testid="wm-instruct"] button').find((b) => b.textContent === "Send"));
      await h!.flush();
      await h!.flush();
      expect(api.calls.opencodePrompt).toHaveLength(2);
      const idOf = (c: unknown[]) => (c[6] as { messageID: string }).messageID;
      expect(idOf(api.calls.opencodePrompt[1])).toBe(idOf(api.calls.opencodePrompt[0]));
    });

    it("the draft is its own and is kept per session: leaving the view and coming back finds it; the project's own box and another session's are separate", async () => {
      await open();
      await type("half a thought");
      h!.unmount();
      h = null;
      await open();
      expect((q('[data-testid="wm-instruct"] input') as HTMLInputElement).value).toBe("half a thought");
      h!.unmount();
      h = null;
      await open(readOf(fleet([runTask({ key: "job_202", jobId: "job_202", item: { number: 202, title: "Merge round" } })])), {}, [], "job_202");
      expect((q('[data-testid="wm-instruct"] input') as HTMLInputElement).value).toBe("");
      expect(q('[data-testid="wm-instruct"] input')!.getAttribute("placeholder")).toBe("Tell Manta about #202…");
    });

    it("E1: a transport that can't send to the project's conversation has no input at all", async () => {
      await open(undefined, {}, ["opencodePrompt"]);
      expect(q('[data-testid="wm-instruct"]')).toBeNull();
    });
  });

  describe("the bar: Task #n, Terminal, Stop", () => {
    it("a running task's bar has all three, in that order", async () => {
      await open();
      expect(barButtons()).toEqual(["Envie · Sessions", "Task #210", "Terminal", "Stop"]);
    });

    it("Task #n opens the task panel on that task", async () => {
      await open();
      await press(barButton("Task #210"));
      await h!.flush();
      await h!.flush();
      expect(api.calls.workItem[0][0]).toEqual({ item: 210, project: "envie" });
      expect(document.querySelector('dialog[data-testid="wm-task-panel"]')!.hasAttribute("open")).toBe(true);
    });

    it("Terminal opens the project's terminal; the project's name goes back to the Sessions tab", async () => {
      await open();
      await press(barButton("Terminal"));
      expect(onOpenTerminal).toHaveBeenCalledWith("envie", 2);
      await press(barButton("Envie · Sessions"));
      expect(onBack).toHaveBeenCalledTimes(1);
    });

    it("E1: no task number, no Task #n", async () => {
      await open(readOf(fleet([runTask({ item: undefined })])));
      expect(barButtons()).toEqual(["Envie · Sessions", "Terminal", "Stop"]);
    });

    it("E1: no terminal window in the workspace, no Terminal", async () => {
      act(() => void useStore.setState({ projects: [workspace({ windows: workspace().windows.slice(0, 2) })] as never, refresh: (() => Promise.resolve()) as never }));
      ({ api } = installMockApi({ opencodeMessages: () => Promise.resolve(TRANSCRIPT()), agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "envie", windowIndex: 0 }), agentsList: () => Promise.resolve([]), workItem: () => Promise.resolve(itemData()) }));
      h = mount(<AgentSessionView slug="envie" name="Envie" sessionKey="job_210" tasks={readOf(fleet([runTask()]))} onBack={onBack} onOpenTerminal={onOpenTerminal} />);
      await h.flush();
      await h.flush();
      expect(barButtons()).toEqual(["Envie · Sessions", "Task #210", "Stop"]);
    });

    it("E1: a transport with no stop call has no Stop", async () => {
      await open(readOf(fleet([runTask()])), {}, ["delegateStop"]);
      expect(barButtons()).toEqual(["Envie · Sessions", "Task #210", "Terminal"]);
    });

    it("a finished session has no Stop, and says how it ended", async () => {
      await open(readOf(fleet([], [endedTask()])), {}, [], "job_205");
      expect(barButtons()).toEqual(["Envie · Sessions", "Task #205", "Terminal"]);
      expect(q(".wm-sesshead")!.textContent).toMatch(/Done · dev with .* ended at /);
    });
  });

  describe("Resume: a paused task goes on, beside Stop", () => {
    const paused = () => readOf(fleet([runTask({ status: "paused-by-you", pausedAt: 1 })]));

    it("a paused task's bar has Resume beside Stop; a running one has no Resume", async () => {
      await open(paused(), { delegateResume: () => Promise.resolve({ ok: true }) });
      expect(barButtons()).toEqual(["Envie · Sessions", "Task #210", "Terminal", "Resume", "Stop"]);
      h!.unmount();
      await open(readOf(fleet([runTask()])), { delegateResume: () => Promise.resolve({ ok: true }) });
      expect(barButtons()).not.toContain("Resume");
    });

    it("pressing it resumes that task through the box and reads the tasks again", async () => {
      const tasks = paused();
      await open(tasks, { delegateResume: () => Promise.resolve({ ok: true }) });
      await press(barButton("Resume"));
      expect(api.calls.delegateResume).toEqual([["job_210"]]);
      expect(tasks.reload).toHaveBeenCalled();
    });

    it("a refusal is said, in words, under the header", async () => {
      await open(paused(), { delegateResume: () => Promise.resolve({ ok: false, error: "Too many tasks are running." }) });
      await press(barButton("Resume"));
      await h!.flush();
      expect(q(".wm-err")!.textContent).toBe("Couldn’t resume it: Too many tasks are running.");
    });

    it("a transport with no resume call has no Resume", async () => {
      await open(paused(), {}, ["delegateResume"]);
      expect(barButtons()).not.toContain("Resume");
    });
  });

  describe("the workspace comes from the Sessions tab", () => {
    it("the view asks the box which workspace is the project's for nothing: the terminal button comes from what the tab resolved", async () => {
      await open();
      expect(api.calls.agentsOpenProjectChat ?? []).toHaveLength(0);
      await press(barButton("Terminal"));
      expect(onOpenTerminal).toHaveBeenCalledWith("envie", 2);
      expect(api.calls.agentsOpenProjectChat ?? []).toHaveLength(0);
    });

    it("with nothing resolved there is no Terminal button, and still no call of its own", async () => {
      resetWorkspaces();
      await open();
      expect(barButtons()).toEqual(["Envie · Sessions", "Task #210", "Stop"]);
      expect(api.calls.agentsOpenProjectChat ?? []).toHaveLength(0);
    });
  });

  describe("A5.3 Stop opens today's stop dialog", () => {
    const dialog = () => document.querySelector<HTMLDialogElement>('dialog[data-testid="stop-dialog"]')!;

    it("Stop asks first, in today's dialog, with 'Keep running' as the safe choice; nothing is stopped until 'Stop task'", async () => {
      await open();
      expect(dialog().hasAttribute("open")).toBe(false);
      await press(barButton("Stop"));
      expect(dialog().hasAttribute("open")).toBe(true);
      expect(dialog().textContent).toContain("Stop this task?");
      expect(dialog().textContent).toContain("Send duplicate-merge numbers to PostHog");
      expect(api.calls.delegateStop ?? []).toHaveLength(0);
      await press([...dialog().querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === "Keep running"));
      expect(api.calls.delegateStop ?? []).toHaveLength(0);
    });

    it("confirming stops the task by its job, then the view says Stopped and the list is read again", async () => {
      const tasks = readOf(fleet([runTask()]));
      await open(tasks);
      await press(barButton("Stop"));
      await press([...dialog().querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === "Stop task"));
      await h!.flush();
      expect(api.calls.delegateStop).toEqual([["job_210"]]);
      expect(tasks.reload).toHaveBeenCalled();
      expect(barButtons()).not.toContain("Stop");
      expect(bar().textContent).toContain("Stopped");
    });

    it("with two tasks running, Stop stops the one whose session is open, not the first in the list", async () => {
      const second = { jobId: "job_202", key: "job_202", item: { number: 202, title: "Merge round" }, sessionId: "ses_202" };
      await open(readOf(fleet([runTask(), runTask(second)])), {}, [], "job_202");
      expect(bar().querySelector('[aria-current="page"]')!.textContent).toBe("#202 Merge round");
      await press(barButton("Stop"));
      await press([...dialog().querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === "Stop task"));
      await h!.flush();
      expect(api.calls.delegateStop).toEqual([["job_202"]]);
    });

    it("a stop the box refuses says so and leaves Stop to press again", async () => {
      await open(undefined, { delegateStop: () => Promise.resolve({ ok: false, error: "The box didn’t answer, so it’s still running." }) });
      await press(barButton("Stop"));
      await press([...dialog().querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === "Stop task"));
      await h!.flush();
      expect(q('[role="alert"]')!.textContent).toBe("Couldn’t stop it: The box didn’t answer, so it’s still running.");
      expect(barButton("Stop")).toBeDefined();
      expect(barButtons()).not.toContain("Stopping…");
    });
  });

  describe("reads", () => {
    it("the steps are read again when the box says the session changed, and only then (no timer)", async () => {
      await open();
      expect(api.calls.opencodeMessages).toHaveLength(1);
      vi.useFakeTimers();
      await act(async () => void (await vi.advanceTimersByTimeAsync(10 * 60_000)));
      expect(api.calls.opencodeMessages).toHaveLength(1);
      await act(async () => frame({ sub: "toolRuns", sessionId: "ses_other", payload: {} })); // another session
      await act(async () => void (await vi.advanceTimersByTimeAsync(1500)));
      expect(api.calls.opencodeMessages).toHaveLength(1);
      await act(async () => frame({ sub: "toolRuns", sessionId: "ses_210", payload: {} }));
      await act(async () => void (await vi.advanceTimersByTimeAsync(1500)));
      expect(api.calls.opencodeMessages).toHaveLength(2);
    });

    it("a transcript that can't be read is one calm line with Retry, and the header and the input stay", async () => {
      let ok = false;
      await open(undefined, { opencodeMessages: () => (ok ? Promise.resolve(TRANSCRIPT()) : Promise.reject(new Error("boom"))) });
      expect(q('[role="alert"]')!.textContent).toContain("Couldn’t load this session’s steps.");
      expect(q(".wm-sesshead")).not.toBeNull();
      expect(q('[data-testid="wm-instruct"]')).not.toBeNull();
      ok = true;
      await press(qa("button").find((b) => b.textContent === "Retry"));
      await h!.flush();
      expect(q(".wm-bub")).not.toBeNull();
    });

    it("a session the box no longer lists says so; a session with no transcript says so", async () => {
      await open(readOf(fleet([])), {}, [], "job_gone");
      expect(q('[role="status"]')!.textContent).toBe("This session isn’t in the box’s list any more.");
      expect(q('[data-testid="wm-instruct"]')).toBeNull(); // nothing to be told about
      h!.unmount();
      h = null;
      await open(readOf(fleet([runTask({ sessionId: null })])));
      expect(q('[role="status"]')!.textContent).toBe("This session has no transcript to read.");
      expect(api.calls.opencodeMessages ?? []).toHaveLength(0);
    });
  });
  describe("opened from a routine run's report page", () => {
    const fromRun = (): FromRun => ({ sessionId: "ses_pulse49", title: "Daily ronda pulse · Run #49", backLabel: "Daily ronda pulse · Run #49", onBack: vi.fn() });

    it("a run the box's list no longer has (it lists today's only) is still read: its own session's brief and steps, and what to call it", async () => {
      const run = fromRun();
      await open(readOf(fleet([])), {}, [], "job_pulse49", run);
      expect(api.calls.opencodeMessages).toEqual([["ses_pulse49", { view: true }]]);
      expect(q('[role="status"]')).toBeNull(); // not "isn't in the box's list any more"
      expect(q(".wm-bub")!.textContent).toContain("Send the weekly duplicate-merge numbers to PostHog as two events.");
      expect(qa(".wm-step-list .wm-step").length).toBeGreaterThan(0);
      expect(q(".wm-sesshead")).toBeNull(); // no row: nothing is said of how it went that the box didn't say
      expect(bar().querySelector('[aria-current="page"]')!.textContent).toBe("Daily ronda pulse · Run #49");
      expect(barButtons()).not.toContain("Stop"); // Stop, Resume and Task #n need the row
      expect(barButtons().some((b) => b!.startsWith("Task #"))).toBe(false);
    });

    it("the first part of the trail is where it came from, and it goes back there, not to the Sessions tab", async () => {
      const run = fromRun();
      await open(readOf(fleet([])), {}, [], "job_pulse49", run);
      expect(barButton("Daily ronda pulse · Run #49")).toBeTruthy();
      expect(bar().textContent).not.toContain("Envie · Sessions");
      await press(barButton("Daily ronda pulse · Run #49"));
      expect(run.onBack).toHaveBeenCalledTimes(1);
      expect(onBack).not.toHaveBeenCalled();
    });

    it("a run that does have a row (it ran today) has the row's header and bar as always, and its transcript", async () => {
      const run = fromRun();
      await open(readOf(fleet([runTask()])), {}, [], "job_210", run);
      expect(api.calls.opencodeMessages).toEqual([["ses_210", { view: true }]]);
      expect(q(".wm-sesshead")!.textContent).toMatch(/^Running · dev with/);
      expect(barButton("Task #210")).toBeTruthy();
      expect(barButton("Stop")).toBeTruthy();
    });
  });
});
