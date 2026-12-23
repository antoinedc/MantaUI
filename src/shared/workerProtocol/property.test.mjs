import test from "node:test";
import assert from "node:assert/strict";
import { simulate } from "./simulation.mjs";

const RUNS = Number(process.env.MANTA_PROPERTY_RUNS ?? 300); // 2000 before a change to this package is merged

test(`${RUNS} seeded interleavings of 2 workers × 3 jobs keep I1 I2 I3 I4 I8 I9 (seed printed on failure)`, { timeout: 1_200_000 }, async () => {
  const outcomes = new Map();
  let late = 0;
  let calls = 0;
  for (let seed = 1; seed <= RUNS; seed++) {
    const r = await simulate(seed); // throws "[seed N] …" on the first broken invariant
    late += r.late;
    calls += r.ran;
    for (const d of r.delivered) {
      const outcome = d.split(":")[2].split("/")[0];
      outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
    }
  }
  // the scenarios are rich enough to exercise the unhappy paths, not just the happy one
  assert.ok(calls > RUNS / 50, `tool calls: ${calls}`);
  assert.ok((outcomes.get("done") ?? 0) > RUNS / 3, `done: ${outcomes.get("done")}`);
  assert.ok(outcomes.size >= 4, `outcomes seen: ${[...outcomes.keys()]}`);
  console.log("outcomes", Object.fromEntries(outcomes), "late reports", late);
});
