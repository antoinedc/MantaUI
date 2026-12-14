import test from "node:test";
import assert from "node:assert/strict";
import { simulate } from "./simulation.mjs";

const RUNS = Number(process.env.MANTA_PROPERTY_RUNS ?? 2000);

test(`${RUNS} seeded interleavings of 2 workers × 3 jobs keep I1 I2 I3 I4 I8 (seed printed on failure)`, { timeout: 1_200_000 }, async () => {
  const outcomes = new Map();
  let late = 0;
  for (let seed = 1; seed <= RUNS; seed++) {
    const r = await simulate(seed); // throws "[seed N] …" on the first broken invariant
    late += r.late;
    for (const d of r.delivered) outcomes.set(d.split(":")[1], (outcomes.get(d.split(":")[1]) ?? 0) + 1);
  }
  // the scenarios are rich enough to exercise the unhappy paths, not just the happy one
  assert.ok((outcomes.get("done") ?? 0) > RUNS / 2, `done: ${outcomes.get("done")}`);
  assert.ok(outcomes.size >= 4, `outcomes seen: ${[...outcomes.keys()]}`);
  console.log("outcomes", Object.fromEntries(outcomes), "late reports", late);
});
