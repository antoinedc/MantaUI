import { test } from "node:test";
import assert from "node:assert/strict";
import { makeCarry } from "./carryCore.mjs";

// Worked example, sonnet-5-5: [input 2, cache read 0.1, 5-minute write 2.5] $/MTok. 4,000 characters = 1,000 tokens.
// The next request writes them to the cache: 1,000 × 2.5 / 1e6 = $0.0025; each later request reads them: 1,000 × 0.1 / 1e6 = $0.0001.
const req = (s, seq) => ({ s, seq, model: "claude-sonnet-5-5" });

test("carry: the first later request pays the cache write, every later one the cache read; requests before the text arrived pay nothing", () => {
  const carry = makeCarry([req("a", 1), req("a", 3), req("a", 5), req("a", 7)], []);
  // text arrived in message 3: requests 5 and 7 carry it
  assert.ok(Math.abs(carry("a", 3, 4000) - (0.0025 + 0.0001)) < 1e-12);
  assert.equal(carry("a", 7, 4000), 0, "nothing after the last request");
});

test("carry stops at the next compaction of the same session; another session's compaction does not count", () => {
  const reqs = [req("a", 1), req("a", 3), req("a", 5), req("a", 7)];
  const carry = makeCarry(reqs, [{ s: "a", seq: 6 }, { s: "other", seq: 2 }]);
  // text in message 1: request 3 writes, request 5 reads, the compaction at 6 ends it, request 7 is past it
  assert.ok(Math.abs(carry("a", 1, 4000) - (0.0025 + 0.0001)) < 1e-12);
});
