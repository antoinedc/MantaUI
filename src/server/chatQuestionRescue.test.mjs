// The two safety nets for a chat's question (spec 2026-12-17-unattended-work-reliability §4.D2, §4.D3). Every outside read is a fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAbortedQuestionKeeper, createMissedQuestionSweep } from "./chatQuestionRescue.mjs";

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const tick = () => new Promise((r) => setImmediate(r));
const FORM = (over = {}) => ({ id: "frm_1", sessionID: "ses_lead", metadata: { kind: "question", tool: { messageID: "msg_1", id: "call_1" } }, fields: [], ...over });
const ABORTED = (over = {}) => ({ type: "session.tool.failed", data: { sessionID: "ses_lead", id: "call_1", error: { type: "aborted", message: "Tool execution interrupted" }, ...over } });
const quiet = { warn: () => {}, info: () => {} };

function keeper({ keep = async () => true } = {}) {
  const state = { now: T0, kept: [], warn: [] };
  const k = createAbortedQuestionKeeper({
    keep: async (f) => (state.kept.push(f.id), keep(f)),
    now: () => state.now,
    log: { warn: (l) => state.warn.push(l) },
  });
  return { k, state };
}

test("D3: a question the box could not capture, whose turn then dies (its tool call fails as aborted), is kept from the form the box already received", async () => {
  const { k, state } = keeper();
  k.noteUncaptured(FORM());
  k.observe(ABORTED());
  await tick();
  assert.deepEqual(state.kept, ["frm_1"]);
  k.observe(ABORTED());
  await tick();
  assert.deepEqual(state.kept, ["frm_1"], "kept once");
});

test("D3: the user's own dismissal is not a dead turn — nothing is kept; neither is another call, another session, an answered form or a tool error that isn't an abort", async () => {
  const { k, state } = keeper();
  k.noteUncaptured(FORM());
  k.observe(ABORTED({ error: { type: "aborted", message: "The user dismissed this question" } }));
  k.noteUncaptured(FORM());
  k.observe(ABORTED({ id: "call_other" }));
  k.observe(ABORTED({ sessionID: "ses_other" }));
  k.observe(ABORTED({ error: { type: "failed", message: "boom" } }));
  await tick();
  assert.deepEqual(state.kept, []);
  k.noteUncaptured(FORM());
  k.observe({ type: "form.replied", data: { id: "frm_1", sessionID: "ses_lead" } });
  k.observe(ABORTED());
  await tick();
  assert.deepEqual(state.kept, [], "a form someone answered is not the turn's to lose");
});

test("D3: a form with no tool call id can't be matched to its turn and is not remembered; old ones are forgotten; the memory is bounded", async () => {
  const { k, state } = keeper();
  k.noteUncaptured(FORM({ metadata: { kind: "question" } }));
  k.observe(ABORTED());
  k.noteUncaptured(FORM());
  state.now = T0 + 25 * 60 * MIN; // a day and an hour later: the turn it belonged to is long over
  k.noteUncaptured(FORM({ id: "frm_2", metadata: { kind: "question", tool: { id: "call_2" } } }));
  k.observe(ABORTED());
  await tick();
  assert.deepEqual(state.kept, []);
  const small = createAbortedQuestionKeeper({ keep: async (f) => (state.kept.push(f.id), true), max: 2, now: () => T0, log: quiet });
  for (const n of [1, 2, 3]) small.noteUncaptured(FORM({ id: `frm_${n}`, metadata: { kind: "question", tool: { id: `call_${n}` } } }));
  small.observe(ABORTED({ id: "call_1" }));
  small.observe(ABORTED({ id: "call_3" }));
  await tick();
  assert.deepEqual(state.kept, ["frm_3"], "the oldest was dropped");
});

test("D3: a keep that fails or throws is logged, never thrown into the event pump", async () => {
  const a = keeper({ keep: async () => false });
  a.k.noteUncaptured(FORM());
  a.k.observe(ABORTED());
  await tick();
  assert.equal(a.state.warn.length, 1);
  const b = keeper({ keep: async () => { throw new Error("store unreadable"); } });
  b.k.noteUncaptured(FORM());
  b.k.observe(ABORTED());
  await tick();
  assert.match(b.state.warn[0], /store unreadable/);
});

function sweepRig({ forms = [FORM()], captured = new Set(), owned = new Set(), capture = async () => true } = {}) {
  const state = { now: T0, forms, captured, owned, taken: [], info: [], warn: [], sessions: null, readFails: null };
  const sweep = createMissedQuestionSweep({
    listSessionIds: async () => state.sessions ?? [...new Set(state.forms.map((f) => f.sessionID))],
    listForms: async (sid) => {
      if (state.readFails?.has(sid)) throw new Error("opencode is down");
      return state.forms.filter((f) => f.sessionID === sid);
    },
    isOwned: (sid) => state.owned.has(sid),
    isCaptured: async (id) => state.captured.has(id),
    capture: async (f) => (state.taken.push(f.id), capture(f)),
    now: () => state.now,
    log: { info: (l) => state.info.push(l), warn: (l) => state.warn.push(l) },
  });
  return { sweep, state };
}

test("AC-D2: a pending question form the box never captured is captured by the sweep once it has been pending for a minute — and one line says so", async () => {
  const { sweep, state } = sweepRig();
  await sweep.run();
  assert.deepEqual(state.taken, [], "first seen: it may be being captured right now");
  state.now = T0 + 30_000;
  await sweep.run();
  assert.deepEqual(state.taken, [], "still younger than a minute");
  state.now = T0 + 61_000;
  await sweep.run();
  assert.deepEqual(state.taken, ["frm_1"]);
  assert.deepEqual(state.info, ["[supervise] capture-sweep form=frm_1"]);
});

test("D2: a form that already has a stored question, one a job or a trial owns, or one that is gone is never captured by the sweep", async () => {
  const { sweep, state } = sweepRig({ forms: [FORM(), FORM({ id: "frm_job", sessionID: "ses_job" })], captured: new Set(["frm_1"]), owned: new Set(["ses_job"]) });
  await sweep.run();
  state.now = T0 + 5 * MIN;
  await sweep.run();
  assert.deepEqual(state.taken, []);
  state.captured.clear();
  await sweep.run();
  state.forms = []; // answered meanwhile
  state.now = T0 + 6 * MIN;
  await sweep.run();
  assert.deepEqual(state.taken, [], "the form it had seen is gone: forgotten, not captured");
});

test("D2: a form the box declined to capture (a 4th open question) is looked at again only every 5 minutes; a capture that throws doesn't stop the others", async () => {
  const { sweep, state } = sweepRig({ forms: [FORM(), FORM({ id: "frm_2", sessionID: "ses_b" })], capture: async (f) => { if (f.id === "frm_2") throw new Error("read failed"); return false; } });
  await sweep.run();
  state.now = T0 + 61_000;
  await sweep.run();
  assert.deepEqual(state.taken, ["frm_1", "frm_2"]);
  assert.equal(state.warn.length, 1);
  state.now = T0 + 2 * MIN;
  await sweep.run();
  assert.equal(state.taken.filter((x) => x === "frm_1").length, 1, "frm_1 was declined 1 minute ago: not tried again yet");
  state.now = T0 + 7 * MIN;
  await sweep.run();
  assert.equal(state.taken.filter((x) => x === "frm_1").length, 2);
  assert.deepEqual(state.info, [], "nothing was captured");
});

test("D2: a session whose forms can't be read is skipped (logged) without stopping the others, and what the box already knew about its form is not forgotten meanwhile", async () => {
  const { sweep, state } = sweepRig({ forms: [FORM(), FORM({ id: "frm_2", sessionID: "ses_b" })] });
  await sweep.run(); // both seen at T0
  state.readFails = new Set(["ses_lead"]);
  state.now = T0 + 30_000;
  await sweep.run();
  assert.equal(state.warn.length, 1);
  state.now = T0 + 61_000;
  await sweep.run();
  assert.deepEqual(state.taken, ["frm_2"], "the readable one was captured; the other session is skipped");
  state.readFails = new Set();
  state.now = T0 + 62_000;
  await sweep.run();
  assert.deepEqual(state.taken, ["frm_2", "frm_1"], "frm_1 had been pending since T0: taken as soon as it can be read");
});

test("D2: while the forms can't be read, the sweep says so at most once every 10 minutes, however many sessions and sweeps fail", async () => {
  const { sweep, state } = sweepRig({ forms: [FORM(), FORM({ id: "frm_2", sessionID: "ses_b" })] });
  state.readFails = new Set(["ses_lead", "ses_b"]);
  for (let t = 0; t < 10 * MIN; t += 30_000) {
    state.now = T0 + t;
    await sweep.run();
  }
  assert.deepEqual(state.warn, ["[task-questions] the capture sweep couldn't read the forms of ses_lead: opencode is down"]);
  state.now = T0 + 10 * MIN;
  await sweep.run();
  assert.equal(state.warn.length, 2, "still failing 10 minutes on: said again");
});

test("D3: a reply naming another session and this form's id does not forget the form", async () => {
  const { k, state } = keeper();
  k.noteUncaptured(FORM());
  k.observe({ type: "form.replied", data: { id: "frm_1", sessionID: "ses_other" } });
  k.observe(ABORTED());
  await tick();
  assert.deepEqual(state.kept, ["frm_1"]);
});
