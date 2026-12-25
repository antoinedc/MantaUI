// @vitest-environment jsdom
//
// A long message the user sent shows its first four lines with "Show more" (docs: the iPhone's UserPromptClamp rule).
// jsdom lays nothing out, so the harness states the layout: every line of a message is one 20px line.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "react";
import { mount, type Harness } from "./testHarness";
import { MessageRow } from "./MessageRow";
import { FoldScrollContext, type FoldScroll } from "./FoldedMessage";
import { FLASH_MS, flashMessageRow } from "./messageFlash";
import type { VirtuosoHandle } from "react-virtuoso";
import { resetGroupExpansion } from "./toolGroupExpansion";
import type { OpencodeMessage } from "../shared/types";

const LINE = 20;
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

function user(id: string, text: string, extra: Array<Record<string, unknown>> = []): OpencodeMessage {
  return { info: { id, sessionID: "s1", role: "user", time: { created: 1 } }, parts: [{ id: `${id}-p`, messageID: id, type: "text", text }, ...extra] } as unknown as OpencodeMessage;
}

const row = (msg: OpencodeMessage, foldable = true, scroll: FoldScroll | null = null) => (
  <FoldScrollContext.Provider value={scroll}>
    <MessageRow msg={msg} foldable={foldable} showThinking={false} turnDurationMs={null} turnTokens={null} verbSeedId={null} truncation={null} commandInfo={null} />
  </FoldScrollContext.Provider>
);

let h: Harness | null = null;
const toggle = () => h!.container.querySelector<HTMLButtonElement>('[data-testid="sent-message-toggle"]');
const clip = () => h!.container.querySelector<HTMLElement>('[data-testid="sent-message-text"]');
const press = () => act(() => toggle()!.click());

beforeEach(() => {
  resetGroupExpansion();
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return (this.textContent ?? "").split("\n").length * LINE;
    },
  });
  const real = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
    const style = real(el, pseudo);
    Object.defineProperty(style, "lineHeight", { configurable: true, value: `${LINE}px` });
    return style;
  });
});

afterEach(() => {
  h?.unmount();
  h = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight;
  delete (Range.prototype as unknown as Record<string, unknown>).getBoundingClientRect;
});

describe("long messages the user sent", () => {
  it("is folded to four lines by default, and opens and closes", () => {
    h = mount(row(user("u1", lines(9))));
    expect(clip()!.style.maxHeight).toBe("4lh");
    expect(toggle()!.textContent).toBe("Show more");
    expect(toggle()!.getAttribute("aria-expanded")).toBe("false");
    press();
    expect(clip()!.style.maxHeight).toBe("");
    expect(toggle()!.textContent).toBe("Show less");
    expect(toggle()!.getAttribute("aria-expanded")).toBe("true");
    press();
    expect(clip()!.style.maxHeight).toBe("4lh");
  });

  it("keeps the whole text in the page while folded, so a copy takes all of it", () => {
    h = mount(row(user("u1", lines(9))));
    expect(clip()!.textContent).toBe(lines(9));
  });

  it.each([1, 4])("a message of %i lines has no toggle and is not cut", (n) => {
    h = mount(row(user("u1", lines(n))));
    expect(toggle()).toBeNull();
    expect(clip()!.style.maxHeight).toBe("");
  });

  it("five lines is long", () => {
    h = mount(row(user("u1", lines(5))));
    expect(toggle()!.textContent).toBe("Show more");
  });

  it("stays open after the row is recycled; another message stays folded", () => {
    h = mount(row(user("u1", lines(9))));
    press();
    h.unmount();
    h = mount(row(user("u1", lines(9))));
    expect(toggle()!.textContent).toBe("Show less");
    h.unmount();
    h = mount(row(user("u2", lines(9))));
    expect(toggle()!.textContent).toBe("Show more");
  });

  it("leaves attachments outside the fold", () => {
    h = mount(row(user("u1", lines(9), [{ id: "f", messageID: "u1", type: "file", filename: "shot.png", url: "file:///shot.png" }])));
    expect(h.container.textContent).toContain("shot.png");
    expect(clip()!.textContent).not.toContain("shot.png");
  });

  it("does not fold where the row is not a message the user sent in the conversation (a subagent's prompt)", () => {
    h = mount(row(user("u1", lines(9)), false));
    expect(clip()).toBeNull();
    expect(toggle()).toBeNull();
  });

  it("does not fold an agent answer", () => {
    const answer = { info: { id: "a1", sessionID: "s1", role: "assistant", time: { created: 1 } }, parts: [{ id: "a1-p", messageID: "a1", type: "text", text: lines(9) }] } as unknown as OpencodeMessage;
    h = mount(row(answer));
    expect(clip()).toBeNull();
  });
});

describe("jumping to a search hit", () => {
  // Line n of the text sits at (n-1)*LINE; the folded box ends after four lines.
  function layOut() {
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value(this: Range) {
        const at = (this.startContainer.textContent ?? "").slice(0, this.startOffset).split("\n").length - 1;
        return rect(at * LINE, (at + 1) * LINE);
      },
    });
    vi.spyOn(clip()!, "getBoundingClientRect").mockReturnValue(rect(0, 4 * LINE));
  }

  it("unfolds the message when the hit is in the folded part", () => {
    h = mount(row(user("u1", lines(9))));
    layOut();
    act(() => void flashMessageRow("u1", h!.container, "line 8"));
    expect(toggle()!.textContent).toBe("Show less");
  });

  /** A message inside the transcript's scroller, with the animation frames stepped by hand. */
  function inList() {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    const step = () => act(() => void frames.shift()?.(0));
    const arrive = () => {
      for (let i = 0; i < 20; i++) step();
    };
    h = mount(<div className="manta-transcript">{row(user("u1", lines(9)))}</div>);
    layOut();
    const scroller = h.container.querySelector<HTMLElement>(".manta-transcript")!;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0, 400));
    const jump = (opts = {}) => {
      let cancel = () => {};
      act(() => void (cancel = flashMessageRow("u1", h!.container, "line 8", opts)));
      return () => act(() => cancel());
    };
    return { scroller, step, arrive, jump };
  }

  // Opening a row while the list is still scrolling to it makes the list abandon the jump.
  it("waits for the transcript to arrive before opening", () => {
    const { scroller, step, arrive, jump } = inList();
    jump();
    for (let i = 1; i <= 10; i++) {
      scroller.scrollTop = i * 50;
      step();
    }
    expect(toggle()!.textContent).toBe("Show more");
    arrive();
    expect(toggle()!.textContent).toBe("Show less");
  });

  it("opens nothing once the flash is cancelled (a cleared or replaced search)", () => {
    const { arrive, jump } = inList();
    jump()();
    arrive();
    expect(toggle()!.textContent).toBe("Show more");
  });

  it.each([
    ["wheel", () => new WheelEvent("wheel", { bubbles: true })],
    ["touch", () => new Event("touchstart", { bubbles: true })],
    ["a press on the scrollbar", () => new Event("pointerdown", { bubbles: true })],
    ["a scroll key", () => new KeyboardEvent("keydown", { key: "PageUp", bubbles: true })],
  ])("opens nothing once the reader scrolls: %s", (_name, gesture) => {
    const { scroller, arrive, jump } = inList();
    jump();
    act(() => void scroller.dispatchEvent(gesture()));
    arrive();
    expect(toggle()!.textContent).toBe("Show more");
  });

  it("opens nothing when the reader scrolls before the row is there", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { scroller, arrive, jump } = inList();
    jump({ afterRender: true });
    act(() => void scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true })));
    act(() => void vi.advanceTimersByTime(100));
    arrive();
    expect(toggle()!.textContent).toBe("Show more");
  });

  it("still opens after the highlight has expired", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { arrive, jump } = inList();
    jump();
    act(() => void vi.advanceTimersByTime(FLASH_MS + 100));
    arrive();
    expect(toggle()!.textContent).toBe("Show less");
  });

  it("opens for the first match only", () => {
    h = mount(row(user("u1", lines(9))));
    layOut();
    // matches line 1 (in view) and nothing else does the opening
    act(() => void flashMessageRow("u1", h!.container, "line "));
    expect(toggle()!.textContent).toBe("Show more");
  });

  it("hands the highlight its ranges one by one, and takes the flash off again", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const painted: unknown[][] = [];
    vi.stubGlobal("Highlight", class {
      constructor(...ranges: unknown[]) {
        painted.push(ranges);
      }
    });
    vi.stubGlobal("CSS", { highlights: new Map() });
    h = mount(row(user("u1", lines(3))));
    act(() => void flashMessageRow("u1", h!.container, "line"));
    expect(painted[0]).toHaveLength(3);
    expect(painted[0].every((r) => r instanceof Range)).toBe(true);
    act(() => void vi.advanceTimersByTime(FLASH_MS));
    expect(h.container.querySelector(".manta-message-flash")).toBeNull();
  });

  it("leaves it folded when the hit is in the first four lines", () => {
    h = mount(row(user("u1", lines(9))));
    layOut();
    act(() => void flashMessageRow("u1", h!.container, "line 2"));
    expect(toggle()!.textContent).toBe("Show more");
  });

  it.each([
    [8, "Show less"],
    [1, "Show more"],
  ])("focus on a link on line %i of a folded message leaves the toggle at %s", (at, label) => {
    const text = Array.from({ length: 9 }, (_, i) => (i + 1 === at ? "https://example.com/x" : "text")).join("\n");
    h = mount(row(user("u1", text)));
    const link = h.container.querySelector("a")!;
    vi.spyOn(link, "getBoundingClientRect").mockReturnValue(rect((at - 1) * LINE, at * LINE));
    vi.spyOn(clip()!, "getBoundingClientRect").mockReturnValue(rect(0, 4 * LINE));
    act(() => link.focus());
    // at once: no frame or timer is waited for
    expect(toggle()!.textContent).toBe(label);
    expect(document.activeElement).toBe(link);
  });
});

describe("scrolling around the fold", () => {
  function setup(following: boolean) {
    const scroller = document.createElement("div");
    Object.defineProperties(scroller, { scrollHeight: { value: 2000 }, clientHeight: { value: 400 } });
    scroller.scrollTop = 1000;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(100, 500));
    const scrollToIndex = vi.fn();
    const scroll = { virtuosoRef: { current: { scrollToIndex } as unknown as VirtuosoHandle }, scrollerElRef: { current: scroller }, followingRef: { current: following }, onFollowingChange: vi.fn() };
    return { scroller, scroll, scrollToIndex };
  }

  /** The message as row 7 of the list, its top `top` px from the top of the page (the view starts at 100). */
  function mountRow(scroll: FoldScroll, top: number) {
    h = mount(<div data-index="7">{row(user("u1", lines(30)), true, scroll)}</div>);
    for (const el of [h.container.querySelector("[data-index]")!, h.container.querySelector("[data-message-id]")!]) {
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rect(top, top + 100));
    }
  }

  it("stops following the tail on Show more, so the message is read from its top", () => {
    const { scroll } = setup(true);
    h = mount(row(user("u1", lines(30)), true, scroll));
    press();
    expect(scroll.onFollowingChange).toHaveBeenCalledWith(false);
  });

  it("stops following the tail when a search hit opens a message", () => {
    const { scroll } = setup(true);
    h = mount(row(user("u1", lines(30)), true, scroll));
    act(() => void clip()!.dispatchEvent(new CustomEvent("manta-fold-reveal")));
    expect(toggle()!.textContent).toBe("Show less");
    expect(scroll.onFollowingChange).toHaveBeenCalledWith(false);
  });

  // Through the list itself: a position set by hand is "corrected" by the list when the row shrinks.
  it("asks the list to bring the top of the message back into view on Show less", () => {
    const { scroll, scrollToIndex } = setup(false);
    mountRow(scroll, -200);
    press();
    press();
    // 12px of air above the row
    expect(scrollToIndex).toHaveBeenCalledWith({ index: 7, align: "start", offset: -12 });
    expect(scroll.onFollowingChange).toHaveBeenLastCalledWith(false);
  });

  it("does not move when the top is already in view", () => {
    const { scroll, scrollToIndex } = setup(false);
    mountRow(scroll, 200);
    press();
    press();
    expect(scrollToIndex).not.toHaveBeenCalled();
  });

  it("on focus below the cut, shows the message's top at once and the link once the list has measured it", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    const { scroll, scrollToIndex } = setup(false);
    h = mount(<div data-index="7">{row(user("u1", `${lines(29)}\nhttps://example.com/x`), true, scroll)}</div>);
    const link = h.container.querySelector("a")!;
    vi.spyOn(link, "getBoundingClientRect").mockReturnValue(rect(900, 920));
    vi.spyOn(clip()!, "getBoundingClientRect").mockReturnValue(rect(0, 4 * LINE));
    act(() => link.focus());
    expect(scrollToIndex.mock.calls).toEqual([[{ index: 7, align: "start", offset: -12 }]]);
    act(() => void frames.shift()?.(0));
    act(() => void frames.shift()?.(0));
    // the link in the middle of the 400px view
    expect(scrollToIndex).toHaveBeenLastCalledWith({ index: 7, align: "start", offset: 700 });
  });
});
