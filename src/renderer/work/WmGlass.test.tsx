// @vitest-environment jsdom
//
// The glass's markup (approved mockup B2): seven hidden layers per edge, a page's scroller with the top glass beside it, and the heights the page's padding follows. jsdom has no layout, so the box
// heights are handed to getBoundingClientRect, and the observer is the one the test drives; the pixels are scripts/visual/wm-chrome-electron.cjs.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { mount, type Harness } from "../testHarness";
import { WmGlass, WmMeasured, WmScroll } from "./WmGlass";

let observers: Array<{ cb: () => void; target: Element | null; disconnected: boolean }> = [];
const realRO = globalThis.ResizeObserver;
class FakeRO {
  entry: (typeof observers)[number] = { cb: () => {}, target: null, disconnected: false };
  constructor(cb: () => void) {
    this.entry.cb = cb;
    observers.push(this.entry);
  }
  observe(el: Element) {
    this.entry.target = el;
  }
  unobserve() {}
  disconnect() {
    this.entry.disconnected = true;
  }
}

describe("the glass layers", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
    globalThis.ResizeObserver = realRO;
    observers = [];
    vi.restoreAllMocks();
  });
  const height = (el: Element, px: number) => vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ height: px } as DOMRect);

  it.each(["top", "bottom"] as const)("%s: one hidden stack of seven layers (six blurs and the tint), no text", (edge) => {
    h = mount(<WmGlass edge={edge} />);
    const glass = h.container.querySelector(".wm-glass")!;
    expect(glass.getAttribute("data-edge")).toBe(edge);
    expect(glass.getAttribute("aria-hidden")).toBe("true");
    expect(glass.querySelectorAll(":scope > .wm-gl")).toHaveLength(7);
    expect(glass.textContent).toBe("");
  });

  it("a page's scroller is a .wm-scroll with the top glass right after it, in the page's own box", () => {
    h = mount(
      <div className="wm-screen">
        <WmScroll data-testid="s">
          <p>content</p>
        </WmScroll>
      </div>,
    );
    const screen = h.container.querySelector(".wm-screen")!;
    expect([...screen.children].map((e) => e.className)).toEqual(["wm-scroll", "wm-glass"]);
    expect(screen.querySelector(".wm-scroll")!.getAttribute("data-testid")).toBe("s");
    expect(screen.querySelector(".wm-scroll p")!.textContent).toBe("content");
    expect(screen.querySelector(".wm-glass")!.getAttribute("data-edge")).toBe("top");
  });

  it("a page's own bar (the .wm-top before the scroller) gives the page its height as --wm-top-h, and the page follows the bar as it wraps", () => {
    globalThis.ResizeObserver = FakeRO as unknown as typeof ResizeObserver;
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { height: this.classList.contains("wm-top") ? 52 : 0 } as DOMRect;
    });
    h = mount(
      <div className="wm-screen">
        <div className="wm-top">bar</div>
        <WmScroll />
      </div>,
    );
    const screen = h.container.querySelector<HTMLElement>(".wm-screen")!;
    expect(screen.style.getPropertyValue("--wm-top-h")).toBe("52px");
    spy.mockImplementation(function (this: HTMLElement) {
      return { height: this.classList.contains("wm-top") ? 96 : 0 } as DOMRect;
    });
    act(() => observers.find((o) => o.target?.classList.contains("wm-top"))!.cb());
    expect(screen.style.getPropertyValue("--wm-top-h")).toBe("96px");
    h.unmount();
    h = null;
    expect(observers.every((o) => o.disconnected)).toBe(true);
  });

  it("a page with no bar of its own (a project's: the bar is App's) sets nothing", () => {
    globalThis.ResizeObserver = FakeRO as unknown as typeof ResizeObserver;
    h = mount(
      <div className="wm-screen">
        <WmScroll />
      </div>,
    );
    expect(h.container.querySelector<HTMLElement>(".wm-screen")!.style.getPropertyValue("--wm-top-h")).toBe("");
    expect(observers).toHaveLength(0);
  });

  it("a conversation's dock gives the panel its height as --wm-dock-h, and follows it as the composer grows", () => {
    globalThis.ResizeObserver = FakeRO as unknown as typeof ResizeObserver;
    h = mount(
      <div className="manta-chat-panel">
        <WmMeasured property="--wm-dock-h" className="wm-chat-dock">
          <textarea />
        </WmMeasured>
      </div>,
    );
    const panel = h.container.querySelector<HTMLElement>(".manta-chat-panel")!;
    const dock = panel.querySelector(".wm-chat-dock")!;
    height(dock, 112);
    act(() => observers[0].cb());
    expect(panel.style.getPropertyValue("--wm-dock-h")).toBe("112px");
    height(dock, 180);
    act(() => observers[0].cb());
    expect(panel.style.getPropertyValue("--wm-dock-h")).toBe("180px");
    h.unmount();
    h = null;
    expect(observers[0].disconnected).toBe(true);
  });
});
