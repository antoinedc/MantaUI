// A specialist task's question that doesn't block the task (docs/superpowers/specs/2026-11-26-agents-screens.md §4):
// capture (store → placeholder reply → outcome), the claim → deliver → record answer, dismissal, the crash-recovery sweep and
// the round-settled hand-off. Everything outside the store is a fake; the store itself is a real file in a temp dir, and the
// store mutex is wrapped so a test can prove no network call ever runs under it.
import { test } from "node:test";
import { createCapturedSettler } from "./settleCaptured.mjs";
import { decisionEntries } from "./work/pingReads.mjs";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, utimes, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMutex } from "./jsonStore.mjs";
import { effectivePolicy } from "./autonomy.mjs";
import { placeholderAnswer } from "./taskDecision.mjs";
import { deliverToTask } from "./delegate.mjs";
import { createTaskQuestions, QUESTIONS_OPEN_MAX, QUESTIONS_FILE, REPLY_RETRY_MS } from "./taskQuestions.mjs";
import { openFixture } from "./work/artifactFixture.mjs";
import { createQuestionContext } from "./work/contextKeys.mjs";

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const PARENT = "ses_parent";
const CHILD = "ses_child";

const FORM = (over = {}) => ({
  id: "frm_1",
  sessionID: CHILD,
  metadata: { kind: "question" },
  fields: [
    {
      key: "a",
      title: "Agent",
      description: "Create @pricing-copy as its own agent? I recommend adding it to @conversion-cro.",
      type: "select",
      options: [{ label: "Add to @conversion-cro", value: "x", description: "One agent keeps the pricing rules." }, { label: "Create @pricing-copy", value: "y", description: "A separate agent." }],
    },
  ],
  ...over,
});

// a question of its own: the same session asking the same words again while one is open is not a second question (spec 2026-12-15 §7)
const FORMN = (n, over = {}) => FORM({ id: `frm_${n}`, fields: [{ ...FORM().fields[0], description: `Question number ${n}: create @pricing-copy?` }], ...over });

const JOB = (over = {}) => ({
  id: "job1",
  name: "pricing copy",
  agent: "agent-seo",
  agentName: "SEO",
  specialist: true,
  status: "running",
  parentSessionID: PARENT,
  childSessionID: CHILD,
  parentDirectory: "/repo",
  attempt: 1,
  ...over,
});

async function rig({ jobs = [JOB()], context = null, policy = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), "task-questions-"));
  const state = { now: T0, inMutex: 0, violations: [] };
  const calls = { reply: [], deliver: [], milestone: [], publish: [], readMessage: [] };
  const fail = { reply: null, replyFn: null, deliver: null, readMessage: null, strict: null, list: null };
  const mutex = createMutex();
  const guarded = {
    runExclusive: (fn) =>
      mutex.runExclusive(async () => {
        state.inMutex++;
        try {
          return await fn();
        } finally {
          state.inMutex--;
        }
      }),
  };
  const noMutex = (what) => {
    if (state.inMutex > 0) state.violations.push(what);
  };
  const records = jobs.map((j) => ({ ...j }));
  const messages = new Set(); // `${session}/${messageID}` the child holds
  const pendingForms = new Set();
  const out = { deliverResult: { delivery: "steer" } };
  const oc = {
    replyQuestion: async (a) => {
      noMutex("replyQuestion");
      calls.reply.push(a);
      const refused = fail.replyFn?.(a);
      if (refused) throw refused;
      if (fail.reply) throw fail.reply;
    },
    readMessageStrict: async (sid, mid) => {
      noMutex("readMessageStrict");
      calls.readMessage.push([sid, mid]);
      if (fail.readMessage) throw fail.readMessage;
      return { state: messages.has(`${sid}/${mid}`) ? "found" : "missing" };
    },
    listQuestions: async (sid) => {
      if (fail.list) throw fail.list;
      return [...pendingForms].filter((f) => f.sessionID === sid).map((f) => ({ id: f.id, sessionID: f.sessionID }));
    },
  };
  const delegate = {
    rootJobOf: (j) => j.rootJobId ?? j.architect?.rootJobId ?? j.id,
    loadRecords: async () => {
      noMutex("loadRecords");
      return records.map((r) => structuredClone(r));
    },
    loadRecordsStrict: async () => {
      noMutex("loadRecordsStrict");
      if (fail.strict) throw fail.strict;
      await out.onStrictRead?.();
      return records.map((r) => structuredClone(r));
    },
    deliverToTask: async (root, text, opts) => {
      noMutex("deliverToTask");
      calls.deliver.push({ root, text, ...opts });
      if (fail.deliver) throw fail.deliver;
      return typeof out.deliverResult === "function" ? out.deliverResult({ root, text, ...opts }) : out.deliverResult;
    },
    addJobMilestone: async (id, text) => {
      calls.milestone.push({ id, text });
    },
  };
  // sessions a chat's / a subagent's answer goes to: which are running, what was sent, which no longer exist
  const sess = { busy: new Set(), sent: [], gone: new Set(), failSend: null, existsFail: null, liveEnd: new Map(), standIn: new Map(), tried: [] };
  const sessions = {
    isBusy: async (sid) => {
      noMutex("isBusy");
      return sess.busy.has(sid);
    },
    send: async (a) => {
      noMutex("send");
      if (sess.failSend) throw sess.failSend;
      sess.sent.push(a);
      messages.add(`${a.sessionId}/${a.messageID}`);
    },
    exists: async (sid) => {
      if (sess.existsFail) throw sess.existsFail;
      return !sess.gone.has(sid);
    },
    standIn: async (sid) => sess.standIn.get(sid),
    liveEnd: async (sid) => sess.liveEnd.get(sid) ?? sid,
  };
  // the reply retries wait on a timer: a test fires them by hand (`fire()` runs the next one and waits for it)
  const timers = [];
  const lines = { info: [], warn: [] };
  const after = [];
  // the tracker's items (`itemFacts`) and the one-line notes posted into chats (`post`)
  const items = [];
  const notes = [];
  const post = async (sid, text, messageID) => {
    noMutex("post");
    sess.tried.push(messageID);
    if (sess.failPost) throw sess.failPost;
    notes.push({ sid, text, messageID });
  };
  const itemFacts = ({ itemId, project, number }) => items.find((i) => (itemId ? i.id === itemId : i.project === project && i.number === number)) ?? null;
  let writes = 0;
  const tq = createTaskQuestions({
    itemFacts,
    post,
    root,
    now: () => state.now,
    publish: (p) => calls.publish.push(p),
    delegate,
    oc,
    mutex: guarded,
    projectOf: () => "manta",
    sessions,
    schedule: (fn, ms) => timers.push({ fn, ms }),
    afterCapture: (q) => after.push(q.id),
    context,
    policy,
    log: { info: (l) => lines.info.push(l), warn: (l) => lines.warn.push(l) },
  });
  const file = join(root, QUESTIONS_FILE);
  return {
    items,
    notes,
    tq,
    // an answer and its delivery: what `answer` settles with once the delivery that follows the response is over (a refusal has no delivery)
    answered: async (id, a) => {
      const ack = await tq.answer(id, a);
      return ack.done ? ack.done : ack;
    },
    sess,
    state,
    calls,
    fail,
    out,
    records,
    messages,
    pendingForms,
    timers,
    lines,
    after,
    fire: async () => {
      const t = timers.shift();
      assert.ok(t, "a retry is waiting");
      await t.fn();
      return t.ms;
    },
    root,
    file,
    stored: async () => JSON.parse(await readFile(file, "utf-8")).questions,
    // each write gets its own mtime: two of the same length within one clock tick look unchanged to the cached copy (the server's own write clears it)
    write: async (questions) => {
      await writeFile(file, JSON.stringify({ version: 1, questions }));
      writes += 1;
      await utimes(file, writes, writes);
    },
    async capture(form = FORM(), job = records[0]) {
      return tq.capture(form, job);
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

// an answer whose delivery is held open (`release()` lets it finish): the claim is persisted, the send hasn't returned
async function inFlight(r) {
  const { id } = await r.capture();
  let release = () => {};
  const gate = new Promise((res) => (release = res));
  r.out.deliverResult = async () => {
    await gate;
    return { delivery: "steer" };
  };
  const pending = r.answered(id, [["a"]]);
  await new Promise((res) => setTimeout(res, 20));
  return { id, pending, release };
}

// what the form of the only stored card is answered with
const note = async (r) => placeholderAnswer({ id: (await r.stored())[0].id });
// a chat's or an agent's own conversation is also reminded that nothing was pushed (notify by judgment §3.2)
const chatAnswer = (a) => `${placeholderAnswer(a)}`.replace(`Its card is ${a.id}.`, `Its card is ${a.id}. No notification was sent. If work is stuck until they answer, send one with notify and card "question:${a.id}".`);
const chatNote = async (r) => chatAnswer({ id: (await r.stored())[0].id });

// a question as an earlier run left it in the store
const stored = (over = {}) => ({
  id: "tq_0123456789abcdef",
  rootJobId: "job1",
  jobId: "job1",
  parentSessionID: PARENT,
  agentSlug: "seo",
  agentName: "SEO",
  project: "manta",
  taskName: "pricing copy",
  questions: [{ question: "Create it?", options: [{ label: "Add", description: "" }], multiple: false }],
  state: "open",
  askedAt: T0,
  answeredAt: null,
  answer: null,
  delivery: null,
  delivering: null,
  error: null,
  childSessionID: CHILD,
  formID: "frm_1",
  pendingReply: false,
  ...over,
});

// ---------------------------------------------------------------------------
// capture
// ---------------------------------------------------------------------------

test("capture: stores an open question, replies to the form with the placeholder for every field, interrupts nothing, adds the milestone, publishes", async () => {
  const r = await rig();
  const res = await r.capture();
  assert.deepEqual(res, { captured: true, id: res.id });
  assert.match(res.id, /^sq_[0-9a-f]{16}$/);
  assert.deepEqual(r.calls.reply, [{ requestId: "frm_1", sessionId: CHILD, answers: [[await note(r)]] }]);
  const [q] = await r.stored();
  assert.equal(q.state, "open");
  assert.equal(q.rootJobId, "job1");
  assert.equal(q.jobId, "job1");
  assert.equal(q.parentSessionID, PARENT);
  assert.equal(q.agentSlug, "seo");
  assert.equal(q.agentName, "SEO");
  assert.equal(q.project, "manta");
  assert.equal(q.taskName, "pricing copy");
  assert.equal(q.askedAt, T0);
  assert.deepEqual([q.answeredAt, q.answer, q.delivery, q.delivering, q.error], [null, null, null, null, null]);
  assert.equal(q.questions[0].question, "Create @pricing-copy as its own agent? I recommend adding it to @conversion-cro.");
  assert.deepEqual(q.questions[0].options.map((o) => o.label), ["Add to @conversion-cro", "Create @pricing-copy"]);
  assert.equal(q.pendingReply, false, "the outcome was written after the reply");
  assert.deepEqual(r.calls.milestone, [{ id: "job1", text: "Asked you: Create @pricing-copy as its own agent? I recommend adding it to @conversion-cro." }]);
  assert.deepEqual(r.calls.publish.at(-1), { id: res.id, parentSessionID: PARENT, rootJobId: "job1", state: "open" });
  assert.deepEqual(r.state.violations, [], "no network call under the store mutex");
  assert.equal(r.tq.hasOpen("job1"), true);
  assert.equal(r.tq.openCountFor("job1"), 1);
  await r.cleanup();
});

test("capture: a multi-field form gets one placeholder answer per raw field; the milestone is cut at 120 characters", async () => {
  const r = await rig();
  const long = "w".repeat(300);
  const form = FORM({ fields: [{ ...FORM().fields[0], description: long }, { key: "b", title: "T", description: "Second?", type: "multiselect", options: [{ label: "p" }] }] });
  await r.capture(form);
  assert.deepEqual(r.calls.reply[0].answers, [[await note(r)], [await note(r)]]);
  const [q] = await r.stored();
  assert.equal(q.questions.length, 2);
  assert.ok(r.calls.milestone[0].text.length <= "Asked you: ".length + 120);
  await r.cleanup();
});

test("capture: a form that forbids typing falls back (nothing stored, nothing replied)", async () => {
  const r = await rig();
  const form = FORM({ fields: [{ ...FORM().fields[0], custom: false }] });
  assert.deepEqual(await r.capture(form), { captured: false, reason: "free-text" });
  assert.deepEqual(r.calls.reply, []);
  await assert.rejects(readFile(r.file), "no store written");
  await r.cleanup();
});

test("capture: a form with no usable question falls back", async () => {
  const r = await rig();
  const empty = FORM({ fields: [{ key: "a", title: "  ", description: "   ", type: "select", options: [] }] });
  assert.deepEqual(await r.capture(empty), { captured: false, reason: "no-question" });
  await r.cleanup();
});

test("capture: a reply refused because the form is no longer pending keeps the task's question open (a settled form is no reason to drop it)", async () => {
  const r = await rig();
  r.fail.reply = new Error("opencode is down"); // (the form is not among the pending ones: nothing is left to reply to)
  const res = await r.capture();
  assert.deepEqual(res, { captured: true, id: res.id });
  const [q] = await r.stored();
  assert.deepEqual([q.state, q.pendingReply], ["open", false]);
  assert.equal(r.tq.hasOpen("job1"), true);
  assert.equal(r.calls.milestone.length, 1, "asked-you milestone added");
  assert.deepEqual(r.timers, [], "nothing to retry");
  assert.deepEqual(r.state.violations, []);
  await r.cleanup();
});

test(`capture: the ${QUESTIONS_OPEN_MAX + 1}th open question of one task falls back; another task is unaffected`, async () => {
  const r = await rig({ jobs: [JOB(), JOB({ id: "job2", childSessionID: "ses_other" })] });
  for (let i = 0; i < QUESTIONS_OPEN_MAX; i++) assert.equal((await r.capture(FORMN(i))).captured, true);
  assert.deepEqual(await r.capture(FORMN("x")), { captured: false, reason: "limit" });
  assert.equal(r.calls.reply.length, QUESTIONS_OPEN_MAX, "the extra one was never replied to");
  assert.equal((await r.capture(FORM({ id: "frm_y", sessionID: "ses_other" }), r.records[1])).captured, true);
  await r.cleanup();
});

test("capture: an unreadable store falls back and is never saved over", async () => {
  const r = await rig();
  await writeFile(r.file, "{ not json");
  assert.deepEqual(await r.capture(), { captured: false, reason: "store" });
  assert.equal(await readFile(r.file, "utf-8"), "{ not json");
  assert.deepEqual(r.calls.reply, []);
  await r.cleanup();
});

test("capture: continuations share one task — a round of the same root counts toward the same limit", async () => {
  const r = await rig({ jobs: [JOB({ rootJobId: "job1" }), JOB({ id: "job2", rootJobId: "job1", attempt: 2 })] });
  await r.capture(FORMN("f1"), r.records[0]);
  const second = await r.capture(FORMN("f2"), r.records[1]);
  assert.equal(second.captured, true);
  const qs = await r.stored();
  assert.deepEqual(qs.map((q) => [q.rootJobId, q.jobId]), [["job1", "job1"], ["job1", "job2"]]);
  assert.equal(r.tq.openCountFor("job1"), 2);
  await r.cleanup();
});

// ---------------------------------------------------------------------------
// answer: claim → deliver → record
// ---------------------------------------------------------------------------

test("answer: claim, then deliver (nothing held), then record — delivering is persisted BEFORE the send and cleared after; success marks it answered with the delivery", async () => {
  const r = await rig();
  const { id } = await r.capture();
  let seenWhileDelivering = null;
  r.out.deliverResult = async () => {
    seenWhileDelivering = (await r.stored())[0];
    return { delivery: "steer" };
  };
  r.state.now = T0 + 5000;
  const res = await r.answered(id, [["Add to @conversion-cro"]]);
  assert.equal(res.ok, true);
  assert.equal(seenWhileDelivering.state, "open");
  assert.match(seenWhileDelivering.delivering.messageID, /^msg_/);
  assert.equal(seenWhileDelivering.delivering.at, T0 + 5000);
  assert.deepEqual(seenWhileDelivering.answer, [["Add to @conversion-cro"]]);
  const [q] = await r.stored();
  assert.equal(q.state, "answered");
  assert.equal(q.answeredAt, T0 + 5000);
  assert.equal(q.delivery, "steer");
  assert.equal(q.delivering, null);
  assert.equal(q.error, null);
  assert.deepEqual(res.question.state, "answered");
  assert.equal(r.calls.deliver.length, 1);
  assert.equal(r.calls.deliver[0].root, "job1");
  assert.equal(r.calls.deliver[0].messageID, seenWhileDelivering.delivering.messageID);
  assert.equal(r.calls.deliver[0].text, 'Answer from the user to your question "Create @pricing-copy as its own agent? I recommend adding it to @conversion-cro.": Add to @conversion-cro');
  assert.deepEqual(r.calls.milestone.at(-1), { id: "job1", text: "You answered: Add to @conversion-cro" });
  assert.deepEqual(r.calls.publish.at(-1), { id, parentSessionID: PARENT, rootJobId: "job1", state: "answered" });
  assert.deepEqual(r.state.violations, [], "no network call under the store mutex");
  assert.equal(r.tq.hasOpen("job1"), false, "answered and delivered: nothing open any more");
  await r.cleanup();
});

test("answer: a refusal keeps the question open with the sentence as its error, delivering cleared — nothing is marked answered before delivery succeeded", async () => {
  const r = await rig();
  const { id } = await r.capture();
  r.out.deliverResult = { error: "This task is paused; resume it first, then answer." };
  const res = await r.answered(id, [["x"]]);
  assert.equal(res.ok, false);
  assert.equal(res.error, "This task is paused; resume it first, then answer.");
  const [q] = await r.stored();
  assert.equal(q.state, "open");
  assert.equal(q.error, "This task is paused; resume it first, then answer.");
  assert.equal(q.delivering, null);
  assert.equal(q.answeredAt, null);
  assert.equal(r.tq.hasOpen("job1"), true);
  assert.ok(!r.calls.milestone.some((m) => /You answered/.test(m.text)));
  // pressing again works and clears the error
  r.out.deliverResult = { delivery: "continue" };
  const again = await r.answered(id, [["x"]]);
  assert.equal(again.ok, true);
  assert.equal((await r.stored())[0].error, null);
  await r.cleanup();
});

test("answer: a delivery that throws is a refusal sentence too, and the question stays open", async () => {
  const r = await rig();
  const { id } = await r.capture();
  r.fail.deliver = new Error("fetch failed");
  const res = await r.answered(id, [["x"]]);
  assert.equal(res.ok, false);
  assert.match(res.error, /Couldn't send your answer/);
  assert.equal((await r.stored())[0].state, "open");
  assert.equal((await r.stored())[0].delivering, null);
  await r.cleanup();
});

test("answer: records every delivery — steer, continue, continue-pending", async () => {
  for (const delivery of ["steer", "continue", "continue-pending"]) {
    const r = await rig();
    const { id } = await r.capture();
    r.out.deliverResult = { delivery };
    const res = await r.answered(id, [["x"]]);
    assert.equal(res.ok, true);
    const [q] = await r.stored();
    assert.equal(q.delivery, delivery);
    assert.equal(q.state, "answered");
    assert.equal(r.tq.hasOpen("job1"), delivery === "continue-pending", "a continue-pending answer still holds the task's proposals");
    await r.cleanup();
  }
});

test("answer: a second press while the first is being delivered is refused ('Already sending your answer'); after it was answered the record comes back unchanged and nothing is sent", async () => {
  const r = await rig();
  const { id, pending: first, release } = await inFlight(r);
  const second = await r.answered(id, [["b"]]);
  assert.equal(second.ok, false);
  assert.equal(second.error, "Already sending your answer");
  release();
  assert.equal((await first).ok, true);
  const third = await r.answered(id, [["c"]]);
  assert.equal(third.ok, true);
  assert.equal(third.question.state, "answered");
  assert.equal(r.calls.deliver.length, 1, "exactly one delivery");
  assert.deepEqual((await r.stored())[0].answer, [["a"]]);
  await r.cleanup();
});

test("answer: every question needs an answer; an unknown id is a sentence; a dismissed question can't be answered", async () => {
  const r = await rig();
  const { id } = await r.capture();
  assert.deepEqual((await r.answered(id, [[]])).error, "Answer every question first.");
  assert.deepEqual((await r.answered(id, [])).error, "Answer every question first.");
  assert.deepEqual((await r.answered(id, "nope")).error, "Answer every question first.");
  assert.deepEqual((await r.answered(id, [["  "]])).error, "Answer every question first.");
  assert.equal((await r.answered("tq_ffffffffffffffff", [["x"]])).error, "That question no longer exists.");
  await r.tq.dismiss(id);
  assert.equal((await r.answered(id, [["x"]])).error, "That question was dismissed.");
  assert.ok(r.calls.deliver.every((d) => d.steerOnly), "no answer was delivered (the dismissal's own steer is the only send)");
  await r.cleanup();
});

test("answer: a multi-question form is delivered as one line per question", async () => {
  const r = await rig();
  const form = FORM({ fields: [FORM().fields[0], { key: "b", title: "T", description: "Second?", type: "select", options: [{ label: "p" }] }] });
  const { id } = await r.capture(form);
  await r.answered(id, [["one"], ["two", "typed"]]);
  const lines = r.calls.deliver[0].text.split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[1].endsWith('"Second?": two, typed'));
  await r.cleanup();
});

test("answer: a task that no longer exists says so, and the question stays open", async () => {
  const r = await rig();
  const { id } = await r.capture();
  r.out.deliverResult = { error: "That task no longer exists; ask in a chat instead." };
  const res = await r.answered(id, [["x"]]);
  assert.equal(res.error, "That task no longer exists; ask in a chat instead.");
  assert.equal((await r.stored())[0].state, "open");
  await r.cleanup();
});

// ---------------------------------------------------------------------------
// dismiss
// ---------------------------------------------------------------------------

test("dismiss: marks it dismissed and tells a running task (a steer only — a finished task is left as is)", async () => {
  const r = await rig();
  const { id } = await r.capture();
  r.out.deliverResult = { delivery: "steer" };
  const res = await r.tq.dismiss(id);
  assert.equal(res.ok, true);
  assert.equal(res.question.state, "dismissed");
  assert.equal(r.calls.deliver.length, 1);
  assert.equal(r.calls.deliver[0].steerOnly, true, "never starts another round");
  assert.equal(r.calls.deliver[0].text, 'The user dismissed your question "Create @pricing-copy as its own agent? I recommend adding it to @conversion-cro.". Decide yourself, or say what is left undecided.');
  assert.equal(r.tq.hasOpen("job1"), false);
  assert.deepEqual(r.calls.publish.at(-1).state, "dismissed");
  assert.deepEqual(r.state.violations, []);
  // idempotent
  const again = await r.tq.dismiss(id);
  assert.equal(again.ok, true);
  assert.equal(r.calls.deliver.length, 1);
  await r.cleanup();
});

test("dismiss: a finished task (nothing to steer) is fine; a failed steer is reported as a warning, the dismissal stands", async () => {
  const r = await rig();
  const a = await r.capture(FORM({ id: "f1" }));
  r.out.deliverResult = { delivery: "none" };
  const quiet = await r.tq.dismiss(a.id);
  assert.equal(quiet.ok, true);
  assert.equal(quiet.warning, undefined);
  const b = await r.capture(FORM({ id: "f2" }));
  r.out.deliverResult = { error: "boom" };
  const loud = await r.tq.dismiss(b.id);
  assert.equal(loud.ok, true);
  assert.equal(loud.question.state, "dismissed");
  assert.equal(loud.warning, "boom");
  await r.cleanup();
});

test("dismiss: an answer in flight can't be dismissed; an unknown id says so; an answered question comes back unchanged", async () => {
  const r = await rig();
  const { id, pending, release } = await inFlight(r);
  assert.equal((await r.tq.dismiss(id)).error, "Already sending your answer");
  release();
  await pending;
  assert.equal((await r.tq.dismiss(id)).question.state, "answered");
  assert.equal((await r.tq.dismiss("tq_ffffffffffffffff")).ok, false);
  await r.cleanup();
});

test("dismiss: a task that is gone can still be dismissed", async () => {
  const r = await rig();
  const { id } = await r.capture();
  r.out.deliverResult = { error: "That task no longer exists; ask in a chat instead." };
  const res = await r.tq.dismiss(id);
  assert.equal(res.ok, true);
  assert.equal(res.question.state, "dismissed");
  await r.cleanup();
});

// ---------------------------------------------------------------------------
// reads
// ---------------------------------------------------------------------------

test("listOpen: open questions, newest first, for one chat or all; the wire copy carries no server bookkeeping", async () => {
  const r = await rig();
  await r.write([
    stored({ id: "tq_aaaaaaaaaaaaaaaa", askedAt: T0 }),
    stored({ id: "tq_bbbbbbbbbbbbbbbb", askedAt: T0 + 10, parentSessionID: "ses_other", rootJobId: "job9" }),
    stored({ id: "tq_cccccccccccccccc", askedAt: T0 + 20, state: "answered", answeredAt: T0 + 30, delivery: "steer" }),
    stored({ id: "tq_dddddddddddddddd", askedAt: T0 + 40, state: "dismissed" }),
  ]);
  const all = await r.tq.listOpen({});
  assert.deepEqual(all.map((q) => q.id), ["tq_bbbbbbbbbbbbbbbb", "tq_aaaaaaaaaaaaaaaa"]);
  const mine = await r.tq.listOpen({ sessionID: PARENT });
  assert.deepEqual(mine.map((q) => q.id), ["tq_aaaaaaaaaaaaaaaa"]);
  for (const k of ["childSessionID", "formID", "pendingReply", "sent"]) assert.ok(!(k in mine[0]), k);
  assert.equal(mine[0].state, "open");
  await r.cleanup();
});

test("listOpen: follows the task's chat when the chat was replaced (a handoff re-points the job, not the question)", async () => {
  const r = await rig();
  await r.write([stored()]);
  r.records[0].parentSessionID = "ses_successor";
  assert.deepEqual((await r.tq.listOpen({ sessionID: PARENT })).map((q) => q.id), []);
  const moved = await r.tq.listOpen({ sessionID: "ses_successor" });
  assert.equal(moved.length, 1);
  assert.equal(moved[0].parentSessionID, "ses_successor");
  await r.cleanup();
});

test("openCardRefs: each unresolved card names its task's jobs, or the items a chat's card mentions; an unreadable store throws", async () => {
  const r = await rig();
  await r.write([
    stored({ id: "tq_1111111111111111", item: { id: "itm_1" } }),
    stored({ id: "tq_2222222222222222", rootJobId: "", jobId: "", project: "proj-1", questions: [{ question: "Ship #12 now?" }] }),
    stored({ id: "tq_3333333333333333", rootJobId: "r3", state: "dismissed" }),
  ]);
  const refs = await r.tq.openCardRefs();
  assert.deepEqual(refs.map((c) => [c.itemId, c.rootJobId, c.numbers]), [["itm_1", "job1", []], [null, null, [12]]]);
  await writeFile(join(r.root, QUESTIONS_FILE), "{not json");
  const broken = createTaskQuestions({ root: r.root, now: () => T0, publish() {}, delegate: {}, oc: {}, log: { warn() {} } });
  await assert.rejects(broken.openCardRefs());
});

test("hasOpen: open, delivering and continue-pending count; answered, dismissed and failed don't. openCountFor (the badge) counts only what still waits for the user: an answer being sent is not one. Keyed by the task's root", async () => {
  const r = await rig();
  await r.write([
    stored({ id: "tq_1111111111111111" }),
    stored({ id: "tq_2222222222222222", rootJobId: "r2", delivering: { messageID: "msg_1", at: T0 } }),
    stored({ id: "tq_3333333333333333", rootJobId: "r3", state: "answered", delivery: "continue-pending" }),
    stored({ id: "tq_4444444444444444", rootJobId: "r4", state: "answered", delivery: "steer" }),
    stored({ id: "tq_5555555555555555", rootJobId: "r5", state: "dismissed" }),
    stored({ id: "tq_6666666666666666", rootJobId: "r6", state: "failed" }),
  ]);
  const fresh = createTaskQuestions({ root: r.root, now: () => T0, publish() {}, delegate: {}, oc: {} });
  assert.deepEqual(["job1", "r2", "r3", "r4", "r5", "r6", "nope"].map((x) => fresh.hasOpen(x)), [true, true, true, false, false, false, false], "a fresh process reads the store at once");
  assert.equal(fresh.openCountFor("job1"), 1);
  assert.equal(fresh.openCountFor("r2"), 0, "an answer being sent has left the user's list, so the badge doesn't count it");
  assert.equal(fresh.openCountFor("r3"), 0, "openCountFor is the number of questions waiting for the user's answer");
  assert.deepEqual(fresh.waitingFor("job1").map((q) => q.question), ["Create it?"], "waitingFor: the first question of each open card");
  assert.deepEqual(fresh.waitingFor("r3"), [], "an answered one is not waiting");
  assert.deepEqual(fresh.waitingFor("nope"), []);
  await r.cleanup();
});

// ---------------------------------------------------------------------------
// the ending gate's side of the store
// ---------------------------------------------------------------------------

test("pendingSteer / markContinuePending / hasContinuePending: the steered answers of a task, and turning them into continue-pending", async () => {
  const r = await rig();
  await r.write([
    stored({ id: "tq_1111111111111111", state: "answered", delivery: "steer", sent: { messageID: "msg_a", text: "A" } }),
    stored({ id: "tq_2222222222222222", state: "open", delivering: { messageID: "msg_b", at: T0 }, sent: { messageID: "msg_b", text: "B" } }),
    stored({ id: "tq_3333333333333333", state: "answered", delivery: "continue", sent: { messageID: "msg_c", text: "C" } }),
    stored({ id: "tq_4444444444444444", rootJobId: "other", state: "answered", delivery: "steer", sent: { messageID: "msg_d", text: "D" } }),
  ]);
  const steer = await r.tq.pendingSteer("job1");
  assert.deepEqual(steer.map((s) => [s.id, s.messageID, s.text]), [["tq_1111111111111111", "msg_a", "A"], ["tq_2222222222222222", "msg_b", "B"]]);
  assert.equal(await r.tq.hasContinuePending("job1"), false);
  await r.tq.markContinuePending("job1", ["tq_1111111111111111", "tq_2222222222222222"]);
  const qs = await r.stored();
  assert.deepEqual(qs.slice(0, 2).map((q) => [q.state, q.delivery, q.delivering]), [["answered", "continue-pending", null], ["answered", "continue-pending", null]]);
  assert.equal(await r.tq.hasContinuePending("job1"), true);
  assert.equal(await r.tq.hasContinuePending("other"), false);
  assert.equal(r.tq.hasOpen("job1"), true);
  await r.cleanup();
});

// ---------------------------------------------------------------------------
// onRoundSettled
// ---------------------------------------------------------------------------

test("onRoundSettled: every continue-pending answer of the root goes out in ONE continuation; success records each as continued", async () => {
  const r = await rig();
  await r.write([
    stored({ id: "tq_1111111111111111", state: "answered", answeredAt: T0, answer: [["Add"]], delivery: "continue-pending" }),
    stored({ id: "tq_2222222222222222", state: "answered", answeredAt: T0, answer: [["Other"]], delivery: "continue-pending", questions: [{ question: "Second?", options: [], multiple: false }] }),
    stored({ id: "tq_3333333333333333", state: "open" }),
  ]);
  let seen = null;
  r.out.deliverResult = async (a) => {
    seen = (await r.stored()).map((q) => q.delivering?.messageID ?? null);
    return { delivery: "continue" };
  };
  const res = await r.tq.onRoundSettled({ id: "job1", status: "done", completionDelivery: "deferred" });
  assert.deepEqual(res, { continued: true });
  assert.equal(r.calls.deliver.length, 1, "one continuation");
  assert.equal(r.calls.deliver[0].root, "job1");
  assert.equal(r.calls.deliver[0].text, 'Answer from the user to your question "Create it?": Add\n\nAnswer from the user to your question "Second?": Other');
  assert.match(seen[0], /^msg_/);
  assert.equal(seen[0], seen[1], "claimed under one message id before the send");
  assert.equal(seen[2], null, "an open question isn't part of it");
  const qs = await r.stored();
  assert.deepEqual(qs.slice(0, 2).map((q) => [q.delivery, q.delivering]), [["continue", null], ["continue", null]]);
  assert.equal(qs[2].state, "open");
  assert.deepEqual(r.state.violations, []);
  await r.cleanup();
});

test("onRoundSettled: a refused or failed continuation puts the answers back to open with the sentence as their error", async () => {
  for (const how of ["refuse", "throw"]) {
    const r = await rig();
    await r.write([stored({ state: "answered", answeredAt: T0, answer: [["Add"]], delivery: "continue-pending" })]);
    if (how === "refuse") r.out.deliverResult = { error: "that job's session is busy" };
    else r.fail.deliver = new Error("fetch failed");
    const res = await r.tq.onRoundSettled({ id: "job1" });
    assert.equal(res.continued, false);
    assert.ok(res.error);
    const [q] = await r.stored();
    assert.equal(q.state, "open");
    assert.equal(q.delivery, null);
    assert.equal(q.delivering, null);
    assert.ok(q.error);
    assert.equal(q.answeredAt, null);
    await r.cleanup();
  }
});

test("onRoundSettled: nothing continue-pending → nothing to do (continued:false, no error)", async () => {
  const r = await rig();
  assert.deepEqual(await r.tq.onRoundSettled({ id: "job1" }), { continued: false });
  assert.equal(r.calls.deliver.length, 0);
  await r.cleanup();
});

// ---------------------------------------------------------------------------
// sweep (boot pass and the 60 s sweep)
// ---------------------------------------------------------------------------

test("sweep: a stale claim whose message the child holds is answered (steer); one a newer round was created with is answered (continue); one with no trace is cleared and stays open", async () => {
  const r = await rig({ jobs: [JOB(), JOB({ id: "job2", rootJobId: "job1", attempt: 2, launch: { messageId: "msg_cont", continuation: true } })] });
  await r.write([
    stored({ id: "tq_1111111111111111", delivering: { messageID: "msg_steer", at: T0 }, answer: [["a"]] }),
    stored({ id: "tq_2222222222222222", delivering: { messageID: "msg_cont", at: T0 }, answer: [["b"]] }),
    stored({ id: "tq_3333333333333333", delivering: { messageID: "msg_none", at: T0 }, answer: [["c"]] }),
  ]);
  r.messages.add(`${CHILD}/msg_steer`);
  r.state.now = T0 + 5 * MIN;
  await r.tq.sweep();
  const [a, b, c] = await r.stored();
  assert.deepEqual([a.state, a.delivery, a.delivering], ["answered", "steer", null]);
  assert.deepEqual([b.state, b.delivery, b.delivering], ["answered", "continue", null]);
  assert.deepEqual([c.state, c.delivery, c.delivering], ["open", null, null], "the user can press again");
  assert.deepEqual(r.state.violations, []);
  await r.cleanup();
});

test("sweep: a claim younger than the grace is left alone (it may be in flight); an unreadable check leaves it too", async () => {
  const r = await rig();
  await r.write([stored({ delivering: { messageID: "msg_x", at: T0 }, answer: [["a"]] })]);
  r.state.now = T0 + 5_000;
  await r.tq.sweep();
  assert.ok((await r.stored())[0].delivering, "too young");
  assert.deepEqual(r.calls.readMessage, []);
  r.state.now = T0 + 5 * MIN;
  r.fail.readMessage = new Error("down");
  await r.tq.sweep();
  assert.ok((await r.stored())[0].delivering, "unknown proves nothing");
  await r.cleanup();
});

test("sweep: an answer in flight that finishes after the sweep cleared its claim is still recorded — the send itself decides", async () => {
  const r = await rig();
  const { id, pending, release } = await inFlight(r);
  r.state.now = T0 + 11 * MIN; // (a delivery this process still runs is left alone for 10 minutes; one that hangs longer is judged like a lost one)
  await r.tq.sweep(); // no trace of the message → cleared
  assert.equal((await r.stored())[0].delivering, null);
  release();
  const res = await pending;
  assert.equal(res.ok, true, "the message was sent: that is what the user is told");
  const [q] = await r.stored();
  assert.deepEqual([q.state, q.delivery, q.delivering], ["answered", "steer", null]);
  await r.cleanup();
});

test("sweep: a capture whose reply never happened (the box restarted) gets its reply again; a reply that did happen is kept; one that is too young is left", async () => {
  const r = await rig();
  await r.write([
    stored({ id: "tq_1111111111111111", pendingReply: true, formID: "frm_still", askedAt: T0 }),
    stored({ id: "tq_2222222222222222", pendingReply: true, formID: "frm_gone", askedAt: T0 }),
    stored({ id: "tq_3333333333333333", pendingReply: true, formID: "frm_young", askedAt: T0 + 5 * MIN }),
  ]);
  r.pendingForms.add({ id: "frm_still", sessionID: CHILD });
  r.pendingForms.add({ id: "frm_young", sessionID: CHILD });
  r.fail.replyFn = (a) => ([...r.pendingForms].some((f) => f.id === a.requestId) ? null : new Error("opencode replyQuestion 409: FormAlreadySettledError"));
  r.state.now = T0 + 5 * MIN + 5_000;
  await r.tq.sweep();
  const [a, b, c] = await r.stored();
  assert.deepEqual([a.state, a.pendingReply, a.error], ["open", false, null], "still pending: the placeholder is sent now and the question stays open");
  assert.deepEqual([b.state, b.pendingReply], ["open", false], "no longer pending (its turn is over): the question stays open");
  assert.deepEqual([c.state, c.pendingReply], ["open", true], "too young to judge");
  assert.deepEqual(r.calls.reply.map((x) => x.requestId).sort(), ["frm_gone", "frm_still"].sort());
  assert.equal(r.tq.hasOpen("job1"), true);
  await r.cleanup();
});

test("sweep: a continue-pending answer whose task is finished (and not being deferred) is sent now; one whose task is still running is left", async () => {
  const r = await rig({ jobs: [JOB({ status: "done", completionDelivery: "delivered" }), JOB({ id: "r2", childSessionID: "ses_2", status: "running" })] });
  await r.write([
    stored({ id: "tq_1111111111111111", state: "answered", answeredAt: T0, answer: [["a"]], delivery: "continue-pending" }),
    stored({ id: "tq_2222222222222222", rootJobId: "r2", jobId: "r2", state: "answered", answeredAt: T0, answer: [["b"]], delivery: "continue-pending" }),
  ]);
  r.out.deliverResult = { delivery: "continue" };
  await r.tq.sweep();
  assert.equal(r.calls.deliver.length, 1);
  assert.equal(r.calls.deliver[0].root, "job1");
  const [a, b] = await r.stored();
  assert.equal(a.delivery, "continue");
  assert.equal(b.delivery, "continue-pending");
  await r.cleanup();
});

/** The rig's answers go through the real `deliverToTask`, over the rig's records. */
function deliverForReal(r) {
  const jobs = { load: async () => structuredClone(r.records), save: async (next) => void r.records.splice(0, r.records.length, ...next) };
  r.out.deliverResult = ({ root, text, ...opts }) => deliverToTask(root, text, opts, jobs);
}

/** A finished round whose result is still being delivered, with one open question, behind the real `deliverToTask`. */
async function whileDelivering() {
  const r = await rig({ jobs: [JOB({ status: "done", completionDelivery: "pending" })] });
  const { id } = await r.capture();
  deliverForReal(r);
  return { r, id };
}

test("an answer given while the round's result is still being delivered is kept: the sweep leaves it until then, and sends it once", async () => {
  const { r, id } = await whileDelivering();
  const res = await r.answered(id, [["a"]]);
  assert.equal(res.ok, true, res.error);
  r.out.deliverResult = { delivery: "continue" };
  r.calls.deliver.length = 0;
  await r.tq.sweep();
  assert.equal(r.calls.deliver.length, 0);
  r.records[0].completionDelivery = "delivered";
  await r.tq.sweep();
  await r.tq.sweep();
  assert.equal(r.calls.deliver.length, 1);
  assert.equal((await r.stored())[0].delivery, "continue");
  await r.cleanup();
});

test("settle while the round's result is still being delivered is refused and the question stays open: nothing would send it later", async () => {
  const { r, id } = await whileDelivering();
  const res = await r.tq.settle(id, { option: "a", kind: "close-item", level: "tracker", why: "the work shipped" });
  assert.equal(res.ok, false);
  assert.match(res.error, /still being delivered/);
  assert.equal((await r.stored())[0].state, "open");
  await r.cleanup();
});

test("settle just as the task's round ends is refused and the question stays open: nothing would send it later", async () => {
  const r = await rig({ jobs: [JOB({ status: "running", ending: true })] });
  const { id } = await r.capture();
  deliverForReal(r);
  const res = await r.tq.settle(id, { option: "a", kind: "close-item", level: "tracker", why: "the work shipped" });
  assert.equal(res.ok, false);
  assert.match(res.error, /finishing a round/);
  assert.equal((await r.stored())[0].state, "open");
  await r.cleanup();
});

test("dismissing an ended subagent's question while the task's result is being delivered warns: a dismissal is not kept to be sent later", async () => {
  const r = await rig({ jobs: [JOB({ status: "done", completionDelivery: "pending" })] });
  await r.write([stored({ sessionID: "ses_kid", owner: { kind: "subagent", title: "Check the roster", parentSessionID: CHILD } })]);
  deliverForReal(r);
  const res = await r.tq.dismiss("tq_0123456789abcdef");
  assert.equal(res.ok, true);
  assert.match(res.warning ?? "", /still being delivered/);
  await r.cleanup();
});

test("sweep: a continue-pending answer on a deferred round is the engine's to send (onRoundSettled), not the sweep's", async () => {
  const r = await rig({ jobs: [JOB({ status: "done", completionDelivery: "deferred" })] });
  await r.write([stored({ state: "answered", answeredAt: T0, answer: [["a"]], delivery: "continue-pending" })]);
  await r.tq.sweep();
  assert.equal(r.calls.deliver.length, 0);
  await r.cleanup();
});

// ---------------------------------------------------------------------------
// sweep: a question nothing can answer any more is retired (Needs you must not keep it forever)
// ---------------------------------------------------------------------------

test("sweep: an open question whose task no longer exists lapses — gone from the open list, one hint, and answering it refuses with the reason", async () => {
  const r = await rig({ jobs: [] });
  r.sess.gone.add(PARENT);
  await r.write([stored()]);
  assert.equal((await r.tq.listOpen({})).length, 1, "open before the sweep");
  r.state.now = T0 + 5 * MIN;
  await r.tq.sweep();
  const [q] = await r.stored();
  assert.deepEqual([q.state, q.lapsedAt, q.error], ["lapsed", T0 + 5 * MIN, "Its task no longer exists"]);
  assert.deepEqual(await r.tq.listOpen({}), []);
  assert.equal(r.tq.hasOpen("job1"), false);
  assert.equal(r.calls.publish.filter((p) => p.state === "lapsed").length, 1);
  const res = await r.answered(q.id, [["a"]]);
  assert.deepEqual([res.ok, res.error], [false, "Its task no longer exists"]);
  const dis = await r.tq.dismiss(q.id);
  assert.deepEqual([dis.ok, dis.error], [false, "Its task no longer exists"]);
  assert.equal(r.calls.deliver.length, 0, "nothing was sent to a task that is gone");
  assert.deepEqual(r.state.violations, []);
  await r.cleanup();
});

test("sweep: a question whose task still exists — running or finished — stays open, and answering it still continues the task", async () => {
  const r = await rig({ jobs: [JOB({ status: "done", completionDelivery: "delivered" }), JOB({ id: "r2", rootJobId: "r2", childSessionID: "ses_2" }), JOB({ id: "r3b", rootJobId: "r3", attempt: 2 })] });
  await r.write([
    stored({ id: "tq_1111111111111111" }),
    stored({ id: "tq_2222222222222222", rootJobId: "r2", jobId: "r2" }),
    stored({ id: "tq_3333333333333333", rootJobId: "r3", jobId: "r3" }), // the asking round was pruned; a later round of the task remains
  ]);
  r.state.now = T0 + 5 * MIN;
  await r.tq.sweep();
  assert.deepEqual((await r.stored()).map((q) => q.state), ["open", "open", "open"]);
  r.out.deliverResult = { delivery: "continue" };
  const res = await r.answered("tq_1111111111111111", [["a"]]);
  assert.equal(res.ok, true);
  assert.equal(r.calls.deliver[0].root, "job1");
  assert.equal((await r.stored())[0].state, "answered");
  await r.cleanup();
});

test("sweep: nothing lapses for a task being gone when the jobs store can't be read (unknown proves nothing)", async () => {
  const r = await rig({ jobs: [] });
  await r.write([stored()]);
  r.fail.strict = new Error("the jobs store is unreadable");
  r.state.now = T0 + 5 * MIN;
  await r.tq.sweep();
  assert.equal((await r.stored())[0].state, "open");
  await r.cleanup();
});

test("sweep: an open question older than 7 days lapses even though its task exists; one just inside the limit stays", async () => {
  const r = await rig();
  await r.write([
    stored({ id: "tq_1111111111111111", askedAt: T0 }),
    stored({ id: "tq_2222222222222222", askedAt: T0 + 2 * DAY }),
  ]);
  r.state.now = T0 + 7 * DAY + MIN;
  await r.tq.sweep();
  const [old, young] = await r.stored();
  assert.deepEqual([old.state, old.error], ["lapsed", "It was left unanswered for 7 days"]);
  assert.equal(young.state, "open");
  await r.cleanup();
});

test("sweep: a question being answered (delivering) or answered and waiting to be sent is never retired, even with its task gone or very old", async () => {
  const r = await rig({ jobs: [] });
  await r.write([
    stored({ id: "tq_1111111111111111", delivering: { messageID: "msg_a", at: T0 + 7 * DAY }, answer: [["a"]], sent: { messageID: "msg_a", text: "A" } }),
    stored({ id: "tq_2222222222222222", state: "answered", answeredAt: T0, answer: [["a"]], delivery: "continue-pending" }),
    stored({ id: "tq_3333333333333333", state: "answered", answeredAt: T0, delivery: "steer" }),
  ]);
  r.state.now = T0 + 7 * DAY + MIN;
  await r.tq.sweep();
  assert.deepEqual((await r.stored()).map((q) => q.state), ["open", "answered", "answered"]);
  await r.cleanup();
});

test("sweep: a question stored while the sweep was reading the jobs is left for the next pass (its task may be newer than that read)", async () => {
  const r = await rig({ jobs: [] });
  r.sess.gone.add(PARENT);
  await r.write([stored({ id: "tq_1111111111111111" })]);
  r.out.onStrictRead = async () => {
    r.out.onStrictRead = null; // once
    const list = await r.stored();
    await r.write([...list, stored({ id: "tq_2222222222222222", rootJobId: "newer", jobId: "newer" })]);
  };
  await r.tq.sweep();
  assert.deepEqual((await r.stored()).map((q) => q.state), ["lapsed", "open"]);
  await r.tq.sweep();
  assert.deepEqual((await r.stored()).map((q) => q.state), ["lapsed", "lapsed"], "the next pass judges it");
  await r.cleanup();
});

test("store: a lapsed question is kept 7 days from when it lapsed, then dropped", async () => {
  const r = await rig();
  await r.write([
    stored({ id: "tq_1111111111111111", state: "lapsed", askedAt: T0 - 20 * DAY, lapsedAt: T0 - DAY, error: "Its task no longer exists" }),
    stored({ id: "tq_2222222222222222", state: "lapsed", askedAt: T0 - 20 * DAY, lapsedAt: T0 - 8 * DAY, error: "Its task no longer exists" }),
  ]);
  await r.capture(FORM({ id: "frm_n" })); // any write prunes
  const ids = (await r.stored()).map((q) => q.id);
  assert.ok(ids.includes("tq_1111111111111111"));
  assert.ok(!ids.includes("tq_2222222222222222"));
  await r.cleanup();
});

// ---------------------------------------------------------------------------
// the store
// ---------------------------------------------------------------------------

test("store: open questions are never evicted; the others go after 7 days; the cap keeps the newest", async () => {
  const r = await rig();
  const old = T0 - 8 * DAY;
  await r.write([
    stored({ id: "tq_1111111111111111", askedAt: old }), // open, old: kept
    stored({ id: "tq_2222222222222222", state: "answered", delivery: "steer", askedAt: old, answeredAt: old }), // old: goes
    stored({ id: "tq_3333333333333333", state: "dismissed", askedAt: T0 - DAY }), // recent: kept
  ]);
  await r.capture(FORM({ id: "frm_n" })); // any write prunes
  const ids = (await r.stored()).map((q) => q.id);
  assert.ok(ids.includes("tq_1111111111111111"));
  assert.ok(!ids.includes("tq_2222222222222222"));
  assert.ok(ids.includes("tq_3333333333333333"));

  const many = Array.from({ length: 320 }, (_, i) => stored({ id: `tq_${String(i).padStart(16, "0")}`, rootJobId: `r${i}`, state: "dismissed", askedAt: T0 - 1000 + i }));
  many.push(stored({ id: "tq_aaaaaaaaaaaaaaaa", rootJobId: "keep" })); // open
  await r.write(many);
  await r.capture(FORM({ id: "frm_m" }));
  const after = await r.stored();
  assert.ok(after.length <= 300 + 2, `capped (${after.length})`);
  assert.ok(after.some((q) => q.id === "tq_aaaaaaaaaaaaaaaa"), "an open question survives the cap");
  assert.ok(!after.some((q) => q.id === "tq_0000000000000000"), "the oldest finished one went first");
  await r.cleanup();
});

test("store: every mutation reads strictly — an unreadable store is a sentence, never overwritten", async () => {
  const r = await rig();
  const { id } = await r.capture();
  await writeFile(r.file, "{ broken");
  const a = await r.answered(id, [["x"]]);
  assert.equal(a.ok, false);
  assert.match(a.error, /Couldn't read the saved questions/);
  const d = await r.tq.dismiss(id);
  assert.equal(d.ok, false);
  assert.equal(await readFile(r.file, "utf-8"), "{ broken");
  assert.equal(r.calls.deliver.length, 0, "nothing was sent");
  // display reads degrade to empty
  assert.deepEqual(await r.tq.listOpen({}), []);
  await r.cleanup();
});


// ---------------------------------------------------------------------------------------------------------------------
// Non-blocking questions for EVERY session (spec 2026-12-15): chats, agent conversations, subagents
// ---------------------------------------------------------------------------------------------------------------------
const CHAT = "ses_chat";
const CHATFORM = (over = {}) => FORM({ sessionID: CHAT, ...over });
const chatCtx = (over = {}) => ({ kind: "chat", parentSessionID: CHAT, title: "Ronda chat", agentName: "Manta", project: "ronda", ...over });

test("AC-1 chat: a question in a chat is stored `open` and its form answered with the placeholder at once — nothing waits on the user", async () => {
  const r = await rig({ jobs: [] });
  const res = await r.tq.captureSession(CHATFORM(), chatCtx());
  assert.equal(res.captured, true);
  assert.deepEqual(r.calls.reply, [{ requestId: "frm_1", sessionId: CHAT, answers: [[await chatNote(r)]] }]);
  const [q] = await r.stored();
  assert.equal(q.state, "open");
  assert.match(q.id, /^sq_[0-9a-f]{16}$/);
  assert.deepEqual(q.owner, { kind: "chat" });
  assert.equal(q.sessionID, CHAT);
  assert.equal(q.rootJobId, "");
  assert.equal(q.project, "ronda");
  assert.deepEqual(r.state.violations, []);
  await r.cleanup();
});

test("AC-1 chat: the same session asking the same question again while it is open stores nothing new; the model hears the placeholder again", async () => {
  const r = await rig({ jobs: [] });
  await r.tq.captureSession(CHATFORM(), chatCtx());
  const again = await r.tq.captureSession(CHATFORM({ id: "frm_2" }), chatCtx());
  assert.equal(again.captured, true);
  assert.equal((await r.stored()).length, 1);
  assert.deepEqual(r.calls.reply.map((x) => x.requestId), ["frm_1", "frm_2"]);
  await r.cleanup();
});

test("a chat form that is no longer pending when its reply is refused (the user answered it, or its turn ended) stays stored open — never dropped", async () => {
  const r = await rig({ jobs: [] });
  r.fail.reply = new Error("opencode: no pending question frm_1");
  const res = await r.tq.captureSession(CHATFORM(), chatCtx());
  assert.deepEqual(res, { captured: true, id: res.id });
  assert.deepEqual((await r.stored()).map((q) => [q.state, q.pendingReply]), [["open", false]]);
  await r.cleanup();
});

test("FR-5: at most 3 open questions per chat; the 4th is not captured (its form stays pending and Needs you lists it)", async () => {
  const r = await rig({ jobs: [] });
  for (let i = 0; i < QUESTIONS_OPEN_MAX; i++) {
    const f = CHATFORM({ id: `frm_${i}`, fields: [{ ...CHATFORM().fields[0], description: `Question number ${i}?` }] });
    assert.equal((await r.tq.captureSession(f, chatCtx())).captured, true);
  }
  const fourth = await r.tq.captureSession(CHATFORM({ id: "frm_9", fields: [{ ...CHATFORM().fields[0], description: "One more?" }] }), chatCtx());
  assert.deepEqual(fourth, { captured: false, reason: "limit" });
  assert.equal(r.calls.reply.length, 3);
  await r.cleanup();
});

test("AC-2 chat: answered while the chat is idle → ONE user message with the answer text that starts a turn (not a steer); retrying the same answer sends nothing twice", async () => {
  const r = await rig({ jobs: [] });
  const { id } = await r.tq.captureSession(CHATFORM(), chatCtx());
  const [open] = await r.tq.listOpen({ sessionID: CHAT });
  assert.equal(open.id, id);
  const res = await r.answered(id, [["Create @pricing-copy"]]);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(r.sess.sent.length, 1);
  const msg = r.sess.sent[0];
  assert.equal(msg.sessionId, CHAT);
  assert.equal(msg.delivery, undefined, "an idle chat gets an ordinary send, which starts a turn");
  assert.equal(msg.origin, "user");
  assert.match(msg.text, /^Answer from the user to your question "Create @pricing-copy as its own agent\?[^"]*": Create @pricing-copy$/);
  assert.equal(res.question.delivery, "send");
  const retried = await r.answered(id, [["Create @pricing-copy"]]);
  assert.equal(retried.ok, true);
  assert.equal(r.sess.sent.length, 1, "nothing is sent twice");
  assert.deepEqual(r.calls.deliver, [], "a chat's answer never goes through a task");
  await r.cleanup();
});

test("AC-2 chat: answered while the chat's turn is running → the message is a steer into that turn", async () => {
  const r = await rig({ jobs: [] });
  const { id } = await r.tq.captureSession(CHATFORM(), chatCtx());
  r.sess.busy.add(CHAT);
  const res = await r.answered(id, [["Add to @conversion-cro"]]);
  assert.equal(res.ok, true);
  assert.equal(r.sess.sent[0].delivery, "steer");
  assert.equal(res.question.delivery, "steer");
  await r.cleanup();
});

test("AC-2 chat: a send that is refused leaves the question open with the reason, and the user can answer again", async () => {
  const r = await rig({ jobs: [] });
  const { id } = await r.tq.captureSession(CHATFORM(), chatCtx());
  r.sess.failSend = new Error("opencode down");
  const bad = await r.answered(id, [["Create @pricing-copy"]]);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /opencode down/);
  assert.equal((await r.stored())[0].state, "open");
  r.sess.failSend = null;
  assert.equal((await r.answered(id, [["Create @pricing-copy"]])).ok, true);
  assert.equal(r.sess.sent.length, 1);
  await r.cleanup();
});

test("FR-3: a handed-off chat's question shows in its live successor, and the card is listed for either", async () => {
  const r = await rig({ jobs: [] });
  await r.tq.captureSession(CHATFORM(), chatCtx());
  r.sess.liveEnd.set(CHAT, "ses_successor");
  assert.equal((await r.tq.listOpen({ sessionID: "ses_successor" })).length, 1);
  assert.equal((await r.tq.listOpen({ sessionID: CHAT })).length, 0);
  assert.equal((await r.tq.listOpen({})).length, 1);
  await r.cleanup();
});

test("a card asked before two handoffs is listed, hinted, answered and dismissed at the conversation's live end", async () => {
  const r = await rig({ jobs: [] });
  r.sess.liveEnd.set(CHAT, "ses_third");
  const first = await r.tq.captureSession(CHATFORM(), chatCtx());
  await new Promise((done) => setImmediate(done));
  assert.equal((await r.tq.listOpen({ sessionID: "ses_third" })).length, 1);
  // the successor's mounted chat only refetches on a hint that names it
  assert.ok(r.calls.publish.some((p) => p.id === first.id && p.parentSessionID === "ses_third" && p.state === "open"));
  assert.equal((await r.answered(first.id, [["Create @pricing-copy"]])).ok, true);
  await new Promise((done) => setImmediate(done));
  assert.equal(r.sess.sent.at(-1).sessionId, CHAT); // admission follows the chain to the live end
  assert.ok(r.calls.publish.some((p) => p.id === first.id && p.parentSessionID === "ses_third" && p.state === "answered"));
  const second = await r.tq.captureSession(CHATFORM({ id: "frm_2" }), chatCtx());
  assert.equal((await r.tq.dismiss(second.id)).ok, true);
  await new Promise((done) => setImmediate(done));
  assert.match(r.sess.sent.at(-1).text, /The user dismissed your question/);
  assert.ok(r.calls.publish.some((p) => p.id === second.id && p.parentSessionID === "ses_third" && p.state === "dismissed"));
  await r.cleanup();
});

test("a dismissal reaches a chat as a message (a running turn: steered; idle: an ordinary message)", async () => {
  const r = await rig({ jobs: [] });
  const { id } = await r.tq.captureSession(CHATFORM(), chatCtx());
  const res = await r.tq.dismiss(id);
  assert.equal(res.ok, true);
  assert.equal(r.sess.sent.length, 1);
  assert.match(r.sess.sent[0].text, /The user dismissed your question/);
  await r.cleanup();
});

test("a chat's question lapses when its conversation is gone, and after 7 days; one that still exists is kept", async () => {
  const r = await rig({ jobs: [] });
  const a = (await r.tq.captureSession(CHATFORM(), chatCtx())).id;
  const b = (await r.tq.captureSession(FORM({ id: "frm_b", sessionID: "ses_other" }), chatCtx({ parentSessionID: "ses_other" }))).id;
  r.sess.gone.add("ses_other");
  r.state.now += 2 * MIN;
  await r.tq.sweep();
  const byId = Object.fromEntries((await r.stored()).map((q) => [q.id, q]));
  assert.equal(byId[a].state, "open");
  assert.equal(byId[b].state, "lapsed");
  assert.match(byId[b].error, /conversation no longer exists/);
  r.state.now += 8 * DAY;
  await r.tq.sweep();
  assert.equal((await r.stored()).find((q) => q.id === a).state, "lapsed");
  await r.cleanup();
});

test("AC-6 subagent: it is running → the answer is steered into the CHILD", async () => {
  const r = await rig({ jobs: [] });
  const ctx = chatCtx({ kind: "subagent", subagent: { title: "Check the roster", parentSessionID: CHAT } });
  const { id } = await r.tq.captureSession(FORM({ sessionID: "ses_kid" }), ctx);
  r.sess.busy.add("ses_kid");
  assert.equal((await r.answered(id, [["Create @pricing-copy"]])).ok, true);
  assert.equal(r.sess.sent.length, 1);
  assert.equal(r.sess.sent[0].sessionId, "ses_kid");
  assert.equal(r.sess.sent[0].delivery, "steer");
  await r.cleanup();
});

test("AC-6 subagent: it ended before the answer → its PARENT gets exactly one message in the pinned wording", async () => {
  const r = await rig({ jobs: [] });
  const ctx = chatCtx({ kind: "subagent", subagent: { title: "Check the roster", parentSessionID: CHAT } });
  const { id } = await r.tq.captureSession(FORM({ sessionID: "ses_kid" }), ctx);
  const res = await r.answered(id, [["Create @pricing-copy"]]);
  assert.equal(res.ok, true);
  assert.equal(r.sess.sent.length, 1);
  assert.equal(r.sess.sent[0].sessionId, CHAT);
  assert.equal(r.sess.sent[0].text, "Your subagent “Check the roster” asked: “Create @pricing-copy as its own agent? I recommend adding it to @conversion-cro.”. The user answered: “Create @pricing-copy”.");
  await r.answered(id, [["Create @pricing-copy"]]);
  assert.equal(r.sess.sent.length, 1, "exactly one");
  await r.cleanup();
});

test("a job's own questions keep their delivery through the task and carry owner job; tq_ ids written before stay answerable", async () => {
  const r = await rig();
  const { id } = await r.capture();
  const [q] = await r.stored();
  assert.deepEqual(q.owner, { kind: "job", jobId: "job1" });
  assert.match(id, /^sq_/);
  const old = { ...q, id: "tq_0123456789abcdef" };
  delete old.owner;
  await r.write([old]);
  assert.equal((await r.answered(old.id, [["Create @pricing-copy"]])).ok, true);
  assert.equal(r.calls.deliver.length, 1, "no owner = a task's question");
  await r.cleanup();
});

// ---- settled by Manta (spec 2026-12-15 §5.5) ----
test("settle: the asker gets the pinned `settled` message instead of an answer; the question is `settled`, listed nowhere, and answering it says Manta already settled it", async () => {
  const r = await rig({ jobs: [] });
  const { id } = await r.tq.captureSession(CHATFORM(), chatCtx());
  const res = await r.tq.settle(id, { option: "Yes, close all three", kind: "close-item", level: "tracker", why: "the work shipped" });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(r.sess.sent.length, 1);
  assert.equal(r.sess.sent[0].origin, "settled", "Manta's words, never recorded as the user's own (a lead turn answering it has the lead's tracker rights)");
  assert.equal(r.sess.sent[0].text, "Your settings let you do this without asking (close-item: tracker bookkeeping, always allowed). Go with “Yes, close all three”, then tell the user in one line.");
  const [q] = await r.stored();
  assert.equal(q.state, "settled");
  assert.deepEqual({ ...q.settled, at: 0 }, { by: "manta", choice: "Yes, close all three", kind: "close-item", level: "tracker", why: "the work shipped", at: 0 });
  assert.equal((await r.tq.listOpen({})).length, 0);
  const late = await r.answered(id, [["x"]]);
  assert.equal(late.ok, false);
  assert.equal(late.error, "Manta already settled it: the work shipped");
  await r.cleanup();
});

test("settle: a refused delivery leaves the question open for the user", async () => {
  const r = await rig({ jobs: [] });
  const { id } = await r.tq.captureSession(CHATFORM(), chatCtx());
  r.sess.failSend = new Error("down");
  assert.equal((await r.tq.settle(id, { option: "Yes", kind: "merge", level: "auto", why: "x" })).ok, false);
  assert.equal((await r.stored())[0].state, "open");
  assert.equal((await r.tq.listOpen({})).length, 1);
  await r.cleanup();
});

test("afterCapture runs once, after the reply, with the stored question (the settle check hangs here)", async () => {
  const r = await rig({ jobs: [] });
  const seen = [];
  const { createTaskQuestions: make } = await import("./taskQuestions.mjs");
  const tq = make({ root: r.root, now: () => r.state.now, delegate: { rootJobOf: (j) => j.id, loadRecords: async () => [] }, oc: { replyQuestion: async (a) => seen.push(["reply", a.requestId]) }, sessions: null, afterCapture: (q) => seen.push(["after", q.id, q.state]) });
  const { id } = await tq.captureSession(CHATFORM(), chatCtx());
  assert.deepEqual(seen, [["reply", "frm_1"], ["after", id, "open"]]);
  await r.cleanup();
});


// ---------------------------------------------------------------------------------------------------------------------
// Durable questions (spec 2026-12-17-unattended-work-reliability §4.D): the reply is retried, a question outlives its turn
// ---------------------------------------------------------------------------------------------------------------------
const HANGUP = () => new Error("socket hang up");
// a chat's question whose first reply died ("socket hang up"): stored, the form still pending in opencode, the reply's retries armed
async function hungUpCapture(r, { timersFail = true } = {}) {
  r.pendingForms.add({ id: "frm_1", sessionID: CHAT });
  r.fail.reply = HANGUP();
  const res = await r.tq.captureSession(CHATFORM(), chatCtx());
  if (timersFail) while (r.timers.length) await r.fire(); // every timed retry fails
  return res;
}

test("AC-D1: a reply that fails twice ('socket hang up') never takes the blocking path — the question is stored open at once, the reply is retried at 2 s then 5 s, and the turn goes on", async () => {
  const r = await rig({ jobs: [] });
  r.pendingForms.add({ id: "frm_1", sessionID: CHAT });
  let calls = 0;
  r.fail.replyFn = () => (++calls <= 2 ? HANGUP() : null); // the first 2 calls fail
  const res = await r.tq.captureSession(CHATFORM(), chatCtx());
  assert.equal(res.captured, true, "captured: the caller does NOT fall back to leaving the form pending");
  let [q] = await r.stored();
  assert.equal(q.state, "open", "stored open in Needs you");
  assert.equal(q.pendingReply, true, "…and still owed its reply");
  assert.deepEqual((await r.tq.listOpen({ sessionID: CHAT })).map((x) => x.id), [res.id], "Needs you lists it while the reply is retried");
  assert.deepEqual(r.after, [], "the settle check waits for the reply");
  assert.deepEqual(r.timers.map((t) => t.ms), [REPLY_RETRY_MS[0]], "the first retry is armed");
  assert.equal(await r.fire(), 2_000);
  assert.deepEqual(r.timers.map((t) => t.ms), [5_000], "the second retry follows, 5 s later");
  await r.fire();
  [q] = await r.stored();
  assert.equal(q.pendingReply, false, "the third call went through: the reply is recorded");
  assert.equal(q.state, "open");
  assert.equal(r.calls.reply.length, 3);
  assert.deepEqual(r.calls.reply.at(-1), { requestId: "frm_1", sessionId: CHAT, answers: [[await chatNote(r)]] });
  assert.deepEqual(r.lines.info, ["[supervise] question-reply-retry form=frm_1 try=1", "[supervise] question-reply-retry form=frm_1 try=2"], "exactly 2 retry lines");
  assert.deepEqual(r.after, [res.id], "the settle check ran once the reply went through");
  assert.deepEqual(r.timers, [], "no more retries");
  assert.deepEqual(r.state.violations, []);
  await r.cleanup();
});

test("D1: opencode unable to say whether the form is pending (its own read fails too) is a hiccup, never a reason to drop the question", async () => {
  const r = await rig({ jobs: [] });
  r.fail.reply = HANGUP();
  r.fail.list = HANGUP();
  assert.equal((await r.tq.captureSession(CHATFORM(), chatCtx())).captured, true);
  assert.equal((await r.stored()).length, 1);
  assert.equal(r.timers.length, 1);
  await r.cleanup();
});

test("D1: a retry that finds the form settled (its turn ended, or the first reply had gone through) stops retrying and leaves the question open — a question outlives its turn", async () => {
  const r = await rig({ jobs: [] });
  const res = await hungUpCapture(r, { timersFail: false });
  r.pendingForms.clear(); // the turn died: opencode cancelled the form
  r.fail.reply = new Error("opencode replyQuestion 409: FormAlreadySettledError");
  await r.fire();
  const [q] = await r.stored();
  assert.deepEqual([q.id, q.state, q.pendingReply, q.error], [res.id, "open", false, null]);
  assert.deepEqual(r.timers, [], "nothing more to retry");
  assert.equal((await r.tq.listOpen({ sessionID: CHAT })).length, 1, "still in Needs you");
  await r.cleanup();
});

test("AC-D3: a captured question whose turn died before its reply went through stays open in Needs you, and answering it delivers the answer to the chat", async () => {
  const r = await rig({ jobs: [] });
  const { id } = await hungUpCapture(r, { timersFail: false });
  r.pendingForms.clear();
  r.fail.reply = new Error("opencode replyQuestion 409: FormAlreadySettledError");
  await r.fire(); // the form is aborted with its turn
  assert.deepEqual((await r.tq.listOpen({ sessionID: CHAT })).map((x) => [x.id, x.state]), [[id, "open"]]);
  const res = await r.answered(id, [["Add to @conversion-cro"]]);
  assert.equal(res.ok, true);
  assert.equal(r.sess.sent.length, 1, "one message into the chat");
  assert.equal(r.sess.sent[0].sessionId, CHAT);
  assert.match(r.sess.sent[0].text, /Add to @conversion-cro/);
  assert.equal(res.question.state, "answered");
  await r.cleanup();
});

test("D1: after the timed retries the sweep goes on retrying, and the question is still waiting meanwhile", async () => {
  const r = await rig({ jobs: [] });
  await hungUpCapture(r);
  assert.equal(r.lines.info.length, REPLY_RETRY_MS.length);
  r.state.now = T0 + 2 * MIN;
  await r.tq.sweep();
  assert.equal(r.lines.info.length, REPLY_RETRY_MS.length + 1, "the sweep retried");
  assert.equal((await r.stored())[0].state, "open", "…and the question is still waiting");
  r.fail.reply = null;
  r.state.now = T0 + 3 * MIN;
  await r.tq.sweep();
  assert.equal((await r.stored())[0].pendingReply, false, "the sweep's retry went through");
  await r.cleanup();
});

test("D1: 15 minutes without a reply gives the record up as failed; Needs you then lists the pending form itself (the old path, as a backstop)", async () => {
  const r = await rig({ jobs: [] });
  await hungUpCapture(r);
  r.state.now = T0 + 14 * MIN;
  await r.tq.sweep();
  assert.equal((await r.stored())[0].state, "open", "still inside the 15 minutes");
  r.state.now = T0 + 16 * MIN;
  await r.tq.sweep();
  const [g] = await r.stored();
  assert.deepEqual([g.state, g.error], ["failed", "The box couldn't answer the question's form for 15 minutes"]);
  assert.deepEqual(await r.tq.listOpen({ sessionID: CHAT }), []);
  await r.cleanup();
});

test("D1: a restart loses the timers, not the question: the sweep sends the reply that was owed", async () => {
  const r = await rig({ jobs: [] });
  await hungUpCapture(r, { timersFail: false });
  r.timers.length = 0; // (the process restarted: its timers are gone)
  r.fail.reply = null;
  const again = createTaskQuestions({ root: r.root, now: () => r.state.now, publish: () => {}, delegate: { rootJobOf: (j) => j.id, loadRecords: async () => [], loadRecordsStrict: async () => [] }, oc: { replyQuestion: async (a) => r.calls.reply.push(a), listQuestions: async () => [{ id: "frm_1", sessionID: CHAT }] }, sessions: r.sess && { isBusy: async () => false, send: async () => {}, exists: async () => true }, schedule: () => {}, log: { info: () => {}, warn: () => {} } });
  r.state.now = T0 + 2 * MIN;
  await again.sweep();
  assert.equal((await r.stored())[0].pendingReply, false);
  assert.equal(r.calls.reply.length, 2);
  await r.cleanup();
});

test("D3: a question the box could not capture and whose turn then died is kept from its form: stored open without any reply, even past the 3-open limit", async () => {
  const r = await rig({ jobs: [] });
  for (let i = 0; i < QUESTIONS_OPEN_MAX; i++) await r.tq.captureSession(CHATFORM({ id: `frm_${i}`, fields: [{ ...FORM().fields[0], description: `Question number ${i}?` }] }), chatCtx());
  const before = r.calls.reply.length;
  const dead = CHATFORM({ id: "frm_dead", fields: [{ ...FORM().fields[0], description: "Which database should we use?", custom: false }] });
  assert.deepEqual(await r.tq.captureSession(dead, chatCtx()), { captured: false, reason: "free-text" }, "(the live capture refused it)");
  const res = await r.tq.keepAborted(dead, chatCtx());
  assert.equal(res.captured, true);
  assert.equal(r.calls.reply.length, before, "its form is gone: nothing is replied to");
  const kept = (await r.tq.listOpen({ sessionID: CHAT })).find((q) => q.id === res.id);
  assert.equal(kept.state, "open");
  assert.equal(kept.questions[0].question, "Which database should we use?");
  assert.equal(r.timers.length, 0);
  const answered = await r.answered(res.id, [["Add to @conversion-cro"]]);
  assert.equal(answered.ok, true);
  assert.equal(r.sess.sent.at(-1).sessionId, CHAT, "the answer reaches the chat");
  await r.cleanup();
});

test("D2 support: hasForm tells a form that already has a stored question (in any state) from one that has none; pendingReplyFormIds lists the forms still owed a reply", async () => {
  const r = await rig({ jobs: [] });
  await hungUpCapture(r, { timersFail: false });
  assert.equal(await r.tq.hasForm("frm_1"), true);
  assert.equal(await r.tq.hasForm("frm_other"), false);
  assert.deepEqual(await r.tq.pendingReplyFormIds(), ["frm_1"]);
  await r.cleanup();
});

// the first reply "fails" but the form is already gone (spec 2026-12-17 §4.D1: only a store that can't be written may fall back)
async function goneAtCapture(error, { listFails = false } = {}) {
  const r = await rig({ jobs: [] });
  r.fail.reply = error;
  if (listFails) r.fail.list = HANGUP(); // (opencode can't be asked either: the error text alone says the form is settled)
  const res = await r.tq.captureSession(CHATFORM(), chatCtx());
  return { r, res };
}

test("D1 (a): the reply went through but the connection dropped before the response — the form is gone, and the question stays open, settle check run, nothing retried", async () => {
  const { r, res } = await goneAtCapture(HANGUP()); // (no pending form: the placeholder had been taken)
  assert.deepEqual(res, { captured: true, id: res.id });
  const [q] = await r.stored();
  assert.deepEqual([q.state, q.pendingReply], ["open", false]);
  assert.deepEqual(r.after, [res.id], "finished like any capture");
  assert.deepEqual(r.timers, []);
  assert.equal((await r.tq.listOpen({ sessionID: CHAT })).length, 1, "in Needs you");
  await r.cleanup();
});

test("D1 (b): the turn was aborted mid-capture (opencode answers FormAlreadySettled) — the question stays open and its answer reaches the chat", async () => {
  const { r, res } = await goneAtCapture(new Error("opencode replyQuestion 409: FormAlreadySettledError"), { listFails: true });
  assert.deepEqual(res, { captured: true, id: res.id });
  assert.deepEqual((await r.stored()).map((q) => [q.state, q.pendingReply]), [["open", false]]);
  const answered = await r.answered(res.id, [["Add to @conversion-cro"]]);
  assert.equal(answered.ok, true);
  assert.equal(r.sess.sent.at(-1).sessionId, CHAT);
  await r.cleanup();
});

test("D1: the same question asked again while open, whose second form is already gone, is not a second card and is not dropped", async () => {
  const r = await rig({ jobs: [] });
  await r.tq.captureSession(CHATFORM(), chatCtx());
  r.fail.reply = HANGUP();
  const again = await r.tq.captureSession(CHATFORM({ id: "frm_2" }), chatCtx());
  assert.equal(again.captured, true);
  assert.equal((await r.stored()).length, 1);
  await r.cleanup();
});

// ---------------------------------------------------------------------------------------------------------------------
// Send responsiveness, step 1 (spec 2026-12-17-send-responsiveness §4.2): the box answers once the claim is written and delivers afterwards
// ---------------------------------------------------------------------------------------------------------------------
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
/** the next delivery is held open until `release()`; `started()` tells it has begun */
function holdDelivery(r, result = { delivery: "steer" }) {
  let release = () => {};
  const gate = new Promise((res) => (release = res));
  let begun = false;
  r.out.deliverResult = async () => {
    begun = true;
    await gate;
    return typeof result === "function" ? result() : result;
  };
  return { release, started: () => begun };
}
/** `answer`'s own return, or "timeout" when it hasn't come back within `ms` (the old code answered only after the delivery) */
const ackOf = (r, id, a, ms = 400) => Promise.race([r.tq.answer(id, a), sleep(ms).then(() => "timeout")]);

test("A2 answer: the box responds as soon as the claim is stored, while the delivery is still out; the claim is durable and the card is hidden from the list", async () => {
  const r = await rig();
  const { id } = await r.capture();
  const held = holdDelivery(r);
  r.calls.publish.length = 0;
  const ack = await ackOf(r, id, [["Add to @conversion-cro"]]);
  try {
    assert.notEqual(ack, "timeout", "the response waited for the delivery");
    assert.equal(ack.ok, true);
    assert.equal(ack.sending, true);
    assert.match(ack.question.delivering.messageID, /^msg_/);
    // durable: the intent is in the store before anything is sent
    const [q] = await r.stored();
    assert.equal(q.state, "open");
    assert.deepEqual(q.answer, [["Add to @conversion-cro"]]);
    assert.equal(q.delivering.messageID, ack.question.delivering.messageID);
    assert.equal(q.sent.messageID, q.delivering.messageID);
    assert.deepEqual(await r.tq.listOpen({}), [], "a question whose answer is being sent is not on the user's list");
    assert.deepEqual(r.calls.publish.map((p) => p.state), ["open"], "other windows are told at once");
  } finally {
    held.release();
    await r.tq.idle();
  }
  // after the response: delivered once, recorded, hinted, milestone
  assert.equal(r.calls.deliver.length, 1);
  assert.equal(r.calls.deliver[0].messageID, ack.question.delivering.messageID);
  const [done] = await r.stored();
  assert.deepEqual([done.state, done.delivery, done.delivering, done.error], ["answered", "steer", null, null]);
  assert.deepEqual(r.calls.publish.map((p) => p.state), ["open", "answered"]);
  assert.deepEqual(r.calls.milestone.at(-1), { id: "job1", text: "You answered: Add to @conversion-cro" });
  assert.deepEqual(r.state.violations, []);
  await r.cleanup();
});

test("A2 answer: the delivery is not started before the response is out (it is deferred to after it)", async () => {
  const r = await rig();
  const { id } = await r.capture();
  const queued = [];
  const tq = createTaskQuestions({ root: r.root, now: () => r.state.now, publish: () => {}, delegate: { rootJobOf: (j) => j.id, loadRecords: async () => [], loadRecordsStrict: async () => [], deliverToTask: async (...a) => (r.calls.deliver.push(a), { delivery: "steer" }) }, oc: {}, defer: (fn) => queued.push(fn), schedule: () => {}, log: { info() {}, warn() {} } });
  const ack = await tq.answer(id, [["x"]]);
  assert.equal(ack.ok, true);
  assert.equal(r.calls.deliver.length, 0, "nothing was sent while the response was being made");
  queued.shift()();
  assert.equal((await ack.done).ok, true);
  assert.equal(r.calls.deliver.length, 1);
  await r.cleanup();
});

test("A8 answer: a delivery that fails after the response is not lost — the question is open again with the reason, listed, and the other windows are told", async () => {
  const r = await rig();
  const { id } = await r.capture();
  r.out.deliverResult = { error: "This task is paused; resume it first, then answer." };
  r.calls.publish.length = 0;
  const ack = await r.tq.answer(id, [["x"]]);
  assert.equal(ack.ok, true, "the box took it in");
  const outcome = await ack.done;
  assert.deepEqual([outcome.ok, outcome.error], [false, "This task is paused; resume it first, then answer."]);
  const [q] = await r.stored();
  assert.deepEqual([q.state, q.delivering, q.answer, q.error], ["open", null, null, "This task is paused; resume it first, then answer."]);
  assert.deepEqual((await r.tq.listOpen({})).map((x) => [x.id, x.error]), [[id, "This task is paused; resume it first, then answer."]]);
  assert.deepEqual(r.calls.publish.map((p) => p.state), ["open", "open"], "once at the claim, once at the failure");
  // and it can be answered again: Submit again
  r.out.deliverResult = { delivery: "steer" };
  assert.equal((await r.answered(id, [["x"]])).ok, true);
  assert.equal((await r.stored())[0].state, "answered");
  await r.cleanup();
});

test("A7 answer: the same answer pressed again while it is being sent, or after, is `unchanged` and delivered once; a different one is refused", async () => {
  const r = await rig();
  const { id } = await r.capture();
  const held = holdDelivery(r);
  const first = await r.tq.answer(id, [["x"]]);
  await sleep(20);
  assert.equal(held.started(), true);
  const same = await r.tq.answer(id, [["x"]]);
  assert.deepEqual([same.ok, same.sending], [true, undefined], "the second press is acknowledged, never an error");
  const other = await r.tq.answer(id, [["y"]]);
  assert.deepEqual([other.ok, other.error], [false, "Already sending your answer"]);
  held.release();
  await first.done;
  const after = await r.tq.answer(id, [["x"]]);
  assert.equal(after.ok, true);
  assert.equal(r.calls.deliver.length, 1, "delivered exactly once");
  assert.equal((await r.stored())[0].state, "answered");
  await r.cleanup();
});

test("A8 sweep: a claim whose delivery this process is still running is not judged lost, even past the grace; one a restart cut short is open again WITH a reason", async () => {
  const r = await rig();
  const { id } = await r.capture();
  const held = holdDelivery(r);
  const ack = await r.tq.answer(id, [["x"]]);
  await sleep(20);
  r.state.now = T0 + 5 * MIN; // far past the 90 s grace
  await r.tq.sweep();
  assert.equal((await r.stored())[0].delivering?.messageID, ack.question.delivering.messageID, "left to the delivery that is still running");
  held.release();
  assert.equal((await ack.done).ok, true);
  assert.equal((await r.stored())[0].state, "answered");
  await r.cleanup();

  // a restart: the claim is in the store, no delivery is running, the asker never got the message
  const lost = await rig();
  await lost.write([stored({ delivering: { messageID: "msg_cut", at: T0 }, answer: [["x"]], sent: { messageID: "msg_cut", text: "x" } })]);
  lost.state.now = T0 + 5 * MIN;
  await lost.tq.sweep();
  const [q] = await lost.stored();
  assert.deepEqual([q.state, q.delivering, q.answer], ["open", null, null]);
  assert.equal(q.error, "Your answer wasn't delivered; submit it again", "the user sees why the question is back");
  assert.deepEqual((await lost.tq.listOpen({})).map((x) => x.id), [q.id]);
  await lost.cleanup();

  // a delivery still running here after 10 minutes is cut off the same way: the reason must not claim a restart that never happened
  const hung = await rig();
  const hungHeld = holdDelivery(hung);
  const hungAck = await hung.tq.answer((await hung.capture()).id, [["x"]]);
  await sleep(20);
  hung.state.now = T0 + 11 * MIN;
  await hung.tq.sweep();
  const [h] = await hung.stored();
  assert.equal(h.state, "open");
  assert.doesNotMatch(h.error, /restart/i, "no box restart is claimed for a cut-off delivery");
  assert.equal(h.error, "Your answer wasn't delivered; submit it again");
  hungHeld.release();
  await hungAck.done;
  await hung.cleanup();

  // a restart after the message did reach the asker: answered, no error
  const reached = await rig();
  await reached.write([stored({ delivering: { messageID: "msg_cut", at: T0 }, answer: [["x"]], sent: { messageID: "msg_cut", text: "x" } })]);
  reached.messages.add(`${CHILD}/msg_cut`);
  reached.state.now = T0 + 5 * MIN;
  await reached.tq.sweep();
  assert.deepEqual((await reached.stored()).map((x) => [x.state, x.delivery, x.error]), [["answered", "steer", null]]);
  await reached.cleanup();
});

// ---- the context text of a question (work modes W5b, spec §5.2, A5.1): one due row when a question is stored open, settled when it leaves the user's list ----
test("A5.1 a stored task question and a stored chat question each raise exactly one due context row; the same question asked again raises none; it is settled when answered, dismissed, settled by Manta or lapsed", async (t) => {
  const fx = openFixture({ now: () => T0 });
  t.after(() => fx.close());
  const itemId = fx.addItem({ project: "manta" });
  fx.linkJob(itemId, "job1");
  fx.handle.run("INSERT INTO item_run (job_id,item_id,project_slug,kind,how,title,status,created_at) VALUES (?,?,?,?,?,?,?,?)", "job1", itemId, "manta", "task", "named", "pricing copy", "running", T0);
  const r = await rig({ context: createQuestionContext({ handle: fx.handle, now: () => T0, warn: () => {} }) });
  t.after(() => r.cleanup());
  const rows = () => fx.handle.all("SELECT key, kind, state, item_id, settled_at FROM context_text ORDER BY key").map((x) => ({ ...x, settled: x.settled_at != null, settled_at: undefined }));
  const task = await r.capture(FORM());
  assert.equal(fx.handle.get("SELECT next_at FROM context_text").next_at, T0 + 10 * MIN, "first due 10 minutes after it was asked");
  assert.deepEqual(rows(), [{ key: `q:task:${task.id}`, kind: "question", state: "due", item_id: itemId, settled: false, settled_at: undefined }], "a task's question: one row, on the item its run belongs to");
  await r.capture(FORM()); // the same question again while it is open: no second card, no second row
  assert.equal(rows().length, 1);
  const chat = await r.tq.captureSession(CHATFORM(), chatCtx());
  assert.deepEqual(rows().map((x) => [x.key, x.item_id]), [[`q:chat:${chat.id}`, null], [`q:task:${task.id}`, itemId]].sort(), "a chat's question: its own key, no item");
  // answered (task), dismissed (chat): each leaves the list and its row is settled
  await r.answered(task.id, [["a"]]);
  assert.deepEqual(rows().map((x) => [x.key.slice(0, 7), x.settled]), [["q:chat:", false], ["q:task:", true]]);
  await r.tq.dismiss(chat.id);
  assert.deepEqual(rows().map((x) => x.settled), [true, true]);
});

test("a question Manta settled and one that lapsed are settled too; one whose answer failed to send stays unsettled (it is the user's again)", async (t) => {
  const fx = openFixture({ now: () => T0 });
  t.after(() => fx.close());
  const r = await rig({ context: createQuestionContext({ handle: fx.handle, now: () => T0, warn: () => {} }) });
  t.after(() => r.cleanup());
  const settledOf = (id) => fx.handle.get("SELECT settled_at FROM context_text WHERE key=?", `q:task:${id}`).settled_at != null;
  const sent = await r.capture(FORMN(1));
  r.out.deliverResult = () => { throw new Error("the task is gone"); };
  await r.answered(sent.id, [["a"]]);
  assert.equal(settledOf(sent.id), false, "the answer wasn't delivered: the question is open again");
  r.out.deliverResult = { delivery: "steer" };
  const manta = await r.capture(FORMN(2));
  await r.tq.settle(manta.id, { option: "Add to @conversion-cro", kind: "edit_code", level: "auto", why: "allowed" });
  assert.equal(settledOf(manta.id), true, "settled by Manta");
});

test("a context that can't be queued never fails the question: it is stored, and the failure is said", async (t) => {
  const warnings = [];
  const r = await rig({ context: createQuestionContext({ handle: { run: () => { throw new Error("store is locked"); }, get: () => null }, warn: (m) => warnings.push(m) }) });
  t.after(() => r.cleanup());
  const q = await r.capture(FORM());
  assert.equal(q.captured, true);
  assert.equal((await r.stored()).length, 1);
  assert.match(warnings.join("\n"), /couldn't queue the context of sq_.*store is locked/);
});

// ---------------------------------------------------------------------------------------------------------------------
// A card the box itself puts up (the merge card, fix design 2026-12-22 brief 3): the same card, but its answer goes to the
// part of the box that asked, never into the chat as a message, and Manta never settles it.
// ---------------------------------------------------------------------------------------------------------------------
const BOXCARD = () => ({ sessionID: CHAT, project: "ronda", question: "Merge pull request #7?", options: [{ label: "Merge", description: "now" }, { label: "Don't merge", description: "" }], box: { kind: "merge", key: "k#7" } });

test("a box card is the chat's open question; the answer and a dismissal go to the box, not into the chat; it is never settled", async () => {
  const r = await rig({ jobs: [] });
  const got = [];
  r.tq.onBoxAnswer("merge", async (q, reply) => (got.push({ box: q.box, id: q.id, ...reply }), { failed: false, delivery: "box" }));
  const raised = await r.tq.raise(BOXCARD());
  assert.equal(raised.ok, true);
  const [open] = await r.tq.listOpen({ sessionID: CHAT });
  assert.equal(open.id, raised.id);
  assert.deepEqual(open.owner, { kind: "chat" });
  assert.equal(open.box, undefined, "box bookkeeping does not leave the box");
  assert.equal(open.questions[0].question, "Merge pull request #7?");
  assert.equal(open.questions[0].multiple, false);
  assert.deepEqual(r.after, [], "no settle check");
  assert.equal((await r.tq.settle(raised.id, { option: "Merge", kind: "merge", level: "auto", why: "" })).ok, false);

  assert.equal((await r.answered(raised.id, [["Merge"]])).ok, true);
  assert.deepEqual(got, [{ box: { kind: "merge", key: "k#7" }, id: raised.id, answer: [["Merge"]] }]);
  assert.equal(r.sess.sent.length, 0);

  const second = await r.tq.raise(BOXCARD());
  await r.tq.dismiss(second.id);
  assert.deepEqual(got[1], { box: { kind: "merge", key: "k#7" }, id: second.id, dismissed: true });
  assert.equal(r.sess.sent.length, 0);
  await r.cleanup();
});

test("a box card that can't be handled stays with the user with the reason; a withdrawn one leaves the list", async () => {
  const r = await rig({ jobs: [] });
  r.tq.onBoxAnswer("merge", async () => ({ failed: true, error: "That merge is no longer waiting for your answer." }));
  const raised = await r.tq.raise(BOXCARD());
  const res = await r.answered(raised.id, [["Merge"]]);
  assert.equal(res.ok, false);
  assert.match(res.error, /no longer waiting/);
  assert.equal((await r.tq.listOpen({ sessionID: CHAT })).length, 1);
  await r.tq.withdraw(raised.id, "A newer commit was asked for.");
  assert.deepEqual(await r.tq.listOpen({ sessionID: CHAT }), []);
  await r.cleanup();
});

// ---------------------------------------------------------------------------------------------------------------------------
// iPhone app C2: what answering would do, and a spoken answer
// ---------------------------------------------------------------------------------------------------------------------------
const BALANCED = effectivePolicy({ mode: "balanced" });
const AUTONOMOUS = effectivePolicy({ mode: "autonomous" });
const only = async (r) => (await r.tq.listOpen())[0];

test("C2: a captured question needs a tap until the settle check names what it would do; the settings are read again at every read", async (t) => {
  let policy = BALANCED;
  const r = await rig({ policy: async () => policy });
  t.after(r.cleanup);
  const { id } = await r.capture();
  assert.deepEqual((await only(r)).act, { kind: null, confirm: true });
  await r.tq.noteKind(id, "deploy");
  assert.deepEqual((await only(r)).act, { kind: "deploy", confirm: true });
  policy = AUTONOMOUS;
  assert.deepEqual((await only(r)).act, { kind: "deploy", confirm: false });
  assert.equal("actKind" in (await only(r)), false, "the stored field doesn't leave the box");
});

test("C2: settings that can't be read mean a tap, whatever the kind", async (t) => {
  const r = await rig({ policy: async () => { throw new Error("EACCES"); } });
  t.after(r.cleanup);
  const { id } = await r.capture();
  await r.tq.noteKind(id, "wait");
  assert.deepEqual((await only(r)).act, { kind: "wait", confirm: true });
  const res = await r.tq.answer(id, [["a"]], { via: "voice" });
  assert.equal(res.code, "CONFIRM_REQUIRED");
});

test("C2: a spoken, unconfirmed answer that needs a tap is refused and changes nothing; tapped, typed or confirmed it goes through", async (t) => {
  const r = await rig({ policy: async () => BALANCED });
  t.after(r.cleanup);
  const { id } = await r.capture();
  await r.tq.noteKind(id, "deploy");
  const before = await readFile(r.file, "utf-8");
  const published = r.calls.publish.length;
  const res = await r.tq.answer(id, [["Create @pricing-copy"]], { via: "voice" });
  assert.deepEqual([res.ok, res.code, typeof res.error], [false, "CONFIRM_REQUIRED", "string"]);
  await r.tq.idle();
  assert.equal(await readFile(r.file, "utf-8"), before, "not one byte of the store moved");
  assert.equal(r.calls.deliver.length, 0, "no action ran");
  assert.equal(r.calls.publish.length, published);
  assert.equal((await only(r)).state, "open");
  assert.equal((await r.answered(id, [["Create @pricing-copy"]])).ok, true, "no via: as today");

  const again = await rig({ policy: async () => BALANCED });
  t.after(again.cleanup);
  const second = await again.capture();
  assert.equal((await again.tq.answer(second.id, [["a"]], { via: "voice", confirmed: true })).ok, true);
  await again.tq.idle();
});

test("C2: a spoken answer that needs no tap goes through: the one answer the check judged, and no other", async (t) => {
  const r = await rig({ policy: async () => BALANCED });
  t.after(r.cleanup);
  const { id } = await r.capture();
  await r.tq.noteKind(id, "close-item", "Add to @conversion-cro");
  assert.deepEqual((await only(r)).act, { kind: "close-item", confirm: false, option: "Add to @conversion-cro" });
  for (const other of ["Create @pricing-copy", "add them both"]) assert.equal((await r.tq.answer(id, [[other]], { via: "voice" })).code, "CONFIRM_REQUIRED", other);
  assert.equal((await r.tq.answer(id, [["Add to @conversion-cro"]], { via: "voice" })).ok, true);
  await r.tq.idle();
  assert.equal(r.calls.deliver.length, 1);
});

test("C2: without an option nothing is covered", async (t) => {
  const r = await rig({ policy: async () => BALANCED });
  t.after(r.cleanup);
  const { id } = await r.capture();
  await r.tq.noteKind(id, "close-item");
  assert.equal((await r.tq.answer(id, [["Add to @conversion-cro"]], { via: "voice" })).code, "CONFIRM_REQUIRED");
});

test("C2: an Auto recommendation doesn't open the other choice: \"Deploy it now\" next to \"Fix it first\" needs a tap, picked or typed, and so does the alert", async (t) => {
  const policy = async () => effectivePolicy({ mode: "autonomous", overrides: { edit_code: "auto", deploy: "ask" } });
  const r = await rig({ policy });
  t.after(r.cleanup);
  const fix = "Fix it first (Recommended)";
  const form = FORM({ fields: [{ key: "a", title: "Next", description: "Fix or deploy?", type: "select", options: [{ label: fix, value: "f" }, { label: "Deploy it now", value: "d" }] }] });
  const { id } = await r.capture(form);
  const settle = createCapturedSettler({ policy, rulesFor: async () => { throw new Error("no rules read"); }, log: { warn: () => {} }, askModel: async () => ({ ok: true, text: JSON.stringify([{ id: 1, option: fix, kind: "edit_code", regression: false, userOnly: false, product: false, projectForbids: false, why: "a fix" }]) }), settle: r.tq.settle, noteKind: r.tq.noteKind });
  assert.equal((await settle(await r.tq.get(id))).settled, false, "the project's rules can't be read: it stays the user's");
  assert.deepEqual((await only(r)).act, { kind: "edit_code", confirm: false, option: fix });
  assert.equal(decisionEntries({ questions: await r.tq.listOpen() })[0].extras.confirm, true);
  const before = await readFile(r.file, "utf-8");
  for (const said of ["Deploy it now", "just deploy it"]) assert.equal((await r.tq.answer(id, [[said]], { via: "voice" })).code, "CONFIRM_REQUIRED", said);
  await r.tq.idle();
  assert.equal(await readFile(r.file, "utf-8"), before);
  assert.equal(r.calls.deliver.length, 0);
  assert.equal((await r.tq.answer(id, [[fix]], { via: "voice" })).ok, true);
  await r.tq.idle();
});

test("C2: the box's own cards say their kind: a spoken Merge at Ask never reaches the merger", async (t) => {
  const r = await rig({ policy: async () => BALANCED });
  t.after(r.cleanup);
  const taken = [];
  r.tq.onBoxAnswer("merge", async (q, a) => { taken.push(a); return { failed: false, delivery: "box" }; });
  const { id } = await r.tq.raise({ sessionID: PARENT, question: "Merge it?", options: [{ label: "Merge", description: "" }, { label: "Don't merge", description: "" }], box: { kind: "merge", key: "k", sha: "s", base: "main" } });
  assert.deepEqual((await only(r)).act, { kind: "merge", confirm: true, option: "Merge" });
  assert.equal((await r.tq.answer(id, [["Merge"]], { via: "voice" })).code, "CONFIRM_REQUIRED");
  await r.tq.idle();
  assert.deepEqual(taken, []);
});

// ---------------------------------------------------------------------------
// repeats across a handoff, and task questions that outlive the task's record
// ---------------------------------------------------------------------------

const WORDS = (sessionID, n, ...texts) => ({
  id: `frm_${n}`,
  sessionID,
  metadata: { kind: "question" },
  fields: texts.map((t, i) => ({ key: `k${i}`, description: t, type: "select", options: [{ label: "Yes", value: "y" }, { label: "No", value: "n" }] })),
});
const wordsCtx = (sessionID) => ({ kind: "chat", parentSessionID: sessionID, title: "work" });
const ask = (r, sessionID, n, ...texts) => r.tq.captureSession(WORDS(sessionID, n, ...texts), wordsCtx(sessionID));

test("repeat: the same card asked by the chat's successor is not a second card, and its answer reaches the successor", async () => {
  const r = await rig();
  const first = await ask(r, "ses_old", 1, "Ship it on Friday?");
  r.sess.liveEnd.set("ses_old", "ses_new");
  const again = await ask(r, "ses_new", 2, "Ship it on Friday?");
  assert.equal(again.id, first.id);
  assert.equal((await r.stored()).length, 1);
  await r.answered(first.id, [["Yes"]]);
  assert.equal(r.sess.sent[0].sessionId, "ses_old", "sent through admission, which follows the handoff to the successor");
  await r.cleanup();
});

test("repeat: a different question from the successor, or one that only shares its first question, still makes a card", async () => {
  const r = await rig();
  await ask(r, "ses_old", 1, "Ship it on Friday?", "Which colour?");
  r.sess.liveEnd.set("ses_old", "ses_new");
  await ask(r, "ses_new", 2, "Ship it on Friday?", "Which font?");
  await ask(r, "ses_new", 3, "Ship it on Monday?");
  assert.equal((await r.stored()).length, 3);
  await r.cleanup();
});

test("repeat: another conversation asking the same words still gets its own card", async () => {
  const r = await rig();
  await ask(r, "ses_a", 1, "Ship it on Friday?");
  await ask(r, "ses_b", 2, "Ship it on Friday?");
  assert.equal((await r.stored()).length, 2);
  await r.cleanup();
});

test("openFor: a chat's waiting cards as of now (its own and its tasks'), oldest first; an unreadable store throws", async () => {
  const r = await rig();
  await r.write([
    stored({ id: "tq_1111111111111111", askedAt: T0 + 2, sessionID: CHILD }), // a task of PARENT
    stored({ id: "tq_2222222222222222", rootJobId: "", jobId: "", parentSessionID: PARENT, sessionID: PARENT, askedAt: T0 + 1 }),
    stored({ id: "tq_3333333333333333", state: "answered" }),
    stored({ id: "tq_4444444444444444", delivering: { messageID: "msg_x", at: T0 }, answer: [["a"]] }),
    stored({ id: "tq_5555555555555555", rootJobId: "", jobId: "", parentSessionID: "ses_other", sessionID: "ses_other" }),
  ]);
  assert.deepEqual((await r.tq.openFor(PARENT)).map((q) => q.id), ["tq_2222222222222222", "tq_1111111111111111"]);
  assert.deepEqual((await r.tq.openFor(CHILD)).map((q) => q.id), ["tq_1111111111111111"], "a task's own session is told of its own card");
  await writeFile(r.file, "{broken");
  await assert.rejects(r.tq.openFor(PARENT), /Couldn't read the saved questions/);
  await r.cleanup();
});

const taskCard = (over = {}) => stored({ sessionID: CHILD, owner: { kind: "job", jobId: "job1" }, ...over });

test("re-home: a task's record is pruned and its chat exists: the card moves to the chat (same id, text, age) and the answer names the task", async () => {
  const r = await rig({ jobs: [] });
  await r.write([taskCard()]);
  r.state.now = T0 + 5 * MIN;
  await r.tq.sweep();
  const [q] = await r.stored();
  assert.deepEqual([q.id, q.state, q.askedAt, q.rootJobId, q.owner.kind, q.sessionID], ["tq_0123456789abcdef", "open", T0, "", "chat", PARENT]);
  assert.deepEqual((await r.tq.listOpen({ sessionID: PARENT })).map((c) => c.id), [q.id]);
  await r.answered(q.id, [["Add"]]);
  assert.equal(r.calls.deliver.length, 0);
  assert.equal(r.sess.sent[0].sessionId, PARENT);
  assert.match(r.sess.sent[0].text, /pricing copy/);
  assert.match(r.sess.sent[0].text, /Create it\?.*Add/s);
  await r.cleanup();
});

test("re-home: a handed-off chat's card goes to its successor; dismissing it names the task", async () => {
  const r = await rig({ jobs: [] });
  r.sess.liveEnd.set(PARENT, "ses_next");
  await r.write([taskCard()]);
  await r.tq.sweep();
  assert.equal((await r.stored())[0].sessionID, "ses_next");
  await r.tq.dismiss("tq_0123456789abcdef");
  assert.equal(r.sess.sent[0].sessionId, "ses_next");
  assert.match(r.sess.sent[0].text, /pricing copy/);
  await r.cleanup();
});

test("re-home: moved cards don't use up the chat's own question limit", async () => {
  const r = await rig({ jobs: [] });
  await r.write([1, 2, 3].map((n) => taskCard({ id: `tq_${String(n).repeat(16)}` })));
  await r.tq.sweep();
  assert.equal((await ask(r, PARENT, 9, "Mine?")).captured, true);
  await r.cleanup();
});

test("re-home: a restart between pruning the task and moving the card loses nothing", async () => {
  const r = await rig({ jobs: [] });
  await r.write([taskCard()]);
  // the next process: only the store on disk
  const next = createTaskQuestions({
    root: r.root,
    now: () => T0 + MIN,
    delegate: { rootJobOf: (j) => j.id, loadRecords: async () => [], loadRecordsStrict: async () => [] },
    oc: {},
    sessions: { isBusy: async () => false, send: async () => {}, exists: async () => true, liveEnd: async (s) => s },
    log: {},
  });
  await next.sweep();
  assert.deepEqual((await next.listOpen({ sessionID: PARENT })).map((c) => c.id), ["tq_0123456789abcdef"]);
  await r.cleanup();
});

test("re-home: whether the chat exists can't be told: the card is kept as it was and tried again", async () => {
  const r = await rig({ jobs: [] });
  await r.write([taskCard()]);
  r.sess.existsFail = new Error("opencode is down");
  await r.tq.sweep();
  assert.deepEqual((await r.stored()).map((q) => [q.state, q.rootJobId]), [["open", "job1"]]);
  r.sess.existsFail = null;
  await r.tq.sweep();
  assert.deepEqual((await r.stored()).map((q) => [q.state, q.rootJobId]), [["open", ""]]);
  await r.cleanup();
});

test("re-home: a task of the hidden tracker conversation goes to the project's led chat; with none the card waits", async () => {
  const r = await rig({ jobs: [] });
  await r.write([taskCard({ parentSessionID: "ses_tracker" })]);
  r.sess.standIn.set("ses_tracker", null);
  await r.tq.sweep();
  assert.deepEqual((await r.stored()).map((q) => [q.state, q.rootJobId, q.parentSessionID]), [["open", "job1", "ses_tracker"]]);
  r.sess.standIn.set("ses_tracker", "ses_led");
  await r.tq.sweep();
  assert.deepEqual((await r.stored()).map((q) => [q.state, q.rootJobId, q.parentSessionID, q.sessionID]), [["open", "", "ses_led", "ses_led"]]);
  await r.cleanup();
});

test("re-home: a card moved to a chat still lapses after 7 days", async () => {
  const r = await rig({ jobs: [] });
  await r.write([taskCard()]);
  await r.tq.sweep();
  r.state.now = T0 + 7 * DAY + MIN;
  await r.tq.sweep();
  assert.deepEqual((await r.stored()).map((q) => [q.state, q.error]), [["lapsed", "It was left unanswered for 7 days"]]);
  await r.cleanup();
});

// ---------------------------------------------------------------------------
// withdraw and restore (an agent takes down a card that stopped mattering)
// ---------------------------------------------------------------------------

async function twoChatCards(r) {
  const a = await r.tq.captureSession(CHATFORM(), chatCtx());
  const b = await r.tq.captureSession(FORMN(2, { sessionID: CHAT }), chatCtx());
  return [a.id, b.id];
}

test("withdraw: the chat takes down both its cards — they leave the list, no answer is recorded and nothing is sent", async () => {
  const r = await rig({ jobs: [] });
  const ids = await twoChatCards(r);
  for (const id of ids) assert.equal((await r.tq.takeDown(CHAT, id, { reason: "answered_in_chat", note: "approved" })).ok, true);
  assert.deepEqual(await r.tq.listOpen(), []);
  for (const q of await r.stored()) {
    assert.equal(q.state, "lapsed");
    assert.equal(q.answer, null);
    assert.deepEqual(q.withdrawn, { by: CHAT, reason: "answered_in_chat", note: "approved", at: T0 });
  }
  assert.deepEqual(r.sess.sent, []);
  assert.deepEqual(r.calls.deliver, []);
  await r.cleanup();
});

test("withdraw: the successor of a handed-off chat withdraws its predecessor's card", async () => {
  const r = await rig({ jobs: [] });
  const [id] = await twoChatCards(r);
  r.sess.liveEnd.set(CHAT, "ses_next");
  assert.equal((await r.tq.takeDown("ses_next", id, { reason: "done" })).ok, true);
  await r.cleanup();
});

test("withdraw: another conversation, a card the box put up, an answer on its way and an unknown id are all refused, and nothing changes", async () => {
  const r = await rig({ jobs: [] });
  const [id, other] = await twoChatCards(r);
  const merge = await r.tq.raise({ sessionID: CHAT, question: "Merge it?", options: [{ label: "Yes", description: "" }], box: { kind: "merge", pr: 1 } });
  r.sess.failSend = null;
  const gate = Promise.withResolvers();
  r.sess.busy.add(CHAT);
  r.tq.answer(other, [["a"]]).then(() => gate.resolve());
  await gate.promise;
  const stranger = await r.tq.takeDown("ses_elsewhere", id, { reason: "done" });
  assert.equal(stranger.ok, false);
  assert.match(stranger.error, /isn't from this conversation/);
  const box = await r.tq.takeDown(CHAT, merge.id, { reason: "done" });
  assert.equal(box.ok, false);
  assert.match(box.error, /only the user can/);
  const none = await r.tq.takeDown(CHAT, "sq_none", { reason: "done" });
  assert.equal(none.ok, false);
  assert.deepEqual((await r.stored()).filter((q) => q.id !== other).map((q) => q.state), ["open", "open"]);
  await r.tq.idle();
  await r.cleanup();
});

test("withdraw: a card whose answer is being sent is refused", async () => {
  const r = await rig();
  const { id, pending, release } = await inFlight(r);
  const res = await r.tq.takeDown(PARENT, id, { reason: "done" });
  assert.equal(res.ok, false);
  assert.match(res.error, /answer/i);
  release();
  assert.equal((await pending).question.state, "answered");
  await r.cleanup();
});

test("withdraw: a reason outside the four is refused", async () => {
  const r = await rig({ jobs: [] });
  const [id] = await twoChatCards(r);
  const res = await r.tq.takeDown(CHAT, id, { reason: "approved" });
  assert.equal(res.ok, false);
  assert.equal((await r.stored())[0].state, "open");
  await r.cleanup();
});

test("restore: the same id comes back, even a week-old card, and is not lapsed by the next sweep", async () => {
  const r = await rig({ jobs: [] });
  const [id] = await twoChatCards(r);
  r.state.now += 6 * DAY;
  await r.tq.takeDown(CHAT, id, { reason: "plan_changed" });
  r.state.now += 2 * DAY;
  const back = await r.tq.putBack(CHAT, id);
  assert.equal(back.ok, true);
  await r.tq.sweep();
  const open = await r.tq.listOpen();
  assert.equal(open.find((q) => q.id === id)?.state, "open");
  assert.equal(open.find((q) => q.id === id).withdrawn, undefined);
  await r.cleanup();
});

test("restore: refused for another conversation, for a card nobody withdrew, and after 7 days", async () => {
  const r = await rig({ jobs: [] });
  const [id, open] = await twoChatCards(r);
  await r.tq.takeDown(CHAT, id, { reason: "done" });
  assert.equal((await r.tq.putBack("ses_elsewhere", id)).ok, false);
  assert.equal((await r.tq.putBack(CHAT, open)).ok, false);
  r.state.now += 7 * DAY + MIN;
  assert.equal((await r.tq.putBack(CHAT, id)).ok, false);
  await r.cleanup();
});

test("a late answer from a screen that still shows a withdrawn card is delivered", async () => {
  const r = await rig({ jobs: [] });
  const [id] = await twoChatCards(r);
  await r.tq.takeDown(CHAT, id, { reason: "done" });
  const res = await r.answered(id, [["Add to @conversion-cro"]]);
  assert.equal(res.ok, true);
  assert.equal(res.question.state, "answered");
  assert.equal(r.sess.sent.length, 1);
  assert.match(r.sess.sent[0].text, /Add to @conversion-cro/);
  await r.cleanup();
});

test("a card lapsed for another reason still refuses an answer", async () => {
  const r = await rig({ jobs: [] });
  await r.write([stored({ state: "lapsed", lapsedAt: T0, error: "Its conversation no longer exists" })]);
  assert.equal((await r.tq.answer("tq_0123456789abcdef", [["Add"]])).ok, false);
  await r.cleanup();
});

test("a dismissal from a screen that still shows a withdrawn card sticks: it can't be restored", async () => {
  const r = await rig({ jobs: [] });
  const [id] = await twoChatCards(r);
  await r.tq.takeDown(CHAT, id, { reason: "done" });
  assert.equal((await r.tq.dismiss(id)).ok, true);
  assert.equal((await r.tq.putBack(CHAT, id)).ok, false);
  assert.equal((await r.stored())[0].withdrawn, undefined, "it is the user's dismissal now, not a withdrawal");
  await r.cleanup();
});

test("two answers racing a withdraw end in exactly one outcome", async () => {
  for (const order of ["withdraw-first", "answer-first"]) {
    const r = await rig({ jobs: [] });
    const [id] = await twoChatCards(r);
    const answer = () => r.answered(id, [["Add to @conversion-cro"]]);
    const down = () => r.tq.takeDown(CHAT, id, { reason: "done" });
    const out = await Promise.all(order === "withdraw-first" ? [down(), answer(), answer()] : [answer(), down(), answer()]);
    await r.tq.idle();
    const [q] = await r.stored();
    assert.equal(q.state, "answered", order);
    assert.equal(q.withdrawn, undefined, order);
    assert.equal(r.sess.sent.length, 1, order);
    assert.deepEqual(out.filter((_, i) => i !== (order === "withdraw-first" ? 0 : 1)).map((x) => x.ok), [true, true], order);
    await r.cleanup();
  }
});

test("a task's card withdrawn by its chat: the running task is steered once that no answer is coming and it is not approval", async () => {
  const r = await rig();
  const { id } = await r.capture();
  const res = await r.tq.takeDown(PARENT, id, { reason: "plan_changed", note: "we dropped the idea" });
  assert.equal(res.ok, true);
  assert.equal(r.calls.deliver.length, 1);
  assert.equal(r.calls.deliver[0].steerOnly, true);
  assert.match(r.calls.deliver[0].text, /no answer is coming/i);
  assert.match(r.calls.deliver[0].text, /not (an )?approval/i);
  await r.cleanup();
});

test("a task withdrawing its own card steers nobody; a failed steer is said", async () => {
  const r = await rig();
  const { id } = await r.capture();
  assert.equal((await r.tq.takeDown(CHILD, id, { reason: "done" })).ok, true);
  assert.equal(r.calls.deliver.length, 0);
  await r.tq.putBack(PARENT, id);
  r.out.deliverResult = { error: "the task is paused" };
  const res = await r.tq.takeDown(PARENT, id, { reason: "done" });
  assert.equal(res.ok, true);
  assert.match(res.warning, /paused/);
  await r.cleanup();
});

test("a withdrawn task card is not an open question, but says the user never answered it (held proposals wait for the user)", async () => {
  const r = await rig();
  const { id } = await r.capture();
  assert.equal(r.tq.hasWithdrawn("job1"), false);
  await r.tq.takeDown(PARENT, id, { reason: "done" });
  assert.equal(r.tq.hasOpen("job1"), false);
  assert.equal(r.tq.hasWithdrawn("job1"), true);
  assert.equal((await r.tq.settle(id, { option: "x", kind: "edit_code", level: "auto", why: "" })).ok, false);
  await r.cleanup();
});

test("a card withdrawn while its form's reply is still owed still gets that reply after a restart", async () => {
  const r = await rig({ jobs: [] });
  await r.write([stored({ id: "sq_owed", rootJobId: "", jobId: "", owner: { kind: "chat" }, sessionID: CHAT, childSessionID: CHAT, parentSessionID: CHAT, pendingReply: true })]);
  await r.tq.takeDown(CHAT, "sq_owed", { reason: "done" });
  r.state.now += 5 * MIN;
  await r.tq.sweep();
  assert.equal(r.calls.reply.length, 1);
  await r.cleanup();
});

// ---------------------------------------------------------------------------
// clearing on facts: the task's item, an item a chat's question names, the user's stop
// ---------------------------------------------------------------------------

const ITEM = { id: "itm_7", number: 7, project: "manta" };
const close = (r, state, over = {}) => r.items.push({ ...ITEM, state, mergedInto: null, closedAt: r.state.now + MIN, ...over });

test("item dropped: its task's card is cleared (restorable, no answer), and the chat gets one line, once", async () => {
  const r = await rig({ jobs: [JOB({ item: ITEM })] });
  const { id } = await r.capture();
  close(r, "dropped");
  await r.tq.clearObsolete();
  await r.tq.clearObsolete();
  await r.tq.sweep();
  assert.deepEqual(await r.tq.listOpen(), []);
  const [q] = await r.stored();
  assert.equal(q.answer, null);
  assert.equal(q.withdrawn.by, "manta");
  assert.equal(r.notes.length, 1);
  assert.equal(r.notes[0].sid, PARENT);
  assert.match(r.notes[0].text, /#7 was dropped/);
  assert.match(r.notes[0].text, new RegExp(id));
  assert.match(r.notes[0].text, /restore: true/);
  assert.match(r.notes[0].text, /not approval/);
  assert.equal(r.tq.hasWithdrawn("job1"), true);
  assert.equal((await r.tq.putBack(PARENT, id)).ok, true);
  await r.tq.clearObsolete();
  assert.equal((await r.tq.listOpen()).length, 1, "a restored card is not cleared again for the same item");
  assert.equal(r.notes.length, 1);
  await r.cleanup();
});

test("item merged into another: cleared, the line names it", async () => {
  const r = await rig({ jobs: [JOB({ item: ITEM })] });
  await r.capture();
  close(r, "dropped", { mergedInto: 3 });
  await r.tq.clearObsolete();
  assert.deepEqual(await r.tq.listOpen(), []);
  assert.match(r.notes[0].text, /#7 was merged into #3/);
  await r.cleanup();
});

test("item done: the card stays; the chat is asked once whether it is still needed", async () => {
  const r = await rig({ jobs: [JOB({ item: ITEM })] });
  await r.capture();
  close(r, "done");
  await r.tq.clearObsolete();
  await r.tq.clearObsolete();
  assert.equal((await r.tq.listOpen()).length, 1);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0].text, /#7 is done/);
  assert.match(r.notes[0].text, /still needed\? If not, withdraw it/);
  await r.cleanup();
});

test("an item already closed when the question was asked, and an item the task wasn't started for, change nothing", async () => {
  const r = await rig({ jobs: [JOB({ item: ITEM })] });
  await r.capture();
  close(r, "dropped", { closedAt: T0 - MIN });
  close(r, "dropped", { id: "itm_8", number: 8 });
  await r.tq.clearObsolete();
  assert.equal((await r.tq.listOpen()).length, 1);
  assert.deepEqual(r.notes, []);
  await r.cleanup();
});

test("a task's item is remembered on the card: it still counts after the task's record is pruned and the card moved to the chat", async () => {
  const r = await rig({ jobs: [JOB({ status: "done", item: ITEM })] });
  await r.capture();
  r.records.length = 0;
  await r.tq.sweep();
  close(r, "dropped");
  await r.tq.clearObsolete();
  assert.deepEqual(await r.tq.listOpen(), []);
  assert.equal(r.notes.length, 1);
  await r.cleanup();
});

test("a chat's question naming #n: when that item closes the chat is told once, never cleared; two cards' notes go in one message", async () => {
  const r = await rig({ jobs: [] });
  const ask = (n, words) => r.tq.captureSession(CHATFORM({ id: `frm_${n}`, fields: [{ ...FORM().fields[0], description: words }] }), chatCtx({ project: "manta" }));
  await ask(1, "Ship #7, and track the rest?");
  await ask(2, "Keep the flag from #7?");
  await ask(3, "Merge pull request 7 first?");
  close(r, "dropped");
  await r.tq.clearObsolete();
  await r.tq.clearObsolete();
  assert.equal((await r.tq.listOpen()).length, 3);
  assert.equal(r.notes.length, 1);
  assert.equal(r.notes[0].sid, CHAT);
  assert.match(r.notes[0].text, /Ship #7/);
  assert.match(r.notes[0].text, /Keep the flag from #7/);
  assert.doesNotMatch(r.notes[0].text, /pull request/);
  await r.cleanup();
});

test("a note that couldn't be posted is sent again with the same message id", async () => {
  const r = await rig({ jobs: [JOB({ item: ITEM })] });
  await r.capture();
  close(r, "dropped");
  r.sess.failPost = new Error("opencode is down");
  await r.tq.clearObsolete();
  r.sess.failPost = null;
  await r.tq.clearObsolete();
  assert.equal(r.notes.length, 1);
  assert.deepEqual(r.sess.tried, [r.notes[0].messageID, r.notes[0].messageID]);
  assert.equal(r.lines.warn.length > 0, true);
  await r.cleanup();
});

test("the user stops a task: its card is cleared and the chat gets one line; a stop that fails clears nothing", async () => {
  const r = await rig();
  const { id } = await r.capture();
  const refused = await r.tq.userStop("job1", async () => ({ ok: false, error: "couldn't interrupt" }));
  assert.deepEqual(refused, { ok: false, error: "couldn't interrupt" });
  assert.equal((await r.tq.listOpen()).length, 1);
  assert.deepEqual(await r.tq.userStop("job1", async () => ({ ok: true })), { ok: true });
  assert.deepEqual(await r.tq.listOpen(), []);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0].text, /its task was stopped/);
  assert.match(r.notes[0].text, new RegExp(id));
  await r.cleanup();
});

test("automatic clearing never touches a card the box put up or an answer on its way", async () => {
  const r = await rig({ jobs: [JOB({ item: ITEM })] });
  const { pending, release } = await inFlight(r);
  await r.tq.raise({ sessionID: PARENT, project: "manta", question: "Merge #7?", options: [{ label: "Yes", description: "" }], box: { kind: "merge" } });
  close(r, "dropped");
  await r.tq.clearObsolete();
  assert.deepEqual(r.notes, []);
  assert.equal((await r.stored()).find((q) => q.box).state, "open");
  release();
  assert.equal((await pending).question.state, "answered");
  await r.cleanup();
});

test("a task's item bound after the question was asked is picked up and kept", async () => {
  const r = await rig({ jobs: [JOB({ status: "done" })] });
  await r.capture();
  r.records[0].item = ITEM;
  await r.tq.clearObsolete();
  r.records.length = 0;
  close(r, "dropped");
  await r.tq.sweep();
  assert.deepEqual(await r.tq.listOpen(), []);
  await r.cleanup();
});

test("the user's stop goes through even when the task list can't be read", async () => {
  const r = await rig();
  await r.capture();
  r.records.splice(0, r.records.length, null); // every read of the list throws
  assert.deepEqual(await r.tq.userStop("job1", async () => ({ ok: true })), { ok: true });
  assert.equal(r.lines.warn.some((l) => /stopped task job1|couldn't read/.test(l)), true);
  await r.cleanup();
});

test("the reply to a new question names it and the conversation's other open cards (a task's too), not another chat's, a box card or a withdrawn one", async () => {
  const r = await rig();
  const task = await r.capture();
  const chatForm = (n, sid = PARENT) => r.tq.captureSession(FORMN(n, { sessionID: sid }), chatCtx({ parentSessionID: sid }));
  const gone = await chatForm(2);
  await r.tq.takeDown(PARENT, gone.id, { reason: "done" });
  const mine = await chatForm(3);
  await chatForm(4, "ses_elsewhere");
  await r.tq.raise({ sessionID: PARENT, question: "Merge it?", options: [], box: { kind: "merge" } });
  const fresh = await chatForm(5);
  const [[said]] = r.calls.reply.at(-1).answers;
  const words = async (id) => (await r.stored()).find((q) => q.id === id).questions[0].question;
  assert.equal(said, chatAnswer({ id: fresh.id, others: [{ id: task.id, question: await words(task.id) }, { id: mine.id, question: await words(mine.id) }] }));
  await r.cleanup();
});

test("a repeated question is told the card it already has; a retried reply is told the same", async () => {
  const r = await rig({ jobs: [] });
  const first = await r.tq.captureSession(CHATFORM(), chatCtx());
  await r.tq.captureSession(CHATFORM({ id: "frm_2" }), chatCtx());
  assert.deepEqual(r.calls.reply.at(-1).answers, [[chatAnswer({ id: first.id })]]);
  r.fail.replyFn = (a) => (a.requestId === "frm_3" && !r.retried ? ((r.retried = true), new Error("socket hang up")) : null);
  r.pendingForms.add({ id: "frm_3", sessionID: CHAT });
  await r.tq.captureSession(CHATFORM({ id: "frm_3" }), chatCtx());
  await r.fire();
  assert.deepEqual(r.calls.reply.at(-1), { requestId: "frm_3", sessionId: CHAT, answers: [[chatAnswer({ id: first.id })]] });
  await r.cleanup();
});

// a task the tracker started: its "chat" is the tracker's hidden conversation, and the project's led chat stands in for it
async function trackerTaskCard() {
  const r = await rig({ jobs: [JOB({ item: ITEM, parentSessionID: "ses_tracker" })] });
  r.sess.standIn.set("ses_tracker", "ses_led");
  r.sess.standIn.set("ses_tracker_other", "ses_led_other");
  const { id } = await r.capture();
  return { r, id };
}

test("stand-in: the led chat told of a cleared tracker task's card can restore it; another project's led chat can't", async () => {
  const { r, id } = await trackerTaskCard();
  close(r, "dropped");
  await r.tq.clearObsolete();
  assert.equal(r.notes[0].sid, "ses_led");
  assert.match((await r.tq.putBack("ses_led_other", id)).error, /isn't from this conversation/);
  assert.equal((await r.tq.putBack("ses_led", id)).ok, true);
  await r.cleanup();
});

test("stand-in: the led chat asked about a done tracker task's card can withdraw it; another project's led chat can't", async () => {
  const { r, id } = await trackerTaskCard();
  close(r, "done");
  await r.tq.clearObsolete();
  assert.equal(r.notes[0].sid, "ses_led");
  assert.match((await r.tq.takeDown("ses_led_other", id, { reason: "done" })).error, /isn't from this conversation/);
  assert.equal((await r.tq.takeDown("ses_led", id, { reason: "done" })).ok, true);
  await r.cleanup();
});

test("stand-in: the led chat's new question is told about the tracker task's open card; another project's led chat isn't", async () => {
  const { r, id } = await trackerTaskCard();
  const asked = async (n, sid) => {
    const fresh = await r.tq.captureSession(FORMN(n, { sessionID: sid }), chatCtx({ parentSessionID: sid }));
    return { fresh, said: r.calls.reply.at(-1).answers[0][0] };
  };
  const mine = await asked(2, "ses_led");
  const question = (await r.stored()).find((q) => q.id === id).questions[0].question;
  assert.equal(mine.said, chatAnswer({ id: mine.fresh.id, others: [{ id, question }] }));
  const other = await asked(3, "ses_led_other");
  assert.equal(other.said, chatAnswer({ id: other.fresh.id }));
  await r.cleanup();
});

// a full store: 300 closed records, all newer than the one card that matters
async function fillStore(r) {
  const newer = Array.from({ length: 300 }, (_, i) => stored({ id: `sq_newer_${i}`, rootJobId: "job_other", state: "answered", askedAt: T0 + 1 + i, answeredAt: T0 + 1 + i }));
  await r.write([...(await r.stored()), ...newer]);
}
// another question arrives: the store is over its cap again, so a closed card goes
const oneMore = (r) => r.tq.captureSession(CHATFORM(), chatCtx());

test("full store: an old card that is cleared is kept: the note goes out and it can be restored", async () => {
  const r = await rig({ jobs: [JOB({ item: ITEM })] });
  const { id } = await r.capture();
  await fillStore(r);
  close(r, "dropped");
  await r.tq.clearObsolete();
  assert.equal(r.notes.length, 1);
  await oneMore(r);
  assert.equal((await r.tq.putBack(PARENT, id)).ok, true);
  await r.cleanup();
});

test("full store: a late answer to an old cleared card is delivered", async () => {
  const r = await rig({ jobs: [JOB({ item: ITEM })] });
  const { id } = await r.capture();
  await fillStore(r);
  close(r, "dropped");
  await r.tq.clearObsolete();
  await oneMore(r);
  const res = await r.answered(id, [["Add to @conversion-cro"]]);
  assert.equal(res.ok, true, res.error);
  assert.equal(r.calls.deliver.length, 1);
  await r.cleanup();
});

test("full store: a closed card whose note couldn't be sent yet is kept until it is", async () => {
  const r = await rig({ jobs: [JOB({ item: ITEM })] });
  const { id } = await r.capture();
  await fillStore(r);
  close(r, "done");
  r.sess.failPost = new Error("opencode is down");
  await r.tq.clearObsolete();
  assert.equal((await r.answered(id, [["a"]])).ok, true);
  await oneMore(r);
  r.sess.failPost = null;
  await r.tq.clearObsolete();
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0].text, new RegExp(id));
  await r.cleanup();
});

test("a dismissed chat card is recorded as no answer: it opens no turn for an Ask action (chatCommandRules.mjs)", async () => {
  const r = await rig({ jobs: [] });
  const { id } = await r.tq.captureSession(CHATFORM(), chatCtx());
  assert.equal((await r.tq.dismiss(id)).ok, true);
  assert.equal(r.sess.sent[0].sourceRef, "card-dismissed");
  const other = await r.tq.captureSession(CHATFORM({ id: "frm_2", fields: [{ ...CHATFORM().fields[0], description: "Another one?" }] }), chatCtx());
  await r.answered(other.id, [["Create @pricing-copy"]]);
  assert.equal(r.sess.sent[1].sourceRef, undefined);
  assert.deepEqual(r.sess.sent.map((m) => m.cardAnswer), [true, true], "neither is a message written in the chat: the project chat stays");
  await r.cleanup();
});

// ---------------------------------------------------------------------------
// read: one question by id (`agents:question-get`), so a client can tell what became of its answer
// ---------------------------------------------------------------------------

const QID = "tq_0123456789abcdef";

/** The read, with proof that it left the store file as it was. */
async function readUnchanged(r, ...ids) {
  const id = ids.length ? ids[0] : QID;
  const before = await readFile(r.file, "utf-8");
  const out = await r.tq.read(id);
  assert.equal(await readFile(r.file, "utf-8"), before, "a read writes nothing");
  return out;
}

test("read: an open question with a failed delivery comes back with its error, takes an answer still, and carries no server bookkeeping", async () => {
  const r = await rig();
  await r.write([stored({ error: "This task is paused; resume it first, then answer." })]);
  const out = await readUnchanged(r);
  assert.equal(out.closed, null);
  assert.equal(out.question.id, QID);
  assert.equal(out.question.state, "open");
  assert.equal(out.question.error, "This task is paused; resume it first, then answer.");
  assert.deepEqual([out.question.formID, out.question.childSessionID, out.question.pendingReply], [undefined, undefined, undefined]);
  await r.cleanup();
});

test("read: a question being delivered is there (the list hides it) with delivering set; continue-pending and answered say their delivery", async () => {
  const r = await rig();
  const delivering = { messageID: "msg_1", at: T0 };
  await r.write([stored({ delivering, answer: [["Add"]] })]);
  assert.deepEqual(await r.tq.listOpen(), []);
  let out = await readUnchanged(r);
  assert.deepEqual([out.closed, out.question.state, out.question.delivering, out.question.answer], [null, "open", delivering, [["Add"]]]);
  for (const delivery of ["continue-pending", "steer"]) {
    await r.write([stored({ state: "answered", answeredAt: T0, answer: [["Add"]], delivery })]);
    out = await readUnchanged(r);
    assert.deepEqual([out.closed, out.question.state, out.question.delivery, out.question.answer], [null, "answered", delivery, [["Add"]]]);
  }
  await r.cleanup();
});

test("read: a question that takes no answer any more says why, in the sentence answering it is refused with", async () => {
  const r = await rig();
  const cases = [
    [{ state: "dismissed" }, "That question was dismissed."],
    [{ state: "settled", settled: { why: "your settings allow it" } }, "Manta already settled it: your settings allow it"],
    [{ state: "lapsed", lapsedAt: T0, error: "It was left unanswered for 7 days" }, "It was left unanswered for 7 days"],
    [{ state: "failed", error: "The box couldn't answer the question's form for 15 minutes" }, "The box couldn't answer the question's form for 15 minutes"],
    [{ state: "failed" }, "That question can't be answered any more."],
  ];
  for (const [over, sentence] of cases) {
    await r.write([stored(over)]);
    const out = await readUnchanged(r);
    assert.deepEqual([out.closed, out.question.state], [sentence, over.state]);
    assert.equal((await r.tq.answer(QID, [["Add"]])).error, sentence);
  }
  // a withdrawn card says why it was taken down, though an answer from a screen still showing it is taken
  await r.write([stored({ state: "lapsed", lapsedAt: T0, error: "It was withdrawn: it stopped mattering", withdrawn: { by: PARENT, reason: "done", at: T0 } })]);
  assert.equal((await readUnchanged(r)).closed, "It was withdrawn: it stopped mattering");
  await r.cleanup();
});

test("read: an unknown, missing or non-string id is no question; so is any id before the box has ever saved one", async () => {
  const r = await rig();
  assert.deepEqual(await r.tq.read(QID), { question: null, closed: null });
  await assert.rejects(readFile(r.file), { code: "ENOENT" });
  await r.write([stored()]);
  for (const id of ["sq_nope", undefined, 7, ""]) assert.deepEqual(await readUnchanged(r, id), { question: null, closed: null });
  await r.cleanup();
});

test("read: an unreadable store is an error, never 'no such question' — even after a good read", async () => {
  const r = await rig();
  await r.write([stored()]);
  await r.tq.read(QID);
  for (const bad of ["{ not json", JSON.stringify({ version: 1, questions: [{}] })]) {
    await writeFile(r.file, bad);
    await assert.rejects(r.tq.read(QID), /Couldn't read the saved questions/);
    assert.equal(await readFile(r.file, "utf-8"), bad);
  }
  await r.cleanup();
});

// ---------------------------------------------------------------------------------------------------------------------------
// Voice mode §6: an answer given in a call (`via: "voice-call"`, the box only)
// ---------------------------------------------------------------------------------------------------------------------------
const PICK = "Add to @conversion-cro";

test("voice-call: an ordinary product choice goes, also the option that isn't the judged one; no settings ask about it", async (t) => {
  const r = await rig({ policy: async () => BALANCED });
  t.after(r.cleanup);
  const { id } = await r.capture();
  await r.tq.noteKind(id, "product", PICK);
  assert.equal((await r.tq.answer(id, [["Create @pricing-copy"]], { via: "voice-call" })).ok, true);
  await r.tq.idle();
  assert.equal(r.calls.deliver.length, 1);
});

test("voice-call: a merge at Ask, an unclassified question and unreadable settings are refused and nothing moves, confirmed or not", async (t) => {
  let readable = true;
  const r = await rig({ policy: async () => { if (!readable) throw new Error("EACCES"); return BALANCED; } });
  t.after(r.cleanup);
  const { id } = await r.capture();
  const refused = async (said) => {
    const before = await readFile(r.file, "utf-8");
    for (const confirmed of [undefined, true]) {
      const res = await r.tq.answer(id, [[PICK]], { via: "voice-call", confirmed });
      assert.deepEqual([res.ok, res.code], [false, "CONFIRM_REQUIRED"], said);
    }
    await r.tq.idle();
    assert.equal(await readFile(r.file, "utf-8"), before, said);
    assert.equal(r.calls.deliver.length, 0, said);
  };
  await refused("not classified");
  await r.tq.noteKind(id, "merge", PICK);
  await refused("merge at Ask");
  await r.tq.noteKind(id, "product", PICK);
  readable = false;
  await refused("unreadable settings");
  assert.equal((await r.answered(id, [[PICK]])).ok, true, "a tap: as before");
});

test("voice-call: the settings are read at the answer, and a card with two questions needs a tap", async (t) => {
  let policy = AUTONOMOUS;
  const r = await rig({ policy: async () => policy });
  t.after(r.cleanup);
  const field = (key, description) => ({ key, title: key, description, type: "select", options: [{ label: "Yes", value: "y" }, { label: "No", value: "n" }] });
  const two = await r.capture(FORM({ fields: [field("a", "First?"), field("b", "Second?")] }));
  await r.tq.noteKind(two.id, "product");
  assert.equal((await r.tq.answer(two.id, [["Yes"], ["No"]], { via: "voice-call" })).code, "CONFIRM_REQUIRED");

  const one = await r.capture(FORM({ id: "form_2", fields: [field("a", "Third?")] }));
  await r.tq.noteKind(one.id, "merge", "Yes");
  policy = BALANCED;
  assert.equal((await r.tq.answer(one.id, [["Yes"]], { via: "voice-call" })).code, "CONFIRM_REQUIRED");
  policy = AUTONOMOUS;
  assert.equal((await r.tq.answer(one.id, [["Yes"]], { via: "voice-call" })).ok, true);
  await r.tq.idle();
});

test("voice-call: the box's own Merge card at Ask never reaches the merger", async (t) => {
  const r = await rig({ policy: async () => BALANCED });
  t.after(r.cleanup);
  const taken = [];
  r.tq.onBoxAnswer("merge", async (q, a) => { taken.push(a); return { failed: false, delivery: "box" }; });
  const { id } = await r.tq.raise({ sessionID: PARENT, question: "Merge it?", options: [{ label: "Merge", description: "" }, { label: "Don't merge", description: "" }], box: { kind: "merge", key: "k", sha: "s", base: "main" } });
  assert.equal((await r.tq.answer(id, [["Merge"]], { via: "voice-call" })).code, "CONFIRM_REQUIRED");
  await r.tq.idle();
  assert.deepEqual(taken, []);
});

test("voice-call: a question that names a deploy needs a tap with deploy at Ask, though classed as product and answered Yes; at Auto it goes", async (t) => {
  let policy = effectivePolicy({ mode: "balanced" });
  const r = await rig({ policy: async () => policy });
  t.after(r.cleanup);
  for (const [n, question] of ["Approve the new layout and deploy it to production?", "The new layout is ready. Ship it?"].entries()) {
    policy = effectivePolicy({ mode: "balanced" });
    const { id } = await r.capture(FORM({ id: `form_${n}`, fields: [{ key: "a", title: "Next", description: question, type: "select", options: [{ label: "Yes", value: "y" }, { label: "No", value: "n" }] }] }));
    await r.tq.noteKind(id, "product", "Yes");
    assert.equal((await r.tq.answer(id, [["Yes"]], { via: "voice-call" })).code, "CONFIRM_REQUIRED", question);
    policy = effectivePolicy({ mode: "balanced", overrides: { deploy: "auto" } });
    assert.equal((await r.tq.answer(id, [["Yes"]], { via: "voice-call" })).ok, true, question);
    await r.tq.idle();
  }
});

// ---------------------------------------------------------------------------
// strict reads share the cached parse (docs/superpowers/specs/2026-12-29-opencode-slow-page-images.md, "What `asks:list` waits for")
// ---------------------------------------------------------------------------

const Q1 = "tq_1111111111111111";
const Q2 = "tq_2222222222222222";
const strictReads = (tq) => [() => tq.read(Q1), () => tq.listOpen({ strict: true }), () => tq.listFacts({ strict: true })];

test("strict reads: 60 reads of an unchanged store parse it once", async (t) => {
  const parse = t.mock.method(JSON, "parse"); // before the rig: the store's cache takes JSON.parse when it is made
  const r = await rig();
  await r.write([stored({ id: Q1 })]);
  for (let i = 0; i < 20; i++) for (const read of strictReads(r.tq)) await read();
  assert.equal(parse.mock.calls.filter((c) => String(c.arguments[0]).includes(Q1)).length, 1);
  await r.cleanup();
});

test("strict reads: a read right after a write sees it", async () => {
  const r = await rig();
  await r.write([stored({ id: Q1 })]);
  assert.equal((await r.tq.read(Q1)).question.state, "open");
  const written = r.tq.dismiss(Q1); // not awaited: the read queues behind it
  assert.equal((await r.tq.read(Q1)).question.state, "dismissed");
  assert.deepEqual(await r.tq.listOpen({ strict: true }), []);
  await written;
  await r.cleanup();
});

test("strict reads: a store replaced from outside is read again", async () => {
  const r = await rig();
  await r.write([stored({ id: Q1 })]);
  assert.equal((await r.tq.read(Q2)).question, null);
  await r.write([stored({ id: Q1 }), stored({ id: Q2 })]);
  assert.equal((await r.tq.read(Q2)).question.id, Q2);
  await r.cleanup();
});

test("strict reads: a missing store is empty; an unreadable or malformed one throws, even after a good read", async () => {
  const r = await rig();
  assert.deepEqual(await r.tq.listOpen({ strict: true }), []);
  const breakers = {
    "not JSON": () => writeFile(r.file, "{ broken"),
    "not a store": () => writeFile(r.file, JSON.stringify({ version: 1, questions: {} })),
    "a folder in its place": async () => {
      await rm(r.file);
      await mkdir(r.file);
    },
  };
  for (const [what, breakIt] of Object.entries(breakers)) {
    await rm(r.file, { recursive: true, force: true });
    await r.write([stored({ id: Q1 })]);
    for (const read of strictReads(r.tq)) await read();
    await breakIt();
    for (const read of strictReads(r.tq)) await assert.rejects(read(), /Couldn't read the saved questions/, what);
  }
  await r.cleanup();
});

// (root can read any file, so there is nothing to refuse it)
test("strict reads: a store whose read permission was taken away throws, though the file itself did not change", { skip: process.getuid?.() === 0 }, async () => {
  const r = await rig();
  await r.write([stored({ id: Q1 })]);
  await r.tq.read(Q1);
  await chmod(r.file, 0o000);
  for (const read of strictReads(r.tq)) await assert.rejects(read(), /Couldn't read the saved questions/);
  await chmod(r.file, 0o600);
  await r.cleanup();
});

test("strict reads: changing a returned question does not change the next read", async () => {
  const r = await rig();
  await r.write([stored({ id: Q1 })]);
  const spoil = (q) => {
    q.state = "dismissed";
    q.questions[0].options[0].label = "changed";
  };
  spoil((await r.tq.read(Q1)).question);
  spoil((await r.tq.listOpen({ strict: true }))[0]);
  const { question } = await r.tq.read(Q1);
  assert.deepEqual([question.state, question.questions[0].options[0].label], ["open", "Add"]);
  assert.equal((await r.tq.listOpen({ strict: true }))[0].questions[0].options[0].label, "Add");
  await r.cleanup();
});

test("strict listOpen and listFacts: open questions newest first without bookkeeping; box cards and open forms", async () => {
  const r = await rig();
  await r.write([
    stored({ id: Q1 }),
    stored({ id: Q2, formID: "frm_2", askedAt: T0 + 1, box: { kind: "merge" } }),
    stored({ id: "tq_3333333333333333", formID: "frm_3", state: "dismissed" }),
  ]);
  const open = await r.tq.listOpen({ strict: true });
  assert.deepEqual(open.map((q) => [q.id, q.state, q.parentSessionID, "formID" in q, "box" in q]), [[Q2, "open", PARENT, false, false], [Q1, "open", PARENT, false, false]]);
  assert.deepEqual(await r.tq.listFacts({ strict: true }), { boxIds: new Set([Q2]), formIds: new Set(["frm_1", "frm_2"]) });
  await r.cleanup();
});
