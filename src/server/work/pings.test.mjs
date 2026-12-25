// S3 (work modes round 9 §3, UI build plan A9.1): only three things ping, with the grouping windows, the wording and the suppression of round 9. The engine is driven by a
// fake clock and fake timers, so every window is exact.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ARTIFACT_WINDOW_MS, DECISION_WINDOW_MS, FAILURE_WAIT_MS, RECHECK_MS, artifactPingOf, createPings } from "./pings.mjs";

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
  assert.deepEqual(w.pings.held(), { decisions: 0, artifacts: 0, failures: 0 });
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
  assert.deepEqual(w.pings.held(), { decisions: 1, artifacts: 0, failures: 0 });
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

test("A9.1 an artifact due while the founder is looking at its project is HELD and goes out when they stop; opened meanwhile, it never does", async () => {
  const w = world();
  let open = true;
  w.pings.artifact(art("a1", "req1"));
  w.pings.artifact(art("b1", "req2", { isReady: () => open }));
  w.viewingOf.add("envie");
  await w.advance(ARTIFACT_WINDOW_MS + RECHECK_MS * 4);
  assert.deepEqual(w.sent, []);
  assert.equal(w.pings.held().artifacts, 2);
  open = false; // the founder opened b1 (they were looking)
  w.viewingOf.clear();
  await w.advance(RECHECK_MS);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].title, "Ready: File a1");
  assert.deepEqual(w.pings.held(), { decisions: 0, artifacts: 0, failures: 0 });
});

test("A9.1 only an artifact for the person, not yet seen, asks for a ping", () => {
  const row = { id: "art_1", project: "envie", title: "Notes", kind: "text", source: "deliver", itemId: "itm_1" };
  assert.deepEqual(artifactPingOf({ row, requestId: "req_1", forUser: true, seen: false }), { id: "art_1", project: "envie", requestKey: "req_1", title: "Notes", kind: "text" });
  assert.equal(artifactPingOf({ row, requestId: "req_1", forUser: false, seen: false }), null, "made for the agent's own use");
  assert.equal(artifactPingOf({ row, requestId: "req_1", forUser: true, seen: true }), null, "already seen (the backfill)");
  assert.equal(artifactPingOf({ row, forUser: true, seen: false }).requestKey, "itm_1", "no request: its task");
  assert.equal(artifactPingOf({ row: { ...row, itemId: undefined }, sessionId: "ses_1", forUser: true, seen: false }).requestKey, "ses_1");
});

// ---- a routine's report (S3: the report pings once through the Ready rule, under the routine's name)

const reportRow = { id: "art_r1", project: "ronda", title: "Signups up 18%", kind: "report", source: "routine" };
const asRoutine = { title: "Daily pulse", requestKey: "routine:rtn1" };

test("S3 a routine's findings report pings as 'Ready: <routine name>' · '<Project> · report to read', after the 5-minute window", async () => {
  const w = world();
  const ask = artifactPingOf({ row: reportRow, forUser: true, seen: false, ping: asRoutine });
  assert.deepEqual(ask, { id: "art_r1", project: "ronda", requestKey: "routine:rtn1", title: "Daily pulse", kind: "report" });
  w.pings.artifact({ ...ask, projectName: "Ronda" });
  await w.advance(ARTIFACT_WINDOW_MS - 1);
  assert.equal(w.sent.length, 0);
  await w.advance(1);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].title, "Ready: Daily pulse");
  assert.equal(w.sent[0].body, "Ronda · report to read");
  assert.deepEqual(w.sent[0].target, { kind: "artifact", id: "art_r1" });
});

test("S3 a routine whose notify setting makes no ping (`ping: false`) asks for none", () => {
  assert.equal(artifactPingOf({ row: reportRow, forUser: true, seen: false, ping: false }), null);
});

test("S3 a report already opened when its ping falls due is dropped; two runs of one routine inside the window are ONE ping (the newer report)", async () => {
  const w = world();
  let opened = false;
  w.pings.artifact({ ...artifactPingOf({ row: reportRow, forUser: true, seen: false, ping: asRoutine }), projectName: "Ronda", isReady: () => !opened });
  opened = true;
  await w.advance(ARTIFACT_WINDOW_MS);
  assert.deepEqual(w.sent, [], "opened: nothing to announce");
  const older = { ...reportRow, id: "art_r2" }, newer = { ...reportRow, id: "art_r3", title: "Newer" };
  w.pings.artifact({ ...artifactPingOf({ row: older, forUser: true, seen: false, ping: asRoutine }), projectName: "Ronda", isReady: () => false }); // superseded by the newer one
  await w.advance(60_000);
  w.pings.artifact({ ...artifactPingOf({ row: newer, forUser: true, seen: false, ping: asRoutine }), projectName: "Ronda" });
  await w.advance(ARTIFACT_WINDOW_MS);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].title, "Ready: Daily pulse");
  assert.deepEqual(w.sent[0].target, { kind: "artifact", id: "art_r3" });
});

// ---- failures

const fail = (runId, title, over = {}) => ({ runId, title, itemId: `itm_${runId}`, number: 12, isOpen: () => true, ...over });

test("A9.1 a failure pings now, once per run, worded 'Ronda: a check failed' · '<task> didn't finish. Nobody has picked it up.'", async () => {
  const w = world();
  assert.equal(await w.pings.failures({ project: "ronda", projectName: "Ronda", runs: [fail("job_1", "Follow-up PR fix live check")] }), true);
  assert.equal(w.sent[0].kind, "failure");
  assert.equal(w.sent[0].title, "Ronda: a check failed");
  assert.equal(w.sent[0].body, "Follow-up PR fix live check didn't finish. Nobody has picked it up.");
  assert.deepEqual(w.sent[0].target, { kind: "failure", itemId: "itm_job_1", number: 12, runId: "job_1" });
  assert.equal(await w.pings.failures({ project: "ronda", projectName: "Ronda", runs: [fail("job_1", "x")] }), false, "the same run is never announced twice");
  assert.equal(w.sent.length, 1);
});

test("A9.1 several failures of one project in one scan are ONE ping, 'Envie · 3 checks failed'; another project's is its own", async () => {
  const w = world();
  await w.pings.failures({ project: "envie", projectName: "Envie", runs: [fail("j1", "Reels check"), fail("j2", "Map check"), fail("j3", "Login check")] });
  await w.pings.failures({ project: "ronda", projectName: "Ronda", runs: [fail("j4", "Pulse")] });
  assert.equal(w.sent.length, 2);
  assert.equal(w.sent[0].title, "Envie · 3 checks failed");
  assert.equal(w.sent[0].body, "Reels check\nMap check\nLogin check\nNobody has picked them up.");
  assert.equal(w.sent[1].title, "Ronda: a check failed");
});

test("A9.1 a failure due while the founder is looking at its project is HELD and goes out when they stop, folded with the others; one picked up meanwhile is dropped", async () => {
  const w = world();
  let pickedUp = false;
  w.viewingOf.add("ronda");
  assert.equal(await w.pings.failures({ project: "ronda", projectName: "Ronda", runs: [fail("j1", "A"), fail("j2", "B", { isOpen: () => !pickedUp })] }), false);
  await w.pings.failures({ project: "ronda", projectName: "Ronda", runs: [fail("j3", "C")] }); // a later scan's, same project: one batch
  await w.advance(RECHECK_MS * 6);
  assert.deepEqual(w.sent, []);
  assert.equal(w.pings.held().failures, 3);
  pickedUp = true;
  w.viewingOf.clear();
  await w.advance(RECHECK_MS);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].title, "Ronda · 2 checks failed");
  assert.equal(w.pings.held().failures, 0);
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
  assert.match(warned[0], /couldn't send the decision ping.*gateway down/);
  w.pings.decision(ask("q2")); // (the engine goes on: a follow-up is held for the window as usual)
  assert.equal(w.pings.held().decisions, 1);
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
