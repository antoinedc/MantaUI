// BET-1490: shared fail-fast guard — must stay the first import (see ctoTestGuard.mjs).
import "./ctoTestGuard.mjs";

// src/server/ctoSessions.test.mjs — BET-1378 ephemeral session runner (§3.1),
// task classes + cascade (§12.3), context budgets, active-set, reaper. Pure
// logic only — injected oc/engineState, no live tmux/opencode/network.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TASK_CLASSES,
  TIER_TO_ROUTER_TIER,
  getTaskClass,
  escalateTier,
  estimateTokens,
  assembleContext,
  formatFactsBlock,
  factAgeLabel,
  addActive,
  removeActive,
  sessionCreatedMs,
  selectReapCandidates,
  createEphemeralReaper,
  runEphemeral,
} from "./ctoSessions.mjs";
import { allow, fakeEngineState } from "./backgroundModelRunnerFixtures.mjs";

// The resolveModel is injected in unit tests; modelID carries the ROUTER tier
// so the cascade's escalation is observable without touching the real router.
function tierModelResolver() {
  return async ({ tier }) => ({ providerID: "p", modelID: TIER_TO_ROUTER_TIER[tier] ?? tier });
}

// ---------------------------------------------------------------------------
// Task classes (§12.3)
// ---------------------------------------------------------------------------

test("getTaskClass returns the literal §12.3 table (tier + budget)", () => {
  assert.equal(getTaskClass("ambient-summarize").tier, "nano");
  assert.equal(getTaskClass("ambient-summarize").contextBudget, 4000);
  assert.equal(getTaskClass("gatekeeper").tier, "nano");
  assert.equal(getTaskClass("worthiness").tier, "nano");
  assert.equal(getTaskClass("digest-compose").tier, "mid");
  assert.equal(getTaskClass("digest-compose").contextBudget, 12000);
  assert.equal(getTaskClass("suggest").tier, "mid");
  assert.equal(getTaskClass("spawn").contextBudget, 8000);
});

test("getTaskClass rejects an unknown class", () => {
  assert.throws(() => getTaskClass("nope"), /unknown task class/);
});

test("escalation: only ambient (nano) classes escalate exactly one tier", () => {
  assert.equal(escalateTier("nano"), "mid");
  assert.equal(escalateTier("mid"), null);
});

test("router-tier mapping never hardcodes a model", () => {
  assert.equal(TIER_TO_ROUTER_TIER.nano, "fast");
  assert.equal(TIER_TO_ROUTER_TIER.mid, "balanced");
});

// ---------------------------------------------------------------------------
// Context budgets (§12.3) — pure truncation
// ---------------------------------------------------------------------------

test("assembleContext drops the LOWEST-priority blocks first", () => {
  const high = { priority: 3, text: "high " + "h".repeat(200) };
  const mid = { priority: 2, text: "mid " + "m".repeat(200) };
  const low = { priority: 1, text: "low " + "l".repeat(40000) }; // huge, lowest priority
  const out = assembleContext([high, mid, low], { taskClass: "ambient-summarize" });
  assert.ok(out.includes("high"));
  assert.ok(out.includes("mid"));
  assert.ok(!out.includes("low"), "lowest-priority block is dropped first");
});

test("assembleContext truncates a lone over-budget highest block rather than drop it", () => {
  const big = "x".repeat(100000); // way over ambient-summarize's 4k-token budget
  const out = assembleContext([{ priority: 3, text: big }], {
    taskClass: "ambient-summarize",
  });
  assert.ok(out.length > 0, "a lone over-budget block is truncated, never dropped");
  assert.ok(out.length <= 4000 * 4, "truncated to the class budget (1 token ≈ 4 chars)");
});

test("assembleContext keeps blocks in priority order when all fit", () => {
  const a = { priority: 1, text: "a" };
  const b = { priority: 5, text: "b" };
  const out = assembleContext([a, b], { taskClass: "spawn" });
  // spawn has an 8k budget — both tiny blocks fit; b (higher priority) is first
  assert.equal(out, "b\n\na");
});

test("estimateTokens is 4 chars per token", () => {
  assert.equal(estimateTokens("1234"), 1);
  assert.equal(estimateTokens("12345678"), 2);
  assert.equal(estimateTokens(""), 0);
});

test("factAgeLabel renders hours/days/months/years", () => {
  const now = Date.UTC(2026, 0, 2, 0, 0, 0);
  assert.equal(factAgeLabel(now - 3 * 3600_000, now), "3h");
  assert.equal(factAgeLabel(now - 2 * 24 * 3600_000, now), "2d");
  assert.equal(factAgeLabel(now - 45 * 24 * 3600_000, now), "1mo");
  assert.equal(factAgeLabel(now - 14 * 30 * 24 * 3600_000, now), "1y");
});

test("formatFactsBlock renders kind + statement + age lines under a header", () => {
  const now = 1000 * 3600_000;
  const block = formatFactsBlock(
    [
      { id: "cto:a", kind: "blocker", statement: "build is red", created: now - 2 * 3600_000, retention: 0.9 },
      { id: "cto:b", kind: "decision", statement: "moved to postgres", created: now - 5 * 3600_000, retention: 0.5 },
    ],
    { nowMs: now },
  );
  assert.ok(block);
  assert.equal(block.priority, 60);
  assert.ok(block.text.includes("[blocker] build is red (2h)"));
  assert.ok(block.text.includes("[decision] moved to postgres (5h)"));
  assert.ok(block.text.startsWith("Relevant project facts"));
});

test("formatFactsBlock sorts by retention desc, caps, and returns null on empty", () => {
  const now = 1000 * 3600_000;
  const many = Array.from({ length: 20 }, (_, i) => ({
    id: `cto:${i}`,
    kind: "status",
    statement: `fact ${i}`,
    created: now - 3600_000,
    retention: 20 - i,
  }));
  const block = formatFactsBlock(many, { cap: 15, nowMs: now });
  assert.equal(block.text.split("\n").filter((l) => l.startsWith("- [")).length, 15);
  assert.ok(block.text.indexOf("fact 19") < block.text.indexOf("fact 0"), "highest retention first");
  assert.equal(formatFactsBlock([], { nowMs: now }), null);
  assert.equal(formatFactsBlock([{ id: "x", kind: "status", statement: "", created: now }], { nowMs: now }), null);
});


// ---------------------------------------------------------------------------
// Active-set bookkeeping
// ---------------------------------------------------------------------------

test("addActive/removeActive dedupe and delete", () => {
  let set = addActive([], "s1");
  set = addActive(set, "s1");
  assert.deepEqual(set, ["s1"]);
  set = addActive(set, "s2");
  assert.deepEqual(set, ["s1", "s2"]);
  assert.deepEqual(removeActive(set, "s1"), ["s2"]);
  assert.deepEqual(removeActive(set, "s3"), ["s1", "s2"]);
});

// ---------------------------------------------------------------------------
// runEphemeral — lifecycle + cascade
// ---------------------------------------------------------------------------

test("runEphemeral records the session in the active set BEFORE prompting, then removes it", async () => {
  let activeDuringPrompt = null;
  const engineState = fakeEngineState();
  const oc = {
    async runEphemeralSession({ onCreated }) {
      await onCreated("sid-1");
      activeDuringPrompt = [...engineState.peek().activeEphemeral];
      return { text: "reply", sid: "sid-1" };
    },
  };
  const out = await runEphemeral({
    taskClass: "gatekeeper",
    context: [{ priority: 1, text: "hi" }],
    deps: { preflight: allow, oc, engineState, resolveModel: async () => null },
  });
  assert.equal(out.text, "reply");
  assert.deepEqual(activeDuringPrompt, ["sid-1"], "recorded BEFORE prompting");
  assert.deepEqual(
    engineState.peek().activeEphemeral ?? [],
    [],
    "removed from the active set after the run",
  );
});

test("runEphemeral removes the active-set entry on error (finally)", async () => {
  const engineState = fakeEngineState();
  const oc = {
    async runEphemeralSession({ onCreated }) {
      await onCreated("sid-err");
      throw new Error("boom");
    },
  };
  await assert.rejects(
    () =>
      runEphemeral({
        taskClass: "worthiness",
        context: [],
        deps: { preflight: allow, oc, engineState, resolveModel: async () => null },
      }),
    /boom/,
  );
  assert.deepEqual(
    engineState.peek().activeEphemeral ?? [],
    [],
    "active-set entry removed even though the session run errored",
  );
});

test("cascade fires ONCE and ONLY on validation failure, escalating nano→mid", async () => {
  const engineState = fakeEngineState();
  const calls = [];
  const oc = {
    async runEphemeralSession({ model, onCreated }) {
      calls.push(model?.modelID);
      await onCreated(`sid-${calls.length}`);
      return { text: `reply-${calls.length}`, sid: `sid-${calls.length}` };
    },
  };
  let validateCalls = 0;
  const validate = async () => {
    validateCalls += 1;
    return validateCalls >= 2; // first attempt fails → cascade once
  };
  const modelFor = tierModelResolver();
  const out = await runEphemeral({
    taskClass: "ambient-summarize",
    context: [],
    deps: {
      preflight: allow,
      oc,
      engineState,
      resolveModel: modelFor,
      validate,
    },
  });
  assert.equal(calls.length, 2, "exactly one escalation");
  assert.equal(calls[0], "fast", "first attempt on nano → cheapest fast");
  assert.equal(calls[1], "balanced", "escalated one tier to mid → balanced");
  assert.equal(out.text, "reply-2");
  assert.equal(out.tier, "mid");
});

test("cascade does NOT fire a third attempt when validation keeps failing (at most once)", async () => {
  const engineState = fakeEngineState();
  const calls = [];
  const oc = {
    async runEphemeralSession({ onCreated }) {
      calls.push(true);
      await onCreated(`sid-${calls.length}`);
      return { text: "x", sid: `sid-${calls.length}` };
    },
  };
  const out = await runEphemeral({
    taskClass: "ambient-summarize",
    context: [],
    deps: { preflight: allow, oc, engineState, resolveModel: async () => null, validate: async () => false },
  });
  assert.equal(calls.length, 2, "two attempts at most");
  assert.equal(out.text, "x", "returns the last (still low-confidence) result");
});

test("cascade does NOT fire when validation passes on the first attempt", async () => {
  const engineState = fakeEngineState();
  const calls = [];
  const oc = {
    async runEphemeralSession({ onCreated }) {
      calls.push(true);
      await onCreated("sid-1");
      return { text: "fresh", sid: "sid-1" };
    },
  };
  const out = await runEphemeral({
    taskClass: "worthiness",
    context: [],
    deps: { preflight: allow, oc, engineState, resolveModel: async () => null, validate: async () => true },
  });
  assert.equal(calls.length, 1);
  assert.equal(out.text, "fresh");
});

test("cascade does NOT escalate a mid-tier class on validation failure", async () => {
  const engineState = fakeEngineState();
  const calls = [];
  const oc = {
    async runEphemeralSession({ onCreated }) {
      calls.push(true);
      await onCreated("sid-1");
      return { text: "x", sid: "sid-1" };
    },
  };
  const modelFor = tierModelResolver();
  const out = await runEphemeral({
    taskClass: "digest-compose", // mid tier — no escalation allowed
    context: [],
    deps: { preflight: allow, oc, engineState, resolveModel: modelFor, validate: async () => false },
  });
  assert.equal(calls.length, 1, "mid tier never cascades");
  assert.equal(out.tier, "mid");
});

test("runEphemeral throws when no oc client is injected", async () => {
  await assert.rejects(
    () => runEphemeral({ taskClass: "suggest", context: [], deps: {} }),
    /requires deps\.oc/,
  );
});

// ---------------------------------------------------------------------------
// Reaper (§3.1)
// ---------------------------------------------------------------------------

test("sessionCreatedMs reads opencode session time", () => {
  assert.equal(sessionCreatedMs({ time: { created: 123 } }), 123);
  assert.equal(sessionCreatedMs({ time: { updated: 456 } }), 456);
  assert.equal(sessionCreatedMs({ time: 789 }), 789);
  assert.equal(sessionCreatedMs({ created: 1000 }), 1000);
  assert.equal(sessionCreatedMs({}), null);
});

test("selectReapCandidates: age + active-set + prefix", () => {
  const nowMs = 1_000_000_000_000;
  const old = nowMs - 40 * 60 * 1000; // 40 min
  const sessions = [
    { id: "a", title: "cto:gatekeeper", time: { created: old } },
    { id: "b", title: "cto:worthiness", time: { created: old } }, // in active
    { id: "c", title: "cto:suggest", time: { created: nowMs - 5 * 60 * 1000 } }, // recent
    { id: "d", title: "not-cto", time: { created: old } }, // wrong prefix
    { id: "e", title: "cto:spawn" }, // undatable
  ];
  const doomed = selectReapCandidates({
    sessions,
    activeSet: ["b"],
    nowMs,
    maxAgeMs: 30 * 60 * 1000,
    prefix: "cto:",
  });
  assert.deepEqual(doomed, ["a"]);
});

test("reaper tick lists, selects and deletes only orphans", async () => {
  const nowMs = 1_000_000_000_000;
  const old = nowMs - 40 * 60 * 1000;
  const deleted = [];
  const engineState = fakeEngineState({ activeEphemeral: ["active-session"] });
  const reaper = createEphemeralReaper({
    listSessions: async () => [
      { id: "orphan", title: "cto:gatekeeper", time: { created: old } },
      { id: "active-session", title: "cto:worthiness", time: { created: old } },
      { id: "fresh", title: "cto:suggest", time: { created: nowMs - 5 * 60 * 1000 } },
    ],
    deleteSession: async (id) => {
      deleted.push(id);
    },
    engineState,
    now: () => nowMs,
  });
  const doomed = await reaper.tick();
  assert.deepEqual(doomed, ["orphan"]);
  assert.deepEqual(deleted, ["orphan"]);
});

test("reaper tolerates list/delete/state failures without throwing", async () => {
  const reaper = createEphemeralReaper({
    listSessions: async () => {
      throw new Error("list failed");
    },
    deleteSession: async () => {
      throw new Error("delete failed");
    },
    engineState: fakeEngineState(),
    now: () => Date.now(),
  });
  const doomed = await reaper.tick(); // must not throw
  assert.deepEqual(doomed, []);
});

test("createEphemeralReaper requires listSessions + deleteSession", () => {
  assert.throws(() => createEphemeralReaper(), /requires listSessions/);
});

// ---------------------------------------------------------------------------
// BET-1535 (S3) — fail closed: the router's typed health verdict must reach
// the CTO run and fail it, instead of dispatching on the box default. The
// resolver below is built EXACTLY like defaultResolveModel's wiring (real
// chooseSubagentModel + services bearing the provider-health state) but with
// an injected catalogue, so no live opencode is touched.
// ---------------------------------------------------------------------------

// @ts-expect-error — server .mjs has no bundled declarations.
import { _normalizeProviderModel } from "./opencode.mjs";
// @ts-expect-error — the real subagent routing wrapper (module-level import).
import { chooseSubagentModel } from "./delegate.mjs";
// @ts-expect-error — the snapshots reader-shape helper under test.
import { readSnapshotsForRouting } from "./ctoSessions.mjs";
// Shared routing-test fixtures (BET-1535 Block 3 — one factory, no per-file
// re-derivations for the duplication gate to flag).
import { rawProviderModel, routingServicesFor } from "./fixtures/routingTestFixtures.mjs";

// The resolver shape defaultResolveModel builds: the REAL router, the class
// tier forced through perAgent, no incumbent (a CTO run has none).
function routerResolver({ catalog, services }) {
  return async ({ taskClass, tier }) =>
    chooseSubagentModel({
      incumbent: null,
      catalog,
      policy: { perAgent: { [`cto:${taskClass}`]: TIER_TO_ROUTER_TIER[tier] } },
      agent: `cto:${taskClass}`,
      services,
    });
}

test("BET-1535: a CTO ephemeral run does not select an endpoint the router knows is excluded", async () => {
  // Same model on two providers; anthropic is CHEAPER (would win on cost) but
  // out of credit. The run must land on the healthy openai endpoint.
  const catalog = [
    _normalizeProviderModel("anthropic", "claude-haiku-4", rawProviderModel({ id: "claude-haiku-4", cost: { input: 1, output: 2, cache: { read: 0.3, write: 3 } } })),
    _normalizeProviderModel("openai", "claude-haiku-4", rawProviderModel({ id: "claude-haiku-4", cost: { input: 10, output: 20, cache: { read: 3, write: 30 } } })),
  ];
  const seenModels = [];
  const oc = {
    async runEphemeralSession({ model, onCreated }) {
      seenModels.push(model);
      await onCreated("sid-h");
      return { text: "reply", sid: "sid-h" };
    },
  };
  const out = await runEphemeral({
    taskClass: "gatekeeper",
    context: [],
    deps: {
      preflight: allow,
      oc,
      engineState: fakeEngineState(),
      resolveModel: routerResolver({
        catalog,
        services: routingServicesFor(catalog, { health: { anthropic: "out-of-credit" } }),
      }),
    },
  });
  assert.equal(out.text, "reply");
  assert.equal(seenModels.length, 1);
  assert.equal(seenModels[0]?.providerID, "openai", "the excluded (cheaper) endpoint must not be selected");
});

test("BET-1535: with every candidate excluded the run FAILS with code no-healthy-endpoint (no default dispatch, no escalation)", async () => {
  const catalog = [
    _normalizeProviderModel("anthropic", "claude-haiku-4", rawProviderModel({ id: "claude-haiku-4" })),
  ];
  let prompted = 0;
  let validated = 0;
  const oc = {
    async runEphemeralSession() {
      prompted += 1;
      return { text: "should never run", sid: "sid-x" };
    },
  };
  const out = await runEphemeral({
    taskClass: "gatekeeper",
    context: [],
    deps: {
      preflight: allow,
      oc,
      engineState: fakeEngineState(),
      validate: async () => {
        validated += 1;
        return true;
      },
      resolveModel: routerResolver({
        catalog,
        services: routingServicesFor(catalog, { health: { anthropic: "out-of-credit" } }),
      }),
    },
  });
  assert.equal(out.ok, false, "the run fails — it must not dispatch on the box default");
  assert.equal(out.code, "no-healthy-endpoint", "the typed verdict is the failure reason");
  assert.equal(prompted, 0, "no session was ever created on the dead default");
  assert.equal(validated, 0, "no validation ran — a health verdict does not cascade tiers");
});

// BET-1535 (W0, review Block 2): the composition root registers `snapshots` as
// the live READER FUNCTION, but buildRoutingServices consumes `deps.snapshots`
// only through Array.isArray guards — a function reads as ABSENT. The
// reader-shape contract is pinned here so the registration can never silently
// regress to inert.
test("readSnapshotsForRouting: a function-valued reader is called and yields the array the services build consumes", async () => {
  const snap = { providerIDs: ["p"], kind: "subscription", windows: [{ pct: 100 }], exhausted: true };
  // The registered shape (index.mjs): a reader function → called, awaited.
  assert.deepEqual(await readSnapshotsForRouting(() => [snap]), [snap]);
  assert.deepEqual(await readSnapshotsForRouting(async () => [snap]), [snap]);
  // Degradations: a rejecting reader, a non-array resolution, absent — all []
  assert.deepEqual(await readSnapshotsForRouting(async () => { throw new Error("usage down"); }), []);
  assert.deepEqual(await readSnapshotsForRouting(() => "not-an-array"), []);
  assert.deepEqual(await readSnapshotsForRouting(null), []);
  // Passthrough for an already-resolved array (never double-wrapped).
  assert.deepEqual(await readSnapshotsForRouting([snap]), [snap]);
  // THE consumer contract: the normalized array turns into account state; a
  // raw function would silently read as absent (the Block-2 bug).
  const { buildRoutingServices } = await import("./routingServices.mjs");
  const services = await buildRoutingServices({}, { snapshots: await readSnapshotsForRouting(() => [snap]) });
  assert.equal(services.accounts?.p?.exhausted, true, "function-valued reader must yield account state");
});

// ---------------------------------------------------------------------------
// Shared knowledge (spec 2026-11-16 §6.2): new task classes, strict routing,
// per-class timeouts, resolveModelForClass. Pure/injected only.
// ---------------------------------------------------------------------------

import {
  defaultResolveModel,
  resolveModelForClass,
  strictBandRefusal,
  EPHEMERAL_POLL_INTERVAL_MS,
  KNOWLEDGE_TITLE_PREFIX,
} from "./ctoSessions.mjs";


const OPUS = { providerID: "anthropic", modelID: "claude-opus-4" };
const winnerTrace = (score, widened = false) => ({
  target: { tier: "deep", floorTier: "fast", widened },
  winner: { quality: { score, basis: "family", known: true } },
});

test("knowledge task classes: tiers, budgets, timeouts, strictness", () => {
  const rows = {
    "knowledge-capture": ["nano", 8000, 90_000, undefined],
    "knowledge-corrections": ["nano", 8000, 90_000, undefined],
    "knowledge-actions": ["nano", 16000, 120_000, undefined],
    "curator-notes": ["mid", 12000, 180_000, undefined],
    "curator-rules": ["deep", 24000, 300_000, true],
    "curator-skills": ["deep", 24000, 300_000, true],
  };
  for (const [name, [tier, budget, timeoutMs, strict]] of Object.entries(rows)) {
    const m = getTaskClass(name);
    assert.equal(m.tier, tier, name);
    assert.equal(m.contextBudget, budget, name);
    assert.equal(m.timeoutMs, timeoutMs, name);
    assert.equal(m.strict, strict, name);
    assert.equal(m.titlePrefix, KNOWLEDGE_TITLE_PREFIX, name);
  }
  const trial = getTaskClass("knowledge-trial");
  assert.equal(trial.tier, "mid");
  assert.equal(trial.resolutionOnly, true);
  assert.equal(trial.strict, undefined);
  // existing classes are untouched
  for (const name of ["ambient-summarize", "gatekeeper", "worthiness", "digest-compose", "suggest", "triage", "spawn"]) {
    assert.equal(getTaskClass(name).timeoutMs, undefined, name);
    assert.equal(getTaskClass(name).strict, undefined, name);
    assert.equal(getTaskClass(name).titlePrefix, undefined, name);
  }
});

test("only the project-actions scan asks for the cheapest endpoint of its band", () => {
  const cheapest = Object.keys(TASK_CLASSES).filter((name) => getTaskClass(name).cheapest === true);
  assert.deepEqual(cheapest, ["knowledge-actions"]);
});

test("the project-actions scan runs on an agent that answers the instruction, with its tools denied; every other class keeps the primitive's defaults", async () => {
  // opencode's default one-shot agent (`title`) answers every prompt with a thread title, which is no answer to a JSON request.
  const seen = {};
  const oc = { async runEphemeralSession(opts) { seen[opts.title] = opts; return { text: "ok", sid: "s" }; } };
  const deps = { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => OPUS };
  for (const taskClass of Object.keys(TASK_CLASSES).filter((c) => !getTaskClass(c).resolutionOnly && c !== "spawn")) await runEphemeral({ taskClass, deps });
  for (const [title, opts] of Object.entries(seen)) {
    if (title === `${KNOWLEDGE_TITLE_PREFIX}knowledge-actions`) assert.deepEqual([opts.agent, opts.denyTools], ["general", true]);
    else assert.deepEqual(["agent" in opts, "denyTools" in opts], [false, false], title);
  }
  assert.ok(seen[`${KNOWLEDGE_TITLE_PREFIX}knowledge-actions`], "the scan class ran");
  assert.ok(Object.keys(seen).length > 5);
});

test("a `cheapest` class is routed with the economy ordering whatever preset the user runs; the others keep the user's preset", async () => {
  const seen = [];
  const route = fakeRoute({ model: OPUS }, seen);
  const cfg = async () => ({ modelRouting: { preset: "performance" } });
  const resolve = (taskClass) => defaultResolveModel({ taskClass, tier: getTaskClass(taskClass).tier, meta: getTaskClass(taskClass), configGet: cfg }, { listModels: async () => [], route });
  await resolve("knowledge-actions");
  await resolve("knowledge-capture");
  assert.equal(seen[0].policy.preset, "economy");
  assert.equal(seen[0].policy.perAgent["background:knowledge-actions"], "fast", "still the class's own band");
  assert.equal(seen[1].policy.preset, "performance", "an ordinary nano class is untouched");
  assert.equal(seen[1].policy.perAgent["background:knowledge-capture"], "fast");
});

test("real router: the project-actions scan takes the cheapest model of the fast band, not its highest-quality one", async () => {
  // Two fast-band models of equal family quality: the plan's own (alphabetically first, expensive) and a cheap mini. Under
  // the quality ordering the tie falls to the key; the scan must land on the cheap one.
  const dear = _normalizeProviderModel("anthropic", "claude-haiku-4", rawProviderModel({ id: "claude-haiku-4", cost: { input: 8, output: 40, cache: { read: 0.8, write: 10 } } }));
  const cheap = _normalizeProviderModel("openai", "gpt-4o-mini", rawProviderModel({ id: "gpt-4o-mini", cost: { input: 0.15, output: 0.6, cache: { read: 0.07, write: 0.15 } } }));
  const route = (args) => chooseSubagentModel({ ...args, services: routingServicesFor(args.catalog) });
  const pick = (taskClass) => defaultResolveModel(
    { taskClass, tier: getTaskClass(taskClass).tier, meta: getTaskClass(taskClass), configGet: async () => ({ modelRouting: { preset: "balanced" } }) },
    { listModels: async () => [dear, cheap], route },
  );
  assert.equal((await pick("knowledge-actions")).modelID, "gpt-4o-mini");
});

test("deep maps to the deep router band and never escalates", () => {
  assert.equal(TIER_TO_ROUTER_TIER.deep, "deep");
  assert.equal(escalateTier("deep"), null);
});

test("runEphemeral on a deep class never cascades on validation failure", async () => {
  const calls = [];
  const oc = { async runEphemeralSession() { calls.push(1); return { text: "x", sid: "s" }; } };
  const out = await runEphemeral({
    taskClass: "curator-notes",
    deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => OPUS, validate: async () => false },
  });
  assert.equal(calls.length, 1);
  assert.equal(out.ok, false);
  assert.equal(out.code, "schema-invalid");
});

test("runEphemeral refuses a resolution-only class", async () => {
  await assert.rejects(
    () => runEphemeral({ taskClass: "knowledge-trial", deps: { oc: { runEphemeralSession: async () => ({}) } } }),
    /only resolves a model/,
  );
});

test("timeoutMs is passed through to the synchronous session (class with one); absent for the others", async () => {
  const seen = {};
  const oc = {
    async runEphemeralSession(opts) { seen[opts.title] = opts; return { text: "ok", sid: "s" }; },
  };
  const deps = { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => OPUS };
  await runEphemeral({ taskClass: "curator-rules", deps });
  await runEphemeral({ taskClass: "knowledge-capture", deps });
  await runEphemeral({ taskClass: "gatekeeper", deps });
  const rules = seen[`${KNOWLEDGE_TITLE_PREFIX}curator-rules`];
  assert.equal(rules.timeoutMs, 300_000);
  assert.equal(rules.pollIntervalMs, EPHEMERAL_POLL_INTERVAL_MS);
  assert.equal(rules.maxAttempts, 300);
  assert.equal(seen[`${KNOWLEDGE_TITLE_PREFIX}knowledge-capture`].maxAttempts, 90);
  const gate = seen["cto:gatekeeper"];
  assert.equal(gate.timeoutMs, undefined);
  assert.equal(gate.maxAttempts, undefined, "existing classes keep the primitive's default wait");
  assert.equal(gate.pollIntervalMs, undefined);
});

test("agent-learning (Architect v2 §5.1): a nano class on the knowledge titles, like the corrections it resembles, and it runs with the CTO engine off", async () => {
  const m = getTaskClass("agent-learning");
  assert.deepEqual([m.tier, m.contextBudget, m.timeoutMs, m.titlePrefix, m.strict, m.cheapest], ["nano", 8000, 90_000, KNOWLEDGE_TITLE_PREFIX, undefined, undefined]);
  const reported = [];
  const oc = { async runEphemeralSession({ onCreated }) { await onCreated("sid-l"); return { text: "twelve chars", sid: "sid-l" }; } };
  const out = await runEphemeral({ taskClass: "agent-learning", context: [{ priority: 1, text: "in" }], deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => OPUS, reportCost: async (r) => void reported.push(r) } });
  assert.equal(out.text, "twelve chars");
  assert.deepEqual(reported.map((r) => r.taskClass), ["agent-learning"]);
});

test("runEphemeral works with the CTO engine off and reports cost for every knowledge class", async () => {
  const reported = [];
  const oc = { async runEphemeralSession({ onCreated }) { await onCreated("sid-k"); return { text: "twelve chars", sid: "sid-k" }; } };
  const es = fakeEngineState();
  for (const taskClass of ["knowledge-capture", "knowledge-corrections", "knowledge-actions", "curator-notes", "curator-rules", "curator-skills"]) {
    const out = await runEphemeral({
      taskClass,
      context: [{ priority: 1, text: "some input" }],
      // no CTO engine, no ledger/engine wiring beyond the injected state store
      deps: { preflight: allow, oc, engineState: es, resolveModel: async () => OPUS, reportCost: async (r) => { reported.push(r); } },
    });
    assert.equal(out.text, "twelve chars", taskClass);
  }
  assert.deepEqual(reported.map((r) => r.taskClass), [
    "knowledge-capture", "knowledge-corrections", "knowledge-actions", "curator-notes", "curator-rules", "curator-skills",
  ]);
  assert.deepEqual(reported.map((r) => r.tier), ["nano", "nano", "nano", "mid", "deep", "deep"]);
  for (const r of reported) {
    assert.deepEqual(r.model, OPUS);
    assert.ok(r.tokens > 0);
  }
  assert.deepEqual(es.peek().activeEphemeral ?? [], []);
});

test("strictBandRefusal: null, widened, below-deep winner, deep winner", () => {
  assert.match(strictBandRefusal({ model: null, trace: null }, "deep"), /no model/);
  assert.match(strictBandRefusal({ model: OPUS, trace: winnerTrace(0.85, true) }, "deep"), /band is empty/);
  assert.match(strictBandRefusal({ model: OPUS, trace: winnerTrace(0.55) }, "deep"), /below the band/);
  assert.equal(strictBandRefusal({ model: OPUS, trace: winnerTrace(0.85) }, "deep"), null);
  // a winner of unknown quality is not a deep winner
  assert.match(strictBandRefusal({ model: OPUS, trace: { target: { widened: false }, winner: { quality: { score: 0, known: false } } } }, "deep"), /below the band/);
});

// A fake router that honours withTrace the way chooseSubagentModel does.
function fakeRoute(result, seen = []) {
  return (args) => {
    seen.push(args);
    return args.withTrace ? result : result.model;
  };
}
const resolveWith = (route, taskClass, deps = {}) => defaultResolveModel(
  { taskClass, tier: getTaskClass(taskClass).tier, meta: getTaskClass(taskClass), configGet: async () => ({}) },
  { listModels: async () => [], route, ...deps },
);

test("strict resolution: null result → no-qualifying-model", async () => {
  await assert.rejects(
    () => resolveWith(fakeRoute({ model: null, trace: null }), "curator-rules"),
    (e) => e.code === "no-qualifying-model" && e.taskClass === "curator-rules" && e.tier === "deep",
  );
});

test("strict resolution: empty (widened) band → no-qualifying-model", async () => {
  await assert.rejects(
    () => resolveWith(fakeRoute({ model: OPUS, trace: winnerTrace(0.85, true) }), "curator-skills"),
    (e) => e.code === "no-qualifying-model",
  );
});

test("strict resolution: winner below the deep band → no-qualifying-model", async () => {
  await assert.rejects(
    () => resolveWith(fakeRoute({ model: { providerID: "p", modelID: "small" }, trace: winnerTrace(0.3) }), "curator-rules"),
    (e) => e.code === "no-qualifying-model",
  );
});

test("strict resolution: a routing failure fails closed (never the box default)", async () => {
  const route = () => { throw new Error("router exploded"); };
  await assert.rejects(() => resolveWith(route, "curator-rules"), (e) => e.code === "no-qualifying-model");
});

test("strict resolution: a deep winner is returned, priced, and the router is asked for a trace", async () => {
  const seen = [];
  const catalog = [{ providerID: "anthropic", id: "claude-opus-4", cost: { input: 5, output: 25 } }];
  const got = await resolveWith(fakeRoute({ model: OPUS, trace: winnerTrace(0.85) }, seen), "curator-rules", { listModels: async () => catalog });
  assert.deepEqual(got, { ...OPUS, cost: { input: 5, output: 25 } });
  assert.equal(seen[0].withTrace, true);
  assert.equal(seen[0].policy.perAgent["background:curator-rules"], "deep");
  assert.equal(seen[0].contextTokens, 24000);
});

test("non-strict classes are unchanged: widened band and null still resolve (null → box default)", async () => {
  const seen = [];
  const widened = await resolveWith(fakeRoute({ model: OPUS, trace: winnerTrace(0.85, true) }, seen), "curator-notes");
  assert.deepEqual(widened, OPUS);
  assert.equal(seen[0].withTrace, undefined, "non-strict callers get the bare model, no trace requested");
  assert.equal(await resolveWith(fakeRoute({ model: null, trace: null }), "knowledge-capture"), null);
  assert.equal(await resolveWith(() => { throw new Error("boom"); }, "gatekeeper"), null);
});

test("empty catalogue + the real router under strict → no-qualifying-model", async () => {
  await assert.rejects(
    () => defaultResolveModel(
      { taskClass: "curator-rules", tier: "deep", meta: getTaskClass("curator-rules"), configGet: async () => ({}) },
      { listModels: async () => [] },
    ),
    (e) => e.code === "no-qualifying-model",
  );
});

test("real router: haiku-only catalogue is a widened band for a deep strict class; opus qualifies", async () => {
  const haiku = _normalizeProviderModel("anthropic", "claude-haiku-4", rawProviderModel({ id: "claude-haiku-4" }));
  const opus = _normalizeProviderModel("anthropic", "claude-opus-4", rawProviderModel({ id: "claude-opus-4" }));
  const route = (args) => chooseSubagentModel({ ...args, services: routingServicesFor(args.catalog) });
  await assert.rejects(
    () => defaultResolveModel(
      { taskClass: "curator-rules", tier: "deep", meta: getTaskClass("curator-rules"), configGet: async () => ({}) },
      { listModels: async () => [haiku], route },
    ),
    (e) => e.code === "no-qualifying-model",
  );
  const ok = await defaultResolveModel(
    { taskClass: "curator-rules", tier: "deep", meta: getTaskClass("curator-rules"), configGet: async () => ({}) },
    { listModels: async () => [haiku, opus], route },
  );
  assert.equal(ok.modelID, "claude-opus-4");
  // the same haiku-only catalogue is fine for a non-strict deep-ish class
  const lenient = await defaultResolveModel(
    { taskClass: "curator-notes", tier: "mid", meta: getTaskClass("curator-notes"), configGet: async () => ({}) },
    { listModels: async () => [haiku], route },
  );
  assert.equal(lenient.modelID, "claude-haiku-4");
});

test("runEphemeral maps no-qualifying-model to a run outcome (no throw, no session, no cascade)", async () => {
  let prompted = 0;
  const oc = { async runEphemeralSession() { prompted += 1; return { text: "never" }; } };
  const out = await runEphemeral({
    taskClass: "curator-rules",
    deps: {
      preflight: allow,
      oc,
      engineState: fakeEngineState(),
      resolveModel: (a) => resolveWith(fakeRoute({ model: null, trace: null }), "curator-rules"),
    },
  });
  assert.deepEqual(out, { ok: false, code: "no-qualifying-model", taskClass: "curator-rules", tier: "deep" });
  assert.equal(prompted, 0);
});

test("resolveModelForClass: model, null (non-strict default), and typed verdicts", async () => {
  const got = await resolveModelForClass("knowledge-trial", { resolveModel: async ({ tier }) => ({ providerID: "p", modelID: tier }) });
  assert.deepEqual(got, { providerID: "p", modelID: "mid" });
  assert.equal(await resolveModelForClass("knowledge-trial", { resolveModel: async () => null }), null);
  const strictFail = await resolveModelForClass("curator-skills", { resolveModel: (a) => resolveWith(fakeRoute({ model: null }), "curator-skills") });
  assert.deepEqual(strictFail, { ok: false, code: "no-qualifying-model", taskClass: "curator-skills", tier: "deep" });
  const health = await resolveModelForClass("knowledge-trial", {
    resolveModel: async () => { const e = new Error("dead"); e.code = "no-healthy-endpoint"; throw e; },
  });
  assert.equal(health.code, "no-healthy-endpoint");
  await assert.rejects(() => resolveModelForClass("knowledge-trial", { resolveModel: async () => { throw new Error("crash"); } }), /crash/);
  await assert.rejects(() => resolveModelForClass("nope"), /unknown task class/);
});

test("runEphemeral reports the session's REAL usage (tokens by kind + recorded cost) and falls back to the estimate without it", async () => {
  const es = fakeEngineState();
  const run = async (result) => {
    const reported = [];
    const oc = { async runEphemeralSession({ onCreated }) { await onCreated("sid-u"); return { sid: "sid-u", text: "an answer", ...result }; } };
    await runEphemeral({ taskClass: "curator-notes", context: [{ priority: 1, text: "some input" }], deps: { preflight: allow, oc, engineState: es, resolveModel: async () => OPUS, reportCost: async (r) => { reported.push(r); } } });
    return reported;
  };
  const real = await run({ usage: { input: 1000, output: 200, reasoning: 50, cacheRead: 4000, cacheWrite: 300, usd: 0.07 } });
  assert.equal(real.length, 1);
  assert.ok(real[0].tokens < 100, "`tokens` stays the prompt+answer ESTIMATE (what the CTO budget prices), not the real total");
  assert.deepEqual(real[0].usage, { input: 1000, output: 200, reasoning: 50, cacheRead: 4000, cacheWrite: 300 });
  assert.equal(real[0].usd, 0.07);
  assert.equal(real[0].estimated, false);
  // a subscription model records no cost: tokens only, no usd
  const free = await run({ usage: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 } });
  assert.equal("usd" in free[0], false);
  assert.deepEqual(free[0].usage, { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
  // no recorded usage: the estimate, flagged
  const est = await run({});
  assert.equal(est[0].estimated, true);
  assert.ok(est[0].tokens > 0);
  assert.equal("usage" in est[0], false);
});

test("a run that THROWS still reports the instruction estimate, and the error still propagates", async () => {
  const reported = [];
  const oc = { async runEphemeralSession({ onCreated }) { await onCreated("sid-t"); throw new Error("boom"); } };
  await assert.rejects(
    runEphemeral({ taskClass: "knowledge-capture", context: [{ priority: 1, text: "a long enough instruction to estimate" }], deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => OPUS, reportCost: async (r) => { reported.push(r); } } }),
    /boom/,
  );
  assert.equal(reported.length, 1);
  assert.equal(reported[0].estimated, true);
  assert.ok(reported[0].tokens > 0);
});

test("a cache-heavy CTO run still reports the prompt+answer size estimate as `tokens` (real usage travels beside it)", async () => {
  const cost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  const model = { ...OPUS, cost };
  const reports = [];
  const oc = { async runEphemeralSession({ onCreated }) {
    await onCreated("sid-c");
    return { sid: "sid-c", text: "an answer", usage: { input: 100, output: 50, reasoning: 0, cacheRead: 400_000, cacheWrite: 20_000, usd: 1.9 } };
  } };
  for (const taskClass of ["ambient-summarize", "curator-notes"]) {
    await runEphemeral({
      taskClass,
      context: [{ priority: 1, text: "x".repeat(400) }],
      deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => model, reportCost: async (r) => { reports.push({ taskClass, r }); } },
    });
  }
  for (const { taskClass, r } of reports) {
    assert.equal(r.tokens, 100 + 3, `${taskClass}: tokens = the instruction + answer estimate`);
    assert.equal(r.usage.cacheRead, 400_000, `${taskClass}: the real usage travels beside the estimate`);
    assert.equal(r.usd, 1.9);
  }
});

// ---------------------------------------------------------------------------
// Background work budget (spec 2026-11-17 §7.1, §17.1–2): the preflight gate and the CTO runner
// ---------------------------------------------------------------------------

function countingOc(reply = { text: "ok", sid: "s" }) {
  const oc = { calls: 0, async runEphemeralSession() { oc.calls += 1; return reply; } };
  return oc;
}

test("preflight: a refusal returns code budget + reason with NO model call, and nothing is ledgered as an unknown error", async () => {
  const oc = countingOc();
  const rows = [];
  const seen = [];
  const out = await runEphemeral({
    taskClass: "ambient-summarize",
    deps: {
      oc, engineState: fakeEngineState(), resolveModel: async () => OPUS,
      ledger: { append: async (r) => rows.push(r) },
      preflight: async (a) => { seen.push(a); return { ok: false, reason: "usd-cap" }; },
    },
  });
  assert.deepEqual(out, { ok: false, code: "budget", reason: "usd-cap", taskClass: "ambient-summarize", tier: "nano" });
  assert.equal(oc.calls, 0);
  assert.deepEqual(seen, [{ taskClass: "ambient-summarize", tier: "nano", model: OPUS }]);
  const outcome = rows.find((r) => r.kind === "cto.operation_outcome");
  assert.equal(outcome.code, "budget");
  assert.equal(outcome.reason, "usd-cap");
});

test("preflight: a refusal is a local failure — no escalation, no failover (exactly one preflight call)", async () => {
  const oc = countingOc();
  let pre = 0;
  const out = await runEphemeral({
    taskClass: "ambient-summarize",
    deps: {
      oc, engineState: fakeEngineState(), resolveModel: async () => OPUS, validate: async () => false,
      preflight: async () => { pre += 1; return { ok: false, reason: "level-cap" }; },
    },
  });
  assert.equal(out.code, "budget");
  assert.equal(pre, 1);
  assert.equal(oc.calls, 0);
});

test("preflight: runs before EVERY attempt — the tier escalation is checked against the escalated model", async () => {
  const oc = countingOc();
  const seen = [];
  const modelFor = tierModelResolver();
  const out = await runEphemeral({
    taskClass: "ambient-summarize",
    deps: {
      oc, engineState: fakeEngineState(), resolveModel: modelFor, validate: async () => false,
      // the first attempt passes, the escalated one is refused: the second model is never called
      preflight: async (a) => { seen.push(a.tier); return seen.length === 1 ? { ok: true } : { ok: false, reason: "window-busy" }; },
    },
  });
  assert.deepEqual(seen, ["nano", "mid"]);
  assert.equal(oc.calls, 1, "only the first attempt reached a model");
  assert.equal(out.ok, false);
  assert.equal(out.code, "budget");
  assert.equal(out.reason, "window-busy");
});

test("preflight: a null model is passed as the box default from the injected resolver", async () => {
  const oc = countingOc();
  const seen = [];
  const DEFAULT = { providerID: "anthropic", modelID: "box-default" };
  await runEphemeral({
    taskClass: "gatekeeper",
    deps: {
      oc, engineState: fakeEngineState(), resolveModel: async () => null,
      resolveDefaultModel: async () => DEFAULT,
      preflight: async (a) => { seen.push(a.model); return { ok: true }; },
    },
  });
  assert.deepEqual(seen, [DEFAULT]);
  assert.equal(oc.calls, 1);
});

test("preflight: absent → the run refuses with reason unavailable (the gate fails closed); a throwing preflight does too", async () => {
  const oc = countingOc();
  const none = await runEphemeral({ taskClass: "gatekeeper", deps: { oc, engineState: fakeEngineState(), resolveModel: async () => null } });
  assert.deepEqual(none, { ok: false, code: "budget", reason: "unavailable", taskClass: "gatekeeper", tier: "nano" });
  const boom = await runEphemeral({
    taskClass: "gatekeeper",
    deps: { oc, engineState: fakeEngineState(), resolveModel: async () => null, preflight: async () => { throw new Error("x"); } },
  });
  assert.equal(boom.reason, "unavailable");
  assert.equal(oc.calls, 0);
});

test("createCtoRunner injects preflight + reportCost under the caller's deps (the caller's validate still wins)", async () => {
  const oc = countingOc({ text: "ok", sid: "s" });
  const reports = [];
  let validated = 0;
  const { createCtoRunner } = await import("./ctoSessions.mjs");
  const run = createCtoRunner({
    oc,
    configGet: async () => ({}),
    preflight: allow,
    reportCost: async (c) => { reports.push(c); },
  });
  const out = await run({ taskClass: "gatekeeper", deps: { engineState: fakeEngineState(), resolveModel: async () => OPUS, validate: async () => { validated += 1; return true; } } });
  assert.equal(out.text, "ok");
  assert.equal(validated, 1);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].taskClass, "gatekeeper");
});
