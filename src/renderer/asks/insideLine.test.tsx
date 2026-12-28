// @vitest-environment jsdom
//
// What the transcript shows inside a line's conversation, through a real <Transcript>. Invented data.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXAMPLE_ASKS_LIST } from "../../shared/askTypes";
import type { DelegateJob, OpencodeMessage, OpencodePart } from "../../shared/types";
import { ChatPanel } from "../ChatPanel";
import { useStore } from "../store";
import { ARCHITECT_AGENT_KEY } from "../agentDispatch";
import { resetGroupExpansion } from "../toolGroupExpansion";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { Transcript, type TranscriptProps } from "../Transcript";
import { viewed } from "../testRunViews";
import { T, asst, text, tool, user } from "../work/stepsFixtures";
import { resetTranscriptMotion, transcriptProps } from "../work/conversationTestSupport";

const LINE = EXAMPLE_ASKS_LIST.asks[1];
const showInMain = vi.fn();
const inside = (over: Partial<typeof LINE> = {}) => ({ line: { ...LINE, runs: [], ...over }, show: showInMain });

let h: Harness | null = null;
beforeEach(() => {
  resetStore();
  resetTranscriptMotion();
  resetGroupExpansion();
  vi.clearAllMocks();
  installMockApi({});
});
afterEach(() => {
  h?.unmount();
  h = null;
});

const show = (messages: OpencodeMessage[], over: Partial<TranscriptProps> = {}) => {
  h = mount(<Transcript {...transcriptProps(viewed(messages), false, over)} />);
};
const press = (el: HTMLElement) => act(() => el.click());
const buttons = (label: string) => [...h!.container.querySelectorAll("button")].filter((b) => b.textContent === label);
const bubbles = () => [...h!.container.querySelectorAll('[data-message-id] .justify-end')].map((e) => e.textContent);
const info = (m: OpencodeMessage, extra: Partial<OpencodeMessage["info"]>) => {
  Object.assign(m.info, extra);
  return m;
};

describe("a message you wrote in the main conversation", () => {
  const from = { sessionId: "ses_main", messageId: "msg_more" };
  const convo = () => [info(user("u1", "the calendar is slow"), { askFrom: from }), asst("a1", [text("a1", "Looking.")]), user("u2", "thanks")];

  it("has a button under it that shows it there, and no other message does", () => {
    show(convo(), { insideLine: inside() });
    const found = buttons("Show in the conversation");
    expect(found).toHaveLength(1);
    expect(found[0].closest("[data-item-index]")!.textContent).toContain("the calendar is slow");
    press(found[0]);
    expect(showInMain).toHaveBeenCalledWith(from);
  });

  it("has none outside a line", () => {
    show(convo());
    expect(buttons("Show in the conversation")).toHaveLength(0);
  });
});

describe("what Manta passed on", () => {
  const BRIEF = "Find out why the calendar is slow. Keep it short.";
  const convo = () => [info(user("u1", BRIEF), { askManta: { ask: LINE.id }, origin: { kind: "plugin" } }), asst("a1", [text("a1", "Looking.")])];

  it("is folded under its own name, never a bubble of yours, and opens to its words; the reply stays", () => {
    show(convo(), { insideLine: inside() });
    const fold = buttons("What Manta passed on")[0];
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(h!.container.textContent).not.toContain(BRIEF);
    expect(h!.container.textContent).toContain("Looking.");
    press(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(h!.container.textContent).toContain(BRIEF);
    expect(bubbles().join()).not.toContain(BRIEF);
  });

  it("is folded in the main conversation too, never a bubble of yours", () => {
    show([info(user("u1", BRIEF), { askManta: { ask: LINE.id } }), user("u2", "yes, sell them")]);
    expect(buttons("What Manta passed on")).toHaveLength(1);
    expect(h!.container.textContent).not.toContain(BRIEF);
    expect(bubbles()).toEqual(["yes, sell them"]);
    press(buttons("What Manta passed on")[0]);
    expect(h!.container.textContent).toContain(BRIEF);
    expect(bubbles().join()).not.toContain(BRIEF);
  });
});

describe("the closing row", () => {
  const NOW = new Date(2026, 11, 27, 20, 0).getTime();
  const convo = () => [user("u1", "the calendar is slow"), asst("a1", [text("a1", "Looking.")])];
  const row = () => h!.container.querySelector(".asks-closing");
  const at = (over: Partial<typeof LINE>, running = false) => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    h = mount(<Transcript {...transcriptProps(viewed(convo()), running, { insideLine: inside(over) })} />);
  };
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["done", new Date(2026, 11, 27, 18, 40).getTime(), "Done today 18:40"],
    ["earlier", new Date(2026, 11, 26, 9, 5).getTime(), "Done yesterday"],
    ["done", new Date(2026, 11, 18, 9, 5).getTime(), `Done ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(2026, 11, 18))}`],
  ] as const)("says when a %s line was finished", (state, movedAt, words) => {
    at({ state, movedAt });
    expect(row()!.textContent).toBe(words);
  });

  it.each([
    [new Date(2026, 11, 27, 14, 2).getTime(), "Dropped today 14:02"],
    [new Date(2026, 11, 26, 9, 5).getTime(), "Dropped yesterday"],
    [new Date(2026, 11, 18, 9, 5).getTime(), `Dropped ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(2026, 11, 18))}`],
  ])("says when a line was dropped", (movedAt, words) => {
    at({ state: "earlier", dropped: true, movedAt });
    expect(row()!.textContent).toBe(words);
  });

  it("says what a waiting line waits for, with its mark", () => {
    at({ state: "waiting", line: "Waiting for the first guest reviews" });
    expect(row()!.textContent).toBe("Waiting for the first guest reviews");
    expect(row()!.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Waiting");
  });

  it("says the action of a line that needs the user and has no question card", () => {
    at({ state: "needs", line: "Paste the text on your profile", question: undefined });
    expect(row()!.textContent).toBe("Paste the text on your profile");
    expect(row()!.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Needs you");
  });

  it.each(["running", "needs", "stopped"] as const)("is not drawn for a %s line", (state) => {
    at({ state, ...(state === "needs" ? { question: { id: "tq_1", text: "Which one?" } } : {}) });
    expect(row()).toBeNull();
  });

  it("waits while the conversation is working", () => {
    at({ state: "waiting" }, true);
    expect(row()).toBeNull();
  });
});

describe("the status row of a running line", () => {
  const convo = () => [user("u1", "the calendar is slow"), asst("a1", [text("a1", "Looking.")])];
  const row = () => h!.container.querySelector(".asks-live");
  const at = (over: Partial<typeof LINE>, running = false) => show(convo(), { insideLine: inside(over), running });

  it("says the line's sentence with the running mark while only a background step works", () => {
    at({ state: "running", line: "Found the cause, now testing the fix" });
    expect(row()!.textContent).toBe("Found the cause, now testing the fix");
    expect(row()!.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Running");
  });

  it("is not drawn while the conversation itself is replying", () => {
    at({ state: "running" }, true);
    expect(row()).toBeNull();
  });

  it.each(["needs", "stopped", "waiting", "done", "earlier"] as const)("is not drawn for a %s line", (state) => {
    at({ state });
    expect(row()).toBeNull();
  });
});

// The line's runs, through the chat view, which is what loads their conversations.
describe("the line's runs", () => {
  const SID = "s1";
  const [RUN, DONE, OTHER] = ["0a1b2c3d", "1b2c3d4e", "9f8e7d6c"];
  const runs = [
    { id: RUN, line: "Trying it on older phones", state: "running" as const },
    { id: DONE, line: "Checked twice: it holds", state: "done" as const },
  ];
  const job = (id: string, over: Partial<DelegateJob> = {}) =>
    ({ id, name: `task-${id}`, title: `Task ${id}`, parentSessionID: SID, childSessionID: `ses_${id}`, status: "done", createdAt: T + 1500, ...over }) as DelegateJob;
  const started = (mid: string, id: string) => {
    const p = tool(mid, "agent_start_task", { title: `Task ${id}` });
    Object.assign((p as unknown as { state: object }).state, { output: `Started (job ${id})` });
    return p;
  };
  const result = (mid: string, id: string) =>
    asst(mid, [{ id: `${mid}-bg`, messageID: mid, type: "background-result", childSessionId: `ses_${id}`, jobId: id, state: "completed", name: `Task ${id}`, text: "Done." } as unknown as OpencodePart]);
  const parent = () => [
    user("u1", "the calendar is slow"),
    asst("a1", [started("a1", DONE), text("a1", "On it.")]),
    user("u2", "and then?"),
    result("r1", DONE),
    result("r2", OTHER),
    asst("a2", [text("a2", "Still testing.")]),
  ];
  const child = () => [user("c_u", "a brief written for the helper"), asst("c_a", [text("c_a", "Tried it on an old phone.")])];
  const read = vi.fn();

  const open = async (
    { sessions = {}, jobs = [job(RUN, { status: "running" }), job(DONE), job(OTHER)], line = true }: { sessions?: Record<string, () => Promise<OpencodeMessage[]>>; jobs?: DelegateJob[]; line?: boolean } = {},
  ) => {
    read.mockImplementation((id: string) => (sessions[id] ? sessions[id]() : Promise.resolve(viewed(id === SID ? parent() : child()))));
    installMockApi({ opencodeMessages: read });
    useStore.getState().setJobs(jobs);
    const askLine = { title: LINE.title, state: "running" as const, placeholder: "", uploadProject: null, onBack: () => {}, line: { ...LINE, runs }, project: "harbor", show: showInMain };
    h = mount(<ChatPanel sessionId={SID} tmuxSession={null} windowIndex={null} cwd="/x" isActive {...(line ? { askLine } : {})} />);
    await h.flush();
    await h.flush();
  };
  const step = (words: string) => [...h!.container.querySelectorAll<HTMLButtonElement>(".asks-step")].find((b) => b.textContent === words)!;
  const stepWords = () => [...h!.container.querySelectorAll(".asks-step")].map((b) => b.textContent);
  const pills = () => [...h!.container.querySelectorAll(".wm-st")].map((e) => e.textContent);
  const tasks = async () => {
    for (const b of h!.container.querySelectorAll<HTMLElement>(".wm-steps-line")) press(b);
    await h!.flush();
    return [...h!.container.querySelectorAll('[data-testid="wm-step-task"]')].map((e) => e.textContent);
  };
  const press2 = async (el: HTMLElement) => {
    press(el);
    await h!.flush();
    await h!.flush();
  };

  it("are folded steps: the started one where its task was started, the other at the end, with the running mark while running", async () => {
    await open();
    expect(stepWords()).toEqual(["Checked twice: it holds", "Trying it on older phones"]);
    expect(step("Checked twice: it holds").closest("[data-item-index]")!.textContent).toContain("On it.");
    expect(step("Trying it on older phones").closest("[data-item-index]")).toBeNull();
    expect(step("Trying it on older phones").querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Running");
    expect(step("Checked twice: it holds").querySelector('[role="img"]')).toBeNull();
    expect(read).not.toHaveBeenCalledWith(`ses_${DONE}`, expect.anything());
  });

  it("open in place on the run's conversation, to read only", async () => {
    await open();
    await press2(step("Checked twice: it holds"));
    const body = h!.container.querySelector(".asks-ins")!;
    expect(body.textContent).toContain("Tried it on an old phone.");
    expect(body.textContent).toContain("Part of the work, to read only. Write below to change something.");
    expect(body.textContent).not.toContain("a brief written for the helper");
    expect(body.querySelectorAll("textarea, input")).toHaveLength(0);
    await press2(step("Checked twice: it holds"));
    expect(step("Checked twice: it holds").getAttribute("aria-expanded")).toBe("false");
  });

  it("say so when the conversation can't be read", async () => {
    await open({ sessions: { [`ses_${DONE}`]: () => Promise.reject(new Error("gone")) } });
    await press2(step("Checked twice: it holds"));
    expect(h!.container.querySelector(".asks-ins")!.textContent).toContain("Couldn’t read this step’s conversation.");
  });

  it("are not shown a second time as a pill, a card or a task of the steps list; another run's are left alone", async () => {
    await open();
    expect(pills().join()).not.toContain(`Task ${DONE}`);
    expect(pills().join()).not.toContain(`Task ${RUN}`);
    expect(pills().join()).toContain(`Task ${OTHER}`);
    expect(await tasks()).toEqual([]);
    // the run's finished result leaves no empty row behind; the other run's row stays
    expect(h!.container.querySelector('[data-message-id="r1"]')).toBeNull();
    expect(h!.container.querySelector('[data-message-id="r2"]')).not.toBeNull();
  });

  it("leave no pill for a run of the Architect's, whose proposals keep their place", async () => {
    const proposed = result("r1", DONE);
    Object.assign(proposed.parts[0], { agent: ARCHITECT_AGENT_KEY });
    await open({ sessions: { [SID]: () => Promise.resolve(viewed([user("u1", "set up a helper"), proposed])) } });
    expect(h!.container.querySelector('[data-message-id="r1"]')).not.toBeNull();
    expect(pills().join()).not.toContain(`Task ${DONE}`);
  });

  it("change nothing in a conversation that isn't a line", async () => {
    await open({ line: false });
    expect(stepWords()).toEqual([]);
    expect(pills().join()).toContain(`Task ${DONE}`);
    expect(pills().join()).toContain(`Task ${RUN}`);
    expect((await tasks()).join()).toContain(`Task ${DONE}`);
  });
});
