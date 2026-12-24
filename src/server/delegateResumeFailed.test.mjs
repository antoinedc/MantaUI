// "Resume" on a failed task a conversation handed over (`work/handedActions.mjs`) runs the engine's own follow-up round (`continueJob`): the same record's session, branch and worktree, nothing made
// new, the prompt a message to the agent's own session. This is that, end to end over the real engine with every opencode / tmux / git call a fake over one in-memory world.
import { test } from "node:test";
import assert from "node:assert/strict";
import { roundWorld as world, handedActionsOf as actionsOf, CHILD } from "./fixtures/delegateRoundWorld.mjs";
import { resumePrompt } from "./work/handedActions.mjs";

test("Resume continues the failed job: a new round in the SAME session, branch and worktree; no session, worktree or branch is made, and the prompt says it was interrupted", async () => {
  const w = world();
  const before = w.job("fail0001");
  assert.deepEqual(await actionsOf(w).resume("fail0001"), { queued: false });
  const round = w.jobs.find((j) => j.id !== "fail0001");
  assert.equal(round.continues, "fail0001");
  assert.deepEqual([round.childSessionID, round.branch, round.worktree], [before.childSessionID, "job/fix-the-parser", "/wt/fix-the-parser"], "the same session, branch and worktree");
  assert.equal(round.attempt, 2);
  assert.equal(round.status, "running");
  assert.equal(w.job("fail0001").supersededBy, round.id, "the task is listed once, by its newest round");
  assert.equal(w.calls.create.length, 0, "no new session");
  assert.equal(w.calls.addWorktree.length, 0, "no new worktree or branch");
  assert.equal(w.calls.send.length, 1);
  assert.equal(w.calls.send[0].sessionId, CHILD, "the message goes into the job's own session");
  assert.match(w.calls.send[0].text, /interrupted before you finished/);
  assert.match(w.calls.send[0].text, /the run was cut off/);
  assert.match(w.calls.send[0].text, /pick up where you left off/i);
  assert.equal(resumePrompt(before).includes("the run was cut off"), true);
  assert.equal(round.requestedBy, "manta", "its result comes back to the chat that handed it over");
});

test("Resume is refused, and nothing is sent, when the job's session is gone or moved, or the run never started", async () => {
  for (const [name, change, sentence] of [
    ["session gone", (w) => w.sessions.delete(CHILD), /session is gone/],
    ["session moved to another folder", (w) => { w.sessions.get(CHILD).directory = "/somewhere/else"; }, /session now works in another folder/],
  ]) {
    const w = world();
    change(w);
    await assert.rejects(actionsOf(w).resume("fail0001"), (e) => sentence.test(e.message) && e.rpcStatus === 409, name);
    assert.equal(w.calls.send.length, 0, name);
    assert.equal(w.jobs.length, 1, name);
  }
  const never = world({ launchState: "never_started", endReason: "never-started", submittedAt: null });
  await assert.rejects(actionsOf(never).resume("fail0001"), /never started/);
  assert.equal(never.calls.send.length, 0);
});

test("a worktree that is gone is not a refusal: Resume starts the round, which puts the folder back", async () => {
  const w = world();
  w.folders.clear();
  assert.deepEqual(await actionsOf(w).resume("fail0001"), { queued: false });
  assert.equal(w.calls.send.length, 1);
});

test("a round already started is not started twice: the second Resume finds the task superseded and sends nothing more", async () => {
  const w = world();
  const actions = actionsOf(w);
  await actions.resume("fail0001");
  await assert.rejects(actions.resume("fail0001"), /newer run|still working|busy/i);
  assert.equal(w.calls.send.length, 1);
});

// A task the local worker ran (`place.local`) has its session and folder here: it is judged and resumed like any task on this server.
const localPlace = { place: { on: "machine", local: true, key: "fail0001:1", session: CHILD } };

test("a failed local task whose session moved to another folder is refused, as any task here", async () => {
  const w = world(localPlace);
  w.sessions.get(CHILD).directory = "/somewhere/else";
  await assert.rejects(actionsOf(w).resume("fail0001"), /session now works in another folder/);
  assert.equal(w.calls.send.length, 0);
});

test("a local task cut off by a restart is told OpenCode restarted, never that a machine was lost", async () => {
  const w = world(localPlace);
  await actionsOf(w).resumeAfterRestart("fail0001", [], null);
  assert.match(w.calls.send[0].text, /^OpenCode restarted while you were working/);
});
