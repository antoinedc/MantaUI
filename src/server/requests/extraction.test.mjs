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

test("an intent that still carries a notification nomination (a field the contract no longer has) is refused", () => {
  const c = semanticCases.find((c) => c.id === "new-with-notify-sentence"), p = checkedPacket("intent", c.input), text = p.source.text;
  const intent = { kind: "new", span: { start: 0, end: text.length, quote: text }, requestId: null, title: "Mockup", reason: "Synthetic worked example", resolvesIntakeId: null };
  assert.deepEqual(parseExtraction("intent", { v: 1, intents: [intent] }, p), { v: 1, intents: [intent] });
  assert.throws(() => parseExtraction("intent", { v: 1, intents: [{ ...intent, notify: null }] }, p), { code: "invalid_input" });
});

test("there is no consent assessment and no notification target in the input: both are refused as invalid input", () => {
  const c = semanticCases.find((c) => c.id === "new-with-notify-sentence");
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
