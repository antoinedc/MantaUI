// The box's own decision ping (work modes round 9 §3; notify by judgment §3.6): the grouping window, the wording and the suppression. The engine is driven by a
// fake clock and fake timers, so every window is exact.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DECISION_WINDOW_MS, RECHECK_MS, createPings } from "./pings.mjs";

function world(over = {}) {
  const w = { now: 1_000_000, sent: [], timers: [], viewingOf: new Set(), onSent: [] };
  w.pings = createPings({
    send: (p) => { w.sent.push(p); },
    viewing: (project) => w.viewingOf.has(project),
    onSent: (items) => w.onSent.push(items.map((i) => i.id)),
    now: () => w.now,
    setTimer: (fn, ms) => { const t = { fn, at: w.now + ms, cancelled: false, unref() {} }; w.timers.push(t); return t; },
    clearTimer: (t) => { t.cancelled = true; },
    warn: () => {},
    ...over,
  });
  /** Moves the clock forward and fires every timer that falls due, in order. */
  w.advance = async (ms) => {
    const end = w.now + ms;
    for (;;) {
      const due = w.timers.filter((t) => !t.cancelled && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.cancelled = true;
      w.now = due.at;
      await due.fn();
    }
    w.now = end;
  };
  return w;
}
const ask = (id, text = "Ship it?", project = "envie") => ({ id, project, projectName: project === "envie" ? "Envie" : "Ronda", text });

test("A9.1 the first decision of a project pings AT ONCE: 'Envie needs you' · the question", async () => {
  const w = world();
  w.pings.decision(ask("q1", "Reels from other accounts on a place page: add a Report button or hide them?"));
  assert.equal(w.sent.length, 1, "no wait: a blocked job must not wait for its first ping");
  assert.equal(w.sent[0].kind, "decision");
  assert.equal(w.sent[0].title, "Envie needs you");
  assert.equal(w.sent[0].body, "Reels from other accounts on a place page: add a Report button or hide them?");
  assert.equal(w.sent[0].project, "envie");
});

test("A9.1 decisions that follow inside 2 minutes of a ping are held and sent as ONE ping, 'Envie · 2 decisions need you'", async () => {
  const w = world();
  w.pings.decision(ask("q1", "First?"));
  await w.advance(30_000);
  w.pings.decision(ask("q2", "Second?"));
  await w.advance(30_000);
  w.pings.decision(ask("q3", "Third?"));
  assert.equal(w.sent.length, 1, "the follow-ups wait for the window to close");
  await w.advance(DECISION_WINDOW_MS - 60_000 - 1);
  assert.equal(w.sent.length, 1);
  await w.advance(1);
  assert.equal(w.sent.length, 2);
  assert.equal(w.sent[1].title, "Envie · 2 decisions need you");
  assert.match(w.sent[1].body, /Second\?\nThird\?/);
});

test("A9.1 a lone follow-up is worded as one decision; a project pings at most once per window", async () => {
  const w = world();
  w.pings.decision(ask("q1"));
  w.pings.decision(ask("q2", "Next?"));
  await w.advance(DECISION_WINDOW_MS);
  assert.equal(w.sent[1].title, "Envie needs you");
  w.pings.decision(ask("q3", "Again?")); // the follow-up's own ping opened a new window
  await w.advance(DECISION_WINDOW_MS - 1);
  assert.equal(w.sent.length, 2);
  await w.advance(1);
  assert.equal(w.sent.length, 3);
});

test("A9.1 decisions of two projects are two pings, each at once; the same ask told twice is one decision", async () => {
  const w = world();
  w.pings.decision(ask("q1"));
  w.pings.decision(ask("q1"));
  w.pings.decision(ask("q2", "Other?", "ronda"));
  assert.deepEqual(w.sent.map((p) => p.title).sort(), ["Envie needs you", "Ronda needs you"]);
});

test("A9.1 a decision after the window closed is a first again: it pings at once", async () => {
  const w = world();
  w.pings.decision(ask("q1"));
  await w.advance(DECISION_WINDOW_MS);
  w.pings.decision(ask("q2"));
  assert.equal(w.sent.length, 2);
});

test("A9.1 a follow-up answered inside the window never pings; one of two answered leaves a single ping", async () => {
  const w = world();
  w.pings.decision(ask("q1"));
  w.pings.decision(ask("q2"));
  await w.advance(30_000);
  w.pings.withdraw("q2");
  await w.advance(DECISION_WINDOW_MS);
  assert.equal(w.sent.length, 1);
  assert.equal(w.pings.held(), 0);
  w.pings.decision(ask("q3", "A?")); // (the window is over: a first again, at once)
  w.pings.decision(ask("q4", "B?"));
  w.pings.decision(ask("q5", "C?"));
  w.pings.decision(ask("q6", "D?"));
  w.pings.withdraw("q4");
  await w.advance(DECISION_WINDOW_MS);
  assert.equal(w.sent.at(-1).title, "Envie · 2 decisions need you");
  assert.equal(w.sent.at(-1).body, "C?\nD?");
});

test("A9.1 an answered decision that is told again (a stale read) is not announced", async () => {
  const w = world();
  w.pings.withdraw("q1");
  assert.equal(w.pings.decision(ask("q1")), false);
  assert.deepEqual(w.sent, []);
});

test("A9.1 while the founder is looking at that project a decision is HELD, not dropped: it goes out once they stop looking", async () => {
  const w = world();
  w.viewingOf.add("envie");
  w.pings.decision(ask("q1"));
  w.pings.decision(ask("q2", "Other?", "ronda"));
  assert.deepEqual(w.sent.map((p) => p.project), ["ronda"], "another project still pings at once");
  await w.advance(RECHECK_MS * 5);
  assert.equal(w.sent.length, 1, "still looking: still held");
  assert.equal(w.pings.held(), 1);
  w.viewingOf.clear();
  await w.advance(RECHECK_MS);
  assert.equal(w.sent.length, 2);
  assert.equal(w.sent[1].title, "Envie needs you");
  await w.advance(DECISION_WINDOW_MS * 3);
  assert.equal(w.sent.length, 2, "and only once");
});

test("A9.1 a decision answered while it was held (the founder was looking) never pings", async () => {
  const w = world();
  w.viewingOf.add("envie");
  w.pings.decision(ask("q1"));
  await w.advance(RECHECK_MS * 3);
  w.pings.withdraw("q1");
  w.viewingOf.clear();
  await w.advance(RECHECK_MS * 3);
  assert.deepEqual(w.sent, []);
});

test("A9.1 decisions held while looking go out as one ping, with those that came meanwhile", async () => {
  const w = world();
  w.viewingOf.add("envie");
  w.pings.decision(ask("q1", "A?"));
  await w.advance(10_000);
  w.pings.decision(ask("q2", "B?"));
  w.viewingOf.clear();
  await w.advance(RECHECK_MS);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].title, "Envie · 2 decisions need you");
});

test("A9.1 a lone decision keeps what answers it from the notification and the chat it was asked in; a counted one lands in its first chat without the buttons", async () => {
  const w = world();
  w.pings.decision({ ...ask("q1"), sessionId: "ses_1", extras: { requestId: "que_1", answers: ["Yes", "No"] } });
  assert.equal(w.sent[0].requestId, "que_1");
  assert.equal(w.sent[0].sessionId, "ses_1");
  await w.advance(DECISION_WINDOW_MS);
  w.pings.decision({ ...ask("q2"), sessionId: "ses_2", extras: { requestId: "que_2" } });
  w.pings.decision({ ...ask("q3"), sessionId: "ses_3", extras: { requestId: "que_3" } });
  w.pings.decision({ ...ask("q4"), sessionId: "ses_4", extras: { requestId: "que_4" } });
  await w.advance(DECISION_WINDOW_MS);
  const grouped = w.sent.at(-1);
  assert.equal("requestId" in grouped, false);
  assert.equal(grouped.sessionId, "ses_3", "the first of the group's own chat");
});

test("A9.1 the ping names the Home card it opens", async () => {
  const w = world();
  w.pings.decision({ ...ask("question:tq_1"), cardKey: "question:tq_1" });
  assert.deepEqual(w.sent[0].target, { kind: "decision", key: "question:tq_1" });
});


test("the window is the one round 9 names", () => {
  assert.equal(DECISION_WINDOW_MS, 2 * 60_000);
});

test("a send that fails is warned about, never thrown, and the engine goes on", async () => {
  const warned = [];
  const w = world({ send: () => { throw new Error("gateway down"); }, warn: (...a) => warned.push(a.join(" ")) });
  w.pings.decision(ask("q1"));
  assert.match(warned[0], /couldn't send the decision ping.*gateway down/);
  w.pings.decision(ask("q2")); // (the engine goes on: a follow-up is held for the window as usual)
  assert.equal(w.pings.held(), 1);
});

test("iPhone app C4: a group of decisions is time-sensitive when one of them is, and carries no answers", async () => {
  const w = world();
  w.pings.decision(ask("q1"));
  w.pings.decision({ ...ask("q2"), extras: { answerRef: { type: "question", id: "q2" } } });
  w.pings.decision({ ...ask("q3"), extras: { timeSensitive: true } });
  await w.advance(DECISION_WINDOW_MS);
  assert.equal(w.sent[1].timeSensitive, true);
  assert.equal("answerRef" in w.sent[1], false);
});

test("a withdrawal naming another chat than the decision's leaves it to be announced", async () => {
  const w = world();
  w.pings.decision({ ...ask("q1"), sessionId: "ses_a" });
  w.pings.decision({ ...ask("q2", "Second?"), sessionId: "ses_a" });
  w.pings.withdraw("q2", "ses_other");
  await w.advance(DECISION_WINDOW_MS);
  assert.equal(w.sent.length, 2);
  assert.equal(w.sent[1].body, "Second?");
});

test("a decision whose send reached nobody can be handed in again; one that went out is told once and never again", async () => {
  let reach = false;
  const w = world({ send: (p) => { w.sent.push(p); return reach ? {} : { unreached: true }; } });
  w.pings.decision(ask("q1"));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.onSent, [], "nobody got it");
  reach = true;
  await w.advance(DECISION_WINDOW_MS);
  assert.equal(w.pings.decision(ask("q1")), true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.onSent, [["q1"]]);
  assert.equal(w.pings.decision(ask("q1")), false);
  w.pings.reopen(["q1"]);
  assert.equal(w.pings.decision(ask("q1")), false, "it went out: open again or not, it is not sent twice");
  assert.equal(w.sent.length, 2);
});

test("a withdrawn decision is refused only until it is open again", async () => {
  const w = world();
  w.viewingOf.add("envie");
  w.pings.decision(ask("q1"));
  w.pings.withdraw("q1");
  assert.equal(w.pings.decision(ask("q1")), false);
  w.pings.reopen(["q1"]);
  assert.equal(w.pings.decision(ask("q1")), true);
  w.viewingOf.clear();
  await w.advance(RECHECK_MS);
  assert.equal(w.sent.length, 1);
});

test("a held decision that a chat takes over, or that was notified meanwhile, is not sent", async () => {
  const w = world();
  w.viewingOf.add("envie");
  let wanted = true;
  w.pings.decision(ask("q1"));
  w.pings.decision({ ...ask("q2"), isWanted: () => wanted });
  w.pings.release("q1");
  wanted = false;
  w.viewingOf.clear();
  await w.advance(RECHECK_MS);
  assert.deepEqual(w.sent, []);
});

test("a ping of the box's own questions names each card", async () => {
  const w = world();
  w.viewingOf.add("envie");
  for (const id of ["q1", "q2"]) w.pings.decision({ ...ask(id), extras: { source: "no-chat" } });
  w.viewingOf.clear();
  await w.advance(RECHECK_MS);
  assert.deepEqual(w.sent[0].cards, ["q1", "q2"]);
  assert.equal(w.sent[0].source, "no-chat");
});
