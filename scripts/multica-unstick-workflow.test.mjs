// Guard for .github/workflows/multica-unstick.yml (#130).
//
// The workflow fires on same-repo `pull_request` and hands MULTICA_TOKEN to
// scripts/multica-unstick.mjs. A plain checkout on that event is the PR merge
// ref, so an agent branch that edits the script would get the token the moment
// its PR opens. The checkout must therefore always be the default branch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const yml = readFileSync(new URL("../.github/workflows/multica-unstick.yml", import.meta.url), "utf8");
// Drop comment lines so prose about the trigger can't satisfy or break a match.
const code = yml.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

test("the checkout step pins the default branch, not the PR merge ref", () => {
  const checkout = code.match(/uses: actions\/checkout@[^\n]*\n((?:[ \t]+[^\n]*\n)*)/);
  assert.ok(checkout, "workflow has a checkout step");
  assert.match(checkout[1], /ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/);
});

test("the workflow never uses pull_request_target", () => {
  assert.doesNotMatch(code, /pull_request_target/);
});
