import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive, job, NOW, HOUR } from "./liveKit.mjs";

const run = async (spec, fn) => {
  const w = makeLive(spec);
  try {
    await fn(w);
  } finally {
    w.close();
  }
};

test("roleFacts().threads: one entry per project chat — project, key, live session, every session of its lineage, and what its topics are doing", async () => {
  await run({ successors: { ses_chat: "ses_live" } }, async (w) => {
    w.live.setLiveSession("ses_chat", "ses_chat");
    const f = w.engine.roleFacts();
    assert.equal(f.threads.length, 1);
    const [t] = f.threads;
    assert.deepEqual([t.project, t.key, t.liveSessionId], ["envie", "ses_chat", "ses_live"], "the live session follows the handoff chain");
    assert.deepEqual([...t.lineage].sort(), ["ses_chat", "ses_live"]);
    assert.deepEqual([t.waiting, t.inProgress], [null, null], "unknown until the live check has read the topics");
    // the existing keys are unchanged
    assert.deepEqual([...f.projectChats], ["ses_live"]);
    assert.ok(f.topicSources instanceof Set);
  });
});

test("roleFacts().threads follows checkLive: a waiting topic, a topic with work in progress, neither", async () => {
  await run({ jobs: [job("j1", { status: "running" })] }, async (w) => {
    w.topic("t_work", { messages: ["m1"] });
    w.live.linkJob("j1", "t_work", NOW - HOUR);
    await w.engine.checkLive();
    let [t] = w.engine.roleFacts().threads;
    assert.deepEqual([t.waiting, t.inProgress], [false, true], "work is running in one topic");

    w.state.asks.set("ses_child_j1", "question");
    await w.engine.checkLive();
    [t] = w.engine.roleFacts().threads;
    assert.equal(t.waiting, true, "an open question of the topic's work");

    w.state.asks.clear();
    w.state.jobs = [job("j1", { status: "done", finishedAt: NOW - 1000 })];
    await w.engine.checkLive();
    [t] = w.engine.roleFacts().threads;
    assert.deepEqual([t.waiting, t.inProgress], [false, false], "work ended well, nothing open");
  });
});

test("roleFactsNow() reads the live check once when a thread has no status yet, and returns the same facts as roleFacts()", async () => {
  await run({ jobs: [job("j1", { status: "running" })] }, async (w) => {
    w.topic("t_work", { messages: ["m1"] });
    w.live.linkJob("j1", "t_work", NOW - HOUR);
    const facts = await w.engine.roleFactsNow();
    assert.deepEqual([facts.threads[0].waiting, facts.threads[0].inProgress], [false, true]);
    let reads = 0;
    const jobs = w.state.jobs;
    Object.defineProperty(w.state, "jobs", { get: () => (reads++, jobs) });
    await w.engine.roleFactsNow();
    assert.equal(reads, 0, "known statuses are not read again (the live check and the sweep keep them current)");
  });
});
