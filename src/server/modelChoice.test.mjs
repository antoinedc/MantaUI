// The models something new may run on (spec 2026-12-29-no-auto-model §2).

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createModelChoice } from "./modelChoice.mjs";

const NOW = new Date(2026, 11, 29, 9, 0).getTime();
const sonnet = {
  providerID: "anthropic",
  id: "claude-sonnet-5",
  status: "active",
  limit: { context: 1_000_000 },
  capabilities: { input: ["text", "image", "pdf"] },
  variants: [{ id: "low" }, { id: "high" }],
};
const opus = { providerID: "anthropic", id: "claude-opus-5", status: "active" };
const mystery = { providerID: "openai", id: "mystery-1", status: "active" };

function choice({ models = [sonnet, opus, mystery], config = {}, ...deps } = {}) {
  return createModelChoice({
    listModels: async () => {
      if (models instanceof Error) throw models;
      return models;
    },
    configGet: async () => config,
    now: () => NOW,
    ...deps,
  });
}

const atLimit = () => [
  { providerIDs: ["anthropic"], kind: "subscription", windows: [{ kind: "5h", pct: 100, resetsAt: new Date(2026, 11, 29, 14, 0).getTime() }] },
];

describe("listChoices", () => {
  test("a row carries what is known and leaves out what isn't", async () => {
    const c = choice({ priceReader: async () => (m) => (m.id === sonnet.id ? { input: 4, output: 20 } : null) });
    const [first, , last] = await c.listChoices();
    assert.equal(
      first.line,
      "anthropic/claude-sonnet-5 · balanced · 1M context · $4 in / $20 out · images, pdf · effort low|high · " +
        "good for: Most feature implementation, Code review and bug fixes, Multi-file edits · usable",
    );
    assert.equal(last.line, "openai/mystery-1 · usable");
  });

  test("only the models the user left ticked", async () => {
    const c = choice({ config: { deactivatedSubagents: ["anthropic/claude-opus-5"] } });
    assert.deepEqual((await c.listChoices()).map((r) => r.key), ["anthropic/claude-sonnet-5", "openai/mystery-1"]);
  });

  test("rows follow the user's provider order, a provider's own rows staying as they were", async () => {
    const c = choice({ providerOrder: async () => ["openai", "anthropic"] });
    assert.deepEqual((await c.listChoices()).map((r) => r.key), ["openai/mystery-1", "anthropic/claude-sonnet-5", "anthropic/claude-opus-5"]);
  });

  test("a model at its limit says until when; a signed-out provider says so", async () => {
    const c = choice({ listSnapshots: atLimit, providerHealthState: (p) => (p === "openai" ? "unauthorized" : "working") });
    const rows = await c.listChoices();
    assert.match(rows[0].line, / · at its limit until 14:00$/);
    assert.equal(rows[2].line, "openai/mystery-1 · signed out");
  });

  test("the list is capped at 25 rows, 8 a provider, and says how many are left", async () => {
    const models = ["a", "b", "c", "d"].flatMap((providerID) => Array.from({ length: 10 }, (_, i) => ({ providerID, id: `m-${i}` })));
    const text = (await choice({ models }).describeChoices()).split("\n");
    assert.equal(text.length, 26);
    assert.equal(text.filter((l) => l.startsWith("a/")).length, 8);
    assert.equal(text.filter((l) => l.startsWith("d/")).length, 1);
    assert.equal(text[25], "+15 more");
  });

  test("with one provider its rows aren't cut to 8", async () => {
    const models = Array.from({ length: 10 }, (_, i) => ({ providerID: "a", id: `m-${i}` }));
    assert.equal((await choice({ models }).describeChoices()).split("\n").length, 10);
  });

  test("nothing connected is said in words", async () => {
    assert.equal(await choice({ models: [] }).describeChoices(), "No model is connected yet.");
  });
});

describe("requireModel", () => {
  test("an exact key, a unique id and a unique loose name are accepted", async () => {
    const c = choice();
    for (const q of ["anthropic/claude-opus-5", "claude-opus-5", "opus", { providerID: "anthropic", modelID: "claude-opus-5" }]) {
      assert.deepEqual(await c.requireModel(q), { model: "anthropic/claude-opus-5" });
    }
  });

  test("none named is refused with the models that can run", async () => {
    const r = await choice().requireModel(null);
    assert.equal(r.ok, false);
    assert.equal(r.code, "model_required");
    assert.match(r.error, /^Name the model this should run on\. You can use:\nanthropic\/claude-sonnet-5 · /);
  });

  test("a name several models match is unknown, never silently one of them", async () => {
    const r = await choice().requireModel("claude");
    assert.equal(r.code, "model_unknown");
    assert.match(r.error, /^claude isn't a model you can use here\. Closest: anthropic\/claude-sonnet-5, anthropic\/claude-opus-5\. You can use:/);
  });

  test("a model that can't run now is refused, except at its limit for something that runs later", async () => {
    const c = choice({ listSnapshots: atLimit });
    const r = await c.requireModel("opus");
    assert.equal(r.code, "model_unusable");
    assert.equal(r.error, "anthropic/claude-opus-5 can't run now: at its limit until 14:00. Pick another:\nopenai/mystery-1 · usable");
    assert.deepEqual(await c.requireModel("opus", { acceptAtLimit: true }), { model: "anthropic/claude-opus-5" });
  });

  test("no model connected, and an unreadable list", async () => {
    assert.deepEqual(await choice({ models: [] }).requireModel("opus"), { ok: false, code: "model_required", error: "No model is connected yet." });
    assert.deepEqual(await choice({ models: new Error("down") }).requireModel("opus"), {
      ok: false,
      code: "models_unavailable",
      error: "Couldn't read the model list. Try again.",
    });
  });
});
