import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLive, job, NOW, HOUR, DAY } from "./liveKit.mjs";
import { QUIET_PER_DAY, QUIET_PER_SWEEP } from "./outcome.mjs";

const run = async (spec, fn) => {
  const w = makeLive(spec);
  try {
    await fn(w);
  } finally {
    w.close();
  }
};
const hist = (a) => {
  if (a.op === "lastExchanges") return { lines: ["Can you fix the addresses", "And the zip codes", "Thanks"] };
  if (a.op === "lastAnswer") return { text: "The addresses are fixed.\n\nSecond paragraph." };
  if (a.op === "texts") return { texts: {} };
  return {};
};

test("an open topic quiet for three days closes with 'Where it stood' from the writer, and posts one card", async () => {
  await run({ history: hist, writer: async () => "The addresses are fixed. The zip codes are still open." }, async (w) => {
    w.topic("t_q", { title: "Addresses", messages: ["m1"], at: NOW - 4 * DAY });
    assert.equal(await w.engine.quietSweep(), 1);
    const t = w.live.topic("t_q");
    assert.deepEqual([t.doneKind, t.doneAt], ["quiet", NOW]);
    assert.equal(w.live.outcome("t_q").conclusion, "The addresses are fixed. The zip codes are still open.");
    assert.match(w.rec.writer[0].input, /Topic: Addresses/);
    assert.match(w.rec.writer[0].input, /- Thanks/);
    assert.ok(w.rec.writer[0].input.length <= 6 * 1024);
    await w.engine.pumpPosts();
    assert.equal(w.rec.posts.length, 1);
  });
});

test("a topic active within three days, with running work, or waiting on the founder never closes", async () => {
  await run({ history: hist, writer: async () => "x", jobs: [job("j1", { createdAt: NOW - 5 * DAY })], asks: { ses_child_j2: "question" } }, async (w) => {
    w.topic("t_recent", { messages: ["m1"], at: NOW - 2 * DAY });
    w.topic("t_work", { messages: ["m2"], at: NOW - 5 * DAY });
    w.live.linkJob("j1", "t_work", NOW - 5 * DAY);
    w.topic("t_wait", { messages: ["m3"], at: NOW - 6 * DAY });
    w.state.jobs.push(job("j2", { status: "done", finishedAt: NOW - 5 * DAY, createdAt: NOW - 6 * DAY }));
    w.live.linkJob("j2", "t_wait", NOW - 6 * DAY);
    w.live.addHold({ topicId: "t_wait", kind: "ask", text: "decide", sourceRef: "r" });
    assert.equal(await w.engine.quietSweep(), 0);
    assert.equal(w.rec.writer.length, 0);
  });
});

test("a sorted (migration) topic closes after three quiet days like any other: no card, no model call, and no history read", async () => {
  await run({ history: hist, writer: async () => "x" }, async (w) => {
    w.topic("t_m", { title: "Proposal page", messages: ["m1"], at: NOW - 3 * DAY - HOUR, createdBy: "migration" });
    w.topic("t_fresh", { messages: ["m2"], at: NOW - 2 * DAY, createdBy: "migration" });
    // the sorting stamped every topic it made with the moment it was applied (live: 09:35 the same morning): that must not count as activity
    w.live.touch("t_m", NOW - 2 * HOUR);
    w.live.touch("t_fresh", NOW - 2 * HOUR);
    assert.equal(await w.engine.quietSweep(), 1);
    const t = w.live.topic("t_m");
    assert.equal(t.doneKind, "quiet");
    assert.equal(t.doneAt, NOW - HOUR, "closed as of the moment it went quiet");
    assert.equal(w.live.topic("t_fresh").doneAt, null, "a sorted topic touched within three days stays");
    assert.equal(w.live.outcome("t_m").asked, "Proposal page");
    await w.engine.pumpPosts();
    assert.deepEqual([w.rec.posts.length, w.rec.writer.length, w.rec.history.length], [0, 0, 0]);
    assert.equal(w.live.post("t_m", "outcome"), null, "no outcome card was begun");
  });
});

test("a sorted topic that went quiet over two days ago arrives already seen (in Older); a recent one is unseen, as at the sorting", async () => {
  await run({ history: hist }, async (w) => {
    w.topic("t_old", { messages: ["m1"], at: NOW - 9 * DAY, createdBy: "migration" });
    w.topic("t_new", { messages: ["m2"], at: NOW - 4 * DAY, createdBy: "migration" });
    assert.equal(await w.engine.quietSweep(), 2);
    assert.equal(w.live.topic("t_old").outcomeSeenAt, NOW - 6 * DAY);
    assert.equal(w.live.topic("t_new").outcomeSeenAt, null);
  });
});

test("a sorted topic with running work, or waiting on the founder, is not closed; the caps hold for sorted topics too", async () => {
  await run({ history: hist, jobs: [job("j1", { createdAt: NOW - 5 * DAY })] }, async (w) => {
    w.topic("t_work", { messages: ["m1"], at: NOW - 5 * DAY, createdBy: "migration" });
    w.live.linkJob("j1", "t_work", NOW - 5 * DAY);
    assert.equal(await w.engine.quietSweep(), 0);
  });
  await run({ history: hist }, async (w) => {
    for (let i = 0; i < 13; i++) w.topic(`t_${i}`, { messages: [`m${i}`], at: NOW - 5 * DAY, createdBy: "migration" });
    assert.equal(await w.engine.quietSweep(), QUIET_PER_SWEEP);
  });
});

test("a failed task stops holding a topic open: unseen it waits, once seen (or after two days) it can close quietly", async () => {
  const failed = (id, at) => job(id, { status: "failed", finishedAt: at, createdAt: at - HOUR });
  await run({ history: hist, writer: async () => "x", jobs: [failed("j1", NOW - 4 * DAY)] }, async (w) => {
    w.topic("t_f", { messages: ["m1"], at: NOW - 5 * DAY, createdBy: "migration" });
    w.live.linkJob("j1", "t_f", NOW - 4 * DAY);
    assert.equal(await w.engine.quietSweep(), 1, "failed four days ago: no longer waiting, quiet for more than three days");
  });
  await run({ history: hist, jobs: [failed("j1", NOW - 5 * HOUR)] }, async (w) => {
    w.topic("t_f", { messages: ["m1"], at: NOW - 6 * HOUR });
    w.live.linkJob("j1", "t_f", NOW - 5 * HOUR);
    assert.equal((await w.engine.thread({ sessionId: "ses_chat" })).topics.find((t) => t.id === "t_f").status, "waiting");
    w.live.markSeen("ses_chat", NOW - 4 * HOUR);
    assert.equal((await w.engine.thread({ sessionId: "ses_chat" })).topics.find((t) => t.id === "t_f").status, "open", "seen after the failure");
  });
});

test("no writer, or a writer that fails: the last answer's first paragraph is used", async () => {
  await run({ history: hist, writer: null }, async (w) => {
    w.topic("t_q", { messages: ["m1"], at: NOW - 4 * DAY });
    await w.engine.quietSweep();
    assert.equal(w.live.outcome("t_q").conclusion, "The addresses are fixed.");
  });
  await run({ history: hist, writer: async () => { throw new Error("rate limited"); } }, async (w) => {
    w.topic("t_q", { messages: ["m1"], at: NOW - 4 * DAY });
    await w.engine.quietSweep();
    assert.equal(w.live.outcome("t_q").conclusion, "The addresses are fixed.");
    assert.ok(w.rec.logs.some((l) => /couldn't summarise/.test(l)));
  });
});

test(`at most ${QUIET_PER_SWEEP} topics close in a pass, and ${QUIET_PER_DAY} in a day`, async () => {
  await run({ history: hist, writer: async () => "Quiet." }, async (w) => {
    for (let i = 0; i < 13; i++) w.topic(`t_${i}`, { messages: [`m${i}`], at: NOW - 5 * DAY });
    assert.equal(await w.engine.quietSweep(), QUIET_PER_SWEEP);
    w.clock.now += 11 * 60_000;
    assert.equal(await w.engine.quietSweep(), 3);
  });
  await run({ history: hist, writer: async () => "Quiet." }, async (w) => {
    for (let i = 0; i < 5; i++) w.topic(`t_${i}`, { messages: [`m${i}`], at: NOW - 5 * DAY });
    for (let i = 0; i < QUIET_PER_DAY - 2; i++) w.live.addQuiet(new Date(NOW).toISOString().slice(0, 10));
    assert.equal(await w.engine.quietSweep(), 2, "the day's budget ran out");
  });
});

test("the sweep looks at quiet topics only every ten minutes", async () => {
  await run({ history: hist, writer: async () => "Quiet." }, async (w) => {
    w.topic("t_a", { messages: ["m1"], at: NOW - 5 * DAY });
    assert.equal(await w.engine.quietSweep(), 1);
    w.topic("t_b", { messages: ["m2"], at: NOW - 5 * DAY });
    assert.equal(await w.engine.quietSweep(), 0);
    w.clock.now += 11 * 60_000;
    assert.equal(await w.engine.quietSweep(), 1);
  });
});

test("finished agent work does not keep a topic open: only the person's last message counts (sorted and live alike)", async () => {
  const finished = (id, at) => job(id, { status: "done", finishedAt: at, createdAt: at - HOUR });
  await run({ history: hist, writer: async () => "Where it stood.", jobs: [finished("j1", NOW - 1 * DAY), finished("j2", NOW - 1 * DAY)] }, async (w) => {
    // the person last wrote 4 days ago; an agent finished a task in each topic yesterday
    w.topic("t_live", { messages: ["m1"], at: NOW - 4 * DAY });
    w.live.linkJob("j1", "t_live", NOW - 1 * DAY);
    w.topic("t_sorted", { messages: ["m2"], at: NOW - 4 * DAY, createdBy: "migration" });
    w.live.linkJob("j2", "t_sorted", NOW - 1 * DAY);
    assert.equal(await w.engine.quietSweep(), 2);
    assert.equal(w.live.topic("t_live").doneKind, "quiet");
    const sorted = w.live.topic("t_sorted");
    assert.equal(sorted.doneAt, NOW - 1 * DAY, "closed as of three days after the person's message, not after the agent's");
  });
});

test("the person's own message within three days keeps a topic open even when the agent's work ended long ago", async () => {
  const finished = (id, at) => job(id, { status: "done", finishedAt: at, createdAt: at - HOUR });
  await run({ history: hist, writer: async () => "x", jobs: [finished("j1", NOW - 6 * DAY), finished("j2", NOW - 6 * DAY)] }, async (w) => {
    w.topic("t_live", { messages: ["m1"], at: NOW - 2 * DAY });
    w.live.linkJob("j1", "t_live", NOW - 6 * DAY);
    w.topic("t_sorted", { messages: ["m2"], at: NOW - 2 * DAY, createdBy: "migration" });
    w.live.linkJob("j2", "t_sorted", NOW - 6 * DAY);
    assert.equal(await w.engine.quietSweep(), 0);
  });
});
