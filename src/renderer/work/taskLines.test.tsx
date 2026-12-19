// @vitest-environment jsdom
//
// Status lines (P6 part 2): with the switch on, the run cards and the finished job cards in the conversation are thin pills that expand on their own and open the task panel (`openWorkItem`);
// off, today's cards are untouched. Through a real <Transcript>. Words expected come from the mockup (r9 `.st`: "<state> …", agent · model) and the existing cards' own state words.
// Also: the steps list names the agent and the model of a task it started (part 1's review note).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
import { clearSwitch, domOf, installWithSwitch, openAsProject, projectApi, resetTranscriptMotion, transcriptProps as bareProps } from "./conversationTestSupport";
import { resetTaskRefsForTest } from "./chatRefs";
import { closeWorkItem, useWorkItemRef } from "./taskPanelStore";

const T0 = 1_800_000_000_000;
const MODELS = [{ id: "claude-sonnet-5-5", providerID: "anthropic", name: "Sonnet 5.5" }];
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

const feedApi = (over: Record<string, unknown> = {}) => ({
  ...projectApi("envie"),
  agentsList: () => Promise.resolve(AGENTS),
  workActivity: () => Promise.resolve({ rows: [FEED_ROW], nextCursor: null }),
  workProject: () => Promise.resolve({ project: "envie", version: 1, now: [NOW_ROW], next: [], earlier: null }),
  ...over,
});

let h: Harness | null = null;
let shown: ReturnType<typeof useWorkItemRef> = null;
function Watch() {
  shown = useWorkItemRef();
  return null;
}
beforeEach(() => {
  resetStore({ appToasts: [] });
  resetGroupExpansion();
  resetTranscriptMotion();
  resetTaskRefsForTest();
  resetPackageAgentsForTest();
  closeWorkItem();
  shown = null;
});
afterEach(() => {
  h?.unmount();
  h = null;
  clearSwitch();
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
    </>,
  );
}
const useStoreProjects = () => [{ tmuxSession: "envie", defaultCwd: "~", windows: [{ index: 0, name: "Manta", opencodeSessionId: "s1" }], attached: false }];

describe("status lines replace the run cards (switch on)", () => {
  it("draws a pill for a running task, in place of the run card; it expands on its own and says who ran it on what", async () => {
    await installWithSwitch(true, { ...feedApi(), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith();
    await settle();
    expect(qa('[data-testid="background-card"], [data-testid="chat-task-card"]')).toHaveLength(0);
    const pill = q(".wm-st")!;
    expect(pill.textContent).toContain("Fix the table · running");
    expect(pill.getAttribute("aria-expanded")).toBe("false");
    expect(q(".wm-st-body")).toBeNull();

    press(pill);
    expect(pill.getAttribute("aria-expanded")).toBe("true");
    expect(q(".wm-st-who")!.textContent).toContain("#53");
    expect(q(".wm-st-who")!.textContent).toContain("Dev · Sonnet 5.5 · Fix the table");
    press(pill);
    expect(pill.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens the task panel on the task: its number is a button (P2's openWorkItem), known from the project's live runs", async () => {
    await installWithSwitch(true, feedApi({ workActivity: () => Promise.resolve({ rows: [], nextCursor: null }) })); // the live run alone says which task it is
    await openAsProject("envie");
    mountWith();
    await settle();
    press(q(".wm-st"));
    press(q(".wm-st-who button.wm-ref"));
    expect(shown).toMatchObject({ item: "itm_53", number: 53, project: "envie" });
  });

  it("draws no number (and no button to nowhere) when the box's lists don't say which task it is", async () => {
    await installWithSwitch(true, feedApi({ workActivity: () => Promise.resolve({ rows: [], nextCursor: null }), workProject: () => Promise.resolve({ project: "envie", version: 1, now: [], next: [], earlier: null }) }));
    await openAsProject("envie");
    mountWith();
    await settle();
    press(q(".wm-st"));
    expect(q(".wm-st-who")!.textContent).not.toMatch(/#\d/);
    expect(q(".wm-st-who button")).toBeNull();
    expect(q(".wm-st-who")!.textContent).toContain("Dev"); // the job store still says who
  });

  it("says the state in words and by logo: starting, paused, waiting on a question, failed to start, with the error in the body", async () => {
    await installWithSwitch(true, feedApi());
    await openAsProject("envie");
    mountWith({ cards: [card({ kind: "starting", key: "s" }), card({ key: "p", paused: true }), { kind: "failed", key: "f", jobId: "f", name: "x", createdAt: T0, error: "No slot free" } as BackgroundCard] });
    await settle();
    const lines = qa(".wm-st-text").map((e) => e.textContent);
    expect(lines).toEqual(["Fix the table · starting", "Fix the table · paused", "x · failed to start"]);
    expect(qa(".wm-st [role=img]").map((e) => e.getAttribute("aria-label"))).toEqual(["Running", "Idle", "Failed"]);
    press(qa(".wm-st")[2]);
    expect(q('[data-testid="background-failure"]')!.textContent).toBe("No slot free");
  });

  it("with the switch off the run card is today's card, and nothing of the new line is drawn", async () => {
    await installWithSwitch(false, feedApi());
    await openAsProject("envie");
    mountWith();
    await settle();
    expect(q('[data-testid="background-card"]')).not.toBeNull();
    expect(q(".wm-st")).toBeNull();
  });
});

describe("a finished task is a status line (switch on)", () => {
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

  it("replaces the finished card: 'done', who and what, the report and the autonomy lines in its body; Open session as before", async () => {
    await installWithSwitch(true, { ...feedApi(), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith({ cards: [], messages: convo([result()]), job: job({ status: "done" }) });
    await settle();
    expect(q('[data-testid="background-result-card"], [data-testid="chat-task-card"]')).toBeNull();
    expect(q(".wm-st-text")!.textContent).toBe("Fix the table · done");
    press(q(".wm-st"));
    expect(q(".wm-st-who")!.textContent).toContain("Dev · Sonnet 5.5");
    expect(q('[data-testid="background-result-text"]')!.textContent).toContain("The table now keeps its header row.");
    expect(q(".wm-st-body")!.textContent).toContain("Open session");
  });

  it("a task that needs a decision says so, and a failed one says failed", async () => {
    await installWithSwitch(true, feedApi());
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

  it("with the switch off the finished card is today's card", async () => {
    await installWithSwitch(false, feedApi());
    await openAsProject("envie");
    mountWith({ cards: [], messages: convo([result()]), job: job({ status: "done" }) });
    await settle();
    expect(q('[data-testid="background-result-card"]')).not.toBeNull();
    expect(q(".wm-st")).toBeNull();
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
    await installWithSwitch(true, { ...feedApi(), opencodeModels: () => Promise.resolve(MODELS) });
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
    await installWithSwitch(true, { ...feedApi({ workActivity: () => Promise.resolve({ rows: [], nextCursor: null }), workProject: () => Promise.resolve({ project: "envie", version: 1, now: [], next: [], earlier: null }) }), opencodeModels: () => Promise.resolve(MODELS) });
    await openAsProject("envie");
    mountWith({ cards: [], messages: started(), job: null });
    await settle();
    press(q('[data-testid="wm-steps"] button'));
    await settle(); // the agents' names are read when the list opens
    expect(q('[data-testid="wm-step-task"]')!.textContent).toBe("Dev · Sonnet 5.5 · Fix the table");
  });

  it("a task an agent started names no agent and no model in its call: the job store says them, and without it only the title is said", async () => {
    const own = [user("u1", "go"), asst("a1", [tool("a1", "agent_start_task", { title: "Fix the table", project: "envie-0a1b2c3d4e" }, "completed", 'Started "Fix the table" in Envie (task 1a2b3c4d, branch agent/dev/x). Its result will arrive as a later message.'), text("a1", "ok")])];
    await installWithSwitch(true, { ...feedApi({ workActivity: () => Promise.resolve({ rows: [], nextCursor: null }), workProject: () => Promise.resolve({ project: "envie", version: 1, now: [], next: [], earlier: null }) }), opencodeModels: () => Promise.resolve(MODELS) });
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
    await installWithSwitch(true, { ...feedApi({ workActivity: () => Promise.resolve({ rows, nextCursor: null }), workProject: () => Promise.resolve({ project: "envie", version: 1, now: [], next: [], earlier: null }) }), opencodeModels: () => Promise.resolve(MODELS) });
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
    await installWithSwitch(true, { ...feedApi({ workActivity: () => Promise.resolve({ rows: [{ ...FEED_ROW, jobId: JOB, at: T0 + 999_000 }], nextCursor: null }), workProject: () => Promise.resolve({ project: "envie", version: 1, now: [], next: [], earlier: null }) }), opencodeModels: () => Promise.resolve(MODELS) });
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
    await installWithSwitch(true, feedApi());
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
    await installWithSwitch(true, feedApi());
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
