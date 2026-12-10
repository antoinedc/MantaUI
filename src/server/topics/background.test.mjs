import { test } from "node:test";
import assert from "node:assert/strict";
import { createBackgroundClassifier, normalizeText, scheduledTexts, TEXT_CUT } from "./background.mjs";

const msgs = (...pairs) => pairs.map(([id, text]) => ({ id, text }));

test("a recorded sender that is not a person is background; a person's message and an unknown one are not", () => {
  const origins = { m1: { origin: "schedule", sourceRef: "job1" }, m2: { origin: "user" }, m3: { origin: "unknown" }, m4: { origin: "webhook" }, m5: { origin: "tracker" } };
  const classify = createBackgroundClassifier({ originOf: (id) => origins[id] ?? null });
  const r = classify(msgs(["m1", "check"], ["m2", "do it"], ["m3", "hello"], ["m4", "x"], ["m5", "y"], ["m6", "no record"]));
  assert.deepEqual([...r], [["m1", "origin:schedule"], ["m2", null], ["m3", null], ["m4", "origin:webhook"], ["m5", "origin:tracker"], ["m6", null]]);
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
