// The conversation's "N steps" line (work-modes P6): what it counts and says, which message draws it, and that it is stable by content.
// Fixtures run through the BOX's own annotation (`viewed`), so the kinds and wording are exactly what the box sends. Expected strings come from the plan's
// example ("23 steps · read 4 sources · 3 tasks started") and the box's own wording rules (transcriptRuns.mjs), not from this module's output.

import { describe, expect, it } from "vitest";
import type { OpencodeMessage } from "../../shared/types";
import { layoutTranscript, type Block } from "../toolActivity";
import { viewed } from "../testRunViews";
import { T, asst, text, tool, turn, user } from "./stepsFixtures";
import { NO_STEPS, computeSteps, stabilizeSteps, withoutToolBlocks } from "./stepSummary";

/** The summaries for a transcript, laid out the way Transcript lays it out. */
function stepsOf(messages: OpencodeMessage[], running = false) {
  const shown = viewed(messages, { running });
  const layout = layoutTranscript(shown, { running, showThinking: false });
  return { shown, layout, steps: computeSteps(shown, layout.blocksByMessage, { running }) };
}

// Built once, first, so its part ids and times are fixed: tests that compare two runs of the same transcript need identical ids.
const BASE = turn();

describe("the N steps line", () => {
  it("says the step count, what was read and the tasks started, on the turn's last message", () => {
    const { steps } = stepsOf(turn());
    expect([...steps.keys()]).toEqual(["a2"]); // a1's run spilled into nothing; the line sits under the closing reply
    expect(steps.get("a2")!.line).toBe("6 steps · read 3 sources · ran 1 command · 2 tasks started");
    expect(steps.get("a2")!.steps).toBe(6);
    expect(steps.get("a2")!.key).toBe("a1"); // the turn's first assistant message: stable while the turn grows
  });

  it("lists one row per run in the box's words, with the calls inside", () => {
    const rows = stepsOf(BASE).steps.get("a2")!.rows;
    expect(rows).toHaveLength(2);
    expect(rows[0].title).toBe("Read 3 files, ran a command"); // the box's run label
    expect(rows[0].detail).toBe("Read a.ts · Read b.ts · Read c.ts · ls");
    expect(rows[0].at).toBe(T + 1000); // the first call's own start time
    expect(rows[0].kind).toBe("read");
    expect(rows[1].detail).toBe("Started a task: Fix quotes · Started a task: Review");
  });

  it("says '1 step' for one call and draws nothing for a reply that did nothing", () => {
    const one = stepsOf([user("u1", "hi"), asst("a1", [tool("a1", "read", { filePath: "/p/a.ts" }), text("a1", "ok")])]).steps;
    expect(one.get("a1")!.line).toBe("1 step · read 1 source");
    expect(stepsOf([user("u1", "hi"), asst("a1", [text("a1", "hello")])]).steps.size).toBe(0);
  });

  it("counts failures and says so in words", () => {
    const s = stepsOf([user("u1", "go"), asst("a1", [tool("a1", "read", { filePath: "/p/a.ts" }, "error"), tool("a1", "read", { filePath: "/p/b.ts" }), text("a1", "x")])]).steps.get("a1")!;
    expect(s.failed).toBe(1);
    expect(s.rows[0].failed).toBe(1);
  });

  it("does not count a refused or failed task start as a task started", () => {
    const s = stepsOf([
      user("u1", "go"),
      asst("a1", [
        tool("a1", "agent_start_task", { title: "A", project: "p" }, "completed", "Not started: The user declined the task"),
        tool("a1", "agent_start_task", { title: "B", project: "p" }, "error", ""),
        tool("a1", "agent_start_task", { title: "C", project: "p" }),
        text("a1", "x"),
      ]),
    ]).steps.get("a1")!;
    expect(s.line).toBe("3 steps · 1 task started");
  });

  it("leaves the turn still running without a line, and keeps the lines of the finished ones", () => {
    const messages = [...turn(), user("u2", "and now?"), asst("a3", [tool("a3", "read", { filePath: "/p/z.ts" })])];
    expect([...stepsOf(messages, true).steps.keys()]).toEqual(["a2"]);
    expect([...stepsOf(messages, false).steps.keys()]).toEqual(["a2", "a3"]);
  });

  it("leaves a turn that is still running without a line even when a run in it has settled behind newer text", () => {
    const messages = [...BASE, user("u2", "and now?"), asst("a3", [tool("a3", "read", { filePath: "/p/z.ts" }), text("a3", "Looking at it, one moment.")])];
    expect([...stepsOf(messages, true).steps.keys()]).toEqual(["a2"]);
    expect([...stepsOf(messages, false).steps.keys()]).toEqual(["a2", "a3"]);
  });

  it("on a box without runs says only what it can count: the calls, and no invented wording for them", () => {
    const shown = turn(); // not annotated: what an older box sends
    const layout = layoutTranscript(shown, { running: false, showThinking: false, runsAvailable: false });
    const s = computeSteps(shown, layout.blocksByMessage, { running: false }).get("a2")!;
    expect(s.line).toBe("6 steps · 2 tasks started");
    expect(s.rows).toEqual([expect.objectContaining({ title: "6 tool calls", detail: "" })]);
  });
});

describe("stabilizeSteps", () => {
  it("hands back the same objects while their content is the same, and the same map when nothing moved", () => {
    const first = stabilizeSteps(null, stepsOf(BASE).steps);
    const second = stabilizeSteps(first, stepsOf(BASE).steps);
    expect(second).toBe(first);
    expect(second.get("a2")).toBe(first.get("a2"));
  });
  it("replaces only the summary that changed", () => {
    const q = tool("b1", "read", { filePath: "/p/q.ts" });
    const two = [...BASE, user("u2", "more"), asst("b1", [q, text("b1", "ok")])];
    const first = stabilizeSteps(null, stepsOf(two).steps);
    const more = [...BASE, user("u2", "more"), asst("b1", [q, tool("b1", "read", { filePath: "/p/r.ts" }), text("b1", "ok")])];
    const next = stabilizeSteps(first, stepsOf(more).steps);
    expect(next).not.toBe(first);
    expect(next.get("a2")).toBe(first.get("a2"));
    expect(next.get("b1")).not.toBe(first.get("b1"));
    expect(next.get("b1")!.steps).toBe(2);
  });
  it("NO_STEPS is empty", () => expect(NO_STEPS.size).toBe(0));
});

describe("withoutToolBlocks", () => {
  const blocksOf = (): Map<string, Block[]> => stepsOf(BASE).layout.blocksByMessage;
  it("takes the tool runs out and leaves the prose, and keeps an array with no run exactly as it was", () => {
    const cache = new WeakMap<Block[], Block[]>();
    const blocks = blocksOf();
    const out = withoutToolBlocks(blocks, cache);
    expect(out.get("a1")!.map((b) => b.kind)).toEqual(["part"]);
    expect(out.get("a2")).toBe(blocks.get("a2")); // nothing to take out: same array, so a memoized row keeps its props
  });
  it("returns the same stripped array for the same source array (a streaming delta elsewhere does not touch it)", () => {
    const cache = new WeakMap<Block[], Block[]>();
    const blocks = blocksOf();
    expect(withoutToolBlocks(blocks, cache).get("a1")).toBe(withoutToolBlocks(blocks, cache).get("a1"));
  });
});
