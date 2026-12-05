import { test } from "node:test";
import assert from "node:assert/strict";
import { branchOfOriginHead, normalizeProtected, protectedBranchesOf, protectedBranchWords, pushPatterns } from "./protectedBranches.mjs";

const git = (out) => async (args) => {
  assert.deepEqual(args, ["-C", "/repo", "symbolic-ref", "-q", "refs/remotes/origin/HEAD"], "one local git call, never the network");
  if (out instanceof Error) throw out;
  return { stdout: out };
};

test("the project's default branch comes first, then main and master", async () => {
  assert.deepEqual(await protectedBranchesOf("/repo", { gitRun: git("refs/remotes/origin/develop\n") }), ["develop", "main", "master"]);
  assert.deepEqual(await protectedBranchesOf("/repo", { gitRun: git("refs/remotes/origin/main\n") }), ["main", "master"]);
  assert.deepEqual(await protectedBranchesOf("/repo", { gitRun: git("refs/remotes/origin/release/2.x\n") }), ["release/2.x", "main", "master"]);
});

test("an unknown default branch protects main and master and says so once per project", async () => {
  const lines = [];
  const warn = (l) => lines.push(l);
  const failing = git(new Error("fatal: ref refs/remotes/origin/HEAD is not a symbolic ref"));
  assert.deepEqual(await protectedBranchesOf("/repo", { gitRun: failing, warn }), ["main", "master"]);
  assert.deepEqual(await protectedBranchesOf("/repo", { gitRun: failing, warn }), ["main", "master"]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /couldn't tell the default branch of \/repo; protecting main and master/);
  assert.deepEqual(await protectedBranchesOf("/repo", { warn }), ["main", "master"], "no git function: the baseline, quietly");
  assert.equal(lines.length, 1);
});

test("a branch name that isn't a plain name never reaches a rule", async () => {
  assert.deepEqual(await protectedBranchesOf("/repo", { gitRun: git("refs/remotes/origin/we*ird\n"), warn() {} }), ["main", "master"]);
  assert.deepEqual(normalizeProtected(["-x", "a b", "ok", "ok", 5, null, "a*"]), ["ok", "main", "master"]);
  assert.equal(branchOfOriginHead("refs/remotes/origin/HEAD"), null);
  assert.equal(branchOfOriginHead("refs/heads/main"), null);
});

test("rules and words", () => {
  assert.deepEqual(pushPatterns(["develop"]).map(([p]) => p), ["git push * develop", "git push * HEAD:develop", "git push * main", "git push * HEAD:main", "git push * master", "git push * HEAD:master"]);
  assert.equal(protectedBranchWords(["develop", "main", "master"]), "develop, main or master");
  assert.equal(protectedBranchWords(undefined), "main or master");
});
