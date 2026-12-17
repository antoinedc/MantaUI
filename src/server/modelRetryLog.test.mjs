import test from "node:test";
import assert from "node:assert/strict";
import { createModelRetryLog } from "./modelRetryLog.mjs";

// The raw V2 events as opencode 2.0.30 emits them (recorded from the pinned binary; scripts/opencode-v2/model-retry.e2e.mjs).
const T0 = 1_000_000;
const stepStarted = (sid, msg, created = T0) => ({ type: "session.step.started", created, data: { sessionID: sid, assistantMessageID: msg, model: { id: "default", providerID: "voskaai" } } });
const retry = (sid, msg, attempt, created, waitMs, error) => ({
  type: "session.retry.scheduled",
  created,
  data: { sessionID: sid, assistantMessageID: msg, attempt, at: created + waitMs, error: error ?? { type: "provider.internal", message: "Overloaded", status: 529 } },
});
const stepFailed = (sid, msg, error) => ({ type: "session.step.failed", data: { sessionID: sid, assistantMessageID: msg, error } });
const stepEnded = (sid, msg, created) => ({ type: "session.step.ended", created, data: { sessionID: sid, assistantMessageID: msg, finish: "stop" } });
const exec = (type, sid, error) => ({ type: `session.execution.${type}`, data: { sessionID: sid, ...(error ? { error } : {}) } });

function setup(opts = {}) {
  const lines = [];
  const warns = [];
  const log = createModelRetryLog({ log: (l) => lines.push(l), warn: (...a) => warns.push(a.join(" ")), kindOf: async () => "chat", ...opts });
  const feed = async (...evts) => {
    for (const e of evts) await log.observeRaw(e);
  };
  return { log, lines, warns, feed };
}

test("500, 500, then a normal end: one line per retry and one recovered line", async () => {
  const { lines, feed } = setup();
  const e500 = { type: "provider.internal", message: "mock fault 500", status: 500 };
  await feed(
    exec("started", "s1"),
    stepStarted("s1", "m1"),
    retry("s1", "m1", 2, T0 + 100, 2000, e500),
    stepStarted("s1", "m1", T0 + 2100),
    retry("s1", "m1", 3, T0 + 2200, 4300, e500),
    stepStarted("s1", "m1", T0 + 6500),
    stepEnded("s1", "m1", T0 + 6600),
    exec("succeeded", "s1"),
  );
  assert.deepEqual(lines, [
    '[model-retry] session=s1 kind=chat provider=voskaai model=default attempt=2 status=500 type=provider.internal wait=2s msg="mock fault 500"',
    '[model-retry] session=s1 kind=chat provider=voskaai model=default attempt=3 status=500 type=provider.internal wait=4.3s msg="mock fault 500"',
    "[model-retry] recovered session=s1 retries=2 after=6.5s",
  ]);
});

test("a retry, then the step fails and the turn ends with that error: one gave-up line", async () => {
  const { lines, feed } = setup();
  const err = { type: "provider.internal", message: "origin unreachable", status: 530 };
  await feed(stepStarted("s1", "m1"), retry("s1", "m1", 2, T0, 2000, err), stepStarted("s1", "m1"), stepFailed("s1", "m1", err), exec("failed", "s1", err));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /attempt=2 status=530 type=provider.internal/);
  assert.equal(lines[1], "[model-retry] gave-up session=s1 retries=1 type=provider.internal status=530");
});

test("a drop after output: the failed step is kept and a new step starts: one continued line, and the incident is closed", async () => {
  const { log, lines, feed } = setup();
  const drop = { type: "provider.transport", message: "Connection lost while reading the response: ECONNRESET", status: 200 };
  await feed(stepStarted("s1", "m1"), stepFailed("s1", "m1", drop), retry("s1", "m1", 2, T0, 2500, drop), stepStarted("s1", "m2", T0 + 2500));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /attempt=2 status=- type=provider.transport wait=2.5s msg="Connection lost while reading the response: ECONNRESET"/);
  assert.equal(lines[1], "[model-retry] continued session=s1 retries=1");
  assert.equal(log._sizes().incidents, 0);
  await feed(stepEnded("s1", "m2", T0 + 3000)); // the continuation's own end is not a second outcome
  assert.equal(lines.length, 2);
});

test("a Stop during the wait is its own outcome", async () => {
  const { lines, feed } = setup();
  await feed(stepStarted("s1", "m1"), retry("s1", "m1", 2, T0, 2000), exec("interrupted", "s1"));
  assert.equal(lines[1], "[model-retry] interrupted session=s1 retries=1");
});

test("a session with no retry gets no line and no state: failures, ends and unknown events are ignored", async () => {
  const { log, lines, feed } = setup();
  await feed(
    stepStarted("quiet", "m1"),
    stepFailed("quiet", "m1", { type: "provider.invalid-request", message: "bad", status: 400 }),
    exec("failed", "quiet", { type: "provider.invalid-request", status: 400 }),
    stepEnded("quiet", "m2"),
    exec("succeeded", "quiet"),
    { type: "session.text.ended", data: { sessionID: "quiet" } },
    { type: "installation.updated", data: {} },
    null,
    {},
  );
  assert.deepEqual(lines, []);
  assert.equal(log._sizes().incidents, 0);
});

test("state is dropped when the turn ends, however it ends, and when the session is deleted", async () => {
  const { log, feed } = setup();
  for (const [sid, end] of [["a", exec("failed", "a", { type: "provider.internal" })], ["b", exec("interrupted", "b")], ["c", exec("succeeded", "c")], ["d", { type: "session.deleted", data: { sessionID: "d" } }]]) {
    await feed(stepStarted(sid, "m"), retry(sid, "m", 2, T0, 1000));
    assert.equal(log._sizes().incidents, 1, `${sid} has an open incident`);
    await feed(end);
    assert.equal(log._sizes().incidents, 0, `${sid} dropped`);
  }
  assert.equal(log._sizes().models, 3); // only the deleted session's model goes with it
});

test("provider and model are left out when unknown", async () => {
  const { lines, feed } = setup();
  await feed(retry("s9", "m1", 2, T0, 2000));
  assert.equal(lines[0], '[model-retry] session=s9 kind=chat attempt=2 status=529 type=provider.internal wait=2s msg="Overloaded"');
});

test("the kind comes from one lookup per session, and a failed lookup is 'other' with a warning", async () => {
  let calls = 0;
  const a = setup({ kindOf: async () => (++calls, "job") });
  await a.feed(stepStarted("s1", "m1"), retry("s1", "m1", 2, T0, 1000), retry("s1", "m1", 3, T0, 1000), stepEnded("s1", "m1"));
  assert.equal(calls, 1);
  assert.ok(a.lines.slice(0, 2).every((l) => l.includes("kind=job")));

  const b = setup({ kindOf: async () => { throw new Error("opencode down"); } });
  await b.feed(retry("s2", "m1", 2, T0, 1000));
  assert.match(b.lines[0], /kind=other/);
  assert.match(b.warns[0], /opencode down/);
});

test("lines of one incident keep their order when the kind lookup is slow", async () => {
  const { lines, log } = setup({ kindOf: () => new Promise((r) => setTimeout(() => r("chat"), 30)) });
  log.observeRaw(retry("s1", "m1", 2, T0, 1000));
  const done = log.observeRaw(stepEnded("s1", "m1", T0 + 1000));
  await done;
  assert.equal(lines.length, 2);
  assert.match(lines[0], /attempt=2/);
  assert.match(lines[1], /recovered/);
});

test("the message is cut to 80 characters on one line, and quotes are escaped", async () => {
  const { lines, feed } = setup();
  await feed(retry("s1", "m1", 2, T0, 1000, { type: "provider.internal", status: 500, message: `a "quoted"\nline ${"x".repeat(200)}` }));
  const msg = lines[0].match(/msg=(".*")$/)[1];
  assert.equal(JSON.parse(msg).length, 80);
  assert.ok(!lines[0].includes("\n"));
});

test("state stays bounded", async () => {
  const { log, feed } = setup();
  for (let i = 0; i < 1200; i++) await feed(stepStarted(`s${i}`, "m"), retry(`s${i}`, "m", 2, T0, 1000));
  const s = log._sizes();
  assert.ok(s.models <= 500 && s.incidents <= 500 && s.kinds <= 500, JSON.stringify(s));
});
