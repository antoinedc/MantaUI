// A new item's title is at most 70 characters, cut at a word boundary with "…" (work-modes polish, 2026-12-19). Expected values are worked out by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { capTitle, ITEM_TITLE_MAX, whyWithFullTitle } from "./titleCap.mjs";
import { runWorld, you } from "../work/runItemWorld.mjs";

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

test("the engine cuts a long title to 70 characters at filing, keeps the full text in the why, and the same full title still dedupes", async (t) => {
  const w = runWorld(t);
  const full = "Menu recognition: fix the root causes behind every open menu miss (one combined task)"; // 86 characters
  const first = await w.engine.file(you(), { title: full, why: "Because they keep failing" });
  assert.equal(first.item.title, "Menu recognition: fix the root causes behind every open menu miss…");
  const row = w.item(first.item.id);
  assert.deepEqual([row.title, row.why], [first.item.title, `Because they keep failing (Full title: ${full})`]);
  assert.equal(w.events(first.item.id, "created")[0].data.title, row.title, "the event says what was stored");
  const again = await w.engine.file(you(), { title: full, why: "Because they keep failing" });
  assert.equal(again.deduped, true, "the dedupe key is the full title's");
  const short = await w.engine.file(you(), { title: "A short one", why: "because" });
  const kept = w.item(short.item.id);
  assert.deepEqual([kept.title, kept.why], ["A short one", "because"], "a short title and its why are untouched");
});
