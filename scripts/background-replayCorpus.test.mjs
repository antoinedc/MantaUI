import test from "node:test";
import assert from "node:assert/strict";
import { classifyBackgroundText, judgeReplay, pickCorpus, repeatsPayload } from "./background/replayCorpus.mjs";

const jobs = [{ id: "j1", prompt: "Check Apartments.com for new listings", sessionID: "ses_a" }];

test("classify: webhook, peer and plugin texts by their envelopes; a schedule prompt only in its own session, with or without a preamble", () => {
  assert.deepEqual(classifyBackgroundText('[Inbound webhook "Build" — x]\n{}', jobs, "ses_a"), { origin: "webhook", sourceRef: null });
  assert.equal(classifyBackgroundText('[Message from peer agent session "dev"]\n\nhi', jobs, "ses_a").origin, "peer");
  assert.equal(classifyBackgroundText('[MantaUI capability job] x job 1 finished with status "done".', jobs, "ses_a").origin, "plugin");
  assert.deepEqual(classifyBackgroundText("Check Apartments.com for new listings", jobs, "ses_a"), { origin: "schedule", sourceRef: "j1" });
  assert.deepEqual(classifyBackgroundText("Notes of the routine\n\nCheck Apartments.com for new listings", jobs, "ses_a"), { origin: "schedule", sourceRef: "j1" });
  assert.equal(classifyBackgroundText("Check Apartments.com for new listings", jobs, "ses_other"), null, "another session's text is a person's own");
  assert.equal(classifyBackgroundText("please check Apartments.com for new listings now", jobs, "ses_a"), null);
  assert.equal(classifyBackgroundText("", jobs, "ses_a"), null);
});

test("pickCorpus: all non-scheduled ones first, at least ten scheduled, repeats of a job kept, never more than max", () => {
  const cand = [
    ...Array.from({ length: 12 }, (_, i) => ({ origin: "schedule", sourceRef: i % 2 ? "j1" : "j2", at: 1000 + i, id: `s${i}` })),
    ...Array.from({ length: 4 }, (_, i) => ({ origin: i % 2 ? "webhook" : "peer", sourceRef: null, at: 2000 + i, id: `n${i}` })),
  ];
  const got = pickCorpus(cand, { max: 30, minScheduled: 10 });
  assert.equal(got.length, 16);
  assert.equal(got.filter((c) => c.origin !== "schedule").length, 4);
  const small = pickCorpus(cand, { max: 8, minScheduled: 10 });
  assert.equal(small.length, 8);
  assert.ok(small.filter((c) => c.origin === "schedule").length >= 4);
});

test("judgeReplay: passes a clean run; flags a missing/extra decision, a pasted payload, identical check-ins all told, and a token overrun", () => {
  const payload = "x".repeat(300);
  const row = (o) => ({ id: "r", origin: "webhook", sourceRef: null, payload: "p", decisions: 1, action: "quiet", text: "", triageTokens: 100, chatTurnTokens: 1000, ...o });
  assert.equal(judgeReplay([row({})]).ok, true);
  assert.match(judgeReplay([row({ decisions: 0 })]).problems[0], /0 decisions/);
  assert.match(judgeReplay([row({ decisions: 2 })]).problems[0], /2 decisions/);
  assert.match(judgeReplay([row({ action: "tell", payload, text: payload })]).problems[0], /repeats the raw payload/);
  assert.match(judgeReplay([row({ triageTokens: 300, chatTurnTokens: 1000 })]).problems[0], /more than 1\/5/);
  const same = [1, 2, 3].map((i) => row({ id: `s${i}`, origin: "schedule", sourceRef: "j1", payload: "same", action: "tell", text: "x" }));
  assert.match(judgeReplay(same).problems[0], /identical check-ins, every one reached the founder/);
  const mixed = [row({ id: "a", origin: "schedule", sourceRef: "j1", payload: "same", action: "card" }), row({ id: "b", origin: "schedule", sourceRef: "j1", payload: "same", action: "tell", text: "x" })];
  assert.equal(judgeReplay(mixed).ok, true);
});

test("repeatsPayload: a long verbatim run counts, a paraphrase does not, a short payload never", () => {
  const p = "The quick brown fox jumps over the lazy dog while the build pipeline reports green on all twelve stages of the release train.";
  assert.equal(repeatsPayload(`Note: ${p}`, p), true);
  assert.equal(repeatsPayload("Everything is green.", p), false);
  assert.equal(repeatsPayload("short", "short"), false);
});
