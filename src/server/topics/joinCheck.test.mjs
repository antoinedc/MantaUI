import { test } from "node:test";
import assert from "node:assert/strict";
import { buildJoinPrompt, readJoinAnswer, JOIN_PROMPT_VERSION } from "./joinCheck.mjs";

const cands = [{ id: "top_a", title: "Plugin review", asked: "fix the flagged flags" }, { id: "top_b", title: "Yearly billing" }];

test("the prompt lists the message, the request title and each open topic with its id, and asks for one line", () => {
  const p = buildJoinPrompt({ message: "drop the URL field", requestTitle: "Remove URL field", candidates: cands });
  assert.match(p, /Message that started the work: drop the URL field/);
  assert.match(p, /Title of the request: Remove URL field/);
  assert.match(p, /- top_a \| Plugin review \| asked: fix the flagged flags/);
  assert.match(p, /- top_b \| Yearly billing\n?$/);
  assert.match(p, /single line: either new, or one topic id/);
  assert.doesNotMatch(buildJoinPrompt({ message: "m", candidates: cands }), /Title of the request/);
});

test("prompt v2 names what a join is (next round, next stage, answer to what the topic produced), what is not (same product only, a different change, a new target), and says to answer new when unsure", () => {
  const p = buildJoinPrompt({ message: "m", requestTitle: "t", candidates: cands });
  assert.equal(JOIN_PROMPT_VERSION, 2);
  assert.match(p, /next round, version or attempt/);
  assert.match(p, /next stage of a plan or pipeline/);
  assert.match(p, /only the product, plugin, page, file or library is shared/);
  assert.match(p, /A wrong join is far worse than a new topic/);
  assert.match(p, /read the two together/);
  assert.equal((p.match(/^\d\. Open topic/gm) ?? []).length, 3, "three worked examples that name an open topic");
});

test("the prompt clips a long message to 600 characters", () => {
  const p = buildJoinPrompt({ message: "x".repeat(2000), candidates: cands });
  assert.ok(p.includes("x".repeat(600)) && !p.includes("x".repeat(601)));
});

test("an answer is one listed id or new; anything else is unusable (null)", () => {
  assert.equal(readJoinAnswer("top_a", cands), "top_a");
  assert.equal(readJoinAnswer("  top_b\n", cands), "top_b");
  assert.equal(readJoinAnswer("`top_a`", cands), "top_a");
  assert.equal(readJoinAnswer("New", cands), "new");
  assert.equal(readJoinAnswer("new.", cands), "new");
  for (const bad of ["", null, undefined, "top_zzz", "top_a top_b", "I think top_a fits", "top_a\nnew", "none"]) assert.equal(readJoinAnswer(bad, cands), null, String(bad));
});
