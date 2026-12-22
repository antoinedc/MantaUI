// The task list sent to the apps (tech review 2026-12-22, brief 2): one read of the progress file per list, whatever the number of
// tasks, and no `permission` / `launch` in a list row. Single-task answers keep both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { statePath } from "../shared/paths.mjs";
import { listJobs, getJob, saveJobs } from "./delegate.mjs";

const realParse = JSON.parse;
let progressParses = 0;
JSON.parse = function (text, ...rest) {
  if (typeof text === "string" && text.includes("PROGRESS_FILE_MARK")) progressParses++;
  return realParse.call(this, text, ...rest);
};

const rec = (i, extra = {}) => ({
  id: `job${i}`, name: `job ${i}`, status: i % 2 ? "running" : "done", childSessionID: `ses_${i}`, parentSessionID: "ses_p", createdAt: i, prompt: "do it", result: "did it",
  permission: [{ permission: "bash", pattern: "**", action: "allow" }], launch: { messageId: `msg_${i}`, restore: { permission: [], projectPatterns: [] } }, ...extra,
});
const report = (i) => ({ sessionID: `ses_${i}`, label: `PROGRESS_FILE_MARK ${i}`, state: "working", step: 1, total: 2, detail: "", updatedAt: 1 });

test("a list reads the progress file once, and every row is the single-task answer without permission and launch", async () => {
  const jobs = [...Array.from({ length: 30 }, (_, i) => rec(i)), rec(30, { childSessionID: null }), rec(31, { status: "queued", queuedAt: 1 })];
  await saveJobs(jobs);
  writeFileSync(statePath("progress.json"), JSON.stringify(Object.fromEntries([1, 2, 31].map((i) => [`ses_${i}`, report(i)])), null, 2));

  progressParses = 0;
  const rows = await listJobs({});
  assert.equal(progressParses, 1);

  assert.equal(rows.length, 32);
  for (const row of rows) {
    const one = await getJob(row.id);
    assert.ok(one.permission && one.launch, "a single-task answer keeps both");
    const { permission: _p, launch: _l, progress, ...expected } = one;
    const { progress: listed, queuePosition, waiting, ...got } = row;
    assert.deepEqual(got, expected, row.id);
    // a queued task shows no progress in a list
    assert.deepEqual(listed, row.status === "queued" ? null : progress, row.id);
    assert.equal(queuePosition, row.status === "queued" ? 1 : undefined);
    assert.equal(typeof waiting, row.status === "queued" ? "string" : "undefined");
  }
  assert.equal(rows.find((r) => r.id === "job1").progress.label, "PROGRESS_FILE_MARK 1");
});
