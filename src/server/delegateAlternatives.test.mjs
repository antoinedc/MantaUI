// suggestAlternativeModels / resolveRoutableModel (delegate.mjs): Auto's choices with one provider left out, and a typed model name matched against
// the usable models (docs/superpowers/specs/2026-12-18-pinned-go-model-at-limit-ask.md FR-003, FR-004).
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveRoutableModel, suggestAlternativeModels } from "./delegate.mjs";

const M = (providerID, id, name = id) => ({ providerID, id, name, status: "active", enabled: true });
const CATALOG = [M("opencode-go", "gpt-6-luna", "GPT-6 Luna"), M("opencode-go", "kimi-k3", "Kimi K3"), M("anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5"), M("openai", "gpt-6.2-sol", "GPT-6.2 Sol"), M("google", "gemini-4", "Gemini 4")];

// a router that prefers the first model of the catalog it is given, and records what it was given
function deps(over = {}) {
  const seen = [];
  return {
    seen,
    d: {
      listModels: async () => CATALOG,
      configGet: async () => ({ modelRouting: { enabled: true } }),
      routingServices: {},
      chooseSubagentModel: ({ catalog }) => {
        seen.push(catalog.map((m) => `${m.providerID}/${m.id}`));
        const m = catalog[0];
        return m ? { providerID: m.providerID, modelID: m.id } : null;
      },
      ...over,
    },
  };
}

test("suggestAlternativeModels: the router's best two over the usable models with the excluded provider left out, and every model's name", async () => {
  const { d, seen } = deps();
  const out = await suggestAlternativeModels({ excludeProvider: "opencode-go", agent: "tech-lead" }, d);
  assert.deepEqual(out.keys, ["anthropic/claude-sonnet-5-5", "openai/gpt-6.2-sol"]);
  assert.ok(seen.every((c) => c.every((k) => !k.startsWith("opencode-go/"))), "no Go model is ever offered to the router");
  assert.deepEqual(seen[1], ["openai/gpt-6.2-sol", "google/gemini-4"], "the second pick is made without the first");
  assert.equal(out.names["opencode-go/gpt-6-luna"], "GPT-6 Luna");
  assert.equal(out.names["anthropic/claude-sonnet-5-5"], "Claude Sonnet 5.5");
});

test("suggestAlternativeModels: nothing when the router names nothing (Auto routing off) or only Go models are usable; a router failure ends the list", async () => {
  assert.deepEqual((await suggestAlternativeModels({ excludeProvider: "opencode-go" }, deps({ chooseSubagentModel: () => null }).d)).keys, []);
  assert.deepEqual((await suggestAlternativeModels({ excludeProvider: "opencode-go" }, deps({ listModels: async () => CATALOG.slice(0, 2) }).d)).keys, []);
  let n = 0;
  const flaky = deps({
    chooseSubagentModel: ({ catalog }) => {
      if (++n === 2) throw Object.assign(new Error("no healthy endpoint"), { code: "no-healthy-endpoint" });
      return { providerID: catalog[0].providerID, modelID: catalog[0].id };
    },
  }).d;
  assert.deepEqual((await suggestAlternativeModels({ excludeProvider: "opencode-go" }, flaky)).keys, ["anthropic/claude-sonnet-5-5"]);
  // a router that hands back a model of the excluded provider is not a choice
  assert.deepEqual((await suggestAlternativeModels({ excludeProvider: "opencode-go" }, deps({ chooseSubagentModel: () => ({ providerID: "opencode-go", modelID: "kimi-k3" }) }).d)).keys, []);
});

test("resolveRoutableModel: a typed name is matched against the usable models; no match throws the matcher's sentence", async () => {
  const { d } = deps();
  assert.equal(await resolveRoutableModel("claude-sonnet-5-5", d), "anthropic/claude-sonnet-5-5");
  await assert.rejects(() => resolveRoutableModel("zzzz nothing", d), /No model matched "zzzz nothing"/);
});
