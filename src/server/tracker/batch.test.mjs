import { test } from "node:test";
import assert from "node:assert/strict";
import { MODES } from "../../shared/autonomyShared.mjs";
import { buildChasePrompt, buildRecheckPrompt, buildSortPrompt, holdIsForUser, parseBatchReply, renderLimits, replyExcerpt } from "./batch.mjs";
import { WORTH_AN_ITEM } from "../../../docs/opencode-plugins-v2/manta/lib/filingRule.mjs";

const JSON_REPLY = '[{"item": 3, "priority": "high", "owner": null, "labels": ["l1"]}, {"item": 4, "priority": "low"}]';
const expectChoices = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.choices.map((c) => c.item), [3, 4]);
  assert.deepEqual(r.bad, []);
};

test("a reply that is exactly the JSON list parses", () => expectChoices(parseBatchReply("sort", JSON_REPLY)));

test("a reply that is one fenced block parses", () => expectChoices(parseBatchReply("sort", "```json\n" + JSON_REPLY + "\n```")));

test("prose before and after the list does not hide it", () => {
  expectChoices(parseBatchReply("sort", `Here is my triage of the three items:\n\n${JSON_REPLY}\n\nLet me know if you want a different split.`));
});

test("a fenced block in the middle of prose parses", () => {
  expectChoices(parseBatchReply("sort", `I looked at both.\n\n\`\`\`json\n${JSON_REPLY}\n\`\`\`\n\nThe second is minor.`));
});

test("brackets in the prose, before the list or inside a string, are skipped", () => {
  expectChoices(parseBatchReply("sort", `Items [#3] and [4] first.\n${JSON_REPLY}`));
  const r = parseBatchReply("sort", 'Note [see 3]. [{"item": 3, "ask": {"reason": "scope", "text": "is this ] in scope?"}}] done');
  assert.equal(r.ok, true);
  assert.deepEqual(r.choices.map((c) => c.item), [3]);
});

test("the chaser's reply is read the same way", () => {
  const r = parseBatchReply("chase", 'Sure.\n[{"item": 7, "comment": "no movement"}]\nThanks');
  assert.deepEqual(r, { ok: true, choices: [{ item: 7, comment: "no movement" }], bad: [], rules: [] });
});

test("an invalid entry still discards only that item", () => {
  const r = parseBatchReply("sort", 'ok: [{"item": 3, "priority": "huge"}, {"item": 4, "priority": "low"}]');
  assert.deepEqual({ ok: r.ok, items: r.choices.map((c) => c.item), bad: r.bad }, { ok: true, items: [4], bad: [3] });
});

test("garbage still fails: no list, an unclosed list, a bare object", () => {
  assert.deepEqual(parseBatchReply("sort", "I could not decide, sorry."), { ok: false, why: "the reply was not JSON" });
  assert.deepEqual(parseBatchReply("sort", '[{"item": 3, "priority": "high"'), { ok: false, why: "the reply was not JSON" });
  assert.deepEqual(parseBatchReply("sort", ""), { ok: false, why: "the reply was not JSON" });
  assert.deepEqual(parseBatchReply("sort", '{"item": 3}'), { ok: false, why: "the reply was not a list" });
});

test("the output instruction is the last thing in the sorter's and the chaser's prompts, after the agent's own instructions", () => {
  const sort = buildSortPrompt({ instructions: "Answer in friendly prose.", labels: ["l1"], owners: [], items: [{ number: 3, title: "t" }] });
  const chase = buildChasePrompt({ instructions: "Answer in friendly prose.", labels: ["l1"], items: [{ number: 3, title: "t" }] });
  for (const prompt of [sort, chase]) {
    const lines = prompt.trimEnd().split("\n");
    assert.match(lines.at(-1), /^Reply with ONLY a JSON array/);
    assert.ok(prompt.indexOf("Answer in friendly prose.") < prompt.indexOf("Reply with ONLY"));
    assert.ok(prompt.indexOf("Items:") < prompt.indexOf("Reply with ONLY"));
  }
});

test("replyExcerpt is one short line", () => {
  assert.equal(replyExcerpt("a\n\n  b\tc"), "a b c");
  assert.equal(replyExcerpt("x".repeat(500)).length, 200);
  assert.equal(replyExcerpt(undefined), "");
});

test("limits, balanced preset: what needs approval is named under Ask first, the allowed levels are named in the rule, no line is referred to by position", () => {
  const text = renderLimits(MODES.balanced);
  assert.match(text, /- Done without asking: change code[^\n]*hand work to your team's agents\./);
  assert.match(text, /- Done, and the user is told afterwards: \(nothing\)\./, "an empty level is still named");
  assert.match(text, /- Ask first \(only after the user says yes\): merge work into another branch; deploy or release anything;/);
  assert.match(text, /Never ask the user about an action listed under "Done without asking" or "Done, and the user is told afterwards"/);
  assert.doesNotMatch(text, /first two|last two|first line|last line/);
  // a merge is under Ask first, so the rule that forbids asking never covers it
  assert.doesNotMatch(text.split("\n").filter((l) => /^- (Done without asking|Done, and the user is told afterwards)/.test(l)).join("\n"), /merge work into another branch/);
});

test("limits, everything never but code changes: every level is named, Never done lists the rest, and an irreversible overwrite still follows the delete setting", () => {
  const never = Object.fromEntries(Object.keys(MODES.balanced).map((k) => [k, "never"]));
  const text = renderLimits({ ...never, edit_code: "auto" });
  assert.match(text, /- Done without asking: change code[^\n]*\.\n- Done, and the user is told afterwards: \(nothing\)\.\n- Ask first \(only after the user says yes\): \(nothing\)\.\n- Never done: [^\n]*delete or overwrite data that cannot be recovered/);
  assert.match(text, /A recoverable update of production data \(one that can be undone or run again\) is an action agents take themselves/);
  assert.match(text, /Deleting data, or overwriting it in a way that can't be undone, follows the lines above/);
  assert.equal(renderLimits(null), "", "unreadable settings claim nothing");
});

// ---- Needs you: options and a recommendation on a model's ask; the re-check's reply
const askOf = (extra) => JSON.stringify([{ item: 3, ask: { reason: "scope", text: "Which part should it cover?", ...extra } }]);

test("an ask may carry 2 to 4 options and one recommended option, in the sorter's and the chaser's replies", () => {
  for (const kind of ["sort", "chase"]) {
    const r = parseBatchReply(kind, askOf({ options: ["The API", "The UI"], recommended: "The UI" }));
    assert.deepEqual(r.bad, [], kind);
    assert.deepEqual(r.choices[0].ask, { reason: "scope", text: "Which part should it cover?", options: ["The API", "The UI"], recommended: "The UI" });
    assert.deepEqual(parseBatchReply(kind, askOf({})).choices.length, 1, "an ask with no options is as before");
    assert.deepEqual(parseBatchReply(kind, askOf({ options: ["A", "B", "C", "D"] })).bad, [], "no recommendation is fine");
  }
});

test("an ask whose recommended is not one of its options, or whose options break the format, is discarded like any invalid entry", () => {
  for (const kind of ["sort", "chase"]) {
    for (const bad of [{ options: ["A", "B"], recommended: "C" }, { recommended: "A" }, { options: ["A"] }, { options: ["A", "B", "C", "D", "E"] }, { options: ["A", "A"] }, { options: ["A", ""] }, { options: ["A", "x".repeat(81)] }]) {
      const r = parseBatchReply(kind, askOf(bad));
      assert.deepEqual([r.choices.length, r.bad], [0, [3]], `${kind} ${JSON.stringify(bad)}`);
    }
  }
});

test("the prompts tell the model the question is one plain sentence and when to give options", () => {
  const sort = buildSortPrompt({ instructions: "", labels: [], owners: [], items: [] });
  const chase = buildChasePrompt({ instructions: "", labels: [], items: [] });
  for (const p of [sort, chase]) assert.match(p, /ONE plain question sentence[\s\S]*options[\s\S]*recommended \(exactly one of the options\)/);
});

test("the re-check's reply is a list of keep or expire per item, each with a reason; anything else is discarded", () => {
  const r = parseBatchReply("recheck", '[{"item": 1, "decision": "keep", "why": "still open"}, {"item": 2, "decision": "expire", "why": "it shipped"}, {"item": 3, "decision": "maybe", "why": "x"}, {"item": 4, "decision": "keep"}]');
  assert.deepEqual(r.choices.map((c) => [c.item, c.decision]), [[1, "keep"], [2, "expire"]]);
  assert.deepEqual(r.bad, [3, 4]);
  const prompt = buildRecheckPrompt({ items: [{ item: 1, question: "Which part?" }] });
  assert.match(prompt, /"question":"Which part\?"/);
  assert.match(prompt, /When you can't tell, keep it/);
  assert.ok(prompt.trimEnd().split("\n").at(-1).startsWith("Reply with ONLY a JSON array"), "the output instruction is last");
});

// ---- the sorter can close an item as done; a bad entry says which schema rule it broke
test("a sort entry may close an item with a one-line reason; a close without one, or with an extra field, is discarded", () => {
  const r = parseBatchReply("sort", JSON.stringify([{ item: 3, close: { reason: "shipped in v1" } }]));
  assert.deepEqual([r.bad, r.choices], [[], [{ item: 3, close: { reason: "shipped in v1" } }]]);
  for (const close of [{}, { reason: "" }, { reason: "x".repeat(201) }, { reason: "ok", extra: 1 }, "done"]) {
    const bad = parseBatchReply("sort", JSON.stringify([{ item: 3, close }]));
    assert.deepEqual([bad.choices.length, bad.bad], [0, [3]], JSON.stringify(close));
  }
  assert.equal(parseBatchReply("chase", JSON.stringify([{ item: 3, close: { reason: "x" } }])).choices.length, 0, "the chaser's format has no close");
});

test("the sort prompt offers close next to drop", () => {
  assert.match(buildSortPrompt({ instructions: "", labels: [], owners: [], items: [] }), /drop \(with a one-line reason\), close \(the work is finished, for example a note says it shipped; with a one-line reason\)/);
});

test("each bad entry keeps the first schema rule it broke, in schema words only", () => {
  const r = parseBatchReply("sort", JSON.stringify([
    { item: 1, state: "done" },
    { item: 2, priority: "huge" },
    { item: 3, ask: { reason: "scope" } },
    { item: 4, ask: { reason: "scope", text: "Which?", options: ["A", "B"], recommended: "C" } },
    { priority: "low" },
    { item: 6, "a field with the model's own sentence in it": 1 },
  ]));
  assert.deepEqual(r.bad, [1, 2, 3, 4, null, 6]);
  assert.deepEqual(r.rules, [
    { item: 1, rule: "/state additionalProperties" },
    { item: 2, rule: "/priority enum" },
    { item: 3, rule: "/ask/text required" },
    { item: 4, rule: "/ask/recommended refused" },
    { item: null, rule: "/item required" },
    { item: 6, rule: "/? additionalProperties" },
  ]);
});

test("needs-you AC1: only a real ask is the user's; bookkeeping and a task's failure never are, whatever the hold carries", () => {
  for (const reason of ["label-repeat", "stuck", "no-next-label", "no-handler", "task-failed"]) {
    assert.equal(holdIsForUser({ reason, text: "x" }), false, reason);
    assert.equal(holdIsForUser({ reason, text: "a sentence for the user", options: ["A", "B"], manta: { since: 1, escalatedAt: 2 } }), false, `${reason}, with an old escalation mark`);
    assert.equal(holdIsForUser({ reason, text: "x", manta: { since: 1, leadAt: 2 } }), false, `${reason}, handed to the lead`);
  }
  for (const reason of ["scope", "priority", "user-visible", "no-project", "duty-conflict"]) assert.equal(holdIsForUser({ reason, text: "x" }), true, reason);
  assert.equal(holdIsForUser({ reason: "scope", text: "x", settle: { pending: true } }), false, "a question the settle check hasn't looked at is nobody's yet");
});

test("the sorter gets the filing test, drops what fails it, and keeps what it may never drop", () => {
  const sort = buildSortPrompt({ instructions: "", labels: [], owners: [], items: [{ number: 3, title: "t" }] });
  assert.ok(sort.includes(WORTH_AN_ITEM));
  assert.match(sort, /drop is the normal answer/);
  assert.match(sort, /Never drop on your own an item filedBy "user"/);
  assert.match(sort, /priority low and no labels/);
  assert.match(sort, /a small part of, or one about the same place/);
});

test("the sorter is told how to read a look item, and takes its note", () => {
  const sort = buildSortPrompt({ instructions: "", labels: [], owners: [], items: [{ number: 3, title: "t", gathered: true }] });
  assert.match(sort, /"gathered": true/);
  assert.match(sort, /decides the technical approach/);
  assert.doesNotMatch(buildSortPrompt({ instructions: "", labels: [], owners: [], items: [{ number: 3, title: "t" }] }), /"gathered"/);
  for (const note of ["only the second", null, "", "x".repeat(1500)]) assert.deepEqual(parseBatchReply("sort", JSON.stringify([{ item: 3, priority: "low", note }])).bad, []);
});

