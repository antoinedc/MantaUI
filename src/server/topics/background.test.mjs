import { test } from "node:test";
import assert from "node:assert/strict";
import { createBackgroundClassifier, normalizeText, originVerdict, scheduledTexts, TEXT_CUT } from "./background.mjs";

const msgs = (...pairs) => pairs.map(([id, text]) => ({ id, text }));

test("a recorded sender that is not a person is background; a person's message is not", () => {
  const origins = { m1: { origin: "schedule", sourceRef: "job1" }, m2: { origin: "user" }, m4: { origin: "webhook" }, m5: { origin: "tracker" } };
  const classify = createBackgroundClassifier({ originOf: (id) => origins[id] ?? null });
  const r = classify(msgs(["m1", "check"], ["m2", "do it"], ["m4", "x"], ["m5", "y"], ["m6", "no record"]));
  assert.deepEqual([...r], [["m1", "origin:schedule"], ["m2", null], ["m4", "origin:webhook"], ["m5", "origin:tracker"], ["m6", null]], "with no record start, an unrecorded message is judged by its text alone");
});

const COVER = Date.UTC(2026, 10, 17);
const before = COVER - 3600_000;
const after = COVER + 3600_000;

test("founder test: once the box records who typed what, only a recorded `user` message or a command the person ran is the founder's", () => {
  const origins = { u: { origin: "user" }, unk: { origin: "unknown" }, trk: { origin: "tracker" } };
  const commands = { cmd: { name: "review" }, cmdUnknown: { name: "review" } };
  origins.cmdUnknown = { origin: "unknown" };
  const classify = createBackgroundClassifier({ originOf: (id) => origins[id] ?? null, commandOf: (id) => commands[id] ?? null, coverageStart: COVER });
  const r = classify([
    { id: "u", at: after, text: "please fix the login" },
    { id: "unk", at: after, text: "Item #3 of the checklist now has the label ready" },
    { id: "trk", at: after, text: "tracker notice" },
    { id: "none", at: after, text: "Read-only live check of the monitor" },
    { id: "cmd", at: after, text: "the expanded template of /review" },
    { id: "cmdUnknown", at: after, text: "the expanded template of /review" },
  ]);
  assert.deepEqual([...r], [["u", null], ["unk", "origin:unknown"], ["trk", "origin:tracker"], ["none", "no origin record"], ["cmd", null], ["cmdUnknown", null]]);
});

test("founder test: a message from before the record began is the founder's unless its text gives it away", () => {
  const long = "Please check the open pull requests and report anything that needs me today, in two lines.";
  const scheduled = scheduledTexts([{ prompt: "run the nightly check" }]);
  const classify = createBackgroundClassifier({ coverageStart: COVER, scheduled });
  const r = classify([
    { id: "old", at: before, text: "can you fix the login page" },
    { id: "pfx", at: before, text: '[Inbound webhook "ci" — an EXTERNAL system sent this event.' },
    { id: "sch", at: before, text: "run the nightly check" },
    { id: "r1", at: before, text: long }, { id: "r2", at: before, text: long }, { id: "r3", at: before, text: long },
    { id: "new", at: after, text: "can you fix the login page" },
  ]);
  assert.deepEqual([...r], [["old", null], ["pfx", "prefix"], ["sch", "scheduled"], ["r1", "repeated"], ["r2", "repeated"], ["r3", "repeated"], ["new", "no origin record"]]);
  assert.deepEqual(originVerdict({ rec: null, at: COVER, coverageStart: COVER }), { person: false, why: "no origin record" }, "the first moment of the record is covered");
  assert.deepEqual(originVerdict({ rec: null, at: before, coverageStart: null }), { person: "unless-flagged" }, "no record at all: text decides");
  assert.deepEqual(originVerdict({ rec: null, at: undefined, coverageStart: COVER }), { person: false, why: "no origin record" }, "a message with no time cannot be shown to predate the record");
});

test("peer, webhook, plugin-job, old background-job and handoff-summary prefixes are recognised without a record", () => {
  const classify = createBackgroundClassifier();
  const r = classify(msgs(["a", '[Message from peer agent session "Dev" in workspace "x"]\nhi'], ["b", '  [Inbound webhook "ci" — an EXTERNAL system sent this event.'], ["c", "a message from me about peers"], ["d", '[MantaUI capability job] apartments-apply job 1f2e finished with status "done".'], ["e", '[background job "fix-login" done]'], ["f", "## Goal\nContinue the work.\n\n## Current state"], ["g", "the goal is clear"]));
  assert.deepEqual(["a", "b", "c", "d", "e", "f", "g"].map((k) => r.get(k)), ["prefix", "prefix", null, "prefix", "prefix", "prefix", null]);
});

test("text equal to a scheduled prompt, or to the notes a moved routine sends first, is background (whitespace and the 600-character cut ignored)", () => {
  const long = `Weekly SEO watch. ${"step ".repeat(200)}`;
  const scheduled = scheduledTexts([{ prompt: "Check   the deploy\nplease" }, { prompt: long }, { prompt: "run it", preamble: "Notes from earlier runs:\n\nstuff" }]);
  const classify = createBackgroundClassifier({ scheduled });
  const r = classify(msgs(["a", "Check the deploy please"], ["b", long.slice(0, TEXT_CUT)], ["c", "Notes from earlier runs:\n\nstuff\n\nrun it"], ["d", "check the deploy please, and also the logs"]));
  assert.deepEqual([r.get("a"), r.get("b"), r.get("c"), r.get("d")], ["scheduled", "scheduled", "scheduled", null]);
  assert.equal(normalizeText("  a \n b  "), "a b");
});

test("a long text sent three times in one conversation is a recurring follow-up; short repeats and a recorded person's text are not", () => {
  const long = "Please check the open pull requests and report anything that needs me today, in two lines.";
  const classify = createBackgroundClassifier({ originOf: (id) => (id === "u3" ? { origin: "user" } : null) });
  const r = classify(msgs(["r1", long], ["r2", long], ["r3", long], ["s1", "yes"], ["s2", "yes"], ["s3", "yes"], ["u1", long.replace("pull requests", "branches")], ["u2", long.replace("pull requests", "branches")]));
  assert.deepEqual([r.get("r1"), r.get("r3"), r.get("s1"), r.get("u1")], ["repeated", "repeated", null, null]);
  const again = createBackgroundClassifier({ originOf: (id) => (id === "r2" ? { origin: "user" } : null) })(msgs(["r1", long], ["r2", long], ["r3", long]));
  assert.equal(again.get("r2"), null, "a recorded person's message stays a person's");
});
