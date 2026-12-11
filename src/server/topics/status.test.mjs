import { test } from "node:test";
import assert from "node:assert/strict";
import { FAILED_WAITING_MS, isOlder, OLDER_AFTER_MS, topicStatus } from "./status.mjs";

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const DAY = 24 * 3600_000;

test("an open question or permission beats everything: running work, a done mark", () => {
  assert.equal(topicStatus({ openAsks: 1, runningWork: 2, turnRunning: true, doneAt: NOW - DAY }, NOW), "waiting");
  assert.equal(topicStatus({ holds: 1, runningWork: 1 }, NOW), "waiting", "a tracker hold waits on the person too");
});

test("work that ended failed, blocked or stopped leaves the topic waiting once nothing has run since", () => {
  for (const outcome of ["failed", "blocked", "stopped"]) assert.equal(topicStatus({ lastWork: { outcome } }, NOW), "waiting", outcome);
  assert.equal(topicStatus({ lastWork: { outcome: "failed" }, doneAt: NOW - DAY, newestMessageAt: NOW - 2 * DAY }, NOW), "waiting", "waiting beats done");
  assert.equal(topicStatus({ lastWork: { outcome: "failed" }, runningWork: 1 }, NOW), "inProgress", "a new run after the failure is progress");
  assert.equal(topicStatus({ lastWork: { outcome: "failed" }, turnRunning: true }, NOW), "inProgress");
  assert.equal(topicStatus({ lastWork: { outcome: "ok" } }, NOW), "open", "work that ended well waits for nothing");
});

test("a failed or stopped piece of work stops waiting once the topic was seen since it ended, or after two days; a blocked one never does", () => {
  assert.equal(FAILED_WAITING_MS, 2 * DAY);
  const ended = NOW - 3 * 3600_000;
  for (const outcome of ["failed", "stopped"]) {
    const w = { outcome, endedAt: ended };
    assert.equal(topicStatus({ lastWork: w }, NOW), "waiting", `${outcome}: fresh and unseen`);
    assert.equal(topicStatus({ lastWork: w, seenAt: ended - 1 }, NOW), "waiting", `${outcome}: seen only before it ended`);
    assert.equal(topicStatus({ lastWork: w, seenAt: ended }, NOW), "open", `${outcome}: seen after it ended`);
    assert.equal(topicStatus({ lastWork: { outcome, endedAt: NOW - FAILED_WAITING_MS + 1 } }, NOW), "waiting", `${outcome}: just under two days`);
    assert.equal(topicStatus({ lastWork: { outcome, endedAt: NOW - FAILED_WAITING_MS } }, NOW), "open", `${outcome}: two days`);
  }
  assert.equal(topicStatus({ lastWork: { outcome: "failed", endedAt: NOW - 9 * DAY }, doneAt: NOW - 8 * DAY }, NOW), "done", "an old failure no longer hides a done mark");
  assert.equal(topicStatus({ lastWork: { outcome: "blocked", endedAt: NOW - 9 * DAY }, seenAt: NOW }, NOW), "waiting", "a decision the job asked for is never forgotten");
  assert.equal(topicStatus({ openAsks: 1, lastWork: { outcome: "failed", endedAt: NOW - 9 * DAY } }, NOW), "waiting", "a real question still waits");
});

test("running or queued work, a running turn or a live card is in progress, and beats done", () => {
  assert.equal(topicStatus({ runningWork: 1 }, NOW), "inProgress");
  assert.equal(topicStatus({ turnRunning: true }, NOW), "inProgress");
  assert.equal(topicStatus({ liveCard: true }, NOW), "inProgress");
  assert.equal(topicStatus({ runningWork: 1, doneAt: NOW - DAY }, NOW), "inProgress");
});

test("done needs a done mark and no member message after it; writing again reopens", () => {
  assert.equal(topicStatus({ doneAt: NOW - DAY, newestMessageAt: NOW - 2 * DAY }, NOW), "done");
  assert.equal(topicStatus({ doneAt: NOW - DAY }, NOW), "done");
  assert.equal(topicStatus({ doneAt: NOW - DAY, newestMessageAt: NOW - 1000 }, NOW), "open", "a message newer than done_at reopens");
  assert.equal(topicStatus({ doneAt: NOW - DAY, newestMessageAt: NOW - DAY }, NOW), "done", "the same instant is not newer");
  assert.equal(topicStatus({}, NOW), "open");
  assert.equal(topicStatus(undefined, NOW), "open");
});

test("a done topic is older two days after its outcome was first seen, never before", () => {
  assert.equal(OLDER_AFTER_MS, 2 * DAY);
  const t = { doneAt: NOW - 5 * DAY, outcomeSeenAt: NOW - 2 * DAY };
  assert.equal(isOlder(t, NOW), true, "exactly two days");
  assert.equal(isOlder({ ...t, outcomeSeenAt: NOW - 2 * DAY + 1 }, NOW), false);
  assert.equal(isOlder({ doneAt: NOW - 5 * DAY, outcomeSeenAt: null }, NOW), false, "never seen: not yet");
  assert.equal(isOlder({ doneAt: null, outcomeSeenAt: NOW - 9 * DAY }, NOW), false, "not done");
});
