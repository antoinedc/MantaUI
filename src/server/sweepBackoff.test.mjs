// Box saturation 2026-12-19, F4: every sweep that reads opencode through the main pool is wired to skip a tick while that pool has a queue.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { startPoller } from "./startPoller.mjs";
import { PRIORITY_QUEUE_THRESHOLD } from "./ocBackoff.mjs";
import { createForeignResumeWatch } from "./foreignResume.mjs";
import { createChatSupervisor } from "./chatSupervisor.mjs";
import { createStatusReconciler } from "./statusReconcile.mjs";
import { createStreamInterpreter } from "./streamInterp.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const recorder = { observe() {} };

test("startPoller: a tick the skip refuses does not run, and the next tick asks again", async () => {
  let skip = true;
  let runs = 0;
  const p = startPoller(async () => void (runs += 1), { intervalMs: 10, immediate: false, recorder, skip: () => skip });
  await sleep(60);
  assert.equal(runs, 0, "queued: no tick ran");
  skip = false;
  await sleep(60);
  p.stop();
  assert.ok(runs >= 1, "the queue cleared: the sweep runs again");
});

test("startPoller: without a skip every tick runs as before", async () => {
  let runs = 0;
  const p = startPoller(async () => void (runs += 1), { intervalMs: 10, immediate: false, recorder });
  await sleep(60);
  p.stop();
  assert.ok(runs >= 1);
});

test("foreign-resume: its periodic sweep reads nothing while skipTick says the pool is queued", async () => {
  let reads = 0;
  let skip = true;
  const watch = createForeignResumeWatch({ serveUptimeMs: async () => null, listRunning: async () => (reads += 1, []), readSynthetics: async () => [], skipTick: () => skip });
  watch.start({ everyMs: 10 });
  await sleep(60);
  assert.equal(reads, 0);
  skip = false;
  await sleep(60);
  watch.stop();
  assert.ok(reads >= 1);
});

test("chat supervisor: its periodic sweep adopts and reads nothing while skipTick says the pool is queued", async () => {
  let looks = 0;
  let skip = true;
  const sup = createChatSupervisor({ isSupervised: () => false, pendingWork: async () => ({}), deliver: async () => ({}), candidates: async () => (looks += 1, []), skipTick: () => skip });
  sup.start({ everyMs: 10 });
  await sleep(60);
  assert.equal(looks, 0);
  skip = false;
  await sleep(60);
  sup.stop();
  assert.ok(looks >= 1);
});

test("status reconcile: the periodic pass is skipped while the pool is queued (a turn-end or reconnect pass still runs)", async () => {
  let reads = 0;
  let skip = true;
  const rec = createStatusReconciler({
    listActiveSessionIds: async () => (reads += 1, []),
    listPermissions: async () => [],
    listQuestions: async () => [],
    interp: createStreamInterpreter({ publish() {}, now: () => 1 }),
    autoAllow: async () => false,
    ownsSession: () => false,
    isAutoAnswered: () => false,
    skip: () => skip,
  });
  const poller = rec.start({ intervalMs: 10 });
  await sleep(60);
  assert.equal(reads, 0);
  skip = false;
  await sleep(60);
  poller.stop();
  assert.ok(reads >= 1);
});

test("index.mjs and delegate.mjs wire every sweep to the backoff", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const delegate = readFileSync(new URL("./delegate.mjs", import.meta.url), "utf8");
  for (const label of ["seat-retry-sweep", "internal-sessions-prune", "status-reconcile", "foreign-resume", "chat-supervisor"]) {
    assert.ok(index.includes(`backoffWhileOcQueued("${label}")`), `${label} in index.mjs`);
  }
  for (const label of ["research-sweep", "research-used-sweep", "requests-reconcile", "outbox", "knowledge-repo-gc"]) {
    assert.ok(index.includes(`backoffWhileOcQueued("${label}")`), `${label} in index.mjs`);
  }
  // the tracker's sweep launches work people wait for: it skips only above a queue of 4, like the settle pass
  assert.ok(index.includes(`backoffWhileOcQueued("tracker-sweep", { threshold: PRIORITY_QUEUE_THRESHOLD })`), "tracker-sweep");
  assert.ok(delegate.includes(`backoffWhileOcQueued("delegate-activity")`), "delegate-activity in delegate.mjs");
  // the two sweeps that release work wait for a queue of more than 4, not the first waiting request
  assert.ok(index.includes(`backoffWhileOcQueued("missed-question-sweep", { threshold: PRIORITY_QUEUE_THRESHOLD })`), "missed-question-sweep");
  assert.ok(delegate.includes(`backoffWhileOcQueued("delegate-settle", { threshold: PRIORITY_QUEUE_THRESHOLD })`), "delegate-settle");
  assert.equal(PRIORITY_QUEUE_THRESHOLD, 4);
});
