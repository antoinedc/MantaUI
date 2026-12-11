import test from "node:test";
import assert from "node:assert/strict";
import { classifyBackgroundText, judgeReplay, orderForReplay, pickCorpus, priceOf, repeatedFact, repeatsPayload, tokensOfMessage } from "./background/replayCorpus.mjs";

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

// two peer rows (the independent case) and a priced MantaUI row: a clean base run to break one rule at a time
const peerQuiet = { id: "peer#1", origin: "peer", sourceRef: null, payload: 'Message from "Chat opened session to work on" x', decisions: 1, action: "quiet", text: "" };
const peerAsk = { id: "peer#2", origin: "peer", sourceRef: null, payload: 'Message from "Routine · ronda restore timing check" x', decisions: 1, action: "ask", text: "Take both items?" };
const priced = { id: "sched#3", origin: "schedule", sourceRef: "j9", payload: "q", decisions: 1, action: "quiet", text: "", triagePrice: 100, chatPrice: 1000, gated: true, mantaUi: true };
const filler = Array.from({ length: 7 }, (_, i) => ({ id: `f${i}`, origin: "plugin", sourceRef: null, sourceKey: "filler", payload: "p", decisions: 1, action: "quiet", text: "" }));
const clean = () => [peerQuiet, peerAsk, priced, ...filler].map((r) => ({ ...r }));
const row = (o) => ({ id: "r", origin: "webhook", sourceRef: null, sourceKey: "hook", payload: "p", decisions: 1, action: "quiet", text: "", ...o });

test("judgeReplay: passes a clean run; flags a missing/extra decision, a pasted payload, a tell that says a check could not run, and identical check-ins all told", () => {
  assert.equal(judgeReplay(clean()).ok, true, JSON.stringify(judgeReplay(clean()).problems));
  const withRow = (o) => judgeReplay([...clean(), row(o)]);
  assert.match(withRow({ decisions: 0 }).problems[0], /0 decisions/);
  assert.match(withRow({ decisions: 2 }).problems[0], /2 decisions/);
  const payload = "x".repeat(300);
  assert.match(withRow({ action: "tell", payload, text: payload }).problems[0], /repeats the raw payload/);
  for (const text of ["The check could not run here.", "I couldn't read the log.", "This session has no shell tool.", "Unable to reach the server."]) {
    assert.match(withRow({ action: "tell", text }).problems.join("\n"), /says a check could not run/, text);
  }
  assert.equal(withRow({ action: "tell", text: "The nightly export failed with exit code 2." }).ok, true);
  const same = [1, 2, 3].map((i) => row({ id: `s${i}`, origin: "schedule", sourceRef: "j1", payload: "same", action: "tell", text: "x" }));
  assert.match(judgeReplay([...clean(), ...same]).problems.join("\n"), /identical check-ins, every one reached the founder/);
  const mixed = [row({ id: "a", origin: "schedule", sourceRef: "j1", payload: "same", action: "card" }), row({ id: "b", origin: "schedule", sourceRef: "j1", payload: "same", action: "tell", text: "x" })];
  assert.equal(judgeReplay([...clean(), ...mixed]).ok, true);
});

test("judgeReplay: one webhook source gets at most 2 tells and never the same fact twice; tells + asks stay at 30% of 20", () => {
  const fact = "The landlord replied about the January move-in and the requirements.";
  const tells = (n, text) => Array.from({ length: n }, (_, i) => row({ id: `w${i}`, action: "tell", text: typeof text === "function" ? text(i) : text }));
  assert.match(judgeReplay([...clean(), ...tells(3, (i) => `Run ${i} failed with error code ${i + 10}.`)]).problems.join("\n"), /3 tells in 3 firings \(at most 2\)/);
  assert.match(judgeReplay([...clean(), ...tells(2, (i) => `Job ab12cd${i} exited. ${fact}`)]).problems.join("\n"), /a fact is told more than once/);
  assert.equal(judgeReplay([...clean(), ...tells(2, (i) => (i === 0 ? "The export step failed because the disk was full." : "The upload step failed because the token had expired."))]).ok, true);
  // other sources (27 rows, so the limit is 6 of 20): 5 tells + the peer ask is 6, allowed; 6 tells + the ask is 7, not
  const others = (n) => Array.from({ length: n }, (_, i) => row({ id: `o${i}`, origin: "plugin", sourceKey: "plugin", action: "tell", text: `Job ${i} failed in step ${i}.` }));
  const rest = Array.from({ length: 17 }, (_, i) => row({ id: `q${i}`, origin: "plugin", sourceKey: "plugin", action: "quiet" }));
  assert.equal(judgeReplay([...clean(), ...others(5), ...rest.slice(0, 12)]).ok, true, "6 loud (5 + the peer ask)");
  assert.match(judgeReplay([...clean(), ...others(6), ...rest.slice(0, 11)]).problems.join("\n"), /7 tells \+ asks in 27 messages \(at most 6 of 20\)/);
});

test("judgeReplay: the two peer rows keep their decisions, and a missing one is a problem", () => {
  assert.match(judgeReplay([{ ...peerQuiet, action: "tell", text: "x" }, peerAsk, priced, ...filler]).problems.join("\n"), /stays quiet/);
  assert.match(judgeReplay([peerQuiet, { ...peerAsk, action: "quiet" }, priced, ...filler]).problems.join("\n"), /stays ask/);
  assert.match(judgeReplay([peerQuiet, priced, ...filler]).problems.join("\n"), /was not run/);
});

test("judgeReplay: the price gate is on the marked rows, needs a MantaUI-project one, and a ratio under 5 fails", () => {
  const withPrice = (o) => judgeReplay([peerQuiet, peerAsk, { ...priced, ...o }, ...filler]);
  assert.equal(withPrice({ triagePrice: 200, chatPrice: 1000 }).ok, true, "exactly 1/5 passes");
  assert.match(withPrice({ triagePrice: 201, chatPrice: 1000 }).problems.join("\n"), /more than 1\/5/);
  assert.match(withPrice({ mantaUi: false }).problems.join("\n"), /MantaUI-project/);
  assert.match(withPrice({ triagePrice: NaN }).problems.join("\n"), /no price to compare/);
  assert.match(judgeReplay([peerQuiet, peerAsk, { ...priced, gated: false }, ...filler]).problems.join("\n"), /no message has a measured price/);
});

test("priceOf weighs input 1, cache write 1.25, cache read 0.1, output 5; tokensOfMessage reads a recorded message's split", () => {
  assert.equal(priceOf({ input: 100, cacheWrite: 200, cacheRead: 1000, output: 10 }), 100 + 250 + 100 + 50);
  assert.deepEqual(tokensOfMessage({ input: 1, output: 2, cache: { read: 3, write: 4 } }), { input: 1, cacheRead: 3, cacheWrite: 4, output: 2 });
  assert.deepEqual(tokensOfMessage(undefined), { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
});

test("orderForReplay: the first N of the interleaved sources, each source then in time order", () => {
  const mk = (origin, at) => ({ origin, at, id: `${origin}${at}` });
  // pickCorpus hands each source newest first
  const corpus = [mk("webhook", 30), mk("webhook", 20), mk("webhook", 10), mk("peer", 25), mk("schedule", 40), mk("schedule", 5), mk("plugin", 15), mk("plugin", 12)];
  const all = orderForReplay(corpus, { count: 99 }).map((c) => c.id);
  assert.deepEqual(all, ["webhook10", "peer25", "schedule5", "plugin12", "webhook20", "schedule40", "plugin15", "webhook30"]);
  // N = 5 keeps the first 5 of the OLD interleaving (webhook30, peer25, schedule40, plugin15, webhook20), then time order inside each source
  assert.deepEqual(orderForReplay(corpus, { count: 5 }).map((c) => c.id), ["webhook20", "peer25", "schedule40", "plugin15", "webhook30"]);
});

test("repeatedFact finds a sentence told twice, ids and numbers aside, and ignores short ones", () => {
  assert.equal(repeatedFact(["Job aaaa1111 ended. The landlord asked about a January move-in.", "Job bbbb2222 ended. The landlord asked about a January move-in."]) !== null, true);
  assert.equal(repeatedFact(["It failed.", "It failed."]), null);
  assert.equal(repeatedFact(["Step 3 failed because the disk is full on the box.", "Step 4 failed because the network dropped during upload."]), null);
});

test("repeatsPayload: a long verbatim run counts, a paraphrase does not, a short payload never", () => {
  const p = "The quick brown fox jumps over the lazy dog while the build pipeline reports green on all twelve stages of the release train.";
  assert.equal(repeatsPayload(`Note: ${p}`, p), true);
  assert.equal(repeatsPayload("Everything is green.", p), false);
  assert.equal(repeatsPayload("short", "short"), false);
});
