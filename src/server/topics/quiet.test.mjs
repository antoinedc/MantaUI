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

test("a migrated topic never gets a quiet close from the box", async () => {
  await run({ history: hist, writer: async () => "x" }, async (w) => {
    w.topic("t_m", { messages: ["m1"], at: NOW - 9 * DAY, createdBy: "migration" });
    assert.equal(await w.engine.quietSweep(), 0);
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
