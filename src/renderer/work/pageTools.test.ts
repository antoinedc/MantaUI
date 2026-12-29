import { describe, expect, it } from "vitest";
import { BOARDS_MAX, canvasFromFrame, PAGE_TOOLS, toolsMessage } from "./pageTools";

const good = { v: 1, boards: 3, narrow: false, full: false, zoom: true };

describe("canvasFromFrame", () => {
  it("takes exactly the frame's answer", () => {
    expect(canvasFromFrame({ canvas: good })).toEqual({ boards: 3, narrow: false, full: false, zoom: true });
    expect(canvasFromFrame({ canvas: { ...good, boards: 0, zoom: false } })?.boards).toBe(0);
    expect(canvasFromFrame({ canvas: { ...good, boards: BOARDS_MAX } })?.boards).toBe(BOARDS_MAX);
  });
  it.each([
    ["nothing", null],
    ["a string", "canvas"],
    ["an array", [good]],
    ["an extra key outside", { canvas: good, open: "https://x.test" }],
    ["an extra key inside", { canvas: { ...good, extra: 1 } }],
    ["a missing key", { canvas: { v: 1, boards: 3, narrow: false, full: false } }],
    ["another version", { canvas: { ...good, v: 2 } }],
    ["a text flag", { canvas: { ...good, zoom: "true" } }],
    ["a number flag", { canvas: { ...good, narrow: 0 } }],
    ["a full that is missing its type", { canvas: { ...good, full: null } }],
    ["a negative count", { canvas: { ...good, boards: -1 } }],
    ["a fraction", { canvas: { ...good, boards: 1.5 } }],
    ["not a number", { canvas: { ...good, boards: NaN } }],
    ["an oversized count", { canvas: { ...good, boards: BOARDS_MAX + 1 } }],
    ["a null canvas", { canvas: null }],
  ])("drops %s", (_name, data) => expect(canvasFromFrame(data)).toBeNull());
});

describe("toolsMessage", () => {
  it("sends the whole message, the tools on in the app: with no state of theirs yet, no tool can be on", () => {
    expect(PAGE_TOOLS).toBe(true);
    expect(toolsMessage({ latest: 4, dark: true, foot: 120.2 })).toEqual({ mantaTools: { v: 1, tool: "use", can: "none", latest: 4, dark: true, foot: 121, ack: 0, changes: [], } });
  });
  it("keeps the covered height within 0..1000 and adds the press when there is one", () => {
    expect(toolsMessage({ latest: 1, dark: false, foot: 5000 }).mantaTools.foot).toBe(1000);
    expect(toolsMessage({ latest: 1, dark: false, foot: -3 }).mantaTools.foot).toBe(0);
    expect(toolsMessage({ latest: 1, dark: false, foot: 0, act: { seq: 2, kind: "unfull" } }).mantaTools.do).toEqual({ seq: 2, kind: "unfull" });
    expect("do" in toolsMessage({ latest: 1, dark: false, foot: 0 }).mantaTools).toBe(false);
  });
});
