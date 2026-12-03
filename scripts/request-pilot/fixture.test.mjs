import { test } from "node:test";
import assert from "node:assert/strict";
import { fixtureHtml, PLAN, verifyHtml, validateVerification } from "./fixture.mjs";

test("pinned verifier proves both sort directions and default reload on served bytes", () => {
  const result = verifyHtml(fixtureHtml());
  assert.equal(result.result, "passed");
  assert.deepEqual(result.observations.map((o) => [o.criterionId, o.result]), [["sort-asc", "passed"], ["sort-desc", "passed"], ["reload-default", "passed"]]);
  assert.equal(verifyHtml(fixtureHtml().replace('direction === "desc" ? -1 : 1', 'direction === "desc" ? 1 : 1')).result, "failed");
});

test("verification refuses missing, repeated and unknown criteria rather than shrinking the pinned plan", () => {
  const run = verifyHtml(fixtureHtml());
  assert.equal(validateVerification(run, PLAN), true);
  assert.throws(() => validateVerification({ ...run, observations: run.observations.slice(0, 2) }, PLAN), /criteria/i);
  assert.throws(() => validateVerification({ ...run, observations: [run.observations[0], run.observations[0], run.observations[2]] }, PLAN), /criteria/i);
  assert.throws(() => validateVerification({ ...run, planHash: "changed" }, PLAN), /plan|harness/i);
});
