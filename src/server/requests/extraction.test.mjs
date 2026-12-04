import { test } from "node:test";
import assert from "node:assert/strict";
import { checkedPacket, extractionInstruction, parseExtraction } from "./extraction.mjs";
import { semanticCases } from "./fixtures/semantic.cases.mjs";

test("accepts one whole fenced JSON reply while rejecting extra prose and invalid content", () => {
  const packet = checkedPacket("intent", semanticCases.find((c) => c.id === "new-mockup").input);
  const json = '{"v":1,"intents":[]}';
  const wrap = (s) => `\`\`\`json\n${s}\n\`\`\``;
  assert.deepEqual(parseExtraction("intent", wrap(json), packet), JSON.parse(json));
  for (const raw of [wrap(json) + "\nExplanation", "Example:\n" + wrap(json), wrap('{"v":1}'), wrap(json) + "\n" + wrap(json)]) {
    assert.throws(() => parseExtraction("intent", raw, packet));
  }
});

test("the extractor supplies exact UTF-16 whole-source and line coordinates instead of asking the model to count", () => {
  const c = semanticCases.find((c) => c.id === "new-mockup");
  const input = checkedPacket("intent", { ...c.input, source: { ...c.input.source, text: "A😀\nB" } });
  const instruction = extractionInstruction("intent", input);
  const line = instruction.split("\n").find((s) => s.startsWith("COORDINATES="));
  assert.ok(line, "copyable coordinates are part of the qualified prompt");
  assert.deepEqual(JSON.parse(line.slice("COORDINATES=".length)), { whole: { start: 0, end: 5 }, lines: [{ start: 0, end: 3 }, { start: 4, end: 5 }] });
});

test("notification nominations reject foreign targets, invented requests, inexact or cross-intent source spans and unknown fields", () => {
  const c = semanticCases.find((c) => c.id === "explicit-new-consent"), p = checkedPacket("intent", c.input), text = p.source.text;
  const base = { v: 1, intents: [{ kind: "new", span: { start: 0, end: text.length, quote: text }, requestId: null, title: "Mockup", reason: "Synthetic worked example", resolvesIntakeId: null, notify: { condition: "verified", targetId: "fixture-alpha", span: { start: 0, end: text.length, quote: text } } }] };
  const mutations = [
    (v) => { v.intents[0].notify.targetId = "foreign-target"; },
    (v) => { v.intents[0].kind = "follow_up"; v.intents[0].requestId = "foreign-request"; },
    (v) => { v.intents[0].notify.span.quote = "Forged consent"; },
    (v) => { v.intents[0].span.end = 5; v.intents[0].span.quote = text.slice(0, 5); },
    (v) => { v.intents[0].notify.path = "/not-an-ingestion-api"; },
  ];
  for (const mutate of mutations) { const value = structuredClone(base); mutate(value); assert.throws(() => parseExtraction("intent", value, p)); }
  assert.deepEqual(parseExtraction("intent", base, p), base);
});

test("consent assessments must cover every nomination once and cannot inherit an absent, foreign or stale policy", () => {
  const c = semanticCases.find((c) => c.id === "guard-explicit-reuse"), p = checkedPacket("consent", c.input);
  const accepted = { v: 1, decisions: [{ intentIndex: 0, confirmed: true, usesPriorPolicy: true, reason: "Current explicit same-rule instruction" }] };
  assert.deepEqual(parseExtraction("consent", accepted, p), accepted);
  for (const decisions of [[], [accepted.decisions[0], accepted.decisions[0]], [{ ...accepted.decisions[0], intentIndex: 1 }], [{ ...accepted.decisions[0], permission: "deploy" }]]) assert.throws(() => parseExtraction("consent", { v: 1, decisions }, p), { code: "invalid_input" });
  for (const change of [(q) => { q.priorPolicies = []; }, (q) => { q.priorPolicies[0].request.requestId = "foreign"; }, (q) => { q.priorPolicies[0].requestRevision = 99; }, (q) => { q.priorPolicies[0].targetId = "fixture-beta"; }]) {
    const packet = structuredClone(p); change(packet);
    assert.throws(() => parseExtraction("consent", accepted, packet), { code: "SOURCE_AMBIGUOUS" });
  }
});

test("the consent assessment never sees the lead's reply excerpt, only the human's words", () => {
  const c = semanticCases.find((c) => c.id === "approve-lead-proposal"), lead = c.input.precedingAssistant.text;
  const intents = [{ kind: "follow_up", span: { start: 0, end: 2, quote: "ok" }, requestId: null, title: null, reason: "synthetic", resolvesIntakeId: null, notify: null }];
  const consent = checkedPacket("consent", { v: 1, packet: c.input, intents, priorPolicies: [] });
  assert.equal(consent.packet.precedingAssistant, undefined);
  assert.equal(consent.packet.source.text, "ok");
  assert.ok(!extractionInstruction("consent", consent).includes(lead), "the instruction sent to the consent assessor has no excerpt");
  assert.ok(checkedPacket("intent", c.input).precedingAssistant, "the intent packet keeps it");
});

test("project label: one per message at the top level; an unknown slug becomes no project; per-intent projects are refused", () => {
  const c = semanticCases.find((c) => c.id === "project-implied"), p = checkedPacket("intent", c.input), text = p.source.text;
  assert.match(extractionInstruction("intent", p), /PACKET\.projects/);
  const intent = { kind: "new", span: { start: 0, end: text.length, quote: text }, requestId: null, title: "Login", reason: "r", resolvesIntakeId: null, notify: null };
  const out = (project) => ({ v: 1, ...(project === undefined ? {} : { project }), intents: [intent] });
  assert.equal(parseExtraction("intent", out("tenanture-1b2c3d4e5f"), p).project, "tenanture-1b2c3d4e5f");
  assert.equal(parseExtraction("intent", out("invented-0000000000"), p).project, null);
  assert.equal(parseExtraction("intent", out(null), p).project, null);
  assert.equal(parseExtraction("intent", out(), p).project, undefined, "an older output without a label stays valid");
  assert.throws(() => parseExtraction("intent", out(["tenanture-1b2c3d4e5f"]), p), "one project, not a list");
  assert.throws(() => parseExtraction("intent", { v: 1, intents: [{ ...intent, project: "tenanture-1b2c3d4e5f" }] }, p), "no per-intent project");
  assert.throws(() => checkedPacket("intent", { ...c.input, projects: [{ slug: "x", name: "y" }] }), { code: "invalid_input" });
});
