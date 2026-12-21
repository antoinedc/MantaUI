// The task panel's words (UI build plan row 5, A2.5's content; round 4 §3–§4): pure, no DOM.

import { describe, expect, it } from "vitest";
import { NOW } from "./homeFixtures";
import { ago, itemData, nowRow } from "./projectFixtures";
import { catalogueOf, timeText } from "./projectView";
import { PILL, agentOf, factsOf, historyViews, sessionRun, startedLine, taskHeading, withRunModel } from "./taskPanelView";

const MODELS = catalogueOf([{ providerID: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet 5.5" }]);

describe("withRunModel", () => {
  const facts = [{ label: "Who", value: "Dev" }, { label: "Model", value: "Opus 5.5", note: "ran on" }];
  it("puts the pressed run's model in the Model row (its '(auto)' too) and keeps the row's note", () => {
    expect(withRunModel(facts, { model: "anthropic/claude-sonnet-5-5", auto: true }, MODELS)).toEqual([facts[0], { label: "Model", value: "Sonnet 5.5 (auto)", note: "ran on" }]);
  });
  it("adds the row when the task has none, and leaves the task's row alone for a run with no known model or no run", () => {
    expect(withRunModel([facts[0]], { model: "anthropic/claude-sonnet-5-5", auto: false }, MODELS)).toEqual([facts[0], { label: "Model", value: "Sonnet 5.5" }]);
    expect(withRunModel(facts, { model: null, auto: false }, MODELS)).toBe(facts);
    expect(withRunModel(facts, null, MODELS)).toBe(facts);
  });
});

describe("taskPanelView", () => {
  it("the heading is '#n title'; the pill says where the task stands", () => {
    expect(taskHeading(210, "Send numbers")).toBe("#210 Send numbers");
    expect(taskHeading(null, "A routine check")).toBe("A routine check");
    expect(Object.fromEntries(Object.entries(PILL).map(([k, v]) => [k, v.label]))).toEqual({ running: "Running", done: "Done", next: "Next", waiting: "Waiting", "needs-you": "Needs you" });
  });

  it("where it started: the request's own words when the history has them, else 'your request', with the time; nothing for a task that did not come from a message", () => {
    expect(startedLine(itemData(), NOW)).toBe(`Started from your request · ${timeText(ago(34), NOW)}`);
    const quoted = itemData({ history: [{ at: ago(34), kind: "request", text: "can we also log those measurement in posthog" }] });
    expect(startedLine(quoted, NOW)).toBe(`Started from “can we also log those measurement in posthog” · ${timeText(ago(34), NOW)}`);
    expect(startedLine(itemData({ header: { pill: "running" } }), NOW)).toBeNull();
  });

  it("the agent is the running row's, else the newest run's in the history", () => {
    expect(agentOf(itemData())).toEqual({ name: "Dev", model: "anthropic/claude-sonnet-5-5", auto: false });
    expect(agentOf(itemData({ now: null }))).toEqual({ name: "Dev", model: "anthropic/claude-sonnet-5-5", auto: false });
    expect(agentOf(itemData({ now: nowRow({ auto: true }) }))).toMatchObject({ auto: true });
    expect(agentOf(itemData({ now: null, history: [{ at: 1, kind: "created" }] }))).toBeNull();
  });

  it("the facts: what is happening, who, the model, how long; a task with no agent yet has none of the last three", () => {
    expect(factsOf(itemData(), NOW, MODELS).map((f) => [f.label, f.value, f.note])).toEqual([["Now", "Dev is running the tests", undefined], ["Who", "Dev", undefined], ["Model", "Sonnet 5.5", undefined], ["Running for", "28 min", undefined]]);
    const next = itemData({ header: { pill: "next" }, now: null, history: [], runs: [] });
    expect(factsOf(next, NOW, MODELS)).toEqual([]);
    const done = itemData({ header: { pill: "done" }, now: null, result: { status: "done", at: ago(77), text: "Shipped" } });
    expect(factsOf(done, NOW, MODELS).map((f) => [f.label, f.note])).toEqual([["Result", undefined], ["Who", undefined], ["Model", "ran on"]]);
    // Auto chose it: the model is written with its name and (auto); a model nobody knows yet is no row, and never "Auto"
    expect(factsOf(itemData({ now: nowRow({ auto: true }) }), NOW, MODELS).find((f) => f.label === "Model")!.value).toBe("Sonnet 5.5 (auto)");
    expect(factsOf(itemData({ now: nowRow({ model: null }) }), NOW, MODELS).map((f) => f.label)).toEqual(["Now", "Who", "Running for"]);
    const waiting = itemData({ header: { pill: "waiting" }, now: null });
    expect(factsOf(waiting, NOW, MODELS).find((f) => f.label === "Model")!.note).toBe("will run on");
    const held = itemData({ header: { pill: "needs-you" }, now: null, item: { ...itemData().item, held: { reason: "user-visible", text: "Waiting for your decision" } } });
    expect(factsOf(held, NOW, MODELS)[0]).toEqual({ label: "Now", value: "Waiting for your decision" });
  });

  it("the history reads oldest first, one line each; the run still going is the only one that breathes", () => {
    const v = historyViews(itemData(), NOW, MODELS);
    expect(v.map((x) => [x.label, x.agent, x.model, x.logo])).toEqual([["Added", null, null, "queued"], ["Design", "Product designer", "gpt-6.2-astra", "ok"], ["Build and tests", "Dev", "Sonnet 5.5", "run"]]);
    const finished = historyViews(itemData({ header: { pill: "done" } }), NOW, MODELS);
    expect(finished.some((x) => x.logo === "run")).toBe(false);
  });

  it("a failed run's history line and a failed task's Result say why in plain words; an agent's own report stays as written", () => {
    const history = [{ at: 1, kind: "run-ended", status: "failed", text: "time-limit", durationMs: 4 * 3_600_000 }, { at: 2, kind: "run-ended", status: "failed", text: "never-started" }] as const;
    expect(historyViews(itemData({ header: { pill: "done" }, history: [...history] }), NOW, MODELS).map((x) => x.label)).toEqual(["Ran out of time after 4 h", "Couldn’t start"]);
    const result = (r: object) => factsOf(itemData({ header: { pill: "done" }, now: null, result: { status: "failed", at: ago(77), ...r } as never }), NOW, MODELS)[0].value;
    expect(result({ text: "time-limit", endReason: "time-limit", durationMs: 4 * 3_600_000 })).toMatch(/^Ran out of time after 4 h at /);
    expect(result({ text: "Stopped at the migration" })).toMatch(/^Stopped at the migration at /);
  });

  it("a failed or stopped run, an answer and a close have their own words and logos", () => {
    const v = historyViews(
      itemData({
        header: { pill: "done" },
        history: [
          { at: 5, kind: "closed", status: "done", text: "Decided" },
          { at: 4, kind: "answered", text: "Google wins" },
          { at: 3, kind: "run-ended", status: "failed", agent: "dev", agentName: "Dev", model: null },
          { at: 2, kind: "run-ended", status: "stopped" },
          { at: 1, kind: "shipped" },
        ],
      }),
      NOW,
      MODELS,
    );
    expect(v.map((x) => [x.label, x.agent, x.model, x.logo])).toEqual([["Shipped", null, null, "ok"], ["Stopped", null, null, "queued"], ["Didn’t finish", "Dev", null, "bad"], ["You answered: Google wins", null, null, "you"], ["Decided", null, null, "ok"]]);
  });

  it("a run Auto routed shows the model that ran, 'Sonnet 5.5 (auto)'; one whose model isn't known shows the agent alone, never 'Auto'", () => {
    const v = historyViews(
      itemData({
        header: { pill: "done" },
        history: [
          { at: 1, kind: "run-started", agent: "dev", agentName: "Dev", model: "anthropic/claude-sonnet-5-5", auto: true, text: "Build" },
          { at: 2, kind: "run-ended", agent: "dev", agentName: "Dev", model: "anthropic/claude-sonnet-5-5", auto: true, status: "done", text: "Build" },
          { at: 3, kind: "run-started", agent: "reviewer", agentName: "Reviewer", model: null, auto: true, text: "Review" },
        ],
      }),
      NOW,
      MODELS,
    );
    expect(v.map((x) => [x.agent, x.model])).toEqual([["Dev", "Sonnet 5.5 (auto)"], ["Dev", "Sonnet 5.5 (auto)"], ["Reviewer", null]]);
  });

  it("the run to open is the one going now, else the newest with a session; none when no run has one", () => {
    expect(sessionRun(itemData())).toEqual({ jobId: "job_210", sessionId: "ses_210" });
    expect(sessionRun(itemData({ runs: [{ jobId: "a", sessionId: "s_a", status: "done", live: false }, { jobId: "b", sessionId: "s_b", status: "running", live: true }] }))).toEqual({ jobId: "b", sessionId: "s_b" });
    expect(sessionRun(itemData({ runs: [{ jobId: "a", sessionId: null, status: "done", live: false }, { jobId: "c", sessionId: "s_c", status: "done", live: false }] }))).toEqual({ jobId: "c", sessionId: "s_c" });
    expect(sessionRun(itemData({ runs: [{ jobId: "a", sessionId: null, status: "done", live: false }] }))).toBeNull();
    expect(sessionRun(itemData({ runs: [] }))).toBeNull();
  });
});
