// The iPhone ports these words (mobile/native/MantaUI/StepWords.swift); `src/shared/phoneSteps.fixture.json` pins both.

import { describe, expect, it } from "vitest";
import type { OpencodeMessage, OpencodePart } from "../../shared/types";
import type { Block } from "../toolActivity";
import fixture from "../../shared/phoneSteps.fixture.json";
import { anchorBackgroundCards, deriveBackgroundCards, type BackgroundCard, type BackgroundJob } from "../backgroundRun";
import { computeSteps } from "./stepSummary";
import { lineWords, type LinePhase } from "./taskLines";

describe("the words the phone shares", () => {
  it.each(fixture.steps)("steps line: $name", ({ calls, failed, line }) => {
    const items = calls.map(([tool, kind, status, output], i) => ({ id: `p${i}`, type: "tool", tool, view: { activity: { kind, label: tool } }, state: { status, output, input: {} } })) as unknown as OpencodePart[];
    const message = { info: { id: "a1", role: "assistant" }, parts: items } as unknown as OpencodeMessage;
    const block = { kind: "tools", group: { id: "r1", items, view: { label: "run", calls: items.length, failed } } } as unknown as Block;
    const steps = computeSteps([message], new Map([["a1", [block]]]), { running: false }).get("a1")!;
    expect(steps.line).toBe(line);
    expect(steps.failed).toBe(failed);
  });

  it.each(fixture.rows)("sheet row: $name", ({ label, fallback, calls, title, detail, tasks }) => {
    const items = calls.map(([tool, kind, status, output, words, t, agent], i) => ({ id: `p${i}`, type: "tool", tool, view: { activity: { kind, label: words } }, state: { status, output, input: { title: t, agent } } })) as unknown as OpencodePart[];
    const message = { info: { id: "a1", role: "assistant" }, parts: items } as unknown as OpencodeMessage;
    const block = { kind: "tools", group: { id: "r1", items, fallback, view: { label, calls: items.length, failed: 0 } } } as unknown as Block;
    const [row] = computeSteps([message], new Map([["a1", [block]]]), { running: false }).get("a1")!.rows;
    expect([row.title, row.detail]).toEqual([title, detail]);
    expect(row.tasks.map((x) => [x.title, x.agent ?? "", x.jobId])).toEqual(tasks);
  });

  it.each(fixture.tasks)("task words: $phase $state $recovery", (t) => {
    expect(lineWords({ phase: t.phase as LinePhase, state: t.state, endedBlocked: t.endedBlocked }, t.recovery as never)).toEqual({ words: t.words, tone: t.tone });
  });

  it("which tasks have a pill, in what state, and after which message", () => {
    const { live } = fixture;
    const cards = deriveBackgroundCards(live.jobs as unknown as BackgroundJob[], live.session, { jobIds: new Set(live.finishedJobs), childIds: new Set() });
    const phase = (c: BackgroundCard) => (c.kind === "running" ? (c.paused ? "paused" : "running") : c.kind === "failed" ? "not-started" : c.kind);
    // the pill's title is the job's title, else the request, else the name (TaskStatusLine)
    expect(cards.map((c) => [c.jobId, c.name, phase(c)])).toEqual(live.cards);
    const rows = live.rows.map(([id, created]) => ({ info: { id, time: { created } }, parts: [] })) as unknown as OpencodeMessage[];
    expect(Object.fromEntries([...anchorBackgroundCards(cards, rows)].map(([id, list]) => [id, list.map((c) => c.jobId)]))).toEqual(live.anchors);
  });
});
