// @vitest-environment jsdom
//
// What the main conversation shows about lines, through a real <Transcript>. Invented data.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXAMPLE_ASKS_LIST } from "../../shared/askTypes";
import type { AgentChange, OpencodeMessage, OpencodePart } from "../../shared/types";
import { ARCHITECT_AGENT_KEY } from "../agentDispatch";
import type { BackgroundCard } from "../backgroundRun";
import { resetGroupExpansion } from "../toolGroupExpansion";
import { installMockApi } from "../testHarness";
import { Transcript, type TranscriptProps } from "../Transcript";
import { mount, resetStore, type Harness } from "../testHarness";
import { viewed } from "../testRunViews";
import { T, asst, text, tool, user } from "../work/stepsFixtures";
import { resetTranscriptMotion, transcriptProps } from "../work/conversationTestSupport";
import type { MainAsks } from "./model";

const [BERTHS, CALENDAR] = EXAMPLE_ASKS_LIST.asks;
const open = vi.fn();
const mainAsks = (over: Partial<MainAsks> = {}): MainAsks => ({ lines: EXAMPLE_ASKS_LIST.asks, filed: [], finishes: [], open, ...over });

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

const props = (messages: OpencodeMessage[], over: Partial<TranscriptProps> = {}) => transcriptProps(viewed(messages), false, over);
const show = (messages: OpencodeMessage[], over: Partial<TranscriptProps> = {}) => {
  h = mount(<Transcript {...props(messages, over)} />);
};
const rows = () => [...h!.container.querySelectorAll<HTMLElement>("[data-message-id]")].map((e) => e.dataset.messageId);
const refs = () => [...h!.container.querySelectorAll<HTMLButtonElement>(".asks-ref")];
const rowOf = (el: Element) => el.closest("[data-item-index]")!.querySelector<HTMLElement>("[data-message-id]")!.dataset.messageId;
const press = (el: HTMLElement) => act(() => el.click());

describe("Following and Added to", () => {
  const convo = () => [
    user("u1", "block berths, and the calendar is slow"),
    asst("a1", [text("a1", "Looking.")]),
    asst("a2", [text("a2", "Both are under way.")]),
    user("u2", "thanks"),
    asst("a3", [text("a3", "Any time.")]),
  ];
  const filed = [
    { messageId: "u1", ask: BERTHS.id, how: "opened" as const },
    { messageId: "u1", ask: CALENDAR.id, how: "added" as const },
  ];

  it("puts both of a message's labels under the last row of the reply to it, each with its line's state and title", () => {
    show(convo(), { asks: mainAsks({ filed }) });
    expect(refs().map((b) => b.textContent)).toEqual([`Following ${BERTHS.title}`, `Added to ${CALENDAR.title}`]);
    expect(refs().map(rowOf)).toEqual(["a2", "a2"]);
    expect(refs().map((b) => b.querySelector("[role=img]")!.getAttribute("aria-label"))).toEqual(["Needs you", "Running"]);
    press(refs()[1]);
    expect(open).toHaveBeenCalledWith(CALENDAR);
  });

  it("does not put them on a message the box posted", () => {
    const posted = asst("b1", [text("b1", "A background result.")]);
    posted.info.background = true;
    show([user("u1", "block berths"), asst("a1", [text("a1", "On it.")]), posted], { asks: mainAsks({ filed: [filed[0]] }) });
    expect(refs().map(rowOf)).toEqual(["a1"]);
  });

  it("shows none with the list off", () => {
    show(convo());
    expect(refs()).toHaveLength(0);
    expect(rows()).toEqual(["u1", "a1", "a2", "u2", "a3"]);
  });
});

const posted = (id: string, info: Partial<OpencodeMessage["info"]>, words: string): OpencodeMessage => {
  const m = asst(id, [text(id, words)]);
  Object.assign(m.info, { background: true, ...info });
  return m;
};
const note = (id: string, count: number) => posted(id, { askNote: { ask: CALENDAR.id, title: "Old title", count } }, "Old title");

describe("the quiet line", () => {
  it("is one row with the line's title and what you did, and opens the line", () => {
    show([note("n1", 1), note("n2", 3)], { asks: mainAsks() });
    const lines = [...h!.container.querySelectorAll<HTMLButtonElement>(".asks-quiet button")];
    expect(lines.map((b) => b.textContent)).toEqual([`${CALENDAR.title} · You added a message`, `${CALENDAR.title} · You added 3 messages`]);
    expect(rows()).toEqual(["n1", "n2"]);
    press(lines[0]);
    expect(open).toHaveBeenCalledWith(CALENDAR);
  });
});

describe("the finish sentence", () => {
  const PRICES = EXAMPLE_ASKS_LIST.asks[4];
  const finish = { ask: PRICES.id, title: PRICES.title, text: "The new prices went to every owner.", messageId: "done1", sessionId: "s1", at: T + 5000 };
  const real = () => {
    const m = posted("done1", { askDone: { ask: PRICES.id, title: PRICES.title } }, finish.text);
    m.info.time = { created: T + 9000, completed: T + 9000 };
    return m;
  };
  const convo = () => [user("u1", "email the owners"), asst("a1", [text("a1", "Writing it.")])];
  const later = (): OpencodeMessage[] => {
    const u = user("u2", "and the calendar?");
    const a = asst("a2", [text("a2", "Testing it.")]);
    u.info.time = { created: T + 8000 };
    a.info.time = { created: T + 8500 };
    return [u, a];
  };
  const sentences = () => h!.container.textContent!.split(finish.text).length - 1;
  const asks = () => mainAsks({ finishes: [finish] });

  it("is drawn in its place before the box has posted it, and the posted message takes the same row", () => {
    show([...convo(), ...later()], { asks: asks() });
    expect(rows()).toEqual(["u1", "a1", "done1", "u2", "a2"]);
    expect(sentences()).toBe(1);
    expect(refs().map(rowOf)).toEqual(["done1"]);
    expect(refs()[0].textContent).toBe(PRICES.title);
    press(refs()[0]);
    expect(open).toHaveBeenCalledWith(PRICES);
    const before = h!.container.querySelector('[data-message-id="done1"]');

    h!.rerender(<Transcript {...props([...convo(), real(), ...later()], { asks: asks() })} />);
    expect(rows()).toEqual(["u1", "a1", "done1", "u2", "a2"]);
    expect(sentences()).toBe(1);
    expect(h!.container.querySelector('[data-message-id="done1"]')).toBe(before);
  });

  it("waits below a reply that is still going on", () => {
    show([...convo(), asst("a3", [text("a3", "Still going.")])], { asks: asks(), running: true });
    expect(rows()).toEqual(["u1", "a1", "a3", "done1"]);
  });

  it("is not drawn when it is older than what is loaded, nor in another conversation", () => {
    show(convo(), { asks: mainAsks({ finishes: [{ ...finish, at: T - 1 }, { ...finish, messageId: "done2", sessionId: "other" }] }) });
    expect(rows()).toEqual(["u1", "a1"]);
    expect(sentences()).toBe(0);
  });

  it("leaves the reply its steps line, posted or not yet", () => {
    const worked = () => [user("u1", "email the owners"), asst("a1", [tool("a1", "read", { filePath: "/p/a.ts" }), text("a1", "Sent.")])];
    const stepsRow = () => h!.container.querySelector('[data-testid="wm-steps"]')?.closest("[data-message-id]")?.getAttribute("data-message-id");
    show([...worked(), real()], { asks: asks() });
    expect(stepsRow()).toBe("a1");
    h!.unmount();
    resetTranscriptMotion();
    show(worked(), { asks: asks() });
    expect(stepsRow()).toBe("a1");
  });
});

describe("task pills and cards", () => {
  const card = { kind: "running", key: "j1", jobId: "j1", name: "fix-calendar", createdAt: T + 2000, paused: false, agentName: "Dev" } as BackgroundCard;
  const result = (id: string, agent: string, jobId: string) =>
    asst(id, [{ id: `${id}-bg`, messageID: id, type: "background-result", childSessionId: `ses_${jobId}`, jobId, state: "completed", name: "Look at the calendar", agent, text: "Done." } as unknown as OpencodePart]);
  const convo = () => [
    user("u1", "the calendar is slow"),
    asst("a1", [tool("a1", "agent_start_task", { title: "Fix the calendar" }), text("a1", "On it.")]),
    user("u2", "and then?"),
    result("r1", "agent-dev", "j2"),
  ];
  const pills = () => [...h!.container.querySelectorAll(".wm-st")];
  const openSteps = () => press(h!.container.querySelector<HTMLElement>(".wm-steps-line")!);
  const tasks = () => h!.container.querySelectorAll('[data-testid="wm-step-task"]');

  it("are drawn as before with the list off", () => {
    show(convo(), { backgroundCards: [card] });
    openSteps();
    expect(pills()).toHaveLength(2);
    expect(tasks()).toHaveLength(1);
    expect(rows()).toEqual(["u1", "a1", "u2", "r1"]);
  });

  it("are left out with the list on: running cards, finished results and the steps list's tasks", () => {
    show(convo(), { backgroundCards: [card], asks: mainAsks() });
    openSteps();
    expect(pills()).toHaveLength(0);
    expect(tasks()).toHaveLength(0);
    expect(rows()).toEqual(["u1", "a1", "u2"]);
  });

  it("still shows the Architect's proposal card, without its pill", async () => {
    const proposal: AgentChange = {
      id: "ach_1", kind: "create", slug: null, agentName: "Reviewer", sessionID: "ses_j3", messageID: "m", callID: "c", state: "pending", needsClick: true, reason: "ask",
      before: null, after: "---\nname: Reviewer\n---\nYou review.\n", createdAt: 1, decidedAt: null, error: null, origin: { kind: "job", jobId: "j3" } as AgentChange["origin"],
      mode: null, releasedAt: 1, decidedBy: null, summary: null, evidence: [], admission: [],
    };
    installMockApi({ agentsChangesForJob: () => Promise.resolve([proposal]) });
    show([user("u1", "set up a reviewer"), result("r1", ARCHITECT_AGENT_KEY, "j3")], { asks: mainAsks() });
    await h!.flush();
    expect(h!.container.querySelector('[data-testid="agent-change-list"]')!.textContent).toContain("Reviewer");
    expect(pills()).toHaveLength(0);
  });
});

describe("the quiet line before the box has posted its note", () => {
  const noted = (count: number, messageId: string) => ({ ask: CALENDAR.id, title: CALENDAR.title, count, messageId, sessionId: "s1", at: T + 5000 });
  const convo = () => [user("u1", "the calendar is slow"), asst("a1", [text("a1", "Looking.")])];
  const quiet = () => [...h!.container.querySelectorAll(".asks-quiet")].map((e) => e.textContent);

  it("is drawn while the note waits, and the posted note takes the same row", () => {
    const asks = mainAsks({ notes: [noted(1, "n1")] });
    show(convo(), { asks });
    expect(rows()).toEqual(["u1", "a1", "n1"]);
    expect(quiet()).toEqual([`${CALENDAR.title} · You added a message`]);
    const before = h!.container.querySelector('[data-message-id="n1"]');

    const real = note("n1", 1);
    real.info.time = { created: T + 9000, completed: T + 9000 };
    h!.rerender(<Transcript {...props([...convo(), real], { asks })} />);
    expect(rows()).toEqual(["u1", "a1", "n1"]);
    expect(quiet()).toHaveLength(1);
    expect(h!.container.querySelector('[data-message-id="n1"]')).toBe(before);
  });

  it("is one line with the count after writing twice", () => {
    show(convo(), { asks: mainAsks({ notes: [noted(1, "n1")] }) });
    h!.rerender(<Transcript {...props(convo(), { asks: mainAsks({ notes: [noted(2, "n2")] }) })} />);
    expect(rows()).toEqual(["u1", "a1", "n2"]);
    expect(quiet()).toEqual([`${CALENDAR.title} · You added 2 messages`]);
  });

  it("is left to the posted note with a box whose list has no notes", () => {
    show([...convo(), note("n1", 1)], { asks: mainAsks({ notes: undefined }) });
    expect(rows()).toEqual(["u1", "a1", "n1"]);
    expect(quiet()).toHaveLength(1);
  });
});
