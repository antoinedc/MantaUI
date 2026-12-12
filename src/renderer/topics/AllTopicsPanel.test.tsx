// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { AllTopicsPanel, TOPICS_NARROW_PX } from "./AllTopicsPanel";
import { getTopicsEntry, readTopics, resetTopicsStore } from "./topicsStore";
import { membership, thread, topic } from "./fixtures";
import { waitingWords, whenLabel } from "./model";
import { nowMs } from "../clock";
import { resetExplorerStore, setRightPanel, shownRightPanel } from "../explorer/explorerStore";

describe("AllTopicsPanel", () => {
  let h: Harness | null = null;
  beforeEach(() => {
    resetTopicsStore();
    resetExplorerStore();
    localStorage.clear();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetTopicsStore();
    resetExplorerStore();
  });
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const rows = () => [...h!.container.querySelectorAll<HTMLElement>('[data-testid="all-topics-row"]')];

  const topics = [
    topic("w", { title: "Map filters", status: "waiting", waiting: { kind: "question", text: "Which provider?" } }),
    topic("r", { title: "Fix the quote PDF", status: "inProgress" }),
    topic("o", { title: "Brainstorm pricing", status: "open" }),
    topic("d", { title: "Menu reader", status: "done", doneKind: "done", doneAt: 5 }),
  ];

  async function open(over: Record<string, unknown> = {}, threadOver = {}) {
    installMockApi({ topicsThread: () => Promise.resolve(thread(topics, threadOver)), topicsMembership: () => Promise.resolve(membership()), ...over });
    resetStore();
    await readTopics("ses_chat");
    h = mount(<AllTopicsPanel sessionId="ses_chat" />);
  }

  it("sections: Waiting on you, In progress (open ones included), Done", async () => {
    await open();
    expect([...h!.container.querySelectorAll("h3")].map((x) => x.textContent)).toEqual(["Waiting on you 1", "In progress 2", "Done 1"]);
    expect(rows().map((r) => r.getAttribute("data-topic-id"))).toEqual(["w", "r", "o", "d"]);
    expect(rows()[0].textContent).toContain("Waiting on you · Which provider?");
  });

  it("a waiting topic without words from the box reads words for its kind, never a bare 'Waiting on you'", async () => {
    await open({ topicsThread: () => Promise.resolve(thread([topic("bare", { title: "Bare one", status: "waiting", updatedAt: 9, waiting: { kind: "tracker" } })])) });
    const sub = rows()[0].querySelector(".s")!.textContent;
    expect(sub).toBe(`Waiting on you · ${waitingWords({ kind: "tracker" })}`);
    expect(sub!.length).toBeGreaterThan("Waiting on you · ".length);
  });

  it("an open topic's line says when it last moved", async () => {
    await open({ topicsThread: () => Promise.resolve(thread([topic("o2", { title: "Open two", status: "open", updatedAt: 1_700_000_000_000 })])) });
    expect(rows()[0].querySelector(".s")!.textContent).toContain(whenLabel(1_700_000_000_000, nowMs()));
  });

  it("has no filter, sort, pin or mark-done controls: its only buttons are Close, the rows and the Older fold", async () => {
    await open({}, { olderCount: 3 });
    const buttons = [...h!.container.querySelectorAll("button")].map((b) => b.getAttribute("data-testid") ?? b.getAttribute("aria-label") ?? b.textContent);
    expect(buttons).toEqual(["Close", "all-topics-row", "all-topics-row", "all-topics-row", "all-topics-row"]);
    expect(h!.container.querySelectorAll("select, input")).toHaveLength(0);
  });

  it("a row press focuses that topic (and a wide window keeps the panel open)", async () => {
    await open();
    setRightPanel("ses_chat", "topics");
    const w = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: TOPICS_NARROW_PX + 200, configurable: true });
    await act(async () => rows()[1].click());
    expect(getTopicsEntry("ses_chat").focus).toBe("r");
    expect(shownRightPanel("ses_chat")).toBe("topics");
    Object.defineProperty(window, "innerWidth", { value: w, configurable: true });
  });

  it("on a narrow window a row press also closes the panel so the chat is visible", async () => {
    await open();
    setRightPanel("ses_chat", "topics");
    Object.defineProperty(window, "innerWidth", { value: TOPICS_NARROW_PX - 100, configurable: true });
    await act(async () => rows()[0].click());
    expect(getTopicsEntry("ses_chat").focus).toBe("w");
    expect(shownRightPanel("ses_chat")).toBe("none");
  });

  it("Older loads on demand — only when the fold is opened — and each older topic is a row", async () => {
    const list = vi.fn(() => Promise.resolve({ supported: true, topics: [topic("x", { title: "Old thing", status: "done", older: true })] }));
    await open({ topicsList: list }, { olderCount: 1 });
    expect(list).not.toHaveBeenCalled();
    const d = q('[data-testid="all-topics-older"]') as HTMLDetailsElement;
    await act(async () => {
      d.open = true;
      d.dispatchEvent(new Event("toggle"));
    });
    await h!.flush();
    expect(list).toHaveBeenCalledWith({ sessionId: "ses_chat", include: "older" });
    expect(rows().map((r) => r.getAttribute("data-topic-id"))).toContain("x");
  });

  it("an Older list that can't be loaded says so", async () => {
    await open({ topicsList: () => Promise.reject(new Error("offline")) }, { olderCount: 1 });
    const d = q('[data-testid="all-topics-older"]') as HTMLDetailsElement;
    await act(async () => {
      d.open = true;
      d.dispatchEvent(new Event("toggle"));
    });
    await h!.flush();
    expect(q('[data-testid="all-topics-older"] [role="alert"]')!.textContent).toBe("Couldn't load the older topics.");
  });

  it("no Older fold when there is nothing older", async () => {
    await open();
    expect(q('[data-testid="all-topics-older"]')).toBeNull();
  });

  it("Close gives the slot back", async () => {
    await open();
    setRightPanel("ses_chat", "topics");
    await act(async () => q('button[aria-label="Close"]')!.click());
    expect(shownRightPanel("ses_chat")).toBe("none");
  });
});

describe("the right slot has one owner (topics join Explorer / Artifacts / task)", () => {
  beforeEach(() => {
    resetExplorerStore();
    localStorage.clear();
  });
  it("opening All topics closes the Explorer and Artifacts; opening either closes it", () => {
    setRightPanel("s", "explorer");
    setRightPanel("s", "topics");
    expect(shownRightPanel("s")).toBe("topics");
    setRightPanel("s", "artifacts");
    expect(shownRightPanel("s")).toBe("artifacts");
    setRightPanel("s", "topics");
    expect(shownRightPanel("s")).toBe("topics");
    setRightPanel("s", "explorer");
    expect(shownRightPanel("s")).toBe("explorer");
    setRightPanel("s", "topics");
    setRightPanel("s", "none");
    expect(shownRightPanel("s")).toBe("none");
  });
  it("is per session", () => {
    setRightPanel("a", "topics");
    expect(shownRightPanel("b")).toBe("none");
  });
});
