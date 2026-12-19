// @vitest-environment jsdom
//
// The work-modes conversation (P6, first PR), through a real <Transcript>: A6.1 one "N steps" line per finished reply that opens a readable list in place,
// and keystroke / streaming re-renders leave the rows alone; `#n` stays plain text; A6.4 a running turn is the breathing logo, not the circling loader;
// and with the switch OFF today's transcript is untouched (tool-run lines, no steps line, the circling loader).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";

// How many times each transcript row renders: the memo wrapper re-renders only when a prop changed, which is what the memo rule asks us to watch.
const rowRenders = vi.hoisted(() => new Map<string, number>());
vi.mock("../MessageRow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../MessageRow")>();
  const { memo, createElement } = await import("react");
  const Counted = memo(function CountedRow(props: React.ComponentProps<typeof actual.MessageRow>) {
    rowRenders.set(props.msg.info.id, (rowRenders.get(props.msg.info.id) ?? 0) + 1);
    return createElement(actual.MessageRow, props);
  });
  return { ...actual, MessageRow: Counted };
});

import { Transcript, WorkingIndicator } from "../Transcript";
import { mount, resetStore, type Harness } from "../testHarness";
import { resetGroupExpansion } from "../toolGroupExpansion";
import { StepsLine } from "./StepsLine";
import { asst, text, tool, turn, user } from "./stepsFixtures";
import { clearSwitch, installWithSwitch, resetTranscriptMotion, transcriptProps as bareProps } from "./conversationTestSupport";
import { viewed } from "../testRunViews";
import type { StepRow, StepsSummary } from "./stepSummary";

/** A run with no calls: the rows of the StepsLine tests below say their own words, and this is only the run they would open. */
const noRun = (id: string) => ({ id, items: [], view: { label: "", calls: 0, failed: 0 } }) as unknown as StepRow["group"];

/** Props for a transcript over `messages` as the box annotates them. */
const transcriptProps = (messages: Parameters<typeof viewed>[0], running = false) => bareProps(viewed(messages, { running }), running);

let h: Harness | null = null;
beforeEach(() => {
  resetStore();
  resetGroupExpansion();
  resetTranscriptMotion();
  rowRenders.clear();
});
afterEach(() => {
  h?.unmount();
  h = null;
  clearSwitch();
});

const q = (sel: string) => h!.container.querySelector(sel) as HTMLElement | null;
const qa = (sel: string) => [...h!.container.querySelectorAll(sel)] as HTMLElement[];
const stepsLine = () => q('[data-testid="wm-steps"] button');
const press = (el: Element | null) => act(() => (el as HTMLElement).click());

describe("A6.1 the N steps line (switch on)", () => {
  it("draws one line under the reply, in place of the tool-run lines, and the list opens right there", async () => {
    await installWithSwitch(true);
    h = mount(<Transcript {...transcriptProps(turn())} />);
    expect(qa('[data-testid="wm-steps"]')).toHaveLength(1);
    expect(qa(".manta-tool-group")).toHaveLength(0); // the two runs are told by the line, not drawn twice
    const line = stepsLine()!;
    expect(line.textContent).toBe("6 steps · read 3 sources · ran 1 command · 2 tasks started");
    expect(line.getAttribute("aria-expanded")).toBe("false");
    expect(q(".wm-step-list")).toBeNull();
    // under the reply that closed the turn (a2), inside its own row
    expect(line.closest("[data-message-id]")?.getAttribute("data-message-id")).toBe("a2");

    press(line);
    expect(line.getAttribute("aria-expanded")).toBe("true");
    const rows = qa(".wm-step-list > li");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("Read 3 files, ran a command");
    expect(rows[0].textContent).toContain("Read a.ts · Read b.ts · Read c.ts · ls");
    expect(rows[1].textContent).toContain("Started 2 tasks"); // a run of nothing but task starts says what it did, and names each task (P6 part 2)
    expect(rows[1].textContent).toContain("Fix quotes");
    expect(rows[1].textContent).toContain("Review");
    expect(line.closest("[data-message-id]")?.contains(q(".wm-step-list"))).toBe(true);

    press(line);
    expect(line.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps a reply with no tool calls bare", async () => {
    await installWithSwitch(true);
    h = mount(<Transcript {...transcriptProps([user("u1", "hi"), asst("a1", [text("a1", "hello")])])} />);
    expect(qa('[data-testid="wm-steps"]')).toHaveLength(0);
    expect(h.text()).toContain("hello");
  });

  it("shows a reply that only ran tools as its line alone", async () => {
    await installWithSwitch(true);
    h = mount(<Transcript {...transcriptProps([user("u1", "go"), asst("a1", [tool("a1", "read", { filePath: "/p/a.ts" })])])} />);
    expect(stepsLine()?.textContent).toBe("1 step · read 1 source");
    expect(q('[data-message-id="a1"]')).not.toBeNull();
  });

  it("leaves #n as plain text in a conversation that is no project's (there is no project whose task it could be; A6.2 covers a project's)", async () => {
    await installWithSwitch(true);
    h = mount(<Transcript {...transcriptProps([user("u1", "go"), asst("a1", [tool("a1", "read", { filePath: "/p/a.ts" }), text("a1", "I created #210 and started #211.")])])} />);
    expect(h.text()).toContain("I created #210 and started #211.");
    expect(qa("button").filter((b) => /#\d+/.test(b.textContent ?? ""))).toHaveLength(0);
    expect(qa("a").filter((a) => /#\d+/.test(a.textContent ?? ""))).toHaveLength(0);
  });

  it("does not re-render a finished reply's row when the draft changes or the turn streams on (memo rule)", async () => {
    await installWithSwitch(true);
    const base = [...turn(), user("u2", "more"), asst("b1", [tool("b1", "read", { filePath: "/p/q.ts" }), text("b1", "ok")])];
    const p = transcriptProps(base);
    h = mount(<Transcript {...p} />);
    expect(qa('[data-testid="wm-steps"]')).toHaveLength(2);
    const before = new Map(rowRenders);
    expect(before.get("a2")).toBeGreaterThan(0);

    // typing in the composer re-renders the panel: same messages, a fresh `questions` array
    h!.rerender(<Transcript {...p} questions={[]} />);
    for (const id of ["a2", "b1"]) expect(rowRenders.get(id)).toBe(before.get(id));

    // a new message streams in below: the rows above keep their props (the line's summary keeps its identity)
    const streaming = { ...p, messages: [...p.messages, ...transcriptProps([user("u3", "and now"), asst("c1", [text("c1", "work")])], true).messages], running: true };
    h!.rerender(<Transcript {...streaming} />);
    for (const id of ["a2", "b1"]) expect(rowRenders.get(id)).toBe(before.get(id));
  });
});

describe("StepsLine", () => {
  const summary = (over: Partial<StepsSummary> = {}): StepsSummary => ({
    key: "t1",
    steps: 4,
    failed: 0,
    line: "4 steps · read 2 sources",
    rows: [{ key: "r1", title: "Read 2 files", detail: "Read a.ts · Read b.ts", at: new Date(2026, 11, 19, 9, 26).getTime(), failed: 0, kind: "read", tasks: [], group: noRun("r1") }],
    ...over,
  });

  it("is a closed disclosure at first, shows each row's time, and keeps its open state across a remount", () => {
    h = mount(<StepsLine steps={summary()} />);
    expect(stepsLine()!.getAttribute("aria-expanded")).toBe("false");
    press(stepsLine());
    expect(q(".wm-step-tm")?.textContent).toBe("09:26");
    h.unmount();
    h = mount(<StepsLine steps={summary()} />); // Virtuoso unmounted the row off-screen and back
    expect(stepsLine()!.getAttribute("aria-expanded")).toBe("true");
  });

  it("says failures in words, not only by colour", () => {
    h = mount(<StepsLine steps={summary({ failed: 2, rows: [{ key: "r1", title: "Ran 3 commands", detail: "", at: null, failed: 2, kind: "bash", tasks: [], group: noRun("r1") }] })} />);
    expect(stepsLine()!.textContent).toContain("· 2 failed");
    press(stepsLine());
    expect(q(".wm-step-list")!.textContent).toContain("· 2 failed");
    expect(q(".wm-step-tm")).toBeNull(); // no time from the box: none drawn
  });
});

describe("A6.4 a running turn is the breathing logo", () => {
  const turnProps = { running: true, liveTurn: { startedAt: 1, tokens: 0, verbSeedId: "m1" } };

  it("draws StatusLogo run and not the circling loader with the switch on", async () => {
    await installWithSwitch(true);
    h = mount(<WorkingIndicator {...turnProps} />);
    expect(q('.manta-working-indicator [role="img"][data-state="run"]')?.getAttribute("aria-label")).toBe("Running");
    expect(q(".manta-loader")).toBeNull();
  });

  it("keeps the circling loader with the switch off", async () => {
    await installWithSwitch(false);
    h = mount(<WorkingIndicator {...turnProps} />);
    expect(q(".manta-working-indicator .manta-loader")).not.toBeNull();
    expect(q('[data-state="run"]')).toBeNull();
  });
});

describe("with the switch off today's transcript is untouched", () => {
  it("draws the tool-run lines and no steps line", async () => {
    await installWithSwitch(false);
    h = mount(<Transcript {...transcriptProps(turn())} />);
    expect(qa('[data-testid="wm-steps"]')).toHaveLength(0);
    expect(qa(".manta-tool-group")).toHaveLength(2);
  });
});
