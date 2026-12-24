// The running-sessions list the backstop sweeps (missed-question capture, foreign-resume) start from. Every outside read is a fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createActiveSessionsList } from "./activeSessionsList.mjs";

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const timeout = () => Object.assign(new Error("The operation was aborted"), { name: "AbortError" });

function build({ maxAgeMs, alsoRunning } = {}) {
  const s = { now: T0, answers: [], warn: [] };
  const list = createActiveSessionsList({
    read: async () => {
      const a = s.answers.shift();
      if (a instanceof Error) throw a;
      return a;
    },
    alsoRunning,
    now: () => s.now,
    maxAgeMs,
    warn: (...a) => s.warn.push(a.join(" ")),
  });
  return { list, s };
}

test("a read that works is the list", async () => {
  const { list, s } = build();
  s.answers.push(["ses_a", "ses_b"]);
  assert.deepEqual(await list(), ["ses_a", "ses_b"]);
  assert.deepEqual(s.warn, []);
});

test("a read that times out right after a good one: the tick still has the sessions of that good read, and the box says so", async () => {
  const { list, s } = build();
  s.answers.push(["ses_a"], timeout());
  await list();
  s.now += 30_000;
  assert.deepEqual(await list(), ["ses_a"]);
  assert.equal(s.warn.length, 1);
  assert.match(s.warn[0], /aborted/);
});

test("when the read fails, the sessions the event stream knows are running are added to the last good list", async () => {
  const { list, s } = build({ alsoRunning: () => ["ses_new", "ses_a"] });
  s.answers.push(["ses_a", "ses_b"], timeout());
  await list();
  assert.deepEqual((await list()).sort(), ["ses_a", "ses_b", "ses_new"]);
});

test("a working read does not look at the event stream's set", async () => {
  const { list, s } = build({
    alsoRunning: () => {
      throw new Error("must not be asked");
    },
  });
  s.answers.push(["ses_a"]);
  assert.deepEqual(await list(), ["ses_a"]);
});

test("no good read yet (boot): the failure is thrown, never an empty list", async () => {
  const { list, s } = build({ alsoRunning: () => ["ses_x"] });
  s.answers.push(timeout());
  await assert.rejects(list(), /aborted/);
});

test("the last good read is too old to stand in for the running set: the failure is thrown", async () => {
  const { list, s } = build({ maxAgeMs: 10 * MIN });
  s.answers.push(["ses_a"], timeout());
  await list();
  s.now += 10 * MIN + 1;
  await assert.rejects(list(), /aborted/);
});

test("the warning repeats at most every ten minutes while reads keep failing; a good read re-arms it", async () => {
  const { list, s } = build();
  s.answers.push(["ses_a"], timeout(), timeout(), timeout());
  await list();
  for (let i = 0; i < 3; i++) {
    s.now += 30_000;
    await list();
  }
  assert.equal(s.warn.length, 1);
  s.answers.push(["ses_a"], timeout());
  s.now += 30_000;
  await list();
  s.now += 30_000;
  await list();
  assert.equal(s.warn.length, 2);
});

// index.mjs cannot be imported (it boots the server), so the wiring is read from its source.
test("index.mjs: both backstop sweeps (missed questions, foreign resume) start from the 25 s running-sessions list", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const call = (factory) => index.match(new RegExp(`${factory}\\(\\{[^]*?\\n\\s*\\}\\);`))?.[0] ?? "";
  assert.match(index, /const backstopActiveSessions = createActiveSessionsList\(/);
  assert.match(call("createActiveSessionsList"), /read: \(\) => oc\.listActiveSessionIds\(\{ timeoutMs: 25_000 \}\),/);
  assert.match(call("createMissedQuestionSweep"), /\blistSessionIds: backstopActiveSessions,/);
  assert.match(call("createForeignResumeWatch"), /\blistRunning: backstopActiveSessions,/);
});
