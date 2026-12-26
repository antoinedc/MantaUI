// The `notify` tool's route (notify by judgment §3.1-§3.3; acceptance 1, 2, 9, 11) with the real router and card push, a real `work_meta`
// ledger and a fake clock. Only the box's lookups (who is calling, what waits, what is on screen) are stand-ins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "./requests/store.mjs";
import { createNotify, createNotifyLedger } from "./notifyRoute.mjs";
import { decisionEntries } from "./work/pingReads.mjs";
import { _deferredMobileTags, _resetPushState, cancelDeferredMobileForTag, fireCard, fireNotify, firePush, flushDeferredMobile, IDLE_AWAY_MS, setDesktopPresence, setDesktopSink, setSendRecorder } from "./push.mjs";
import { _resetFanoutFakesForTest, _setFanoutFakesForTest } from "./push.mjs";

const P = "proj-1";
const QUESTION = { id: "sq_1", state: "open", project: P, sessionID: "ses_chat", parentSessionID: "ses_chat", rootJobId: "", askedAt: 5, questions: [{ question: "Deploy?", options: [{ label: "Yes" }, { label: "No" }] }] };

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), "manta-notify-"));
  const store = createRequestStore({ path: join(dir, "state.sqlite") });
  const w = { status: 200, results: [], tokens: [{ token: "ab".repeat(32) }], attempts: 0, now: 1_800_000_000_000, questions: [QUESTION], kind: "human", project: P, viewing: false, desktop: [], mobile: [], news: [], withdrawn: [] };
  _resetPushState();
  _resetFanoutFakesForTest();
  _setFanoutFakesForTest({
    loadApnsTokens: async () => w.tokens, removeApnsToken: async () => {}, gatewayBase: "https://gateway.test",
    readBoxGatewayIdentity: async () => ({ box_id: "b", gateway_token: "t" }),
    fetchImpl: async (_u, init) => {
      w.attempts++;
      if (w.status !== 200) return { ok: false, status: w.status };
      w.mobile.push(JSON.parse(init.body).payload);
      return { ok: true, json: async () => ({ results: w.results }) };
    },
  });
  const ledger = createNotifyLedger(store.trackerHandle(), () => w.now);
  setSendRecorder(() => ledger.noteSend());
  setDesktopSink((p) => w.desktop.push(p));
  w.notify = createNotify({
    conversationKind: async () => { if (w.kind === "throws") throw new Error("unreadable"); return w.kind; },
    projectOfSession: async () => w.project,
    projectName: async () => "Proj",
    openCards: async () => decisionEntries({ questions: w.questions }),
    isViewing: () => w.viewing,
    send: fireNotify, sendCard: fireCard, ledger,
    news: { refused: (n) => w.news.push(n), withdraw: (c) => w.withdrawn.push(c) },
    log: () => {}, warn: () => {},
  });
  w.call = (args = {}) => w.notify({ message: "Deploy now?", sessionID: "ses_chat", ...args });
  t.after(() => { _resetPushState(); _resetFanoutFakesForTest(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return w;
}

test("a chat notifies its question with the card: one push that can be answered from the lock screen", async (t) => {
  const w = world(t);
  const out = await w.call({ card: "question:sq_1" });
  assert.deepEqual(out, { sent: true, message: "Sent. 1 notification went out in the last 24 hours, this one included." });
  assert.equal(w.mobile.length, 1);
  const p = w.mobile[0];
  assert.deepEqual([p.kind, p.title, p.body, p.tag, p.target], ["decision", "Proj needs you", "Deploy now?", "question-question:sq_1", { kind: "decision", key: "question:sq_1" }]);
  assert.deepEqual([p.answers, p.answerRef, p.confirm, p.source, p.card], [["Yes", "No"], { type: "question", id: "sq_1" }, true, "chat", "question:sq_1"]);
  assert.deepEqual(w.withdrawn, ["question:sq_1"], "the box's news of it is over");
});

test("the same card again, or after the answer: nothing is sent and the reply says why", async (t) => {
  const w = world(t);
  await w.call({ card: "question:sq_1" });
  assert.deepEqual(await w.call({ card: "question:sq_1" }), { sent: false, message: "Not sent: the user was already notified of that question." });
  w.viewing = true; // the card's own answer comes first
  assert.equal((await w.call({ card: "question:sq_1" })).message, "Not sent: the user was already notified of that question.");
  w.questions = [];
  assert.deepEqual(await w.call({ card: "question:sq_1" }), { sent: false, message: "Not sent: that question is already answered." });
  assert.equal(w.mobile.length, 1);
});

test("two calls for one card at once send one push", async (t) => {
  const w = world(t);
  const out = await Promise.all([w.call({ card: "question:sq_1" }), w.call({ card: "question:sq_1" })]);
  assert.deepEqual(out.map((o) => o.sent).sort(), [false, true]);
  assert.equal(w.mobile.length, 1);
});

test("a card of another project is refused", async (t) => {
  const w = world(t);
  w.project = "proj-2";
  assert.deepEqual(await w.call({ card: "question:sq_1" }), { sent: false, message: "Not sent: that card isn't an open question of this project." });
  assert.equal(w.mobile.length, 0);
});

test("while the user looks at the project nothing is sent, unless urgent; a reminder is sent anyway", async (t) => {
  const w = world(t);
  w.viewing = true;
  assert.deepEqual(await w.call(), { sent: false, message: "Not sent: the user is looking at this project now." });
  assert.equal(w.mobile.length, 0);
  await fireNotify({ message: "Reminder", sessionID: "ses_chat", source: "reminder" });
  assert.equal(w.mobile.length, 1);
  assert.equal((await w.call({ urgent: true })).sent, true);
});

test("an urgent card push reaches the phone at once even with the user at the desk", async (t) => {
  const w = world(t);
  setDesktopPresence({ idleSeconds: 0 });
  await w.call({ card: "question:sq_1", urgent: true });
  assert.equal(w.mobile.length, 1);
});

test("a task, routine run or subagent sends nothing; its message goes to the project's chat", async (t) => {
  const w = world(t);
  w.kind = "machine";
  const out = await w.call({ title: "Watch" });
  assert.deepEqual(out, { sent: false, message: "Not sent: only a chat with the user can notify them. This was passed to the project's chat, which decides." });
  assert.equal(w.mobile.length + w.desktop.length, 0);
  assert.deepEqual(w.news, [{ project: P, sessionId: "ses_chat", message: "Deploy now?", title: "Watch", urgent: undefined, card: null }]);
});

test("a session whose kind can't be read still sends", async (t) => {
  const w = world(t);
  for (const kind of ["throws", "unknown"]) {
    w.kind = kind;
    assert.equal((await w.call()).sent, true, kind);
  }
  assert.equal(w.mobile.length, 2);
});

test("the user at the desk: the chat notifies, starts another turn, the user leaves within 30 minutes: the phone gets it", async (t) => {
  const w = world(t);
  setDesktopPresence({ idleSeconds: 0 });
  await w.call({ card: "question:sq_1" });
  await w.call();
  assert.equal(w.mobile.length, 0, "parked while at the desk");
  await firePush({ id: "evt_busy", type: "session.status", properties: { sessionID: "ses_chat", status: { type: "busy" } } });
  // a later question of the same chat is answered with its placeholder at once: that is no answer to these
  await firePush({ id: "evt_placeholder", type: "question.replied", properties: { sessionID: "ses_chat", requestID: "frm_2" } });
  await flushDeferredMobile(Date.now() + IDLE_AWAY_MS + 1000);
  assert.deepEqual(w.mobile.map((p) => p.tag).sort(), ["notify-ses_chat", "question-question:sq_1"]);
});

test("the answer cancels the parked push of its card", async (t) => {
  const w = world(t);
  setDesktopPresence({ idleSeconds: 0 });
  await w.call({ card: "question:sq_1" });
  cancelDeferredMobileForTag("question-question:sq_1");
  assert.deepEqual(_deferredMobileTags(), []);
});

test("the reply counts the last 24 hours only", async (t) => {
  const w = world(t);
  await w.call();
  w.now += 25 * 3_600_000;
  await w.call();
  assert.equal((await w.call()).message, "Sent. 2 notifications went out in the last 24 hours, this one included.");
});

const UNREACHED = { sent: false, message: "Not sent: the phone couldn't be reached. Try again in a few minutes." };

for (const [name, args] of [["with a card", { card: "question:sq_1" }], ["without a card", {}]]) {
  test(`the phone can't be reached, ${name}: nothing is counted or remembered, and a retry sends exactly once`, async (t) => {
    const w = world(t);
    w.status = 503;
    assert.deepEqual(await w.call(args), UNREACHED);
    assert.deepEqual(w.withdrawn, [], "the news stays waiting");
    w.status = 200;
    assert.deepEqual(await w.call(args), { sent: true, message: "Sent. 1 notification went out in the last 24 hours, this one included." });
    assert.equal(w.mobile.length, 1);
    assert.equal(w.attempts, 2);
  });
}

test("every phone refused by Apple is a failed send too; a dead token is no phone", async (t) => {
  const w = world(t);
  w.results = [{ token: "ab".repeat(32), ok: false, prune: false, reason: "TooManyRequests" }];
  assert.deepEqual(await w.call(), UNREACHED);
  w.results = [{ token: "ab".repeat(32), ok: false, prune: true, reason: "Unregistered" }];
  assert.equal((await w.call()).sent, true);
});

test("the phone fails but a desktop got it: that is sent", async (t) => {
  const w = world(t);
  w.status = 503;
  setDesktopPresence({ idleSeconds: 3600 }); // away from the desk: desktop and phone, now
  assert.equal((await w.call({ card: "question:sq_1" })).sent, true);
  assert.equal(w.desktop.length, 1);
});

test("an urgent push with no desktop running and no phone reached is not sent", async (t) => {
  const w = world(t);
  w.status = 503;
  assert.deepEqual(await w.call({ urgent: true }), UNREACHED);
});

test("no phone registered is not a failure: the desktop got it", async (t) => {
  const w = world(t);
  w.tokens = [];
  setDesktopPresence({ idleSeconds: 3600 });
  assert.equal((await w.call({ card: "question:sq_1" })).sent, true);
  assert.equal(w.attempts, 0);
});

test("no phone registered and no desktop running is no failure either", async (t) => {
  const w = world(t);
  w.tokens = [];
  assert.equal((await w.call({ urgent: true })).sent, true);
});
