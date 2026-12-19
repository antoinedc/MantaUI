// One run end asks the forge once. `afterJobEnded` (index.mjs) settles the run in the run table (W1) and hands the same record to the PR recorder (W6);
// the 10-minute catch-up reads its runs from the run table. Whatever order they run in, one forge question is asked per run end.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createArtifactBook } from "./artifactBook.mjs";
import { createPullArtifacts, REASK_MS } from "./pullArtifacts.mjs";
import { createRunLookup } from "./runLookup.mjs";
import { runWorld } from "./runItemWorld.mjs";

const HEAD = "b".repeat(40);
const BASE = "a".repeat(40);

function rig(t, { pr = null } = {}) {
  const w = runWorld(t);
  const handle = w.store.trackerHandle();
  const book = createArtifactBook({ handle, now: () => w.now, publish: () => {}, warn: () => {} });
  const asked = [];
  const pulls = createPullArtifacts({
    book, runs: createRunLookup({ handle }), now: () => w.now, warn: () => {},
    findOpenPull: async ({ directory, branch }) => (asked.push([directory, branch]), { ok: true, repo: "github.com/acme/app", pr }),
    endedRuns: async (a) => w.binder.endedRuns(a),
  });
  /** What `afterJobEnded` does for a finished record: settle the run table, then give the record to the PR recorder (never waited on there). */
  const ends = async (job) => { w.binder.runEnded(job); return pulls.onRunEnded(job); };
  return { w, book, asked, pulls, ends };
}
const finished = (w, over = {}) => w.job({ branch: "job/fix-the-table", parentDirectory: "/repo", baseSha: BASE, endHead: HEAD, status: "done", finishedAt: w.now, ...over });
const OPEN_PR = { number: 12, title: "Fix the table", url: "https://github.com/acme/app/pull/12", state: "open" };

test("a run end asks the forge once: the run table's settle asks nothing, the recorder asks one question, the catch-up finds the run already handled", async (t) => {
  const { w, book, asked, pulls, ends } = rig(t, { pr: OPEN_PR });
  const job = finished(w);
  await w.bind({ ...job, status: "running", finishedAt: null, endHead: null });
  w.now += 5 * 60_000;
  const out = await ends({ ...job, finishedAt: w.now });
  assert.equal(out.status, "recorded");
  assert.deepEqual(asked, [["/repo", "job/fix-the-table"]], "one forge question for the run end");
  // the catch-up reads the run from the run table and finds its PR artifact: no second question, now or after the re-ask delay
  assert.deepEqual(await pulls.catchUp(), { asked: 0, recorded: 0, rateLimited: false, failed: 0 });
  w.now += REASK_MS + 1;
  await pulls.catchUp();
  assert.equal(asked.length, 1);
  assert.equal(book.all({ includeOlder: true }).rows.filter((r) => r.source === "pull-request").length, 1);
});

test("a run end with no PR yet is not asked about again by the catch-up before the re-ask delay", async (t) => {
  const { w, asked, pulls, ends } = rig(t, { pr: null });
  const job = finished(w);
  await w.bind({ ...job, status: "running", finishedAt: null, endHead: null });
  assert.equal((await ends({ ...job, finishedAt: w.now })).status, "no-pr");
  assert.equal(asked.length, 1);
  await pulls.catchUp();
  assert.equal(asked.length, 1, "the run end's own question counts: the catch-up waits");
  w.now += REASK_MS + 1;
  await pulls.catchUp();
  assert.equal(asked.length, 2, "after the delay the catch-up asks once more (a PR may have been opened since)");
});

test("a run that left no commit asks nothing; the run table lists only ended runs with a branch and a code version, from an index", async (t) => {
  const { w, asked, pulls, ends } = rig(t, { pr: OPEN_PR });
  const plain = finished(w, { endHead: BASE, title: "No commit" });
  await w.bind({ ...plain, status: "running", finishedAt: null });
  assert.equal((await ends(plain)).status, "no-commits");
  const noBranch = finished(w, { branch: null, worktree: null, title: "Read only" });
  await w.bind({ ...noBranch, status: "running", finishedAt: null });
  await ends(noBranch);
  assert.deepEqual(asked, []);
  const ok = finished(w, { title: "With a commit" });
  await w.bind({ ...ok, status: "running", finishedAt: null, endHead: null });
  await ends(ok);
  assert.deepEqual(w.binder.endedRuns({ since: 0 }).map((r) => [r.jobId, r.branch, r.endHead, r.directory, r.baseSha]), [[ok.id, "job/fix-the-table", HEAD, "/repo", null]]);
  await pulls.catchUp();
  assert.equal(asked.length, 1);
});
