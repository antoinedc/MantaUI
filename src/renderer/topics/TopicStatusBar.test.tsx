// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { mount, type Harness } from "../testHarness";
import { TopicStatusBar } from "./TopicStatusBar";
import { thread, topic, work } from "./fixtures";
import { installPopoverShim } from "./statusBarTestUtil";
import { waitingWords, whenLabel } from "./model";
import { nowMs } from "../clock";

let anchorPositioning = true;
const installShim = () => installPopoverShim(() => anchorPositioning);

const noop = () => {};
const key = (el: Element, k: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));

let h: Harness | null = null;
let restore: () => void;
beforeEach(() => {
  anchorPositioning = true;
  restore = installShim();
});
afterEach(() => {
  h?.unmount();
  h = null;
  restore();
});

describe("TopicStatusBar (B · By status)", () => {
  const ts = [
    topic("open1", { title: "Brainstorm pricing", status: "open", updatedAt: 5 }),
    topic("open2", { title: "Landing page copy", status: "open", updatedAt: 6 }),
    topic("run", { title: "Fix the quote PDF", status: "inProgress", updatedAt: 2, work: [work("w", { agent: "Dev", startedAt: null })] }),
    topic("wait", { title: "App Store release for 2.4", status: "waiting", updatedAt: 1, waiting: { kind: "question", text: "Ship it on Friday or wait for the review?" } }),
    topic("done", { title: "Finished one", status: "done" }),
  ];
  const mountBar = (topics = ts, selectedId: string | null = null, onSelect: (id: string | null) => void = noop, older?: ReturnType<typeof topic>[]) => {
    h = mount(<TopicStatusBar thread={thread(topics)} older={older} selectedId={selectedId} onSelect={onSelect} />);
  };
  const buttons = () => [...h!.container.querySelectorAll<HTMLButtonElement>('[data-testid="topic-status-button"]')];
  const button = (group: string) => buttons().find((b) => b.dataset.group === group)!;
  const popover = () => h!.container.querySelector<HTMLElement>('[data-testid="topic-status-popover"]');
  const rows = () => [...h!.container.querySelectorAll<HTMLButtonElement>('[data-testid="topic-status-row"]')];
  const press = (el: Element) => act(() => (el as HTMLElement).click());

  it("replaces the chip row with three status buttons whose names carry the counts, waiting first; done topics are not counted", () => {
    mountBar();
    expect(buttons().map((b) => b.textContent)).toEqual(["1 waiting on you", "1 in progress", "2 open"]);
    expect(h!.container.querySelector('[data-testid="topic-chips"]')).toBeNull();
    expect(h!.container.querySelectorAll('[data-testid="topic-chip"]')).toHaveLength(0);
  });

  it("the bar is a toolbar with a name; the dots are the sidebar's (red waiting, blue in progress, plain open)", () => {
    mountBar();
    const bar = h!.container.querySelector('[data-testid="topic-status-bar"]')!;
    expect(bar.getAttribute("role")).toBe("toolbar");
    expect(bar.getAttribute("aria-label")).toBe("Topics by status");
    const dots = buttons().map((b) => b.querySelector('[data-testid="session-dot"]')?.getAttribute("data-status"));
    expect(dots).toEqual(["att", "run", "default"]);
  });

  it("a group with no topic has no button; with no active topic and no selection nothing is drawn", () => {
    mountBar([topic("a", { status: "inProgress" }), topic("b", { status: "open" })]);
    expect(buttons().map((b) => b.dataset.group)).toEqual(["inProgress", "open"]);
    h!.unmount();
    mountBar([topic("d", { status: "done" })]);
    expect(h!.container.querySelector('[data-testid="topic-status-bar"]')).toBeNull();
  });

  it.each([
    ["waiting", "Waiting on you", ["wait"]],
    ["inProgress", "In progress", ["run"]],
    ["open", "Open", ["open2", "open1"]],
  ])("the %s button opens that group's list, titles in full, newest first", (group, heading, ids) => {
    mountBar();
    expect(button(group).getAttribute("aria-expanded")).toBe("false");
    expect(popover()).toBeNull();
    press(button(group));
    expect(popover()!.hasAttribute("popover")).toBe(true);
    expect(popover()!.getAttribute("aria-label")).toBe(heading);
    expect(h!.container.querySelector('[data-testid="topic-status-list"]')!.getAttribute("aria-labelledby")).toBe(popover()!.querySelector("h3")!.id);
    expect(rows().map((r) => r.dataset.topicId)).toEqual(ids);
    expect(rows().map((r) => r.querySelector(".t1")!.textContent)).toEqual(ids.map((id) => ts.find((t) => t.id === id)!.title));
    expect(button(group).getAttribute("aria-expanded")).toBe("true");
    expect(button(group).getAttribute("aria-controls")).toBe(popover()!.id);
  });

  it("choosing a topic focuses it and closes the list", () => {
    const onSelect = vi.fn();
    mountBar(ts, null, onSelect);
    press(button("inProgress"));
    press(rows()[0]);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("run");
    expect(popover()).toBeNull();
    expect(button("inProgress").getAttribute("aria-expanded")).toBe("false");
  });

  it("a waiting topic is written out: the box's own words; Answer focuses it too", () => {
    const onSelect = vi.fn();
    mountBar(ts, null, onSelect);
    press(button("waiting"));
    expect(rows()[0].querySelector(".s")!.textContent).toBe("Waiting on you · Ship it on Friday or wait for the review?");
    const answer = h!.container.querySelector<HTMLButtonElement>('[data-testid="topic-status-answer"]')!;
    expect(answer.getAttribute("aria-label")).toBe("Answer: App Store release for 2.4");
    press(answer);
    expect(onSelect).toHaveBeenCalledWith("wait");
    expect(popover()).toBeNull();
  });

  it("without the box's words the line comes from the kind of item, never a bare 'Waiting on you'", () => {
    const waiting = (id: string, w: NonNullable<ReturnType<typeof topic>["waiting"]>, at: number) => topic(id, { title: id, status: "waiting", updatedAt: at, waiting: w });
    const list = [
      waiting("q", { kind: "question" }, 6),
      waiting("p", { kind: "permission" }, 5),
      waiting("fd", { kind: "failed", decision: true }, 4),
      waiting("f", { kind: "failed" }, 3),
      waiting("t", { kind: "tracker" }, 2),
      waiting("a", { kind: "ask" }, 1),
      topic("bare", { title: "bare", status: "waiting", updatedAt: 0, waiting: null }),
    ];
    mountBar(list);
    press(button("waiting"));
    const lines = rows().map((r) => r.querySelector(".s")!.textContent);
    expect(lines).toEqual(list.map((t) => `Waiting on you · ${waitingWords(t.waiting)}`));
    for (const line of lines) expect(line!.length).toBeGreaterThan("Waiting on you · ".length);
    expect(new Set(lines.slice(0, 6)).size).toBe(5); // the two `failed` rows read the same; each other kind has its own words
  });

  it("Answer is offered on exactly the rows that ask something: question, permission, ask, and a failed task holding a decision", () => {
    const waiting = (id: string, w: NonNullable<ReturnType<typeof topic>["waiting"]>, at: number) => topic(id, { title: id, status: "waiting", updatedAt: at, waiting: w });
    mountBar([
      waiting("question", { kind: "question", text: "Which one?" }, 7),
      waiting("permission", { kind: "permission", text: "May I?" }, 6),
      waiting("ask", { kind: "ask", text: "A finding" }, 5),
      waiting("failed+decision", { kind: "failed", text: "needs a call", decision: true }, 4),
      waiting("failed", { kind: "failed", text: "stopped" }, 3),
      waiting("tracker", { kind: "tracker", text: "in Needs you" }, 2),
      waiting("none", { kind: "failed", text: "x" }, 1),
    ]);
    press(button("waiting"));
    const withAnswer = [...h!.container.querySelectorAll<HTMLElement>('[data-testid="topic-status-answer"]')].map((a) => a.dataset.topicId);
    expect(withAnswer).toEqual(["question", "permission", "ask", "failed+decision"]);
    // every row is still one press to its topic
    expect(rows()).toHaveLength(7);
  });

  it("an in-progress row says who is working; an open row says nothing runs; neither has Answer", () => {
    mountBar();
    press(button("inProgress"));
    expect(rows()[0].querySelector(".s")!.textContent).toBe("Dev · Working");
    expect(h!.container.querySelector('[data-testid="topic-status-answer"]')).toBeNull();
    h!.unmount();
    mountBar();
    press(button("open"));
    expect(rows()[0].querySelector(".s")!.textContent).toBe(`Open · nothing running · ${whenLabel(ts.find((t) => t.id === "open2")!.updatedAt, nowMs())}`);
  });

  it("the topic in focus is marked in its list", () => {
    mountBar(ts, "open1");
    press(button("open"));
    expect(rows().map((r) => r.getAttribute("aria-current"))).toEqual([null, "true"]);
  });

  describe("the selected topic keeps today's 'Replying in … ×' chip", () => {
    it("reads 'Replying in <title>', is pressed, and pressing it goes back to the whole chat; the groups still count it", () => {
      const onSelect = vi.fn();
      mountBar(ts, "run", onSelect);
      const chip = h!.container.querySelector<HTMLButtonElement>('[data-testid="topic-chip"]')!;
      expect(chip.getAttribute("aria-pressed")).toBe("true");
      expect(chip.textContent).toBe("Replying inFix the quote PDF");
      expect(chip.querySelector(".x")).not.toBeNull();
      expect(buttons().map((b) => b.textContent)).toEqual(["1 waiting on you", "1 in progress", "2 open"]);
      press(chip);
      expect(onSelect).toHaveBeenCalledWith(null);
    });

    it("a selected Older or finished topic still has its chip, and no group counts it", () => {
      const old = topic("old", { title: "Old thing", status: "done", older: true });
      mountBar(ts, "old", noop, [old]);
      expect(h!.container.querySelector('[data-testid="topic-chip"]')!.textContent).toContain("Old thing");
      expect(buttons().map((b) => b.textContent)).toEqual(["1 waiting on you", "1 in progress", "2 open"]);
      h!.unmount();
      mountBar([topic("d", { title: "Just finished", status: "done" })], "d");
      expect(buttons()).toHaveLength(0);
      expect(h!.container.querySelector('[data-testid="topic-chip"]')!.textContent).toContain("Just finished");
    });
  });
});

describe("TopicStatusBar keyboard", () => {
  const ts = [
    topic("w", { title: "Waits", status: "waiting", waiting: { kind: "question" }, updatedAt: 9 }),
    topic("a", { title: "Alpha", status: "inProgress", updatedAt: 3 }),
    topic("b", { title: "Bravo", status: "inProgress", updatedAt: 2 }),
    topic("c", { title: "Charlie", status: "open", updatedAt: 1 }),
  ];
  const mountBar = (selectedId: string | null = null, onSelect: (id: string | null) => void = noop) => {
    h = mount(<TopicStatusBar thread={thread(ts)} selectedId={selectedId} onSelect={onSelect} />);
  };
  const buttons = () => [...h!.container.querySelectorAll<HTMLButtonElement>("button[data-roving]")];
  const rows = () => [...h!.container.querySelectorAll<HTMLButtonElement>("button[data-row]")];

  it("one tab stop: the first button, or the one last focused", () => {
    mountBar();
    expect(buttons().map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    act(() => buttons()[2].focus());
    expect(buttons().map((b) => b.tabIndex)).toEqual([-1, -1, 0]);
  });

  it("← → move between the buttons and wrap; Home and End go to the ends", () => {
    mountBar();
    act(() => buttons()[0].focus());
    act(() => key(buttons()[0], "ArrowRight"));
    expect(document.activeElement).toBe(buttons()[1]);
    act(() => key(buttons()[1], "End"));
    expect(document.activeElement).toBe(buttons()[2]);
    act(() => key(buttons()[2], "ArrowRight"));
    expect(document.activeElement).toBe(buttons()[0]);
    act(() => key(buttons()[0], "ArrowLeft"));
    expect(document.activeElement).toBe(buttons()[2]);
    act(() => key(buttons()[2], "Home"));
    expect(document.activeElement).toBe(buttons()[0]);
  });

  it("the selected chip is part of the row: → reaches it", () => {
    mountBar("a");
    expect(buttons()).toHaveLength(4);
    act(() => key(buttons()[2], "ArrowRight"));
    expect(document.activeElement).toBe(buttons()[3]);
    expect(buttons()[3].dataset.testid).toBe("topic-chip");
  });

  it("↓ on a button opens its list and moves into it; ↑ ↓ Home End move between topics; Enter chooses one", () => {
    const onSelect = vi.fn();
    mountBar(null, onSelect);
    act(() => buttons()[1].focus());
    act(() => key(buttons()[1], "ArrowDown"));
    expect(h!.container.querySelector('[data-testid="topic-status-popover"]')!.getAttribute("aria-label")).toBe("In progress");
    expect(rows().map((r) => r.dataset.topicId)).toEqual(["a", "b"]);
    expect(document.activeElement).toBe(rows()[0]);
    act(() => key(rows()[0], "ArrowDown"));
    expect(document.activeElement).toBe(rows()[1]);
    act(() => key(rows()[1], "ArrowDown"));
    expect(document.activeElement).toBe(rows()[0]);
    act(() => key(rows()[0], "ArrowUp"));
    expect(document.activeElement).toBe(rows()[1]);
    act(() => key(rows()[1], "Home"));
    expect(document.activeElement).toBe(rows()[0]);
    // a native <button>: Enter is its click
    act(() => rows()[1].click());
    expect(onSelect).toHaveBeenCalledWith("b");
  });

  it("closing the list (Esc, light dismiss) puts the focus back on its button", () => {
    mountBar();
    act(() => buttons()[0].focus());
    act(() => key(buttons()[0], "ArrowDown"));
    const pop = h!.container.querySelector<HTMLElement>('[data-testid="topic-status-popover"]')!;
    expect(h!.container.contains(document.activeElement)).toBe(true);
    act(() => pop.hidePopover());
    expect(h!.container.querySelector('[data-testid="topic-status-popover"]')).toBeNull();
    expect(document.activeElement).toBe(buttons()[0]);
    expect(buttons()[0].getAttribute("aria-expanded")).toBe("false");
  });

  it("a press on the open group's own button closes it (light dismiss has already closed it: the click must not reopen it)", () => {
    mountBar();
    const first = () => h!.container.querySelector<HTMLButtonElement>('button[data-group="inProgress"]')!;
    act(() => first().click());
    expect(h!.container.querySelector('[data-testid="topic-status-popover"]')).not.toBeNull();
    // the pointer goes down (the popover is still open), the browser light-dismisses it, then the click arrives
    act(() => void first().dispatchEvent(new Event("pointerdown", { bubbles: true })));
    act(() => h!.container.querySelector<HTMLElement>('[data-testid="topic-status-popover"]')!.hidePopover());
    act(() => first().click());
    expect(h!.container.querySelector('[data-testid="topic-status-popover"]')).toBeNull();
  });

  it("another group's button switches the list", () => {
    mountBar();
    act(() => buttons()[1].click());
    act(() => buttons()[2].click());
    expect(h!.container.querySelector('[data-testid="topic-status-popover"]')!.getAttribute("aria-label")).toBe("Open");
  });

  it("Esc on a button leaves the focus when a topic is selected; with nothing selected Esc is left alone", () => {
    const onSelect = vi.fn();
    mountBar("a", onSelect);
    act(() => key(buttons()[0], "Escape"));
    expect(onSelect).toHaveBeenCalledWith(null);
    onSelect.mockClear();
    h!.unmount();
    mountBar(null, onSelect);
    act(() => key(buttons()[0], "Escape"));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("where the browser has no anchor positioning the list is placed from its button's rectangle", () => {
    anchorPositioning = false;
    mountBar();
    act(() => buttons()[0].click());
    const pop = h!.container.querySelector<HTMLElement>('[data-testid="topic-status-popover"]')!;
    expect(pop.style.top).toMatch(/px$/);
    expect(pop.style.left).toMatch(/px$/);
  });

  it("with anchor positioning the browser places it: no inline placement", () => {
    mountBar();
    act(() => buttons()[0].click());
    const pop = h!.container.querySelector<HTMLElement>('[data-testid="topic-status-popover"]')!;
    expect(pop.style.top).toBe("");
  });

  it("a group that empties while its list is open closes it", () => {
    mountBar();
    act(() => buttons()[0].click());
    h!.rerender(<TopicStatusBar thread={thread(ts.filter((t) => t.id !== "w"))} selectedId={null} onSelect={noop} />);
    expect(h!.container.querySelector('[data-testid="topic-status-popover"]')).toBeNull();
    expect(h!.container.querySelector('button[data-group="waiting"]')).toBeNull();
  });
});
