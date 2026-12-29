// The user's provider order (spec 2026-12-29-no-auto-model §5 and §9 item 10): effective order, list, save. Fakes only.

import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createProviderOrder, effectiveOrder, CHANGED, INCOMPLETE, UNREADABLE, HIDDEN_WORK } from "./providerOrder.mjs";
import { TASK_CLASSES, defaultResolveModel, getTaskClass } from "./backgroundModelRunner.mjs";
import { createModelChoice } from "./modelChoice.mjs";

const model = (providerID, id) => ({ providerID, id, name: id.toUpperCase(), limit: { context: 200_000 }, capabilities: { output: ["text"] } });

function world({ config = {}, connected = ["zeta", "anthropic", "openai"], subscriptions = ["openai"] } = {}) {
  const w = {
    config: { ...config },
    connected: [...connected],
    anonymous: [],
    models: [model("anthropic", "claude-haiku-4"), model("anthropic", "claude-sonnet-4"), model("openai", "claude-sonnet-4"), model("zeta", "claude-opus-4")],
    limited: [],
    writes: [],
    events: [],
    down: false,
  };
  const choice = createModelChoice({
    listModels: async () => w.models,
    configGet: async () => w.config,
    providerHealthState: (id) => (w.limited.includes(id) ? "rate-limited" : "working"),
  });
  w.api = createProviderOrder({
    getProviders: async () => ({ connected: w.connected, all: [{ id: "anthropic", name: "Anthropic" }], unavailable: w.down }),
    userProviderIds: async () => w.connected.filter((id) => !w.anonymous.includes(id)),
    readRows: choice.readRows,
    configGet: async () => ({ ...w.config }),
    configUpdate: async (patch) => {
      w.writes.push(patch);
      w.config = { ...w.config, ...patch };
    },
    subscriptionIds: async () => new Set(subscriptions),
    adapterForProviderID: (id) => (id === "anthropic" ? "claude" : null),
    publish: (e) => w.events.push(e.kind),
  });
  return w;
}

test("never set: subscriptions first, in each group the default model's provider first, then by id", () => {
  const connected = ["d", "c", "b", "a"];
  assert.deepEqual(effectiveOrder({ connected, subscriptions: new Set(["d", "c"]), defaultProvider: "d" }), ["d", "c", "a", "b"]);
  assert.deepEqual(effectiveOrder({ connected, subscriptions: new Set(["c"]), defaultProvider: "b" }), ["c", "b", "a", "d"]);
});

test("saved: newly connected last, disconnected not listed", () => {
  assert.deepEqual(effectiveOrder({ connected: ["a", "new", "b"], stored: ["b", "gone", "a"] }), ["b", "a", "new"]);
});

test("list: the effective order with read-only facts, and what each kind of work would use", async () => {
  const w = world();
  const out = await w.api.list();
  assert.equal(out.custom, false);
  assert.deepEqual(out.providers, [
    { id: "openai", name: "openai", billing: "subscription", state: "ready" },
    { id: "anthropic", name: "Anthropic", billing: "unknown", state: "ready" },
    { id: "zeta", name: "zeta", billing: "pay-per-token", state: "ready" },
  ]);
  assert.deepEqual(out.work.map((r) => r.id), HIDDEN_WORK.map((r) => r.id));
  const rules = out.work.find((r) => r.id === "rules");
  assert.deepEqual(rules, {
    id: "rules",
    name: "Writing rules and skills",
    strength: "strong",
    model: { key: "zeta/claude-opus-4", name: "CLAUDE-OPUS-4", providerID: "zeta" },
    passedOver: [
      { providerID: "openai", reason: "not-strong-enough" },
      { providerID: "anthropic", reason: "not-strong-enough" },
    ],
  });
  assert.equal(w.writes.length, 0);
});

test("a provider nobody set up is not listed and gets no work, until someone signs in to it", async () => {
  const w = world();
  w.anonymous = ["zeta"];
  const out = await w.api.list();
  assert.deepEqual(out.providers.map((p) => p.id), ["openai", "anthropic"]);
  assert.equal(out.work.find((r) => r.id === "rules").model, null, "zeta has the only strong model");
  assert.ok((await w.api.inputs()).candidates.every((c) => c.providerID !== "zeta"));
  w.anonymous = [];
  assert.equal((await w.api.list()).work.find((r) => r.id === "rules").model.providerID, "zeta");
});

test("every task class has a row, except the upgrade's one test turn", () => {
  const listed = HIDDEN_WORK.flatMap((r) => r.classes);
  assert.deepEqual([...listed, "upgrade-verify"].sort(), Object.keys(TASK_CLASSES).sort());
});

test("save: stores the whole order, keeps a disconnected id at the end, hints a re-read", async () => {
  const w = world({ config: { providerOrder: ["gone", "openai"] } });
  const { version } = await w.api.list();
  const out = await w.api.save({ order: ["zeta", "anthropic", "openai"], version });
  assert.equal(out.ok, true);
  assert.deepEqual(w.config.providerOrder, ["zeta", "anthropic", "openai", "gone"]);
  assert.deepEqual(w.events, ["models.updated"]);
  const after = await w.api.list();
  assert.equal(after.version, out.version);
  assert.equal(after.custom, true);
  assert.deepEqual(after.providers.map((p) => p.id), ["zeta", "anthropic", "openai"]);
});

test("save refuses and writes nothing: a stale version, a duplicate, a missing or an unknown id", async () => {
  const w = world();
  const { version } = await w.api.list();
  const refusals = [
    [{ order: ["openai", "openai", "zeta"], version }, { ok: false, error: INCOMPLETE }],
    [{ order: ["openai", "zeta"], version }, { ok: false, error: INCOMPLETE }],
    [{ order: ["openai", "zeta", "nope"], version }, { ok: false, error: INCOMPLETE }],
    [{ version }, { ok: false, error: INCOMPLETE }],
    [{ order: ["openai", "anthropic", "zeta"], version: "old" }, { ok: false, error: CHANGED, stale: true }],
  ];
  for (const [input, expected] of refusals) assert.deepEqual(await w.api.save(input), expected);
  w.down = true;
  assert.deepEqual(await w.api.save({ order: ["openai", "anthropic", "zeta"] }), { ok: false, error: UNREADABLE });
  assert.equal(w.writes.length, 0);
  assert.equal(w.events.length, 0);
});

test("unreadable providers: a safe sentence with empty lists", async () => {
  const w = world();
  w.down = true;
  assert.deepEqual(await w.api.list(), { providers: [], work: [], custom: false, error: UNREADABLE });
});

test("the preview equals the next run when nothing changed, before and after a reorder and a limit", async () => {
  const w = world();
  const check = async () => {
    const { work } = await w.api.list();
    for (const row of work) {
      for (const taskClass of HIDDEN_WORK.find((r) => r.id === row.id).classes) {
        const meta = getTaskClass(taskClass);
        const run = await defaultResolveModel({ taskClass, tier: meta.tier, meta }, { inputs: w.api.inputs });
        assert.equal(`${run.providerID}/${run.modelID}`, row.model.key, taskClass);
      }
    }
    return work.map((r) => r.model.key);
  };
  const first = await check();
  await w.api.save({ order: ["anthropic", "openai", "zeta"] });
  const second = await check();
  assert.notDeepEqual(second, first);
  w.limited.push("anthropic");
  assert.notDeepEqual(await check(), second);
});
