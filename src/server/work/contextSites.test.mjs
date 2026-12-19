// Work modes W5b: the context text wired into artifacts and Needs you (spec §2.8, §5.2; A5.1, A5.7). Real request store, real readers, fake model.
// The raise sites of tracker holds and of stored questions are tested where their code lives (tracker/engine.test.mjs, taskQuestions.test.mjs).
import "../testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openFixture, input } from "./artifactFixture.mjs";
import { createContextText } from "./contextText.mjs";
import { createGatherRegistry } from "./contextWiring.mjs";
import { registerContextReaders, stamp } from "./contextGatherers.mjs";
import { QUESTION_DELAY_MS, artifactKey, createQuestionContext, holdKey, questionKey, reviewKey } from "./contextKeys.mjs";
import { buildContextHandlers } from "./contextRpc.mjs";
import { T0, HOUR, cleanScanner, fakeModel } from "./contextFixture.mjs";

const REQUEST_QUOTE = "ship the TestFlight notes";
const ARTIFACT_REPLY = {
  what: "TestFlight notes for #1", why: `You asked for them on ${stamp(T0 - 3 * HOUR).slice(0, 10)}.`,
  request: { quote: REQUEST_QUOTE, messageRef: "msg_ask" }, whatToDo: "Paste it into App Store Connect.",
};
const HOLD_REPLY = {
  ledHere: [{ at: stamp(T0 - 3 * HOUR), text: "#1 was created" }],
  options: [{ label: "Use plan A", effect: "Builds the notes", recommended: true }, { label: "Use plan B", effect: "Keeps the old build", recommended: false }],
  ifItWaits: "Nothing else waits on #1.",
};

/** A store with an item, the readers registered, an engine on a clock the test moves, and a fake model. */
function rig({ replies = [], jobs = {}, questions = {}, bodies = {} } = {}) {
  const clock = { t: T0 };
  const model = fakeModel({ replies });
  const published = [];
  let engine;
  const fx = openFixture({ now: () => clock.t, contextOf: (id) => engine.read(artifactKey(id), { settled: true }) });
  const gatherers = createGatherRegistry({ warn: () => {} });
  registerContextReaders(gatherers, { handle: fx.handle, jobOf: async (id) => jobs[id] ?? null, questionOf: async (id) => questions[id] ?? null, bodyOf: async (id) => bodies[id] ?? null }, () => clock.t);
  engine = createContextText({ handle: fx.handle, ask: model.ask, gather: gatherers.gather, scanner: cleanScanner, publish: (e) => published.push(e), now: () => clock.t, warn: () => {} });
  const itemId = fx.addItem({ project: "envie" });
  const event = (kind, data, at = clock.t, item = itemId) => fx.handle.run("INSERT INTO item_event (item_id,kind,actor,data,at) VALUES (?,?,?,?,?)", item, kind, JSON.stringify({ kind: "box" }), JSON.stringify(data), at).lastInsertRowid;
  const rows = () => fx.handle.all("SELECT key, kind, state, item_id, settled_at FROM context_text ORDER BY key").map(({ key, kind, state, item_id, settled_at }) => ({ key, kind, state, item_id, settled: settled_at != null }));
  return { fx, model, engine, clock, published, itemId, event, rows, close: () => fx.close() };
}

test("A5.1 an artifact recorded for the person raises exactly one due row, in the record's own transaction; one not for the person, one recorded seen, and a retried call raise none", () => {
  const r = rig();
  try {
    const first = r.fx.book.record(input({ sourceKey: "file:s:m:c", forUser: true, itemId: r.itemId }));
    assert.deepEqual(r.rows(), [{ key: artifactKey(first.row.id), kind: "artifact", state: "due", item_id: r.itemId, settled: false }]);
    r.fx.book.record(input({ sourceKey: "file:s:m:c", forUser: true, itemId: r.itemId })); // the same tool call again
    r.fx.book.record(input({ forUser: false }));
    r.fx.book.record(input({ forUser: true, seen: true, source: "backfill" }));
    assert.equal(r.rows().length, 1);
    // dismissed (the other way an artifact leaves Ready): its row is settled too, and a second call changes nothing
    r.fx.book.dismiss(first.row.id); r.fx.book.dismiss(first.row.id);
    assert.deepEqual(r.rows().map((x) => x.settled), [true]);
  } finally { r.close(); }
  // one transaction: when the context row can't be inserted, the artifact isn't recorded either
  const fx = openFixture({ wrapHandle: (h) => ({ ...h, run: (sql, ...a) => { if (/INTO context_text/.test(sql)) throw new Error("context store failed"); return h.run(sql, ...a); } }) });
  try {
    assert.throws(() => fx.book.record(input({ forUser: true })), /context store failed/);
    assert.equal(fx.handle.get("SELECT COUNT(*) AS n FROM artifact").n, 0);
  } finally { fx.close(); }
});

test("A5.1 a finished task that ended on a decision for the user raises exactly one due row on its item; a task that didn't, or one a later round replaced, raises none", () => {
  const r = rig();
  try {
    r.fx.handle.run("INSERT INTO item_run (job_id,item_id,project_slug,kind,how,title,status,created_at) VALUES (?,?,?,?,?,?,?,?)", "job_1", r.itemId, "envie", "task", "named", "t", "done", T0);
    const ctx = createQuestionContext({ handle: r.fx.handle, now: () => T0, warn: () => {} });
    const decision = { questions: [{ question: "Which plan?", options: [{ label: "Use plan A" }] }] };
    const ended = (over) => ({ id: "job_1", specialist: true, status: "done", endedBlocked: true, decision, ...over });
    ctx.raiseReview(ended({ id: "job_none", endedBlocked: false }));
    ctx.raiseReview(ended({ id: "job_failed", status: "failed" }));
    ctx.raiseReview(ended({ id: "job_replaced", supersededBy: "job_2" }));
    ctx.raiseReview(ended({ id: "job_nodecision", decision: undefined }));
    assert.deepEqual(r.rows(), []);
    ctx.raiseReview(ended());
    ctx.raiseReview(ended());
    assert.deepEqual(r.rows(), [{ key: reviewKey("job_1"), kind: "question", state: "due", item_id: r.itemId, settled: false }]);
    ctx.settleReviews(["job_1", "job_unknown"]); // marked Done (or opened)
    assert.deepEqual(r.rows().map((x) => x.settled), [true]);
  } finally { r.close(); }
});

test("an artifact's context is written from its sources with task numbers as #N and times in one format, so the facts check passes; a seen artifact is never written again but its text stays readable", async () => {
  const r = rig({ replies: [ARTIFACT_REPLY], jobs: { job_1: { id: "job_1", result: "Wrote the notes in 5 steps.", finishedAt: T0 } } });
  try {
    r.event("created", { text: "Release notes" }, T0 - 3 * HOUR);
    r.fx.handle.run("INSERT INTO request VALUES (?,?,?,?,?,?,?,?,?,?,?)", "req_1", r.fx.enroll({ session: "lead" }), "envie", 1, 1, "TestFlight notes", "obj", JSON.stringify({ userMessageId: "msg_ask", start: 0, end: 1, quote: `Please ${REQUEST_QUOTE} today` }), "lead", T0, T0);
    r.fx.linkRequest(r.itemId, "req_1");
    const { row } = r.fx.book.record(input({ kind: "report", title: "Notes", preview: "The notes", forUser: true, itemId: r.itemId, jobId: "job_1" }));
    assert.deepEqual((await r.fx.book.get({ id: row.id })).context, { state: "pending", text: null, sources: [], writtenAt: null, stale: false }, "before the pass: pending, and no model call");
    assert.equal(r.model.dispatched, 0);
    await r.engine.pass();
    const prompt = r.model.prompts[0];
    for (const shown of ["#1 Item 1 (open)", `${stamp(T0 - 3 * HOUR)} #1 created by box: Release notes`, "Wrote the notes in 5 steps.", `Please ${REQUEST_QUOTE} today`, `recorded ${stamp(T0)}`, 'ref="msg_ask"']) assert.ok(prompt.includes(shown), `the sources show: ${shown}`);
    const written = (await r.fx.book.get({ id: row.id })).context;
    assert.deepEqual([written.state, written.text, written.stale], ["written", ARTIFACT_REPLY, false]);
    assert.deepEqual(written.sources.map((s) => s.kind), ["artifact", "item-events", "run-report", "request"]);
    assert.deepEqual(r.published, [{ kind: "needs.context", payload: { key: artifactKey(row.id) } }], "the push hint");
    r.fx.book.seen(row.id);
    assert.equal(r.rows().find((x) => x.key === artifactKey(row.id)).settled, true);
    assert.deepEqual((await r.fx.book.get({ id: row.id })).context.text, ARTIFACT_REPLY, "what was written stays readable");
    r.clock.t += 7 * HOUR;
    await r.engine.pass();
    assert.equal(r.model.dispatched, 1, "written once, never again");
  } finally { r.close(); }
});

test("a number or date the sources don't state is rejected; the same reply written the sources' way passes", async () => {
  const sourced = { ...ARTIFACT_REPLY, request: null, what: "Notes for #1 made on 15 Jan" }; // #1 and the date are in the sources, so it passes ...
  const invented = { ...sourced, what: "Notes for #7" }; // ... a task number that was never shown does not
  const r = rig({ replies: [invented, invented] });
  try {
    r.event("created", { text: "Release notes" }, T0 - 3 * HOUR);
    const { row } = r.fx.book.record(input({ forUser: true, itemId: r.itemId, title: "Notes" }));
    await r.engine.pass();
    assert.deepEqual([r.model.dispatched, r.engine.read(artifactKey(row.id)).state], [2, "fallback"], "asked twice, then the agent's own words");
    const ok = rig({ replies: [sourced] });
    try {
      ok.event("created", { text: "Release notes" }, T0 - 3 * HOUR);
      const a = ok.fx.book.record(input({ forUser: true, itemId: ok.itemId, title: "Notes" }));
      await ok.engine.pass();
      assert.equal(ok.engine.read(artifactKey(a.row.id)).state, "written");
    } finally { ok.close(); }
  } finally { r.close(); }
});

test("a tracker hold's context is written from the hold, its item and the founder's own messages that name #N (not #12); the options are the hold's own", async () => {
  const r = rig({ replies: [HOLD_REPLY] });
  try {
    r.event("created", { text: "Pick the plan" }, T0 - 3 * HOUR);
    r.event("handler-report", { note: "Both plans build." }, T0 - HOUR);
    const held = { reason: "scope", text: "Which plan do we ship?", since: T0, options: ["Use plan A", "Use plan B"], recommended: "Use plan A" };
    r.fx.handle.run("UPDATE item SET held=? WHERE id=?", JSON.stringify(held), r.itemId);
    const seq = r.event("held", held, T0);
    const enr = r.fx.enroll({ session: "chat" });
    const say = (id, text, at) => r.fx.handle.run("INSERT INTO source (message_id,enrollment_id,session_id,text,created_at,state,input_hash) VALUES (?,?,?,?,?,?,?)", id, enr, "chat", text, at, "delivered", "h");
    say("m_1", "Please decide #1 today", T0 - HOUR);
    say("m_2", "and about #12 only", T0 - HOUR);
    say("m_3", "an old one about #1", T0 - 30 * 24 * HOUR);
    r.engine.raise({ key: holdKey(r.itemId, seq), itemId: r.itemId });
    await r.engine.pass();
    const prompt = r.model.prompts[0];
    assert.match(prompt, /Which plan do we ship\?/);
    assert.match(prompt, /- Use plan A\n- Use plan B/);
    assert.match(prompt, /the asking agent recommends">\nUse plan A/);
    assert.match(prompt, /Both plans build\./);
    assert.match(prompt, /Please decide #1 today/);
    assert.doesNotMatch(prompt, /#12 only|an old one/, "only the last 14 days, and only messages that name this very number");
    const got = r.engine.read(holdKey(r.itemId, seq));
    assert.deepEqual([got.state, got.text.options.map((o) => o.label)], ["written", ["Use plan A", "Use plan B"]]);
    assert.deepEqual(got.sources.map((s) => s.kind), ["question", "item-events", "message"]);
    // a new event on the item before it is answered: the read says stale, the old text still answers
    r.clock.t += 1000;
    r.event("commented", { text: "more news" });
    assert.equal(r.engine.read(holdKey(r.itemId, seq)).stale, true);
  } finally { r.close(); }
});

test("a context whose question is gone is settled with no model call: a hold that was answered or replaced, a stored question no longer open, a decision a later round took over", async () => {
  const r = rig({ questions: { sq_1: { id: "sq_1", state: "answered", questions: [{ question: "Which?", options: [] }] } }, jobs: { job_1: { id: "job_1", specialist: true, status: "done", endedBlocked: true, supersededBy: "job_2", decision: { questions: [{ question: "Which?" }] } } } });
  try {
    const seq = r.event("held", { reason: "scope", text: "old" }, T0);
    r.event("held", { reason: "scope", text: "new" }, T0 + 1);
    r.fx.handle.run("UPDATE item SET held=? WHERE id=?", JSON.stringify({ reason: "scope", text: "new", since: T0 + 1 }), r.itemId); // the item is still held, by the newer question
    for (const key of [holdKey(r.itemId, seq), "q:task:sq_1", "q:chat:sq_9", reviewKey("job_1"), reviewKey("job_gone"), artifactKey("art_missing")]) r.engine.raise({ key, itemId: null });
    const out = await r.engine.pass(); await r.engine.pass(); await r.engine.pass();
    assert.equal(r.model.dispatched, 0);
    assert.deepEqual(r.rows().map((x) => x.settled), Array(6).fill(true));
    assert.ok(out.settled >= 1);
  } finally { r.close(); }
});

test("a task's, a chat's and a finished task's question are written from the question and its options", async () => {
  const q = { id: "sq_1", state: "open", rootJobId: "job_1", jobId: "job_1", agentName: "Dev", taskName: "fix the build", askedAt: T0, questions: [{ question: "Which plan?", options: [{ label: "Use plan A", description: "fast" }, { label: "Use plan B", description: "safe" }] }] };
  const reply = { ledHere: [], options: [{ label: "Use plan A", effect: "Ships fast", recommended: true }], ifItWaits: "The build waits." };
  const r = rig({ replies: [reply, reply, reply], questions: { sq_1: q, sq_2: { ...q, id: "sq_2", rootJobId: "" } }, jobs: { job_3: { id: "job_3", specialist: true, status: "done", endedBlocked: true, finishedAt: T0, result: "I stopped.", decision: { questions: q.questions } } } });
  try {
    r.fx.handle.run("INSERT INTO item_run (job_id,item_id,project_slug,kind,how,title,status,created_at) VALUES (?,?,?,?,?,?,?,?)", "job_1", r.itemId, "envie", "task", "named", "t", "running", T0);
    for (const key of [questionKey(q), questionKey({ ...q, id: "sq_2", rootJobId: "" }), reviewKey("job_3")]) r.engine.raise({ key });
    await r.engine.pass(); await r.engine.pass();
    assert.equal(r.model.dispatched, 3);
    for (const p of r.model.prompts) assert.match(p, /Which plan\?\n- Use plan A — fast\n- Use plan B — safe/);
    assert.match(r.model.prompts.find((p) => p.includes("Dev asked")), /Dev asked while working on "fix the build" at 2027-01-15 08:00/);
    assert.match(r.model.prompts.find((p) => p.includes("I stopped.")), /ended on a decision for you at 2027-01-15 08:00/);
    assert.deepEqual(r.rows().map((x) => x.state), ["written", "written", "written"]);
  } finally { r.close(); }
});

test("A5.7 needs:context is a read of what was written: it never starts a model call, and a key that isn't a question's is refused", async () => {
  const r = rig({ replies: [HOLD_REPLY] });
  try {
    const rpc = buildContextHandlers(r.engine, { warn: () => {} })["needs:context"];
    const key = holdKey(r.itemId, 3);
    assert.deepEqual(await rpc({ key }), { state: "pending", text: null, sources: [], writtenAt: null, stale: false }, "never raised: pending");
    r.engine.raise({ key, itemId: r.itemId });
    for (let i = 0; i < 3; i++) assert.equal((await rpc({ key })).state, "pending");
    assert.equal(r.model.dispatched, 0, "opening the panel started no call");
    for (const bad of [undefined, "", "a:art_1", "q:other:1", "q:item:", 7, { x: 1 }]) await assert.rejects(rpc({ key: bad }), (e) => e.rpcStatus === 400 && e.message === "Invalid key");
    await assert.rejects(buildContextHandlers(null)["needs:context"]({ key }), (e) => e.rpcStatus === 503);
    const warnings = [];
    await assert.rejects(buildContextHandlers({ read: () => { throw new Error("db locked"); } }, { warn: (...a) => warnings.push(a.join(" ")) })["needs:context"]({ key }), (e) => e.rpcStatus === 503 && !/locked/.test(e.message));
    assert.match(warnings.join(""), /db locked/);
    await r.engine.pass();
    assert.equal((await rpc({ key })).state, "pending", "the item has no hold with this seq: nothing to write");
  } finally { r.close(); }
});

test("a task's or chat's question is first due 10 minutes after it was asked: one answered or settled inside that time makes no model call; one still open at 10 minutes is written", async () => {
  const q = { id: "sq_1", state: "open", rootJobId: "", agentName: "Manta", askedAt: T0, questions: [{ question: "Which plan?", options: [{ label: "Use plan A" }] }] };
  const reply = { ledHere: [], options: [{ label: "Use plan A", effect: "Ships fast", recommended: true }], ifItWaits: "The chat waits." };
  const r = rig({ replies: [reply, reply], questions: { sq_1: q, sq_2: { ...q, id: "sq_2" }, sq_3: { ...q, id: "sq_3" } } });
  try {
    assert.equal(QUESTION_DELAY_MS, 10 * 60_000);
    const ctx = createQuestionContext({ handle: r.fx.handle, now: () => r.clock.t, warn: () => {} });
    const ids = ["sq_1", "sq_2", "sq_3"];
    for (const id of ids) ctx.raiseQuestion({ id, rootJobId: "" });
    assert.deepEqual(r.fx.handle.all("SELECT next_at FROM context_text").map((x) => x.next_at), Array(3).fill(T0 + QUESTION_DELAY_MS), "first due 10 minutes out");
    r.clock.t = T0 + 9 * 60_000;
    await r.engine.pass();
    assert.equal(r.model.dispatched, 0, "nothing is due yet");
    ctx.settleQuestion({ id: "sq_1", rootJobId: "" }); // answered at minute 9
    ctx.settleQuestion({ id: "sq_2", rootJobId: "" }); // settled by Manta at minute 9
    r.clock.t = T0 + 11 * 60_000;
    await r.engine.pass();
    assert.equal(r.model.dispatched, 1, "only the question still open at 10 minutes is written");
    assert.deepEqual(r.engine.read(questionKey({ id: "sq_3" })).state, "written");
    assert.deepEqual(r.engine.read(questionKey({ id: "sq_1" })).state, "pending", "an answered one is never written");
  } finally { r.close(); }
});
