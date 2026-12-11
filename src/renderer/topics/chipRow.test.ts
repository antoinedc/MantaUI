import { describe, expect, it } from "vitest";
import {
  FADE,
  capFor,
  growsLeft,
  labelLeft,
  layoutSpans,
  leftGrowthScroll,
  leftGrowthTarget,
  nextIndex,
  pinnedCap,
  pinnedWideRoom,
  restWidth,
  revealDelta,
  scrollerRoom,
  undoTarget,
  wheelScrollX,
  widenProgress,
} from "./chipRow";

describe("widths", () => {
  it("rest caps: 260 normal, 220 waiting, 300 selected", () => {
    expect([capFor(false, false), capFor(false, true), capFor(true, false), capFor(true, true)]).toEqual([260, 220, 300, 300]);
  });

  it("a chip shows its whole title up to the cap and up to the room there is", () => {
    expect(restWidth(180, 260, 500)).toBe(180);
    expect(restWidth(400, 260, 500)).toBe(260);
    expect(restWidth(400, 260, 120)).toBe(120);
    expect(restWidth(400, Infinity, 350)).toBe(350);
  });

  it("pinned chips take at most half the row at rest, each ≤ ½ row ÷ n, never under 96 px", () => {
    expect(pinnedCap(680, 0)).toBe(0);
    expect(pinnedCap(680, 1)).toBe(340);
    expect(pinnedCap(680, 2)).toBe(167); // (340 − 6) / 2
    expect(pinnedCap(200, 2)).toBe(96);
    expect(pinnedWideRoom(680)).toBe(510);
  });

  it("the scrolling part's room is what fits between the two fades", () => {
    expect(scrollerRoom(400)).toBe(400 - 3 - 2 * FADE);
    expect(scrollerRoom(40)).toBe(0);
  });
});

describe("which way a chip widens", () => {
  it("to the right while the whole chip stays left of the right fade, else to the left", () => {
    expect(growsLeft(100, 200, 400)).toBe(false);
    expect(growsLeft(100, 300, 400)).toBe(false); // exactly reaches the fade
    expect(growsLeft(100, 320, 400)).toBe(true);
  });

  it("a chip that grows left ends at the visible edge, but never left of the pointer, nor right of where it was", () => {
    expect(leftGrowthTarget(520, 400, 300)).toBe(400);
    expect(leftGrowthTarget(520, 400, 410)).toBe(426); // the pointer is inside the fade: stay under it
    expect(leftGrowthTarget(380, 400, 300)).toBe(380); // already left of the edge
  });

  it("while it widens left, the row scrolls so the right edge follows its path", () => {
    // right edge starts at 520 and should end at 400; at half progress it should be at 460, but the box says 480
    expect(leftGrowthScroll(480, 520, 400, 0.5)).toBe(20);
    expect(leftGrowthScroll(520, 520, 400, 0)).toBe(0);
    expect(leftGrowthScroll(400, 520, 400, 1)).toBe(0);
    expect(leftGrowthScroll(400, 520, 400, 7)).toBe(0); // progress is clamped
  });

  it("progress of the widening, clamped", () => {
    expect(widenProgress(100, 100, 300)).toBe(0);
    expect(widenProgress(200, 100, 300)).toBe(0.5);
    expect(widenProgress(500, 100, 300)).toBe(1);
    expect(widenProgress(100, 100, 100)).toBe(0);
  });
});

describe("keeping a chip in view", () => {
  const row = { left: 0, right: 400 };
  it("no scroll when the chip is clear of both fades", () => {
    expect(revealDelta({ left: 30, right: 200 }, row, FADE)).toBe(0);
  });
  it("scrolls left so a chip under the left fade ends at the fade", () => {
    expect(revealDelta({ left: 10, right: 150 }, row, FADE)).toBe(-14);
  });
  it("scrolls right so a chip under the right fade ends at the fade", () => {
    expect(revealDelta({ left: 300, right: 420 }, row, FADE)).toBe(44);
  });
  it("counts the width the chip will have, so the scroll can start with the widening", () => {
    expect(revealDelta({ left: 200, right: 260 }, row, FADE, 300)).toBe(124);
  });
  it("a chip wider than the space between the fades is lined up on its left edge", () => {
    expect(revealDelta({ left: 100, right: 500 }, row, FADE)).toBe(76);
  });
  it("ignores a shift under a pixel", () => {
    expect(revealDelta({ left: 23.5, right: 150 }, row, FADE)).toBe(0);
  });
});

describe("keyboard", () => {
  it("arrows move between chips and wrap; Home and End go to the ends", () => {
    expect(nextIndex(0, 4, "ArrowRight")).toBe(1);
    expect(nextIndex(3, 4, "ArrowRight")).toBe(0);
    expect(nextIndex(0, 4, "ArrowLeft")).toBe(3);
    expect(nextIndex(2, 4, "ArrowLeft")).toBe(1);
    expect(nextIndex(2, 4, "Home")).toBe(0);
    expect(nextIndex(1, 4, "End")).toBe(3);
  });
  it("any other key, an unknown chip or an empty row is left alone", () => {
    expect(nextIndex(1, 4, "Enter")).toBeNull();
    expect(nextIndex(1, 4, "ArrowDown")).toBeNull();
    expect(nextIndex(-1, 4, "ArrowRight")).toBeNull();
    expect(nextIndex(0, 0, "ArrowRight")).toBeNull();
  });
});

describe("wheel and label", () => {
  it("the larger axis wins; lines are 16 px and pages the row's width", () => {
    expect(wheelScrollX({ deltaX: 0, deltaY: 40, deltaMode: 0 }, 300)).toBe(40);
    expect(wheelScrollX({ deltaX: -30, deltaY: 5, deltaMode: 0 }, 300)).toBe(-30);
    expect(wheelScrollX({ deltaX: 0, deltaY: 3, deltaMode: 1 }, 300)).toBe(48);
    expect(wheelScrollX({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 300)).toBe(300);
  });
  it("the title label lines up with the chip and stays inside the window", () => {
    expect(labelLeft(100, 200, 1000)).toBe(100);
    expect(labelLeft(2, 200, 1000)).toBe(8);
    expect(labelLeft(900, 200, 1000)).toBe(792);
  });
});

describe("scroll back when the pointer leaves the row (undoTarget)", () => {
  // scroller 500 wide: the window between the fades is [scrollLeft + 24, scrollLeft + 476]
  const CW = 500;

  it("a kept chip right of the window: the row goes back only as far as keeps it clear of the right fade", () => {
    // chip 600..800 (200 wide): its right edge must end at scrollLeft + 476, so scrollLeft ≥ 324 — not the 0 the visit started at
    expect(undoTarget(0, CW, [{ start: 600, width: 200 }], false)).toBe(324);
  });

  it("a kept chip left of the window: the row stops where the chip is clear of the left fade", () => {
    // chip 100..200: its left edge must end at scrollLeft + 24, so scrollLeft ≤ 76 — not the 400 the visit started at
    expect(undoTarget(400, CW, [{ start: 100, width: 100 }], false)).toBe(76);
  });

  it("a kept chip already clear of both fades: the row goes all the way back to where the visit started", () => {
    expect(undoTarget(100, CW, [{ start: 200, width: 100 }], false)).toBe(100);
    expect(undoTarget(250, CW, [], false)).toBe(250);
  });

  it("after a wheel or swipe there is nothing to undo", () => {
    expect(undoTarget(0, CW, [{ start: 600, width: 200 }], true)).toBeNull();
  });

  it("with two kept chips that cannot both be clear, the last one named (the keyboard focus) wins", () => {
    const selected = { start: 100, width: 100 };
    const focused = { start: 900, width: 100 };
    expect(undoTarget(0, CW, [selected, focused], false)).toBe(900 + 100 + 24 - CW);
  });

  it("a chip wider than the window is lined up on its left edge; the row never goes before its start", () => {
    expect(undoTarget(0, CW, [{ start: 600, width: 600 }], false)).toBe(576);
    expect(undoTarget(0, CW, [{ start: 3, width: 100 }], false)).toBe(0);
  });
});

describe("layoutSpans", () => {
  it("places chips from the scroller's start padding, one gap apart", () => {
    expect(layoutSpans([260, 260, 75])).toEqual([
      { start: 3, width: 260 },
      { start: 269, width: 260 },
      { start: 535, width: 75 },
    ]);
    expect(layoutSpans([])).toEqual([]);
  });
});
