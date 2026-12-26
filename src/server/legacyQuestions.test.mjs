// The questions the box keeps, as the released apps (which only know OpenCode's question calls) see and answer them.
// The store is the real one on a temp dir; OpenCode, the jobs and the chat sessions are fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "./events.mjs";
import { createTaskQuestions } from "./taskQuestions.mjs";
import { createLegacyQuestions, isOldQuestionApp } from "./legacyQuestions.mjs";

const DESKTOP_OLD = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) manta-ui/1.5.0 Chrome/130.0 Electron/33.0 Safari/537.36";
const DESKTOP_NEW = DESKTOP_OLD.replace("1.5.0", "1.6.0");
const IPHONE = "MantaUI/42 CFNetwork/1568.200.51 Darwin/24.1.0";
const CHAT = "ses_chat";

const field = (description, over = {}) => ({ key: "a", title: "Pick", description, type: "select", options: [{ label: "Yes", value: "y", description: "Do it." }, { label: "No", value: "n" }], ...over });
const FORM = (over = {}) => ({ id: "frm_1", sessionID: CHAT, metadata: { kind: "question" }, fields: [field("Ship it?")], ...over });
const CTX = { kind: "chat", parentSessionID: CHAT, title: "chat", agentName: "Manta" };
const CARD = { id: null, sessionID: "", question: "Ship it?" };

async function rig(t, { replyFails = false, send } = {}) {
  const root = await mkdtemp(join(tmpdir(), "legacy-questions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bus = createBus();
  const sent = [];
  const jobs = [];
  const movedTo = new Map(); // a replaced chat → its successor
  const make = () =>
    createTaskQuestions({
      root,
      publish: (payload) => bus.publish({ kind: "taskQuestion", payload }),
      delegate: {
        rootJobOf: (j) => j.id,
        loadRecords: async () => structuredClone(jobs),
        deliverToTask: async (id, text) => (sent.push({ job: id, text }), { delivery: "steer" }),
      },
      oc: {
        replyQuestion: async () => {
          if (replyFails) throw new Error("socket hang up");
        },
        listQuestions: async () => [{ id: "frm_1" }],
      },
      sessions: { isBusy: async () => false, send: async (a) => (sent.push(a), send?.()), liveEnd: async (s) => movedTo.get(s) ?? s },
      schedule: () => {},
      log: {},
    });
  const open = (questions) => {
    const legacy = createLegacyQuestions({ questions, bus, warn: (m) => assert.fail(m) });
    // what OpenCode's own list holds
    const base = { list: [], replied: [], rejected: [] };
    const handlers = {
      "opencode:questions": async () => base.list,
      "opencode:question-reply": async (i) => (base.replied.push(i), "opencode"),
      "opencode:question-reject": async (i) => (base.rejected.push(i), "opencode"),
    };
    const call = (channel, ua, ...args) => legacy.handlersFor(handlers, channel, ua)[channel](...args);
    return { legacy, base, call, list: (ua = DESKTOP_OLD, sid = CHAT) => call("opencode:questions", ua, sid) };
  };
  const tq = make();
  return { tq, bus, sent, jobs, movedTo, make, open, ...open(tq) };
}

/** Let the queued store reads and the delivery after a response finish. */
const settle = async (tq) => {
  await new Promise((r) => setTimeout(r, 30));
  await tq.idle();
};
const connect = (legacy, ua = DESKTOP_OLD) => {
  const frames = [];
  const off = legacy.busFor(ua).subscribe((e) => e.sub === "questions" && frames.push(e));
  return { frames, off, last: () => frames.at(-1)?.payload.questions.map((q) => q.id) };
};

test("only the released apps are old apps", () => {
  assert.equal(isOldQuestionApp(DESKTOP_OLD), true);
  assert.equal(isOldQuestionApp(DESKTOP_OLD.replace("manta-ui", "MantaUI")), true);
  assert.equal(isOldQuestionApp(IPHONE), true);
  assert.equal(isOldQuestionApp(DESKTOP_NEW), false);
  assert.equal(isOldQuestionApp("Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/18.0 Safari/604.1"), false);
  assert.equal(isOldQuestionApp(undefined), false);
});

test("an open question shows in the old list and the old event, in the shape the released apps decode", async (t) => {
  const r = await rig(t);
  const app = connect(r.legacy);
  const { id } = await r.tq.captureSession(FORM(), CTX);
  await settle(r.tq);

  const expected = [
    {
      id,
      requestId: id,
      sessionID: "",
      questions: [{ question: CARD.question, header: "Manta asks you", options: [{ label: "Yes", description: "Do it." }, { label: "No", description: "" }], multiple: false, custom: true }],
    },
  ];
  assert.deepEqual(await r.list(), expected);
  assert.deepEqual(app.frames.at(-1), { kind: "stream", sub: "questions", sessionId: CHAT, payload: { questions: expected } });
  assert.deepEqual(await r.list(DESKTOP_OLD, "ses_other"), []);
  assert.deepEqual((await r.list(IPHONE)).map((q) => q.id), [id]);
  // a phone that connects afterwards is told at once
  const late = connect(r.legacy, IPHONE);
  await settle(r.tq);
  assert.deepEqual(late.last(), [id]);
});

test("a current app is shown the question once: nothing is added to its list or events", async (t) => {
  const r = await rig(t);
  const app = connect(r.legacy, DESKTOP_NEW);
  const { id } = await r.tq.captureSession(FORM(), CTX);
  await settle(r.tq);
  assert.deepEqual(await r.list(DESKTOP_NEW), []);
  assert.deepEqual(app.frames, []);
  assert.deepEqual((await r.tq.listOpen({ sessionID: CHAT })).map((q) => q.id), [id]);
});

test("an old answer settles the stored question once; answering again from old and new sends nothing more", async (t) => {
  const r = await rig(t);
  const app = connect(r.legacy);
  const { id } = await r.tq.captureSession(FORM(), CTX);
  await settle(r.tq);
  const reply = { requestId: id, sessionId: "", answers: [["Yes"]] };

  const [old, current] = await Promise.all([r.call("opencode:question-reply", DESKTOP_OLD, reply), r.tq.answer(id, [["Yes"]])]);
  assert.equal(old, true);
  assert.equal(current.ok, true);
  await settle(r.tq);
  assert.equal(await r.call("opencode:question-reply", DESKTOP_OLD, reply), true);

  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].sessionId, CHAT);
  assert.match(r.sent[0].text, /Yes/);
  assert.equal((await r.tq.read(id)).question.state, "answered");
  assert.deepEqual(await r.list(), []);
  assert.deepEqual(app.last(), []);
  assert.deepEqual(r.base.replied, []);
});

test("an old dismissal settles it once; an answer after it is refused with the reason", async (t) => {
  const r = await rig(t);
  const { id } = await r.tq.captureSession(FORM(), CTX);
  const dismiss = () => r.call("opencode:question-reject", IPHONE, { requestId: id, sessionId: CHAT });
  assert.equal(await dismiss(), true);
  assert.equal(await dismiss(), true);
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0].text, /dismissed/);
  await assert.rejects(r.call("opencode:question-reply", IPHONE, { requestId: id, answers: [["Yes"]] }), { rpcStatus: 400, message: "That question was dismissed." });
  assert.deepEqual(await r.list(), []);
});

test("OpenCode's own requests still go to OpenCode", async (t) => {
  const r = await rig(t);
  assert.equal(await r.call("opencode:question-reply", DESKTOP_OLD, { requestId: "que_1", answers: [["a"]] }), "opencode");
  assert.equal(await r.call("opencode:question-reject", DESKTOP_OLD, { requestId: "frm_9" }), "opencode");
  assert.equal(r.base.replied.length + r.base.rejected.length, 2);
});

test("several questions in one card, with multiple choice", async (t) => {
  const r = await rig(t);
  const { id } = await r.tq.captureSession(FORM({ fields: [field("Which?", { type: "multiselect" }), field("When?", { key: "b" })] }), CTX);
  const [card] = await r.list();
  assert.deepEqual(card.questions.map((q) => [q.question, q.multiple]), [["Which?", true], ["When?", false]]);
  assert.equal(await r.call("opencode:question-reply", DESKTOP_OLD, { requestId: id, answers: [["Yes", "No"], ["typed instead"]] }), true);
  await settle(r.tq);
  assert.match(r.sent[0].text, /Yes, No[\s\S]*typed instead/);
});

test("a background job's question shows in the chat that started it and its answer reaches the job", async (t) => {
  const r = await rig(t);
  const job = { id: "job1", name: "pricing", agent: "agent-seo", agentName: "SEO", status: "running", parentSessionID: CHAT, childSessionID: "ses_child" };
  r.jobs.push(job);
  const { id } = await r.tq.capture(FORM({ sessionID: "ses_child" }), job);
  const [card] = await r.list();
  assert.equal(card.id, id);
  assert.equal(card.questions[0].header, "SEO asks you");
  await r.call("opencode:question-reply", DESKTOP_OLD, { requestId: id, answers: [["No"]] });
  await settle(r.tq);
  assert.deepEqual(r.sent.map((s) => s.job), ["job1"]);
});

test("after a restart the question still shows and can be answered", async (t) => {
  const r = await rig(t);
  const { id } = await r.tq.captureSession(FORM(), CTX);
  const tq = r.make();
  const next = r.open(tq);
  const app = connect(next.legacy, IPHONE);
  await settle(tq);
  assert.deepEqual(app.last(), [id]);
  await next.call("opencode:question-reply", IPHONE, { requestId: id, answers: [["Yes"]] });
  await settle(tq);
  assert.equal(r.sent.length, 1);
});

test("while OpenCode's form still waits for the box's reply, the old apps see one card, not two", async (t) => {
  const r = await rig(t, { replyFails: true });
  const app = connect(r.legacy);
  const raw = { id: "call_1", requestId: "frm_1", sessionID: CHAT, questions: [{ question: "Ship it?", header: "Pick", options: [] }] };
  r.bus.publish({ kind: "stream", sub: "questions", sessionId: CHAT, payload: { questions: [raw] } });
  const { id } = await r.tq.captureSession(FORM(), CTX);
  await settle(r.tq);
  r.base.list = [{ id: "frm_1", sessionID: CHAT, questions: raw.questions }];
  assert.deepEqual((await r.list()).map((q) => q.id), [id]);
  assert.deepEqual(app.last(), [id]);
});

test("the box's own merge and settings cards are not given to old apps", async (t) => {
  const r = await rig(t);
  await r.tq.raise({ sessionID: CHAT, question: "Merge it?", options: [{ label: "Merge" }], box: { kind: "merge" } });
  assert.deepEqual(await r.list(), []);
});

test("the old calls refuse the box's own merge and settings cards and change nothing, whatever app version is claimed", async (t) => {
  const r = await rig(t);
  const handled = [];
  r.tq.onBoxAnswer("merge", async (...a) => (handled.push(a), { failed: false, delivery: "send" }));
  const { id } = await r.tq.raise({ sessionID: CHAT, question: "Merge it?", options: [{ label: "Merge" }], box: { kind: "merge" } });
  for (const ua of [DESKTOP_OLD, IPHONE, DESKTOP_NEW, undefined]) {
    await assert.rejects(r.call("opencode:question-reply", ua, { requestId: id, answers: [["Merge"]] }), { rpcStatus: 400 });
    await assert.rejects(r.call("opencode:question-reject", ua, { requestId: id }), { rpcStatus: 400 });
  }
  await settle(r.tq);
  assert.equal((await r.tq.read(id)).question.state, "open");
  assert.deepEqual(handled, []);
});

test("an old answer that can't be delivered is an error, for every app that sent it, and the question stays", async (t) => {
  let fail;
  const gate = new Promise((_, reject) => (fail = reject));
  gate.catch(() => {});
  const r = await rig(t, { send: () => gate });
  const { id } = await r.tq.captureSession(FORM(), CTX);
  // an answer taken in after the failure is a new send, so the failure waits until all of them are in
  let taken = 0;
  const { answer } = r.tq;
  r.tq.answer = (...a) => answer(...a).finally(() => taken++);
  const takenIn = async (n) => {
    while (taken < n) await new Promise((res) => setTimeout(res, 5));
  };
  const reply = (ua) => r.call("opencode:question-reply", ua, { requestId: id, answers: [["typed words"]] });

  const outcomes = [reply(DESKTOP_OLD), reply(IPHONE)].map((p) => p.then(() => "success", (e) => `${e.rpcStatus} ${e.message}`));
  await takenIn(2);
  outcomes.push(reply(IPHONE).then(() => "success", (e) => `${e.rpcStatus} ${e.message}`)); // a retry while it is still being sent
  await takenIn(3);
  fail(new Error("chat is gone"));

  assert.deepEqual(await Promise.all(outcomes), Array(3).fill("400 Couldn't send your answer: chat is gone"));
  assert.equal(r.sent.length, 1);
  assert.equal((await r.tq.read(id)).question.state, "open");
});

test("a slow delivery: a retry waits for it and nothing is sent twice", async (t) => {
  let deliver;
  const gate = new Promise((resolve) => (deliver = resolve));
  const r = await rig(t, { send: () => gate });
  const { id } = await r.tq.captureSession(FORM(), CTX);
  const reply = () => r.call("opencode:question-reply", IPHONE, { requestId: id, answers: [["Yes"]] });
  let done = 0;
  const first = reply().then((v) => (done++, v));
  await new Promise((res) => setTimeout(res, 30));
  const second = reply().then((v) => (done++, v));
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(done, 0);
  deliver();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(r.sent.length, 1);
});

test("a committed handoff sends the waiting card to the successor chat once; a rolled-back one leaves it", async (t) => {
  const r = await rig(t);
  const app = connect(r.legacy, IPHONE);
  const { id } = await r.tq.captureSession(FORM(), CTX);
  await settle(r.tq);
  app.frames.length = 0;
  const handoff = (state) => r.bus.publish({ kind: "handoff", payload: { id: "ho_1", fromSessionId: CHAT, successorId: "ses_next", state } });
  const framed = () => app.frames.map((f) => [f.sessionId, f.payload.questions.map((q) => q.id)]);

  handoff("starting");
  handoff("ready"); // rolled back
  await settle(r.tq);
  assert.deepEqual(framed(), []);

  r.movedTo.set(CHAT, "ses_next");
  handoff("committed");
  await settle(r.tq);
  handoff("committed"); // published again once the carried context is sent
  await settle(r.tq);
  assert.deepEqual(framed().sort(), [["ses_chat", []], ["ses_next", [id]]]);
});
