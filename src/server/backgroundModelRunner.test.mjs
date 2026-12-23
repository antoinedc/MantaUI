// backgroundModelRunner.test.mjs — the neutral background model runner the shared knowledge runs on:
// knowledge task classes only, an active set of its own, a reaper that only owns `knowledge:` titles, and no
// ledger or folder of its own. Hermetic: injected oc / resolver / stores.

import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { statePath } from "../shared/paths.mjs";
import {
  TASK_CLASSES,
  KNOWLEDGE_TITLE_PREFIX,
  activeSessionsStore,
  assembleContext,
  createEphemeralReaper,
  getTaskClass,
  runEphemeral,
  selectReapCandidates,
} from "./backgroundModelRunner.mjs";
import { allow, fakeStore } from "./backgroundModelRunnerFixtures.mjs";

const OPUS = { providerID: "anthropic", modelID: "claude-opus-4" };
const memoryStore = fakeStore;

test("the runner knows exactly the knowledge classes; a class that is not a knowledge class is unknown", async () => {
  assert.deepEqual(Object.keys(TASK_CLASSES).sort(), [
    "agent-change-review", "agent-learning", "agent-rule-check", "agent-script-review", "agent-trial-grade", "curator-notes", "curator-rules", "curator-skills",
    "knowledge-actions", "knowledge-capture", "knowledge-corrections", "knowledge-trial", "outside-check", "upgrade-verify",
  ]);
  for (const name of ["ambient-summarize", "gatekeeper", "worthiness", "digest-compose", "suggest", "triage", "spawn"]) {
    assert.throws(() => getTaskClass(name), /unknown task class/, name);
  }
  await assert.rejects(runEphemeral({ taskClass: "gatekeeper", deps: { oc: {}, resolveModel: async () => OPUS, preflight: allow } }), /unknown task class "gatekeeper"/);
});

test("a run titles its headless session knowledge:<class>, keeps its id in the active set while it runs and drops it after", async () => {
  const activeStore = memoryStore();
  const seen = [];
  const oc = {
    async runEphemeralSession(opts) {
      await opts.onCreated("sid-1");
      seen.push({ title: opts.title, active: [...(activeStore.peek().activeEphemeral ?? [])] });
      return { text: "answer", sid: "sid-1" };
    },
  };
  const out = await runEphemeral({ taskClass: "knowledge-capture", context: [{ priority: 1, text: "hello" }], deps: { oc, activeStore, resolveModel: async () => OPUS, preflight: allow } });
  assert.equal(out.text, "answer");
  assert.deepEqual(seen, [{ title: "knowledge:knowledge-capture", active: ["sid-1"] }]);
  assert.deepEqual(activeStore.peek().activeEphemeral, []);
});

test("the default active set lives in ~/.manta/background-runner.json ", async () => {
  const oc = {
    async runEphemeralSession(opts) {
      await opts.onCreated("sid-default");
      const mid = JSON.parse(await readFile(statePath("background-runner.json"), "utf-8"));
      assert.deepEqual(mid.activeEphemeral, ["sid-default"]);
      return { text: "ok", sid: "sid-default" };
    },
  };
  await runEphemeral({ taskClass: "curator-notes", deps: { oc, resolveModel: async () => OPUS, preflight: allow } });
  assert.deepEqual((await activeSessionsStore.load()).activeEphemeral, []);
});

test("the routing agent label is neutral: background:<class>", async () => {
  const seen = [];
  const { defaultResolveModel } = await import("./backgroundModelRunner.mjs");
  await defaultResolveModel(
    { taskClass: "knowledge-capture", tier: "nano", meta: getTaskClass("knowledge-capture"), configGet: async () => ({}) },
    { listModels: async () => [], route: (args) => { seen.push(args); return null; } },
  );
  assert.equal(seen[0].agent, "background:knowledge-capture");
  assert.equal(seen[0].policy.perAgent["background:knowledge-capture"], "fast");
});

test("onOperation observes every attempt and outcome; a throwing observer never changes the run", async () => {
  const events = [];
  const oc = { async runEphemeralSession() { return { text: "fine", sid: "s" }; } };
  const base = { oc, activeStore: memoryStore(), resolveModel: async () => OPUS, preflight: allow, validate: async () => true };
  const out = await runEphemeral({ taskClass: "knowledge-corrections", deps: { ...base, onOperation: async (e) => { events.push(e); } } });
  assert.equal(out.text, "fine");
  assert.deepEqual(events.map((e) => [e.phase, e.operation, e.taskClass, e.code]), [
    ["attempt", "knowledge-corrections", "knowledge-corrections", null],
    ["outcome", "knowledge-corrections", "knowledge-corrections", "ok"],
  ]);
  const again = await runEphemeral({ taskClass: "knowledge-corrections", deps: { ...base, onOperation: async () => { throw new Error("observer down"); } } });
  assert.equal(again.text, "fine");
});

test("without an observer a run reports nothing anywhere (no ledger dependency)", async () => {
  const oc = { async runEphemeralSession() { return { text: "x", sid: "s" }; } };
  const out = await runEphemeral({ taskClass: "knowledge-capture", deps: { oc, activeStore: memoryStore(), resolveModel: async () => OPUS, preflight: allow } });
  assert.equal(out.ok, undefined);
});

test("assembleContext defaults to the knowledge classes' budgets", () => {
  const big = "x".repeat(8000 * 4 + 40);
  const text = assembleContext([{ priority: 1, text: big }], { taskClass: "knowledge-capture" });
  assert.equal(text.length, 8000 * 4, "a lone overflowing block is truncated to the class budget");
});

test("the reaper owns Manta's stamped `knowledge:` sessions by default: it sweeps old orphans, spares the active set, recent, foreign and unstamped sessions", async () => {
  const now = 10_000_000;
  const old = now - 31 * 60_000;
  const sessions = [
    { id: "orphan", title: "knowledge:curator-notes", time: { created: old }, metadata: { manta: { internal: true } } },
    { id: "live", title: "knowledge:knowledge-capture", time: { created: old }, metadata: { manta: { internal: true } } },
    { id: "fresh", title: "knowledge:knowledge-capture", time: { created: now - 1000 }, metadata: { manta: { internal: true } } },
    { id: "users-own", title: "knowledge: onboarding notes", time: { created: old } },
    { id: "foreign", title: "other:gatekeeper", time: { created: old } },
    { id: "human", title: "Fix the bug", time: { created: old } },
  ];
  assert.deepEqual(selectReapCandidates({ sessions, activeSet: ["live"], nowMs: now }), ["orphan"]);
  const deleted = [];
  const reaper = createEphemeralReaper({
    activeStore: memoryStore({ activeEphemeral: ["live"] }),
    listSessions: async () => sessions,
    deleteSession: async (id) => { deleted.push(id); },
    now: () => now,
  });
  assert.deepEqual(await reaper.tick(), ["orphan"]);
  assert.deepEqual(deleted, ["orphan"]);
  assert.equal(KNOWLEDGE_TITLE_PREFIX, "knowledge:");
});

test("a run's own session rules reach the session it is run on (the outside check may only read)", async () => {
  const seen = [];
  const permissions = [{ action: "*", resource: "*", effect: "deny" }];
  const oc = { runEphemeralSession: async (opts) => (seen.push(opts.permissions), { text: "answer", sid: "sid-1" }) };
  await runEphemeral({ taskClass: "outside-check", deps: { oc, permissions, activeStore: memoryStore(), resolveModel: async () => OPUS, preflight: allow } });
  assert.deepEqual(seen, [permissions]);
});
