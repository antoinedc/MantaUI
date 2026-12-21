// The status sentence is built from facts on the client (spec 2026-12-18-work-modes-backend §7). The fixture file pins it for the iOS port too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { defaultTimeFormat, statusSentence } from "./workWords.mjs";

const fixture = JSON.parse(readFileSync(new URL("./workWords.fixture.json", import.meta.url), "utf8"));
const fmt = (ms) => `@${ms}`;

for (const c of fixture.cases) {
  test(`statusSentence: ${c.name}`, () => {
    assert.equal(statusSentence(c.facts, fmt), c.sentence);
  });
}

test("the order is fixed: how it goes, what runs and finished, what waits and until when", () => {
  const s = statusSentence({ running: 2, queued: 1, finishedSinceLook: 3, needs: 0, ready: 0, failedOpen: 0, waits: [{ kind: "plan", provider: "Codex", count: 5, until: 7 }] }, fmt);
  const at = ["moving as planned", "are running", "waiting for a free slot", "waiting for the Codex plan"].map((p) => s.indexOf(p));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.doesNotMatch(s, /Next up/, "the sentence never names a next item");
});

test("the time goes through the client's formatter, and the default one writes the system locale's weekday and time", () => {
  assert.match(statusSentence({ running: 0, queued: 0, finishedSinceLook: 0, failedOpen: 0, waits: [{ kind: "plan", provider: "Codex", count: 1, until: 99 }] }, (ms) => `<${ms}>`), /until <99>;/);
  const monday2302 = Date.parse("2026-12-21T23:02:00");
  assert.equal(defaultTimeFormat(monday2302, "en-GB").replace(/,/g, ""), "Mon 23:02");
  assert.match(statusSentence({ waits: [{ kind: "plan", provider: "Codex", count: 1, until: monday2302 }] }), /until \w{3},? \d{2}:\d{2}/);
});

test("missing facts read as zero: an older box's partial answer never throws", () => {
  assert.equal(statusSentence({}, fmt), "Nothing is running or waiting.");
  assert.equal(statusSentence(undefined, fmt), "Nothing is running or waiting.");
});

import { cardLine, failedText, needsText, earlierLines, modelLabel, defaultClockFormat, failureReason, isLostLogin } from "./workWords.mjs";

for (const c of fixture.earlierCases) {
  test(`earlierLines: ${c.name}`, () => {
    assert.deepEqual(earlierLines(c.earlier, fmt), c.lines);
  });
}

for (const c of fixture.failureCases) {
  test(`failureReason: ${c.name}`, () => {
    assert.equal(failureReason(c.endReason, { durationMs: c.durationMs ?? null }), c.text);
    assert.equal(isLostLogin(c.endReason), c.lostLogin === true);
  });
}

for (const c of fixture.modelCases) {
  test(`modelLabel: ${c.name}`, () => {
    assert.equal(modelLabel(c.key, c.catalogue), c.label);
  });
}

test("modelLabel reads a Map catalogue too, and earlierLines' default writes the system locale's time of day", () => {
  assert.equal(modelLabel("a/b", new Map([["a/b", "Bee"]])), "Bee");
  assert.equal(defaultClockFormat(Date.parse("2026-12-21T21:40:00"), "en-GB"), "21:40");
  assert.match(earlierLines({ since: Date.parse("2026-12-21T21:40:00"), counts: { shipped: 1 }, names: null, total: 1 }).line1, /^Since .*\d{1,2}:\d{2}.* · 1 shipped$/);
});

for (const c of fixture.cardCases) {
  test(`cardLine: ${c.name}`, () => {
    assert.equal(cardLine(c.facts, { fmt, lastActiveAt: c.lastActiveAt ?? null }), c.line);
  });
}

test("a task queued for a slot and a task waiting for one are never worded two ways, in the sentence or on the card", () => {
  const facts = { running: 1, queued: 1, finishedSinceLook: 0, failedOpen: 0, waits: [{ kind: "slots", count: 10 }] };
  assert.doesNotMatch(statusSentence(facts, fmt), /queued/);
  assert.equal(statusSentence(facts, fmt).match(/waiting for a free slot/g).length, 1);
  assert.match(statusSentence({ queued: 2 }, fmt), /2 tasks are waiting for a free slot \(the box is busy\)\./);
});

test("cardLine is one line and never two sentences", () => {
  for (const c of fixture.cardCases) assert.doesNotMatch(cardLine(c.facts, { fmt }), /\. |\n/);
});

test("a blocker beats the running count and keeps it after it; waiting for a slot does not (a busy box is not a blocked project)", () => {
  const base = { queued: 0, finishedSinceLook: 0, needs: 0, ready: 0, failedOpen: 0 };
  assert.equal(cardLine({ ...base, running: 1, waits: [{ kind: "plan", provider: "Codex", count: 1 }] }, { fmt }), "Waiting for the Codex plan · 1 running");
  assert.equal(cardLine({ ...base, running: 2, waits: [{ kind: "other", count: 1 }] }, { fmt }), "1 task couldn’t start · 2 running");
  assert.equal(cardLine({ ...base, running: 2, waits: [{ kind: "slots", count: 9 }] }, { fmt }), "2 running");
});

test("the card and Home's list word failed tasks and decisions the same way", () => {
  assert.equal(failedText(2), "2 tasks failed");
  assert.equal(failedText(1), "1 task failed");
  assert.equal(cardLine({ running: 0, failedOpen: 2, waits: [] }, { fmt }), failedText(2));
  assert.equal(needsText(1), "1 decision needs you");
  assert.equal(cardLine({ running: 0, needs: 3, waits: [] }, { fmt }), needsText(3));
});
