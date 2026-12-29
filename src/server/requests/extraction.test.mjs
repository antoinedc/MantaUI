import { test } from "node:test";
import assert from "node:assert/strict";
import { checkedPacket, extractionInstruction, parseExtraction } from "./extraction.mjs";
import { semanticCases } from "./fixtures/semantic.cases.mjs";
import { locateQuotes } from "./engine.mjs";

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

test("an intent that still carries a notification nomination (a field the contract no longer has) is refused", () => {
  const c = semanticCases.find((c) => c.id === "new-mockup"), p = checkedPacket("intent", c.input), text = p.source.text;
  const intent = { kind: "new", span: { start: 0, end: text.length, quote: text }, requestId: null, title: "Mockup", reason: "Synthetic worked example", resolvesIntakeId: null };
  assert.deepEqual(parseExtraction("intent", { v: 1, intents: [intent] }, p), { v: 1, intents: [intent] });
  assert.throws(() => parseExtraction("intent", { v: 1, intents: [{ ...intent, notify: null }] }, p), { code: "invalid_input" });
});

test("a follow_up span that overlaps an ask the same reply already extracted is dropped, not refused (the prompt asks for a whole-source follow_up span)", () => {
  const input = { ...semanticCases.find((c) => c.id === "new-mockup").input }, text = "Build a mockup. Thanks for the quick look.";
  const p = checkedPacket("intent", { ...input, source: { ...input.source, text } });
  const ask = { kind: "new", span: { start: 0, end: 15, quote: text.slice(0, 15) }, requestId: null, title: "Mockup", reason: "r", resolvesIntakeId: null };
  const chat = { kind: "follow_up", span: { start: 0, end: text.length, quote: text }, requestId: null, title: null, reason: "r", resolvesIntakeId: null };
  assert.deepEqual(parseExtraction("intent", { v: 1, intents: [ask, chat] }, p).intents, [ask]);
  assert.deepEqual(parseExtraction("intent", { v: 1, intents: [chat, ask] }, p).intents, [ask]);
  assert.deepEqual(parseExtraction("intent", { v: 1, intents: [chat] }, p).intents, [chat], "a lone follow_up stays");
  const tail = { ...chat, span: { start: 16, end: text.length, quote: text.slice(16) } };
  assert.deepEqual(parseExtraction("intent", { v: 1, intents: [ask, tail] }, p).intents, [ask, tail], "a follow_up that does not overlap stays");
  assert.throws(() => parseExtraction("intent", { v: 1, intents: [ask, { ...ask, span: { start: 5, end: 15, quote: text.slice(5, 15) } }] }, p), { code: "invalid_input" }, "overlapping asks are still refused");
});

test("there is no consent assessment and no notification target in the input: both are refused as invalid input", () => {
  const c = semanticCases.find((c) => c.id === "new-mockup");
  assert.throws(() => checkedPacket("consent", { v: 1, packet: c.input, intents: [], priorPolicies: [] }), { code: "invalid_input" });
  assert.throws(() => checkedPacket("intent", { ...c.input, targets: [] }), { code: "invalid_input" });
  assert.throws(() => parseExtraction("consent", { v: 1, decisions: [] }, checkedPacket("intent", c.input)));
});

test("project label: the packet lists the known projects; an unknown slug becomes no project", () => {
  const c = semanticCases.find((c) => c.id === "project-implied"), p = checkedPacket("intent", c.input), text = p.source.text;
  assert.match(extractionInstruction("intent", p), /PACKET\.projects/);
  const ask = (project) => ({ v: 1, intents: [{ kind: "new", span: { start: 0, end: text.length, quote: text }, requestId: null, title: "Login", reason: "r", resolvesIntakeId: null, ...(project === undefined ? {} : { project }) }] });
  assert.equal(parseExtraction("intent", ask("tenanture-1b2c3d4e5f"), p).intents[0].project, "tenanture-1b2c3d4e5f");
  assert.equal(parseExtraction("intent", ask("invented-0000000000"), p).intents[0].project, null);
  assert.equal(parseExtraction("intent", ask(null), p).intents[0].project, null);
  assert.equal(parseExtraction("intent", ask(), p).intents[0].project, undefined, "an older output without a label stays valid");
  assert.throws(() => parseExtraction("intent", ask(["tenanture-1b2c3d4e5f"]), p), "one project per ask, not a list");
  assert.throws(() => checkedPacket("intent", { ...c.input, projects: [{ slug: "x", name: "y" }] }), { code: "invalid_input" });
});

test("miscounted offsets are recomputed from a verbatim quote; a quote that isn't in the text is still refused", () => {
  const c = semanticCases.find((c) => c.id === "new-mockup"), text = "😀 ship it. Then ship it.";
  const p = checkedPacket("intent", { ...c.input, source: { ...c.input.source, text } });
  const reply = (start, end, quote) => JSON.stringify({ v: 1, intents: [{ kind: "new", span: { start, end, quote }, requestId: null, title: "Ship", reason: "r", resolvesIntakeId: null }] });
  const span = (raw) => parseExtraction("intent", locateQuotes("intent", raw, p), p).intents[0].span;
  assert.deepEqual(span(reply(0, 8, "ship it.")), { start: 3, end: 11, quote: "ship it." });
  assert.deepEqual(span(reply(15, 23, "ship it.")), { start: 17, end: 25, quote: "ship it." }, "a repeated quote: the occurrence nearest the claimed start");
  assert.deepEqual(span(reply(3, 11, "ship it.")), { start: 3, end: 11, quote: "ship it." });
  for (const bad of [reply(3, 11, "Ship it."), reply(3, 11, ""), "not json"]) assert.throws(() => span(bad), { code: "invalid_input" });
});
