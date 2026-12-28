// The hidden trial (2026-12-27-asks-part-2-build §6) scores today's `ask` tool, its rules, its per-reply note and the `ask` fields on
// launches until 29 December 19:30. A tool has one description per box, so any change there changes what is scored: these hashes stay as they
// are until the lead says the trial is scored. New behaviour goes in the new tool, with its own rules text and note.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ASK_RULES } from "../agents.mjs";
import { noteText } from "./text.mjs";

const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const source = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the `ask` tool is unchanged", () => {
  assert.equal(hash(source("docs/opencode-plugins-v2/manta/tools/asks.ts")), "5d3068410a890c2c");
});

test("the rules for the `ask` tool are unchanged", () => {
  assert.equal(hash(ASK_RULES), "e8f2e6bcac21b681");
});

test("the per-reply note is unchanged", () => {
  const note = noteText({
    asks: [{ id: "ask_1", title: "Gift cards", project_slug: "acme-shop" }],
    undecided: [{ id: "msg_1", text: `and  the\nreceipts ${"x".repeat(250)}` }],
    withProject: true,
  });
  assert.equal(hash(note), "7dc30463e4b604ac");
});

test("the `ask` fields on launches are unchanged", () => {
  const text = source("docs/opencode-plugins-v2/manta/tools/delegate.ts");
  const fields = text.slice(text.indexOf("// The `ask` and `now` arguments"), text.indexOf("/** What the box says about the ask a launch named"));
  assert.match(fields, /export const askFields/);
  assert.equal(hash(fields), "209c34acfda123fc");
});
