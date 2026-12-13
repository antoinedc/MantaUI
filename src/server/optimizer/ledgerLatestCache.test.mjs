import { test } from "node:test";
import assert from "node:assert/strict";
import { createLedgerLatestCache } from "./ledgerLatestCache.mjs";

const setup = (ttlMs = 5 * 60_000) => {
  let t = 1_000_000;
  const asked = [];
  const rows = new Map([["a", { tokens: 1 }], ["b", { tokens: 2 }]]);
  const cache = createLedgerLatestCache({ ttlMs, now: () => t, fetchRows: async (ids, ctx) => (asked.push({ ids: [...ids], ctx }), new Map(ids.filter((id) => rows.has(id)).map((id) => [id, rows.get(id)]))) });
  return { cache, asked, rows, advance: (ms) => (t += ms) };
};

test("the poller's minute-by-minute asks read each session once per TTL, not once per tick", async () => {
  const { cache, asked, advance } = setup();
  assert.deepEqual([...(await cache.get(["a", "b", "c"], "db"))], [["a", { tokens: 1 }], ["b", { tokens: 2 }]], "c has no row: left out");
  for (let minute = 1; minute <= 4; minute++) {
    advance(60_000);
    assert.equal((await cache.get(["a", "b", "c"], "db")).size, 2);
  }
  assert.equal(asked.length, 1, "four more ticks asked nobody");
  assert.deepEqual(asked[0], { ids: ["a", "b", "c"], ctx: "db" }, "the db handle of the call is handed to the read");
  advance(60_000); // 5 minutes after the first read
  await cache.get(["a", "b", "c"], "db");
  assert.equal(asked.length, 2);
});

test("only the sessions with no entry or an expired one are read; a session with no row is remembered, and sessions no longer asked about are forgotten", async () => {
  const { cache, asked, rows, advance } = setup();
  await cache.get(["a"]);
  advance(60_000);
  await cache.get(["a", "b", "c"]);
  assert.deepEqual(asked[1].ids, ["b", "c"], "a is still fresh");
  advance(60_000);
  rows.set("c", { tokens: 3 }); // would only be seen after c's TTL
  assert.equal((await cache.get(["a", "b", "c"])).has("c"), false, "a missing row is remembered too");
  advance(5 * 60_000);
  assert.equal((await cache.get(["a", "b", "c"])).get("c")?.tokens, 3);
  await cache.get(["a"]); // b and c are no longer candidates
  advance(1000);
  await cache.get(["a", "b"]);
  assert.deepEqual(asked.at(-1).ids, ["b"], "b was forgotten when it left the candidate set");
});

test("a failed read propagates and remembers nothing for that call", async () => {
  let fail = true;
  const cache = createLedgerLatestCache({ fetchRows: async (ids) => { if (fail) throw new Error("db busy"); return new Map(ids.map((id) => [id, { id }])); } });
  await assert.rejects(() => cache.get(["a"]), /db busy/);
  fail = false;
  assert.equal((await cache.get(["a"])).size, 1);
});
