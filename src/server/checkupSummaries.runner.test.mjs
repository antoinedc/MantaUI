// The check-up's limits (40 model calls and 5 minutes per started week of lookback) measured on the PRODUCTION runner path: createCheckupSummaries →
// askThroughRunner → createKnowledgeRunner → runEphemeral → the session primitive. Only the model session itself, the clock and the budget are fakes, so a
// retry inside the runner (the quality cascade) and a slow read are counted the way the box counts them.
import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSecretScanner } from "./knowledge/secretScan.mjs";
import { createKnowledgeRunner } from "./knowledge/integration.mjs";
import { runEphemeral } from "./backgroundModelRunner.mjs";
import { allow, fakeStore } from "./backgroundModelRunnerFixtures.mjs";
import { createCheckupSummaries, askThroughRunner, CALLS_MAX, DAY, STEP_BUDGET_MS } from "./checkupSummaries.mjs";

const NOW = Date.parse("2026-12-06T09:00:00");
const ANSWER = JSON.stringify({ kind: "review-code", corrections: [] });

const msg = (id, role, text) => ({ info: { id, role }, parts: [{ type: "text", text }] });
const sessions = (n) => Array.from({ length: n }, (_, i) => ({ id: `s${String(i).padStart(3, "0")}`, directory: "/work/site", time: { created: NOW - DAY, updated: NOW - DAY + i * 1000 } }));

/**
 * The runner exactly as index.mjs builds it, over a fake model session. `session(call)` answers one model dispatch; every call is recorded with the
 * time bound it was given.
 */
function rig({ n = 1, session, now = () => NOW, listMessages, limits } = {}) {
  const calls = [];
  const oc = {
    runEphemeralSession: async (opts) => {
      calls.push({ timeoutMs: opts.timeoutMs, maxAttempts: opts.maxAttempts, model: opts.model });
      return session({ n: calls.length, opts });
    },
  };
  const budget = { check: async () => ({ ok: true }), record: async () => {} };
  const knowledgeRunner = createKnowledgeRunner({
    runEphemeral: (a) => runEphemeral({ ...a, deps: { ...a.deps, activeStore: fakeStore(), resolveModel: async () => null } }),
    oc,
    configGet: async () => ({}),
    backgroundBudget: budget,
  });
  const list = sessions(n);
  let stored = null;
  const engine = createCheckupSummaries({
    listSessions: async () => list,
    listMessages: listMessages ?? (async (sid) => [msg("m1", "user", `please review the pull request ${sid}`)]),
    isUserAuthored: () => true,
    typedSessions: async () => ({ sessions: new Set(list.map((x) => x.id)), since: null }),
    listJobs: async () => [],
    ask: askThroughRunner(knowledgeRunner),
    scanner: createSecretScanner({ loadLint: async () => ({ preset: { meta: { id: "p" } }, lintSource: async () => ({ messages: [] }) }), secretValues: () => [] }),
    secretValues: () => [],
    store: { load: async () => stored, save: async (d) => void (stored = JSON.parse(JSON.stringify(d))) },
    now,
    log: { warn: () => {} },
    ...(limits ? { limits } : {}),
  });
  return { calls, engine, stored: () => stored };
}

test("askThroughRunner runs the budgeted learning class and hands the runner the check-up's dispatch gate", async () => {
  let got = null;
  const ask = askThroughRunner(async (args) => ((got = args), { ok: true, text: "x" }));
  const gate = { take: () => ({ ok: true }), remainingMs: () => 1 };
  assert.deepEqual(await ask("the prompt", gate), { ok: true, text: "x" });
  assert.equal(got.taskClass, "agent-learning");
  assert.equal(got.deps.dispatchGate, gate);
  assert.deepEqual(await askThroughRunner(async () => ({ ok: false, code: "budget" }))("p", gate), { ok: false, code: "budget" });
});

test("askThroughRunner with a work type books the call under it, keeps the learning model class, and tells the budget's reason; without one it is unchanged", async () => {
  let got = null;
  const ask = askThroughRunner(async (args) => ((got = args), { ok: false, code: "budget", reason: "window-busy" }), { workType: "tracker-triage" });
  assert.deepEqual(await ask("p"), { ok: false, code: "budget", reason: "window-busy" });
  assert.equal(got.workType, "tracker-triage");
  assert.equal(got.taskClass, "agent-learning");
  await askThroughRunner(async (args) => ((got = args), { ok: true, text: "x" }))("p");
  assert.equal("workType" in got, false, "the check-up's calls stay on their own class's work type");
});

test(`the ${CALLS_MAX} calls are counted at the model, retries included: a first answer that fails and is asked again costs two`, async () => {
  // every first attempt of a conversation comes back empty (the runner's one tier-escalation retry), the second answers
  const pending = new Set();
  const r = rig({
    n: 30,
    session: async ({ opts }) => {
      const key = opts.instruction;
      if (!pending.has(key)) {
        pending.add(key);
        return { ok: false, code: "empty-output", text: "" };
      }
      pending.delete(key);
      return { text: ANSWER };
    },
  });
  const out = await r.engine.section();
  assert.equal(r.calls.length, CALLS_MAX, "never more than 40 model calls, however many were retries");
  // 40 calls pay for at most 20 conversations (each costs a call and its retry); a conversation whose retry the cap refused is not reached
  assert.ok(out.summarised <= CALLS_MAX / 2 && out.summarised >= CALLS_MAX / 2 - 3, `${out.summarised} conversations summarised`);
  assert.equal(out.summarised + out.omitted.limit, 30, "every other conversation is counted as not reached");
  assert.equal(r.stored().entries["s029"].summary.kind, "review code", "the newest conversations were the ones summarised");
  assert.equal(r.stored().entries["s000"], undefined, "a conversation that wasn't reached isn't remembered, so the next check-up takes it");
});

test("a retry the allowance can't pay for isn't made: the conversation is counted as not reached and the single call is not wasted twice", async () => {
  const r = rig({ n: 1, limits: { callsPerWeek: 1 }, session: async () => ({ ok: false, code: "empty-output", text: "" }) });
  const out = await r.engine.section();
  assert.equal(r.calls.length, 1, "the escalation retry was refused at the dispatch");
  assert.equal(out.omitted.limit, 1);
  assert.equal(r.stored(), null);
});

test("the time allowance is enforced at the dispatch: a read that ends after the deadline starts no model call", async () => {
  let t = NOW;
  const r = rig({
    n: 4,
    now: () => t,
    listMessages: async () => {
      t += STEP_BUDGET_MS + 1000; // the read alone used up the 5 minutes
      return [msg("m1", "user", "please review the pull request")];
    },
    session: async () => ({ text: ANSWER }),
  });
  const out = await r.engine.section();
  assert.equal(r.calls.length, 0);
  assert.equal(out.omitted.limit, 4);
});

test("a call in flight is bounded to the time that is left: the session gets a wait no longer than the allowance", async () => {
  let t = NOW;
  const r = rig({
    n: 1,
    now: () => t,
    listMessages: async () => {
      t += STEP_BUDGET_MS - 20_000; // 20 seconds of the 5 minutes remain
      return [msg("m1", "user", "please review the pull request")];
    },
    session: async () => ({ text: ANSWER }),
  });
  await r.engine.section();
  assert.equal(r.calls.length, 1);
  assert.ok(r.calls[0].timeoutMs <= 20_000, `the wait was ${r.calls[0].timeoutMs} ms`);
  assert.ok(r.calls[0].maxAttempts <= 20, `${r.calls[0].maxAttempts} polls`);
});
