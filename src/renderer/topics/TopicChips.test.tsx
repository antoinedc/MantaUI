// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { mount, type Harness } from "../testHarness";
import { TopicChips } from "./TopicChips";
import { thread, topic } from "./fixtures";

const chips = (h: Harness) => [...h.container.querySelectorAll<HTMLButtonElement>('[data-testid="topic-chip"]')];
const ids = (h: Harness) => chips(h).map((c) => c.getAttribute("data-topic-id"));
const widths = (h: Harness) => chips(h).map((c) => c.style.width);
const noop = () => {};
const key = (el: Element, k: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));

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
  // jsdom has no layout, so the scroll calls a row makes are stubbed
  beforeEach(() => {
    Element.prototype.scrollTo = vi.fn() as never;
  });

  it("draws a toggle per active topic in status order; the accessible name is the full title", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    expect(ids(h)).toEqual(["wait", "run", "open"]);
    expect(chips(h).map((c) => c.textContent)).toEqual(["?App Store release for 2.4", "Fix the quote PDF", "Brainstorm pricing"]);
    // the full title is in the DOM (the ellipsis is CSS only), so it is the name
    expect(chips(h)[0].querySelector(".l")?.textContent).toBe("App Store release for 2.4");
    expect(chips(h).every((c) => c.getAttribute("aria-pressed") === "false")).toBe(true);
    expect(chips(h).map((c) => c.getAttribute("data-status"))).toEqual(["waiting", "inProgress", "open"]);
  });

  it("the row is a toolbar named Topics", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    const row = h.container.querySelector('[data-testid="topic-chips"]')!;
    expect(row.getAttribute("role")).toBe("toolbar");
    expect(row.getAttribute("aria-label")).toBe("Topics");
  });

  it("the dots are the sidebar's: pulsing blue in progress, attention red waiting, plain open", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    const dot = (i: number) => chips(h!)[i].querySelector('[data-testid="session-dot"]')?.getAttribute("data-status");
    expect([dot(0), dot(1), dot(2)]).toEqual(["att", "run", "default"]);
  });

  it("every active topic has a chip: no cap and no +N", () => {
    const many = Array.from({ length: 9 }, (_, i) => topic(`t${i}`, { status: "inProgress", updatedAt: 10 - i }));
    h = mount(<TopicChips thread={thread(many)} selectedId={null} onSelect={noop} />);
    expect(chips(h)).toHaveLength(9);
    expect(h.container.querySelector('[data-testid="topic-chip-more"]')).toBeNull();
    expect(h.container.textContent).not.toMatch(/\+\d/);
  });

  it("nothing at all with no active topic", () => {
    h = mount(<TopicChips thread={thread([topic("d", { status: "done" })])} selectedId={null} onSelect={noop} />);
    expect(h.container.querySelector('[data-testid="topic-chips"]')).toBeNull();
  });

  it("up to two waiting chips are pinned at the start; a third one leads the scrolling part", () => {
    const w = (n: number) => Array.from({ length: n }, (_, i) => topic(`w${i}`, { status: "waiting", updatedAt: 50 - i }));
    const others = [topic("r", { status: "inProgress" }), topic("o", { status: "open" })];
    const inPinned = (hh: Harness) => [...hh.container.querySelectorAll<HTMLElement>(".manta-topic-pinned [data-topic-id]")].map((c) => c.dataset.topicId);
    const inScroller = (hh: Harness) => [...hh.container.querySelectorAll<HTMLElement>(".manta-topic-scroller [data-topic-id]")].map((c) => c.dataset.topicId);

    h = mount(<TopicChips thread={thread(others)} selectedId={null} onSelect={noop} />);
    expect(h.container.querySelector(".manta-topic-pinned")).toBeNull();
    h.unmount();
    h = mount(<TopicChips thread={thread([...w(1), ...others])} selectedId={null} onSelect={noop} />);
    expect([inPinned(h), inScroller(h)]).toEqual([["w0"], ["r", "o"]]);
    h.unmount();
    h = mount(<TopicChips thread={thread([...w(3), ...others])} selectedId={null} onSelect={noop} />);
    expect([inPinned(h), inScroller(h)]).toEqual([["w0", "w1"], ["w2", "r", "o"]]);
  });

  it("pressing a chip selects it; pressing the selected one again clears the selection", () => {
    const onSelect = vi.fn();
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={onSelect} />);
    act(() => chips(h!)[1].click());
    expect(onSelect).toHaveBeenLastCalledWith("run");
    h.rerender(<TopicChips thread={thread(ts)} selectedId="run" onSelect={onSelect} />);
    act(() => chips(h!)[1].click());
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it("the selected chip is pressed, reads 'Replying in <title>' with a ×, and the order does not change", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId="open" onSelect={noop} />);
    expect(ids(h)).toEqual(["wait", "run", "open"]);
    const sel = chips(h)[2];
    expect(sel.getAttribute("aria-pressed")).toBe("true");
    expect(sel.textContent).toContain("Replying in");
    expect(sel.querySelector(".x")).not.toBeNull();
    expect(chips(h)[0].textContent).not.toContain("Replying in");
  });

  it("a selected Older topic keeps its chip, at the end of the scrolling part", () => {
    const old = topic("old", { title: "Old thing", status: "done", older: true });
    h = mount(<TopicChips thread={thread(ts)} older={[old]} selectedId="old" onSelect={noop} />);
    expect(ids(h)).toEqual(["wait", "run", "open", "old"]);
  });

  it("Esc leaves the focus; with nothing selected Esc is left alone", () => {
    const onSelect = vi.fn();
    h = mount(<TopicChips thread={thread(ts)} selectedId="run" onSelect={onSelect} />);
    act(() => key(chips(h!)[1], "Escape"));
    expect(onSelect).toHaveBeenCalledWith(null);
    onSelect.mockClear();
    h.rerender(<TopicChips thread={thread(ts)} selectedId={null} onSelect={onSelect} />);
    act(() => key(chips(h!)[1], "Escape"));
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("TopicChips keyboard: one tab stop, arrows, Home and End", () => {
  let h: Harness | null = null;
  const abc = [
    topic("a", { title: "Alpha", status: "inProgress", updatedAt: 3 }),
    topic("b", { title: "Bravo", status: "inProgress", updatedAt: 2 }),
    topic("c", { title: "Charlie", status: "open", updatedAt: 1 }),
  ];
  const stops = (hh: Harness) => chips(hh).filter((c) => c.tabIndex === 0).map((c) => c.dataset.topicId);
  beforeEach(() => {
    Element.prototype.scrollTo = vi.fn() as never;
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  it("exactly one chip is in the tab order: the first, or the selected one; the scrolling part is not a stop of its own", () => {
    h = mount(<TopicChips thread={thread(abc)} selectedId={null} onSelect={noop} />);
    expect(stops(h)).toEqual(["a"]);
    expect(chips(h).filter((c) => c.tabIndex === -1)).toHaveLength(2);
    expect(h.container.querySelector<HTMLElement>(".manta-topic-scroller")!.getAttribute("tabindex")).toBe("-1");
    h.rerender(<TopicChips thread={thread(abc)} selectedId="c" onSelect={noop} />);
    expect(stops(h)).toEqual(["c"]);
  });

  it("→ and ← move between chips and wrap; Home and End go to the ends; the focused chip becomes the tab stop", () => {
    h = mount(<TopicChips thread={thread(abc)} selectedId={null} onSelect={noop} />);
    const at = () => (document.activeElement as HTMLElement).dataset.topicId;
    act(() => chips(h!)[0].focus());
    act(() => key(document.activeElement!, "ArrowRight"));
    expect(at()).toBe("b");
    expect(stops(h)).toEqual(["b"]);
    act(() => key(document.activeElement!, "ArrowRight"));
    act(() => key(document.activeElement!, "ArrowRight"));
    expect(at()).toBe("a"); // wrapped
    act(() => key(document.activeElement!, "ArrowLeft"));
    expect(at()).toBe("c"); // wrapped the other way
    act(() => key(document.activeElement!, "Home"));
    expect(at()).toBe("a");
    act(() => key(document.activeElement!, "End"));
    expect(at()).toBe("c");
  });

  it("handles only its own keys: any other key is not prevented", () => {
    h = mount(<TopicChips thread={thread(abc)} selectedId={null} onSelect={noop} />);
    act(() => chips(h!)[0].focus());
    const other = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
    act(() => void document.activeElement!.dispatchEvent(other));
    expect(other.defaultPrevented).toBe(false);
    const arrow = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    act(() => void document.activeElement!.dispatchEvent(arrow));
    expect(arrow.defaultPrevented).toBe(true);
  });

  it("pressing the focused chip keeps the focus on it", () => {
    const onSelect = vi.fn();
    h = mount(<TopicChips thread={thread(abc)} selectedId={null} onSelect={onSelect} />);
    act(() => chips(h!)[1].focus());
    act(() => chips(h!)[1].click());
    h.rerender(<TopicChips thread={thread(abc)} selectedId="b" onSelect={onSelect} />);
    expect(document.activeElement).toBe(chips(h)[1]);
  });
});

// ---- the behaviour that needs layout: jsdom has none, so a tiny one is modelled ----
// A chip's whole title is 7 px a letter + 40 px; the row is 680 wide, the scrolling part 500 (449 between the fades).
describe("TopicChips row behaviour (modelled layout)", () => {
  let h: Harness | null = null;
  let reduced = false;
  const SCROLLER_W = 500;
  const rects = new Map<Element, { left: number }>();
  const fullOf = (c: Element) => Math.round((c.querySelector(".l")!.textContent!.length * 7) + 40);
  const popover = new WeakSet<Element>();
  const restore: (() => void)[] = [];
  const stub = (obj: object, k: string, v: PropertyDescriptor | unknown, isDescriptor = false) => {
    const had = Object.getOwnPropertyDescriptor(obj, k);
    Object.defineProperty(obj, k, isDescriptor ? (v as PropertyDescriptor) : { configurable: true, writable: true, value: v });
    restore.push(() => void (had ? Object.defineProperty(obj, k, had) : Reflect.deleteProperty(obj, k)));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    reduced = false;
    rects.clear();
    stub(window, "matchMedia", (q: string) => ({ matches: reduced && q.includes("reduce"), addEventListener: noop, removeEventListener: noop }));
    stub(HTMLElement.prototype, "getBoundingClientRect", function (this: HTMLElement) {
      if (this.classList.contains("manta-topic-chip")) {
        const w = this.style.width === "max-content" || !this.style.width ? fullOf(this) : parseFloat(this.style.width);
        const left = rects.get(this)?.left ?? 0;
        return { left, right: left + w, width: w, top: 100, bottom: 128, height: 28, x: left, y: 100, toJSON: noop };
      }
      if (this.classList.contains("manta-topic-scroller")) return { left: 0, right: SCROLLER_W, width: SCROLLER_W, top: 90, bottom: 138, height: 48, x: 0, y: 90, toJSON: noop };
      return { left: 0, right: 100, width: 100, top: 0, bottom: 20, height: 20, x: 0, y: 0, toJSON: noop };
    });
    stub(
      HTMLElement.prototype,
      "clientWidth",
      {
        configurable: true,
        get(this: HTMLElement) {
          return this.classList.contains("manta-topic-scroller") ? SCROLLER_W : this.classList.contains("manta-topic-chips") ? 680 : 0;
        },
      },
      true,
    );
    stub(HTMLElement.prototype, "showPopover", function (this: HTMLElement) {
      popover.add(this);
    });
    stub(HTMLElement.prototype, "hidePopover", function (this: HTMLElement) {
      popover.delete(this);
    });
    const orig = HTMLElement.prototype.matches;
    HTMLElement.prototype.matches = function (this: HTMLElement, sel: string) {
      if (sel === ":popover-open") return popover.has(this);
      if (sel === ":focus-visible") return document.activeElement === this;
      return orig.call(this, sel);
    };
    restore.push(() => (HTMLElement.prototype.matches = orig));
    Element.prototype.scrollTo = vi.fn() as never;
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.useRealTimers();
    while (restore.length) restore.pop()!();
  });

  const LONG = "A very long topic title that cannot fit at its rest width";
  const ts = [
    topic("a", { title: LONG + " one", status: "inProgress", updatedAt: 3 }),
    topic("b", { title: LONG + " two", status: "inProgress", updatedAt: 2 }),
    topic("c", { title: "Short", status: "open", updatedAt: 1 }),
  ];
  const over = (c: Element) => act(() => void c.dispatchEvent(new Event("pointerover", { bubbles: true })));
  const leave = (h2: Harness) => act(() => void h2.container.querySelector('[data-testid="topic-chips"]')!.dispatchEvent(new Event("pointerleave")));
  const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

  it("measures every chip at rest: its whole title up to 260 px, then truncated; short ones stay short", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    expect(widths(h)).toEqual(["260px", "260px", `${40 + 5 * 7}px`]);
    expect(chips(h).map((c) => c.dataset.wide)).toEqual(["0", "0", "0"]);
  });

  it("a chip widens after the pointer rests on it for 120 ms; no other chip changes width", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    const before = widths(h);
    over(chips(h)[0]);
    wait(119);
    expect(widths(h)).toEqual(before); // a quick sweep widens nothing
    wait(1);
    // the whole title would be wider than what fits between the fades (449 px): it stops there
    expect(widths(h)).toEqual(["449px", before[1], before[2]]);
  });

  it("widened chips stay wide while the pointer moves on to the next chip; leaving the row eases all of them back after 250 ms", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    const rest = widths(h);
    over(chips(h)[0]);
    wait(120);
    over(chips(h)[1]);
    wait(120);
    expect(widths(h)).toEqual(["449px", "449px", rest[2]]); // the first did not shrink to make room
    leave(h);
    wait(249);
    expect(widths(h)).toEqual(["449px", "449px", rest[2]]);
    wait(1);
    expect(widths(h)).toEqual(rest);
    expect(chips(h).map((c) => c.dataset.wide)).toEqual(["0", "0", "0"]);
  });

  it("coming back within 250 ms cancels the narrowing", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    over(chips(h)[0]);
    wait(120);
    leave(h);
    wait(200);
    over(chips(h)[2]);
    wait(300);
    expect(widths(h)[0]).toBe("449px");
  });

  it("a chip that already shows its whole title does not change on hover", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    const before = widths(h);
    over(chips(h)[2]);
    wait(500);
    expect(widths(h)).toEqual(before);
  });

  it("a widened chip stays wide through a re-render (selecting must not make the row jump)", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    over(chips(h)[0]);
    wait(120);
    h.rerender(<TopicChips thread={thread(ts)} selectedId="b" onSelect={noop} />);
    expect(widths(h)[0]).toBe("449px");
    expect(chips(h)[1].getAttribute("aria-pressed")).toBe("true");
  });

  it("a touch pointer widens nothing", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    const before = widths(h);
    const e = new Event("pointerover", { bubbles: true });
    Object.defineProperty(e, "pointerType", { value: "touch" });
    act(() => void chips(h!)[0].dispatchEvent(e));
    wait(500);
    expect(widths(h)).toEqual(before);
  });

  it("the keyboard widens only the focused chip: the one left eases back", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    act(() => chips(h!)[0].focus());
    expect(widths(h)[0]).toBe("449px");
    act(() => key(document.activeElement!, "ArrowRight"));
    expect(widths(h).slice(0, 2)).toEqual(["260px", "449px"]);
  });

  it("the selected chip is brought into view, clear of the fade, with its × (after selecting, and when the window is resized)", () => {
    const scrollTo = vi.fn();
    Element.prototype.scrollTo = scrollTo as never;
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    // "c" sits half under the right fade
    rects.set(chips(h)[2], { left: 440 });
    h.rerender(<TopicChips thread={thread(ts)} selectedId="c" onSelect={noop} />);
    const sel = chips(h)[2];
    const w = parseFloat(sel.style.width);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    const arg = scrollTo.mock.calls[0][0] as { left: number; behavior: string };
    // the chip's right edge ends at the fade: 440 + w − dx = 500 − 24
    expect(arg.left).toBeCloseTo(440 + w - (SCROLLER_W - 24));
    expect(arg.behavior).toBe("smooth");
  });

  it("wheel: a vertical wheel over an overflowing row scrolls it sideways and not the chat; over a row that fits it is left alone", () => {
    h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
    const scroller = h.container.querySelector<HTMLElement>(".manta-topic-scroller")!;
    const wheel = () => {
      const e = new WheelEvent("wheel", { deltaY: 40, bubbles: true, cancelable: true });
      scroller.dispatchEvent(e);
      return e;
    };
    Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 700 });
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: SCROLLER_W });
    scroller.scrollLeft = 0;
    const e1 = wheel();
    expect(e1.defaultPrevented).toBe(true);
    expect(scroller.scrollLeft).toBe(40);
    Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 400 });
    const e2 = wheel();
    expect(e2.defaultPrevented).toBe(false);
    expect(scroller.scrollLeft).toBe(40);
  });

  describe("leaving the row: the scroll back never hides the selected or the focused chip", () => {
    // chips: a 3..263, b 269..529 (449 wide when widened), c 535..610; the scroller is 500 wide
    const scrollerOf = (hh: Harness) => hh.container.querySelector<HTMLElement>(".manta-topic-scroller")!;
    const enter = (hh: Harness) => act(() => void hh.container.querySelector('[data-testid="topic-chips"]')!.dispatchEvent(new Event("pointerenter")));
    const lastScrollTo = (fn: ReturnType<typeof vi.fn>) => (fn.mock.calls.at(-1)?.[0] as { left: number } | undefined)?.left;
    let scrollTo: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      scrollTo = vi.fn();
      Element.prototype.scrollTo = scrollTo as never;
    });

    it("a selected chip that was brought into view stays clear of the right fade: the row goes back only as far as that", () => {
      h = mount(<TopicChips thread={thread(ts)} selectedId="c" onSelect={noop} />);
      const sc = scrollerOf(h);
      sc.scrollLeft = 0;
      enter(h);
      sc.scrollLeft = 300; // the row scrolled during the visit (a reveal, or a chip widening to the left)
      scrollTo.mockClear();
      leave(h);
      wait(250);
      // c ends at 610: clear of the fade means scrollLeft ≥ 610 + 24 − 500 = 134 — never the 0 the visit started at
      expect(lastScrollTo(scrollTo)).toBe(134);
    });

    it("with nothing selected or focused the whole scroll of the visit is undone", () => {
      h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
      const sc = scrollerOf(h);
      sc.scrollLeft = 0;
      enter(h);
      sc.scrollLeft = 300;
      scrollTo.mockClear();
      leave(h);
      wait(250);
      expect(lastScrollTo(scrollTo)).toBe(0);
    });

    it("a chip with keyboard focus that stays widened is kept clear too", () => {
      h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
      const sc = scrollerOf(h);
      act(() => chips(h!)[1].focus()); // b widens to 449: 269..718
      sc.scrollLeft = 0;
      enter(h);
      sc.scrollLeft = 400;
      scrollTo.mockClear();
      leave(h);
      wait(250);
      expect(chips(h)[1].dataset.wide).toBe("1");
      // b's right edge must end at the fade: 269 + 449 + 24 − 500 = 242
      expect(lastScrollTo(scrollTo)).toBe(242);
    });

    it("after a wheel the founder's own scroll position stays", () => {
      h = mount(<TopicChips thread={thread(ts)} selectedId="c" onSelect={noop} />);
      const sc = scrollerOf(h);
      Object.defineProperty(sc, "scrollWidth", { configurable: true, value: 700 });
      sc.scrollLeft = 0;
      enter(h);
      act(() => void sc.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true, cancelable: true })));
      scrollTo.mockClear();
      leave(h);
      wait(250);
      expect(scrollTo).not.toHaveBeenCalled();
    });
  });

  describe("reduced motion", () => {
    beforeEach(() => {
      reduced = true;
    });
    const label = (hh: Harness) => hh.container.querySelector<HTMLElement>(".manta-topic-chip-label")!;

    it("no chip changes width on hover or focus; the whole title shows in a label above the chip after 300 ms", () => {
      h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
      const before = widths(h);
      over(chips(h)[0]);
      wait(299);
      expect(popover.has(label(h))).toBe(false);
      wait(1);
      expect(popover.has(label(h))).toBe(true);
      expect(label(h).textContent).toBe(LONG + " one");
      expect(label(h).getAttribute("aria-hidden")).toBe("true");
      expect(widths(h)).toEqual(before);
      // moving to the next chip while a label shows: at once
      over(chips(h)[1]);
      wait(0);
      expect(label(h).textContent).toBe(LONG + " two");
      // leaving the row takes it away
      leave(h);
      expect(popover.has(label(h))).toBe(false);
      act(() => chips(h!)[0].focus());
      expect(popover.has(label(h))).toBe(true);
      expect(widths(h)).toEqual(before);
    });

    it("a chip that shows its whole title gets no label", () => {
      h = mount(<TopicChips thread={thread(ts)} selectedId={null} onSelect={noop} />);
      over(chips(h)[2]);
      wait(300);
      expect(popover.has(label(h))).toBe(false);
    });
  });
});

describe("TopicChips focusgroup", () => {
  let h: Harness | null = null;
  const abc = [
    topic("a", { title: "Alpha", status: "inProgress", updatedAt: 3 }),
    topic("b", { title: "Bravo", status: "inProgress", updatedAt: 2 }),
  ];
  const row = (hh: Harness) => hh.container.querySelector('[data-testid="topic-chips"]')!;
  beforeEach(() => {
    Element.prototype.scrollTo = vi.fn() as never;
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    Reflect.deleteProperty(HTMLElement.prototype, "focusGroup");
  });

  it("the row always carries focusgroup=\"toolbar wrap\"", () => {
    h = mount(<TopicChips thread={thread(abc)} selectedId={null} onSelect={noop} />);
    expect(row(h).getAttribute("focusgroup")).toBe("toolbar wrap");
  });

  it("without native focusgroup the arrow keys and the roving tab stop are done here", () => {
    h = mount(<TopicChips thread={thread(abc)} selectedId={null} onSelect={noop} />);
    act(() => chips(h!)[0].focus());
    const arrow = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    act(() => void document.activeElement!.dispatchEvent(arrow));
    expect(arrow.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(chips(h)[1]);
    expect(chips(h).map((c) => c.tabIndex)).toEqual([-1, 0]);
  });

  it("with native focusgroup the browser owns the keys and the tab stop: no second system runs", () => {
    Object.defineProperty(HTMLElement.prototype, "focusGroup", { configurable: true, value: "" });
    h = mount(<TopicChips thread={thread(abc)} selectedId={null} onSelect={noop} />);
    expect(row(h).getAttribute("focusgroup")).toBe("toolbar wrap");
    expect(chips(h).every((c) => !c.hasAttribute("tabindex"))).toBe(true);
    act(() => chips(h!)[0].focus());
    const arrow = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    act(() => void document.activeElement!.dispatchEvent(arrow));
    expect(arrow.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(chips(h)[0]);
  });
});
