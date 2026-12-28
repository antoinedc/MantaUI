// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdPlace } from "./holdPlace";

describe("holdPlace (the reader's place through a Load earlier)", () => {
  let scroller: HTMLElement;
  let added = 0; // height of the rows now above the held one
  const rect = (top: number) => ({ top, bottom: top + 40 }) as DOMRect;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("CSS", { escape: (s: string) => s });
    added = 0;
    scroller = document.createElement("div");
    scroller.innerHTML = '<div data-message-id="above"></div><div data-message-id="read"></div>';
    scroller.getBoundingClientRect = () => rect(100);
    const [above, read] = [...scroller.children] as HTMLElement[];
    above.getBoundingClientRect = () => rect(20 + added - scroller.scrollTop);
    read.getBoundingClientRect = () => rect(130 + added - scroller.scrollTop);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("puts the first row on screen back where it was, also when it moves again as rows are measured", () => {
    const held = holdPlace(scroller)!;
    added = 480;
    held.keep();
    vi.advanceTimersByTime(20);
    expect(scroller.scrollTop).toBe(480);
    added = 699;
    vi.advanceTimersByTime(20);
    expect(scroller.scrollTop).toBe(699);
  });

  it("leaves the reader where they went once they scroll", () => {
    const held = holdPlace(scroller)!;
    scroller.dispatchEvent(new Event("wheel"));
    added = 480;
    held.keep();
    vi.advanceTimersByTime(600);
    expect(scroller.scrollTop).toBe(0);
  });
});
