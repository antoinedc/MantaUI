// The facts check (spec §2.8): a reply may only state a task number, date, time or number that is in the sources it was given.
import { test } from "node:test";
import assert from "node:assert/strict";
import { unsupportedFacts } from "./contextFacts.mjs";

const SOURCES = [
  "2026-12-17T14:02:09Z #203 work started",
  "Asked on 17 Dec at 15:30: which of the 3 plans? It costs $1,500 and touches 12 files (#168 shares step 2).",
].join("\n");

test("a reply that states only what the sources state has nothing unsupported", () => {
  const reply = "#203 started on 2026-12-17 at 14:02. On Dec 17 at 15:30 it asked about 3 plans, $1500, 12 files; #168 shares step 2.";
  assert.deepEqual(unsupportedFacts(reply, SOURCES), []);
});

test("a task number that is not in the sources is unsupported, however its digits appear elsewhere", () => {
  assert.deepEqual(unsupportedFacts("This is #204", SOURCES), ["#204"]);
  assert.deepEqual(unsupportedFacts("This is #20", SOURCES), ["#20"], "a prefix of #203 is not #203");
  assert.deepEqual(unsupportedFacts("This is #2", SOURCES), ["#2"], "step 2 is not #2");
});

test("a date that is not in the sources is unsupported, in either form", () => {
  assert.deepEqual(unsupportedFacts("Due 2026-12-25", SOURCES), ["2026-12-25"]);
  assert.deepEqual(unsupportedFacts("Due 25 Dec", SOURCES), ["25 Dec"]);
  assert.deepEqual(unsupportedFacts("Due December 25th", SOURCES), ["December 25th"]);
  assert.deepEqual(unsupportedFacts("Due 17 Nov", SOURCES), ["17 Nov"], "the right day in the wrong month");
});

test("a time that is not in the sources is unsupported", () => {
  assert.deepEqual(unsupportedFacts("At 16:45", SOURCES), ["16:45"]);
  assert.deepEqual(unsupportedFacts("At 14:03", SOURCES), ["14:03"]);
});

test("a number that is not in the sources is unsupported; the parts of a date or a time are not checked twice", () => {
  assert.deepEqual(unsupportedFacts("It touches 42 files", SOURCES), ["42"]);
  assert.deepEqual(unsupportedFacts("It costs $1,600", SOURCES), ["1,600"]);
  assert.deepEqual(unsupportedFacts("on 2026-12-17 at 14:02", "2026-12-17 14:02"), []);
  assert.deepEqual(unsupportedFacts("on 2026-12-17", "2026-12-17T14:02:09Z"), [], "a timestamp states its date");
});

test("a reply with no figures at all has nothing unsupported", () => {
  assert.deepEqual(unsupportedFacts("Paste it into App Store Connect. Nothing else waits on it.", "no figures here"), []);
});

test("9:25 PM, 21:25, 21 h 25 and 21h25 are one time", () => {
  for (const written of ["9:25 PM", "21:25", "21 h 25", "21h25"]) {
    for (const source of ["9:25 PM", "21:25", "21h25"]) assert.deepEqual(unsupportedFacts(`at ${written}`, `at ${source}`), [], `${written} / ${source}`);
  }
  assert.deepEqual(unsupportedFacts("at 21 h 40", "at 9:25 PM"), ["21 h 40"]);
  assert.deepEqual(unsupportedFacts("at 9:25", "at 9:25 PM"), []);
  assert.deepEqual(unsupportedFacts("at 9:25 AM", "at 21:25"), ["9:25 AM"]);
});
