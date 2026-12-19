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
  return stepsOfShown(viewed(messages, { running }), running);
}
/** The same, over messages the box has already annotated (a re-render of the same transcript hands the same message and part objects to the layout). */
function stepsOfShown(shown: OpencodeMessage[], running = false) {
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
    // a run of nothing but task starts says what it did, and each task is its own entry (named in the list), not a label in the detail
    expect(rows[1].title).toBe("Started 2 tasks");
    expect(rows[1].detail).toBe("");
    expect(rows[1].kind).toBe("delegate");
    expect(rows[1].tasks.map((t) => t.title)).toEqual(["Fix quotes", "Review"]);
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

describe("the tasks Manta started, in the list and in the line", () => {
  const FOUR_KINDS = (): OpencodeMessage[] => [
    user("u1", "go"),
    asst("a1", [
      tool("a1", "read", { filePath: "/p/a.ts" }),
      tool("a1", "edit", { filePath: "/p/b.ts", oldString: "a", newString: "b" }),
      tool("a1", "bash", { command: "npm test" }),
      tool("a1", "agent_handoff", { agent: "dev", title: "Fix quotes", brief: "…", model: "anthropic/claude-sonnet-5-5", project: "envie-0a1b2c3d4e" }, "completed", "Handed to Dev (job 1a2b3c4d). Its result will arrive as a later message."),
      text("a1", "Started it."),
    ]),
  ];

  it("keeps 'tasks started' on the line when reads, edits and commands are there too (it used to be the phrase that dropped)", () => {
    const line = stepsOf(FOUR_KINDS()).steps.get("a1")!.line;
    expect(line).toBe("4 steps · read 1 source · made 1 edit · 1 task started");
    expect(line.split(" · ")).toHaveLength(4); // the count, and at most three phrases
  });

  it("says the agent and the model the call chose, and the job id its answer states", () => {
    const [row] = stepsOf(FOUR_KINDS()).steps.get("a1")!.rows.filter((r) => r.tasks.length);
    expect(row.tasks).toEqual([expect.objectContaining({ title: "Fix quotes", agent: "dev", model: "anthropic/claude-sonnet-5-5", jobId: "1a2b3c4d" })]);
  });

  it("names no agent or model for a task an agent started itself: the call carries neither (the job store and the feed say)", () => {
    const s = stepsOf([user("u1", "go"), asst("a1", [tool("a1", "agent_start_task", { title: "Review", project: "p" }, "completed", 'Started "Review" in Envie (task 9f8e7d6c, branch wm/review). Its result will arrive as a later message.'), text("a1", "ok")])]).steps.get("a1")!;
    expect(s.rows[0].tasks).toEqual([expect.objectContaining({ title: "Review", agent: null, model: null, jobId: "9f8e7d6c" })]);
  });

  const QUEUED = "Queued: all background slots are busy. It is number 2 in line and starts by itself when a slot frees; its result comes back to this chat like any task. Do not schedule a retry and do not hand it off again. To cancel it, stop it like a running task. (job job_0a1b2c3d-1111-4222-8333-444455556666)";

  it("reads the real job_<uuid> id from the box's answers: queued, handed to, started", () => {
    const row = (name: string, input: Record<string, unknown>, out: string) => stepsOf([user("u1", "go"), asst("a1", [tool("a1", name, input, "completed", out), text("a1", "ok")])]).steps.get("a1")!.rows[0].tasks[0];
    expect(row("agent_handoff", { agent: "dev", title: "Q", brief: "b" }, QUEUED)).toMatchObject({ jobId: "job_0a1b2c3d-1111-4222-8333-444455556666", queued: true });
    expect(row("agent_handoff", { agent: "dev", title: "H", brief: "b" }, "Handed to Dev (job job_0a1b2c3d-1111-4222-8333-777788889999). Its result will arrive as a later message.")).toMatchObject({ jobId: "job_0a1b2c3d-1111-4222-8333-777788889999", queued: false });
    expect(row("agent_start_task", { title: "S", project: "p" }, 'Started "S" in Envie (task job_0a1b2c3d-1111-4222-8333-aaaabbbbcccc, branch agent/dev/s). Its result will arrive as a later message.')).toMatchObject({ jobId: "job_0a1b2c3d-1111-4222-8333-aaaabbbbcccc", queued: false });
  });

  it("counts a queued task as started (the call worked) but marks it queued, so nothing started in the window is taken for it", () => {
    const s = stepsOf([user("u1", "go"), asst("a1", [tool("a1", "agent_handoff", { agent: "dev", title: "Q", brief: "b" }, "completed", QUEUED), text("a1", "ok")])]).steps.get("a1")!;
    expect(s.line).toBe("1 step · 1 task started");
    expect(s.rows[0].tasks[0].queued).toBe(true);
  });

  it("does not count a refused handoff as a task started (the tool answers a refusal as a sentence)", () => {
    const s = stepsOf([user("u1", "go"), asst("a1", [tool("a1", "agent_handoff", { agent: "dev", title: "X", brief: "b" }, "completed", "Not handed off: No agent named @dev"), text("a1", "ok")])]).steps.get("a1")!;
    expect(s.line).toBe("1 step");
    expect(s.rows[0].tasks).toEqual([]);
  });

  it("labels a refused task start as not started, not as started", () => {
    const s = stepsOf([user("u1", "go"), asst("a1", [tool("a1", "agent_start_task", { title: "A", project: "p" }, "completed", "Not started: The user declined the task"), tool("a1", "read", { filePath: "/p/a.ts" }), text("a1", "x")])]).steps.get("a1")!;
    expect(s.rows[0].detail).toContain("Task not started: A");
    expect(s.rows[0].tasks).toEqual([]);
  });
});

describe("stabilizeSteps", () => {
  it("hands back the same objects while their content is the same, and the same map when nothing moved", () => {
    const shown = viewed(BASE);
    const first = stabilizeSteps(null, stepsOfShown(shown).steps);
    const second = stabilizeSteps(first, stepsOfShown(shown).steps);
    expect(second).toBe(first);
    expect(second.get("a2")).toBe(first.get("a2"));
  });
  it("replaces only the summary that changed (a message that changed is a new object; the others keep theirs)", () => {
    const q = tool("b1", "read", { filePath: "/p/q.ts" });
    const shownTwo = viewed([...BASE, user("u2", "more"), asst("b1", [q, text("b1", "ok")])]);
    const first = stabilizeSteps(null, stepsOfShown(shownTwo).steps);
    const [, b1More] = viewed([user("u2", "more"), asst("b1", [q, tool("b1", "read", { filePath: "/p/r.ts" }), text("b1", "ok")])]);
    const next = stabilizeSteps(first, stepsOfShown([...shownTwo.slice(0, 4), b1More]).steps);
    expect(next).not.toBe(first);
    expect(next.get("a2")).toBe(first.get("a2"));
    expect(next.get("b1")).not.toBe(first.get("b1"));
    expect(next.get("b1")!.steps).toBe(2);
  });
  it("a call whose output arrived is a change: the row opens the output, so it must not keep the old part", () => {
    const pending = asst("a1", [tool("a1", "read", { filePath: "/p/a.ts" }, "running", ""), text("a1", "ok")]);
    const shownA = viewed([user("u1", "go"), pending]);
    const first = stabilizeSteps(null, stepsOfShown(shownA).steps);
    const done = { ...shownA[1], parts: shownA[1].parts.map((p) => (p.type === "tool" ? ({ ...p, state: { ...(p as unknown as { state: object }).state, status: "completed", output: "OUT" } } as typeof p) : p)) };
    const next = stabilizeSteps(first, stepsOfShown([shownA[0], done]).steps);
    expect(next.get("a1")).not.toBe(first.get("a1"));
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
