// @vitest-environment jsdom
//
// A long message the user sent shows its first four lines with "Show more" (docs: the iPhone's UserPromptClamp rule).
// jsdom lays nothing out, so the harness states the layout: every line of a message is one 20px line.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "react";
import { mount, type Harness } from "./testHarness";
import { MessageRow } from "./MessageRow";
import { FoldScrollContext, type FoldScroll } from "./FoldedMessage";
import { flashMessageRow } from "./messageFlash";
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

  // Opening a row while the list is still scrolling to it makes the list abandon the jump.
  it("waits for the transcript to arrive before opening", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    const step = () => act(() => void frames.shift()?.(0));
    h = mount(<div className="manta-transcript">{row(user("u1", lines(9)))}</div>);
    layOut();
    const scroller = h.container.querySelector<HTMLElement>(".manta-transcript")!;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0, 400));
    act(() => void flashMessageRow("u1", h!.container, "line 8"));
    for (let i = 1; i <= 10; i++) {
      scroller.scrollTop = i * 50;
      step();
    }
    expect(toggle()!.textContent).toBe("Show more");
    for (let i = 0; i < 10; i++) step();
    expect(toggle()!.textContent).toBe("Show less");
  });

  it("leaves it folded when the hit is in the first four lines", () => {
    h = mount(row(user("u1", lines(9))));
    layOut();
    act(() => void flashMessageRow("u1", h!.container, "line 2"));
    expect(toggle()!.textContent).toBe("Show more");
  });

  it("unfolds when keyboard focus lands on a link in the folded part", () => {
    h = mount(row(user("u1", `${lines(8)}\nhttps://example.com/x`)));
    const link = h.container.querySelector("a")!;
    vi.spyOn(link, "getBoundingClientRect").mockReturnValue(rect(8 * LINE, 9 * LINE));
    vi.spyOn(clip()!, "getBoundingClientRect").mockReturnValue(rect(0, 4 * LINE));
    act(() => link.focus());
    expect(toggle()!.textContent).toBe("Show less");
  });
});

describe("scrolling around the fold", () => {
  function setup(following: boolean) {
    const scroller = document.createElement("div");
    Object.defineProperties(scroller, { scrollHeight: { value: 2000 }, clientHeight: { value: 400 } });
    scroller.scrollTop = 1000;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(100, 500));
    const scroll = { scrollerElRef: { current: scroller }, followingRef: { current: following }, onFollowingChange: vi.fn() };
    return { scroller, scroll };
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

  it("brings the top of the message back into view on Show less", () => {
    const { scroller, scroll } = setup(false);
    h = mount(row(user("u1", lines(30)), true, scroll));
    press();
    const root = clip()!.parentElement!;
    vi.spyOn(root, "getBoundingClientRect").mockReturnValue(rect(-200, -100));
    press();
    // 300px above the top edge of the view (100), plus the 12px of air left above it
    expect(scroller.scrollTop).toBe(1000 - 312);
    expect(scroll.onFollowingChange).toHaveBeenLastCalledWith(false);
  });

  it("does not move when the top is already in view", () => {
    const { scroller, scroll } = setup(false);
    h = mount(row(user("u1", lines(30)), true, scroll));
    press();
    vi.spyOn(clip()!.parentElement!, "getBoundingClientRect").mockReturnValue(rect(200, 300));
    press();
    expect(scroller.scrollTop).toBe(1000);
  });
});
