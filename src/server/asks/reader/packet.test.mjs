// What the reader sees: the sentences, the list's bound, and what the assistant wrote, from the transcript shape every reader of the box gets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assistantEvents, buildPacket, isUserMessage, messageText, renderMessage, renderPacket } from "./packet.mjs";

test("lines and sentences are numbered; quotes and pasted blocks are shown but are not the person's", () => {
  const m = renderMessage({ text: "Fix the hours. They are wrong!\n> we open at 8\n```\nOPEN=8\n```\nand the map", attachments: [{ kind: "picture", name: "door.png" }] });
  assert.deepEqual(m.sentences, ["Fix the hours.", "They are wrong!", "and the map"]);
  assert.equal(m.text, "[1] Fix the hours.\n[2] They are wrong!\n(quoted by the person, not their words: we open at 8)\n(attached data, not their words: ```\nOPEN=8\n```)\n[3] and the map\n(attached picture: door.png)");
});

test("a card's answer shows the question and its options, and each chosen option is a sentence", () => {
  const questions = [{ text: "Which pages first?", options: [{ label: "Menu", description: "with prices" }, { label: "Contact" }] }];
  const m = renderMessage({ text: 'Answer from the user to your question "Which pages first?": Menu, Contact, then photos', questions });
  assert.deepEqual(m.sentences, ["Menu", "Contact", "then photos"]);
  assert.match(m.text, /^\(answer to the assistant's question: Which pages first\?\n  option offered: Menu: with prices\n  option offered: Contact\n\)\n\[1\] \(chosen option\) Menu/);
});

const lines = Array.from({ length: 50 }, (_, i) => ({ ask: `ask_${i}`, title: i === 2 ? "Parking sign" : `Line ${i}`, opening: "", opened: i, last: i, state: i === 49 ? "done" : "open" }));

test("the list holds the 40 lines used last and the older ones sharing words with the message, in opening order", () => {
  const packet = buildPacket({ lines, message: { number: 60, text: "Move the parking sign" }, events: [] });
  assert.deepEqual(packet.list.map((l) => l.ask), ["ask_2", ...Array.from({ length: 40 }, (_, i) => `ask_${i + 10}`)]);
  assert.deepEqual(packet.list.map((l) => l.id).slice(0, 2), ["a1", "a2"]);
  const { blocks, rest } = renderPacket(packet);
  assert.equal(blocks.length, 42);
  assert.match(rest, /^Last used at message: a1:2 a2:10 .*\ndone: a41\n# FROM THE ASSISTANT since the person's previous message, complete\n\(nothing\)\n# MESSAGE 60 FROM THE PERSON\n\[1\] Move the parking sign$/);
});

test("an empty list says so", () => {
  const { blocks } = renderPacket(buildPacket({ lines: [], message: { number: 1, text: "Hello" }, events: [] }));
  assert.match(blocks[0], /\(empty\)$/);
});

test("the assistant's questions come with their options, then its reply", () => {
  const events = assistantEvents({ info: { role: "assistant" }, parts: [
    { type: "text", text: "Two ways to do it." },
    { type: "tool", tool: "question", state: { status: "running", input: { questions: [{ question: "Which one?", options: [{ label: "A", description: "cheap" }] }] } } },
    { type: "tool", tool: "shell", state: { status: "completed", input: { command: "ls" } } },
    { type: "tool", tool: "delegate", state: { status: "completed", input: { title: "Draft the page" }, output: "Started" } },
  ] });
  assert.deepEqual(events.map((e) => [e.kind, e.text]), [["question", "Which one?"], ["started", "Draft the page"], ["reply", "Two ways to do it."]]);
  const { rest } = renderPacket(buildPacket({ lines: [], message: { number: 2, text: "A" }, events: events.map((e) => ({ ...e, after: 1 })) }));
  assert.match(rest, /<question, after message 1>\nWhich one\?\n  option: A: cheap\n<started, after message 1>\nDraft the page\n<reply, after message 1>\nTwo ways to do it\./);
});

test("a background sender is not the person, and a slash command reads as what was typed", () => {
  assert.equal(isUserMessage({ info: { role: "user", origin: { kind: "schedule" } } }), false);
  assert.equal(messageText({ info: { role: "user", command: { name: "review", arguments: "the menu" } }, parts: [{ type: "text", text: "long template" }] }), "/review the menu");
});
