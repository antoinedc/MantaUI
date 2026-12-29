// backgroundModelRunner.runs.test.mjs — the background model runner's behaviour: context budgets, the active set, the
// tier cascade, the reaper, routing (healthy endpoint, strict classes, cheapest ordering), the budget preflight and
// cost reporting. The runner takes its task-class table by injection, so the generic mechanics are exercised on a
// small table of test classes next to the real knowledge classes. Hermetic: injected oc / resolver / stores.

import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TASK_CLASSES,
  getTaskClass as getClass,
  escalateTier,
  estimateTokens,
  assembleContext as assemble,
  addActive,
  removeActive,
  sessionCreatedMs,
  selectReapCandidates,
  createEphemeralReaper as makeReaper,
  runEphemeral as run,
  defaultResolveModel,
  resolveModelForClass,
  setDefaultResolveReaders,
  usableModelsNow,
  readSnapshots,
  EPHEMERAL_POLL_INTERVAL_MS,
  KNOWLEDGE_TITLE_PREFIX,
} from "./backgroundModelRunner.mjs";
import { accountsFromSnapshots } from "../shared/modelUsability.mjs";
import { allow, fakeStore as fakeEngineState } from "./backgroundModelRunnerFixtures.mjs";

// Test classes beside the real knowledge ones: two nano (cascading) classes, a mid one with a big budget, a mid one
// without a budget, and a class that only carries a context budget.
const CLASSES = Object.freeze({
  ...TASK_CLASSES,
  "nano-small": Object.freeze({ tier: "nano", contextBudget: 4000 }),
  "nano-a": Object.freeze({ tier: "nano" }),
  "nano-b": Object.freeze({ tier: "nano" }),
  "mid-large": Object.freeze({ tier: "mid", contextBudget: 12000 }),
  "mid-a": Object.freeze({ tier: "mid" }),
  "budget-only": Object.freeze({ contextBudget: 8000 }),
});
const getTaskClass = (name) => getClass(name, CLASSES);
const assembleContext = (context, { taskClass } = {}) => assemble(context, { taskClass, classes: CLASSES });
// The runner with the test table; `engineState` is the injected active set.
const runEphemeral = (args = {}) => {
  const { engineState, ...deps } = args.deps ?? {};
  return run({ ...args, deps: { taskClasses: CLASSES, ...(engineState ? { activeStore: engineState } : {}), ...deps } });
};
const createEphemeralReaper = ({ engineState, ...rest } = {}) => makeReaper({ ...(engineState ? { activeStore: engineState } : {}), ...rest });

// The resolveModel is injected in unit tests; modelID carries the ROUTER tier
// so the cascade's escalation is observable without touching the real router.
function tierModelResolver() {
  return async ({ tier }) => ({ providerID: "p", modelID: tier });
}

// ---------------------------------------------------------------------------
// Task classes (§12.3)
// ---------------------------------------------------------------------------

test("getTaskClass rejects an unknown class", () => {
  assert.throws(() => getTaskClass("nope"), /unknown task class/);
});

test("escalation: only ambient (nano) classes escalate exactly one tier", () => {
  assert.equal(escalateTier("nano"), "mid");
  assert.equal(escalateTier("mid"), null);
});

test("assembleContext drops the LOWEST-priority blocks first", () => {
  const high = { priority: 3, text: "high " + "h".repeat(200) };
  const mid = { priority: 2, text: "mid " + "m".repeat(200) };
  const low = { priority: 1, text: "low " + "l".repeat(40000) }; // huge, lowest priority
  const out = assembleContext([high, mid, low], { taskClass: "nano-small" });
  assert.ok(out.includes("high"));
  assert.ok(out.includes("mid"));
  assert.ok(!out.includes("low"), "lowest-priority block is dropped first");
});

test("assembleContext truncates a lone over-budget highest block rather than drop it", () => {
  const big = "x".repeat(100000); // way over ambient-summarize's 4k-token budget
  const out = assembleContext([{ priority: 3, text: big }], {
    taskClass: "nano-small",
  });
  assert.ok(out.length > 0, "a lone over-budget block is truncated, never dropped");
  assert.ok(out.length <= 4000 * 4, "truncated to the class budget (1 token ≈ 4 chars)");
});

test("assembleContext keeps blocks in priority order when all fit", () => {
  const a = { priority: 1, text: "a" };
  const b = { priority: 5, text: "b" };
  const out = assembleContext([a, b], { taskClass: "budget-only" });
  // spawn has an 8k budget — both tiny blocks fit; b (higher priority) is first
  assert.equal(out, "b\n\na");
});

test("estimateTokens is 4 chars per token", () => {
  assert.equal(estimateTokens("1234"), 1);
  assert.equal(estimateTokens("12345678"), 2);
  assert.equal(estimateTokens(""), 0);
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
    taskClass: "nano-a",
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
        taskClass: "nano-b",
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
    taskClass: "nano-small",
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
  assert.equal(calls[0], "nano", "first attempt on the class's own strength");
  assert.equal(calls[1], "mid", "escalated one tier");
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
    taskClass: "nano-small",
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
    taskClass: "nano-b",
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
    taskClass: "mid-large", // mid tier — no escalation allowed
    context: [],
    deps: { preflight: allow, oc, engineState, resolveModel: modelFor, validate: async () => false },
  });
  assert.equal(calls.length, 1, "mid tier never cascades");
  assert.equal(out.tier, "mid");
});

test("runEphemeral throws when no oc client is injected", async () => {
  await assert.rejects(
    () => runEphemeral({ taskClass: "mid-a", context: [], deps: {} }),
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

// what every session Manta creates for itself carries (internalSessionMarker.mjs)
const MARKED = { manta: { internal: true } };

test("selectReapCandidates: age + active-set + prefix + Manta's own stamp", () => {
  const nowMs = 1_000_000_000_000;
  const old = nowMs - 40 * 60 * 1000; // 40 min
  const sessions = [
    { id: "a", title: "knowledge:nano-a", time: { created: old }, metadata: MARKED },
    { id: "b", title: "knowledge:nano-b", time: { created: old }, metadata: MARKED }, // in active
    { id: "c", title: "knowledge:mid-a", time: { created: nowMs - 5 * 60 * 1000 }, metadata: MARKED }, // recent
    { id: "d", title: "not-knowledge", time: { created: old }, metadata: MARKED }, // wrong prefix
    { id: "e", title: "knowledge:budget-only", metadata: MARKED }, // undatable
    { id: "f", title: "knowledge: onboarding notes", time: { created: old } }, // a user's chat that only looks like one (no stamp)
    { id: "g", title: "knowledge:left-by-a-crash", time: { created: old }, metadata: { manta: { internal: false } } }, // not stamped as Manta's
  ];
  const doomed = selectReapCandidates({
    sessions,
    activeSet: ["b"],
    nowMs,
    maxAgeMs: 30 * 60 * 1000,
    prefix: "knowledge:",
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
      { id: "orphan", title: "knowledge:nano-a", time: { created: old }, metadata: MARKED },
      { id: "active-session", title: "knowledge:nano-b", time: { created: old }, metadata: MARKED },
      { id: "fresh", title: "knowledge:mid-a", time: { created: nowMs - 5 * 60 * 1000 }, metadata: MARKED },
      { id: "users-chat", title: "knowledge: onboarding notes", time: { created: old } },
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
// BET-1535 (S3) — fail closed: the resolver's typed health verdict must reach
// the run and fail it, instead of dispatching on the box default. The
// resolver below is defaultResolveModel itself over injected candidates, so no
// live opencode is touched.
// ---------------------------------------------------------------------------

const candidate = (key, over = {}) => {
  const [providerID, modelID] = key.split("/");
  return { key, providerID, modelID, tier: "fast", context: 200_000, writesText: true, usable: true, atLimit: false, reason: null, price: 1, ...over };
};
const outOfCredit = { usable: false, reason: "account out-of-credit" };
// defaultResolveModel over fixed candidates, in the order their providers first appear.
const hiddenResolver = (candidates) => (args) =>
  defaultResolveModel(args, { inputs: async () => ({ candidates, order: [...new Set(candidates.map((c) => c.providerID))] }) });

test("BET-1535: a background run does not select an endpoint the router knows is excluded", async () => {
  const seenModels = [];
  const oc = {
    async runEphemeralSession({ model, onCreated }) {
      seenModels.push(model);
      await onCreated("sid-h");
      return { text: "reply", sid: "sid-h" };
    },
  };
  const out = await runEphemeral({
    taskClass: "knowledge-capture",
    context: [],
    deps: {
      preflight: allow,
      oc,
      engineState: fakeEngineState(),
      resolveModel: hiddenResolver([candidate("anthropic/claude-haiku-4", outOfCredit), candidate("openai/claude-haiku-4", { price: 10 })]),
    },
  });
  assert.equal(out.text, "reply");
  assert.equal(seenModels.length, 1);
  assert.equal(seenModels[0]?.providerID, "openai", "the excluded (cheaper) endpoint must not be selected");
});

test("BET-1535: with every candidate excluded the run FAILS with code no-healthy-endpoint (no default dispatch, no escalation)", async () => {
  let prompted = 0;
  let validated = 0;
  const oc = {
    async runEphemeralSession() {
      prompted += 1;
      return { text: "should never run", sid: "sid-x" };
    },
  };
  const out = await runEphemeral({
    taskClass: "knowledge-capture",
    context: [],
    deps: {
      preflight: allow,
      oc,
      engineState: fakeEngineState(),
      validate: async () => {
        validated += 1;
        return true;
      },
      resolveModel: hiddenResolver([candidate("anthropic/claude-haiku-4", outOfCredit)]),
    },
  });
  assert.equal(out.ok, false, "the run fails — it must not dispatch on the box default");
  assert.equal(out.code, "no-healthy-endpoint", "the typed verdict is the failure reason");
  assert.equal(prompted, 0, "no session was ever created on the dead default");
  assert.equal(validated, 0, "no validation ran — a health verdict does not cascade tiers");
});

test("usableModelsNow reads the box's own usage and health: a full plan, a signed-out provider and a dead endpoint can't run", async () => {
  const resetsAt = Date.now() + 3_600_000;
  const models = ["full/a", "signedout/b", "ok/dead", "ok/c"].map((key) => ({ providerID: key.split("/")[0], id: key.split("/")[1], status: "active" }));
  setDefaultResolveReaders({
    snapshots: async () => [{ provider: "full", providerIDs: ["full"], kind: "subscription", windows: [{ pct: 100, resetsAt }] }],
    providerHealthState: (id) => (id === "signedout" ? "unauthorized" : "ok"),
    endpointHealthSnapshot: () => ({ "ok/dead": "dead" }),
  });
  try {
    const rows = await usableModelsNow({ configGet: async () => ({}), listModels: async () => models });
    assert.deepEqual(rows, [
      { model: "full/a", usable: false, reason: "plan usage limit reached", resetsAt },
      { model: "signedout/b", usable: false, reason: "account unauthorized", resetsAt: null },
      { model: "ok/dead", usable: false, reason: "endpoint dead", resetsAt: null },
      { model: "ok/c", usable: true, reason: null, resetsAt: null },
    ]);
  } finally {
    setDefaultResolveReaders({ snapshots: null, providerHealthState: null, endpointHealthSnapshot: null });
  }
});

// BET-1535 (W0, review Block 2): the composition root registers `snapshots` as the live READER FUNCTION, and the
// usability check reads arrays only, so a function passed on unread would read as ABSENT. The reader-shape contract
// is pinned here so the registration can never silently regress to inert.
test("readSnapshots: a function-valued reader is called and yields the array the usability check reads", async () => {
  const snap = { providerIDs: ["p"], kind: "subscription", windows: [{ pct: 100 }], exhausted: true };
  // The registered shape (index.mjs): a reader function → called, awaited.
  assert.deepEqual(await readSnapshots(() => [snap]), [snap]);
  assert.deepEqual(await readSnapshots(async () => [snap]), [snap]);
  // Degradations: a rejecting reader, a non-array resolution, absent — all []
  assert.deepEqual(await readSnapshots(async () => { throw new Error("usage down"); }), []);
  assert.deepEqual(await readSnapshots(() => "not-an-array"), []);
  assert.deepEqual(await readSnapshots(null), []);
  // Passthrough for an already-resolved array (never double-wrapped).
  assert.deepEqual(await readSnapshots([snap]), [snap]);
  // THE consumer contract: the normalized array turns into account state.
  const accounts = accountsFromSnapshots(await readSnapshots(() => [snap]));
  assert.equal(accounts.p?.exhausted, true, "function-valued reader must yield account state");
});

// ---------------------------------------------------------------------------
// Shared knowledge (spec 2026-11-16 §6.2): new task classes, strict routing,
// per-class timeouts, resolveModelForClass. Pure/injected only.
// ---------------------------------------------------------------------------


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
});

test("every class that runs a one-shot session runs on an agent that answers the instruction, with tools denied (never the title agent)", async () => {
  // opencode's default one-shot agent (`title`) answers prompts with a thread title, which is no answer to a JSON request.
  const seen = {};
  const oc = { async runEphemeralSession(opts) { seen[opts.title] = opts; return { text: "ok", sid: "s" }; } };
  const deps = { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => OPUS };
  const ran = Object.keys(TASK_CLASSES).filter((c) => !getTaskClass(c).resolutionOnly && c !== "budget-only");
  for (const taskClass of ran) await runEphemeral({ taskClass, deps });
  for (const taskClass of ran) {
    const opts = seen[`${KNOWLEDGE_TITLE_PREFIX}${taskClass}`];
    assert.ok(opts, `${taskClass} ran`);
    assert.deepEqual([opts.agent, opts.denyTools], ["general", true], taskClass);
  }
  for (const c of ["knowledge-capture", "knowledge-corrections", "agent-learning", "knowledge-actions", "curator-notes", "curator-rules", "curator-skills"]) assert.ok(ran.includes(c), c);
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
  await runEphemeral({ taskClass: "nano-a", deps });
  const rules = seen[`${KNOWLEDGE_TITLE_PREFIX}curator-rules`];
  assert.equal(rules.timeoutMs, 300_000);
  assert.equal(rules.pollIntervalMs, EPHEMERAL_POLL_INTERVAL_MS);
  assert.equal(rules.maxAttempts, 300);
  assert.equal(seen[`${KNOWLEDGE_TITLE_PREFIX}knowledge-capture`].maxAttempts, 90);
  const gate = seen["knowledge:nano-a"];
  assert.equal(gate.timeoutMs, undefined);
  assert.equal(gate.maxAttempts, undefined, "existing classes keep the primitive's default wait");
  assert.equal(gate.pollIntervalMs, undefined);
});

test("agent-learning (Architect v2 §5.1): a nano class on the knowledge titles, like the corrections it resembles", async () => {
  const m = getTaskClass("agent-learning");
  assert.deepEqual([m.tier, m.contextBudget, m.timeoutMs, m.titlePrefix, m.strict, m.cheapest], ["nano", 8000, 90_000, KNOWLEDGE_TITLE_PREFIX, undefined, undefined]);
  const reported = [];
  const oc = { async runEphemeralSession({ onCreated }) { await onCreated("sid-l"); return { text: "twelve chars", sid: "sid-l" }; } };
  const out = await runEphemeral({ taskClass: "agent-learning", context: [{ priority: 1, text: "in" }], deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => OPUS, reportCost: async (r) => void reported.push(r) } });
  assert.equal(out.text, "twelve chars");
  assert.deepEqual(reported.map((r) => r.taskClass), ["agent-learning"]);
});

test("runEphemeral reports cost for every knowledge class", async () => {
  const reported = [];
  const oc = { async runEphemeralSession({ onCreated }) { await onCreated("sid-k"); return { text: "twelve chars", sid: "sid-k" }; } };
  const es = fakeEngineState();
  for (const taskClass of ["knowledge-capture", "knowledge-corrections", "knowledge-actions", "curator-notes", "curator-rules", "curator-skills"]) {
    const out = await runEphemeral({
      taskClass,
      context: [{ priority: 1, text: "some input" }],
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

const DEEP_DOWN = { tier: "deep", usable: false, reason: "endpoint dead" };
const resolveFor = (taskClass, candidates, args = {}) =>
  hiddenResolver(candidates)({ taskClass, tier: getTaskClass(taskClass).tier, meta: getTaskClass(taskClass), ...args });

test("the default resolver answers the rule's model, with its cost for the budget", async () => {
  const got = await resolveFor("curator-rules", [candidate("anthropic/claude-opus-4", { tier: "deep", model: { cost: { input: 5, output: 25 } } })]);
  assert.deepEqual(got, { ...OPUS, cost: { input: 5, output: 25 } });
});

test("the default resolver never answers the box default: nothing fits, or the models can't be read, is a typed error", async () => {
  for (const taskClass of ["curator-rules", "knowledge-capture"]) {
    await assert.rejects(resolveFor(taskClass, []), (e) => e.code === "no-qualifying-model" && e.taskClass === taskClass);
  }
  const unreadable = defaultResolveModel(
    { taskClass: "curator-notes", tier: "mid", meta: getTaskClass("curator-notes") },
    { inputs: async () => { throw new Error("down"); } },
  );
  await assert.rejects(unreadable, (e) => e.code === "no-qualifying-model");
});

test("health removed every candidate: one last-resort probe, then the alarm; a probe that passes resolves again", async () => {
  const probed = [];
  const alarms = [];
  const down = candidate("anthropic/claude-opus-4", DEEP_DOWN);
  const candidates = [down];
  let passes = false;
  setDefaultResolveReaders({
    endpointHealth: {
      lastResortRecovery: async (keys) => {
        probed.push(keys);
        if (passes) candidates[0] = { ...down, usable: true, reason: null };
        return passes;
      },
      raiseSelfDoubtAlarm: async ({ excluded }) => void alarms.push(excluded),
    },
  });
  try {
    await assert.rejects(resolveFor("curator-rules", candidates), (e) => e.code === "no-healthy-endpoint");
    assert.deepEqual([probed, alarms], [[["anthropic/claude-opus-4"]], [["anthropic/claude-opus-4"]]]);
    passes = true;
    assert.deepEqual(await resolveFor("curator-rules", candidates), OPUS);
    assert.equal(alarms.length, 1);
  } finally {
    setDefaultResolveReaders({ endpointHealth: null });
  }
});

test("a failover with no other model is no-alternate-endpoint for a class that isn't strict", async () => {
  const oc = { async runEphemeralSession() { return { ok: false, code: "model-error-429", httpStatus: 429, errorName: "APIError", retryable: true }; } };
  const outcomes = [];
  const out = await runEphemeral({
    taskClass: "knowledge-capture",
    deps: {
      preflight: allow,
      oc,
      engineState: fakeEngineState(),
      resolveModel: hiddenResolver([candidate("p/a")]),
      onOperation: async (o) => void outcomes.push(o.code),
    },
  });
  assert.equal(out.code, "no-alternate-endpoint");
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
      resolveModel: hiddenResolver([]),
    },
  });
  assert.deepEqual(out, { ok: false, code: "no-qualifying-model", taskClass: "curator-rules", tier: "deep" });
  assert.equal(prompted, 0);
});

test("resolveModelForClass: model, an injected null, and typed verdicts", async () => {
  const got = await resolveModelForClass("knowledge-trial", { resolveModel: async ({ tier }) => ({ providerID: "p", modelID: tier }) });
  assert.deepEqual(got, { providerID: "p", modelID: "mid" });
  assert.equal(await resolveModelForClass("knowledge-trial", { resolveModel: async () => null }), null);
  const strictFail = await resolveModelForClass("curator-skills", { resolveModel: hiddenResolver([]) });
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
  assert.ok(real[0].tokens < 100, "`tokens` stays the prompt+answer ESTIMATE (what the budget prices), not the real total");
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

test("a cache-heavy run still reports the prompt+answer size estimate as `tokens` (real usage travels beside it)", async () => {
  const cost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  const model = { ...OPUS, cost };
  const reports = [];
  const oc = { async runEphemeralSession({ onCreated }) {
    await onCreated("sid-c");
    return { sid: "sid-c", text: "an answer", usage: { input: 100, output: 50, reasoning: 0, cacheRead: 400_000, cacheWrite: 20_000, usd: 1.9 } };
  } };
  for (const taskClass of ["nano-small", "curator-notes"]) {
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
// Background work budget (spec 2026-11-17 §7.1, §17.1–2): the preflight gate
// ---------------------------------------------------------------------------

function countingOc(reply = { text: "ok", sid: "s" }) {
  const oc = { calls: 0, async runEphemeralSession() { oc.calls += 1; return reply; } };
  return oc;
}

test("preflight: a refusal returns code budget + reason with NO model call, and the outcome is observed as a budget refusal", async () => {
  const oc = countingOc();
  const rows = [];
  const seen = [];
  const out = await runEphemeral({
    taskClass: "nano-small",
    deps: {
      oc, engineState: fakeEngineState(), resolveModel: async () => OPUS,
      onOperation: async (r) => rows.push(r),
      preflight: async (a) => { seen.push(a); return { ok: false, reason: "usd-cap" }; },
    },
  });
  assert.deepEqual(out, { ok: false, code: "budget", reason: "usd-cap", taskClass: "nano-small", tier: "nano" });
  assert.equal(oc.calls, 0);
  assert.deepEqual(seen, [{ taskClass: "nano-small", tier: "nano", model: OPUS }]);
  const outcome = rows.find((r) => r.phase === "outcome");
  assert.equal(outcome.code, "budget");
  assert.equal(outcome.reason, "usd-cap");
});

test("preflight: a refusal is a local failure — no escalation, no failover (exactly one preflight call)", async () => {
  const oc = countingOc();
  let pre = 0;
  const out = await runEphemeral({
    taskClass: "nano-small",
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
    taskClass: "nano-small",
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
    taskClass: "nano-a",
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
  const none = await runEphemeral({ taskClass: "nano-a", deps: { oc, engineState: fakeEngineState(), resolveModel: async () => null } });
  assert.deepEqual(none, { ok: false, code: "budget", reason: "unavailable", taskClass: "nano-a", tier: "nano" });
  const boom = await runEphemeral({
    taskClass: "nano-a",
    deps: { oc, engineState: fakeEngineState(), resolveModel: async () => null, preflight: async () => { throw new Error("x"); } },
  });
  assert.equal(boom.reason, "unavailable");
  assert.equal(oc.calls, 0);
});


// ---------------------------------------------------------------------------
// dispatchGate — a caller's allowance (call count + deadline) for a batch of runs, taken at the dispatch
// ---------------------------------------------------------------------------

const gateOf = (calls, remaining = 60_000) => ({ take: () => (calls-- > 0 ? { ok: true } : { ok: false, reason: "count" }), remainingMs: () => remaining });

test("dispatchGate: refused at the dispatch → {ok:false, code:'allowance'}, no model call, no retry, no session", async () => {
  const oc = countingOc();
  const out = await runEphemeral({ taskClass: "nano-a", deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => null, dispatchGate: gateOf(0) } });
  assert.deepEqual(out, { ok: false, code: "allowance", reason: "count", taskClass: "nano-a", tier: "nano" });
  assert.equal(oc.calls, 0);
});

test("dispatchGate: every dispatch takes it, the tier-escalation retry included; a retry it refuses is not made", async () => {
  const oc = countingOc();
  const run = (n) => runEphemeral({ taskClass: "nano-a", deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => null, validate: async () => false, dispatchGate: gateOf(n) } });
  await run(2);
  assert.equal(oc.calls, 2, "two takes pay for the first attempt and its escalation");
  oc.calls = 0;
  const out = await run(1);
  assert.equal(oc.calls, 1, "the second take was refused: no second dispatch");
  assert.equal(out.code, "allowance");
});

test("dispatchGate: the budget refuses first and a refused budget does not use the allowance", async () => {
  const oc = countingOc();
  let taken = 0;
  const out = await runEphemeral({
    taskClass: "nano-a",
    deps: { preflight: async () => ({ ok: false, reason: "cap" }), oc, engineState: fakeEngineState(), resolveModel: async () => null, dispatchGate: { take: () => (taken++, { ok: true }), remainingMs: () => 1000 } },
  });
  assert.equal(out.code, "budget");
  assert.equal(taken, 0);
});

test("dispatchGate: the wait of a dispatched call is bounded by the time left (shorter than the class's own, never longer), at least one poll", async () => {
  const seen = [];
  const oc = { async runEphemeralSession(o) { seen.push({ timeoutMs: o.timeoutMs, maxAttempts: o.maxAttempts }); return { text: "x" }; } };
  const base = { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => null };
  await runEphemeral({ taskClass: "agent-learning", deps: { ...base, dispatchGate: gateOf(1, 12_500) } });
  await runEphemeral({ taskClass: "agent-learning", deps: { ...base, dispatchGate: gateOf(1, 600_000) } });
  await runEphemeral({ taskClass: "agent-learning", deps: { ...base, dispatchGate: gateOf(1, 0) } });
  await runEphemeral({ taskClass: "nano-a", deps: { ...base, dispatchGate: gateOf(1, 30_000) } });
  assert.deepEqual(seen, [
    { timeoutMs: 12_500, maxAttempts: 12 },
    { timeoutMs: 90_000, maxAttempts: 90 },
    { timeoutMs: 0, maxAttempts: 1 },
    { timeoutMs: 30_000, maxAttempts: 30 },
  ]);
});

// ---------------------------------------------------------------------------
// #62: a run whose session could not be CREATED (nothing was sent, no model call spent) is tried once more
// ---------------------------------------------------------------------------

const CREATE_FAILED = { ok: false, code: "transport-error", createFailed: true, text: "", sid: null };

// An oc whose first `failures.length` calls answer as listed, then the reply.
function flakyOc(failures, reply = { text: "ok", sid: "s" }) {
  const oc = { calls: [], async runEphemeralSession(o) { oc.calls.push(o); return failures[oc.calls.length - 1] ?? reply; } };
  return oc;
}

test("a session that could not be created is tried once more, and the retry's answer is the run's", async () => {
  const oc = flakyOc([CREATE_FAILED]);
  const out = await runEphemeral({ taskClass: "nano-a", deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => OPUS } });
  assert.equal(oc.calls.length, 2);
  assert.equal(out.ok, undefined, "the run succeeded");
  assert.equal(out.text, "ok");
  assert.deepEqual(oc.calls[1].model, oc.calls[0].model, "the same model");
  assert.equal(oc.calls[1].instruction, oc.calls[0].instruction, "the same prompt");
});

test("the retry of a failed create takes no second allowance, asks no second budget check and books no cost for the failed try", async () => {
  const oc = flakyOc([CREATE_FAILED]);
  let taken = 0;
  let asked = 0;
  const reported = [];
  const out = await runEphemeral({
    taskClass: "nano-a",
    deps: {
      preflight: async () => (asked++, { ok: true }), oc, engineState: fakeEngineState(), resolveModel: async () => OPUS,
      dispatchGate: { take: () => (taken++, { ok: true }), remainingMs: () => 60_000 },
      reportCost: async (r) => void reported.push(r),
    },
  });
  assert.equal(out.text, "ok");
  assert.equal(oc.calls.length, 2);
  assert.equal(taken, 1, "one allowance pays for the run, however many times its session had to be created");
  assert.equal(asked, 1);
  assert.equal(reported.length, 1, "only the try that reached a model is booked");
});

test("a create that fails twice ends the run with that failure: one retry, never a third try", async () => {
  const oc = flakyOc([CREATE_FAILED, CREATE_FAILED]);
  const out = await runEphemeral({ taskClass: "nano-a", deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => OPUS } });
  assert.equal(oc.calls.length, 2);
  assert.equal(out.ok, false);
  assert.equal(out.code, "transport-error");
});

test("the retry shares the two-call budget of the failover and the cascade untouched: a create retry does not use up the tier escalation", async () => {
  const oc = flakyOc([CREATE_FAILED]);
  const models = [];
  const out = await runEphemeral({
    taskClass: "nano-a",
    deps: {
      preflight: allow, oc, engineState: fakeEngineState(), resolveModel: tierModelResolver(),
      validate: async (r) => (models.push(r.tier), models.length > 1),
    },
  });
  assert.equal(oc.calls.length, 3, "create retry, then the invalid answer's escalation");
  assert.deepEqual(models, ["nano", "mid"]);
  assert.equal(out.ok, undefined);
});

test("only a failed create is retried: a transport error after the prompt went out, or any other local failure, is not", async () => {
  for (const failure of [
    { ok: false, code: "transport-error", text: "", sid: "s" },
    { ok: false, code: "create-http", text: "", sid: null },
    { ok: false, code: "timeout", text: "", sid: "s" },
  ]) {
    const oc = flakyOc([failure, failure]);
    const out = await runEphemeral({ taskClass: "nano-a", deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => OPUS } });
    assert.equal(oc.calls.length, 1, `${failure.code}: one call`);
    assert.equal(out.code, failure.code);
  }
});

test("the retry waits no longer than the time left of the caller's allowance, and is not made once none is left", async () => {
  const left = [60_000, 20_500];
  const oc = flakyOc([CREATE_FAILED]);
  await runEphemeral({
    taskClass: "agent-learning",
    deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => null, dispatchGate: { take: () => ({ ok: true }), remainingMs: () => left.shift() } },
  });
  assert.deepEqual(oc.calls.map((o) => [o.timeoutMs, o.maxAttempts]), [[60_000, 60], [20_500, 20]]);

  const spent = flakyOc([CREATE_FAILED]);
  const out = await runEphemeral({
    taskClass: "agent-learning",
    deps: { preflight: allow, oc: spent, engineState: fakeEngineState(), resolveModel: async () => null, dispatchGate: { take: () => ({ ok: true }), remainingMs: (() => { const l = [60_000, 0]; return () => l.shift(); })() } },
  });
  assert.equal(spent.calls.length, 1, "the deadline had passed: no retry");
  assert.equal(out.code, "transport-error");
});

test("no dispatchGate: the wait is the class's own, as before", async () => {
  const seen = [];
  const oc = { async runEphemeralSession(o) { seen.push(o); return { text: "x" }; } };
  await runEphemeral({ taskClass: "agent-learning", deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => null } });
  await runEphemeral({ taskClass: "nano-a", deps: { preflight: allow, oc, engineState: fakeEngineState(), resolveModel: async () => null } });
  assert.equal(seen[0].timeoutMs, 90_000);
  assert.equal(seen[0].maxAttempts, 90);
  assert.equal("timeoutMs" in seen[1], false);
});
