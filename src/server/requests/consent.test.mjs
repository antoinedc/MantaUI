import { test } from "node:test";
import assert from "node:assert/strict";
import { checkedPacket, parseExtraction } from "./extraction.mjs";
import { consentChecker } from "./consent.mjs";

test("a notification nomination must use a registered target and exact positively human span, then pass an independent check", async () => {
  const text = "Build on the named fixture; tell me when it works on this fixture";
  const quote = "tell me when it works on this fixture", start = text.indexOf(quote);
  const packet = checkedPacket("intent", { v: 1, source: { sessionId: "lead", userMessageId: "human", text, createdAt: 1 }, projectSlug: "pilot-1234567890", candidates: [], targets: [{ targetId: "target_issued", name: "Seeded table fixture", environment: "test" }], pendingClarifications: [] });
  const value = { v: 1, intents: [{ kind: "new", span: { start: 0, end: text.length, quote: text }, requestId: null, title: "Sort seeded table", reason: "Synthetic expected scope", resolvesIntakeId: null, notify: { condition: "verified", targetId: "target_issued", span: { start, end: text.length, quote } } }] };
  assert.deepEqual(parseExtraction("intent", value, packet), value);
  const foreign = structuredClone(value); foreign.intents[0].notify.targetId = "target_foreign";
  assert.throws(() => parseExtraction("intent", foreign, packet), { code: "SOURCE_AMBIGUOUS", message: "Tracking couldn't verify this notification instruction" });
  const otherAsk = structuredClone(value); otherAsk.intents[0].span = { start: 0, end: 5, quote: "Build" };
  assert.throws(() => parseExtraction("intent", otherAsk, packet), { code: "SOURCE_AMBIGUOUS", message: "Tracking couldn't verify this notification instruction" });
  let independent = { explicit: false, quote: "" }, calls = 0;
  const checker = consentChecker({ checkConsent: async (_sid, instruction) => { calls++; assert.match(instruction, /DATA=/); return JSON.stringify(independent); } });
  const input = { request: { projectSlug: "pilot-1234567890", requestId: "req_issued" }, requestRevision: 1, targetId: "target_issued", sourceSpan: { userMessageId: "human", start, end: text.length, quote }, source: { sessionId: "lead", text } };
  assert.equal(await checker(input), false, "the classifier's nomination cannot authorize itself");
  independent = { explicit: true, quote }; assert.equal(await checker(input), true);
  independent = { explicit: true, quote: "invented consent" }; assert.equal(await checker(input), false);
  assert.equal(calls, 3);
});
