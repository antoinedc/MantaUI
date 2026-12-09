// The tracker's ask (and the check-up's and the learning's: the same `agent-learning` class) on the PRODUCTION runner path:
// askThroughRunner → createKnowledgeRunner → runEphemeral → the session primitive's options. Only the model session is a fake, and it behaves the way
// opencode does: a one-shot session left on the primitive's default agent (`title`) answers with a thread title whatever the prompt asks for, which is what the
// box logged for the sorter ("reply began: Tracker sorter tool-call schema triage"). An agent that answers the instruction (`general`, tools denied) gives the JSON.
import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createKnowledgeRunner } from "./knowledge/integration.mjs";
import { runEphemeral } from "./backgroundModelRunner.mjs";
import { fakeStore } from "./backgroundModelRunnerFixtures.mjs";
import { askThroughRunner } from "./checkupSummaries.mjs";
import { makeTrackerAsk } from "./tracker/ask.mjs";

const SORT_JSON = JSON.stringify({ items: [{ n: 1, label: "bug" }] });

function rig() {
  const opened = [];
  const oc = {
    runEphemeralSession: async (opts) => {
      opened.push(opts);
      const agent = opts.agent ?? "title"; // the primitive's own default
      if (agent === "title") return { ok: true, text: "Tracker sorter tool-call schema triage", sid: "s" };
      return { ok: true, text: SORT_JSON, sid: "s" };
    },
  };
  const runner = createKnowledgeRunner({
    runEphemeral: (a) => runEphemeral({ ...a, deps: { ...a.deps, activeStore: fakeStore(), resolveModel: async () => null } }),
    oc,
    configGet: async () => ({}),
    backgroundBudget: { check: async () => ({ ok: true }), record: async () => {} },
  });
  return { opened, ask: askThroughRunner(runner, { workType: "tracker-triage" }) };
}

test("the tracker's ask gets the model's answer to its prompt, not a thread title", async () => {
  const { ask } = rig();
  const r = await ask("Sort these items. Answer with JSON only.");
  assert.equal(r.ok, true);
  assert.equal(r.text, SORT_JSON);
});

test("the learning class runs on an agent that answers the instruction, with every tool denied", async () => {
  const { ask, opened } = rig();
  await ask("p");
  assert.equal(opened.length, 1);
  assert.equal(opened[0].agent, "general");
  assert.equal(opened[0].denyTools, true);
});

// The reply check on the same production path (spec: docs/reviews/2026-12-08-fix-design-tracker-structured-answer.md): a reply the parser can't read is
// asked again at once, on the runner's next tier, instead of waiting 30 minutes for the next pass.
function scripted(replies, { refuseSecond = false } = {}) {
  const tiers = [];
  const oc = { runEphemeralSession: async () => ({ ok: true, text: replies[Math.min(tiers.length - 1, replies.length - 1)], sid: "s" }) };
  const runner = createKnowledgeRunner({
    runEphemeral: (a) => runEphemeral({ ...a, deps: { ...a.deps, activeStore: fakeStore(), resolveModel: async ({ tier }) => (tiers.push(tier), { providerID: "p", modelID: tier }) } }),
    oc,
    configGet: async () => ({}),
    backgroundBudget: { check: async ({ model }) => (refuseSecond && model?.modelID === "mid" ? { ok: false, reason: "window-busy" } : { ok: true }), record: async () => {} },
  });
  return { tiers, ask: makeTrackerAsk(runner) };
}
const LIST = JSON.stringify([{ item: 1, priority: "high" }]);

test("a reply that is not a list is asked again once on the next tier, and the second reply is the answer", async () => {
  const { ask, tiers } = scripted(["Tracker sorter schema triage", LIST]);
  const r = await ask("Sort these.", { kind: "sort" });
  assert.deepEqual(tiers, ["nano", "mid"]);
  assert.deepEqual(r, { ok: true, text: LIST });
});

test("a reply that already reads is not asked again", async () => {
  const { ask, tiers } = scripted([LIST]);
  assert.equal((await ask("Sort these.", { kind: "sort" })).ok, true);
  assert.deepEqual(tiers, ["nano"]);
});

test("a list with one entry that breaks the format is taken as it is: the good entries stand and the engine logs the bad one", async () => {
  const text = JSON.stringify([{ item: 1, comment: "" }, { item: 2, comment: "still going?" }]);
  const { ask, tiers } = scripted([text]);
  assert.deepEqual(await ask("Chase these.", { kind: "chase" }), { ok: true, text });
  assert.deepEqual(tiers, ["nano"]);
});

test("a prose reply to the chaser is asked again like the sorter's", async () => {
  const { ask, tiers } = scripted(["Chasing stalled items", JSON.stringify([{ item: 1, comment: "still going?" }])]);
  assert.equal((await ask("Chase these.", { kind: "chase" })).ok, true);
  assert.deepEqual(tiers, ["nano", "mid"]);
});

test("when the retry also fails the answer is a failure that still carries the last reply, so the engine can log it", async () => {
  const { ask, tiers } = scripted(["a title", "another title"]);
  const r = await ask("Sort these.", { kind: "sort" });
  assert.deepEqual(tiers, ["nano", "mid"], "once, never more");
  assert.deepEqual(r, { ok: false, code: "schema-invalid", text: "another title" });
});

test("when the budget refuses the retry the answer is a budget refusal, not a discarded reply", async () => {
  const { ask } = scripted(["a title", LIST], { refuseSecond: true });
  const r = await ask("Sort these.", { kind: "sort" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "budget");
});

test("without a kind nothing is checked: the reply is taken as it comes", async () => {
  const { ask, tiers } = scripted(["a title"]);
  assert.deepEqual(await ask("p"), { ok: true, text: "a title" });
  assert.deepEqual(tiers, ["nano"]);
});
