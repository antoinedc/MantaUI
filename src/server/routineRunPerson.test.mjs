import test from "node:test";
import assert from "node:assert/strict";
import { createRoutineRunPersonReader } from "./routineRunPerson.mjs";
import { createBackgroundClassifier } from "./topics/background.mjs";

// The founder test is the box's own (background.mjs); these cases drive it with recorded origins the way the topics engine does.
const COVER = 1_000;
const AFTER = 5_000;
const BEFORE = 500;

function reader({ messages, origins = {}, commands = {}, scheduled = new Set(), complete = true, ready = true }) {
  const asked = [];
  const personTest = async () => (ready ? createBackgroundClassifier({ originOf: (id) => origins[id] ?? null, commandOf: (id) => commands[id] ?? null, coverageStart: COVER, scheduled }) : null);
  const readMessages = async (ids) => {
    asked.push(ids);
    return { sessions: messages, complete };
  };
  return { asked, run: createRoutineRunPersonReader({ personTest, readMessages }) };
}

test("a routine run with a message recorded as typed by the person is a person's", async () => {
  const r = reader({
    messages: { run1: [{ id: "m1", at: AFTER, text: "Summarise signups by channel" }, { id: "m2", at: AFTER + 1, text: "now compare with last week" }] },
    origins: { m1: { origin: "routine" }, m2: { origin: "user" } },
  });
  assert.deepEqual([...(await r.run(["run1"]))], ["run1"]);
});

test("a routine run with only the routine's own prompt (recorded as the routine's) is not", async () => {
  const r = reader({ messages: { run1: [{ id: "m1", at: AFTER, text: "Summarise signups by channel" }] }, origins: { m1: { origin: "routine" } } });
  assert.deepEqual([...(await r.run(["run1"]))], []);
});

test("a message with no origin record after the record began is a program's, and so is a scheduled prompt's text", async () => {
  const r = reader({
    messages: { a: [{ id: "m1", at: AFTER, text: "written straight into opencode" }], b: [{ id: "m2", at: BEFORE, text: "Every morning, check the funnel" }] },
    scheduled: new Set(["Every morning, check the funnel"]),
  });
  assert.deepEqual([...(await r.run(["a", "b"]))], [], "no record after the record began; a scheduled text from before it");
});

test("a slash command the person ran counts, and each session is judged on its own messages", async () => {
  const r = reader({
    messages: { a: [{ id: "m1", at: AFTER, text: "/review" }], b: [{ id: "m2", at: AFTER, text: "routine prompt" }], c: [] },
    origins: { m1: { origin: "unknown" }, m2: { origin: "routine" } },
    commands: { m1: { name: "review" } },
  });
  assert.deepEqual([...(await r.run(["a", "b", "c"]))].sort(), ["a"]);
});

test("a partial read never reads as 'the person has not written here': it throws", async () => {
  const r = reader({ messages: { run1: [] }, complete: false });
  await assert.rejects(() => r.run(["run1"]), /could not be read in time/);
});

test("before the founder test exists nothing is read and the answer is 'not ready'", async () => {
  const r = reader({ messages: {}, ready: false });
  assert.equal(await r.run(["run1"]), null);
  assert.deepEqual(r.asked, []);
});
