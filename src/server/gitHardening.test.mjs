// FR-009 of the agent-isolation spec: git run by the box in a folder an agent could have written to must not run what the
// agent planted there. Expected behaviour comes from the spec (hooks, fsmonitor, external diff and textconv never run as the
// owner); each case plants the thing in a real repository and runs real git.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hardenGitArgs, HARDENED_GIT_CONFIG } from "./gitHardening.mjs";
import { createGitRunner } from "./gitExec.mjs";

const plain = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });

function plantedRepo({ external = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "manta-harden-"));
  const repo = join(root, "r");
  const marks = join(root, "marks");
  mkdirSync(marks);
  const script = (name, body, path = join(root, name)) => {
    const p = path;
    writeFileSync(p, `#!/bin/sh\necho ran >> "${marks}/${name}"\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  mkdirSync(repo);
  plain(repo, ["init", "-q"]);
  plain(repo, ["config", "user.email", "a@b.c"]);
  plain(repo, ["config", "user.name", "n"]);
  writeFileSync(join(repo, "f.txt"), "one\n");
  plain(repo, ["add", "."]);
  plain(repo, ["commit", "-qm", "init"]);
  writeFileSync(join(repo, ".gitattributes"), "f.txt diff=tc\n");
  // what an agent could plant: a hook, a hooks path, an fsmonitor program, an external diff, a textconv driver
  mkdirSync(join(root, "hooks"));
  script("hook", "exit 0", join(root, "hooks", "pre-commit"));
  plain(repo, ["config", "core.hooksPath", join(root, "hooks")]);
  plain(repo, ["config", "core.fsmonitor", script("fsmonitor", "printf '\\0'")]);
  if (external) plain(repo, ["config", "diff.external", script("external", "exit 0")]);
  plain(repo, ["config", "diff.tc.textconv", script("textconv", 'cat "$1"')]);
  writeFileSync(join(repo, "f.txt"), "one\ntwo\n");
  return { root, repo, ran: (name) => existsSync(join(marks, name)) };
}

test("sanity: the planted repository runs every planted program under plain git", () => {
  const { root, repo, ran } = plantedRepo();
  try {
    plain(repo, ["status", "--porcelain"]);
    plain(repo, ["diff"]);
    plain(repo, ["commit", "-qam", "x"]);
    for (const name of ["fsmonitor", "external", "hook"]) assert.ok(ran(name), `${name} should run without hardening`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // an external diff takes the place of textconv, so textconv is planted alone
  const alone = plantedRepo({ external: false });
  try {
    plain(alone.repo, ["diff"]);
    assert.ok(alone.ran("textconv"), "textconv should run without hardening");
  } finally {
    rmSync(alone.root, { recursive: true, force: true });
  }
});

test("hardened runner: status, diff, log, show and commit run none of the planted programs", async () => {
  const { root, repo, ran } = plantedRepo();
  try {
    const git = createGitRunner();
    await git(["-C", repo, "status", "--porcelain"]);
    await git(["-C", repo, "diff"]);
    await git(["-C", repo, "diff", "--name-only", "HEAD"]);
    await git(["-C", repo, "log", "-p", "-1"]);
    await git(["-C", repo, "show", "HEAD"]);
    await git(["-C", repo, "commit", "-qam", "x"]);
    for (const name of ["fsmonitor", "external", "hook"]) assert.ok(!ran(name), `${name} ran as the owner`);
    // and it still did the work
    assert.match((await git(["-C", repo, "log", "--oneline"])).stdout, /x$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hardened runner: a textconv driver planted alone never runs either", async () => {
  const { root, repo, ran } = plantedRepo({ external: false });
  try {
    const git = createGitRunner();
    await git(["-C", repo, "diff"]);
    await git(["-C", repo, "log", "-p", "-1"]);
    assert.ok(!ran("textconv"), "textconv ran as the owner");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hardenGitArgs puts the safe config first and keeps the caller's argv (and -C / -c pairs) intact", () => {
  const out = hardenGitArgs(["-C", "/a b", "-c", "x.y=z", "status", "--porcelain"]);
  assert.deepEqual(out.slice(0, HARDENED_GIT_CONFIG.length), HARDENED_GIT_CONFIG);
  assert.deepEqual(out.slice(HARDENED_GIT_CONFIG.length), ["-C", "/a b", "-c", "x.y=z", "status", "--porcelain"]);
});

test("hardenGitArgs adds --no-ext-diff --no-textconv right after diff, log and show, and nowhere else", () => {
  for (const sub of ["diff", "log", "show"]) {
    const out = hardenGitArgs(["-C", "/r", sub, "-1"]).slice(HARDENED_GIT_CONFIG.length);
    assert.deepEqual(out, ["-C", "/r", sub, "--no-ext-diff", "--no-textconv", "-1"], sub);
  }
  // blame runs textconv by default and knows no --no-ext-diff
  assert.deepEqual(hardenGitArgs(["-C", "/r", "blame", "--", "f"]).slice(HARDENED_GIT_CONFIG.length), ["-C", "/r", "blame", "--no-textconv", "--", "f"]);
  assert.deepEqual(hardenGitArgs(["status"]).slice(HARDENED_GIT_CONFIG.length), ["status"]);
  // a value that merely looks like a subcommand is not one: `-C diff status`
  assert.deepEqual(hardenGitArgs(["-C", "diff", "status"]).slice(HARDENED_GIT_CONFIG.length), ["-C", "diff", "status"]);
});

test("#73 review F5: `--git-dir X`, `--work-tree X` and `--namespace X` don't hide the subcommand: log, diff and show still lose their diff programs", () => {
  for (const opt of ["--git-dir", "--work-tree", "--namespace"]) {
    const out = hardenGitArgs([opt, "/some/dir", "log", "-1"]).slice(HARDENED_GIT_CONFIG.length);
    assert.deepEqual(out, [opt, "/some/dir", "log", "--no-ext-diff", "--no-textconv", "-1"], opt);
  }
  // the `=` form is one word and was always fine; a value that looks like a subcommand is still a value
  assert.deepEqual(hardenGitArgs(["--git-dir=/x", "show"]).slice(HARDENED_GIT_CONFIG.length), ["--git-dir=/x", "show", "--no-ext-diff", "--no-textconv"]);
  assert.deepEqual(hardenGitArgs(["--git-dir", "diff", "status"]).slice(HARDENED_GIT_CONFIG.length), ["--git-dir", "diff", "status"]);
});
