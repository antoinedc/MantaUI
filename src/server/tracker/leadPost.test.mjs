// What the lead chat is told (spec 2026-12-17 needs-you-signal §4.2, §4.4): the words, the grouping under a plan limit, and the message ids.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LEAD_CLOSING, leadAnswerMessageId, leadAnswerText, leadHoldsText, leadPostMessageId, shortDate } from "./leadPost.mjs";

const item = (number, extra = {}) => ({ itemId: `itm_${number}`, since: 1000 + number, stage: "new", number, title: `Item ${number}`, sentence: `sentence ${number}`, ...extra });

test("the post lists each item with its number, title and the box's sentence, names the rights the lead has, and says what was answered but not carried out", () => {
  const text = leadHoldsText({ items: [item(1), item(2, { answered: { said: "Close it", at: Date.UTC(2026, 11, 15, 10, 20) } })] });
  assert.match(text, /^- #1 “Item 1”: sentence 1$/m);
  assert.match(text, /^- #2 “Item 2”: sentence 2 You answered “Close it” on 15 Dec; it wasn't carried out\.$/m);
  assert.ok(text.endsWith(LEAD_CLOSING));
  assert.equal(shortDate(Date.UTC(2026, 11, 15, 23, 59)), "15 Dec");
});

test("an item listed again is under 'still waiting'; items that stopped on a plan limit are named once, together, under the limit", () => {
  const groups = new Map([["codex|9", { label: "Codex", until: "Mon 21 Dec 23:02" }]]);
  const text = leadHoldsText({ items: [item(1, { stage: "again" }), item(2, { group: "codex|9" }), item(3, { group: "codex|9" }), item(4)], groups });
  assert.match(text, /Still waiting after 3 days[^\n]*\n- #1 /);
  assert.match(text, /^Stopped on the Codex limit \(until Mon 21 Dec 23:02\) before the breaker existed: #2, #3\.$/m);
  assert.doesNotMatch(text, /^- #[23] /m, "named under the limit only");
  assert.match(text, /^- #4 /m);
});

test("a post's message id is the same for the same items in any order, and differs when the items or their stage differ", () => {
  const a = leadPostMessageId("p", [item(1), item(2)]);
  assert.equal(leadPostMessageId("p", [item(2), item(1)]), a);
  assert.notEqual(leadPostMessageId("p", [item(1), item(2, { stage: "again" })]), a);
  assert.notEqual(leadPostMessageId("p", [item(1)]), a);
  assert.notEqual(leadPostMessageId("q", [item(1), item(2)]), a);
  assert.match(a, /^msg_[0-9a-f]{32}$/);
});

test("the user's answer reaches the lead with the question, the choice and the item; one answer is one message", () => {
  const text = leadAnswerText({ number: 9, title: "Clean up", question: "Close it?", said: "Close it" });
  assert.match(text, /#9 “Clean up”.*“Close it\?”.*“Close it”/);
  assert.ok(text.endsWith(LEAD_CLOSING));
  assert.equal(leadAnswerMessageId("itm_1", 5), leadAnswerMessageId("itm_1", 5));
  assert.notEqual(leadAnswerMessageId("itm_1", 5), leadAnswerMessageId("itm_1", 6));
});
