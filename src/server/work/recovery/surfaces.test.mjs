// What every screen reads while failure recovery is on (failed-tasks spec §8, design "The rule"): nothing is failed, a recovering task
// counts as running, and a failure's question is counted once. With it off (`recovery: null`) the existing tests of each surface hold.
import { test } from "node:test";
import assert from "node:assert/strict";
import { statusWorld, P } from "../statusWorld.mjs";
import { createRecoveryView } from "./view.mjs";
import { needsCountsOf } from "../needsCounts.mjs";
import { createFailureScan, decisionEntries } from "../pingReads.mjs";
import { createDelegateView } from "../../delegateView.mjs";
import { pickOtherModel } from "../../delegate.mjs";

const record = (w, job, state, step = "look") =>
  w.store.trackerHandle().run("INSERT INTO recovery(id,project_slug,item_id,root_job_id,latest_job_id,cause,state,step,first_failed_at) VALUES (?,?,?,?,?,'stalled',?,?,?)",
    `rec_${job.id}`, P, w.sql("SELECT item_id FROM item_run WHERE job_id=?", job.id).item_id, job.id, job.id, state, step, w.now);

test("a failed task being recovered is running, not failed, and listed under Now", async (t) => {
  const w = statusWorld(t);
  const job = await w.ended("failed");
  const view = createRecoveryView({ handle: w.store.trackerHandle() });
  record(w, job, "recovering", "check");
  assert.equal(await w.status(), "failed", "off: as today");
  const on = w.readsOver(undefined, { recovery: view });
  const home = (await on.home()).projects.find((p) => p.slug === P);
  assert.deepEqual([home.status, home.facts.running, home.facts.recovering, home.facts.failedOpen], ["on-track", 1, 1, 0]);
  const [row] = view.nowRows(P);
  assert.deepEqual(row.recovery, { state: "recovering", step: "check", text: "Checking what already went out" });
});

test("a question for two projects counts once in the box and once in each", () => {
  const wait = { itemId: null, project: null, reason: "failure", since: 1, waitId: "fq_1", holdSeq: 1, failure: { projects: ["a", "b"] } };
  assert.deepEqual(needsCountsOf({ itemWaits: [wait] }), { byProject: { a: 1, b: 1 }, total: 1 });
});

test("a failure from before the switch-on sends no notification, and 'a check failed' is no longer sent", async () => {
  const wait = { itemId: null, project: "a", reason: "failure", since: 1, waitId: "fq_1", holdSeq: 1, question: "Try again?" };
  assert.equal(decisionEntries({ itemWaits: [wait] }).length, 1);
  assert.equal(decisionEntries({ itemWaits: [{ ...wait, quiet: true }] }).length, 0);
  const sent = [];
  const scan = createFailureScan({ handle: { get: () => assert.fail("nothing is read"), all: () => [], run: () => {} }, failures: (f) => sent.push(f), recoveryOn: true });
  assert.deepEqual(await scan.scan(), { scanned: 0, sent: 0 });
  assert.equal(sent.length, 0);
});

test("the task list keeps status failed and says recovering, which the current iPhone app prints", () => {
  const recovery = { state: "recovering", step: "retry", text: "Trying once more" };
  const jobs = [{ id: "job_1", status: "failed" }, { id: "job_2", status: "failed" }];
  const deps = { loadJobs: async () => jobs, listProjects: async () => [], listModels: async () => [] };
  const [one, two] = createDelegateView({ ...deps, recovery: () => ({ jobs: () => new Map([["job_1", recovery]]) }) }).decorateList(jobs);
  assert.deepEqual([one.status, one.statusLabel, one.recovery], ["failed", "recovering", recovery]);
  assert.deepEqual([two.statusLabel, "recovery" in two], ["failed", false]);
  assert.equal(createDelegateView(deps).decorateList(jobs)[0].statusLabel, "failed", "off: as today");
});

test("the other model offered is picked among what the box allows, also with automatic routing off", async () => {
  const listModels = async () => [{ providerID: "google", id: "gemini-large", name: "Gemini", capabilities: { toolcall: true } }];
  const deps = { listModels, configGet: async () => ({}), routingServices: { priceOf: () => null } };
  const picked = await pickOtherModel({ subagentType: "general" }, () => true, deps);
  assert.ok(picked.length <= 1);
  assert.deepEqual(await pickOtherModel({ subagentType: "general" }, () => false, deps), []);
});

test("off: a box with failures recorded in the ledger answers every status read exactly as one without", async (t) => {
  const w = statusWorld(t);
  const job = await w.ended("failed");
  const reads = async () => {
    const off = w.readsOver(undefined, { recovery: null });
    return JSON.stringify([await off.home(), await w.status()]);
  };
  const before = await reads();
  record(w, job, "recovering", "check");
  assert.equal(await reads(), before);
});
