// A continuation is the same task (docs/reviews/2026-12-22-fix-design-failed-tasks-recover.md, brief 2): the real `continueJob`, the real request
// delivery and store, the real run binder and failure rule, and real git. Only opencode and tmux are fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./store.mjs";
import { createRequestDelivery } from "./delivery.mjs";
import { git } from "./snapshots.mjs";
import { buildCompletionText, continueJob, startQueued, stopJob } from "../delegate.mjs";
import { failedTask, roundWorld, PARENT } from "../fixtures/delegateRoundWorld.mjs";
import { runWorld } from "../work/runItemWorld.mjs";
import { STANDING_FAILURE } from "../work/failureRule.mjs";

const PROJECT = "pilot-1234567890";
const AUTHOR = ["-c", "user.name=t", "-c", "user.email=t@t"];
const commit = async (dir, file, text) => { await writeFile(join(dir, file), text); await git(dir, ["add", "."]); await git(dir, [...AUTHOR, "commit", "-qm", file]); };

/** A tracked task that was handed over, committed (or not), failed and left its item in the failed state. */
async function world(t, { commits = true, status = "failed" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "continuation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "state.sqlite");
  const store = createRequestStore({ path, now: () => 10 });
  store.enroll({ sessionId: PARENT, projectSlug: PROJECT, enabled: true });
  const ask = (messageId, text, createdAt) => {
    store.reserveHuman({ sessionId: PARENT, messageId, text, createdAt });
    store.delivered({ sessionId: PARENT, messageId, origin: "user" });
    store.classify({ sessionId: PARENT, messageId, intents: [{ kind: "new", span: { start: 0, end: text.length, quote: text }, title: text }] });
  };
  ask("human", "Fix the parser", 10);
  const parts = [];
  const delivery = createRequestDelivery({ store, path, snapshotRoot: join(root, "snapshots"), warn: () => {},
    listMessages: async () => [{ info: { id: "assistant", role: "assistant", agent: "build" }, parts }], repositoryOf: async () => ({ slug: PROJECT, canonicalId: "path:synthetic" }) });
  const runs = runWorld(t, { store });
  t.after(() => delivery.close());

  const dir = join(root, "project");
  await git(root, ["init", "-q", "-b", "main", dir]);
  await commit(dir, "app.txt", "one\n");
  const wt = join(root, "wt");
  await git(dir, ["worktree", "add", "-q", "-b", "job/fix-the-parser", wt]);
  const baseSha = await git(wt, ["rev-parse", "HEAD"]);

  // one live tool call of the lead, answered by `launch` through the delivery adapter
  let calls = 0;
  const call = (tool, args, launch, callID = `call${++calls}`) => {
    if (!parts.some((p) => p.callID === callID)) parts.push({ type: "tool", tool, callID, state: { status: "running", input: args, time: { start: 11 } } });
    return delivery.dispatch({ tool, input: { ...args, sessionID: PARENT, messageID: "assistant", callID }, launch });
  };

  // the first run, as a tracked launch makes it
  let tracking;
  const first = await call("delegate", { prompt: "Fix the parser" }, async () => {
    const { currentRequestLaunch } = await import("./delivery.mjs");
    const ticket = currentRequestLaunch(), op = ticket.operation;
    ticket.beginLaunch();
    tracking = { id: op.jobId, childSessionID: op.childSessionId, requestTracking: ticket.requestTracking, launch: { text: "Fix the parser", model: { providerID: "anthropic", modelID: "claude-haiku-4-5" }, messageId: op.launchMessageId } };
    await delivery.jobPrepared({ ...tracking, childSessionID: op.childSessionId, executionDirectory: wt, parentDirectory: dir });
    return { ok: true };
  });
  assert.equal(first.status, "started", JSON.stringify(first));
  if (commits) await commit(wt, "work.txt", "half done\n");
  const endHead = await git(wt, ["rev-parse", "HEAD"]);

  const old = failedTask({ ...tracking, status, worktree: wt, executionDirectory: wt, parentDirectory: dir, baseSha, endHead, projectKey: PROJECT, titleSource: "given" });
  await delivery.afterJobEnded(old);

  const rw = roundWorld({}, { jobs: [old], sessionDirectory: wt, extra: {
    requestDelivery: delivery, bindRun: runs.binder.bindRun, dropRun: runs.binder.dropRun,
    pathExists: async (p) => !!(await stat(p).catch(() => null)),
    gitRun: async (args) => ({ stdout: await git(args[1], args.slice(2)) }),
    gitAddWorktree: async ({ name }) => { const made = join(root, `${name}-2`); await git(dir, ["worktree", "add", "-q", "-b", `job/${name}-2`, made]); return { path: made, branch: `job/${name}-2` }; },
    moveSession: async (sid, directory) => { rw.sessions.get(sid).directory = directory; },
  } });
  let clock = rw.deps.now();
  rw.deps.now = () => clock;
  // the fake's child session is created where the launch says
  rw.deps.createChildSession = async (input) => { rw.calls.create.push(input); rw.sessions.set(input.id, { id: input.id, parentID: PARENT, directory: input.directory ?? wt }); return { id: input.id }; };
  old.item = (await runs.binder.bindRun(old)).item;
  runs.binder.runEnded(old);

  const standing = () => runs.rows(`SELECT r.job_id AS job_id FROM item_run r WHERE ${STANDING_FAILURE}`, 0).map((r) => r.job_id);
  /** `agent_handoff` with `continueJob` (a new title, as the lead writes one) or `delegate_send`, by `tool`; the launch is what the agents engine / route does. */
  const goOn = async (job, { tool = "agent_handoff", args = {}, more = {}, callID } = {}) => {
    const byTool = tool === "agent_handoff" ? { agent: "dev", title: "Finish it off", brief: "Go on", continueJob: job.id, ...args } : { id: job.id, prompt: "Go on", ...args };
    return call(tool, byTool, (input) => continueJob(job.id, { prompt: input.brief ?? input.prompt, sessionID: input.sessionID, ...(input.title ? { title: input.title } : {}), ...more }, rw.deps), callID);
  };
  /** A round ends as `finishV2Job` leaves it: the record, the request's facts and the item's run. */
  const end = async (job, ended) => {
    const next = { ...job, status: ended, finishedAt: ++clock, completionDelivery: "delivered" };
    clock += 1000;
    rw.jobs.splice(rw.jobs.findIndex((j) => j.id === job.id), 1, next);
    rw.deps.listActiveIds = async () => [];
    await delivery.afterJobEnded(next);
    runs.binder.runEnded(next);
    return next;
  };
  const openOperations = () => store.trackerHandle().all("SELECT status, job_id FROM operation WHERE status NOT IN ('terminal','never_started')").map((o) => ({ ...o }));
  return { root, dir, wt, store, delivery, runs, rw, old, endHead, baseSha, ask, call, goOn, end, standing, openOperations };
}

const roundOf = (w, id) => w.rw.jobs.find((j) => j.continues === id);
function assertSameTask(w, round, old) {
  assert.deepEqual([round.childSessionID, round.branch, round.worktree], [old.childSessionID, old.branch, old.worktree], "same session, branch and worktree");
  assert.equal(round.item.id, old.item.id, "same item");
  assert.deepEqual(round.requestTracking.request, old.requestTracking.request, "tracked on the same request");
  assert.equal(w.runs.items(PROJECT).length, 1, "no new item");
}

for (const tool of ["agent_handoff", "delegate_send"]) {
  test(`a failed tracked task continued by ${tool}: same item, session and branch, the old failure is gone, a failure of the new round shows, and the call's own operation is closed`, async (t) => {
    const w = await world(t);
    assert.deepEqual(w.standing(), [w.old.id]);
    const res = await w.goOn(w.old, { tool, callID: "again" });
    assert.equal(res.ok, true, JSON.stringify(res));
    const round = roundOf(w, w.old.id);
    assertSameTask(w, round, w.old);
    assert.equal(w.rw.calls.create.length, 0, "no new session");
    assert.deepEqual(w.standing(), [], "the old failure is gone");
    assert.deepEqual(w.openOperations(), [{ status: "started", job_id: round.id }], "only the round's operation is open");
    // the same call again, and again after a restart that lost its receipt: no second round
    assert.equal((await w.goOn(w.old, { tool, callID: "again" })).ok, true);
    const [{ id: key, data }] = w.delivery.journal.entries("dispatch").filter((e) => e.data.input.callID === "again");
    const { reply: _lost, ...receipt } = data;
    w.delivery.journal.put("dispatch", key, receipt);
    w.store.trackerHandle().run("UPDATE operation SET status='prepared' WHERE id=?", receipt.operationId); // (the box stopped before it closed it)
    const replayed = await w.goOn(w.old, { tool, callID: "again" });
    assert.equal(replayed.ok, true, JSON.stringify(replayed));
    assert.equal(w.rw.jobs.length, 2);
    assert.equal(w.rw.calls.send.length, 1);
    await w.end(round, "failed");
    assert.deepEqual(w.standing(), [round.id], "a failure of the new round shows");
  });
}

test("a queued continuation is the same task, and the call's operation is closed while it waits", async (t) => {
  const w = await world(t);
  w.rw.jobs.push(...Array.from({ length: 10 }, (_, i) => failedTask({ id: `busy${i}`, childSessionID: `ses_busy${i}`, status: "running", worktree: null, branch: null })));
  const res = await w.goOn(w.old, { more: { queueIfFull: true }, callID: "queued" });
  assert.deepEqual([res.ok, res.status, res.queued], [true, "queued", true], JSON.stringify(res));
  assert.deepEqual(w.openOperations(), []);
  assert.deepEqual(w.standing(), [], "a waiting round already picks the failure up");
  assert.equal((await w.goOn(w.old, { more: { queueIfFull: true }, callID: "queued" })).queued, true);
  w.rw.jobs.splice(w.rw.jobs.findIndex((j) => j.id === "busy0"), 1);
  await startQueued(w.rw.deps);
  const round = roundOf(w, w.old.id);
  assert.equal(round.status, "running");
  assertSameTask(w, round, w.old);
  assert.equal(w.rw.calls.send.length, 1);
  assert.equal(w.rw.calls.create.length, 0);
});

test("a round of a round is the same task too", async (t) => {
  const w = await world(t);
  await w.goOn(w.old);
  const second = await w.end(roundOf(w, w.old.id), "failed");
  const res = await w.goOn(second);
  assert.equal(res.ok, true, JSON.stringify(res));
  const third = roundOf(w, second.id);
  assertSameTask(w, third, w.old);
  assert.equal(third.attempt, 3);
  assert.deepEqual(w.standing(), []);
});

test("a second round on a task that finished, not failed (a review's), is the same task", async (t) => {
  const w = await world(t, { status: "done" });
  const res = await w.goOn(w.old);
  assert.equal(res.ok, true, JSON.stringify(res));
  assertSameTask(w, roundOf(w, w.old.id), w.old);
  assert.equal(w.rw.calls.create.length, 0);
});

test("a new hand-off that continues nothing leaves the old failure standing", async (t) => {
  const w = await world(t);
  const other = w.runs.job({ title: "Something unrelated", parentSessionID: PARENT, projectKey: PROJECT });
  await w.runs.binder.bindRun(other);
  assert.deepEqual(w.standing(), [w.old.id]);
});

test("a refused continuation stays a refusal with its reason: nothing new starts and no operation is left open", async (t) => {
  const w = await world(t);
  w.rw.deps.listActiveIds = async () => [w.old.childSessionID];
  const res = await w.goOn(w.old);
  assert.equal(res.ok, false);
  assert.match(res.error, /session is busy/);
  assert.equal(w.rw.jobs.length, 1);
  assert.equal(w.rw.calls.create.length, 0);
  assert.deepEqual(w.openOperations(), []);
  assert.deepEqual(w.standing(), [w.old.id]);
});

for (const [name, prepare] of [
  ["a code version", (w) => ({ inputEvidenceIds: [w.store.trackerHandle().get("SELECT id FROM evidence WHERE kind='code-version'").id] })],
  ["another request", (w) => { w.ask("human2", "Then document it", 11); return { requestId: w.store.readList({ sessionId: PARENT }).requests.find((r) => r.title === "Then document it").request.requestId }; }],
]) {
  test(`a call that names ${name} still starts afresh, on the old task's item`, async (t) => {
    const w = await world(t);
    const res = await w.goOn(w.old, { args: prepare(w) });
    assert.equal(res.ok, true, JSON.stringify(res));
    const made = w.rw.jobs.find((j) => j.id !== w.old.id);
    assert.equal(w.rw.calls.create.length, 1, "a new session");
    assert.notEqual(made.branch, w.old.branch);
    assert.equal(made.item.id, w.old.item.id);
    assert.equal(w.runs.items(PROJECT).length, 1);
  });
}

for (const commits of [false, true]) {
  test(`the worktree and branch were deleted (${commits ? "with" : "without"} commits): the branch is made again where the task left it and the task continues`, async (t) => {
    const w = await world(t, { commits });
    await git(w.dir, ["worktree", "remove", "--force", w.wt]);
    await git(w.dir, ["branch", "-D", "job/fix-the-parser"]);
    const res = await w.goOn(w.old);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(await git(w.wt, ["rev-parse", "--abbrev-ref", "HEAD"]), "job/fix-the-parser");
    assert.equal(await git(w.wt, ["rev-parse", "HEAD"]), w.endHead);
    assert.equal(w.endHead !== w.baseSha, commits);
  });
}

test("the branch is gone and so is its commit: refused as before, and nothing is made", async (t) => {
  const w = await world(t);
  w.old.endHead = "0123456789012345678901234567890123456789";
  w.rw.jobs[0].endHead = w.old.endHead;
  await git(w.dir, ["worktree", "remove", "--force", w.wt]);
  await git(w.dir, ["branch", "-D", "job/fix-the-parser"]);
  const res = await w.goOn(w.old);
  assert.equal(res.ok, false);
  assert.match(res.error, /branch job\/fix-the-parser no longer exists/);
  assert.equal(await git(w.dir, ["for-each-ref", "refs/heads/job/fix-the-parser"]), "");
  assert.equal(w.rw.jobs.length, 1);
});

test("a branch that still exists is checked out where it is, never moved to the recorded commit", async (t) => {
  const w = await world(t);
  await git(w.dir, ["worktree", "remove", "--force", w.wt]);
  await git(w.dir, ["branch", "-f", "job/fix-the-parser", w.baseSha]);
  assert.equal((await w.goOn(w.old)).ok, true);
  assert.equal(await git(w.wt, ["rev-parse", "HEAD"]), w.baseSha);
});

// ---- a round that never ran leaves nothing on the item (owner review of brief 2, finding 1) ----

const refusal = () => Object.assign(new Error("that model is not available"), { status: 400 });
const removeTree = (w) => git(w.dir, ["worktree", "remove", "--force", w.wt]);
const codeVersion = (w) => w.store.trackerHandle().get("SELECT id FROM evidence WHERE kind='code-version'").id;

/** The old failure is all the item has, as before the call: it stands at once and after the 60 s sweep, and the item is open. */
async function assertUntouched(w) {
  for (const when of ["at once", "after the sweep"]) {
    if (when === "after the sweep") await w.runs.binder.sweep(w.rw.jobs);
    assert.deepEqual(w.standing(), [w.old.id], `the old failure stands ${when}`);
    assert.deepEqual(w.runs.rows().map((r) => r.job_id), [w.old.id], `no run of the round ${when}`);
    assert.equal(w.runs.item(w.old.item.id).state_category, "open", `the item is open ${when}`);
  }
  assert.deepEqual(w.runs.rows("SELECT ref FROM item_link WHERE kind='job'").map((l) => l.ref), [w.old.id]);
  assert.deepEqual(w.openOperations(), []);
  assert.deepEqual(w.rw.jobs.map((j) => [j.id, j.supersededBy]), [[w.old.id, undefined]], "the old round can be continued again");
}

for (const [name, reason, prepare, mend, args] of [
  ["its branch is checked out elsewhere", /is checked out in/, async (w) => { await removeTree(w); await git(w.dir, ["worktree", "add", "-q", join(w.root, "elsewhere"), "job/fix-the-parser"]); },
    (w) => git(w.dir, ["worktree", "remove", "--force", join(w.root, "elsewhere")])],
  ["its branch and commit are gone", /no longer exists/, async (w) => { await removeTree(w); await git(w.dir, ["branch", "-D", "job/fix-the-parser"]); w.rw.jobs[0] = { ...w.rw.jobs[0], endHead: "0".repeat(39) + "1" }; },
    async (w) => { w.rw.jobs[0] = { ...w.rw.jobs[0], endHead: w.endHead }; }],
  ["its window can't be made", /no window/, async (w) => { w.newWindow = w.rw.deps.newWindow; w.rw.deps.newWindow = async () => { throw new Error("no window"); }; },
    async (w) => { w.rw.deps.newWindow = w.newWindow; }],
  ["its prompt is definitely refused", /model is not available/, async (w) => { w.send = w.rw.deps.sendChildPrompt; w.rw.deps.sendChildPrompt = async () => { throw refusal(); }; },
    async (w) => { w.rw.deps.sendChildPrompt = w.send; }],
  ["it names a code version and its prompt is refused", /model is not available/, async (w) => { w.send = w.rw.deps.sendChildPrompt; w.rw.deps.sendChildPrompt = async () => { throw refusal(); }; },
    async (w) => { w.rw.deps.sendChildPrompt = w.send; }, (w) => ({ inputEvidenceIds: [codeVersion(w)] })],
]) {
  test(`a continuation refused because ${name} leaves the old failure standing, and it can be continued afterwards`, async (t) => {
    const w = await world(t);
    await prepare(w);
    const res = await w.goOn(w.old, { args: args?.(w) ?? {} });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.match(res.error, reason);
    await assertUntouched(w);
    await mend(w);
    const again = await w.goOn(w.rw.jobs[0]);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.deepEqual(w.standing(), [], "a round that does start picks the failure up");
  });
}

test("a call that starts new work from a finished task doesn't carry that task's brief", async (t) => {
  const w = await world(t);
  w.rw.jobs[0] = { ...w.rw.jobs[0], taskBrief: "The first round's brief" };
  const res = await w.goOn(w.rw.jobs[0], { args: { inputEvidenceIds: [codeVersion(w)] } });
  assert.equal(res.ok, true, JSON.stringify(res));
  const fresh = w.rw.jobs.find((j) => j.id !== w.old.id);
  assert.notEqual(fresh.childSessionID, w.old.childSessionID, "new work, in a new session");
  assert.equal("taskBrief" in fresh, false);
});

const fillSlots = (w) => w.rw.jobs.push(...Array.from({ length: 10 }, (_, i) => failedTask({ id: `busy${i}`, childSessionID: `ses_busy${i}`, status: "running", worktree: null, branch: null })));
const freeSlots = (w) => { for (let i = w.rw.jobs.length - 1; i >= 0; i--) if (w.rw.jobs[i].id.startsWith("busy")) w.rw.jobs.splice(i, 1); };

test("a queued continuation the user cancels leaves the old failure standing", async (t) => {
  const w = await world(t);
  fillSlots(w);
  assert.equal((await w.goOn(w.old, { more: { queueIfFull: true } })).queued, true);
  const queued = roundOf(w, w.old.id);
  assert.deepEqual(await stopJob(queued.id, w.rw.deps), { ok: true, queued: true });
  freeSlots(w);
  await assertUntouched(w);
});

test("a queued continuation refused when its turn comes ends failed itself: that failure stands", async (t) => {
  const w = await world(t);
  fillSlots(w);
  await w.goOn(w.old, { more: { queueIfFull: true } });
  w.rw.deps.newWindow = async () => { throw new Error("no window"); };
  w.rw.deps.afterJobEnded = async (job) => w.runs.binder.runEnded(job);
  w.rw.jobs.splice(w.rw.jobs.findIndex((j) => j.id === "busy0"), 1);
  await startQueued(w.rw.deps);
  const round = roundOf(w, w.old.id);
  assert.equal(round.status, "failed");
  freeSlots(w);
  await w.runs.binder.sweep(w.rw.jobs);
  assert.deepEqual(w.standing(), [round.id]);
});

// ---- a stopped round records where it ended, and a remade branch is said (finding 2) ----

test("a stopped round's deleted branch comes back with that round's commits, and the next round is told the commit", async (t) => {
  const w = await world(t);
  await w.goOn(w.old);
  const second = roundOf(w, w.old.id);
  await commit(w.wt, "later.txt", "more\n");
  const tip = await git(w.wt, ["rev-parse", "HEAD"]);
  assert.deepEqual(await stopJob(second.id, w.rw.deps), { ok: true });
  const stopped = w.rw.jobs.find((j) => j.id === second.id);
  assert.equal(stopped.endHead, tip);
  await removeTree(w);
  await git(w.dir, ["branch", "-D", "job/fix-the-parser"]);
  w.rw.jobs.splice(w.rw.jobs.indexOf(stopped), 1, { ...stopped, completionDelivery: "delivered" });
  w.rw.deps.listActiveIds = async () => [];
  const res = await w.goOn(stopped);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(await git(w.wt, ["rev-parse", "HEAD"]), tip);
  assert.match(w.rw.calls.send.at(-1).text, new RegExp(`^Go on\\n\\n.*job/fix-the-parser.*deleted.*${tip}`, "s"));
});

test("a round whose branch was still there is told nothing about it", async (t) => {
  const w = await world(t);
  await removeTree(w);
  await w.goOn(w.old);
  assert.equal(w.rw.calls.send.at(-1).text, "Go on");
});

test("a failed result names its item and says to continue the job or name the item", () => {
  const job = failedTask({ item: { id: "itm_1", number: 7 } });
  assert.match(buildCompletionText(job), /^Item: #7\. To try again, continue this job \(fail0001\), or name item #7 on a new task\.$/m);
  assert.match(buildCompletionText({ ...job, launchState: "never_started" }), /^Item: #7\. To try again, name item #7 on the new task\.$/m);
  assert.doesNotMatch(buildCompletionText({ ...job, status: "done" }), /Item: #7/);
  assert.doesNotMatch(buildCompletionText(failedTask()), /Item:/);
});
