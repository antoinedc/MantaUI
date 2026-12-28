// The routines poller's first tick reads the knowledge, agents and tracker engines and the artifact sinks. index.mjs builds them with
// top-level awaits in between, so a poller started before them runs into "Cannot access … before initialization". index.mjs can't be
// imported by a test, so this reads the real startup code (as the other index.mjs wiring tests do).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf-8");

test("index.mjs starts the routines poller after everything it reads is built, and has it wait for the project registry", () => {
  const start = index.indexOf("= startRoutinesPoller(routinesEngine, { ready: () => knowledgeEngine.ready() });");
  assert.ok(start > 0, "the boot start waits for the knowledge layer (the project registry) to be ready");
  for (const built of ["const knowledgeEngine = ", "const agentsEngine = ", "const trackerEngine = ", "routineFailuresSink = createRoutineFailures("]) {
    const at = index.indexOf(built);
    assert.ok(at > 0 && at < start, `${built.trim()} comes before the poller starts`);
  }
});

test("index.mjs gives the routines what keeps a held failure quiet, only while recovery is on, and the engine what says it after all", () => {
  assert.match(index, /recordFailure: FAILURE_RECOVERY \? \(jobId\) => recordRunNow\(.*runBinder: \(\) => runItemSink, ledger: recoverySink \}\)\(jobId\) : null,/);
  assert.ok(index.includes("sayFailed: (runId) => routinesEngine.notifyGivenUp(runId),"));
});

test("index.mjs gives the job engine what reopens a routine's chat that has no window", () => {
  assert.ok(index.includes("openSessionChat: (input) => agentsEngine.openSessionChat(input),"));
});
