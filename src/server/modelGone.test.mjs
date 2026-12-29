// A model saved earlier (spec 2026-12-29-no-auto-model §3).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createModelGone } from "./modelGone.mjs";

const sonnet = { providerID: "anthropic", id: "claude-sonnet-5", name: "Claude Sonnet 5", status: "active" };
const opus = { providerID: "anthropic", id: "claude-opus-5", status: "active" };

function gone({ models = [sonnet, opus], config = {}, ...deps } = {}) {
  return createModelGone({
    listModels: async () => {
      if (models instanceof Error) throw models;
      return models;
    },
    configGet: async () => config,
    ...deps,
  });
}

const atLimit = () => [{ providerIDs: ["anthropic"], kind: "subscription", windows: [{ kind: "5h", pct: 100, resetsAt: Date.now() + 3_600_000 }] }];

test("gone or unticked is named by its key; a model at its limit is still there", async () => {
  const g = gone({ config: { deactivatedSubagents: ["anthropic/claude-opus-5"] }, listSnapshots: atLimit });
  assert.equal(await g.unavailable("openai/gone-1"), "openai/gone-1");
  assert.equal(await g.unavailable({ providerID: "anthropic", modelID: "claude-opus-5" }), "anthropic/claude-opus-5");
  assert.equal(await g.unavailable("anthropic/claude-sonnet-5"), null);
});

test("a signed-out provider's model is named; an unreadable list says nothing", async () => {
  const signedOut = gone({ providerHealthState: () => "unauthorized" });
  assert.equal(await signedOut.unavailable("anthropic/claude-sonnet-5"), "Claude Sonnet 5");
  assert.equal(await gone({ models: new Error("down") }).unavailable("openai/gone-1"), null);
});

test("a model missing from a list that isn't complete yet is not reported gone", async () => {
  let settlesIn = 60_000;
  const models = [opus]; // sonnet's provider hasn't finished loading
  const g = gone({ models, settlesInMs: () => settlesIn });
  assert.equal(await g.unavailable("anthropic/claude-sonnet-5"), null);
  settlesIn = 0;
  assert.equal(await g.unavailable("anthropic/claude-sonnet-5"), "anthropic/claude-sonnet-5");
});
