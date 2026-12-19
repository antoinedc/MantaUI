// S3 (work modes round 9 §3, UI build plan A9.1): only three things ping, with the grouping windows, the wording and the suppression of round 9. The engine is driven by a
// fake clock and fake timers, so every window is exact.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ARTIFACT_WINDOW_MS, DECISION_WINDOW_MS, FAILURE_WAIT_MS, artifactPingOf, createPings } from "./pings.mjs";

function world(over = {}) {
  const w = { now: 1_000_000, sent: [], timers: [], viewingOf: new Set(), titles: {}, ready: new Map() };
  w.pings = createPings({
    send: (p) => { w.sent.push(p); },
    viewing: (project) => w.viewingOf.has(project),
    requestTitle: (k) => w.titles[k] ?? null,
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

test("A9.1 a decision pings once, after its window, worded 'Envie needs you' · the question", async () => {
  const w = world();
  w.pings.decision(ask("q1", "Reels from other accounts on a place page: add a Report button or hide them?"));
  await w.advance(DECISION_WINDOW_MS - 1);
  assert.equal(w.sent.length, 0, "held for the window");
  await w.advance(1);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].kind, "decision");
  assert.equal(w.sent[0].title, "Envie needs you");
  assert.equal(w.sent[0].body, "Reels from other accounts on a place page: add a Report button or hide them?");
  assert.equal(w.sent[0].project, "envie");
});

test("A9.1 two decisions in one project within 2 minutes give ONE ping, 'Envie · 2 decisions need you'", async () => {
  const w = world();
  w.pings.decision(ask("q1", "First?"));
  await w.advance(60_000);
  w.pings.decision(ask("q2", "Second?"));
  await w.advance(DECISION_WINDOW_MS);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].title, "Envie · 2 decisions need you");
  assert.match(w.sent[0].body, /First\?\nSecond\?/);
});

test("A9.1 decisions of two projects are two pings; the same ask told twice is one decision", async () => {
  const w = world();
  w.pings.decision(ask("q1"));
  w.pings.decision(ask("q1"));
  w.pings.decision(ask("q2", "Other?", "ronda"));
  await w.advance(DECISION_WINDOW_MS);
  assert.deepEqual(w.sent.map((p) => p.title).sort(), ["Envie needs you", "Ronda needs you"]);
});

test("A9.1 a decision after the window closed starts the next ping (not folded into the sent one)", async () => {
  const w = world();
  w.pings.decision(ask("q1"));
  await w.advance(DECISION_WINDOW_MS);
  w.pings.decision(ask("q2"));
  await w.advance(DECISION_WINDOW_MS);
  assert.equal(w.sent.length, 2);
  assert.equal(w.sent[1].title, "Envie needs you");
});

test("A9.1 a decision answered inside the window never pings; one of two answered leaves a single ping", async () => {
  const w = world();
  w.pings.decision(ask("q1"));
  await w.advance(30_000);
  w.pings.withdraw("q1");
  await w.advance(DECISION_WINDOW_MS);
  assert.deepEqual(w.sent, []);
  assert.deepEqual(w.pings.held(), { decisions: 0, artifacts: 0 });
  w.pings.decision(ask("q2", "A?"));
  w.pings.decision(ask("q3", "B?"));
  w.pings.withdraw("q2");
  await w.advance(DECISION_WINDOW_MS);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].title, "Envie needs you");
  assert.equal(w.sent[0].body, "B?");
});

test("A9.1 an answered decision that is told again (a stale read) is not announced", async () => {
  const w = world();
  w.pings.decision(ask("q1"));
  w.pings.withdraw("q1");
  assert.equal(w.pings.decision(ask("q1")), false);
  await w.advance(DECISION_WINDOW_MS);
  assert.deepEqual(w.sent, []);
});

test("A9.1 no ping while the founder is looking at that project (checked when the ping falls due); another project still pings", async () => {
  const w = world();
  w.pings.decision(ask("q1"));
  w.pings.decision(ask("q2", "Other?", "ronda"));
  w.viewingOf.add("envie");
  await w.advance(DECISION_WINDOW_MS);
  assert.deepEqual(w.sent.map((p) => p.project), ["ronda"]);
  // the ones suppressed are not announced later either, when the person looks away
  w.viewingOf.clear();
  await w.advance(DECISION_WINDOW_MS * 3);
  assert.equal(w.sent.length, 1);
});

test("A9.1 a lone decision keeps what answers it from the notification; a counted one does not", async () => {
  const w = world();
  w.pings.decision({ ...ask("q1"), sessionId: "ses_1", extras: { requestId: "que_1", answers: ["Yes", "No"] } });
  await w.advance(DECISION_WINDOW_MS);
  assert.equal(w.sent[0].requestId, "que_1");
  assert.equal(w.sent[0].sessionId, "ses_1");
  w.pings.decision({ ...ask("q2"), extras: { requestId: "que_2" } });
  w.pings.decision({ ...ask("q3"), extras: { requestId: "que_3" } });
  await w.advance(DECISION_WINDOW_MS);
  assert.equal("requestId" in w.sent[1], false);
});

test("A9.1 the ping names the Home card it opens", async () => {
  const w = world();
  w.pings.decision({ ...ask("question:tq_1"), cardKey: "question:tq_1" });
  await w.advance(DECISION_WINDOW_MS);
  assert.deepEqual(w.sent[0].target, { kind: "decision", key: "question:tq_1" });
});

// ---- artifacts

const art = (id, requestKey, over = {}) => ({ id, project: "envie", projectName: "Envie", requestKey, title: `File ${id}`, kind: "file", isReady: () => true, ...over });

test("A9.1 an artifact for the person pings once after 5 minutes: 'Ready: TestFlight notes' · 'Envie · text to paste'", async () => {
  const w = world();
  w.pings.artifact(art("a1", "req1", { title: "TestFlight notes", kind: "text" }));
  await w.advance(ARTIFACT_WINDOW_MS - 1);
  assert.equal(w.sent.length, 0);
  await w.advance(1);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].kind, "artifact");
  assert.equal(w.sent[0].title, "Ready: TestFlight notes");
  assert.equal(w.sent[0].body, "Envie · text to paste");
  assert.deepEqual(w.sent[0].target, { kind: "artifact", id: "a1" });
});

test("A9.1 six artifacts of one request within 5 minutes give ONE ping, 'Ready: 6 files for Instagram templates'", async () => {
  const w = world();
  w.titles.req1 = "Instagram templates";
  for (let i = 1; i <= 6; i++) { w.pings.artifact(art(`a${i}`, "req1")); await w.advance(40_000); }
  await w.advance(ARTIFACT_WINDOW_MS);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].title, "Ready: 6 files for Instagram templates");
  assert.equal(w.sent[0].body, "Envie");
});

test("A9.1 artifacts of two requests are two pings, and one request's next artifact waits a whole window after its ping (at most one per request per 5 minutes)", async () => {
  const w = world();
  w.pings.artifact(art("a1", "req1"));
  w.pings.artifact(art("b1", "req2"));
  await w.advance(ARTIFACT_WINDOW_MS);
  assert.equal(w.sent.length, 2);
  w.pings.artifact(art("a2", "req1"));
  await w.advance(ARTIFACT_WINDOW_MS - 1);
  assert.equal(w.sent.length, 2, "not before a full window after it arrived");
  await w.advance(1);
  assert.equal(w.sent.length, 3);
});

test("A9.1 an artifact opened (or dismissed) before its ping is due does not ping; the rest of its request still does", async () => {
  const w = world();
  let aOpen = true;
  w.pings.artifact(art("a1", "req1", { title: "Opened", isReady: () => aOpen }));
  w.pings.artifact(art("a2", "req1", { title: "Still new" }));
  aOpen = false;
  await w.advance(ARTIFACT_WINDOW_MS);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].title, "Ready: Still new");
  w.pings.artifact(art("a3", "req2", { isReady: () => false }));
  await w.advance(ARTIFACT_WINDOW_MS);
  assert.equal(w.sent.length, 1);
});

test("A9.1 no artifact ping while the founder is looking at that project", async () => {
  const w = world();
  w.pings.artifact(art("a1", "req1"));
  w.viewingOf.add("envie");
  await w.advance(ARTIFACT_WINDOW_MS);
  assert.deepEqual(w.sent, []);
});

test("A9.1 only an artifact for the person, not yet seen, asks for a ping; a routine's report does not", () => {
  const row = { id: "art_1", project: "envie", title: "Notes", kind: "text", source: "deliver", itemId: "itm_1" };
  assert.deepEqual(artifactPingOf({ row, requestId: "req_1", forUser: true, seen: false }), { id: "art_1", project: "envie", requestKey: "req_1", title: "Notes", kind: "text" });
  assert.equal(artifactPingOf({ row, requestId: "req_1", forUser: false, seen: false }), null, "made for the agent's own use");
  assert.equal(artifactPingOf({ row, requestId: "req_1", forUser: true, seen: true }), null, "already seen (the backfill)");
  assert.equal(artifactPingOf({ row: { ...row, source: "routine" }, forUser: true, seen: false }), null, "the routine's own notify setting decides");
  assert.equal(artifactPingOf({ row, forUser: true, seen: false }).requestKey, "itm_1", "no request: its task");
  assert.equal(artifactPingOf({ row: { ...row, itemId: undefined }, sessionId: "ses_1", forUser: true, seen: false }).requestKey, "ses_1");
});

// ---- failures

test("A9.1 a failure pings now, once per run, worded 'Ronda: a check failed' · '<task> didn't finish. Nobody has picked it up.'", async () => {
  const w = world();
  assert.equal(await w.pings.failure({ runId: "job_1", project: "ronda", projectName: "Ronda", title: "Follow-up PR fix live check", itemId: "itm_1", number: 12 }), true);
  assert.equal(w.sent[0].kind, "failure");
  assert.equal(w.sent[0].title, "Ronda: a check failed");
  assert.equal(w.sent[0].body, "Follow-up PR fix live check didn't finish. Nobody has picked it up.");
  assert.deepEqual(w.sent[0].target, { kind: "failure", itemId: "itm_1", number: 12, runId: "job_1" });
  assert.equal(await w.pings.failure({ runId: "job_1", project: "ronda", projectName: "Ronda", title: "x" }), false, "the same run is never announced twice");
  assert.equal(w.sent.length, 1);
});

test("A9.1 no failure ping while the founder is looking at that project", async () => {
  const w = world();
  w.viewingOf.add("ronda");
  assert.equal(await w.pings.failure({ runId: "job_1", project: "ronda", projectName: "Ronda", title: "T" }), false);
  assert.deepEqual(w.sent, []);
});

test("the windows are the ones round 9 names", () => {
  assert.equal(DECISION_WINDOW_MS, 2 * 60_000);
  assert.equal(ARTIFACT_WINDOW_MS, 5 * 60_000);
  assert.equal(FAILURE_WAIT_MS, 10 * 60_000);
});

test("a send that fails is warned about, never thrown, and the engine goes on", async () => {
  const warned = [];
  const w = world({ send: () => { throw new Error("gateway down"); }, warn: (...a) => warned.push(a.join(" ")) });
  w.pings.decision(ask("q1"));
  await w.advance(DECISION_WINDOW_MS);
  assert.match(warned[0], /couldn't send the decision ping.*gateway down/);
  w.pings.decision(ask("q2"));
  assert.equal(w.pings.held().decisions, 1);
});
