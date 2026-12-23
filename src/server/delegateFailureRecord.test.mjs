// A failed task's record says, typed, what it failed on: `failure: { type, status, provider, model, seatId }`. Never the provider's text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { finishV2Job } from "./delegate.mjs";

const job = (over = {}) => ({ id: "job_1", engine: "v2", status: "running", childSessionID: "ses_1", submittedAt: 1000, model: "acme/asked", completionOwner: "opencode", ...over });
const REFUSED = [
  { type: "idle", outcome: "failed", error: { type: "provider.auth", status: 401 }, time: { created: 500 } }, // an earlier attempt's
  { type: "assistant", model: { providerID: "acme", id: "large" }, time: { created: 1100 } },
  { type: "idle", outcome: "failed", error: { type: "provider.content-filter", message: "raw provider words" }, time: { created: 1200 } },
];

async function finish(record, status, { rows = REFUSED, ...opts } = {}) {
  let jobs = [record];
  await finishV2Job(record, status, status === "failed" ? "blocked" : null, {
    load: async () => structuredClone(jobs),
    save: async (next) => { jobs = next; },
    listRawTimeline: async () => { if (rows instanceof Error) throw rows; return rows; },
    seatOf: () => "seat_2",
    listProjects: async () => [],
    clearProgress: async () => {},
    now: () => 2000,
  }, opts);
  return jobs[0];
}

test("a refused run records the typed error, the model that answered and the account, and no provider text", async () => {
  const done = await finish(job(), "failed");
  assert.deepEqual(done.failure, { type: "provider.content-filter", status: null, provider: "acme", model: "large", seatId: "seat_2" });
});

test("a run the box ended (time limit) does not take the type of an earlier turn's error", async () => {
  const done = await finish(job(), "failed", { endReason: "time-limit" });
  assert.deepEqual([done.failure.type, done.failure.status], [null, null]);
});

test("an error from an earlier attempt is ignored when this attempt's turn recorded none", async () => {
  const done = await finish(job(), "failed", { rows: REFUSED.slice(0, 2) });
  assert.deepEqual([done.failure.type, done.failure.status], [null, null]);
});

test("a history that can't be read leaves the type empty, keeps what the record knows, and the task still ends", async () => {
  const done = await finish(job(), "failed", { rows: new Error("opencode is down") });
  assert.equal(done.status, "failed");
  assert.deepEqual(done.failure, { type: null, status: null, provider: "acme", model: "asked", seatId: "seat_2" });
});

test("a finished run records no failure", async () => {
  const done = await finish(job(), "done");
  assert.equal(done.failure, undefined);
});
