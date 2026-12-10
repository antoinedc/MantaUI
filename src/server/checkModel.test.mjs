import { test } from "node:test";
import assert from "node:assert/strict";
import { createCheckModelResolver } from "./checkModel.mjs";
import { TASK_CLASSES, resolveModelForClass } from "./backgroundModelRunner.mjs";

// a router stand-in over the approved models: the highest-ranked one that isn't excluded
const router = (approved, calls = []) => async (taskClass, { excludeEndpointKeys }) => {
  calls.push({ taskClass, excludeEndpointKeys });
  const m = approved.find((a) => !excludeEndpointKeys.includes(`${a.providerID}/${a.id}`));
  return m ?? null;
};
const OPENAI = { providerID: "acme-ai", id: "large-1" };
const GOOGLE = { providerID: "other-ai", id: "medium-2" };

test("another approved model than the one being checked is preferred (the author's model is excluded from the router's candidates)", async () => {
  const calls = [];
  const resolve = createCheckModelResolver({ resolveForClass: router([OPENAI, GOOGLE], calls) });
  assert.equal(await resolve({ taskClass: "agent-script-review", excludeModel: "acme-ai/large-1" }), "other-ai/medium-2");
  assert.deepEqual(calls, [{ taskClass: "agent-script-review", excludeEndpointKeys: ["acme-ai/large-1"] }]);
  assert.equal(await resolve({ taskClass: "agent-rule-check", excludeModel: "other-ai/medium-2" }), "acme-ai/large-1");
});

test("several models can be avoided at once (the Architect round's and the run's); with none else the check runs on one of them", async () => {
  const calls = [];
  const THIRD = { providerID: "third-ai", id: "small-3" };
  const resolve = createCheckModelResolver({ resolveForClass: router([OPENAI, GOOGLE, THIRD], calls) });
  assert.equal(await resolve({ taskClass: "agent-trial-grade", excludeModel: ["acme-ai/large-1", "other-ai/medium-2"] }), "third-ai/small-3");
  assert.deepEqual(calls[0].excludeEndpointKeys, ["acme-ai/large-1", "other-ai/medium-2"]);
  const two = createCheckModelResolver({ resolveForClass: router([OPENAI, GOOGLE], []) });
  assert.equal(await two({ taskClass: "agent-trial-grade", excludeModel: ["acme-ai/large-1", "other-ai/medium-2"] }), "acme-ai/large-1");
  assert.equal(await two({ taskClass: "agent-trial-grade", excludeModel: ["acme-ai/large-1", null, "x"] }), "other-ai/medium-2");
});

test("only one usable model, and it is the author's: the check runs on it", async () => {
  const calls = [];
  const resolve = createCheckModelResolver({ resolveForClass: router([OPENAI], calls) });
  assert.equal(await resolve({ taskClass: "agent-script-review", excludeModel: "acme-ai/large-1" }), "acme-ai/large-1");
  assert.deepEqual(calls.map((c) => c.excludeEndpointKeys), [["acme-ai/large-1"], []], "asked without the exclusion only after finding no other");
});

test("the author's model unknown (Auto, nothing pinned): one plain ask", async () => {
  const calls = [];
  const resolve = createCheckModelResolver({ resolveForClass: router([GOOGLE], calls) });
  for (const none of [null, undefined, "", "  ", "not-a-ref"]) assert.equal(await resolve({ taskClass: "agent-rule-check", excludeModel: none }), "other-ai/medium-2");
  assert.ok(calls.every((c) => c.excludeEndpointKeys.length === 0));
});

test("no approved model can run (nothing, a refusal verdict, a throw): null, never a throw", async () => {
  const warn = () => {};
  for (const resolveForClass of [async () => null, async () => ({ ok: false, code: "no-healthy-endpoint" }), async () => { throw new Error("router down"); }, async () => ({ providerID: "x" })]) {
    assert.equal(await createCheckModelResolver({ resolveForClass, log: { warn } })({ taskClass: "agent-script-review", excludeModel: "a/b" }), null);
  }
});

test("the checks are classes of the background router: a strength each (the strongest band for script and change checks, the middle for a rule and a trial grader), resolution only", () => {
  for (const [name, tier] of [["agent-script-review", "deep"], ["agent-change-review", "deep"], ["agent-rule-check", "mid"], ["agent-trial-grade", "mid"]]) {
    assert.equal(TASK_CLASSES[name].tier, tier, name);
    assert.equal(TASK_CLASSES[name].resolutionOnly, true, name);
    assert.notEqual(TASK_CLASSES[name].strict, true, name);
  }
});

test("resolveModelForClass passes the excluded endpoints on to the router", async () => {
  let seen;
  await resolveModelForClass("agent-rule-check", { resolveModel: async (a) => ((seen = a), null), excludeEndpointKeys: ["a/b"] });
  assert.deepEqual(seen.excludeEndpointKeys, ["a/b"]);
  assert.equal(seen.tier, "mid");
});
