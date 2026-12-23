// alertFields.test.mjs — the optional POST /push fields of the iPhone app spec,
// contract C4: what reaches Apple for each, the 4,096-byte limit, and the
// badge-only push.

import { test } from "node:test";
import assert from "node:assert/strict";
import { push, deviceToken } from "./testHelpers.mjs";

const ALERT = { title: "acme / fix-login", body: "Ship it?", sessionId: "ses_1", kind: "question", requestId: "que_1" };

// Today's envelope for ALERT, byte for byte.
const TODAY =
  '{"aps":{"alert":{"title":"acme / fix-login","body":"Ship it?"},"thread-id":"ses_1"},"sessionId":"ses_1","kind":"question","requestId":"que_1"}';

test("a payload without the new fields reaches Apple byte-identical to today's", async (t) => {
  const { calls } = await push(t, ALERT);
  assert.equal(calls[0].body, TODAY);
  assert.equal(calls[0].headers["apns-push-type"], "alert");
});

test("every new field is mapped onto the envelope", async (t) => {
  const { envelope } = await push(t, {
    ...ALERT,
    answers: ["Yes", "No"],
    answerRef: { type: "wait", id: "itm_1", holdSeq: 3 },
    confirm: false,
    badge: 2,
    timeSensitive: true,
    target: { kind: "question", id: "que_1" },
  });
  assert.deepEqual(envelope, {
    aps: {
      alert: { title: "acme / fix-login", body: "Ship it?" },
      "thread-id": "ses_1",
      "mutable-content": 1,
      badge: 2,
      "interruption-level": "time-sensitive",
    },
    sessionId: "ses_1",
    kind: "question",
    requestId: "que_1",
    answers: ["Yes", "No"],
    answerRef: { type: "wait", id: "itm_1", holdSeq: 3 },
    confirm: false,
    target: { kind: "question", id: "que_1" },
  });
});

test("badge 0 clears the icon number on an alert", async (t) => {
  const { envelope } = await push(t, { ...ALERT, badge: 0 });
  assert.equal(envelope.aps.badge, 0);
});

for (const [name, extra] of [
  ["a negative badge", { badge: -1 }],
  ["a fractional badge", { badge: 1.5 }],
  ["a badge sent as text", { badge: "2" }],
  ["answers that is not a list", { answers: "Yes" }],
  ["an empty answers list", { answers: [] }],
  // Dropping only the bad entry would move the others and answer with the wrong one.
  ["answers with a non-text entry", { answers: ["Yes", 2] }],
  ["answers with an empty entry", { answers: ["Yes", ""] }],
  ["an unknown answerRef type", { answerRef: { type: "nope", id: "x" } }],
  ["an answerRef without an id", { answerRef: { type: "question" } }],
  ["an answerRef with a bad holdSeq", { answerRef: { type: "wait", id: "x", holdSeq: -1 } }],
  ["an oversized answerRef id", { answerRef: { type: "question", id: "x".repeat(5000) } }],
  ["confirm sent as text", { confirm: "true" }],
  ["timeSensitive false", { timeSensitive: false }],
  ["timeSensitive sent as text", { timeSensitive: "true" }],
  ["a null target", { target: null }],
  ["a target that is a list", { target: ["home"] }],
  ["an oversized target", { target: { kind: "question", id: "x".repeat(5000) } }],
]) {
  test(`${name} is left out and the alert still goes`, async (t) => {
    const { response, calls } = await push(t, { ...ALERT, ...extra });
    assert.equal(response.json.results[0].ok, true);
    assert.equal(calls[0].body, TODAY);
  });
}

const size = (call) => Buffer.byteLength(call.body);

test("over 4,096 bytes the answers are dropped first and the body is kept whole", async (t) => {
  const body = "b".repeat(3000);
  const { calls, envelope } = await push(t, { ...ALERT, body, answers: ["a".repeat(2000)], confirm: true });
  assert.ok(size(calls[0]) <= 4096);
  assert.equal(envelope.answers, undefined);
  assert.equal(envelope.aps["mutable-content"], undefined);
  assert.equal(envelope.aps.alert.body, body);
  assert.equal(envelope.confirm, true);
});

test("answers that fit exactly in 4,096 bytes are kept", async (t) => {
  const empty = await push(t, { ...ALERT, body: "", answers: ["Yes"] });
  const body = "b".repeat(4096 - size(empty.calls[0]));
  const { calls, envelope } = await push(t, { ...ALERT, body, answers: ["Yes"] });
  assert.equal(size(calls[0]), 4096);
  assert.deepEqual(envelope.answers, ["Yes"]);
  assert.equal(envelope.aps.alert.body, body);
});

// Characters that cost more than one byte on the wire: emoji (4), a newline (2).
for (const [name, unit] of [["plain text", "b"], ["emoji", "🙂"], ["newlines", "\n"]]) {
  test(`a long body of ${name} is shortened to fit, with an ellipsis and no broken character`, async (t) => {
    const { response, calls, envelope } = await push(t, { ...ALERT, body: unit.repeat(5000), answers: ["Yes"] });
    const { body } = envelope.aps.alert;
    assert.equal(response.json.results[0].ok, true);
    assert.ok(size(calls[0]) <= 4096);
    assert.ok(size(calls[0]) > 4096 - 8, "cuts no more than it must");
    assert.equal(body, unit.repeat((body.length - 1) / unit.length) + "…");
    assert.equal(envelope.aps.alert.title, ALERT.title);
    assert.equal(envelope.requestId, "que_1");
  });
}

test("a badge without title or body is a badge-only push: no alert", async (t) => {
  const { response, calls, envelope } = await push(t, { badge: 0 });
  assert.equal(response.status, 200);
  assert.deepEqual(envelope, { aps: { badge: 0 } });
  assert.equal(calls[0].headers["apns-push-type"], "alert");
  assert.equal(calls[0].headers["apns-topic"], "com.antoinedc.mantaui");
  assert.equal(calls[0].path, `/3/device/${deviceToken("a")}`);
});

test("a badge-only push with a bad badge is refused, not sent as an empty alert", async (t) => {
  const { response, calls } = await push(t, { badge: -1 });
  assert.equal(response.status, 400);
  assert.equal(response.json.error, "invalid_badge");
  assert.equal(calls.length, 0);
});

test("only a badge-only push tells Apple not to store it", async (t) => {
  const badgeOnly = await push(t, { badge: 2 });
  assert.equal(badgeOnly.calls[0].headers["apns-expiration"], "0");
  for (const alert of [ALERT, { ...ALERT, badge: 2 }, { ...ALERT, badge: 0, answers: ["Yes"] }, { body: "Ship it?", badge: 1 }]) {
    const { calls } = await push(t, alert);
    assert.equal("apns-expiration" in calls[0].headers, false, JSON.stringify(alert));
  }
});
