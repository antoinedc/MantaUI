// The context writer's model call over the REAL runner (createKnowledgeRunner + runEphemeral), with a fake model session and a fake budget:
// the work type, the class, the hidden session, the budget's refusal, the gate's place in the sequence, and what the call cost.
import "../testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createKnowledgeRunner } from "../knowledge/integration.mjs";
import { runEphemeral } from "../backgroundModelRunner.mjs";
import { fakeStore } from "../backgroundModelRunnerFixtures.mjs";
import { WORK_CLASS, WORK_BANDS } from "../backgroundBudget.mjs";
import { makeContextAsk, modelKey, WORK_TYPE } from "./contextAsk.mjs";
import { createContextText } from "./contextText.mjs";
import { ARTIFACT_REPLY, bundle, cleanScanner, openEngine, T0 } from "./contextFixture.mjs";

const NANO = { providerID: "openai", modelID: "gpt-nano" };

function rig({ refuse = null, usage = null, reply = JSON.stringify(ARTIFACT_REPLY) } = {}) {
  const seen = { checks: [], records: [], sessions: [] };
  const backgroundBudget = {
    check: async (a) => { seen.checks.push(a); return refuse ? { ok: false, reason: refuse } : { ok: true }; },
    record: async (a) => { seen.records.push(a); },
  };
  const oc = { runEphemeralSession: async (o) => { seen.sessions.push(o); await o.onCreated("ses_ctx"); return { text: reply, sid: "ses_ctx", ...(usage ? { usage } : {}) }; } };
  const runner = createKnowledgeRunner({ runEphemeral, oc, configGet: async () => ({}), backgroundBudget });
  const ask = makeContextAsk(runner, { activeStore: fakeStore(), resolveModel: async () => NANO });
  return { seen, ask };
}
const gateOf = (log = []) => ({ take: () => (log.push("take"), { ok: true }), remainingMs: () => 120_000 });

test("the work type is registered as continuous, fast-band background work", () => {
  assert.equal(WORK_TYPE, "context-text");
  assert.equal(WORK_CLASS["context-text"], "continuous");
  assert.equal(WORK_BANDS["context-text"], "fast");
});

test("a call runs on a hidden, tool-less session of the learning class, charged to the context-text work type", async () => {
  const { seen, ask } = rig({ usage: { input: 900, output: 150, reasoning: 0, cacheRead: 0, cacheWrite: 0, usd: 0.0007 } });
  const r = await ask("the prompt", gateOf());
  assert.deepEqual([r.ok, r.text, r.model, r.tokensIn, r.tokensOut], [true, JSON.stringify(ARTIFACT_REPLY), "openai/gpt-nano", 900, 150]);
  assert.equal(seen.sessions.length, 1);
  assert.equal(seen.sessions[0].denyTools, true, "tools are denied");
  assert.match(seen.sessions[0].instruction, /the prompt/);
  assert.deepEqual(seen.checks.map((c) => c.workType), ["context-text"], "the budget is asked for this work type");
  assert.deepEqual(seen.records.map((c) => [c.workType, c.usd]), [["context-text", 0.0007]], "the spend is booked on it");
});

test("a call whose session recorded no usage is priced from the sizes of the prompt and the answer", async () => {
  const { ask } = rig();
  const r = await ask("x".repeat(4000), gateOf());
  assert.ok(r.tokensIn >= 900 && r.tokensIn <= 1100, `in ${r.tokensIn}`);
  assert.ok(r.tokensOut > 0);
});

test("a budget refusal is a typed answer, no session is made, and the gate is never taken (a refused call is not a call)", async () => {
  const { seen, ask } = rig({ refuse: "level-cap" });
  const log = [];
  const r = await ask("p", gateOf(log));
  assert.deepEqual([r.ok, r.code, r.reason], [false, "budget", "level-cap"]);
  assert.deepEqual([seen.sessions.length, log], [0, []]);
});

test("the gate is taken after the budget agreed, once per dispatch; a gate that refuses stops the call", async () => {
  const { seen, ask } = rig();
  const log = [];
  assert.equal((await ask("p", gateOf(log))).ok, true);
  assert.deepEqual(log, ["take"]);
  const refused = await ask("p", { take: () => ({ ok: false, reason: "daily-cap" }), remainingMs: () => 1 });
  assert.deepEqual([refused.ok, refused.code, refused.reason, seen.sessions.length], [false, "allowance", "daily-cap", 1]);
});

test("modelKey reads a resolved model, a key, or nothing", () => {
  assert.equal(modelKey(NANO), "openai/gpt-nano");
  assert.equal(modelKey("a/b"), "a/b");
  assert.equal(modelKey(null), null);
  assert.equal(modelKey({}), null);
});

test("end to end on the real runner: a row is written from the fake model's reply and the daily count is booked", async () => {
  const { ask } = rig({ usage: { input: 800, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0 } });
  const e = openEngine();
  try {
    const engine = createContextText({ handle: e.fx.handle, ask, gather: async () => bundle(), scanner: cleanScanner, now: () => e.clock.t, warn: () => {} });
    engine.raise({ key: "a:art_1", itemId: e.itemId });
    await engine.pass();
    const r = e.row("a:art_1");
    assert.deepEqual([r.state, r.model, r.tokens_in, r.tokens_out, r.written_at], ["written", "openai/gpt-nano", 800, 100, T0]);
    assert.equal(engine.usage().calls, 1);
  } finally { e.close(); }
});

test("end to end on the real runner: a budget refusal gives the agent's own words, and no call is counted", async () => {
  const { ask } = rig({ refuse: "window-busy" });
  const e = openEngine();
  try {
    const engine = createContextText({ handle: e.fx.handle, ask, gather: async () => bundle(), scanner: cleanScanner, now: () => e.clock.t, warn: () => {} });
    engine.raise({ key: "a:art_1", itemId: e.itemId });
    await engine.pass();
    assert.deepEqual([engine.read("a:art_1").state, engine.read("a:art_1").text, engine.usage().calls], ["fallback", { agentOwn: "I need you to pick plan A or plan B." }, 0]);
  } finally { e.close(); }
});
