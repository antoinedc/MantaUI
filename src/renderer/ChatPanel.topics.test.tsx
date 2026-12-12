// @vitest-environment jsdom
//
// Topics in the project chat (consolidated work, phase 3), through the real ChatPanel: the status buttons above the composer, the focus filter,
// the reply target on a send, ⋯ → Move to topic… on user messages only, the zero-added-elements fallback, "Since you were here",
// "seen", and the transcript-row render count (typing re-renders no transcript row, and a focus only changes the data).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";

// Count how many times a transcript row renders: the memo wrapper only re-renders when a prop changed, which is what we want to see.
const rowRenders = vi.hoisted(() => ({ n: 0 }));
vi.mock("./MessageRow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MessageRow")>();
  const { memo, createElement } = await import("react");
  const Counted = memo(function CountedRow(props: React.ComponentProps<typeof actual.MessageRow>) {
    rowRenders.n++;
    return createElement(actual.MessageRow, props);
  });
  return { ...actual, MessageRow: Counted };
});

import { ChatPanel } from "./ChatPanel";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "./testHarness";
import { viewed } from "./testRunViews";
import { backgroundJob } from "./backgroundJob.test-support";
import { useStore } from "./store";
import { resetPackageAgentsForTest } from "./packageAgents";
import { resetTopicsStore } from "./topics/topicsStore";
import { resetSeenTracker } from "./topics/seenTracker";
import { assistant, bgResult, membership, T0, thread, topic, user, work } from "./topics/fixtures";
import { resetExplorerStore } from "./explorer/explorerStore";
import { AllTopicsPanel } from "./topics/AllTopicsPanel";
import { installPopoverShim, pickTopic } from "./topics/statusBarTestUtil";
import type { OpencodeMessage } from "../shared/types";

const SID = "ses_chat";
const PROPS = { sessionId: SID, tmuxSession: "envie", windowIndex: 0, cwd: "/home/dev/projects/envie", isActive: true };

const TOPICS = [
  topic("A", { title: "Fix the quote PDF", status: "inProgress", updatedAt: 3, work: [work("jobA", { resultMessageId: "r1", state: "done", endedAt: T0 })] }),
  topic("B", { title: "Brainstorm pricing", status: "open", updatedAt: 2 }),
];

const chat = (): OpencodeMessage[] => [
  user("u1", "addresses get cut off on quotes", T0 - 9000), assistant("a1", "u1", T0 - 8000),
  user("u2", "how many restaurants do we have?", T0 - 7000), assistant("a2", "u2", T0 - 6000),
  user("u3", "let's brainstorm pricing", T0 - 5000), assistant("a3", "u3", T0 - 4000),
  bgResult("r1", "jobA"),
];

type Over = { messages?: OpencodeMessage[]; topics?: typeof TOPICS; threadOver?: object; memberOver?: object; api?: Record<string, unknown> };

describe("ChatPanel — topics", () => {
  let api: MockApi;
  let h: Harness | null = null;
  let restorePopover: () => void;
  beforeEach(() => {
    restorePopover = installPopoverShim();
    localStorage.clear();
    resetTopicsStore();
    resetSeenTracker();
    resetExplorerStore();
    rowRenders.n = 0;
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetTopicsStore();
    resetSeenTracker();
    restorePopover();
  });

  async function open(o: Over = {}) {
    const messages = o.messages ?? chat();
    ({ api } = installMockApi({
      opencodeMessages: (_sid: string, opts?: { view?: boolean }) => Promise.resolve(opts?.view ? viewed(messages) : messages),
      topicsThread: () => Promise.resolve(thread(o.topics ?? TOPICS, o.threadOver)),
      topicsMembership: () =>
        Promise.resolve(membership({ messages: { u1: "A", u3: "B" }, cards: { a1: "A", a3: "B" }, ...o.memberOver })),
      ...o.api,
    }));
    resetStore();
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();
    await h.flush();
    return h;
  }
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const rowIds = () => qa("[data-message-id]").map((e) => e.getAttribute("data-message-id"));
  /** The "Replying in … ×" chip: there is one only while a topic is selected. */
  const chipsEl = () => qa('[data-testid="topic-chip"]');
  const statusButtons = () => qa('[data-testid="topic-status-button"]').map((b) => b.textContent);
  const pick = (id: string) => pickTopic(h!.container, id);
  /** Leave the selection the way a person does: press the "Replying in … ×" chip. */
  const leave = async () => {
    await act(async () => chipsEl()[0].click());
    await h!.flush();
  };
  const typeInto = (el: HTMLTextAreaElement, value: string) => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const send = async (text: string) => {
    const ta = q("textarea") as HTMLTextAreaElement;
    await act(async () => typeInto(ta, text));
    await act(async () => void ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await h!.flush();
  };

  describe("a project chat on a box with topics", () => {
    it("draws the status buttons above the composer instead of a chip per topic, and the topic cards under the replies", async () => {
      await open();
      expect(statusButtons()).toEqual(["1 in progress", "1 open"]);
      expect(chipsEl()).toHaveLength(0);
      expect(q('[data-testid="topic-chips"]')).toBeNull();
      // the bar sits before the composer in the DOM
      const bar = q('[data-testid="topic-status-bar"]')!;
      const composer = q(".manta-composer")!;
      expect(bar.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(qa('[data-testid="topic-card"]').map((c) => c.getAttribute("data-topic-id"))).toEqual(["A", "B"]);
    });

    it("a background result of a topic's work is drawn inside that topic's card, not as its own row; one with no topic keeps today's card", async () => {
      await open();
      expect(rowIds()).not.toContain("r1");
      h!.unmount();
      resetTopicsStore();
      await open({ topics: [topic("A", { title: "Fix the quote PDF", status: "inProgress" })], memberOver: { cards: { a1: "A" } } });
      expect(rowIds()).toContain("r1"); // the job has no topic: the standalone result card
    });

    it("choosing a topic in a status list shows only that topic; the chip reads 'Replying in …'; pressing it returns to the whole chat", async () => {
      await open();
      await pick("A");
      await h!.flush();
      expect(rowIds()).toEqual(["u1", "a1", "r1"]);
      expect(chipsEl()[0].getAttribute("aria-pressed")).toBe("true");
      expect(chipsEl()[0].textContent).toContain("Replying in");
      expect(q('[data-testid="topic-focus-line"]')!.textContent).toContain("Fix the quote PDF");
      // the groups still count every topic
      expect(statusButtons()).toEqual(["1 in progress", "1 open"]);
      await act(async () => chipsEl()[0].click());
      await h!.flush();
      expect(rowIds()).toEqual(["u1", "a1", "u2", "a2", "u3", "a3"]);
      expect(q('[data-testid="topic-focus-line"]')).toBeNull();
      expect(chipsEl()).toHaveLength(0);
    });

    it("'Show the whole chat' in the focus line and Esc both leave the focus", async () => {
      await open();
      await pick("B");
      await h!.flush();
      expect(rowIds()).toEqual(["u3", "a3"]);
      await act(async () => q(".manta-focus-line .manta-linkbtn")!.click());
      await h!.flush();
      expect(rowIds()).toHaveLength(6);
      await pick("B");
      await h!.flush();
      expect(rowIds()).toEqual(["u3", "a3"]);
      await act(async () => void q('[data-testid="topic-status-button"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      await h!.flush();
      expect(rowIds()).toHaveLength(6);
    });

    it("the send carries the selected topic's id; with none selected it carries none", async () => {
      await open();
      await send("no topic");
      const first = api.calls.opencodePrompt.at(-1)!;
      expect(first[0]).toBe(SID);
      expect(first[6]).toEqual(expect.not.objectContaining({ topicId: expect.anything() }));
      await pick("B");
      await h!.flush();
      await send("into B");
      const second = api.calls.opencodePrompt.at(-1)!;
      expect(second[1]).toBe("into B");
      expect(second[6]).toMatchObject({ topicId: "B" });
    });

    it("an idle send (no turn running) carries the topic id too, and no delivery", async () => {
      await open({ messages: chat().slice(0, 6) });
      await pick("B");
      await h!.flush();
      await send("into B while idle");
      const call = api.calls.opencodePrompt.at(-1)!;
      expect(call[1]).toBe("into B while idle");
      expect(call[6]).toMatchObject({ topicId: "B" });
      expect(call[6]).not.toHaveProperty("delivery");
    });

    it("a message sent into a topic is in that topic's focus at once (before the box lists it)", async () => {
      await open();
      await pick("B");
      await h!.flush();
      await send("more about pricing");
      expect(h!.text()).toContain("more about pricing");
    });

    it("the ⋯ → Move to topic… is on user messages only, never on assistant messages", async () => {
      await open();
      const owners = qa('[data-testid="topic-move-trigger"]').map((b) => b.closest(".manta-topic-row")!.querySelector("[data-message-id]")!.getAttribute("data-message-id"));
      expect(owners).toEqual(["u1", "u2", "u3"]);
    });

    it("the All topics button appears only for something the status groups don't hold (a done topic, older ones)", async () => {
      await open();
      expect(q('[data-testid="all-topics-button"]')).toBeNull();
      h!.unmount();
      resetTopicsStore();
      await open({ topics: [...TOPICS, topic("D", { title: "Menu reader", status: "done", doneKind: "done" })] });
      expect(q('[data-testid="all-topics-button"]')).not.toBeNull();
    });

    it("a hint naming this session re-reads the thread; a stale answer for a session the panel left is not applied", async () => {
      let hint: ((p: { sessionIds: string[] }) => void) | null = null;
      let rev = 1;
      await open({ api: { onTopicsUpdated: (cb: (p: { sessionIds: string[] }) => void) => ((hint = cb), () => {}), topicsThread: () => Promise.resolve(thread(rev === 1 ? TOPICS : [...TOPICS, topic("C", { title: "A new one", status: "waiting" })], { revision: rev })) } });
      expect(statusButtons()).toEqual(["1 in progress", "1 open"]);
      rev = 2;
      await act(async () => hint!({ sessionIds: [SID] }));
      await h!.flush();
      expect(statusButtons()).toEqual(["1 waiting on you", "1 in progress", "1 open"]);
    });
  });

  describe("background job cards follow the selected topic", () => {
    const jobFor = (id: string) => backgroundJob(SID, { id, name: `job ${id}`, childSessionID: `ses_${id}`, createdAt: T0 - 1000 });
    const JOBS = { ses_jobA: jobFor("jobA"), ses_jobB: jobFor("jobB"), ses_jobZ: jobFor("jobZ") };
    // A owns jobA, B owns jobB; jobZ is in no topic
    const WITH_WORK = [
      topic("A", { title: "Fix the quote PDF", status: "inProgress", updatedAt: 3, work: [work("jobA")] }),
      topic("B", { title: "Brainstorm pricing", status: "open", updatedAt: 2, work: [work("jobB")] }),
    ];
    const openWithJobs = async (o: Over = {}) => {
      await open({ topics: WITH_WORK, ...o, messages: o.messages ?? chat().slice(0, 6) });
    };
    const cardJobs = () => qa('[data-testid="background-card"]').map((c) => c.getAttribute("data-job-id"));
    // `open` resets the store without jobs: put them in after, as the sidebar's job list would
    const putJobs = async (jobs: Record<string, unknown>) => {
      await act(async () => useStore.getState().setJobs(Object.values(jobs) as never));
      await h!.flush();
    };

    it("with no topic selected every job card of the chat shows, as before", async () => {
      await openWithJobs();
      await putJobs(JOBS);
      expect(cardJobs().sort()).toEqual(["jobA", "jobB", "jobZ"]);
    });

    it("a selected topic shows only the cards of its own jobs; leaving the selection brings them all back", async () => {
      await openWithJobs();
      await putJobs(JOBS);
      await pick("A");
      await h!.flush();
      expect(cardJobs()).toEqual(["jobA"]);
      await pick("B");
      await h!.flush();
      expect(cardJobs()).toEqual(["jobB"]);
      await leave();
      expect(cardJobs().sort()).toEqual(["jobA", "jobB", "jobZ"]);
    });

    it("a job that belongs to no topic is hidden while a topic is selected, like a message in no topic", async () => {
      await openWithJobs();
      await putJobs({ ses_jobZ: jobFor("jobZ") });
      expect(cardJobs()).toEqual(["jobZ"]);
      await pick("A");
      await h!.flush();
      expect(cardJobs()).toEqual([]);
    });

    it("a topic's job is recognised by the session it runs in as well as by its id", async () => {
      await openWithJobs({ topics: [topic("A", { title: "Fix the quote PDF", status: "inProgress", work: [work("ses_jobA", { sessionId: "ses_jobA" })] }), topic("B", { status: "open" })] });
      await putJobs({ ses_jobA: jobFor("jobA"), ses_jobB: jobFor("jobB") });
      await pick("A");
      await h!.flush();
      expect(cardJobs()).toEqual(["jobA"]);
    });

    it("a chat that is itself the topic keeps all its cards", async () => {
      await openWithJobs({ memberOver: { sessionTopic: "A", messages: {}, cards: {} } });
      await putJobs(JOBS);
      await pick("A");
      await h!.flush();
      expect(cardJobs().sort()).toEqual(["jobA", "jobB", "jobZ"]);
    });
  });

  describe("a task started from the selected topic keeps a card at every step", () => {
    const DEV = { slug: "dev", name: "Dev", description: "Writes code", isolation: "worktree" as const, model: null, color: null, builtIn: true };
    const REQUEST = "@dev fix the quote";
    // The box lists the job before ANY topic names it (its link to a topic lags the job list), and a dispatch answer carrying its id comes later.
    const NEW_JOB = backgroundJob(SID, { id: "jobNew", name: "job new", childSessionID: "ses_jobNew", createdAt: T0 - 1000, request: REQUEST, origin: "agent" });
    const cards = () => qa('[data-testid="background-card"]').map((c) => `${c.getAttribute("data-kind")}:${c.getAttribute("data-job-id")}`);
    let answer: (v: { jobId: string }) => void = () => {};
    const openForDispatch = async () => {
      resetPackageAgentsForTest();
      await open({ api: { agentsList: () => Promise.resolve([DEV]), agentsDispatch: () => new Promise((r) => (answer = r)) } });
    };
    const selectTopic = async (id: string) => {
      await pick(id);
      await h!.flush();
    };
    const putJobs = async (jobs: unknown[]) => {
      await act(async () => useStore.getState().setJobs(jobs as never));
      await h!.flush();
    };

    it("topic A selected: the starting card, then the job listed before any topic names it, then the dispatch answer — a card shows at every step", async () => {
      await openForDispatch();
      await selectTopic("A");
      await send(REQUEST);
      expect(cards()).toEqual(["starting:"]);
      await putJobs([NEW_JOB]);
      expect(cards()).toEqual(["starting:"]);
      await act(async () => answer({ jobId: "jobNew" }));
      await h!.flush();
      expect(cards()).toEqual(["running:jobNew"]);
    });

    it("the same job is hidden once another topic is selected", async () => {
      await openForDispatch();
      await selectTopic("A");
      await send(REQUEST);
      await putJobs([NEW_JOB]);
      await act(async () => answer({ jobId: "jobNew" }));
      await h!.flush();
      await selectTopic("B");
      expect(cards()).toEqual([]);
      await leave(); // no topic selected: every card of the chat, as before
      expect(cards()).toEqual(["running:jobNew"]);
    });

    it("with no topic selected nothing changes: the job shows as soon as the store lists it", async () => {
      await openForDispatch();
      await send(REQUEST);
      await putJobs([NEW_JOB]);
      await act(async () => answer({ jobId: "jobNew" }));
      await h!.flush();
      expect(cards()).toEqual(["running:jobNew"]);
    });
  });

  describe("an Older topic picked in All topics", () => {
    const OLD = topic("X", { title: "Old pricing thread", status: "done", doneKind: "done", older: true });
    it("focuses that topic in the chat: its messages, its header, a chip, and the reply target", async () => {
      await open({
        messages: [...chat(), user("u9", "what did we decide about pricing?", T0 - 3000), assistant("a9", "u9", T0 - 2900)],
        memberOver: { messages: { u1: "A", u3: "B", u9: "X" } },
        threadOver: { olderCount: 1 },
        api: { topicsList: () => Promise.resolve({ supported: true, topics: [OLD] }) },
      });
      // the panel is a sibling of the chat (the right slot): mount it over the same session
      const panel = mount(<AllTopicsPanel sessionId={SID} />);
      try {
        const fold = panel.container.querySelector<HTMLDetailsElement>('[data-testid="all-topics-older"]')!;
        await act(async () => {
          fold.open = true;
          fold.dispatchEvent(new Event("toggle"));
        });
        await panel.flush();
        await h!.flush();
        await act(async () => panel.container.querySelector<HTMLElement>('[data-testid="all-topics-row"][data-topic-id="X"]')!.click());
        await h!.flush();
        expect(rowIds()).toEqual(["u9", "a9"]);
        expect(q('[data-testid="topic-focus-line"]')!.textContent).toContain("Old pricing thread");
        expect(chipsEl().find((c) => c.getAttribute("data-topic-id") === "X")?.getAttribute("aria-pressed")).toBe("true");
        await send("one more thing");
        expect(api.calls.opencodePrompt.at(-1)![6]).toMatchObject({ topicId: "X" });
      } finally {
        panel.unmount();
      }
    });
  });

  describe("first use: an empty project chat", () => {
    const FIRST = '[data-testid="topics-first-use"]';
    it("says 'Tell Manta what you need in {project}' with the approved paragraph, instead of the Welcome line", async () => {
      await open({ messages: [], topics: [], memberOver: {} });
      expect(q(FIRST)!.querySelector("h2")!.textContent).toBe("Tell Manta what you need in Envie");
      expect(q(FIRST)!.querySelector("p")!.textContent).toBe(
        "Ask a question, or describe a piece of work. Work, plans and brainstorms become topics you can follow above the box; quick questions stay chat.",
      );
      expect(h!.text()).not.toContain("Welcome. Type a message below to start.");
      expect(q("textarea")).not.toBeNull(); // the composer stays where it was
      expect(qa('[data-testid="topic-status-bar"]')).toHaveLength(0);
    });
    it("goes away with the first message", async () => {
      await open({ messages: chat(), topics: [], memberOver: {} });
      expect(q(FIRST)).toBeNull();
    });
    it("a chat that is not the project chat keeps the Welcome line", async () => {
      await open({ messages: [], topics: [], threadOver: { isProjectChat: false } });
      expect(q(FIRST)).toBeNull();
      expect(h!.text()).toContain("Welcome. Type a message below to start.");
    });
    it("an old box (no topics channel) keeps the Welcome line", async () => {
      ({ api } = installMockApi({ opencodeMessages: () => Promise.resolve([]) }, { absent: ["topicsThread", "topicsMembership", "topicsMove", "topicsUndoMove", "topicsSeen", "topicsList", "onTopicsUpdated"] }));
      resetStore();
      h = mount(<ChatPanel {...PROPS} />);
      await h.flush();
      await h.flush();
      expect(q(FIRST)).toBeNull();
      expect(h.text()).toContain("Welcome. Type a message below to start.");
    });
    it("a box that answers 'not supported' keeps the Welcome line", async () => {
      await open({ messages: [], api: { topicsThread: () => Promise.resolve({ supported: false }), topicsMembership: () => Promise.resolve({ supported: false }) } });
      expect(q(FIRST)).toBeNull();
      expect(h!.text()).toContain("Welcome. Type a message below to start.");
    });
  });

  describe("degrade: the phase-1 chat, with nothing added", () => {
    const ADDED = '[data-testid="topic-status-bar"], [data-testid="all-topics-button"], [data-testid="topic-move-trigger"], [data-testid="topic-card"], [data-testid="topic-extras"], .manta-topic-row';
    it("{supported:false} → no status bar, no button, no ⋯, no cards", async () => {
      await open({ api: { topicsThread: () => Promise.resolve({ supported: false }), topicsMembership: () => Promise.resolve({ supported: false }) } });
      expect(qa(ADDED)).toHaveLength(0);
      expect(rowIds()).toHaveLength(7); // every message, the result card included, exactly as before
    });
    it("an older box (no topics channel at all) draws the very same chat", async () => {
      await open({ api: { topicsThread: () => Promise.resolve({ supported: false }), topicsMembership: () => Promise.resolve({ supported: false }) } });
      const unsupported = h!.html();
      h!.unmount();
      resetTopicsStore();
      ({ api } = installMockApi(
        { opencodeMessages: (_s: string, opts?: { view?: boolean }) => Promise.resolve(opts?.view ? viewed(chat()) : chat()) },
        { absent: ["topicsThread", "topicsMembership", "topicsMove", "topicsUndoMove", "topicsSeen", "topicsList", "onTopicsUpdated"] },
      ));
      resetStore();
      h = mount(<ChatPanel {...PROPS} />);
      await h.flush();
      await h.flush();
      expect(qa(ADDED)).toHaveLength(0);
      expect(h.html()).toBe(unsupported);
    });
    it("a chat that is not the project chat (isProjectChat false) draws no status bar or cards", async () => {
      await open({ threadOver: { isProjectChat: false } });
      expect(qa('[data-testid="topic-status-bar"], [data-testid="topic-card"]')).toHaveLength(0);
    });
  });

  describe("render counts", () => {
    const big = (n: number): OpencodeMessage[] => Array.from({ length: n }, (_, i) => (i % 2 === 0 ? user(`u${i}`, `question ${i}`, T0 + i) : assistant(`a${i}`, `u${i - 1}`, T0 + i)));
    it("typing in the composer re-renders no transcript row (500 messages, a focus selected)", async () => {
      const msgs = big(500);
      await open({ messages: msgs, memberOver: { messages: Object.fromEntries(msgs.filter((m) => m.info.role === "user").map((m) => [m.info.id, "A"])), cards: {} } });
      await pick("A");
      await h!.flush();
      expect(rowIds().length).toBeGreaterThan(0);
      const before = rowRenders.n;
      expect(before).toBeGreaterThan(0); // the counter is live
      const ta = q("textarea") as HTMLTextAreaElement;
      for (const text of ["h", "he", "hel", "hell", "hello"]) await act(async () => typeInto(ta, text));
      expect(rowRenders.n).toBe(before);
    });

    it("selecting a topic only changes the data: the rows that stay are not re-rendered", async () => {
      await open({ messages: [user("u1", "a", T0), assistant("a1", "u1", T0 + 1), user("u2", "b", T0 + 2), assistant("a2", "u2", T0 + 3)], memberOver: { messages: { u1: "A", u2: "B" }, cards: {}, promotions: {}, suggestions: {} } });
      expect(rowIds()).toEqual(["u1", "a1", "u2", "a2"]);
      const before = rowRenders.n;
      await pick("A");
      await h!.flush();
      expect(rowIds()).toEqual(["u1", "a1"]);
      expect(rowRenders.n).toBe(before);
    });
  });

  describe("Since you were here, and seen", () => {
    it("the divider sits before the first new message and names when", async () => {
      await open({ threadOver: { sinceYouWereHere: { at: T0 - 5500, firstMessageId: "u3" } } });
      const div = q('[data-testid="since-divider"]')!;
      expect(div.textContent).toMatch(/^Since you were here · /);
      const row = div.closest(".manta-topic-row")!;
      expect(row.querySelector("[data-message-id]")!.getAttribute("data-message-id")).toBe("u3");
    });
    it("no divider when nothing is new, and none while a topic is focused", async () => {
      await open();
      expect(q('[data-testid="since-divider"]')).toBeNull();
      h!.unmount();
      resetTopicsStore();
      await open({ threadOver: { sinceYouWereHere: { at: T0 - 5500, firstMessageId: "u3" } } });
      await pick("B");
      await h!.flush();
      expect(q('[data-testid="since-divider"]')).toBeNull();
    });
    it("leaving the project chat reports the newest message it showed", async () => {
      await open();
      h!.rerender(<ChatPanel {...PROPS} isActive={false} />);
      await h!.flush();
      expect(api.calls.topicsSeen.at(-1)![0]).toMatchObject({ sessionId: SID, at: T0 });
    });
  });
});
