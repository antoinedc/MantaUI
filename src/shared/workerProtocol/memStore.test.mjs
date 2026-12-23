// What every implementation of the store contract must do with parts (the SQLite store runs the same cases in its own storeContract.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { BadPart, joinRecords, memStore, workLeftOn } from "./index.mjs";

const part = (partId, messageSeq, rev, text, extra = {}) => ({ convId: "c", sessionId: "s", messageId: partId, messageSeq, partId, ordinal: 0, rev, final: true, part: { id: partId, text }, ...extra });
const by = (workerId, era) => ({ workerId, seq: 1, records: "opencode-2.0", era });
const texts = (s) => s.parts("c").map((p) => p.part.text);

test("history is ordered by era first; between machines the later era wins, whatever the revision", () => {
  const s = memStore();
  s.tx(() => {
    s.putPart(part("a", 0, 5, "a"), by("w1", 0));
    s.putPart(part("b", 7, 9, "b"), by("w1", 0));
    s.putPart(part("c", 0, 1, "c"), by("w2", 1));
    assert.equal(s.putPart(part("b", 1, 1, "b on w2"), by("w2", 1)), true);
    assert.equal(s.putPart(part("b", 7, 99, "b, late"), by("w1", 0)), false);
  });
  assert.deepEqual(texts(s), ["a", "c", "b on w2"]);
  assert.deepEqual(joinRecords(s.parts("c")).map((r) => r.id), ["a", "c", "b"]);
});

test("a machine that comes back in a later era doesn't move the history it sends again", () => {
  const s = memStore();
  s.tx(() => {
    s.putPart(part("a", 0, 1, "a"), by("w1", 0));
    s.putPart(part("b", 0, 1, "b"), by("w2", 1));
    s.putPart(part("a", 0, 2, "a again"), by("w1", 2));
    s.putPart(part("d", 1, 3, "d"), by("w1", 2));
  });
  assert.deepEqual(texts(s), ["a again", "b", "d"]);
});

test("chunks of two machines never make one part; chunks that aren't JSON throw BadPart and leave nothing", () => {
  const s = memStore();
  const chunk = (n, piece) => part("p", 0, 1, "", { part: piece, chunk: n, of: 2 });
  s.tx(() => s.putPart(chunk(0, '{"text":"on'), by("w1", 0)));
  assert.equal(s.tx(() => s.putPart(chunk(1, 'e"}'), by("w2", 1))), false);
  const before = s.dump();
  assert.throws(() => s.tx(() => s.putPart(chunk(0, "nonsense"), by("w2", 1))), BadPart);
  assert.deepEqual(s.dump(), before);
});

test("workLeftOn: only a machine that surely holds nothing of its own may go", () => {
  const git = { commits: 1, delivered: true, uncommitted: { count: 0, paths: [] } };
  assert.equal(workLeftOn(git), false);
  assert.equal(workLeftOn({ ...git, commits: 0, delivered: false }), false, "nothing was made");
  for (const g of [null, { ...git, delivered: false }, { ...git, uncommitted: undefined }, { ...git, uncommitted: { count: 1, paths: ["x"] } }]) assert.equal(workLeftOn(g), true);
});
