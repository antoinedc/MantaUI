import { test } from "node:test";
import assert from "node:assert/strict";
import { MODES } from "../../shared/autonomyShared.mjs";
import { buildChasePrompt, buildSortPrompt, parseBatchReply, renderLimits, replyExcerpt } from "./batch.mjs";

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
  assert.deepEqual(r, { ok: true, choices: [{ item: 7, comment: "no movement" }], bad: [] });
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
