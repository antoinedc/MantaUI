// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { mount, type Harness } from "../testHarness";
import { TopicChips } from "./TopicChips";
import { thread, topic } from "./fixtures";

const chips = (h: Harness) => [...h.container.querySelectorAll<HTMLButtonElement>('[data-testid="topic-chip"]')];

describe("TopicChips", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const ts = [
    topic("open", { title: "Brainstorm pricing", status: "open", updatedAt: 3 }),
    topic("run", { title: "Fix the quote PDF", status: "inProgress", updatedAt: 2 }),
    topic("wait", { title: "App Store release for 2.4", status: "waiting", updatedAt: 1 }),
  ];

  it("draws a toggle per active topic in status order; the accessible name is the full title", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={() => {}} onOpenAll={() => {}} />);
    expect(chips(h).map((c) => c.getAttribute("data-topic-id"))).toEqual(["wait", "run", "open"]);
    expect(chips(h).map((c) => c.textContent)).toEqual(["?App Store release for 2.4", "Fix the quote PDF", "Brainstorm pricing"]);
    // the full title is in the DOM (the ellipsis is CSS only), so it is the name
    expect(chips(h)[0].querySelector(".l")?.textContent).toBe("App Store release for 2.4");
    expect(chips(h).every((c) => c.getAttribute("aria-pressed") === "false")).toBe(true);
    expect(chips(h).map((c) => c.getAttribute("data-status"))).toEqual(["waiting", "inProgress", "open"]);
  });

  it("the dots are the sidebar's: pulsing blue in progress, attention red waiting, plain open", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={() => {}} onOpenAll={() => {}} />);
    const dot = (i: number) => chips(h!)[i].querySelector('[data-testid="session-dot"]')?.getAttribute("data-status");
    expect([dot(0), dot(1), dot(2)]).toEqual(["att", "run", "default"]);
  });

  it("four chips at most, then +N that opens All topics", () => {
    const many = Array.from({ length: 6 }, (_, i) => topic(`t${i}`, { status: "inProgress", updatedAt: 10 - i }));
    const open = vi.fn();
    h = mount(<TopicChips thread={thread(many)} selectedId={null} onSelect={() => {}} onOpenAll={open} />);
    expect(chips(h)).toHaveLength(4);
    const more = h.container.querySelector<HTMLButtonElement>('[data-testid="topic-chip-more"]')!;
    expect(more.textContent).toBe("+2");
    expect(more.getAttribute("aria-label")).toBe("2 more topics — open All topics");
    act(() => more.click());
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("no +N with four or fewer; nothing at all with no active topic", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={() => {}} onOpenAll={() => {}} />);
    expect(h.container.querySelector('[data-testid="topic-chip-more"]')).toBeNull();
    h.unmount();
    h = mount(<TopicChips thread={thread([topic("d", { status: "done" })])} selectedId={null} onSelect={() => {}} onOpenAll={() => {}} />);
    expect(h.container.querySelector('[data-testid="topic-chips"]')).toBeNull();
  });

  it("pressing a chip selects it; pressing the selected one again clears the selection", () => {
    const onSelect = vi.fn();
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={onSelect} onOpenAll={() => {}} />);
    act(() => chips(h!)[1].click());
    expect(onSelect).toHaveBeenLastCalledWith("run");
    h.rerender(<TopicChips thread={thread(ts)} selectedId="run" onSelect={onSelect} onOpenAll={() => {}} />);
    act(() => chips(h!)[1].click());
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it("the selected chip is pressed, reads 'Replying in <title>' with a ×, and the order does not change", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId="open" onSelect={() => {}} onOpenAll={() => {}} />);
    expect(chips(h).map((c) => c.getAttribute("data-topic-id"))).toEqual(["wait", "run", "open"]);
    const sel = chips(h)[2];
    expect(sel.getAttribute("aria-pressed")).toBe("true");
    expect(sel.textContent).toContain("Replying in");
    expect(sel.querySelector(".x")).not.toBeNull();
    expect(chips(h)[0].textContent).not.toContain("Replying in");
  });

  it("Esc leaves the focus; with nothing selected Esc is left alone", () => {
    const onSelect = vi.fn();
    h = mount(<TopicChips thread={thread(ts)} selectedId="run" onSelect={onSelect} onOpenAll={() => {}} />);
    act(() => {
      chips(h!)[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onSelect).toHaveBeenCalledWith(null);
    onSelect.mockClear();
    h.rerender(<TopicChips thread={thread(ts)} selectedId={null} onSelect={onSelect} onOpenAll={() => {}} />);
    act(() => {
      chips(h!)[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("chips are plain buttons in the tab order (no roving tabindex of our own)", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={() => {}} onOpenAll={() => {}} />);
    for (const c of chips(h)) {
      expect(c.tagName).toBe("BUTTON");
      expect(c.getAttribute("tabindex")).toBeNull();
    }
  });
});
