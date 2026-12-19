// The work screens show what a running job is doing from MEMORY (work modes W4 §3.2 `liveLine`): the activity poll that writes a job's line on its
// record also keeps it on the job's live entry, so a screen reads it with no job-store read.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { statePath } from "../shared/paths.mjs";
import { loadJobs, saveJobs, tickActivity } from "./delegate.mjs";
import { createJobLiveness } from "./jobLiveness.mjs";
import { defaultJobProgress } from "./jobProgressView.mjs";

const MAIN = statePath("delegate-jobs.json");
const running = (i) => ({
  id: `run${i}`, name: `run${i}`, status: "running", engine: "v2", origin: "delegate", completionOwner: "manta", childSessionID: `ses_run${i}`, parentSessionID: "ses_p",
  attempt: 1, createdAt: 1, startedAt: 1, launchState: "running", baseCeilingMs: 4 * 3600_000, ceilingMs: 4 * 3600_000, extensions: [], ceilingWarnedFor: null, endReason: null,
  endedBlocked: false, lastProgressAt: null, activity: "starting", model: "anthropic/claude-a", jobProgress: defaultJobProgress(),
});
beforeEach(() => { rmSync(MAIN, { force: true }); rmSync(`${MAIN}.live`, { force: true }); });
const said = (text) => [{ info: { role: "assistant", providerID: "anthropic", modelID: "claude-a" }, parts: [{ type: "text", text }] }];

test("the activity poll puts a running job's line on its live entry; it is read from memory and gone when the job's entry is", async () => {
  const jobs = [running(1), running(2)];
  await saveJobs(jobs);
  const liveness = createJobLiveness();
  for (const j of jobs) liveness.ensure(j);
  assert.equal(liveness.lineOf("run1"), null, "nothing yet");
  await tickActivity({ listMessages: async (sid) => said(sid === "ses_run1" ? "Reading the tests" : "Writing the report"), liveness });
  const record = (await loadJobs()).find((j) => j.id === "run1");
  assert.match(record.activity, /Reading the tests/);
  assert.equal(liveness.lineOf("run1"), record.activity, "the same line the record carries");
  assert.match(liveness.lineOf("run2"), /Writing the report/);
  liveness.drop("run1");
  assert.equal(liveness.lineOf("run1"), null, "a job that is no longer live has no line");
  assert.equal(liveness.lineOf("unknown"), null);
});

test("a line that has not changed is still kept (the record is not rewritten, the entry is current)", async () => {
  const job = running(1);
  await saveJobs([job]);
  const liveness = createJobLiveness();
  liveness.ensure(job);
  const messages = async () => said("Same thing");
  await tickActivity({ listMessages: messages, liveness });
  liveness.setLine("run1", null);
  await tickActivity({ listMessages: messages, liveness }); // unchanged on the record: the early return must not skip the memory update
  assert.match(liveness.lineOf("run1"), /Same thing/);
});
