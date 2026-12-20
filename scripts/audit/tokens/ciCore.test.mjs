import { test } from "node:test";
import assert from "node:assert/strict";
import { bootstrapRelativeDiff, newcombeDiff, wilson } from "./ciCore.mjs";

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ""} ${a} is not within ${tol} of ${b}`);

test("Newcombe's interval of a difference of proportions matches the published worked example (56/70 vs 48/80: 0.2000, 0.0524 to 0.3339)", () => {
  const ci = newcombeDiff(56, 70, 48, 80);
  near(ci.diff, 0.2, 1e-9);
  near(ci.lo, 0.0524, 5e-5);
  near(ci.hi, 0.3339, 5e-5);
});

test("Wilson interval: 0 of 20 stays inside [0, 1] and starts at 0; an arm with no events has no difference", () => {
  const w = wilson(0, 20);
  assert.equal(w.lo, 0);
  near(w.hi, 0.161, 1e-3); // 0 of 20: upper bound 0.1611 (the standard Wilson value)
  assert.equal(newcombeDiff(1, 0, 1, 5), null);
});

test("bootstrap: a constant arm of 1 against a constant arm of 2 is exactly -50% with no spread; identical noisy arms straddle 0", () => {
  const flat = bootstrapRelativeDiff([1, 1, 1, 1], [2, 2, 2], { iterations: 200 });
  assert.deepEqual([flat.point, flat.lo, flat.hi], [-0.5, -0.5, -0.5]);
  const noisy = [1, 5, 2, 8, 3, 9, 1, 4, 6, 2, 7, 3];
  const same = bootstrapRelativeDiff(noisy, noisy);
  assert.ok(same.lo < 0 && same.hi > 0, `two identical arms must include 0, got ${same.lo}…${same.hi}`);
  assert.equal(same.point, 0);
});

test("bootstrap: the same seed gives the same interval; an empty arm or an all-zero off arm has none", () => {
  const a = [3, 1, 4, 1, 5, 9, 2, 6];
  const b = [2, 7, 1, 8, 2, 8, 1, 8];
  assert.deepEqual(bootstrapRelativeDiff(a, b, { seed: 7 }), bootstrapRelativeDiff(a, b, { seed: 7 }));
  assert.deepEqual(bootstrapRelativeDiff(a, b), bootstrapRelativeDiff(a, b), "with no seed given too: a report can be re-run and compared");
  assert.equal(bootstrapRelativeDiff([], b), null);
  assert.equal(bootstrapRelativeDiff(a, [0, 0]), null);
});
