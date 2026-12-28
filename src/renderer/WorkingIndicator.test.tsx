// @vitest-environment jsdom
//
// Component tests for WorkingIndicator (BET-694). While a turn runs the line says only loader + word + token count, always in
// the same type, and it is a button that opens on the elapsed time, the counts, the failures and the commands. It
// mounts/unmounts (animated by CardMount) instead of reserving a permanent slot. We assert the rendered text, not pixels.

import { describe, it, expect, afterEach, vi } from "vitest";
import { act } from "react";
import { mount, type Harness } from "./testHarness";
import { WorkingIndicator } from "./Transcript";
import { presentVerbFor } from "./chatShared";
import type { LiveTurn } from "./chatUtils";
import { pinDemoClock } from "./clock";
import { useStore } from "./store";
import { isGroupExpanded, resetGroupExpansion } from "./toolGroupExpansion";
import { layoutTranscript, type ToolGroup } from "./toolActivity";
import { viewed } from "./testRunViews";
import type { OpencodeMessage, OpencodePart } from "../shared/types";

// A fixed clock anchor; the elapsed label is a function of this, not the wall
// clock. startedAt is 103s before the anchor so formatDuration renders "1m43s".
const T0 = 1_700_000_000_000;

function makeLiveTurn(overrides: Partial<LiveTurn> = {}): LiveTurn {
  return { startedAt: T0 - 103_000, tokens: 432, verbSeedId: "msg_1", ...overrides };
}

describe("WorkingIndicator", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
    useStore.setState({ videoRenderNow: null });
    resetGroupExpansion();
    vi.useRealTimers();
  });

  const line = () => h!.container.querySelector(".manta-working-indicator button") as HTMLButtonElement;
  const closed = () => line().textContent?.replace(/\s+/g, " ").trim();
  const press = () => act(() => line().click());
  const detail = () => h!.container.querySelector('[data-testid="working-summary"]')?.textContent;
  const word = () => presentVerbFor("msg_1");

  let n = 0;
  const tool = (name: string, input: Record<string, unknown>, status = "completed") =>
    ({ id: `t${++n}`, messageID: "m", type: "tool", tool: name, state: { status, input } }) as OpencodePart;
  // The tail run exactly as the box says it: stamped by the box's own module, laid out by run id.
  const group = (...items: OpencodePart[]): ToolGroup => {
    const messages = viewed([
      { info: { id: "u", sessionID: "s", role: "user", time: { created: 1 } }, parts: [{ id: "ux", messageID: "u", type: "text", text: "go" }] },
      { info: { id: "a", sessionID: "s", role: "assistant", time: { created: 2 } }, parts: items },
    ] as unknown as OpencodeMessage[]);
    const trailing = layoutTranscript(messages, { running: true, showThinking: false }).trailing;
    if (!trailing) throw new Error("fixture has no trailing run");
    return trailing;
  };

  it("before the first command: the word and the tokens, nothing else", () => {
    pinDemoClock(T0);
    h = mount(<WorkingIndicator running liveTurn={makeLiveTurn({ tokens: 15_100 })} />);
    expect(closed()).toBe(`${word()}… 15.1k tokens`);
    expect(h.container.querySelector('[role="img"][data-state="run"]')).toBeTruthy();
  });

  it("with no tokens yet: the word alone", () => {
    h = mount(<WorkingIndicator running liveTurn={makeLiveTurn({ tokens: 0 })} />);
    expect(closed()).toBe(`${word()}…`);
  });

  it("running with no turn in the transcript yet: 'Working…', and it still opens", () => {
    h = mount(<WorkingIndicator running liveTurn={null} />);
    expect(closed()).toBe("Working…");
    press();
    expect(detail()).toBe("No commands yet");
  });

  it("during a command, and after a failure, the closed line says the same: no tool name, counts, time or red", () => {
    pinDemoClock(T0);
    const g = group(tool("bash", { description: "a" }, "error"), tool("bash", { description: "Run the tests" }, "running"));
    h = mount(<WorkingIndicator running liveTurn={makeLiveTurn()} toolGroup={g} turnRan />);
    expect(closed()).toBe(`${word()}… 432 tokens`);
    expect(h.container.querySelector(".text-danger")).toBeNull();
    expect(h.container.querySelector(".font-medium")).toBeNull();
  });

  it("is a button that reports whether it is open, and opens before the first command on time and 'No commands yet'", () => {
    pinDemoClock(T0);
    h = mount(<WorkingIndicator running liveTurn={makeLiveTurn()} />);
    expect(line().getAttribute("aria-expanded")).toBe("false");
    expect(detail()).toBeUndefined();
    press();
    expect(line().getAttribute("aria-expanded")).toBe("true");
    expect(detail()).toBe("1m43s · No commands yet");
  });

  it("opened: elapsed time, what ran, failures in red, then the commands", () => {
    pinDemoClock(T0);
    const g = group(tool("bash", { command: "ls" }), tool("bash", { command: "pwd" }, "error"));
    h = mount(<WorkingIndicator running liveTurn={makeLiveTurn()} toolGroup={g} turnRan />);
    press();
    expect(detail()).toBe("1m43s · Ran 2 commands · 1 failed");
    expect(h.container.querySelector('[data-testid="working-summary"] .text-danger')?.textContent).toBe("1 failed");
    // The commands themselves, as the list draws them (their own disclosure buttons, not the line's).
    expect(h.container.querySelectorAll('button[aria-expanded]:not([title$="tool calls"])')).toHaveLength(2);
  });

  it("opened on a single command: '1 command'", () => {
    pinDemoClock(T0);
    h = mount(<WorkingIndicator running liveTurn={makeLiveTurn()} toolGroup={group(tool("bash", { command: "ls" }, "running"))} turnRan />);
    press();
    expect(detail()).toBe("1m43s · 1 command");
  });

  it("opened after the commands left the line (text followed them): the time, and no claim that nothing ran", () => {
    pinDemoClock(T0);
    h = mount(<WorkingIndicator running liveTurn={makeLiveTurn()} turnRan />);
    press();
    expect(detail()).toBe("1m43s");
  });

  it("three groups, opened once on the first: the line stays open, and only the first is left expanded for the finished reply", () => {
    const first = group(tool("bash", { command: "ls" }));
    const second = group(tool("bash", { command: "pwd" }));
    const third = group(tool("bash", { command: "id" }));
    const at = (g: ToolGroup | null) => <WorkingIndicator running liveTurn={makeLiveTurn()} toolGroup={g} turnRan />;
    h = mount(at(first));
    press();
    for (const g of [null, second, null, third]) {
      h.rerender(at(g));
      expect(line().getAttribute("aria-expanded")).toBe("true");
    }
    expect([first, second, third].map((g) => isGroupExpanded(g.id))).toEqual([true, false, false]);
  });

  it("stays open when the first command arrives, without marking it expanded", () => {
    pinDemoClock(T0);
    h = mount(<WorkingIndicator running liveTurn={makeLiveTurn()} />);
    press();
    const g = group(tool("bash", { command: "ls" }));
    h.rerender(<WorkingIndicator running liveTurn={makeLiveTurn()} toolGroup={g} turnRan />);
    expect(line().getAttribute("aria-expanded")).toBe("true");
    expect(detail()).toBe("1m43s · 1 command");
    expect(isGroupExpanded(g.id)).toBe(false);
  });

  it("closing the line closes the run it lists", () => {
    const g = group(tool("bash", { command: "ls" }));
    h = mount(<WorkingIndicator running liveTurn={makeLiveTurn()} toolGroup={g} turnRan />);
    press();
    expect(isGroupExpanded(g.id)).toBe(true);
    press();
    expect(isGroupExpanded(g.id)).toBe(false);
  });

  it("starts closed again on the next turn", () => {
    h = mount(<WorkingIndicator running liveTurn={makeLiveTurn()} />);
    press();
    h.rerender(<WorkingIndicator running={false} liveTurn={null} />);
    h.rerender(<WorkingIndicator running liveTurn={makeLiveTurn()} />);
    expect(line().getAttribute("aria-expanded")).toBe("false");
  });

  it("the opened time ticks on its own", () => {
    vi.useFakeTimers();
    pinDemoClock(T0);
    h = mount(<WorkingIndicator running liveTurn={makeLiveTurn()} />);
    press();
    act(() => {
      pinDemoClock(T0 + 2_000);
      vi.advanceTimersByTime(1_000);
    });
    expect(detail()).toBe("1m45s · No commands yet");
  });

  it("renders no row when idle — no reserved slot above the composer", () => {
    h = mount(<WorkingIndicator running={false} liveTurn={null} />);
    expect(h!.container.querySelector(".manta-working-indicator")).toBeNull();
  });

  it("owns no vertical margin — the tail container's gap does the spacing", () => {
    h = mount(<WorkingIndicator running liveTurn={makeLiveTurn()} />);
    const row = h!.container.querySelector(".manta-working-indicator") as HTMLElement;
    expect(row).toBeTruthy();
    expect(row.style.marginTop).toBe("");
    expect(row.style.marginBottom).toBe("");
  });
});
