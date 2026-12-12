// A topic waits on an ended task by the SAME rule Needs you uses (openDecision.mjs), and its line names the task and what it needs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive, job, NOW, HOUR, DAY } from "./liveKit.mjs";
import { isOpenDecision, decisionQuestionsOf } from "../openDecision.mjs";

const run = async (spec, fn) => {
  const w = makeLive(spec);
  try {
    await fn(w);
  } finally {
    w.close();
  }
};
const DECISION = { at: NOW, questions: [{ question: "Which provider should we publish the address evidence from?", options: [] }] };
const ended = (id, over = {}) => job(id, { status: "done", specialist: true, finishedAt: NOW - HOUR, startedAt: NOW - 2 * HOUR, ...over });
const read = async (w, id) => (await w.engine.thread({ sessionId: "ses_chat" })).topics.find((t) => t.id === id);
const one = async (w, j) => {
  w.state.jobs = [j];
  w.topic("t_a", { messages: ["m1"], at: NOW - 6 * HOUR });
  w.live.linkJob(j.id, "t_a", NOW - 3 * HOUR);
  return read(w, "t_a");
};

test("the shared rule: a finished task is an open decision only with a stored question, not marked Done, not superseded", () => {
  const base = ended("a", { endedBlocked: true, decision: DECISION });
  assert.equal(isOpenDecision(base, new Set()), true);
  assert.equal(isOpenDecision(base, new Set(["a"])), false, "marked Done");
  assert.equal(isOpenDecision({ ...base, supersededBy: "b" }, new Set()), false);
  assert.equal(isOpenDecision({ ...base, decision: undefined }, new Set()), false, "blocked, asked nobody anything");
  assert.equal(isOpenDecision({ ...base, decision: { questions: [{ question: "  " }] } }, new Set()), false);
  assert.equal(isOpenDecision({ ...base, specialist: false }, new Set()), false);
  assert.equal(decisionQuestionsOf(base).length, 1);
});

test("a topic whose only task ended blocked WITHOUT asking the user anything does not wait on them, even days later and unseen", async () => {
  await run({}, async (w) => {
    const t = await one(w, ended("e1", { endedBlocked: true, decision: undefined, finishedAt: NOW - 3 * DAY, result: "For the tech lead: obtain evidence" }));
    assert.equal(t.status, "open");
    assert.equal(t.waiting, null);
  });
});

test("a task that asked a real question keeps its topic waiting (the line names it) until it is marked Done", async () => {
  let reviewed = new Set();
  await run({ openDecision: async () => (j) => isOpenDecision(j, reviewed) }, async (w) => {
    const j = ended("d1", { title: "Simplify menu identity", endedBlocked: true, decision: DECISION, finishedAt: NOW - 5 * DAY });
    const t = await one(w, j);
    assert.equal(t.status, "waiting", "a decision the user owes never expires");
    assert.deepEqual({ ...t.waiting }, {
      kind: "failed",
      text: '"Simplify menu identity" needs your decision: Which provider should we publish the address evidence from?',
      workKey: "d1",
      decision: true,
    });
    assert.ok(t.waiting.text.length <= 160);
    reviewed = new Set(["d1"]); // Needs you → Done
    w.clock.now += 5000;
    const after = await read(w, "t_a");
    assert.equal(after.status, "open");
    assert.equal(after.waiting, null);
  });
});

test("a task that never started says so; a failed one quotes the first line of its error; a stopped one says it was stopped", async () => {
  await run({}, async (w) => {
    const never = await one(w, job("n1", { title: "Try it quotes", status: "failed", launchState: "never_started", endReason: "never-started", error: "The task's session was never created; nothing was started", finishedAt: NOW - HOUR }));
    assert.equal(never.status, "waiting");
    assert.equal(never.waiting.text, '"Try it quotes" never started — nothing ran');
    assert.equal(never.waiting.workKey, "n1");
    assert.equal("decision" in never.waiting, false, "nothing ran: nothing to answer");
  });
  await run({}, async (w) => {
    const failed = await one(w, job("f1", { title: "Verify the key", status: "failed", error: "git exited 128: fatal: not a repository\nmore detail", finishedAt: NOW - HOUR }));
    assert.equal(failed.waiting.text, '"Verify the key" didn\'t finish: git exited 128: fatal: not a repository');
    assert.equal("decision" in failed.waiting, false, "it failed with an error: nothing to answer");
  });
  await run({}, async (w) => {
    const stopped = await one(w, job("s1", { title: "Rework the page", status: "stopped", finishedAt: NOW - HOUR }));
    assert.equal(stopped.waiting.text, '"Rework the page" was stopped');
    assert.equal("decision" in stopped.waiting, false, "stopped by a person: nothing to answer");
  });
});

test("never-started and failed tasks still stop waiting once the chat has shown something newer (the #1894 rule is unchanged)", async () => {
  await run({}, async (w) => {
    const j = job("n1", { title: "Try it quotes", status: "failed", endReason: "never-started", finishedAt: NOW - HOUR });
    assert.equal((await one(w, j)).status, "waiting");
    w.live.markSeen("ses_chat", NOW);
    assert.equal((await read(w, "t_a")).status, "open", "seen after it ended");
  });
  await run({}, async (w) => {
    const t = await one(w, job("n2", { status: "failed", endReason: "never-started", finishedAt: NOW - 3 * DAY }));
    assert.equal(t.status, "open", "two days after it ended");
  });
});

test("a failed task whose record says 'blocked' but asked nothing is still a failure, not a decision", async () => {
  await run({}, async (w) => {
    const t = await one(w, job("x1", { title: "Build it", status: "failed", endedBlocked: true, error: "boom", finishedAt: NOW - HOUR }));
    assert.equal(t.waiting.text, '"Build it" didn\'t finish: boom');
    assert.equal("decision" in t.waiting, false);
  });
});
