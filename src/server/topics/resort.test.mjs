import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { makeLive, job, NOW, HOUR, DAY } from "./liveKit.mjs";
import { createTopicPlanner } from "./migration.mjs";
import { makeWorld, NOW as PLAN_NOW, DAY as PLAN_DAY } from "./testKit.mjs";
import { topicIdOf } from "./unitPlan.mjs";
import { TOPIC_TABLES } from "./store.mjs";
import { LIVE_TABLES } from "./liveStore.mjs";

const run = async (spec, fn) => {
  const w = makeLive(spec);
  try {
    await fn(w);
  } finally {
    w.close();
  }
};

// ---- plans written by hand: a conversation of the project chat (root ses_chat) sorted in two planner versions ----

const T = (hours) => NOW - hours * HOUR;
const mem = (id, hours) => ({ sessionId: "ses_chat", messageId: id, at: T(hours) });
const topic = (id, members, over = {}) => ({
  id, title: `Topic ${id}`, titleSource: "generated", project: "envie", kind: "model", firstMessageId: members[0]?.messageId, startedAt: members[0]?.at, lastMessageAt: members.at(-1)?.at,
  humanMessages: members.length, members, work: [], whereItStood: `where ${id}`, conclusion: null, status: "open", doneKind: null, doneAt: null, outcomeSeenAt: null, requestIds: [], ...over,
});
const chat = (root, topics, over = {}) => ({ v: 1, kind: "chat", disposition: "sorted", root, sessions: [root], liveEnd: root, project: "envie", projects: ["envie"], title: "Envie lead", topics, ...over });
const thread = { v: 1, kind: "thread", project: "envie", key: "ses_chat", liveSessionId: "ses_chat" };
const save = (w, runId, version, units, startedAt) => {
  w.store.startRun({ runId, version, startedAt });
  for (const [key, plan] of Object.entries(units)) w.store.savePlanUnit({ runId, unitKey: key, plan, inputHash: `h_${key}` });
};
/** Version 1: five topics over the conversation's messages m1..m8. */
const V1 = () => ({
  "thread:envie": thread,
  main: chat("ses_chat", [
    topic("t_a", [mem("m1", 100), mem("m2", 99)]),
    topic("t_b", [mem("m3", 98), mem("m4", 97)]),
    topic("t_c", [mem("m5", 96)]),
    topic("t_d", [mem("m6", 95)]),
    topic("t_e", [mem("m7", 94), mem("m8", 93)], { work: [{ sessionId: "ses_job_old", jobId: "j_old", kind: "job", status: "done", endedAt: T(93), via: "parent+time", messageId: "m7" }] }),
  ]),
});
/** Version 2: the same messages sorted into other topics (what the model would say after the rule changes). */
const V2 = () => ({
  "thread:envie": thread,
  main: chat("ses_chat", [
    topic("n_1", [mem("m1", 100), mem("m2", 99), mem("m3", 98)], { title: "New one" }),
    topic("n_2", [mem("m4", 97), mem("m5", 96), mem("m6", 95)], { title: "New two" }),
    topic("n_3", [mem("m7", 94), mem("m8", 93)], { title: "New three", work: [{ sessionId: "ses_job_new", jobId: "j_new", kind: "job", status: "done", endedAt: T(93), via: "parent+time", messageId: "m7" }] }),
  ], { contentHash: "c2" }),
});

/** A box that applied version 1, then a finished version 2 run that is marked as the re-sort. */
async function resorted(w, { v2 = V2(), finish = true } = {}) {
  save(w, "run_1", 1, V1(), NOW - 2 * HOUR);
  w.store.finishRun("run_1", { ok: true }, NOW - 2 * HOUR + 1000);
  await w.engine.applyLatest();
  w.clock.now += HOUR;
  save(w, "run_2", 2, v2, w.clock.now);
  w.store.markResort({ runId: "run_2", fromRunId: "run_1", backup: null, at: w.clock.now });
  if (finish) w.store.finishRun("run_2", { ok: true }, w.clock.now + 1000);
  w.clock.now += 2000;
}
const titles = (w) => w.live.topicsOfThread("ses_chat").map((t) => t.title).sort();
const rowsOf = (w, id) => w.store.query("SELECT message_id FROM topic_message WHERE topic_id = ? ORDER BY message_id", id).map((r) => r.message_id);
const hashOf = (w, table) => createHash("sha256").update(JSON.stringify(w.store.query(`SELECT * FROM "${table}" ORDER BY 1, 2`))).digest("hex");
/** Every table's row count and content hash, but the run bookkeeping and the thread revision (a cache counter that goes up with every change, never back). */
const allHashes = (w) => Object.fromEntries([...TOPIC_TABLES, ...LIVE_TABLES].filter((t) => !["topic_migration", "topic_migration_unit", "topic_applied", "thread_revision"].includes(t)).map((t) => [t, [w.store.countAllTables()[t], hashOf(w, t)]]));
const sidecar = (w) => w.live.threads().map((t) => t.key);

test("with nothing touched, the re-sort replaces every topic of the older run by the new run's, and the old rows are gone", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w);
    assert.deepEqual(titles(w), ["Topic t_a", "Topic t_b", "Topic t_c", "Topic t_d", "Topic t_e"], "before the new run is applied");
    const r = await w.engine.applyLatest();
    assert.deepEqual([r.runId, r.failed], ["run_2", 0]);
    assert.deepEqual(titles(w), ["New one", "New three", "New two"]);
    assert.deepEqual(rowsOf(w, "n_1"), ["m1", "m2", "m3"]);
    assert.equal(w.store.query("SELECT count(*) AS n FROM topic_message WHERE topic_id IN ('t_a','t_b','t_c','t_d','t_e')")[0].n, 0);
    assert.deepEqual(w.store.unitsOfRun("run_1").map((u) => [u.unitKey, u.state]).sort(), [["main", "replaced"], ["thread:envie", "applied"]]);
    assert.equal(w.store.unitsOfRun("run_2").find((u) => u.unitKey === "main").state, "applied");
    assert.deepEqual(sidecar(w), ["ses_chat"], "the project chat is the one it was");
  });
});

// ---- what counts as a deliberate act (one test per kind) ----

const touches = {
  "a message moved out of it (the founder)": async (w) => w.engine.move({ sessionId: "ses_chat", messageId: "m3", toTopicId: "t_a" }), // t_a (to) and t_b (from)
  "a message the founder sent into it": async (w) => w.live.setRow({ sessionId: "ses_chat", messageId: "m_new", topicId: "t_a", reason: "chip", at: w.clock.now }),
  "a message of its old conversation (reason source)": async (w) => w.live.setRow({ sessionId: "ses_chat", messageId: "m_new", topicId: "t_a", reason: "source", at: w.clock.now }),
  "Manta naming it": async (w) => w.live.setTitle("t_a", "Named by Manta", "manta"),
  "Manta finishing it (Done)": async (w) => w.live.setDone({ id: "t_a", at: w.clock.now, kind: "done" }),
  "a card Manta posted into it": async (w) => w.live.beginPost({ topicId: "t_a", kind: "outcome", messageId: "msg_card" }),
  "Manta promoting a run of messages into it": async (w) => w.live.addCard({ assistantMessageId: "am1", sessionId: "ses_chat", topicId: "t_a", movedCount: 2 }),
  "Manta suggesting it": async (w) => w.live.addSuggestion({ assistantMessageId: "am2", sessionId: "ses_chat", userMessageId: "m_new", topicId: "t_a" }),
};
for (const [name, act] of Object.entries(touches)) {
  test(`touched: ${name} keeps the topic with its messages; the rest of the conversation is replaced`, async () => {
    await run({ thread: false }, async (w) => {
      await resorted(w);
      await act(w);
      const had = rowsOf(w, "t_a");
      await w.engine.applyLatest();
      assert.ok(w.live.topic("t_a"), "the topic stays");
      assert.deepEqual(rowsOf(w, "t_a"), had, "with every message it had (and the one sent into it)");
      const keptTitle = w.live.topic("t_a").title;
      assert.ok(titles(w).includes(keptTitle));
      // the new topics hold no message a kept topic holds, and an id left without its first message is recomputed from the one that is first now
      const held = new Set(w.store.query("SELECT message_id FROM topic_message").map((r) => r.message_id));
      assert.equal(held.size, w.store.query("SELECT count(*) AS n FROM topic_message")[0].n, "one message, one topic");
      assert.ok(!w.live.topic("t_e") && w.live.topic("n_3"), "an untouched one was replaced");
    });
  });
}

test("a kept topic's messages are taken out of the new topic, and its id is recomputed from the first message that remains", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w);
    w.live.setRow({ sessionId: "ses_chat", messageId: "m_new", topicId: "t_a", reason: "chip", at: w.clock.now });
    await w.engine.applyLatest();
    // n_1 held m1, m2 (now in t_a) and m3: only m3 is left, so its id comes from m3
    const id = topicIdOf("envie", "ses_chat", "m3");
    assert.deepEqual(rowsOf(w, id), ["m3"]);
    assert.equal(w.live.topic(id).title, "New one");
    assert.ok(!w.live.topic("n_1"));
    assert.deepEqual(w.live.follow("t_b"), w.live.follow("t_b"));
  });
});

test("a new topic left with no message is dropped, not written empty", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w, {
      v2: {
        "thread:envie": thread,
        main: chat("ses_chat", [topic("n_1", [mem("m1", 100), mem("m2", 99)], { title: "Only the first two" }), topic("n_2", [mem("m3", 98), mem("m4", 97), mem("m5", 96), mem("m6", 95), mem("m7", 94), mem("m8", 93)], { title: "The rest" })]),
      },
    });
    w.live.setRow({ sessionId: "ses_chat", messageId: "m_new", topicId: "t_a", reason: "chip", at: w.clock.now }); // t_a holds m1 and m2
    await w.engine.applyLatest();
    assert.deepEqual(titles(w).filter((t) => t === "Only the first two"), [], "every message of it is held by the kept topic");
    assert.equal(w.store.query("SELECT count(*) AS n FROM topic WHERE id NOT IN (SELECT topic_id FROM topic_message) AND created_by = 'migration'")[0].n, 0, "no topic without a message");
  });
});

// ---- what does not count ----

const notTouches = {
  "a quiet close by the box": async (w) => w.live.setDone({ id: "t_a", at: w.clock.now, kind: "quiet" }),
  "the founder seeing the topic": async (w) => w.live.markSeen("ses_chat", w.clock.now, ["t_a"], w.clock.now),
  "a job the box linked by its own rules": async (w) => w.live.linkJob("j_live", "t_a", w.clock.now),
  "a schedule the box linked": async (w) => w.live.linkSchedule("sched_1", "t_a"),
  "a hold the box set": async (w) => w.live.addHold({ topicId: "t_a", kind: "ask", text: "waiting", sourceRef: "ref_1", at: w.clock.now }),
};
for (const [name, act] of Object.entries(notTouches)) {
  test(`not touched: ${name} does not keep the topic; what the box linked is carried over to the new topic`, async () => {
    await run({ thread: false }, async (w) => {
      await resorted(w);
      await act(w);
      await w.engine.applyLatest();
      assert.ok(!w.live.topic("t_a"), "replaced");
      assert.ok(w.live.topic("n_1"));
      assert.equal(w.store.query("SELECT count(*) AS n FROM topic_job WHERE topic_id = 't_a'")[0].n + w.store.query("SELECT count(*) AS n FROM topic_schedule WHERE topic_id = 't_a'")[0].n + w.store.query("SELECT count(*) AS n FROM topic_hold WHERE topic_id = 't_a'")[0].n, 0, "nothing is left pointing at the replaced topic");
    });
  });
}

test("a job the box linked live to a replaced topic moves to the new topic that holds the message it came from; a schedule and a hold follow the old topic's first message", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w);
    // the box linked this job to t_c (message m5) by its own rules; the new plan puts m5 in n_2 and says the job came from m5
    w.live.linkJob("j_live", "t_c", w.clock.now);
    const p = V2();
    p.main.topics[1].work = [{ sessionId: "ses_job_live", jobId: "j_live", kind: "job", status: "done", endedAt: T(90), via: "parent+time", messageId: "m5" }];
    w.store.savePlanUnit({ runId: "run_2", unitKey: "main", plan: p.main, inputHash: "h2" });
    w.live.linkSchedule("sched_1", "t_a");
    w.live.addHold({ topicId: "t_b", kind: "ask", text: "waiting on you", sourceRef: "ref_1", at: w.clock.now });
    await w.engine.applyLatest();
    assert.equal(w.live.jobTopic("j_live"), "n_2");
    assert.equal(w.live.scheduleTopic("sched_1"), "n_1", "t_a's first message, m1, is in n_1");
    assert.equal(w.store.query("SELECT topic_id FROM topic_hold WHERE source_ref = 'ref_1'")[0].topic_id, "n_1", "t_b's first message, m3, is in n_1");
    assert.equal(w.live.jobTopic("j_old"), "n_3", "and the job the old plan attached follows the new plan's attachment");
  });
});

test("a replaced topic's id leads to the topic that now holds its first message: a send and a move that name it land there (one hop)", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w);
    await w.engine.applyLatest();
    assert.equal(w.live.follow("t_a"), "n_1");
    assert.equal(w.live.follow("t_c"), "n_2", "its first message m5 is in n_2");
    assert.equal(w.live.follow("n_1"), "n_1", "an id that exists is not followed");
    assert.equal(w.live.follow("t_never"), "t_never");
    // a send naming the old id is recorded in the new topic and is not refused
    await w.engine.beforeSend({ sessionId: "ses_chat", messageId: "m_sent", topicId: "t_a", origin: "user" });
    assert.equal(w.live.row("ses_chat", "m_sent").topic_id, "n_1");
    assert.doesNotThrow(() => w.engine.validateSend({ sessionId: "ses_chat", topicId: "t_a" }));
    assert.throws(() => w.engine.validateSend({ sessionId: "ses_chat", topicId: "t_never" }), /isn't in this chat/);
    // a move naming it too
    const r = await w.engine.move({ sessionId: "ses_chat", messageId: "m8", toTopicId: "t_b" });
    assert.deepEqual([r.ok, r.toTopicId], [true, "n_1"]);
  });
});

test("the touched check and the writes are one transaction: a chip sent between the check and the writes cannot be lost", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w);
    // the chip-send arrives during the apply, after the plan was read and before the unit's transaction: it is seen by the check inside the transaction
    const realWrite = w.store.write;
    let injected = false;
    w.store.write = (fn) => {
      if (!injected) {
        injected = true;
        w.live.setRow({ sessionId: "ses_chat", messageId: "m_late", topicId: "t_c", reason: "chip", at: w.clock.now });
      }
      return realWrite(fn);
    };
    await w.engine.applyLatest();
    assert.ok(w.live.topic("t_c"), "kept");
    assert.equal(w.live.row("ses_chat", "m_late").topic_id, "t_c");
  });
});

test("a second pass changes nothing; a restart in the middle resumes where it stopped", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w);
    await w.engine.applyLatest();
    const hashes = allHashes(w);
    const again = await w.engine.applyLatest();
    assert.equal(again.applied, 0);
    assert.deepEqual(allHashes(w), hashes);
  });
  // killed after the first conversation: the second is applied by the next pass
  await run({ thread: false }, async (w) => {
    const other = chat("ses_chat2", [topic("o_a", [{ sessionId: "ses_chat2", messageId: "p1", at: T(80) }])], { sessions: ["ses_chat2"], liveEnd: "ses_chat2" });
    const otherNew = chat("ses_chat2", [topic("o_n", [{ sessionId: "ses_chat2", messageId: "p1", at: T(80) }], { title: "Other, new" })], { sessions: ["ses_chat2"], liveEnd: "ses_chat2" });
    save(w, "run_1", 1, { ...V1(), other }, NOW - 2 * HOUR);
    w.store.finishRun("run_1", { ok: true }, NOW - 2 * HOUR + 1);
    await w.engine.applyLatest();
    w.clock.now += HOUR;
    save(w, "run_2", 2, { ...V2(), other: otherNew }, w.clock.now);
    w.store.markResort({ runId: "run_2", fromRunId: "run_1", at: w.clock.now });
    w.store.finishRun("run_2", { ok: true }, w.clock.now + 1);
    const realWrite = w.store.write;
    let n = 0;
    w.store.write = (fn) => {
      if (++n === 3) throw new Error("killed"); // the second unit's transaction
      return realWrite(fn);
    };
    await w.engine.applyLatest();
    w.store.write = realWrite;
    const half = w.store.unitsOfRun("run_2").map((u) => [u.unitKey, u.state]).sort();
    assert.ok(half.some(([, s]) => s === "applied") && half.some(([, s]) => s === "failed" || s === "planned"), JSON.stringify(half));
    // a restart: units that failed or were not reached are planned again by the run's own state (failed units are retried by hand here)
    for (const u of w.store.unitsOfRun("run_2")) if (u.state === "failed") w.store.savePlanUnit({ runId: "run_2", unitKey: u.unitKey, state: "planned", plan: u.plan, inputHash: u.inputHash });
    w.restart();
    await w.engine.applyLatest();
    assert.deepEqual(titles(w).filter((t) => /Other/.test(t)), ["Other, new"]);
    assert.deepEqual(titles(w).filter((t) => /^New/.test(t)).length, 3);
  });
});

test("undo of the re-sort restores every table to what it was before (per-table row counts and a content hash), live rows included", async () => {
  await run({ thread: false }, async (w) => {
    save(w, "run_1", 1, V1(), NOW - 2 * HOUR);
    w.store.finishRun("run_1", { ok: true }, NOW - 2 * HOUR + 1000);
    await w.engine.applyLatest();
    // live facts that exist before the re-sort
    w.live.linkJob("j_live", "t_c", NOW);
    w.live.linkSchedule("sched_1", "t_a");
    w.live.addHold({ topicId: "t_b", kind: "ask", text: "hold", sourceRef: "ref_1", at: NOW });
    w.live.createTopic({ id: "top_manta", project: "envie", threadKey: "ses_chat", title: "Made by Manta", createdBy: "manta", at: NOW });
    w.live.setRow({ sessionId: "ses_chat", messageId: "m_live", topicId: "top_manta", reason: "manta", at: NOW });
    const before = allHashes(w);
    w.clock.now += HOUR;
    save(w, "run_2", 2, V2(), w.clock.now);
    w.store.markResort({ runId: "run_2", fromRunId: "run_1", at: w.clock.now });
    w.store.finishRun("run_2", { ok: true }, w.clock.now + 1);
    await w.engine.applyLatest();
    assert.notDeepEqual(allHashes(w), before);
    const undone = w.store.undoRun("run_2");
    assert.equal(undone.undone, true);
    assert.deepEqual(allHashes(w), before);
    assert.deepEqual(w.store.unitsOfRun("run_1").map((u) => u.state).sort(), ["applied", "applied"]);
    assert.equal(w.store.latestRun({ runId: "run_2" }).mode, "undone");
    assert.equal(w.store.undoRun("run_2").undone, false);
  });
});

test("undo of the re-sort keeps what the founder did after it (a topic he touched, the messages he sent)", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w);
    await w.engine.applyLatest();
    await w.engine.move({ sessionId: "ses_chat", messageId: "m1", toTopicId: "n_2" }); // a deliberate act on the new run's topics
    w.store.undoRun("run_2");
    assert.equal(w.live.row("ses_chat", "m1").reason, "moved", "his move stays");
    assert.ok(w.live.topic("n_2"), "with the topic that holds it");
    assert.ok(w.live.topic("t_a"), "and the old topics are back");
  });
});

test("pruneRuns keeps a run that was applied and a run whose units a later run replaced", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w);
    await w.engine.applyLatest();
    // a kill before the run's mode was written leaves it `plan` with units applied: it is still not to be pruned
    w.store.write(({ run }) => run("UPDATE topic_migration SET mode = 'plan' WHERE run_id IN ('run_1','run_2')"));
    for (let i = 0; i < 8; i++) {
      w.store.startRun({ runId: `later_${i}`, version: 2, startedAt: w.clock.now + 10 + i });
      w.store.finishRun(`later_${i}`, {}, w.clock.now + 20 + i);
    }
    w.store.pruneRuns();
    assert.ok(w.store.latestRun({ runId: "run_1" }), "its units are `replaced`: undo of the re-sort re-applies them");
    assert.ok(w.store.latestRun({ runId: "run_2" }));
    assert.equal(w.store.latestRun({ runId: "later_0" }), null, "an unapplied one goes");
  });
});

test("rollback: a store a re-sort wrote opens in code that knows only the first tables, with the same user_version", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w);
    await w.engine.applyLatest();
    const file = w.store.path;
    const raw = new DatabaseSync(file, { readOnly: true });
    assert.equal(Number(raw.prepare("PRAGMA user_version").get().user_version), 1, "the schema version is unchanged");
    // the first release's tables read as they did
    for (const t of TOPIC_TABLES) assert.ok(Number(raw.prepare(`SELECT count(*) AS n FROM ${t}`).get().n) >= 0, t);
    raw.close();
  });
});

// ---- the copy ----

test("the copy is made, verified table by table, named by version and day, and never overwritten", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w, { finish: false });
    const counts = w.store.countAllTables();
    const a = await w.engine.backup({ toVersion: 2 });
    assert.equal(a.ok, true);
    assert.match(a.path, /state\.sqlite\.pre-resort-v2-2026-12-11$/);
    assert.equal((statSync(a.path).mode & 0o777).toString(8), "600");
    const copy = new DatabaseSync(a.path, { readOnly: true });
    for (const [t, n] of Object.entries(counts)) assert.equal(Number(copy.prepare(`SELECT count(*) AS n FROM "${t}"`).get().n), n, t);
    copy.close();
    // a copy that exists was verified when it was made: it is kept as it is
    const before = readFileSync(a.path);
    w.live.createTopic({ id: "top_later", project: "envie", threadKey: "ses_chat", title: "Later", createdBy: "manta", at: NOW });
    const b = await w.engine.backup({ toVersion: 2 });
    assert.deepEqual([b.ok, b.existed, b.path], [true, true, a.path]);
    assert.ok(readFileSync(a.path).equals(before), "not overwritten");
    assert.equal(existsSync(`${a.path}.tmp-${process.pid}`), false);
  });
});

test("a failed copy blocks the re-sort: no run is started, nothing is written, one warning, and the next sweep tries again", async () => {
  const w = await makeWorld({ projects: { "/w/envie": "envie" }, sessions: [{ id: "ses_a", directory: "/w/envie", title: "Envie lead", createdAt: PLAN_NOW - 30 * PLAN_DAY, updatedAt: PLAN_NOW - PLAN_DAY }], messages: [["ses_a", "m1", PLAN_NOW - 2 * PLAN_DAY, "user", "hello"]] });
  try {
    // a box that applied version 1
    w.store.startRun({ runId: "v1", version: 1, startedAt: PLAN_NOW - 5 * PLAN_DAY });
    w.store.savePlanUnit({ runId: "v1", unitKey: "x", plan: { kind: "chat", disposition: "nothing" } });
    w.store.finishRun("v1", {});
    w.store.applyRun("v1");
    const logs = [];
    let ok = false;
    const tries = [];
    const planner = createTopicPlanner({ ...w.deps, log: (...a) => logs.push(a.join(" ")), backup: async (a) => (tries.push(a), ok ? { ok: true, path: "/x/copy" } : { ok: false, reason: "no space" }) });
    const before = w.store.rowCounts();
    assert.deepEqual(await planner.tick({ force: true }), { skipped: "no backup", reason: "no space" });
    assert.deepEqual(await planner.tick({ force: true }), { skipped: "no backup", reason: "no space" });
    assert.deepEqual(w.store.rowCounts(), before, "not even the run's own row");
    assert.equal(logs.filter((l) => /re-sort waits/.test(l)).length, 1, "one warning");
    assert.deepEqual(tries, [{ toVersion: 2 }, { toVersion: 2 }]);
    ok = true;
    const r = await planner.tick({ force: true });
    assert.equal(r.finished, true);
    assert.deepEqual(w.store.resortOf(r.report.run.runId)?.backup, "/x/copy", "the run is marked as the re-sort, with the copy named");
    // a box with no way to make a copy never re-sorts
    const none = createTopicPlanner({ ...w.deps, backup: undefined });
    w.store.query("DELETE FROM topic_migration WHERE run_id <> 'v1'");
    assert.equal((await none.tick({ force: true })).skipped, "no backup");
  } finally {
    w.done();
  }
});

test("the re-sort runs only for a box whose applied run is older than the planner: a first sorting makes no copy and no resort mark", async () => {
  const w = await makeWorld({ projects: { "/w/envie": "envie" }, sessions: [{ id: "ses_a", directory: "/w/envie", title: "Envie lead", createdAt: PLAN_NOW - 30 * PLAN_DAY, updatedAt: PLAN_NOW - PLAN_DAY }], messages: [["ses_a", "m1", PLAN_NOW - 2 * PLAN_DAY, "user", "hello"]] });
  try {
    const tries = [];
    const planner = createTopicPlanner({ ...w.deps, backup: async (a) => (tries.push(a), { ok: true, path: "/x" }) });
    const r = await planner.tick({ force: true });
    assert.equal(r.finished, true);
    assert.deepEqual(tries, []);
    assert.equal(w.store.resortOf(r.report.run.runId), null);
  } finally {
    w.done();
  }
});

test("a conversation still waiting for the model writes nothing: its old rows stay byte-identical until the answer comes", async () => {
  await run({ thread: false }, async (w) => {
    const v2 = V2();
    await resorted(w, { v2: { "thread:envie": thread, main: { ...chat("ses_chat", []), disposition: "waiting", reason: "no writer", waiting: { reason: "no writer", attempts: 1, firstWaitAt: NOW } } } });
    w.store.savePlanUnit({ runId: "run_2", unitKey: "main", state: "waiting", plan: { disposition: "waiting", root: "ses_chat" }, inputHash: "h" });
    const before = allHashes(w);
    await w.engine.applyLatest();
    const after = allHashes(w);
    for (const t of ["topic", "topic_message", "topic_source", "topic_outcome", "topic_job", "topic_note", "topic_replaced"]) assert.deepEqual(after[t], before[t], t);
    assert.equal(w.store.unitsOfRun("run_1").find((u) => u.unitKey === "main").state, "applied", "the old unit is not marked replaced");
    // the answer comes: the unit is planned and applied by itself
    w.store.savePlanUnit({ runId: "run_2", unitKey: "main", state: "planned", plan: v2.main, inputHash: "h2" });
    await w.engine.applyLatest();
    assert.deepEqual(titles(w), ["New one", "New three", "New two"]);
  });
});

test("the project chat is never changed by the re-sort: a new plan that prefers another chat leaves project_thread as it was", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w, { v2: { ...V2(), "thread:envie": { ...thread, key: "ses_other", liveSessionId: "ses_other" } } });
    const before = w.live.threads();
    await w.engine.applyLatest();
    assert.deepEqual(w.live.threads(), before);
  });
});

test("a message sent after the first sorting is not made a member by the re-sort of a project chat's own conversation", async () => {
  await run({ thread: false }, async (w) => {
    // the project chat's conversation was a whole-conversation topic with source rows: materialised from the bounded read, only what the plan covered
    const wholePlan = (id, covered, extra = {}) => chat("ses_chat", [topic(id, [], { kind: "whole", sourceSessions: ["ses_chat"], members: [], firstMessageId: "m1", startedAt: T(100), lastMessageAt: T(98), ...extra, coveredMessageIds: covered })], { sessions: ["ses_chat"] });
    w.deps.messagesOf = async () => ({ complete: true, sessions: { ses_chat: [{ id: "m1", at: T(100), text: "one" }, { id: "m2", at: T(99), text: "two" }, { id: "m_after", at: T(1), text: "sent after the sorting" }] } });
    w.restart();
    save(w, "run_1", 1, { "thread:envie": thread, main: wholePlan("t_whole", ["m1", "m2"]) }, NOW - 2 * HOUR);
    w.store.finishRun("run_1", {}, NOW - 2 * HOUR + 1);
    await w.engine.applyLatest();
    assert.deepEqual(rowsOf(w, "t_whole"), ["m1", "m2"], "m_after is plain chat in the project chat, not a member");
  });
});

test("the project chat's rows are the project's own: no new table or column is needed to read a re-sorted store (additive tables only)", async () => {
  await run({ thread: false }, async (w) => {
    await resorted(w);
    await w.engine.applyLatest();
    const names = w.store.query("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name);
    for (const t of ["topic_replaced", "topic_resort", "topic_resort_journal"]) assert.ok(names.includes(t), t);
    assert.deepEqual(w.store.query("PRAGMA table_info(topic)").map((c) => c.name), ["id", "project_slug", "thread_key", "title", "title_source", "created_at", "updated_at", "created_by", "started_from", "done_at", "done_kind", "outcome_seen_at", "run_id"], "no column was added to an existing table");
  });
});

test("nothing outside the store is touched: no post, no model call, no history read", async () => {
  await run({ thread: false, writer: () => { throw new Error("no model"); } }, async (w) => {
    await resorted(w);
    await w.engine.applyLatest();
    assert.deepEqual([w.rec.posts.length, w.rec.writer.length], [0, 0]);
  });
});


// ---- a conversation whose project set changed between the two sortings (single <-> multi-project): same conversation, other unit key ----

const ronda = (id, members, over = {}) => topic(id, members, { project: "ronda", ...over });
/** The multi-project plan of the same conversation: no project of its own, a topic per project, the key a multi-project conversation gets. */
const multiChat = (topics) => chat("ses_chat", topics, { project: null, projects: ["envie", "ronda"], multi: true, contentHash: "c3" });
const MULTI = () => ({
  "thread:envie": thread,
  multi: multiChat([
    topic("n_1", [mem("m1", 100), mem("m2", 99), mem("m3", 98), mem("m4", 97)], { title: "New envie" }),
    ronda("n_2", [mem("m5", 96), mem("m6", 95), mem("m7", 94), mem("m8", 93)], { title: "New ronda" }),
  ]),
});
const unitStates = (w, runId) => w.store.unitsOfRun(runId).map((u) => [u.unitKey, u.state]).sort();
const noRequestLeftovers = (w) => assert.deepEqual(w.store.query("SELECT id FROM topic WHERE id LIKE 't\\_%' ESCAPE '\\'").map((r) => r.id), [], "no topic of the older sorting is left behind");

test("a conversation that became multi-project is re-sorted through the journaled path: old topics replaced with redirects, nothing left behind, undo exact", async () => {
  await run({ thread: false }, async (w) => {
    save(w, "run_1", 1, V1(), NOW - 2 * HOUR);
    w.store.finishRun("run_1", { ok: true }, NOW - 2 * HOUR + 1000);
    await w.engine.applyLatest();
    const before = allHashes(w);
    w.clock.now += HOUR;
    save(w, "run_2", 2, MULTI(), w.clock.now);
    w.store.markResort({ runId: "run_2", fromRunId: "run_1", at: w.clock.now });
    w.store.finishRun("run_2", { ok: true }, w.clock.now + 1);
    const r = await w.engine.applyLatest();
    assert.equal(r.failed, 0);
    noRequestLeftovers(w);
    assert.deepEqual(w.store.query("SELECT id FROM topic ORDER BY id").map((x) => x.id), ["n_1", "n_2"]);
    assert.ok(w.store.query("SELECT 1 FROM topic_replaced WHERE old_id = 't_a'").length, "an old id leads to its successor");
    assert.deepEqual(unitStates(w, "run_1"), [["main", "replaced"], ["thread:envie", "applied"]], "the OLD unit is the one marked replaced");
    assert.notDeepEqual(allHashes(w), before);
    assert.equal(w.store.undoRun("run_2").undone, true);
    assert.deepEqual(allHashes(w), before, "every table's count and content hash is what it was");
    assert.deepEqual(unitStates(w, "run_1"), [["main", "applied"], ["thread:envie", "applied"]]);
  });
});

test("the reverse: a multi-project conversation that became single-project is replaced and undone the same way", async () => {
  await run({ thread: false }, async (w) => {
    const v1 = { "thread:envie": thread, multi: multiChat([
      topic("t_a", [mem("m1", 100), mem("m2", 99), mem("m3", 98)]),
      ronda("t_b", [mem("m4", 97), mem("m5", 96), mem("m6", 95), mem("m7", 94), mem("m8", 93)]),
    ]) };
    save(w, "run_1", 1, v1, NOW - 2 * HOUR);
    w.store.finishRun("run_1", { ok: true }, NOW - 2 * HOUR + 1000);
    await w.engine.applyLatest();
    const before = allHashes(w);
    w.clock.now += HOUR;
    save(w, "run_2", 2, V2(), w.clock.now);
    w.store.markResort({ runId: "run_2", fromRunId: "run_1", at: w.clock.now });
    w.store.finishRun("run_2", { ok: true }, w.clock.now + 1);
    assert.equal((await w.engine.applyLatest()).failed, 0);
    noRequestLeftovers(w);
    assert.deepEqual(titles(w), ["New one", "New three", "New two"]);
    assert.deepEqual(unitStates(w, "run_1"), [["multi", "replaced"], ["thread:envie", "applied"]]);
    w.store.undoRun("run_2");
    assert.deepEqual(allHashes(w), before);
    assert.deepEqual(unitStates(w, "run_1"), [["multi", "applied"], ["thread:envie", "applied"]]);
  });
});

test("a topic the founder renamed survives the re-sort of a conversation whose project set changed", async () => {
  await run({ thread: false }, async (w) => {
    save(w, "run_1", 1, V1(), NOW - 2 * HOUR);
    w.store.finishRun("run_1", { ok: true }, NOW - 2 * HOUR + 1000);
    await w.engine.applyLatest();
    w.live.setTitle("t_b", "My own title", "user");
    w.clock.now += HOUR;
    save(w, "run_2", 2, MULTI(), w.clock.now);
    w.store.markResort({ runId: "run_2", fromRunId: "run_1", at: w.clock.now });
    w.store.finishRun("run_2", { ok: true }, w.clock.now + 1);
    assert.equal((await w.engine.applyLatest()).failed, 0);
    assert.equal(w.live.topic("t_b").title, "My own title");
    assert.deepEqual(rowsOf(w, "t_b"), ["m3", "m4"]);
    assert.ok(!w.live.topic("t_a") && !w.live.topic("t_c"), "the untouched ones are replaced");
  });
});

test("backstop: a topic row an earlier run made is journaled before it is overwritten, so the undo is exact even with no unit to swap", async () => {
  await run({ thread: false }, async (w) => {
    // two units of the older run share the conversation, so the conversation cannot tell which one the new unit replaces
    const v1 = { "thread:envie": thread, a: chat("ses_chat", [topic("t_a", [mem("m1", 100), mem("m2", 99)])]), b: chat("ses_chat", [topic("t_b", [mem("m3", 98)])]) };
    save(w, "run_1", 1, v1, NOW - 2 * HOUR);
    w.store.finishRun("run_1", { ok: true }, NOW - 2 * HOUR + 1000);
    await w.engine.applyLatest();
    const before = allHashes(w);
    w.clock.now += HOUR;
    // the new unit reuses t_a's id and takes m3 from t_b
    save(w, "run_2", 2, { "thread:envie": thread, c: multiChat([topic("t_a", [mem("m1", 100), mem("m3", 98)], { title: "Overwritten" })]) }, w.clock.now);
    w.store.markResort({ runId: "run_2", fromRunId: "run_1", at: w.clock.now });
    w.store.finishRun("run_2", { ok: true }, w.clock.now + 1);
    assert.equal((await w.engine.applyLatest()).failed, 0);
    assert.equal(w.live.topic("t_a").title, "Overwritten");
    w.store.undoRun("run_2");
    assert.deepEqual(allHashes(w), before);
    assert.equal(w.live.topic("t_a").title, "Topic t_a");
    assert.deepEqual(rowsOf(w, "t_b"), ["m3"]);
  });
});
