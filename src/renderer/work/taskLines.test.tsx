// @vitest-environment jsdom
//
// Status lines (P6 part 2): with the switch on, the run cards and the finished job cards in the conversation are thin pills that expand on their own and open the task panel (`openWorkItem`);
// off, today's cards are untouched. Through a real <Transcript>. Words expected come from the mockup (r9 `.st`: "<state> …", agent · model) and the existing cards' own state words.
// Also: the steps list names the agent and the model of a task it started (part 1's review note).

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import type { DelegateJob, OpencodeMessage } from "../../shared/types";
import type { ActivityRow, NowRow } from "../../shared/workTypes";
import type { BackgroundCard } from "../backgroundRun";
import { Transcript } from "../Transcript";
import { mount, resetStore, type Harness } from "../testHarness";
import { refreshModelCatalog } from "../modelCatalog";
import { resetPackageAgentsForTest } from "../packageAgents";
import { resetGroupExpansion } from "../toolGroupExpansion";
import { viewed } from "../testRunViews";
import { T as FIXTURE_T, asst, text, tool, user } from "./stepsFixtures";
import { domOf, installWork, openAsProject, projectApi, resetTranscriptMotion, transcriptProps as bareProps } from "./conversationTestSupport";
import { resetTaskRefsForTest } from "./chatRefs";
import { closeWorkItem, useWorkItemRef } from "./taskPanelStore";
import { closeJobPanel } from "./jobPanelStore";
import { JobPanel } from "./JobPanel";
import { WorkTaskPanel } from "./TaskPanel";
import { installDialogShim } from "./dialogShim";
import { itemData } from "./projectFixtures";
import { useStore } from "../store";

const T0 = 1_800_000_000_000;
const MODELS = [{ id: "claude-sonnet-5-5", providerID: "anthropic", name: "Sonnet 5.5" }, { id: "claude-opus-5-5", providerID: "anthropic", name: "Opus 5.5" }];
const AGENTS = [{ slug: "dev", name: "Dev", description: "Writes code", isolation: "worktree", model: null, color: null, builtIn: true, role: "worker", useWhen: null, notFor: null, notice: null }];

const job = (over: Record<string, unknown> = {}): DelegateJob =>
  ({
    id: "1a2b3c4d",
    name: "fix-the-table",
    title: "Fix the table",
    prompt: "",
    model: null,
    modelUsed: "anthropic/claude-sonnet-5-5",
    agent: "agent-dev",
    parentSessionID: "s1",
    parentDirectory: "/x",
    childSessionID: "ses_c1",
    tmuxSession: "envie",
    windowIndex: 4,
    worktree: null,
    branch: "agent/dev/fix-the-table",
    baseSha: null,
    status: "running",
    activity: null,
    createdAt: T0,
    startedAt: T0,
    finishedAt: null,
    result: null,
    error: null,
    filesChanged: null,
    origin: "delegate",
    completionOwner: "manta",
    launchState: "running",
    ...over,
  }) as unknown as DelegateJob;

const card = (over: Record<string, unknown> = {}): BackgroundCard => ({ kind: "running", key: "1a2b3c4d", jobId: "1a2b3c4d", name: "fix-the-table", createdAt: T0 + 5_000, paused: false, agentName: "Dev", ...over }) as BackgroundCard;

/** The feed's rows for the run: started (and optionally ended) a few seconds from when the conversation saw it. */
const FEED_ROW: ActivityRow = { at: T0 + 8_000, kind: "run-started", itemId: "itm_53", number: 53, title: "Fix the table", agent: "dev", agentName: "Dev", model: "anthropic/claude-sonnet-5-5" };
const NOW_ROW: NowRow = { itemId: "itm_53", number: 53, title: "Fix the table", runs: 1, agent: "dev", agentName: "Dev", model: "anthropic/claude-sonnet-5-5", startedAt: T0, line: null, step: null, jobId: "1a2b3c4d", sessionId: "ses_c1" };

/** The task the run belongs to, as `work:item` says it: another run is the live one; the chip's own run (`1a2b3c4d`) is an older one. */
const TASK = itemData({
  item: { id: "itm_53", number: 53, title: "Fix the table", state: "active", priority: "normal" },
  runs: [
    { jobId: "job_live", sessionId: "ses_live", status: "running", live: true },
    { jobId: "1a2b3c4d", sessionId: "ses_c1", status: "done", live: false },
  ],
});

const feedApi = (over: Record<string, unknown> = {}) => ({
  ...projectApi("envie"),
  agentsList: () => Promise.resolve(AGENTS),
  workActivity: () => Promise.resolve({ rows: [FEED_ROW], nextCursor: null }),
  workProject: () => Promise.resolve({ project: "envie", version: 1, now: [NOW_ROW], next: [], earlier: null }),
  workItem: () => Promise.resolve(TASK),
  delegateOpenSession: () => Promise.resolve({ ok: true, tmuxSession: "envie", windowIndex: 4 }),
  ...over,
});

let h: Harness | null = null;
let shown: ReturnType<typeof useWorkItemRef> = null;
function Watch() {
  shown = useWorkItemRef();
  return null;
}
beforeAll(installDialogShim);
beforeEach(() => {
  resetStore({ appToasts: [] });
  resetGroupExpansion();
  resetTranscriptMotion();
  resetTaskRefsForTest();
  resetPackageAgentsForTest();
  closeWorkItem();
  closeJobPanel();
  shown = null;
});
afterEach(() => {
  h?.unmount();
  h = null;
});

const { q, qa, press } = domOf(() => h);
const settle = async () => {
  await act(async () => {
    refreshModelCatalog();
    await Promise.resolve();
    await Promise.resolve();
  });
  await h!.flush();
};

const convo = (extra: OpencodeMessage[] = []) => [user("u1", "have dev fix the table"), asst("a1", [text("a1", "Handed it to Dev.")]), ...extra];

function mountWith(over: { cards?: BackgroundCard[]; messages?: OpencodeMessage[]; job?: DelegateJob | null; questions?: Map<string, number> } = {}) {
  const j = over.job === undefined ? job() : over.job;
  resetStore({ jobs: j ? { ses_c1: j } : {}, jobSkew: {}, projects: useStoreProjects() as never, activeProjectName: "envie", activeWindowByProject: { envie: 0 }, refresh: (() => Promise.resolve()) as never, activateWindow: (() => Promise.resolve()) as never });
  const props = { ...bareProps(viewed(over.messages ?? convo()), false), backgroundCards: over.cards ?? [card()] };
  h = mount(
    <>
      <Watch />
      <Transcript {...props} />
      <WorkTaskPanel onShowWhere={(() => Promise.resolve()) as never} />
      <JobPanel />
    </>,
  );
}
const useStoreProjects = () => [{ tmuxSession: "envie", defaultCwd: "~", windows: [{ index: 0, name: "Manta", opencodeSessionId: "s1" }], attached: false }];

/** Press the n-th chip and let the panel it opens read. */
const pressChip = async (n = 0) => {
  press(qa(".wm-st")[n]);
  await settle();
};
/** Press the panel's first action button (Open session) and let it answer. */
const pressOpenSession = async (panel: HTMLElement) => {
  press(panel.querySelector<HTMLElement>(".wm-acts button")!);
  await h!.flush();
};
const taskPanel = () => q('dialog[data-testid="wm-task-panel"]') as HTMLDialogElement;
const jobPanel = () => q('dialog[data-testid="wm-job-panel"]') as HTMLDialogElement;
const facts = (d: HTMLElement) => [...d.querySelectorAll(".wm-kv-row")].map((r) => r.textContent);
/** The box has no task for the run: the lists (`work:project`, `work:activity`) say nothing of it. */
const noTask = (over: Record<string, unknown> = {}) =>
  feedApi({ workActivity: () => Promise.resolve({ rows: [], nextCursor: null }), workProject: () => Promise.resolve({ project: "envie", version: 1, now: [], next: [], earlier: null }), ...over });

describe("status lines replace the run cards ", () => {
  it("draws a pill for a running task, in place of the run card; pressing it opens a panel, nothing expands inline", async () => {
    await installWork({ ...feedApi(), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith();
    await settle();
    expect(qa('[data-testid="background-card"], [data-testid="chat-task-card"]')).toHaveLength(0);
    const pill = q(".wm-st")!;
    expect(pill.classList.contains("wm-tone-chip")).toBe(true);
    expect(pill.textContent).toContain("Fix the table · running");
    expect(pill.getAttribute("aria-haspopup")).toBe("dialog");
    expect(pill.hasAttribute("aria-expanded")).toBe(false);
    expect(q(".wm-st-chev")).toBeNull();

    press(pill);
    await settle();
    expect(q(".wm-st-body")).toBeNull();
    expect(taskPanel().hasAttribute("open")).toBe(true);
    expect(jobPanel().hasAttribute("open")).toBe(false);
  });

  it("the task's panel is opened on the task and focused on this run: its heading, its model by the catalogue's name, and the run in the shown ref", async () => {
    await installWork(feedApi({ workActivity: () => Promise.resolve({ rows: [], nextCursor: null }) })); // the live run alone says which task it is
    await openAsProject("envie");
    mountWith();
    await settle();
    await pressChip();
    expect(shown).toMatchObject({ item: "itm_53", number: 53, project: "envie", run: { jobId: "1a2b3c4d", canOpen: true, agentName: "Dev" } });
    expect(taskPanel().querySelector("h1")!.textContent).toBe("#53 Fix the table");
    expect(facts(taskPanel())).toContain("WhoDev");
  });

  it("Open session in the task's panel opens THIS run's session, not the task's live run", async () => {
    const mock = await installWork(feedApi());
    await openAsProject("envie");
    mountWith();
    await settle();
    await pressChip();
    await pressOpenSession(taskPanel());
    expect(mock.api.calls.delegateOpenSession).toEqual([[{ jobId: "1a2b3c4d" }]]);
  });

  it("the task's panel names THIS run's model and whether this run is live, not the task's newest run's", async () => {
    await installWork({ ...feedApi(), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    // the task's live run is on Sonnet (`work:item`'s now); the chip's own run, an older one that is no longer live, ran on Opus
    mountWith({ job: job({ modelUsed: "anthropic/claude-opus-5-5", model: "anthropic/claude-opus-5-5", requestedModel: "anthropic/claude-opus-5-5" }) });
    await settle();
    await pressChip();
    expect(facts(taskPanel())).toContain("ModelOpus 5.5");
    expect(taskPanel().querySelector(".wm-acts button small")!.textContent).toBe("The transcript of the run that did it, read-only.");
  });

  it("a run that has no session to open yet (starting) gives the task's panel no Open session, though the task has other runs with one", async () => {
    await installWork(feedApi());
    await openAsProject("envie");
    mountWith({ cards: [card({ kind: "starting" })] });
    await settle();
    await pressChip();
    expect(taskPanel().hasAttribute("open")).toBe(true);
    expect([...taskPanel().querySelectorAll(".wm-acts button")].map((b) => b.firstChild!.textContent)).toEqual(["Show where it started"]);
  });

  it("a run the box lists under no task opens the job's panel: its title, state, agent, the model with '(auto)' when Auto chose it, how long, and Open session", async () => {
    const mock = await installWork({ ...noTask(), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith();
    await settle();
    await pressChip();
    expect(taskPanel().hasAttribute("open")).toBe(false);
    const p = jobPanel();
    expect(p.hasAttribute("open")).toBe(true);
    expect(p.querySelector("h1")!.textContent).toBe("Fix the table");
    expect(p.querySelector(".wm-pill")!.textContent).toBe("Running");
    expect(facts(p)).toEqual(["WhoDev", "ModelSonnet 5.5 (auto)", expect.stringMatching(/^Running for/)]);
    press(p.querySelector<HTMLElement>(".wm-acts button")!);
    await h!.flush();
    expect(mock.api.calls.delegateOpenSession).toEqual([[{ jobId: "1a2b3c4d" }]]);
    expect(p.querySelector(".wm-acts button")!.firstChild!.textContent).toBe("Open Dev’s session");
  });

  it("the model the launch named is its catalogue name, with no '(auto)'; a run that has no model known says no model (never 'Auto')", async () => {
    await installWork({ ...noTask(), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith({ job: job({ model: "anthropic/claude-sonnet-5-5", requestedModel: "anthropic/claude-sonnet-5-5" }) });
    await settle();
    await pressChip();
    expect(facts(jobPanel())).toContain("ModelSonnet 5.5");
    act(() => jobPanel().close());
    h!.unmount();
    mountWith({ job: job({ modelUsed: null }), cards: [card()] });
    await settle();
    await pressChip();
    expect(facts(jobPanel()).some((f) => f!.startsWith("Model"))).toBe(false);
  });

  it("a running job's own steps are listed in the panel, with how far it is", async () => {
    await installWork(noTask());
    await openAsProject("envie");
    const view = { rev: { epoch: 1, n: 1 }, asOf: T0, state: "working", headline: "Editing the table", headlineSource: "model", steps: { done: 1, total: 3, current: "Write the test", source: "checklist", planRevision: 1, grewAt: null, items: [{ text: "Read the code", status: "done" }, { text: "Write the test", status: "current" }, { text: "Fix it", status: "pending" }] }, bar: null, live: null, startedAt: T0, endedAt: null, lastProgressAt: null, ceilingAt: null, milestones: [], files: null, usage: null, model: null };
    mountWith({ job: job({ view } as never) });
    await settle();
    await pressChip();
    expect(jobPanel().querySelector(".wm-sb h2")!.textContent).toBe("Steps · 1 of 3");
    expect([...jobPanel().querySelectorAll(".wm-sb .wm-t")].map((e) => e.textContent)).toEqual(["Read the code", "Write the test", "Fix it"]);
    expect([...jobPanel().querySelectorAll(".wm-sb .wm-logo")].map((e) => e.getAttribute("data-state"))).toEqual(["ok", "run", "queued"]);
    expect(facts(jobPanel())[0]).toBe("NowEditing the table");
  });

  it("a session that can't be opened is said in the job's panel, which stays open", async () => {
    await installWork(noTask({ delegateOpenSession: () => Promise.resolve({ ok: false, error: "The window is gone" }) }));
    await openAsProject("envie");
    mountWith();
    await settle();
    await pressChip();
    await pressOpenSession(jobPanel());
    expect(jobPanel().querySelector('[role="alert"]')!.textContent).toBe("The window is gone");
    expect(jobPanel().hasAttribute("open")).toBe(true);
  });

  it("Open session selects the job's window and the job's panel closes; Esc closes it too", async () => {
    const activateWindow = () => {
      useStore.setState((st) => ({ navSeq: st.navSeq + 1 }));
      return Promise.resolve();
    };
    await installWork(noTask());
    await openAsProject("envie");
    mountWith();
    useStore.setState({ activateWindow: activateWindow as never });
    await settle();
    await pressChip();
    await pressOpenSession(jobPanel());
    expect(jobPanel().hasAttribute("open")).toBe(false);
    await pressChip();
    expect(jobPanel().hasAttribute("open")).toBe(true);
    act(() => jobPanel().close()); // what Esc and a click outside do to a native modal: a `close` event
    await settle();
    expect(jobPanel().hasAttribute("open")).toBe(false);
    press(q(".wm-st")); // and it opens again from the same chip
    await settle();
    expect(jobPanel().hasAttribute("open")).toBe(true);
  });

  it("an Open session error of one job is not shown under another job's button when the panel (still mounted) opens for it", async () => {
    await installWork(noTask({ delegateOpenSession: () => Promise.resolve({ ok: false, error: "The window is gone" }) }));
    await openAsProject("envie");
    mountWith({ cards: [card({ key: "a", jobId: "1a2b3c4d" }), card({ key: "b", jobId: "2b3c4d5e", name: "second-job" })] });
    await settle();
    await pressChip(0);
    await pressOpenSession(jobPanel());
    expect(jobPanel().querySelector('[role="alert"]')!.textContent).toBe("The window is gone");
    act(() => jobPanel().close());
    await settle();
    await pressChip(1);
    expect(jobPanel().querySelector("h1")!.textContent).toBe("second-job");
    expect(jobPanel().querySelector(".wm-acts button")).not.toBeNull();
    expect(jobPanel().querySelector('[role="alert"]')).toBeNull();
  });

  it("a job that goes from starting to running while the panel is open gets its Open session button then", async () => {
    await installWork(noTask());
    await openAsProject("envie");
    mountWith({ cards: [card({ kind: "starting" })], job: job({ status: "queued", launchState: "starting" }) });
    await settle();
    await pressChip();
    expect(jobPanel().querySelector(".wm-pill")!.textContent).toBe("Starting");
    expect(jobPanel().querySelector(".wm-acts")).toBeNull();
    act(() => useStore.setState({ jobs: { ses_c1: job({ status: "running" }) } }));
    await settle();
    expect(jobPanel().querySelector(".wm-pill")!.textContent).toBe("Running");
    expect(jobPanel().querySelector(".wm-acts button")!.firstChild!.textContent).toBe("Open Dev’s session");
  });

  it("says the state in words and by logo: starting, paused, failed to start; a start failure's reason is the panel's Result, and there is no Open session for it", async () => {
    await installWork(feedApi());
    await openAsProject("envie");
    mountWith({ cards: [card({ kind: "starting", key: "s" }), card({ key: "p", paused: true }), { kind: "failed", key: "f", jobId: "f", name: "x", createdAt: T0, error: "No slot free" } as BackgroundCard] });
    await settle();
    const lines = qa(".wm-st-text").map((e) => e.textContent);
    expect(lines).toEqual(["Fix the table · starting", "Fix the table · paused", "x · failed to start"]);
    expect(qa(".wm-st [role=img]").map((e) => e.getAttribute("aria-label"))).toEqual(["Running", "Idle", "Failed"]);
    press(qa(".wm-st")[2]);
    await settle();
    expect(jobPanel().querySelector(".wm-pill")!.textContent).toBe("Failed to start");
    expect(jobPanel().querySelector('[data-testid="background-failure"]')!.textContent).toBe("No slot free");
    expect(jobPanel().querySelector(".wm-acts")).toBeNull();
  });
});

describe("a finished task is a status line ", () => {
  const result = (over: Record<string, unknown> = {}): OpencodeMessage =>
    ({
      info: { id: "r1", sessionID: "s1", role: "assistant", time: { created: T0 + 60_000 }, background: true },
      parts: [
        {
          id: "r1-bg",
          messageID: "r1",
          type: "background-result",
          childSessionId: "ses_c1",
          jobId: "1a2b3c4d",
          state: "completed",
          name: "Fix the table",
          agent: "agent-dev",
          model: "anthropic/claude-sonnet-5-5",
          text: '[background job "Fix the table" done]\nThe table now keeps its header row.\nTold you: ran npm test',
          ...over,
        },
      ],
    }) as unknown as OpencodeMessage;

  it("replaces the finished card: 'done'; the report and the autonomy lines are in the panel's Result, whole", async () => {
    await installWork({ ...noTask(), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith({ cards: [], messages: convo([result({ toldActions: [{ summary: "ran npm test" }], blockedActions: [{ summary: "fly deploy", level: "ask" }] })]), job: job({ status: "done", finishedAt: T0 + 60_000 }) });
    await settle();
    expect(q('[data-testid="background-result-card"], [data-testid="chat-task-card"]')).toBeNull();
    expect(q(".wm-st-text")!.textContent).toBe("Fix the table · done");
    await pressChip();
    const p = jobPanel();
    expect(p.querySelector(".wm-pill")!.textContent).toBe("Done");
    expect(facts(p)).toEqual(["WhoDev", "ModelSonnet 5.5 (auto)", "Ran for1 min"]);
    expect(p.querySelector('[data-testid="background-result-text"]')!.textContent).toContain("The table now keeps its header row.");
    expect([...p.querySelectorAll(".wm-run-note")].map((n) => n.textContent)).toEqual(["Told you: ran npm test", "Blocked: fly deploy (needs your go-ahead)"]);
    expect(p.querySelector(".wm-acts button")!.firstChild!.textContent).toBe("Open Dev’s session");
  });

  it("a finished task has one 'Result': the task's own fact; this run's block says 'This run'", async () => {
    await installWork({ ...feedApi({ workItem: () => Promise.resolve({ ...TASK, header: { pill: "done" }, now: null, result: { status: "done", at: T0, text: "Shipped" } }) }), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith({ cards: [], messages: convo([result()]), job: job({ status: "done" }) });
    await settle();
    await pressChip();
    const labels = [...taskPanel().querySelectorAll("dt, h2")].map((e) => e.textContent);
    expect(labels.filter((l) => l === "Result")).toHaveLength(1);
    expect(labels).toContain("This run");
  });

  it("the same report is in the task's panel when the box says which task it is", async () => {
    await installWork({ ...feedApi(), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith({ cards: [], messages: convo([result()]), job: job({ status: "done" }) });
    await settle();
    await pressChip();
    expect(taskPanel().querySelector('[data-testid="background-result-text"]')!.textContent).toContain("The table now keeps its header row.");
    expect(jobPanel().hasAttribute("open")).toBe(false);
  });

  it("a task that needs a decision says so, and a failed one says failed", async () => {
    await installWork(feedApi());
    await openAsProject("envie");
    mountWith({ cards: [], messages: convo([result({ endedBlocked: true })]), job: job({ status: "done" }) });
    await settle();
    expect(q(".wm-st-text")!.textContent).toBe("Fix the table · needs a decision");
    expect(q('.wm-st [role="img"]')!.getAttribute("aria-label")).toBe("Needs you");
    h!.unmount();
    mountWith({ cards: [], messages: convo([result({ state: "failed" })]), job: job({ status: "failed" }) });
    await settle();
    expect(q(".wm-st-text")!.textContent).toBe("Fix the table · failed");
  });

  it("a job that ended after its chip was drawn as running shows as ended in the panel, with the job's own reason", async () => {
    await installWork(noTask());
    await openAsProject("envie");
    mountWith({ job: job({ status: "failed", error: "Timed out", finishedAt: T0 + 120_000 }) });
    await settle();
    expect(q(".wm-st-text")!.textContent).toBe("Fix the table · running");
    await pressChip();
    expect(jobPanel().querySelector(".wm-pill")!.textContent).toBe("Failed");
    expect(jobPanel().querySelector('[data-testid="background-failure"]')!.textContent).toBe("Timed out");
  });
});

describe("the steps list names the agent and the model of a task it started (part 1 review note)", () => {
  const started = (): OpencodeMessage[] => [
    user("u1", "have dev fix the table"),
    asst("a1", [
      tool("a1", "agent_handoff", { agent: "dev", title: "Fix the table", brief: "b", model: "anthropic/claude-sonnet-5-5", project: "envie-0a1b2c3d4e" }, "completed", "Handed to Dev (job 1a2b3c4d). Its result will arrive as a later message."),
      text("a1", "Handed it to Dev."),
    ]),
  ];

  it("shows the number (a button), the agent's name and the model's name, in the row", async () => {
    await installWork({ ...feedApi(), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith({ cards: [], messages: started() });
    await settle();
    press(q('[data-testid="wm-steps"] button'));
    const row = q('[data-testid="wm-step-task"]')!;
    expect(row.textContent).toBe("#53 Dev · Sonnet 5.5 · Fix the table");
    press(row.querySelector("button.wm-ref"));
    expect(shown).toMatchObject({ item: "itm_53", number: 53, project: "envie" });
  });

  it("says only what is known: the call's agent and model without a number when the lists have no such task", async () => {
    await installWork({ ...feedApi({ workActivity: () => Promise.resolve({ rows: [], nextCursor: null }), workProject: () => Promise.resolve({ project: "envie", version: 1, now: [], next: [], earlier: null }) }), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith({ cards: [], messages: started(), job: null });
    await settle();
    press(q('[data-testid="wm-steps"] button'));
    await settle(); // the agents' names are read when the list opens
    expect(q('[data-testid="wm-step-task"]')!.textContent).toBe("Dev · Sonnet 5.5 · Fix the table");
  });

  it("a task an agent started names no agent and no model in its call: the job store says them, and without it only the title is said", async () => {
    const own = [user("u1", "go"), asst("a1", [tool("a1", "agent_start_task", { title: "Fix the table", project: "envie-0a1b2c3d4e" }, "completed", 'Started "Fix the table" in Envie (task 1a2b3c4d, branch agent/dev/x). Its result will arrive as a later message.'), text("a1", "ok")])];
    await installWork({ ...feedApi({ workActivity: () => Promise.resolve({ rows: [], nextCursor: null }), workProject: () => Promise.resolve({ project: "envie", version: 1, now: [], next: [], earlier: null }) }), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith({ cards: [], messages: own });
    await settle();
    press(q('[data-testid="wm-steps"] button'));
    await settle();
    expect(q('[data-testid="wm-step-task"]')!.textContent).toBe("Dev · Sonnet 5.5 · Fix the table"); // from the job in the store
    h!.unmount();
    mountWith({ cards: [], messages: own, job: null });
    await settle();
    press(q('[data-testid="wm-steps"] button'));
    await settle();
    expect(q('[data-testid="wm-step-task"]')!.textContent).toBe("Fix the table");
  });

  it("a queued task has no number, even when another run of the same agent started inside the window (it is not that run)", async () => {
    const QUEUED = "Queued: all background slots are busy. It is number 2 in line and starts by itself when a slot frees; its result comes back to this chat like any task. Do not schedule a retry and do not hand it off again. To cancel it, stop it like a running task. (job job_0a1b2c3d-1111-4222-8333-444455556666)";
    const queued = [
      user("u1", "have dev fix the table"),
      asst("a1", [tool("a1", "agent_handoff", { agent: "dev", title: "Fix the table", brief: "b", model: "anthropic/claude-sonnet-5-5", project: "envie-0a1b2c3d4e" }, "completed", QUEUED), text("a1", "Queued behind the others.")]),
    ];
    // another dev run started at the very moment the call ran: the feed has it, the queued job is not it
    const rows = [{ ...FEED_ROW, at: FIXTURE_T + 2_000, jobId: "job_0a1b2c3d-1111-4222-8333-777788889999" }];
    await installWork({ ...feedApi({ workActivity: () => Promise.resolve({ rows, nextCursor: null }), workProject: () => Promise.resolve({ project: "envie", version: 1, now: [], next: [], earlier: null }) }), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith({ cards: [], messages: queued, job: null });
    await settle();
    press(q('[data-testid="wm-steps"] button'));
    await settle();
    expect(q('[data-testid="wm-step-task"]')!.textContent).toBe("Dev · Sonnet 5.5 · Fix the table");
    expect(q('[data-testid="wm-step-task"] button')).toBeNull();
  });

  it("the same call whose job IS the run in the feed shows its number", async () => {
    const JOB = "job_0a1b2c3d-1111-4222-8333-777788889999";
    const msgs = [user("u1", "go"), asst("a1", [tool("a1", "agent_handoff", { agent: "dev", title: "Fix the table", brief: "b" }, "completed", `Handed to Dev (job ${JOB}). Its result will arrive as a later message.`), text("a1", "ok")])];
    await installWork({ ...feedApi({ workActivity: () => Promise.resolve({ rows: [{ ...FEED_ROW, jobId: JOB, at: T0 + 999_000 }], nextCursor: null }), workProject: () => Promise.resolve({ project: "envie", version: 1, now: [], next: [], earlier: null }) }), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith({ cards: [], messages: msgs, job: null });
    await settle();
    press(q('[data-testid="wm-steps"] button'));
    await settle();
    expect(q('[data-testid="wm-step-task"]')!.textContent).toBe("#53 Dev · Sonnet 5.5 · Fix the table"); // far from the call in time: the job id is what says it
  });
});

describe("a step row opens its run's tool output, in place", () => {
  it("each row is a disclosure on the run's id: its call's output shows under it, and closes again", async () => {
    await installWork(feedApi());
    await openAsProject("envie");
    mountWith({ cards: [], messages: [user("u1", "look"), asst("a1", [tool("a1", "bash", { command: "ls" }, "completed", "THE COMMAND OUTPUT"), text("a1", "Read it.")])] });
    await settle();
    press(q('[data-testid="wm-steps"] button'));
    const head = q(".wm-step-head")!;
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(q(".wm-step-out")!.textContent).toBe(""); // closed: nothing of the output is drawn
    press(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(q(".wm-step-out")!.textContent).toContain("THE COMMAND OUTPUT"); // the run's single call opens straight onto its output, as in the transcript's own tool-run line
    press(head);
    await act(async () => { await new Promise((r) => setTimeout(r, 600)); }); // CardMount's exit
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(q(".wm-step-out")!.textContent).toBe("");
  });

  it("a row that started tasks keeps its task buttons outside the head (no button inside a button) and opens the run's cards", async () => {
    await installWork(feedApi());
    await openAsProject("envie");
    const msgs = [user("u1", "go"), asst("a1", [tool("a1", "agent_handoff", { agent: "dev", title: "Fix the table", brief: "b" }, "completed", "Handed to Dev (job 1a2b3c4d). ok"), text("a1", "ok")])];
    mountWith({ cards: [], messages: msgs });
    await settle();
    press(q('[data-testid="wm-steps"] button'));
    await settle();
    expect(q(".wm-step-head button")).toBeNull();
    expect(q('[data-testid="wm-step-task"] button.wm-ref')).not.toBeNull();
    press(q(".wm-step-head"));
    expect(q(".wm-step-out")!.children.length).toBeGreaterThan(0);
  });
});

describe("a failed task's line while the box recovers it", () => {
  const failed = (id: string, over: Record<string, unknown> = {}) => job({ id, status: "failed", childSessionID: null, ...over });
  const jobs = [
    failed("f", { recovery: { state: "recovering", step: "look", text: "Manta is looking into it" } }),
    failed("a", { recovery: { state: "asking", step: "look", text: "Waiting for your answer" } }),
    failed("o", { supersededBy: "n" }),
    failed("p"),
  ];
  const cards = jobs.map((j) => ({ kind: "failed", key: j.id, jobId: j.id, name: j.id, createdAt: T0, error: "Boom" }) as BackgroundCard);
  const seen = async (capabilities: string[]) => {
    await installWork(noTask({ getServerVersion: () => Promise.resolve({ version: "0.0.0", minClient: "0.0.0", opencodeVersion: "0.0.0", capabilities: ["work-reads-1", "transcript-runs-1", ...capabilities] }) }));
    await openAsProject("envie");
    mountWith({ cards, job: null });
    await act(async () => useStore.getState().setJobs(jobs));
    await settle();
    const lines = qa(".wm-st-text").map((e) => e.textContent);
    const logos = qa(".wm-st [role=img]").map((e) => e.getAttribute("aria-label"));
    const pills: (string | null)[] = [];
    for (let i = 0; i < cards.length; i++) {
      await pressChip(i);
      pills.push(jobPanel().querySelector(".wm-pill")!.textContent);
      expect(jobPanel().querySelector('[data-testid="background-failure"]')!.textContent).toBe("Boom"); // the error stays
      closeJobPanel();
    }
    return { lines, logos, pills };
  };

  it("says recovering, waiting for your answer or stopped, on the line and on its panel", async () => {
    expect(await seen(["failure-recovery-1"])).toEqual({
      lines: ["f · recovering", "a · waiting for your answer", "o · stopped", "p · failed to start"],
      logos: ["Recovering", "Needs you", "Idle", "Failed"],
      pills: ["Recovering", "Waiting for your answer", "Stopped", "Failed to start"],
    });
  });

  it("is unchanged with recovery off", async () => {
    expect(await seen([])).toEqual({
      lines: ["f · failed to start", "a · failed to start", "o · failed to start", "p · failed to start"],
      logos: ["Failed", "Failed", "Failed", "Failed"],
      pills: ["Failed to start", "Failed to start", "Failed to start", "Failed to start"],
    });
  });
});
