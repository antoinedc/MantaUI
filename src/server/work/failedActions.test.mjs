// What the person can do about a failed task (`work:run-again`, `work:drop`) against a real request store, the tracker engine and the run binder: the failure clears by the status rule, a
// refusal is a sentence, and the feed offers the actions only while the failure stands. A tracker task is one the dispatcher launched (its launch row is the failed run's job); a task a
// conversation handed over has no launch row.
import { test } from "node:test";
import assert from "node:assert/strict";
import { P, Q, statusWorld, you } from "./statusWorld.mjs";
import { createWorkFeed } from "./feed.mjs";
import { createStatusBlock } from "./feedWiring.mjs";
import { buildFailedActionHandlers, DROP_NOTE } from "./failedActions.mjs";
import { WorkError } from "./statusRpc.mjs";

const CUT_OFF = "the run was cut off — opencode stopped before it finished";

function world(t) {
  const w = statusWorld(t);
  w.h = w.store.trackerHandle();
  w.handlers = buildFailedActionHandlers({ engine: w.engine, handle: w.h, now: () => w.now }, { warn: () => {} });
  w.feed = createWorkFeed({ handle: w.h, versionOf: (p) => w.versions.of(p), now: () => w.now, statusBlock: createStatusBlock(w.reads) });
  /** A failed run of a task the tracker launched: its launch row (ended) carries the run's job. */
  w.trackerFailure = async ({ endReason = "time-limit", agoMs = 60_000 } = {}) => {
    const row = await w.waitingRow();
    w.h.run("UPDATE dispatch SET state='ended' WHERE id=?", row.dispatch.id);
    const job = w.job({ id: row.dispatch.job_id, title: "Build", createdAt: w.now - agoMs - 1000, startedAt: w.now - agoMs - 1000, endReason });
    await w.bind(job, { named: { item: row.item.id } });
    w.binder.runEnded({ ...job, status: "failed", finishedAt: w.now - agoMs });
    w.versions.bump(P);
    return { item: row.item, job, dispatch: row.dispatch };
  };
  w.failedOpen = async () => (await w.home()).facts.failedOpen;
  return w;
}
const refusal = async (promise) => { try { await promise; } catch (e) { return e; } assert.fail("expected a refusal"); };

test("Run again puts the failed run's launch row back to waiting, and the project is no longer failed", async (t) => {
  const w = world(t);
  const f = await w.trackerFailure();
  assert.equal(await w.status(), "failed");
  assert.deepEqual(await w.handlers["work:run-again"]({ item: f.item.id }), { ok: true });
  const d = w.sql("SELECT * FROM dispatch WHERE id=?", f.dispatch.id);
  assert.equal(d.state, "waiting");
  assert.notEqual(d.job_id, f.job.id, "the retry is a new run: new ids");
  assert.equal(d.relaunched, 0);
  const ev = w.events(f.item.id, "work-retried").at(-1);
  assert.deepEqual([ev.actor.kind, ev.data.by, ev.data.jobId], ["you", "you", f.job.id]);
  w.versions.bump(P);
  assert.equal(await w.failedOpen(), 0);
  assert.notEqual(await w.status(), "failed");
  // the dispatcher then launches it: a run exists, and the failure stays cleared
  const next = w.job({ id: d.job_id, title: "Build", status: "queued" });
  await w.bind(next, { named: { item: f.item.id } });
  w.versions.bump(P);
  assert.equal(await w.failedOpen(), 0);
});

test("Run again is refused, with a sentence, while a run of the task is queued or running or its launch row waits; nothing changes", async (t) => {
  const w = world(t);
  const f = await w.trackerFailure();
  const live = w.job({ title: "Another", status: "running" });
  await w.bind(live, { named: { item: f.item.id } });
  const e = await refusal(w.handlers["work:run-again"]({ item: f.item.id }));
  assert.ok(e instanceof WorkError);
  assert.deepEqual([e.rpcStatus, e.message], [409, `A run of #${f.item.number} is already queued or running`]);
  assert.equal(w.sql("SELECT state FROM dispatch WHERE id=?", f.dispatch.id).state, "ended");
  // the same with the run gone but the launch row already waiting (a second press)
  w.binder.runEnded({ ...live, status: "done", finishedAt: w.now });
  w.h.run("UPDATE dispatch SET state='waiting' WHERE id=?", f.dispatch.id);
  assert.equal((await refusal(w.handlers["work:run-again"]({ item: f.item.id }))).rpcStatus, 409);
});

test("Run again is refused for a task nothing launched again can come from: closed, waiting for the person, last run not failed, or not started by the tracker", async (t) => {
  const w = world(t);
  const f = await w.trackerFailure();
  w.h.run("UPDATE item SET held=? WHERE id=?", JSON.stringify({ reason: "x", text: "t", since: w.now }), f.item.id);
  assert.match((await refusal(w.handlers["work:run-again"]({ item: f.item.id }))).message, /waiting for your answer first/);
  w.h.run("UPDATE item SET held=NULL, state_category='done' WHERE id=?", f.item.id);
  assert.match((await refusal(w.handlers["work:run-again"]({ item: f.item.id }))).message, /is closed/);
  const ok = await w.ended("done");
  const okItem = w.sql("SELECT item_id FROM item_run WHERE job_id=?", ok.id).item_id;
  assert.match((await refusal(w.handlers["work:run-again"]({ item: okItem }))).message, /didn't fail/);
  const handed = await w.ended("failed", { endReason: CUT_OFF });
  const handedItem = w.sql("SELECT item_id FROM item_run WHERE job_id=?", handed.id).item_id;
  assert.match((await refusal(w.handlers["work:run-again"]({ item: handedItem }))).message, /wasn't started by the tracker/);
  assert.equal(await w.failedOpen(), 1, "the refused task is still failed: nothing was changed");
});

test("the channels refuse a call that names no task, and answer 503 when the box has no engine wired", async (t) => {
  const w = world(t);
  assert.equal((await refusal(w.handlers["work:drop"]({}))).rpcStatus, 400);
  assert.equal((await refusal(w.handlers["work:run-again"]({ item: "itm_x", project: "Bad Slug" }))).rpcStatus, 400);
  assert.equal((await refusal(w.handlers["work:run-again"]({ item: "itm_missing" }))).rpcStatus, 404);
  const unwired = buildFailedActionHandlers(null);
  assert.equal((await refusal(unwired["work:drop"]({ item: "itm_x" }))).rpcStatus, 503);
});

test("Drop closes the task as dropped with the note, through the tracker's own state path, and the project is no longer failed", async (t) => {
  const w = world(t);
  const f = await w.trackerFailure({ endReason: CUT_OFF });
  assert.equal(await w.status(), "failed");
  assert.deepEqual(await w.handlers["work:drop"]({ item: f.item.id }), { ok: true });
  const row = w.item(f.item.id);
  assert.deepEqual([row.state_category, row.drop_reason], ["dropped", DROP_NOTE]);
  assert.equal(DROP_NOTE, "Dropped after a failed run");
  const closed = w.events(f.item.id, "state-set").at(-1);
  assert.deepEqual([closed.actor.kind, closed.data.state, closed.data.reason], ["you", "dropped", DROP_NOTE]);
  w.versions.bump(P);
  assert.equal(await w.failedOpen(), 0);
  assert.equal(await w.status(), "quiet");
});

test("Drop is also how a failed task nothing can run again is cleared (a task a conversation handed over), by number with the project", async (t) => {
  const w = world(t);
  const failed = await w.ended("failed", { endReason: CUT_OFF });
  const item = w.item(w.sql("SELECT item_id FROM item_run WHERE job_id=?", failed.id).item_id);
  await w.handlers["work:drop"]({ item: String(item.number), project: P });
  w.versions.bump(P);
  assert.equal(w.item(item.id).state_category, "dropped");
  assert.equal(await w.failedOpen(), 0);
});

test("Drop is refused, with a sentence, when the task is closed already, a run of it is going, or its last run didn't fail", async (t) => {
  const w = world(t);
  const f = await w.trackerFailure();
  const live = w.job({ title: "Another", status: "running" });
  await w.bind(live, { named: { item: f.item.id } });
  assert.match((await refusal(w.handlers["work:drop"]({ item: f.item.id }))).message, /queued or running, so it isn't dropped from here/);
  w.binder.runEnded({ ...live, status: "done", finishedAt: w.now + 1000 });
  assert.match((await refusal(w.handlers["work:drop"]({ item: f.item.id }))).message, /didn't fail, so it isn't dropped from here/);
  assert.notEqual(w.item(f.item.id).state_category, "dropped");
  w.h.run("UPDATE item SET state_category='done' WHERE id=?", f.item.id);
  assert.match((await refusal(w.handlers["work:drop"]({ item: f.item.id }))).message, /closed already/);
});

test("a task named with another project than its own is refused, and nothing is changed: Run again and Drop, by id and by number", async (t) => {
  const w = world(t);
  const tracked = await w.trackerFailure();
  const handed = await w.ended("failed", { endReason: CUT_OFF });
  const handedItem = w.item(w.sql("SELECT item_id FROM item_run WHERE job_id=?", handed.id).item_id);
  for (const [channel, ref, project] of [["work:run-again", tracked.item.id, Q], ["work:drop", tracked.item.id, Q], ["work:drop", handedItem.id, Q], ["work:drop", String(handedItem.number), Q], ["work:run-again", String(tracked.item.number), Q]]) {
    const e = await refusal(w.handlers[channel]({ item: ref, project }));
    assert.deepEqual([e.rpcStatus, e.message], [404, "Task not found"], `${channel} ${ref} in ${project}`);
  }
  assert.equal(w.sql("SELECT state FROM dispatch WHERE id=?", tracked.dispatch.id).state, "ended", "nothing was retried");
  assert.deepEqual([w.item(tracked.item.id).state_category, w.item(handedItem.id).state_category].map((s) => s === "dropped"), [false, false], "nothing was dropped");
  assert.equal(await w.failedOpen(), 2);
  // the engine refuses the pair too, for any caller that reaches it directly
  const direct = await refusal(Promise.resolve().then(() => w.engine.rerun(you(Q), { item: tracked.item.id, project: Q })));
  assert.equal(direct.status, 404);
  assert.equal(w.sql("SELECT state FROM dispatch WHERE id=?", tracked.dispatch.id).state, "ended");
  // named with its own project, the same calls work
  assert.deepEqual(await w.handlers["work:run-again"]({ item: tracked.item.id, project: P }), { ok: true });
});

test("a stale Drop is refused: after Run again queued a retry it does not cancel it; on a task that has since been held it does not clear the question", async (t) => {
  const w = world(t);
  const f = await w.trackerFailure();
  await w.handlers["work:run-again"]({ item: f.item.id });
  const e = await refusal(w.handlers["work:drop"]({ item: f.item.id }));
  assert.deepEqual([e.rpcStatus, e.message], [409, `A run of #${f.item.number} is queued or running, so it isn't dropped from here`]);
  assert.equal(w.sql("SELECT state FROM dispatch WHERE id=?", f.dispatch.id).state, "waiting", "the retry stands");
  assert.notEqual(w.item(f.item.id).state_category, "dropped");
  // a claimed launch is just as much a run on its way
  w.h.run("UPDATE dispatch SET state='claimed' WHERE id=?", f.dispatch.id);
  assert.equal((await refusal(w.handlers["work:drop"]({ item: f.item.id }))).rpcStatus, 409);

  const g = await w.trackerFailure();
  const held = JSON.stringify({ reason: "scope", text: "Which one?", since: w.now });
  w.h.run("UPDATE item SET held=? WHERE id=?", held, g.item.id);
  const h = await refusal(w.handlers["work:drop"]({ item: g.item.id }));
  assert.deepEqual([h.rpcStatus, h.message], [409, `#${g.item.number} is waiting for your answer, so it isn't dropped from here`]);
  assert.equal(w.item(g.item.id).held, held, "the open question is still there");
  assert.notEqual(w.item(g.item.id).state_category, "dropped");
});

test("a failure older than a day, or one that was superseded, is refused too; the same rule as the status", async (t) => {
  const w = world(t);
  const old = await w.trackerFailure({ agoMs: 25 * 3_600_000 });
  assert.match((await refusal(w.handlers["work:drop"]({ item: old.item.id }))).message, /more than a day old/);
  const sup = await w.trackerFailure();
  const next = w.job({ title: "Newer", status: "running" });
  await w.bind(next, { named: { item: sup.item.id } });
  w.binder.runEnded({ ...next, status: "done", finishedAt: w.now + 1000 });
  assert.match((await refusal(w.handlers["work:drop"]({ item: sup.item.id }))).message, /didn't fail/);
});

test("a Drop that was decided on a read of the item is refused when the item changed since (nothing is written between the check and the close)", async (t) => {
  const w = world(t);
  const f = await w.trackerFailure();
  const sneaky = { rerun: (...a) => w.engine.rerun(...a), set: async (caller, input, opts) => {
    // another call lands after the box's check and before its close
    w.h.run("INSERT INTO item_event(item_id,kind,actor,cause_seq,data,at,project_slug) VALUES (?,?,?,NULL,?,?,?)", f.item.id, "commented", JSON.stringify({ kind: "you", id: "user" }), JSON.stringify({ note: "x" }), w.now, P);
    return w.engine.set(caller, input, opts);
  } };
  const handlers = buildFailedActionHandlers({ engine: sneaky, handle: w.h, now: () => w.now }, { warn: () => {} });
  const e = await refusal(handlers["work:drop"]({ item: f.item.id }));
  assert.equal(e.rpcStatus, 409);
  assert.notEqual(w.item(f.item.id).state_category, "dropped");
});

test("the feed carries the failed run's own model on the task's failure (which login Reconnect opens)", async (t) => {
  const w = world(t);
  const f = await w.trackerFailure({ endReason: "OAuth access token has been revoked." });
  w.h.run("UPDATE item_run SET model=? WHERE job_id=?", "anthropic/claude-sonnet-5-5", f.job.id);
  w.versions.bump(P);
  const panel = await w.feed.item({ item: f.item.id });
  assert.equal(panel.failure.model, "anthropic/claude-sonnet-5-5");
});

test("the feed offers the actions only while the failure stands: Run again where the tracker can launch it, Drop always; none once a run exists or the task is closed", async (t) => {
  const w = world(t);
  const tracked = await w.trackerFailure();
  const handed = await w.ended("failed", { endReason: CUT_OFF });
  const rowsOf = async () => (await w.feed.activity({ project: P, limit: 100 })).rows.filter((r) => r.kind === "run-ended" && r.status === "failed");
  const actionsByJob = async () => Object.fromEntries((await rowsOf()).map((r) => [r.jobId, r.actions ?? null]));
  assert.deepEqual(await actionsByJob(), { [tracked.job.id]: ["run-again", "drop"], [handed.id]: ["drop"] });
  w.h.run("UPDATE item_run SET model=? WHERE job_id=?", "openai/gpt-6.2-sol", tracked.job.id);
  w.versions.bump(P);
  const panel = await w.feed.item({ item: tracked.item.id });
  assert.deepEqual(panel.failure, { actions: ["run-again", "drop"], model: "openai/gpt-6.2-sol", endReason: "time-limit", durationMs: 1000, at: w.now - 60_000 });
  // a restart exists: the status stops counting it, and so does the feed
  await w.handlers["work:run-again"]({ item: tracked.item.id });
  // dropped: closed items stand for nothing
  await w.handlers["work:drop"]({ item: w.sql("SELECT item_id FROM item_run WHERE job_id=?", handed.id).item_id });
  w.versions.bump(P);
  w.now += 2 * 60_000; // past the feed's one-minute memo
  assert.deepEqual(await actionsByJob(), { [tracked.job.id]: null, [handed.id]: null });
  assert.equal((await w.feed.item({ item: tracked.item.id })).failure, undefined);
  assert.equal(await w.failedOpen(), 0, "the feed and the status agree");
});

test("the feed's actions and the status count are one rule: a failure older than 24 hours offers nothing and counts for nothing", async (t) => {
  const w = world(t);
  const f = await w.trackerFailure({ agoMs: 25 * 3_600_000 });
  assert.equal(await w.failedOpen(), 0);
  const row = (await w.feed.activity({ project: P, limit: 100 })).rows.find((r) => r.jobId === f.job.id);
  assert.equal(row.actions, undefined);
});
