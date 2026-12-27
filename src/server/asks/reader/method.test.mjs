// Version A of the reader's method, on the prompt's three invented examples and on the answers it must refuse.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildPacket } from "./packet.mjs";
import { method } from "./method.mjs";
import { EXAMPLES, part } from "./examples.fixture.mjs";

const packetOf = (example) => buildPacket({
  lines: example.lines.map((l, i) => ({ ask: `ask_${l.id}`, id: l.id, title: l.title, opening: l.opening, opened: i, last: i, state: "open" })),
  message: { number: 9, text: example.message },
  events: example.said ? [{ kind: "reply", after: 8, text: example.said }] : [],
});
const answer = (...parts) => JSON.stringify({ parts });
const bakery = EXAMPLES[0];

test("the instruction holds the prompt word for word, then the answer's shape, then the list and the numbered message", () => {
  const instruction = method.build(packetOf(bakery));
  assert.ok(instruction.startsWith(readFileSync(new URL("./prompt.md", import.meta.url), "utf8")));
  assert.match(instruction, /JSON schema, and nothing else:\n\{"type":"object"/);
  assert.match(instruction, /a1 \| Order form for the bakery \| opened at message 0 with: make an order form for the bakery site/);
  assert.match(instruction, /# MESSAGE 9 FROM THE PERSON\n\[1\] Lovely, but make the button green\.\n\[2\] And yes to the stamp page\./);
  assert.doesNotMatch(instruction, /previous answer/);
  assert.match(method.build(packetOf(bakery), ["no part covers sentence 2"]), /# Your previous answer to this was refused\nno part covers sentence 2\nAnswer again, complete\.$/);
});

for (const example of EXAMPLES) {
  test(`the prompt's example: ${example.name}`, () => {
    const packet = packetOf(example);
    const text = answer(...example.parts);
    assert.deepEqual(method.check(text, packet), []);
    const { acts, unfiled } = method.decide(text, packet);
    assert.deepEqual(acts.filter((a) => a.do === "open").map((a) => [a.title, a.sentences]), example.opens);
    assert.deepEqual(acts.filter((a) => a.do === "join").map((a) => [a.ask, a.sentences]), example.joins);
    assert.deepEqual(unfiled, []);
  });
}

test("a go-ahead's new line keeps what was accepted in its opening words", () => {
  const { acts } = method.decide(answer(...bakery.parts), packetOf(bakery));
  assert.equal(acts.find((a) => a.do === "open").opening, "And yes to the stamp page. (accepted: Add a loyalty stamp page)");
});

test("one title is one line, and a part that owes nothing is filed on its line or left unfiled", () => {
  const two = { ...bakery, message: "Add gift cards. They should expire. Thanks." };
  const text = answer(
    part([1], "request", "Sell gift cards", { title: "Gift cards" }),
    part([2], "request", "Let gift cards expire", { title: "gift cards " }),
    part([3], "remark", "Says thanks", { owed: false }),
  );
  const { acts, unfiled } = method.decide(text, packetOf(two));
  assert.deepEqual(acts.map((a) => [a.do, a.title, a.sentences]), [["open", "Gift cards", [1, 2]]]);
  assert.deepEqual(unfiled, [{ sentences: [3], kind: "remark", wants: "Says thanks" }]);
});

test("an answer is read through a code fence", () => {
  assert.deepEqual(method.check(`\`\`\`json\n${answer(...bakery.parts)}\n\`\`\``, packetOf(bakery)), []);
});

test("an unusable answer is refused with its reasons", () => {
  const packet = packetOf(bakery);
  const one = (...args) => method.check(answer(part(...args), part([2, 3], "remark", "x", { owed: false })), packet);
  assert.deepEqual(method.check("I can't do that", packet), ["not readable: that is not one JSON object"]);
  assert.match(method.check(JSON.stringify({ parts: [{ sentences: [1] }] }), packet)[0], /^not the asked shape: /);
  assert.deepEqual(one([1], "change", "x", { line: "a9", fit: "plausible", title: "T" }), ["part 1: unknown line a9"]);
  assert.deepEqual(one([1], "change", "x", { line: "a1", fit: "none", title: "T" }), ["part 1: fit none goes with line null and only there"]);
  assert.match(one([1], "change", "x", { line: "a1", fit: "shown", words: "green button" })[0], /words must be copied exactly from the title or opening words of a1/);
  assert.deepEqual(one([1], "question", "x", { title: "T" }), ["part 1: question cannot be owed"]);
  assert.deepEqual(one([1], "change", "x", { title: "t".repeat(61) }), ["part 1: give a title of 1 to 60 characters"]);
  assert.deepEqual(one([1], "change", " ", { title: "T" }), ["part 1: say what is wanted"]);
  assert.deepEqual(one([1, 4], "change", "x", { title: "T" }), ["part 1: use sentence numbers from 1 to 3"]);
  assert.deepEqual(method.check(answer(part([1], "change", "x", { title: "T" })), packet), ["no part covers sentence 2, 3"]);
});

test("the version changes with the method and the model is the exam's", () => {
  assert.match(method.version, /^A-[0-9a-f]{12}$/);
  assert.deepEqual(method.model, { providerID: "anthropic", modelID: "claude-opus-5-6" });
});
