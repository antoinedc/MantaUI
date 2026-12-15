import { test } from "node:test";
import assert from "node:assert/strict";
import { createModelPass, TOPIC_WORK_TYPE } from "./modelPass.mjs";
import { createTopicBudgetGate, createTopicModel, RESORT_OVERRIDES } from "./wiring.mjs";

const WRITER = { providerID: "anthropic", modelID: "haiku" };
const msgs = (n) => Array.from({ length: n }, (_, i) => ({ id: `msg_${i + 1}`, text: `message ${i + 1}`, answer: "" }));
const ANSWER = JSON.stringify({ topics: [{ title: "Work", messageIds: ["m1", "m2"] }], plainChat: [] });

/** A budget that answers what the box's own budget answers for the reasons the test names, and keeps what is checked and booked. */
function budget(decision) {
  const seen = { checks: [], booked: [] };
  return {
    seen,
    check: async (a) => (seen.checks.push(a), decision),
    record: async (a) => void seen.booked.push(a),
  };
}
const pass = (gate, over = {}) => {
  const calls = [];
  const ledger = (() => { const d = {}; return { usage: (day) => d[day] ?? { calls: 0 }, add: (day, u) => (d[day] = { calls: (d[day]?.calls ?? 0) + u.calls }) }; })();
  const p = createModelPass({ resolveWriter: async () => WRITER, generate: async (a) => (calls.push(a), ANSWER), budget: gate, ledger, ...over });
  return { p, calls };
};

const REASONS = {
  "level-cap": true,
  "window-busy": true,
  "projected-high": true,
  off: false,
  exhausted: false,
  "usd-cap": false,
  unavailable: false,
};

for (const [reason, overridable] of Object.entries(REASONS)) {
  test(`a refusal for "${reason}": ${overridable ? "the re-sort goes ahead over it, an ordinary run waits" : "nothing is called, in a re-sort too"}`, async () => {
    // the re-sort run
    const b1 = budget({ ok: false, mode: "plan", reason });
    const gate1 = createTopicBudgetGate({ budget: b1 });
    const r1 = pass(gate1, { resort: true });
    const out1 = await r1.p.runUnit({ title: "t", messages: msgs(3), groups: [] });
    assert.equal(out1.ok, overridable, `re-sort: ${reason}`);
    assert.equal(r1.calls.length, overridable ? 1 : 0);
    // an ordinary later run gets the plain budget
    const b2 = budget({ ok: false, mode: "plan", reason });
    const r2 = pass(createTopicBudgetGate({ budget: b2 }), { resort: false });
    const out2 = await r2.p.runUnit({ title: "t", messages: msgs(3), groups: [] });
    assert.deepEqual([out2.ok, r2.calls.length], [false, 0], `a normal run: ${reason}`);
    assert.match(out2.reason, new RegExp(`background budget: ${reason}`));
    // the budget is asked quietly, as the topic work type, and a call that went ahead is still booked on the budget
    assert.deepEqual(b1.seen.checks.map((c) => [c.workType, c.quiet]), [[TOPIC_WORK_TYPE, true]]);
    assert.equal(b1.seen.booked.length, overridable ? 1 : 0);
    if (overridable) {
      assert.equal(b1.seen.booked[0].workType, TOPIC_WORK_TYPE);
      assert.equal(b1.seen.booked[0].over, undefined, "the note of what it went over is the gate's own, not the budget's");
      assert.deepEqual(gate1.takeSummary(), { total: 1, byReason: { [reason]: 1 } });
      assert.deepEqual(gate1.takeSummary(), { total: 0, byReason: {} }, "read once");
    }
  });
}

test("the overridable reasons are exactly the plan's quota refusals", () => {
  assert.deepEqual([...RESORT_OVERRIDES].sort(), Object.entries(REASONS).filter(([, v]) => v).map(([k]) => k).sort());
});

test("an allowed call is booked as before; a refused one on a pay-per-token key (a dollar cap) is never let through", async () => {
  const ok = budget({ ok: true, mode: "plan" });
  const r = pass(createTopicBudgetGate({ budget: ok }), { resort: true });
  assert.equal((await r.p.runUnit({ title: "t", messages: msgs(3), groups: [] })).ok, true);
  assert.equal(ok.seen.booked.length, 1);
  const payg = budget({ ok: false, mode: "payg", fallback: false, reason: "usd-cap" });
  const p = pass(createTopicBudgetGate({ budget: payg }), { resort: true });
  assert.equal((await p.p.runUnit({ title: "t", messages: msgs(3), groups: [] })).ok, false);
  assert.equal(p.calls.length, 0);
});

test("the caps still hold in a re-sort: a run past its call cap, its token cap or the daily cap calls nothing", async () => {
  for (const caps of [{ callsPerRun: 0 }, { inputTokensPerRun: 1 }, { callsPerDay: 0 }]) {
    const b = budget({ ok: false, mode: "plan", reason: "level-cap" });
    const r = pass(createTopicBudgetGate({ budget: b }), { resort: true, caps: { ...{ messagesPerCall: 60, windowsPerUnit: 6, outputTokensPerCall: 2000, callsPerRun: 80, inputTokensPerRun: 500_000, outputTokensPerRun: 100_000, callsPerDay: 100, concurrency: 2, timeoutMs: 90_000, invalidRetries: 1 }, ...caps } });
    const out = await r.p.runUnit({ title: "t", messages: msgs(3), groups: [] });
    assert.equal(out.ok, false, JSON.stringify(caps));
    assert.match(out.reason, /cost cap/);
    assert.equal(r.calls.length, 0);
  }
});

test("the box and the gate script build the model side with the same function; with no budget there is no gate", () => {
  const m = createTopicModel({ summaryModel: { resolveCheapWriter: async () => WRITER }, oc: { generateTextStrict: async () => "x" }, budget: budget({ ok: true }) });
  assert.equal(typeof m.budget.check, "function");
  assert.deepEqual(m.summary(), { total: 0, byReason: {} });
  const none = createTopicModel({ summaryModel: { resolveCheapWriter: async () => WRITER }, oc: { generateTextStrict: async () => "x" } });
  assert.deepEqual([none.budget, none.summary()], [null, null]);
});
