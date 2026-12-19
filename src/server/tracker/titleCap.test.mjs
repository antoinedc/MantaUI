// A new item's title is at most 70 characters, cut at a word boundary with "…" (work-modes polish, 2026-12-19). Expected values are worked out by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { capTitle, ITEM_TITLE_MAX, whyWithFullTitle } from "./titleCap.mjs";

test("a title of 70 characters or fewer is left as it is (spacing aside)", () => {
  const exact = "a".repeat(34) + " " + "b".repeat(35); // 70
  assert.equal(exact.length, 70);
  assert.deepEqual(capTitle(exact), { title: exact, cut: false });
  assert.deepEqual(capTitle("  Fix   the\n table "), { title: "Fix the table", cut: false });
});

test("a longer title is cut at the last word that fits, trimmed of dangling punctuation, and ends with …; the result is at most 70", () => {
  const long = "Menu recognition: fix the root causes behind every open menu miss (one combined task)";
  const out = capTitle(long);
  // 69 characters fit before the "…"; the next word, "(one", would make 70, so it goes
  assert.equal(out.title, "Menu recognition: fix the root causes behind every open menu miss…");
  assert.equal(out.cut, true);
  assert.ok(out.title.length <= ITEM_TITLE_MAX);
  // the word that would end exactly at 69 characters stays
  const edge = `${"a".repeat(30)} ${"b".repeat(38)} ${"c".repeat(20)}`; // the second word ends at 69
  assert.equal(capTitle(edge).title, `${"a".repeat(30)} ${"b".repeat(38)}…`);
  assert.equal(capTitle(edge).title.length, 70);
  // one long word with no space is cut hard
  assert.equal(capTitle("x".repeat(100)).title, `${"x".repeat(69)}…`);
});

test("the full title goes at the end of the why", () => {
  assert.equal(whyWithFullTitle("Because", "A long title"), "Because (Full title: A long title)");
});
